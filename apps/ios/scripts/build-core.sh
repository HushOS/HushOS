#!/usr/bin/env bash
# The Rust crates for Apple platforms: a static library per slice holding the core and the
# client (crates/hushos-native), the UniFFI Swift bindings of each, and an xcframework,
# assembled into the HushOSCore package.
#
#   build-core.sh                  every slice: ios, ios-sim and macos
#   build-core.sh macos            only the slices named
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
OUT="$ROOT/apps/ios/Packages/HushOSCore"
export CARGO_HTTP_MULTIPLEXING=false CARGO_HTTP_SSL_VERSION=tlsv1.2
# The package's oldest macOS (Package.swift): without it the C code in hushos-webp is built for the Mac it is built on.
export MACOSX_DEPLOYMENT_TARGET=15.0
cd "$ROOT"
(( $# )) || set -- ios ios-sim macos
LIBRARIES=()
for slice in "$@"; do
    case "$slice" in
        ios) target=aarch64-apple-ios ;;
        ios-sim) target=aarch64-apple-ios-sim ;;
        # Apple silicon alone: an Intel slice waits for someone to ask (docs/client-design.md, section 7).
        macos) target=aarch64-apple-darwin ;;
        *) echo "build-core: no slice named $slice (ios, ios-sim, macos)" >&2; exit 1 ;;
    esac
    rustup target list --installed | grep -q "^$target$" || rustup target add "$target"
    cargo build -p hushos-native --release --target "$target"
    LIBRARIES+=("target/$target/release/libhushos_native.a")
done
GENERATED=$(mktemp -d)
cargo run -q -p hushos-bindgen -- generate --library "${LIBRARIES[0]}" --language swift --out-dir "$GENERATED"
rm -rf "$OUT/Sources" "$OUT/HushOSNative.xcframework" "$OUT/HushOSCoreFFI.xcframework"
mkdir -p "$GENERATED/include"
for module in HushOSCore HushOSClient; do
    mkdir -p "$OUT/Sources/$module"
    mv "$GENERATED/$module.swift" "$OUT/Sources/$module/"
    mv "$GENERATED/${module}FFI.h" "$GENERATED/include/"
    # One module map, the file an xcframework is read by, with a module for each crate's functions.
    cat "$GENERATED/${module}FFI.modulemap" >> "$GENERATED/include/module.modulemap"
    echo >> "$GENERATED/include/module.modulemap"
done
SLICES=()
for library in "${LIBRARIES[@]}"; do SLICES+=(-library "$library" -headers "$GENERATED/include"); done
xcodebuild -quiet -create-xcframework "${SLICES[@]}" -output "$OUT/HushOSNative.xcframework"
rm -rf "$GENERATED"
echo "HushOSCore: $(cd "$OUT/Sources" && echo */*.swift) + HushOSNative.xcframework ($*)"
