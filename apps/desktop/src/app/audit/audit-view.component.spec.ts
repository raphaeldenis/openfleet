import { signal } from '@angular/core';
import { render, screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import type { ActivityPage, ActivityRow } from '@openfleet/shared';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_DOWNLOAD, type TextFile } from '../core/file-download';
import type { ActivityQueryParams } from '../core/fleet-api.service';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { expectActionable } from '../../testing/busy-control.testing';
import { fakeFleetEvents } from '../testing/fleet-events.testing';
import { AuditViewComponent } from './audit-view.component';

const NOW = new Date('2026-11-01T15:00:00.000Z');

const row = (overrides: Partial<ActivityRow> = {}): ActivityRow => ({
  id: 7,
  at: '2026-11-01T14:10:03.250Z',
  actorKind: 'agent',
  actorLabel: 'gimli',
  source: 'mcp',
  action: 'create_note',
  outcome: 'ok',
  ...overrides,
});

type ListActivity = (query: ActivityQueryParams) => Promise<ActivityPage>;

const downloads: TextFile[] = [];

const SESSIONS = [
  { id: 'argus-id', name: 'Argus', emoji: '🦉' },
  { id: 'gimli-id', name: 'Gimli', emoji: '⛏️' },
];
const MANAGERS = [{ sessionId: 'argus-id' }];

async function renderAudit(listActivity: ListActivity) {
  downloads.length = 0;
  const api = { listActivity: vi.fn(listActivity) };
  await render(AuditViewComponent, {
    providers: [
      provideRouter([]),
      { provide: FleetApiService, useValue: api },
      { provide: FleetEventsService, useValue: fakeFleetEvents({ sessions: signal(SESSIONS), managers: signal(MANAGERS) }) },
      { provide: FILE_DOWNLOAD, useValue: (file: TextFile) => downloads.push(file) },
    ],
  });
  return api;
}

const lastQuery = (api: { listActivity: { mock: { calls: ActivityQueryParams[][] } } }): ActivityQueryParams => api.listActivity.mock.calls.at(-1)![0];

