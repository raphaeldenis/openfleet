import { OpenFleetError, type IntegrationView, type Session } from '@openfleet/shared';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { IntegrationService } from '../integrations/integrationService.js';
import { ok } from './toolResults.js';

const MAX_ID_CHARS = 128;

/** An integration as an agent reads it: ids, the status of its credential and its typed health. No host, no url, no value. */
export const integrationToolView = (integration: IntegrationView) => ({
  id: integration.id, project_id: integration.projectId, connection_id: integration.connectionId, name: integration.name, provider: integration.provider,
  ...(integration.resource !== undefined && { resource: integration.resource }),
  ...(integration.resourceProblem !== undefined && { resource_problem: integration.resourceProblem }),
  credential: integration.credential, ...(integration.credentialChecked !== undefined && { credential_checked: integration.credentialChecked }), health: integration.health, ...(integration.healthDetail !== undefined && { health_detail: integration.healthDetail }), ...(integration.checkedAt !== undefined && { checked_at: integration.checkedAt }),
});

const integrationParameter = z.string().min(1).max(MAX_ID_CHARS).describe('The integration id (id in list_integrations)');

export interface IntegrationToolDeps {
  integrations: Pick<IntegrationService, 'list' | 'healthOf' | 'refresh'>;
  caller: Session;
}

/**
 * The agent side of the integrations: read what exists, read the last health, ask for a fresh probe.
 * No tool creates a connection, names a host or a url, sets a credential or returns one: a human does that in the desktop app.
 */
export function registerIntegrationTools(server: McpServer, { integrations, caller }: IntegrationToolDeps): void {
  const projectIdOfCaller = (): string => {
    if (caller.projectId === undefined) throw new OpenFleetError('project_not_found', 'your session belongs to no project.');
    return caller.projectId;
  };

  server.registerTool('list_integrations', {
    description: 'The integrations of your project: id, name, provider, whether its credential is "stored" or "missing" on this device (credential_checked is false when the keychain of this device did not answer and the status is the shared one), and its last recorded health (ok, auth_failed, unreachable, rate_limited, not_found, or unknown until a check records one; not_found comes with health_detail "repository or scope missing"). resource_problem "not_a_project_key" means the recorded resource is not a Jira project key, so no default query is run for it. Never returns a credential.',
    inputSchema: {},
  }, async () => ok({ integrations: (await integrations.list(projectIdOfCaller())).map(integrationToolView) }));

  server.registerTool('get_integration_health', {
    description: 'The last recorded health of one integration and the time it was checked; credential_checked is false when the keychain of this device did not answer and the credential status is the shared one. Reads what the last check stored (a refresh, or the daemon\'s periodic poll of a Jira Cloud integration) and calls no provider.',
    inputSchema: { integration: integrationParameter },
  }, async ({ integration }) => ok(integrationToolView(await integrations.healthOf(projectIdOfCaller(), integration))));

  server.registerTool('refresh_integration', {
    description: 'Asks the provider once whether the credential still works and records the typed result (ok, auth_failed, unreachable, rate_limited, not_found); credential_checked is false when the keychain of this device did not answer and the credential status is the shared one. Refused during the cooldown of the previous refresh. The answer of the provider is never returned.',
    inputSchema: { integration: integrationParameter },
  }, async ({ integration }) => ok(integrationToolView(await integrations.refresh(projectIdOfCaller(), integration))));
}
