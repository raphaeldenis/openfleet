import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { HTTP_STATUS_BY_KIND, OpenFleetError, type DiagnosticsDocument, type ManagerBaseView } from '@openfleet/shared';
import type { RaisedDiskAlert } from '../diskGuard/diskGuard.js';
import type { EventBus } from '../events/eventBus.js';
import type { ApprovalService } from '../governance/approvalService.js';
import { tokensMatch } from '../ids.js';
import { log } from '../logger.js';
import type { ManagerService } from '../managers/managerService.js';
import type { PulseScheduler } from '../managers/pulseScheduler.js';
import type { ModelTable } from '../models.js';
import type { DocsFolderService } from '../notes/docsFolderService.js';
import type { NoteRepository } from '../notes/noteRepository.js';
import type { NoteService } from '../notes/noteService.js';
import type { CommandPolicyHooks } from '../policy/ports.js';
import type { DegradedRegistry } from '../process/degradedRegistry.js';
import { DAEMON_VERSION } from '../version.js';
import { PortInUseError } from '../errors/portInUseError.js';
import type { ProjectRepository } from '../projects/projectRepository.js';
import type { ProjectService } from '../projects/projectService.js';
import type { SessionService } from '../sessions/sessionService.js';
import type { DataStoreRepository } from '../stores/dataStoreRepository.js';
import type { DataStoreService } from '../stores/dataStoreService.js';
import type { TodoTracker } from '../todos/todoTracker.js';
import type { WorkingStateService } from '../workingState/workingStateService.js';
import { ALLOWED_ORIGINS } from './allowedOrigins.js';
import { answerError } from './answerError.js';
import { refuseAttendedChange } from './refuseAttendedChange.js';
import { registerDataStoreRoutes } from './dataStoreRoutes.js';
import type { SessionStartContext } from '../workingState/sessionStartContext.js';
import type { ContextNotice } from '../workingState/contextNotice.js';
import type { HandoverLedger } from '../workingState/handoverLedger.js';
import type { StopRefusal } from '../workingState/stopRefusal.js';
import type { SilentBlockDetector } from '../governance/silentBlockDetector.js';
import { hooksHandler } from './hooksHandler.js';
import { registerDiagnosticsRoutes } from './diagnosticsRoutes.js';
import { registerManagerBaseRoutes } from './managerBaseRoutes.js';
import { registerDocsRootRoutes } from './docsRootRoutes.js';
import type { DocsRootSettings } from '../notes/docsRootSettings.js';
import { registerHandoffRoutes, type HandoffRouteDeps } from './handoffRoutes.js';
import { registerNoteRoutes } from './noteRoutes.js';
import { registerSearchRoutes } from './searchRoutes.js';
import { registerProjectRoutes } from './projectRoutes.js';
import { registerWorktreeRoutes } from './worktreeRoutes.js';
import { registerGovernanceE2eRoutes } from './governanceE2eRoutes.js';
import { registerCommandPolicyRoutes } from './commandPolicyRoutes.js';
import { registerActivityRoutes } from './activityRoutes.js';
import { registerToolRoutes } from './toolRoutes.js';
import { registerSecretRoutes } from './secretRoutes.js';
import { registerIntegrationRoutes } from './integrationRoutes.js';
import type { IntegrationService } from '../integrations/integrationService.js';
import type { IntegrationViewService } from '../integrations/integrationViewService.js';
import type { NonceLedger } from '../secrets/nonceLedger.js';
import type { SecretService } from '../secrets/secretService.js';
import { recordedAsHumanAction } from './recordedAsHumanAction.js';
import type { ActivityRecorder } from '../activity/activityRecorder.js';
import type { ActivityRepository } from '../activity/activityRepository.js';
import { registerReviewFindingsRoutes } from './reviewFindingsRoutes.js';
import { registerUsageRoutes } from './usageRoutes.js';
import type { PerSessionTrailingThrottleOptions } from '../usage/perSessionTrailingThrottle.js';
import type { TranscriptUsageIngestion } from '../usage/transcriptUsageIngestion.js';
import type { UsageLedgerService } from '../usage/usageLedgerService.js';
import type { ReviewFindingsRepository } from '../review/reviewFindingsRepository.js';
import { registerGovernanceRoutes } from './governanceRoutes.js';
import { registerEscalationRoutes } from './escalationRoutes.js';
import type { EscalationService } from '../escalation/escalationService.js';
import type { CommandPolicyService } from '../policy/commandPolicyService.js';
import type { DenialReader } from '../policy/ports.js';
import type { GovernanceQueueService } from '../governance/governanceQueueService.js';
import type { WorktreeService } from '../worktrees/worktreeService.js';
import { registerHandoffPickerRoutes } from './handoffPickerRoutes.js';
import { HandoffSeed } from '../notes/handoffSeed.js';
import { nodeHandoffFileReader } from '../notes/nodeHandoffFileReader.js';
import { registerRestRoutes } from './restHandlers.js';
import { HUMAN_PROOF_HEADER, registerTriggerRoutes } from './triggerRoutes.js';
import type { TriggerService } from '../triggers/triggerService.js';
import { registerPlaybookRoutes } from './playbookRoutes.js';
import type { PlaybookRunning } from './playbookRoutes.js';
import type { PlaybookService } from '../playbooks/playbookService.js';
import type { FireLedger } from '../triggers/fireLedger.js';
import { decodeParams, json, readJson, redactedRequestPath, Router, type Handler } from './router.js';
import { createWsHandler } from './wsHandler.js';
import { createWsTicketStore, type WsTicketStore } from './wsTicketStore.js';

