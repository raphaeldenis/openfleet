#!/bin/sh
# Runs the checks CI runs (.github/workflows/ci.yml) so a red CI is caught before the push.
# Invoked by .husky/pre-push (git passes the pushed refs on stdin); also runnable by hand: sh scripts/pre-push.sh
# OPENFLEET_PREPUSH_DRYRUN=1 prints the steps of a call by hand without running them. A git push ignores it: git passes the remote as arguments.
# Every step runs whatever the push touches. scripts/pre-push.conf cuts the e2e off; OPENFLEET_PREPUSH_E2E=1 forces it.
# The e2e picks free ports itself, so a running dev server never blocks it.

PINNED_NODE_VERSION_FILE=scripts/release/node-version.txt
SETTINGS_FILE=scripts/pre-push.conf
TAURI_MANIFEST=apps/desktop/src-tauri/Cargo.toml
CLIPPY_RUST_VERSION=1.99.0
DIRTY_TREE_REFUSAL="the working tree is not clean"
UNREADABLE_TREE_REFUSAL="the state of the working tree cannot be read"
SAFE_WAY_OUT="Commit what belongs to this push; stash the rest, or move untracked files under .scratch/ (.scratch/ is deleted with the worktree). Delete or discard nothing to pass."

fail() {
  echo "pre-push: $1" >&2
  exit 1
}

run_step() {
  step_name=$1
  shift
  if [ "$is_dry_run" = yes ]; then
    echo "pre-push: ▷ $step_name (dry run) — $*"
    return 0
  fi
  echo "pre-push: ▶ $step_name"
  step_started_at=$(date +%s)
  step_skip_reason=
  "$@" || fail "✖ failed at step '$step_name' — push aborted"
  step_seconds=$(($(date +%s) - step_started_at))
  echo "pre-push: ✔ $step_name (${step_seconds}s)"
  if [ -n "$step_skip_reason" ]; then
    record_not_run "$step_name" "$step_skip_reason"
  else
    record_in_proof "step: $step_name | ok | ${step_seconds}s"
  fi
}

record_in_proof() {
  proof_body="$proof_body$1
"
}

record_not_run() {
  record_in_proof "not-run: $1 | $2"
}

read_working_tree_changes() {
  changes=$(git status --porcelain --untracked-files=all)
}

is_head_pushed() {
  printf '%s\n' "$pushed_refs" | awk -v head="$1" '$2 == head { found = 1 } END { exit !found }'
}

# Sets proof_refusal to why this run cannot prove HEAD, or to nothing.
check_proof_preconditions() {
  proof_refusal=
  if [ "$is_manual_call" = yes ]; then
    proof_refusal="the call is by hand, with no pushed ref"
  elif ! is_head_pushed "$proven_sha"; then
    proof_refusal="the push does not include HEAD"
  elif ! read_working_tree_changes; then
    proof_refusal=$UNREADABLE_TREE_REFUSAL
  elif [ -n "$changes" ]; then
    proof_refusal=$DIRTY_TREE_REFUSAL
  elif [ "$(git rev-parse HEAD)" != "$proven_sha" ]; then
    proof_refusal="HEAD moved during the run"
  fi
}

# A push that would prove HEAD stops here on a dirty or unreadable tree: every step would run for no proof. Counts the paths, never names them.
refuse_dirty_tree_push() {
  [ "$is_dry_run" = no ] || return 0
  [ "$proof_refusal" != "$UNREADABLE_TREE_REFUSAL" ] || fail "✖ no proof written: $proof_refusal — push aborted. Delete or discard nothing to pass; tell a human."
  [ "$proof_refusal" = "$DIRTY_TREE_REFUSAL" ] || return 0
  dirty_path_count=$(printf '%s' "$changes" | grep -c '')
  fail "✖ no proof written: $proof_refusal ($dirty_path_count paths) — push aborted. $SAFE_WAY_OUT"
}

remove_proofs_of_pushed_commits() {
  while read -r _local_ref pushed_sha _remote_ref _remote_sha; do
    pushed_commit=$(git rev-parse -q --verify "$pushed_sha^{commit}") || continue
    earlier_proof=$proof_dir/$pushed_commit
    rm -f "$earlier_proof" && [ ! -e "$earlier_proof" ] || fail "cannot remove the earlier proof $earlier_proof"
  done <<EOF
$pushed_refs
EOF
}

write_proof() {
  mkdir -p "$proof_dir" || fail "cannot create $proof_dir"
  {
    echo "sha: $proven_sha"
    echo "tree: $(git rev-parse "$proven_sha^{tree}")"
    echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "origin-main: $(git rev-parse --verify -q origin/main || echo unknown)"
    printf '%s' "$proof_body"
  } >"$proof_file.partial" && mv "$proof_file.partial" "$proof_file" || fail "cannot write the proof $proof_file"
  echo "pre-push: proof written for $proven_sha"
}

comma_separated_head() {
  head -n 5 | paste -sd, - | sed 's/,/, /g'
}

