"""
Photo details in Info (docs/editing-design.md, "As built: photo details in Info"), and info.json, the
table the core (crates/hushos-core/src/tools/photo_info.rs) and the web
(apps/web/src/lib/images/photo-info.ts) are both held to.

    python3 -I e2e/fixtures/images/info/make_info.py

What each photo says is written here by hand from the tags put into it (the block writer is
make_details.py's), never read back through a client. info.json:

- `files`: an image and what Info says of it. What it says nothing of is left out.
- `blocks`: a TIFF structure (hex) as a small JPEG's EXIF, and what is said.
- `plans`: a large file, as its `size` and the few `pieces` of it that aren't zeros ([where, hex]), what
  is said of it, and the `reads` ([where, how much]) that takes: never the whole of a photo. No `reads` for a file
  made to cost more than any photo, which is let go of at 32 MiB.
- `kinds`: which files are offered the section, by type or else by name.
- `addresses`: a place in millionths of a degree, its coordinates as text, and the addresses a map
  opens at (null: not on the earth, so none is built).
"""

import importlib.util
import io
import json
import os
import struct
import sys

from PIL import Image

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
EDIT = os.path.join(HERE, "..", "edit")
spec = importlib.util.spec_from_file_location("make_details", os.path.join(EDIT, "make_details.py"))
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)
ASCII, SHORT, LONG, RATIONAL, SRATIONAL, UTF8, text = d.ASCII, d.SHORT, d.LONG, d.RATIONAL, d.SRATIONAL, d.UTF8, d.text

LONDON = {"latitudeE6": 51507361, "longitudeE6": -127500}
CAMERA = {
    "taken": "2026-11-30T16:20:05",
    "takenOffset": "+01:00",
    "camera": "HushCanaryCam HushCanaryModel",
    "lens": "Back camera 6.765mm f/1.78",
    "exposure": "1/250 s · f/1.8 · ISO 64 · 6.8 mm",
    "software": "17.5.1",
    "author": "Jamie",
    "copyright": "Jamie Doe, Harbour Weekly",
    "caption": "Two boats at the harbour",
    "place": LONDON,
}
NAMED = {"camera": "HushCanaryCam HushCanaryModel", "place": LONDON}
MADE = {"camera": "HushCanaryCam", "place": LONDON}


def place(latitude, longitude, north=b"N\0", east=b"E\0"):
    return [(0x01, ASCII, north), (0x02, RATIONAL, latitude), (0x03, ASCII, east), (0x04, RATIONAL, longitude)]


