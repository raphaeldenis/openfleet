import { render, screen } from '@testing-library/angular/zoneless';
import { provideRouter } from '@angular/router';
import { ARBITER_ROLE, type Session } from '@openfleet/shared';
import { describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { EmbeddedSessionSeed } from '../sessions/new-session-form.component';
import { FirstSessionStepComponent } from './first-session-step.component';

const PROJECT_ID = 'p1';
const sessionNamed = (name: string, patch: Partial<Session> = {}) => ({ id: name, name, projectId: PROJECT_ID, state: 'idle', ...patch }) as Session;

async function proposedName({ listSessions, seed = new EmbeddedSessionSeed() }: { listSessions: () => Promise<Session[]>; seed?: EmbeddedSessionSeed }) {
  seed.projectId.set(PROJECT_ID);
  const api = { listSessions: vi.fn(listSessions), listProjects: vi.fn(() => Promise.resolve({ items: [], total: 0, limit: 200, offset: 0 })) };
  await render(FirstSessionStepComponent, { providers: [provideRouter([]), { provide: FleetApiService, useValue: api }, { provide: EmbeddedSessionSeed, useValue: seed }] });
  return screen.findByTestId('new-session-name');
}

describe('FirstSessionStepComponent', () => {
  it.each([
    ['no session is open', [], 'First session'],
    ['an open session holds it, whatever its case and edge blanks', [sessionNamed('  FIRST Session ')], 'First session 2'],
    ['the first two are held', [sessionNamed('First session'), sessionNamed('first session 2')], 'First session 3'],
    ['only a closed session holds it', [sessionNamed('First session', { state: 'closed' })], 'First session'],
    ['only a session of another project holds it', [sessionNamed('First session', { projectId: 'p2' })], 'First session'],
    ['only the arbiter holds it', [sessionNamed('First session', { role: ARBITER_ROLE })], 'First session'],
  ])('user is offered a free session name when %s', async (_, sessions, expectedName) => {
    const nameField = await proposedName({ listSessions: () => Promise.resolve(sessions) });

    await vi.waitFor(() => expect(nameField).toHaveValue(expectedName));
  });

  it('user is offered "First session" when the sessions cannot be listed', async () => {
    const nameField = await proposedName({ listSessions: () => Promise.reject(new TypeError('Failed to fetch')) });

    await vi.waitFor(() => expect(nameField).toHaveValue('First session'));
  });

  it.each([['null', null], ['an object', { error: 'unexpected' }]])('user is offered "First session" when the daemon answers %s instead of a list', async (_, answer) => {
    const nameField = await proposedName({ listSessions: () => Promise.resolve(answer as unknown as Session[]) });

    await vi.waitFor(() => expect(nameField).toHaveValue('First session'));
  });

  it('user coming back after the session is created finds its name, not the next free one', async () => {
    const seed = new EmbeddedSessionSeed();
    seed.name.set('First session');
    seed.createdSession.set({ formFingerprint: 'created' } as ReturnType<EmbeddedSessionSeed['createdSession']>);

    const nameField = await proposedName({ listSessions: () => Promise.resolve([sessionNamed('First session')]), seed });

    await vi.waitFor(() => expect(nameField).toHaveValue('First session'));
  });
});
