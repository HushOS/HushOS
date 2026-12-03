"""
The photo details an edit keeps (docs/editing-design.md, section 2, "Location and camera details"),
and details/details.json, the table the core (crates/hushos-core/src/tools/image_details.rs) and the
web (apps/web/src/lib/images/details.ts) are both held to, byte for byte.

    python3 -I e2e/fixtures/images/edit/make_details.py

The block an edit keeps is written again from a list of tags, so nothing else of the source's comes
along: not the pictures of the photo as it was taken that a camera embeds (IFD1's thumbnail, the
previews in a MakerNote), nor bytes between the values. The expected blocks are worked out here,
from the tags as this script wrote them, and read back with Pillow; never by a client. details.json:

- `markers`: a text inside each embedded picture and each place nothing may come from. No saved
  image may hold one, whatever its settings.
- `files`: an image, the result's size, and the EXIF its edit keeps (hex; null for none).
- `blocks`: a TIFF structure (hex; `repeat` zero bytes after it) as a JPEG's EXIF, or a PNG's where
  `png`, and the block kept for a 40 by 30 result (null: dropped whole).
- `added`: an image, a block, and the SHA-256 of the image with that block put in.
"""

import hashlib
import io
import json
import os
import struct
import zlib

from PIL import Image, PngImagePlugin

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "details")

BYTE, ASCII, SHORT, LONG, RATIONAL, UNDEFINED, SRATIONAL, UTF8 = 1, 2, 3, 4, 5, 7, 10, 129
WIDTHS = {BYTE: 1, ASCII: 1, SHORT: 2, LONG: 4, RATIONAL: 8, UNDEFINED: 1, SRATIONAL: 8, UTF8: 1, 13: 4}
EXIF, GPS = 0x8769, 0x8825

# After a colour profile, where nothing reads it.
AFTER_PROFILE = b"HushMarker:51.507361"

MARKERS = {
    name: f"HUSH-{name}".encode()
    for name in (
        "IFD1-THUMBNAIL", "MAKERNOTE-PREVIEW", "XMP-THUMBNAIL", "XMP-EXTENSION", "PHOTOSHOP-THUMBNAIL",
        "MPF-SECOND-IMAGE", "JFXX-THUMBNAIL", "JFIF-THUMBNAIL", "AFTER-THE-END", "USER-COMMENT",
        "BETWEEN-VALUES", "AFTER-A-TEXT", "UNKNOWN-TAG", "GPS-AREA", "PNG-TEXT", "COMMENT", "IMAGE-ID",
    )
}


# --- Writing a source's block: directories as a camera (or an attacker) lays them out.


def pack(order, kind, values):
    if kind in (BYTE, ASCII, UNDEFINED, UTF8):
        return bytes(values)
    code = {SHORT: "H", LONG: "I", 13: "I", RATIONAL: "I", SRATIONAL: "i"}[kind]
    return struct.pack(order + code * len(values), *values)


def count_of(kind, values):
    return len(values) // 2 if kind in (RATIONAL, SRATIONAL) else len(values)


def directory(order, at, entries, next_ifd=0, gap=b""):
    """Entries (tag, kind, values) at `at`, then each value that doesn't fit, `gap` after each."""
    head = struct.pack(order + "H", len(entries))
    body = b""
    values_at = at + 2 + 12 * len(entries) + 4
    for tag, kind, values in entries:
        data = pack(order, kind, values)
        head += struct.pack(order + "HHI", tag, kind, count_of(kind, values))
        if len(data) <= 4:
            head += data.ljust(4, b"\0")
        else:
            head += struct.pack(order + "I", values_at + len(body))
            body += data + gap + b"\0" * (len(data + gap) % 2)
    return head + struct.pack(order + "I", next_ifd) + body


def picture(marker):
    """A small JPEG with the marker in a comment: an earlier view of the photo."""
    buffer = io.BytesIO()
    Image.new("RGB", (16, 16), (200, 40, 40)).save(buffer, format="JPEG", quality=60, comment=marker)
    return buffer.getvalue()


def text(value):
    return value.encode("latin-1") + b"\0"


