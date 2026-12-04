# Gemini CLI: reserved repositories

The Gemini CLI adapter runs only in repositories the human reserved for it. A session of the `gemini-cli` harness whose repository is not reserved is refused, at creation and every time it would start again.

## Configuration

`config.json`, key `geminiCli`:

```json
{ "geminiCli": { "reservedRepositories": ["acme/example-app.git"], "binaryPath": "/opt/gemini/bin/gemini" } }
```

- `reservedRepositories`: entries of the form `organisation/name.git`, with exactly one `/`, no `:`, no space and no control character. Default: empty. Any other entry (a name alone, three segments, no `.git`, a trailing `/`, a `..`) is ignored with the warning "must be organisation/name.git"; the warning never quotes the entry.
- `binaryPath`: the absolute path of the pinned Gemini executable, never the `gemini` of the `PATH`. No default. A relative or empty path is ignored with a warning. At registration the path must also hold no `..` segment, exist, be a file and be executable; otherwise the adapter is not registered and a warning says why.
- There is no environment variable: the list is read from `config.json` at boot only. The file is opened without blocking and read through one descriptor, only when it is a regular file smaller than 1 MiB; a file of 1 MiB or more or a short read is ignored with a warning (nothing reserved, no binary pinned). A file that is unreadable, not a regular file (a named pipe, a folder) or not valid JSON reserves nothing and writes no line: the main config check refuses that boot with its own single line.

Each field is checked on its own: an invalid field is ignored with a warning, and the other keeps its valid value. A section that is not an object reserves nothing.

## Registration

The daemon registers the `gemini-cli` harness only when `reservedRepositories` is not empty **and** `binaryPath` is usable. Otherwise the harness does not exist: a session create for it fails with `unknown_harness`, and the card of the new-session form stays disabled.

## How the origin is read

The adapter reads the origin from the Git config file itself. **No process runs** and the read is synchronous: the final verdict and the direct launch share the same synchronous stretch. A binary probe may come between the early check and the final verdict.

1. The directory is resolved once to its real path. That path is the one the harness starts in.
2. `.git` is looked for upward from it. A `.git` folder is the Git directory; a `.git` file `gitdir: <path>` (linked worktree, submodule) points to it, a relative path being resolved from the file.
3. A linked worktree names the shared directory in `commondir`; the `config` read is the one of that shared directory.
4. A config in CRLF is read: one final carriage return per line is dropped, any other carriage return refuses. The `config` is opened without blocking and read through one descriptor, only when it is a regular file smaller than 1 MiB. A short read, a file at or above the cap, or a named pipe refuses. The first `url` of `[remote "origin"]` is the origin, **as written**: no `url.<base>.insteadOf` rewrite applies, and the system, global and environment configuration are not read.

The read refuses (the session is refused) whenever it cannot be certain:

- no repository, no `origin`, no `url`, a missing or unreadable file, a file at or above 1 MiB, a `config` or `commondir` that is not a regular file;
- a `.git` that is a symbolic link or any entry that is neither a folder nor a regular `gitdir:` file: the walk upward does not continue past it;
- a line that opens with `[` and is not a section header (`[section]` or `[section "subsection"]`, blanks before the subsection allowed, a `#` or `;` comment allowed after it), any line that is neither `key = value`, a bare `key` nor a comment (a bare key followed by a comment is a bad config line for Git too);
- an `[include]` or `[includeIf]` section, any mention of `worktreeConfig` (with a value or without), a legacy `[remote.x]` section;
- a quote, a backslash, a `;` or `#` (a comment after the url included), a control character, any character outside printable ASCII, or a continued line in the url value;
- a `config.worktree` file in the Git directory. It is a leftover of a per-worktree configuration that Git would read after the shared one. The refusal message is the usual "this repository is not reserved for Gemini CLI"; an operator who knows the repository is reserved deletes that `config.worktree` file (and unsets `extensions.worktreeConfig`).

## What identifies a repository

