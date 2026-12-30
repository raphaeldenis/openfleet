import { screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ERROR_LINE_PAINT, errorLinePaintOf } from '../design/painted-colours.spec-support';
import { FIRST, choose, openEditor, renderTriggers, trigger } from './triggers-spec-support';

describe('Trigger editor: colours of the error sentences', () => {
  it('states the problem of the draft in an error line', async () => {
    await renderTriggers();
    await choose(FIRST);
    await openEditor();

    await userEvent.type(screen.getByLabelText('Cooldown (seconds)'), 'x');

    expect(errorLinePaintOf(screen.getByTestId('editor-problem'))).toEqual(ERROR_LINE_PAINT);
  });

  it('says the managers are unavailable in an error line', async () => {
    await renderTriggers({ api: { listSessions: vi.fn(() => Promise.reject(new Error('down'))) } });
    await choose(FIRST);

    await openEditor();

    expect(errorLinePaintOf(await screen.findByTestId('owner-unavailable'))).toEqual(ERROR_LINE_PAINT);
  });

  it('says the playbooks are unavailable in an error line', async () => {
    await renderTriggers({
      triggers: [trigger({ run: { kind: 'run_playbook', playbookId: 'pb1' } as never })],
      api: { listPlaybooks: vi.fn(() => Promise.reject(new Error('down'))) },
    });
    await choose(FIRST);

    await openEditor();

    expect(errorLinePaintOf(await screen.findByTestId('playbooks-unavailable'))).toEqual(ERROR_LINE_PAINT);
  });
});
