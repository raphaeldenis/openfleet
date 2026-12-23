import { homedir } from 'node:os';
import { join } from 'node:path';
import * as pty from 'node-pty';
import { OpenFleetError } from '@openfleet/shared';
import { findExecutable, pathDirectoriesOf } from '../../process/executableOnPath.js';
import type { ConversationPresence, Harness, HarnessHandle, HarnessLaunch } from '../harness.js';
import { childEnvironmentForClaudeCli } from '../../process/childEnvironment.js';
import { sharedCargoTargetFor } from '../../process/sharedCargoTarget.js';
import { probePtyUsage as probeSystemPtyUsage, type PtyUsageProbe } from '../../process/ptyUsage.js';
import { assertPtyHeadroom, classifyPtySpawnFailure } from '../ptySpawnFailure.js';
import { log } from '../../logger.js';
import { frameForPaste } from './bracketedPaste.js';
import { probeProcess } from './probeProcess.js';
import { conversationPresence } from './claudeProjects.js';
import { buildClaudeLaunchConfig } from './launchConfig.js';
import { findPermissiveSettingsWarning } from './permissiveSettings.js';
import { deleteTokenFiles, pathsIn, tokenFilesDirFor, writeTokenFiles } from './tokenFiles.js';
import { markDirectoryTrusted } from './trustDirectory.js';

export class ClaudeCliHarness implements Harness {
  readonly id = 'claude-cli' as const;
  readonly policyEnforcement = 'hook' as const;

  constructor(
    private readonly sessionsRoot: string = join(homedir(), '.openfleet', 'sessions'),
    private readonly env: NodeJS.ProcessEnv = globalThis.process.env,
    private readonly claudeConfigPath: string = join(homedir(), '.claude.json'),
    /** The root of the shared Cargo target directories; absent leaves the child's Cargo target alone. */
    private readonly cargoTargetRoot?: string,
    private readonly probePtyUsage: PtyUsageProbe = probeSystemPtyUsage,
    private readonly platform: NodeJS.Platform = globalThis.process.platform,
  ) {}

  conversationExists(conversation: { cliSessionId: string; directory: string; configDir?: string }): ConversationPresence {
    // The transcripts of an alternate profile live inside it, and no file of a profile is read.
    if (conversation.configDir !== undefined) return 'unknown';
    return conversationPresence(conversation);
  }

  findProjectSettingsWarning(directory: string): string | undefined {
    return findPermissiveSettingsWarning(directory);
  }

  binaryPath(): string | undefined {
    return findExecutable(CLAUDE_COMMAND, pathDirectoriesOf(this.env));
  }

  start(launch: HarnessLaunch): HarnessHandle {
    this.assertClaudeIsOnThePath();
    // Every session runs in a directory this daemon itself created (a worktree
    // under OPENFLEET_HOME, or one the operator pointed the daemon at) — Claude
    // Code's first-run folder-trust dialog would otherwise block the PTY
    // forever waiting for a keypress nothing ever sends.
    // An alternate profile keeps its own trust state, which is not read or written here: the CLI may ask in the terminal.
    if (launch.configDir === undefined) markDirectoryTrusted(this.claudeConfigPath, launch.directory);
    // A fresh per-launch directory (not just per-session) so a resume, reopen, or crash-recovery relaunch
    // never collides with a file an earlier, not-yet-cleaned-up launch of the same session left behind.
    const tokenFilesDir = tokenFilesDirFor(this.sessionsRoot, launch.sessionId);
    const config = buildClaudeLaunchConfig(launch, pathsIn(tokenFilesDir));
    writeTokenFiles(tokenFilesDir, config.settings, config.mcpConfig, config.hookCurlConfig);
    let process: pty.IPty;
    try {
      assertPtyHeadroom({ platform: this.platform, probeUsage: this.probePtyUsage });
      process = pty.spawn(config.command, config.args, {
        name: 'xterm-256color',
        cols: 120,
        rows: 40,
        cwd: launch.directory,
        env: { ...this.sharedCargoTargetVariable(launch.directory), ...childEnvironmentForClaudeCli(this.env), TERM: 'xterm-256color', ...(launch.configDir !== undefined && { CLAUDE_CONFIG_DIR: launch.configDir }), ...instructionFilesOfAddedDirectoriesOff(launch) },
      });
    } catch (err) {
      deleteTokenFiles(tokenFilesDir);
      throw classifyPtySpawnFailure(err, this.probePtyUsage);
    }
    let cleanedUp = false;
    process.onExit(() => {
      if (cleanedUp) return;
      cleanedUp = true;
      try {
        deleteTokenFiles(tokenFilesDir);
      } catch (err) {
        log('error', `claudeCliHarness: failed to delete session token files at ${tokenFilesDir}`, err);
      }
    });
    const resumeOutput = launch.resuming ? watchForConversationNotFound(process) : undefined;
    return {
      probeProcess: () => cleanedUp ? 'exited' : probeProcess(process.pid),
      write: (data) => process.write(data),
      typeMessage: (body) => process.write(frameForPaste(body)),
      resize: (cols, rows) => process.resize(cols, rows),
      kill: (options) => process.kill(options?.force ? 'SIGKILL' : 'SIGTERM'),
      onData: (listener) => process.onData(listener).dispose,
      onExit: (listener) => process.onExit((exit) => listener(exitCodeOf(exit), { wasConversationNotFound: resumeOutput?.hasConversationNotFound() ?? false })).dispose,
    };
  }