The origin is cut to its **last two path segments**: organisation and name. The comparison is case-sensitive and the `.git` suffix is required. Only a space or a tab at the edge of the config value is trimmed, as Git does; any other blank (a no-break space, for example) refuses it.

Accepted origin forms (each gives `acme/example-app.git`):

- `git@host:acme/example-app.git` and `git@host:group/acme/example-app.git`
- `ssh://git@host[:port]/acme/example-app.git` (the port is numeric)
- `https://[user@]host[:port]/acme/example-app.git`
- an absolute local path `/srv/git/acme/example-app.git`

Refused origins: another organisation or name, a different case, no `.git`, a trailing `/`, an empty segment, a `.` or `..` segment, a `?` or `#`, a space or control character, a host that is not made of letters, digits, `.` and `-` (or a bracketed IPv6 address), a port that is not a number, `ftp://` and other schemes, a relative path, a host without `user@` in the scp form.

## The refusal

`Harness.refusalOf` (optional, synchronous) is asked by `SessionService` before anything is written, probed or run. The session is refused with `gemini_repo_not_reserved` (kind `invalid_request`, HTTP 400, retry `never`). The message names neither the origin nor a path.

Where the check runs:

- `POST /api/sessions` with `repoPath` and `branchName`: the real path of the source repository is judged before the branch, the worktree, the hooks directory, the overlay and the project hook exist, and the worktree is made from that same path.
- MCP `create_session`: before the `--version` probe of the binary and before any journal entry.
- Arbiter: the field `read_directories` of the session row stores the repository the arbiter reads, and that repository is judged, never its temporary workspace. The arbiter runner asks before it creates the workspace; `create` judges `readDirectories[0]` for a session of role `arbiter`; a resume after a daemon restart judges the stored `read_directories[0]` again.
- Every session that starts again: reopen, resume at daemon boot, retry of a launch that produced no output, relaunch after a model or permission-mode change. A refused **reopen** throws and keeps the earlier closure of the session. A refused boot resume, retry or relaunch closes the session with `launch_failed` and `gemini_repo_not_reserved`. A session already running is not cut.

The judged path is the resolved real path, and the same one is given to the harness to start. `create` judges it before the binary probe (early check), then again in the synchronous stretch that inserts the row and starts the harness (final verdict).

A create refused by the first check inserts no row, writes no file under the sessions root or the user home, creates no branch, worktree or directory, and never starts or probes the binary. That promise stops there: a refusal at the second check (after the binary probe) has probed the binary; MCP `create_session` may have journaled a note warning before such a late refusal; the arbiter runner creates its temporary workspace after the first check and removes it when the second check refuses.

## Limits

- The origin is declared by the repository itself. The check protects against a mistake of an honest user; it does not stop someone who edits the `origin` of a repository on purpose.
- A `url.<base>.insteadOf` rewrite is not applied: the origin as written in the config is judged.
- Names are compared as written: `Acme/App.git` and `acme/app.git` are two repositories.
- A folder inside a repository is judged as that repository, as Git does.
- Out of scope: another process of the same account that moves or replaces the repository or its link while a session is created, or between the creation and the first message, is not detected. The check holds on the path resolved at the moment of the check, and the Gemini runner does not check again at the first turn.
- An arbiter resumed with a read path that became a link after the fact: the stored path is no longer canonical and is not followed.
- `git rev-parse` and `git worktree add` open the repository path again after the check: a narrow window of the same nature.
- A post-create hook of a worktree that changes the origin is refused after the worktree exists.
- The reader validates the syntax of the value of `remote.origin.url` only. The values of the other keys are not validated: a config that Git rejects (`fatal: bad config line`) can be accepted by the reader when its origin url is readable. The repository is unusable for Git anyway, and the origin read is the one the repository declares.
- A section header whose comment ends with a backslash (`[user] # see C:\`) is refused by the reader although Git accepts it. The refusal is conservative and has no security effect.
- The rule of one final carriage return applies to the lines read as keys, headers or the origin url. An inner carriage return in a comment line or in the value of another key is ignored, as Git does.
