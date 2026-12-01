#!/usr/bin/env bash
# HushOS's single-threaded wasm-vips (docs/file-tools-design.md, open question 13:
# the owner's decision of 2026-12-01). Runs inside the image of ./Dockerfile; make.sh
# starts it. It is wasm-vips 0.0.19's own build.sh with these changes:
#
#   - no -pthread anywhere (Emscripten's single-threaded libc, no SharedArrayBuffer,
#     no workers of its own), and libvips patched to run each pipeline on the calling
#     thread (patches/libvips-single-thread.patch): a tools worker's policy refuses any
#     worker it would start (worker-src 'none'), and HushOS sends no COEP;
#   - -sDYNAMIC_EXECUTION=0, so nothing in the glue needs 'unsafe-eval';
#   - only what HushOS converts: JPEG (mozjpeg, in libjpeg-turbo's mode), PNG, WebP,
#     GIF (libvips's own reader), colour profiles (lcms2) and EXIF. No HEIF/AVIF, JPEG
#     XL, SVG, TIFF, UltraHDR, GIF writing, palette PNGs or loadable modules: HEIC and
#     AVIF are decoded by the browser (the owner's decision of 2026-10-19);
#   - every source fetched by an exact version and checked against sources.txt's
#     SHA-256, every patch taken from ./patches, never fetched.
set -euo pipefail

SOURCE_DIR=/src
WORK=/work
DEPS=$WORK/deps
TARGET=$WORK/target
OUT=/out
mkdir -p "$DEPS" "$TARGET" "$OUT"

COMMON_FLAGS="-Os -fwasm-exceptions"
export CFLAGS="$COMMON_FLAGS -fvisibility=hidden -msimd128 -DWASM_SIMD_COMPAT_SLOW"
export CXXFLAGS="$CFLAGS"
export LDFLAGS="$COMMON_FLAGS -L$TARGET/lib -sAUTO_JS_LIBRARIES=0 -sAUTO_NATIVE_LIBRARIES=0"
export CPATH="$TARGET/include"
export PKG_CONFIG_PATH="$TARGET/lib/pkgconfig"
export EM_PKG_CONFIG_PATH="$PKG_CONFIG_PATH"
export CHOST="wasm32-unknown-linux"
export MAKEFLAGS="-j$(nproc)"
export PKG_CONFIG="pkg-config --static"

# Unpacks a source from sources.txt into $DEPS/<name>, after checking its SHA-256.
fetch() {
  local name=$1 line sha url file
  line=$(grep -E "^$name " "$SOURCE_DIR/sources.txt")
  sha=$(echo "$line" | awk '{ print $2 }')
  url=$(echo "$line" | awk '{ print $3 }')
  file="$WORK/downloads/$(basename "$url")"
  mkdir -p "$WORK/downloads"
  [ -f "$file" ] || curl -fLs "$url" -o "$file"
  echo "$sha  $file" | sha256sum --check --quiet
  rm -rf "${DEPS:?}/${name:?}"
  mkdir -p "$DEPS/$name"
  tar xf "$file" -C "$DEPS/$name" --strip-components=1
}

stage() { echo -e "\e[1;32m== $1\e[0m"; }
# A library already installed into $TARGET (a rerun in the same work directory) is not built again.
built() { [ -f "$TARGET/lib/pkgconfig/$1.pc" ] && echo "(already built: $1)"; }

stage "Environment"
emcc --version | head -1
node --version
meson --version

# The Meson cross file (wasm-vips's build/wasm32-emscripten.ini) comes with wasm-vips's source.
fetch wasm-vips
patch -p1 -d "$DEPS/wasm-vips" < "$SOURCE_DIR/patches/wasm-vips-single-thread.patch"
export MESON_ARGS="--cross-file=$DEPS/wasm-vips/build/wasm32-emscripten.ini"

stage "zlib-ng"
built zlib || (
  fetch zlib-ng
  cd "$DEPS/zlib-ng"
  sed -i 's/BASEARCH_X86_FOUND/& OR BASEARCH_WASM32_FOUND/g' CMakeLists.txt
  emcmake cmake -B_build -S. -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=$TARGET -DBUILD_SHARED_LIBS=OFF \
    -DBUILD_TESTING=OFF -DWITH_RUNTIME_CPU_DETECTION=OFF -DZLIB_COMPAT=ON -DCMAKE_C_FLAGS="$CFLAGS -O3"
  make -C _build install
)

