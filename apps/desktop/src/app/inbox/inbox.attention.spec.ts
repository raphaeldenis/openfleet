import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { render, screen, waitFor, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session, WorkingState } from '@openfleet/shared';
import { TestBed } from '@angular/core/testing';
import { FleetApiService } from '../core/fleet-api.service';
import { ReplyDraftStore } from '../sessions/reply-draft.store';
import { FleetEventsService } from '../core/fleet-events.service';
import { fakeWorkingStateEvents } from '../testing/working-state-events.testing';
import { sessionOf, stateOf } from '../working-state/working-state-fixtures';
import { InboxComponent } from './inbox.component';

const agent = (id: string, patch: Partial<Session> = {}) => sessionOf({ id, name: `Agent ${id}`, emoji: '🤖', ...patch });

async function renderInbox(sessions: Session[], states: WorkingState[], approvals: unknown[] = []) {
  const events = Object.assign(fakeWorkingStateEvents({ sessions, states }), { approvals: signal(approvals), connected: signal(true) });
  const api = { decide: vi.fn(), sendMessage: vi.fn().mockResolvedValue({ status: 'delivered', messageId: 'm1' }) };
  const view = await render(InboxComponent, {
    providers: [provideRouter([]), { provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: events }],
  });
  return { ...view, events, api };
}

async function showOnlyQuestions() {
  await userEvent.click(screen.getByTestId('inbox-filter-questions'));
}

const DELIVERY_ACKNOWLEDGEMENT_MS = 2500;
const cards = () => screen.queryAllByTestId('inbox-attention-card');
const answeredEntries = () => screen.queryAllByTestId('inbox-answered-entry');

