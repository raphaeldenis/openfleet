import { homedir } from 'node:os';
import type { Harness } from '../harness.js';
import { GeminiCliHarness } from './geminiCliHarness.js';
import { loadGeminiCliSettings } from './geminiCliSettings.js';
import { defaultSystemPoliciesDirectory } from './geminiPolicyCheck.js';

/** Returns the Gemini adapter when config.json reserves a repository and pins a binary; otherwise nothing, and the adapter does not exist. */
export function geminiHarnessesFromConfig({ configPath, sessionsRoot }: { configPath: string; sessionsRoot: string }): Harness[] {
  const { reservedRepositories, binaryPath } = loadGeminiCliSettings(configPath);
  const isReservedAndPinned = reservedRepositories.length > 0 && binaryPath !== undefined;
  if (!isReservedAndPinned) return [];
  return [new GeminiCliHarness({ binaryPath, sessionsRoot, userHome: homedir(), systemPoliciesDirectory: defaultSystemPoliciesDirectory(), reservedRepositories })];
}
