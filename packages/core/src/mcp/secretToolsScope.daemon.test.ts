import { randomUUID } from 'node:crypto';
import type { SecretScope } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OTHER_PROJECT_ID, OWN_PROJECT_ID, startGovernanceFixture, type GovernanceFixture } from '../governance/governanceQueue.testkit.js';
import { createInMemorySecretStore, type InMemorySecretStore } from '../secrets/inMemorySecretStore.js';

type Client = Awaited<ReturnType<GovernanceFixture['connect']>>;

const SECRET_NAME = 'JIRA_TOKEN';

let fixture: GovernanceFixture;
let store: InMemorySecretStore;
let lead: Client;
beforeEach(async () => {
  store = createInMemorySecretStore();
  fixture = await startGovernanceFixture({ secrets: { store } });
  lead = await fixture.connect(fixture.lead.id);
});
afterEach(async () => { await fixture.close(); });

const scopeOf = (playbookId: string): SecretScope => ({ kind: 'playbook', id: playbookId });

async function playbookWithStoredSecret(projectId: string) {
  const cells = [{ id: 'build', kind: 'script', program: 'scripts/verify.sh', env: { TOKEN: `{{secret:${SECRET_NAME}}}` } }];
  const response = await fixture.api('/api/playbooks', { method: 'POST', body: JSON.stringify({ projectId, name: 'Deploy', cells }) });
  const playbook = await response.json() as { id: string; contentRev: number };
  const value = `invented-${randomUUID()}`;
  await store.set(scopeOf(playbook.id), SECRET_NAME, value);
  fixture.db.prepare("UPDATE secret_refs SET status = 'stored', set_at = 'now', set_by = 'human' WHERE scope_kind = 'playbook' AND scope_id = ?").run(playbook.id);
  return { ...playbook, value };
}

const lock = ({ id, contentRev }: { id: string; contentRev: number }) =>
  fixture.api(`/api/playbooks/${id}`, { method: 'PUT', body: JSON.stringify({ expectedRev: contentRev, agentLocked: true }) });

async function call(name: string, args: Record<string, unknown>) {
  const result = await lead.callTool({ name, arguments: args });
  return (result.content as { text: string }[])[0]!.text;
}
const listStatuses = (playbookId: string) => call('list_playbook_secret_statuses', { playbook_id: playbookId });
const clearSecret = (playbookId: string) => call('clear_playbook_secret', { playbook_id: playbookId, name: SECRET_NAME });

const keptOf = (playbookId: string) => ({
  value: store.valueOf(scopeOf(playbookId), SECRET_NAME),
  status: (fixture.db.prepare("SELECT status FROM secret_refs WHERE scope_kind = 'playbook' AND scope_id = ?").get(playbookId) as { status: string }).status,
});

describe('the secret tools on a playbook of another project', () => {
  it('do not list its secrets', async () => {
    const foreign = await playbookWithStoredSecret(OTHER_PROJECT_ID);

    expect(await listStatuses(foreign.id)).toMatch(/^error playbook_not_found:/);
  });

  it('do not clear its secret, and keep the value', async () => {
    const foreign = await playbookWithStoredSecret(OTHER_PROJECT_ID);

    expect(await clearSecret(foreign.id)).toMatch(/^error playbook_not_found:/);
    expect(keptOf(foreign.id)).toEqual({ value: foreign.value, status: 'stored' });
  });
});

describe('the secret tools on a locked playbook of the caller project', () => {
  it('refuse the clear with playbook_locked, and keep the value', async () => {
    const own = await playbookWithStoredSecret(OWN_PROJECT_ID);
    expect((await lock(own)).status).toBe(200);

    expect(await clearSecret(own.id)).toMatch(/^error playbook_locked:/);
    expect(keptOf(own.id)).toEqual({ value: own.value, status: 'stored' });
  });

  it('still list its secrets, as the other playbook reads do', async () => {
    const own = await playbookWithStoredSecret(OWN_PROJECT_ID);
    await lock(own);

    expect(JSON.parse(await listStatuses(own.id)).statuses).toEqual([{ name: SECRET_NAME, status: 'stored' }]);
  });
});

describe('the secret tools on an unlocked playbook of the caller project', () => {
  it('list and clear its secret', async () => {
    const own = await playbookWithStoredSecret(OWN_PROJECT_ID);

    const before = JSON.parse(await listStatuses(own.id));
    const cleared = JSON.parse(await clearSecret(own.id));

    expect(before).toEqual({ playbook_id: own.id, statuses: [{ name: SECRET_NAME, status: 'stored' }] });
    expect(cleared).toEqual({ playbook_id: own.id, name: SECRET_NAME, status: 'missing' });
    expect(keptOf(own.id)).toEqual({ value: undefined, status: 'missing' });
  });
});
