#!/bin/sh
# Decisions of scripts/pre-push.sh, kept apart so scripts/pre-push.test.ts can exercise them. Sourced, never run.

ZERO_SHA=0000000000000000000000000000000000000000
CARGO_TRIGGER_PATTERN='^apps/desktop/src-tauri/'
DESKTOP_BUILD_TRIGGER_PATTERN='^(apps/desktop/(src/|[^/]+$)|packages/shared/)'
TEST_INPUT_DIRS='packages apps scripts'
E2E_TRIGGER_PATTERN='^(apps/desktop/src/|packages/core/src/api/|packages/shared/src/)'

# Reads git's pre-push stdin (<local ref> <local sha> <remote ref> <remote sha>) and prints the files each ref would publish.
# Fails closed: when the files of one ref cannot be listed, prints nothing and returns 1, so no step is skipped on a guess.
pushed_files() {
  all_pushed_files=""
  while read -r _local_ref local_sha _remote_ref remote_sha; do
    [ -n "$local_sha" ] || continue
    [ "$local_sha" != "$ZERO_SHA" ] || continue
    if [ "$remote_sha" != "$ZERO_SHA" ] && git cat-file -e "$remote_sha^{commit}" 2>/dev/null; then
      ref_files=$(changed_file_names "$remote_sha" "$local_sha")
    else
      ref_files=$(files_since_origin_main "$local_sha")
    fi || { echo "pre-push: cannot list the files of $local_sha: push aborted rather than guessing which checks to run" >&2; return 1; }
    all_pushed_files="$all_pushed_files
$ref_files"
  done
  printf '%s\n' "$all_pushed_files" | grep -v '^$' | sort -u
  return 0
}

# Prints the paths changed between two revisions: old paths of renames included, never quoted (-z, since quotePath=false still quotes tabs). Returns git's status.
changed_file_names() {
  changed_names_file=$(mktemp) || return 1
  git diff -z --name-only --no-renames "$@" >"$changed_names_file" && tr '\0' '\n' <"$changed_names_file"
  changed_names_status=$?
  rm -f "$changed_names_file"
  return $changed_names_status
}

files_since_origin_main() {
  if git rev-parse --verify --quiet origin/main >/dev/null; then
    changed_file_names origin/main..."$1"
  else
    tree_names_file=$(mktemp) || return 1
    git ls-tree -r -z --name-only "$1" >"$tree_names_file" && tr '\0' '\n' <"$tree_names_file"
    tree_names_status=$?
    rm -f "$tree_names_file"
    return $tree_names_status
  fi
}

# Reads file names on stdin and prints the optional steps they call for: cargo, desktop-build, e2e.
steps_for_files() {
  pushed_file_names=$(cat)
  printf '%s\n' "$pushed_file_names" | grep -Eq "$CARGO_TRIGGER_PATTERN" && echo cargo
  printf '%s\n' "$pushed_file_names" | grep -Eq "$DESKTOP_BUILD_TRIGGER_PATTERN" && echo desktop-build
  printf '%s\n' "$pushed_file_names" | grep -Eq "$E2E_TRIGGER_PATTERN" && echo e2e
  return 0
}

# Prints the untracked, non-ignored files the tests could read: a clean CI clone does not have them.
untracked_test_inputs() {
  git ls-files -z --others --exclude-standard -- $TEST_INPUT_DIRS | tr '\0' '\n'
}

# Prints the tracked files modified since HEAD that the tests read: the hook tests them, CI tests the pushed commit.
uncommitted_test_inputs() {
  git diff -z --name-only HEAD -- $TEST_INPUT_DIRS | tr '\0' '\n'
}

# Fails with a message when cargo is absent: a push that touches src-tauri must not reach CI's Rust job unchecked.
require_cargo() {
  command -v cargo >/dev/null 2>&1 && return 0
  echo "pre-push: cargo is not installed but the push touches apps/desktop/src-tauri: install Rust (rustup) to run the CI Rust checks" >&2
  return 1
}

