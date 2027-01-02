# Git guardrails

`.claude/hooks/block-dangerous-git.py` is a PreToolUse(Bash) hook. It refuses git commands that rewrite history, discard work or force a push, and fails closed on a payload or a git command it cannot parse. Tests: `scripts/block-dangerous-git.test.ts`.

The hook is a best-effort deterrent, not a complete shell filter. The real guarantee is GitHub branch protection on `main` (no force-push, pull request required) and the absence of delete rights, both set by the maintainer.

## Merging

`sh scripts/merge-pr.sh <number>` is the only merge gesture. A `git push` first removes any earlier proof of the commits it pushes; a call by hand removes none. A green one writes a proof for its commit in `<git common dir>/openfleet-proofs/<sha>`: the sha, its tree, the date, `origin/main`, each step with its duration, and the steps not run with the reason. No proof is written by a dry run, by a call by hand with no pushed ref, when the tree is not clean, or when the push does not include `HEAD`. A push that includes `HEAD` from a dirty tree is refused before any step.

The script refuses a PR whose base is not `main`, whose head has no proof, or whose head does not contain the fetched `origin/main`. It also refuses a PR changing `.husky/`, `scripts/pre-push*`, `scripts/merge-pr.sh`, `.claude/hooks/` or `.claude/settings.json` (which registers the hook) unless `--override-guard-files` is passed after reviewing them. After the merge it checks that the squash commit holds the proven tree.

In agent sessions the hook refuses `gh pr merge`, and the `gh api` calls that merge a pull request or a branch. The web button, a terminal outside an agent session and a proof written by hand are not covered; no GitHub branch protection rule requires the proof.

## Known limits

Classes of command the hook does not cover (`gh` merges have the same limits, plus `gh alias`):

- Substitution in an assignment before the command: `GH_TOKEN=$(gh auth token) gh pr merge 1`.
- Substitution in an argument: `echo $(git reset --hard)`, backticks, `git commit -m "$(git push -f)"`.
- Obfuscated git names: `g''it push -f`, `"g"it push -f`, `$'\x67it' push -f`.
- Command wrappers: `timeout`, `sudo`, `env -i` / `-u` / `-S`, `xargs`, `find -exec`, the `command` builtin, `case ... esac`, `python -c` with `os.system`.
- Aliases: `git -c alias.x='!git push -f' x`, `git config alias.rh ...` followed by `git rh`.
- Option abbreviations: `--no-ver`, `--forc*`.
- Line continuation: `git reset \` followed by a newline and `--hard`.
- Nested quotes inside a double-quoted `$(...)`.

## Known over-refusals

- A heredoc that writes a file and has a body line starting with a dangerous git command is refused.
- `git -C dir commit -m "$(cat <<'EOF' ...)"` is refused; only the plain `git commit -m "$(cat <<'EOF' ...)"` form is accepted.
