import * as z from 'zod';
import { ReproClaimSchema } from './reproClaim.js';

/** The role of the session the daemon spawns to decide the technical questions of a batch. */
export const ARBITER_ROLE = 'arbiter';

/** Classes whose questions the manager decides with the arbiter, never with a human. */
const ARBITRABLE_CLASSES = ['factual', 'technical'] as const;

/** Classes whose questions can reach a human: the closed list the daemon escalates. */
export const ESCALATING_CLASSES = ['contract', 'security', 'deployment', 'history_rewrite', 'dod_waiver', 'spend', 'visual_qa'] as const;
export type EscalatingClass = (typeof ESCALATING_CLASSES)[number];

export const QUESTION_CLASSES = [...ARBITRABLE_CLASSES, ...ESCALATING_CLASSES] as const;
export type QuestionClass = (typeof QUESTION_CLASSES)[number];

/** The two escalating classes no project can take off its human list. */
export const UNREMOVABLE_ESCALATING_CLASSES = ['contract', 'security'] as const satisfies readonly EscalatingClass[];

export const isQuestionClass = (value: string): value is QuestionClass => (QUESTION_CLASSES as readonly string[]).includes(value);
export const isEscalatingClass = (value: string): value is EscalatingClass => (ESCALATING_CLASSES as readonly string[]).includes(value);

export const MAX_QUESTIONS_PER_BATCH = 20;
const MAX_QUESTION_ID_CHARS = 20;
const QUESTION_IDENTIFIER_PATTERN = /^[A-Za-z0-9_.:-]+$/;
export const isQuestionIdentifier = (value: string): boolean => QUESTION_IDENTIFIER_PATTERN.test(value);
const QUESTION_IDENTIFIER_MESSAGE = 'must be an identifier of letters, digits, hyphens, underscores, dots and colons, such as q1';
const MAX_QUESTION_CLASS_CHARS = 64;
const MAX_QUESTION_TEXT_CHARS = 300;
const MAX_QUESTION_OPTIONS = 4;
const MAX_QUESTION_PATHS = 20;
const MAX_QUESTION_PATH_CHARS = 300;
const MAX_DECISION_CHARS = 600;
const MAX_CRITERIA_REASONS = 5;
const MAX_CRITERIA_REASON_CHARS = 300;

/**
 * `class` stays a free string: a value outside the vocabulary is read as unknown and goes to a human, it is not a malformed request.
 * `reopens` names the question whose arbiter decision the manager contests; the daemon checks it against the stored decisions.
 */
export const PlanQuestionSchema = z.strictObject({
  id: z.string().min(1).max(MAX_QUESTION_ID_CHARS).regex(QUESTION_IDENTIFIER_PATTERN, QUESTION_IDENTIFIER_MESSAGE),
  text: z.string().min(1).max(MAX_QUESTION_TEXT_CHARS),
  class: z.string().max(MAX_QUESTION_CLASS_CHARS),
  options: z.array(z.string().min(1).max(MAX_QUESTION_TEXT_CHARS)).max(MAX_QUESTION_OPTIONS).optional(),
  recommendation: z.string().min(1).max(MAX_QUESTION_TEXT_CHARS).optional(),
  context: z.string().min(1).max(MAX_QUESTION_TEXT_CHARS).optional(),
  why_now: z.string().min(1).max(MAX_QUESTION_TEXT_CHARS).optional(),
  expected_answer: z.string().min(1).max(MAX_QUESTION_TEXT_CHARS).optional(),
  paths: z.array(z.string().min(1).max(MAX_QUESTION_PATH_CHARS)).max(MAX_QUESTION_PATHS).optional(),
  resolution: ReproClaimSchema.optional(),
  reopens: z.string().min(1).max(MAX_QUESTION_ID_CHARS).regex(QUESTION_IDENTIFIER_PATTERN, QUESTION_IDENTIFIER_MESSAGE).optional(),
});
export type PlanQuestion = z.infer<typeof PlanQuestionSchema>;

export const ESCALATION_ITEM_PREFIX = '[esc:';
const DAEMON_LINE_PARTS = /^\[esc:([^\]]+)\] Escalation on ([A-Za-z0-9][A-Za-z0-9._-]{0,39}): /;

/** The one line the daemon adds to the questions of the manager; it stays identical when the escalation grows, so the human is notified once. */
export const escalationItemOf = ({ id, ticket }: { id: string; ticket: string }): string =>
  `${ESCALATION_ITEM_PREFIX}${id}] Escalation on ${ticket}: a human answer is needed, see the Inbox`;

/** The escalation id of a line that is exactly the one the daemon writes; undefined for any other line, even behind the same prefix. */
export function escalationIdOfDaemonLine(line: string): string | undefined {
  const [, id, ticket] = DAEMON_LINE_PARTS.exec(line) ?? [];
  if (id === undefined || ticket === undefined) return undefined;
  return line === escalationItemOf({ id, ticket }) ? id : undefined;
}

const hasDistinctQuestionIds = (decisions: readonly { question_id: string }[]): boolean =>
  new Set(decisions.map(({ question_id }) => question_id)).size === decisions.length;

const ArbiterDecisionSchema = z.object({
  question_id: z.string().min(1).max(MAX_QUESTION_ID_CHARS),
  verdict: z.enum(['decided', 'needs_human']),
  decision: z.string().min(1).max(MAX_DECISION_CHARS),
  rationale: z.string().min(1).max(MAX_DECISION_CHARS),
  raise_to: z.enum(ESCALATING_CLASSES).optional(),
  evidence: ReproClaimSchema.optional(),
});

