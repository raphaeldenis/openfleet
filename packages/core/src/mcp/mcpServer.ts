import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ARBITER_ROLE, OpenFleetError, contractVersionInstructions, type Session } from '@openfleet/shared';
import type { ApprovalService } from '../governance/approvalService.js';
import type { BaseNotReadEnforcement } from '../managers/baseReadGuard.js';
import type { NoteNotReadEnforcement } from '../managers/noteReadGuard.js';
import type { ManagerBase } from '../managers/managerBase.js';
import type { ManagerService } from '../managers/managerService.js';
import type { PulseScheduler } from '../managers/pulseScheduler.js';
import type { ModelTable } from '../models.js';
import type { DocsFolderService } from '../notes/docsFolderService.js';
import type { NoteRepository } from '../notes/noteRepository.js';
import type { NoteService } from '../notes/noteService.js';
import type { ProjectRepository } from '../projects/projectRepository.js';
import type { ReviewFindingsRepository } from '../review/reviewFindingsRepository.js';
import type { SessionService } from '../sessions/sessionService.js';
import type { DataStoreRepository } from '../stores/dataStoreRepository.js';
import type { DataStoreService } from '../stores/dataStoreService.js';
import { DAEMON_VERSION } from '../version.js';
import type { WorkingStateService } from '../workingState/workingStateService.js';
import type { GovernanceQueueService } from '../governance/governanceQueueService.js';
import type { ManagerDenials } from '../policy/managerDenials.js';
import type { DenialJournal } from '../policy/ports.js';
import type { ActivityRecorder } from '../activity/activityRecorder.js';
import { lineageRootIdOf } from '../managers/lineage.js';
import { recordingActivity } from './recordingActivity.js';
import { registerDeniedCommandTools } from './deniedCommandTools.js';
import type { ArbiterRunner } from '../escalation/arbiterRunner.js';
import type { AskUserGate } from '../escalation/askUserGate.js';
import type { CriteriaApproval } from '../escalation/criteriaApproval.js';
import type { EscalationService } from '../escalation/escalationService.js';
import { ARBITER_TOOL_NAMES, registerArbiterTools } from './arbiterTools.js';
import { registerEscalationTools } from './escalationTools.js';
import { registerGovernanceTools } from './governanceTools.js';
import { registerManagerBaseTools } from './managerBaseTools.js';
import { registerManagerLinkTools } from './managerLinkTools.js';
import { registerManagerMissionTools } from './managerMissionTools.js';
import { registerManagerProfileTools } from './managerProfileTools.js';
import { registerNoteTools } from './noteTools.js';
import { registerKnowledgeTools, type KnowledgeToolSearchPort } from './knowledgeTools.js';
import { registerNoteVersionTools } from './noteVersionTools.js';
import { registerProjectProfileTools } from './projectProfileTools.js';
import { registerProjectTools } from './projectTools.js';
import { registerScheduledEventTools } from './scheduledEventTools.js';
import { registerSearchTools } from './searchTools.js';
import { registerCiWatchTools } from './ciWatchTools.js';
import { registerGithubReadTools } from './githubReadTools.js';
import type { GhPullRequestReader } from '../github/ghPullRequestReader.js';
import { registerSecretTools } from './secretTools.js';
import { registerIntegrationTools } from './integrationTools.js';
import { registerIntegrationViewTools } from './integrationViewTools.js';
import type { IntegrationService } from '../integrations/integrationService.js';
import type { IntegrationViewService } from '../integrations/integrationViewService.js';
import type { SecretService } from '../secrets/secretService.js';
import type { CiWatchService } from '../managers/ciWatchService.js';
import type { ScheduledEventService } from '../managers/scheduledEventService.js';
import type { ProjectProfileBootstrap } from '../managers/projectProfileBootstrap.js';
import { REVIEWER_ROLE, registerShipVerdictTools } from './shipVerdictTools.js';
import { registerStepFindingTools } from './stepFindingTools.js';
import { registerTableTools } from './tableTools.js';
import { registerTableViewTools } from './tableViewTools.js';
import { catchingToolErrors } from './toolResults.js';
import { registerTools } from './tools.js';
import { registerWorkingStateTools } from './workingStateTools.js';
import { registerTriggerTools } from './triggerTools.js';
import type { FireLedger } from '../triggers/fireLedger.js';
import type { TriggerService } from '../triggers/triggerService.js';
import { registerPlaybookTools } from './playbookTools.js';
import type { PlaybookService } from '../playbooks/playbookService.js';
import type { PlaybookRunner } from '../playbooks/playbookRunner.js';
import type { PlaybookRunRepository } from '../playbooks/playbookRunRepository.js';
import { MANAGER_ONLY_PLAYBOOK_RUN_TOOL_NAMES, isManagerSession, registerPlaybookRunTools } from './playbookRunTools.js';
import { registerWorktreeTools } from './worktreeTools.js';
import type { WorktreeGcStateRepository } from '../worktrees/worktreeGcStateRepository.js';
import { WorktreeService } from '../worktrees/worktreeService.js';

