import { screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../core/fleet-api.service';
import { FIRST, choose, managerOf, openEditor, renderTriggers, save, trigger } from './triggers-spec-support';

const promptManagerTrigger = (managerId?: string) => trigger({ run: { kind: 'prompt_manager', ...(managerId !== undefined && { managerId }), prompt: 'Réveille-toi.' } });
const managerPicker = () => screen.getByRole('combobox', { name: 'Manager cible (facultatif)' });
const lastRunSent = (api: { updateTrigger: ReturnType<typeof vi.fn> }) => (api.updateTrigger.mock.calls.at(-1)![0] as { changes: { run?: unknown } }).changes.run;

describe('Trigger editor: choosing the manager a prompt goes to', () => {
  const sessions = [managerOf('m1', 'Capitaine'), managerOf('m2', 'Éclaireur'), managerOf('m3', 'Autre projet', 'p2')];

  it('lists the managers of the project by name and none of another project', async () => {
    await renderTriggers({ triggers: [promptManagerTrigger()], sessions });
    await choose(FIRST);
    await openEditor();

    const picker = await screen.findByRole('combobox', { name: 'Manager cible (facultatif)' });

    expect(within(picker).getByRole('option', { name: 'Capitaine' })).toBeInTheDocument();
    expect(within(picker).getByRole('option', { name: 'Éclaireur' })).toBeInTheDocument();
    expect(within(picker).queryByRole('option', { name: 'Autre projet' })).toBeNull();
  });

  it('sends the id of the manager chosen by name', async () => {
    const { api } = await renderTriggers({ triggers: [promptManagerTrigger()], sessions });
    await choose(FIRST);
    await openEditor();
    await screen.findByRole('combobox', { name: 'Manager cible (facultatif)' });

    await userEvent.selectOptions(managerPicker(), 'Éclaireur');
    await save();

    expect(lastRunSent(api)).toEqual({ kind: 'prompt_manager', managerId: 'm2', prompt: 'Réveille-toi.' });
  });

  it('shows the stored manager as chosen and sends no manager when "none" is chosen back', async () => {
    const { api } = await renderTriggers({ triggers: [promptManagerTrigger('m1')], sessions });
    await choose(FIRST);
    await openEditor();
    await screen.findByRole('combobox', { name: 'Manager cible (facultatif)' });
    expect(managerPicker()).toHaveValue('m1');

    await userEvent.selectOptions(managerPicker(), '');
    await save();

    expect(lastRunSent(api)).toEqual({ kind: 'prompt_manager', prompt: 'Réveille-toi.' });
  });

  it('keeps a stored manager the project does not list, named as unknown', async () => {
    await renderTriggers({ triggers: [promptManagerTrigger('ghost-9')], sessions });
    await choose(FIRST);
    await openEditor();

    await screen.findByRole('combobox', { name: 'Manager cible (facultatif)' });

    expect(managerPicker()).toHaveValue('ghost-9');
    expect(screen.getByRole('option', { name: /ghost-9 — introuvable/ })).toBeInTheDocument();
  });

  it('falls back to typing the id when the project has no manager', async () => {
    await renderTriggers({ triggers: [promptManagerTrigger()], sessions: [] });
    await choose(FIRST);
    await openEditor();

    expect(await screen.findByRole('textbox', { name: 'Identifiant du manager (facultatif)' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Manager cible (facultatif)' })).toBeNull();
  });

  it('falls back to typing the id when the managers cannot be listed, and still saves what is typed', async () => {
    const listSessions = vi.fn(() => Promise.reject(new ApiError(500, 'boom')));
    const { api } = await renderTriggers({ triggers: [promptManagerTrigger()], api: { listSessions } });
    await choose(FIRST);
    await openEditor();

    await userEvent.type(await screen.findByRole('textbox', { name: 'Identifiant du manager (facultatif)' }), 'm7');
    await save();

    expect(lastRunSent(api)).toEqual({ kind: 'prompt_manager', managerId: 'm7', prompt: 'Réveille-toi.' });
  });
});
