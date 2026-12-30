import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { until } from '../integrations/manualTimers.testkit.js';
import { OWN_PROJECT_ID, startGovernanceFixture, type GovernanceFixture } from '../governance/governanceQueue.testkit.js';
import { createTempDirTracker } from '../tempDirTracker.js';

const directories = createTempDirTracker();
let fixture: GovernanceFixture | undefined;
let scriptRoot = '';
let markers = '';
afterEach(async () => { await fixture?.close(); fixture = undefined; directories.removeAll(); });

const writeScript = (name: string, body: string) => {
  const path = join(scriptRoot, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o700);
};
const firstRan = () => existsSync(join(markers, 'first-ran'));
const jsonOf = async <T>(response: Response) => await response.json() as T;

const threeSteps = (thirdArgs: string[]) => [
  { id: 'first', kind: 'script', program: 'first.sh', args: [], env: {} },
  { id: 'second', kind: 'script', program: 'quiet.sh', args: [], env: {} },
  { id: 'third', kind: 'script', program: 'quiet.sh', args: thirdArgs, env: {} },
];

/** A daemon started as usual, holding an approved playbook whose third cell is stored past the checks of a write. */
const bootWithStoredThirdStep = async (thirdArgs: string[]) => {
  scriptRoot = directories.make('start-check-scripts-');
  markers = directories.make('start-check-markers-');
  const f = await startGovernanceFixture({ playbooks: { scriptRoots: [scriptRoot] } });
  fixture = f;
  writeScript('first.sh', `touch "${join(markers, 'first-ran')}"`);
  writeScript('quiet.sh', 'true');
  const { id } = await jsonOf<{ id: string }>(await f.api('/api/playbooks', { method: 'POST', body: JSON.stringify({ projectId: OWN_PROJECT_ID, name: 'P', cells: threeSteps([]) }) }));
  f.db.prepare('UPDATE playbooks SET flow_json = ? WHERE id = ?').run(JSON.stringify({ cells: threeSteps(thirdArgs) }), id);
  const { digest } = await jsonOf<{ digest: string }>(await f.api(`/api/playbooks/${id}/approval`));
  expect((await f.api(`/api/playbooks/${id}/approve`, { method: 'POST', body: JSON.stringify({ digest }) })).status).toBe(200);
  const start = () => f.api(`/api/playbooks/${id}/run`, { method: 'POST', body: JSON.stringify({ inputs: {} }) });
  return { f, start };
};

const runCount = (f: GovernanceFixture) => (f.db.prepare('SELECT COUNT(*) AS n FROM playbook_runs').get() as { n: number }).n;

describe('the whole stored playbook is checked before the first step of a run', () => {
  it('refuses a playbook faulty at step 3 before step 1 runs, naming the cell, the field and the position, and writes no run', async () => {
    const { f, start } = await bootWithStoredThirdStep(['{{inputs.who}']);

    const refused = await start();
    const answer = await jsonOf<{ error: string; message: string }>(refused);

    expect(refused.status).toBe(400);
    expect(answer.error).toBe('unknown_token');
    expect(answer.message).toContain('cell third, field args');
    expect(answer.message).toMatch(/line 1, column 1\b/);
    expect(runCount(f)).toBe(0);
    expect(firstRan()).toBe(false);
  });

  it('runs every step of a stored playbook that breaks no rule', async () => {
    const { f, start } = await bootWithStoredThirdStep(['{{open}}']);

    const started = await start();
    const { id } = await jsonOf<{ id: string }>(started);
    const statusOfRun = () => (f.db.prepare('SELECT status FROM playbook_runs WHERE id = ?').get(id) as { status: string }).status;
    await until(() => statusOfRun() !== 'running');

    expect(statusOfRun()).toBe('succeeded');
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM playbook_run_steps WHERE run_id = ?').get(id)).toEqual({ n: 3 });
    expect(firstRan()).toBe(true);
  });
});
