# Gemini CLI: reserved repositories

The Gemini CLI adapter runs only in repositories the human reserved for it. A session of the `gemini-cli` harness whose directory is not reserved is refused before anything is written.

## Configuration

`config.json`, key `geminiCli`:

```json
{ "geminiCli": { "reservedRepositories": ["example-app.git"], "binaryPath": "/opt/gemini/bin/gemini" } }
```

- `reservedRepositories`: the names of the reserved repositories, as they end the URL of the `origin` remote. Default: empty. An entry that is empty, or holds a `/` or a `:`, is ignored with a warning.
- `binaryPath`: the absolute path of the pinned Gemini executable, never the `gemini` of the `PATH`. No default. A relative or empty path is ignored with a warning.
- There is no environment variable: the list is read from `config.json` at boot only.

Each field is checked on its own: an invalid field is ignored with a warning, and the other keeps its valid value. A section that is not an object reserves nothing.

## Registration

The daemon registers the `gemini-cli` harness only when `reservedRepositories` is not empty **and** `binaryPath` is present. Otherwise the harness does not exist: a session create for it fails with `unknown_harness`, and the card of the new-session form stays disabled (its availability is fixed in the form; the daemon does not expose it).

## The refusal

`SessionService.create` asks the harness for a refusal (`Harness.refusalOf`, optional) before the binary check and before the session row is inserted. The Gemini adapter reads `git remote get-url origin` in the `directory` of the session (no shell, 5 s limit) and compares the **last segment** of that URL with each reserved name: `example-app.git` matches `git@host:acme/example-app.git` and `https://host/acme/example-app.git`, not `not-example-app.git`.

The session is refused with `gemini_repo_not_reserved` (kind `invalid_request`, HTTP 400, retry `never`) when:

- the origin is not reserved;
- the origin cannot be read: the directory is not a repository, the repository has no `origin`, the directory does not exist, git is missing or exceeds the limit. The refusal fails closed.

The message names neither the origin nor a path. A refused create inserts no row, writes no file under the sessions root or the user home, and never starts the binary.

## Limits

- The check reads the git configuration of the repository with the daemon's environment. A repository whose configuration rewrites the URL of `origin` (`url.<base>.insteadOf`) is judged on the rewritten URL.
- The decision is taken at create time. A resume does not ask again; the origin of a repository changed afterwards is not noticed until a new session.