def blocks():
    here = ((51, 1, 30, 1, 2650, 100), (0, 1, 7, 1, 3900, 100))
    rows = []

    def row(name, image=(), camera=None, gps=None, said=None, order="<"):
        rows.append({"name": name, "tiff": d.block(order, list(image), camera, gps).hex(), "info": said or {}})

    def words(tag, value, said, kind=ASCII, name=None):
        key = {0x010E: "caption", 0x013B: "author", 0x0131: "software", 0x8298: "copyright"}[tag]
        row(name, [(tag, kind, value)], said={key: said} if said else {})

    for order, name in (("<", "little-endian"), (">", "big-endian")):
        row(name, d.IMAGE_TAGS, d.CAMERA_TAGS, d.PLACE_TAGS, CAMERA, order)

    # Where.
    seconds = [("south and west", place(*here, b"S\0", b"W\0"), {"latitudeE6": -51507361, "longitudeE6": -127500})]
    seconds += [
        ("south and east", place((33, 1, 51, 1, 35, 1), (151, 1, 12, 1, 40, 1), b"S\0"), {"latitudeE6": -33859722, "longitudeE6": 151211111}),
        ("the pole and the date line", place((90, 1, 0, 1, 0, 1), (180, 1, 0, 1, 0, 1)), {"latitudeE6": 90000000, "longitudeE6": 180000000}),
        ("nowhere near a second", place((51, 1, 3050735, 100000, 0, 1), (7, 1, 0, 1, 0, 1)), {"latitudeE6": 51508456, "longitudeE6": 7000000}),
        ("degrees with a fraction", place((515073, 10000, 0, 1, 0, 1), (1275, 10000, 0, 1, 0, 1), east=b"W\0"), {"latitudeE6": 51507300, "longitudeE6": -127500}),
        ("the equator and Greenwich", place((0, 1, 0, 1, 0, 1), (0, 1, 0, 1, 0, 1), b"S\0", b"W\0"), {"latitudeE6": 0, "longitudeE6": 0}),
        ("letters in lower case", place(*here, b"n\0", b"w\0"), LONDON),
        ("past the pole", place((90, 1, 0, 1, 1, 100), (0, 1, 0, 1, 0, 1)), "unread"),
        ("past the date line", place((1, 1, 0, 1, 0, 1), (181, 1, 0, 1, 0, 1)), "unread"),
        ("four billion degrees", place((0xFFFFFFFF, 1, 0, 1, 0, 1), (0, 1, 0, 1, 0, 1)), "unread"),
        ("a denominator of zero", place((51, 0, 30, 1, 26, 1), here[1]), "unread"),
        ("seconds over nothing", place((51, 1, 30, 1, 0, 0), here[1]), "unread"),
        ("99 minutes", place((51, 1, 99, 1, 0, 1), here[1]), "unread"),
        ("no letters", [each for each in place(*here) if each[0] in (2, 4)], "unread"),
        ("a letter for neither half", place(*here, b"X\0"), "unread"),
        ("a letter that is an address", place(*here, b"javasc\0"), "unread"),
        ("a latitude alone", place(*here)[:2], "unread"),
        ("a latitude of two parts", [place(*here)[0], (0x02, RATIONAL, (51, 1, 30, 1)), *place(*here)[2:]], "unread"),
        ("a latitude below zero", [place(*here)[0], (0x02, SRATIONAL, (-51, 1, 30, 1, 0, 1)), *place(*here)[2:]], "unread"),
        # A phone that may not know where it is still writes the time: no place, and none hidden.
        ("only the satellites' time", [(0x00, d.BYTE, (2, 3, 0, 0)), (0x07, RATIONAL, (15, 1, 20, 1, 5, 1)), (0x1D, ASCII, text("2026:11:30"))], None),
    ]
    for name, gps, said in seconds:
        row(name, gps=gps, said={"place": said} if said else {})

    # When.
    def when(name, value, said=None, offset=None, tag=0x9003):
        camera = [(tag, ASCII, text(value))]
        if offset is not None:
            camera.append((tag + 14, ASCII, text(offset)))
        row(name, camera=camera, said=said)

    taken = {"taken": "2026-11-30T16:20:05"}
    when("a date alone", "2026:11:30 16:20:05", taken)
    when("a date with hyphens", "2026-11-30 16:20:05", taken)
    when("only the digitized date", "2026:11:30 16:20:05", taken | {"takenOffset": "-03:30"}, "-03:30", 0x9004)
    when("UTC written Z", "2026:11:30 16:20:05", taken | {"takenOffset": "+00:00"}, "Z")
    when("an offset past any", "2026:11:30 16:20:05", taken, "+15:00")
    when("an offset that isn't one", "2026:11:30 16:20:05", taken, "+1:00a")
    when("a leap day", "2024:02:29 00:00:00", {"taken": "2024-02-29T00:00:00"})
    when("a leap day in a year without one", "2026:02:29 00:00:00")
    when("a century without one", "2100:02:29 00:00:00")
    when("month 13", "2026:13:01 00:00:00")
    when("hour 24", "2026:01:01 24:00:00")
    when("a camera without its clock set", "0000:00:00 00:00:00")
    when("spaces where the date would be", "    :  :     :  :  ")
    when("a date in other digits", "٢٠٢٦:11:30".encode().decode("latin-1")[:19])
    row("a broken date, then a digitized one", camera=[(0x9003, ASCII, text("soon")), (0x9004, ASCII, text("2026:11:30 16:20:05"))], said=taken)

    # With what.
    def named(name, make, model, said):
        row(name, [(0x010F, ASCII, text(make))] * bool(make) + [(0x0110, ASCII, text(model))] * bool(model), said={"camera": said} if said else {})

    named("a model that names its maker", "Canon", "Canon EOS R6", "Canon EOS R6")
    named("a maker's full name", "NIKON CORPORATION", "NIKON Z 6", "NIKON Z 6")
    named("a maker in another case", "samsung", "SAMSUNG SM-S928B", "SAMSUNG SM-S928B")
    named("a maker and a model", "Apple", "iPhone 15 Pro", "Apple iPhone 15 Pro")
    named("a model alone", "", "Pixel 9", "Pixel 9")
    named("a maker alone", "Leica ", "", "Leica")

    def exposed(name, tags, said):
        row(name, camera=tags, said={"exposure": said} if said else {})

    for (n, over), said in {
        (1, 250): "1/250 s", (10, 2500): "1/250 s", (1, 3): "1/3 s", (3, 10): "0.3 s", (10, 13): "0.8 s", (1, 2): "1/2 s", (13, 10): "1.3 s",
        (30, 1): "30 s", (1, 8001): "1/8001 s", (2, 125): "1/63 s", (0, 1): None, (1, 0): None, (0xFFFFFFFF, 1): "4294967295 s", (1, 0xFFFFFFFF): "1/4294967295 s",
    }.items():
        exposed(f"a shutter of {n}/{over}", [(0x829A, RATIONAL, (n, over))], said)
    exposed("a stop of 178/100", [(0x829D, RATIONAL, (178, 100))], "f/1.8")
    exposed("a stop of 8", [(0x829D, RATIONAL, (80, 10))], "f/8")
    exposed("a stop of a half up", [(0x829D, RATIONAL, (175, 100))], "f/1.8")
    exposed("a focal length below zero", [(0x920A, SRATIONAL, (-50, 1))], None)
    exposed("an ISO past the first tag", [(0x8827, SHORT, (65535,)), (0x8832, LONG, (102400,))], "ISO 102400")
    exposed("an ISO of 65,535 alone", [(0x8827, SHORT, (65535,))], "ISO 65535")
    exposed("an ISO only in the later tag", [(0x8833, LONG, (200,))], "ISO 200")
    exposed("an ISO of none", [(0x8827, SHORT, (0,))], None)

    # Words: anyone's, so only what reads as one line of text.
    words(0x010E, "Été à Nice".encode() + b"\0", "Été à Nice", name="UTF-8 in an ASCII field")
    words(0x010E, "Été à Nice".encode() + b"\0", "Été à Nice", UTF8, "UTF-8 in its own type")
    words(0x010E, "Été à Nice".encode("latin-1") + b"\0", "Été à Nice", name="Latin-1")
    words(0x010E, b"  Two\r\n\tboats   at\x0asea \0", "Two boats at sea", name="lines and runs of spaces")
    words(0x010E, "a‮gnp.exe⁦b⁩‏\0".encode(), "agnp.exeb", name="direction characters")
    words(0x010E, "in​vis⁠ible﻿­\0".encode(), "invisible", name="invisible characters")
    words(0x010E, "می‌خواهم 👩‍🚀\0".encode(), "می‌خواهم 👩‍🚀", name="joiners that words are written with")
    words(0x010E, "<img src=x onerror=alert(1)>\0".encode(), "<img src=x onerror=alert(1)>", name="markup is only text")
    words(0x010E, "　   \0".encode(), None, name="nothing but spaces")
    words(0x013B, "高橋 葵\0".encode(), "高橋 葵", UTF8, "a name in Japanese")
    words(0x8298, b"Jamie\0\0", "Jamie", name="a photographer's copyright")
    words(0x8298, b" \0Harbour Weekly\0", "Harbour Weekly", name="an editor's alone")
    row("nothing it knows", [(0x0112, SHORT, (1,))])
    return rows


