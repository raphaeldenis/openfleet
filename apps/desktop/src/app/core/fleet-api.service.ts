import { Injectable } from '@angular/core';
import { DIAGNOSTICS_PATH, DOCS_ROOT_PATH, ToolListSchema, WorkingStateSectionsSchema, isErrorEnvelope } from '@openfleet/shared';
import type {
  ActivityPage, ActivityRow, Approval, CloseHandoffResult, CloseSessionRequest, CreateNoteRequest, CreateProjectRequest, DataStore, DataStoreDetail, DetectedRepository, DiagnosticsDocument, DocsRootView, DsRow, DsRowHistoryEntry, DsView, ErrorEnvelope, EscalationAnswerBody, EscalationView, GovernanceProposalView, HandoffContent, HandoffPreview, HandoffSummary, HandoffTarget, HarnessId, NoteFolder, NoteSummary,
  LawView, ManagerGovernanceWithLawsView, ManagerProfile, ManagerView, NoteVersionSummary, NoteView, OrderTerm, Page, PermissionMode, Project, ReopenMode, RestoreNoteRequest, Session, SessionSpec, SessionTodos,
  RemovedWorktree, ToolSummary, UpdateManager, UpdateNoteRequest, UpdateProjectRequest, WhereClause, WorkingState, WorktreeList,
} from '@openfleet/shared';
import type { SecretStatusAnswer, TriggerFireView, TriggerPolicy, TriggerRun, TriggerWhen } from '@openfleet/shared';
import { environment } from '../../environments/environment';
import type { PlaybookRunView, PlaybookVersionContent, PlaybookVersionList, PlaybookView, TriggerView } from './playbook-trigger-views';
import { parseActivityPage } from './activity-page-parser';
import { parseCloseHandoffResult, parseHandoffPreview, parseHandoffTarget } from './handoff-response-parser';
import { parseManagerProfile } from './manager-profile-parser';
import { parseProject } from './project-response-parser';
import { parseSessionTodos } from './session-todos-parser';
import { parseTokenUsage, type TokenUsage } from './token-usage';
import { parseUsageDaily, type UsageDailyRow } from './usage-daily-parser';

/** The filters of GET /api/activity; `manager` is the root of a lineage, `since` and `until` are ISO 8601 instants. */
export interface ActivityQueryParams {
  actor?: ActivityRow['actorKind'];
  outcome?: ActivityRow['outcome'];
  action?: string;
  session?: string;
  manager?: string;
  entity?: string;
  since?: string;
  until?: string;
  limit?: number;
  cursor?: string;
}

export type PageRequest =Partial<Pick<Page<unknown>, 'limit' | 'offset'>>;
export type ProposalDecision = { decision: 'approve' } | { decision: 'deny'; reason: string };
type NoteChange = Omit<UpdateNoteRequest, 'projectId'>;
type NoteRestore = Omit<RestoreNoteRequest, 'projectId'>;

const DAEMON_ANSWER_TIMEOUT_MS = 5000;
const LIST_PAGE_LIMIT = 200;

const pageParams = ({ limit, offset }: PageRequest): Record<string, string> => ({
  ...(limit === undefined ? {} : { limit: String(limit) }),
  ...(offset === undefined ? {} : { offset: String(offset) }),
});

function errorCodeOf(body: unknown): string | undefined {
  const isObject = body !== null && typeof body === 'object';
  return isObject && 'error' in body && typeof body.error === 'string' ? body.error : undefined;
}

export class ApiError extends Error {
  // `code` is the REST error body's `error` field (e.g. `not_closed`, `directory_missing`) when the
  // server sent one — undefined for a response with no JSON body or no recognizable `error` field.
  // `envelope` is the whole body when it is a well-formed error envelope.
  constructor(public readonly status: number, message: string, public readonly code?: string, public readonly envelope?: ErrorEnvelope) {
    super(message);
  }
}

// A close waits up to the daemon's 5 s SIGTERM grace window and may wait on a relaunch in progress; a request that
// outlasts this is lost, and its session must not stay busy for good.
const REQUEST_TIMEOUT_MS = 60_000;
// The daemon lets git delete a worktree for 10 minutes, after the reads it makes first.
const WORKTREE_REMOVAL_TIMEOUT_MS = 15 * 60_000;

