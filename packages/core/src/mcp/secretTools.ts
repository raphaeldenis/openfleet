import { OpenFleetError, type Session } from '@openfleet/shared';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SECRET_NAME } from '../playbooks/kernel/secretName.js';
import type { PlaybookRecord } from '../playbooks/playbookRepository.js';
import type { PlaybookService } from '../playbooks/playbookService.js';
import type { SecretService } from '../secrets/secretService.js';
import { ok } from './toolResults.js';

const MAX_ID_CHARS = 128;

export interface SecretToolDeps {
  secrets: Pick<SecretService, 'statusesOf' | 'clear'>;
  playbooks: Pick<PlaybookService, 'getInProject'>;
  caller: Session;
}

/**
 * The agent side of the secrets of playbooks: it learns whether a secret is stored and it can clear one. No tool sets a value and none returns one:
 * a value is set by a human in the desktop app and resolved by the daemon for the length of a step.
 */
export function registerSecretTools(server: McpServer, { secrets, playbooks, caller }: SecretToolDeps): void {
  const playbookOf = (reference: string): PlaybookRecord => {
    if (caller.projectId === undefined) throw new OpenFleetError('project_not_found', 'your session belongs to no project.');
    return playbooks.getInProject(caller.projectId, reference);
  };

  server.registerTool('list_playbook_secret_statuses', {
    description: 'The secrets a playbook declares, each as "stored" (a value is on this device) or "missing". Never returns a value; a human sets values in the desktop app.',
    inputSchema: { playbook_id: z.string().min(1).max(MAX_ID_CHARS).describe('The playbook whose secrets to list') },
  }, async ({ playbook_id }) => {
    const { id } = playbookOf(playbook_id);
    const statuses = secrets.statusesOf({ kind: 'playbook', id }).map(({ name, status }) => ({ name, status }));
    return ok({ playbook_id: id, statuses });
  });

  server.registerTool('clear_playbook_secret', {
    description: 'Removes the value of one secret of a playbook from this device; clearing a secret that holds no value succeeds. Only a human can set it again, in the desktop app.',
    inputSchema: {
      playbook_id: z.string().min(1).max(MAX_ID_CHARS).describe('The playbook that declares the secret'),
      name: z.string().regex(SECRET_NAME).max(MAX_ID_CHARS).describe('The declared name of the secret'),
    },
  }, async ({ playbook_id, name }) => {
    const { id, agentLocked } = playbookOf(playbook_id);
    if (agentLocked) throw new OpenFleetError('playbook_locked', 'this playbook is locked: only the desktop app writes to it.', { hint: 'Ask the human to clear the secret or unlock the playbook.' });
    const { status } = await secrets.clear({ kind: 'playbook', id }, name);
    return ok({ playbook_id: id, name, status });
  });
}