/** The only tools a reviewer sees: it reports to its manager and writes nothing else. */
export const REVIEWER_TOOL_NAMES: ReadonlySet<string> = new Set(['report_ship_verdict', 'message_parent']);

/** A view of the server that registers only the tools allowed; every other registration is skipped. */
function registeringOnly(server: McpServer, allowedToolNames: ReadonlySet<string>): McpServer {
  const registerAllowedTool = (name: string, ...rest: unknown[]) =>
    allowedToolNames.has(name) ? (server.registerTool as (...args: unknown[]) => unknown).call(server, name, ...rest) : undefined;
  return new Proxy(server, {
    get: (target, property) => (property === 'registerTool' ? registerAllowedTool : Reflect.get(target, property, target)),
  });
}

/** A view of the server that skips the registration of the tools named: they are not published to the caller. */
function registeringWithout(server: McpServer, withheldToolNames: ReadonlySet<string>): McpServer {
  const registerUnlessWithheld = (name: string, ...rest: unknown[]) =>
    withheldToolNames.has(name) ? undefined : (server.registerTool as (...args: unknown[]) => unknown).call(server, name, ...rest);
  return new Proxy(server, {
    get: (target, property) => (property === 'registerTool' ? registerUnlessWithheld : Reflect.get(target, property, target)),
  });
}

/** A view of the server whose every registered handler answers a throw in the error grammar, so nothing reaches the SDK's own error text. */
function answeringThrowsInGrammar(server: McpServer, caller: Session): McpServer {
  const catching = catchingToolErrors(caller);
  const registerToolCatching = (name: string, config: unknown, handler: (...args: unknown[]) => unknown) =>
    (server.registerTool as (...args: unknown[]) => unknown).call(server, name, config, catching(handler));
  return new Proxy(server, {
    get: (target, property) => (property === 'registerTool' ? registerToolCatching : Reflect.get(target, property, target)),
  });
}