IMAGE_TAGS = [
    (0x010E, ASCII, text("Two boats at the harbour")),
    (0x010F, ASCII, text("HushCanaryCam")),
    (0x0110, ASCII, text("HushCanaryModel")),
    (0x011A, RATIONAL, (72, 1)),
    (0x011B, RATIONAL, (72, 1)),
    (0x0128, SHORT, (2,)),
    (0x0131, ASCII, text("17.5.1")),
    (0x0132, ASCII, text("2026:11:30 16:20:05")),
    (0x013B, ASCII, text("Jamie")),
    # The photographer's, then the editor's: the one text with two parts.
    (0x8298, ASCII, b"Jamie Doe\0Harbour Weekly\0"),
]
CAMERA_TAGS = [
    (0x829A, RATIONAL, (1, 250)),
    (0x829D, RATIONAL, (178, 100)),
    (0x8822, SHORT, (2,)),
    (0x8827, SHORT, (64,)),
    (0x9003, ASCII, text("2026:11:30 16:20:05")),
    (0x9004, ASCII, text("2026:11:30 16:20:05")),
    (0x9010, ASCII, text("+01:00")),
    (0x9011, ASCII, text("+01:00")),
    (0x9012, ASCII, text("+01:00")),
    (0x9201, SRATIONAL, (7966, 1000)),
    (0x9202, RATIONAL, (1664, 1000)),
    (0x9203, SRATIONAL, (-512, 100)),
    (0x9204, SRATIONAL, (-1, 3)),
    (0x9207, SHORT, (5,)),
    (0x9209, SHORT, (16,)),
    (0x920A, RATIONAL, (6765, 1000)),
    (0x9290, ASCII, text("123")),
    (0x9291, ASCII, text("123")),
    (0x9292, ASCII, text("123")),
    (0xA217, SHORT, (2,)),
    (0xA402, SHORT, (0,)),
    (0xA403, SHORT, (0,)),
    (0xA404, RATIONAL, (21, 10)),
    (0xA405, SHORT, (24,)),
    (0xA406, SHORT, (0,)),
    (0xA432, RATIONAL, (154, 100, 900, 100, 178, 100, 280, 100)),
    (0xA433, ASCII, text("HushCanaryLens")),
    (0xA434, ASCII, text("Back camera 6.765mm f/1.78")),
]
PLACE_TAGS = [
    (0x00, BYTE, (2, 3, 0, 0)),
    (0x01, ASCII, text("N")),
    (0x02, RATIONAL, (51, 1, 30, 1, 2650, 100)),
    (0x03, ASCII, text("W")),
    (0x04, RATIONAL, (0, 1, 7, 1, 3900, 100)),
    (0x05, BYTE, (0,)),
    (0x06, RATIONAL, (3500, 100)),
    (0x07, RATIONAL, (15, 1, 20, 1, 5, 1)),
    (0x0C, ASCII, text("K")),
    (0x0D, RATIONAL, (0, 1)),
    (0x10, ASCII, text("T")),
    (0x11, RATIONAL, (21500, 100)),
    (0x12, ASCII, text("WGS-84")),
    (0x1D, ASCII, text("2026:11:30")),
    (0x1F, RATIONAL, (475, 100)),
]


def camera_block(order, orientation=1, size=(192, 128)):
    """A phone photo's block: the tags above, and every place in EXIF a picture or a leftover hides."""
    maker = b"HushMaker\0" + picture(MARKERS["MAKERNOTE-PREVIEW"])
    thumbnail = picture(MARKERS["IFD1-THUMBNAIL"])
    gap = MARKERS["BETWEEN-VALUES"]
    image = IMAGE_TAGS + [(0x0112, SHORT, (orientation,)), (0x0213, SHORT, (1,)), (0xC4A5, UNDEFINED, b"PrintIM\0" + MARKERS["UNKNOWN-TAG"])]
    camera = CAMERA_TAGS + [
        (0x9000, UNDEFINED, b"0232"),
        (0x9101, UNDEFINED, b"\1\2\3\0"),
        (0x9214, SHORT, (90, 60, 40, 40)),
        (0x927C, UNDEFINED, maker),
        (0x9286, UNDEFINED, b"ASCII\0\0\0" + MARKERS["USER-COMMENT"]),
        (0xA000, UNDEFINED, b"0100"),
        (0xA001, SHORT, (65535,)),
        (0xA002, LONG, (size[0],)),
        (0xA003, LONG, (size[1],)),
        (0xA301, UNDEFINED, b"\1"),
        (0xA420, ASCII, MARKERS["IMAGE-ID"] + b"\0"),
    ]
    place = PLACE_TAGS + [(0x1B, UNDEFINED, b"ASCII\0\0\0GPS"), (0x1C, UNDEFINED, b"ASCII\0\0\0" + MARKERS["GPS-AREA"])]
    return block(order, image, camera, place, gap, thumbnail)


