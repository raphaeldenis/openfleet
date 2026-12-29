#!/bin/sh
# The only merge gesture: squash merges a PR whose head commit has a proof written by a green pre-push.
# Usage: sh scripts/merge-pr.sh <pr-number> [--override-guard-files]
# --override-guard-files merges a PR that changes the files enforcing this gate, after they are reviewed.

OVERRIDE_FLAG=--override-guard-files
# Matched without case: a case-insensitive file system reads .Husky/ as .husky/.
GUARD_FILE_PATTERN='^(\.husky(/|$)|scripts/pre-push|scripts/merge-pr\.sh$|\.claude/hooks(/|$)|\.claude/settings\.json$)'

fail() {
  echo "merge-pr: $1" >&2
  exit 1
}

usage() {
  fail "usage: sh scripts/merge-pr.sh <pr-number> [$OVERRIDE_FLAG]"
}

pr_field() {
  gh pr view "$pr_number" --json "$1" --jq "${2:-.$1}"
}

# The repository the PR merges into, read over HTTPS: the origin remote may need an SSH key that is not available.
base_repository_url() {
  url=$(pr_field url) || fail "cannot read the URL of PR $pr_number"
  case $url in
    *@* | *'?'* | *'#'*) ;;
    https://github.com/*/*/pull/"$pr_number")
      echo "${url%/pull/*}.git"
      return
      ;;
  esac
  fail "the URL gh gives for PR $pr_number is not a https://github.com/ pull request without credentials"
}

# Sets main_sha, read through a ref of this run: other processes move the shared refs.
# Usage: fetch_main <failure message prefix>
fetch_main() {
  [ "$(git ls-remote --get-url "$main_url")" = "$main_url" ] ||
    fail "$1git config rewrites $main_url (url.*.insteadOf), so main cannot be fetched from it"
  GIT_TERMINAL_PROMPT=0 git fetch --quiet --no-tags "$main_url" "+refs/heads/main:$run_ref" ||
    fail "$1cannot fetch main from $main_url"
  main_sha=$(git rev-parse --verify -q "$run_ref^{commit}") || fail "$1cannot read the fetched main"
}

pr_number=$1
is_guard_override=no
case $# in
  1) ;;
  2) [ "$2" = "$OVERRIDE_FLAG" ] && is_guard_override=yes || usage ;;
  *) usage ;;
esac
case $pr_number in
  '' | *[!0-9]*) usage ;;
esac

cd "$(dirname "$0")/.." || fail "cannot enter the repository root"
for git_local_variable in $(git rev-parse --local-env-vars); do
  unset "$git_local_variable"
done
unset GIT_LITERAL_PATHSPECS GIT_GLOB_PATHSPECS GIT_NOGLOB_PATHSPECS GIT_ICASE_PATHSPECS

base_branch=$(pr_field baseRefName) || fail "cannot read PR $pr_number"
[ "$base_branch" = main ] || fail "PR $pr_number targets '$base_branch', not main"
head_sha=$(pr_field headRefOid) || fail "cannot read the head of PR $pr_number"
[ -n "$head_sha" ] || fail "PR $pr_number has no head commit"

proof_file=$(git rev-parse --git-common-dir)/openfleet-proofs/$head_sha
[ -f "$proof_file" ] || fail "no proof for $head_sha. Pushing it again runs no proof once it is on the remote: on that branch, with a clean tree (git status), run
  git commit --allow-empty -m 'chore: prove the head commit'
  git push"
head_tree=$(git rev-parse --verify -q "$head_sha^{tree}") || fail "commit $head_sha is not in this clone"
grep -qx "sha: $head_sha" "$proof_file" && grep -qx "tree: $head_tree" "$proof_file" ||
  fail "the proof $proof_file does not record $head_sha and its tree"

main_url=$(base_repository_url) || exit 1
run_ref=refs/merge-pr/$$
changed_files=
trap 'git update-ref -d "$run_ref"; rm -f "$changed_files"' EXIT
fetch_main ""
git merge-base --is-ancestor "$main_sha" "$head_sha" ||
  fail "main is not in $head_sha: merge main into the branch and push again"

changed_files=$(mktemp) || fail "cannot create a temporary file"
git diff --no-renames --name-only -z "$main_sha" "$head_sha" >"$changed_files" ||
  fail "cannot list the files PR $pr_number changes"
guard_files=$(LC_ALL=C tr '\0' '\n' <"$changed_files" | LC_ALL=C grep -a -i -E "$GUARD_FILE_PATTERN")
[ $? -le 1 ] || fail "cannot match the files PR $pr_number changes"
if [ -n "$guard_files" ]; then
  [ "$is_guard_override" = yes ] ||
    fail "PR $pr_number changes files that enforce the merge gate, review them then pass $OVERRIDE_FLAG:
$guard_files"
  echo "merge-pr: override $OVERRIDE_FLAG used on PR $pr_number at $head_sha, merging changes to:
$guard_files"
fi

gh pr merge "$pr_number" --squash --match-head-commit "$head_sha" || fail "gh did not merge PR $pr_number"

merged_unverified="PR $pr_number is MERGED, but"
merge_commit=$(pr_field mergeCommit .mergeCommit.oid) || fail "$merged_unverified its squash commit cannot be read"
fetch_main "$merged_unverified "
git merge-base --is-ancestor "$merge_commit" "$main_sha" ||
  fail "$merged_unverified its squash commit $merge_commit is not in the fetched main"
merged_tree=$(git rev-parse --verify -q "$merge_commit^{tree}") || fail "$merged_unverified the tree of $merge_commit cannot be read"
[ "$merged_tree" = "$head_tree" ] ||
  fail "$merged_unverified the squash commit $merge_commit holds tree $merged_tree, not the proven tree $head_tree"
echo "merge-pr: PR $pr_number merged as $merge_commit; the squash commit holds the proven tree"