def png_after(exif):
    """A PNG as some tools write it: many small image chunks, and what it says after them."""
    buffer = io.BytesIO()
    d.harbour(64, 48).save(buffer, format="PNG", compress_level=0)
    data = buffer.getvalue()
    chunks, at = [], 8
    while at < len(data):
        length = struct.unpack(">I", data[at : at + 4])[0]
        chunks.append((data[at + 4 : at + 8], data[at + 8 : at + 8 + length]))
        at += 12 + length
    pixels = b"".join(body for kind, body in chunks if kind == b"IDAT")
    out = data[:8] + d.png_chunk(*chunks[0])
    out += b"".join(d.png_chunk(b"IDAT", pixels[i : i + 512]) for i in range(0, len(pixels), 512))
    return out + d.png_chunk(b"eXIf", exif) + d.png_chunk(b"IEND", b"")


def files():
    with open(os.path.join(HERE, "after-pixels.png"), "wb") as file:
        file.write(png_after(d.camera_block("<", size=(64, 48))))
    with Image.open(os.path.join(HERE, "after-pixels.png")) as image:
        image.load()
    rows = [
        ("edit/details/camera.jpg", CAMERA, 192, 128),
        # Stored sideways: its size is as it is shown.
        ("edit/details/camera-turned.jpg", CAMERA, 128, 192),
        ("edit/details/camera.png", CAMERA, 48, 32),
        ("edit/details/camera.webp", CAMERA, 48, 32),
        ("info/after-pixels.png", CAMERA, 64, 48),
        ("edit/photo.jpg", NAMED, 256, 192),
        ("edit/photo.heic", NAMED, 256, 192),
        ("convert/quadrants.jpg", MADE, 48, 64),
        ("convert/quadrants.heic", MADE, 48, 64),
        ("photo-lossless.webp", {}, 240, 160),
        ("edit/grid.png", {}, 96, 64),
        ("edit/location/plain.webp", {}, 96, 64),
        ("edit/location/comment.png", {}, 96, 64),
        ("edit/location/xmp-plain.jpg", {}, 96, 64),
        # A place HushOS doesn't read is said to be there, never left out.
        ("edit/location/xmp-gps.jpg", {"place": "unread"}, 96, 64),
        ("edit/location/xmp-gps.webp", {"place": "unread"}, 96, 64),
        ("edit/location/iptc-city.jpg", {"place": "unread"}, 96, 64),
        ("edit/location/itxt-xmp.png", {"place": "unread"}, 96, 64),
        ("edit/location/raw-profile-exif.png", {"place": "unread"}, 96, 64),
    ]
    out = []
    for name, said, width, height in rows:
        with open(os.path.join(HERE, "..", name), "rb") as file:
            assert file.read(1), name
        out.append({"file": name, "info": said | {"width": width, "height": height}})
    return out


