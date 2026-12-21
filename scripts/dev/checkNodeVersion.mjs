import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_PIN_FILE = fileURLToPath(new URL('../release/node-version.txt', import.meta.url));

function readOptionValue(args, optionName) {
  const optionIndex = args.indexOf(optionName);
  return optionIndex === -1 ? undefined : args[optionIndex + 1];
}

function buildMismatchNotice({ pinnedVersion, foundVersion }) {
  const pinnedNodeBinDirectory = join(homedir(), '.nvm', 'versions', 'node', `v${pinnedVersion}`, 'bin');
  return `Node ${pinnedVersion} expected (scripts/release/node-version.txt), found ${foundVersion}: some tests may fail. Fix: env PATH=${pinnedNodeBinDirectory}:$PATH <command>\n`;
}

export function warnOnNodeVersionMismatch({ pinFile = DEFAULT_PIN_FILE, foundVersion = process.versions.node, writeStderr = (text) => process.stderr.write(text) } = {}) {
  if (!existsSync(pinFile)) return;
  const pinnedVersion = readFileSync(pinFile, 'utf8').trim();
  const isPinned = pinnedVersion === foundVersion;
  if (isPinned) return;
  writeStderr(buildMismatchNotice({ pinnedVersion, foundVersion }));
}

const isRunAsScript = process.argv[1] === fileURLToPath(import.meta.url);
if (isRunAsScript) {
  const args = process.argv.slice(2);
  warnOnNodeVersionMismatch({ pinFile: readOptionValue(args, '--pin-file'), foundVersion: readOptionValue(args, '--found') });
}

export default function setup() {
  warnOnNodeVersionMismatch();
}
