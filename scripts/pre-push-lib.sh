#!/bin/sh
# Decisions of scripts/pre-push.sh, kept apart so scripts/pre-push.test.ts can exercise them. Sourced, never run.

ZERO_SHA=0000000000000000000000000000000000000000
TEST_INPUT_DIRS='packages apps scripts'

# Prints the untracked, non-ignored files the tests could read: a clean CI clone does not have them.
untracked_test_inputs() {
  git ls-files -z --others --exclude-standard -- $TEST_INPUT_DIRS | tr '\0' '\n'
}

# Prints the tracked files modified since HEAD that the tests read: the hook tests them, CI tests the pushed commit.
uncommitted_test_inputs() {
  git diff -z --name-only HEAD -- $TEST_INPUT_DIRS | tr '\0' '\n'
}

# Fails with a message when cargo is absent: no push passes without the Rust checks.
require_cargo() {
  command -v cargo >/dev/null 2>&1 && return 0
  echo "pre-push: cargo is not installed: install Rust (rustup) to run the CI Rust checks" >&2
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
    step_skip_reason="pnpm cannot run in a minimal PATH"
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

# Succeeds when the settings file $1 cuts the e2e off and OPENFLEET_PREPUSH_E2E=1 does not force it.
is_e2e_cut_off() {
  [ "$OPENFLEET_PREPUSH_E2E" != "1" ] && grep -qx 'E2E=off' "$1" 2>/dev/null
}

FORBIDDEN_NAMES_DEFAULT_PATH="$HOME/.config/openfleet/forbidden-names.txt"
FORBIDDEN_NAME_REFUSAL='personal or client-specific name found:'
MASKED_PATH='<masked path>'
GIT_GREP_FIELD_SEPARATOR=$(printf '\037')
UTF8_BOM=$(printf '\357\273\277')
NAMES_UTF8_LOCALES='en_US.UTF-8 C.UTF-8'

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

# Appends one refusal line ($1: what was found) to the refusals file.
record_refusal() {
  echo "$FORBIDDEN_NAME_REFUSAL $1" >>"$refusals" || abort_forbidden_names_check "refusals"
}

# Runs git grep with the names list in directory $2, once in the C locale and once in the UTF-8 one.
# The remaining arguments go to git grep. Succeeds when either finds a name, its output appended to $matches; any other status aborts with the step name $1.
grep_for_names() {
  grep_step=$1 grep_dir=$2
  shift 2
  : >"$matches" || abort_forbidden_names_check "$grep_step"
  names_found=1
  for comparison_locale in C "$names_utf8_locale"; do
    env LC_ALL="$comparison_locale" git -C "$grep_dir" grep -a -i -F --no-color -f "$names_list" "$@" >>"$matches" 2>/dev/null
    case $? in
      0) names_found=0 ;;
      1) ;;
      *) abort_forbidden_names_check "$grep_step" ;;
    esac
  done
  return $names_found
}

# Succeeds when file $2 of the temporary directory contains a listed name; $1 is the step name.
file_mentions_forbidden_name() {
  grep_for_names "$1" "$scan_dir" --no-index -q -- "$2"
}

mentions_forbidden_name() {
  printf '%s\n' "$1" >"$scan_dir/candidate" || abort_forbidden_names_check "ref and path names"
  file_mentions_forbidden_name "ref and path names" candidate
}

# Writes the NUL-terminated paths of file $1 one per line into file $2; a control character in a path aborts the check. $3 is the step name.
write_paths_as_lines() {
  LC_ALL=C tr -d '[:cntrl:]' <"$1" >"$scan_dir/printable-names" || abort_forbidden_names_check "$3"
  LC_ALL=C tr -d '\0' <"$1" >"$scan_dir/names-without-nul" || abort_forbidden_names_check "$3"
  [ "$(wc -c <"$scan_dir/printable-names")" -eq "$(wc -c <"$scan_dir/names-without-nul")" ] || abort_forbidden_names_check "unsupported file name (control character)"
  LC_ALL=C tr '\0' '\n' <"$1" >"$2" || abort_forbidden_names_check "$3"
}

