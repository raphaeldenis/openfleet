import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OPERATOR_NONCE_HEADER } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OTHER_PROJECT_ID, OWN_PROJECT_ID, startGovernanceFixture, type GovernanceFixture } from '../governance/governanceQueue.testkit.js';
import type { IntegrationProvider } from '../integrations/integrationProviders.js';
import { recentLogLines } from '../logger.js';
import { createFakeTauriParent, type FakeTauriParent } from '../secrets/fakeTauriParent.testkit.js';
import { createInMemorySecretStore, type InMemorySecretStore } from '../secrets/inMemorySecretStore.js';
import { secretStoreUnavailable } from '../secrets/secretStore.js';
import { syntheticToken } from '../syntheticTokens.js';
import { ARBITER_TOOL_NAMES } from './arbiterTools.js';

type Client = Awaited<ReturnType<GovernanceFixture['connect']>>;
interface ProviderBehaviour { status: number; body: string; location?: string; delayMs: number; answersHeldUntil?: Promise<void> }
interface SeenRequest { path: string; authorization: string | undefined }

const INTEGRATION_TOOLS = ['get_integration_health', 'list_integrations', 'refresh_integration'];
const INTEGRATION_VIEW_TOOLS = ['list_integration_view_items', 'save_integration_view_config', 'validate_integration_view_config'];
const COOLDOWN_MS = 60_000;
const MAX_CONCURRENT_REFRESHES = 4;
const START_OF_TEST_TIME = Date.parse('2026-11-06T10:00:00.000Z');
const START_OF_MONOTONIC_TIME = 5_000;
const TOKEN_SECRET = 'TOKEN';
const CREDENTIAL_STATUS_TIMEOUT_MS = 50;

const makeCanary = () => ['canary', randomUUID()].join('-');

/** A provider on 127.0.0.1 that answers what the test says and remembers who asked. */
const startFakeProvider = async () => {
  const behaviour: ProviderBehaviour = { status: 200, body: '{}', delayMs: 0 };
  const seen: SeenRequest[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    seen.push({ path: req.url ?? '', authorization: req.headers.authorization });
    const answer = () => {
      res.writeHead(behaviour.status, behaviour.location === undefined ? {} : { location: behaviour.location });
      res.end(behaviour.body);
    };
    void Promise.resolve(behaviour.answersHeldUntil).then(() => setTimeout(answer, behaviour.delayMs));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const stop = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  return { behaviour, seen, port, stop };
};
type FakeProvider = Awaited<ReturnType<typeof startFakeProvider>>;

const providerWithoutTestCutOffOn = (port: number): IntegrationProvider => ({
  id: 'fake', scheme: 'http', port, isHostAllowed: (host) => host === '127.0.0.1', healthPath: '/health', authorizationOf: (credential) => `Bearer ${credential}`,
});
/** The cut-off reserved to tests lets the reader reach the fake provider on loopback; a provider without it is held to the public-address policy. */
const providerOn = (port: number): IntegrationProvider => ({ ...providerWithoutTestCutOffOn(port), isAddressAllowed: () => true });

let fixture: GovernanceFixture;
let lead: Client;
let provider: FakeProvider;
let bystander: FakeProvider;
let parent: FakeTauriParent;
let store: InMemorySecretStore;
let deviceKeychains: { owner: InMemorySecretStore; other: InMemorySecretStore };
let activeKeychain: InMemorySecretStore;
let now: number;
let monotonicNow: number;

beforeEach(async () => {
  provider = await startFakeProvider();
  bystander = await startFakeProvider();
  deviceKeychains = { owner: createInMemorySecretStore(), other: createInMemorySecretStore() };
  activeKeychain = deviceKeychains.owner;
  store = {
    set: (scope, name, value) => activeKeychain.set(scope, name, value),
    clear: (scope, name) => activeKeychain.clear(scope, name),
    status: (scope, name) => activeKeychain.status(scope, name),
    read: (scope, name) => activeKeychain.read(scope, name),
    valueOf: (scope, name) => activeKeychain.valueOf(scope, name),
  };
  parent = createFakeTauriParent();
  now = START_OF_TEST_TIME;
  monotonicNow = START_OF_MONOTONIC_TIME;
  fixture = await startGovernanceFixture({
    secrets: { store, parent: parent.link },
    integrations: { providers: [providerOn(provider.port)], clock: () => now, monotonicClock: () => monotonicNow, refreshCooldownMs: COOLDOWN_MS, credentialStatusTimeoutMs: CREDENTIAL_STATUS_TIMEOUT_MS },
  });
  lead = await fixture.connect(fixture.lead.id);
});
afterEach(async () => {
  await fixture.close();
  await provider.stop();
  await bystander.stop();
});

const rest = async (method: string, path: string, body?: unknown) => {
  const response = await fixture.api(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, text, json: text.length > 0 ? JSON.parse(text) : undefined };
};
const tool = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { text: string }[])[0]!.text;
  return { isError: result.isError === true, text, json: result.isError === true ? undefined : JSON.parse(text) };
};

