import { afterEach, describe, expect, it } from 'vitest';
import { MINUTE_MS, startTriggerWorld, type TriggerWorld } from './triggerWorld.testkit.js';

let world: TriggerWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

const DAY_MS = 24 * 60 * MINUTE_MS;
const SOME_EVENT = { session: { id: 'worker', name: 'Worker', state: 'closed_with_error' } };

const worldWithATrigger = async (policy?: Record<string, unknown>) => {
  world = await startTriggerWorld();
  const lead = await world.createSession('Lead', { manager: world.managerSpec });
  const triggerId = await world.createArmedTrigger({
    when: { source: 'session_state', state: 'closed_with_error' }, run: { kind: 'prompt_manager', managerId: lead.id, prompt: 'A worker crashed' }, policy,
  });
  return { world, triggerId };
};
const firedAtOf = (triggerId: string) => world!.firesOf(triggerId).map((fire) => fire.fired_at);

describe('the date of an event offered to the engine', () => {
  it.each([['not a number', Number.NaN], ['infinite', Number.POSITIVE_INFINITY], ['negative infinite', Number.NEGATIVE_INFINITY], ['negative', -1]])(
    'dates the fire from the clock when the date is %s',
    async (_label, observedAtMs) => {
      const { world, triggerId } = await worldWithATrigger();

      world.engine.submit({ triggerId, dedupKey: 'event-1', event: SOME_EVENT, observedAtMs });

      expect(firedAtOf(triggerId)).toEqual([new Date(world.nowMs).toISOString()]);
    },
  );

  it('dates the fire from the clock when the date is a day ahead of it', async () => {
    const { world, triggerId } = await worldWithATrigger();

    world.engine.submit({ triggerId, dedupKey: 'event-1', event: SOME_EVENT, observedAtMs: world.nowMs + DAY_MS });

    expect(firedAtOf(triggerId)).toEqual([new Date(world.nowMs).toISOString()]);
  });

  it('keeps a date a few seconds ahead of the clock: a small skew is no reason to rewrite it', async () => {
    const { world, triggerId } = await worldWithATrigger();
    const aFewSecondsAhead = world.nowMs + 30_000;

    world.engine.submit({ triggerId, dedupKey: 'event-1', event: SOME_EVENT, observedAtMs: aFewSecondsAhead });

    expect(firedAtOf(triggerId)).toEqual([new Date(aFewSecondsAhead).toISOString()]);
  });

  it('keeps a date in the past', async () => {
    const { world, triggerId } = await worldWithATrigger();
    const tenMinutesAgo = world.nowMs - 10 * MINUTE_MS;

    world.engine.submit({ triggerId, dedupKey: 'event-1', event: SOME_EVENT, observedAtMs: tenMinutesAgo });

    expect(firedAtOf(triggerId)).toEqual([new Date(tenMinutesAgo).toISOString()]);
  });
});
