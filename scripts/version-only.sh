#!/usr/bin/env bash
# Whether a file changed between two commits only in the product version that
# release-please-config.json writes into it: package.json, the release manifest, the core's
# Cargo.toml and its entry in both lockfiles. That is the release pull request's whole diff in
# them, so CI and Fuzz need not test it. Exits 0 when the file is one of those copies, with its
# version field masked reads byte for byte the same at both commits, and all five copies name
# one version at the head (a bump that missed one, a lockfile say, fails `cargo --locked`).
# Exits 1 for anything else: another file, a file added or deleted, any other changed line (a
# dependency, a feature, a lockfile entry), or copies that disagree.
#
#   scripts/version-only.sh <base> <head> <path>
set -euo pipefail
base=$1
head=$2
path=$3

# The version field in each copy, the one scripts/check-versions.ts reads: $1 what comes before
# the value, $2 the value, which must be major.minor.patch without leading zeros (what Cargo
# accepts). A value that is not one is left unmasked, so the file reads as changed.
field() {
    case "$1" in
        package.json) printf '%s\n' '^(    "version": )"((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))"' ;;
        .release-please-manifest.json) printf '%s\n' '^(    "\.": )"((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))"' ;;
        crates/hushos-core/Cargo.toml) printf '%s\n' '^(\[package\][^\[]*?^version = )"((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))"' ;;
        Cargo.lock | crates/hushos-core/fuzz/Cargo.lock) printf '%s\n' '^(name = "hushos-core"\nversion = )"((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))"' ;;
        *) return 1 ;;
    esac
}
# shellcheck disable=SC2016
masked() { git show "$1:$path" | RE=$(field "$path") perl -0pe 's/$ENV{RE}/$1"V"/m'; }
# shellcheck disable=SC2016
version() { git show "$head:$1" | RE=$(field "$1") perl -0ne 'print $2 if /$ENV{RE}/m'; }

field "$path" > /dev/null || exit 1
# A regular file at both commits: a mode change (to a symlink, say) is not a version change.
[ "$(git ls-tree --format='%(objectmode)' "$base" -- "$path")" = 100644 ] || exit 1
[ "$(git ls-tree --format='%(objectmode)' "$head" -- "$path")" = 100644 ] || exit 1
if git diff --quiet "$base" "$head" -- "$path"; then
    exit 1
fi
cmp -s <(masked "$base") <(masked "$head") || exit 1

want=$(version package.json)
[ -n "$want" ] || exit 1
for copy in .release-please-manifest.json crates/hushos-core/Cargo.toml Cargo.lock crates/hushos-core/fuzz/Cargo.lock; do
    [ "$(version "$copy")" = "$want" ] || exit 1
done