@Injectable({ providedIn: 'root' })
export class FleetApiService {
  async listHandoffs(projectId: string): Promise<Page<HandoffSummary>> {
    const items: HandoffSummary[] = [];
    let offset = 0;
    let total = 0;
    do {
      const page = await this.call<Page<HandoffSummary>>(`/api/projects/${encodeURIComponent(projectId)}/handoffs${queryString({ limit: LIST_PAGE_LIMIT, offset })}`);
      items.push(...page.items);
      total = page.total;
      offset += LIST_PAGE_LIMIT;
    } while (offset < total);
    return { items, total: items.length, limit: LIST_PAGE_LIMIT, offset: 0 };
  }
  // ponytail: fetch over HttpClient — no interceptors needed yet
  /** The authenticated request every call above is made of, for the services that live in a lazy chunk of their own. */
  async call<T>(path: string, init: RequestInit = {}, { timeoutMs = REQUEST_TIMEOUT_MS }: { timeoutMs?: number } = {}): Promise<T> {
    const requestTimeout = AbortSignal.timeout(timeoutMs);
    const abortsOnCallerOrTimeout = init.signal ? AbortSignal.any([init.signal, requestTimeout]) : requestTimeout;
    const response = await fetch(`${environment.apiUrl}${path}`, {
      ...init,
      signal: abortsOnCallerOrTimeout,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${environment.adminToken}`, ...(init.headers ?? {}) },
    });
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => undefined);
      const code = errorCodeOf(body);
      const envelope = isErrorEnvelope(body) ? body : undefined;
      throw new ApiError(response.status, `${init.method ?? 'GET'} ${path} → ${response.status}`, code, envelope);
    }
    return (await response.json()) as T;
  }
  private async listAllPages<T>(path: string, params: Record<string, string>): Promise<Page<T>> {
    const items: T[] = [];
    let total = 0;
    do {
      const page = await this.call<Page<T>>(`${path}${queryString({ ...params, limit: LIST_PAGE_LIMIT, offset: items.length })}`);
      items.push(...page.items);
      total = page.total ?? 0;
      if (page.items.length === 0) break;
    } while (items.length < total);
    return { items, total: Math.max(total, items.length), limit: LIST_PAGE_LIMIT, offset: 0 };
  }
  private post<T>(path: string, body: unknown): Promise<T> { return this.call<T>(path, { method: 'POST', body: JSON.stringify(body) }); }
  private patch<T>(path: string, body: unknown): Promise<T> { return this.call<T>(path, { method: 'PATCH', body: JSON.stringify(body) }); }
  private put<T>(path: string, body: unknown): Promise<T> { return this.call<T>(path, { method: 'PUT', body: JSON.stringify(body) }); }

  // Rejects when the daemon has not answered within `timeoutMs`, so a daemon that accepts the
  // connection and never replies counts as unreachable instead of hanging its caller.
  private async getWithin<T>(path: string, timeoutMs: number): Promise<T> {
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), timeoutMs);
    const hasTimedOut = new Promise<never>((_resolve, reject) =>
      controller.signal.addEventListener('abort', () => reject(new ApiError(0, `GET ${path} → no answer within ${timeoutMs} ms`))),
    );
    try {
      return await Promise.race([this.call<T>(path, { signal: controller.signal }), hasTimedOut]);
    } finally {
      clearTimeout(abortTimer);
    }
  }

  async health(): Promise<{ ok: true; version?: string }> {
    const body = await this.getWithin<{ ok?: boolean; version?: unknown } | null>('/health', DAEMON_ANSWER_TIMEOUT_MS);
    if (body?.ok !== true) throw new ApiError(200, 'GET /health → the daemon does not report itself ok');
    const reportedVersion = typeof body.version === 'string' && body.version !== '' ? body.version : undefined;
    return { ok: true, version: reportedVersion };
  }
  diagnostics() { return this.call<DiagnosticsDocument>(DIAGNOSTICS_PATH); }
  /** A trigger as it stands: its title shows in the banner of a `notify` trigger, its revision and digest are what arming reviews. */
  getTrigger(triggerId: string) { return this.call<TriggerView>(triggerPath(triggerId)); }
  listSessions() { return this.getWithin<Session[]>('/api/sessions', DAEMON_ANSWER_TIMEOUT_MS); }
  models() { return this.call<Record<string, string>>('/api/models'); }
  availableModels() { return this.call<{ models: string[] }>('/api/models/available'); }
  saveModels(patch: Record<string, string>) { return this.put<{ models: Record<string, string> }>('/api/models', patch); }
  createSession(spec: Partial<SessionSpec> & { directory: string; name: string; repoPath?: string; branchName?: string }) { return this.post<Session>('/api/sessions', spec); }
  createManagerSession(spec: { directory: string; name: string; emoji?: string; model?: string; harness?: HarnessId; permissionMode?: PermissionMode; projectId?: string; pulseSeconds?: number; childrenCap: number; mission: string; attended?: boolean }) {
    return this.post<Session>('/api/sessions', {
      directory: spec.directory, name: spec.name, emoji: spec.emoji, model: spec.model,
      harness: spec.harness, permissionMode: spec.permissionMode, projectId: spec.projectId,
      ...(spec.attended === true ? { attended: true } : {}),
      manager: { pulseSeconds: spec.pulseSeconds, childrenCap: spec.childrenCap, mission: spec.mission },
    });
  }
  pulseNow(sessionId: string) { return this.post<{ pulsed: boolean; coalesced?: boolean }>(`/api/managers/${sessionId}/pulse`, {}); }
  sendMessage(id: string, body: string, messageId?: string) { return this.post<{ status: 'delivered' | 'queued'; messageId: string }>(`/api/sessions/${id}/messages`, { body, messageId }); }
  sendInput(id: string, data: string) { return this.post(`/api/sessions/${id}/input`, { data }); }
  resize(id: string, cols: number, rows: number) { return this.post(`/api/sessions/${id}/resize`, { cols, rows }); }
  async closeSession(id: string, request: CloseSessionRequest = {}): Promise<{ handoff?: CloseHandoffResult }> {
    const answer = await this.post<{ handoff?: unknown } | undefined>(`/api/sessions/${id}/close`, request);
    const handoff = parseCloseHandoffResult(answer?.handoff);
    return handoff ? { handoff } : {};
  }
  updateModel(id: string, model: string) { return this.post<{ status: 'relaunching' | 'deferred' }>(`/api/sessions/${id}/model`, { model }); }
  updatePermissionMode(id: string, mode: PermissionMode) { return this.post<{ status: 'relaunching' | 'deferred' }>(`/api/sessions/${id}/permission-mode`, { mode }); }
  renameSession(id: string, patch: { name?: string; emoji?: string }) { return this.patch<Session>(`/api/sessions/${id}`, patch); }
  reopenSession(id: string, mode: ReopenMode = 'resume') { return this.post<Session>(`/api/sessions/${id}/reopen`, { mode }); }
  async getManagerProfile(id: string): Promise<ManagerProfile> {
    const path = `/api/managers/${encodeURIComponent(id)}`;
    const profile = parseManagerProfile(await this.call<unknown>(path));
    if (!profile) throw new ApiError(200, `GET ${path} → unreadable manager profile`);
    return profile;
  }
  updateManager(id: string, patch: UpdateManager) { return this.patch<ManagerView>(`/api/managers/${encodeURIComponent(id)}`, patch); }
  async getSessionTodos(id: string): Promise<SessionTodos> {
    const path = `/api/sessions/${encodeURIComponent(id)}/todos`;
    const todos = parseSessionTodos(await this.call<unknown>(path));
    if (!todos) throw new ApiError(200, `GET ${path} → unreadable todo list`);
    return todos;
  }
  /** The input and output tokens the session has used; null when the daemon holds no usage for it. */
  async getSessionUsage(id: string): Promise<TokenUsage | null> {
    return parseTokenUsage(await this.call<unknown>(`/api/sessions/${encodeURIComponent(id)}/usage`));
  }
  /** The input and output tokens the sessions of the project have used on the current UTC day; null when none has usage today. */
  async getProjectUsageToday(projectId: string): Promise<TokenUsage | null> {
    return parseTokenUsage(await this.call<unknown>(`/api/projects/${encodeURIComponent(projectId)}/usage/today`));
  }
  /** The usage buckets (day, model, session) of the ledger inside the UTC days given; empty while usage ingestion is off. */
  async getDailyUsage({ fromDayUtc, toDayUtc }: { fromDayUtc?: string; toDayUtc?: string }): Promise<UsageDailyRow[]> {
    const path = `/api/usage/daily${queryString({ from: fromDayUtc, to: toDayUtc })}`;
    const rows = parseUsageDaily(await this.call<unknown>(path));
    if (!rows) throw new ApiError(200, `GET ${path} → unreadable usage`);
    return rows;
  }
  /** The MCP tools of the server with their domain and category. */
  async listTools(): Promise<ToolSummary[]> {
    const path = '/api/tools';
    const parsed = ToolListSchema.safeParse(await this.call<unknown>(path));
    if (!parsed.success) throw new ApiError(200, `GET ${path} → unreadable tools`);
    return parsed.data.items;
  }
  /** One page of the activity log, newest first, narrowed by the filters; pass the previous page's `nextCursor` to read the one after. */
  async listActivity(query: ActivityQueryParams): Promise<ActivityPage> {
    const path = `/api/activity${queryString({ ...query })}`;
    const page = parseActivityPage(await this.call<unknown>(path));
    if (!page) throw new ApiError(200, `GET ${path} → unreadable activity`);
    return page;
  }
  /** The last working state the session wrote, kept after it closes; undefined when it never wrote one. */
  async getWorkingState(id: string): Promise<WorkingState | undefined> {
    const path = `/api/sessions/${encodeURIComponent(id)}/working-state`;
    const body = await this.call<unknown>(path).catch((error: unknown) => {
      const hasNeverWrittenState = error instanceof ApiError && error.code === 'no_state';
      if (hasNeverWrittenState) return undefined;
      throw error;
    });
    if (body === undefined) return undefined;
    const sections = WorkingStateSectionsSchema.safeParse(body);
    const { sessionId, updatedAt, fleetChangedAt } = body as Partial<WorkingState>;
    const hasStamps = typeof sessionId === 'string' && typeof updatedAt === 'string';
    if (!sections.success || !hasStamps) throw new ApiError(200, `GET ${path} → unreadable working state`);
    return { ...sections.data, sessionId, updatedAt, ...(typeof fleetChangedAt === 'string' ? { fleetChangedAt } : {}) };
  }
  async getHandoffPreview(id: string): Promise<HandoffPreview> {
    const path = `/api/sessions/${encodeURIComponent(id)}/handoff-preview`;
    const preview = parseHandoffPreview(await this.call<unknown>(path));
    if (!preview) throw new ApiError(200, `GET ${path} → unreadable handoff preview`);
    return preview;
  }
  /** Writes the handoff file of the session from the given sections; returns where the daemon wrote it, relative to the docs folder. */
  async saveHandoff(id: string, sections: HandoffContent): Promise<{ relativePath: string }> {
    const path = `/api/sessions/${encodeURIComponent(id)}/handoff`;
    const answer = await this.post<{ relativePath?: unknown } | null>(path, sections);
    const relativePath = answer?.relativePath;
    if (typeof relativePath !== 'string') throw new ApiError(200, `POST ${path} → unreadable handoff save answer`);
    return { relativePath };
  }
  async getHandoffTarget(id: string): Promise<HandoffTarget> {
    const path = `/api/sessions/${encodeURIComponent(id)}/handoff-target`;
    const target = parseHandoffTarget(await this.call<unknown>(path));
    if (!target) throw new ApiError(200, `GET ${path} → unreadable handoff target`);
    return target;
  }
  decide(id: string, behavior: 'allow' | 'deny') { return this.post<Approval>(`/api/approvals/${id}/decide`, { behavior }); }
  decideProposal(id: string, decision: ProposalDecision) { return this.post<GovernanceProposalView>(`/api/governance/proposals/${encodeURIComponent(id)}/decide`, decision); }
  answerEscalation(id: string, body: EscalationAnswerBody) { return this.post<EscalationView>(`/api/escalations/${encodeURIComponent(id)}/answer`, body); }
  retryEscalationHandover(id: string) { return this.post<EscalationView>(`/api/escalations/${encodeURIComponent(id)}/retry-handover`, {}); }
  getManagerGovernance(managerId: string) { return this.call<ManagerGovernanceWithLawsView>(`/api/managers/${encodeURIComponent(managerId)}/governance`); }
  editLaw({ lawId, text, expectedRevision }: { lawId: string; text: string; expectedRevision: number }) {
    return this.patch<LawView>(`/api/governance/laws/${encodeURIComponent(lawId)}`, { text, expectedRevision });
  }
  withdrawLaw({ lawId, expectedRevision }: { lawId: string; expectedRevision: number }) {
    return this.post<LawView>(`/api/governance/laws/${encodeURIComponent(lawId)}/withdraw`, { expectedRevision });
  }

  private noteUrl(noteId: string, suffix = '', query: Record<string, string> = {}): string {
    const queryString = new URLSearchParams(query).toString();
    const path = `/api/notes/${encodeURIComponent(noteId)}${suffix}`;
    return queryString ? `${path}?${queryString}` : path;
  }
  listProjects(page?: PageRequest) {
    return page ? this.call<Page<Project>>(`/api/projects?${new URLSearchParams(pageParams(page))}`) : this.listAllPages<Project>('/api/projects', {});
  }
  async createProject(request: CreateProjectRequest): Promise<Project> {
    return this.readProject('POST', '/api/projects', await this.post<unknown>('/api/projects', request));
  }
  async updateProject(projectId: string, patch: UpdateProjectRequest): Promise<Project> {
    const path = `/api/projects/${encodeURIComponent(projectId)}`;
    return this.readProject('PATCH', path, await this.patch<unknown>(path, patch));
  }
  private readProject(method: string, path: string, payload: unknown): Project {
    const project = parseProject(payload);
    if (!project) throw new ApiError(200, `${method} ${path} → unreadable project`);
    return project;
  }
  detectRepository(repositoryPath: string) {
    return this.post<DetectedRepository>('/api/projects/detect', { repositoryPath });
  }
  async getDocsRoot(projectName?: string): Promise<DocsRootView> {
    return this.readDocsRoot('GET', await this.call<unknown>(`${DOCS_ROOT_PATH}${queryString({ projectName })}`));
  }
  async saveDocsRoot(root: string): Promise<DocsRootView> {
    return this.readDocsRoot('PATCH', await this.patch<unknown>(DOCS_ROOT_PATH, { root }));
  }
  private readDocsRoot(method: string, payload: unknown): DocsRootView {
    const view = payload as Partial<DocsRootView> | null;
    const isReadable = typeof view?.root === 'string' && typeof view.isDefault === 'boolean';
    if (!isReadable) throw new ApiError(200, `${method} ${DOCS_ROOT_PATH} → unreadable docs root`);
    return view as DocsRootView;
  }
  async listWorktrees(projectId: string): Promise<WorktreeList> {
    const path = `/api/projects/${encodeURIComponent(projectId)}/worktrees`;
    const list = await this.call<WorktreeList | undefined>(path);
    if (!Array.isArray(list?.items)) throw new ApiError(200, `GET ${path} → unreadable worktree list`);
    return list;
  }
  removeWorktree(projectId: string, worktreePath: string) {
    return this.call<RemovedWorktree>(`/api/projects/${encodeURIComponent(projectId)}/worktrees${queryString({ path: worktreePath })}`, { method: 'DELETE' }, { timeoutMs: WORKTREE_REMOVAL_TIMEOUT_MS });
  }
  listNotes(projectId: string, page: PageRequest = {}) { return this.call<Page<NoteSummary>>(`/api/notes?${new URLSearchParams({ projectId, ...pageParams(page) })}`); }
  listNotesInFolder(projectId: string, folder: NoteFolder) { return this.listAllPages<NoteSummary>('/api/notes', { projectId, folder }); }
  getNote(projectId: string, noteId: string) { return this.call<NoteView>(this.noteUrl(noteId, '', { projectId })); }
  createNote(note: CreateNoteRequest) { return this.post<NoteView>('/api/notes', note); }
  updateNote(projectId: string, noteId: string, change: NoteChange) { return this.patch<NoteView>(this.noteUrl(noteId), { projectId, ...change }); }
  listNoteVersions(projectId: string, noteId: string, page: PageRequest = {}) {
    return this.call<Page<NoteVersionSummary>>(this.noteUrl(noteId, '/versions', { projectId, ...pageParams(page) }));
  }
  /** Revisions are numbered from 1 and listed oldest first, so revision `rev` sits at offset `rev - 1`; '' when it is not there. */
  async noteRevisionAuthor(projectId: string, noteId: string, rev: number): Promise<string> {
    const { items } = await this.listNoteVersions(projectId, noteId, { limit: 1, offset: rev - 1 });
    return items.find((version) => version.rev === rev)?.author ?? '';
  }
  restoreNoteVersion(projectId: string, noteId: string, restore: NoteRestore) {
    return this.post<NoteView>(this.noteUrl(noteId, '/restore'), { projectId, ...restore });
  }
  // --- Data stores (Tables screen, P3-T18) ---
  listDataStores(projectId: string) { return this.listAllPages<DataStore>('/api/data-stores', { projectId }); }
  createDataStore(body: { projectId: string; displayName: string }) { return this.post<DataStore>('/api/data-stores', body); }
  getDataStore(scope: StoreScope) { return this.call<DataStoreDetail>(`${storePath(scope.storeId)}${queryString({ projectId: scope.projectId })}`); }
  queryDataStore(query: StoreScope & { where?: WhereClause[]; orderBy?: OrderTerm[]; limit?: number; offset?: number }) {
    const { storeId, where, orderBy, ...rest } = query;
    const params = { ...rest, where: where && JSON.stringify(where), orderBy: orderBy && JSON.stringify(orderBy) };
    return this.call<Page<DsRow>>(`${storePath(storeId)}/rows${queryString(params)}`);
  }
  insertRows(request: StoreScope & { rows: Record<string, unknown>[] }) {
    return this.post<{ items: DsRow[] }>(`${storePath(request.storeId)}/rows`, { projectId: request.projectId, rows: request.rows });
  }
  updateRows(request: StoreScope & { updates: { rowId: string; patch: Record<string, unknown>; expectedRev?: number }[] }) {
    return this.patch<{ items: DsRow[] }>(`${storePath(request.storeId)}/rows`, { projectId: request.projectId, updates: request.updates });
  }
  listRowChanges(request: StoreScope & { rowId: string; limit?: number }) {
    const params = { projectId: request.projectId, limit: request.limit };
    return this.call<{ items: DsRowHistoryEntry[]; total: number }>(`${storePath(request.storeId)}/rows/${encodeURIComponent(request.rowId)}/changes${queryString(params)}`);
  }
  listViews(scope: StoreScope) { return this.call<{ items: DsView[] }>(`${storePath(scope.storeId)}/views${queryString({ projectId: scope.projectId })}`); }
  // --- end data stores ---
  // --- Playbooks and triggers (read side, UI-PBK-TRG01) ---
  listPlaybooks(projectId: string) { return this.call<PlaybookView[]>(`/api/playbooks${queryString({ projectId })}`); }
  listPlaybookVersions(playbookId: string) { return this.call<PlaybookVersionList>(`${playbookPath(playbookId)}/versions`); }
  getPlaybookVersion(playbookId: string, rev: number) { return this.call<PlaybookVersionContent>(`${playbookPath(playbookId)}/versions/${rev}`); }
  restorePlaybookVersion({ playbookId, rev, expectedRev }: { playbookId: string; rev: number; expectedRev: number }) {
    return this.post<PlaybookView>(`${playbookPath(playbookId)}/versions/${rev}/restore`, { expectedRev });
  }
  /** Starts a run with the inputs given; the daemon refuses an unapproved playbook and answers 202 while the run goes on. */
  runPlaybook(playbookId: string, inputs?: Record<string, unknown>) {
    return this.post<PlaybookRunView>(`${playbookPath(playbookId)}/run`, inputs === undefined ? {} : { inputs });
  }
  /** The runs of a playbook, oldest first. */
  listPlaybookRuns(playbookId: string) { return this.call<PlaybookRunView[]>(`/api/playbook-runs${queryString({ playbookId })}`); }
  getPlaybookRun(runId: string) { return this.call<PlaybookRunView>(`/api/playbook-runs/${encodeURIComponent(runId)}`); }
  /** Whether this device holds the value of a declared secret; the value itself never travels. */
  getPlaybookSecretStatus(playbookId: string, name: string) {
    return this.call<SecretStatusAnswer>(`/api/secrets/playbook/${encodeURIComponent(playbookId)}/${encodeURIComponent(name)}`);
  }
  listTriggers(projectId: string) { return this.call<TriggerView[]>(`/api/triggers${queryString({ projectId })}`); }
  /** A playbook with no cells; the daemon names it when no name is given. */
  createPlaybook(body: { projectId: string; name?: string }) { return this.post<PlaybookView>('/api/playbooks', body); }
  /** A new trigger is never armed. The answer carries no `reviewDigest`: read the list again before showing it. */
  createTrigger(body: { projectId: string; ownerManagerId: string | null; title?: string; when?: TriggerWhen; conditions?: Record<string, unknown>[]; run?: TriggerRun; policy?: TriggerPolicy }) {
    return this.post<TriggerView>('/api/triggers', body);
  }
  /** Replaces the title, the policy and, when given, the WHEN, the conditions, the RUN and the owner of a trigger the screen read at `expectedRev`; the daemon clears the arming. */
  updateTrigger({ triggerId, expectedRev, changes }: {
    triggerId: string; expectedRev: number;
    changes: { title?: string; policy?: TriggerPolicy; when?: TriggerWhen; conditions?: Record<string, unknown>[]; run?: TriggerRun; ownerManagerId?: string | null };
  }) {
    return this.put<TriggerView>(triggerPath(triggerId), { expectedRev, ...changes });
  }
  /** Arms the revision the human reviewed; the proof of the human gesture travels in a header, never the digest. */
  armTrigger({ triggerId, approvedRev, humanProof }: { triggerId: string; approvedRev: number; humanProof: string }) {
    return this.call<TriggerView>(`${triggerPath(triggerId)}/arm`, { method: 'POST', body: JSON.stringify({ approvedRev }), headers: { 'x-human-proof': humanProof } });
  }
  disarmTrigger(triggerId: string) { return this.post<TriggerView>(`${triggerPath(triggerId)}/disarm`, {}); }
  async listTriggerFires(triggerId: string): Promise<TriggerFireView[]> {
    return (await this.call<{ fires: TriggerFireView[] }>(`/api/triggers/${encodeURIComponent(triggerId)}/fires`)).fires;
  }
  // --- end playbooks and triggers ---
}

const triggerPath = (triggerId: string) => `/api/triggers/${encodeURIComponent(triggerId)}`;
const playbookPath = (playbookId: string) => `/api/playbooks/${encodeURIComponent(playbookId)}`;

// --- Data stores (Tables screen, P3-T18) ---
export interface StoreScope { projectId: string; storeId: string }

const storePath = (storeId: string) => `/api/data-stores/${encodeURIComponent(storeId)}`;

function queryString(params: Record<string, string | number | undefined>): string {
  const presentParams = Object.entries(params).filter((entry): entry is [string, string | number] => entry[1] !== undefined);
  const search = new URLSearchParams(presentParams.map(([key, value]) => [key, String(value)]));
  return presentParams.length > 0 ? `?${search}` : '';
}
// --- end data stores ---
