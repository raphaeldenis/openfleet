use crate::event_log::{project_daemon_records as project_records, ProjectedRecord, Salt, Ts};
use std::ffi::OsString;
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

const BUNDLE_EXTENSION: &str = "zip";
const PRIVATE_FILE_MODE: u32 = 0o600;
const MAX_DEFAULT_NAME_CHARS: usize = 80;
pub const MAX_BUNDLE_BYTES: usize = 64 * 1024 * 1024;
const DIALOG_CANCELLED_MARKERS: [&str; 2] = ["(-128)", "User canceled"];

/// Takes the suggested file name from argv, so nothing the webview sends is ever interpolated into the script.
const SAVE_DIALOG_SCRIPT: &str = r#"on run argv
  set chosen to choose file name with prompt "Save the OpenFleet diagnostics bundle" default name (item 1 of argv)
  return POSIX path of chosen
end run"#;

#[derive(Debug, PartialEq)]
pub enum DialogOutcome {
  Chosen(PathBuf),
  Cancelled,
  Failed(String),
}

#[derive(Debug, PartialEq)]
pub enum SaveOutcome {
  Saved(PathBuf),
  Cancelled,
}

/// The arguments `osascript` receives: the script, then the suggested name as its one argv item.
pub fn dialog_args(default_name: &str) -> Vec<OsString> {
  vec![OsString::from("-e"), OsString::from(SAVE_DIALOG_SCRIPT), OsString::from(default_name)]
}

/// A suggested name is a plain `.zip` file name: no folder, no control character, bounded length.
pub fn is_acceptable_default_name(name: &str) -> bool {
  let is_plain_name = !name.is_empty() && name.chars().count() <= MAX_DEFAULT_NAME_CHARS && !name.starts_with('.');
  let has_only_safe_characters = name.chars().all(|character| character.is_ascii_alphanumeric() || "-_.".contains(character));
  let has_bundle_extension = Path::new(name).extension().is_some_and(|extension| extension.eq_ignore_ascii_case(BUNDLE_EXTENSION));
  is_plain_name && has_only_safe_characters && has_bundle_extension
}

/// Reads what `osascript` ended with: the chosen path, a cancel by the user (exit code -128), or a failure.
pub fn classify_dialog_result(succeeded: bool, stdout: &str, stderr: &str) -> DialogOutcome {
  if succeeded {
    let chosen = stdout.trim();
    return if chosen.is_empty() { DialogOutcome::Failed("the dialog returned no path".to_string()) } else { DialogOutcome::Chosen(PathBuf::from(chosen)) };
  }
  let was_cancelled = DIALOG_CANCELLED_MARKERS.iter().any(|marker| stderr.contains(marker));
  if was_cancelled { DialogOutcome::Cancelled } else { DialogOutcome::Failed(format!("the dialog failed: {}", stderr.trim())) }
}

/// Appends `.zip` when the user typed a name without it.
pub fn with_bundle_extension(path: PathBuf) -> PathBuf {
  let has_bundle_extension = path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case(BUNDLE_EXTENSION));
  if has_bundle_extension {
    return path;
  }
  let mut spelled = path.into_os_string();
  spelled.push(".");
  spelled.push(BUNDLE_EXTENSION);
  PathBuf::from(spelled)
}

/// A destination is an absolute `.zip` path inside a folder that exists.
pub fn validate_destination(path: &Path) -> Result<(), String> {
  if !path.is_absolute() {
    return Err("the destination is not an absolute path".to_string());
  }
  let has_bundle_extension = path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case(BUNDLE_EXTENSION));
  if !has_bundle_extension {
    return Err("the destination is not a .zip file".to_string());
  }
  let parent_exists = path.parent().is_some_and(Path::is_dir);
  if !parent_exists {
    return Err("the destination folder does not exist".to_string());
  }
  Ok(())
}

/// Writes the file readable by its owner only, whether or not it existed (an existing file keeps its old mode otherwise).
#[allow(clippy::disallowed_methods)]
pub fn write_private_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
  use std::fs::OpenOptions;
  let mut file = OpenOptions::new().write(true).create(true).truncate(true).mode(PRIVATE_FILE_MODE).open(path)?;
  file.set_permissions(std::fs::Permissions::from_mode(PRIVATE_FILE_MODE))?;
  file.write_all(bytes)?;
  file.sync_all()
}

