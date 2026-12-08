import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import type { Harness } from '../harness.js';
import { log } from '../../logger.js';
import { GeminiCliHarness } from './geminiCliHarness.js';
import { loadGeminiCliSettings } from './geminiCliSettings.js';
import { defaultSystemPoliciesDirectory } from './geminiPolicyCheck.js';

/** Why the pinned path cannot be the Gemini executable, or undefined when it is an executable file reached without a `..` segment. */
function unusableReasonOfBinary(binaryPath: string): string | undefined {
  const hasParentSegment = binaryPath.split('/').includes('..');
  if (hasParentSegment) return 'it holds a .. segment';
  try {
    if (!statSync(binaryPath).isFile()) return 'it is not a file';
    accessSync(binaryPath, constants.X_OK);
    return undefined;
  } catch {
    return 'it does not exist or is not executable';
  }
}

/** Returns the Gemini adapter when config.json reserves a repository and pins a usable binary; otherwise nothing, and the adapter does not exist. */
export function geminiHarnessesFromConfig({ configPath, sessionsRoot, assertEnoughDiskSpace }: { configPath: string; sessionsRoot: string; assertEnoughDiskSpace?: () => void }): Harness[] {
  const { reservedRepositories, binaryPath } = loadGeminiCliSettings(configPath);
  const isReservedAndPinned = reservedRepositories.length > 0 && binaryPath !== undefined;
  if (!isReservedAndPinned) return [];
  const unusableReason = unusableReasonOfBinary(binaryPath);
  if (unusableReason !== undefined) {
    log('warn', `geminiCli.binaryPath at ${configPath} is not used, the Gemini adapter is not registered: ${unusableReason}`);
    return [];
  }
  return [new GeminiCliHarness({ binaryPath, sessionsRoot, userHome: homedir(), systemPoliciesDirectory: defaultSystemPoliciesDirectory(), reservedRepositories, assertEnoughDiskSpace })];
}
