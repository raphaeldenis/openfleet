# Gemini CLI: reserved repositories

The Gemini CLI adapter runs only in repositories the human reserved for it. A session of the `gemini-cli` harness whose repository is not reserved is refused, at creation and every time it would start again.

## Configuration

`config.json`, key `geminiCli`:

```json
{ "geminiCli": { "reservedRepositories": ["acme/example-app.git"], "binaryPath": "/opt/gemini/bin/gemini" } }
```

- `reservedRepositories`: entries of the form `organisation/name.git`, with exactly one `/`, no `:`, no space and no control character. Default: empty. Any other entry (a name alone, three segments, no `.git`, a trailing `/`, a `..`) is ignored with the warning "must be organisation/name.git"; the warning never quotes the entry.
- `binaryPath`: the absolute path of the pinned Gemini executable, never the `gemini` of the `PATH`. No default. A relative or empty path is ignored with a warning. At registration the path must also hold no `..` segment, exist, be a file and be executable; otherwise the adapter is not registered and a warning says why.
- There is no environment variable: the list is read from `config.json` at boot only. A `config.json` above 1 MiB is ignored with a warning (nothing reserved, no binary pinned).

Each field is checked on its own: an invalid field is ignored with a warning, and the other keeps its valid value. A section that is not an object reserves nothing.

## Registration

The daemon registers the `gemini-cli` harness only when `reservedRepositories` is not empty **and** `binaryPath` is usable. Otherwise the harness does not exist: a session create for it fails with `unknown_harness`, and the card of the new-session form stays disabled.

## What identifies a repository

The adapter reads `git remote get-url origin` in the directory of the session and keeps the **last two path segments** of that origin: organisation and name. The comparison is case-sensitive and the `.git` suffix is required.

Accepted origin forms (each gives `acme/example-app.git`):

- `git@host:acme/example-app.git` and `git@host:group/acme/example-app.git`
- `ssh://git@host[:port]/acme/example-app.git`
- `https://[user@]host[:port]/acme/example-app.git`
- an absolute local path `/srv/git/acme/example-app.git`

Refused origins: another organisation or name (`other/example-app.git`, `acme/not-example-app.git`), a different case, no `.git`, a trailing `/`, an empty segment, a `.` or `..` segment, a `?` or `#`, a space or control character, `ftp://` and other schemes, a relative path, a host without `user@` in the scp form.

## The refusal

`Harness.refusalOf` (optional, asynchronous) is asked through one path, `SessionService`, before anything is written, probed or run. The session is refused with `gemini_repo_not_reserved` (kind `invalid_request`, HTTP 400, retry `never`) when the origin is not reserved or cannot be read (not a repository, no `origin`, missing directory, git missing, over the 5 s limit, output over 4 KiB). The refusal fails closed. The message names neither the origin nor a path.

The read runs `git` with no shell, a 5 s timeout, a capped output, and an environment without any `GIT_*` variable plus `GIT_CONFIG_NOSYSTEM=1`.

Where the check runs:

- `POST /api/sessions` with `repoPath` and `branchName`: the source repository is judged before the branch, the worktree, the hooks directory, the overlay and the project hook exist.
- MCP `create_session`: before the `--version` probe of the binary and before any journal entry.
- Arbiter: the repository of its manager is judged before the temporary workspace is created; no Gemini arbiter starts in a repository that is not reserved.
- Reopen (`POST /api/sessions/:id/reopen`, automatic restart of a crashed child), resume at daemon boot, retry of a launch that produced no output, and relaunch after a model switch: the repository is judged again. A session whose repository left the list is not started again: it is closed with `launch_failed` and `gemini_repo_not_reserved`. A session already running is not cut.

The judged directory is resolved once (real path) and that same path is given to the harness to start; the origin is not read again after the check.

A refused create inserts no row, writes no file under the sessions root or the user home, creates no branch, worktree or directory, and never starts or probes the binary.

## Limits

- The origin is declared by the repository itself. The check protects against a mistake of an honest user; it does not stop someone who edits the `origin` of a repository on purpose.
- A repository whose configuration rewrites the URL of `origin` (`url.<base>.insteadOf`) is judged on the rewritten URL.
- Names are compared as written: `Acme/App.git` and `acme/app.git` are two repositories.
