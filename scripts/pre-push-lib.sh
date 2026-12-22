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
MASKED_PATH='<masked path>'
GIT_GREP_FIELD_SEPARATOR=$(printf '\037')
UTF8_BOM=$(printf '\357\273\277')

abort_forbidden_names_check() {
  echo "forbidden-names check failed: $1" >&2
  exit 2
}

# Runs "$@" into $scan_output; any non-zero status aborts the check with the step name only.
run_scan_step() {
  scan_step=$1
  shift
  "$@" >"$scan_output" 2>/dev/null || abort_forbidden_names_check "$scan_step"
}

# Same for git grep, whose status 1 means "no match".
run_grep_scan_step() {
  scan_step=$1
  shift
  "$@" >"$scan_output" 2>/dev/null
  [ $? -le 1 ] || abort_forbidden_names_check "$scan_step"
}

# Appends one refusal line ($1: what was found) to the refusals file.
record_refusal() {
  echo "$FORBIDDEN_NAME_REFUSAL $1" >>"$refusals" || abort_forbidden_names_check "refusals"
}

# Succeeds when file $1 contains a listed name, fails when it does not; a grep error aborts the check with the step name $2.
file_mentions_forbidden_name() {
  grep -a -q -i -F -f "$names_list" "$1"
  case $? in
    0) return 0 ;;
    1) return 1 ;;
    *) abort_forbidden_names_check "$2" ;;
  esac
}

mentions_forbidden_name() {
  printf '%s\n' "$1" >"$scan_dir/candidate" || abort_forbidden_names_check "ref and path names"
  file_mentions_forbidden_name "$scan_dir/candidate" "ref and path names"
}