# Prints the caller's TMPDIR, else the OS per-user temp dir (macOS), else /tmp.
default_tmpdir() {
  [ -n "$TMPDIR" ] && { echo "$TMPDIR"; return 0; }
  getconf DARWIN_USER_TEMP_DIR 2>/dev/null || echo /tmp
}

# Runs the core tests the way CI does: node and pnpm on PATH, no claude, empty HOME, a real TMPDIR (some core tests size paths from it). Needs node, pnpm and mktemp; removes its temp dir on exit.
# Skips (returns 0) when pnpm cannot run in that minimal environment or would need the network: a false failure must not block a push.
claude_free_core_tests() {
  command -v pnpm >/dev/null 2>&1 || { echo "pre-push: pnpm is not installed: the core tests cannot run (install pnpm, as CI does)" >&2; return 1; }
  claude_free_workdir=$(mktemp -d) || return 1
  trap 'rm -rf "$claude_free_workdir"' EXIT
  trap 'exit 130' INT TERM
  mkdir "$claude_free_workdir/bin" "$claude_free_workdir/home" || return 1
  ln -s "$(command -v node)" "$claude_free_workdir/bin/node" || return 1
  ln -s "$(command -v pnpm)" "$claude_free_workdir/bin/pnpm" || return 1
  claude_free_tmpdir=$(default_tmpdir)
  if ! run_without_claude pnpm --version >/dev/null 2>&1; then
    echo "pre-push: pnpm cannot run in a minimal PATH here: claude-free check skipped" >&2
    return 0
  fi
  run_without_claude pnpm --filter @openfleet/core test && return 0
  echo "pre-push: the core tests fail without claude on the PATH (a test may depend on claude being installed, or on TMPDIR/HOME): see the output above" >&2
  return 1
}

# Runs a command with only node and pnpm on PATH, no network-fetching package manager switch, and no install before the script (the empty HOME names a store the node_modules are not linked from).
run_without_claude() {
  env -i PATH="$claude_free_workdir/bin:/usr/bin:/bin" HOME="$claude_free_workdir/home" TMPDIR="$claude_free_tmpdir" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_NETWORK=0 npm_config_manage_package_manager_versions=false PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false "$@"
}

# Succeeds when the node on the PATH is exactly the version written in the given file; otherwise names the expected and found versions on stderr and returns 1.
assert_pinned_node() {
  pinned_version_file=$1
  expected_node_version=$(cat "$pinned_version_file" 2>/dev/null) || {
    echo "pre-push: cannot read the Node version pin ($pinned_version_file)" >&2
    return 1
  }
  case $expected_node_version in
    "" | *[!0-9.]*) pin_looks_exact=no ;;
    *) printf '%s\n' "$expected_node_version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' && pin_looks_exact=yes || pin_looks_exact=no ;;
  esac
  [ "$pin_looks_exact" = yes ] || {
    echo "pre-push: the Node version pin ($pinned_version_file) must hold an exact version such as 26.13.0" >&2
    return 1
  }
  node_probe_status=0
  found_node_version=$(node -p "process.versions.node" 2>/dev/null) || node_probe_status=$?
  [ "$node_probe_status" -eq 127 ] && {
    echo "pre-push: node not found on the PATH (Node $expected_node_version expected, $pinned_version_file)" >&2
    return 1
  }
  [ "$node_probe_status" -eq 0 ] && [ -n "$found_node_version" ] || {
    echo "pre-push: the node probe failed (exit $node_probe_status, output \"$found_node_version\"); Node $expected_node_version expected ($pinned_version_file)" >&2
    return 1
  }
  [ "$found_node_version" = "$expected_node_version" ] && return 0
  echo "pre-push: Node $expected_node_version expected ($pinned_version_file), found $found_node_version" >&2
  return 1
}

