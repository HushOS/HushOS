#!/usr/bin/env bash
# One open issue per suite no deploy waits for (WebKit, HushOSKit) that failed on main: opened, or
# retitled to the latest commit with a comment per failed run.
#
#   scripts/report-on-main.sh <suite> <commit> <what the run leaves to look at>
#
# Needs GH_TOKEN, GH_REPO and RUN_URL. Callers take turns (a concurrency group): two at once would
# each open an issue.
set -euo pipefail
title="$1 failed on main ${2::7}"
body="The $1 suite failed on $2: $RUN_URL ($3). Deploys do not wait for $1, so this commit may already be live."
number=$(gh issue list --state open --author app/github-actions --search "in:title \"$1 failed on main\"" --json number,title |
    jq --arg start "$1 failed on main" '[.[] | select(.title | startswith($start))][0].number // empty')
if [ -n "$number" ]; then
    gh issue edit "$number" --title "$title"
    gh issue comment "$number" --body "$body"
else
    gh issue create --title "$title" --body "$body"
fi