# Prints a ref name without its refs/heads/ or refs/tags/ prefix; prints nothing for any other ref.
short_ref_name() {
  case $1 in
    refs/heads/*) echo "${1#refs/heads/}" ;;
    refs/tags/*) echo "${1#refs/tags/}" ;;
  esac
}

# Records one refusal per file:line of the tree of commit $1 that contains a listed name; the matching text is never read into the output, a path that holds a name is masked.
refuse_names_in_tree() {
  run_scan_step "tree file names" git ls-tree -r -z --name-only "$1"
  LC_ALL=C tr -d '[:cntrl:]' <"$scan_output" >"$scan_dir/printable-names" || abort_forbidden_names_check "tree file names"
  LC_ALL=C tr -d '\0' <"$scan_output" >"$scan_dir/names-without-nul" || abort_forbidden_names_check "tree file names"
  [ "$(wc -c <"$scan_dir/printable-names")" -eq "$(wc -c <"$scan_dir/names-without-nul")" ] || abort_forbidden_names_check "unsupported file name (control character)"
  run_grep_scan_step "tracked files" git grep -z -n -a -i -F --no-heading --no-color -f "$names_list" "$1"
  LC_ALL=C tr '\0' "$GIT_GREP_FIELD_SEPARATOR" <"$scan_output" >"$scan_dir/tree-hits" || abort_forbidden_names_check "tracked files"
  while IFS=$GIT_GREP_FIELD_SEPARATOR read -r revision_and_path line_number _matching_content; do
    matching_path=${revision_and_path#"$1":}
    mentions_forbidden_name "$matching_path" && matching_path=$MASKED_PATH
    record_refusal "$matching_path:$line_number"
  done <"$scan_dir/tree-hits"
}

# Prints the sha of the commits the push of $2 over remote sha $1 publishes: all those the target remote lacks when its sha is unknown.
unpublished_commits() {
  if [ "$1" != "$ZERO_SHA" ] && git cat-file -e "$1^{commit}" 2>/dev/null; then
    run_scan_step "pushed commits" git rev-list "$1..$2"
  else
    run_scan_step "pushed commits" git rev-list "$2" --not --remotes="$remote_name"
  fi
  cp "$scan_output" "$scan_dir/commits" || abort_forbidden_names_check "pushed commits"
}

# Succeeds when the message of commit $1 or a file it adds or modifies (read as text, whatever its attributes) contains a listed name.
commit_mentions_forbidden_name() {
  run_scan_step "commit messages" git log -1 --format=%B "$1"
  file_mentions_forbidden_name "$scan_output" "commit messages" && return 0
  run_scan_step "commit files" git diff-tree -r -m --root --no-commit-id --no-renames --no-abbrev --diff-filter=AMT "$1"
  cp "$scan_output" "$scan_dir/changes" || abort_forbidden_names_check "commit files"
  while read -r _old_mode new_mode _old_id new_id _change; do
    [ "$new_mode" != 160000 ] || continue
    run_scan_step "commit files" git cat-file blob "$new_id"
    file_mentions_forbidden_name "$scan_output" "commit files" && return 0
  done <"$scan_dir/changes"
  return 1
}

refuse_names_in_pushed_ref() {
  local_ref=$1 local_sha=$2 remote_ref=$3 remote_sha=$4
  refuse_names_in_tree "$local_sha"
  unpublished_commits "$remote_sha" "$local_sha"
  while read -r pushed_sha; do
    commit_mentions_forbidden_name "$pushed_sha" && record_refusal "commit $(git rev-parse --short "$pushed_sha")"
  done <"$scan_dir/commits"
  for ref_name in "$(short_ref_name "$local_ref")" "$(short_ref_name "$remote_ref")"; do
    [ -n "$ref_name" ] && mentions_forbidden_name "$ref_name" && record_refusal "branch name"
  done
}

# Runs in a subshell: reads the pushed refs on stdin, exits 1 with the refusals on stderr, 2 when a git step fails.
scan_pushed_refs_for_forbidden_names() {
  remote_name=${1:-origin}
  scan_dir=$(mktemp -d) || abort_forbidden_names_check "temporary directory"
  trap 'rm -rf "$scan_dir"' EXIT
  scan_output=$scan_dir/output refusals=$scan_dir/refusals names_list=$scan_dir/names
  cp "$2" "$scan_dir/names-raw" 2>/dev/null || abort_forbidden_names_check "names list"
  LC_ALL=C tr -d '\r' <"$scan_dir/names-raw" >"$scan_dir/names-lf" || abort_forbidden_names_check "names list"
  sed "1s/^$UTF8_BOM//" "$scan_dir/names-lf" >"$scan_dir/names-bomless" || abort_forbidden_names_check "names list"
  grep -v '^[[:space:]]*$' "$scan_dir/names-bomless" >"$names_list"
  [ $? -le 1 ] || abort_forbidden_names_check "names list"
  [ -s "$names_list" ] || exit 0
  : >"$refusals"
  while read -r pushed_local_ref pushed_local_sha pushed_remote_ref pushed_remote_sha; do
    [ -n "$pushed_local_sha" ] && [ "$pushed_local_sha" != "$ZERO_SHA" ] || continue
    refuse_names_in_pushed_ref "$pushed_local_ref" "$pushed_local_sha" "$pushed_remote_ref" "$pushed_remote_sha"
  done
  [ -s "$refusals" ] || exit 0
  sort -u "$refusals" >&2
  exit 1
}

# Refuses (returns 1) a push whose tree, new commits (messages and the files they add or modify) or branch name contain a name of the local list kept outside the repository.
# $1 is the remote name git passes to the hook. The list is OPENFLEET_FORBIDDEN_NAMES_FILE, else $FORBIDDEN_NAMES_DEFAULT_PATH: one name per line, matched case-insensitively.
# Reads git's pre-push stdin. Skips with a warning when the list is absent, fails (exit 2) when it exists but cannot be read, passes when it holds no name, never runs when CI is set, never prints a name or a matching line.
refuse_forbidden_names() {
  [ -z "$CI" ] || return 0
  forbidden_names_file=${OPENFLEET_FORBIDDEN_NAMES_FILE:-$FORBIDDEN_NAMES_DEFAULT_PATH}
  [ -e "$forbidden_names_file" ] || {
    case $(LC_ALL=C ls -d "$forbidden_names_file" 2>&1) in
      *"No such file or directory"*)
        echo "forbidden-names list not found: step skipped" >&2
        return 0
        ;;
    esac
    echo "forbidden-names check failed: names list" >&2
    return 2
  }
  (scan_pushed_refs_for_forbidden_names "$1" "$forbidden_names_file")
}

# Reads the pushed refs on stdin, runs the names check for remote $1 and turns its status into the hook's: 0 passes, 1 means a name is in the push, 2 means the check could not run.
report_forbidden_names_check() {
  refuse_forbidden_names "$1"
  names_check_status=$?
  [ "$names_check_status" -ne 1 ] || { echo "pre-push: ✖ a personal or client-specific name is in the push — push aborted (bypass: git push --no-verify)" >&2; return 1; }
  [ "$names_check_status" -eq 0 ] || { echo "pre-push: ✖ the names check could not run — push aborted (bypass: git push --no-verify)" >&2; return 2; }
}