# Records one refusal per file or folder name of the tree of commit $1 that contains a listed name, by its line number in git ls-tree, never by its path.
refuse_names_in_tree_paths() {
  write_paths_as_lines "$scan_output" "$scan_dir/tree-paths" "tree file names"
  grep_for_names "tree file names" "$scan_dir" --no-index -n -z -- tree-paths || return 0
  LC_ALL=C tr '\0' "$GIT_GREP_FIELD_SEPARATOR" <"$matches" >"$scan_dir/path-hits" || abort_forbidden_names_check "tree file names"
  short_commit=$(git rev-parse --short "$1") || abort_forbidden_names_check "tree file names"
  while IFS=$GIT_GREP_FIELD_SEPARATOR read -r _list_file entry_number _matching_path; do
    record_refusal "file or folder name, entry $entry_number of git ls-tree -r --name-only $short_commit"
  done <"$scan_dir/path-hits"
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
  refuse_names_in_tree_paths "$1"
  grep_for_names "tracked files" . -z -n --no-heading "$1"
  LC_ALL=C tr '\0' "$GIT_GREP_FIELD_SEPARATOR" <"$matches" >"$scan_dir/tree-hits" || abort_forbidden_names_check "tracked files"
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

# Succeeds when the message of commit $1, or the path or the content (read as text, whatever its attributes) of a file it adds or modifies, contains a listed name.
commit_mentions_forbidden_name() {
  run_scan_step "commit messages" git log -1 --encoding=UTF-8 --format=%B "$1"
  file_mentions_forbidden_name "commit messages" output && return 0
  run_scan_step "commit file names" git diff-tree -r -z -m --root --no-commit-id --no-renames --diff-filter=AMT --name-only "$1"
  write_paths_as_lines "$scan_output" "$scan_dir/commit-paths" "commit file names"
  file_mentions_forbidden_name "commit file names" commit-paths && return 0
  run_scan_step "commit files" git diff-tree -r -m --root --no-commit-id --no-renames --no-abbrev --diff-filter=AMT "$1"
  cp "$scan_output" "$scan_dir/changes" || abort_forbidden_names_check "commit files"
  blobs_mention_forbidden_name "$scan_dir/changes"
}

# Succeeds when a blob listed by the raw diff-tree output of file $1 contains a listed name; all blobs go to one search, submodule entries aside.
blobs_mention_forbidden_name() {
  changes_file=$1
  set --
  while read -r _old_mode new_mode _old_id new_id _change; do
    [ "$new_mode" = 160000 ] || set -- "$@" "$new_id"
  done <"$changes_file"
  # Without an object, git grep reads the working tree.
  [ $# -gt 0 ] || return 1
  grep_for_names "commit files" . -q "$@"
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

# Aborts unless iconv accepts valid UTF-8 and rejects an invalid byte: without it no list counts as checked.
assert_iconv_checks_utf8() {
  printf 'a\303\251\n' | iconv -f UTF-8 -t UTF-8 >/dev/null 2>&1 || abort_forbidden_names_check "names list: iconv cannot be used"
  ! printf 'a\377\n' | iconv -f UTF-8 -t UTF-8 >/dev/null 2>&1 || abort_forbidden_names_check "names list: iconv cannot be used"
}

# Writes into file $1 one byte pattern per line for the non-ASCII spaces, the C1 controls and the Unicode "default ignorable" code points.
write_unsupported_space_patterns() {
  printf '%b\n' \
    '\0302[\0200-\0240]' '\0302\0255' '\0315\0217' '\0330\0234' '\0341\0205[\0237-\0240]' '\0341\0232\0200' \
    '\0341\0236[\0264-\0265]' '\0341\0240[\0213-\0217]' '\0342\0200[\0200-\0217]' '\0342\0200[\0250-\0257]' \
    '\0342\0201[\0237-\0257]' '\0343\0200\0200' '\0343\0205\0244' '\0357\0270[\0200-\0217]' '\0357\0273\0277' \
    '\0357\0276\0240' '\0357\0277[\0260-\0270]' '\0360\0233\0262[\0240-\0243]' '\0360\0235\0205[\0263-\0272]' \
    '\0363\0240[\0200-\0277]' >"$1"
}

# Writes into $names_list the names of list file $1, one per line and trimmed; aborts when the list cannot be read exactly.
read_names_list() {
  cp "$1" "$scan_dir/names-raw" 2>/dev/null || abort_forbidden_names_check "names list"
  assert_iconv_checks_utf8
  iconv -f UTF-8 -t UTF-8 <"$scan_dir/names-raw" >"$scan_dir/names-utf8" 2>/dev/null || abort_forbidden_names_check "names list: not UTF-8"
  LC_ALL=C tr '\r' '\n' <"$scan_dir/names-utf8" >"$scan_dir/names-lf" || abort_forbidden_names_check "names list"
  LC_ALL=C tr -d '\000-\010\013-\037\177' <"$scan_dir/names-lf" >"$scan_dir/names-printable" || abort_forbidden_names_check "names list"
  [ "$(wc -c <"$scan_dir/names-lf")" -eq "$(wc -c <"$scan_dir/names-printable")" ] || abort_forbidden_names_check "names list: control character"
  LC_ALL=C sed "1s/^$UTF8_BOM//" "$scan_dir/names-lf" >"$scan_dir/names-bomless" || abort_forbidden_names_check "names list"
  write_unsupported_space_patterns "$scan_dir/space-patterns" || abort_forbidden_names_check "names list"
  LC_ALL=C grep -a -q -E -f "$scan_dir/space-patterns" "$scan_dir/names-bomless"
  case $? in
    0) abort_forbidden_names_check "names list: unsupported space character" ;;
    1) ;;
    *) abort_forbidden_names_check "names list" ;;
  esac
  LC_ALL=C sed 's/^[[:space:]]*//;s/[[:space:]]*$//' "$scan_dir/names-bomless" >"$scan_dir/names-trimmed" || abort_forbidden_names_check "names list"
  LC_ALL=C grep -v '^$' "$scan_dir/names-trimmed" >"$names_list"
  [ $? -le 1 ] || abort_forbidden_names_check "names list"
  LC_ALL=C grep -q "$(printf '\t')" "$names_list"
  case $? in
    0) abort_forbidden_names_check "names list: tab inside a name" ;;
    1) ;;
    *) abort_forbidden_names_check "names list" ;;
  esac
  LC_ALL=C grep -q -F '\' "$names_list"
  case $? in
    0) abort_forbidden_names_check "names list: backslash inside a name" ;;
    1) ;;
    *) abort_forbidden_names_check "names list" ;;
  esac
}

