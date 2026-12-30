# Notification triggers

The daemon decides what happened; the desktop decides whether and how to show it. Each trigger is one WebSocket frame `{ type: 'notification.trigger', category, sessionId, ... }` (`NotificationTrigger` in `packages/shared/src/events.ts`). A snapshot never replays a trigger; the one exception on connect is an active `diskLow` alert, sent again after the snapshot. A trigger carries identifiers, a tool name, counts and, for `worktreeGrowth`, a repository name only: never tool input or response, transcript, prompt or question text, path or branch. A client ignores a category it does not know.

| category | extra fields | emitted when |
|---|---|---|
| `agentFinished` | none | a Stop ends the turn and the session is idle |
| `needsInput` | `kind` (`permission` or `input`), `promptKey`, `toolName?` | the session enters a waiting state, once per prompt |
| `toolCompletion` | `toolUseId`, `toolName` | a `PostToolUse` of a top-level agent names its `tool_use_id`, once per id |
| `chatMessage` | `questionKey`, `questionCount` | `update_working_state` adds `questionsForHuman` lines the previous state did not hold |
| `diskLow` | `freeGiB`, `minGiB` (numbers), `alertId` (one per crossing; no `sessionId`) | the disk guard refuses a spawn, a worktree creation or a resume under the free-space threshold; once per crossing, re-armed at the rearm level, and sent again to a client that connects while the free space stays under the threshold or cannot be measured, with the last free space measured under the threshold as `freeGiB`. The desktop shows the fixed banner "Disk space low" with the two numbers, once per `alertId`, follows the master and mute switches, and opens the Inbox |
| `triggerNotice` | `triggerId`, `fireId` (no `sessionId`) | an armed trigger whose RUN is `notify` fires. The frame holds the two ids and no text: the desktop shows the fixed title "Trigger fired" and, as body, the title of the trigger read from `GET /api/triggers/:id`, on one line, without control characters, cut at 80 characters. It follows the master and mute switches, not a category switch, and opens the Inbox |
| `worktreeGrowth` | `removableCount`, `limit` (numbers), `repo` (the repository name, never a path or a branch; no `sessionId`) | a worktree creation finds the limit of removable worktrees reached in a repository of a project whose automatic removal is off; once per crossing, never replayed on connect. The desktop shows the fixed banner "Worktrees to remove" with the body `<repo>: <removableCount> to remove (limit: <limit>).`, the repository name on one line, without control characters, cut at 80 characters. It follows the master and mute switches, not a category switch, and opens the Inbox |

## toolCompletion

- Silent for a sub-agent's tool run (`agent_id` present), for a hook without `tool_use_id`, and for the tools OpenFleet owns (`update_working_state`, `get_working_state`, the todo tools).
- A replayed hook announces nothing: the last 200 ids of each session are remembered, in memory.
- UNVERIFIED: that a real `PostToolUse` carries `agent_id`. The schema accepts it; the daemon also remembers the `tool_use_id` of every `PreToolUse` that names a sub-agent and ignores the matching `PostToolUse`. Capture a real sub-agent payload to settle it.
- One frame per tool run reaches every client, preferences are applied by the desktop; the desktop coalesces them.

## chatMessage

- `questionCount` counts the distinct new lines. A removed, reordered or unchanged question announces nothing; a line whose text changed counts as new; a question removed and asked again announces again.
- `questionKey` is `<sessionId>@<update time>`, unique per update.
- The question text is never sent; the human reads it in the Inbox.
