# OpenFleet

OpenFleet is a desktop workspace where manager agents drive fleets of coding agents through a delivery pipeline. It replaces Scape, so a term OpenFleet has not yet coined keeps its Scape name.

## Language

Each term names the file that defines it. "Delivery design" means the term describes how work is organised and no code at this version implements it.

### Fleet

**Manager** (Scape: Argus):
A session with the manager role and a manager record (pulse interval, children cap, mission). It creates child sessions, and receives pulses while its mode is watching.
_Avoid_: orchestrator, supervisor
Defined in: `packages/shared/src/managers.ts`

**Manager kind**:
The part a manager plays in the fleet: a Lead runs a project's pipeline, a Forge supervises a Lead.
Defined in: delivery design

**Lead**:
A kind of manager that runs the pipeline for a project's backlog rows.
Defined in: delivery design

**Forge**:
A kind of manager that supervises a Lead.
Defined in: delivery design

**Child**:
A session with a parent session. A child can itself be a manager.
_Avoid_: subagent (an in-session helper with no session and no worktree)
Defined in: `packages/shared/src/session.ts` (`parentId`)

**Lineage**:
The chain of parent sessions above a session, following the parent id set when each was created.
Defined in: `packages/core/src/managers/lineage.ts`

**Children cap**:
The number of counted children at which `create_session` refuses a manager's spawn. A child waiting for an automatic restart counts and the arbiter does not; a global cap also applies at creation, and reopening a child checks neither cap.
Defined in: `packages/shared/src/childrenCap.ts`

**Session**:
One agent running in a harness, with a name, a directory, a state and optionally a model and a permission mode. Creating a session, or renaming an open one, is refused when another open session of the same project has the name, the arbiter apart; reopening does not check.
_Avoid_: agent, run
Defined in: `packages/shared/src/session.ts`

**Worktree**:
A separate git working directory in which a session works. The daemon keeps the branch when it removes one, and removes one on its own when the project turns automatic removal on and the worktree is judged removable.
Defined in: `packages/shared/src/worktrees.ts`

**Project**:
The record that sessions, notes and data stores can be linked to.
Defined in: `packages/shared/src/projects.ts`

**Backlog row**:
One unit of work in the project's `Manager backlog` table, keyed by its `Ticket` column.
_Avoid_: task, ticket
Defined in: `packages/core/src/managers/projectProfileTemplate.ts`

**Ticket**:
The id that review findings and escalations are filed under, and the key of a backlog row. The findings gate reads it from the branch name with `findingsGate.ticketPattern`, which by default matches ids such as CCM-123.
Defined in: `packages/core/src/review/worktreeGit.ts`

**Harness**:
The adapter that launches and drives an agent CLI for a session: `claude-cli`, `gemini-cli` or `fake`.
Defined in: `packages/core/src/harness/harness.ts`

**Profile**:
The team pack entry that sets, for one role, its harness, model rung, permission profile, spawn limits and role brief. The daemon checks the shipped pack at each boot and seeds nothing from it.
Defined in: `packages/shared/src/teamPack.ts`

**Role brief**:
The team pack text that tells a role what to do.
Defined in: `packages/shared/src/teamPack.ts`

**Manager base**:
The versioned rules every manager reads, shipped with the daemon; a manager's mission adds the project's own part on top.
Defined in: `packages/core/src/managers/managerBase.ts`

**Mission note**:
The note linked to a manager that holds its mission. Approved laws are stored by the daemon, not written into this note.
Defined in: `packages/shared/src/managers.ts` (`missionNoteId`)

**Rung**:
One of the names haiku, sonnet, opus or fable, which the model table turns into a model id; any other value passes through unchanged.
Defined in: `packages/core/src/models.ts`

### Roles

The pipeline is listed in `docs/adr/0001-pipeline-in-role-briefs.md`; the duties below are delivery design.

**Role**:
The function a session performs: a pipeline step such as PM, ARCHITECT, DEV, QE, QA, Design QA, ponytail, adversarial reviewer or RETRO, or `manager` or `arbiter`.
Defined in: `packages/shared/src/session.ts` (`role`)

**PM**:
Writes the acceptance criteria from the ticket.
Defined in: delivery design

**ARCHITECT**:
Writes the plan note and the tests list, and sizes the row S, M or L.
Defined in: delivery design

**DEV**:
Implements the plan test-first in its worktree.
Defined in: delivery design

**QE**:
Writes black-box tests and runs mutation testing. It reports its result with `report_step_finding`.
Defined in: delivery design; `packages/shared/src/stepFinding.ts`

**QA**:
Checks the acceptance criteria in a browser on the real app. It reports its result with `report_step_finding`.
Defined in: delivery design; `packages/shared/src/stepFinding.ts`

