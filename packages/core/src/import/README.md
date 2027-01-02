# Scape import at cutover

Knowledge snapshot import uses the same packaged entry before daemon boot:
`node /absolute/daemon.mjs import knowledge --file /absolute/snapshot.json --mapping /absolute/mapping.json --home /absolute/target-home --dry-run`.
The separate offline `--activate` operation transfers ownership only after a sealed
final import. Final import and activation require `--mem02-acceptance` referencing
an independently accepted MEM-02 delivery. See
[the knowledge cutover runbook](../../../../docs/knowledge-cutover.md) for the export
contract, freeze proof, report files and rollback ownership.

The core bundle accepts `import scape` before starting the daemon. Quit
OpenFleet before a real import. The importer refuses a target used by a running
daemon. Use Node 26 or newer.

From a checkout:

```sh
pnpm --filter @openfleet/core import:scape --home "$HOME/.openfleet" --dry-run
```

From a built bundle (no TypeScript runner required):

```sh
node apps/desktop/src-tauri/resources/daemon/daemon.mjs import scape --home "$HOME/.openfleet" --dry-run
```

From an installed DMG, use its embedded Node and resource entry:

```sh
/Applications/OpenFleet.app/Contents/MacOS/node /Applications/OpenFleet.app/Contents/Resources/resources/daemon/daemon.mjs import scape --home "$HOME/.openfleet" --report-dir "$HOME/Documents/superpowers/openfleet" --dry-run
```

The desktop executable is a GUI entry. It does not install an `openfleet`
command in PATH. The resource command above is the packaged CLI entry.
Installing a system-wide `openfleet` command or a GUI subcommand remains a
separate packaging decision. The embedded Node must match the machine architecture.

For a rehearsal, keep the target home and report in the gitignored scratch folder:

```sh
/Applications/OpenFleet.app/Contents/MacOS/node /Applications/OpenFleet.app/Contents/Resources/resources/daemon/daemon.mjs import scape --home "$PWD/.scratch/scape-cutover/home" --scape-dir "$HOME/.scape" --report-dir "$PWD/.scratch/scape-cutover/reports"
```

Report counts only and remove rehearsal artifacts after validation.
Remove `--dry-run` to write. Run `import scape --help` for the source, project,
report, state and re-import flags. `--dry-run` creates no report or target home.

At the final cutover, explicitly send the report to the OpenFleet project docs
folder, as required by the cutover plan sections 3 and 6:

```sh
pnpm --filter @openfleet/core import:scape --home "$HOME/.openfleet" --report-dir "$HOME/Documents/superpowers/openfleet" --dry-run
pnpm --filter @openfleet/core import:scape --home "$HOME/.openfleet" --report-dir "$HOME/Documents/superpowers/openfleet" --allow-reimport
```

The same flags work through the packaged entry. `--report-dir` writes
`import-report.md` there instead of in the target home; a dry run prints the
report and writes no file. Save the report before another run overwrites it.
Linking `projects.docs_folder_path` alone does not route the report there.

Archived projects, archived notes and their versions are excluded. Previously
imported records remain in OpenFleet and appear as removed in Scape on a full
re-import. Orphan datastore files (including the retired `FDD4ACA0` project)
are listed but never read. A metadata store without a backing table is listed
separately from an empty table. Supported rich column formats and kanban title,
card fields, column order and showUngrouped are preserved. Unsupported or invalid
view properties remain listed as losses, including partially preserved lists.
Re-import enriches intact views imported by older versions; local edits remain conflicts.

A re-import that finds the new Scape name of a table, column or view taken leaves
that record as it was (old name and everything else), counts a conflict, names it
under "Names kept because the new one is taken". The rest is written, except what
needs the kept name: a new table or column that asks for it, and the rows of that
table, are not written until the name is free. The report has no line for a new
table or a view refused that way.
No provisional names are used: a swap counts 2 conflicts on each re-import until,
in Scape, both have names nothing in the project holds (give provisional names,
re-import, give the final names, re-import). A name freed later in the same run
(tables are walked in Scape `displayName` order) is applied by a later re-import.

The section "Columns missing from OpenFleet" (`missingColumnLines` in JSON) lists
each column that is not written into a table OpenFleet holds because another
column of that table holds its name or because the column was deleted in
OpenFleet. It also names the table when a row is held back for that reason alone.
The columns of a table that OpenFleet lacks are never listed. The section is
absent when there is nothing to list.