/// Asks where to save (through `choose`), then writes the bundle there; a cancelled dialog writes nothing and is not an error.
pub fn save_bundle(default_name: &str, bytes: &[u8], choose: impl FnOnce(&str) -> DialogOutcome) -> Result<SaveOutcome, String> {
  if !is_acceptable_default_name(default_name) {
    return Err("the suggested file name is not acceptable".to_string());
  }
  if bytes.len() > MAX_BUNDLE_BYTES {
    return Err("the bundle is too large".to_string());
  }
  let chosen = match choose(default_name) {
    DialogOutcome::Cancelled => return Ok(SaveOutcome::Cancelled),
    DialogOutcome::Failed(reason) => return Err(reason),
    DialogOutcome::Chosen(path) => with_bundle_extension(path),
  };
  validate_destination(&chosen)?;
  write_private_file(&chosen, bytes).map_err(|err| format!("could not write the bundle: {err}"))?;
  Ok(SaveOutcome::Saved(chosen))
}

/// Projects the records of the daemon's diagnostics ring buffer onto the allowlist of `desktop.log`, tagged under the install's salt.
/// The bundle keeps only this projection, so no daemon free text leaves through it.
#[tauri::command(async)]
pub fn project_daemon_records(app: tauri::AppHandle, records: Vec<serde_json::Value>) -> Result<Vec<ProjectedRecord>, String> {
  let user_home = app.path().home_dir().map_err(|err| err.to_string())?;
  let openfleet_home = crate::admin_token::openfleet_home_dir(std::env::var("OPENFLEET_HOME").ok(), &user_home);
  Ok(projected_ring_buffer(&records, &openfleet_home, unix_seconds_now()))
}

/// Projects `records` under the salt of `openfleet_home`; a record without a daemon time is stamped at `unix_seconds`.
pub fn projected_ring_buffer(records: &[serde_json::Value], openfleet_home: &Path, unix_seconds: u64) -> Vec<ProjectedRecord> {
  let salt = Salt::load_or_create(openfleet_home);
  let now = Ts::from_unix_seconds(unix_seconds).unwrap_or_else(|| Ts::from_unix_seconds(0).expect("the epoch is a valid timestamp"));
  project_records(records, salt.as_ref(), now)
}

fn unix_seconds_now() -> u64 {
  SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_secs())
}

