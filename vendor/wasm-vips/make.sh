#!/usr/bin/env bash
# Builds vendor/wasm-vips-0.0.19-hushos.1.tgz, the package the web app installs as
# `wasm-vips` (apps/web/package.json): the toolchain image from ./Dockerfile, the
# build in it (./build.sh), then an npm package packed with fixed dates and order.
#
#   vendor/wasm-vips/make.sh [work directory, default ./.build]
#
# Needs Docker and about 4 GB of disk; takes about 15 minutes on an M-series Mac.
# The build is deterministic given the pinned image, sources and patches; make.sh
# prints the SHA-256 of vips.wasm and of the package, to compare with
# docs/file-tools-design.md ("Dependencies") and with the lockfile.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mkdir -p "${1:-$HERE/.build}" && cd "${1:-$HERE/.build}" && pwd)"
VERSION=0.0.19-hushos.1
PACKAGE="$HERE/../wasm-vips-$VERSION.tgz"

docker build --platform linux/arm64 -t hushos-wasm-vips:$VERSION "$HERE"
mkdir -p "$WORK/work" "$WORK/out"
docker run --rm --platform linux/arm64 \
  -v "$HERE:/src:ro" -v "$WORK/work:/work" -v "$WORK/out:/out" \
  hushos-wasm-vips:$VERSION /src/build.sh

STAGE="$WORK/package"
case "$STAGE" in */.build/package | */package) ;; *) echo "Unexpected stage path" >&2; exit 1 ;; esac
rm -rf "${STAGE:?}" && mkdir -p "$STAGE/package/lib"
cp "$WORK/out/lib/vips-es6.js" "$WORK/out/lib/vips-node.mjs" "$WORK/out/lib/vips.wasm" "$WORK/out/lib/vips.d.ts" "$STAGE/package/lib/"
# The glue is an ES module with a default export; its declarations say `export =`, which a
# TypeScript project without esModuleInterop can't import by default.
sed -i.orig 's/^export = Vips;$/export default Vips;/' "$STAGE/package/lib/vips.d.ts"
rm "$STAGE/package/lib/vips.d.ts.orig"
grep -q '^export default Vips;$' "$STAGE/package/lib/vips.d.ts"
cp "$WORK/out/LICENSE" "$WORK/out/LICENSE-libvips" "$WORK/out/THIRD-PARTY-NOTICES.md" "$STAGE/package/"
cat > "$STAGE/package/package.json" <<EOF
{
  "name": "wasm-vips",
  "version": "$VERSION",
  "description": "wasm-vips 0.0.19 built single-threaded for HushOS (vendor/wasm-vips/build.sh)",
  "license": "MIT",
  "type": "module",
  "types": "./lib/vips.d.ts",
  "exports": {
    ".": {
      "types": "./lib/vips.d.ts",
      "node": "./lib/vips-node.mjs",
      "default": "./lib/vips-es6.js"
    },
    "./vips.wasm": "./lib/vips.wasm"
  }
}
EOF
# A package made the same way twice is the same bytes: sorted names, one date, no owner.
python3 -I - "$STAGE" "$PACKAGE" <<'PY'
import gzip, io, os, sys, tarfile
stage, out = sys.argv[1], sys.argv[2]
buffer = io.BytesIO()
with tarfile.open(fileobj=buffer, mode='w', format=tarfile.USTAR_FORMAT) as tar:
    paths = []
    for root, dirs, files in os.walk(os.path.join(stage, 'package')):
        paths += [os.path.join(root, name) for name in dirs + files]
    for path in sorted(paths):
        info = tar.gettarinfo(path, os.path.relpath(path, stage))
        info.mtime, info.uid, info.gid, info.uname, info.gname = 499162500, 0, 0, '', ''
        info.mode = 0o755 if info.isdir() else 0o644
        with open(path, 'rb') if info.isfile() else io.BytesIO() as body:
            tar.addfile(info, body if info.isfile() else None)
with open(out, 'wb') as file, gzip.GzipFile(fileobj=file, mode='wb', compresslevel=9, mtime=0, filename='') as gz:
    gz.write(buffer.getvalue())
PY

echo "vips.wasm  $(shasum -a 256 "$STAGE/package/lib/vips.wasm" | awk '{ print $1 }')  $(wc -c < "$STAGE/package/lib/vips.wasm") bytes"
echo "package    $(shasum -a 256 "$PACKAGE" | awk '{ print $1 }')  $PACKAGE"
