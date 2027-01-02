import { render, screen, waitFor, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { outputBinding } from '@angular/core';
import type { EscalationQuestionView, EscalationView, ManagerView, Session } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { EscalationCardsComponent } from './escalation-cards.component';
import { connectToScriptedDaemon } from './governance-events-harness';
import { expectActionable } from '../../testing/busy-control.testing';

const MANAGER_ID = 'm1';
const MINUTE_MS = 60_000;
const RIGHT_TO_LEFT_OVERRIDE = String.fromCharCode(0x202e);

const questionOf = (id: string, patch: Partial<EscalationQuestionView> = {}): EscalationQuestionView => ({
  questionId: id, text: `Question ${id}?`, declaredClass: 'technical', effectiveClasses: ['contract'], status: 'pending_human', ...patch,
});

const escalationOf = (patch: Partial<EscalationView> = {}): EscalationView => ({
  id: 'e1', managerId: MANAGER_ID, ticket: 'CCM-1', status: 'pending', body: 'Escalation e1 on CCM-1: 2 question(s) — contract, spend',
  createdAt: new Date(Date.now() - 5 * MINUTE_MS).toISOString(), questions: [questionOf('q1'), questionOf('q2', { effectiveClasses: ['spend'] })], ...patch,
});

const managerSession = { id: MANAGER_ID, name: 'Lloyd', emoji: '🧭', state: 'idle', role: 'manager', projectId: 'p1' } as Session;
const managerView = { sessionId: MANAGER_ID } as ManagerView;

interface SetupOptions {
  readonly apiPatch?: Record<string, unknown>;
  readonly onNoCardLeft?: () => void;
}

async function setup(escalations: EscalationView[], { apiPatch = {}, onNoCardLeft = () => undefined }: SetupOptions = {}) {
  const daemon = await connectToScriptedDaemon({ sessions: [managerSession], managers: [managerView], escalations });
  const api = { answerEscalation: vi.fn().mockResolvedValue({}), retryEscalationHandover: vi.fn().mockResolvedValue({}), ...apiPatch };
  const { fixture } = await render(EscalationCardsComponent, {
    bindings: [outputBinding('noCardLeft', onNoCardLeft)],
    providers: [{ provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: daemon.events }],
  });
  return { ...daemon, api, fixture };
}

const refused = (patch: Partial<NonNullable<EscalationView['handoverRefusal']>> = {}): EscalationView['handoverRefusal'] =>
  ({ reason: 'arbiter_unavailable', refusal: 'questions_for_human already holds 20 items', at: new Date().toISOString(), ...patch });

const answerField =(questionText: string) => screen.getByRole<HTMLTextAreaElement>('textbox', { name: questionText });
const submitButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Send answers/ });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('EscalationCardsComponent', () => {
  describe('reading', () => {
    it('shows each question once and never the escalation identifier', async () => {
      const body = [
        'Escalation esc-7f3a on CCM-1: 2 question(s) — contract, spend',
        '',
        '1. [q1 · contract] Bump the contract version?',
        '   options: Bump to 14 | Keep 13',
        '   the manager recommends: Bump to 14',
        '2. [q2 · spend] Buy the larger runner?',
      ].join('\n');
      const questions = [
        questionOf('q1', { text: 'Bump the contract version?', options: ['Bump to 14', 'Keep 13'], recommendation: 'Bump to 14' }),
        questionOf('q2', { text: 'Buy the larger runner?', effectiveClasses: ['spend'] }),
      ];
      await setup([escalationOf({ id: 'esc-7f3a', body, questions })]);

      const cardText = screen.getByTestId('escalation-card').textContent ?? '';
      const occurrencesOf = (text: string) => cardText.split(text).length - 1;
      expect(occurrencesOf('Bump the contract version?')).toBe(1);
      expect(occurrencesOf('Buy the larger runner?')).toBe(1);
      expect(occurrencesOf('esc-7f3a')).toBe(0);
    });

    it('shows the identifier of each question and never the escalation identifier', async () => {
      const questions = [questionOf('q1', { text: 'Bump the contract version?' }), questionOf('q2', { text: 'Buy the larger runner?' })];
      await setup([escalationOf({ id: 'esc-7f3a', questions })]);

      const [first, second] = screen.getAllByTestId('escalation-question');
      expect(first).toHaveTextContent('Bump the contract version?');
      expect(within(first!).getByTestId('escalation-classes')).toHaveTextContent('q1 · contract');
      expect(second).toHaveTextContent('Buy the larger runner?');
      expect(within(second!).getByTestId('escalation-classes')).toHaveTextContent('q2 · contract');
      expect(screen.getByTestId('escalation-card')).not.toHaveTextContent('esc-7f3a');
    });

    it('shows the question identifier without a separator when the question has no class and no reason', async () => {
      await setup([escalationOf({ questions: [questionOf('q1', { effectiveClasses: [] })] })]);

      expect(screen.getByTestId('escalation-classes').textContent?.trim()).toBe('q1');
    });

    it('shows the escalation with its manager, ticket and age', async () => {
      await setup([escalationOf()]);

      const card = screen.getByTestId('escalation-card');
      expect(within(card).getByText('ESCALATION')).toBeVisible();
      expect(within(card).getByText('Lloyd')).toBeVisible();
      expect(within(card).getByTestId('escalation-ticket')).toHaveTextContent('CCM-1');
      expect(within(card).getByTestId('escalation-age')).toHaveTextContent('5 min');
    });

    it('shows each question with its classes, its options and the manager recommendation', async () => {
      const question = questionOf('q1', { effectiveClasses: ['contract', 'security'], options: ['Bump to 14', 'Keep 13'], recommendation: 'Bump to 14' });
      await setup([escalationOf({ questions: [question] })]);

      const asked = screen.getByTestId('escalation-question');
      expect(within(asked).getByTestId('escalation-classes')).toHaveTextContent('contract, security');
      expect(within(asked).getByText('Keep 13')).toBeVisible();
      expect(within(asked).getByTestId('escalation-recommendation')).toHaveTextContent('Bump to 14');
    });

    it('asks only the questions still awaiting a human answer', async () => {
      const answered = questionOf('q1', { status: 'answered', humanAnswer: 'Done' });
      await setup([escalationOf({ questions: [answered, questionOf('q2')] })]);

      expect(screen.queryByRole('textbox', { name: 'Question q1?' })).toBeNull();
      expect(answerField('Question q2?')).toBeVisible();
    });

    it('draws a hostile question as inert plain text', async () => {
      const hostile = `<img src=x onerror="window.pwned=1"> ${RIGHT_TO_LEFT_OVERRIDE}evil`;
      await setup([escalationOf({ questions: [questionOf('q1', { text: hostile })] })]);

      expect(screen.getByTestId('escalation-question').querySelector('img')).toBeNull();
      expect(screen.getByTestId('escalation-question').textContent).not.toContain(RIGHT_TO_LEFT_OVERRIDE);
    });

    it('shows a closed manager by a neutral name when its session is gone', async () => {
      await setup([escalationOf({ managerId: 'gone' })]);

      expect(within(screen.getByTestId('escalation-card')).getByTestId('escalation-manager')).toHaveTextContent('Unknown manager');
    });

    it('announces how many escalations need the user in a status region', async () => {
      await setup([escalationOf(), escalationOf({ id: 'e2' })]);

      expect(screen.getByRole('status', { name: 'Escalations' })).toHaveTextContent('2 escalations need you');
    });
  });

  describe('the six decision fields', () => {
    const SECTION_TITLES = ['Decision', 'Context', 'Why now', 'Options', 'Recommendation', 'Expected answer'];
    const completeQuestion = () => questionOf('q1', {
      context: 'The export writes one file per team.', whyNow: 'The next slice needs the name.', options: ['Per team', 'One file'],
      recommendation: 'Per team', expectedAnswer: 'One of the two options',
    });
    const sectionTitles = () => within(screen.getByTestId('escalation-question')).getAllByTestId('escalation-section-title').map((title) => title.textContent?.trim());

    it('shows a complete question as six sections in order', async () => {
      await setup([escalationOf({ questions: [completeQuestion()] })]);

      const asked = screen.getByTestId('escalation-question');
      expect(sectionTitles()).toEqual(SECTION_TITLES);
      for (const text of ['Question q1?', 'The export writes one file per team.', 'The next slice needs the name.', 'One file', 'One of the two options']) {
        expect(within(asked).getByText(text)).toBeVisible();
      }
      expect(within(asked).queryByText('Not provided')).toBeNull();
      expect(screen.queryByText('Incomplete')).toBeNull();
    });

    it('puts each value under its own title', async () => {
      await setup([escalationOf({ questions: [completeQuestion()] })]);

      const sections = within(screen.getByTestId('escalation-question')).getAllByTestId('escalation-section');
      const expected = [
        ['Decision', 'Question q1?'], ['Context', 'The export writes one file per team.'], ['Why now', 'The next slice needs the name.'],
        ['Options', 'One file'], ['Recommendation', 'Per team'], ['Expected answer', 'One of the two options'],
      ];
      expected.forEach(([title, value], index) => {
        expect(within(sections[index]!).getByTestId('escalation-section-title')).toHaveTextContent(title!);
        expect(within(sections[index]!).getByText(value!)).toBeVisible();
      });
    });

    it.each([
      ['no context', { context: undefined }],
      ['no reason for now', { whyNow: undefined }],
      ['no options', { options: undefined }],
      ['no recommendation', { recommendation: undefined }],
      ['no expected answer', { expectedAnswer: undefined }],
      ['a single option', { options: ['Per team'] }],
      ['two identical options', { options: ['Per team', 'Per team '] }],
      ['a blank option beside a single one', { options: ['Per team', '  '] }],
    ])('marks a question with %s as incomplete', async (_label, patch) => {
      await setup([escalationOf({ questions: [{ ...completeQuestion(), ...patch }] })]);

      expect(screen.getByText('Incomplete')).toBeVisible();
    });

    const sectionTitled = (title: string) => within(screen.getByTestId('escalation-question')).getAllByTestId('escalation-section')
      .find((section) => within(section).getByTestId('escalation-section-title').textContent?.trim() === title)!;

    it.each([
      ['Decision', { text: '' }],
      ['Context', { context: '  ' }],
      ['Why now', { whyNow: '' }],
      ['Options', { options: ['', '  '] }],
      ['Recommendation', { recommendation: '' }],
      ['Expected answer', { expectedAnswer: '  ' }],
    ])('shows Not provided under %s when its value is blank, and marks the card incomplete', async (title, patch) => {
      await setup([escalationOf({ questions: [{ ...completeQuestion(), ...patch }] })]);

      expect(within(sectionTitled(title)).getByText('Not provided')).toBeVisible();
      expect(screen.getByText('Incomplete')).toBeVisible();
    });

    it('escapes a right-to-left override in an option and in the context', async () => {
      const options = [`${RIGHT_TO_LEFT_OVERRIDE}Per team`, 'One file'];
      await setup([escalationOf({ questions: [{ ...completeQuestion(), options, context: `${RIGHT_TO_LEFT_OVERRIDE}Two teams` }] })]);

      for (const title of ['Options', 'Context']) {
        expect(sectionTitled(title).textContent).not.toContain(RIGHT_TO_LEFT_OVERRIDE);
      }
      expect(within(sectionTitled('Options')).getByText(/Per team/)).toBeVisible();
    });

    it('does not mark a question with two distinct options beside blank ones as incomplete', async () => {
      await setup([escalationOf({ questions: [{ ...completeQuestion(), options: ['Per team', '', 'One file', '  '] }] })]);

      expect(screen.queryByText('Incomplete')).toBeNull();
    });

    it.each([0xfe00, 0xfe0f, 0x034f, 0x180b, 0xe0100, 0x17b4])('shows Not provided for values made only of the undisplayed character %i', async (codePoint) => {
      const blank = String.fromCodePoint(codePoint);
      const patch = { text: blank, context: blank, whyNow: blank, options: [blank, blank], recommendation: blank, expectedAnswer: blank };
      await setup([escalationOf({ questions: [{ ...completeQuestion(), ...patch }] })]);

      for (const title of ['Decision', 'Context', 'Why now', 'Options', 'Recommendation', 'Expected answer']) {
        expect(within(sectionTitled(title)).getByText('Not provided')).toBeVisible();
      }
      expect(screen.getByText('Incomplete')).toBeVisible();
    });

    it('accepts values of a single visible character as provided', async () => {
      const patch = { text: '?', context: 'a', whyNow: 'b', options: ['c', 'd'], recommendation: 'c', expectedAnswer: 'e' };
      await setup([escalationOf({ questions: [{ ...completeQuestion(), ...patch }] })]);

      expect(screen.queryByText('Incomplete')).toBeNull();
      expect(screen.queryByText('Not provided')).toBeNull();
    });

    it.each([
      ['a context that shows nothing', { context: String.fromCodePoint(0xfe0f) }],
      ['one real option beside one that shows nothing', { options: ['Per team', String.fromCodePoint(0xfe0f)] }],
    ])('marks a question with %s as incomplete', async (_label, patch) => {
      await setup([escalationOf({ questions: [{ ...completeQuestion(), ...patch }] })]);

      expect(screen.getByText('Incomplete')).toBeVisible();
    });

    it('gives each section of a question a heading', async () => {
      await setup([escalationOf({ questions: [completeQuestion()] })]);

      const headings = within(screen.getByTestId('escalation-question')).getAllByRole('heading', { level: 2 });

      expect(headings.map((heading) => heading.textContent?.trim())).toEqual(['Decision', 'Context', 'Why now', 'Options', 'Recommendation', 'Expected answer']);
    });

    it('draws Incomplete as a badge', async () => {
      await setup([escalationOf({ questions: [questionOf('q1')] })]);

      expect(screen.getByText('Incomplete')).toHaveClass('of-badge');
    });

    it('lists only the options that are not blank', async () => {
      await setup([escalationOf({ questions: [{ ...completeQuestion(), options: ['One file', '', 'Per team', '  '] }] })]);

      const listed = within(sectionTitled('Options')).getAllByRole('listitem');

      expect(listed.map((item) => item.textContent?.trim())).toEqual(['One file', 'Per team']);
    });

    it('marks the card incomplete when one of its two questions lacks a field', async () => {
      await setup([escalationOf({ questions: [completeQuestion(), { ...completeQuestion(), questionId: 'q2', context: undefined }] })]);

      expect(screen.getByText('Incomplete')).toBeVisible();
    });

    it('does not repeat the body the daemon wrote', async () => {
      await setup([escalationOf({ questions: [completeQuestion()] })]);

      expect(screen.queryByTestId('escalation-body')).toBeNull();
    });

    it('marks an incomplete question and still sends its answer', async () => {
      const { api } = await setup([escalationOf({ questions: [questionOf('q1')] })]);

      expect(screen.getByText('Incomplete')).toBeVisible();
      expect(sectionTitles()).toEqual(SECTION_TITLES);
      expect(within(screen.getByTestId('escalation-question')).getAllByText('Not provided')).toHaveLength(5);
      await userEvent.type(answerField('Question q1?'), 'Yes');
      await userEvent.click(submitButton());
      expect(api.answerEscalation).toHaveBeenCalledExactlyOnceWith('e1', { answers: [{ question_id: 'q1', answer: 'Yes' }] });
    });
  });

  describe('answering', () => {
    it('gives one answer field per pending question and keeps the send button off until all are answered', async () => {
      await setup([escalationOf()]);
      expect(submitButton()).toBeDisabled();

      await userEvent.type(answerField('Question q1?'), 'Bump it');
      expect(submitButton()).toBeDisabled();

      await userEvent.type(answerField('Question q2?'), 'Approved');
      expect(submitButton()).toBeEnabled();
    });

    it('does not count an answer made of spaces', async () => {
      await setup([escalationOf()]);

      await userEvent.type(answerField('Question q1?'), 'Bump it');
      await userEvent.type(answerField('Question q2?'), '   ');

      expect(submitButton()).toBeDisabled();
    });

    it('sends the trimmed answers, one per question, to the escalation', async () => {
      const { api } = await setup([escalationOf()]);
      await userEvent.type(answerField('Question q1?'), '  Bump it  ');
      await userEvent.type(answerField('Question q2?'), 'Approved');

      await userEvent.click(submitButton());

      expect(api.answerEscalation).toHaveBeenCalledExactlyOnceWith('e1', { answers: [{ question_id: 'q1', answer: 'Bump it' }, { question_id: 'q2', answer: 'Approved' }] });
    });

    it('does not send twice while the first send is in flight', async () => {
      let finish: () => void = () => undefined;
      const answerEscalation = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
      await setup([escalationOf({ questions: [questionOf('q1')] })], { apiPatch: { answerEscalation } });
      await userEvent.type(answerField('Question q1?'), 'Yes');

      await userEvent.click(submitButton());
      await userEvent.click(submitButton());

      expect(answerEscalation).toHaveBeenCalledTimes(1);
      expect(submitButton()).toHaveAttribute('aria-disabled', 'true');
      finish();
    });

    it('removes the card when the daemon announces the escalation resolved', async () => {
      const { resolveEscalationOnDaemon } = await setup([escalationOf()]);

      resolveEscalationOnDaemon(escalationOf());

      await waitFor(() => expect(screen.queryByTestId('escalation-card')).toBeNull());
    });

    it('keeps what is typed when the daemon rebuilds the escalation with one more question', async () => {
      const { raiseEscalationOnDaemon } = await setup([escalationOf()]);
      await userEvent.type(answerField('Question q1?'), 'Bump it');
      await userEvent.type(answerField('Question q2?'), 'Approved');
      expect(submitButton()).toBeEnabled();

      raiseEscalationOnDaemon(escalationOf({ questions: [questionOf('q1'), questionOf('q2'), questionOf('q3', { effectiveClasses: ['security'] })] }));

      expect(await screen.findByRole('textbox', { name: 'Question q3?' })).toBeVisible();
      expect(answerField('Question q1?')).toHaveValue('Bump it');
      expect(answerField('Question q2?')).toHaveValue('Approved');
      expect(submitButton()).toBeDisabled();
    });

    it('keeps the answers typed in one escalation apart from another escalation', async () => {
      const second = escalationOf({ id: 'e2', ticket: 'CCM-2', questions: [questionOf('q1', { text: 'Other question?' })] });
      const { api } = await setup([escalationOf({ questions: [questionOf('q1')] }), second]);

      await userEvent.type(answerField('Question q1?'), 'First');
      await userEvent.type(answerField('Other question?'), 'Second');
      await userEvent.click(screen.getByRole('button', { name: 'Send answers for CCM-2' }));

      expect(api.answerEscalation).toHaveBeenCalledExactlyOnceWith('e2', { answers: [{ question_id: 'q1', answer: 'Second' }] });
      expect(answerField('Question q1?')).toHaveValue('First');
    });
  });

  describe('failing', () => {
    it.each([
      ['already_resolved', 'This was already decided elsewhere'],
      ['escalation_not_found', 'That escalation no longer exists'],
      ['invalid_body', 'The daemon rejected these values'],
    ])('shows the copy of %s and keeps the typed answers', async (code, copy) => {
      const answerEscalation = vi.fn().mockRejectedValue(new ApiError(code === 'invalid_body' ? 400 : 409, code, code));
      await setup([escalationOf({ questions: [questionOf('q1')] })], { apiPatch: { answerEscalation } });
      await userEvent.type(answerField('Question q1?'), 'Yes');

      await userEvent.click(submitButton());

      expect(await screen.findByTestId('escalation-error')).toHaveTextContent(copy);
      expect(answerField('Question q1?')).toHaveValue('Yes');
      expectActionable(submitButton());
    });
  });

  describe('a hand-over the daemon could not list in the manager questions', () => {
    const retryButton = () => screen.getByRole('button', { name: /^Retry hand-over/ });

    it('says on the card why the escalation is not listed, and still lets the human answer', async () => {
      await setup([escalationOf({ handoverRefusal: refused(), questions: [questionOf('q1')] })]);

      const refusal = screen.getByTestId('escalation-handover-refusal');
      expect(refusal).toHaveTextContent('arbiter_unavailable');
      expect(refusal).toHaveTextContent('questions_for_human already holds 20 items');
      expect(answerField('Question q1?')).toBeVisible();
    });

    it('shows no refusal and no retry button on a card that was listed', async () => {
      await setup([escalationOf()]);

      expect(screen.queryByTestId('escalation-handover-refusal')).toBeNull();
      expect(screen.queryByRole('button', { name: /^Retry hand-over/ })).toBeNull();
    });

    it('asks the daemon to retry the listing only when the human clicks the button', async () => {
      const { api } = await setup([escalationOf({ handoverRefusal: refused() })]);
      expect(api.retryEscalationHandover).not.toHaveBeenCalled();

      await userEvent.click(retryButton());

      expect(api.retryEscalationHandover).toHaveBeenCalledExactlyOnceWith('e1');
    });

    it('keeps the retry button busy and ignores a second activation while the retry is in flight', async () => {
      const retryEscalationHandover = vi.fn(() => new Promise<void>(() => undefined));
      await setup([escalationOf({ handoverRefusal: refused() })], { apiPatch: { retryEscalationHandover } });

      await userEvent.click(retryButton());
      await waitFor(() => expect(retryButton()).toHaveAttribute('aria-disabled', 'true'));
      await userEvent.click(retryButton());

      expect(retryEscalationHandover).toHaveBeenCalledTimes(1);
    });

    it('keeps the refusal and shows the copy of the failure when the list is still full', async () => {
      const retryEscalationHandover = vi.fn().mockRejectedValue(new ApiError(400, 'invalid_body', 'invalid_body'));
      await setup([escalationOf({ handoverRefusal: refused() })], { apiPatch: { retryEscalationHandover } });

      await userEvent.click(retryButton());

      expect(await screen.findByTestId('escalation-error')).toHaveTextContent('still full');
      expect(screen.getByTestId('escalation-handover-refusal')).toBeVisible();
      expectActionable(retryButton());
    });

    it('draws the refusal text of the daemon as inert plain text', async () => {
      const hostile = `<img src=x onerror="window.pwned=1"> ${RIGHT_TO_LEFT_OVERRIDE}evil`;
      await setup([escalationOf({ handoverRefusal: refused({ refusal: hostile }) })]);

      expect(screen.getByTestId('escalation-handover-refusal').querySelector('img')).toBeNull();
      expect(screen.getByTestId('escalation-handover-refusal').textContent).not.toContain(RIGHT_TO_LEFT_OVERRIDE);
    });
  });

  describe('focus', () => {
    const createdMinutesAgo = (minutes: number): string => new Date(Date.now() - minutes * MINUTE_MS).toISOString();

    const card = (ticket: string) => screen.getByRole('article', { name: `Lloyd ${ticket}` });

    it('keeps what the person types in a leaving card out of the next escalation', async () => {
      const second = escalationOf({ id: 'e2', ticket: 'CCM-2', createdAt: createdMinutesAgo(5), questions: [questionOf('q1', { text: 'Other question?' })] });
      const first = escalationOf({ createdAt: createdMinutesAgo(10), questions: [questionOf('q1')] });
      const { resolveEscalationOnDaemon } = await setup([first, second]);
      await userEvent.type(answerField('Question q1?'), 'Half an');

      resolveEscalationOnDaemon(first);
      await waitFor(() => expect(card('CCM-2')).toHaveFocus());
      await userEvent.keyboard(' answer');

      expect(answerField('Other question?')).toHaveValue('');
    });

    it('hands the focus to the next card itself once a card is answered', async () => {
      const second = escalationOf({ id: 'e2', ticket: 'CCM-2', createdAt: createdMinutesAgo(5), questions: [questionOf('q1', { text: 'Other question?' })] });
      const first = escalationOf({ createdAt: createdMinutesAgo(10), questions: [questionOf('q1')] });
      const { resolveEscalationOnDaemon } = await setup([first, second]);
      await userEvent.type(answerField('Question q1?'), 'Yes');
      await userEvent.click(screen.getByRole('button', { name: 'Send answers for CCM-1' }));

      resolveEscalationOnDaemon(escalationOf({ questions: [questionOf('q1')] }));

      await waitFor(() => expect(card('CCM-2')).toHaveFocus());
    });

    it('tells its host when the answered card was the last one', async () => {
      const onNoCardLeft = vi.fn();
      const older = escalationOf({ createdAt: createdMinutesAgo(10), questions: [questionOf('q1', { text: 'Older question?' })] });
      const newer = escalationOf({ id: 'e2', ticket: 'CCM-2', createdAt: createdMinutesAgo(5), questions: [questionOf('q1')] });
      const { resolveEscalationOnDaemon } = await setup([older, newer], { onNoCardLeft });
      await userEvent.type(answerField('Question q1?'), 'Yes');
      await userEvent.click(screen.getByRole('button', { name: 'Send answers for CCM-2' }));

      resolveEscalationOnDaemon(newer);

      await waitFor(() => expect(onNoCardLeft).toHaveBeenCalledTimes(1));
    });

    it('hands the focus to the card that takes the place of a card resolved from another client', async () => {
      const second = escalationOf({ id: 'e2', ticket: 'CCM-2', createdAt: createdMinutesAgo(5), questions: [questionOf('q1', { text: 'Other question?' })] });
      const first = escalationOf({ createdAt: createdMinutesAgo(10), questions: [questionOf('q1')] });
      const { resolveEscalationOnDaemon } = await setup([first, second]);
      await userEvent.type(answerField('Question q1?'), 'Typing');

      resolveEscalationOnDaemon(first);

      await waitFor(() => expect(card('CCM-2')).toHaveFocus());
    });

    it('tells its host when the card resolved from another client was the only one', async () => {
      const onNoCardLeft = vi.fn();
      const only = escalationOf({ questions: [questionOf('q1')] });
      const { resolveEscalationOnDaemon } = await setup([only], { onNoCardLeft });
      await userEvent.type(answerField('Question q1?'), 'Typing');

      resolveEscalationOnDaemon(only);

      await waitFor(() => expect(onNoCardLeft).toHaveBeenCalledTimes(1));
    });

    it('leaves the focus on the page when the person pressed blank space before the card left', async () => {
      const second = escalationOf({ id: 'e2', ticket: 'CCM-2', createdAt: createdMinutesAgo(5), questions: [questionOf('q1', { text: 'Other question?' })] });
      const first = escalationOf({ createdAt: createdMinutesAgo(10), questions: [questionOf('q1')] });
      const { resolveEscalationOnDaemon, fixture } = await setup([first, second]);
      await userEvent.type(answerField('Question q1?'), 'Typing');
      await userEvent.click(document.body);

      resolveEscalationOnDaemon(first);

      await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Question q1?' })).toBeNull());
      await fixture.whenStable();
      expect(document.body).toHaveFocus();
    });

    it('leaves the focus where it is when a card resolved while the human works in another card', async () => {
      const sent = escalationOf({ createdAt: createdMinutesAgo(10), questions: [questionOf('q1', { text: 'Sent question?' })] });
      const worked = escalationOf({ id: 'e2', ticket: 'CCM-2', createdAt: createdMinutesAgo(5), questions: [questionOf('q1', { text: 'Worked first?' }), questionOf('q2', { text: 'Worked second?' })] });
      const { resolveEscalationOnDaemon, fixture } = await setup([sent, worked]);
      await userEvent.type(answerField('Sent question?'), 'Yes');
      await userEvent.click(screen.getByRole('button', { name: 'Send answers for CCM-1' }));
      await userEvent.click(answerField('Worked second?'));

      resolveEscalationOnDaemon(sent);

      await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Sent question?' })).toBeNull());
      await fixture.whenStable();
      expect(answerField('Worked second?')).toHaveFocus();
    });

    it('hands the focus to the answer field of the card when the retry succeeds and its button leaves', async () => {
      const escalation = escalationOf({ questions: [questionOf('q1')], handoverRefusal: refused() });
      const { raiseEscalationOnDaemon } = await setup([escalation]);
      await userEvent.click(screen.getByRole('button', { name: /^Retry hand-over/ }));

      raiseEscalationOnDaemon({ ...escalation, handoverRefusal: undefined });

      await waitFor(() => expect(answerField('Question q1?')).toHaveFocus());
    });

    it('hands the focus to the answer field when the button leaves before the daemon answers the retry', async () => {
      const retryEscalationHandover = vi.fn(() => new Promise<void>(() => undefined));
      const escalation = escalationOf({ questions: [questionOf('q1')], handoverRefusal: refused() });
      const { raiseEscalationOnDaemon } = await setup([escalation], { apiPatch: { retryEscalationHandover } });
      await userEvent.click(screen.getByRole('button', { name: /^Retry hand-over/ }));

      raiseEscalationOnDaemon({ ...escalation, handoverRefusal: undefined });

      await waitFor(() => expect(answerField('Question q1?')).toHaveFocus());
    });

    it('hands the focus to the card when a later refusal puts a retry button that was never pressed and it leaves', async () => {
      const escalation = escalationOf({ questions: [questionOf('q1')], handoverRefusal: refused() });
      const { raiseEscalationOnDaemon } = await setup([escalation]);
      await userEvent.click(screen.getByRole('button', { name: /^Retry hand-over/ }));
      raiseEscalationOnDaemon({ ...escalation, handoverRefusal: undefined });
      await waitFor(() => expect(answerField('Question q1?')).toHaveFocus());
      raiseEscalationOnDaemon(escalation);
      (await screen.findByRole('button', { name: /^Retry hand-over/ })).focus();

      raiseEscalationOnDaemon({ ...escalation, handoverRefusal: undefined });

      await waitFor(() => expect(card('CCM-1')).toHaveFocus());
    });

    it('hands the focus to the card when the retry button leaves after its retry failed', async () => {
      const retryEscalationHandover = vi.fn().mockRejectedValue(new ApiError(400, 'invalid_body', 'invalid_body'));
      const escalation = escalationOf({ questions: [questionOf('q1')], handoverRefusal: refused() });
      const { raiseEscalationOnDaemon } = await setup([escalation], { apiPatch: { retryEscalationHandover } });
      await userEvent.click(screen.getByRole('button', { name: /^Retry hand-over/ }));
      await screen.findByTestId('escalation-error');

      raiseEscalationOnDaemon({ ...escalation, handoverRefusal: undefined });

      await waitFor(() => expect(card('CCM-1')).toHaveFocus());
    });

    it('hands the focus past the next card when it leaves together with the focused one', async () => {
      const [first, second, third] = [10, 7, 5].map((minutesAgo, index) =>
        escalationOf({ id: `e${index + 1}`, ticket: `CCM-${index + 1}`, createdAt: createdMinutesAgo(minutesAgo), questions: [questionOf('q1', { text: `Question of CCM-${index + 1}?` })] }));
      const { resolveEscalationOnDaemon } = await setup([first!, second!, third!]);
      await userEvent.type(answerField('Question of CCM-1?'), 'Typing');

      resolveEscalationOnDaemon(first!);
      resolveEscalationOnDaemon(second!);

      await waitFor(() => expect(card('CCM-3')).toHaveFocus());
    });

    it('tells its host once when the focused card leaves together with the only other one', async () => {
      const onNoCardLeft = vi.fn();
      const [first, second] = [10, 5].map((minutesAgo, index) =>
        escalationOf({ id: `e${index + 1}`, ticket: `CCM-${index + 1}`, createdAt: createdMinutesAgo(minutesAgo), questions: [questionOf('q1', { text: `Question of CCM-${index + 1}?` })] }));
      const { resolveEscalationOnDaemon, fixture } = await setup([first!, second!], { onNoCardLeft });
      await userEvent.type(answerField('Question of CCM-1?'), 'Typing');

      resolveEscalationOnDaemon(first!);
      resolveEscalationOnDaemon(second!);

      await waitFor(() => expect(screen.queryByTestId('escalation-card')).toBeNull());
      await fixture.whenStable();
      expect(onNoCardLeft).toHaveBeenCalledTimes(1);
    });

    it('does not take the focus back when the user pressed elsewhere before the retry button left', async () => {
      const escalation = escalationOf({ questions: [questionOf('q1')], handoverRefusal: refused() });
      const { raiseEscalationOnDaemon, fixture } = await setup([escalation]);
      await userEvent.click(screen.getByRole('button', { name: /^Retry hand-over/ }));
      (document.activeElement as HTMLElement).blur();
      await userEvent.click(document.body);

      raiseEscalationOnDaemon({ ...escalation, handoverRefusal: undefined });

      await waitFor(() => expect(screen.queryByRole('button', { name: /^Retry hand-over/ })).toBeNull());
      await fixture.whenStable();
      expect(document.body).toHaveFocus();
    });

    it('hands the focus on when the retry button that held it left the card before the card did', async () => {
      const second = escalationOf({ id: 'e2', ticket: 'CCM-2', createdAt: createdMinutesAgo(5), questions: [questionOf('q1', { text: 'Other question?' })] });
      const first = escalationOf({ createdAt: createdMinutesAgo(10), questions: [questionOf('q1')], handoverRefusal: refused() });
      const { raiseEscalationOnDaemon, resolveEscalationOnDaemon } = await setup([first, second]);
      await userEvent.click(screen.getByRole('button', { name: /^Retry hand-over/ }));
      raiseEscalationOnDaemon({ ...first, handoverRefusal: undefined });
      await waitFor(() => expect(answerField('Question q1?')).toHaveFocus());

      resolveEscalationOnDaemon(first);

      await waitFor(() => expect(card('CCM-2')).toHaveFocus());
    });

    it('tells its host when the only card left after its retry button took the focus with it', async () => {
      const onNoCardLeft = vi.fn();
      const only = escalationOf({ questions: [questionOf('q1')], handoverRefusal: refused() });
      const { raiseEscalationOnDaemon, resolveEscalationOnDaemon } = await setup([only], { onNoCardLeft });
      await userEvent.click(screen.getByRole('button', { name: /^Retry hand-over/ }));
      raiseEscalationOnDaemon({ ...only, handoverRefusal: undefined });
      await waitFor(() => expect(answerField('Question q1?')).toHaveFocus());

      resolveEscalationOnDaemon(only);

      await waitFor(() => expect(onNoCardLeft).toHaveBeenCalledTimes(1));
    });

    it('hands the focus to the card itself when a new question turns off the send button that held it', async () => {
      const escalation = escalationOf({ questions: [questionOf('q1')] });
      const { raiseEscalationOnDaemon, api } = await setup([escalation]);
      await userEvent.type(answerField('Question q1?'), 'Yes');
      await userEvent.tab();
      expect(submitButton()).toHaveFocus();

      raiseEscalationOnDaemon({ ...escalation, questions: [questionOf('q1'), questionOf('q2')] });

      await waitFor(() => expect(card('CCM-1')).toHaveFocus());
      expect(submitButton()).toBeDisabled();
      await userEvent.keyboard('{Enter}');
      expect(api.answerEscalation).not.toHaveBeenCalled();
    });

    it('hands the focus on after a press inside the card that left the focus where it was', async () => {
      const second = escalationOf({ id: 'e2', ticket: 'CCM-2', createdAt: createdMinutesAgo(5), questions: [questionOf('q1', { text: 'Other question?' })] });
      const first = escalationOf({ createdAt: createdMinutesAgo(10), questions: [questionOf('q1')] });
      const { resolveEscalationOnDaemon } = await setup([first, second]);
      answerField('Question q1?').focus();
      screen.getByRole('button', { name: 'Send answers for CCM-1' }).dispatchEvent(new Event('pointerdown', { bubbles: true }));

      resolveEscalationOnDaemon(first);

      await waitFor(() => expect(card('CCM-2')).toHaveFocus());
    });

    it('hands the focus to the card itself when the question whose field held it is answered elsewhere', async () => {
      const escalation = escalationOf({ questions: [questionOf('q1'), questionOf('q2')] });
      const { raiseEscalationOnDaemon } = await setup([escalation]);
      answerField('Question q1?').focus();

      raiseEscalationOnDaemon({ ...escalation, questions: [questionOf('q1', { status: 'answered', humanAnswer: 'Done' }), questionOf('q2')] });

      await waitFor(() => expect(card('CCM-1')).toHaveFocus());
    });

    const threeEscalations = () => [1, 2, 3].map((rank) =>
      escalationOf({ id: `e${rank}`, ticket: `CCM-${rank}`, createdAt: createdMinutesAgo(10 - rank), questions: [questionOf('q1', { text: `Question of CCM-${rank}?` })] }));

    it('hands the focus on after a press outside the card that left the focus where it was', async () => {
      const [first, second] = threeEscalations();
      const { resolveEscalationOnDaemon } = await setup([first!, second!]);
      answerField('Question of CCM-1?').focus();
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve));

      resolveEscalationOnDaemon(first!);

      await waitFor(() => expect(card('CCM-2')).toHaveFocus());
    });

    it('hands the focus on again when the card that took it leaves too', async () => {
      const [first, second, third] = threeEscalations();
      const { resolveEscalationOnDaemon } = await setup([first!, second!, third!]);
      answerField('Question of CCM-1?').focus();
      resolveEscalationOnDaemon(first!);
      await waitFor(() => expect(card('CCM-2')).toHaveFocus());

      resolveEscalationOnDaemon(second!);

      await waitFor(() => expect(card('CCM-3')).toHaveFocus());
    });

    it('hands the focus to the card, not to an answer field, when a retry button nobody pressed leaves', async () => {
      const escalation = escalationOf({ questions: [questionOf('q1')], handoverRefusal: refused() });
      const { raiseEscalationOnDaemon } = await setup([escalation]);
      screen.getByRole('button', { name: /^Retry hand-over/ }).focus();

      raiseEscalationOnDaemon({ ...escalation, handoverRefusal: undefined });

      await waitFor(() => expect(card('CCM-1')).toHaveFocus());
    });

    it('tells its host when no card is left to take the focus', async () => {
      const onNoCardLeft = vi.fn();
      const { resolveEscalationOnDaemon } = await setup([escalationOf({ questions: [questionOf('q1')] })], { onNoCardLeft });
      await userEvent.type(answerField('Question q1?'), 'Yes');
      await userEvent.click(submitButton());

      resolveEscalationOnDaemon(escalationOf({ questions: [questionOf('q1')] }));

      await waitFor(() => expect(onNoCardLeft).toHaveBeenCalledTimes(1));
    });
  });
});
