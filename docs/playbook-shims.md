# Playbook shims (MIG-05)

The Scape importer archives each project's playbooks in one note named
**Playbooks (ex-Scape)**. Descriptions and step authoring bodies are escaped
text, marked `[non converti: playbook]` when the playbook has no native form
(see below). The archive never runs a step and
excludes run caches, run history and secret values. Declared secret names
are listed with **to set as environment variables**. The archive holds every
source playbook, including those also imported natively.

## Native import

A playbook becomes a native OpenFleet playbook only when every cell of it has a
native form. It keeps its Scape id, has origin `imported` and is **unapproved**:
nothing runs before a human approves it. A second import writes nothing. A
playbook changed in Scape and left alone in OpenFleet is updated, loses its
approval and disarms the triggers that run it; one edited in OpenFleet is a
conflict and is kept.

A playbook already imported that no longer converts keeps its last imported
content, loses its approval and disarms the triggers that run it. Approving it
again holds until the next import, which withdraws the approval again.

| Scape cell | Native import |
| --- | --- |
| `http`, `manual`, `waitFor` | converted |
| `readFromStore`, `writeToStore` | converted when the table and every named column are imported for the same project |
| `subPlaybook` | converted when the called playbook is converted too |
| `bash` | archived: a command string is never executed; rewrite it as a `script` cell |
| `scapeTool` | archived: `tool` cells do not run yet |
| `claudePrompt`, `claudeSession`, `customTool`, `calendarEvent` | archived: no runner |

The conversion is strict: an unknown field or shape, an invalid input, a flow
the save checks refuse, or a value that looks like a literal credential keeps
the whole playbook archived only. In an `http` cell, a literal value is stored
only for the headers `Accept`, `Accept-Language`, `Cache-Control`,
`Content-Type`, `User-Agent` and `X-GitHub-Api-Version`. Every other header, a
bearer token and a basic password may hold secret references only; a URL with
userinfo, or a literal value in a credential-named query parameter, keeps the
playbook archived. A request body is checked for well-known credential formats
only. The dry run counts every cell by kind and
every archived playbook by reason, so run it first:

```
pnpm --filter @openfleet/core import:scape --home <home> --dry-run --state-dir <state-dir> --claude-dir <claude-dir>
```

Read its **Native playbooks** section. The storage shape of a Scape playbook
step is inferred, not confirmed: a reason such as `unknown playbook step field
<name>` on many playbooks means the importer must learn that field. Review each
imported playbook before approving it: step output names can differ between
Scape and OpenFleet.

Declared and referenced secret names are recorded as `missing` for the
playbook. No value is read, copied or logged; enter each one again in
OpenFleet. A later import removes only the missing declarations the import made
itself.

### Triggers

No Scape trigger is imported, because its storage shape is not known. The dry
run reports how many Scape holds. Recreate each one by hand and leave it
disarmed until reviewed.

Follow-up: a human can dump the schema alone (no rows), so a later import can
read triggers: `sqlite3 ~/.scape/notes.sqlite ".tables"`, then
`sqlite3 ~/.scape/notes.sqlite ".schema <trigger table>"`. An agent does not run
these commands.

## Report counts

The `playbooks` report row counts individual source playbooks. Its write,
already present and conflict counts follow the outcome of their shared
project archive. An existing archive with different content is a conflict;
the importer preserves it for manual review. Repeating an unchanged import
writes zero records. Dry runs use disposable snapshots and write nothing
to either home. Its `not converted` column counts the playbooks without a
native form. The `nativePlaybooks` row counts the converted ones.

## OpenFleet mapping

Run these commands from the selected worktree. `$WORKTREE` is its absolute
path. Existing machine scripts remain outside the repository; no secret
or machine script is copied into git.

| Playbook | Script path | Bash call |
| --- | --- | --- |
| verify | `scripts/verify.sh` | `bash scripts/verify.sh "$WORKTREE"` |
| dev-servers | `~/Documents/scape-team/openfleet/dev-servers.sh` | `WORKTREE="$WORKTREE" bash "$HOME/Documents/scape-team/openfleet/dev-servers.sh"` |
| dev-servers-stop | `~/Documents/scape-team/openfleet/dev-servers-stop.sh` | `bash "$HOME/Documents/scape-team/openfleet/dev-servers-stop.sh"` |
| github-issue | `~/Documents/scape-team/openfleet/github-issue.sh` | `NUMBER=123 bash "$HOME/Documents/scape-team/openfleet/github-issue.sh"` |
| qa-browser | `~/Documents/scape-team/openfleet/qa-browser.sh` | `bash "$HOME/Documents/scape-team/openfleet/qa-browser.sh"` |
| open-pr | `scripts/open-pr.sh` | `bash scripts/open-pr.sh --repo owner/repo --title "$PR_TITLE" --body-file "$PR_BODY_FILE" --base main --head "$BRANCH"` |

`verify.sh` runs architecture, strict type checking and the full core suite,
stopping at the first failure. It does not start servers or run browser e2e.
The push hook owns local e2e decisions. Both shims first check with
`git rev-parse --is-inside-work-tree` that the directory is a worktree
(`verify.sh` takes it as its argument, `open-pr.sh` as `--worktree`, default
the current directory); bare repositories and paths outside a repository are
refused with exit 2 before `pnpm` or `gh` run.

`open-pr.sh` never pushes. Publish the branch separately (`git push -u origin
"$BRANCH"`), then pass it with `--head`. The shim refuses a missing `--head`,
a branch absent from `origin` and a local branch whose commit differs from
`origin/<branch>` (it reads the local remote-tracking ref, so fetch after
pushing from another clone). It then calls `gh pr create --head`, which keeps
`gh` from offering to push or fork. It sends an existing body file;
authentication stays with the user's configured GitHub CLI.

The importer archives playbook text with `@` and line-start Markdown markers
written as numeric entities, so an archived `@note:…` never expands and no
description renders as a code, heading, list or quote block.

### Child permissions

The manager must configure its child's Bash permission rules to allow the
exact script invocations above (with the selected worktree path). Bash can
then invoke the scripts directly without a Scape playbook tool or subscription
gate. A script cannot grant its own permission or bypass a harness approval;
the actual no-prompt check belongs to cutover acceptance with that child.

Do not start or stop shared dev servers during migration validation.
Existing machine scripts own the shared ports and process lifecycle.

## Follow-ups

The CCM `verify`, `dev-servers`, `dev-servers-stop`, `open-mr`, `jira-issue`
and `qa-login` are archived without an OpenFleet script pointer. CCM's
cutover depends on its project-specific tooling (including MIG-07 for Jira).
OpenFleet `qa-e2e` remains a follow-up: use the existing push hook for local
browser tests, rather than treating `qa-browser` as equivalent to e2e.

Mission note #46 remains byte-for-byte subject to the existing MIG-01/MIG-02
note conversion. Update its tool instructions in a separate mission edit
after confirming the live call inventory; the importer does not rewrite
mission prose.
