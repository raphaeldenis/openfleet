import type { Approval, Session, WorkingState } from '@openfleet/shared';
import { showBidiControlsAsEscapes } from '../core/bidi-escapes';
import { attentionItemsOf, itemsNeedingYouOf, type AnsweredReply } from '../working-state/attention-items';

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
}

function gatedCallLineOf({ toolName, toolInput }: Approval): string {
  const command = (toolInput as { command?: unknown } | null | undefined)?.command;
  const inputText = typeof command === 'string' ? command : JSON.stringify(toolInput);
  return `${toolName}: ${inputText} (gated)`;
}

/** The gated calls, open questions and unanswered blockers of each child, by session id. */
export function childWaitsBySessionId({ children, states, answeredReplies, approvals }: FleetAsks): ReadonlyMap<string, ChildWaits> {
  const unansweredItems = itemsNeedingYouOf(attentionItemsOf(children, states, answeredReplies));
  return new Map(
    children.map((child) => {
      const item = unansweredItems.find(({ session }) => session.id === child.id);
      const gatedCalls = approvals.filter(({ sessionId }) => sessionId === child.id).map(gatedCallLineOf);
      const pendingLines = [...gatedCalls, ...(item?.questions ?? [])].map(showBidiControlsAsEscapes);
      const blockers = (item?.blockers ?? []).map(showBidiControlsAsEscapes);
      return [child.id, { pendingLines, blockers }];
    }),
  );
}