export function createMcpHandler(deps: { triggers?: TriggerService; triggerFires?: FireLedger; playbooks?: PlaybookService; playbookRunning?: { runner: PlaybookRunner; runs: PlaybookRunRepository }; integrations?: IntegrationService; integrationViews?: IntegrationViewService; secrets?: SecretService; activity?: ActivityRecorder; askUserGate?: AskUserGate; criteria?: CriteriaApproval; escalations?: EscalationService; arbiters?: ArbiterRunner; scheduledEvents?: ScheduledEventService; ciWatch?: CiWatchService; github?: GhPullRequestReader; projectProfile?: ProjectProfileBootstrap; reviewFindings?: ReviewFindingsRepository; ticketPattern?: string;managerBase?: ManagerBase; baseNotReadEnforcement?: BaseNotReadEnforcement; noteNotReadEnforcement?: NoteNotReadEnforcement; denialJournal?: DenialJournal; managerDenials?: ManagerDenials;knowledgeSearch: KnowledgeToolSearchPort; governanceQueue: GovernanceQueueService; sessions: SessionService; approvals: ApprovalService; managers: ManagerService; pulseScheduler: PulseScheduler; modelTable: ModelTable; stores: DataStoreService; storeRepo: DataStoreRepository; notes: NoteService; noteRepo: NoteRepository; docs: DocsFolderService; projects: ProjectRepository; workingStates: WorkingStateService; worktreesRoot: string; worktreeGcState?: WorktreeGcStateRepository; homeDirectory?: string }) {
  return async (req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> => {
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    const caller = deps.sessions.byMcpToken(token);
    if (!caller) throw new OpenFleetError('unauthorized', 'the mcp token is missing or wrong.');

    // ponytail: one McpServer per request (stateless); pool them if profiling says so
    const server = new McpServer({ name: 'openfleet', version: DAEMON_VERSION }, { instructions: contractVersionInstructions() });
    const recordingServer = deps.activity === undefined ? server : recordingActivity(server, { caller, recorder: deps.activity, managerId: lineageRootIdOf(deps.sessions, caller) });
    const answeringServer = answeringThrowsInGrammar(recordingServer, caller);
    const isReviewer = caller.role === REVIEWER_ROLE;
    const isArbiter = caller.role === ARBITER_ROLE;
    const toolServer = isReviewer ? registeringOnly(answeringServer, REVIEWER_TOOL_NAMES) : isArbiter ? registeringOnly(answeringServer, ARBITER_TOOL_NAMES) : answeringServer;
    registerTools(toolServer, { ...deps, caller });
    if (deps.reviewFindings) registerShipVerdictTools(toolServer, { reviewFindings: deps.reviewFindings, managers: deps.managers, sessions: deps.sessions, caller, ...(deps.ticketPattern === undefined ? {} : { ticketPattern: deps.ticketPattern }) });
    if (deps.reviewFindings) registerStepFindingTools(toolServer, { reviewFindings: deps.reviewFindings, managers: deps.managers, caller, ...(deps.ticketPattern === undefined ? {} : { ticketPattern: deps.ticketPattern }) });
    if (deps.scheduledEvents) registerScheduledEventTools(toolServer, { scheduledEvents: deps.scheduledEvents, managers: deps.managers, caller });
    if (deps.ciWatch) registerCiWatchTools(toolServer, { ciWatch: deps.ciWatch, managers: deps.managers, caller });
    if (deps.github) registerGithubReadTools(toolServer, { github: deps.github });
    if (deps.secrets && deps.playbooks) registerSecretTools(toolServer, { secrets: deps.secrets, playbooks: deps.playbooks, caller });
    if (deps.triggers && deps.triggerFires) registerTriggerTools(toolServer, { triggers: deps.triggers, sessions: deps.sessions, fires: deps.triggerFires, caller });
    if (deps.playbooks) registerPlaybookTools(toolServer, { playbooks: deps.playbooks, caller });
    if (deps.playbooks && deps.playbookRunning) {
      const playbookRunToolServer = isManagerSession(caller, deps.managers) ? toolServer : registeringWithout(toolServer, MANAGER_ONLY_PLAYBOOK_RUN_TOOL_NAMES);
      registerPlaybookRunTools(playbookRunToolServer, { playbooks: deps.playbooks, ...deps.playbookRunning, managers: deps.managers, caller });
    }
    if (deps.integrations) registerIntegrationTools(toolServer, { integrations: deps.integrations, caller });
    if (deps.integrations && deps.integrationViews) registerIntegrationViewTools(toolServer, { integrations: deps.integrations, views: deps.integrationViews, caller });
    registerManagerLinkTools(toolServer, { managers: deps.managers, caller });
    registerManagerProfileTools(toolServer, { managers: deps.managers, caller });
    if (deps.projectProfile) registerProjectProfileTools(toolServer, { projectProfile: deps.projectProfile, managers: deps.managers, sessions: deps.sessions, caller });
    if (deps.managerBase) registerManagerBaseTools(toolServer, { managerBase: deps.managerBase, managers: deps.managers, caller });
    registerManagerMissionTools(toolServer, { managers: deps.managers, notes: deps.notes, caller });
    if (deps.managerDenials) registerDeniedCommandTools(toolServer, { managerDenials: deps.managerDenials, sessions: deps.sessions, caller });
    registerGovernanceTools(toolServer, { governanceQueue: deps.governanceQueue, caller });
    if (deps.escalations && deps.arbiters && deps.criteria) registerEscalationTools(toolServer, { criteria: deps.criteria, escalations: deps.escalations, arbiters: deps.arbiters, managers: deps.managers, noteRepo: deps.noteRepo, projects: deps.projects, caller });
    if (deps.escalations && deps.arbiters) registerArbiterTools(toolServer, { escalations: deps.escalations, arbiters: deps.arbiters, managers: deps.managers, caller });
    registerKnowledgeTools(toolServer, { knowledgeSearch: deps.knowledgeSearch, caller });
    registerTableTools(toolServer, { stores: deps.stores, storeRepo: deps.storeRepo, caller });
    registerTableViewTools(toolServer, { stores: deps.stores, storeRepo: deps.storeRepo, caller });
    const noteToolDeps = { notes: deps.notes, noteRepo: deps.noteRepo, docs: deps.docs, caller, isMissionNote: (noteId: string) => deps.managers.isMissionNote(noteId) };
    const missionNoteReadingDeps = { ...noteToolDeps, onNoteRead: ({ noteId, noteRev, response }: { noteId: string; noteRev: number; response: object }) =>
      deps.managers.recordNoteRead({ sessionId: caller.id, noteId, noteRev, response: response as Record<string, unknown> }) };
    registerNoteTools(toolServer, missionNoteReadingDeps);
    registerNoteVersionTools(toolServer, noteToolDeps);
    registerSearchTools(toolServer, { sources: { projects: deps.projects, noteRepo: deps.noteRepo, playbooks: deps.playbooks, storeRepo: deps.storeRepo }, caller });
    registerProjectTools(toolServer, { projects: deps.projects, noteRepo: deps.noteRepo, caller });
    registerWorktreeTools(toolServer, { worktrees: new WorktreeService({ projects: deps.projects, sessions: deps.sessions, worktreesRoot: deps.worktreesRoot, gcState: deps.worktreeGcState }), caller });
    registerWorkingStateTools(toolServer, { workingStates: deps.workingStates, sessions: deps.sessions, caller, ...(deps.askUserGate && { askUserGate: deps.askUserGate }) });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };
}