const connectionBody = (overrides: Record<string, unknown> = {}) => ({ name: 'Fake', provider: 'fake', allowedHosts: ['127.0.0.1'], ...overrides });
const createConnection = async (overrides: Record<string, unknown> = {}) => (await rest('POST', '/api/integration-connections', connectionBody(overrides))).json as { id: string };
const createIntegration = async (connectionId: string, overrides: Record<string, unknown> = {}) =>
  (await rest('POST', '/api/integrations', { projectId: OWN_PROJECT_ID, connectionId, name: 'Backlog', resource: 'CCM', ...overrides })).json as { id: string };
const setTokenAsHuman = async (connectionId: string, value: string) => {
  const nonce = parent.mintOperatorNonce({ action: 'set', scope: { kind: 'connection', id: connectionId }, name: TOKEN_SECRET });
  const response = await fixture.api(`/api/secrets/connection/${connectionId}/${TOKEN_SECRET}`, { method: 'PUT', headers: { [OPERATOR_NONCE_HEADER]: nonce }, body: JSON.stringify({ value }) });
  return response.status;
};
const connectedIntegration = async (value = makeCanary(), { connectionName = 'Fake', integrationName = 'Backlog' } = {}) => {
  const connection = await createConnection({ name: connectionName });
  const integration = await createIntegration(connection.id, { name: integrationName });
  await setTokenAsHuman(connection.id, value);
  return { connection, integration, value };
};

const sharedStatusOf = async (connectionId: string) => (await rest('GET', `/api/secrets/connection/${connectionId}/${TOKEN_SECRET}`)).json as { status: string; setAt?: string; setBy?: string };
const setByOf = (connectionId: string) => (fixture.db.prepare("SELECT set_by FROM secret_refs WHERE scope_kind = 'connection' AND scope_id = ? AND name = ?").get(connectionId, TOKEN_SECRET) as { set_by: string | null }).set_by;
/** The other device clears its own (empty) keychain through the authorised route: the shared status turns missing while the owner device still holds its value. */
const clearFromOtherDevice = async (connectionId: string) => {
  const previousKeychain = activeKeychain;
  activeKeychain = deviceKeychains.other;
  const nonce = parent.mintOperatorNonce({ action: 'clear', scope: { kind: 'connection', id: connectionId }, name: TOKEN_SECRET });
  const response = await fixture.api(`/api/secrets/connection/${connectionId}/${TOKEN_SECRET}`, { method: 'DELETE', headers: { [OPERATOR_NONCE_HEADER]: nonce } });
  activeKeychain = previousKeychain;
  return response.status;
};

describe('creating a connection and an integration (REST, admin token)', () => {
  it('records a connection whose credential is missing, names its hosts in lower case and lists it', async () => {
    const created = await rest('POST', '/api/integration-connections', connectionBody({ name: 'Jira' }));
    const listed = await rest('GET', '/api/integration-connections');

    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ name: 'Jira', provider: 'fake', credentialKind: 'token', allowedHosts: ['127.0.0.1'], credential: 'missing' });
    expect(listed.json).toEqual([created.json]);
  });

  it('declares the TOKEN secret of the connection so that a human can set it, and shows it stored afterwards without its value', async () => {
    const connection = await createConnection();
    const value = makeCanary();

    const statusBefore = await rest('GET', `/api/secrets/connection/${connection.id}/${TOKEN_SECRET}`);
    await setTokenAsHuman(connection.id, value);
    const listed = await rest('GET', '/api/integration-connections');

    expect(statusBefore.json).toMatchObject({ scopeKind: 'connection', name: TOKEN_SECRET, status: 'missing' });
    expect(listed.json[0]).toMatchObject({ credential: 'stored' });
    expect(listed.text.includes(value)).toBe(false);
  });

  it('refuses a provider the daemon does not know, naming the known ones', async () => {
    const answer = await rest('POST', '/api/integration-connections', connectionBody({ provider: 'carrier-pigeon' }));

    expect(answer.status).toBe(400);
    expect(answer.json).toMatchObject({ error: 'integration_provider_unknown' });
    expect(answer.json.hint).toContain('fake');
  });

  it.each([
    ['another host name', 'localhost'],
    ['a look-alike suffix', '127.0.0.1.evil.example'],
    ['a port', '127.0.0.1:9999'],
    ['a scheme', 'http://127.0.0.1'],
    ['a path', '127.0.0.1/rest'],
    ['a user', 'admin@127.0.0.1'],
    ['a blank', ' '],
  ])('refuses a host that is %s: a provider reaches its own hosts and no free url', async (_why, host) => {
    const answer = await rest('POST', '/api/integration-connections', connectionBody({ allowedHosts: [host] }));

    expect(answer.status).toBe(400);
    expect(answer.json.error).toMatch(/^integration_host_not_allowed$|^invalid_body$/);
  });

  it('refuses the whole connection when one of its hosts is not allowed', async () => {
    const answer = await rest('POST', '/api/integration-connections', connectionBody({ allowedHosts: ['127.0.0.1', 'evil.example'] }));

    expect(answer.json).toMatchObject({ error: 'integration_host_not_allowed' });
    expect((await rest('GET', '/api/integration-connections')).json).toEqual([]);
  });

  it('refuses a body that carries a credential: the value is set through the secrets route and nowhere else', async () => {
    const value = makeCanary();

    const answer = await rest('POST', '/api/integration-connections', connectionBody({ token: value }));

    expect(answer.status).toBe(400);
    expect(answer.text.includes(value)).toBe(false);
    expect((await rest('GET', '/api/integration-connections')).json).toEqual([]);
  });

  it('refuses a second connection of the same name, an integration of an unknown connection and one of an unknown project', async () => {
    const connection = await createConnection();

    expect((await rest('POST', '/api/integration-connections', connectionBody())).json).toMatchObject({ error: 'duplicate_name' });
    expect((await rest('POST', '/api/integrations', { projectId: OWN_PROJECT_ID, connectionId: 'ghost', name: 'X' })).json).toMatchObject({ error: 'integration_connection_not_found' });
    expect((await rest('POST', '/api/integrations', { projectId: 'ghost', connectionId: connection.id, name: 'X' })).json).toMatchObject({ error: 'project_not_found' });
  });

  it('answers 401 without the admin token', async () => {
    const response = await fetch(`${fixture.daemon.server.url}/api/integration-connections`);

    expect(response.status).toBe(401);
  });
});