def block(order, image, camera=None, place=None, gap=b"", thumbnail=None):
    """IFD0 at 8 with its pointers, then the Exif and GPS directories, then IFD1 and its thumbnail."""

    def laid(exif_at, gps_at, ifd1_at):
        entries = list(image)
        if camera is not None:
            entries.append((EXIF, LONG, (exif_at,)))
        if place is not None:
            entries.append((GPS, LONG, (gps_at,)))
        out = directory(order, 8, sorted(entries), ifd1_at, gap)
        exif = 8 + len(out)
        if camera is not None:
            out += directory(order, exif, sorted(camera), 0, gap)
        gps = 8 + len(out)
        if place is not None:
            out += directory(order, gps, sorted(place), 0, gap)
        ifd1 = 8 + len(out)
        if thumbnail:
            at = ifd1 + 2 + 12 * 3 + 4
            out += directory(order, ifd1, [(0x0103, SHORT, (6,)), (0x0201, LONG, (at,)), (0x0202, LONG, (len(thumbnail),))])
            out += thumbnail
        return out, exif, gps, ifd1 if thumbnail else 0

    _, *places = laid(0, 0, 0)
    out, *again = laid(*places)
    assert places == again
    return (b"II*\0" if order == "<" else b"MM\0*") + struct.pack(order + "I", 8) + out


# --- The block an edit keeps, from the tags themselves.


def expected(image, camera, place, width, height):
    """
    Big-endian: IFD0, the Exif directory, the GPS one, the tags in order, every value packed. A text in
    Exif 3's UTF-8 type (the one thing that makes the block an Exif 3 one) keeps it, unless it is all
    ASCII, which every reader reads as ASCII.
    """
    image = [(tag, kind, values) for tag, kind, values in image] + [(0x0112, SHORT, (1,))]
    version = b"0300" if any(kind == UTF8 for _, kind, _ in [*image, *camera, *place]) else b"0232"
    camera = list(camera) + [(0x9000, UNDEFINED, version), (0xA002, LONG, (width,)), (0xA003, LONG, (height,))]
    if all(tag == 0 for tag, _, _ in place):
        place = []
    return block(">", image, camera, place or None)


# --- Containers.


def segment(marker, body):
    return bytes([0xFF, marker]) + struct.pack(">H", len(body) + 2) + body