stage "ffi"
built libffi || (
  fetch ffi
  cd "$DEPS/ffi"
  sed -i 's/ -fexceptions//g' configure
  emconfigure ./configure --host=$CHOST --prefix=$TARGET --enable-static --disable-shared --disable-dependency-tracking \
    --disable-builddir --disable-multi-os-directory --disable-raw-api --disable-structs --disable-docs
  make install
)

stage "glib"
built glib-2.0 || (
  fetch glib
  cd "$DEPS/glib"
  patch -p1 < "$SOURCE_DIR/patches/glib-wasm-vips-2.90.0.patch"
  meson setup _build --prefix=$TARGET $MESON_ARGS --default-library=static --buildtype=release \
    --force-fallback-for=gvdb -Dintrospection=disabled -Dselinux=disabled -Dxattr=false -Dlibmount=disabled \
    -Dsysprof=disabled -Dnls=disabled -Dglib_debug=disabled -Dtests=false -Dglib_assert=false -Dglib_checks=false
  meson install -C _build --tag devel
)

stage "expat"
built expat || (
  fetch expat
  cd "$DEPS/expat"
  emconfigure ./configure --host=$CHOST --prefix=$TARGET --enable-static --disable-shared --disable-dependency-tracking \
    --without-xmlwf --without-docbook --without-examples --without-tests --without-arc4random --without-arc4random-buf \
    --without-getrandom --without-sys-getrandom
  make install dist_cmake_DATA= nodist_cmake_DATA=
)

stage "exif"
built libexif || (
  fetch exif
  cd "$DEPS/exif"
  emconfigure ./configure --host=$CHOST --prefix=$TARGET --enable-static --disable-shared --disable-dependency-tracking \
    --disable-docs --disable-nls --without-libiconv-prefix --without-libintl-prefix CPPFLAGS="-DNO_VERBOSE_TAG_DATA"
  make install doc_DATA=
)

stage "lcms2"
built lcms2 || (
  fetch lcms2
  cd "$DEPS/lcms2"
  meson setup _build --prefix=$TARGET $MESON_ARGS --default-library=static --buildtype=release \
    -Dtests=disabled -Djpeg=disabled -Dtiff=disabled -Dc_args="$CFLAGS -O3"
  meson install -C _build --tag devel
)

stage "highway"
built libhwy || (
  fetch hwy
  cd "$DEPS/hwy"
  sed -i 's/HWY_ASSERT/HWY_DASSERT/' hwy/aligned_allocator.cc
  meson setup _build --prefix=$TARGET $MESON_ARGS --buildtype=release \
    -Dcontrib=disabled -Dexamples=disabled -Dtests=disabled -Dtest_standalone=true \
    -Dc_args="$CFLAGS -O3" -Dcpp_args="$CXXFLAGS -O3"
  meson install -C _build --tag devel
)

stage "jpeg (mozjpeg, libjpeg-turbo behaviour)"
built libjpeg || (
  fetch jpeg
  cd "$DEPS/jpeg"
  patch -p1 < "$SOURCE_DIR/patches/libjpeg-turbo-a60fb46.patch"
  sed -i 's/JCP_MAX_COMPRESSION/JCP_FASTEST/' jcapimin.c
  emcmake cmake -B_build -S. -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=$TARGET -DBUILD_SHARED_LIBS=OFF \
    -DWITH_JPEG8=ON -DWITH_SIMD=OFF -DWITH_TURBOJPEG=OFF -DPNG_SUPPORTED=OFF \
    -DCMAKE_C_FLAGS="$CFLAGS -O3 -DNO_GETENV -DNO_PUTENV"
  make -C _build install
)

stage "png"
built libpng || (
  fetch png
  cd "$DEPS/png"
  emconfigure ./configure --host=$CHOST --prefix=$TARGET --enable-static --disable-shared --disable-dependency-tracking \
    --disable-tests --disable-tools --without-binconfigs --disable-unversioned-libpng-config \
    --enable-intel-sse CPPFLAGS="-O3 -msimd128 -msse4.1"
  make install dist_man_MANS=
)

