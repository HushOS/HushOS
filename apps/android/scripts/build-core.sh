#!/usr/bin/env bash
# The Rust crates for Android: one shared library per ABI holding the core and the
# client (crates/hushos-native), and the UniFFI Kotlin bindings of each, placed in
# the :core Gradle module.
#
#   build-core.sh                  both ABIs the app ships: arm64-v8a and x86_64
#   build-core.sh arm64-v8a        only the ABIs named (CI's debug build, with -PcoreAbis=arm64-v8a)
#   build-core.sh host             for the JVM tests alone: the library for this machine and its bindings, without an NDK
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
OUT="$ROOT/apps/android/core"
export CARGO_HTTP_MULTIPLEXING=false CARGO_HTTP_SSL_VERSION=tlsv1.2
# The phones' libraries go: the bindings written here may not be theirs any more, and the app would package both.
if [[ "$*" == host ]]; then
    cd "$ROOT"
    rm -rf "$OUT/src/main/jniLibs" "$OUT/src/main/kotlin/com/hushos/core" "$OUT/src/main/kotlin/com/hushos/client"
    cargo build -p hushos-native --release --locked
    extension=so
    [[ "$(uname)" != Darwin ]] || extension=dylib
    cargo run -q -p hushos-bindgen --locked -- generate \
        --library "target/release/libhushos_native.$extension" \
        --language kotlin --out-dir "$OUT/src/main/kotlin"
    echo "core: this machine's library, $(find "$OUT/src/main/kotlin" -name '*.kt' | wc -l | tr -d ' ') Kotlin files"
    exit 0
fi
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
# The NDK the app pins (ndkVersion), whatever else is installed or set: AGP strips these libraries and extracts their
# symbols with that one, so the core is built with it too. CI's android-toolchain action reads the same line.
NDK=$(sed -n 's/^[[:space:]]*ndkVersion = "\([0-9.]*\)".*/\1/p' "$ROOT/apps/android/app/build.gradle.kts")
[[ -n "$NDK" ]] || { echo "build-core: no ndkVersion in apps/android/app/build.gradle.kts" >&2; exit 1; }
revision() { sed -n 's/^Pkg.Revision *= *\([0-9.]*\).*/\1/p' "$1/source.properties" 2>/dev/null; }
# An ANDROID_NDK_HOME of that revision (a standalone copy, say) is kept; any other is replaced by the SDK's copy.
if [[ -z "${ANDROID_NDK_HOME:-}" || "$(revision "$ANDROID_NDK_HOME")" != "$NDK" ]]; then
    [[ "$(revision "$ANDROID_HOME/ndk/$NDK")" == "$NDK" ]] || {
        echo "build-core: NDK $NDK is not installed; run: sdkmanager --install \"ndk;$NDK\"" >&2
        exit 1
    }
    ANDROID_NDK_HOME="$ANDROID_HOME/ndk/$NDK"
fi
export ANDROID_NDK_HOME ANDROID_NDK_ROOT="$ANDROID_NDK_HOME"
cd "$ROOT"
(( $# )) || set -- arm64-v8a x86_64
TARGETS=()
ABIS=()
for abi in "$@"; do
    case "$abi" in
        arm64-v8a) target=aarch64-linux-android ;;
        x86_64) target=x86_64-linux-android ;;
        *) echo "build-core: no ABI named $abi (arm64-v8a, x86_64)" >&2; exit 1 ;;
    esac
    TARGETS+=("$target")
    ABIS+=(-t "$abi")
    rustup target list --installed | grep -q "^$target$" || rustup target add "$target"
done
# The NDK the libraries were built with, written beside them once they are: the app refuses to package libraries
# without it or from another pin (checkCoreNdk in app/build.gradle.kts), since a pin change alone leaves the old ones
# in place. Inside jniLibs, so any build that replaces the libraries (an older script's too) takes it with them.
STAMP="$OUT/src/main/jniLibs/.ndk"
rm -rf "$OUT/src/main/jniLibs" "$OUT/src/main/kotlin/com/hushos/core" "$OUT/src/main/kotlin/com/hushos/client"
# A GNU build ID on each library: Play matches the native debug symbols a release bundle carries to a crash by it.
# The NDK's version as a cfg: Cargo does not see the NDK change, and would call a library linked by the old one fresh;
# flags it does see, so a new pin rebuilds the core and its C code.
# Cargo takes the first of CARGO_ENCODED_RUSTFLAGS, RUSTFLAGS and the target's flags that is set, so both go into
# that one, beside the caller's own, and only for this build (with --target, never into build scripts).
FLAGS=(-C "link-arg=-Wl,--build-id=sha1" "--cfg=hushos_android_ndk=\"$NDK\"")
if [[ -n "${CARGO_ENCODED_RUSTFLAGS+set}" ]]; then
    TARGET_FLAGS=("CARGO_ENCODED_RUSTFLAGS=${CARGO_ENCODED_RUSTFLAGS:+$CARGO_ENCODED_RUSTFLAGS$'\x1f'}$(IFS=$'\x1f'; echo "${FLAGS[*]}")")
elif [[ -n "${RUSTFLAGS+set}" ]]; then
    TARGET_FLAGS=("RUSTFLAGS=$RUSTFLAGS ${FLAGS[*]}")
else
    TARGET_FLAGS=("CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS=${FLAGS[*]}" "CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS=${FLAGS[*]}")
fi
env "${TARGET_FLAGS[@]}" cargo ndk "${ABIS[@]}" -o "$OUT/src/main/jniLibs" build -p hushos-native --release
cargo run -q -p hushos-bindgen -- generate \
    --library "target/${TARGETS[0]}/release/libhushos_native.so" \
    --language kotlin --out-dir "$OUT/src/main/kotlin"
printf '%s\n' "$NDK" > "$STAMP"
echo "core: $(find "$OUT/src/main/jniLibs" -name '*.so' | wc -l | tr -d ' ') libraries, $(find "$OUT/src/main/kotlin" -name '*.kt' | wc -l | tr -d ' ') Kotlin files"
