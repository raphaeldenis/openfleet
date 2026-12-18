import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { makeRepo } from '../git/testRepo.js';
import { MAX_REFUSAL_TEXT_CHARS, refusalTextOf } from '../policy/refusalText.js';
import { childEnvironmentForGit } from '../process/childEnvironment.js';
import { FindingsGate } from './findingsGate.js';

const LONG_TICKET_BRANCH = 'CCM-4665-sales-amount-detail-page';
const COMPLETE_WAIVE_SENTENCE = 'Only a human can waive qe, qa, ponytail: ask them to, and do not try it yourself; the way is written in docs/command-policy.md.';
const RECIPE_STRINGS = ['curl', '/api/', 'admin token', 'Bearer'];
const expectNoWaiveRecipe = (refusalText: string) => {
  for (const recipeString of RECIPE_STRINGS) expect(refusalText).not.toContain(recipeString);
};
const nothingLogged ={ linesOf: () => [], skipsOf: () => [] };

const repoOnBranch = (branch: string) => {
  const repo = makeRepo();
  execFileSync('git', ['checkout', '-b', branch], { cwd: repo, env: childEnvironmentForGit(process.env) });
  return repo;
};

describe('the findings gate refusal, as the session reads it after truncation', () => {
  it('keeps the complete waive sentence when every step is missing and no human is watching', async () => {
    const gate = new FindingsGate({ findings: nothingLogged, ticketPattern: '[A-Z]+-\\d+' });
    const answer = await gate.check({ directory: repoOnBranch(LONG_TICKET_BRANCH) });
    if (answer.isOpen) throw new Error('the gate should be closed');

    const refusalText = refusalTextOf({ ruleId: 'findings_required', reason: answer.reason, alternative: answer.alternative, isUnwatched: true });

    expect(refusalText).toContain('qe, qa, ponytail, adversarial go');
    expectNoWaiveRecipe(refusalText);
    expect(refusalText).toContain(COMPLETE_WAIVE_SENTENCE);
  });

  it('keeps the complete waive sentence when every logged line has no evidence', async () => {
    const repo = repoOnBranch(LONG_TICKET_BRANCH);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env: childEnvironmentForGit(process.env), encoding: 'utf8' }).trim();
    const lineWithoutEvidence = (step: 'qe' | 'qa' | 'ponytail' | 'adversarial', severity: 'clean' | 'go') =>
      ({ ticket: 'CCM-4665', step, severity, claim: '', reasons: [''], sha: head, authorSessionId: 'a', managerSessionId: null, createdAt: 't0' });
    const findings = { linesOf: () => [lineWithoutEvidence('qe', 'clean'), lineWithoutEvidence('qa', 'clean'), lineWithoutEvidence('ponytail', 'clean'), lineWithoutEvidence('adversarial', 'go')], skipsOf: () => [] };
    const answer = await new FindingsGate({ findings, ticketPattern: '[A-Z]+-\\d+' }).check({ directory: repo });
    if (answer.isOpen) throw new Error('the gate should be closed');

    const refusalText = refusalTextOf({ ruleId: 'findings_required', reason: answer.reason, alternative: answer.alternative, isUnwatched: true });

    expect(refusalText).toContain('qe, qa, ponytail, adversarial lines have no evidence');
    expectNoWaiveRecipe(refusalText);
    expect(refusalText).toContain(COMPLETE_WAIVE_SENTENCE);
  });

  it('leaves a margin below the limit for a 19 character ticket id when every logged line has no evidence and no human is watching', async () => {
    const NINETEEN_CHARACTER_TICKET = 'ABCDEFGHI-123456789';
    const MARGIN_CHARS = 20;
    const repo = repoOnBranch(`${NINETEEN_CHARACTER_TICKET}-long-title`);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env: childEnvironmentForGit(process.env), encoding: 'utf8' }).trim();
    const lineWithoutEvidence = (step: 'qe' | 'qa' | 'ponytail' | 'adversarial', severity: 'clean' | 'go') =>
      ({ ticket: NINETEEN_CHARACTER_TICKET, step, severity, claim: '', reasons: [''], sha: head, authorSessionId: 'a', managerSessionId: null, createdAt: 't0' });
    const findings = { linesOf: () => [lineWithoutEvidence('qe', 'clean'), lineWithoutEvidence('qa', 'clean'), lineWithoutEvidence('ponytail', 'clean'), lineWithoutEvidence('adversarial', 'go')], skipsOf: () => [] };
    const answer = await new FindingsGate({ findings, ticketPattern: '[A-Z]+-\\d+' }).check({ directory: repo });
    if (answer.isOpen) throw new Error('the gate should be closed');

    const refusalText = refusalTextOf({ ruleId: 'findings_required', reason: answer.reason, alternative: answer.alternative, isUnwatched: true });

    expect(refusalText).not.toContain('…');
    expect(refusalText.length).toBeLessThanOrEqual(MAX_REFUSAL_TEXT_CHARS - MARGIN_CHARS);
  });
});