K, M = 1024, 1024 * 1024
WINDOW = 256 * K


def box(kind, body):
    return struct.pack(">I", 8 + len(body)) + kind + body


def heif_meta(offset, length):
    """One 40 by 30 image, shown on its side, and the `Exif` item that describes it at `offset`."""
    infe = lambda item, kind: box(b"infe", struct.pack(">IHH", 2 << 24, item, 0) + kind + b"\0")
    entry = lambda item, at, size: struct.pack(">HHHII", item, 0, 1, at, size)
    return box(
        b"meta",
        bytes(4)
        + box(b"pitm", struct.pack(">IH", 0, 1))
        + box(b"iinf", struct.pack(">IH", 0, 2) + infe(1, b"hvc1") + infe(2, b"Exif"))
        + box(b"iref", bytes(4) + box(b"cdsc", struct.pack(">HHH", 2, 1, 1)))
        + box(
            b"iprp",
            box(b"ipco", box(b"ispe", struct.pack(">III", 0, 40, 30)) + box(b"irot", b"\1"))
            + box(b"ipma", struct.pack(">IIHBBB", 0, 1, 1, 2, 1, 2)),
        )
        + box(b"iloc", struct.pack(">IHH", 0, 0x4400, 2) + entry(1, 1000, 10) + entry(2, offset, length)),
    )


