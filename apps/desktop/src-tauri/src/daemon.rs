use crate::admin_token::{admin_token_path, openfleet_home_dir};
use crate::daemon_status_line::StatusLine;
use crate::event_log::{self, DesktopEvent, ExitCode, IoFailure, KnownPaths, Opaque, PathClass, Pid, SpawnFailure, Stream};
use crate::daemon_version::DaemonVersion;
use crate::log_file::{logs_dir, start_on_disk, DesktopLog};
use crate::macos_keychain::MacKeychain;
use crate::secret_channel::{self, SecretLineFilter};
use crate::path_repair::{repair_path, run_login_shell, PathSource, RepairedPath, LOGIN_SHELL_TIMEOUT};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

pub const HEALTH_ADDRESS: &str = "127.0.0.1:7331";
pub const PROBE_TIMEOUT: Duration = Duration::from_millis(500);
pub const READY_TIMEOUT: Duration = Duration::from_secs(15);
pub const SLOW_START_EXTRA_BUDGET: Duration = Duration::from_secs(300);
pub const GRACE_BEFORE_SIGKILL: Duration = Duration::from_secs(12);
const LOG_FLUSH_TIMEOUT: Duration = Duration::from_secs(1);
/// A dying daemon's shutdown is bounded by its 11.5 s guard; the launch waits this long for its port to free.
pub const SHUTTING_DOWN_DAEMON_WAIT: Duration = Duration::from_secs(15);
/// How long a port that no longer reports a shutdown may stay taken before the start fails.
const PORT_RELEASE_GRACE: Duration = Duration::from_secs(3);
const READY_POLL_INTERVAL: Duration = Duration::from_millis(250);
const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(50);
const BOOT_REFUSAL_PREFIX: &str = "openfleet: refusing to boot";
const PORT_VARIABLE: &str = "OPENFLEET_PORT";
const EXIT_ON_STDIN_EOF_VARIABLE: &str = "OPENFLEET_EXIT_ON_STDIN_EOF";
const NO_SIGNAL: i32 = 0;

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum DaemonPhase {
  Starting,
  /// Still starting after `READY_TIMEOUT`: the process is alive and has not refused to boot.
  Slow,
  Ready,
  Failed,
  Reused,
}

/// What the webview learns about the daemon through the `daemon_status` command.
/// Its `lastLine`, `lastLineKind` and `refusalReason` keys are rendered from the typed `status_line`, never from daemon text.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
  pub state: DaemonPhase,
  #[serde(flatten)]
  pub status_line: Option<StatusLine>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub path_source: Option<PathSource>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub daemon_version: Option<DaemonVersion>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub started_seconds_ago: Option<u64>,
}

impl DaemonStatus {
  fn starting() -> Self {
    Self { state: DaemonPhase::Starting, status_line: None, path_source: None, daemon_version: None, started_seconds_ago: None }
  }

  /// The line the webview shows, rendered from the typed status line.
  #[cfg(test)]
  pub fn last_line(&self) -> Option<String> {
    self.status_line.as_ref().map(StatusLine::render)
  }
}

impl DaemonPhase {
  fn as_logged(self) -> event_log::DaemonPhase {
    match self {
      DaemonPhase::Starting => event_log::DaemonPhase::Starting,
      DaemonPhase::Slow => event_log::DaemonPhase::Slow,
      DaemonPhase::Ready => event_log::DaemonPhase::Ready,
      DaemonPhase::Failed => event_log::DaemonPhase::Failed,
      DaemonPhase::Reused => event_log::DaemonPhase::Reused,
    }
  }
}

impl PathSource {
  fn as_logged(self) -> event_log::PathSource {
    match self {
      PathSource::Shell => event_log::PathSource::Shell,
      PathSource::Fallback => event_log::PathSource::Fallback,
    }
  }
}

#[derive(Debug, PartialEq)]
pub enum StopOutcome {
  ExitedOnSigterm,
  KilledAfterGrace,
}

impl StopOutcome {
  fn as_logged(&self) -> event_log::StopOutcome {
    match self {
      StopOutcome::ExitedOnSigterm => event_log::StopOutcome::ExitedOnSigterm,
      StopOutcome::KilledAfterGrace => event_log::StopOutcome::KilledAfterGrace,
    }
  }
}

/// What a daemon answers on `GET /health`.
#[derive(Debug, PartialEq)]
pub struct HealthAnswer {
  pub version: Option<DaemonVersion>,
}

/// Returns the last non-blank line of a chunk of daemon output.
fn last_non_blank_line(chunk: &str) -> Option<&str> {
  chunk.lines().map(str::trim).rfind(|line| !line.is_empty())
}

fn last_boot_refusal_line(chunk: &str) -> Option<&str> {
  chunk.lines().map(str::trim).rfind(|line| line.starts_with(BOOT_REFUSAL_PREFIX))
}

fn version_in_health_response(response: &str) -> Option<DaemonVersion> {
  let (_, body) = response.split_once("\r\n\r\n")?;
  let json = body.get(body.find('{')?..=body.rfind('}')?)?;
  let health: serde_json::Value = serde_json::from_str(json).ok()?;
  health.get("version")?.as_str().map(DaemonVersion::parse)
}

/// Returns the daemon's answer when it replies `GET /health` with a 200 within `timeout`.
pub fn probe_health(address: &str, timeout: Duration) -> Option<HealthAnswer> {
  let response = health_response(address, timeout)?;
  response.starts_with("HTTP/1.1 200").then(|| HealthAnswer { version: version_in_health_response(&response) })
}

/// Returns true when the daemon on `address` answers `GET /health` with a 503: it is closing its sessions and still holds the port.
pub fn is_shutting_down(address: &str, timeout: Duration) -> bool {
  health_response(address, timeout).is_some_and(|response| response.starts_with("HTTP/1.1 503"))
}

/// Blocks while the daemon on `address` reports it is shutting down, for at most `total`, so a new daemon can bind the port.
pub fn wait_while_shutting_down(address: &str, total: Duration) {
  let deadline = Instant::now() + total;
  while Instant::now() < deadline && is_shutting_down(address, PROBE_TIMEOUT) {
    std::thread::sleep(READY_POLL_INTERVAL);
  }
}

fn health_response(address: &str, timeout: Duration) -> Option<String> {
  let socket_address = address.parse::<SocketAddr>().ok()?;
  let mut stream = TcpStream::connect_timeout(&socket_address, timeout).ok()?;
  let _ = stream.set_read_timeout(Some(timeout));
  let _ = stream.set_write_timeout(Some(timeout));
  let request = format!("GET /health HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n");
  stream.write_all(request.as_bytes()).ok()?;
  let mut response = String::new();
  let _ = stream.read_to_string(&mut response);
  Some(response)
}

/// Polls `/health` until it answers, `total` elapses or `keep_waiting` turns false.
pub fn wait_until_healthy(address: &str, total: Duration, keep_waiting: impl Fn() -> bool) -> Option<HealthAnswer> {
  let deadline = Instant::now() + total;
  while Instant::now() < deadline && keep_waiting() {
    if let Some(answer) = probe_health(address, PROBE_TIMEOUT) {
      return Some(answer);
    }
    std::thread::sleep(READY_POLL_INTERVAL);
  }
  None
}

/// Sends signals to processes; the seam that lets the stop logic run against a fake.
pub trait Signals {
  fn send(&self, pid: u32, signal: i32) -> bool;

  fn is_alive(&self, pid: u32) -> bool {
    self.send(pid, NO_SIGNAL)
  }
}

pub struct OsSignals;

impl Signals for OsSignals {
  fn send(&self, pid: u32, signal: i32) -> bool {
    // SAFETY: kill(2) takes plain integers and has no memory-safety preconditions.
    unsafe { libc::kill(pid as libc::pid_t, signal) == 0 }
  }
}

/// Returns true while a process with this pid exists.
#[cfg(test)]
pub fn is_process_alive(pid: u32) -> bool {
  OsSignals.is_alive(pid)
}

/// Sends SIGTERM, waits up to `grace` for the process to exit, then re-checks once and sends SIGKILL.
pub fn terminate_gracefully(signals: &impl Signals, pid: u32, grace: Duration, mut has_exited: impl FnMut() -> bool) -> StopOutcome {
  signals.send(pid, libc::SIGTERM);
  let deadline = Instant::now() + grace;
  while Instant::now() < deadline {
    if has_exited() {
      return StopOutcome::ExitedOnSigterm;
    }
    std::thread::sleep(EXIT_POLL_INTERVAL);
  }
  if has_exited() {
    return StopOutcome::ExitedOnSigterm;
  }
  signals.send(pid, libc::SIGKILL);
  StopOutcome::KilledAfterGrace
}

/// The stdin pipe of the sidecar. Holding it open keeps the daemon alive; `write_all` hands it a line.
trait SidecarInput: Send {
  /// True when every byte reached the pipe.
  fn write_all(&mut self, bytes: &[u8]) -> bool;
}

impl SidecarInput for CommandChild {
  fn write_all(&mut self, bytes: &[u8]) -> bool {
    self.write(bytes).is_ok()
  }
}

/// A holder that keeps something alive for as long as the child runs and cannot write to it; tests stand it in for the sidecar.
#[cfg(test)]
struct HeldOnly<T>(T);

#[cfg(test)]
impl<T: Send> SidecarInput for HeldOnly<T> {
  fn write_all(&mut self, _bytes: &[u8]) -> bool {
    false
  }
}

/// The spawned sidecar; holding the plugin's handle keeps the child's stdin pipe open, and closing it asks the daemon to exit.
pub struct RunningChild {
  pid: u32,
  stdin: Box<dyn SidecarInput>,
}

impl RunningChild {
  fn of_sidecar(child: CommandChild) -> Self {
    Self { pid: child.pid(), stdin: Box::new(child) }
  }