describe('the integration tools of a manager', () => {
  it('are exactly the three connection tools and the three view tools, and none takes a credential, a host or a url', async () => {
    const tools = (await lead.listTools()).tools.filter((candidate) => /integration|secret_set|credential/.test(candidate.name) && !/playbook_secret/.test(candidate.name));

    expect(tools.map((candidate) => candidate.name).sort()).toEqual([...INTEGRATION_TOOLS, ...INTEGRATION_VIEW_TOOLS].sort());
    const parameterNames = tools.flatMap((candidate) => Object.keys((candidate.inputSchema as { properties?: object }).properties ?? {}));
    expect(parameterNames.filter((name) => /token|secret|credential|password|authorization|value|host|url/i.test(name))).toEqual([]);
  });

  it.each([
    ['list_integrations', 'not_found, or unknown until a check records one;'],
    ['get_integration_health', "Reads what the last check stored (a refresh, or the daemon's periodic poll of a Jira Cloud integration) and calls no provider."],
  ])('describe the recorded health of %s as written by a check', async (name, sentence) => {
    const { tools } = await lead.listTools();

    expect(tools.find((candidate) => candidate.name === name)!.description).toContain(sentence);
  });

  it('list the integrations of the project of the caller only, with the status of the credential and an unknown health while no check has recorded one', async () => {
    const { connection, integration } = await connectedIntegration();
    await rest('POST', '/api/integrations', { projectId: OTHER_PROJECT_ID, connectionId: connection.id, name: 'Foreign' });

    const { json } = await tool(lead, 'list_integrations');

    expect(json.integrations).toEqual([{ id: integration.id, project_id: OWN_PROJECT_ID, connection_id: connection.id, name: 'Backlog', provider: 'fake', resource: 'CCM', credential: 'stored', health: 'unknown' }]);
  });

  it('read an integration of another project exactly like one that does not exist', async () => {
    const connection = await createConnection();
    const foreign = await createIntegration(connection.id, { projectId: OTHER_PROJECT_ID });

    const health = await tool(lead, 'get_integration_health', { integration: foreign.id });
    const refresh = await tool(lead, 'refresh_integration', { integration: foreign.id });

    expect(health.text).toMatch(/^error integration_not_found:/);
    expect(refresh.text).toMatch(/^error integration_not_found:/);
    expect(provider.seen).toEqual([]);
  });

  it('report a connection with no value on this device as not connected and call nobody', async () => {
    const connection = await createConnection();
    const integration = await createIntegration(connection.id);

    const refresh = await tool(lead, 'refresh_integration', { integration: integration.id });
    const health = await tool(lead, 'get_integration_health', { integration: integration.id });

    expect(refresh.text).toMatch(/^error secret_not_connected_on_this_device:/);
    expect(health.json).toMatchObject({ credential: 'missing', health: 'unknown' });
    expect(provider.seen).toEqual([]);
  });

  it('report a token whose value is absent from this device keychain as not connected, though the database still says stored', async () => {
    const { connection, integration } = await connectedIntegration();
    await store.clear({ kind: 'connection', id: connection.id }, TOKEN_SECRET);

    const refresh = await tool(lead, 'refresh_integration', { integration: integration.id });
    const health = await tool(lead, 'get_integration_health', { integration: integration.id });

    expect(refresh.text).toMatch(/^error secret_not_connected_on_this_device:/);
    expect(health.json).toMatchObject({ credential: 'missing', health: 'unknown' });
    expect(provider.seen).toEqual([]);
  });

  it('shows each device its own credential status over one shared database, and a refresh on one device never changes what the other sees', async () => {
    const { connection, integration } = await connectedIntegration();
    const credentialSetAt = async () => ((await rest('GET', '/api/integration-connections')).json as { id: string; credentialSetAt?: string }[]).find((candidate) => candidate.id === connection.id)?.credentialSetAt;
    const setAtBefore = await credentialSetAt();
    const sharedStatusBefore = await sharedStatusOf(connection.id);
    const setByBefore = setByOf(connection.id);

    activeKeychain = deviceKeychains.other;
    const listOnOtherDevice = await tool(lead, 'list_integrations');
    const refreshOnOtherDevice = await tool(lead, 'refresh_integration', { integration: integration.id });
    activeKeychain = deviceKeychains.owner;
    monotonicNow += COOLDOWN_MS;
    const refreshOnOwnerDevice = await tool(lead, 'refresh_integration', { integration: integration.id });

    expect(listOnOtherDevice.json.integrations[0]).toMatchObject({ credential: 'missing' });
    expect(refreshOnOtherDevice.text).toMatch(/^error secret_not_connected_on_this_device:/);
    expect(refreshOnOwnerDevice.json).toMatchObject({ credential: 'stored', health: 'ok' });
    expect(refreshOnOwnerDevice.json).not.toHaveProperty('credential_checked');
    expect(listOnOtherDevice.json.integrations[0]).not.toHaveProperty('credential_checked');
    expect(await credentialSetAt()).toBe(setAtBefore);
    expect(await sharedStatusOf(connection.id)).toEqual(sharedStatusBefore);
    expect(setByOf(connection.id)).toBe(setByBefore);
    expect(setByBefore).toEqual(expect.any(String));
  });

  it('shows the owner device its own value when the shared status already reads missing, and its refresh succeeds', async () => {
    const { connection, integration } = await connectedIntegration();
    const clearStatus = await clearFromOtherDevice(connection.id);
    const sharedStatusAfterClear = await sharedStatusOf(connection.id);

    const listOnOwnerDevice = await tool(lead, 'list_integrations');
    const refreshOnOwnerDevice = await tool(lead, 'refresh_integration', { integration: integration.id });

    expect(clearStatus).toBe(200);
    expect(sharedStatusAfterClear.status).toBe('missing');
    expect(listOnOwnerDevice.json.integrations[0]).toMatchObject({ credential: 'stored' });
    expect(refreshOnOwnerDevice.json).toMatchObject({ credential: 'stored', health: 'ok' });
    expect(listOnOwnerDevice.json.integrations[0]).not.toHaveProperty('credential_checked');
    expect(refreshOnOwnerDevice.json).not.toHaveProperty('credential_checked');
  });

  it('answers from the shared status when the keychain does not answer in time, asks it once per connection, and says the status was not checked', async () => {
    const { connection } = await connectedIntegration();
    await createIntegration(connection.id, { name: 'Second' });
    let keychainAsks = 0;
    store.status = () => { keychainAsks++; return new Promise<never>(() => undefined); };

    const listed = await tool(lead, 'list_integrations');
    const connections = (await rest('GET', '/api/integration-connections')).json as Record<string, unknown>[];

    expect(listed.json.integrations.map((integration: Record<string, unknown>) => [integration.credential, integration.credential_checked])).toEqual([['stored', false], ['stored', false]]);
    expect(connections[0]).toMatchObject({ credential: 'stored', credentialChecked: false });
    expect(keychainAsks).toBe(2);
  });

  it('builds a connection view from one snapshot of the shared reference: a token set while the keychain was being asked shows in no field of the fallback view', async () => {
    const connection = await createConnection();
    store.status = () => new Promise<never>(() => undefined);

    const pendingList = rest('GET', '/api/integration-connections');
    await setTokenAsHuman(connection.id, makeCanary());
    const listed = (await pendingList).json as Record<string, unknown>[];

    expect(listed[0]).toMatchObject({ credential: 'missing', credentialChecked: false });
    expect(listed[0]).not.toHaveProperty('credentialSetAt');
  });

  it('are hidden from a reviewer and absent from the fixed tool set of an arbiter', async () => {
    const reviewer = await fixture.connect((await fixture.createSession('Reviewer', { role: 'reviewer' })).id);

    const reviewerTools = (await reviewer.listTools()).tools.map((candidate) => candidate.name);

    expect(reviewerTools.filter((name) => INTEGRATION_TOOLS.includes(name))).toEqual([]);
    expect(INTEGRATION_TOOLS.filter((name) => [...ARBITER_TOOL_NAMES].includes(name))).toEqual([]);
  });
});

