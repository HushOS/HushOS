# The toolchain for HushOS's single-threaded wasm-vips (see build.sh and make.sh).
# wasm-vips 0.0.19's own Dockerfile, pinned by digest, with its Emscripten patches
# taken from this folder rather than fetched, and Meson told that Emscripten has
# no threads: its `dependency('threads')` would otherwise add -pthread to glib,
# lcms2 and libvips, and the build would need SharedArrayBuffer again.
FROM docker.io/emscripten/emsdk:6.0.10@sha256:e077d54e2b8970575ebc4f185ac1de0b95c05f2b266134d4ba27449af7aebf65

RUN \
  apt-get update && \
  apt-get install -qqy \
    build-essential \
    libglib2.0-dev \
    pkgconf \
    ninja-build \
    pipx \
    && \
  pipx install meson==1.12.1

ENV PATH="/root/.local/bin:$PATH"

# Meson's Emscripten mixin: no -pthread for `dependency('threads')`.
RUN \
  mixin="$(find /root/.local/share/pipx/venvs/meson -path '*mixins/emscripten.py')" && \
  python3 - "$mixin" <<'EOF'
import sys
path = sys.argv[1]
source = open(path).read()
marker = "    def thread_link_flags(self) -> T.List[str]:\n"
assert marker in source, 'meson changed: thread_link_flags not found'
source = source.replace(marker, marker + "        return []\n", 1)
source = source.replace(
    "class EmscriptenMixin(Compiler):\n",
    "class EmscriptenMixin(Compiler):\n\n    def thread_flags(self) -> T.List[str]:\n        return []\n\n",
    1,
)
open(path, 'w').write(source)
EOF

COPY patches/emscripten-wasm-vips-6.0.10.patch /tmp/emscripten.patch
RUN \
  patch -p1 -d $EMSDK/upstream/emscripten < /tmp/emscripten.patch && \
  emcc --clear-cache && embuilder build sysroot --force

ENTRYPOINT ["/bin/bash"]