def harbour(width=192, height=128):
    image = Image.new("RGB", (width, height))
    pixels = image.load()
    for y in range(height):
        for x in range(width):
            pixels[x, y] = ((x * 5 + y * 3) % 256, (x * x // 7 + y * 5) % 256, (x * 3 + y * y // 5) % 256)
    return image


def xmp(marker):
    return (
        b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        b'<rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/"><xmp:Thumbnails>' + marker + b"</xmp:Thumbnails></rdf:Description>"
        b"</rdf:RDF></x:xmpmeta>"
    )


def camera_jpeg(exif, icc):
    """Everything a camera, a phone and an editor put beside the picture, each with its marker."""
    buffer = io.BytesIO()
    harbour().save(buffer, format="JPEG", quality=88, subsampling=2)
    plain = buffer.getvalue()
    assert plain[2:4] == b"\xff\xe0"
    after_jfif = 4 + struct.unpack(">H", plain[4:6])[0]
    # A JFIF header with a thumbnail of its own (8 x 3 pixels, 72 bytes).
    pixels = MARKERS["JFIF-THUMBNAIL"].ljust(72, b"\x55")
    jfif = segment(0xE0, b"JFIF\0\1\2\0\0\1\0\1" + bytes([8, 3]) + pixels)
    jfxx = segment(0xE0, b"JFXX\0\x10" + picture(MARKERS["JFXX-THUMBNAIL"]))
    thumb = picture(MARKERS["PHOTOSHOP-THUMBNAIL"])
    resource = struct.pack(">7I", 1, 16, 16, 48, 768, len(thumb), 24 << 16 | 1) + thumb
    photoshop = b"Photoshop 3.0\0" + b"8BIM" + struct.pack(">H", 1036) + b"\0\0" + struct.pack(">I", len(resource)) + resource + b"\0" * (len(resource) % 2)
    extension = b"http://ns.adobe.com/xmp/extension/\0" + b"0" * 32 + struct.pack(">II", len(MARKERS["XMP-EXTENSION"]), 0) + MARKERS["XMP-EXTENSION"]
    second = picture(MARKERS["MPF-SECOND-IMAGE"])
    mpf = b"MPF\0" + b"MM\0*" + struct.pack(">I", 8) + directory(">", 8, [(0xB000, UNDEFINED, b"0100"), (0xB001, LONG, (2,)), (0xB002, UNDEFINED, b"\0" * 32)])
    chunks = b"".join(
        segment(0xE2, b"ICC_PROFILE\0\1\1" + icc) if part == "icc" else part
        for part in [
            segment(0xE1, b"Exif\0\0" + exif),
            segment(0xE1, b"http://ns.adobe.com/xap/1.0/\0" + xmp(MARKERS["XMP-THUMBNAIL"])),
            segment(0xE1, extension),
            "icc",
            segment(0xE2, mpf),
            segment(0xED, photoshop),
            segment(0xFE, MARKERS["COMMENT"]),
        ]
    )
    return plain[:2] + jfif + jfxx + chunks + plain[after_jfif:] + second + MARKERS["AFTER-THE-END"]


def camera_png(exif):
    info = PngImagePlugin.PngInfo()
    info.add_text("Thumb::Image", MARKERS["PNG-TEXT"].decode())
    info.add_itxt("XML:com.adobe.xmp", xmp(MARKERS["XMP-THUMBNAIL"]).decode())
    buffer = io.BytesIO()
    harbour(48, 32).save(buffer, format="PNG", pnginfo=info, exif=exif)
    return buffer.getvalue()


def camera_webp(exif):
    buffer = io.BytesIO()
    harbour(48, 32).save(buffer, format="WEBP", quality=90, exif=b"Exif\0\0" + exif, xmp=xmp(MARKERS["XMP-THUMBNAIL"]))
    return buffer.getvalue()


def wrapped(tiff, png=False):
    """A block in the smallest file the readers take it from (the tests build the same)."""
    if png:
        return b"\x89PNG\r\n\x1a\n" + png_chunk(b"eXIf", tiff)
    return b"\xff\xd8" + segment(0xE1, b"Exif\0\0" + tiff) + b"\xff\xd9"


def png_chunk(kind, body):
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))


def riff(kind, body):
    return kind + struct.pack("<I", len(body)) + body + b"\0" * (len(body) % 2)


def added(data, exif):
    """An image with `exif` put in: after a JPEG's JFIF header, before a PNG's image data, last in a WebP."""
    if data[:2] == b"\xff\xd8":
        at = 2 + (2 + struct.unpack(">H", data[4:6])[0] if data[2:4] == b"\xff\xe0" else 0)
        return data[:at] + segment(0xE1, b"Exif\0\0" + exif) + data[at:]
    if data[:4] == b"\x89PNG":
        at = 8
        while data[at + 4 : at + 8] != b"IDAT":
            at += 12 + struct.unpack(">I", data[at : at + 4])[0]
        return data[:at] + png_chunk(b"eXIf", exif) + data[at:]
    chunks, at = [], 12
    while at + 8 <= len(data):
        size = struct.unpack("<I", data[at + 4 : at + 8])[0]
        chunks.append((data[at : at + 4], data[at + 8 : at + 8 + size]))
        at += 8 + size + size % 2
    with Image.open(io.BytesIO(data)) as image:
        width, height = image.size
        alpha = image.mode == "RGBA"
    icc = [body for kind, body in chunks if kind == b"ICCP"]
    flags = (0x20 if icc else 0) | (0x10 if alpha else 0) | 0x08
    head = bytes([flags, 0, 0, 0]) + struct.pack("<I", width - 1)[:3] + struct.pack("<I", height - 1)[:3]
    body = b"WEBP" + riff(b"VP8X", head) + b"".join(riff(b"ICCP", each) for each in icc)
    body += b"".join(riff(kind, each) for kind, each in chunks if kind in (b"ALPH", b"VP8 ", b"VP8L")) + riff(b"EXIF", exif)
    return b"RIFF" + struct.pack("<I", len(body)) + body


