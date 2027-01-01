# Playbook shims (MIG-05)

The Scape importer converts a playbook into a native one when it can (see
below). A playbook it cannot convert stays in Scape: the report lists it by name
with a reason, as not converted.

**Importing real data is the human's own act only.** No agent runs an import on
a real Scape home, and no agent reads, lists or deletes a real archive note or
database backup.

## Playbook archive (opt-in)

The importer writes no archive note and no note version by default. With
`--archive-playbooks` on the import command, it copies each project's playbooks
into one note named **Playbooks (ex-Scape)**. Descriptions and step authoring
bodies are escaped text, marked `[non converti: playbook]` when the playbook has
no native form. The archive never runs a step and excludes run caches, run
history and secret values. Declared secret names are listed with **to set as
environment variables**. The archive holds every source playbook of the project,
including those also imported natively.

The note is **readable by any session of the project**. Recognised credentials
are masked, with a limit: an opaque value with no recognisable shape in a bash
command, http body or path stays.

A run without the flag leaves the archives of earlier runs exactly as they are.

A manager mission that names a playbook reading tool (`get_playbook`,
`list_playbooks`) points at the archive note with the flag when the mission's
project has that note after the run. Without the flag, for a project with no
playbook, or once the note is removed, it says the playbook stays in Scape. A
re-import that changes the answer rewrites that wording in a mission left alone
in OpenFleet, reported as `updated`.

### Removing an archive already written

Only the human does this. An archive lives in two places:

- the database `<home>/openfleet.db`: the note, its versions and its search index;
- `<home>/backups/`, beside the database: each `openfleet-<schema
  version>-<timestamp>.db` is a full copy (`VACUUM INTO`), taken before a
  migration or before an import that changes an existing database. A copy taken
  after the archive was written holds it.

**What gets deleted:** each note whose id is exactly its own project id followed
by `@scape-playbooks` **and** that the import ledger records as a
`playbook_archive` (one **Playbooks (ex-Scape)** note per project), with all its
versions and its search index entries. The command takes nothing to type but
`<home>`. No other note is touched, whatever its id or title. An archive moved to
another project no longer matches: delete it from the app.

1. Stop the daemon and the app.
2. Make a copy of the database, outside `<home>/backups/`:

```
sqlite3 <home>/openfleet.db "VACUUM INTO '<home>/openfleet-before-removal.db'"
```

3. Remove the notes and scrub the freed pages:

```
sqlite3 <home>/openfleet.db "PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON;
  DELETE FROM notes WHERE id = project_id || '@scape-playbooks'
    AND EXISTS (SELECT 1 FROM scape_import_ledger WHERE kind = 'playbook_archive' AND scape_import_ledger.id = notes.id);
  INSERT INTO note_fts(note_fts) VALUES('optimize');
  VACUUM; PRAGMA wal_checkpoint(TRUNCATE);"
```

`foreign_keys=ON` removes the note versions with their note.

4. Start the app and check the result. Then delete the copy of step 2 and, by
   hand, each backup file that holds the archive: both still contain it. A
   deleted backup is no longer a restore point.

A later `--archive-playbooks` run does not write a deleted note again.

## Native import

A playbook becomes a native OpenFleet playbook only when every cell of it has a
native form. It keeps its Scape id, has origin `imported` and is **unapproved**:
nothing runs before a human approves it. A second import writes nothing. A
playbook changed in Scape and left alone in OpenFleet is updated, loses its
approval and disarms the triggers that run it; one edited in OpenFleet is a
conflict and is kept.

A playbook already imported that no longer converts and was left unchanged in
OpenFleet keeps its last imported content, loses its approval and disarms the
triggers that run it. Approving it again holds until the next import, which
withdraws the approval again. One edited in OpenFleet is a conflict and is left
as it is.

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

The `playbooks` report row counts individual source playbooks. Its `expected`
column counts them all and its `not converted` column those without a native
form. The `nativePlaybooks` row counts the converted ones.

The write, already present and conflict columns of the `playbooks` row stay at
zero without `--archive-playbooks`. With it, they follow the outcome of the
shared project archive. An existing archive with different content is a
conflict; the importer preserves it for manual review. Repeating an unchanged
import writes zero records. Dry runs use disposable snapshots and write nothing
to either home.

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

A `fix/` branch (any letter case) must add or change a test file, or
`open-pr.sh` exits 2 without calling `gh` and says what to do. No flag or
environment variable skips the check. Other branches are not checked.

- Test files are `*.test.ts` (not `*.live.test.ts`), `*.spec.ts` and, under
  `apps/desktop/src-tauri/src`, `*_test.rs` or a `.rs` file with added or
  changed lines in the `#[cfg(test)] mod tests` that ends it.
- A deleted test, a test renamed without a content change, testkits, fixtures
  and e2e support do not count.
- Limit: lines only removed from a `mod tests` do not count, so a fix that just
  removes an `#[ignore]` is refused.
- Renamed files are judged like the others.
- The base is `--base` as GitHub holds it now: the shim fetches it from
  `https://github.com/<owner/repo>.git`, without a password prompt, into a ref
  of the run that it deletes on exit. The local `origin/<base>` is not used.
  The compared change is `base...head`.
- A base that cannot be fetched or compared, or git config that rewrites that
  URL (`url.*.insteadOf`), is a refusal with its cause.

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
