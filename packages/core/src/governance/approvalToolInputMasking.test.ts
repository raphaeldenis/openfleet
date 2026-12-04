import type { Approval, ServerEvent } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { EventBus } from '../events/eventBus.js';
import { syntheticToken } from '../syntheticTokens.js';
import { ApprovalService } from './approvalService.js';

const RAW_VALUE = 'hunter2plain';
const GITHUB_TOKEN = syntheticToken({ shape: 'github', bodyLength: 36 });
const GITLAB_TOKEN = syntheticToken({ shape: 'gitlab', bodyLength: 20 });
const AWS_ACCESS_KEY = syntheticToken({ shape: 'aws', bodyLength: 16 });

function setup() {
  const db = openDatabase(':memory:');
  db.prepare(`INSERT INTO sessions (id, name, directory, harness, state, state_since, hook_token, mcp_token, created_at) VALUES ('s1','G','/tmp','fake','generating','t','h','m','t')`).run();
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.subscribe((event) => events.push(event));
  const service = new ApprovalService({ db, bus, timeoutMs: 5_000 });
  const storedRows = () => db.prepare('SELECT tool_input_json FROM approvals').all() as { tool_input_json: string }[];
  return { service, events, storedRows, db };
}

/** Everything the approval reaches: the created event, the pending list, the decision answer, the resolved event, the stored rows. */
function everythingReachedAfterRequestAndDecision(toolInput: unknown): string {
  const { service, events, storedRows } = setup();
  void service.request({ sessionId: 's1', toolName: 'Bash', toolInput });
  const pendingBeforeDecision = service.listPending();
  const decided = service.decide({ approvalId: pendingBeforeDecision[0]!.id, behavior: 'allow' });
  return JSON.stringify({ events, pendingBeforeDecision, decided, storedRows: storedRows() });
}

const pendingToolInputOf = (toolInput: unknown): unknown => {
  const { service } = setup();
  void service.request({ sessionId: 's1', toolName: 'Bash', toolInput });
  return service.listPending()[0]!.toolInput;
};