const HOOK_PATH = /^\/hooks\/([^/]+)$/;

export interface ServerDeps {
  host: string; port: number; adminToken: string;
  sessions: SessionService; approvals: ApprovalService; bus: EventBus; modelTable: ModelTable; modelConfigPath: string;
  managers: ManagerService; pulseScheduler: PulseScheduler;
  mcp?: (req: IncomingMessage, res: ServerResponse, body: unknown) => Promise<void>;
  wsCloseGraceMs?: number;
  // Overridable only so a test can inject a controllable clock/TTL; production always mints its own.
  wsTickets?: WsTicketStore;
  // The notes and data-store REST routes exist only when the daemon hands over their services.
  notes?: NoteService; noteRepo?: NoteRepository; docs?: DocsFolderService;
  // Without it the docs-root setting routes do not exist.
  docsRoot?: DocsRootSettings;
  stores?: DataStoreService; storeRepo?: DataStoreRepository; projects?: ProjectRepository;
  // Without it the project routes are read-only: no project is created and no docs folder is set.
  projectService?: ProjectService;
  // Without it the project worktree list and removal routes do not exist.
  worktrees?: WorktreeService;
  // Without it the governance routes do not exist and the snapshot carries no proposals.
  governanceQueue?: GovernanceQueueService;
  // Without it the escalation routes do not exist and the snapshot carries no escalations.
  escalations?: EscalationService;
  // The working-state route, event and snapshot fields exist only when the daemon hands over the service.
  workingStates?: WorkingStateService; workingStateMaxAgeMinutes?: number;
  // Without it the snapshot reports no silent blocks.
  silentBlocks?: SilentBlockDetector;
  // Without it a client that connects hears nothing of a disk alert raised before.
  activeDiskAlert?: () => Promise<RaisedDiskAlert | undefined>;
  // Without it the read-only handoff preview and target routes do not exist.
  handoff?: HandoffRouteDeps;
  // Without it every Stop is answered {}, as before the working state existed.
  stopRefusal?: StopRefusal;
  // Without it every SessionStart is answered {}, as before the working state existed.
  sessionStartContext?: SessionStartContext;
  // Without it no handover is recorded and the handovers route does not exist.
  handoverLedger?: HandoverLedger;
  contextNotice?: ContextNotice;
  /** Present only when the operator enabled the usage ingestion. */
  usageIngestion?: Pick<TranscriptUsageIngestion, 'ingestAtStop'>;
  /** The window in which a session's Stops cause one usage ingestion (one second by default) and the clock, scheduler and timer that drive it. */
  usageIngestionThrottle?: Partial<PerSessionTrailingThrottleOptions>;
  // Without it the daemon reports no degraded state: /health says ok and the snapshot carries no daemonIssues.
  degraded?: DegradedRegistry;
  // Without it PreToolUse is answered {} and a PermissionRequest always opens an approval, as before the command policy.
  commandPolicy?: CommandPolicyHooks;
  // Without it GET /api/activity does not exist and the REST actions of the human are not recorded.
  activity?: { recorder: Pick<ActivityRecorder, 'record'>; reader: Pick<ActivityRepository, 'list'> };
  // Without them the /api/command-policy routes do not exist.
  commandPolicyAdmin?: { policy: CommandPolicyService; denials: DenialReader };
  // Without it the /api/review-findings routes do not exist.
  reviewFindings?: Pick<ReviewFindingsRepository, 'recordSkip' | 'skipsOf' | 'itemsOf'>;
  // Without it the GET /api/usage routes do not exist.
  usageLedger?: Pick<UsageLedgerService, 'dailyUsage'>;
  // Without it GET /api/diagnostics does not exist.
  diagnostics?: () => DiagnosticsDocument;
  // Without it GET /api/manager-base does not exist.
  managerBase?: ManagerBaseView;
  // Without it the todos route, event and snapshot field do not exist and the hooks leave the todo tools alone.
  todos?: TodoTracker;
  // Without it the test-only routes (fake-output) do not exist.
  e2eRoutes?: boolean;
  // Without it the /api/secrets routes do not exist.
  secrets?: { service: Pick<SecretService, 'statusOf' | 'set' | 'clear'>; nonces: Pick<NonceLedger, 'redeem'> };
  // Without it the /api/triggers routes do not exist.
  triggers?: TriggerService;
  triggerFires?: FireLedger;
  // Without it the /api/playbooks routes do not exist.
  playbooks?: PlaybookService;
  // Without it the /api/integration-connections and /api/integrations routes do not exist.
  integrations?: IntegrationService;
  /** The view configurations of the integrations and their approval; the routes exist with `integrations`. */
  integrationViews?: IntegrationViewService;
  /** The approval and the runs of playbooks; without them the approval and run routes do not exist. */
  playbookRunning?: PlaybookRunning;
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Headers', `authorization, content-type, ${HUMAN_PROOF_HEADER}`);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
}

