import { OpenFleetError } from '@openfleet/shared';
import { MAX_QUERY_CHARS, MAX_QUERY_TERMS, MAX_SEARCH_RESULTS, buildFtsQuery, queryTerms } from '../notes/ftsQuery.js';
import type { NoteRepository } from '../notes/noteRepository.js';
import type { PlaybookService } from '../playbooks/playbookService.js';
import type { ProjectRecord, ProjectRepository } from '../projects/projectRepository.js';
import type { DataStoreRepository } from '../stores/dataStoreRepository.js';

const MAX_EXCERPT_CHARS = 240;

export type SearchHit =
  | { type: 'project' | 'table'; id: string; title: string; projectId: string }
  | { type: 'playbook'; id: string; title: string; projectId: string; agentLocked: boolean }
  | { type: 'note'; id: string; title: string; projectId: string; excerpt: string };

export interface SearchAnswer {
  results: SearchHit[];
  count: number;
  truncated: boolean;
}

export interface SearchSources {
  projects: ProjectRepository;
  noteRepo: NoteRepository;
  playbooks?: PlaybookService;
  storeRepo?: DataStoreRepository;
}

/** The projects a search reads: the one named, or every one of them. */
export type SearchScope = { projectId: string } | 'every_project';

const boundedExcerpt = (snippet: string): string => (snippet.length > MAX_EXCERPT_CHARS ? `${snippet.slice(0, MAX_EXCERPT_CHARS - 1)}…` : snippet);

function nameMatcher(query: string): (name: string) => boolean {
  const lowerCaseTerms = queryTerms(query).map((term) => term.toLowerCase());
  return (name) => {
    const lowerCaseName = name.toLowerCase();
    return lowerCaseTerms.every((term) => lowerCaseName.includes(term));
  };
}

function projectsInScope(projects: ProjectRepository, scope: SearchScope): ProjectRecord[] {
  if (scope === 'every_project') return projects.list();
  const project = projects.get(scope.projectId);
  return project ? [project] : [];
}

/** One list of what a query finds: projects, playbooks and tables matched by name, then notes matched by full text. */
export function searchEverything(sources: SearchSources, { query, scope }: { query: string; scope: SearchScope }): SearchAnswer {
  if (query.length > MAX_QUERY_CHARS) throw new OpenFleetError('query_too_long', `query too long (max ${MAX_QUERY_CHARS} characters)`);
  const ftsQuery = buildFtsQuery(query);
  if (ftsQuery.outcome === 'too_many_terms') throw new OpenFleetError('query_too_long', `too many terms in query (max ${MAX_QUERY_TERMS})`);
  if (ftsQuery.outcome === 'blank') return { results: [], count: 0, truncated: false };

  const matchesName = nameMatcher(query);
  const projects = projectsInScope(sources.projects, scope);

  const projectHits: SearchHit[] = projects
    .filter((project) => matchesName(project.name))
    .map((project) => ({ type: 'project', id: project.id, title: project.name, projectId: project.id }));
  const playbookHits: SearchHit[] = projects
    .flatMap((project) => sources.playbooks?.list(project.id) ?? [])
    .filter((playbook) => matchesName(playbook.name))
    .map((playbook) => ({ type: 'playbook', id: playbook.id, title: playbook.name, projectId: playbook.projectId, agentLocked: playbook.agentLocked }));
  const tableHits: SearchHit[] = projects
    .flatMap((project) => sources.storeRepo?.listStores(project.id) ?? [])
    .filter((store) => matchesName(store.displayName))
    .map((store) => ({ type: 'table', id: store.id, title: store.displayName, projectId: store.projectId }));
  const noteHits: SearchHit[] = sources.noteRepo
    .searchExcerpts(ftsQuery.match, { ...(scope === 'every_project' ? {} : scope), limit: MAX_SEARCH_RESULTS + 1 })
    .map(({ id, title, projectId, snippet }) => ({ type: 'note', id, title, projectId, excerpt: boundedExcerpt(snippet) }));

  const allHits = [...projectHits, ...playbookHits, ...tableHits, ...noteHits];
  const results = allHits.slice(0, MAX_SEARCH_RESULTS);
  return { results, count: results.length, truncated: allHits.length > results.length };
}