def malformed():
    """Each block that isn't a camera's, and what is kept of it: the rest, or nothing."""
    make = (0x010F, ASCII, text("HushCanaryCam"))
    date = (0x9003, ASCII, text("2026:11:30 16:20:05"))
    latitude = [(0x01, ASCII, text("N")), (0x02, RATIONAL, (51, 1, 30, 1, 26, 1))]
    size = (40, 30)
    accents = "Été\r\n\tà Nice".encode() + b"\0"

    def kept(image=(), camera=(), place=()):
        return expected(list(image), list(camera), list(place), *size)

    def pointer(tag, where, kind=LONG):
        """IFD0 with a make and a pointer to `where`, then an Exif directory at 64 with a date."""
        out = b"II*\0" + struct.pack("<I", 8) + directory("<", 8, [make, (tag, kind, (where,))])
        return out.ljust(64, b"\0") + directory("<", 64, [date])

    def entry(order, tag, kind, count, value):
        """IFD0 with a make and one entry written by hand: any type, count and value (or offset)."""
        head = struct.pack(order + "H", 2) + struct.pack(order + "HHI", 0x010F, ASCII, 4) + b"Cam\0"
        head += struct.pack(order + "HHII", tag, kind, count, value) + b"\0" * 4
        return (b"II*\0" if order == "<" else b"MM\0*") + struct.pack(order + "I", 8) + head + b"x" * 64

    cam = kept([(0x010F, ASCII, text("Cam"))])
    both = block("<", [make], [date], latitude)
    many = [(0x1000 + i, SHORT, (i,)) for i in range(511)]
    rows = [
        ("little-endian", both, kept([make], [date], latitude)),
        ("big-endian", block(">", [make], [date], latitude), kept([make], [date], latitude)),
        ("a truncated header", both[:7], None),
        ("not a TIFF", b"II+\0" + both[4:], None),
        ("no directory", b"MM\0*\0\0\0\x08", None),
        ("the first directory inside the header", b"MM\0*\0\0\0\x04" + both[8:], None),
        ("the first directory past the end", b"MM\0*\xff\xff\xff\xf0" + both[8:], None),
        ("a directory cut short", both[:30], None),
        ("512 entries", block("<", [make] + many), kept([make])),
        ("513 entries", block("<", [make, (0x2000, SHORT, (1,))] + many), None),
        ("65,535 entries", b"II*\0\x08\0\0\0\xff\xff" + b"\0" * 400, None),
        ("Exif points at IFD0: a cycle", pointer(EXIF, 8), None),
        ("GPS points at IFD0: a cycle", pointer(GPS, 8), None),
        ("Exif points into IFD0's entries", pointer(EXIF, 20), None),
        ("Exif and GPS are one directory", block("<", [make, (EXIF, LONG, (200,)), (GPS, LONG, (200,))]).ljust(200, b"\0") + directory("<", 200, [date]), None),
        ("Exif past the end", pointer(EXIF, 0xFFFFFFF0), None),
        ("Exif cut short", pointer(EXIF, 64)[:70], None),
        ("Exif's pointer is a text", entry("<", EXIF, ASCII, 4, 64), None),
        ("two Exif pointers in one", entry("<", EXIF, LONG, 2, 8), None),
        ("a pointer of 0 is none", entry("<", GPS, LONG, 1, 0), cam),
        ("a text past the end", entry("<", 0x0110, ASCII, 200, 60), cam),
        ("a text of 4 billion bytes", entry("<", 0x0110, ASCII, 0xFFFFFFFF, 8), cam),
        ("a text at the block's last offsets", entry(">", 0x0110, ASCII, 32, 0xFFFFFFF8), cam),
        ("a text of nothing", entry("<", 0x0110, ASCII, 0, 0), cam),
        ("a text as numbers", entry("<", 0x0110, SHORT, 1, 65), cam),
        ("a resolution as a text", entry("<", 0x011A, ASCII, 4, 0x41414141), cam),
        ("two resolutions", entry("<", 0x011A, RATIONAL, 2, 46), cam),
        ("a resolution past the end", entry("<", 0x011A, RATIONAL, 1, 100), cam),
        ("a unit as LONG", entry(">", 0x0128, LONG, 1, 2), kept([(0x010F, ASCII, text("Cam")), (0x0128, LONG, (2,))])),
        # A JPEG's first NUL is its fifth byte: nothing of the picture comes along.
        ("a picture as a text", block("<", [make, (0x010E, ASCII, picture(b"x"))]), kept([(0x010E, ASCII, b"\xff\xd8\xff\xe0\0"), make])),
        ("a text with control characters", block("<", [make, (0x010E, ASCII, b"a\x01b\0")]), kept([make])),
        (
            "bytes after a text's end",
            block("<", [(0x010E, ASCII, b"Boats\0" + MARKERS["AFTER-A-TEXT"] + b"\0")]),
            kept([(0x010E, ASCII, text("Boats"))]),
        ),
        (
            "a copyright's third part",
            block("<", [(0x8298, ASCII, b"One\0Two\0" + MARKERS["AFTER-A-TEXT"] + b"\0")]),
            kept([(0x8298, ASCII, b"One\0Two\0")]),
        ),
        ("a copyright without an editor", block("<", [(0x8298, ASCII, b"One\0\0\0\0\0")]), kept([(0x8298, ASCII, b"One\0")])),
        ("a text without its NUL", block("<", [(0x010F, ASCII, b"HushCanaryCam")]), kept([make])),
        # Exif 3's UTF-8 keeps its type, and the version that has it; a text typed ASCII keeps its bytes and
        # its type whatever they are, so whoever could read it still can.
        ("lines and accents", block(">", [(0x010E, UTF8, accents)]), kept([(0x010E, UTF8, accents)])),
        ("UTF-8 in an ASCII field", block("<", [(0x010E, ASCII, accents)]), kept([(0x010E, ASCII, accents)])),
        ("an Exif 3 field that is all ASCII", block("<", [(0x013B, UTF8, text("Jamie"))]), kept([(0x013B, ASCII, text("Jamie"))])),
        (
            "a lens in Exif 3's UTF-8 among ASCII",
            block("<", [make], [date, (0xA434, UTF8, "Objectif 50 mm ƒ/1.8".encode() + b"\0")], latitude),
            kept([make], [date, (0xA434, UTF8, "Objectif 50 mm ƒ/1.8".encode() + b"\0")], latitude),
        ),
        ("a name in Japanese", block(">", [(0x013B, UTF8, "高橋 葵".encode() + b"\0")]), kept([(0x013B, UTF8, "高橋 葵".encode() + b"\0")])),
        ("a description as long as it may be", block("<", [(0x010E, ASCII, b"d" * 2047 + b"\0")]), kept([(0x010E, ASCII, b"d" * 2047 + b"\0")])),
        ("a description one longer", block("<", [make, (0x010E, ASCII, b"d" * 2048 + b"\0")]), kept([make])),
        ("a date twice", block("<", [], [date, (0x9003, ASCII, text("2027:01:01 00:00:00"))]), kept([], [date])),
        ("a place without its directory's version", block("<", [], None, latitude), kept([], [], latitude)),
        ("a GPS directory with only its version", block("<", [make], None, [(0, BYTE, (2, 3, 0, 0))]), kept([make])),
        ("a GPS directory with nothing in it", block("<", [make], None, []), kept([make])),
        ("a latitude of two numbers", block("<", [make], None, [(0x02, RATIONAL, (51, 1, 30, 1))]), kept([make])),
        ("nothing on the list", block("<", [(0x0112, SHORT, (6,))], [(0x927C, UNDEFINED, MARKERS["MAKERNOTE-PREVIEW"])]), None),
        ("a list of the wrong types", block("<", [make], [(0x8827, ASCII, text("64")), (0x9209, SRATIONAL, (1, 1))]), kept([make])),
    ]
    # What a person reads is what they read before: no accent lost to a type its bytes aren't in.
    said = [(texts(tiff), texts(want)) for name, tiff, want in rows if want and ("UTF-8" in name or "Japanese" in name or "accents" in name)]
    assert len(said) == 4 and all(before == after for before, after in said)
    assert said[0][1][0x010E] == "Été\r\n\tà Nice"
    out = [{"name": name, "tiff": tiff.hex(), "exif": want.hex() if want else None} for name, tiff, want in rows]
    # Past a JPEG's segment, where a PNG's may be: up to 1 MiB.
    for name, length, want in [("1 MiB", 1024 * 1024, kept([make])), ("a byte past 1 MiB", 1024 * 1024 + 1, None)]:
        tiff = block("<", [make])
        out.append({"name": name, "tiff": tiff.hex(), "repeat": length - len(tiff), "png": True, "exif": want.hex() if want else None})
    return out


