#!/usr/bin/env bash
set -euo pipefail

repository=''
title=''
body_file=''
base='main'
head=''
worktree='.'

usage() {
  echo 'Usage: bash scripts/open-pr.sh --repo <owner/repo> --title <title> --body-file <file> --head <published-branch> [--base <branch>] [--worktree <dir>]' >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  [ "$#" -ge 2 ] || usage
  case "$1" in
    --repo) repository="$2" ;;
    --title) title="$2" ;;
    --body-file) body_file="$2" ;;
    --base) base="$2" ;;
    --head) head="$2" ;;
    --worktree) worktree="$2" ;;
    *) usage ;;
  esac
  shift 2
done

[ -n "$repository" ] || usage
[ -n "$title" ] || usage
[ -f "$body_file" ] || usage
[ -n "$base" ] || usage
[ -n "$head" ] || usage

source "$(dirname "${BASH_SOURCE[0]}")/shim-guards.sh"
require_git_worktree "$worktree"
require_published_branch "$worktree" "$head"

refuse() {
  echo "open-pr: $1" >&2
  exit 2
}

# Prints the path a file has in the base: its old one when the branch renames it.
path_in_base() {
  local status from to
  local base_path="$1"
  while IFS= read -r -d '' status && IFS= read -r -d '' from && IFS= read -r -d '' to; do
    [ "$to" != "$1" ] || base_path="$from"
  done <"$renamed_files"
  printf '%s' "$base_path"
}

# Succeeds when the branch adds or changes lines of the `mod tests` closing a Rust source file.
brings_rust_test_module_lines() {
  local path="$1"
  local base_path module_line
  base_path="$(path_in_base "$path")"
  module_line="$(git -C "$worktree" show "refs/heads/$head:$path" |
    awk '/^mod tests [{]/ && previous == "#[cfg(test)]" { found = NR - 1 } { previous = $0 } END { print found + 0 }')" || return 1
  [ "$module_line" -gt 0 ] || return 1
  # A hunk header reads "@@ -a,b +start,count @@": count is 1 when left out and 0 for a pure deletion.
  git -C "$worktree" diff --find-renames -l0 --no-color --no-ext-diff --unified=0 --inter-hunk-context=0 "$run_ref...refs/heads/$head" -- ":(top,literal)$base_path" ":(top,literal)$path" |
    awk -v module_line="$module_line" '
      /^@@ / { split($3, added, "[+,]"); count = added[3] == "" ? 1 : added[3]; if (count > 0 && added[2] + count > module_line) found = 1 }
      END { exit !found }'
}

is_test_change() {
  case "$1" in
    *.live.test.ts) return 1 ;;
    *.test.ts | *.spec.ts) return 0 ;;
    apps/desktop/src-tauri/src/*_test.rs) return 0 ;;
    apps/desktop/src-tauri/src/*.rs) brings_rust_test_module_lines "$1" ;;
    *) return 1 ;;
  esac
}

# Reads the base as GitHub holds it, through a ref of this run: the local origin/<base> may be behind.
require_test_change() {
  local base_url="https://github.com/$repository.git"
  local path
  [ "$(git -C "$worktree" ls-remote --get-url "$base_url")" = "$base_url" ] ||
    refuse "git config rewrites $base_url (url.*.insteadOf), so $base cannot be fetched from it"
  run_ref="refs/open-pr/$$"
  changed_files=''
  renamed_files=''
  trap 'git -C "$worktree" update-ref -d "$run_ref"; rm -f "$changed_files" "$renamed_files"' EXIT
  GIT_TERMINAL_PROMPT=0 git -C "$worktree" fetch --quiet --no-tags "$base_url" "+refs/heads/$base:$run_ref" ||
    refuse "cannot fetch $base from $base_url"
  changed_files="$(mktemp)" || refuse 'cannot create a temporary file'
  git -C "$worktree" diff --find-renames=100% --diff-filter=AM --name-only -z "$run_ref...refs/heads/$head" >"$changed_files" ||
    refuse "cannot list the files $head changes since $base"
  renamed_files="$(mktemp)" || refuse 'cannot create a temporary file'
  git -C "$worktree" diff --find-renames -l0 --diff-filter=R --name-status -z "$run_ref...refs/heads/$head" >"$renamed_files" ||
    refuse "cannot list the files $head renames since $base"
  while IFS= read -r -d '' path; do
    if is_test_change "$path"; then return 0; fi
  done <"$changed_files"
  refuse "$head brings no new or changed test. Add or change a test that reproduces the bug, commit, push, then run this again. If no test is possible, move the work to a chore/ or docs/ branch."
}

# Matched without case: a case-insensitive file system reads Fix/ as fix/.
case "$head" in
  [Ff][Ii][Xx]/*) require_test_change ;;
esac

gh pr create --repo "$repository" --title "$title" --body-file "$body_file" --base "$base" --head "$head"
