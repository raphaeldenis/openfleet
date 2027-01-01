# Escalation ladder: the human side

A manager submits its plan questions with `submit_plan_questions`. The daemon routes each question by class. The questions that need a human of one ticket make **one** escalation, which a human answers over REST. This page covers the escalation record, the REST routes, the WebSocket events and the snapshot. The design is in `specs/2026-10-29-escalation-ladder-design.md` (outside the repository).

## The escalation

An escalation belongs to one manager and one ticket. At most one escalation is `pending` per manager and ticket: a later batch of the same ticket that holds an escalating question joins it, and the daemon rebuilds its body. The body is written by the daemon, never by the manager: header, then each question with its classes, options and the recommendation of the manager. It is plain text, secrets masked, at most 2000 characters.

The manager finds one item `[esc:<id>] Escalation on <ticket>: …` in its `questions_for_human`. The item is written once and never edited.

`submit_plan_questions` answers `{ batch_id, self, arbiter, human, warnings? }`. When the `questions_for_human` list is full (20 items), the answer is still ok: the batch is committed, the questions wait on the card with its `handoverRefusal`, and `warnings` holds `["list_refusal: <refusal> <hint>"]`. The call used to be refused `invalid_body`. A manager that reads the warning does not submit the questions again; a human answers the card or retries the listing (`retry-handover`). The manager base template (v6, §6) and the tool description both say so.

### The six decision fields

| Heading on the card | Field of the question | Rule for a question that goes to a human |
|---|---|---|
| Decision | `text` | required |
| Context | `context` | required, 300 characters |
| Why now | `why_now` | required, 300 characters |
| Options | `options` | 2 to 4, distinct and not empty |
| Recommendation | `recommendation` | required |
| Expected answer | `expected_answer` | required, 300 characters |

- `submit_plan_questions` refuses the whole batch with `invalid_body`, naming the question ids and the fields, when a question first routed to a human (a human class, an unknown class, a second reopen) lacks one of them or has one that is empty once cleaned. Nothing is stored and no arbiter starts; the manager submits the whole batch again.
- `technical` and `factual` questions are accepted without them. A question that reaches the human later (arbiter verdict, arbiter unavailable, quota used up) and a question stored before migration 080 can lack them: the card shows "Not provided" and "Incomplete", and can still be answered. No tool completes a question. The quota can hand a question over during the manager's own call.
- `context`, `why_now` and `expected_answer` are masked and cleaned like the other texts, and the floor classes read them.
- The daemon checks that the fields are there, not what they say.
- A question written in `questions_for_human` or `blockers` has no such fields: its card reads "Free text: no decision fields". Only the exact line the daemon writes, with the id and the ticket of the escalation, is hidden; any other text is shown, even behind the same `[esc:<id>]` prefix. The daemon warns and counts only the `questions_for_human` of a manager whose `askUserGate` is not `off`, and it leaves without a warning only the exact line of an escalation of that manager. `blockers` are shown, never counted.

`EscalationView` (`@openfleet/shared`):

| Field | Meaning |
|---|---|
| `id`, `managerId`, `ticket` | identity |
| `status` | `pending` or `answered` |
| `body` | the text the daemon rendered |
| `createdAt`, `resolvedAt?` | ISO timestamps |
| `handoverRefusal?` | `{ reason, refusal, hint?, at }`, set while the card could not be listed in the manager's `questions_for_human` (the list holds 20 items) after the arbiter was unavailable or its quota was used up. The questions wait on the card, and a human can answer it or retry the listing |
| `questions[]` | `questionId`, `text`, `declaredClass`, `effectiveClasses`, `reason?` (`unclassified`), `context?`, `whyNow?`, `options?`, `recommendation?`, `expectedAnswer?`, `status` (`pending_human` or `answered`), `humanAnswer?`, `answeredAt?` |

## REST

Every route sits under `/api`: it needs the admin token. The token of a session (the one `/mcp` accepts) gets `401 unauthorized`. No escalation route exists under `/mcp`: only a human closes an escalation.

| Route | Answer |
|---|---|
| `GET /api/escalations?status=pending\|answered` | `EscalationView[]`, oldest first. `status` defaults to `pending`. Any other value is refused `invalid_body` (400). |
| `GET /api/managers/:id/escalations` | the escalations of that manager, all statuses. `manager_not_found` (404) for a session that is not a manager. |
| `POST /api/escalations/:id/answer` | body `{ answers: [{ question_id, answer }] }` → the answered `EscalationView`. |
| `POST /api/escalations/:id/retry-handover` | no body → the `EscalationView`, listed in the manager's `questions_for_human`, `handoverRefusal` cleared. Refused `invalid_body` (400) while the list is still full (the card keeps `handoverRefusal`) or when the hand-over was not refused; `already_resolved` (409), `escalation_not_found` (404). Nothing retries by itself. |