stage "webp"
built libwebp || (
  fetch webp
  cd "$DEPS/webp"
  sed -i 's/EMSCRIPTEN/__&__/' src/dsp/cpu.c
  sed -i '/if(EMSCRIPTEN/s/2/3/' cmake/cpu.cmake
  sed -i '/set(ConfigPackageLocation/s/${CMAKE_INSTALL_DATADIR}\/${PROJECT_NAME}\/cmake/${CMAKE_INSTALL_LIBDIR}\/cmake\/${PROJECT_NAME}/' CMakeLists.txt
  emcmake cmake -B_build -S. -DCMAKE_BUILD_TYPE=MinSizeRel -DCMAKE_INSTALL_PREFIX=$TARGET -DBUILD_SHARED_LIBS=OFF \
    -DWEBP_ENABLE_SIMD=ON -DWEBP_BUILD_ANIM_UTILS=OFF -DWEBP_BUILD_CWEBP=OFF -DWEBP_BUILD_DWEBP=OFF \
    -DWEBP_BUILD_GIF2WEBP=OFF -DWEBP_BUILD_IMG2WEBP=OFF -DWEBP_BUILD_VWEBP=OFF \
    -DWEBP_BUILD_WEBPINFO=OFF -DWEBP_BUILD_WEBPMUX=OFF -DWEBP_BUILD_EXTRAS=OFF \
    -DCMAKE_C_FLAGS="$CFLAGS -U__AVX2__ -DWEBP_DISABLE_STATS -DWEBP_REDUCE_CSP" -DWEBP_USE_THREAD=OFF
  make -C _build install
)

stage "vips"
built vips || (
  fetch vips
  cd "$DEPS/vips"
  patch -p1 < "$SOURCE_DIR/patches/libvips-wasm-vips-8.18.7.patch"
  patch -p1 < "$SOURCE_DIR/patches/libvips-single-thread.patch"
  sed -i "/subdir('man')/{N;N;N;N;d;}" meson.build
  meson setup _build --prefix=$TARGET $MESON_ARGS --default-library=static --buildtype=release \
    -Ddeprecated=false -Dexamples=false -Dcplusplus=false -Dauto_features=disabled \
    -Dintrospection=disabled -Dmodules=disabled \
    -Dzlib=enabled -Dexif=enabled -Dlcms=enabled -Dhighway=enabled -Djpeg=enabled \
    -Dpng=enabled -Dwebp=enabled -Dnsgif=true -Dppm=false -Danalyze=false -Dradiance=false \
    -Dc_args="$CFLAGS -O3" -Dcpp_args="$CXXFLAGS -O3"
  meson install -C _build --tag runtime,devel
)

stage "wasm-vips bindings"
rm -rf "${OUT:?}/lib"
cd "$DEPS/wasm-vips"
meson setup _build_js --prefix=$TARGET $MESON_ARGS --buildtype=release --bindir="$OUT/lib" \
  -Denvironments=web,node -Dmodules=false -Dwasmfs=false
meson install -C _build_js --tag runtime

stage "Package"
cd "$OUT/lib"
# One wasm for the worker and for Node (the tests): the variants must be the same binary.
expected=$(sha256sum vips.wasm | awk '{ print $1 }')
for file in vips-es6.wasm vips-node.wasm vips-node-es6.wasm; do
  echo "$expected  $file" | sha256sum --check --quiet
  rm "$file"
done
for file in vips-es6.js vips-node.js vips-node-es6.js; do
  sed -i "s/${file%.*}.wasm/vips.wasm/g" "$file"
done
mv vips-node-es6.js vips-node.mjs
sed -i 's/vips-node-es6.js/vips-node.mjs/g' vips-node.mjs
rm -f vips.js vips-node.js
cp "$DEPS/wasm-vips/lib/vips.d.ts" "$OUT/lib/"
cp "$DEPS/wasm-vips/LICENSE" "$DEPS/wasm-vips/THIRD-PARTY-NOTICES.md" "$OUT/"
cp "$DEPS/vips/LICENSE" "$OUT/LICENSE-libvips"

echo -n "Wasm features: "
"$EMSDK/upstream/bin/wasm-opt" --mvp-features --print-features -o /dev/null vips.wasm | sed 's/^--enable-//' | paste -sd' '
# No threads: the memory must not be shared (no SharedArrayBuffer, so no COEP), and the glue
# must start no worker and make no code at run time. Atomic instructions on unshared memory
# (the target features list them; libc++ and mimalloc use them) need neither.
node - vips.wasm <<'JS'
const bytes = require('fs').readFileSync(process.argv[2]);
let at = 8;
const leb = () => { let value = 0, shift = 0, byte; do { byte = bytes[at++]; value += (byte & 0x7f) * 2 ** shift; shift += 7; } while (byte & 0x80); return value; };
while (at < bytes.length) {
  const id = bytes[at++], length = leb(), end = at + length;
  if (id === 5) { leb(); if (bytes[at] & 2) { console.error('The memory is shared.'); process.exit(1); } }
  at = end;
}
JS
if grep -E -l 'new Worker|SharedArrayBuffer|new Function|eval\(|importScripts' vips-es6.js; then
  echo "The worker glue starts workers, shares memory or makes code at run time." >&2
  exit 1
fi
