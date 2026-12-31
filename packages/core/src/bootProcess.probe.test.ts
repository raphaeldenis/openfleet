import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { refuseBootOnFailure } from './bootFailure.js';
import { DEFAULT_GUARD_TIMEOUT_MS } from './process/shutdownHandler.js';
import { createTempDirTracker } from './tempDirTracker.js';

const CORE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_MAIN = join(CORE_ROOT, 'src', 'main.ts');

interface Booted { child: ChildProcess; stdout: () => string; stderr: () => string; exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> }

const tempDirs = createTempDirTracker();
const children: ChildProcess[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  tempDirs.removeAll();
});

function spawnDaemon(env: Record<string, string>, preload?: string): Booted {
  const args = ['--import', 'tsx', ...(preload ? ['--import', preload] : []), SRC_MAIN];
  const child = spawn(process.execPath, args, { cwd: CORE_ROOT, env: { ...process.env, ...env } });
  children.push(child);
  let out = '';
  let err = '';
  child.stdout!.on('data', (chunk) => { out += chunk; });
  child.stderr!.on('data', (chunk) => { err += chunk; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  return { child, stdout: () => out, stderr: () => err, exited };
}

const waitFor = async (predicate: () => boolean, what: string, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

const homeWith = (configJson?: string) => {
  const home = tempDirs.make('of-probe-');
  if (configJson !== undefined) writeFileSync(join(home, 'config.json'), configJson);
  return home;
};

const freePort = () => new Promise<number>((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); }); });
const canConnect = (port: number) => new Promise<boolean>((resolve) => { const s = createServer(); s.once('error', () => resolve(false)); s.listen(port, '127.0.0.1', () => s.close(() => resolve(true))); });

const MAX_BOOT_ATTEMPTS = 3;
const hasSettled = (daemon: Booted) => daemon.stdout().includes('listening') || daemon.child.exitCode !== null || daemon.child.signalCode !== null;

// A free port is only free until another process binds it, so a boot that loses that race is tried again.
async function bootOnFreePort(env: Record<string, string>, preload?: string): Promise<{ daemon: Booted; port: number }> {
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    const daemon = spawnDaemon({ OPENFLEET_PORT: String(port), ...env }, preload);
    await waitFor(() => hasSettled(daemon), 'the boot to settle');
    const lostThePortRace = daemon.stderr().includes('is already in use') && attempt < MAX_BOOT_ATTEMPTS;
    if (!lostThePortRace) return { daemon, port };
    await daemon.exited;
  }
}

describe('probe: valid boot then signal', () => {
  it.each(['SIGTERM', 'SIGINT'] as const)('%s after a valid boot exits 0 and frees the port', async (signal) => {
    const { daemon, port } = await bootOnFreePort({ OPENFLEET_HOME: homeWith() });
    await waitFor(() => daemon.stdout().includes('openfleet core listening on'), 'banner');

    daemon.child.kill(signal);
    const { code } = await daemon.exited;

    expect(code).toBe(0);
    expect(daemon.stdout()).toContain(`http://127.0.0.1:${port}`);
    expect(daemon.stdout()).toContain('version: dev');
    expect(daemon.stderr()).toBe('');
    expect(await canConnect(port)).toBe(true);
  }, 40_000);
});

describe('probe: parent closing the stdin pipe', () => {
  it('shuts down with exit 0 and frees the port when OPENFLEET_EXIT_ON_STDIN_EOF=1', async () => {
    const { daemon, port } = await bootOnFreePort({ OPENFLEET_HOME: homeWith(), OPENFLEET_EXIT_ON_STDIN_EOF: '1' });
    await waitFor(() => daemon.stdout().includes('openfleet core listening on'), 'banner');

    daemon.child.stdin!.end();
    const { code } = await daemon.exited;

    expect(code).toBe(0);
    expect(await canConnect(port)).toBe(true);
  });

  it('keeps serving when the variable is not set', async () => {
    const { daemon, port } = await bootOnFreePort({ OPENFLEET_HOME: homeWith() });
    await waitFor(() => daemon.stdout().includes('openfleet core listening on'), 'banner');

    daemon.child.stdin!.end();
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(daemon.child.exitCode).toBeNull();
    expect(await canConnect(port)).toBe(false);
  });
});