def plans():
    exif = d.camera_block("<", size=(40, 30))
    rows = []

    def row(name, size, pieces, reads, said):
        assert all(at + len(piece) <= size for at, piece in pieces), name
        pieces = [[at, piece.hex()] for at, piece in pieces]
        rows.append({"name": name, "size": size, "pieces": pieces, "reads": reads, "info": said})

    said = CAMERA | {"width": 40, "height": 30}
    unread = {"width": 40, "height": 30, "place": "unread"}

    # JPEG: everything is before the scan.
    segment = lambda marker, body: bytes([0xFF, marker]) + struct.pack(">H", 2 + len(body)) + body
    app1 = segment(0xE1, b"Exif\0\0" + exif)
    frame = segment(0xC0, struct.pack(">BHHB", 8, 30, 40, 1) + b"\1\x11\0")
    scan = segment(0xDA, b"\1\1\0\0\x3f\0")
    row("a JPEG of 20 MiB", 20 * M, [(0, b"\xff\xd8" + app1 + frame + scan)], [[0, WINDOW]], said)
    profile = b"\xff\xe2\xff\xff"  # 65,537 bytes of a colour profile, all but these zeros
    start = 2 + len(app1)
    pieces = [(0, b"\xff\xd8" + app1), *((start + i * 65537, profile) for i in range(4))]
    far = start + 4 * 65537
    row("a JPEG whose size is past a large profile", 20 * M, [*pieces, (far, frame + scan)], [[0, WINDOW], [far, WINDOW]], said)
    app1s = b"\xff\xe1\xff\xff"  # 65,537 bytes of EXIF that isn't
    pieces = [(0, b"\xff\xd8"), *((2 + i * 65537, app1s) for i in range(600))]
    row("a JPEG of nothing but EXIF", 45 * M, pieces, None, {"place": "unread"})

    # PNG: what it says may be after the pixels.
    head = b"\x89PNG\r\n\x1a\n" + d.png_chunk(b"IHDR", struct.pack(">IIBBBBB", 40, 30, 8, 2, 0, 0, 0))
    pixels = lambda length: struct.pack(">I", length) + b"IDAT"
    last = d.png_chunk(b"eXIf", exif) + d.png_chunk(b"IEND", b"")
    after = len(head) + 12 + 20 * M
    row("a PNG with its pixels in one chunk", after + len(last), [(0, head + pixels(20 * M)), (after, last)], [[0, WINDOW], [after, len(last)]], said)
    for each, count in ((8 * K, 2560), (900 * K, 25)):
        starts = [len(head) + i * (12 + each) for i in range(count)]
        after = len(head) + count * (12 + each)
        size = after + len(last)
        tail = WINDOW + each
        pieces = [(0, head), *((at, pixels(each)) for at in starts if at == starts[0] or at > size - tail - each), (after, last)]
        row(f"a PNG with its pixels in chunks of {each // K} KiB", size, pieces, [[0, WINDOW], [size - tail, tail]], said)
    after = len(head) + 12 + 8 * K
    words = struct.pack(">I", 2 * M) + b"iTXt"
    size = after + 12 + 2 * M + 12
    pieces = [(0, head + pixels(8 * K)), (after, words), (size - 12, d.png_chunk(b"IEND", b""))]
    tail = WINDOW + 8 * K
    row("a PNG with more text than is read", size, pieces, [[0, WINDOW], [size - tail, tail]], unread)

    # WebP: EXIF is after the pixels.
    part = lambda kind, body: kind + struct.pack("<I", len(body)) + body + b"\0" * (len(body) & 1)
    canvas = part(b"VP8X", b"\x08\0\0\0" + struct.pack("<I", 39)[:3] + struct.pack("<I", 29)[:3])
    head = b"RIFF\0\0\0\0WEBP" + canvas + b"VP8 " + struct.pack("<I", 20 * M)
    after = len(head) + 20 * M
    last = part(b"EXIF", exif)
    row("a WebP of 20 MiB", after + len(last), [(0, head), (after, last)], [[0, WINDOW], [after, len(last)]], said)
    large = b"XMP " + struct.pack("<I", 2 * M)
    row("a WebP with more XMP than is read", after + 8 + 2 * M, [(0, head), (after, large)], [[0, WINDOW], [after, WINDOW]], unread)

    # HEIF: `meta` says where its EXIF is.
    kind = box(b"ftyp", b"heic\0\0\0\0mif1heic")
    item = struct.pack(">I", 6) + b"Exif\0\0" + exif
    turned = CAMERA | {"width": 30, "height": 40}
    for at, reads, info in ((10 * M, [[0, WINDOW], [10 * M, WINDOW]], turned), (65 * M, [[0, WINDOW]], unread | {"width": 30, "height": 40})):
        meta = heif_meta(at, len(item))
        size = 70 * M
        media = struct.pack(">I", size - len(kind) - len(meta)) + b"mdat"
        row(f"a HEIF with its EXIF at {at // M} MiB", size, [(0, kind + meta + media), (at, item)], reads, info)
    row("a file that isn't a photo", 20 * M, [(0, b"%PDF-1.7")], [[0, WINDOW]], {})
    return rows


