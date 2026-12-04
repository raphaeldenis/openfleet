import { isAbsolute } from 'node:path';
import { isValidModelId, type PermissionMode } from '@openfleet/shared';

/**
 * The only model names a turn may pass to `-m`. Each one is established by the lot 1 launcher report
 * (~/Documents/scape-team/gemini/lot1-rapport.md): `pro` is the default alias of the five real calls (l.46-47) and
 * `gemini-3.1-pro-preview` is the model it resolved to in the journal of those calls (l.31). The aliases `auto`, `flash`
 * and `flash-lite` are listed by the plan (f) and read in the package (l.47) but never run, so they are not approved.
 */
export const APPROVED_GEMINI_MODELS: readonly string[] = ['pro', 'gemini-3.1-pro-preview'];

const CONVERSATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// `-p` is appended to what Gemini reads on stdin, where the runner writes the untrusted message body.
const STDIN_INSTRUCTION = 'Answer the message received on standard input.';
const READ_ONLY_PERMISSION_MODES: ReadonlyArray<PermissionMode | undefined> = [undefined, 'plan', 'manual'];

export interface GeminiTurn {
  conversationId: string;
  isFirstTurn: boolean;
  model?: string;
  adminPolicyPath: string;
  permissionMode?: PermissionMode;
  /** Absolute folders the CLI may read besides its launch folder: the repository reaches Gemini only this way. */
  includeDirectories?: string[];
}

export interface GeminiLaunchConfig {
  command: 'gemini';
  args: string[];
}

/** Throws on the permission mode and the model a turn may never run with; callable at launch, before any file is written. */
export function refuseAnUnsafeGeminiLaunch({ permissionMode, model }: Pick<GeminiTurn, 'permissionMode' | 'model'>): void {
  refuseAnyPermissionModeThatCouldWrite(permissionMode);
  refuseAnInvalidModel(model);
}

/** Builds the argv of one read-only Gemini turn. The message body is not part of it: the runner writes it to stdin. */
export function buildGeminiLaunchConfig(turn: GeminiTurn): GeminiLaunchConfig {
  refuseAnUnsafeGeminiLaunch(turn);
  refuseAnIncludedDirectoryThatIsUnsafe(turn.includeDirectories ?? []);
  refuseAnAdminPolicyPathThatHoldsAComma(turn.adminPolicyPath);

  const stdinInstructionArgs = ['-p', STDIN_INSTRUCTION];
  const readOnlyArgs = ['-o', 'json', '--approval-mode', 'plan', '--admin-policy', turn.adminPolicyPath];
  const modelArgs = turn.model === undefined ? [] : ['-m', turn.model];
  const includeArgs = (turn.includeDirectories ?? []).flatMap((directory) => ['--include-directories', directory]);
  const conversationArgs = turn.isFirstTurn ? startConversationArgs(turn.conversationId) : ['--resume', 'latest'];

  return { command: 'gemini', args: [...stdinInstructionArgs, ...readOnlyArgs, ...modelArgs, ...includeArgs, ...conversationArgs] };
}

function startConversationArgs(conversationId: string): string[] {
  const isUuid = CONVERSATION_ID_PATTERN.test(conversationId);
  if (!isUuid) throw new Error(`refusing to start a Gemini conversation with a conversation id that is not a uuid: "${conversationId}"`);
  return ['--session-id', conversationId];
}

// `--admin-policy` reads a comma as the separator of several policy paths.
function refuseAnAdminPolicyPathThatHoldsAComma(adminPolicyPath: string): void {
  const holdsAComma = adminPolicyPath.includes(',');
  if (!holdsAComma) return;
  throw new Error(`refusing an admin policy path that holds a comma: "${adminPolicyPath}"`);
}

function refuseAnInvalidModel(model: string | undefined): void {
  const isModelAbsent = model === undefined;
  if (isModelAbsent) return;
  if (!isValidModelId(model)) throw new Error(`refusing to launch with an invalid model id: "${model}"`);
  const isApproved = APPROVED_GEMINI_MODELS.includes(model);
  if (!isApproved) throw new Error(`refusing to launch with a model that is not an approved Gemini model: "${model}"`);
}

// A comma is the separator of several directories in the option; a leading dash would read as an option.
function refuseAnIncludedDirectoryThatIsUnsafe(directories: string[]): void {
  const unsafeDirectory = directories.find((directory) => !isAbsolute(directory) || directory.includes(','));
  if (unsafeDirectory === undefined) return;
  throw new Error(`refusing an included directory that is not absolute or holds a comma: "${unsafeDirectory}"`);
}

function refuseAnyPermissionModeThatCouldWrite(permissionMode: PermissionMode | undefined): void {
  const isReadOnly = READ_ONLY_PERMISSION_MODES.includes(permissionMode);
  if (isReadOnly) return;
  throw new Error(`gemini-cli runs read-only: the permission mode "${permissionMode}" is refused`);
}