def heic_tags(name):
    """The tags a HEIC made by macOS's sips carries, of the ones this script writes."""
    with open(os.path.join(HERE, name), "rb") as file:
        data = file.read()
    starts = [at for at in range(len(data)) if data[at : at + 10] in (b"Exif\0\0MM\0*", b"Exif\0\0II*\0")]
    assert len(starts) == 1, name
    tiff = data[starts[0] + 6 :]
    order = ">" if tiff[:2] == b"MM" else "<"

    def read(at, wanted):
        found, pointers = [], {}
        for i in range(struct.unpack_from(order + "H", tiff, at)[0]):
            tag, kind, count = struct.unpack_from(order + "HHI", tiff, at + 2 + 12 * i)
            where = at + 2 + 12 * i + 8
            if tag in (EXIF, GPS):
                pointers[tag] = struct.unpack_from(order + "I", tiff, where)[0]
            if tag not in [each[0] for each in wanted]:
                continue
            size = WIDTHS[kind] * count
            where = where if size <= 4 else struct.unpack_from(order + "I", tiff, where)[0]
            raw = tiff[where : where + size]
            code = {SHORT: "H", LONG: "I", RATIONAL: "I", SRATIONAL: "i"}.get(kind)
            found.append((tag, kind, struct.unpack(order + code * (size // struct.calcsize(code)), raw) if code else raw))
        return found, pointers

    image, pointers = read(struct.unpack_from(order + "I", tiff, 4)[0], IMAGE_TAGS)
    assert (0x010F, ASCII, text("HushCanaryCam")) in image, name
    camera = read(pointers[EXIF], CAMERA_TAGS)[0] if EXIF in pointers else []
    place = read(pointers[GPS], PLACE_TAGS)[0]
    assert place, name
    return image, camera, place


def texts(tiff):
    """Every text of a block as a reader of its type decodes it: UTF-8 in Exif 3's type, else as Pillow does."""
    order = "<" if tiff[:2] == b"II" else ">"
    found = {}

    def walk(at):
        for i in range(struct.unpack_from(order + "H", tiff, at)[0]):
            tag, kind, count = struct.unpack_from(order + "HHI", tiff, at + 2 + 12 * i)
            where = at + 2 + 12 * i + 8
            if tag in (EXIF, GPS):
                walk(struct.unpack_from(order + "I", tiff, where)[0])
            elif kind in (ASCII, UTF8):
                where = where if count <= 4 else struct.unpack_from(order + "I", tiff, where)[0]
                found[tag] = tiff[where : where + count].rstrip(b"\0").decode("utf-8" if kind == UTF8 else "latin-1")

    walk(struct.unpack_from(order + "I", tiff, 4)[0])
    return found


def read_back(exif, width, height):
    """Pillow's reading of an expected block: the tags this script wrote, the orientation and size."""
    data = Image.Exif()
    data.load(b"Exif\0\0" + exif)
    camera, place = data.get_ifd(EXIF), data.get_ifd(GPS)
    assert data[0x0112] == 1 and data[0x010F] == "HushCanaryCam" and data[0x8298].startswith("Jamie Doe")
    assert (camera[0xA002], camera[0xA003]) == (width, height)
    assert camera[0x9003] == "2026:11:30 16:20:05" and float(camera[0x9204]) == -1 / 3
    assert 0x927C not in camera and 0x9286 not in camera
    assert tuple(map(float, place[2])) == (51.0, 30.0, 26.5) and place[1] == "N"


def own_profile(icc):
    """`icc` with its red primary moved a little: one no platform knows by name, so none is written from a name."""
    own = bytearray(icc)
    for at in range(132, 132 + 12 * struct.unpack(">I", icc[128:132])[0], 12):
        if own[at : at + 4] == b"rXYZ":
            own[struct.unpack(">I", icc[at + 4 : at + 8])[0] + 10] ^= 0x05
    own[84:100] = bytes(16)
    assert len(own) == struct.unpack(">I", own[:4])[0] and bytes(own) != icc
    return bytes(own)


def profiles(icc):
    """
    A profile with a marker after it: "after" declares its own length, "longer" one past everything there is and "cut" one
    through its last tag, so those are no profile. A writer that copies a file's profile whole carries the marker on.
    """
    own = own_profile(icc)
    lengths = {"after": len(own), "longer": len(own) + len(AFTER_PROFILE) + 1, "cut": len(own) - 16}
    for name, length in lengths.items():
        profile = struct.pack(">I", length) + own[4:] + AFTER_PROFILE
        for kind in ("jpg", "png", "webp"):
            at = os.path.join(OUT, f"profile-{name}.{kind}")
            harbour(96, 64).save(at, icc_profile=profile, quality=90, **({"subsampling": 0} if kind == "jpg" else {}))
            with Image.open(at) as image:
                assert image.info["icc_profile"] == profile, at
    with open(os.path.join(OUT, "profile.icc"), "wb") as file:
        file.write(own)


def main():
    os.makedirs(OUT, exist_ok=True)
    with Image.open(os.path.join(HERE, "photo.jpg")) as file:
        icc = file.info["icc_profile"]
    files = {
        "camera.jpg": camera_jpeg(camera_block("<"), icc),
        "camera-turned.jpg": camera_jpeg(camera_block(">", orientation=6), icc),
        "camera.png": camera_png(camera_block("<", size=(48, 32))),
        "camera.webp": camera_webp(camera_block(">", size=(48, 32))),
    }
    for name, data in files.items():
        # Each marker meant to be there is, so a test that finds none in a result says something.
        assert MARKERS["IFD1-THUMBNAIL"] in data and MARKERS["MAKERNOTE-PREVIEW"] in data and MARKERS["XMP-THUMBNAIL"] in data, name
        with open(os.path.join(OUT, name), "wb") as file:
            file.write(data)
    every = files["camera.jpg"]
    for name in MARKERS:
        assert name in ("PNG-TEXT", "AFTER-A-TEXT") or MARKERS[name] in every, name

    wants = {}
    table = []
    for name, (width, height) in {"camera.jpg": (64, 48), "camera-turned.jpg": (128, 192), "camera.png": (48, 32), "camera.webp": (32, 48)}.items():
        want = expected(IMAGE_TAGS, CAMERA_TAGS, PLACE_TAGS, width, height)
        read_back(want, width, height)
        wants[name] = want
        table.append({"file": f"details/{name}", "width": width, "height": height, "exif": want.hex()})
    for name in ("photo.heic", "../convert/quadrants.heic"):
        table.append({"file": name, "width": 30, "height": 40, "exif": expected(*heic_tags(name), 30, 40).hex()})
    for name in ("grid.png", "grey.jpg", "location/plain.webp"):
        table.append({"file": name, "width": 10, "height": 10, "exif": None})

    # What an encoder makes of a photo with a profile and transparency: an extended WebP already.
    buffer = io.BytesIO()
    clear = harbour(48, 32).convert("RGBA")
    clear.paste((0, 0, 0, 0), (4, 4, 20, 20))
    clear.save(buffer, format="WEBP", quality=90, icc_profile=icc)
    with open(os.path.join(OUT, "profile-alpha.webp"), "wb") as file:
        file.write(buffer.getvalue())
    profiles(icc)
    puts = []
    for name in ("grey.jpg", "grid.png", "clear.png", "photo.webp", "location/plain.webp", "../photo-lossless.webp", "details/profile-alpha.webp"):
        with open(os.path.join(HERE, name), "rb") as file:
            data = file.read()
        made = added(data, wants["camera.jpg"])
        with Image.open(io.BytesIO(made)) as image:
            image.load()
            assert image.getexif()[0x010F] == "HushCanaryCam", name
            assert (image.info.get("icc_profile") == icc) == ("profile" in name), name
        puts.append({"file": name, "exif": wants["camera.jpg"].hex(), "sha256": hashlib.sha256(made).hexdigest()})

    out = {"markers": {name: marker.decode() for name, marker in MARKERS.items()}, "files": table, "blocks": malformed(), "added": puts}
    with open(os.path.join(OUT, "details.json"), "w") as file:
        json.dump(out, file, indent=1, ensure_ascii=False)
        file.write("\n")


if __name__ == "__main__":
    main()