**Design QA**:
Compares the screens against the mockup.
Defined in: delivery design

**ponytail**:
Reviews the diff for over-engineering. The findings gate asks for one ponytail line with evidence on the ticket, at any commit.
Defined in: `packages/core/src/review/findingsGate.ts`

**Adversarial reviewer**:
Gives the delivery verdict with `report_ship_verdict`; the tool accepts a `reviewer` spawned by a manager.
Defined in: `packages/core/src/mcp/shipVerdictTools.ts`

**RETRO**:
Proposes environment improvements after a merge.
Defined in: delivery design

**Arbiter**:
The session the daemon spawns to decide the technical questions of a batch.
Defined in: `packages/shared/src/escalation.ts`

### Project data

**Note**:
A versioned markdown document of a project.
Defined in: `packages/shared/src/notes.ts`

**Overlay note** (Scape):
A note holding the content tied to one project, kept out of the default team pack.
Defined in: `docs/adr/0006-no-personal-content-in-default-pack.md` (proposed)

**Data store**:
A structured project table, such as the backlog or the manager journal; also called a table.
Defined in: `packages/shared/src/dataStores.ts`

**Knowledge fact**:
A recorded statement about one area, with its source and who verified it when known.
Defined in: `packages/core/src/knowledge/knowledgeTypes.ts`

**Artifact directory**:
The per-project folder `artifacts/<root manager>/` under the docs folder, where that manager and the sessions below it create files with the `Write` tool without a permission prompt.
Defined in: `packages/core/src/artifacts/artifactDirectory.ts`

**Playbook**:
A replayable automation made of cells: script, HTTP, data store read or write, tool, manual, wait or sub-playbook.
Defined in: `packages/shared/src/playbooks.ts`

**Run**:
One execution of a playbook, with a status (running, waiting on a manual step, succeeded, failed or needs review) and a record of who launched it.
Defined in: `packages/shared/src/playbooks.ts`

**Trigger**:
A condition (session state, silent run, data store query, cron or integration records) paired with an action: prompt a manager or a session, notify, close a session or run a playbook.
Defined in: `packages/shared/src/triggers.ts`

**Fire**:
One activation of a trigger, kept in a ledger with its state and the reason it was cancelled or needs review.
Defined in: `packages/shared/src/triggers.ts`

**Scheduled event**:
A message the daemon delivers to a manager at a planned time; it stays pending while the manager is closed or disabled.
Defined in: `packages/core/src/managers/scheduledEventService.ts`

**Watched PR**:
A pull request a manager asked the daemon to watch.
Defined in: `packages/core/src/managers/ciWatchService.ts`

**Session card**:
A session's status plus the latest assistant message of its transcript, returned by `get_session_card`.
Defined in: `packages/core/src/mcp/tools.ts`

### Pipeline and review

**Pipeline**:
The ordered roles a backlog row crosses: PM, ARCHITECT, DEV, UI smoke (UI rows), QE, QA, Design QA (UI rows), ponytail, adversarial go/no-go, draft PR.
Defined in: `docs/adr/0001-pipeline-in-role-briefs.md`

**UI smoke**:
A quick check that the screens of a UI row render before the deeper QE and QA steps.
Defined in: delivery design

**QA browser**:
The browser-driven QA step, run by an agent against the real app with several permission profiles.
Defined in: delivery design

**Integration MR**:
The merge request that carries one backlog row to the main branch as one squash commit per ticket.
Defined in: delivery design

**Finding**:
A review line on a ticket for one step (qe, qa, ponytail or adversarial) at one commit sha. A step report is `clean` or `findings`, with claims; `findings` is stored as `no-go`.
_Avoid_: issue, comment
Defined in: `packages/core/src/review/reviewFindingsRepository.ts`

**Findings gate**:
The command policy check on commands that open a pull request, such as `gh pr create`, run by a manager's child sessions; with `findingsGate.enforcement: "observe"` it records the refusal without blocking. It asks for passing `qe` and `qa` lines and a `go` verdict at the head commit, and a `ponytail` line; a human can waive every step but the verdict.
Defined in: `packages/core/src/review/findingsGate.ts`

**Severity**:
The result stored on a finding line: `clean`, `go` or `no-go`.
Defined in: `packages/core/src/review/reviewFindingsRepository.ts`

**Verdict**:
The delivery decision of the adversarial review: go or no-go.
Defined in: `packages/shared/src/shipVerdict.ts`

### Rules and enforcement

**Rule**:
Any normative statement, whether in a standing document, a brief or a hook.
Defined in: this glossary