  #[cfg(test)]
  fn holding(pid: u32, stdin_holder: impl Send + 'static) -> Self {
    Self { pid, stdin: Box::new(HeldOnly(stdin_holder)) }
  }
}

struct Inner {
  status: DaemonStatus,
  last_stderr_line: Option<StatusLine>,
  boot_refusal: Option<StatusLine>,
  child: Option<RunningChild>,
  spawned_at: Option<Instant>,
  daemon_log: Option<DesktopLog>,
}

impl Inner {
  /// Moves the status to `to` and logs the move; staying in the same phase logs nothing.
  fn change_phase(&mut self, to: DaemonPhase) {
    let from = self.status.state;
    self.status.state = to;
    if from == to {
      return;
    }
    if let Some(daemon_log) = &self.daemon_log {
      daemon_log.record_event(DesktopEvent::DaemonPhaseChanged { from: from.as_logged(), to: to.as_logged() });
    }
  }
}

/// Tauri state: the daemon's status for the webview and the sidecar handle to stop on quit.
pub struct DaemonState {
  inner: Mutex<Inner>,
}

impl DaemonState {
  pub fn new() -> Self {
    Self { inner: Mutex::new(Inner { status: DaemonStatus::starting(), last_stderr_line: None, boot_refusal: None, child: None, spawned_at: None, daemon_log: None }) }
  }

  fn record_daemon_log(&self, daemon_log: DesktopLog) {
    self.inner.lock().unwrap().daemon_log = Some(daemon_log);
  }

  fn daemon_log(&self) -> Option<DesktopLog> {
    self.inner.lock().unwrap().daemon_log.clone()
  }

  fn record_event(&self, event: DesktopEvent) {
    if let Some(daemon_log) = self.daemon_log() {
      daemon_log.record_event(event);
    }
  }

  /// Reduces a free text to the bucket of its length and its tag; a bucket alone while no log runs.
  fn opaque(&self, text: &[u8]) -> Opaque {
    match self.daemon_log() {
      Some(daemon_log) => daemon_log.opaque(text),
      None => Opaque::bucketed(text, None),
    }
  }

  /// Tells the log that no daemon output is coming (a reused daemon, a failed spawn), so the exit does not wait for it.
  fn mark_output_ended(&self) {
    if let Some(daemon_log) = self.daemon_log() {
      daemon_log.mark_output_ended();
    }
  }

  /// Writes bytes to the stdin of the sidecar; false when no daemon of this app runs or the write failed.
  pub fn write_to_daemon(&self, bytes: &[u8]) -> bool {
    self.inner.lock().unwrap().child.as_mut().is_some_and(|child| child.stdin.write_all(bytes))
  }

  /// Returns the status as the webview sees it at `now`.
  pub fn snapshot(&self, now: Instant) -> DaemonStatus {
    let inner = self.inner.lock().unwrap();
    let mut status = inner.status.clone();
    let is_booting = matches!(status.state, DaemonPhase::Starting | DaemonPhase::Slow);
    status.started_seconds_ago = inner.spawned_at.filter(|_| is_booting).map(|spawned_at| now.saturating_duration_since(spawned_at).as_secs());
    status
  }

  /// Classifies one stderr line; its text is reduced to an opaque value before the call returns.
  fn status_line_of(&self, stderr_line: &str) -> StatusLine {
    StatusLine::of_stderr_line(stderr_line, self.opaque(stderr_line.as_bytes()))
  }

  fn phase(&self) -> DaemonPhase {
    self.inner.lock().unwrap().status.state
  }

  /// True while the sidecar is alive and has neither answered nor refused to boot.
  fn is_awaiting_health(&self) -> bool {
    let inner = self.inner.lock().unwrap();
    let is_booting = matches!(inner.status.state, DaemonPhase::Starting | DaemonPhase::Slow);
    is_booting && inner.child.is_some()
  }

  fn record_spawn(&self, child: RunningChild, repaired_path: RepairedPath, spawned_at: Instant) {
    let mut inner = self.inner.lock().unwrap();
    inner.child = Some(child);
    inner.spawned_at = Some(spawned_at);
    inner.status.path_source = Some(repaired_path.source);
  }

  /// Hands the child over exactly once; every later call gets None.
  fn take_child(&self) -> Option<RunningChild> {
    self.inner.lock().unwrap().child.take()
  }

  fn on_reused(&self, daemon_version: Option<DaemonVersion>) {
    let mut inner = self.inner.lock().unwrap();
    inner.change_phase(DaemonPhase::Reused);
    inner.status.daemon_version = daemon_version;
  }

  /// A health answer makes a booting daemon Ready; a daemon already Failed stays Failed.
  fn on_health_answered(&self, daemon_version: Option<DaemonVersion>) {
    let mut inner = self.inner.lock().unwrap();
    let is_booting = matches!(inner.status.state, DaemonPhase::Starting | DaemonPhase::Slow);
    if !is_booting {
      return;
    }
    inner.change_phase(DaemonPhase::Ready);
    inner.status.status_line = None;
    inner.status.daemon_version = daemon_version;
  }

  fn on_slow(&self) {
    let mut inner = self.inner.lock().unwrap();
    if inner.status.state == DaemonPhase::Starting {
      inner.change_phase(DaemonPhase::Slow);
    }
  }

  fn on_start_failed(&self, status_line: StatusLine) {
    let mut inner = self.inner.lock().unwrap();
    inner.change_phase(DaemonPhase::Failed);
    inner.status.status_line = Some(status_line);
  }

  fn on_gave_up_waiting(&self, waited_seconds: u64) {
    if self.phase() == DaemonPhase::Slow {
      self.on_start_failed(StatusLine::NoAnswer { seconds: waited_seconds });
    }
  }

  /// A plain stderr line is remembered for later; a boot refusal fails a booting daemon at once. Only typed status lines are kept, never the text.
  fn on_stderr(&self, chunk: &str) {
    let last_stderr_line = last_non_blank_line(chunk).map(|line| self.status_line_of(line));
    let boot_refusal = last_boot_refusal_line(chunk).map(|line| self.status_line_of(line));
    let mut inner = self.inner.lock().unwrap();
    if last_stderr_line.is_some() {
      inner.last_stderr_line = last_stderr_line;
    }
    let Some(boot_refusal) = boot_refusal else { return };
    inner.boot_refusal = Some(boot_refusal);
    let is_booting = matches!(inner.status.state, DaemonPhase::Starting | DaemonPhase::Slow);
    if is_booting {
      inner.change_phase(DaemonPhase::Failed);
      inner.status.status_line = Some(boot_refusal);
    }
  }

  /// The process is gone: forgets the child (so nothing signals a reaped pid) and fails with the refusal, the last stderr line or the exit code.
  fn on_terminated(&self, exit_code: Option<i32>) {
    let mut inner = self.inner.lock().unwrap();
    inner.child = None;
    let status_line = inner.boot_refusal.or(inner.last_stderr_line).unwrap_or(StatusLine::Exited(exit_code.map(ExitCode)));
    inner.change_phase(DaemonPhase::Failed);
    inner.status.status_line = Some(status_line);
  }
}

#[tauri::command]
pub fn daemon_status(state: State<DaemonState>) -> DaemonStatus {
  state.snapshot(Instant::now())
}

/// Reuses a daemon already answering on 7331, otherwise spawns the bundled one; never blocks the caller.
pub fn start(app: AppHandle) {
  std::thread::spawn(move || boot(&app));
}

/// Stops the sidecar with SIGTERM, then SIGKILL after the grace; leaves a reused daemon alone.
pub fn stop(app: &AppHandle) {
  let state = app.state::<DaemonState>();
  let outcome = stop_daemon(&state, &OsSignals, GRACE_BEFORE_SIGKILL);
  state.record_event(DesktopEvent::DaemonStopped { outcome: outcome.as_ref().map(StopOutcome::as_logged) });
}

/// Writes the daemon's last output and the foreign records still counted to `desktop.log`, then stops the writer; waits at most `LOG_FLUSH_TIMEOUT`. Call it after `stop`.
pub fn flush_log(app: &AppHandle) {
  let Some(daemon_log) = app.state::<DaemonState>().daemon_log() else { return };
  record_foreign_records(&daemon_log);
  daemon_log.close_after_output_ends(LOG_FLUSH_TIMEOUT);
}

/// Writes the foreign records counted so far to the log, when one runs.
pub fn record_foreign_records_of(app: &AppHandle) {
  if let Some(daemon_log) = app.state::<DaemonState>().daemon_log() {
    record_foreign_records(&daemon_log);
  }
}

/// Writes one `foreign_records` line per (level, crate) a third-party `log::` record was counted under since the last call.
fn record_foreign_records(daemon_log: &DesktopLog) {
  for event in event_log::FOREIGN_RECORDS.drain_events() {
    daemon_log.record_event(event);
  }
}

/// Takes the child out of the state once and stops it; returns None when there is nothing to stop.
pub fn stop_daemon(state: &DaemonState, signals: &impl Signals, grace: Duration) -> Option<StopOutcome> {
  let child = state.take_child()?;
  let pid = child.pid;
  state.record_event(DesktopEvent::DaemonStopRequested { pid: Pid(pid) });
  Some(terminate_gracefully(signals, pid, grace, || !signals.is_alive(pid)))
}

fn boot(app: &AppHandle) {
  let state = app.state::<DaemonState>();
  if let Ok(user_home) = app.path().home_dir() {
    let daemon_log = start_daemon_log(&user_home);
    crate::panic_hook::attach_log(daemon_log.clone());
    state.record_daemon_log(daemon_log);
  }
  if reuse_or_spawn(&state, HEALTH_ADDRESS, SHUTTING_DOWN_DAEMON_WAIT, || spawn_sidecar(app)) {
    wait_for_ready(&state, HEALTH_ADDRESS, READY_TIMEOUT, SLOW_START_EXTRA_BUDGET);
  }
}