async function handleHookRequest(req: IncomingMessage, res: ServerResponse, hookToken: string, deps: ServerDeps, handleHook: Handler): Promise<void> {
  const session = deps.sessions.byHookToken(hookToken);
  if (!session) return json(res, 200, {});
  const warnAboutTheIgnoredBody = (bytes: number) => log('warn', 'hook body over 1 MiB ignored', undefined, { code: 'hook_body_too_large', sessionId: session.id, bytes });
  const body = await readJson(req, undefined, { skipOversized: true, onSkipped: warnAboutTheIgnoredBody });
  await handleHook({ req, res, params: { hookToken }, body });
}

async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  mcp: NonNullable<ServerDeps['mcp']>,
  sessions: SessionService,
): Promise<void> {
  const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '');
  if (!sessions.byMcpToken(bearer)) throw new OpenFleetError('unauthorized', 'the mcp token is missing or wrong.');
  await mcp(req, res, await readJson(req));
}

function parsedRequestUrl(req: IncomingMessage, host: string): URL {
  try {
    return new URL(req.url ?? '/', `http://${host}`);
  } catch {
    throw new OpenFleetError('invalid_url', 'the request url is invalid.');
  }
}

/** Ends the request with a plain 500 when the error answer itself failed; a response already started is just ended. */
function answerLastResort(res: ServerResponse): void {
  try {
    if (res.headersSent) return void res.end();
    json(res, HTTP_STATUS_BY_KIND.internal, { error: 'internal_error', kind: 'internal', retry: 'later', message: 'the daemon hit an unexpected error.' });
  } catch {
    res.destroy();
  }
}