  // Placed before the inherited environment, so a value the daemon already carries wins even without the early return of sharedCargoTargetFor.
  private sharedCargoTargetVariable(directory: string): NodeJS.ProcessEnv {
    if (this.cargoTargetRoot === undefined) return {};
    const target = sharedCargoTargetFor({ directory, cargoTargetRoot: this.cargoTargetRoot, parentEnv: this.env });
    return target === undefined ? {} : { CARGO_TARGET_DIR: target };
  }

  // Resolved on the PATH the pty gets. The envelope carries no PATH: the log line names the directories searched.
  private assertClaudeIsOnThePath(): void {
    const searchedDirectories = pathDirectoriesOf(this.env);
    if (findExecutable(CLAUDE_COMMAND, searchedDirectories) !== undefined) return;
    log('warn', 'claude is not executable in any PATH directory of the daemon', undefined, { code: 'claude_not_found', searchedDirectories });
    throw new OpenFleetError('claude_not_found', 'the claude CLI is not on the daemon PATH.', { hint: 'Install Claude Code or start the daemon from a shell where claude runs.' });
  }
}

const CLAUDE_COMMAND = 'claude';
const SIGNAL_EXIT_CODE_BASE = 128;
// The CLI prints this, followed by the conversation id, when asked to resume a conversation it has no transcript for.
const CONVERSATION_NOT_FOUND_PHRASE = 'No conversation found with session ID';
const RESUME_OUTPUT_TAIL_LENGTH = 2048;
const ANSI_ESCAPE_SEQUENCE = /\u001b\[[0-9;?]*[A-Za-z]/g;

// The CLI loads the CLAUDE.md of a directory added with --add-dir when this variable is 1; a launch that adds directories to read never loads it, whatever the daemon environment says.
const ADDED_DIRECTORIES_CLAUDE_MD_VARIABLE = 'CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD';

function instructionFilesOfAddedDirectoriesOff(launch: HarnessLaunch): NodeJS.ProcessEnv {
  const addsDirectories = (launch.readDirectories ?? []).length > 0;
  return addsDirectories ? { [ADDED_DIRECTORIES_CLAUDE_MD_VARIABLE]: '0' } : {};
}

// Reads the pty output of a resume, keeping only a bounded tail, so a phrase split across chunks or colored still matches.
function watchForConversationNotFound(process: pty.IPty): { hasConversationNotFound(): boolean } {
  let outputTail = '';
  process.onData((data) => { outputTail = (outputTail + data).slice(-RESUME_OUTPUT_TAIL_LENGTH); });
  return {
    hasConversationNotFound: () => outputTail.replace(ANSI_ESCAPE_SEQUENCE, '').replace(/\s+/g, ' ').includes(CONVERSATION_NOT_FOUND_PHRASE),
  };
}

// node-pty reports a signal death as exitCode 0 plus the signal; the shell convention (128 + signal) keeps it distinguishable from a clean exit.
function exitCodeOf({ exitCode, signal }: { exitCode: number; signal?: number }): number {
  const wasKilledBySignal = signal !== undefined && signal > 0;
  return wasKilledBySignal ? SIGNAL_EXIT_CODE_BASE + signal : exitCode;
}
