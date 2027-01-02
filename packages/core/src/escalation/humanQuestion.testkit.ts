const DECISION_FIELDS = {
  context: 'The export job writes one file per team.',
  why_now: 'The next slice needs the file name.',
  options: ['one file per team', 'one file for all teams'],
  recommendation: 'one file per team',
  expected_answer: 'one of the two options',
};

/** A question that carries the six fields a human decision needs. */
export const completeHumanQuestion = (id: string, patch: Record<string, unknown> = {}) => ({
  id, text: 'may we bump the contract_version?', class: 'contract', ...DECISION_FIELDS, ...patch,
});