`answer` rules:

- One answer for **each** question still pending in the escalation, no more, no fewer, each `question_id` once. Otherwise `invalid_body` (400), and nothing is answered.
- `answer` is trimmed, 1 to 2000 characters. It is stored with invisible characters removed and secrets masked.
- Unknown escalation: `escalation_not_found` (404). Already answered: `already_resolved` (409), the first answers stay.
- The answer is atomic: the questions and the escalation change in one transaction.

When the answer is committed, the daemon sends the manager one message, `Escalation <id> on <ticket> answered. q1: … | q2: …` (secrets masked, at most 2400 characters). It is skipped when the manager session is closed.

## WebSocket

| Event | When | Payload |
|---|---|---|
| `escalation.raised` | an escalation is opened, and again each time a later batch of the ticket joins it | `{ escalation }`, the full `EscalationView` (upsert it by `id`) |
| `escalation.resolved` | a human answered | `{ escalation }` |

A batch that needs no human emits nothing. A refused answer emits nothing.

`snapshot.escalations` holds the `pending` escalations, `[]` when none. A daemon that predates the field omits it.

## What the floor classes are and are not

The floor classes (`computeFloorClasses`) are a heuristic on paths and keywords. They lower the risk that a question escapes the human list by a wrong label. They do not detect meaning: a question reworded outside the keywords and outside the touched paths is routed by the class the manager wrote. The arbiter and the review of the escalation journal are the second line. A false positive costs one grouped human question; it is fixed by removing the faulty rule in the project setting (a human action), never by the manager.

## Limits

- Two batches of one ticket that reuse the same `question_id` in the same open escalation share one answer: the answer applies to both.
- When a human answers an escalation, the daemon removes its `[esc:<id>]` item from the `questions_for_human` of the manager and leaves every other item untouched; it does nothing when the item is already gone or the manager has no working state. The daemon removes every item behind the prefix of the answered escalation, a rewritten one included. The desktop UI hides only the exact line the daemon writes, with the id and the ticket of an escalation it knows, open or answered, so the card disappears at once; it shows any other text, the same sentence with another ticket included, and the line of an id it does not know. The desktop learns an answered escalation from the `escalation.resolved` event received while it is connected (the snapshot lists only the pending ones); after a reload the daemon removal is what keeps the answered item away.
- The arbiter's decision binds, with one exception: the manager can reopen it once (decision F8A of the design). A question of `submit_plan_questions` with `reopens: <question id>` contests the decision on that question. Rules:
  - Only a question with the status `decided` can be reopened. A question the arbiter handed to the human (`arbiter_deferred`, a raised class) or that waits for the arbiter or a human is not reopenable: it is already with the human or still undecided. The id is resolved among the questions of the same manager and ticket: when several decided questions share an id, the most recent one is the target and an older one is never reached.
  - The reopening question needs new executed evidence in `resolution` (a proven or plausible claim with the command and its output), else `invalid_body`. It is routed as any question: the floor classes still send a contract or security subject to the human, and a factual question with a proof is not self-resolved but goes to the arbiter.
  - The first reopen starts one more arbiter run for that question (counted in `maxArbiterRunsPerTicket`, so a used-up quota hands it to the human as `arbiter_quota`). The arbiter prompt carries its earlier decision and rationale next to the evidence. Its answer binds.
  - The second contest, a `reopens` that targets the question holding the answer to the first reopen, starts no arbiter: the question is stored `pending_human` with the reason `arbiter_dispute` and joins the single open escalation of the ticket (the reason shows in the question line of the body). If the stored decisions cannot be read while checking a reopen, the question fails closed the same way, to the human with `arbiter_dispute`.
  - A decision is reopened once. A second reopen of the same decision, a reopen of a question that is not `decided`, of an unknown id, of another ticket or of another manager's decision is refused `invalid_body` and nothing is stored, so there is no third round. The link is stored in `plan_questions.reopens_batch_id` and `reopens_question_id` (migration 060, `NULL` for every question that reopens nothing). Migration 061 adds the index `plan_questions_by_reopened_question` on those two columns, so the is-already-reopened lookup is an index search, not a scan of the table. The journal gets one line per reopen or dispute; a reopening question whose earlier decision cannot be read when the arbiter prompt is built gets a journal line saying so.
  - The lineage is tied to the question id of the row, not to the history of the text: a new question that reuses an old id is the target of a reopen like any decided question with that id, and it can be reopened once. What bounds the abuse is `maxArbiterRunsPerTicket`, which counts every reopen.
  - Shadowing: when several decided rows share an id, the newest decided row wins, and a reopen links to that row only. The older rows keep their decisions but can no longer be reached.
  - When the stored decisions cannot be read while a reopen is checked, the existence and already-reopened checks are skipped and the question goes to the human as `arbiter_dispute`. The cost is noise in the Inbox, never a decision taken without a human.
  - Every resolution of every question (self-resolved, arbiter-routed or reopening) is cleaned as data before it is stored: secrets masked, control, bidi and zero-width characters removed. A claim that is empty once cleaned, or a proven or plausible claim that loses its command or output, is refused `invalid_body`.
