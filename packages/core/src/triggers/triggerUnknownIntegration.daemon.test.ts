import { afterEach, describe, expect, it } from 'vitest';
import type { HumanProofVerifier } from './humanProofVerifier.js';
import { PROJECT_ID, startTriggerWorld, type TriggerWorld } from './triggerWorld.testkit.js';

let world: TriggerWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

const startWorld = async (options: { humanProof?: HumanProofVerifier } = {}) => {
  world = await startTriggerWorld(options);
  world.db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('other', 'Other', 'now')").run();
  return world;
};

const integrationWhen = (integrationId: string) => ({ source: 'integration_records', integrationId, event: 'new_record' });
const notifyRun = { kind: 'notify', title: 'item', message: 'an item moved' };

interface TriggerView { id: string; title: string; contentRev: number; armedAt: string | null; when: Record<string, unknown> }

const postTrigger = (world: TriggerWorld, integrationId?: string) =>
  world.api('/api/triggers', { method: 'POST', body: JSON.stringify({ projectId: PROJECT_ID, ownerManagerId: null, run: notifyRun, ...(integrationId !== undefined && { when: integrationWhen(integrationId) }) }) });
const putTrigger = (world: TriggerWorld, trigger: TriggerView, changes: Record<string, unknown>) =>
  world.api(`/api/triggers/${trigger.id}`, { method: 'PUT', body: JSON.stringify({ expectedRev: trigger.contentRev, ...changes }) });
const armTrigger = (world: TriggerWorld, trigger: TriggerView) =>
  world.api(`/api/triggers/${trigger.id}/arm`, { method: 'POST', body: JSON.stringify({ approvedRev: trigger.contentRev }), headers: { 'x-human-proof': 'proof' } });

const readTrigger = async (world: TriggerWorld, id: string) => world.json<TriggerView>(await world.api(`/api/triggers/${id}`));
const listTriggers = async (world: TriggerWorld) => world.json<TriggerView[]>(await world.api(`/api/triggers?projectId=${PROJECT_ID}`));

type LoseIntegration = (world: TriggerWorld, integrationId: string) => void;

const deleteIntegration: LoseIntegration = (world, integrationId) => { world.db.prepare('DELETE FROM integration_profiles WHERE id = ?').run(integrationId); };
const moveIntegrationToAnotherProject: LoseIntegration = (world, integrationId) => { world.db.prepare("UPDATE integration_profiles SET project_id = 'other' WHERE id = ?").run(integrationId); };

const LOST_INTEGRATIONS: [string, LoseIntegration][] = [
  ['deleted', deleteIntegration],
  ['moved to another project', moveIntegrationToAnotherProject],
];

/** A trigger recorded while its integration was one of the project, which no longer is. */
const triggerOnALostIntegration = async (world: TriggerWorld, loseIntegration: LoseIntegration = deleteIntegration) => {
  const integration = world.createIntegration();
  const created = await world.json<TriggerView>(await postTrigger(world, integration.id));
  loseIntegration(world, integration.id);
  return created;
};

const errorOf = async (response: Response) => ({ status: response.status, error: ((await response.json()) as { error: string }).error });
const REFUSAL = { status: 404, error: 'integration_not_found' };

const UNKNOWN_IDS: [string, (world: TriggerWorld) => string][] = [
  ['no integration at all', () => 'missing'],
  ['an integration of another project', (world) => world.createIntegration({ projectId: 'other', name: 'Foreign' }).id],
];

describe('creating an integration_records trigger', () => {
  it.each(UNKNOWN_IDS)('is refused when the id designates %s, and writes nothing', async (_, unknownIdIn) => {
    const world = await startWorld();

    const response = await postTrigger(world, unknownIdIn(world));

    expect(await errorOf(response)).toEqual(REFUSAL);
    expect(await listTriggers(world)).toEqual([]);
  });

  it('is accepted for an integration of the project', async () => {
    const world = await startWorld();

    const response = await postTrigger(world, world.createIntegration().id);

    expect(response.status).toBe(201);
  });
});