assert_no_untracked_test_inputs() {
  untracked_files=$(untracked_test_inputs | comma_separated_head)
  [ -z "$untracked_files" ] ||
    fail "untracked files the tests could read, absent from CI's clean clone: $untracked_files — git add them or list them in .gitignore"
}

warn_about_uncommitted_test_inputs() {
  uncommitted_files=$(uncommitted_test_inputs | comma_separated_head)
  [ -z "$uncommitted_files" ] ||
    echo "pre-push: warning — the tests run on uncommitted changes that CI will not see: $uncommitted_files"
}

run_cargo_checks() {
  require_cargo || fail "✖ cargo missing — push aborted"
  command -v rustup >/dev/null 2>&1 || fail "rustup is required for the CI Rust toolchains"
  export TAURI_CONFIG='{"bundle":{"externalBin":[],"resources":[]}}'
  run_step "Rust test toolchain" rustup toolchain install "$TAURI_RUST_VERSION" --profile minimal
  run_step "Rust clippy toolchain" rustup toolchain install "$CLIPPY_RUST_VERSION" --profile minimal --component clippy
  run_step "cargo test" cargo +"$TAURI_RUST_VERSION" test --locked --manifest-path "$TAURI_MANIFEST" --lib
  run_step "cargo clippy" sh scripts/cargo-clippy.sh cargo +"$CLIPPY_RUST_VERSION" clippy --locked --manifest-path "$TAURI_MANIFEST" --all-targets -- -D warnings
}

run_e2e_unless_cut_off() {
  if is_e2e_cut_off "$SETTINGS_FILE"; then
    echo "pre-push: e2e : non joué, coupé par le réglage du dépôt"
    record_not_run "e2e" "coupé par le réglage du dépôt"
    return 0
  fi
  run_step "e2e" pnpm e2e
}

is_dry_run=no
if [ "$OPENFLEET_PREPUSH_DRYRUN" = "1" ]; then
  if [ $# -eq 0 ]; then
    is_dry_run=yes
  else
    echo "pre-push: OPENFLEET_PREPUSH_DRYRUN ignored: a git push runs every step"
  fi
fi

cd "$(dirname "$0")/.." || fail "cannot enter the repository root"
TAURI_RUST_VERSION=$(awk -F '"' '/^rust-version = / { print $2 }' "$TAURI_MANIFEST")
. scripts/pre-push-lib.sh

# git exports GIT_DIR & co. to hooks; tests that create temp repos would otherwise act on this one.
for git_local_variable in $(git rev-parse --local-env-vars); do
  unset "$git_local_variable"
done

[ -d "$HOME/.cargo/bin" ] && PATH="$HOME/.cargo/bin:$PATH"
export PATH

# By hand there is no stdin from git: the push is the current HEAD.
is_manual_call=no
if [ -t 0 ]; then
  is_manual_call=yes
  pushed_refs="HEAD $(git rev-parse HEAD) HEAD $ZERO_SHA"
else
  pushed_refs=$(cat)
fi

# The proof of a green run, read by scripts/merge-pr.sh; shared by every worktree of the clone.
proof_dir=$(git rev-parse --git-common-dir)/openfleet-proofs
# Before any step that can fail: a commit refused now keeps no earlier proof.
[ "$is_dry_run" = yes ] || [ "$is_manual_call" = yes ] || remove_proofs_of_pushed_commits

assert_pinned_node "$PINNED_NODE_VERSION_FILE" || exit 1
command -v pnpm >/dev/null 2>&1 || fail "pnpm not found in PATH"

assert_no_untracked_test_inputs

proven_sha=$(git rev-parse HEAD)
proof_file=$proof_dir/$proven_sha
check_proof_preconditions
proof_refusal_at_start=$proof_refusal
# Before the warning below, which names files.
refuse_dirty_tree_push

warn_about_uncommitted_test_inputs
printf '%s\n' "$pushed_refs" | report_forbidden_names_check "$1" || exit $?

started_at=$(date +%s)
proof_body=

run_step "install" pnpm install --frozen-lockfile
run_step "architecture" pnpm arch
run_step "lint" pnpm lint
run_step "typecheck" pnpm typecheck
run_step "desktop build" pnpm --filter @openfleet/desktop build
run_step "root tests" pnpm test
if command -v claude >/dev/null 2>&1; then
  run_step "core tests without claude" claude_free_core_tests
else
  echo "pre-push: core tests without claude skipped — claude is not installed, nothing to prove"
  record_not_run "core tests without claude" "claude is not installed"
fi
run_step "desktop tests" pnpm --filter @openfleet/desktop test
# Slow-test report skipped: ng test prints durations only above vitest's 300 ms threshold, and that needs the verbose reporter (a flood) or a runner config.
run_cargo_checks
run_e2e_unless_cut_off

if [ "$is_dry_run" = yes ]; then
  echo "pre-push: dry run: nothing executed"
else
  echo "pre-push: all checks passed in $(($(date +%s) - started_at))s"
  proof_refusal=$proof_refusal_at_start
  [ -n "$proof_refusal" ] || check_proof_preconditions
  if [ -n "$proof_refusal" ]; then
    echo "pre-push: no proof written: $proof_refusal"
  else
    write_proof
  fi
fi
