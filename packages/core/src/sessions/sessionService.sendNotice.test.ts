import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { FakeHarness } from '../harness/fakeHarness.js';
import { field, notice } from './daemonNotice.js';
import { SessionService } from './sessionService.js';

const databases: ReturnType<typeof openDatabase>[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const aServiceWithASession = async () => {
  const db = openDatabase(':memory:');
  databases.push(db);
  const service = new SessionService({ db, bus: new EventBus(), harnesses: [new FakeHarness()], baseUrl: 'http://127.0.0.1:7331', worktreesRoot: '/tmp/of-wt' });
  const session = await service.create({ directory: '/tmp', name: 'Lead', emoji: '🧭', harness: 'fake' });
  const queuedRows = () => db.prepare('SELECT body, from_session_id AS fromSessionId FROM message_queue WHERE session_id = ?').all(session.id) as { body: string; fromSessionId: string | null }[];
  return { service, session, queuedRows };
};

describe('SessionService.sendNotice', () => {
  it('queues the text of the notice as a daemon line, without the envelope of an agent message', async () => {
    const { service, session, queuedRows } = await aServiceWithASession();

    service.sendNotice({ sessionId: session.id, notice: notice('openfleet')`child ${field('Worker', { maxChars: 80 })} stalled` });

    expect(queuedRows()).toEqual([{ body: '[openfleet] child "Worker" stalled', fromSessionId: null }]);
  });

  it('keeps the idempotency of a message id: the same notice sent twice is queued once', async () => {
    const { service, session, queuedRows } = await aServiceWithASession();
    const stalled = notice('openfleet')`stalled`;

    const first = service.sendNotice({ sessionId: session.id, notice: stalled, messageId: 'notice-1' });
    const second = service.sendNotice({ sessionId: session.id, notice: stalled, messageId: 'notice-1' });

    expect(second.messageId).toBe(first.messageId);
    expect(queuedRows()).toHaveLength(1);
  });
});
