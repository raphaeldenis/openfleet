import { escalationIdOfDaemonLine, type Session, type WorkingState } from '@openfleet/shared';

export interface AttentionItem {
  readonly session: Session;
  readonly questions: readonly string[];
  readonly blockers: readonly string[];
  readonly updatedAt: string;
  /** True while every line the agent shows is one the human's delivered reply already answered. */
  readonly isAnswered: boolean;
  /** When the reply that answered the lines reached the agent; undefined while unanswered. */
  readonly answeredAt: string | undefined;
  /** The reply that answered the lines, when it is known; undefined while unanswered. */
  readonly replyText: string | undefined;
}

/** What the human replied to: the lines the agent showed when the reply was delivered. */
export interface AnsweredReply {
  readonly deliveredAt: string;
  readonly answeredLines: readonly string[];
  /** The reply that was sent, trimmed and capped; absent on entries stored before replies were kept. */
  readonly replyText?: string;
  /**
   * True when this client watched the lines stay on screen since the delivery. A reply remembered from an earlier
   * run of the app has no such witness, so the agent writing its state after the delivery counts as asking again.
   */
  readonly isWatchedSinceDelivery?: boolean;
}

const MAX_SHOWN_COUNT = 99;

const ESCALATION_LINE_PREFIX = /^\[esc:([^\]]+)\]/;

/** The question of a `[esc:<id>]` line without its prefix, or undefined when the line carries none of these escalations. */
export function questionOfEscalationLine(line: string, escalationIds: ReadonlySet<string>): string | undefined {
  const trimmedLine = line.trim();
  const [prefix, escalationId] = ESCALATION_LINE_PREFIX.exec(trimmedLine) ?? [];
  const isOfTheseEscalations = escalationId !== undefined && escalationIds.has(escalationId);
  return isOfTheseEscalations ? trimmedLine.slice(prefix!.length).trim() : undefined;
}

/**
 * The state without the lines the daemon wrote for known escalations: an open one is asked by its card, a settled one is answered.
 * Any other text behind an `[esc:<id>]` prefix stays in sight.
 */
export function withoutKnownEscalationLines(state: WorkingState, knownEscalationIds: ReadonlySet<string>): WorkingState {
  const isDaemonLineOfKnownEscalation = (line: string): boolean => {
    const escalationId = escalationIdOfDaemonLine(line.trim());
    return escalationId !== undefined && knownEscalationIds.has(escalationId);
  };
  const questionsForHuman = state.questionsForHuman.filter((line) => !isDaemonLineOfKnownEscalation(line));
  return questionsForHuman.length === state.questionsForHuman.length ? state : { ...state, questionsForHuman };
}

export function statesWithoutKnownEscalationLines(states: ReadonlyMap<string, WorkingState>, knownEscalationIds: ReadonlySet<string>): ReadonlyMap<string, WorkingState> {
  if (knownEscalationIds.size === 0) return states;
  return new Map([...states].map(([sessionId, state]) => [sessionId, withoutKnownEscalationLines(state, knownEscalationIds)]));
}

/** The questions and blockers the agent shows the human, trimmed so a rewrite with the same words compares equal. */
export function linesAskedOf(state: WorkingState): string[] {
  return [...state.questionsForHuman, ...state.blockers].map((line) => line.trim());
}

function isAnsweredBy(reply: AnsweredReply, shown: { readonly linesAsked: readonly string[]; readonly stateUpdatedAt: string }): boolean {
  const areAllLinesAnswered = shown.linesAsked.every((line) => reply.answeredLines.includes(line));
  if (!areAllLinesAnswered) return false;
  const isStateWrittenAfterDelivery = Date.parse(shown.stateUpdatedAt) > Date.parse(reply.deliveredAt);
  const isSameAskNotProvenAnymore = isStateWrittenAfterDelivery && !reply.isWatchedSinceDelivery;
  return !isSameAskNotProvenAnymore;
}

/** The open sessions whose state asks the human something or reports a blocker, in session order. */
export function attentionItemsOf(
  sessions: readonly Session[],
  states: ReadonlyMap<string, WorkingState>,
  answeredReplyBySessionId: ReadonlyMap<string, AnsweredReply> = new Map(),
): AttentionItem[] {
  return sessions.flatMap((session) => {
    const state = states.get(session.id);
    const isClosed = session.state === 'closed';
    if (isClosed || !state) return [];
    const linesAsked = linesAskedOf(state);
    const needsHuman = linesAsked.length > 0;
    if (!needsHuman) return [];
    const answeredReply = answeredReplyBySessionId.get(session.id);
    const isAnswered = answeredReply !== undefined && isAnsweredBy(answeredReply, { linesAsked, stateUpdatedAt: state.updatedAt });
    const answeredAt = isAnswered ? answeredReply.deliveredAt : undefined;
    const replyText = isAnswered ? answeredReply.replyText : undefined;
    return [{ session, questions: state.questionsForHuman, blockers: state.blockers, updatedAt: state.updatedAt, isAnswered, answeredAt, replyText }];
  });
}

export function itemsNeedingYouOf(items: readonly AttentionItem[]): AttentionItem[] {
  return items.filter((item) => !item.isAnswered);
}

export function answeredItemsOf(items: readonly AttentionItem[]): AttentionItem[] {
  return items.filter((item) => item.isAnswered);
}

export function inboxCountLabelOf(count: number): { text: string; ariaLabel: string } {
  const text = count > MAX_SHOWN_COUNT ? `${MAX_SHOWN_COUNT}+` : String(count);
  return { text, ariaLabel: count === 1 ? '1 item needs you' : `${count} items need you` };
}
