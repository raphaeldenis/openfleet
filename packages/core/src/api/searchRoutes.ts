import { z } from 'zod';
import { searchEverything, type SearchSources } from '../search/unifiedSearch.js';
import { json, queryParams, type Router } from './router.js';

const SearchQuerySchema = z.object({ q: z.string() });

/** The search of the human, over every project: under /api behind the admin token. */
export function registerSearchRoutes(router: Router, sources: SearchSources): void {
  router.add('GET', '/api/search', ({ req, res }) => {
    const { q } = SearchQuerySchema.parse(queryParams(req));
    json(res, 200, searchEverything(sources, { query: q, scope: 'every_project' }));
  });
}