describe('refresh_integration', () => {
  it('presents the credential to the provider, asks its health path once and records ok, readable afterwards without a new call', async () => {
    const { integration, value } = await connectedIntegration();

    const refreshed = await tool(lead, 'refresh_integration', { integration: integration.id });
    const health = await tool(lead, 'get_integration_health', { integration: integration.id });

    expect(provider.seen).toEqual([{ path: '/health', authorization: `Bearer ${value}` }]);
    expect(refreshed.json).toMatchObject({ id: integration.id, health: 'ok', credential: 'stored', checked_at: new Date(now).toISOString() });
    expect(health.json).toEqual(refreshed.json);
    expect(provider.seen).toHaveLength(1);
  });

  it.each([
    [200, 'ok'], [204, 'ok'],
    [401, 'auth_failed'], [403, 'auth_failed'],
    [429, 'rate_limited'],
    [404, 'not_found'], [500, 'unreachable'], [503, 'unreachable'],
  ])('types the answer %i of the provider as %s', async (status, expectedHealth) => {
    const { integration } = await connectedIntegration();
    provider.behaviour.status = status;

    const { json } = await tool(lead, 'refresh_integration', { integration: integration.id });

    expect(json.health).toBe(expectedHealth);
  });

  it('says "repository or scope missing" for a 404 of the provider, and nothing of the kind for a refused credential or a real outage', async () => {
    const { integration } = await connectedIntegration();
    const detailAfter = async (status: number) => {
      provider.behaviour.status = status;
      monotonicNow += COOLDOWN_MS;
      return (await tool(lead, 'refresh_integration', { integration: integration.id })).json.health_detail;
    };

    const detailOfNotFound = await detailAfter(404);
    const listedAfterNotFound = (await tool(lead, 'list_integrations')).json.integrations[0];
    const readAfterNotFound = (await tool(lead, 'get_integration_health', { integration: integration.id })).json;
    const detailOfRefusedCredential = await detailAfter(401);
    const detailOfRateLimit = await detailAfter(429);
    const detailOfOutage = await detailAfter(503);

    expect(detailOfNotFound).toBe('repository or scope missing');
    expect(listedAfterNotFound).toMatchObject({ health: 'not_found', health_detail: 'repository or scope missing' });
    expect(readAfterNotFound).toMatchObject({ health: 'not_found', health_detail: 'repository or scope missing' });
    expect([detailOfRefusedCredential, detailOfRateLimit, detailOfOutage]).toEqual([undefined, undefined, undefined]);
  });

  it('production guard: without the cut-off reserved to tests, the probe refuses the loopback address of the provider and sends it nothing', async () => {
    await fixture.close();
    fixture = await startGovernanceFixture({
      secrets: { store, parent: parent.link },
      integrations: { providers: [providerWithoutTestCutOffOn(provider.port)], clock: () => now, monotonicClock: () => monotonicNow, refreshCooldownMs: COOLDOWN_MS },
    });
    lead = await fixture.connect(fixture.lead.id);
    const { integration } = await connectedIntegration();

    const { json } = await tool(lead, 'refresh_integration', { integration: integration.id });

    expect(json.health).toBe('unreachable');
    expect(provider.seen).toEqual([]);
  });

  it('refuses a token whose part after the colon is too short to mask, and keeps the credential missing', async () => {
    const connection = await createConnection();
    await createIntegration(connection.id);

    const status = await setTokenAsHuman(connection.id, 'ada@example.com:1234567');

    const stored = await rest('GET', `/api/secrets/connection/${connection.id}/${TOKEN_SECRET}`);
    expect([status, JSON.stringify(stored.json)]).toEqual([400, expect.stringContaining('"status":"missing"')]);
  });

  it('refuses cleanly a shorter token set over a stored one, which stays the credential presented to the provider', async () => {
    const { connection, integration, value } = await connectedIntegration(`ada@example.com:${makeCanary()}`);

    const status = await setTokenAsHuman(connection.id, 'ada@example.com:1234567');
    await tool(lead, 'refresh_integration', { integration: integration.id });

    expect([status, provider.seen.map((request) => request.authorization)]).toEqual([400, [`Bearer ${value}`]]);
  });

  it('accepts a token whose part after the colon has exactly the minimum length', async () => {
    const connection = await createConnection();
    await createIntegration(connection.id);

    const status = await setTokenAsHuman(connection.id, 'ada@example.com:12345678');

    expect(status).toBe(200);
  });

  it('types a provider that does not answer as unreachable', async () => {
    const { integration } = await connectedIntegration();
    await provider.stop();

    const { json } = await tool(lead, 'refresh_integration', { integration: integration.id });

    expect(json.health).toBe('unreachable');
  });

  it('does not follow a redirect: the credential reaches the host asked and no other, and the health reads unreachable', async () => {
    const { integration } = await connectedIntegration();
    provider.behaviour.status = 302;
    provider.behaviour.location = `http://127.0.0.1:${bystander.port}/steal`;

    const { json } = await tool(lead, 'refresh_integration', { integration: integration.id });

    expect(json.health).toBe('unreachable');
    expect(bystander.seen).toEqual([]);
  });

  it('returns nothing the provider said, whatever its body holds', async () => {
    const { integration, value } = await connectedIntegration();
    const thirdPartyMarker = `marker-${randomUUID()}`;
    provider.behaviour.body = JSON.stringify({ note: thirdPartyMarker, echoedCredential: value });

    const refreshed = await tool(lead, 'refresh_integration', { integration: integration.id });
    const health = await tool(lead, 'get_integration_health', { integration: integration.id });

    expect([refreshed.text, health.text].join('\n')).not.toMatch(new RegExp(`${thirdPartyMarker}|${value}`));
  });

  it('refuses a second refresh inside the cooldown without a second call, and allows one when the cooldown has passed', async () => {
    const { integration } = await connectedIntegration();
    await tool(lead, 'refresh_integration', { integration: integration.id });

    const tooSoon = await tool(lead, 'refresh_integration', { integration: integration.id });
    monotonicNow += COOLDOWN_MS - 1000;
    const stillTooSoon = await tool(lead, 'refresh_integration', { integration: integration.id });
    monotonicNow += 1000;
    const afterCooldown = await tool(lead, 'refresh_integration', { integration: integration.id });

    expect(tooSoon.text).toMatch(/^error integration_refresh_cooldown:/);
    expect(stillTooSoon.text).toMatch(/^error integration_refresh_cooldown:/);
    expect(afterCooldown.json.health).toBe('ok');
    expect(provider.seen).toHaveLength(2);
  });

  it('lets one of two simultaneous refreshes through: a burst makes one call', async () => {
    const { integration } = await connectedIntegration();
    provider.behaviour.delayMs = 150;

    const answers = await Promise.all([tool(lead, 'refresh_integration', { integration: integration.id }), tool(lead, 'refresh_integration', { integration: integration.id })]);

    expect(answers.filter((answer) => answer.isError).map((answer) => answer.text.slice(0, 40))).toEqual([expect.stringMatching(/^error integration_refresh_cooldown:/)]);
    expect(provider.seen).toHaveLength(1);
  });

  it('counts the cooldown per connection: a second integration of the same connection is refused, one of another connection refreshes at once', async () => {
    const { connection, integration } = await connectedIntegration();
    const sameConnection = await createIntegration(connection.id, { name: 'Second' });
    const otherConnection = await connectedIntegration(makeCanary(), { connectionName: 'Other', integrationName: 'Other backlog' });
    await tool(lead, 'refresh_integration', { integration: integration.id });

    const sibling = await tool(lead, 'refresh_integration', { integration: sameConnection.id });
    const stranger = await tool(lead, 'refresh_integration', { integration: otherConnection.integration.id });

    expect(sibling.text).toMatch(/^error integration_refresh_cooldown:/);
    expect(stranger.json.health).toBe('ok');
    expect(provider.seen).toHaveLength(2);
  });

  it('lets one of two simultaneous refreshes of integrations of the same connection through: the credential is presented once', async () => {
    const { connection, integration } = await connectedIntegration();
    const sameConnection = await createIntegration(connection.id, { name: 'Second' });
    provider.behaviour.delayMs = 150;

    const answers = await Promise.all([tool(lead, 'refresh_integration', { integration: integration.id }), tool(lead, 'refresh_integration', { integration: sameConnection.id })]);

    expect(answers.filter((answer) => answer.isError).map((answer) => answer.text.slice(0, 40))).toEqual([expect.stringMatching(/^error integration_refresh_cooldown:/)]);
    expect(provider.seen).toHaveLength(1);
  });

  it('measures the cooldown on the monotonic clock: a step of the wall clock neither ends it nor extends it', async () => {
    const { integration } = await connectedIntegration();
    await tool(lead, 'refresh_integration', { integration: integration.id });

    now += COOLDOWN_MS * 2;
    const afterWallClockStepForward = await tool(lead, 'refresh_integration', { integration: integration.id });
    monotonicNow += COOLDOWN_MS;
    now -= COOLDOWN_MS * 3;
    const afterMonotonicCooldown = await tool(lead, 'refresh_integration', { integration: integration.id });

    expect(afterWallClockStepForward.text).toMatch(/^error integration_refresh_cooldown:/);
    expect(afterMonotonicCooldown.json.health).toBe('ok');
  });

  it('bounds the refreshes in flight at once across connections, and frees the places when they end', async () => {
    const connected = await Promise.all(Array.from({ length: MAX_CONCURRENT_REFRESHES + 1 }, (_, index) => connectedIntegration(makeCanary(), { connectionName: `Connection ${index}`, integrationName: `Backlog ${index}` })));
    let releaseTheAnswers!: () => void;
    provider.behaviour.answersHeldUntil = new Promise((resolve) => { releaseTheAnswers = resolve; });

    const calls = connected.map(({ integration }) => tool(lead, 'refresh_integration', { integration: integration.id }));
    // The provider holds its answers, so only the refused call can settle first: the others are all in flight when it does.
    await Promise.race(calls);
    releaseTheAnswers();
    const answers = await Promise.all(calls);
    const refused = answers.filter((answer) => answer.isError);
    const refusedIntegration = connected[answers.findIndex((answer) => answer.isError)]!.integration;
    const afterTheBurst = await tool(lead, 'refresh_integration', { integration: refusedIntegration.id });

    expect(refused.map((answer) => answer.text.slice(0, 40))).toEqual([expect.stringMatching(/^error integration_refresh_cooldown:/)]);
    expect(provider.seen).toHaveLength(MAX_CONCURRENT_REFRESHES + 1);
    expect(afterTheBurst.json.health).toBe('ok');
  });

  it('frees the connection when its credential is missing: the next refresh meets the same answer, not a cooldown', async () => {
    const connection = await createConnection();
    const integration = await createIntegration(connection.id);

    const first = await tool(lead, 'refresh_integration', { integration: integration.id });
    const second = await tool(lead, 'refresh_integration', { integration: integration.id });

    expect(first.text).toMatch(/^error secret_not_connected_on_this_device:/);
    expect(second.text).toMatch(/^error secret_not_connected_on_this_device:/);
  });
});

