import { isBlankText, OpenFleetError, type PlanQuestion } from '@openfleet/shared';
import { humanReadableText } from './escalationBody.js';

const MIN_HUMAN_OPTIONS = 2;

const cleanedTextOf = (text: string | undefined): string => (text === undefined ? '' : humanReadableText(text).trim());

const showsSomething = (text: string | undefined): boolean => !isBlankText(cleanedTextOf(text));

const offersAChoice = (options: readonly string[] = []): boolean => {
  const cleanOptions = options.map(cleanedTextOf);
  const hasBlankOption = cleanOptions.some(isBlankText);
  return !hasBlankOption && new Set(cleanOptions).size === cleanOptions.length && cleanOptions.length >= MIN_HUMAN_OPTIONS;
};

const missingFieldsOf = (question: PlanQuestion): string[] => {
  const { text, context, why_now, options, recommendation, expected_answer } = question;
  const isPresent: Record<string, boolean> = {
    text: showsSomething(text),
    context: showsSomething(context),
    why_now: showsSomething(why_now),
    [`options (${MIN_HUMAN_OPTIONS} to 4, distinct and not empty)`]: offersAChoice(options),
    recommendation: showsSomething(recommendation),
    expected_answer: showsSomething(expected_answer),
  };
  return Object.keys(isPresent).filter((field) => !isPresent[field]);
};

/** Refuses the batch when a question that goes to a human lacks one of the six decision fields. */
export function assertHumanQuestionsAreComplete(humanQuestions: readonly PlanQuestion[]): void {
  const problems = humanQuestions.flatMap((question) => {
    const missing = missingFieldsOf(question);
    return missing.length === 0 ? [] : [`${question.id}: missing or empty ${missing.join(', ')}`];
  });
  if (problems.length === 0) return;
  throw new OpenFleetError('invalid_body', `a question for a human needs the six decision fields. ${problems.join('; ')}`, {
    hint: 'Nothing was stored. Complete these questions and submit the whole batch again; do not move them to questions_for_human or blockers.',
  });
}