describe('changing the WHEN of a trigger to integration_records', () => {
  it.each(UNKNOWN_IDS)('is refused over REST when the id designates %s, and leaves the trigger as it was', async (_, unknownIdIn) => {
    const world = await startWorld();
    const trigger = await world.json<TriggerView>(await postTrigger(world));

    const response = await putTrigger(world, trigger, { when: integrationWhen(unknownIdIn(world)) });

    expect(await errorOf(response)).toEqual(REFUSAL);
    expect(await readTrigger(world, trigger.id)).toMatchObject({ contentRev: trigger.contentRev, when: trigger.when });
  });

  it.each(UNKNOWN_IDS)('is refused over MCP when the id designates %s', async (_, unknownIdIn) => {
    const world = await startWorld();
    const session = await world.createSession('Lead', { manager: world.managerSpec });
    const client = await world.connect(session.id);
    const trigger = await world.json<TriggerView>(await postTrigger(world));

    const result = await client.callTool({ name: 'set_trigger_when', arguments: { trigger: trigger.id, kind: 'integration_records', args: { integrationId: unknownIdIn(world), event: 'new_record' } } });

    expect((result.content as { text: string }[])[0]!.text).toMatch(/^error integration_not_found:/);
    expect(await readTrigger(world, trigger.id)).toMatchObject({ contentRev: trigger.contentRev, when: trigger.when });
  });
});

describe('arming an integration_records trigger whose integration is unknown', () => {
  it.each(LOST_INTEGRATIONS)('is refused before the proof of the human is consumed when the integration was %s', async (_, loseIntegration) => {
    const consumedProofs: (string | undefined)[] = [];
    const world = await startWorld({ humanProof: { consume: (proof) => { consumedProofs.push(proof); return true; } } });
    const trigger = await triggerOnALostIntegration(world, loseIntegration);

    const response = await armTrigger(world, trigger);

    expect(await errorOf(response)).toEqual(REFUSAL);
    expect(consumedProofs).toEqual([]);
    expect((await readTrigger(world, trigger.id)).armedAt).toBeNull();
  });
});

describe('a trigger already recorded on an unknown integration', () => {
  it('stays armed, readable, editable outside its WHEN, and deletable', async () => {
    const world = await startWorld();
    const integration = world.createIntegration();
    const id = await world.createArmedTrigger({ when: integrationWhen(integration.id), run: notifyRun });
    world.db.prepare('DELETE FROM integration_profiles WHERE id = ?').run(integration.id);

    await world.restart();

    const kept = await readTrigger(world, id);
    expect(kept.armedAt).not.toBeNull();
    const renamed = await putTrigger(world, kept, { title: 'Renamed' });
    expect(renamed.status).toBe(200);
    expect(await readTrigger(world, id)).toMatchObject({ title: 'Renamed', when: kept.when });
    expect((await world.api(`/api/triggers/${id}`, { method: 'DELETE' })).status).toBe(200);
  });

  it.each<[string, Record<string, unknown>]>([
    ['conditions', { conditions: [{ lhs: 'event.record.key', op: 'eq', rhs: 'CCM-9' }] }],
    ['policy', { policy: { maxFiresPerDay: 5 } }],
  ])('accepts a change of its %s', async (_, changes) => {
    const world = await startWorld();
    const trigger = await triggerOnALostIntegration(world);

    const response = await putTrigger(world, trigger, changes);

    expect(response.status).toBe(200);
    expect(await readTrigger(world, trigger.id)).toMatchObject({ ...changes, contentRev: trigger.contentRev + 1, when: trigger.when });
  });

  it('refuses a write that carries its WHEN, even unchanged', async () => {
    const world = await startWorld();
    const trigger = await triggerOnALostIntegration(world);

    const response = await putTrigger(world, trigger, { when: trigger.when });

    expect(await errorOf(response)).toEqual(REFUSAL);
    expect((await readTrigger(world, trigger.id)).contentRev).toBe(trigger.contentRev);
  });
});