# Sets names_utf8_locale to the first of $NAMES_UTF8_LOCALES under which git grep folds the case of an accented letter.
pick_names_utf8_locale() {
  printf '\303\211\n' >"$scan_dir/uppercase-accent" || abort_forbidden_names_check "UTF-8 locale"
  lowercase_accent=$(printf '\303\251')
  for names_utf8_locale in $NAMES_UTF8_LOCALES; do
    env LC_ALL="$names_utf8_locale" git -C "$scan_dir" grep --no-index -q -i -F -e "$lowercase_accent" -- uppercase-accent >/dev/null 2>&1 && return 0
  done
  abort_forbidden_names_check "UTF-8 locale"
}

# Runs in a subshell: reads the pushed refs on stdin, exits 1 with the refusals on stderr, 2 when the check cannot run.
scan_pushed_refs_for_forbidden_names() {
  remote_name=${1:-origin}
  scan_dir=$(mktemp -d) || abort_forbidden_names_check "temporary directory"
  trap 'rm -rf "$scan_dir"' EXIT
  scan_output=$scan_dir/output refusals=$scan_dir/refusals names_list=$scan_dir/names matches=$scan_dir/matches
  read_names_list "$2"
  [ -s "$names_list" ] || { echo "forbidden-names list holds no name: step skipped" >&2; exit 0; }
  pick_names_utf8_locale
  : >"$refusals"
  has_compared_ref=
  while read -r pushed_local_ref pushed_local_sha pushed_remote_ref pushed_remote_sha; do
    [ -n "$pushed_local_sha" ] && [ "$pushed_local_sha" != "$ZERO_SHA" ] || continue
    has_compared_ref=yes
    refuse_names_in_pushed_ref "$pushed_local_ref" "$pushed_local_sha" "$pushed_remote_ref" "$pushed_remote_sha"
  done
  [ -n "$has_compared_ref" ] || { echo "forbidden-names check: no pushed ref to compare: step skipped" >&2; exit 0; }
  [ -s "$refusals" ] || exit 0
  sort -u "$refusals" >&2
  exit 1
}

# Refuses (returns 1) a push whose tree (contents, file and folder names), new commits (messages, paths and contents of the files they add or modify) or branch name contain a name of the local list kept outside the repository.
# $1 is the remote name git passes to the hook. The list is OPENFLEET_FORBIDDEN_NAMES_FILE, else $FORBIDDEN_NAMES_DEFAULT_PATH: one name per line, matched case-insensitively.
# Reads git's pre-push stdin. Either searches the names, says "step skipped" (CI set, list absent or without a name, no ref to compare), or fails (exit 2) when the list or a comparison cannot be trusted. Never prints a name or a matching line.
refuse_forbidden_names() {
  [ -z "$CI" ] || {
    echo "forbidden-names check: CI is set: step skipped" >&2
    return 0
  }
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
  [ "$names_check_status" -ne 1 ] || { echo "pre-push: ✖ a personal or client-specific name is in the push — push aborted" >&2; return 1; }
  [ "$names_check_status" -eq 0 ] || { echo "pre-push: ✖ the names check could not run — push aborted" >&2; return 2; }
}