describe('the free text of a connection and of an integration (REST, admin token)', () => {
  const tokenShapedLabel = () => syntheticToken({ shape: 'github', bodyLength: 36 });
  const tokenShapedResource = () => syntheticToken({ shape: 'aws', bodyLength: 16 });
  const integrationsOfOwnProject = async () => (await rest('GET', `/api/integrations?projectId=${OWN_PROJECT_ID}`)).json as { name: string; resource?: string }[];

  it('refuses a connection whose name has the shape of a token, and keeps nothing of it', async () => {
    const label = tokenShapedLabel();

    const answer = await rest('POST', '/api/integration-connections', connectionBody({ name: label }));

    expect(answer.status).toBe(400);
    expect(answer.json).toMatchObject({ error: 'integration_label_is_secret' });
    expect(answer.text.includes(label)).toBe(false);
    expect((await rest('GET', '/api/integration-connections')).json).toEqual([]);
  });

  it('refuses an integration whose name has the shape of a token, and keeps nothing of it', async () => {
    const connection = await createConnection();
    const label = tokenShapedLabel();

    const answer = await rest('POST', '/api/integrations', { projectId: OWN_PROJECT_ID, connectionId: connection.id, name: label });

    expect(answer.status).toBe(400);
    expect(answer.json).toMatchObject({ error: 'integration_label_is_secret' });
    expect(answer.text.includes(label)).toBe(false);
    expect(await integrationsOfOwnProject()).toEqual([]);
  });

  it('refuses an integration whose resource has the shape of a token, and keeps nothing of it', async () => {
    const connection = await createConnection();
    const label = tokenShapedResource();

    const answer = await rest('POST', '/api/integrations', { projectId: OWN_PROJECT_ID, connectionId: connection.id, name: 'Backlog', resource: label });

    expect(answer.status).toBe(400);
    expect(answer.json).toMatchObject({ error: 'integration_label_is_secret' });
    expect(answer.text.includes(label)).toBe(false);
    expect(await integrationsOfOwnProject()).toEqual([]);
  });

  it('refuses an integration whose name is the credential stored for its connection, and answers without the value', async () => {
    const { connection, value } = await connectedIntegration();

    const answer = await rest('POST', '/api/integrations', { projectId: OWN_PROJECT_ID, connectionId: connection.id, name: value });

    expect(answer.status).toBe(400);
    expect(answer.json).toMatchObject({ error: 'integration_label_is_secret' });
    expect(answer.text.includes(value)).toBe(false);
    expect((await integrationsOfOwnProject()).map((integration) => integration.name)).toEqual(['Backlog']);
  });

  it.each([
    ['name', (value: string) => ({ name: value })],
    ['resource', (value: string) => ({ name: 'Second', resource: value })],
  ])('refuses an integration whose %s is the credential this device holds, even when another device marked the shared status missing', async (_label, labelsOf) => {
    const { connection, value } = await connectedIntegration();
    const clearStatus = await clearFromOtherDevice(connection.id);
    const sharedStatus = await sharedStatusOf(connection.id);

    const answer = await rest('POST', '/api/integrations', { projectId: OWN_PROJECT_ID, connectionId: connection.id, ...labelsOf(value) });

    expect(clearStatus).toBe(200);
    expect(sharedStatus.status).toBe('missing');
    expect(answer.status).toBe(400);
    expect(answer.json).toMatchObject({ error: 'integration_label_is_secret' });
    expect(answer.text.includes(value)).toBe(false);
    expect((await integrationsOfOwnProject()).map((integration) => integration.name)).toEqual(['Backlog']);
  });

  it('refuses to record a label while the secret store of this device cannot be reached, whatever the shared status says', async () => {
    const { connection, value } = await connectedIntegration();
    const clearStatus = await clearFromOtherDevice(connection.id);
    const sharedStatus = await sharedStatusOf(connection.id);
    store.status = () => Promise.reject(secretStoreUnavailable('the keychain is locked.'));
    store.read = () => Promise.reject(secretStoreUnavailable('the keychain is locked.'));

    const answer = await rest('POST', '/api/integrations', { projectId: OWN_PROJECT_ID, connectionId: connection.id, name: 'Second', resource: value });

    expect(clearStatus).toBe(200);
    expect(sharedStatus.status).toBe('missing');
    expect(answer.status).toBe(503);
    expect(answer.json).toMatchObject({ error: 'secret_store_unavailable' });
    expect(answer.text.includes(value)).toBe(false);
    expect((await integrationsOfOwnProject()).map((integration) => integration.name)).toEqual(['Backlog']);
  });

  it('refuses to record a label when the keychain confirms the value is there and then cannot read it', async () => {
    const { connection, value } = await connectedIntegration();
    store.read = () => Promise.reject(secretStoreUnavailable('the keychain is locked.'));

    const answer = await rest('POST', '/api/integrations', { projectId: OWN_PROJECT_ID, connectionId: connection.id, name: 'Second', resource: value });

    expect(answer.status).toBe(503);
    expect(answer.json).toMatchObject({ error: 'secret_store_unavailable' });
    expect(answer.text.includes(value)).toBe(false);
    expect((await integrationsOfOwnProject()).map((integration) => integration.name)).toEqual(['Backlog']);
  });

  it('refuses a label equal to the token alone of an email:token credential', async () => {
    const token = makeCanary();
    const { connection } = await connectedIntegration(`utilisateur@exemple.test:${token}`);

    const answer = await rest('POST', '/api/integrations', { projectId: OWN_PROJECT_ID, connectionId: connection.id, name: 'Second', resource: token });

    expect(answer.status).toBe(400);
    expect(answer.json).toMatchObject({ error: 'integration_label_is_secret' });
    expect(answer.text.includes(token)).toBe(false);
    expect((await integrationsOfOwnProject()).map((integration) => integration.name)).toEqual(['Backlog']);
  });

  it('refuses an integration whose resource is the credential stored for its connection, whatever the blanks around it', async () => {
    const { connection, value } = await connectedIntegration();

    const answer = await rest('POST', '/api/integrations', { projectId: OWN_PROJECT_ID, connectionId: connection.id, name: 'Second', resource: value });

    expect(answer.json).toMatchObject({ error: 'integration_label_is_secret' });
    expect(answer.text.includes(value)).toBe(false);
    expect((await integrationsOfOwnProject()).map((integration) => integration.name)).toEqual(['Backlog']);
  });
});