describe('probe: signal while the sessions are still resuming', () => {
  const SESSION_SERVICE = pathToFileURL(join(CORE_ROOT, 'src', 'sessions', 'sessionService.ts')).href;
  const SHUTDOWN_GUARD_MS = DEFAULT_GUARD_TIMEOUT_MS;
  const SLOW_MACHINE_MARGIN_MS = 10_000;
  interface SlowSessions { resumeMs: number; closeMs: number; isResumeTimedFromSigterm?: boolean; isShutdownClockVirtual?: boolean }
  // From SIGTERM on, the daemon's clock and timers only move when a pause says so: the shutdown guard and the pauses
  // keep their order whatever the machine's load. The close gives the real timers back before the real close runs.
  const VIRTUAL_SHUTDOWN_CLOCK = `
      const realTimers = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
      const armed = new Set();
      // Far from zero, so that a duration read as an absolute time shows.
      const clockStartsAt = 60_000;
      let virtualNow = clockStartsAt;
      process.once('SIGTERM', () => {
        performance.now = () => virtualNow;
        globalThis.setTimeout = (fire, ms) => {
          const timer = { dueAt: virtualNow + ms, fire, unref: () => timer };
          armed.add(timer);
          return timer;
        };
        globalThis.clearTimeout = (timer) => { if (!armed.delete(timer)) realTimers.clearTimeout(timer); };
      });
      const pause = async (ms) => {
        const pauseEndsAt = virtualNow + ms;
        const due = [...armed].filter((timer) => timer.dueAt <= pauseEndsAt).sort((a, b) => a.dueAt - b.dueAt);
        for (const timer of due) {
          armed.delete(timer);
          virtualNow = timer.dueAt;
          timer.fire();
        }
        virtualNow = pauseEndsAt;
      };
      const endOfClose = () => {
        console.log('close ended ' + (virtualNow - clockStartsAt) + ' ms after SIGTERM');
        Object.assign(globalThis, realTimers);
      };
  `;
  const REAL_SHUTDOWN_CLOCK = `
      const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const endOfClose = () => {};
  `;
  const slowSessionsPreload = ({ resumeMs, closeMs, isResumeTimedFromSigterm = false, isShutdownClockVirtual = false }: SlowSessions) => {
    const awaitSigterm = isResumeTimedFromSigterm ? "await new Promise((resolve) => process.once('SIGTERM', resolve));" : '';
    const preload = join(tempDirs.make('of-preload-'), 'slowSessions.mjs');
    writeFileSync(preload, `
      import { SessionService } from ${JSON.stringify(SESSION_SERVICE)};
      const { resumeAll, closeAll } = SessionService.prototype;
      ${isShutdownClockVirtual ? VIRTUAL_SHUTDOWN_CLOCK : REAL_SHUTDOWN_CLOCK}
      SessionService.prototype.resumeAll = async function (...args) {
        console.log('resumeAll started');
        ${awaitSigterm}
        await pause(${resumeMs});
        const resumed = await resumeAll.apply(this, args);
        console.log('resumeAll finished');
        return resumed;
      };
      SessionService.prototype.closeAll = async function (...args) {
        console.log('closeAll called');
        await pause(${closeMs});
        endOfClose();
        return closeAll.apply(this, args);
      };
    `);
    return preload;
  };
  const slowResumePreload = () => slowSessionsPreload({ resumeMs: 1500, closeMs: 0 });

  it.each(['SIGTERM', 'SIGINT'] as const)('%s during the resume exits 0 after closing the sessions and freeing the port', async (signal) => {
    const { daemon, port } = await bootOnFreePort({ OPENFLEET_HOME: homeWith() }, slowResumePreload());
    await waitFor(() => daemon.stdout().includes('resumeAll started'), 'the resume to start');

    daemon.child.kill(signal);
    const { code, signal: killedBy } = await daemon.exited;

    expect(killedBy).toBeNull();
    expect(code).toBe(0);
    const output = daemon.stdout();
    expect(output).toContain('closeAll called');
    expect(output.indexOf('resumeAll finished')).toBeGreaterThanOrEqual(0);
    expect(output.indexOf('resumeAll finished')).toBeLessThan(output.indexOf('closeAll called'));
    expect(daemon.stderr()).toBe('');
    expect(await canConnect(port)).toBe(true);
  }, 40_000);

  it('a second signal during the close neither closes twice nor exits before the close is done', async () => {
    const closeMs = 1500;
    const { daemon } = await bootOnFreePort({ OPENFLEET_HOME: homeWith() }, slowSessionsPreload({ resumeMs: 0, closeMs }));
    await waitFor(() => daemon.stdout().includes('listening'), 'banner');

    const firstSignalAt = Date.now();
    daemon.child.kill('SIGTERM');
    await waitFor(() => daemon.stdout().includes('closeAll called'), 'the close to start');
    daemon.child.kill('SIGINT');
    const { code } = await daemon.exited;

    const closeCalls = daemon.stdout().split('closeAll called').length - 1;
    expect(closeCalls).toBe(1);
    expect(code).toBe(0);
    expect(Date.now() - firstSignalAt).toBeGreaterThanOrEqual(closeMs);
  }, 40_000);

  const shutdownTriggers: [string, (daemon: Booted) => void][] = [
    ['SIGTERM', (daemon) => { daemon.child.kill('SIGTERM'); }],
    ['SIGINT', (daemon) => { daemon.child.kill('SIGINT'); }],
    ['stdin EOF', (daemon) => { daemon.child.stdin!.end(); }],
  ];

  it.each(shutdownTriggers)('/health answers 503 shutting_down as soon as %s starts the shutdown, and 200 before', async (_name, trigger) => {
    const { daemon, port } = await bootOnFreePort({ OPENFLEET_HOME: homeWith(), OPENFLEET_EXIT_ON_STDIN_EOF: '1' }, slowSessionsPreload({ resumeMs: 0, closeMs: 1500 }));
    await waitFor(() => daemon.stdout().includes('listening'), 'banner');
    const healthBefore = await fetch(`http://127.0.0.1:${port}/health`);

    trigger(daemon);
    await waitFor(() => daemon.stdout().includes('closeAll called'), 'the close to start');
    const healthDuring = await fetch(`http://127.0.0.1:${port}/health`);

    expect(healthBefore.status).toBe(200);
    expect(healthDuring.status).toBe(503);
    expect(await healthDuring.json()).toEqual({ ok: false, status: 'shutting_down' });
    expect((await daemon.exited).code).toBe(0);
  }, 40_000);

  /** `resumeMs` counts from the moment the daemon receives the signal, so how late the signal arrives takes nothing from the margins. */
  const terminateDuringResume = async (delays: { resumeMs: number; closeMs: number; isShutdownClockVirtual?: boolean }) => {
    const preload = slowSessionsPreload({ ...delays, isResumeTimedFromSigterm: true });
    const { daemon } = await bootOnFreePort({ OPENFLEET_HOME: homeWith() }, preload);
    await waitFor(() => daemon.stdout().includes('resumeAll started'), 'the resume to start');

    const signalAt = Date.now();
    daemon.child.kill('SIGTERM');
    const { code } = await daemon.exited;

    return { code, elapsedMs: Date.now() - signalAt };
  };

  const resumeEndingLateMs = SHUTDOWN_GUARD_MS - 1_250;
  const terminateDuringLateResume = ({ closeMs }: { closeMs: number }) =>
    terminateDuringResume({ resumeMs: resumeEndingLateMs, closeMs, isShutdownClockVirtual: true });

  it('a resume that ends late in the shutdown guard still leaves the close the time to finish', async () => {
    const closeOverrunningTheGuardMs = 1_300;

    const { code } = await terminateDuringLateResume({ closeMs: closeOverrunningTheGuardMs });

    expect(code).toBe(0);
  }, 40_000);

  it('a close that outlasts the total cap after a late resume exits 3', async () => {
    const closeOutlastingTheTotalCapMs = 3_100;

    const { code } = await terminateDuringLateResume({ closeMs: closeOutlastingTheTotalCapMs });

    expect(code).toBe(3);
  }, 40_000);

  it('a resume that outlasts the shutdown guard exits 3 at the guard instead of hanging', async () => {
    const { code, elapsedMs } = await terminateDuringResume({ resumeMs: 60_000, closeMs: 0 });

    expect(code).toBe(3);
    expect(elapsedMs).toBeLessThan(SHUTDOWN_GUARD_MS + SLOW_MACHINE_MARGIN_MS);
  }, 40_000);
});