describe('an approval never carries the secrets of its tool input', () => {
  it.each([
    ['an environment assignment named like a secret', `API_KEY=${RAW_VALUE} node build.js`, `API_KEY=*** node build.js`],
    ['a variable named *PASSWORD*', `DB_PASSWORD=${RAW_VALUE} psql`, `DB_PASSWORD=*** psql`],
    ['a variable named *SECRET*', `export CLIENT_SECRET=${RAW_VALUE}`, `export CLIENT_SECRET=***`],
    ['a variable named *TOKEN*', `NPM_TOKEN=${RAW_VALUE} npm publish`, `NPM_TOKEN=*** npm publish`],
    ['a --token option', `deploy --token ${RAW_VALUE} --env prod`, `deploy --token *** --env prod`],
    ['a bearer authorization header', `curl -H "Authorization: Bearer ${RAW_VALUE}" https://example.com/api`, `curl -H "Authorization: Bearer ***" https://example.com/api`],
    ['credentials inside a URL', `git clone https://alice:${RAW_VALUE}@example.com/repo.git`, `git clone https://***@example.com/repo.git`],
    ['a GitHub token', `gh auth login --with-token <<< ${GITHUB_TOKEN}`, `gh auth login --with-token <<< ***`],
    ['a GitLab token', `curl https://gitlab.com/api -H "PRIVATE-TOKEN: ${GITLAB_TOKEN}"`, `curl https://gitlab.com/api -H "PRIVATE-TOKEN: ***"`],
    ['an AWS access key', `aws s3 ls --profile x # ${AWS_ACCESS_KEY}`, `aws s3 ls --profile x # ***`],
  ])('masks %s and keeps the rest of the command readable', (_pattern, command, expectedCommand) => {
    const toolInput = pendingToolInputOf({ command, description: 'run it' });

    expect(toolInput).toEqual({ command: expectedCommand, description: 'run it' });
  });

  it('masks the value of a field named like a secret, whatever the tool', () => {
    const toolInput = pendingToolInputOf({ url: 'https://example.com', headers: { Authorization: RAW_VALUE, Accept: 'json' }, apiKey: RAW_VALUE });

    expect(toolInput).toEqual({ url: 'https://example.com', headers: { Authorization: '***', Accept: 'json' }, apiKey: '***' });
  });

  it('masks a secret in a bare string tool input and inside lists', () => {
    expect(pendingToolInputOf(`TOKEN=${RAW_VALUE} run`)).toBe('TOKEN=*** run');
    expect(pendingToolInputOf({ command: ['sh', '-c', `PASSWORD=${RAW_VALUE} run`] })).toEqual({ command: ['sh', '-c', 'PASSWORD=*** run'] });
  });

  it('masks the value that follows a sensitive option in an argument list, in every output', () => {
    const everything = everythingReachedAfterRequestAndDecision({ command: ['deploy', '--token', RAW_VALUE] });

    expect(everything).not.toContain(RAW_VALUE);
    expect(pendingToolInputOf({ command: ['deploy', '--token', RAW_VALUE, '--env', 'prod'] })).toEqual({ command: ['deploy', '--token', '***', '--env', 'prod'] });
  });

  describe('an argument list is read argument by argument, never as one shell line', () => {
    const SPACED_VALUE = 'first words and second words';

    it.each([
      ['a value with spaces after the option', ['deploy', '--token', SPACED_VALUE], ['deploy', '--token', '***']],
      ['a value with spaces after the equals sign', ['deploy', `--token=${SPACED_VALUE}`], ['deploy', '--token=***']],
      ['a number after the option', ['deploy', '--token', 123456], ['deploy', '--token', '***']],
      ['an argument list nested in the input', ['run', ['deploy', '--token', SPACED_VALUE]], ['run', ['deploy', '--token', '***']]],
    ])('masks %s whole', (_case, command, expectedCommand) => {
      expect(pendingToolInputOf({ command })).toEqual({ command: expectedCommand });
    });

    it.each([
      ['the password after the sshpass option', ['sshpass', '-p', RAW_VALUE, 'ssh', 'host'], ['sshpass', '-p', '***', 'ssh', 'host']],
      ['the password attached to the mysql option', ['mysql', '-u', 'root', `-p${RAW_VALUE}`], ['mysql', '-u', 'root', '-p***']],
      ['the password after the redis-cli option', ['redis-cli', '-a', RAW_VALUE, 'ping'], ['redis-cli', '-a', '***', 'ping']],
    ])('masks %s, the first argument being the program', (_case, command, expectedCommand) => {
      expect(pendingToolInputOf({ command })).toEqual({ command: expectedCommand });
    });

    it.each([
      ['a spaced password stuck to the mysql option', ['mysql', '-pfirst words and second words'], ['mysql', '-p***']],
      ['a spaced password stuck to the redis-cli option', ['redis-cli', '-afirst words and second words'], ['redis-cli', '-a***']],
      ['a spaced password stuck to the sshpass option', ['sshpass', '-pfirst words and second words', 'ssh'], ['sshpass', '-p***', 'ssh']],
    ])('masks %s whole', (_case, command, expectedCommand) => {
      expect(pendingToolInputOf({ command })).toEqual({ command: expectedCommand });
    });

    it.each([
      ['--user', ['curl', '--user', 'alice:first words'], ['curl', '--user', '***']],
      ['-u', ['curl', '-u', 'alice:first words'], ['curl', '-u', '***']],
    ])('masks the whole user:password argument after the curl option %s', (_option, command, expectedCommand) => {
      expect(pendingToolInputOf({ command })).toEqual({ command: expectedCommand });
    });

    it('masks the argument after a sensitive option even when it starts with a dash', () => {
      expect(pendingToolInputOf({ command: ['deploy', '--token', '--env', 'prod'] })).toEqual({ command: ['deploy', '--token', '***', 'prod'] });
    });

    it.each([
      ['a curl user and password', ['curl', '--user=alice:first words'], ['curl', '--user=***']],
      ['a curl user and password with trailing words', ['curl', '--user=alice:first words suffix'], ['curl', '--user=***']],
      ['a spaced value of a token option', ['deploy', '--token=a b'], ['deploy', '--token=***']],
    ])('masks all that follows the equals sign of %s', (_case, command, expectedCommand) => {
      expect(pendingToolInputOf({ command })).toEqual({ command: expectedCommand });
    });

    it.each([
      ['a line break first', ['mysql', '-p\nfirst words'], ['mysql', '-p***']],
      ['a carriage return and a line break first', ['redis-cli', '-a\r\nfirst words'], ['redis-cli', '-a***']],
      ['a line break inside', ['mysql', '-pfirst\nsecond'], ['mysql', '-p***']],
    ])('masks a password stuck to a short option whole, with %s', (_case, command, expectedCommand) => {
      expect(pendingToolInputOf({ command })).toEqual({ command: expectedCommand });
    });

    it('keeps the arguments around the masked one readable', () => {
      expect(pendingToolInputOf({ command: ['deploy', '--token', SPACED_VALUE, '--env', 'prod'] })).toEqual({ command: ['deploy', '--token', '***', '--env', 'prod'] });
    });
  });

  it('masks a row stored raw before the masking existed, on every read of it', () => {
    const { service, events, db } = setup();
    db.prepare(`INSERT INTO approvals (id, session_id, tool_name, tool_input_json, status, created_at) VALUES ('old', 's1', 'Bash', ?, 'pending', 't')`)
      .run(JSON.stringify({ command: `API_KEY=${RAW_VALUE} run` }));

    const listedPending = service.listPending();
    const decided = service.decide({ approvalId: 'old', behavior: 'allow' });
    db.prepare(`INSERT INTO approvals (id, session_id, tool_name, tool_input_json, status, created_at) VALUES ('old2', 's1', 'Bash', ?, 'pending', 't')`)
      .run(JSON.stringify({ command: `API_KEY=${RAW_VALUE} run` }));
    service.expireAllPending('restart');

    expect(JSON.stringify({ listedPending, decided, events })).not.toContain(RAW_VALUE);
    expect(events.map((event) => event.type)).toEqual(['approval.resolved', 'approval.resolved']);
    expect(listedPending[0]!.toolInput).toEqual({ command: 'API_KEY=*** run' });
  });

  describe('a stored row whose input is not valid JSON', () => {
    const INVALID_JSON = `{invalid ${RAW_VALUE}`;

    function setupWithOneUnreadableAndOneValidRow() {
      const fixture = setup();
      const insertPending = (id: string, toolInputJson: string) => fixture.db
        .prepare(`INSERT INTO approvals (id, session_id, tool_name, tool_input_json, status, created_at) VALUES (?, 's1', 'Bash', ?, 'pending', ?)`)
        .run(id, toolInputJson, id);
      insertPending('a-unreadable', INVALID_JSON);
      insertPending('b-valid', JSON.stringify({ command: 'ls' }));
      return fixture;
    }

    it('is listed with a fixed placeholder next to the valid rows, never with its text', () => {
      const { service } = setupWithOneUnreadableAndOneValidRow();

      const listed = service.listPending();

      expect(listed.map((approval) => approval.toolInput)).toEqual(['[unreadable stored input]', { command: 'ls' }]);
      expect(JSON.stringify(listed)).not.toContain(RAW_VALUE);
    });

    it('does not stop the expiry of the pending approvals at startup', () => {
      const { service, events } = setupWithOneUnreadableAndOneValidRow();

      expect(() => service.expireAllPending('restart')).not.toThrow();

      expect(events.map((event) => event.type)).toEqual(['approval.resolved', 'approval.resolved']);
      expect(JSON.stringify(events)).not.toContain(RAW_VALUE);
      expect(service.listPending()).toEqual([]);
    });
  });

  it.each([
    ['a numeric password', { password: 123456 }, { password: '***' }],
    ['a numeric pin held by a token field', { apiToken: 42 }, { apiToken: '***' }],
    ['a passwd field', { passwd: RAW_VALUE }, { passwd: '***' }],
    ['a pwd field', { user: 'bob', pwd: RAW_VALUE }, { user: 'bob', pwd: '***' }],
    ['a passphrase field', { passphrase: RAW_VALUE }, { passphrase: '***' }],
  ])('masks the value of %s whatever its type', (_field, toolInput, expectedToolInput) => {
    expect(pendingToolInputOf(toolInput)).toEqual(expectedToolInput);
  });

  describe('an input the masking cannot walk never leaves the approval pending-less', () => {
    const nestedDeeply = (levels: number): unknown => {
      let input: unknown = { leaf: 'end' };
      for (let level = 0; level < levels; level += 1) input = { inner: input };
      return input;
    };

    it('replaces the subtree below the depth limit with a mask instead of exhausting the stack', () => {
      const toolInput = pendingToolInputOf(nestedDeeply(100_000));

      expect(JSON.stringify(toolInput)).toContain('"***"');
      expect(JSON.stringify(toolInput)).not.toContain('end');
    });

    it('cuts a cyclic input instead of looping', () => {
      const cyclic: Record<string, unknown> = { name: 'loop' };
      cyclic.self = cyclic;

      expect(() => pendingToolInputOf(cyclic)).not.toThrow();
    });

    it('stores a bigint without throwing', () => {
      expect(pendingToolInputOf({ size: 12n })).toEqual({ size: '12' });
    });

    it('replaces a whole input the masking fails on by a mask, never by the raw input', () => {
      const hostile = new Proxy({}, { ownKeys: () => { throw new Error('boom'); } });

      expect(pendingToolInputOf(hostile)).toBe('***');
    });
  });

  it('leaves a command without secret readable and unchanged', () => {
    const command = 'git commit -m "feat: add the masking" && pnpm test -- --reporter=dot';

    expect(pendingToolInputOf({ command })).toEqual({ command });
  });

  it('never reveals the raw value in the created event, the pending list, the decision, the resolved event or the stored row', () => {
    const everything = everythingReachedAfterRequestAndDecision({
      command: `API_KEY=${RAW_VALUE} curl -H "Authorization: Bearer ${RAW_VALUE}" https://u:${RAW_VALUE}@example.com --token ${RAW_VALUE} ${GITHUB_TOKEN} ${GITLAB_TOKEN} ${AWS_ACCESS_KEY}`,
      env: { SECRET: RAW_VALUE },
    });

    for (const raw of [RAW_VALUE, GITHUB_TOKEN, GITLAB_TOKEN, AWS_ACCESS_KEY]) expect(everything).not.toContain(raw);
  });

  it('still settles the waiting hook with the human decision', async () => {
    const { service } = setup();
    const waitingHook = service.request({ sessionId: 's1', toolName: 'Bash', toolInput: { command: `TOKEN=${RAW_VALUE} run` } });

    service.decide({ approvalId: service.listPending()[0]!.id, behavior: 'deny' });

    await expect(waitingHook).resolves.toBe('deny');
  });

  it('keeps an approval without tool input as it is', () => {
    const { service } = setup();
    void service.request({ sessionId: 's1', toolName: 'Bash', toolInput: undefined });

    const [approval] = service.listPending() as Approval[];

    expect(approval!.toolInput).toBeNull();
  });
});