When every column a table lacks was deleted in OpenFleet, a re-import writes the
rows of the table without the cells of those columns, and their history entries
as Scape holds them, including the ones that name a deleted column. The column is
not created again. The table stays held in two cases: one of its missing columns
is refused for a taken name, or its natural key, in Scape or in OpenFleet, is a
missing column. In a table edited in OpenFleet (renamed, or given another key),
Scape's key no longer holds the rows, and the table counts as a conflict.

The import writes a natural key only once the OpenFleet table holds its column;
until then the table keeps the key it has. To release a table held by its key:
in Scape, remove the key or pick a column the table has in OpenFleet, then
re-import. When the missing key is the one OpenFleet holds, on a table edited in
OpenFleet, changing or removing the key in Scape does not release it: in
OpenFleet, clear the key with `set_data_store_natural_key` (column: null), then
re-import. It is an MCP tool: ask an agent of the table's project to call it,
then quit OpenFleet before the re-import.

Limit: a row that held a value in the deleted column is not written. Deleting the
column removed its cell, changed `updated_at` and added an OpenFleet history
entry, so a re-import counts the row as a conflict and leaves it as it is, even
when Scape changed another of its cells.

View sort: `sortColumnID` and `sortDescending` become `orderBy: [{ columnId, dir }]` on grid and kanban views (ascending when `sortDescending` is absent). A `sortColumnID` that names no imported column creates no `orderBy`; the view is listed under "View settings not converted" with `sortColumnID`. A `null` or empty `sortColumnID` means no sort column. A `sortDescending` that is not a boolean, or that comes without a sort column, is listed (the former is read as ascending). `sortMode` is never converted: its semantics are not established on the Scape side, and no value is guessed. Each view holding one is listed with its raw value (`sortMode = <value>`, neutralized; an object or array shows as `(object)` or `(array)`).

Lexical conversion: links, autolinks, horizontal rules, tabs and checklist items (`- [x]` / `- [ ]`) are converted. A link is converted only when its URL starts with `http://`, `https://` or `mailto:` (any letter case), is at most 2048 characters long and holds only letters, digits and `-._~:/?#@!$&'*+,;=%` (so no space, parenthesis, `<`, `>`, bracket, backslash, backtick, quote, control or invisible character), and its text has no line break, paired brackets (a backslash escapes the character after it), no trailing backslash and an even number of backticks. Any other link keeps its marker and its text, and the URL is lost. A converted URL is kept as it is: a `https://user:pass@host` URL in a source note reaches the imported Markdown with its credentials, because the import does not mask secrets held in notes. The type name written in a `[non converti: ...]` marker is one line, with backslashes shown as slashes and brackets as parentheses. A `!` right before a link is escaped so it cannot turn the link into an image. A tab node always becomes one tab. A node type that is not a non-empty string is named `(sans type)` (a number or boolean is named by its value). Nesting deeper than 100 levels is cut with a `[non converti: nesting-too-deep]` marker, and the text below the cut is lost.

The report section "Note versions with unconverted lexical content" names each note (title) and version number (rev) holding content without a markdown form, with the label of each loss. An unknown node leaves a `[non converti: type]` marker followed by its children or its own text, so no text is lost outside the nesting cut. Lost on purpose: the style of a run with an underline, subscript, superscript or highlight bit (`text-format:8`, `32`, `64`, `128`), and every node type with no markdown form (the marker and the type name remain). Also lost, reported without a marker: a text run's CSS style, and a style or format on a code token (`text-style`), the indentation of a block outside a list (`indent`), a center, right, justify or end alignment (`alignment`), the span of a merged table cell (`merged-table-cell`), a cell's background color (`table-cell-background`) and a header cell below the first row (`table-header`). The link of a mention whose note, table or playbook is not imported is lost and reported (`mention:note-not-imported`, `mention:table-not-imported`, `mention:playbook-not-imported`): the mention becomes its label as plain text, and only one with a blank label leaves a marker. An item counts as imported when the home already holds it or a full import carries it (a playbook only when it has a native form), so `--project` writes the same bodies as a full run; an item deleted in OpenFleet does not count.
Without showUngrouped, core omits ungrouped rows and desktop displays them,
preserving each surface's historical default. Explicit true/false overrides both.

## Cleaning the laws copied into the missions

