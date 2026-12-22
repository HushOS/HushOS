#!/usr/bin/env bash
# What a pull request run passed on the tree this push to main landed, if that tree was merged onto
# the same parent: the same files, so the same result. A squash merge of a pull request that was up
# to date when its run passed lands the tree that run tested (refs/pull/N/merge). Prints the
# record's lines, `<suite>=true`. Anything it cannot find, read or confirm prints nothing, so every
# suite runs: a missing record costs a run, never a skipped one.
#
#   scripts/passed-record.sh <record's name> <workflow file that writes it>
#
# Needs GH_TOKEN, and a checkout of the pushed commit and its parent.
set -euo pipefail
workflow=$2
miss() {
    echo "$1: every suite runs." >&2
    exit 0
}
name="$1-$(git rev-parse 'HEAD^{tree}')-$(git rev-parse HEAD^1)"
# A run for a pull request from this repository: a fork's run can upload any name.
found=$(gh api "repos/$GITHUB_REPOSITORY/actions/artifacts?name=$name&per_page=100" \
    --jq '[.artifacts[] | select(.expired | not) | select(.workflow_run.head_repository_id == .workflow_run.repository_id)][0] | select(.) | "\(.id) \(.workflow_run.id)"') ||
    miss "The records could not be listed"
[ -n "$found" ] || miss "No pull request run passed this tree on this parent"
read -r id run <<< "$found"
# The pull request this commit merged, at the head it was merged from: a record another pull
# request's run uploaded, or any record for a push no pull request made, is not trusted.
merged=$(gh api "repos/$GITHUB_REPOSITORY/commits/$GITHUB_SHA/pulls" \
    --jq "[.[] | select(.merged_at != null and .merge_commit_sha == \"$GITHUB_SHA\")][0].head.sha // empty") ||
    miss "The pull request merged as this commit could not be read"
[ -n "$merged" ] || miss "No pull request was merged as this commit"
# A run of that workflow for that pull request's head, which passed as a whole in its latest
# attempt: a record left by an attempt a re-run then failed is not trusted.
verdict=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run" --jq '"\(.path) \(.event) \(.conclusion) \(.head_sha)"') ||
    miss "Run $run could not be read"
[ "$verdict" = "$workflow pull_request success $merged" ] ||
    miss "Run $run is not a passed run of $workflow for the merged pull request's head ($verdict)"
gh api "repos/$GITHUB_REPOSITORY/actions/artifacts/$id/zip" > "$RUNNER_TEMP/passed.zip" ||
    miss "The record of run $run could not be downloaded"
unzip -p "$RUNNER_TEMP/passed.zip" passed > "$RUNNER_TEMP/passed" ||
    miss "The record of run $run could not be read"
grep -E '^[a-z]+=true$' "$RUNNER_TEMP/passed" || true
echo "Pull request run $run passed this tree on this parent: $(paste -sd ' ' "$RUNNER_TEMP/passed")" >&2