def kinds():
    """Which files Info offers the section for: by type, or else by name."""
    row = lambda name, mime, photo: {"name": name, "mime": mime, "photo": photo}
    return [
        row("a.jpg", "image/jpeg", True),
        row("a.JPEG", None, True),
        row("a.heic", "image/heic", True),
        row("a.HEIF", "application/octet-stream", True),
        row("a", "image/WebP", True),
        row("a.png", "", True),
        row("a.jpg", "image/jpg", True),
        row("a.jpg", "image/gif", False),
        row("a.gif", None, False),
        row("a.svg", "image/svg+xml", False),
        row("jpg", None, False),
        row(".jpg", None, False),
        row("a.jpg.txt", "text/plain", False),
    ]


def addresses():
    def at(latitude, longitude, words):
        one, two = words.split(", ")
        return {
            "latitudeE6": latitude, "longitudeE6": longitude, "text": words,
            "geo": f"geo:{one},{two}?q={one},{two}",
            "map": f"https://www.openstreetmap.org/?mlat={one}&mlon={two}#map=16/{one}/{two}",
        }

    none = [(90_000_001, 0), (-90_000_001, 0), (0, 180_000_001), (0, -180_000_001)]
    return [
        at(51507361, -127500, "51.507361, -0.127500"),
        at(-33859722, 151211111, "-33.859722, 151.211111"),
        at(0, 0, "0.000000, 0.000000"),
        at(-1, 1, "-0.000001, 0.000001"),
        at(90_000_000, -180_000_000, "90.000000, -180.000000"),
        *({"latitudeE6": latitude, "longitudeE6": longitude, "geo": None, "map": None} for latitude, longitude in none),
    ]


if __name__ == "__main__":
    with open(os.path.join(HERE, "info.json"), "w") as file:
        json.dump({"files": files(), "blocks": blocks(), "plans": plans(), "kinds": kinds(), "addresses": addresses()}, file, indent=1, ensure_ascii=False)
        file.write("\n")
