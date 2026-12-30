import type { Approval, Session, WorkingState } from '@openfleet/shared';
import { showBidiControlsAsEscapes } from '../core/bidi-escapes';
import { attentionItemsOf, itemsNeedingYouOf, questionOfEscalationLine, statesWithoutKnownEscalationLines, type AnsweredReply } from '../working-state/attention-items';

/** What one child waits on, as the children table shows it. */
export interface ChildWaits {
  readonly pendingLines: readonly string[];
  readonly blockers: readonly string[];
}

export const NOTHING_AWAITED: ChildWaits = { pendingLines: [], blockers: [] };

interface FleetAsks {
  readonly children: readonly Session[];
  readonly states: ReadonlyMap<string, WorkingState>;
  readonly answeredReplies: ReadonlyMap<string, AnsweredReply>;
  readonly approvals: readonly Approval[];
  readonly openEscalationIds: ReadonlySet<string>;
  readonly knownEscalationIds: ReadonlySet<string>;
}

function gatedCallLineOf({ toolName, toolInput }: Approval): string {
  const command = (toolInput as { command?: unknown } | null | undefined)?.command;
  const inputText = typeof command === 'string' ? command : (JSON.stringify(toolInput) ?? '');
  return `${toolName}: ${inputText} (gated)`;
}

function gatedCallLinesOf(child: Session, approvals: readonly Approval[]): string[] {
  if (child.state !== 'waiting_permission') return [];
  return approvals.filter(({ sessionId, status }) => sessionId === child.id && status === 'pending').map(gatedCallLineOf);
}

/** This screen has no escalation card, so an open escalation's question says where it is answered. */
function questionLineOf(line: string, openEscalationIds: ReadonlySet<string>): string {
  const escalatedQuestion = questionOfEscalationLine(line, openEscalationIds);
  return escalatedQuestion === undefined ? line : `${escalatedQuestion} (in the Inbox)`;
}

/** The gated calls, open questions and unanswered blockers of each child, by session id. */
export function childWaitsBySessionId({ children, states, answeredReplies, approvals, openEscalationIds, knownEscalationIds }: FleetAsks): ReadonlyMap<string, ChildWaits> {
  const settledEscalationIds = new Set([...knownEscalationIds].filter((id) => !openEscalationIds.has(id)));
  const unsettledStates = statesWithoutKnownEscalationLines(states, settledEscalationIds);
  const unansweredItems = itemsNeedingYouOf(attentionItemsOf(children, unsettledStates, answeredReplies));
  return new Map(
    children.map((child) => {
      const item = unansweredItems.find(({ session }) => session.id === child.id);
      const questionLines = (item?.questions ?? []).map((line) => questionLineOf(line, openEscalationIds));
      const pendingLines = [...gatedCallLinesOf(child, approvals), ...questionLines].map(showBidiControlsAsEscapes);
      const blockers = (item?.blockers ?? []).map(showBidiControlsAsEscapes);
      return [child.id, { pendingLines, blockers }];
    }),
  );
}