/** Whether every question of the batch is answered is the daemon's call: the schema does not know the batch. */
export const ArbiterOpinionSchema = z.object({
  batch_id: z.string().min(1),
  decisions: z.array(ArbiterDecisionSchema).min(1).max(MAX_QUESTIONS_PER_BATCH),
  criteria: z.object({
    opinion: z.enum(['favourable', 'unfavourable', 'not_asked']),
    reasons: z.array(z.string().min(1).max(MAX_CRITERIA_REASON_CHARS)).max(MAX_CRITERIA_REASONS),
  }),
})
  .refine(({ decisions }) => hasDistinctQuestionIds(decisions), { message: 'one decision per question: a question_id appears twice', path: ['decisions'] })
  .refine(({ criteria }) => criteria.opinion !== 'unfavourable' || criteria.reasons.length >= 1, { message: 'an unfavourable opinion names at least one reason', path: ['criteria', 'reasons'] });
export type ArbiterOpinion = z.infer<typeof ArbiterOpinionSchema>;

const MAX_EXTRA_RULES = 40;
const MAX_PATH_GLOB_CHARS = 200;
const MAX_KEYWORD_CHARS = 80;
const MAX_COLUMN_NAME_CHARS = 80;
export const ARBITER_MODELS = ['opus', 'fable'] as const;
export const ASK_USER_GATES = ['off', 'warn', 'enforce'] as const;
const MIN_ARBITER_RUNS_PER_TICKET = 1;
const MAX_ARBITER_RUNS_PER_TICKET = 10;

const ExtraRuleSchema = z.strictObject({
  class: z.enum(ESCALATING_CLASSES),
  pathGlob: z.string().min(1).max(MAX_PATH_GLOB_CHARS).optional(),
  keyword: z.string().trim().min(1).max(MAX_KEYWORD_CHARS).optional(),
}).refine(({ pathGlob, keyword }) => pathGlob !== undefined || keyword !== undefined, { message: 'a rule needs a pathGlob or a keyword', path: ['pathGlob'] });
export type ExtraRule = z.infer<typeof ExtraRuleSchema>;

const keepsUnremovableClasses = (humanClasses: readonly EscalatingClass[]): boolean =>
  UNREMOVABLE_ESCALATING_CLASSES.every((unremovableClass) => humanClasses.includes(unremovableClass));

/** The escalation setting of a project; an empty object gives the defaults of the design. */
export const EscalationPolicySchema = z.strictObject({
  humanClasses: z.array(z.enum(ESCALATING_CLASSES)).default([...ESCALATING_CLASSES])
    .refine(keepsUnremovableClasses, { message: `${UNREMOVABLE_ESCALATING_CLASSES.join(' and ')} stay on the human list: no project removes them` }),
  extraRules: z.array(ExtraRuleSchema).max(MAX_EXTRA_RULES).default([]),
  arbiterModel: z.enum(ARBITER_MODELS).default('opus'),
  maxArbiterRunsPerTicket: z.number().int().min(MIN_ARBITER_RUNS_PER_TICKET).max(MAX_ARBITER_RUNS_PER_TICKET).default(3),
  criteriaStatusColumn: z.string().trim().min(1).max(MAX_COLUMN_NAME_CHARS).default('criteria_status'),
  approvedOption: z.string().trim().min(1).max(MAX_COLUMN_NAME_CHARS).default('approved'),
  askUserGate: z.enum(ASK_USER_GATES).default('warn'),
});
export type EscalationPolicy = z.infer<typeof EscalationPolicySchema>;

export const DEFAULT_ESCALATION_POLICY: EscalationPolicy = EscalationPolicySchema.parse({});

export const ESCALATION_STATUSES = ['pending', 'answered'] as const;
export type EscalationStatus = (typeof ESCALATION_STATUSES)[number];

const MAX_HUMAN_ANSWER_CHARS = 2000;

/** One answer per question of the escalation; the daemon refuses an answer set that leaves a question out or names one the escalation does not carry. */
export const EscalationAnswerBodySchema = z.strictObject({
  answers: z.array(z.strictObject({
    question_id: z.string().min(1).max(MAX_QUESTION_ID_CHARS),
    answer: z.string().trim().min(1).max(MAX_HUMAN_ANSWER_CHARS),
  })).min(1).max(MAX_QUESTIONS_PER_BATCH),
});
export type EscalationAnswerBody = z.infer<typeof EscalationAnswerBodySchema>;

export interface EscalationQuestionView {
  questionId: string;
  text: string;
  declaredClass: string;
  effectiveClasses: EscalatingClass[];
  /** Set when the question reached the human for a reason other than its class, for example `unclassified`. */
  reason?: string;
  context?: string;
  whyNow?: string;
  options?: string[];
  recommendation?: string;
  expectedAnswer?: string;
  status: 'pending_human' | 'answered';
  humanAnswer?: string;
  answeredAt?: string;
}

/** Set while the escalation could not be listed in the questions_for_human of its manager: the card exists and can be answered, and a human retries the listing. */
export interface EscalationHandoverRefusal {
  /** Why the questions were handed to the human, for example `arbiter_unavailable`. */
  reason: string;
  /** Why the listing was refused. */
  refusal: string;
  hint?: string;
  at: string;
}

/** What the Inbox shows and what the WebSocket carries: the escalation the daemon wrote, with the questions it carries. */
export interface EscalationView {
  id: string;
  managerId: string;
  ticket: string;
  status: EscalationStatus;
  body: string;
  createdAt: string;
  resolvedAt?: string;
  handoverRefusal?: EscalationHandoverRefusal;
  questions: EscalationQuestionView[];
}
