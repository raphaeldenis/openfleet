import { screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../core/fleet-api.service';
import { FIRST, choose, managerOf, openEditor, renderTriggers, save, sessionOf, trigger } from './triggers-spec-support';

const closeSessionTrigger = (sessionId = '') => trigger({ run: { kind: 'close_session', sessionId } });
const promptSessionTrigger = (sessionId = '') => trigger({ run: { kind: 'prompt_session', sessionId, prompt: 'Où en es-tu ?' } });
const sessionPicker = () => screen.getByRole('combobox', { name: 'Session cible' });
const lastRunSent = (api: { updateTrigger: ReturnType<typeof vi.fn> }) => (api.updateTrigger.mock.calls.at(-1)![0] as { changes: { run?: unknown } }).changes.run;

describe('Trigger editor: choosing the session a prompt or a close goes to', () => {
  const sessions = [
    managerOf('m1', 'Capitaine'),
    sessionOf({ id: 's1', name: 'Worker A' }),
    sessionOf({ id: 's2', name: 'Worker B' }),
    sessionOf({ id: 's3', name: 'Worker fermé', state: 'closed' }),
    sessionOf({ id: 's4', name: 'Worker autre projet', projectId: 'p2' }),
  ];

  it('lists the open sessions of the project by name, not the closed ones nor those of another project', async () => {
    await renderTriggers({ triggers: [promptSessionTrigger()], sessions });
    await choose(FIRST);
    await openEditor();

    await screen.findByRole('combobox', { name: 'Session cible' });

    expect(screen.getByRole('option', { name: 'Worker A' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Worker B' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Worker fermé' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Worker autre projet' })).toBeNull();
  });

  it.each([
    ['prompt_session', promptSessionTrigger, { kind: 'prompt_session', sessionId: 's2', prompt: 'Où en es-tu ?' }],
    ['close_session', closeSessionTrigger, { kind: 'close_session', sessionId: 's2' }],
  ])('sends the id of the session chosen by name for a %s action', async (_kind, makeTrigger, expectedRun) => {
    const { api } = await renderTriggers({ triggers: [makeTrigger()], sessions });
    await choose(FIRST);
    await openEditor();
    await screen.findByRole('combobox', { name: 'Session cible' });

    await userEvent.selectOptions(sessionPicker(), 'Worker B');
    await save();

    expect(lastRunSent(api)).toEqual(expectedRun);
  });

  it('keeps a stored session the project does not list, named as unknown', async () => {
    await renderTriggers({ triggers: [closeSessionTrigger('gone-5')], sessions });
    await choose(FIRST);
    await openEditor();

    await screen.findByRole('combobox', { name: 'Session cible' });

    expect(sessionPicker()).toHaveValue('gone-5');
    expect(screen.getByRole('option', { name: /gone-5 — introuvable/ })).toBeInTheDocument();
  });

  it('falls back to typing the id when the project has no session', async () => {
    await renderTriggers({ triggers: [closeSessionTrigger()], sessions: [] });
    await choose(FIRST);
    await openEditor();

    expect(await screen.findByRole('textbox', { name: 'Identifiant de la session' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Session cible' })).toBeNull();
  });

  it('falls back to typing the id when the sessions cannot be listed, and still saves what is typed', async () => {
    const listSessions = vi.fn(() => Promise.reject(new ApiError(500, 'boom')));
    const { api } = await renderTriggers({ triggers: [closeSessionTrigger()], api: { listSessions } });
    await choose(FIRST);
    await openEditor();

    await userEvent.type(await screen.findByRole('textbox', { name: 'Identifiant de la session' }), 's9');
    await save();

    expect(lastRunSent(api)).toEqual({ kind: 'close_session', sessionId: 's9' });
  });
});