- The touched paths of a question are the `paths` the manager provides, and only those. The daemon does not read the git diff of the ticket worktree, so a file the plan touches but the manager does not list is not scanned by the floor classes.
- The ticket is an identifier of letters, digits, dots, underscores and hyphens, at most 40 characters; any other text is refused with `invalid_body`.
- A manager is **attended** only when a human created it with the `attended` flag (`POST /api/sessions` with the admin token, a manager without parent; the desktop "New manager" form has an unchecked box). The flag is stored on the session, fixed at creation (no tool, route or database update changes it; a trigger refuses the update) and shown read-only as `attended: true` in the session view. A manager created through MCP `create_session` is never attended.
- Any REST request to an existing session or manager (`/api/sessions/:id…`, `/api/managers/:id…`) whose body carries `attended`, true or false, alone or with other fields, is refused with 400 `invalid_body` and the reason "attended is immutable after creation"; it never succeeds with the flag ignored. The check runs after authentication and before the handler, so a body carrying `attended` gets this 400 even for an unknown or closed session id, where the handler would answer 404 or `session_closed`.
- Every other manager is supervised, the desktop-created ones included: the daemon refuses its `AskUserQuestion`, in 'observe' as in 'enforce' mode (the guard is `managerAskUserGuard`, outside the command policy mode, which keeps governing every other rule). The refusal points to `submit_plan_questions` and says a human can recreate the session as attended. It is journaled once, `denied`, rule `manager-ask-user-via-ladder`. An attended manager keeps `AskUserQuestion`; each call is journaled `observed`, rule `root-manager-ask-user`.
- **Upgrade effect**: the managers that exist before migration 058 have `attended = 0` and become supervised. Upgrade: a live manager that must keep AskUserQuestion is recreated with the box ticked.
- Live canary of the ask-user rule (opt-in, `OPENFLEET_LIVE=1`): it boots a throwaway in-process daemon (temp `OPENFLEET_HOME`, ephemeral port, real claude-cli harness, model haiku), creates one supervised and one attended manager whose mission tells the model to call `AskUserQuestion` once, and reads the journal of that daemon. A manager with no `AskUserQuestion` row after 120 s fails with "canary inconclusive: the model did not call AskUserQuestion". It was played once on 2026-10-30 with Claude Code CLI 2.1.308, under `env -i` with `HOME`, `USER`, `LOGNAME`, `TMPDIR` and `PATH` re-added (the test itself does not enforce it): the supervised manager's call was journaled `denied` under `manager-ask-user-via-ladder` with an alternative containing `submit_plan_questions`, and the attended manager's call was journaled `observed` under `root-manager-ask-user` (2 tests passed, 0 failed). Limits: a single sample; the model decides whether it calls the tool, so a run can end inconclusive; the evidence is the daemon journal, not a screenshot of the terminal; what the CLI showed the model after the refusal is not checked. Side effect: the folder trust writes for the temp repos land in the real `~/.claude.json` (trusted entries), and the CLI session transcripts land under `~/.claude/projects`. Passing `claudeConfigPath` to `startDaemon` was tried and failed: both managers were closed with `resume_timeout` and no journal row appeared within 120 s, most likely because the CLI reads the real `~/.claude.json` and never sees the trust written to the redirected file (cause inferred, not traced). Re-run it with `pnpm --filter @openfleet/core test:live -t "AskUserQuestion"`.
- attended checkbox: creation verified in a browser; the ask-user refusal and pass verified through the hook endpoint and, once, from a live CLI (see the canary above); immutability verified at the REST level (400 on every update route, #369) and at the database level (trigger)
- On a daemon shutdown, the arbiter whose creation resolves after `stop()` gets one close attempt and no retry. If that close fails, the arbiter stays live until the next boot, where `recover()` closes every live arbiter it does not track: the leak is bounded to one daemon run. After `stop()`, `launch()` and a lost arbiter start nothing and escalate nothing.
- While the disk is under the free-space threshold (`disk_space_low`), launching an arbiter spends no run of the ticket quota, creates no workspace and escalates nothing: the daemon tries again every minute until the disk is freed, and the batch stays pending.
- The arbiter starts in a neutral working directory: an empty directory of its own (`<OPENFLEET_HOME>/arbiter-workspaces/arbiter-<random>`, mode 0700). What the CLI loads from the directories around it, measured with claude 2.1.308 on 2026-10-30 (re-check on every CLI upgrade):
  - The `CLAUDE.md` of the added worktree is loaded only when `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`. OpenFleet forces `0` in the environment of every launch that adds a read directory, whatever the daemon environment says. A user-level `settings.json` `env` block may still set it: accepted residual.
  - The skills of the added worktree (`.claude/skills`) are not loaded, because the harness launches with `--setting-sources user`.
  - The `CLAUDE.md` files of the **parent** directories of the working directory are loaded by the CLI. Keep `OPENFLEET_HOME` outside any repository: inside one, the `CLAUDE.md` of that repository would reach the arbiter.

  It reads the worktree of the ticket (else the manager's directory) through `--add-dir=<real path>`: the daemon resolves symlinks first, and the harness refuses a path that is not absolute. `readDirectories` is set by the daemon only; `POST /api/sessions` refuses a body that carries it (`invalid_body`, admin token included) and the `create_session` tool does not read it. The daemon removes the directory when the arbiter closes (opinion, expiry, human close, launch failure) and sweeps the unused ones at `recover()`; a daemon shutdown keeps it so the arbiter can be resumed.
- A **resumed** arbiter (after a daemon restart or a reopen) keeps its `--add-dir`: the daemon stores the read directories (real paths) in `sessions.read_directories` (migration 059, JSON array, `NULL` for every other session and every session that existed before) when it creates the arbiter, and passes them again at every relaunch. At relaunch each stored path is re-checked: it must still be a directory and still be its own real path (a path that vanished, became a file or now goes through a symlink is dropped, never followed). When none is left the arbiter resumes with its neutral working directory only. The column is read by the launch only: it is not in `Session`, the REST and WebSocket views, the MCP tools or the logs, and the REST route still refuses a body that carries `readDirectories`. `recover()` is unchanged.
- The negative claims above (the `CLAUDE.md` and the skills of the added worktree are not loaded) are measured by model self-report, not a file trace. The opt-in live canary was played once, on 2026-10-30, with Claude Code CLI 2.1.308. It is a differential test: it checks recall of a planted memory line, not obedience, and each case is paired with a control that differs only in the flag under test. The controls are the `CLAUDE.md` of the added folder with `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`, the `CLAUDE.md` of the parent folder with unrestricted setting sources, and a project skill of the added folder with unrestricted setting sources. A case runs only after its control passed in the same run. The cases use the production flags (the variable at 0 and `--setting-sources user`): the `CLAUDE.md` of the added folder is not read back, the `CLAUDE.md` of the parent folder is not read back, and the project skill of the added folder is not listed. The canary launches the real CLI from an empty directory (temp directories, markers built at run time) and spends a few turns on the cheapest model; it reads the real user configuration.
  - Limits: a single sample, and the model's reply is not a file trace. The unlisted user-level skill case is not covered, since planting one would write to the real user configuration. The test uses recall because obeying a loaded `CLAUDE.md` is unreliable: a first, obedience-based control failed (the answer was `ok` without the marker).
  - Re-run it on every CLI upgrade: `pnpm --filter @openfleet/core test:live -t "arbiter launch flags"` (the script sets `OPENFLEET_LIVE=1`; without it the vitest config does not collect the file).

## Migrations that touch the sessions table

The repository has no contributor migration guide, so this rule lives here. A future migration that rebuilds the `sessions` table (create new, copy, drop, rename) or that uses `REPLACE INTO sessions` must recreate the trigger `sessions_attended_is_fixed_at_creation`: `REPLACE` deletes the row and inserts a new one, so it does not fire a `BEFORE UPDATE` trigger and would silently change `attended`; a dropped table takes its triggers with it. Migration `058_session_attended.sql` defines the trigger to copy. Migration `059_session_read_directories.sql` is a plain nullable `ADD COLUMN` (`sessions.read_directories`, default `NULL`, no backfill, no trigger); its down file drops the column, and a rebuild of the table must carry it over. Migration `060_plan_question_reopens.sql` adds two nullable columns to `plan_questions` (`reopens_batch_id`, `reopens_question_id`, no backfill, no trigger); its down file drops both, and a rebuild of that table must carry them over.