/// Shows the macOS save sheet and waits for the user; blocks until it closes, so callers run it off the main thread.
pub fn choose_destination_with_macos(default_name: &str) -> DialogOutcome {
  let output = Command::new("/usr/bin/osascript").args(dialog_args(default_name)).stdin(Stdio::null()).output();
  match output {
    Ok(finished) => classify_dialog_result(finished.status.success(), &String::from_utf8_lossy(&finished.stdout), &String::from_utf8_lossy(&finished.stderr)),
    Err(err) => DialogOutcome::Failed(format!("could not show the dialog: {err}")),
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  struct ScratchFolder(PathBuf);

  impl std::ops::Deref for ScratchFolder {
    type Target = Path;

    fn deref(&self) -> &Self::Target {
      &self.0
    }
  }

  impl Drop for ScratchFolder {
    fn drop(&mut self) {
      let _ = std::fs::remove_dir_all(&self.0);
    }
  }

  fn scratch_folder(label: &str) -> ScratchFolder {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let folder = std::env::temp_dir().join(format!("openfleet-bundle-test-{label}-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    ScratchFolder(folder)
  }

  #[test]
  fn the_suggested_name_travels_as_the_third_argument_and_never_inside_the_script() {
    let hostile = "x\" & (do shell script \"id\") & \".zip";

    let args = dialog_args(hostile);

    assert_eq!(args.len(), 3);
    assert_eq!(args[2], OsString::from(hostile));
    assert!(!args[1].to_string_lossy().contains("do shell script"));
  }

  #[test]
  fn only_plain_zip_names_are_acceptable_suggestions() {
    assert!(is_acceptable_default_name("openfleet-diagnostics-2026-10-04-1412.zip"));
    for refused in ["", "bundle.txt", "../bundle.zip", "a/b.zip", ".hidden.zip", "bundle\n.zip", "x\".zip", &"a".repeat(90)] {
      assert!(!is_acceptable_default_name(refused), "{refused:?}");
    }
  }

  #[test]
  fn a_chosen_path_is_trimmed_of_the_trailing_newline() {
    assert_eq!(classify_dialog_result(true, "/Users/x/Desktop/bundle.zip\n", ""), DialogOutcome::Chosen(PathBuf::from("/Users/x/Desktop/bundle.zip")));
  }

  #[test]
  fn an_empty_answer_is_a_failure() {
    assert!(matches!(classify_dialog_result(true, "  \n", ""), DialogOutcome::Failed(_)));
  }

  #[test]
  fn the_user_cancelling_the_sheet_is_a_cancel_not_a_failure() {
    let stderr = "0:62: execution error: User canceled. (-128)\n";

    assert_eq!(classify_dialog_result(false, "", stderr), DialogOutcome::Cancelled);
  }

  #[test]
  fn another_osascript_error_is_a_failure_carrying_its_text() {
    assert_eq!(classify_dialog_result(false, "", "boom\n"), DialogOutcome::Failed("the dialog failed: boom".to_string()));
  }

  #[test]
  fn a_missing_extension_gets_zip_appended_and_an_existing_one_is_kept() {
    assert_eq!(with_bundle_extension(PathBuf::from("/a/bundle")), PathBuf::from("/a/bundle.zip"));
    assert_eq!(with_bundle_extension(PathBuf::from("/a/bundle.ZIP")), PathBuf::from("/a/bundle.ZIP"));
    assert_eq!(with_bundle_extension(PathBuf::from("/a/bundle.tar")), PathBuf::from("/a/bundle.tar.zip"));
  }

  #[test]
  fn a_destination_must_be_absolute_zip_and_in_an_existing_folder() {
    let folder = scratch_folder("validate");

    assert!(validate_destination(&folder.join("bundle.zip")).is_ok());
    assert!(validate_destination(Path::new("bundle.zip")).is_err());
    assert!(validate_destination(&folder.join("bundle.txt")).is_err());
    assert!(validate_destination(&folder.join("missing").join("bundle.zip")).is_err());
  }

  #[test]
  fn the_bundle_is_written_readable_by_its_owner_only_even_over_a_looser_file() {
    let folder = scratch_folder("mode");
    let path = folder.join("bundle.zip");
    std::fs::write(&path, b"old").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();

    write_private_file(&path, b"PK new").unwrap();

    assert_eq!(std::fs::read(&path).unwrap(), b"PK new");
    assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
  }

  #[test]
  fn saving_writes_the_chosen_file_and_adds_the_extension_the_user_left_out() {
    let folder = scratch_folder("save");
    let chosen = folder.join("mine");

    let outcome = save_bundle("openfleet-diagnostics-x.zip", b"PK", |_| DialogOutcome::Chosen(chosen)).unwrap();

    assert_eq!(outcome, SaveOutcome::Saved(folder.join("mine.zip")));
    assert_eq!(std::fs::read(folder.join("mine.zip")).unwrap(), b"PK");
  }

  #[test]
  fn a_cancelled_dialog_writes_nothing_and_succeeds() {
    let folder = scratch_folder("cancel");

    let outcome = save_bundle("openfleet-diagnostics-x.zip", b"PK", |_| DialogOutcome::Cancelled).unwrap();

    assert_eq!(outcome, SaveOutcome::Cancelled);
    assert_eq!(std::fs::read_dir(&*folder).unwrap().count(), 0);
  }

  #[test]
  fn a_failed_dialog_and_an_unwritable_destination_are_errors() {
    let failed = save_bundle("openfleet-diagnostics-x.zip", b"PK", |_| DialogOutcome::Failed("no".to_string()));
    let unwritable = save_bundle("openfleet-diagnostics-x.zip", b"PK", |_| DialogOutcome::Chosen(PathBuf::from("/nonexistent-folder/bundle.zip")));

    assert!(failed.is_err());
    assert!(unwritable.is_err());
  }

  #[test]
  fn the_ring_buffer_is_tagged_under_the_salt_of_the_install_and_stamped_at_the_given_time() {
    let home = scratch_folder("projection");
    let records = [serde_json::Value::String("plain text".to_string())];

    let first = projected_ring_buffer(&records, &home, 0);
    let second = projected_ring_buffer(&records, &home, 0);

    assert_eq!(first[0].ts, "1970-01-01T00:00:00Z");
    assert!(first[0].fields["text"].starts_with("[text:10:"), "{first:?}");
    assert_eq!(first, second);
  }

  const TYPED_TEXT: &str = "zz-canary-lantern-7f3a";

  /// The 8 hex characters of the `[text:<length>:<tag>]` that ends the first value of `line` starting with `key`.
  fn tag_after<'a>(line: &'a str, key: &str) -> &'a str {
    let value = line.split_once(key).unwrap_or_else(|| panic!("no {key} in {line}")).1;
    let token = value.split(']').next().unwrap();
    let tag = token.rsplit(':').next().unwrap();
    assert!(tag.len() == 8 && tag.chars().all(|character| character.is_ascii_hexdigit()), "{line}");
    tag
  }

  /// The tag the view reads: a `daemon_text` record carrying it under the `text` key.
  fn tag_of_typed_text(home: &Path) -> String {
    let projected = projected_ring_buffer(&[serde_json::Value::String(TYPED_TEXT.to_string())], home, 0);
    assert_eq!(projected[0].event, "daemon_text");
    tag_after(&projected[0].fields["text"], "[text:").to_string()
  }

  fn assert_no_file_holds_the_typed_text(folder: &Path) {
    for entry in std::fs::read_dir(folder).unwrap() {
      let path = entry.unwrap().path();
      if path.is_dir() {
        assert_no_file_holds_the_typed_text(&path);
        continue;
      }
      let bytes = std::fs::read(&path).unwrap();
      assert!(!bytes.windows(TYPED_TEXT.len()).any(|window| window == TYPED_TEXT.as_bytes()), "{path:?}");
    }
  }

  #[test]
  fn a_typed_text_gets_the_tag_the_desktop_log_wrote_for_the_same_daemon_output_and_is_stored_nowhere() {
    let home = scratch_folder("log-tag");
    let log = crate::log_file::start_on_disk(&home, || 0);
    let raw_line = format!("{TYPED_TEXT}\n");
    let json_line = format!("{{\"level\":\"warn\",\"msg\":\"{TYPED_TEXT}\"}}\n");
    log.ingest_daemon_chunk(crate::event_log::Stream::Err, raw_line.as_bytes());
    log.ingest_daemon_chunk(crate::event_log::Stream::Out, json_line.as_bytes());
    assert!(log.flush_and_close(std::time::Duration::from_secs(5)));

    let tag = tag_of_typed_text(&home);

    let desktop_log = std::fs::read_to_string(home.join("logs").join("desktop.log")).unwrap();
    let raw_entry = desktop_log.lines().find(|line| line.contains(" daemon_text ")).unwrap();
    let json_entry = desktop_log.lines().find(|line| line.contains(" daemon_line ")).unwrap();
    assert_eq!(tag_after(raw_entry, "text="), tag);
    assert_eq!(tag_after(json_entry, "msg="), tag);
    assert_no_file_holds_the_typed_text(&home);
  }

  /// The Settings field drops these from a pasted text; its spec `log-hash-tool.component.spec.ts` lists the same code points.
  const LINE_END_CODE_POINTS: [u32; 2] = [0x0A, 0x0D];
  const KEPT_CODE_POINTS: [u32; 12] = [0x00, 0x09, 0x0B, 0x0C, 0x1B, 0x20, 0x85, 0xA0, 0x200B, 0x2028, 0x2029, 0xFEFF];

  #[test]
  fn a_daemon_text_line_loses_only_cr_and_lf_from_its_end_before_it_is_tagged() {
    let home = scratch_folder("log-tag-line-ends");
    let log = crate::log_file::start_on_disk(&home, || 0);
    let code_points: Vec<u32> = LINE_END_CODE_POINTS.into_iter().chain(KEPT_CODE_POINTS).collect();
    for code_point in &code_points {
      let line = format!("ab{}\n", char::from_u32(*code_point).unwrap());
      log.ingest_daemon_chunk(crate::event_log::Stream::Out, line.as_bytes());
    }
    assert!(log.flush_and_close(std::time::Duration::from_secs(5)));

    let bare = projected_ring_buffer(&[serde_json::Value::String("ab".to_string())], &home, 0);
    let bare_tag = tag_after(&bare[0].fields["text"], "[text:");
    let desktop_log = std::fs::read_to_string(home.join("logs").join("desktop.log")).unwrap();
    let logged_tags: Vec<&str> = desktop_log.lines().filter(|line| line.contains(" daemon_text ")).map(|line| tag_after(line, "text=")).collect();

    assert_eq!(logged_tags.len(), code_points.len(), "{desktop_log}");
    for (code_point, logged_tag) in code_points.iter().zip(logged_tags) {
      let is_line_end = LINE_END_CODE_POINTS.contains(code_point);
      assert_eq!(logged_tag == bare_tag, is_line_end, "U+{code_point:04X}");
    }
  }

  /// The tags `desktop.log` writes for one daemon output line and for one daemon record whose message is `message`.
  fn logged_tags_of(home: &Path, output_line: &str, message: &str) -> (String, String) {
    let log = crate::log_file::start_on_disk(home, || 0);
    let record = serde_json::json!({ "level": "warn", "msg": message });
    log.ingest_daemon_chunk(crate::event_log::Stream::Err, format!("{output_line}\n").as_bytes());
    log.ingest_daemon_chunk(crate::event_log::Stream::Out, format!("{record}\n").as_bytes());
    assert!(log.flush_and_close(std::time::Duration::from_secs(5)));
    let desktop_log = std::fs::read_to_string(home.join("logs").join("desktop.log")).unwrap();
    let raw_entry = desktop_log.lines().find(|line| line.contains(" daemon_text ")).unwrap();
    let json_entry = desktop_log.lines().find(|line| line.contains(" daemon_line ")).unwrap();
    (tag_after(raw_entry, "text=").to_string(), tag_after(json_entry, "msg=").to_string())
  }

  fn tag_of(home: &Path, typed: &str) -> String {
    let projected = projected_ring_buffer(&[serde_json::Value::String(typed.to_string())], home, 0);
    tag_after(&projected[0].fields["text"], "[text:").to_string()
  }

  #[test]
  fn a_text_without_control_characters_gets_the_tag_of_both_its_daemon_text_and_its_message() {
    let home = scratch_folder("log-tag-plain");
    let typed = ["disk", "full", "\u{e9}"].join(" ");

    let (daemon_text_tag, message_tag) = logged_tags_of(&home, &typed, &typed);

    assert_eq!(tag_of(&home, &typed), daemon_text_tag);
    assert_eq!(tag_of(&home, &typed), message_tag);
  }

  /// The limit of the tool: the daemon's logger drops control characters from a message before the shell reads it.
  #[test]
  fn a_text_with_a_tab_gets_the_tag_of_its_daemon_text_and_not_of_its_message() {
    let home = scratch_folder("log-tag-tab");
    let typed = ["disk", "full"].join("\t");
    let message_as_the_daemon_writes_it = typed.replace('\t', "");

    let (daemon_text_tag, message_tag) = logged_tags_of(&home, &typed, &message_as_the_daemon_writes_it);

    assert_eq!(tag_of(&home, &typed), daemon_text_tag);
    assert_ne!(tag_of(&home, &typed), message_tag);
  }

  #[test]
  fn another_install_tags_the_same_text_differently() {
    let home = scratch_folder("log-tag-here");
    let other_home = scratch_folder("log-tag-there");

    assert_ne!(tag_of_typed_text(&home), tag_of_typed_text(&other_home));
  }

  #[test]
  fn a_bad_suggested_name_never_reaches_the_dialog() {
    let outcome = save_bundle("../x.zip", b"PK", |_| panic!("the dialog must not open"));

    assert!(outcome.is_err());
  }
}