describe('probe: refused boots', () => {
  const CONFIG_LINE = /^openfleet: refusing to boot \(config: .*config\.json\): /;
  const GENERIC_LINE = /^openfleet: refusing to boot: /;
  const cases: [string, RegExp, () => { env: Record<string, string> }][] = [
    ['maxAgeMinutes 0', CONFIG_LINE, () => ({ env: { OPENFLEET_HOME: homeWith('{"workingState":{"maxAgeMinutes":0}}') } })],
    ['heartbeatDefaultSeconds 0', CONFIG_LINE, () => ({ env: { OPENFLEET_HOME: homeWith('{"managers":{"heartbeatDefaultSeconds":0}}') } })],
    ['unknown key in section', CONFIG_LINE, () => ({ env: { OPENFLEET_HOME: homeWith('{"workingState":{"maxAgeMinuts":5}}') } })],
    ['unknown key in managers', CONFIG_LINE, () => ({ env: { OPENFLEET_HOME: homeWith('{"managers":{"nope":5}}') } })],
    ['invalid JSON', CONFIG_LINE, () => ({ env: { OPENFLEET_HOME: homeWith('{ not json') } })],
    ['catastrophic handoverPatterns', CONFIG_LINE, () => ({ env: { OPENFLEET_HOME: homeWith('{"workingState":{"handoverPatterns":["(a+)+$"]}}') } })],
    ['unreadable config.json', CONFIG_LINE, () => { const home = homeWith('{}'); chmodSync(join(home, 'config.json'), 0o000); return { env: { OPENFLEET_HOME: home } }; }],
    ['malformed models section', CONFIG_LINE, () => ({ env: { OPENFLEET_HOME: homeWith('{"models":{"haiku":123}}') } })],
    ['non-numeric port', GENERIC_LINE, () => ({ env: { OPENFLEET_HOME: homeWith(), OPENFLEET_PORT: 'abc' } })],
    ['short admin token', GENERIC_LINE, () => { const home = homeWith(); writeFileSync(join(home, 'admin.token'), 'short'); return { env: { OPENFLEET_HOME: home } }; }],
    ['home is a file', GENERIC_LINE, () => { const home = homeWith(); const file = join(home, 'afile'); writeFileSync(file, 'x'); return { env: { OPENFLEET_HOME: join(file, 'sub') } }; }],
    ['database file that cannot be opened', GENERIC_LINE, () => { const home = homeWith(); mkdirSync(join(home, 'openfleet.db')); return { env: { OPENFLEET_HOME: home } }; }],
    ['home dir not writable', GENERIC_LINE, () => { const parent = homeWith(); chmodSync(parent, 0o500); return { env: { OPENFLEET_HOME: join(parent, 'home') } }; }],
  ];

  it.each(cases)('%s → exit 1, exactly one line, no stack, no raw zod, port free', async (_name, expectedLine, build) => {
    const { env } = build();
    const { daemon, port } = await bootOnFreePort(env);

    const { code } = await daemon.exited;

    const lines = daemon.stderr().trimEnd().split('\n');
    expect(code).toBe(1);
    expect(lines, daemon.stderr()).toHaveLength(1);
    expect(lines[0]).toMatch(expectedLine);
    expect(daemon.stderr()).not.toMatch(/\n\s+at |Error:|"code"|"origin"|daemon continuing/);
    expect(daemon.stdout()).not.toContain('listening');
    expect(await canConnect(port)).toBe(true);
  }, 40_000);

  it('a database file that cannot be opened → names its path and asks to check its permissions', async () => {
    const home = homeWith();
    mkdirSync(join(home, 'openfleet.db'));
    const { daemon } = await bootOnFreePort({ OPENFLEET_HOME: home });

    await daemon.exited;

    expect(daemon.stderr()).toContain(`(check the permissions of ${join(home, 'openfleet.db')})`);
  }, 40_000);

  it('an OPENFLEET_PORT that is not a number → says how to set it, without blaming config.json', async () => {
    const daemon = spawnDaemon({ OPENFLEET_HOME: homeWith(), OPENFLEET_PORT: 'abc' });

    await daemon.exited;

    expect(daemon.stderr()).toContain('set OPENFLEET_PORT to a port between 0 and 65535');
    expect(daemon.stderr()).not.toContain('config');
  }, 40_000);

  it('port already in use → exit 1, one stderr line naming the port and how to recover, other listener untouched', async () => {
    const blocker = createServer();
    servers.push(blocker);
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const { port } = blocker.address() as { port: number };
    const daemon = spawnDaemon({ OPENFLEET_HOME: homeWith(), OPENFLEET_PORT: String(port) });

    const { code } = await daemon.exited;

    expect(code).toBe(1);
    expect(daemon.stderr()).toBe(`openfleet: refusing to boot: port ${port} is already in use (stop the other process or set OPENFLEET_PORT)\n`);
    expect(blocker.listening).toBe(true);
  }, 40_000);

  it('a failure after the server listens (a stale launch directory that cannot be swept) → exit 1, one line naming the path to check, port free', async () => {
    const home = homeWith();
    const lockedDirectory = join(home, 'sessions', 'stale-session', 'locked');
    mkdirSync(lockedDirectory, { recursive: true });
    writeFileSync(join(lockedDirectory, 'settings.json'), '{}');
    chmodSync(lockedDirectory, 0o500);
    const { daemon, port } = await bootOnFreePort({ OPENFLEET_HOME: home });

    const { code } = await daemon.exited;

    const lines = daemon.stderr().trimEnd().split('\n');
    expect(code).toBe(1);
    expect(lines, daemon.stderr()).toHaveLength(1);
    expect(lines[0]).toMatch(/^openfleet: refusing to boot: /);
    expect(lines[0]).toContain('check the permissions of');
    expect(lines[0]).not.toContain('config');
    expect(daemon.stdout()).toContain('listening');
    expect(await canConnect(port)).toBe(true);
  }, 40_000);
});

