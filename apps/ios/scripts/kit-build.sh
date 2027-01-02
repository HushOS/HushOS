#!/bin/bash
# Compiles HushOSKit's tests for kit.yml: on top of the kept build in .build, or from nothing.
#
#   kit-build.sh [<when that build's first compile, from nothing, began: seconds since 1970>]
#
# A kept build is good for a day from that compile, however many pushes have built on it since: should one
# compile carry a mistake on to the next, it ends there. Writes `base`, that moment, to GITHUB_OUTPUT.
set -euo pipefail
base=${1:-}
cd "$(dirname "$0")/../Packages/HushOSKit"

# The compiler goes by a file's date, and a checkout dates every file anew. So a file that is as it was in the
# kept build gets the date it had there, and every other one now: later than all that was compiled from it.
mkdir -p .build
python3 - << 'PY'
import hashlib, json, os, subprocess

kept = '.build/dates.json'
before = {}
if os.path.exists(kept):
    with open(kept) as file:
        before = json.load(file)
root = subprocess.check_output(['git', 'rev-parse', '--show-toplevel'], text=True).strip()
files = subprocess.check_output(['git', 'ls-files', '-z', 'apps/ios/Packages'], text=True, cwd=root).split('\0')
# The core and its Swift are built, not in git.
core = os.path.join(root, 'apps/ios/Packages/HushOSCore')
for made in ('Sources', 'HushOSNative.xcframework'):
    files += [os.path.relpath(os.path.join(at, name), root) for at, _, names in os.walk(os.path.join(core, made)) for name in names]
dates = {}
for file in files:
    path = os.path.join(root, file)
    if not file or os.path.islink(path) or not os.path.isfile(path):
        continue
    with open(path, 'rb') as content:
        digest = hashlib.sha256(content.read()).hexdigest()
    was = before.get(file)
    if was and was[0] == digest:
        os.utime(path, ns=(was[1], was[1]))
    else:
        os.utime(path)
    dates[file] = [digest, os.stat(path).st_mtime_ns]
with open(kept, 'w') as file:
    json.dump(dates, file)
print(sum(1 for file in dates if before.get(file) == dates[file]), 'of', len(dates), 'files are as in the kept build.')
PY

# Without debug information and the index, which nobody reads here: a failed expectation names its file and
# line all the same.
compile() { swift build --build-tests -debug-info-format none --disable-index-store; }
nothing() {
    echo "HushOSKit is compiled from nothing: $1."
    rm -rf .build/out
    base=$(date +%s)
    compile
}

if [[ ! "$base" =~ ^[0-9]+$ ]]; then
    nothing 'no kept build fits'
elif (( $(date +%s) - base >= 86400 )); then
    nothing 'the kept build goes back more than a day'
else
    echo "HushOSKit is compiled on a kept build that goes back to $(date -u -r "$base" '+%Y-%m-%d %H:%M') UTC."
    if ! compile; then
        echo '::warning title=Kept build of no use::HushOSKit did not compile on the kept build, so once more from nothing.'
        nothing 'it did not compile on the kept build'
    fi
fi
if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "base=$base" >> "$GITHUB_OUTPUT"; fi
