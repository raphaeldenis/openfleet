import { isValidModelId, type PermissionMode } from '@openfleet/shared';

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
}

export interface GeminiLaunchConfig {
  command: 'gemini';
  args: string[];
}

/** Builds the argv of one read-only Gemini turn. The message body is not part of it: the runner writes it to stdin. */
export function buildGeminiLaunchConfig(turn: GeminiTurn): GeminiLaunchConfig {
  refuseAnyPermissionModeThatCouldWrite(turn.permissionMode);
  refuseAnInvalidModel(turn.model);
  refuseAnAdminPolicyPathThatHoldsAComma(turn.adminPolicyPath);

  const stdinInstructionArgs = ['-p', STDIN_INSTRUCTION];
  const readOnlyArgs = ['-o', 'json', '--approval-mode', 'plan', '--admin-policy', turn.adminPolicyPath];
  const modelArgs = turn.model === undefined ? [] : ['-m', turn.model];
  const conversationArgs = turn.isFirstTurn ? startConversationArgs(turn.conversationId) : ['--resume', 'latest'];

  return { command: 'gemini', args: [...stdinInstructionArgs, ...readOnlyArgs, ...modelArgs, ...conversationArgs] };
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
  if (isModelAbsent || isValidModelId(model)) return;
  throw new Error(`refusing to launch with an invalid model id: "${model}"`);
}

function refuseAnyPermissionModeThatCouldWrite(permissionMode: PermissionMode | undefined): void {
  const isReadOnly = READ_ONLY_PERMISSION_MODES.includes(permissionMode);
  if (isReadOnly) return;
  throw new Error(`gemini-cli runs read-only: the permission mode "${permissionMode}" is refused`);
}