# Prints force | skip | auto from OPENFLEET_PREPUSH_E2E (1 forces, 0 skips) and whether the push touches e2e-relevant code (yes|no).
decide_e2e() {
  e2e_touched=$1
  [ "$OPENFLEET_PREPUSH_E2E" = "1" ] && { echo force; return 0; }
  [ "$OPENFLEET_PREPUSH_E2E" = "0" ] && { echo skip; return 0; }
  [ "$e2e_touched" = "yes" ] && { echo auto; return 0; }
  echo skip
}

FORBIDDEN_NAMES_DEFAULT_PATH="$HOME/.config/openfleet/forbidden-names.txt"
FORBIDDEN_NAME_REFUSAL='personal or client-specific name found:'

# Reads git's pre-push stdin and prints the sha of every commit the push would publish.
pushed_commit_shas() {
  while read -r _local_ref local_sha _remote_ref remote_sha; do
    [ "$local_sha" != "$ZERO_SHA" ] || continue
    if [ "$remote_sha" != "$ZERO_SHA" ] && git cat-file -e "$remote_sha^{commit}" 2>/dev/null; then
      git rev-list "$remote_sha..$local_sha"
    else
      git rev-list "$local_sha" --not --remotes
    fi
  done
}

# Prints one refusal per file:line of a tracked file that contains a name of the list file $1; the matching text is never printed.
refusals_for_tracked_files() {
  git grep -n -I -i -F -f "$1" 2>/dev/null | cut -d: -f1,2 | sort -u | sed "s/^/$FORBIDDEN_NAME_REFUSAL /"
}

# Reads git's pre-push stdin and prints one refusal per pushed commit whose message contains a name of the list file $1.
refusals_for_commit_messages() {
  for pushed_sha in $(pushed_commit_shas); do
    git log -1 --format=%B "$pushed_sha" | grep -q -i -F -f "$1" || continue
    echo "$FORBIDDEN_NAME_REFUSAL commit $(git rev-parse --short "$pushed_sha")"
  done
}

# Reads git's pre-push stdin and prints a refusal when a pushed branch name contains a name of the list file $1.
refusals_for_branch_names() {
  while read -r local_ref _local_sha remote_ref _remote_sha; do
    printf '%s\n%s\n' "$local_ref" "$remote_ref" | grep -q -i -F -f "$1" || continue
    echo "$FORBIDDEN_NAME_REFUSAL branch name"
    return 0
  done
}

# Refuses (returns 1) a push whose tracked files, commit messages or branch names contain a name of the local list kept outside the repository.
# The list is OPENFLEET_FORBIDDEN_NAMES_FILE, else $FORBIDDEN_NAMES_DEFAULT_PATH: one name per line, matched case-insensitively. Reads git's pre-push stdin.
# Skips with a warning when the list is absent, passes when it holds no name, and never runs when CI is set. Never prints a name or a matching line.
refuse_forbidden_names() {
  [ -z "$CI" ] || return 0
  forbidden_names_file=${OPENFLEET_FORBIDDEN_NAMES_FILE:-$FORBIDDEN_NAMES_DEFAULT_PATH}
  [ -f "$forbidden_names_file" ] || {
    echo "forbidden-names list not found at $forbidden_names_file: step skipped" >&2
    return 0
  }
  names_without_blank_lines=$(mktemp) || return 1
  grep -v '^[[:space:]]*$' "$forbidden_names_file" >"$names_without_blank_lines"
  [ -s "$names_without_blank_lines" ] || { rm -f "$names_without_blank_lines"; return 0; }
  refused_pushed_refs=$(cat)
  refusals=$(
    refusals_for_tracked_files "$names_without_blank_lines"
    printf '%s\n' "$refused_pushed_refs" | refusals_for_commit_messages "$names_without_blank_lines"
    printf '%s\n' "$refused_pushed_refs" | refusals_for_branch_names "$names_without_blank_lines"
  )
  rm -f "$names_without_blank_lines"
  [ -z "$refusals" ] && return 0
  printf '%s\n' "$refusals" >&2
  return 1
}
