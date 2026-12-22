#!/usr/bin/env bash
# A release's What's New in plain words, from docs/release/whats-new.txt, the one text TestFlight,
# the App Store and Google Play all show:
#
#   scripts/whats-new.sh 1.2.3             # its lines, or a plain line when it has none
#   scripts/whats-new.sh --max 500 1.2.3   # whole lines from the top, up to that many characters
#   scripts/whats-new.sh --written 1.2.3   # its lines, or nothing: never the plain line
#
# The file's first line is the version it was written for. While that isn't the one asked for (the
# file is still the last release's), or there is nothing below it, the release has no text of its
# own; that is said on stderr, as a warning in GitHub Actions, and never an error.
set -euo pipefail
FALLBACK='Fixes and small improvements.'
FILE=$(dirname "$0")/../docs/release/whats-new.txt
MAX=0
WRITTEN=false
VERSION=''
while [[ $# -gt 0 ]]; do
    case "$1" in
        --max) MAX=${2:-}; shift ;;
        --written) WRITTEN=true ;;
        *) VERSION=$1 ;;
    esac
    shift
done
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$MAX" =~ ^[0-9]+$ ]] || {
    echo "usage: $0 [--max <characters>] [--written] <X.Y.Z>" >&2
    exit 1
}

warn() {
    if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
        # An annotation is one line: GitHub reads %0A as the line end.
        local line=${1//'%'/%25}
        echo "::warning title=What's New::${line//$'\n'/%0A}" >&2
    else
        echo "What's New: $1" >&2
    fi
}

# From the first line with anything on it, without Windows line ends or empty lines at the end.
text=''
[[ ! -f "$FILE" ]] || text=$(tr -d '\r' < "$FILE" | sed '/[^[:space:]]/,$!d')
written_for=${text%%$'\n'*}
written_for=${written_for//[[:space:]]/}
notes=''
if [[ "$text" == *$'\n'* ]]; then
    notes=$(sed -e 1d <<< "$text" | sed '/[^[:space:]]/,$!d')
fi
if [[ -z "$text" ]]; then
    missing="docs/release/whats-new.txt is missing or empty"
elif [[ "$written_for" != "$VERSION" ]]; then
    missing="docs/release/whats-new.txt is for $written_for, not $VERSION"
    notes=''
else
    missing="docs/release/whats-new.txt has nothing below $VERSION"
fi

if [[ -n "$notes" ]] && (( MAX > 0 && ${#notes} > MAX )); then
    whole=$notes
    while (( ${#notes} > MAX )) && [[ "$notes" == *$'\n'* ]]; do
        notes=${notes%$'\n'*}
    done
    if (( ${#notes} > MAX )); then
        missing="the first line for $VERSION is over $MAX characters"
        notes=''
    else
        warn "$VERSION's text is ${#whole} characters, over the $MAX this store takes; the last lines are left out: ${whole#"$notes"$'\n'}"
    fi
fi

if [[ -z "$notes" ]]; then
    if $WRITTEN; then
        warn "$missing."
        exit 0
    fi
    warn "$missing; using \"$FALLBACK\""
    notes=$FALLBACK
fi
printf '%s\n' "$notes"