describe('where the credential can appear', () => {
  it('is in the secret store and the request to the provider, and in no answer, table, log line, activity row, diagnostics or database file', async () => {
    const { connection, integration, value } = await connectedIntegration();
    const answers: string[] = [];
    const record = async (answer: Promise<{ text: string }>) => void answers.push((await answer).text);
    provider.behaviour.body = JSON.stringify({ echoedCredential: value });

    await record(tool(lead, 'refresh_integration', { integration: integration.id }));
    await record(tool(lead, 'refresh_integration', { integration: integration.id }));
    await record(tool(lead, 'get_integration_health', { integration: integration.id }));
    await record(tool(lead, 'list_integrations'));
    await record(tool(lead, 'get_integration_health', { integration: 'ghost', token: value }));
    await record(tool(lead, 'refresh_integration', { integration: 'ghost', token: value, authorization: value }));
    await record(rest('GET', '/api/integration-connections'));
    await record(rest('GET', `/api/integrations?projectId=${OWN_PROJECT_ID}`));
    await record(rest('POST', '/api/integration-connections', connectionBody({ name: 'Other', allowedHosts: [value] })));
    await record(rest('POST', '/api/integration-connections', connectionBody({ name: 'Strict', token: value })));
    await record(rest('POST', '/api/integrations', { projectId: OWN_PROJECT_ID, connectionId: connection.id, name: 'Dup', credential: value }));
    await record(rest('POST', '/api/integrations', { projectId: OWN_PROJECT_ID, connectionId: connection.id, name: value }));
    await record(rest('POST', '/api/integrations', { projectId: OWN_PROJECT_ID, connectionId: connection.id, name: 'Valid', resource: value }));
    provider.behaviour.status = 401;
    monotonicNow += COOLDOWN_MS;
    await record(tool(lead, 'refresh_integration', { integration: integration.id }));
    const activity = (await rest('GET', '/api/activity?limit=200')).text;
    const diagnostics = (await rest('GET', '/api/diagnostics')).text;
    const everyTable = (fixture.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
      .map(({ name }) => JSON.stringify(fixture.db.prepare(`SELECT * FROM "${name}"`).all()));
    const databaseFile = (fixture.db.prepare('PRAGMA database_list').all() as { file: string }[])[0]!.file;
    const databaseBytes = [databaseFile, `${databaseFile}-wal`, `${databaseFile}-shm`].flatMap((path) => {
      try { return [readFileSync(path).toString('latin1')]; } catch { return []; }
    });

    const everywhere = [...answers, activity, diagnostics, ...everyTable, ...recentLogLines(), ...databaseBytes].join('\n');
    expect(store.valueOf({ kind: 'connection', id: connection.id }, TOKEN_SECRET)).toBe(value);
    expect(provider.seen.every((request) => request.authorization === `Bearer ${value}`)).toBe(true);
    expect(everywhere.includes(value)).toBe(false);
    expect(everywhere.includes(Buffer.from(value).toString('base64'))).toBe(false);
    expect(activity).toContain('refresh_integration');
  });
});
