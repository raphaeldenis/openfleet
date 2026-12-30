import type { Session } from '@openfleet/shared';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { MAX_QUERY_CHARS, MAX_QUERY_TERMS, MAX_SEARCH_RESULTS } from '../notes/ftsQuery.js';
import { searchEverything, type SearchSources } from '../search/unifiedSearch.js';
import { guardedFor, refuse } from './toolResults.js';

export function registerSearchTools(server: McpServer, { sources, caller }: { sources: SearchSources; caller: Session }): void {
  const guarded = guardedFor(caller);

  server.registerTool('unified_search', {
    description: `Search your project by one query: notes (full text of title and body), playbooks, tables and the project itself (by name). At most ${MAX_QUERY_CHARS} characters and ${MAX_QUERY_TERMS} terms; `
      + `returns one list of {type, id, title, projectId}, a note with a short excerpt, a playbook with agentLocked, never full bodies, capped at ${MAX_SEARCH_RESULTS} results`,
    inputSchema: { query: z.string() },
  }, async ({ query }) => {
    const { projectId } = caller;
    if (!projectId) return refuse('project_not_found', 'this session has no project');
    return guarded(() => searchEverything(sources, { query, scope: { projectId } }));
  });
}
