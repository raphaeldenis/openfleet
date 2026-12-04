import { OpenFleetError, type SessionSpec } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { SessionService } from './sessionService.js';

const REFUSAL_MESSAGE = 'this directory is not allowed for this harness.';
const PROVISIONAL_REFUSAL_CODE = 'invalid_body';
const START_SIGNAL_TIMEOUT_BEYOND_THESE_TESTS_MS = 600_000;
const spec = { name: 'worker', emoji: '🤖', directory: '/tmp', harness: 'fake' } as const;

class HarnessThatRefuses extends FakeHarness {
  readonly refusalRequests: SessionSpec[] = [];

  constructor(private readonly refusal: OpenFleetError | undefined) {
    super();
  }

  refusalOf(requested: SessionSpec): OpenFleetError | undefined {
    this.refusalRequests.push(requested);
    return this.refusal;
  }
}

function bootService(harness: FakeHarness) {
  const db = openDatabase(':memory:');
  const service = new SessionService({ db, bus: new EventBus(), harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot: '/tmp/of-wt', firstStartTimeoutMs: START_SIGNAL_TIMEOUT_BEYOND_THESE_TESTS_MS });
  return { service };
}

describe('the refusal of a harness before a session exists', () => {
  it('throws the refusal of the harness, inserts no session and launches nothing', async () => {
    const harness = new HarnessThatRefuses(new OpenFleetError(PROVISIONAL_REFUSAL_CODE, REFUSAL_MESSAGE));
    const { service } = bootService(harness);

    const failure = await service.create(spec).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(OpenFleetError);
    expect((failure as OpenFleetError).code).toBe(PROVISIONAL_REFUSAL_CODE);
    expect((failure as OpenFleetError).message).toBe(REFUSAL_MESSAGE);
    expect(service.list()).toEqual([]);
    expect(harness.launches).toEqual([]);
  });
});
