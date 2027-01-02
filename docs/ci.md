# CI

## En bref

The GitHub `ci` workflow is disabled. The merge check is the local [pre-push hook](#the-pre-push-hook): a change is safe to merge only when the hook passes on it. `.github/workflows/ci.yml` still describes five jobs, `rust`, `test`, `e2e`, `test-ubuntu` and `e2e-ubuntu`; the sections below describe what they do when the workflow is enabled.

## What CI runs

Workflow `ci` (`.github/workflows/ci.yml`), disabled. Its file declares triggers on `push` to `main` and on every `pull_request` (`ci.yml:2-5`). Its token is read-only (`ci.yml:7-8`).

| Job | Runner | What it does | Source |
| --- | --- | --- | --- |
| `rust` | `macos-latest`, 30 min timeout | `cargo +1.88.0 test --locked --lib` on the Tauri crate, then Clippy 1.99.0 on all targets with `-D warnings` through `scripts/cargo-clippy.sh` | `ci.yml:11-13,39-42` |
| `test` | `macos-latest`, 30 min timeout | `pnpm install --frozen-lockfile`, `pnpm arch`, `pnpm lint`, `pnpm typecheck`, desktop production build, `pnpm test`, desktop tests | `ci.yml:64-78` |
| `e2e` | `macos-latest`, 30 min timeout | `pnpm install --frozen-lockfile`, installs Chromium for Playwright, `pnpm e2e` | `ci.yml:80-90` |
| `test-ubuntu` | `ubuntu-latest`, 30 min timeout | The same steps as `test` | `ci.yml:92-106` |
| `e2e-ubuntu` | `ubuntu-latest`, 30 min timeout | The same steps as `e2e` | `ci.yml:108-118` |

While the workflow is disabled, none of these jobs runs. None of the five carries `continue-on-error`: a red `rust`, `test`, `e2e`, `test-ubuntu` or `e2e-ubuntu` fails the workflow and the change is not safe to merge. Whether GitHub refuses the merge on a red job depends on the required checks of `main`, which this repo does not record (see [Branch protection](#branch-protection)); `test-ubuntu` and `e2e-ubuntu` block a merge only if that list names them. The four `test` and `e2e` jobs carry a 30 min timeout, as does `rust`. The Ubuntu jobs catch failures that only happen on Linux (inode reuse, macOS path assumptions) and give an independent runner pool when the macOS runners are starved. Tests that need macOS skip themselves on Linux.

Details:

- Node is the exact version of `scripts/release/node-version.txt` in `test` and `e2e` (`node-version-file` in `ci.yml`) and in `live.yml`. `package.json` requires `>=26` (`package.json:7-9`).
- `pnpm arch` runs dependency-cruiser on `packages/core/src`, `packages/shared/src` and `apps/desktop/src` (`package.json:14`). A violation fails the job.
- `pnpm typecheck` runs `tsc --noEmit` on every package, on the desktop app and spec configs, and on `scripts/` (`package.json:12`).
- `pnpm test` is `vitest run` at the repo root (`package.json:11`).
- `pnpm e2e` runs the Playwright tests of `apps/desktop` (`package.json:21`).
- The `rust` job caches Cargo downloads and build outputs. Only a run on `main` saves a missing cache entry (`ci.yml:26-38,52-54`). It writes its extra macOS runner time to the job summary (`ci.yml:43-51`).
- Clippy fails the job on any warning (`-D warnings`, `ci.yml:42`). `scripts/cargo-clippy.sh` keeps Clippy's exit code (`cargo-clippy.sh:16`) and adds a diagnostic count to the job summary (`cargo-clippy.sh:11-15`).

A second workflow, `live` (`.github/workflows/live.yml`), never runs on push or pull request. It starts only by hand (`workflow_dispatch`, `live.yml:2,11-12`), uses the `live` environment (`live.yml:24`) and drives a real `claude` CLI. It is not a merge check.

## Required checks to merge

What the code defines: five jobs, `rust`, `test`, `e2e`, `test-ubuntu` and `e2e-ubuntu`, each report a status on the pull request.

What the code does not define: which of them GitHub treats as required. No file in the repo configures this (searched in `.github/`, `README.md`, `RELEASING.md`, `docs/`).

- Required check list on GitHub: **UNVERIFIED**. A human with repo access confirms it with `gh api repos/raphaeldenis/openfleet/branches/main/protection` (the `required_status_checks` field). The exact context names GitHub would list are not recorded either; `gh pr checks <number>` on any PR shows the names it reports.
- Which checks should be required: **à décider par le mainteneur**.

## Branch protection

**UNVERIFIED.** Branch protection is a GitHub setting. The repo does not store it, and this guide was written without access to it. To read the real state, a human runs:

```
gh api repos/raphaeldenis/openfleet/branches/main/protection
```

A 404 answer ("Branch not protected") means no protection is configured. Rulesets are a separate API: `gh api repos/raphaeldenis/openfleet/rulesets`.

What the repo does say about merging: the default merge policy is human. An agent opens a draft PR, a person marks it ready and merges it, unless a project opts into merging on green checks (`docs/adr/0003-merge-policy-human-by-default.md:8`). That is a working agreement, not a GitHub rule. Whether GitHub enforces it: UNVERIFIED, same command.

The release flow tags and pushes only once its own checklist is green (`RELEASING.md:46`). It does not name a CI check.

## Replay CI on your machine

### The pre-push hook

`pnpm install` sets up a husky hook (`package.json`). `.husky/pre-push` runs `sh scripts/pre-push.sh "$@"`. Run it by hand from the repo root with `sh scripts/pre-push.sh`. When its standard input is a terminal (a manual run, no refs piped by git), it treats the current `HEAD` as the push; otherwise it reads the pushed refs from standard input. The GitHub `ci` workflow is disabled, so this hook is the proof a change needs before it is merged.

Steps, in order, stopping at the first failure. All of them run whatever files the push touches. The forbidden-names check comes first, then:

1. `pnpm install --frozen-lockfile`
2. `pnpm arch`
3. `pnpm lint`, then `pnpm typecheck`
4. `pnpm --filter @openfleet/desktop build`
5. `pnpm test`
6. core tests with a `PATH` of `node` and `pnpm` plus `/usr/bin` and `/bin`, no `claude`, an empty `HOME` (`claude_free_core_tests`); skipped without failing when `pnpm --version` cannot run in that environment, and skipped when `claude` is not installed
7. `pnpm --filter @openfleet/desktop test`
8. `cargo test --lib` (Rust 1.88.0 read from `Cargo.toml`) and Clippy 1.99.0 with `-D warnings`. The hook fails if Cargo or rustup is missing.
9. `pnpm e2e`, unless `scripts/pre-push.conf` holds `E2E=off`; the hook then prints `e2e : non joué, coupé par le réglage du dépôt`. `OPENFLEET_PREPUSH_E2E=1` forces it.

Switches and guards:

| What | Effect | Source |
| --- | --- | --- |
| `OPENFLEET_PREPUSH_DRYRUN=1` | on a call by hand, prints each step instead of running it; a `git push` ignores it and runs every step; the Node, untracked-file, forbidden-names, Cargo and rustup checks still run | `run_step` |
| `E2E=off` in `scripts/pre-push.conf` | cuts the e2e off; deleting the line restores it | `is_e2e_cut_off` |
| `OPENFLEET_PREPUSH_E2E=1` | runs the e2e despite the cut-off | `is_e2e_cut_off` |
| Node other than the version in `scripts/release/node-version.txt` | the hook refuses to run, naming the expected version | `assert_pinned_node` |
| Untracked, non-ignored files under `packages`, `apps`, `scripts` | the hook fails: CI's clean clone would not have them | `assert_no_untracked_test_inputs` |
| Dirty tree (`git status --porcelain --untracked-files=all`) on a push that includes `HEAD` | the hook fails before any step, giving the number of paths and no name, and ends with how to clear the tree (commit what belongs to the push, stash the rest, or move untracked files under `.scratch/`, which is deleted with the worktree): no proof could be written. When `git status` fails, it says that the state of the working tree cannot be read. Exception: an untracked file under `packages`, `apps` or `scripts` is refused first, with up to five file names (row above) | `refuse_dirty_tree_push` |
| Uncommitted tracked changes in those folders, on a push without `HEAD` or a call by hand | warning only | `warn_about_uncommitted_test_inputs` |
| A name from the local list in a tracked file, a file or folder name, a pushed commit message or the branch name | the hook fails with `personal or client-specific name found: <file>:<line>` (or `commit <short sha>`, `branch name`, `file or folder name, entry <n> of git ls-tree -r --name-only <short sha>`), never printing the name nor the line. The list is one name per line, matched case-insensitively, at `~/.config/openfleet/forbidden-names.txt` or at `OPENFLEET_FORBIDDEN_NAMES_FILE`. The step ends in one of three ways: it searches the names; it says `step skipped` on stderr (list absent or holding no name, `CI` set, no pushed ref to compare); or it fails with exit 2 | `pre-push.sh` (`refuse_forbidden_names`), `pre-push-lib.sh` |

The name check scans the tree of each pushed tip and, for each commit the target remote lacks, its message and the files it adds or modifies (read as text), along with the file and folder names of both. It fails (exit 2, `forbidden-names check failed: <step>`, no name printed) when the list cannot be read safely, when no UTF-8 locale is available, when git fails, and when a pushed file name holds a control character (line feed, 0x1f byte, tab). When the check fails on `names list`, rewrite the list in plain characters, one name per line: the push stays refused until then. Limits:

- After changing the address of a remote, run `git fetch --prune <remote>` before the first push: the commits the old `refs/remotes/<remote>/*` refs hold count as published, and the step only rereads what the remote refs do not know.
- A very long new branch is slow: each unpublished commit is read once.
- Names written as a variant the list does not spell (another case is covered, another script or a typo is not) are not found.
- The step compares literally: another encoding or another form of a name is not recognised, so write each spelling on its own line.

A worktree can have no hook: `.husky/_` is generated and untracked, so a worktree without it pushes unchecked. Check with `test -f .husky/_/pre-push`; one `pnpm install` generates it (README, "Pre-push hook").

What the hook does not replay: the Playwright browser install, and the runners of `ci.yml`, macOS and Ubuntu.

`scripts/ci-hook-parity.test.ts` fails when `ci.yml` runs a `pnpm` command that the hook neither runs nor lists as an exception (its `EXCEPTIONS` table).

### scripts/verify.sh

`bash scripts/verify.sh <worktree>` runs three commands inside the given worktree, with `set -euo pipefail`, so the first failure stops it (`verify.sh:2,17-19`):

1. `pnpm arch`
2. `pnpm typecheck`
3. `pnpm --filter @openfleet/core test`

The worktree path is the one argument, or the `WORKTREE` variable. Without it the script prints its usage and exits 2 (`verify.sh:4-8`). It also exits 2 when the path is not a git worktree or has no `package.json` (`verify.sh:11-15`, `shim-guards.sh:3-11`).

`verify.sh` is a subset of the pre-push hook: it does not run `pnpm lint`, the desktop build, the desktop tests, the root `pnpm test`, Cargo, or the e2e. A green `verify.sh` is not the merge check. `scripts/pre-push.sh` is, and it is not a full replay of `ci.yml`: it runs the workflow's commands on your machine (the claude-free core tests need `claude` installed, the e2e can be cut off by `scripts/pre-push.conf`, the Playwright browser install is never run, and the macOS and Ubuntu runners are not reproduced).

## Read a failure

1. Open the pull request, find the red check and click Details. The job log shows each step; the failing step is the first red one.
2. Match the step name to the table below and run the same command locally.

| Failing step in CI | Local command | What a failure means |
| --- | --- | --- |
| `pnpm arch` | `pnpm arch` | An import breaks a layering rule. The line reads `error <rule>: <importing file> → <imported file>`. Fix the import, not the rule (`README.md:192`). |
| `pnpm typecheck` | `pnpm typecheck` | A TypeScript error in a package, the desktop app, its specs or `scripts/`. |
| `pnpm --filter @openfleet/desktop build` | same | The production build fails (budgets, strict templates: `README.md:213`). |
| `pnpm test` | `pnpm test` | A root vitest test fails. |
| `pnpm --filter @openfleet/desktop test` | same | A desktop test fails. |
| Test Tauri library with the declared minimum Rust version | `cargo +1.88.0 test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --lib` (with `TAURI_CONFIG` as in `ci.yml:15`) | A Rust test fails. |
| Lint all Tauri targets with pinned Clippy | `sh scripts/cargo-clippy.sh cargo +1.99.0 clippy --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets -- -D warnings` | Clippy reports a warning or error. The summary line at the end gives the count. |
| `pnpm e2e` | `pnpm e2e` | A Playwright test fails. |

Other facts that help:

- No branch and no pull request runs the `ci` workflow while it is disabled.
- The `live` workflow needs the secret `CLAUDE_CODE_OAUTH_TOKEN` in the `live` environment (`live.yml:8`). Its value is never in the repo and is not described here.

## Known gaps

- Required checks and branch protection: UNVERIFIED, see above.
