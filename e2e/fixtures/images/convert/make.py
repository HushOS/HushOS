"""
Image conversion's fixtures (docs/file-tools-design.md, feature (e)), and convert.json, the table
of output sizes and names every client is held to (apps/web/src/lib/images/limits.ts and
crates/hushos-core/src/tools/image_convert.rs).

Each photo is four coloured quadrants, so a test can tell which way up an output is by the colour
of its corners, not by its size alone. What the tests look for is written here, not worked out by
any client: the quadrant colours, the canaries in the EXIF, the GPS latitude's bytes.

    python3 -I e2e/fixtures/images/convert/make.py            # everything but the HEIC
    python3 -I e2e/fixtures/images/convert/make.py --heic     # the HEIC too (macOS: sips)

The HEIC is made by macOS's own encoder (sips, from quadrants.jpg), as an iPhone's is: its Exif
item, its Display P3 profile and a quarter turn in `irot`. sips's output can change with macOS, so
it is made only when asked and committed.
"""

import io
import json
import math
import os
import struct
import subprocess
import sys
import zlib

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
P3 = "/System/Library/ColorSync/Profiles/Display P3.icc"

# Stored (as the file holds it, before its orientation): top-left, top-right, bottom-left, bottom-right.
QUADRANTS = [(230, 20, 20), (20, 200, 20), (20, 20, 230), (240, 240, 20)]
CANARY_MAKE = "HushCanaryCam"


def quadrants(width, height):
    image = Image.new("RGB", (width, height))
    pixels = image.load()
    for y in range(height):
        for x in range(width):
            pixels[x, y] = QUADRANTS[(2 if y >= height // 2 else 0) + (1 if x >= width // 2 else 0)]
    return image


def exif(orientation):
    data = Image.Exif()
    data[0x0112] = orientation
    data[0x010F] = CANARY_MAKE
    data[0x8825] = {1: "N", 2: (51.0, 30.0, 26.5), 3: "W", 4: (0.0, 7.0, 39.0)}
    return data.tobytes()


def write_png(path, width, height, idat):
    def chunk(kind, body):
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))

    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    with open(path, "wb") as file:
        file.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", idat) + chunk(b"IEND", b""))


def main():
    with open(P3, "rb") as file:
        icc = file.read()
    # 64 x 48 stored, turned a quarter clockwise (orientation 6): upright it is 48 x 64.
    quadrants(64, 48).save(
        os.path.join(HERE, "quadrants.jpg"), quality=95, icc_profile=icc, exif=exif(6), subsampling=0
    )
    # Upright already, sRGB (no profile), 4:2:0.
    quadrants(64, 48).save(os.path.join(HERE, "quadrants-420.jpg"), quality=95, subsampling=2)
    # And 4:2:2, which libvips can't write: converting it must keep all its chroma (4:4:4), not 4:2:0.
    quadrants(64, 48).save(os.path.join(HERE, "quadrants-422.jpg"), quality=95, subsampling=1)
    # 300 x 200, for resizing: never enlarged, the aspect kept.
    quadrants(300, 200).save(os.path.join(HERE, "wide.png"))
    # Left half transparent, right half opaque blue.
    transparent = Image.new("RGBA", (32, 32), (0, 0, 0, 0))
    for y in range(32):
        for x in range(16, 32):
            transparent.putpixel((x, y), (20, 20, 230, 255))
    transparent.save(os.path.join(HERE, "transparent.png"))
    # Decode bombs: a header claiming 20,000 x 20,000 (400 megapixels) over a few bytes of data.
    write_png(os.path.join(HERE, "bomb.png"), 20_000, 20_000, zlib.compress(b"\x00" * 64))
    # A real 16 x 16 JPEG whose frame header is rewritten to claim 30,000 x 30,000.
    buffer = io.BytesIO()
    quadrants(16, 16).save(buffer, format="JPEG", quality=90)
    jpeg = bytearray(buffer.getvalue())
    at = jpeg.index(b"\xff\xc0")
    jpeg[at + 5:at + 9] = struct.pack(">HH", 30_000, 30_000)
    with open(os.path.join(HERE, "bomb.jpg"), "wb") as file:
        file.write(bytes(jpeg))
    # Not an image at all, named as one.
    with open(os.path.join(HERE, "damaged.jpg"), "wb") as file:
        file.write(b"\xff\xd8\xff\xe0\x00\x10JFIF\x00" + b"\x5a" * 200)
    if "--heic" in sys.argv:
        subprocess.run(
            ["sips", "-s", "format", "heic", os.path.join(HERE, "quadrants.jpg"), "--out",
             os.path.join(HERE, "quadrants.heic")],
            check=True, capture_output=True,
        )

    def nearest(value):
        return math.floor(value + 0.5)

    def size(width, height, longest):
        if longest is None or max(width, height) <= longest:
            return {"width": width, "height": height, "resized": False}
        if width >= height:
            return {"width": longest, "height": max(1, nearest(height * longest / width)), "resized": True}
        return {"width": max(1, nearest(width * longest / height)), "height": longest, "resized": True}

    sizes = [
        (240, 160, 1024), (240, 160, None), (4032, 3024, 2048), (3024, 4032, 2048), (8064, 6048, 4096),
        (300, 200, 100), (200, 101, 100), (101, 200, 100), (1000, 1, 10), (1, 1000, 10), (4096, 4096, 4096),
        (4097, 4096, 4096), (3, 2, 2), (100_000, 1_000, 1024), (6000, 4000, 1024),
    ]
    names = [
        ("IMG_0001.HEIC", "jpeg", False, "IMG_0001.jpg"),
        ("IMG_0001.HEIC", "jpeg", True, "IMG_0001 (resized).jpg"),
        ("photo.png", "webp", False, "photo.webp"),
        ("photo.jpeg", "png", True, "photo (resized).png"),
        ("archive.tar.gz", "jpeg", False, "archive.tar.jpg"),
        ("no extension", "png", False, "no extension.png"),
        (".heic", "jpeg", False, ".heic.jpg"),
        ("  spaced .png", "jpeg", False, "spaced.jpg"),
        ("é.webp", "jpeg", False, "é.jpg"),
    ]
    table = {
        "sizes": [{"width": w, "height": h, "longest": l, "out": size(w, h, l)} for w, h, l in sizes],
        "names": [{"source": s, "format": f, "resized": r, "out": o} for s, f, r, o in names],
    }
    with open(os.path.join(HERE, "convert.json"), "w") as file:
        json.dump(table, file, indent=2, ensure_ascii=False)
        file.write("\n")


main()