An earlier import wrote the approved laws into each manager mission, under `## Laws` / `### Standing laws`. A re-import of a manager whose mission is intact rewrites the mission without the `### Standing laws` block the import composed (`updated`, `profile_rev` +1). A mission edited in OpenFleet stays as it is (`conflict`). Copies written by hand in the notes (a second `Laws` section, `Guardrails`) are never touched by the re-import. The `clean-laws` command is the way to clean without a Scape source, and it runs only when a human confirms: a plan first, then `--apply --confirm <fingerprint>`:

```sh
pnpm --filter @openfleet/core import:scape clean-laws --home "$HOME/.openfleet"
pnpm --filter @openfleet/core import:scape clean-laws --home "$HOME/.openfleet" --apply --confirm <fingerprint>
```

The first call is a plan: counts (managers to clean, removable copies, bytes saved, conflicts, copies to review by hand) and a fingerprint, and nothing is written. `--apply` refuses without `--confirm`, or with a fingerprint that is not the one of the current plan, and then asks to read the plan again; it also refuses while the daemon runs. An applied cleanup backs the database up first and removes only a block that matches the active laws exactly; a mission edited in OpenFleet is a conflict and kept. Laws or Guardrails sections written by hand in the notes are never touched, only counted. A second run removes nothing. `--json` prints `{ mode, report, fingerprint? }`; the output never holds a law text.

## Claude memory of the managers

Each imported manager boots with the Claude auto-memory of its Scape Argus. The
Claude CLI keeps that memory per working directory, in
`<claude dir>/projects/<cwd with every non-alphanumeric character replaced by "-">/memory`.
The importer reads the Scape side folder (the cwd is `<scape dir>/argus/<Argus id>`)
and copies it to the folder of the new cwd, which is the session directory stored
for the manager (`<home>/managers/<folder>`).

- `--claude-dir` is the Claude config folder that receives the memory (default `~/.claude`).
- `--scape-claude-dir` is the one that holds the Scape memory (default: `--claude-dir`). Give both for a rehearsal that reads the real `~/.claude` and writes a scratch folder.
- Only the regular `*.md` files directly in `memory/` are copied (MEMORY.md and the topic files). Links, sub-folders and other files are not copied; a link is reported as not converted.
- Size caps: 256 KiB per file and 2 MiB per manager (files taken in name order). A file over a cap is skipped whole, never truncated, and reported as not converted. A cwd whose Claude folder name exceeds 200 characters is not converted either: the Claude CLI hashes such names.
- A file never overwrites a different one. Same content is already present; a different file the import did not write, a file edited in OpenFleet since the last import, or a file deleted there is a conflict and is left alone. A Scape change to a file OpenFleet left alone is applied (updated).
- A second run writes nothing. `--dry-run` reads only and creates no folder. The Scape side is never written. A failed run removes the files and folders it created and restores the files it overwrote.
- The report carries the entity `memories` (one count per file) and never prints a memory text.

A home that already holds the imported managers takes the memories alone with
`--allow-reimport`: every other family is already present and nothing else is written.

Cutover command, after the dry runs:

```sh
pnpm --filter @openfleet/core import:scape --home "$HOME/.openfleet" --claude-dir "$HOME/.claude" --report-dir "$HOME/Documents/superpowers/openfleet" --allow-reimport
```

## Lexical to Markdown policy

Ordinary text keeps its authored Markdown characters, including `*`, `_`,
links, backslashes and HTML-looking text. The converter applies the explicit
Lexical bold/italic/strike/code wrappers without globally escaping text.
This preserves Markdown already authored in Scape; an unformatted `*word*`
can therefore become emphasis in a Markdown renderer. Markdown notes bypass
conversion entirely. Mentions use OpenFleet's explicit reference syntax.

Headings fold linebreaks into spaces so all text stays in one heading.
Nested-list wrappers attach to the preceding parent item; a leading wrapper
gets an empty parent item, including its ordered-list number.

Tables use the first row as their header and pad every row to the widest row.
They never discard extra cells. Pipes are escaped, including pipes after an
even run of backslashes; an already escaped pipe is left alone. Cells flatten
block boundaries and linebreaks to `<br>`. Cell headings keep their text,
lists keep their textual markers, and fenced code becomes one inline code
span per line. Code language and block layout inside cells are not preserved.
Empty tables with no cells are omitted. These are Markdown export rules;
the desktop's lightweight preview does not render all Markdown features.
