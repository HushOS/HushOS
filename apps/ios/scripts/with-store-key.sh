#!/usr/bin/env bash
# Runs one of the App Store Connect scripts in ios-release.yml, at the release's tag:
#
#   apps/ios/scripts/with-store-key.sh submit-review.ts
#
# It takes the key as text (KEY_P8, the environment's secret), leaves it in a file only for as long
# as the script runs, and gives the script BUILD: the build number archive.sh uploaded for this tag,
# or the re-upload's when BUILD_OVERRIDE names one.
set -euo pipefail
SCRIPT="$(cd "$(dirname "$0")" && pwd)/${1:?Name the script to run}"
if [[ -z "${KEY_P8:-}" || -z "${ASC_KEY_ID:-}" || -z "${ASC_ISSUER_ID:-}" ]]; then
    echo "::error title=App Store not set up::The app-store environment needs ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_P8 (docs/release/apple.md)."
    exit 1
fi
if [[ -n "${BUILD_OVERRIDE:-}" ]]; then
    if [[ ! "$BUILD_OVERRIDE" =~ ^[0-9]+$ ]]; then
        echo "::error title=Not a build number::build is '$BUILD_OVERRIDE'; give the number alone, as HUSHOS_BUILD_NUMBER was."
        exit 1
    fi
    BUILD=$BUILD_OVERRIDE
else
    BUILD=$("$(dirname "$0")/../../../scripts/build-number.sh" --store)
fi
export BUILD ASC_KEY_PATH="${RUNNER_TEMP:?}/AuthKey.p8"
umask 077
trap 'rm -f "$ASC_KEY_PATH"' EXIT
printf '%s\n' "$KEY_P8" > "$ASC_KEY_PATH"
unset KEY_P8
bun "$SCRIPT"