**Command policy**:
The rules that allow, ask about or deny a session's commands. A profile, picked by the session's role, lists the rules that apply.
_Avoid_: law
Defined in: `packages/shared/src/commandPolicy.ts`

**Denied command**:
A record the daemon keeps of a command its policy refused or, in observe mode, would have refused.
Defined in: `packages/core/src/policy/sqliteDenialJournal.ts`

**Law**:
A standing rule of one manager: a text with a status and a revision. Approving a law proposal creates one.
_Avoid_: policy
Defined in: `packages/shared/src/governance.ts`

**Governance proposal**:
A manager's request for a law, a permission or access to a resource, which a human approves or denies. A pending proposal grants nothing.
Defined in: `packages/shared/src/governance.ts`

**Approval**:
A tool permission request that waits for a decision: pending, allowed, denied or expired.
Defined in: `packages/shared/src/session.ts`

**Escalation**:
The questions of one ticket that need a human, grouped into one card that the human answers.
Defined in: `packages/shared/src/escalation.ts`

**Question class**:
The kind a manager declares for a question (factual, technical, contract, security, deployment and others), which the daemon uses to route it to the manager, the arbiter or a human.
Defined in: `packages/shared/src/escalation.ts`

**Attention item**:
An open session whose working state asks the human a question or reports a blocker, as the Inbox lists it.
Defined in: `apps/desktop/src/app/working-state/attention-items.ts`

**Gate**:
A check that has to pass before an action goes ahead.
Defined in: this glossary; see **Findings gate** and `packages/core/src/review/runGateStep.ts`

**Hook**:
An event an agent CLI sends to the daemon at a fixed moment of a session, such as before a tool call or when a turn ends.
Defined in: `packages/shared/src/hooks.ts`

**Permission profile**:
A named set of permission decisions for a session. The command policy's profiles list rules; a team pack permission profile lists allow, gate and deny rules.
Defined in: `packages/shared/src/commandPolicy.ts`, `packages/shared/src/teamPack.ts`

**Permission mode**:
The agent CLI's own setting for how it asks before acting, such as `manual`, `acceptEdits` or `plan`.
Defined in: `packages/shared/src/session.ts`

**Team pack**:
A manifest of role briefs, documents, laws, profiles and related items. The daemon checks the shipped one at each boot and refuses to boot on an invalid one; it seeds nothing from it, applies none of its permission profiles, and the format of their rules is not final.
Defined in: `packages/shared/src/teamPack.ts`, `packages/core/src/teamPack/loadTeamPack.ts`

**Contract version**:
The integer that identifies the revision of the MCP tool contract (`contract_version`), raised by one for an added tool or a changed tool shape.
Defined in: `packages/shared/src/mcpContract.ts`

**Migration**:
A numbered SQL file that changes the database schema. Some migrations have a matching down file in `migrations-down`.
Defined in: `packages/core/src/db/migrations`

### Rhythm and state

**Pulse**:
The `[pulse]` message the daemon sends a watching manager: on its interval, on request or after a resume. The same prefix opens the lines that report a child that closed unannounced, needs attention or stayed idle.
Defined in: `packages/core/src/managers/pulseScheduler.ts`

**Manager mode**:
Watching receives pulses and messages; sleeping receives messages but no timed pulse; disabled gets no pulse, and its queued messages and scheduled events are held until reactivation. See `docs/manager-mode.md`.
Defined in: `packages/shared/src/managers.ts`

**Wake**:
A message that reaches a sleeping manager and starts a turn.
Defined in: `docs/manager-mode.md`

**Working state**:
A session's short lists of plan, todo, remaining work, questions and blockers, written with `update_working_state`. The daemon gives it back to a Claude session when the conversation restarts and, by default, can refuse the end of a turn when it is missing or stale.
Defined in: `packages/shared/src/workingState.ts`

**Queued message**:
A message stored for a session until the daemon types it into the terminal.
Defined in: `packages/shared/src/session.ts`

**Handoff**:
A markdown note that passes a session's goal, state, decisions, files, next steps and open questions on.
Defined in: `packages/shared/src/handoff.ts`

**Handover**:
A design link or document path a human hands to a session, recorded once per session and value.
Defined in: `packages/shared/src/handovers.ts`

**Headroom**:
The places left under a manager's children cap.
Defined in: `packages/core/src/managers/managerView.ts` (`childrenHeadroom`)

**Context notice**:
A flag raised on a watched session when its context size passes a threshold. It does not message, restart or refuse the session.
Defined in: `packages/core/src/workingState/contextNotice.ts`

### Migration

**Cutover**:
The switch from Scape to OpenFleet.
Defined in: `docs/cutover-runbook.md`