describe('AuditViewComponent', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  });

  afterEach(() => vi.useRealTimers());

  it('shows a loading state until the daemon answers', async () => {
    await renderAudit(() => new Promise(() => undefined));

    expect(screen.getByTestId('audit-loading')).toBeInTheDocument();
  });

  it('asks for the last 24 hours, one page of 50, when it opens', async () => {
    const api = await renderAudit(() => Promise.resolve({ items: [] }));
    await screen.findByTestId('audit-empty');

    expect(lastQuery(api)).toEqual({ since: '2026-10-31T15:00:00.000Z', limit: 50 });
  });

  describe('rows', () => {
    it('lists the time, actor, action, entity and outcome of each action', async () => {
      await renderAudit(() => Promise.resolve({ items: [row({ entityKind: 'note', entityLabel: 'house-rules', outcome: 'denied' })] }));

      const line = await screen.findByTestId('audit-row-7');
      expect(line).toHaveTextContent('14:10');
      expect(line).not.toHaveTextContent('2026-11-01');
      expect(line).toHaveTextContent('agent');
      expect(line).toHaveTextContent('gimli');
      expect(line).toHaveTextContent('create_note');
      expect(line).toHaveTextContent('note');
      expect(line).toHaveTextContent('house-rules');
      expect(line).toHaveTextContent('denied');
    });

    it('writes the detail of an action under its entity, with invisible controls spelled out', async () => {
    await renderAudit(() => Promise.resolve({ items: [row({ entityLabel: 'house-rules', detail: 'status doing\u202E review' })] }));

    const line = await screen.findByTestId('audit-row-7');

    expect(within(line).getByRole('cell', { name: /house-rules/ })).toHaveTextContent('status doing<U+202E> review');
  });

  it('falls back on the entity id when the entity has no label', async () => {
      await renderAudit(() => Promise.resolve({ items: [row({ entityKind: 'session', entityId: '3f2a9c1e-0000-4000-8000-000000000001' })] }));

      expect(await screen.findByTestId('audit-row-7')).toHaveTextContent('3f2a9c1e-0000-4000-8000-000000000001');
    });

    it('shows the redaction marks exactly as the daemon wrote them', async () => {
      await renderAudit(() => Promise.resolve({ items: [row({ entityLabel: '[text len=12]', actorLabel: '[key len=4]' })] }));

      const line = await screen.findByTestId('audit-row-7');
      expect(line).toHaveTextContent('[text len=12]');
      expect(line).toHaveTextContent('[key len=4]');
    });

    it('renders hostile text as inert text, bidi controls spelled out', async () => {
      await renderAudit(() => Promise.resolve({ items: [row({ actorLabel: '<img src=x onerror=alert(1)>', entityLabel: 'a‮b' })] }));

      const line = await screen.findByTestId('audit-row-7');
      expect(line).toHaveTextContent('<img src=x onerror=alert(1)>');
      expect(line.querySelector('img')).toBeNull();
      expect(line).toHaveTextContent('a<U+202E>b');
    });
  });

  describe('day separators', () => {
    const daysOfTheTable = () => screen.getAllByRole('rowheader').map((heading) => heading.textContent?.trim());

    it('heads each UTC day once: Today, Yesterday, then the date', async () => {
      await renderAudit(() => Promise.resolve({ items: [
        row({ id: 4, at: '2026-11-01T14:10:03.000Z' }),
        row({ id: 3, at: '2026-11-01T00:00:00.000Z' }),
        row({ id: 2, at: '2026-10-31T23:59:59.000Z' }),
        row({ id: 1, at: '2026-10-28T09:00:00.000Z' }),
      ] }));
      await screen.findByTestId('audit-row-4');

      expect(daysOfTheTable()).toEqual(['Today', 'Yesterday', '2026-10-28']);
    });

    it('does not head a day again when the next page continues it', async () => {
      await renderAudit((query) => Promise.resolve(query.cursor ? { items: [row({ id: 3 })] } : { items: [row({ id: 5 })], nextCursor: '5' }));

      await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));
      await screen.findByTestId('audit-row-3');

      expect(daysOfTheTable()).toEqual(['Today']);
    });
  });

  describe('day groups', () => {
    const rowsByDayGroup = () => screen.getAllByRole('rowheader').map((heading) => [
      heading.textContent?.trim(),
      within(heading.closest('tbody')!).getAllByTestId(/^audit-row-/).map((line) => line.dataset['testid']),
    ]);

    it('keeps the rows of each day in their own row group, across midnight and pagination', async () => {
      await renderAudit((query) => Promise.resolve(query.cursor
        ? { items: [row({ id: 2, at: '2026-10-31T08:00:00.000Z' }), row({ id: 1, at: '2026-10-28T09:00:00.000Z' })] }
        : { items: [row({ id: 4, at: '2026-11-01T00:00:00.000Z' }), row({ id: 3, at: '2026-10-31T23:59:59.000Z' })], nextCursor: '3' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));
      await screen.findByTestId('audit-row-1');

      expect(rowsByDayGroup()).toEqual([
        ['Today', ['audit-row-4']],
        ['Yesterday', ['audit-row-3', 'audit-row-2']],
        ['2026-10-28', ['audit-row-1']],
      ]);
    });

    it('renames Today and Yesterday once midnight UTC passes, without reading the log again', async () => {
      vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
      const api = await renderAudit(() => Promise.resolve({ items: [row({ id: 2, at: '2026-11-01T14:10:00.000Z' }), row({ id: 1, at: '2026-10-31T10:00:00.000Z' })] }));
      await screen.findByTestId('audit-row-2');

      await vi.advanceTimersByTimeAsync(9 * 3_600_000 + 60_000);

      expect(rowsByDayGroup()).toEqual([['Yesterday', ['audit-row-2']], ['2026-10-31', ['audit-row-1']]]);
      expect(api.listActivity).toHaveBeenCalledTimes(1);
    });
  });

  describe('filters', () => {
    it.each([
      ['Actor', 'human', { actor: 'human' }],
      ['Outcome', 'denied', { outcome: 'denied' }],
    ])('narrows the log by %s', async (label, choice, expected) => {
      const api = await renderAudit(() => Promise.resolve({ items: [] }));
      await screen.findByTestId('audit-empty');

      await userEvent.selectOptions(screen.getByRole('combobox', { name: label }), choice);

      expect(lastQuery(api)).toMatchObject(expected);
    });

    it('narrows the log by action once the user commits the text', async () => {
      const api = await renderAudit(() => Promise.resolve({ items: [] }));
      await screen.findByTestId('audit-empty');

      await userEvent.type(screen.getByRole('textbox', { name: 'Action' }), ' gate.approve {Enter}');

      expect(lastQuery(api)).toMatchObject({ action: 'gate.approve' });
    });

    it('widens the period to all time by sending no lower bound', async () => {
      const api = await renderAudit(() => Promise.resolve({ items: [] }));
      await screen.findByTestId('audit-empty');

      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Period' }), 'allTime');

      expect(lastQuery(api).since).toBeUndefined();
    });

    it('moves the lower bound back to seven days', async () => {
      const api = await renderAudit(() => Promise.resolve({ items: [] }));
      await screen.findByTestId('audit-empty');

      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Period' }), 'last7Days');

      expect(lastQuery(api).since).toBe('2026-10-25T15:00:00.000Z');
    });

    it.each([
      ['session', 'session'],
      ['gate', 'approval'],
      ['playbook run', 'playbook_run'],
    ])('narrows the log to the %s entities', async (label, kind) => {
      const api = await renderAudit(() => Promise.resolve({ items: [] }));
      await screen.findByTestId('audit-empty');

      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Entity' }), label);

      expect(lastQuery(api)).toMatchObject({ entity: kind });
    });

    it('starts again from the newest rows when a filter changes', async () => {
      const api = await renderAudit((query) => Promise.resolve(query.cursor ? { items: [row({ id: 3 })] } : { items: [row({ id: 5 })], nextCursor: '5' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));
      expect(await screen.findByTestId('audit-row-3')).toBeInTheDocument();

      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Actor' }), 'system');

      expect(lastQuery(api).cursor).toBeUndefined();
      expect(await screen.findByTestId('audit-row-5')).toBeInTheDocument();
      expect(screen.queryByTestId('audit-row-3')).toBeNull();
    });

    it('ignores the answer of a request that a newer filter replaced', async () => {
      const answers: Array<(page: ActivityPage) => void> = [];
      await renderAudit(() => new Promise((resolve) => answers.push(resolve)));

      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Actor' }), 'human');
      answers[1]!({ items: [row({ id: 2 })] });
      answers[0]!({ items: [row({ id: 1 })] });

      expect(await screen.findByTestId('audit-row-2')).toBeInTheDocument();
      expect(screen.queryByTestId('audit-row-1')).toBeNull();
    });
  });

  describe('pagination', () => {
    it('appends the next page, read with the cursor of the first', async () => {
      const api = await renderAudit((query) => Promise.resolve(query.cursor ? { items: [row({ id: 3 })] } : { items: [row({ id: 5 })], nextCursor: '5' }));

      await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));

      expect(await screen.findByTestId('audit-row-3')).toBeInTheDocument();
      expect(screen.getByTestId('audit-row-5')).toBeInTheDocument();
      expect(lastQuery(api).cursor).toBe('5');
    });

    it('moves the keyboard focus to the last row shown when the last page brings none', async () => {
      await renderAudit((query) => Promise.resolve(query.cursor
        ? { items: [] }
        : { items: [row({ id: 5, action: 'create_note' }), row({ id: 4, action: 'delete_note' })], nextCursor: '4' }));

      await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));

      await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Details of delete_note' })).toHaveFocus());
    });

    it('offers no Load more on the last page', async () => {
      await renderAudit(() => Promise.resolve({ items: [row()] }));
      await screen.findByTestId('audit-row-7');

      expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    });

    it('keeps Load more busy and ignores a second activation while the next page is being read', async () => {
      const api = await renderAudit((query) => (query.cursor ? new Promise(() => undefined) : Promise.resolve({ items: [row({ id: 5 })], nextCursor: '5' })));
      const loadMore = await screen.findByRole('button', { name: 'Load more' });

      await userEvent.click(loadMore);
      await vi.waitFor(() => expect(loadMore).toHaveAttribute('aria-disabled', 'true'));
      await userEvent.click(loadMore);

      expect(api.listActivity.mock.calls.filter(([query]) => query.cursor === '5')).toHaveLength(1);
    });

    it('keeps the rows shown and offers a retry when the next page fails', async () => {
      let attempts = 0;
      await renderAudit((query) => {
        if (!query.cursor) return Promise.resolve({ items: [row({ id: 5 })], nextCursor: '5' });
        return ++attempts === 1 ? Promise.reject(new Error('boom')) : Promise.resolve({ items: [row({ id: 3 })] });
      });
      await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));

      expect(await screen.findByTestId('audit-more-error')).toBeInTheDocument();
      expect(screen.getByTestId('audit-row-5')).toBeInTheDocument();

      await userEvent.click(within(screen.getByTestId('audit-more-error')).getByRole('button', { name: 'Retry' }));

      expect(await screen.findByTestId('audit-row-3')).toBeInTheDocument();
    });
  });

  describe('states', () => {
    it('tells the user nothing matches and offers to reset the filters once one is set', async () => {
      const api = await renderAudit(() => Promise.resolve({ items: [] }));
      await screen.findByTestId('audit-empty');
      expect(screen.queryByRole('button', { name: 'Reset filters' })).toBeNull();

      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Actor' }), 'human');
      await userEvent.click(await screen.findByRole('button', { name: 'Reset filters' }));

      expect(lastQuery(api)).toEqual({ since: '2026-10-31T15:00:00.000Z', limit: 50 });
      expect(screen.getByTestId('audit-empty')).toHaveTextContent('No actions match');
    });

    it('tells the user the log is unavailable and reads again on Retry', async () => {
      let attempts = 0;
      const api = await renderAudit(() => (++attempts === 1 ? Promise.reject(new Error('boom')) : Promise.resolve({ items: [row()] })));
      expect(await screen.findByTestId('audit-error')).toHaveTextContent('Audit log unavailable');

      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

      expect(await screen.findByTestId('audit-row-7')).toBeInTheDocument();
      expect(api.listActivity).toHaveBeenCalledTimes(2);
    });
  });

  describe('session and lineage scope', () => {
    const none = () => Promise.resolve({ items: [] });

    it('offers each session, and a manager also with its lineage', async () => {
      await renderAudit(none);
      await screen.findByTestId('audit-empty');

      const offered = within(screen.getByRole('combobox', { name: 'Session' })).getAllByRole('option').map((option) => option.textContent?.trim());

      expect(offered).toEqual(['All sessions', '🦉 Argus', '🦉 Argus and its lineage', '⛏️ Gimli']);
    });

    it.each([
      ['⛏️ Gimli', { session: 'gimli-id' }],
      ['🦉 Argus and its lineage', { manager: 'argus-id' }],
    ])('narrows the log to %s', async (label, expected) => {
      const api = await renderAudit(none);
      await screen.findByTestId('audit-empty');

      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Session' }), label);

      expect(lastQuery(api)).toEqual({ since: '2026-10-31T15:00:00.000Z', limit: 50, ...expected });
    });
  });

  describe('scope banner', () => {
    const scopeTo = (label: string) => userEvent.selectOptions(screen.getByRole('combobox', { name: 'Session' }), label);

    it('shows no banner while the log is not scoped', async () => {
      await renderAudit(() => Promise.resolve({ items: [row()] }));
      await screen.findByTestId('audit-row-7');

      expect(screen.queryByTestId('audit-scope')).toBeNull();
    });

    it.each([
      ['one action', { items: [row()] }, '1 action'],
      ['several actions', { items: [row({ id: 1 }), row({ id: 2 })] }, '2 actions'],
      ['more pages to read', { items: [row({ id: 1 }), row({ id: 2 })], nextCursor: '1' }, '2+ actions'],
    ])('names the scope and counts %s', async (_label, page, count) => {
      await renderAudit(() => Promise.resolve(page));
      await screen.findByRole('button', { name: 'Export CSV' });

      await scopeTo('🦉 Argus and its lineage');

      const banner = await screen.findByTestId('audit-scope');
      expect(within(banner).getByText('Scoped to')).toBeInTheDocument();
      expect(within(banner).getByText('🦉 Argus and its lineage')).toBeInTheDocument();
      expect(banner).toHaveTextContent(`· ${count}`);
    });

    it('shows the rows and count of the last scope picked when an older scope answers last', async () => {
      const answerOf = new Map<string, (page: ActivityPage) => void>();
      await renderAudit((query) => new Promise((resolve) => answerOf.set(query.session ?? query.manager ?? 'all', resolve)));
      await scopeTo('🦉 Argus');
      await scopeTo('⛏️ Gimli');

      answerOf.get('gimli-id')!({ items: [row({ id: 3 })] });
      answerOf.get('argus-id')!({ items: [row({ id: 1 }), row({ id: 2 })] });

      expect(await screen.findByTestId('audit-row-3')).toBeInTheDocument();
      expect(screen.queryByTestId('audit-row-1')).toBeNull();
      expect(screen.getByTestId('audit-scope')).toHaveTextContent('· 1 action');
    });

    it('reads the whole log again on Clear scope, keeping the other filters', async () => {
      const api = await renderAudit(() => Promise.resolve({ items: [] }));
      await screen.findByTestId('audit-empty');
      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Actor' }), 'agent');
      await scopeTo('⛏️ Gimli');

      await userEvent.click(screen.getByRole('button', { name: 'Clear scope' }));

      expect(lastQuery(api)).toEqual({ since: '2026-10-31T15:00:00.000Z', limit: 50, actor: 'agent' });
      expect(screen.queryByTestId('audit-scope')).toBeNull();
      expect(screen.getByRole('combobox', { name: 'Session' })).toHaveDisplayValue('All sessions');
    });

    it('hands the focus to the Session filter once Clear scope is pressed from the keyboard', async () => {
      await renderAudit(() => Promise.resolve({ items: [] }));
      await screen.findByTestId('audit-empty');
      await scopeTo('⛏️ Gimli');
      screen.getByRole('button', { name: 'Clear scope' }).focus();

      await userEvent.keyboard('{Enter}');

      expect(screen.getByRole('combobox', { name: 'Session' })).toHaveFocus();
    });
  });

  describe('long values', () => {
    it('keeps an unbroken 500-character entity label, actor and action whole in the row', async () => {
      const [entityLabel, actorLabel, action] = ['e'.repeat(500), 'a'.repeat(500), 'c'.repeat(500)];
      await renderAudit(() => Promise.resolve({ items: [row({ entityKind: 'note', entityLabel, actorLabel, action })] }));

      const line = await screen.findByTestId('audit-row-7');

      for (const shown of [entityLabel, actorLabel, action]) {
        expect(within(line).getByText(shown)).toBeVisible();
      }
    });
  });

  describe('session link', () => {
    it('links a row to the session that acted when the row carries its id', async () => {
      await renderAudit(() => Promise.resolve({ items: [row({ sessionId: '3f2a9c1e-0000-4000-8000-000000000001' })] }));

      const link = await screen.findByRole('link', { name: 'Open session of create_note' });

      expect(link).toHaveAttribute('href', '/session/3f2a9c1e-0000-4000-8000-000000000001');
    });

    it('offers no link on a row without a session', async () => {
      await renderAudit(() => Promise.resolve({ items: [row()] }));
      await screen.findByTestId('audit-row-7');

      expect(screen.queryByRole('link')).toBeNull();
    });

    it('does not turn a redaction mark into a link', async () => {
      await renderAudit(() => Promise.resolve({ items: [row({ sessionId: '[text len=12]' })] }));
      await screen.findByTestId('audit-row-7');

      expect(screen.queryByRole('link')).toBeNull();
    });

    it.each([
      ['a word', 'not-a-uuid'],
      ['an id of 64 characters without dashes', 'a'.repeat(64)],
    ])('does not turn %s into a link, and still shows it in the detail', async (_label, sessionId) => {
      await renderAudit(() => Promise.resolve({ items: [row({ sessionId })] }));
      await userEvent.click(await screen.findByRole('button', { name: 'Details of create_note' }));

      expect(screen.queryByRole('link')).toBeNull();
      expect(screen.getByTestId('audit-detail-7')).toHaveTextContent(sessionId);
    });

    it('links an upper-case UUID', async () => {
      const sessionId = '3F2A9C1E-0000-4000-8000-00000000000A';
      await renderAudit(() => Promise.resolve({ items: [row({ sessionId })] }));

      const link = await screen.findByRole('link', { name: 'Open session of create_note' });

      expect(link).toHaveAttribute('href', `/session/${sessionId}`);
    });
  });

  describe('export', () => {
    const twoPages: ListActivity = (query) => Promise.resolve(query.cursor ? { items: [row({ id: 3 })] } : { items: [row({ id: 5 })], nextCursor: '5' });

    it('saves every page of the current filter as a JSON file', async () => {
      const api = await renderAudit(twoPages);
      await screen.findByTestId('audit-row-5');
      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Actor' }), 'human');
      await screen.findByTestId('audit-row-5');

      await userEvent.click(screen.getByRole('button', { name: 'Export JSON' }));

      await vi.waitFor(() => expect(downloads).toHaveLength(1));
      expect(downloads[0]!.filename).toBe('openfleet-audit-2026-11-01.json');
      expect(downloads[0]!.mimeType).toBe('application/json');
      expect(JSON.parse(downloads[0]!.content).map((exported: ActivityRow) => exported.id)).toEqual([5, 3]);
      const exportQueries = api.listActivity.mock.calls.slice(-2).map(([query]) => query);
      expect(exportQueries.map((query) => query.actor)).toEqual(['human', 'human']);
      expect(exportQueries[1]!.cursor).toBe('5');
    });

    it('saves the current filter as a CSV file', async () => {
      await renderAudit(twoPages);
      await screen.findByTestId('audit-row-5');

      await userEvent.click(screen.getByRole('button', { name: 'Export CSV' }));

      await vi.waitFor(() => expect(downloads).toHaveLength(1));
      expect(downloads[0]!.filename).toBe('openfleet-audit-2026-11-01.csv');
      expect(downloads[0]!.mimeType).toBe('text/csv');
      expect(downloads[0]!.content.split('\r\n')).toHaveLength(3);
    });

    it('saves nothing and says so when a page cannot be read', async () => {
      let isExporting = false;
      await renderAudit((query) => (isExporting && query.cursor ? Promise.reject(new Error('boom')) : twoPages(query)));
      await screen.findByTestId('audit-row-5');
      isExporting = true;

      await userEvent.click(screen.getByRole('button', { name: 'Export CSV' }));

      expect(await screen.findByTestId('audit-export-error')).toHaveTextContent('Export failed');
      expect(downloads).toHaveLength(0);
    });

    it('keeps the failed export of a previous scope away from the new one', async () => {
      let failExport: (error: Error) => void = () => undefined;
      await renderAudit((query) => (query.cursor ? new Promise((_resolve, reject) => (failExport = reject)) : twoPages(query)));
      await screen.findByTestId('audit-row-5');
      await userEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Session' }), '⛏️ Gimli');

      failExport(new Error('boom'));

      await vi.waitFor(() => expectActionable(screen.getByRole('button', { name: 'Export CSV' })));
      expect(screen.queryByTestId('audit-export-error')).toBeNull();
    });

    it.each(['Export CSV', 'Export JSON'])('keeps %s busy and ignores a second activation while the export is being read', async (name) => {
      let isExporting = false;
      const api = await renderAudit((query) => (isExporting ? new Promise(() => undefined) : twoPages(query)));
      await screen.findByTestId('audit-row-5');
      const exportButton = screen.getByRole('button', { name });
      const callsBeforeExport = api.listActivity.mock.calls.length;
      isExporting = true;

      await userEvent.click(exportButton);
      await vi.waitFor(() => expect(exportButton).toHaveAttribute('aria-disabled', 'true'));
      await userEvent.click(exportButton);

      expect(api.listActivity).toHaveBeenCalledTimes(callsBeforeExport + 1);
    });

    it('offers no export while there is nothing to export', async () => {
      await renderAudit(() => Promise.resolve({ items: [] }));
      await screen.findByTestId('audit-empty');

      expect(screen.queryByRole('button', { name: 'Export CSV' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Export JSON' })).toBeNull();
    });
  });

  describe('detail', () => {
    const detailed = row({
      sessionId: '3f2a9c1e-0000-4000-8000-000000000001',
      managerId: '9b1d4e2f-0000-4000-8000-000000000002',
      entityKind: 'note',
      entityId: 'n-12',
      durationMs: 42,
      detail: 'ValidationError',
      argsExcerpt: 'title=[text len=9] pinned=true',
      resultExcerpt: '[result len=31]',
    });

    it('opens the full record of a row on demand and closes it again', async () => {
      await renderAudit(() => Promise.resolve({ items: [detailed] }));
      const toggle = await screen.findByRole('button', { name: 'Details of create_note' });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTestId('audit-detail-7')).toBeNull();

      await userEvent.click(toggle);

      const detail = screen.getByTestId('audit-detail-7');
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      for (const shown of ['3f2a9c1e-0000-4000-8000-000000000001', '9b1d4e2f-0000-4000-8000-000000000002', 'n-12', 'mcp', '42 ms', 'ValidationError', 'title=[text len=9] pinned=true', '[result len=31]']) {
        expect(detail).toHaveTextContent(shown);
      }

      await userEvent.click(toggle);

      expect(screen.queryByTestId('audit-detail-7')).toBeNull();
    });

    it('closes on Escape from the Details button and hands the focus back to it', async () => {
      await renderAudit(() => Promise.resolve({ items: [detailed] }));
      const toggle = await screen.findByRole('button', { name: 'Details of create_note' });
      await userEvent.click(toggle);

      await userEvent.keyboard('{Escape}');

      expect(screen.queryByTestId('audit-detail-7')).toBeNull();
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(toggle).toHaveFocus();
    });

    it('closes on Escape from the session link of the row and hands the focus to its Details button', async () => {
      await renderAudit(() => Promise.resolve({ items: [detailed] }));
      const toggle = await screen.findByRole('button', { name: 'Details of create_note' });
      await userEvent.click(toggle);
      screen.getByRole('link', { name: 'Open session of create_note' }).focus();

      await userEvent.keyboard('{Escape}');

      expect(screen.queryByTestId('audit-detail-7')).toBeNull();
      expect(toggle).toHaveFocus();
    });

    it('closes on Escape from inside the detail and hands the focus to its Details button', async () => {
      await renderAudit(() => Promise.resolve({ items: [detailed] }));
      const toggle = await screen.findByRole('button', { name: 'Details of create_note' });
      await userEvent.click(toggle);
      await userEvent.click(within(screen.getByTestId('audit-detail-7')).getByText('ValidationError'));

      await userEvent.keyboard('{Escape}');

      expect(screen.queryByTestId('audit-detail-7')).toBeNull();
      expect(toggle).toHaveFocus();
    });

    it('opens and closes with Enter and Space on the Details button', async () => {
      await renderAudit(() => Promise.resolve({ items: [detailed] }));
      const toggle = await screen.findByRole('button', { name: 'Details of create_note' });
      toggle.focus();

      await userEvent.keyboard('{Enter}');
      expect(screen.getByTestId('audit-detail-7')).toBeInTheDocument();

      await userEvent.keyboard(' ');
      expect(screen.queryByTestId('audit-detail-7')).toBeNull();
    });

    it('keeps the focus where it is when Escape is pressed with nothing open', async () => {
      await renderAudit(() => Promise.resolve({ items: [detailed] }));
      const toggle = await screen.findByRole('button', { name: 'Details of create_note' });
      toggle.focus();

      await userEvent.keyboard('{Escape}');

      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(toggle).toHaveFocus();
    });

    it('leaves out the fields a row does not carry', async () => {
      await renderAudit(() => Promise.resolve({ items: [row()] }));

      await userEvent.click(await screen.findByRole('button', { name: 'Details of create_note' }));

      const detail = screen.getByTestId('audit-detail-7');
      expect(detail).not.toHaveTextContent('Duration');
      expect(detail).not.toHaveTextContent('Arguments');
    });
  });
});
