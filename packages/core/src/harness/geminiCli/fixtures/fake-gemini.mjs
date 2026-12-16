// A stand-in for the Gemini CLI, run by the tests only. It never talks to a network and never reads a login file.
//
// The directory named by FAKE_GEMINI_DIR (set by the wrapper script the test writes, removed from the recorded
// environment) holds `scenario.json` and receives `calls/<n>.json`, one record per invocation:
//   argv, env, cwd, stdin, pid, startedAtMs, endedAtMs, childPid, settingsText, policyText.
// scenario.json: { "turns": [ { "mode": "success" | "quota" | "garbage" | "slow" | "hang" | "crash" | "child" | "hang-ignoring-sigint",
//                               "response": string, "delayMs": number } ] }; the last turn repeats once the list is used up.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const fakeDirectory = process.env.FAKE_GEMINI_DIR;
const callsDirectory = join(fakeDirectory, 'calls');
mkdirSync(callsDirectory, { recursive: true });
const callNumber = readdirSync(callsDirectory).length + 1;
const callPath = join(callsDirectory, `${callNumber}.json`);

const { turns } = JSON.parse(readFileSync(join(fakeDirectory, 'scenario.json'), 'utf8'));
const turn = turns[Math.min(callNumber, turns.length) - 1];

const { FAKE_GEMINI_DIR: _fakeDirectory, ...recordedEnvironment } = process.env;
const record = {
  argv: process.argv.slice(2),
  env: recordedEnvironment,
  cwd: process.cwd(),
  pid: process.pid,
  startedAtMs: Date.now(),
  settingsText: readIfPresent(join(process.env.GEMINI_CLI_HOME ?? '', '.gemini', 'settings.json')),
  policyText: readIfPresent(join(process.env.GEMINI_CLI_HOME ?? '', '.gemini', 'openfleet-deny-shell.toml')),
};
// Written aside then renamed, so a test that polls the calls never reads a half-written record.
const save = () => {
  const pendingPath = join(fakeDirectory, `pending-${process.pid}.json`);
  writeFileSync(pendingPath, JSON.stringify(record));
  renameSync(pendingPath, callPath);
};

function readIfPresent(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

function readStdin() {
  return new Promise((resolveStdin) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolveStdin(Buffer.concat(chunks).toString('utf8')));
  });
}

const pause = (ms) => new Promise((resolvePause) => setTimeout(resolvePause, ms));
const hangForever = () => new Promise(() => setInterval(() => undefined, 1000));

function finish(exitCode) {
  record.endedAtMs = Date.now();
  save();
  // A large write to a pipe may still be pending: exit only once both streams have flushed.
  process.stdout.write('', () => process.stderr.write('', () => process.exit(exitCode)));
}

function answer(response) {
  process.stdout.write(JSON.stringify({ session_id: 'fake-conversation', response, stats: { models: { 'gemini-3.1-pro-preview': { api: { totalRequests: 1 } } } } }));
}

record.stdin = await readStdin();
// A turn that ignores signals publishes its call only once its handlers are installed: a test that kills on the record never beats them.
const publishesAfterInstallingHandlers = turn.mode === 'hang-ignoring-signals' || turn.mode === 'hang-ignoring-sigint';
if (!publishesAfterInstallingHandlers) save();

switch (turn.mode) {
  case 'success':
    answer(turn.response ?? 'OK');
    finish(0);
    break;
  case 'slow':
    await pause(turn.delayMs ?? 300);
    answer(turn.response ?? 'OK');
    finish(0);
    break;
  case 'quota':
    process.stderr.write(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: turn.response ?? 'Too many requests for this user' } }));
    finish(1);
    break;
  case 'garbage':
    process.stdout.write('this is not json {');
    finish(0);
    break;
  case 'crash':
    process.stderr.write(turn.stderr ?? turn.response ?? 'fake gemini crashed');
    finish(1);
    break;
  case 'leader-exits-child-holds-pipes': {
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
    record.childPid = grandchild.pid;
    finish(0);
    break;
  }
  case 'child': {
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });
    record.childPid = grandchild.pid;
    save();
    await hangForever();
    break;
  }
  case 'hang-ignoring-sigint':
    process.on('SIGINT', () => undefined);
    save();
    await hangForever();
    break;
  case 'hang-ignoring-signals':
    process.on('SIGINT', () => undefined);
    process.on('SIGTERM', () => undefined);
    save();
    await hangForever();
    break;
  default:
    await hangForever();
}