describe('probe: boot ordering and reasons', () => {
  it('creates the home with the owner-only umask already in place because process guards are installed before the boot', async () => {
    const umaskFile = join(tempDirs.make('of-umask-'), 'umask-at-home-creation');
    const preload = join(tempDirs.make('of-preload-'), 'recordUmask.mjs');
    writeFileSync(preload, `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const mkdirSync = fs.mkdirSync;
      const writeFileSync = fs.writeFileSync;
      let recorded = false;
      fs.mkdirSync = (...args) => {
        if (!recorded) { recorded = true; writeFileSync(${JSON.stringify(umaskFile)}, process.umask().toString(8)); }
        return mkdirSync(...args);
      };
      syncBuiltinESMExports();
    `);
    const { daemon } = await bootOnFreePort({ OPENFLEET_HOME: homeWith() }, preload);
    await waitFor(() => daemon.stdout().includes('listening'), 'banner');
    daemon.child.kill('SIGTERM');
    await daemon.exited;

    expect(readFileSync(umaskFile, 'utf8')).toBe('77');
  }, 40_000);

  it('names the offending models key on the refusal line instead of a zod dump opener', async () => {
    const { daemon } = await bootOnFreePort({ OPENFLEET_HOME: homeWith('{"models":{"haiku":123}}') });

    await daemon.exited;

    expect(daemon.stderr()).toContain('models.haiku');
  }, 40_000);
});