/// Reuses the daemon answering on `address`, otherwise calls `spawn` once the port is free; true when a daemon was spawned.
/// A port still taken after `shutting_down_wait` fails the start: a second daemon does its boot work before it finds it cannot listen.
fn reuse_or_spawn(state: &DaemonState, address: &str, shutting_down_wait: Duration, spawn: impl FnOnce() -> Result<(), SpawnFailure>) -> bool {
  if reuse_healthy_daemon(state, address) {
    return false;
  }
  wait_while_shutting_down(address, shutting_down_wait);
  if reuse_healthy_daemon(state, address) {
    return false;
  }
  wait_while_port_taken(address, PORT_RELEASE_GRACE);
  let spawned = if is_port_taken(address, PROBE_TIMEOUT) { Err(SpawnFailure::PortStillTaken) } else { spawn() };
  let Err(failure) = spawned else { return true };
  state.record_event(DesktopEvent::DaemonSpawnFailed { failure });
  state.on_start_failed(StatusLine::SpawnFailed(failure));
  state.mark_output_ended();
  false
}

fn reuse_healthy_daemon(state: &DaemonState, address: &str) -> bool {
  let Some(answer) = probe_health(address, PROBE_TIMEOUT) else { return false };
  state.record_event(DesktopEvent::DaemonReused);
  state.on_reused(answer.version);
  state.mark_output_ended();
  true
}

/// Blocks while `address` accepts connections, for at most `total`: a closing daemon releases its port shortly after its last 503.
fn wait_while_port_taken(address: &str, total: Duration) {
  let deadline = Instant::now() + total;
  while Instant::now() < deadline && is_port_taken(address, PROBE_TIMEOUT) {
    std::thread::sleep(READY_POLL_INTERVAL);
  }
}

/// True when some process accepts connections on `address`, whatever it answers.
fn is_port_taken(address: &str, timeout: Duration) -> bool {
  address.parse::<SocketAddr>().is_ok_and(|socket_address| TcpStream::connect_timeout(&socket_address, timeout).is_ok())
}

/// Polls `/health` for `ready_timeout`, then keeps polling for `extra_budget` in the Slow state; Failed only comes from the process side.
fn wait_for_ready(state: &DaemonState, address: &str, ready_timeout: Duration, extra_budget: Duration) {
  let is_awaiting = || state.is_awaiting_health();
  if let Some(answer) = wait_until_healthy(address, ready_timeout, is_awaiting) {
    state.on_health_answered(answer.version);
    return;
  }
  state.on_slow();
  if let Some(answer) = wait_until_healthy(address, extra_budget, is_awaiting) {
    state.on_health_answered(answer.version);
    return;
  }
  state.on_gave_up_waiting((ready_timeout + extra_budget).as_secs());
}

/// Returns the sidecar's environment: the parent's without OPENFLEET_PORT (the probe and the CSP are fixed on 7331), with the repaired PATH and the stdin-EOF shutdown switch.
pub fn sidecar_env(parent_env: impl IntoIterator<Item = (String, String)>, repaired_path: &str) -> HashMap<String, String> {
  let mut env: HashMap<String, String> = parent_env.into_iter().filter(|(name, _)| name != PORT_VARIABLE).collect();
  env.insert("PATH".to_string(), repaired_path.to_string());
  env.insert(EXIT_ON_STDIN_EOF_VARIABLE.to_string(), "1".to_string());
  env
}

fn spawn_sidecar(app: &AppHandle) -> Result<(), SpawnFailure> {
  let state = app.state::<DaemonState>();
  let user_home = app.path().home_dir().map_err(|error| spawn_failure_of_tauri(&state, &error))?;
  let resource_dir = app.path().resource_dir().map_err(|error| spawn_failure_of_tauri(&state, &error))?;
  let daemon_script = resource_dir.join("resources/daemon/daemon.mjs");
  if !daemon_script.exists() {
    return Err(SpawnFailure::BundleNotFound(class_of_missing_bundle(&daemon_script, &user_home)));
  }
  let Some(daemon_log) = state.daemon_log() else { return Err(SpawnFailure::Io(IoFailure::of(&io::Error::from(io::ErrorKind::NotFound)))) };
  let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
  let repaired_path = repair_path(|| run_login_shell(&shell, LOGIN_SHELL_TIMEOUT), &user_home.to_string_lossy());
  state.record_event(DesktopEvent::PathRepaired { source: repaired_path.source.as_logged() });
  let environment = sidecar_env(std::env::vars(), &repaired_path.path);

  let sidecar = app.shell().sidecar("node").map_err(|error| spawn_failure_of_shell(&state, &error))?;
  let (events, child) = sidecar
    .args([daemon_script.to_string_lossy().to_string()])
    .env_clear()
    .envs(environment)
    .spawn()
    .map_err(|error| spawn_failure_of_shell(&state, &error))?;
  state.record_spawn(RunningChild::of_sidecar(child), repaired_path, Instant::now());
  let app_for_events = app.clone();
  tauri::async_runtime::spawn(async move { pipe_daemon_output(app_for_events, events, daemon_log).await });
  Ok(())
}

fn class_of_missing_bundle(daemon_script: &Path, user_home: &Path) -> PathClass {
  let openfleet_home = openfleet_home_dir(std::env::var("OPENFLEET_HOME").ok(), user_home);
  let logs_folder = logs_dir(std::env::var("OPENFLEET_HOME").ok(), user_home);
  let token_path = admin_token_path(std::env::var("OPENFLEET_HOME").ok(), user_home);
  let known_paths = KnownPaths { openfleet_home: &openfleet_home, logs_dir: &logs_folder, admin_token: &token_path, daemon_bundle: daemon_script, user_home };
  PathClass::classify(daemon_script, &known_paths)
}

/// The io kind and OS error number when the error wraps an `io::Error`; otherwise the length and tag of its text.
fn spawn_failure_of_tauri(state: &DaemonState, error: &tauri::Error) -> SpawnFailure {
  match error {
    tauri::Error::Io(io_error) => SpawnFailure::Io(IoFailure::of(io_error)),
    other => SpawnFailure::Unclassified(state.opaque(other.to_string().as_bytes())),
  }
}

fn spawn_failure_of_shell(state: &DaemonState, error: &tauri_plugin_shell::Error) -> SpawnFailure {
  match error {
    tauri_plugin_shell::Error::Io(io_error) => SpawnFailure::Io(IoFailure::of(io_error)),
    other => SpawnFailure::Unclassified(state.opaque(other.to_string().as_bytes())),
  }
}

/// Starts the writer that appends the desktop's events and the projected sidecar output to `<OPENFLEET_HOME or ~/.openfleet>/logs/desktop.log`.
fn start_daemon_log(user_home: &Path) -> DesktopLog {
  let openfleet_home = openfleet_home_dir(std::env::var("OPENFLEET_HOME").ok(), user_home);
  let daemon_log = start_on_disk(&openfleet_home, unix_seconds_now);
  daemon_log.record_event(DesktopEvent::WriterHeader { started: started_at_now() });
  daemon_log
}

fn started_at_now() -> event_log::Ts {
  event_log::Ts::from_unix_seconds(unix_seconds_now()).unwrap_or_else(|| event_log::Ts::from_unix_seconds(0).expect("the epoch is a valid timestamp"))
}

fn unix_seconds_now() -> u64 {
  SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_secs())
}

/// Answers one secret request of the daemon off the event loop: the keychain call may wait for the user, and the answer waits at most `KEYCHAIN_WAIT`.
/// The answer is written to the stdin of the daemon that runs now; the request id lets a newer daemon ignore the answer to an older one's request.
fn answer_secret_request(app: AppHandle, request_text: String) {
  std::thread::spawn(move || {
    let Some(request) = secret_channel::parse_request(&request_text) else { return };
    let answer = secret_channel::answer_request_within(request, std::sync::Arc::new(MacKeychain), secret_channel::KEYCHAIN_WAIT);
    app.state::<DaemonState>().write_to_daemon(answer.as_bytes());
  });
}