export async function startServer(deps: ServerDeps): Promise<{ url: string; routes: { method: string; path: string }[]; beginShutdown(): void; close(): Promise<void> }> {
  const wsTickets = deps.wsTickets ?? createWsTicketStore();
  const router = new Router();
  // ponytail: unauthenticated readiness probe for CI/e2e webServer checks, which run before the admin token is known
  let isShuttingDown = false;
  // The probe's 503 is a readiness answer, not an API error: it carries no error envelope. A degraded daemon still
  // answers 200 ok: the app probe treats any other answer as a daemon that does not answer. The issues are counted, not listed: no auth here.
  router.add('GET', '/health', ({ res }) => {
    const issues = deps.degraded?.list().length ?? 0;
    const status = deps.degraded?.status() ?? 'ok';
    const answer = isShuttingDown ? { status: 503, body: { ok: false, status: 'shutting_down' } } : { status: 200, body: { ok: true, version: DAEMON_VERSION, status, issues } };
    json(res, answer.status, answer.body);
  });
  registerRestRoutes(router, { ...deps, wsTickets });
  if (deps.diagnostics) registerDiagnosticsRoutes(router, deps.diagnostics);
  if (deps.managerBase) registerManagerBaseRoutes(router, deps.managerBase);
  if (deps.docsRoot) registerDocsRootRoutes(router, { docsRoot: deps.docsRoot });
  if (deps.projects) registerProjectRoutes(router, { projects: deps.projects, projectService: deps.projectService, storeRepo: deps.storeRepo });
  if (deps.worktrees) registerWorktreeRoutes(router, { worktrees: deps.worktrees });
  if (deps.governanceQueue) registerGovernanceRoutes(router, { governanceQueue: deps.governanceQueue });
  if (deps.escalations) registerEscalationRoutes(router, { escalations: deps.escalations, isManager: (sessionId) => deps.managers.get(sessionId) !== undefined });
  if (deps.commandPolicyAdmin) registerCommandPolicyRoutes(router, deps.commandPolicyAdmin);
  if (deps.activity) registerActivityRoutes(router, { reader: deps.activity.reader });
  if (deps.secrets) registerSecretRoutes(router, { secrets: deps.secrets.service, nonces: deps.secrets.nonces });
  registerToolRoutes(router);
  if (deps.reviewFindings) registerReviewFindingsRoutes(router, { findings: deps.reviewFindings });
  if (deps.usageLedger) registerUsageRoutes(router, { usageLedger: deps.usageLedger, sessions: deps.sessions, projects: deps.projects });
  if (deps.governanceQueue && deps.e2eRoutes) registerGovernanceE2eRoutes(router, { governanceQueue: deps.governanceQueue });
  if (deps.projects && deps.noteRepo) registerHandoffPickerRoutes(router, new HandoffSeed({ projects: deps.projects, notes: deps.noteRepo, files: nodeHandoffFileReader }));
  if (deps.stores && deps.storeRepo) registerDataStoreRoutes(router, { stores: deps.stores, storeRepo: deps.storeRepo });
  if (deps.handoff) registerHandoffRoutes(router, deps.handoff);
  if (deps.triggers && deps.triggerFires) registerTriggerRoutes(router, { triggers: deps.triggers, fires: deps.triggerFires });
  if (deps.playbooks) registerPlaybookRoutes(router, { playbooks: deps.playbooks, running: deps.playbookRunning });
  if (deps.integrations && deps.integrationViews) registerIntegrationRoutes(router, { integrations: deps.integrations, views: deps.integrationViews });
  if (deps.notes && deps.noteRepo && deps.docs) registerNoteRoutes(router, { notes: deps.notes, noteRepo: deps.noteRepo, docs: deps.docs });
  if (deps.projects && deps.noteRepo) registerSearchRoutes(router, { projects: deps.projects, noteRepo: deps.noteRepo, playbooks: deps.playbooks, storeRepo: deps.storeRepo });

  const handleHook = hooksHandler(deps);

  const server = createServer(async (req, res) => {
    applyCorsHeaders(req, res);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    try {
      const url = parsedRequestUrl(req, deps.host);
      // Both /hooks and /mcp resolve their token from the URL/header alone, before touching the body —
      // an unknown hook token or MCP bearer is answered without ever buffering the request into memory.
      const hookMatch = req.method === 'POST' ? HOOK_PATH.exec(url.pathname) : null;
      if (hookMatch) {
        const hookParams = decodeParams(['hookToken'], hookMatch);
        if (!hookParams) throw new OpenFleetError('not_found', 'the route does not exist.');
        return await handleHookRequest(req, res, hookParams.hookToken!, deps, handleHook);
      }
      if (url.pathname === '/mcp' && deps.mcp) return await handleMcpRequest(req, res, deps.mcp, deps.sessions);

      const match = router.match(req.method ?? 'GET', url.pathname);
      if (!match) throw new OpenFleetError('not_found', 'the route does not exist.');
      const isProtected = url.pathname.startsWith('/api/');
      if (isProtected && !tokensMatch(req.headers.authorization ?? '', `Bearer ${deps.adminToken}`)) throw new OpenFleetError('unauthorized', 'the admin token is missing or wrong.');
      const answerTheRequest = async () => {
        const body = await readJson(req);
        refuseAttendedChange(url.pathname, body);
        await match.handler({ req, res, params: match.params, body });
      };
      if (isProtected && deps.activity) await recordedAsHumanAction(deps.activity.recorder, { method: req.method ?? 'GET', template: match.template, params: match.params }, answerTheRequest);
      else await answerTheRequest();
    } catch (error) {
      try {
        answerError(res, error, { where: `${req.method ?? 'GET'} ${redactedRequestPath(req)} → 500` });
      } catch {
        answerLastResort(res);
      }
    }
  });
  const ws = createWsHandler({ ...deps, wsTickets });
  server.on('upgrade', ws.upgrade);

  await new Promise<void>((resolve, reject) => {
    const rejectListenFailure = (error: NodeJS.ErrnoException) => {
      const isPortTaken = error.code === 'EADDRINUSE';
      reject(isPortTaken ? new PortInUseError(deps.port) : error);
    };
    server.once('error', rejectListenFailure);
    server.listen(deps.port, deps.host, () => { server.off('error', rejectListenFailure); resolve(); });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : deps.port;
  return {
    url: `http://${deps.host}:${port}`,
    routes: router.list(),
    /** Makes /health answer 503 while the sessions are still closing and the port is still bound; ingests the usage still waiting in a window while the transcripts are reachable. */
    beginShutdown: () => {
      isShuttingDown = true;
      handleHook.dispose();
    },
    close: () => {
      handleHook.dispose();
      // closeAllConnections() only ever covered plain HTTP sockets — an upgraded WS connection is not one
      // of "server's" connections any more as far as node:http is concerned, so server.close() would wait
      // on it forever with the UI still open (MAJ-08/AUD-08). Close those out first, then the rest as before.
      ws.closeClients();
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