describe('InboxComponent questions from agents', () => {
  beforeEach(() => localStorage.clear());

  it('user sees one card per open session that asks the human something or reports a blocker', async () => {
    await renderInbox(
      [agent('s1'), agent('s2'), agent('s3'), agent('s4'), agent('s5', { state: 'closed' })],
      [
        stateOf({ sessionId: 's1', questionsForHuman: ['which port?', 'which region?'] }),
        stateOf({ sessionId: 's2', blockers: ['no token'] }),
        stateOf({ sessionId: 's3', plan: ['busy'], todo: ['x'], remaining: ['y'], internalQuestions: ['not for the human'] }),
        stateOf({ sessionId: 's5', blockers: ['closed and stuck'] }),
      ],
    );

    await showOnlyQuestions();

    expect(cards().map((card) => within(card).getByTestId('inbox-attention-session').textContent?.trim())).toEqual(['Agent s1', 'Agent s2']);
  });

  it('user reads the questions and the blockers of a session on its card, each on its own line', async () => {
    await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: ['which port?', 'which region?'], blockers: ['no token'] })]);

    await showOnlyQuestions();

    const card = cards()[0];
    expect(within(card).getAllByTestId('inbox-attention-question').map((line) => line.textContent?.trim())).toEqual(['which port?', 'which region?']);
    expect(within(card).getAllByTestId('inbox-attention-blocker').map((line) => line.textContent?.trim())).toEqual(['no token']);
    expect(within(card).getByTestId('kind-badge')).toHaveTextContent('QUESTION');
  });

  it('user sees markdown in a question as typed', async () => {
    await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: ['use **port** `8080`?'] })]);

    await showOnlyQuestions();

    const line = within(cards()[0]).getByTestId('inbox-attention-question');
    expect(line.textContent?.trim()).toBe('use **port** `8080`?');
    expect(line.querySelector('strong, code')).toBeNull();
  });

  it('user reads each question as a paragraph of its own, not as a bullet list', async () => {
    await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: ['which port?', 'which region?'], blockers: ['no token'] })]);

    await showOnlyQuestions();

    const card = cards()[0];
    expect(within(card).queryByRole('list')).toBeNull();
    expect(within(card).queryAllByRole('listitem')).toHaveLength(0);
    expect(within(card).getByText('which port?')).toBeTruthy();
    expect(within(card).getByText('no token')).toBeTruthy();
  });

  it('user sees the BLOCKING badge on the card of a session that waits for the answer, and not on a session that keeps working', async () => {
    await renderInbox(
      [agent('s1', { state: 'waiting_input' }), agent('s2', { state: 'generating' })],
      [stateOf({ sessionId: 's1', questionsForHuman: ['which port?'] }), stateOf({ sessionId: 's2', questionsForHuman: ['which region?'] })],
    );

    await showOnlyQuestions();

    const [blockedCard, workingCard] = cards();
    expect(within(blockedCard).getByText('BLOCKING')).toBeTruthy();
    expect(within(blockedCard).getByTitle('A session is blocked until this is answered')).toBeTruthy();
    expect(within(workingCard).queryByText('BLOCKING')).toBeNull();
  });

  it('user sees the card of a session that waits for the answer carry the card--blocking class, and not the card of a session that keeps working', async () => {
    await renderInbox(
      [agent('s1', { state: 'waiting_input' }), agent('s2', { state: 'generating' })],
      [stateOf({ sessionId: 's1', questionsForHuman: ['which port?'] }), stateOf({ sessionId: 's2', questionsForHuman: ['which region?'] })],
    );

    await showOnlyQuestions();

    const [blockedCard, workingCard] = cards();
    expect(blockedCard).toHaveClass('card--blocking');
    expect(workingCard).not.toHaveClass('card--blocking');
  });

  it('user sees a card with only blockers show no questions block, and the other way round', async () => {
    await renderInbox([agent('s1'), agent('s2')], [stateOf({ sessionId: 's1', blockers: ['no token'] }), stateOf({ sessionId: 's2', questionsForHuman: ['which port?'] })]);

    await showOnlyQuestions();

    const [blockedCard, askingCard] = cards();
    expect(within(blockedCard).queryByTestId('inbox-attention-question')).toBeNull();
    expect(within(askingCard).queryByTestId('inbox-attention-blocker')).toBeNull();
  });

  it('user sees every waiting question and gate in one list under All, and only the questions under Questions', async () => {
    const approval = { id: 'a1', sessionId: 's1', toolName: 'Bash', toolInput: {}, status: 'pending', createdAt: 't' };
    await renderInbox([agent('s1'), agent('s2')], [stateOf({ sessionId: 's2', questionsForHuman: ['b'] })], [approval]);

    expect(screen.getAllByTestId('inbox-gate-card')).toHaveLength(1);
    expect(cards()).toHaveLength(1);
    expect(screen.getByTestId('inbox-filter-all')).toHaveAttribute('aria-pressed', 'true');

    await showOnlyQuestions();

    expect(screen.queryByTestId('inbox-gate-card')).toBeNull();
    expect(cards()).toHaveLength(1);
    expect(screen.getByTestId('inbox-filter-questions')).toHaveAttribute('aria-pressed', 'true');
  });

  it('user sees on each filter pill how many items it holds', async () => {
    const approval = { id: 'a1', sessionId: 's1', toolName: 'Bash', toolInput: {}, status: 'pending', createdAt: 't' };
    await renderInbox([agent('s1'), agent('s2')], [stateOf({ sessionId: 's1', blockers: ['a'] }), stateOf({ sessionId: 's2', questionsForHuman: ['b'] })], [approval]);

    expect(screen.getByTestId('inbox-filter-all')).toHaveTextContent('3');
    expect(screen.getByTestId('inbox-filter-questions')).toHaveTextContent('2');
  });

  it('user sees no pill that cannot work yet, and no Mark all as read', async () => {
    await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', blockers: ['a'] })]);

    for (const key of ['unread', 'mine', 'blocked', 'recent']) expect(screen.queryByTestId(`inbox-filter-${key}`)).toBeNull();
    expect(screen.queryByRole('button', { name: /mark all as read/i })).toBeNull();
  });

  it('user sees filter pills rather than ARIA tabs, and no Governance proposals notice', async () => {
    await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', blockers: ['a'] })]);

    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByText(/governance proposals/i)).toBeNull();
  });

  it('user sees the page count add up gates and sessions needing attention', async () => {
    await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', blockers: ['a'] })], [{ id: 'a1', sessionId: 's1', toolName: 'Bash', toolInput: {}, status: 'pending', createdAt: 't' }]);

    expect(screen.getByTestId('inbox-count')).toHaveTextContent('2');
  });

  it('user sees a card leave the Inbox when the agent empties both sections', async () => {
    const { events, fixture } = await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: ['which port?'], blockers: ['no token'] })]);
    await showOnlyQuestions();
    expect(cards()).toHaveLength(1);

    events.workingStates.set(new Map([['s1', stateOf({ sessionId: 's1', questionsForHuman: [], blockers: [], plan: ['carry on'] })]]));
    await fixture.whenStable();

    expect(cards()).toHaveLength(0);
    expect(screen.getByTestId('inbox-empty')).toHaveTextContent('Nothing needs you');
  });

  it('user still sees a card while one of the two sections has a line left', async () => {
    const { events, fixture } = await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: ['which port?'], blockers: ['no token'] })]);
    await showOnlyQuestions();

    events.workingStates.set(new Map([['s1', stateOf({ sessionId: 's1', questionsForHuman: [], blockers: ['no token'] })]]));
    await fixture.whenStable();

    expect(cards()).toHaveLength(1);
    expect(within(cards()[0]).queryByTestId('inbox-attention-question')).toBeNull();
  });

  it('user sees a card leave the Inbox when its session closes', async () => {
    const { events, fixture } = await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', blockers: ['no token'] })]);
    await showOnlyQuestions();

    events.sessions.set([agent('s1', { state: 'closed' })]);
    await fixture.whenStable();

    expect(cards()).toHaveLength(0);
  });

  it('user sees a card appear when a session writes a question while the Inbox is open', async () => {
    const { events, fixture } = await renderInbox([agent('s1')], []);
    await showOnlyQuestions();
    expect(cards()).toHaveLength(0);

    events.workingStates.set(new Map([['s1', stateOf({ sessionId: 's1', questionsForHuman: ['which port?'] })]]));
    await fixture.whenStable();

    expect(cards()).toHaveLength(1);
  });

  describe('linking to the session', () => {
    it('user can follow the card to the terminal of a plain session', async () => {
      await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', blockers: ['a'] })]);
      await showOnlyQuestions();

      expect(within(cards()[0]).getByTestId('inbox-attention-session')).toHaveAttribute('href', '/session/s1');
    });

    it('user can follow the card of a manager to its dashboard', async () => {
      await renderInbox([agent('m1', { role: 'manager' })], [stateOf({ sessionId: 'm1', blockers: ['a'] })]);
      await showOnlyQuestions();

      expect(within(cards()[0]).getByTestId('inbox-attention-session')).toHaveAttribute('href', '/manager/m1');
    });
  });

  describe('replying', () => {
    it('user can answer from the card: the reply is sent as a message to that session', async () => {
      const user = userEvent.setup({ delay: null });
      const { api } = await renderInbox([agent('s1'), agent('s2')], [stateOf({ sessionId: 's1', questionsForHuman: ['which port?'] }), stateOf({ sessionId: 's2', blockers: ['no token'] })]);
      await showOnlyQuestions();
      const secondCard = cards()[1];

      await user.type(within(secondCard).getByTestId('composer-input'), 'use the staging token');
      await user.click(within(secondCard).getByTestId('composer-send'));

      expect(api.sendMessage).toHaveBeenCalledTimes(1);
      expect(api.sendMessage).toHaveBeenCalledWith('s2', 'use the staging token', expect.stringMatching(/^[0-9a-f-]{36}$/));
    });

    describe('feedback after a reply', () => {
      const asking = [stateOf({ sessionId: 's1', questionsForHuman: ['which port?'] })];
      const replyField = () => within(cards()[0]).getByTestId('composer-input');

      type RenderedInbox = Awaited<ReturnType<typeof renderInbox>>;

      afterEach(() => vi.useRealTimers());

      async function replyFromCard(view: RenderedInbox, text = 'rien') {
        const user = userEvent.setup({ delay: null });
        await showOnlyQuestions();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        await user.type(replyField(), text);
        await user.click(within(cards()[0]).getByTestId('composer-send'));
        await view.fixture.whenStable();
      }

      function closeApp(view: RenderedInbox) {
        view.fixture.destroy();
        TestBed.resetTestingModule();
        vi.useRealTimers();
      }

      async function waitForDeliveryAcknowledgementToEnd(view: RenderedInbox) {
        await vi.advanceTimersByTimeAsync(DELIVERY_ACKNOWLEDGEMENT_MS);
        await view.fixture.whenStable();
      }

      it('user sees the idle reply field say that Enter sends and Shift+Enter starts a new line', async () => {
        await renderInbox([agent('s1', { state: 'idle' })], asking);
        await showOnlyQuestions();

        expect(within(cards()[0]).getByTestId('composer-input')).toHaveAttribute('placeholder', expect.stringMatching(/^Your answer goes to the session as a message · Enter sends, Shift\+Enter for a new line$/));
      });

      it('user sees the Answered section as a labelled toggle with a caret and the hint that it comes back if the agent asks again', async () => {
        const user = userEvent.setup({ delay: null });
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);
        await waitForDeliveryAcknowledgementToEnd(view);
        const toggle = screen.getByTestId('inbox-answered-toggle');

        expect(toggle).toHaveTextContent('▸');
        expect(toggle).toHaveTextContent('comes back here if the agent asks again');

        await user.click(toggle);
        await view.fixture.whenStable();

        expect(toggle).toHaveTextContent('▾');
      });

      it('user sees "Reply delivered" in a standalone strip above the list, with the answered card already gone, right after the reply reaches the session', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);

        const strip = screen.getByRole('status');
        const list = screen.getByTestId('inbox-list');
        expect(strip).toHaveTextContent('Reply delivered — this session is working on it');
        expect(strip.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(cards()).toHaveLength(0);
        expect(screen.queryByRole('textbox')).toBeNull();
      });

      it('user sees the empty state under the delivery strip when the answered card was the last one', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);

        expect(screen.getByText('Nothing needs you')).toBeTruthy();
      });

      it('user sees the delivery strip disappear once the acknowledgement ends', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);

        await waitForDeliveryAcknowledgementToEnd(view);

        expect(screen.queryByRole('status')).toBeNull();
      });

      it('user reads the delivery acknowledgement as a check-marked strip', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);

        expect(screen.getByRole('status')).toHaveTextContent(/^✓\s*Reply delivered/);
      });

      it('user sees the badge, the tab count and the page count drop at delivery while the strip shows', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);

        expect(screen.getByRole('status')).toBeTruthy();
        expect(screen.queryByTestId('inbox-count')).toBeNull();
        expect(screen.getByTestId('inbox-filter-questions')).toHaveTextContent('0');
      });

      it('user sees the delivered card move to Answered after the acknowledgement ends', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);

        await waitForDeliveryAcknowledgementToEnd(view);

        expect(cards()).toHaveLength(0);
        expect(screen.getByTestId('inbox-answered-toggle')).toHaveTextContent('Answered (1)');
      });

      it('user sees the card ask again, without the delivered line, when the agent re-asks during the acknowledgement', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);

        view.events.workingStates.set(new Map([['s1', stateOf({ sessionId: 's1', questionsForHuman: ['and the host?'] })]]));
        await view.fixture.whenStable();

        expect(screen.queryByRole('status')).toBeNull();
        expect(within(cards()[0]).getByTestId('composer-input')).toBeTruthy();
        expect(screen.getByTestId('inbox-count')).toHaveTextContent('1');
      });

      it('user sees no delivered line on a card of a reply sent before the Inbox opened', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);
        closeApp(view);

        await renderInbox([agent('s1')], asking);
        await showOnlyQuestions();

        expect(cards()).toHaveLength(0);
      });

      it('user reads the reply that was sent in the Answered entry, trimmed', async () => {
        const user = userEvent.setup({ delay: null });
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view, '  use 8080  ');
        await waitForDeliveryAcknowledgementToEnd(view);

        await user.click(screen.getByTestId('inbox-answered-toggle'));
        await view.fixture.whenStable();

        expect(within(answeredEntries()[0]).getByTestId('inbox-answered-reply').textContent).toContain('use 8080');
        expect(within(answeredEntries()[0]).getByTestId('inbox-answered-reply').textContent).not.toMatch(/\s{2}use/);
      });

      it('user reads at most 500 characters of a long reply in the Answered entry', async () => {
        const user = userEvent.setup({ delay: null });
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view, 'x'.repeat(800));
        await waitForDeliveryAcknowledgementToEnd(view);

        await user.click(screen.getByTestId('inbox-answered-toggle'));
        await view.fixture.whenStable();

        const shown = within(answeredEntries()[0]).getByTestId('inbox-answered-reply').textContent ?? '';
        expect(shown.match(/x/g)).toHaveLength(500);
      });

      it('user still reads the reply in the Answered entry after reloading the app', async () => {
        const user = userEvent.setup({ delay: null });
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view, 'use 8080');
        closeApp(view);

        const reloaded = await renderInbox([agent('s1')], asking);
        await showOnlyQuestions();
        await user.click(screen.getByTestId('inbox-answered-toggle'));
        await reloaded.fixture.whenStable();

        expect(within(answeredEntries()[0]).getByTestId('inbox-answered-reply')).toHaveTextContent('use 8080');
      });

      it('user sees an Answered entry stored before replies were kept without a reply line', async () => {
        const user = userEvent.setup({ delay: null });
        localStorage.setItem('openfleet.answeredReplies', JSON.stringify({ s1: { deliveredAt: new Date().toISOString(), answeredLines: ['which port?'] } }));
        const view = await renderInbox([agent('s1')], asking);
        await showOnlyQuestions();

        await user.click(screen.getByTestId('inbox-answered-toggle'));
        await view.fixture.whenStable();

        expect(answeredEntries()).toHaveLength(1);
        expect(within(answeredEntries()[0]).queryByTestId('inbox-answered-reply')).toBeNull();
      });

      it('user sees no busy notice on the card of an idle session', async () => {
        await renderInbox([agent('s1', { state: 'idle' })], asking);
        await showOnlyQuestions();

        expect(within(cards()[0]).queryByTestId('composer-busy-note')).toBeNull();
        expect(within(cards()[0]).getByTestId('composer-send')).toHaveTextContent('Send answer');
      });

      it('user sees the busy notice and Queue on the card of a session that is mid-turn', async () => {
        await renderInbox([agent('s1', { state: 'generating' })], asking);
        await showOnlyQuestions();

        expect(within(cards()[0]).getByTestId('composer-busy-note')).toHaveTextContent('mid-turn');
        expect(within(cards()[0]).getByTestId('composer-send')).toHaveTextContent('Queue');
      });

      it('user sees no busy notice anywhere once the session starts working on the reply it just received', async () => {
        const view = await renderInbox([agent('s1', { state: 'idle' })], asking);
        await replyFromCard(view);

        view.events.sessions.set([agent('s1', { state: 'generating' })]);
        await waitForDeliveryAcknowledgementToEnd(view);

        expect(screen.queryByTestId('composer-busy-note')).toBeNull();
        expect(cards()).toHaveLength(0);
      });

      it('user sees the answered card leave the list and wait, collapsed, in the Answered section', async () => {
        const user = userEvent.setup({ delay: null });
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);
        await waitForDeliveryAcknowledgementToEnd(view);

        expect(cards()).toHaveLength(0);
        expect(screen.getByTestId('inbox-empty')).toBeTruthy();
        expect(answeredEntries()).toHaveLength(0);

        await user.click(screen.getByTestId('inbox-answered-toggle'));
        await view.fixture.whenStable();

        expect(screen.getByTestId('inbox-answered-toggle')).toHaveTextContent('Answered (1)');
        const [entry] = answeredEntries();
        expect(within(entry).getByTestId('inbox-answered-session')).toHaveTextContent('Agent s1');
        expect(within(entry).getByTestId('inbox-answered-question')).toHaveTextContent('which port?');
        expect(within(entry).getByTestId('inbox-answered-status')).toHaveTextContent('Reply delivered');
        expect(within(entry).getByTestId('inbox-answered-time').textContent?.trim()).not.toBe('');
      });

      it('user sees no Answered section while nothing has been answered', async () => {
        await renderInbox([agent('s1')], asking);
        await showOnlyQuestions();

        expect(screen.queryByTestId('inbox-answered-toggle')).toBeNull();
      });

      it('user still sees the answered question after the agent rewrites its state with the same question', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);

        view.events.workingStates.set(new Map([['s1', stateOf({ sessionId: 's1', questionsForHuman: ['which port?'], plan: ['carry on'], updatedAt: new Date(Date.now() + 60_000).toISOString() })]]));
        await waitForDeliveryAcknowledgementToEnd(view);

        expect(cards()).toHaveLength(0);
        expect(screen.queryByTestId('inbox-count')).toBeNull();
        expect(screen.getByTestId('inbox-answered-toggle')).toHaveTextContent('Answered (1)');
      });

      it('user sees the card come back when the agent asks the same question again after clearing it', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);

        view.events.workingStates.set(new Map([['s1', stateOf({ sessionId: 's1', questionsForHuman: [] })]]));
        await view.fixture.whenStable();
        view.events.workingStates.set(new Map([['s1', stateOf({ sessionId: 's1', questionsForHuman: ['which port?'] })]]));
        await view.fixture.whenStable();

        expect(cards()).toHaveLength(1);
        expect(screen.getByTestId('inbox-count')).toHaveTextContent('1');
        expect(screen.queryByTestId('inbox-answered-toggle')).toBeNull();
      });

      it('user still sees the card answered after reloading the app', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);
        closeApp(view);

        await renderInbox([agent('s1')], asking);
        await showOnlyQuestions();

        expect(cards()).toHaveLength(0);
        expect(screen.queryByTestId('inbox-count')).toBeNull();
        expect(screen.getByTestId('inbox-answered-toggle')).toHaveTextContent('Answered (1)');
      });

      it('user sees the card come back when the agent asks a different question after the reload', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);
        closeApp(view);

        await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: ['and the host?'] })]);
        await showOnlyQuestions();

        expect(cards()).toHaveLength(1);
      });

      it('user no longer sees an answered card counted as needing attention', async () => {
        const view = await renderInbox([agent('s1')], asking);
        expect(screen.getByTestId('inbox-count')).toHaveTextContent('1');

        await replyFromCard(view);

        expect(screen.queryByTestId('inbox-count')).toBeNull();
        expect(screen.getByTestId('inbox-filter-questions')).toHaveTextContent('0');
      });

      it('user sees the card ask again, counted, when the agent writes a new question', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);

        view.events.workingStates.set(new Map([['s1', stateOf({ sessionId: 's1', questionsForHuman: ['and the host?'], updatedAt: new Date(Date.now() + 60_000).toISOString() })]]));
        await view.fixture.whenStable();

        expect(cards()).toHaveLength(1);
        expect(within(cards()[0]).getByTestId('inbox-attention-question')).toHaveTextContent('and the host?');
        expect(screen.getByTestId('inbox-count')).toHaveTextContent('1');
        expect(screen.queryByTestId('inbox-answered-toggle')).toBeNull();
      });

      it('user sees the card ask again when the agent keeps the answered question and adds a new one', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);

        view.events.workingStates.set(new Map([['s1', stateOf({ sessionId: 's1', questionsForHuman: ['which port?', 'and the host?'] })]]));
        await view.fixture.whenStable();

        expect(cards()).toHaveLength(1);
      });

      it('user sees a reply to a busy session stay on the list while queued, and answered once it is delivered', async () => {
        const view = await renderInbox([agent('s1', { state: 'generating' })], asking);
        view.api.sendMessage.mockResolvedValue({ status: 'queued', messageId: 'm9' });
        await replyFromCard(view);
        expect(cards()).toHaveLength(1);
        expect(within(cards()[0]).getByTestId('composer-status')).toHaveTextContent('queued');

        view.events.deliveredMessageIds.set(new Set(['m9']));
        await waitForDeliveryAcknowledgementToEnd(view);

        expect(cards()).toHaveLength(0);
        expect(screen.getByTestId('inbox-answered-toggle')).toHaveTextContent('Answered (1)');
      });

      describe('when the question changes before the reply is delivered', () => {
        const askingAnotherQuestion = new Map([['s1', stateOf({ sessionId: 's1', questionsForHuman: ['Delete the database?'] })]]);

        it('user still sees the new question needing them after a queued reply to the old one is delivered', async () => {
          const view = await renderInbox([agent('s1', { state: 'generating' })], asking);
          view.api.sendMessage.mockResolvedValue({ status: 'queued', messageId: 'm9' });
          await replyFromCard(view);

          view.events.workingStates.set(askingAnotherQuestion);
          view.events.deliveredMessageIds.set(new Set(['m9']));
          await waitForDeliveryAcknowledgementToEnd(view);

          expect(cards()).toHaveLength(1);
          expect(within(cards()[0]).getByTestId('inbox-attention-question')).toHaveTextContent('Delete the database?');
          expect(screen.getByTestId('inbox-count')).toHaveTextContent('1');
          expect(screen.queryByTestId('inbox-answered-toggle')).toBeNull();
        });

        it('user still sees the new question needing them when the reply is delivered while its request is still in flight', async () => {
          const view = await renderInbox([agent('s1')], asking);
          let resolveSend: (value: unknown) => void = () => {};
          view.api.sendMessage.mockImplementation(() => new Promise((resolve) => { resolveSend = resolve; }));
          await replyFromCard(view);

          view.events.workingStates.set(askingAnotherQuestion);
          resolveSend({ status: 'delivered', messageId: 'm9' });
          await waitForDeliveryAcknowledgementToEnd(view);

          expect(cards()).toHaveLength(1);
          expect(screen.getByTestId('inbox-count')).toHaveTextContent('1');
          expect(screen.queryByTestId('inbox-answered-toggle')).toBeNull();
        });
      });

      it('user sees a queued reply answer its question after leaving the Inbox and coming back once it is delivered', async () => {
        const view = await renderInbox([agent('s1', { state: 'generating' })], asking);
        view.api.sendMessage.mockResolvedValue({ status: 'queued', messageId: 'm9' });
        await replyFromCard(view);

        view.fixture.destroy();
        view.events.deliveredMessageIds.set(new Set(['m9']));
        TestBed.tick();
        const returned = TestBed.createComponent(InboxComponent);
        await returned.whenStable();

        expect(cards()).toHaveLength(0);
        expect(screen.getByTestId('inbox-answered-toggle')).toHaveTextContent('Answered (1)');
      });

      it('user sees the card come back when the app reloads after the agent asked the same question again', async () => {
        const view = await renderInbox([agent('s1')], asking);
        await replyFromCard(view);
        closeApp(view);

        const askedAgainLater = [stateOf({ sessionId: 's1', questionsForHuman: ['which port?'], updatedAt: new Date(Date.now() + 60_000).toISOString() })];
        await renderInbox([agent('s1')], askedAgainLater);
        await showOnlyQuestions();

        expect(cards()).toHaveLength(1);
        expect(screen.getByTestId('inbox-count')).toHaveTextContent('1');
      });

      describe('with several tabs open', () => {
        const ANSWERED_REPLIES_KEY = 'openfleet.answeredReplies';
        const answerStoredByAnotherTab = (sessionId: string, line: string) => ({ [sessionId]: { deliveredAt: new Date().toISOString(), answeredLines: [line] } });

        it('user sees a question answered in another tab move to Answered here', async () => {
          const view = await renderInbox([agent('s1')], asking);
          await showOnlyQuestions();
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

          localStorage.setItem(ANSWERED_REPLIES_KEY, JSON.stringify(answerStoredByAnotherTab('s1', 'which port?')));
          window.dispatchEvent(new StorageEvent('storage', { key: ANSWERED_REPLIES_KEY, storageArea: localStorage }));
          await waitForDeliveryAcknowledgementToEnd(view);

          expect(cards()).toHaveLength(0);
          expect(screen.getByTestId('inbox-answered-toggle')).toHaveTextContent('Answered (1)');
        });

        it('user keeps the answer another tab stored for a different session when replying here', async () => {
          const view = await renderInbox([agent('s1'), agent('s2')], [stateOf({ sessionId: 's1', questionsForHuman: ['which port?'] })]);
          localStorage.setItem(ANSWERED_REPLIES_KEY, JSON.stringify(answerStoredByAnotherTab('s2', 'which host?')));

          await replyFromCard(view);

          const storedSessionIds = Object.keys(JSON.parse(localStorage.getItem(ANSWERED_REPLIES_KEY) ?? '{}'));
          expect(storedSessionIds.sort()).toEqual(['s1', 's2']);
        });
      });

      it('user sees the card still asking, with the failure, when the reply fails', async () => {
        const view = await renderInbox([agent('s1')], asking);
        view.api.sendMessage.mockRejectedValue(new Error('boom'));
        await replyFromCard(view);

        expect(screen.getByTestId('composer-send-error')).toBeTruthy();
        expect(cards()).toHaveLength(1);
        expect(screen.queryByTestId('inbox-answered-toggle')).toBeNull();
        expect(screen.getByTestId('inbox-count')).toHaveTextContent('1');
      });
    });

    it('user keeps a reply typed in one card apart from the other cards', async () => {
      const user = userEvent.setup({ delay: null });
      await renderInbox([agent('s1'), agent('s2')], [stateOf({ sessionId: 's1', blockers: ['a'] }), stateOf({ sessionId: 's2', blockers: ['b'] })]);
      await showOnlyQuestions();

      await user.type(within(cards()[0]).getByTestId('composer-input'), 'first');

      expect(within(cards()[1]).getByTestId('composer-input')).toHaveValue('');
    });

    describe('a reply that outlives the card', () => {
      const replyField = () => within(cards()[0]).getByTestId('composer-input');
      const sendButton = () => within(cards()[0]).getByTestId('composer-send');

      async function renderWithDeferredSend() {
        const user = userEvent.setup({ delay: null });
        const view = await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: ['which port?'] })]);
        let resolveSend: (value: unknown) => void = () => {};
        let rejectSend: (reason: unknown) => void = () => {};
        view.api.sendMessage.mockImplementation(() => new Promise((resolve, reject) => { resolveSend = resolve; rejectSend = reject; }));
        await showOnlyQuestions();
        return { user, ...view, resolveSend: (value: unknown) => resolveSend(value), rejectSend: (reason: unknown) => rejectSend(reason) };
      }

      it('user finds the reply again after switching the filter to All and back', async () => {
        const rendered = await renderWithDeferredSend();
        await rendered.user.type(replyField(), 'use staging');

        await rendered.user.click(screen.getByTestId('inbox-filter-all'));
        await showOnlyQuestions();

        expect(replyField()).toHaveValue('use staging');
      });

      it('user sees the failure on the card and keeps the reply when the send fails', async () => {
        const { user, fixture, rejectSend } = await renderWithDeferredSend();
        await user.type(replyField(), 'use staging');
        await user.click(sendButton());
        await fixture.whenStable();

        rejectSend(new Error('boom'));
        await fixture.whenStable();

        await waitFor(() => expect(screen.getByTestId('composer-send-error')).toBeTruthy());
        expect(replyField()).toHaveValue('use staging');
        expect(screen.queryByTestId('inbox-reply-failure')).toBeNull();
      });

      it('draws the Dismiss of the failure notice as a compact secondary action', async () => {
        const { user, fixture, events, rejectSend } = await renderWithDeferredSend();
        await user.type(replyField(), 'use staging');
        await user.click(sendButton());
        events.sessions.set([agent('s1', { state: 'closed' })]);
        rejectSend(new Error('boom'));
        await fixture.whenStable();

        expect(await screen.findByTestId('inbox-reply-failure-dismiss')).toHaveClass('of-btn--compact');
      });

      it('user sees the failure and the reply when the session closes before the send fails', async () => {
        const { user, fixture, events, rejectSend } = await renderWithDeferredSend();
        await user.type(replyField(), 'use staging');
        await user.click(sendButton());
        events.sessions.set([agent('s1', { state: 'closed' })]);
        await fixture.whenStable();
        expect(cards()).toHaveLength(0);

        rejectSend(new Error('boom'));
        await fixture.whenStable();

        await waitFor(() => expect(screen.getByTestId('inbox-reply-failure')).toHaveAttribute('role', 'alert'));
        expect(screen.getByTestId('inbox-reply-failure-draft')).toHaveTextContent('use staging');
      });

      it('user can dismiss the failure of a reply to a closed session', async () => {
        const { user, fixture, events, rejectSend } = await renderWithDeferredSend();
        await user.type(replyField(), 'use staging');
        await user.click(sendButton());
        events.sessions.set([agent('s1', { state: 'closed' })]);
        rejectSend(new Error('boom'));
        await fixture.whenStable();

        await user.click(await screen.findByTestId('inbox-reply-failure-dismiss'));

        await waitFor(() => expect(screen.queryByTestId('inbox-reply-failure')).toBeNull());
      });

      it('user does not see a stale reply when a closed session asks again', async () => {
        const { user, fixture, events } = await renderWithDeferredSend();
        await user.type(replyField(), 'never sent');

        events.sessions.set([agent('s1', { state: 'closed' })]);
        await fixture.whenStable();
        events.sessions.set([agent('s1')]);
        await fixture.whenStable();

        expect(replyField()).toHaveValue('');
      });
    });

    it('user can press Escape in the reply field to leave it, and nothing is sent', async () => {
      const user = userEvent.setup({ delay: null });
      const { api } = await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: ['which port?'] })]);
      await showOnlyQuestions();
      const reply = within(cards()[0]).getByTestId('composer-input');
      await user.click(reply);
      await user.keyboard('half a thought');
      expect(reply).toHaveFocus();

      await user.keyboard('{Escape}');

      expect(reply).not.toHaveFocus();
      expect(api.sendMessage).not.toHaveBeenCalled();
      expect(reply).toHaveValue('half a thought');
    });

    it('user pressing Escape in the reply field lands on the session link of that card, not on the page body', async () => {
      const user = userEvent.setup({ delay: null });
      await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: ['which port?'] })]);
      await showOnlyQuestions();
      await user.click(within(cards()[0]).getByTestId('composer-input'));

      await user.keyboard('{Escape}');

      expect(within(cards()[0]).getByTestId('inbox-attention-session')).toHaveFocus();
    });

    describe('dismissing a failed reply', () => {
      async function renderWithFailedReplies(sessionIds: string[]) {
        const user = userEvent.setup({ delay: null });
        const view = await renderInbox(sessionIds.map((id) => agent(id)), []);
        const replies = TestBed.inject(ReplyDraftStore);
        sessionIds.forEach((id) => replies.markFailed(id, 'Could not send'));
        await view.fixture.whenStable();
        return { user, ...view };
      }

      it('user dismissing one of two failed replies lands on the Dismiss of the other', async () => {
        const { user, fixture } = await renderWithFailedReplies(['s1', 's2']);

        await user.click(screen.getAllByTestId('inbox-reply-failure-dismiss')[0]);
        await fixture.whenStable();

        expect(screen.getByTestId('inbox-reply-failure-dismiss')).toHaveFocus();
      });

      it('user dismissing the last failed reply lands on the selected filter pill, not on the page body', async () => {
        const { user, fixture } = await renderWithFailedReplies(['s1']);

        await user.click(screen.getByTestId('inbox-reply-failure-dismiss'));
        await fixture.whenStable();

        expect(screen.getByTestId('inbox-filter-all')).toHaveFocus();
      });
    });

    it('user can reach the session link, the reply field and Send with Tab, in that order', async () => {
      const user = userEvent.setup({ delay: null });
      await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: ['which port?'] })]);
      await showOnlyQuestions();
      screen.getByTestId('inbox-filter-escalations').focus();

      await user.tab();
      expect(within(cards()[0]).getByTestId('inbox-attention-session')).toHaveFocus();
      await user.tab();
      expect(within(cards()[0]).getByTestId('composer-input')).toHaveFocus();
      await user.tab();
      expect(within(cards()[0]).getByTestId('composer-send')).toHaveFocus();
    });
  });

  describe('with hostile data', () => {
    it('user reads a session name of 500 characters without a space in full inside its card', async () => {
      const longName = 'N'.repeat(500);
      await renderInbox([agent('s1', { name: longName })], [stateOf({ sessionId: 's1', blockers: ['a'] })]);
      await showOnlyQuestions();

      const name = within(cards()[0]).getByTestId('inbox-attention-session');

      expect(name).toHaveTextContent(longName);
      expect(name).toBeVisible();
    });

    it('user reads a 300 character question and blocker without a space in full inside its card', async () => {
      const unbroken = 'x'.repeat(300);
      await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: [unbroken], blockers: [unbroken] })]);
      await showOnlyQuestions();

      expect(within(cards()[0]).getByTestId('inbox-attention-question')).toHaveTextContent(unbroken);
      expect(within(cards()[0]).getByTestId('inbox-attention-blocker')).toHaveTextContent(unbroken);
    });

    it('user sees every one of 120 sessions needing attention, none dropped', async () => {
      const sessions = Array.from({ length: 120 }, (_, index) => agent(`s${index}`));
      await renderInbox(sessions, sessions.map((session) => stateOf({ sessionId: session.id, blockers: ['stuck'] })));
      await showOnlyQuestions();

      await waitFor(() => expect(cards()).toHaveLength(120));
      expect(screen.getByTestId('inbox-count')).toHaveTextContent('99+');
    });

    it('user sees a bidirectional control in a session name shown as an escape, not applied', async () => {
      await renderInbox([agent('s1', { name: `safe${String.fromCharCode(0x202e)}evil` })], [stateOf({ sessionId: 's1', blockers: ['a'] })]);
      await showOnlyQuestions();

      expect(within(cards()[0]).getByTestId('inbox-attention-session')).toHaveTextContent('safe<U+202E>evil');
    });

    it('user sees a bidirectional control in a question or a blocker shown as an escape, not applied', async () => {
      const rightToLeftOverride = String.fromCharCode(0x202e);
      await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: [`approve${rightToLeftOverride}txt.exe?`], blockers: [`stuck${rightToLeftOverride}on`] })]);
      await showOnlyQuestions();

      const card = cards()[0];
      expect(within(card).getByTestId('inbox-attention-question')).toHaveTextContent('approve<U+202E>txt.exe?');
      expect(within(card).getByTestId('inbox-attention-blocker')).toHaveTextContent('stuck<U+202E>on');
    });

    it('user still reads a question written in Hebrew as it was written', async () => {
      const hebrew = 'איזה פורט?';
      await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: [hebrew] })]);
      await showOnlyQuestions();

      expect(within(cards()[0]).getByTestId('inbox-attention-question').textContent?.trim()).toBe(hebrew);
    });

    it('user keeps every character of a question with zero-width characters', async () => {
      const withZeroWidth = `a${String.fromCharCode(0x200b)}b${String.fromCharCode(0xfeff)}c`;
      await renderInbox([agent('s1')], [stateOf({ sessionId: 's1', questionsForHuman: [withZeroWidth] })]);
      await showOnlyQuestions();

      expect(within(cards()[0]).getByTestId('inbox-attention-question').textContent?.trim()).toBe(withZeroWidth);
    });

    it('user hears the true count on the page title while it shows "99+" past 99', async () => {
      const sessions = Array.from({ length: 120 }, (_, index) => agent(`s${index}`));
      await renderInbox(sessions, sessions.map((session) => stateOf({ sessionId: session.id, blockers: ['stuck'] })));

      expect(screen.getByTestId('inbox-count')).toHaveTextContent('99+');
      expect(screen.getByRole('img', { name: '120 items need you' })).toBe(screen.getByTestId('inbox-count'));
    });

    it('user sees zero-width and bidirectional controls in a session name shown as escapes', async () => {
      const name = `Le${String.fromCharCode(0x200b)}ad${String.fromCharCode(0x202e)}x`;
      await renderInbox([agent('s1', { name })], [stateOf({ sessionId: 's1', blockers: ['a'] })]);
      await showOnlyQuestions();

      expect(within(cards()[0]).getByTestId('inbox-attention-session')).toHaveTextContent('Le<U+200B>ad<U+202E>x');
    });

    it('user keeps a reply typed in a card when another session starts asking above it', async () => {
      const user = userEvent.setup({ delay: null });
      const { events, fixture } = await renderInbox([agent('s1'), agent('s2')], [stateOf({ sessionId: 's2', blockers: ['b'] })]);
      await showOnlyQuestions();
      await user.type(within(cards()[0]).getByTestId('composer-input'), 'half a reply');

      events.workingStates.set(new Map([['s1', stateOf({ sessionId: 's1', blockers: ['a'] })], ['s2', stateOf({ sessionId: 's2', blockers: ['b'], plan: ['refreshed'] })]]));
      await fixture.whenStable();

      const [firstCard, secondCard] = cards();
      expect(within(firstCard).getByTestId('composer-input')).toHaveValue('');
      expect(within(secondCard).getByTestId('composer-input')).toHaveValue('half a reply');
    });

    it('user sees the same card once when the same snapshot is replayed', async () => {
      const state = stateOf({ sessionId: 's1', questionsForHuman: ['which port?'] });
      const { events, fixture } = await renderInbox([agent('s1')], [state]);
      await showOnlyQuestions();

      events.workingStates.set(new Map([['s1', { ...state }]]));
      events.workingStates.set(new Map([['s1', { ...state }]]));
      await fixture.whenStable();

      expect(cards()).toHaveLength(1);
      expect(within(cards()[0]).getAllByTestId('inbox-attention-question')).toHaveLength(1);
    });
  });
});