describe('probe: runtime uncaught exception after boot', () => {
  it('logs "daemon continuing", keeps serving, and still shuts down cleanly', async () => {
    const preloadDir = tempDirs.make('of-preload-');
    const preload = join(preloadDir, 'throwLater.mjs');
    writeFileSync(preload, "setTimeout(() => { setTimeout(() => { throw new Error('boom-after-boot'); }, 10); }, 4000);\n");
    const { daemon, port } = await bootOnFreePort({ OPENFLEET_HOME: homeWith() }, preload);
    await waitFor(() => daemon.stdout().includes('listening'), 'banner');

    await waitFor(() => daemon.stderr().includes('uncaughtException: daemon continuing'), 'guard log');
    const stillAlive = daemon.child.exitCode === null;
    const stillListening = !(await canConnect(port));
    daemon.child.kill('SIGTERM');
    const { code } = await daemon.exited;

    expect(stillAlive).toBe(true);
    expect(stillListening).toBe(true);
    expect(code).toBe(0);
  }, 60_000);
});

describe('probe: fatal line secrecy', () => {
  const runRefusal = async (error: unknown) => {
    const written: string[] = [];
    await refuseBootOnFailure(async () => { throw error; }, { configPath: '/h/config.json', writeStderr: (t) => written.push(t), exit: () => { throw new Error('exit'); } }).catch(() => undefined);
    return written.join('');
  };

  it('does not print the stack or later lines of an error that carries a secret there', async () => {
    const error = new Error('bad settings\nadmin=SECRET-TOKEN-123');
    error.stack = 'Error: bad settings\n    at SECRET-TOKEN-123';

    const line = await runRefusal(error);

    expect(line).not.toContain('SECRET');
  });

  it('prints only the first line for a non-Error throw (a string carrying a secret on line 2)', async () => {
    const line = await runRefusal('boom\nSECRET-TOKEN-123');

    expect(line).not.toContain('SECRET');
  });

  it('survives a thrown undefined/null/object without throwing itself', async () => {
    expect(await runRefusal(undefined)).toContain('refusing to boot');
    expect(await runRefusal(null)).toContain('refusing to boot');
    expect(await runRefusal({ message: 'x' })).toContain('refusing to boot');
  });
});