async fn pipe_daemon_output(app: AppHandle, mut events: tauri::async_runtime::Receiver<CommandEvent>, daemon_log: DesktopLog) {
  let state = app.state::<DaemonState>();
  let mut secret_lines = SecretLineFilter::default();
  while let Some(event) = events.recv().await {
    match event {
      CommandEvent::Stdout(bytes) => {
        let filtered = secret_lines.feed(&bytes);
        if !filtered.passthrough.is_empty() {
          daemon_log.ingest_daemon_chunk(Stream::Out, &filtered.passthrough);
        }
        filtered.requests.into_iter().for_each(|request_text| answer_secret_request(app.clone(), request_text));
      }
      CommandEvent::Stderr(bytes) => {
        daemon_log.ingest_daemon_chunk(Stream::Err, &bytes);
        state.on_stderr(&String::from_utf8_lossy(&bytes));
      }
      CommandEvent::Error(reason) => daemon_log.record_event(DesktopEvent::SidecarFailed { reason: daemon_log.opaque(reason.as_bytes()) }),
      CommandEvent::Terminated(payload) => {
        daemon_log.record_event(DesktopEvent::DaemonExited { code: payload.code.map(ExitCode) });
        state.on_terminated(payload.code);
      }
      _ => {}
    }
  }
  daemon_log.mark_output_ended();
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::daemon_status_line::RefusalReason;
  use crate::event_log::synthetic_tokens::github_token;
  use std::path::PathBuf;
  use crate::log_file::RotatingLog;
  use std::cell::RefCell;
  use std::io::{BufRead, BufReader};
  use std::net::TcpListener;
  use std::process::{Child, Command, Stdio};
  use std::sync::atomic::{AtomicBool, Ordering};
  use std::sync::Arc;

  const SHORT: Duration = Duration::from_millis(300);
  const PID: u32 = 4242;

  fn serve_once(response: &'static str) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    std::thread::spawn(move || {
      if let Ok((mut stream, _)) = listener.accept() {
        let mut request = [0u8; 512];
        let _ = stream.read(&mut request);
        let _ = stream.write_all(response.as_bytes());
      }
    });
    address
  }

  fn serve_always(response: &'static str) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    std::thread::spawn(move || {
      while let Ok((mut stream, _)) = listener.accept() {
        let mut request = [0u8; 512];
        let _ = stream.read(&mut request);
        let _ = stream.write_all(response.as_bytes());
      }
    });
    address
  }

  /// Answers 200 only to `GET /health`, 404 to anything else.
  fn serve_health_only(body: &'static str) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    std::thread::spawn(move || {
      if let Ok((mut stream, _)) = listener.accept() {
        let mut request = [0u8; 512];
        let read = stream.read(&mut request).unwrap_or(0);
        let is_health_request = request[..read].starts_with(b"GET /health HTTP/1.1\r\n");
        let response = if is_health_request { format!("HTTP/1.1 200 OK\r\n\r\n{body}") } else { "HTTP/1.1 404 Not Found\r\n\r\n".to_string() };
        let _ = stream.write_all(response.as_bytes());
      }
    });
    address
  }

  fn closed_address() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().to_string()
  }

  fn spawn_shell(script: &str) -> Child {
    let mut child = Command::new("/bin/sh").args(["-c", script]).stdout(Stdio::piped()).spawn().unwrap();
    let mut announced_ready = String::new();
    BufReader::new(child.stdout.as_mut().unwrap()).read_line(&mut announced_ready).unwrap();
    child
  }

  fn state_with_a_spawned_child() -> DaemonState {
    let state = DaemonState::new();
    let repaired = RepairedPath { path: "/a:/b".to_string(), source: PathSource::Shell };
    state.record_spawn(RunningChild::holding(PID, ()), repaired, Instant::now());
    state
  }

  #[derive(Default)]
  struct RecordingSignals {
    sent: RefCell<Vec<(u32, i32)>>,
    is_alive_answers: RefCell<Vec<bool>>,
  }

  impl RecordingSignals {
    fn answering_alive(answers: Vec<bool>) -> Self {
      Self { sent: RefCell::default(), is_alive_answers: RefCell::new(answers) }
    }
  }

  impl Signals for RecordingSignals {
    fn send(&self, pid: u32, signal: i32) -> bool {
      self.sent.borrow_mut().push((pid, signal));
      if signal == NO_SIGNAL {
        let mut answers = self.is_alive_answers.borrow_mut();
        return if answers.is_empty() { false } else { answers.remove(0) };
      }
      true
    }
  }

  #[test]
  fn serializes_a_failed_status_with_camel_case_keys() {
    let status = DaemonStatus { status_line: Some(StatusLine::Exited(Some(ExitCode(1)))), path_source: Some(PathSource::Fallback), state: DaemonPhase::Failed, ..DaemonStatus::starting() };

    let json = serde_json::to_string(&status).unwrap();

    assert_eq!(json, r#"{"state":"failed","lastLine":"the daemon exited with code 1","lastLineKind":"exited","pathSource":"fallback"}"#);
  }

  #[test]
  fn serializes_the_reason_of_a_catalogued_refusal() {
    let status = DaemonStatus { status_line: Some(StatusLine::BootRefusal(RefusalReason::PortInUse)), state: DaemonPhase::Failed, ..DaemonStatus::starting() };

    let json = serde_json::to_string(&status).unwrap();

    assert_eq!(json, format!(r#"{{"state":"failed","lastLine":"{PORT_IN_USE_COPY}","lastLineKind":"boot_refusal","refusalReason":"port_in_use"}}"#));
  }

  #[test]
  fn omits_the_optional_keys_of_a_starting_status() {
    assert_eq!(serde_json::to_string(&DaemonStatus::starting()).unwrap(), r#"{"state":"starting"}"#);
  }

  #[test]
  fn serializes_the_reused_and_slow_states() {
    let reused = DaemonStatus { state: DaemonPhase::Reused, daemon_version: Some(DaemonVersion::parse("1.2.3")), ..DaemonStatus::starting() };
    let slow = DaemonStatus { state: DaemonPhase::Slow, started_seconds_ago: Some(20), path_source: Some(PathSource::Fallback), ..DaemonStatus::starting() };

    assert_eq!(serde_json::to_string(&reused).unwrap(), r#"{"state":"reused","daemonVersion":"1.2.3"}"#);
    assert_eq!(serde_json::to_string(&slow).unwrap(), r#"{"state":"slow","pathSource":"fallback","startedSecondsAgo":20}"#);
  }

  #[test]
  fn keeps_the_last_non_blank_line_of_a_chunk() {
    assert_eq!(last_non_blank_line("first\nopenfleet: refusing to start\n\n  \n"), Some("openfleet: refusing to start"));
    assert_eq!(last_non_blank_line("\n \n"), None);
    assert_eq!(last_non_blank_line(""), None);
  }

  #[test]
  fn probe_sees_a_daemon_answering_200() {
    let address = serve_once("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"ok\":true}");

    assert!(probe_health(&address, PROBE_TIMEOUT).is_some());
  }

  #[test]
  fn probe_reads_the_daemon_version_from_the_health_body() {
    let address = serve_once("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"ok\":true,\"version\":\"0.4.2\"}");

    assert_eq!(probe_health(&address, PROBE_TIMEOUT), Some(HealthAnswer { version: Some(DaemonVersion::parse("0.4.2")) }));
  }

  #[test]
  fn probe_reports_no_version_when_the_body_carries_none() {
    let address = serve_once("HTTP/1.1 200 OK\r\n\r\nnot json");

    assert_eq!(probe_health(&address, PROBE_TIMEOUT), Some(HealthAnswer { version: None }));
  }

  #[test]
  fn a_hostile_health_version_never_reaches_the_issue_url() {
    let token_shaped_value = github_token();
    let hostile_versions = [token_shaped_value.clone(), format!("1.2.3-{token_shaped_value}"), format!("0.2.0 {token_shaped_value}")];

    for hostile_version in hostile_versions {
      let response: &'static str = Box::leak(format!("HTTP/1.1 200 OK\r\n\r\n{{\"version\":\"{hostile_version}\"}}").into_boxed_str());
      let address = serve_once(response);
      let answer = probe_health(&address, PROBE_TIMEOUT).unwrap();
      let report = crate::issue_report::IssueReport {
        app_version: "0.2.0".to_string(),
        daemon_version: answer.version,
        daemon_state: "ready".to_string(),
        macos_version: "15.4".to_string(),
        arch: "aarch64".to_string(),
        log_lines: vec![],
        user_home: "/Users/jdoe".to_string(),
      };

      let url = crate::issue_report::issue_url(&report);

      assert!(!url.contains(&token_shaped_value), "the hostile version reached the URL: {hostile_version}");
      assert!(url.contains("Daemon%20version%3A%20unrecognised"), "{url}");
    }
  }

  #[test]
  fn probe_asks_for_get_health() {
    let address = serve_health_only("{\"version\":\"1\"}");

    assert!(probe_health(&address, PROBE_TIMEOUT).is_some());
  }

  #[test]
  fn probe_rejects_a_server_answering_500() {
    let address = serve_once("HTTP/1.1 500 Internal Server Error\r\n\r\n");

    assert!(probe_health(&address, PROBE_TIMEOUT).is_none());
  }

  #[test]
  fn probe_rejects_a_failure_that_merely_mentions_200() {
    let address = serve_once("HTTP/1.1 503 Service Unavailable\r\n\r\nretry after 200 ms");

    assert!(probe_health(&address, PROBE_TIMEOUT).is_none());
  }

  #[test]
  fn probe_does_not_take_a_shutting_down_daemon_for_a_live_one() {
    let address = serve_once("HTTP/1.1 503 Service Unavailable\r\n\r\n{\"ok\":false,\"status\":\"shutting_down\"}");

    assert!(probe_health(&address, PROBE_TIMEOUT).is_none());
  }

  #[test]
  fn a_503_shutting_down_answer_is_recognised_as_shutting_down() {
    let address = serve_once("HTTP/1.1 503 Service Unavailable\r\n\r\n{\"ok\":false,\"status\":\"shutting_down\"}");

    assert!(is_shutting_down(&address, PROBE_TIMEOUT));
  }

  #[test]
  fn a_200_answer_and_a_closed_port_are_not_shutting_down() {
    assert!(!is_shutting_down(&serve_once("HTTP/1.1 200 OK\r\n\r\n{\"ok\":true}"), PROBE_TIMEOUT));
    assert!(!is_shutting_down(&closed_address(), PROBE_TIMEOUT));
  }

  #[test]
  fn waiting_for_a_shutting_down_daemon_returns_once_it_stops_answering() {
    let address = serve_once("HTTP/1.1 503 Service Unavailable\r\n\r\n{\"ok\":false,\"status\":\"shutting_down\"}");
    let started = Instant::now();

    wait_while_shutting_down(&address, Duration::from_secs(30));

    assert!(started.elapsed() < Duration::from_secs(5));
  }

  #[test]
  fn waiting_for_a_shutting_down_daemon_gives_up_after_the_total_delay() {
    let address = serve_always("HTTP/1.1 503 Service Unavailable\r\n\r\n{\"ok\":false,\"status\":\"shutting_down\"}");
    let started = Instant::now();

    wait_while_shutting_down(&address, SHORT);

    assert!(started.elapsed() >= SHORT);
    assert!(started.elapsed() < Duration::from_secs(3));
  }

  #[test]
  fn waiting_returns_at_once_when_nothing_is_shutting_down() {
    let started = Instant::now();

    wait_while_shutting_down(&closed_address(), Duration::from_secs(30));

    assert!(started.elapsed() < Duration::from_secs(2));
  }

  const SHUTTING_DOWN_ANSWER: &str = "HTTP/1.1 503 Service Unavailable\r\n\r\n{\"ok\":false,\"status\":\"shutting_down\"}";
  const PORT_STILL_TAKEN_COPY: &str = "the daemon was not started: port 7331 is still in use (an existing daemon still shutting down, or another program): quit OpenFleet, wait or stop that process, then open it again";

  /// Answers each response in turn, then closes the port.
  fn serve_then_free(responses: Vec<&'static str>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    std::thread::spawn(move || {
      for response in responses {
        let Ok((mut stream, _)) = listener.accept() else { return };
        let mut request = [0u8; 512];
        let _ = stream.read(&mut request);
        let _ = stream.write_all(response.as_bytes());
      }
    });
    address
  }

  /// Runs the launch decision against `address` and returns the resulting status and whether a daemon was spawned.
  fn launch_against(address: &str, shutting_down_wait: Duration) -> (DaemonStatus, bool) {
    let state = DaemonState::new();
    let mut has_spawned = false;
    reuse_or_spawn(&state, address, shutting_down_wait, || {
      has_spawned = true;
      Ok(())
    });
    (state.snapshot(Instant::now()), has_spawned)
  }

  #[test]
  fn a_daemon_still_shutting_down_after_the_wait_gets_no_second_daemon_and_says_why() {
    let address = serve_always(SHUTTING_DOWN_ANSWER);

    let (status, has_spawned) = launch_against(&address, SHORT);

    assert!(!has_spawned);
    assert_eq!(status.state, DaemonPhase::Failed);
    assert_eq!(status.last_line().as_deref(), Some(PORT_STILL_TAKEN_COPY));
  }

  #[test]
  fn another_program_holding_the_port_gets_no_daemon_and_says_why() {
    let address = serve_always("HTTP/1.1 404 Not Found\r\n\r\n");

    let (status, has_spawned) = launch_against(&address, SHORT);

    assert!(!has_spawned);
    assert_eq!(status.last_line().as_deref(), Some(PORT_STILL_TAKEN_COPY));
  }

  #[test]
  fn a_daemon_that_frees_the_port_in_time_is_replaced_by_a_new_one() {
    let address = serve_then_free(vec![SHUTTING_DOWN_ANSWER; 3]);

    let (status, has_spawned) = launch_against(&address, Duration::from_secs(30));

    assert!(has_spawned);
    assert_eq!(status.state, DaemonPhase::Starting);
  }

  /// Answers `response` to every request for `open_for`, then closes the port.
  fn serve_for(response: &'static str, open_for: Duration) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    listener.set_nonblocking(true).unwrap();
    std::thread::spawn(move || {
      let closes_at = Instant::now() + open_for;
      while Instant::now() < closes_at {
        let Ok((mut stream, _)) = listener.accept() else {
          std::thread::sleep(Duration::from_millis(10));
          continue;
        };
        let _ = stream.set_nonblocking(false);
        let mut request = [0u8; 512];
        let _ = stream.read(&mut request);
        let _ = stream.write_all(response.as_bytes());
      }
    });
    address
  }

  #[test]
  fn a_daemon_that_frees_the_port_just_after_the_wait_is_replaced_by_a_new_one() {
    let address = serve_for(SHUTTING_DOWN_ANSWER, SHORT * 4);

    let (status, has_spawned) = launch_against(&address, SHORT);

    assert!(has_spawned);
    assert_eq!(status.state, DaemonPhase::Starting);
  }

  #[test]
  fn a_daemon_that_answers_healthy_after_the_wait_is_reused() {
    let address = serve_then_free(vec![SHUTTING_DOWN_ANSWER, SHUTTING_DOWN_ANSWER, "HTTP/1.1 200 OK\r\n\r\n{\"version\":\"9.9.9\"}", "HTTP/1.1 200 OK\r\n\r\n{\"version\":\"9.9.9\"}"]);

    let (status, has_spawned) = launch_against(&address, SHORT * 2);

    assert!(!has_spawned);
    assert_eq!(status.state, DaemonPhase::Reused);
  }

  #[test]
  fn probe_finds_nothing_on_a_closed_port() {
    assert!(probe_health(&closed_address(), PROBE_TIMEOUT).is_none());
  }

  #[test]
  fn probe_gives_up_on_a_server_that_never_answers() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let started = Instant::now();

    let answered = probe_health(&address, SHORT);

    assert!(answered.is_none());
    assert!(started.elapsed() < Duration::from_secs(2));
  }

  #[test]
  fn wait_returns_as_soon_as_the_daemon_answers() {
    let address = serve_once("HTTP/1.1 200 OK\r\n\r\n");

    assert!(wait_until_healthy(&address, Duration::from_secs(5), || true).is_some());
  }

  #[test]
  fn wait_gives_up_after_the_total_delay() {
    let started = Instant::now();

    let answered = wait_until_healthy(&closed_address(), SHORT, || true);

    assert!(answered.is_none());
    assert!(started.elapsed() < Duration::from_secs(2));
  }

  #[test]
  fn wait_stops_at_once_when_the_caller_stops_waiting() {
    let started = Instant::now();

    let answered = wait_until_healthy(&closed_address(), Duration::from_secs(30), || false);

    assert!(answered.is_none());
    assert!(started.elapsed() < Duration::from_secs(2));
  }

  #[test]
  fn terminate_sends_sigterm_first_and_nothing_else_when_the_process_exits() {
    let signals = RecordingSignals::default();

    let outcome = terminate_gracefully(&signals, PID, Duration::from_secs(5), || true);

    assert_eq!(outcome, StopOutcome::ExitedOnSigterm);
    assert_eq!(*signals.sent.borrow(), vec![(PID, libc::SIGTERM)]);
  }

  #[test]
  fn terminate_sends_sigkill_after_the_grace_when_the_process_stays() {
    let signals = RecordingSignals::default();

    let outcome = terminate_gracefully(&signals, PID, Duration::ZERO, || false);

    assert_eq!(outcome, StopOutcome::KilledAfterGrace);
    assert_eq!(*signals.sent.borrow(), vec![(PID, libc::SIGTERM), (PID, libc::SIGKILL)]);
  }

  #[test]
  fn terminate_re_checks_once_after_the_grace_before_sending_sigkill() {
    let signals = RecordingSignals::default();
    let mut checks = 0;

    let outcome = terminate_gracefully(&signals, PID, Duration::ZERO, || {
      checks += 1;
      true
    });

    assert_eq!(outcome, StopOutcome::ExitedOnSigterm);
    assert_eq!(checks, 1);
    assert_eq!(*signals.sent.borrow(), vec![(PID, libc::SIGTERM)]);
  }

  #[test]
  fn liveness_is_asked_with_the_null_signal() {
    let signals = RecordingSignals::answering_alive(vec![true, false]);

    assert!(signals.is_alive(PID));
    assert!(!signals.is_alive(PID));
    assert_eq!(*signals.sent.borrow(), vec![(PID, 0), (PID, 0)]);
  }

  #[test]
  fn a_real_process_receives_sigterm_and_gets_to_run_its_handler() {
    let marker = std::env::temp_dir().join(format!("openfleet-sigterm-{}", std::process::id()));
    let script = format!("trap 'echo terminated > {}; exit 0' TERM; echo ready; while :; do sleep 0.1; done", marker.display());
    let mut child = spawn_shell(&script);
    let pid = child.id();

    let outcome = terminate_gracefully(&OsSignals, pid, Duration::from_secs(5), || child.try_wait().unwrap().is_some());

    assert_eq!(outcome, StopOutcome::ExitedOnSigterm);
    assert_eq!(std::fs::read_to_string(&marker).unwrap().trim(), "terminated");
    let _ = std::fs::remove_file(&marker);
  }

  #[test]
  fn a_real_process_that_ignores_sigterm_is_killed_after_the_grace() {
    let mut child = spawn_shell("trap '' TERM; echo ready; while :; do sleep 1; done");
    let pid = child.id();
    let started = Instant::now();

    let outcome = terminate_gracefully(&OsSignals, pid, SHORT, || child.try_wait().unwrap().is_some());

    assert_eq!(outcome, StopOutcome::KilledAfterGrace);
    assert!(started.elapsed() >= SHORT);
    assert!(child.wait().is_ok());
  }

  #[test]
  fn reports_whether_a_process_is_alive() {
    let mut child = spawn_shell("echo ready; exec sleep 30");
    let pid = child.id();
    assert!(is_process_alive(pid));

    child.kill().unwrap();
    child.wait().unwrap();

    assert!(!is_process_alive(pid));
  }

  #[test]
  fn stop_signals_the_child_once_and_a_second_stop_does_nothing() {
    let state = state_with_a_spawned_child();
    let signals = RecordingSignals::answering_alive(vec![false]);

    let first = stop_daemon(&state, &signals, Duration::from_secs(5));
    let second = stop_daemon(&state, &signals, Duration::from_secs(5));

    assert_eq!(first, Some(StopOutcome::ExitedOnSigterm));
    assert_eq!(second, None);
    assert_eq!(signals.sent.borrow().iter().filter(|(_, signal)| *signal == libc::SIGTERM).count(), 1);
  }

  #[test]
  fn stop_escalates_to_sigkill_when_the_daemon_is_still_alive_after_the_grace() {
    let state = state_with_a_spawned_child();
    let signals = RecordingSignals::answering_alive(vec![true]);

    let outcome = stop_daemon(&state, &signals, Duration::ZERO);

    assert_eq!(outcome, Some(StopOutcome::KilledAfterGrace));
    assert_eq!(*signals.sent.borrow().last().unwrap(), (PID, libc::SIGKILL));
  }

  struct DropFlag(Arc<AtomicBool>);

  impl Drop for DropFlag {
    fn drop(&mut self) {
      self.0.store(true, Ordering::SeqCst);
    }
  }

  struct RecordingInput(Arc<Mutex<Vec<u8>>>);

  impl SidecarInput for RecordingInput {
    fn write_all(&mut self, bytes: &[u8]) -> bool {
      self.0.lock().unwrap().extend_from_slice(bytes);
      true
    }
  }

  #[test]
  fn writes_a_line_to_the_stdin_of_the_running_sidecar_and_refuses_when_none_runs() {
    let state = DaemonState::new();
    let written = Arc::new(Mutex::new(Vec::new()));
    let refused_without_a_child = !state.write_to_daemon(b"line\n");
    state.record_spawn(RunningChild { pid: PID, stdin: Box::new(RecordingInput(written.clone())) }, RepairedPath { path: "/a".to_string(), source: PathSource::Shell }, Instant::now());

    let reached_the_child = state.write_to_daemon(b"line\n");

    assert!(refused_without_a_child);
    assert!(reached_the_child);
    assert_eq!(written.lock().unwrap().as_slice(), b"line\n");
  }

  fn state_holding_a_stdin_holder() -> (DaemonState, Arc<AtomicBool>) {
    let dropped = Arc::new(AtomicBool::new(false));
    let state = DaemonState::new();
    let repaired = RepairedPath { path: "/a:/b".to_string(), source: PathSource::Shell };
    state.record_spawn(RunningChild::holding(PID, DropFlag(dropped.clone())), repaired, Instant::now());
    (state, dropped)
  }

  #[test]
  fn the_stdin_holder_lives_as_long_as_the_state_keeps_the_child() {
    let (state, dropped) = state_holding_a_stdin_holder();

    assert!(!dropped.load(Ordering::SeqCst));
    drop(state);
    assert!(dropped.load(Ordering::SeqCst));
  }

  #[test]
  fn the_stdin_holder_is_released_when_the_daemon_terminates() {
    let (state, dropped) = state_holding_a_stdin_holder();

    state.on_terminated(Some(0));

    assert!(dropped.load(Ordering::SeqCst));
  }

  struct SignalsWatchingTheHolder(Arc<AtomicBool>, RefCell<Vec<bool>>);

  impl Signals for SignalsWatchingTheHolder {
    fn send(&self, _pid: u32, _signal: i32) -> bool {
      self.1.borrow_mut().push(self.0.load(Ordering::SeqCst));
      false
    }
  }

  #[test]
  fn stop_keeps_the_stdin_holder_open_until_the_daemon_is_signalled_and_gone() {
    let (state, dropped) = state_holding_a_stdin_holder();
    let signals = SignalsWatchingTheHolder(dropped.clone(), RefCell::default());

    stop_daemon(&state, &signals, Duration::from_secs(5));

    assert!(signals.1.borrow().iter().all(|holder_already_dropped| !holder_already_dropped));
    assert!(dropped.load(Ordering::SeqCst));
  }

  #[test]
  fn stop_sends_no_signal_to_a_daemon_that_already_terminated() {
    let state = state_with_a_spawned_child();
    state.on_terminated(Some(1));
    let signals = RecordingSignals::default();

    let outcome = stop_daemon(&state, &signals, Duration::from_secs(5));

    assert_eq!(outcome, None);
    assert!(signals.sent.borrow().is_empty());
  }

  #[test]
  fn stop_sends_no_signal_when_the_daemon_was_reused() {
    let state = DaemonState::new();
    state.on_reused(Some(DaemonVersion::parse("1.0.0")));
    let signals = RecordingSignals::default();

    assert_eq!(stop_daemon(&state, &signals, Duration::from_secs(5)), None);
    assert!(signals.sent.borrow().is_empty());
  }

  #[test]
  fn a_plain_stderr_warning_never_fails_a_booting_daemon() {
    let state = state_with_a_spawned_child();

    state.on_stderr("(node:1) ExperimentalWarning: something\n");

    assert_eq!(state.snapshot(Instant::now()).state, DaemonPhase::Starting);
    assert!(state.is_awaiting_health());
  }

  const PORT_IN_USE_REFUSAL: &str = "openfleet: refusing to boot: port 7331 is already in use (stop the other process or set OPENFLEET_PORT)";
  const PORT_IN_USE_COPY: &str = "the daemon refused to boot: its port is already in use: stop the other process, then check again";
  const UNLISTED_REFUSAL_COPY_START: &str = "the daemon refused to boot: for an unlisted reason ([text:";
  const SAVE_A_BUNDLE: &str = "Settings → Diagnostics → Export diagnostics bundle";

  #[test]
  fn a_boot_refusal_line_fails_the_daemon_with_its_catalogued_reason() {
    let state = state_with_a_spawned_child();

    state.on_stderr(&format!("warn first\n{PORT_IN_USE_REFUSAL}\ntrailing noise\n"));

    let status = state.snapshot(Instant::now());
    assert_eq!(status.state, DaemonPhase::Failed);
    assert_eq!(status.last_line().as_deref(), Some(PORT_IN_USE_COPY));
    assert!(!state.is_awaiting_health());
  }

  #[test]
  fn a_termination_reports_the_refusal_over_a_later_stderr_line() {
    let state = state_with_a_spawned_child();
    state.on_stderr("openfleet: refusing to boot: schema is newer\n");
    state.on_stderr("some cleanup message\n");

    state.on_terminated(Some(1));

    let last_line = state.snapshot(Instant::now()).last_line().unwrap();
    assert!(last_line.starts_with(UNLISTED_REFUSAL_COPY_START), "{last_line}");
    assert!(!last_line.contains("schema"), "{last_line}");
  }

  const PAST_THE_LARGEST_LENGTH_BUCKET: usize = (1 << 26) + 1;

  #[test]
  fn a_stderr_line_past_the_largest_bucket_shows_a_bucket_inside_the_grammar() {
    let state = state_with_a_spawned_child();
    state.on_stderr(&"a".repeat(PAST_THE_LARGEST_LENGTH_BUCKET));

    state.on_terminated(Some(1));

    let status = state.snapshot(Instant::now());
    assert_eq!(status.last_line(), Some(format!("the daemon wrote an unrecognised error ([text:67108864]); {SAVE_A_BUNDLE}")));
  }

  #[test]
  fn a_spawn_failure_text_past_the_largest_bucket_is_logged_as_a_spawn_failure() {
    let (state, daemon_log, fs) = state_writing_to_a_log();
    let failure = SpawnFailure::Unclassified(state.opaque(&vec![b'a'; PAST_THE_LARGEST_LENGTH_BUCKET]));

    state.record_event(DesktopEvent::DaemonSpawnFailed { failure });

    let lines = stored_lines(&daemon_log, &fs);
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].contains("daemon_spawn_failed") && lines[0].ends_with("text=[text:67108864]"), "{lines:?}");
  }

  #[test]
  fn a_termination_reports_the_last_stderr_line_as_an_unrecognised_error() {
    let state = state_with_a_spawned_child();
    state.on_stderr("Error: boom\n");

    state.on_terminated(Some(1));

    let status = state.snapshot(Instant::now());
    assert_eq!(status.state, DaemonPhase::Failed);
    assert_eq!(status.last_line(), Some(format!("the daemon wrote an unrecognised error ([text:16]); {SAVE_A_BUNDLE}")));
  }

  #[test]
  fn a_termination_after_a_node_fatal_marker_says_so_without_the_marker_text() {
    let state = state_with_a_spawned_child();
    state.on_stderr("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n");

    state.on_terminated(Some(134));

    assert_eq!(state.snapshot(Instant::now()).last_line(), Some(format!("the daemon stopped on a fatal Node.js error; {SAVE_A_BUNDLE}")));
  }

  #[test]
  fn a_termination_without_output_reports_the_exit_code() {
    let state = state_with_a_spawned_child();

    state.on_terminated(Some(3));

    assert_eq!(state.snapshot(Instant::now()).last_line().as_deref(), Some("the daemon exited with code 3"));
  }

  #[test]
  fn a_termination_by_a_signal_says_so() {
    let state = state_with_a_spawned_child();

    state.on_terminated(None);

    assert_eq!(state.snapshot(Instant::now()).last_line().as_deref(), Some("the daemon was stopped by a signal"));
  }

  // ---- S1: no daemon text reaches the status line ----

  const LEAK_WINDOW_BYTES: usize = 12;

  fn leaks_a_window_of(shown: &str, secret: &str) -> bool {
    let secret = secret.as_bytes();
    let window_bytes = LEAK_WINDOW_BYTES.min(secret.len());
    secret.windows(window_bytes).any(|window| shown.as_bytes().windows(window_bytes).any(|shown_window| shown_window == window))
  }

  fn hostile_secrets() -> Vec<String> {
    use crate::event_log::synthetic_tokens::{aws_key_id, body, jwt, openai_key, token, TokenShape};
    let free_text_secret = body(b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", 32, 9);
    vec![github_token(), aws_key_id(), openai_key(), jwt(20, 5), token(TokenShape::SlackBot, 24, 3), free_text_secret]
  }

  fn hostile_stderr_lines(secret: &str) -> Vec<String> {
    vec![
      secret.to_string(),
      format!("{secret} failed to start"),
      format!("Error: token: {secret}"),
      format!("{}{secret}", "x".repeat(199)),
      format!("openfleet: refusing to boot: {secret}"),
      format!("openfleet: refusing to boot: {secret} (stop the other process or set OPENFLEET_PORT)"),
      format!("FATAL ERROR: {secret}"),
    ]
  }

  #[test]
  fn a_token_shaped_daemon_line_never_reaches_the_status_line_or_its_json() {
    for secret in hostile_secrets() {
      for hostile_line in hostile_stderr_lines(&secret) {
        let state = state_with_a_spawned_child();

        state.on_stderr(&format!("{hostile_line}\n"));
        state.on_terminated(Some(1));

        let status = state.snapshot(Instant::now());
        let shown = status.last_line().unwrap_or_default();
        let json = serde_json::to_string(&status).unwrap();
        assert!(!leaks_a_window_of(&shown, &secret), "{hostile_line:?} showed {shown:?}");
        assert!(!leaks_a_window_of(&json, &secret), "{hostile_line:?} serialised {json:?}");
      }
    }
  }

  const STATUS_LINE_COPY_STARTS: [&str; 3] = ["the daemon refused to boot: ", "the daemon stopped on a fatal Node.js error", "the daemon wrote an unrecognised error ([text:"];

  /// The item as the whole line, before text, after text, after 199 characters and after the boot refusal prefix.
  fn stderr_lines_around(text: &str) -> Vec<String> {
    vec![
      text.to_string(),
      format!("{text} failed to start"),
      format!("Error: {text}"),
      format!("{}{text}", "x".repeat(199)),
      format!("openfleet: refusing to boot: {text}"),
    ]
  }

  #[test]
  fn no_corpus_item_reaches_the_status_line_wherever_it_sits_in_a_stderr_line() {
    use crate::event_log::hostile_corpus::{all_hostile_items, leaked_form_in};
    for item in all_hostile_items() {
      for hostile_line in stderr_lines_around(&item.text) {
        let state = state_with_a_spawned_child();

        state.on_stderr(&format!("{hostile_line}\n"));
        state.on_terminated(Some(1));

        let status = state.snapshot(Instant::now());
        let shown = status.last_line().unwrap_or_default();
        let json = serde_json::to_string(&status).unwrap();
        let shows_only_fixed_copy = STATUS_LINE_COPY_STARTS.iter().any(|copy_start| shown.starts_with(copy_start));
        assert_eq!(leaked_form_in(&[shown.clone(), json], &item.secret), None, "{}", item.name);
        assert!(shows_only_fixed_copy, "{}: {shown}", item.name);
      }
    }
  }

  fn health_answer_reporting(version: &str) -> String {
    format!("HTTP/1.1 200 OK\r\n\r\n{}", serde_json::json!({ "status": "ok", "version": version }))
  }

  fn issue_report_of(daemon_version: DaemonVersion) -> crate::issue_report::IssueReport {
    crate::issue_report::IssueReport {
      app_version: "0.2.0".to_string(),
      daemon_version: Some(daemon_version),
      daemon_state: "ready".to_string(),
      macos_version: "15.4".to_string(),
      arch: "aarch64".to_string(),
      log_lines: vec![],
      user_home: "/Users/jdoe".to_string(),
    }
  }

  /// The accepted residual: a pre-release of at most 24 lowercase alphanumerics (and so a short build number or sha) is a valid version.
  fn is_a_valid_version_part(text: &str) -> bool {
    let is_lowercase_alphanumeric_or_dot = |byte: u8| byte.is_ascii_digit() || byte.is_ascii_lowercase() || byte == b'.';
    (1..=24).contains(&text.len()) && text.bytes().all(is_lowercase_alphanumeric_or_dot)
  }

  #[test]
  fn no_corpus_item_reaches_the_daemon_version_or_the_issue_url_beyond_the_accepted_residual() {
    use crate::event_log::hostile_corpus::{all_hostile_items, leaked_form_in};
    for item in all_hostile_items() {
      let reported_versions = [item.text.clone(), format!("1.2.3+{}", item.text), format!("1.2.3-{}", item.text), format!("dev-{}", item.text)];
      for reported in reported_versions {
        let version = version_in_health_response(&health_answer_reporting(&reported)).expect("a version");

        let url = crate::issue_report::issue_url(&issue_report_of(version.clone()));

        let is_recognised = version.as_str() != "unrecognised";
        if is_recognised {
          assert!(is_a_valid_version_part(&item.text), "{} was recognised as {}", item.name, version.as_str());
          continue;
        }
        assert_eq!(leaked_form_in(&[url], &item.secret), None, "{}", item.name);
      }
    }
  }

  #[test]
  fn a_real_semver_survives_the_health_answer_and_the_issue_url() {
    for reported in ["0.4.2", "1.2.3-rc.1", "0.4.2+abc1234.7", "dev", "dev-0123abcd"] {
      let version = version_in_health_response(&health_answer_reporting(reported)).expect("a version");

      assert_eq!(version.as_str(), reported);
      assert!(crate::issue_report::issue_url(&issue_report_of(version)).contains(&reported.replace('+', "%2B")), "{reported}");
    }
  }

  #[test]
  fn a_token_shaped_daemon_line_never_reaches_desktop_log_through_the_status() {
    for secret in hostile_secrets() {
      let (state, daemon_log, fs) = state_writing_to_a_log();
      for hostile_line in hostile_stderr_lines(&secret) {
        daemon_log.ingest_daemon_chunk(Stream::Err, format!("{hostile_line}\n").as_bytes());
        state.on_stderr(&format!("{hostile_line}\n"));
      }
      state.on_terminated(Some(1));

      let lines = stored_lines(&daemon_log, &fs).join("\n");
      assert!(!leaks_a_window_of(&lines, &secret), "{lines}");
    }
  }

  #[test]
  fn a_termination_forgets_the_child() {
    let state = state_with_a_spawned_child();

    state.on_terminated(Some(0));

    assert!(state.take_child().is_none());
  }

  #[test]
  fn the_child_is_handed_over_only_once() {
    let state = state_with_a_spawned_child();

    assert!(state.take_child().is_some());
    assert!(state.take_child().is_none());
  }

  #[test]
  fn a_late_health_answer_turns_a_slow_daemon_ready_and_clears_the_line() {
    let state = state_with_a_spawned_child();
    state.on_slow();
    assert_eq!(state.phase(), DaemonPhase::Slow);

    state.on_health_answered(Some(DaemonVersion::parse("0.4.2")));

    let status = state.snapshot(Instant::now());
    assert_eq!(status.state, DaemonPhase::Ready);
    assert_eq!(status.daemon_version.as_ref().map(DaemonVersion::as_str), Some("0.4.2"));
    assert_eq!(status.status_line, None);
  }

  #[test]
  fn a_health_answer_does_not_revive_a_failed_daemon() {
    let state = state_with_a_spawned_child();
    state.on_terminated(Some(1));

    state.on_health_answered(None);

    assert_eq!(state.phase(), DaemonPhase::Failed);
  }

  #[test]
  fn slow_is_only_entered_from_starting() {
    let state = state_with_a_spawned_child();
    state.on_health_answered(None);

    state.on_slow();

    assert_eq!(state.phase(), DaemonPhase::Ready);
  }

  #[test]
  fn the_status_counts_seconds_since_the_spawn_only_while_booting() {
    let state = state_with_a_spawned_child();
    let later = Instant::now() + Duration::from_secs(20);

    assert_eq!(state.snapshot(later).started_seconds_ago, Some(20));
    state.on_slow();
    assert_eq!(state.snapshot(later).started_seconds_ago, Some(20));
    state.on_health_answered(None);
    assert_eq!(state.snapshot(later).started_seconds_ago, None);
  }

  #[test]
  fn the_status_carries_where_the_path_came_from_and_never_the_path_itself() {
    let state = state_with_a_spawned_child();

    let status = state.snapshot(Instant::now());
    let json = serde_json::to_string(&status).unwrap();

    assert_eq!(status.path_source, Some(PathSource::Shell));
    assert!(!json.contains("/a:/b"), "{json}");
  }

  #[test]
  fn the_state_keeps_no_text_of_a_stderr_line() {
    let state = state_with_a_spawned_child();
    let raw_line = format!("crash in /Users/jdoe/app Authorization: Bearer {}", github_token());

    state.on_stderr(&format!("{raw_line}\n"));
    state.on_stderr(&format!("openfleet: refusing to boot: {raw_line}\n"));

    let inner = state.inner.lock().unwrap();
    let kept = format!("{:?} {:?} {:?}", inner.last_stderr_line, inner.boot_refusal, inner.status);
    assert!(!kept.contains("jdoe") && !leaks_a_window_of(&kept, &github_token()), "{kept}");
  }

  #[test]
  fn a_boot_refusal_with_bidi_controls_shows_none_of_its_text() {
    let state = DaemonState::new();

    state.on_stderr("openfleet: refusing to boot: \u{202E}evil\n");

    let last_line = state.snapshot(Instant::now()).last_line().unwrap();
    assert!(last_line.starts_with(UNLISTED_REFUSAL_COPY_START), "{last_line}");
    assert!(!last_line.contains('\u{202E}') && !last_line.contains("evil"), "{last_line}");
  }

  #[test]
  fn a_reused_daemon_exposes_its_version() {
    let state = DaemonState::new();

    state.on_reused(Some(DaemonVersion::parse("9.9.9")));

    let status = state.snapshot(Instant::now());
    assert_eq!(status.state, DaemonPhase::Reused);
    assert_eq!(status.daemon_version.as_ref().map(DaemonVersion::as_str), Some("9.9.9"));
  }

  #[test]
  fn waiting_turns_slow_after_the_ready_timeout_then_ready_when_the_daemon_finally_answers() {
    let state = state_with_a_spawned_child();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    std::thread::spawn(move || {
      std::thread::sleep(Duration::from_millis(1500));
      for mut stream in listener.incoming().flatten() {
        let mut request = [0u8; 512];
        let _ = stream.read(&mut request);
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\n\r\n{\"version\":\"7.7.7\"}");
      }
    });
    let observed_slow = std::sync::atomic::AtomicBool::new(false);

    std::thread::scope(|scope| {
      scope.spawn(|| {
        while state.phase() != DaemonPhase::Ready {
          if state.phase() == DaemonPhase::Slow {
            observed_slow.store(true, std::sync::atomic::Ordering::SeqCst);
          }
          std::thread::sleep(Duration::from_millis(10));
        }
      });
      wait_for_ready(&state, &address, Duration::from_millis(200), Duration::from_secs(5));
    });

    let status = state.snapshot(Instant::now());
    assert_eq!(status.state, DaemonPhase::Ready);
    assert_eq!(status.daemon_version.as_ref().map(DaemonVersion::as_str), Some("7.7.7"));
    assert!(observed_slow.load(std::sync::atomic::Ordering::SeqCst));
  }

  #[test]
  fn waiting_gives_up_with_a_timeout_message_that_is_not_a_stderr_warning() {
    let state = state_with_a_spawned_child();
    state.on_stderr("Warning: something harmless\n");

    wait_for_ready(&state, &closed_address(), Duration::from_millis(100), Duration::from_millis(300));

    let status = state.snapshot(Instant::now());
    assert_eq!(status.state, DaemonPhase::Failed);
    assert_eq!(status.last_line().as_deref(), Some("the daemon did not answer within 0s"));
  }

  #[test]
  fn waiting_stops_at_once_when_the_daemon_dies() {
    let state = state_with_a_spawned_child();
    state.on_terminated(Some(1));
    let started = Instant::now();

    wait_for_ready(&state, &closed_address(), Duration::from_secs(30), Duration::from_secs(30));

    assert!(started.elapsed() < Duration::from_secs(2));
    assert_eq!(state.phase(), DaemonPhase::Failed);
  }

  #[test]
  fn the_sidecar_environment_drops_the_port_and_sets_path_and_the_stdin_switch() {
    let parent = vec![
      ("OPENFLEET_PORT".to_string(), "7332".to_string()),
      ("OPENFLEET_HOME".to_string(), "/tmp/home".to_string()),
      ("PATH".to_string(), "/usr/bin".to_string()),
    ];

    let env = sidecar_env(parent, "/repaired/bin");

    assert_eq!(env.get("OPENFLEET_PORT"), None);
    assert_eq!(env.get("OPENFLEET_HOME").map(String::as_str), Some("/tmp/home"));
    assert_eq!(env.get("PATH").map(String::as_str), Some("/repaired/bin"));
    assert_eq!(env.get("OPENFLEET_EXIT_ON_STDIN_EOF").map(String::as_str), Some("1"));
  }

  // ---- what the daemon's life writes to desktop.log ----

  #[derive(Clone, Default)]
  struct MemoryFs(Arc<std::sync::Mutex<Vec<u8>>>);

  impl crate::log_file::LogFs for MemoryFs {
    fn size(&self, _path: &Path) -> io::Result<u64> {
      Ok(self.0.lock().unwrap().len() as u64)
    }
    fn append(&self, _path: &Path, bytes: &[u8]) -> io::Result<()> {
      self.0.lock().unwrap().extend_from_slice(bytes);
      Ok(())
    }
    fn rename(&self, _from: &Path, _to: &Path) -> io::Result<()> {
      Ok(())
    }
  }

  const EPOCH: &str = "1970-01-01T00:00:00Z";

  fn state_writing_to_a_log() -> (DaemonState, DesktopLog, MemoryFs) {
    let fs = MemoryFs::default();
    let rotating_log = RotatingLog::open(fs.clone(), PathBuf::from("/logs/desktop.log"), 1 << 20, 3);
    let daemon_log = DesktopLog::start(rotating_log, None, || 0);
    let state = DaemonState::new();
    state.record_daemon_log(daemon_log.clone());
    (state, daemon_log, fs)
  }

  /// The lines stored once the writer drained, without the closing `daemon_log_flushed` marker.
  fn stored_lines(daemon_log: &DesktopLog, fs: &MemoryFs) -> Vec<String> {
    assert!(daemon_log.flush_and_close(Duration::from_secs(5)));
    let stored = String::from_utf8_lossy(&fs.0.lock().unwrap()).to_string();
    let mut lines: Vec<String> = stored.lines().map(str::to_string).collect();
    assert_eq!(lines.pop(), Some(format!("{EPOCH} info daemon_log_flushed drained=true")));
    lines
  }

  fn phase_change(level: &str, from: &str, to: &str) -> String {
    format!("{EPOCH} {level} daemon_phase_changed from={from} to={to}")
  }

  #[test]
  fn each_phase_the_status_moves_through_is_logged_in_order() {
    let (state, daemon_log, fs) = state_writing_to_a_log();

    state.on_slow();
    state.on_health_answered(None);

    assert_eq!(stored_lines(&daemon_log, &fs), vec![phase_change("info", "starting", "slow"), phase_change("info", "slow", "ready")]);
  }

  #[test]
  fn staying_in_a_phase_logs_nothing() {
    let (state, daemon_log, fs) = state_writing_to_a_log();

    state.on_start_failed(StatusLine::Exited(Some(ExitCode(1))));
    state.on_start_failed(StatusLine::Exited(Some(ExitCode(2))));
    state.on_slow();

    assert_eq!(stored_lines(&daemon_log, &fs), vec![phase_change("info", "starting", "failed")]);
  }

  #[test]
  fn a_reused_daemon_logs_the_move_to_reused() {
    let (state, daemon_log, fs) = state_writing_to_a_log();

    state.on_reused(Some(DaemonVersion::parse("1.0.0")));

    assert_eq!(stored_lines(&daemon_log, &fs), vec![phase_change("info", "starting", "reused")]);
  }

  #[test]
  fn a_boot_refusal_and_a_termination_log_the_move_to_failed_once() {
    let (state, daemon_log, fs) = state_writing_to_a_log();

    state.on_stderr("openfleet: refusing to boot: port 7331 is already in use\n");
    state.on_terminated(Some(1));

    assert_eq!(stored_lines(&daemon_log, &fs), vec![phase_change("info", "starting", "failed")]);
  }

  #[test]
  fn the_status_text_and_the_version_reach_no_line() {
    let (state, daemon_log, fs) = state_writing_to_a_log();

    state.on_stderr(&format!("Authorization: Bearer {}\n", github_token()));
    state.on_terminated(Some(1));
    state.on_reused(Some(DaemonVersion::parse(&github_token())));

    let lines = stored_lines(&daemon_log, &fs).join("\n");
    assert!(!lines.contains("ghp_") && !lines.contains("Bearer"), "{lines}");
  }

  #[test]
  fn a_stop_logs_the_pid_it_signals() {
    let (state, daemon_log, fs) = state_writing_to_a_log();
    state.record_spawn(RunningChild::holding(PID, ()), RepairedPath { path: "/a".to_string(), source: PathSource::Shell }, Instant::now());

    stop_daemon(&state, &RecordingSignals::answering_alive(vec![false]), Duration::from_secs(5));

    assert_eq!(stored_lines(&daemon_log, &fs), vec![format!("{EPOCH} info daemon_stop_requested pid={PID}")]);
  }

  #[test]
  fn a_state_without_a_log_records_events_silently() {
    let state = DaemonState::new();

    state.record_event(DesktopEvent::DaemonReused);
    state.on_slow();
    state.mark_output_ended();

    assert_eq!(state.phase(), DaemonPhase::Slow);
  }

  #[test]
  fn the_pipe_of_a_log_that_never_gets_a_daemon_does_not_hold_the_exit() {
    let (state, daemon_log, _fs) = state_writing_to_a_log();
    state.mark_output_ended();
    let started_at = Instant::now();

    assert!(daemon_log.close_after_output_ends(Duration::from_secs(2)));

    assert!(started_at.elapsed() < Duration::from_millis(500));
  }

  #[test]
  fn the_foreign_records_counted_so_far_are_written_once() {
    use log::Log;
    let (_state, daemon_log, fs) = state_writing_to_a_log();
    event_log::FOREIGN_RECORDS.log(&log::Record::builder().level(log::Level::Error).target("wry::webview").args(format_args!("secret text")).build());

    record_foreign_records(&daemon_log);
    record_foreign_records(&daemon_log);

    assert_eq!(stored_lines(&daemon_log, &fs), vec![format!("{EPOCH} error foreign_records target=wry count=1")]);
  }

  // ---- why a spawn failed ----

  #[test]
  fn a_missing_bundle_is_told_to_the_user_without_its_path() {
    let reason = StatusLine::SpawnFailed(SpawnFailure::BundleNotFound(PathClass::DaemonBundle)).render();

    assert_eq!(reason, "daemon bundle not found (run: pnpm --filter @openfleet/core bundle)");
  }

  #[test]
  fn an_io_failure_is_told_by_its_kind_and_os_error_number_only() {
    let failure = SpawnFailure::Io(IoFailure::of(&io::Error::new(io::ErrorKind::PermissionDenied, "open /Users/jdoe/secret-path failed")));

    let reason = StatusLine::SpawnFailed(failure).render();

    assert_eq!(reason, "could not start the daemon: kind=permission_denied errno=none");
  }

  #[test]
  fn an_error_of_another_kind_is_told_by_its_length_bucket_and_tag() {
    let state = DaemonState::new();
    let error = tauri_plugin_shell::Error::UnknownProgramName(format!("/Users/jdoe/{}", github_token()));

    let failure = spawn_failure_of_shell(&state, &error);

    assert_eq!(StatusLine::SpawnFailed(failure).render(), format!("could not start the daemon: [text:{}]", error.to_string().len().next_power_of_two()));
  }

  #[test]
  fn a_shell_error_wrapping_an_io_error_keeps_its_kind_and_drops_its_text() {
    let state = DaemonState::new();
    let error = tauri_plugin_shell::Error::Io(io::Error::from_raw_os_error(2));

    let failure = spawn_failure_of_shell(&state, &error);

    assert_eq!(failure, SpawnFailure::Io(IoFailure::of(&io::Error::from_raw_os_error(2))));
  }

  #[test]
  fn a_path_error_of_the_bundle_is_classified_never_copied() {
    let user_home = Path::new("/Users/jdoe");
    let bundle = Path::new("/Applications/OpenFleet.app/Contents/Resources/resources/daemon/daemon.mjs");

    assert_eq!(class_of_missing_bundle(bundle, user_home), PathClass::DaemonBundle);
  }
}
