#!/usr/bin/env bash
# Whether a file changed between two commits only in the product version that
# release-please-config.json writes into it: package.json, the release manifest, the core's
# Cargo.toml and its entry in both lockfiles. That is the release pull request's whole diff in
# them, so CI and Fuzz need not test it. Exits 0 when the file is one of those copies and,
# with its version field masked, reads the same at both commits; 1 for anything else, a file
# added or deleted, or any other line that changed (a dependency, a feature, a lockfile entry).
#
#   scripts/version-only.sh <base> <head> <path>
set -euo pipefail
base=$1
head=$2
path=$3
# Each pattern masks one field, the same one scripts/check-versions.ts reads. `$1` is perl's.
# shellcheck disable=SC2016
case "$path" in
    package.json) pattern='s/^(    "version": )"[^"]*"/$1"V"/m' ;;
    .release-please-manifest.json) pattern='s/^(    "\.": )"[^"]*"/$1"V"/m' ;;
    crates/hushos-core/Cargo.toml) pattern='s/^(\[package\][^\[]*?^version = )"[^"]*"/$1"V"/m' ;;
    Cargo.lock | crates/hushos-core/fuzz/Cargo.lock) pattern='s/^(name = "hushos-core"\nversion = )"[^"]*"/$1"V"/m' ;;
    *) exit 1 ;;
esac
old=$(git show "$base:$path" 2>/dev/null) || exit 1
new=$(git show "$head:$path" 2>/dev/null) || exit 1
[ "$old" != "$new" ] || exit 1
[ "$(perl -0pe "$pattern" <<< "$old")" = "$(perl -0pe "$pattern" <<< "$new")" ]
