import { render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import { of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { EmbeddedSessionSeed, NewSessionFormComponent } from './new-session-form.component';

const promptField = () => screen.queryByRole('textbox', { name: /seeded prompt/i });

async function renderForm({ embeddedSeed }: { embeddedSeed?: EmbeddedSessionSeed } = {}) {
  const api = {
    listProjects: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 }),
    createSession: vi.fn().mockResolvedValue({ id: 's-new' }),
    createManagerSession: vi.fn().mockResolvedValue({ id: 'm-new' }),
  };
  const { fixture } = await render(NewSessionFormComponent, {
    providers: [
      provideRouter([]),
      { provide: FleetApiService, useValue: api },
      { provide: ActivatedRoute, useValue: { queryParamMap: of(convertToParamMap({})) } },
      ...(embeddedSeed ? [{ provide: EmbeddedSessionSeed, useValue: embeddedSeed }] : []),
    ],
  });
  vi.spyOn(fixture.debugElement.injector.get(Router), 'navigate').mockResolvedValue(true);
  return { api };
}

async function createNamedSession() {
  await userEvent.type(screen.getByTestId('new-session-directory'), '/tmp/wt');
  await userEvent.type(screen.getByTestId('new-session-name'), 'Gimli');
  await userEvent.click(screen.getByTestId('new-session-submit'));
}

describe('NewSessionFormComponent seeded prompt', () => {
  it('sends the typed prompt, trimmed, with the session', async () => {
    const { api } = await renderForm();

    await userEvent.type(promptField()!, '  Read the README  ');
    await createNamedSession();

    expect(api.createSession).toHaveBeenCalledWith(expect.objectContaining({ seededPrompt: 'Read the README' }));
  });

  it('sends no prompt when the field holds only spaces', async () => {
    const { api } = await renderForm();

    await userEvent.type(promptField()!, '   ');
    await createNamedSession();

    expect(api.createSession.mock.calls[0]![0]).not.toHaveProperty('seededPrompt');
  });

  it('offers no field when a host page seeds the prompt', async () => {
    const seed = new EmbeddedSessionSeed();
    seed.prompt.set('Give me a tour');

    await renderForm({ embeddedSeed: seed });

    expect(promptField()).toBeNull();
  });
});
