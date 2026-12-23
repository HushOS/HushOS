"""
Photo details in Info (docs/editing-design.md, "As built: photo details in Info"), and info.json, the
table the core (crates/hushos-core/src/tools/photo_info.rs) and the web
(apps/web/src/lib/images/photo-info.ts) are both held to.

    python3 -I e2e/fixtures/images/info/make_info.py

What each photo says is written here by hand from the tags put into it (the block writer is
make_details.py's), never read back through a client. info.json:

- `files`: an image and what Info says of it. What it says nothing of is left out.
- `blocks`: a TIFF structure (hex) as a small JPEG's EXIF, and what is said.
- `walks`: a small file (hex) made of parts that are known to name no place, or with one that may, and what is
  said: nothing of a place only where every part is known and they reach the end of the file.
- `plans`: a large file, as its `size` and the few `pieces` of it that aren't zeros ([where, hex]), what
  is said of it, and the `reads` ([where, how much]) that takes: the whole of a photo only where nothing less can
  tell that it names no place. No `reads` for a file made to cost more than any photo, let go of at 32 MiB.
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

    # A place that isn't where it was taken: where it was going, or an area's name.
    unread = {"place": "unread"}
    to = lambda north, east: [(tag + 0x12, kind, value) for tag, kind, value in place(north, east, b"N\0", b"W\0")]
    clock = (0x07, RATIONAL, (15, 1, 20, 1, 5, 1))
    south = {"latitudeE6": -51507361, "longitudeE6": -127500}
    row("only where it was going", gps=to(*here), said={"destination": LONDON})
    row("where it was taken, and going", gps=place(*here, b"S\0", b"W\0") + to(*here), said={"place": south, "destination": LONDON})
    row("a destination that can't be read", gps=to((51, 0, 30, 1, 26, 1), here[1]), said=unread)
    row("a destination's latitude alone", gps=to(*here)[:2], said=unread)
    row("the way it was pointing", gps=[clock, (0x10, ASCII, b"T\0"), (0x11, RATIONAL, (90, 1)), (0x17, ASCII, b"T\0"), (0x18, RATIONAL, (90, 1))])
    row("how a place was found, and none", gps=[(0x1B, d.UNDEFINED, b"ASCII\0\0\0GPS")])
    row("an area's name alone", gps=[clock, (0x1C, d.UNDEFINED, b"ASCII\0\0\0Harbour")], said=unread)
    row("a tag the GPS directory doesn't have", gps=[clock, (0x20, ASCII, b"Harbour\0")], said=unread)

    # A place some other way than EXIF's own.
    row("a whole XMP packet in a tag", [(0x02BC, d.BYTE, tuple(b"<x:xmpmeta/>"))], said=unread)
    row("a whole IPTC block in a tag", [(0x83BB, d.UNDEFINED, b"\x1c\2\x5a\0\4Nice")], said=unread)
    row("a camera maker's own note", camera=[(0x927C, d.UNDEFINED, b"Apple iOS\0\0\1MM")])
    # Where a maker's note names a place: by a tag of its own, in a directory each keeps elsewhere.
    noted = lambda order, tag: struct.pack(order + "HHHIIHHI4s", 2, 1, 7, 4, 0x30303130, tag, 7, 72, b"Nice") + bytes(4)
    camera = lambda order, tag: struct.pack(order + "HHHI4sHHI4s", 2, 1, 7, 4, b"0100", tag, 7, 72, b"Nice") + bytes(4)
    nikon = lambda order, tag: b"Nikon\0\2\x11\0\0" + {"<": b"II*\0", ">": b"MM\0*"}[order] + struct.pack(order + "I", 10) + b"\0\0" + noted(order, tag)
    for name, note, said in (
        ("a Panasonic's, with a city", b"Panasonic\0\0\0" + noted("<", 0x6D), unread),
        ("a Panasonic's, without a place", b"Panasonic\0\0\0" + noted("<", 0x6E), {}),
        ("a Panasonic's, cut", b"Panasonic\0\0\0" + noted("<", 0x6E)[:20], unread),
        ("a Leica's made as one, with a landmark", b"LEICA\0\0\0" + noted("<", 0x6F), unread),
        ("a Leica's made as one, without a place", b"LEICA\0\0\0" + noted("<", 0x70), {}),
        ("a later Leica's, with a country", b"LEICA CAMERA AG\0\0\0" + noted("<", 0x69), unread),
        ("a later Leica's, without a place", b"LEICA CAMERA AG\0\0\0" + noted("<", 0x6A), {}),
        ("a Nikon's in the other order, with the place nearest to it", nikon(">", 0x39), unread),
        ("a Nikon's, without a place", nikon("<", 0x3A), {}),
        ("a Nikon's that isn't one", b"Nikon\0\2\x11\0\0here", unread),
        ("a Samsung camera's, with a place", camera("<", 0x31), unread),
        ("a Samsung camera's in the other order, with a place", camera(">", 0x30), unread),
        ("a Samsung camera's, without one", camera("<", 0x35), {}),
        ("another maker's, whose tags are its own", noted("<", 0x6D), {}),
    ):
        row(name, camera=[(0x927C, d.UNDEFINED, note)], said=said, order=">" if "other order" in name and "Samsung" in name else "<")
    upright = [(0x0112, SHORT, (1,))]
    for name, entry, said in (
        ("a thumbnail's directory", (0x0103, SHORT, (6,)), {}),
        ("a place in the thumbnail's directory", (0x8825, LONG, (8,)), unread),
    ):
        tiff = d.directory("<", 8, upright, next_ifd=26) + d.directory("<", 26, [entry])
        rows.append({"name": name, "tiff": (b"II*\0" + struct.pack("<I", 8) + tiff).hex(), "info": said})
    small = b"\xff\xd8" + FRAME + SCAN + b"\x12\xff\xd9"
    holding = lambda tiff: b"\xff\xd8" + segment(0xE1, b"Exif\0\0" + tiff) + small[2:]
    placed = holding(d.block("<", [], None, place(*here)))

    def with_thumbnail(picture, longer=0):
        at = 26 + 2 + 12 * 3 + 4
        second = [(0x0103, SHORT, (6,)), (0x0201, LONG, (at,)), (0x0202, LONG, (len(picture) + longer,))]
        return b"II*\0" + struct.pack("<I", 8) + d.directory("<", 8, upright, next_ifd=26) + d.directory("<", 26, second) + picture

    for name, picture, longer, said in (
        ("a thumbnail", small, 0, {}), ("a thumbnail with a place of its own", placed, 0, unread),
        ("a thumbnail with a destination of its own", holding(d.block("<", [], None, to(*here))), 0, unread),
        ("a thumbnail in a thumbnail", holding(with_thumbnail(small)), 0, unread),
        ("Photoshop's thumbnail in a thumbnail", b"\xff\xd8" + segment(0xED, b"Photoshop 3.0\0" + resource_thumbnail(small)) + small[2:], 0, unread), ("a thumbnail cut off", small[:-2], 0, unread),
        ("a thumbnail past the block", small, 1, unread), ("something after a thumbnail", small + b"more", 0, unread), ("zeros after one", small + bytes(3), 0, {}),
    ):
        rows.append({"name": name, "tiff": with_thumbnail(picture, longer).hex(), "info": said})
    row("pictures in directories of their own", [(0x014A, LONG, (8,))], said=unread)

    # The datum coordinates are in: a map's, or another, where the same numbers are another place.
    for name, datum, off in (
        ("WGS-84", b"WGS-84\0", False), ("WGS84 in another spelling", b"wgs 1984 \0", False), ("WGS 84 in full", b"World Geodetic System 1984\0", False),
        ("no datum's name", b"\0\0", False), ("spaces for a datum", b"      \0", False), ("Tokyo's datum", b"TOKYO\0", True), ("JGD2000", b"JGD2000\0", True),
        ("NAD27", b"NAD27\0", True), ("a datum that isn't text", None, True),
    ):
        entry = (0x12, ASCII, datum) if datum else (0x12, SHORT, (84,))
        row(f"coordinates in {name}", gps=place(*here, b"N\0", b"W\0") + [entry], said={"place": LONDON} | ({"offMap": True} if off else {}))
    cut = b"II*\0" + struct.pack("<I", 8) + d.directory("<", 8, upright, next_ifd=9999)
    rows.append({"name": "a link past the block", "tiff": cut.hex(), "info": unread})
    rows.append({"name": "a directory past the block", "tiff": (b"II*\0" + struct.pack("<I", 9999)).hex(), "info": unread})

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

RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#"
DC = "http://purl.org/dc/elements/1.1/"


def xmp(said="", **spaces):
    """A packet that says `said`, its properties in `spaces`."""
    spaces = "".join(f' xmlns:{name}="{address}"' for name, address in {"rdf": RDF, **spaces}.items())
    return f'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF{spaces}><rdf:Description{said}/></rdf:RDF></x:xmpmeta>'.encode()


# Every property an XMP packet may hold and still name no place, by its namespace: the two readers' own lists.
NAMES = {
    RDF: "RDF Description Bag Seq Alt li about parseType resource value type ID nodeID",
    "adobe:ns:meta/": "xmpmeta xmptk",
    "http://www.w3.org/XML/1998/namespace": "lang",
    DC: "format creator rights title description",
    "http://ns.adobe.com/xap/1.0/": "CreateDate ModifyDate MetadataDate CreatorTool Rating Label",
    "http://ns.adobe.com/xap/1.0/rights/": "Marked WebStatement UsageTerms Owner",
    "http://ns.adobe.com/xap/1.0/mm/": "DocumentID InstanceID OriginalDocumentID PreservedFileName DerivedFrom History",
    "http://ns.adobe.com/xap/1.0/sType/ResourceRef#": "instanceID documentID originalDocumentID",
    "http://ns.adobe.com/xap/1.0/sType/ResourceEvent#": "action instanceID when softwareAgent changed parameters",
    "http://ns.adobe.com/xap/1.0/sType/Dimensions#": "w h unit",
    "http://ns.adobe.com/xmp/sType/Area#": "x y w h d unit",
    "http://ns.adobe.com/xmp/note/": "HasExtendedXMP",
    "http://ns.adobe.com/photoshop/1.0/": "DateCreated ColorMode ICCProfile LegacyIPTCDigest SidecarForExtension DocumentAncestors "
    "Credit Source AuthorsPosition CaptionWriter Headline Instructions",
    "http://ns.adobe.com/tiff/1.0/": "Make Model Orientation XResolution YResolution ResolutionUnit ImageWidth ImageLength BitsPerSample "
    "Compression PhotometricInterpretation SamplesPerPixel PlanarConfiguration YCbCrSubSampling YCbCrPositioning Software DateTime Artist "
    "Copyright ImageDescription NativeDigest",
    "http://ns.adobe.com/exif/1.0/": "ExifVersion FlashpixVersion ColorSpace ComponentsConfiguration CompressedBitsPerPixel PixelXDimension "
    "PixelYDimension UserComment DateTimeOriginal DateTimeDigitized ExposureTime FNumber ExposureProgram ISOSpeedRatings ShutterSpeedValue "
    "ApertureValue BrightnessValue ExposureBiasValue MaxApertureValue SubjectDistance MeteringMode LightSource Flash Fired Return Mode "
    "Function RedEyeMode FocalLength FocalPlaneXResolution FocalPlaneYResolution FocalPlaneResolutionUnit ExposureIndex SensingMethod "
    "FileSource SceneType CustomRendered ExposureMode WhiteBalance DigitalZoomRatio FocalLengthIn35mmFilm SceneCaptureType GainControl "
    "Contrast Saturation Sharpness SubjectDistanceRange ImageUniqueID NativeDigest",
    "http://cipa.jp/exif/1.0/": "PhotographicSensitivity SensitivityType StandardOutputSensitivity RecommendedExposureIndex CameraOwnerName "
    "BodySerialNumber LensSpecification LensMake LensModel LensSerialNumber OffsetTime OffsetTimeOriginal OffsetTimeDigitized",
    "http://ns.adobe.com/exif/1.0/aux/": "SerialNumber LensInfo Lens LensID LensSerialNumber ImageNumber ApproximateFocusDistance "
    "FlashCompensation Firmware OwnerName DistortionCorrectionAlreadyApplied LateralChromaticAberrationCorrectionAlreadyApplied "
    "VignetteCorrectionAlreadyApplied",
    "http://ns.adobe.com/hdr-gain-map/1.0/": "Version BaseRenditionIsHDR GainMapMin GainMapMax Gamma OffsetSDR OffsetHDR HDRCapacityMin HDRCapacityMax",
    "http://iptc.org/std/Iptc4xmpExt/2008-02-29/": "DigitalSourceType DigitalSourceFileType",
    # Google's camera: what it keeps for itself (as a maker's note) and what follows the picture.
    "http://ns.google.com/photos/1.0/camera/": "MotionPhoto MotionPhotoVersion MotionPhotoPresentationTimestampUs MicroVideo MicroVideoVersion "
    "MicroVideoOffset MicroVideoPresentationTimestampUs SpecialTypeID hdrp_makernote HdrPlusMakernote shot_log_data",
    "http://ns.google.com/photos/1.0/container/": "Directory Item",
    "http://ns.google.com/photos/1.0/container/item/": "Mime Semantic Length Padding Label",
    "http://ns.apple.com/HDRGainMap/1.0/": "HDRGainMapVersion HDRGainMapHeadroom",
    "http://ns.apple.com/pixeldatainfo/1.0/": "AuxiliaryImageType NativeFormat StoredFormat",
    "http://ns.apple.com/faceinfo/1.0/": "AngleInfoRoll AngleInfoYaw ConfidenceLevel FaceID Timestamp",
    "http://www.metadataworkinggroup.com/schemas/regions/": "Regions RegionList AppliedToDimensions Area Type Name FocusUsage Extensions",
}
# The develop settings Lightroom and Photoshop write with an export.
COLOURS = "Red Orange Yellow Green Aqua Blue Purple Magenta".split()
NAMES["http://ns.adobe.com/camera-raw-settings/1.0/"] = " ".join(
    "Version ProcessVersion WhiteBalance Temperature Tint Exposure2012 Contrast2012 Highlights2012 Shadows2012 Whites2012 Blacks2012 Texture "
    "Clarity2012 Dehaze Vibrance Saturation IncrementalTemperature IncrementalTint ParametricShadows ParametricDarks ParametricLights "
    "ParametricHighlights ParametricShadowSplit ParametricMidtoneSplit ParametricHighlightSplit Sharpness SharpenRadius SharpenDetail "
    "SharpenEdgeMasking LuminanceSmoothing LuminanceNoiseReductionDetail LuminanceNoiseReductionContrast ColorNoiseReduction "
    "ColorNoiseReductionDetail ColorNoiseReductionSmoothness SplitToningShadowHue SplitToningShadowSaturation SplitToningHighlightHue "
    "SplitToningHighlightSaturation SplitToningBalance ColorGradeMidtoneHue ColorGradeMidtoneSat ColorGradeShadowLum ColorGradeMidtoneLum "
    "ColorGradeHighlightLum ColorGradeBlending ColorGradeGlobalHue ColorGradeGlobalSat ColorGradeGlobalLum AutoLateralCA LensProfileEnable "
    "LensProfileSetup LensProfileName LensProfileFilename LensProfileDigest LensProfileDistortionScale LensProfileVignettingScale "
    "LensManualDistortionAmount VignetteAmount VignetteMidpoint DefringePurpleAmount DefringePurpleHueLo DefringePurpleHueHi DefringeGreenAmount "
    "DefringeGreenHueLo DefringeGreenHueHi PerspectiveUpright PerspectiveVertical PerspectiveHorizontal PerspectiveRotate PerspectiveAspect "
    "PerspectiveScale PerspectiveX PerspectiveY GrainAmount GrainSize GrainFrequency PostCropVignetteAmount PostCropVignetteMidpoint "
    "PostCropVignetteFeather PostCropVignetteRoundness PostCropVignetteStyle PostCropVignetteHighlightContrast ShadowTint RedHue RedSaturation "
    "GreenHue GreenSaturation BlueHue BlueSaturation OverrideLookVignette ToneCurveName2012 ToneCurvePV2012 ToneCurvePV2012Red "
    "ToneCurvePV2012Green ToneCurvePV2012Blue CameraProfile CameraProfileDigest HasSettings CropTop CropLeft CropBottom CropRight CropAngle "
    "CropConstrainToWarp HasCrop AlreadyApplied RawFileName Look Name Amount UUID SupportsAmount SupportsMonochrome SupportsOutputReferred "
    "Copyright Group Parameters ConvertToGrayscale LookTable HDREditMode CurveRefineSaturation".split()
    + [kind + colour for kind in ("HueAdjustment", "SaturationAdjustment", "LuminanceAdjustment") for colour in COLOURS]
)


def tags(**spaces):
    return "".join(f' xmlns:{name}="{address}"' for name, address in spaces.items())


def packet_of(toolkit, spaces, body, about=' rdf:about=""'):
    return (
        '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>\n'
        f'<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="{toolkit}">\n <rdf:RDF xmlns:rdf="{RDF}">\n'
        f"  <rdf:Description{about}{tags(**spaces)}{body}\n </rdf:RDF>\n</x:xmpmeta>\n" + " " * 40 + '\n<?xpacket end="w"?>'
    ).encode()


AD, GOOGLE = "http://ns.adobe.com/", "http://ns.google.com/photos/1.0/"
CONTAINER = {"Container": GOOGLE + "container/", "Item": GOOGLE + "container/item/", "hdrgm": AD + "hdr-gain-map/1.0/"}
ITEMS = (
    "\n <Container:Directory><rdf:Seq>"
    '<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="Primary" Item:Mime="image/jpeg"/></rdf:li>'
    '<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="GainMap" Item:Mime="image/jpeg" Item:Length="40960"/></rdf:li>'
    "</rdf:Seq></Container:Directory></rdf:Description>"
)
GAIN = (
    ' hdrgm:Version="1.0" hdrgm:GainMapMin="0.0" hdrgm:GainMapMax="3.5" hdrgm:Gamma="1.0" hdrgm:OffsetSDR="0.015625" '
    'hdrgm:OffsetHDR="0.015625" hdrgm:HDRCapacityMin="0.0" hdrgm:HDRCapacityMax="3.5" hdrgm:BaseRenditionIsHDR="False"/>'
)
DATES = ' xmp:CreateDate="2026-11-30T16:20:05.120" xmp:ModifyDate="2026-11-30T18:02:11+01:00" xmp:MetadataDate="2026-11-30T18:02:11+01:00"'
# The packets an ordinary photo carries, as each writes them (written here by hand from their layout, not copied from a file).
ORDINARY = {
    "an iPhone's": packet_of(
        "XMP Core 6.0.0", {"xmp": AD + "xap/1.0/", "photoshop": AD + "photoshop/1.0/"},
        ">\n<xmp:CreateDate>2026-11-30T16:20:05</xmp:CreateDate>\n<xmp:CreatorTool>26.1</xmp:CreatorTool>\n"
        "<xmp:ModifyDate>2026-11-30T16:20:05</xmp:ModifyDate>\n<photoshop:DateCreated>2026-11-30T16:20:05</photoshop:DateCreated></rdf:Description>",
    ),
    "an iPhone's gain map's": packet_of(
        "XMP Core 6.0.0", {"HDRGainMap": "http://ns.apple.com/HDRGainMap/1.0/", "apdi": "http://ns.apple.com/pixeldatainfo/1.0/"},
        "><HDRGainMap:HDRGainMapVersion>131072</HDRGainMap:HDRGainMapVersion><apdi:NativeFormat>1278226488</apdi:NativeFormat>"
        "<apdi:AuxiliaryImageType>urn:com:apple:photo:2020:aux:hdrgainmap</apdi:AuxiliaryImageType></rdf:Description>",
    ),
    "a Pixel's": packet_of(
        "Adobe XMP Core 5.1.0-jc003", {"xmpNote": AD + "xmp/note/", "GCamera": GOOGLE + "camera/", **CONTAINER},
        ' xmpNote:HasExtendedXMP="0123456789ABCDEF0123456789ABCDEF" GCamera:hdrp_makernote="SERSUAQ=" GCamera:shot_log_data="SA==" hdrgm:Version="1.0">' + ITEMS,
    ),
    "a Pixel's gain map's": packet_of("Adobe XMP Core 5.1.0-jc003", {"hdrgm": AD + "hdr-gain-map/1.0/"}, GAIN),
    "a Samsung's": packet_of("Adobe XMP Core 5.1.0-jc003", {"xmp": AD + "xap/1.0/", **CONTAINER}, ' xmp:CreatorTool="S928BXXU3AXH7" hdrgm:Version="1.0">' + ITEMS),
    "Lightroom's": packet_of(
        "Adobe XMP Core 7.0-c000 1.000000, 0000/00/00-00:00:00        ",
        {
            "xmp": AD + "xap/1.0/", "aux": AD + "exif/1.0/aux/", "exifEX": "http://cipa.jp/exif/1.0/", "photoshop": AD + "photoshop/1.0/",
            "xmpMM": AD + "xap/1.0/mm/", "stEvt": AD + "xap/1.0/sType/ResourceEvent#", "stRef": AD + "xap/1.0/sType/ResourceRef#",
            "dc": DC, "crs": AD + "camera-raw-settings/1.0/", "xmpRights": AD + "xap/1.0/rights/",
        },
        DATES + ' xmp:CreatorTool="Adobe Lightroom Classic 14.0 (Macintosh)" xmp:Rating="4" aux:SerialNumber="1" aux:LensInfo="24/1 70/1 28/10 28/10" '
        'aux:Lens="RF24-70mm F2.8 L IS USM" aux:LensID="61182" aux:ImageNumber="0" aux:FlashCompensation="0/1" exifEX:LensModel="RF24-70mm F2.8 L IS USM" '
        'photoshop:DateCreated="2026-11-30T16:20:05.120" xmpMM:DocumentID="xmp.did:1" xmpMM:OriginalDocumentID="1" xmpMM:InstanceID="xmp.iid:1" '
        'dc:format="image/jpeg" crs:Version="17.0" crs:ProcessVersion="15.4" crs:WhiteBalance="As Shot" crs:Temperature="5350" crs:Exposure2012="+0.35" '
        'crs:HueAdjustmentRed="0" crs:HasSettings="True" crs:AlreadyApplied="True" crs:RawFileName="IMG_0001.CR3" xmpRights:Marked="True">'
        '\n<xmpMM:History><rdf:Seq><rdf:li stEvt:action="saved" stEvt:instanceID="xmp.iid:1" stEvt:when="2026-11-30T18:02:11+01:00" '
        'stEvt:softwareAgent="Adobe Lightroom Classic 14.0 (Macintosh)" stEvt:changed="/metadata"/></rdf:Seq></xmpMM:History>'
        '\n<xmpMM:DerivedFrom stRef:documentID="1" stRef:originalDocumentID="1"/>'
        "\n<dc:creator><rdf:Seq><rdf:li>Jamie Doe</rdf:li></rdf:Seq></dc:creator>"
        '\n<dc:rights><rdf:Alt><rdf:li xml:lang="x-default">Jamie Doe</rdf:li></rdf:Alt></dc:rights>'
        "\n<crs:ToneCurvePV2012><rdf:Seq><rdf:li>0, 0</rdf:li><rdf:li>255, 255</rdf:li></rdf:Seq></crs:ToneCurvePV2012></rdf:Description>",
    ),
    "Photoshop's": packet_of(
        "Adobe XMP Core 9.1-c002 79.f354efc, 2023/11/09-12:05:53        ",
        {
            "xmp": AD + "xap/1.0/", "dc": DC, "photoshop": AD + "photoshop/1.0/", "xmpMM": AD + "xap/1.0/mm/",
            "stEvt": AD + "xap/1.0/sType/ResourceEvent#", "stRef": AD + "xap/1.0/sType/ResourceRef#", "tiff": AD + "tiff/1.0/", "exif": AD + "exif/1.0/",
        },
        DATES + ' xmp:CreatorTool="Adobe Photoshop 26.0 (Macintosh)" dc:format="image/jpeg" photoshop:ColorMode="3" photoshop:ICCProfile="Display P3" '
        'photoshop:LegacyIPTCDigest="CDCFFA7DA8C7BE09057076AEAF05C34E" xmpMM:InstanceID="xmp.iid:2" xmpMM:DocumentID="adobe:docid:photoshop:1" '
        'xmpMM:OriginalDocumentID="xmp.did:1" tiff:Orientation="1" tiff:XResolution="720000/10000" tiff:ResolutionUnit="2" exif:ColorSpace="65535" '
        'exif:PixelXDimension="40" exif:PixelYDimension="30">'
        '\n<xmpMM:History><rdf:Seq><rdf:li stEvt:action="converted" stEvt:parameters="from image/png to image/jpeg"/>'
        '<rdf:li stEvt:action="saved" stEvt:instanceID="xmp.iid:2" stEvt:when="2026-11-30T18:02:11+01:00" stEvt:softwareAgent="Adobe Photoshop 26.0 (Macintosh)" stEvt:changed="/"/>'
        '</rdf:Seq></xmpMM:History>\n<xmpMM:DerivedFrom stRef:instanceID="xmp.iid:1" stRef:documentID="xmp.did:1" stRef:originalDocumentID="xmp.did:1"/>'
        "\n<photoshop:DocumentAncestors><rdf:Bag><rdf:li>0</rdf:li></rdf:Bag></photoshop:DocumentAncestors></rdf:Description>",
    ),
}


def every_name():
    """One packet with every property on the list."""
    spaces = {f"n{i}": address for i, address in enumerate(NAMES) if address not in (RDF, "adobe:ns:meta/", "http://www.w3.org/XML/1998/namespace")}
    said = [f"<n{i}:{name}/>" for i, (address, names) in enumerate(NAMES.items()) if f"n{i}" in spaces for name in names.split()]
    said += [f"<rdf:{name}/>" for name in NAMES[RDF].split()]
    return packet_of("x", spaces, ">" + "".join(said) + "</rdf:Description>")


XMP_PLAIN = xmp(' dc:format="image/jpeg"', dc=DC)
XMP_GPS = xmp(' exif:GPSLatitude="51,30.44N"', exif="http://ns.adobe.com/exif/1.0/")


def segment(marker, body):
    return bytes([0xFF, marker]) + struct.pack(">H", 2 + len(body)) + body


FRAME = segment(0xC0, struct.pack(">BHHB", 8, 30, 40, 1) + b"\1\x11\0")
SCAN = segment(0xDA, b"\1\1\0\0\x3f\0")
PNG_HEAD = b"\x89PNG\r\n\x1a\n" + d.png_chunk(b"IHDR", struct.pack(">IIBBBBB", 40, 30, 8, 2, 0, 0, 0))
IEND = d.png_chunk(b"IEND", b"")


def resource(number, body):
    """One of Photoshop's image resources."""
    return b"8BIM" + struct.pack(">HHI", number, 0, len(body)) + body + b"\0" * (len(body) & 1)


def resource_thumbnail(body, kind=1, number=0x040C):
    return resource(number, struct.pack(">IIIIIIHH", kind, 1, 1, 4, 4, len(body), 24, 1) + body)


def samsung(*blocks, gap=b"", first=0, longer=0):
    """What a Samsung phone writes after a picture: (kind, name, value) each, and the list of them."""
    bodies = [struct.pack("<HHI", 0, kind, len(name)) + name + value for kind, name, value in blocks]
    before = [sum(map(len, bodies[index:])) for index in range(len(bodies))]
    listed = b"SEFH" + struct.pack("<II", 107, len(blocks))
    listed += b"".join(struct.pack("<HHII", first, kind, off + longer, len(body)) for (kind, _, _), off, body in zip(blocks, before, bodies))
    return gap + b"".join(bodies) + listed + struct.pack("<I", len(listed)) + b"SEFT"


TAKEN = (0x0A01, b"Image_UTC_Data", b"1796048405123")
NETWORK = (0x0AA1, b"MCC_Data", b"234")


def riff(*chunks):
    body = b"WEBP" + b"".join(chunks)
    return b"RIFF" + struct.pack("<I", len(body)) + body


def part(kind, body, length=None):
    length = len(body) if length is None else length
    return kind + struct.pack("<I", length) + body + b"\0" * (len(body) & 1)


CANVAS = part(b"VP8X", b"\x08\0\0\0" + struct.pack("<I", 39)[:3] + struct.pack("<I", 29)[:3])


def heif(items=(), boxes=b"", properties=b"", own=2, listed=None, associated=(1, 2)):
    """
    One 40 by 30 image, shown on its side, and `items` from 2 on: (kind, what follows it, its parts), each
    part in the file in the order of its number, (number, bytes). Item `own` is said to describe the image.
    """
    ftyp = box(b"ftyp", b"heic\0\0\0\0mif1heic")
    infe = lambda item, kind, words: box(b"infe", struct.pack(">IHH", 2 << 24, item, 0) + kind + b"\0" + words)
    entries = infe(1, b"hvc1", b"") + b"".join(infe(i, kind, words) for i, (kind, words, _) in enumerate(items, 2))

    def laid(start):
        at, where = start, {}
        for number, item, index, body in sorted((n, i, p, b) for i, (_, _, parts) in enumerate(items) for p, (n, b) in enumerate(parts)):
            where[item, index] = (at, len(body))
            at += len(body)
        iloc = struct.pack(">HHH", 1, 0, 1) + struct.pack(">II", start, 0)
        for i, (_, _, parts) in enumerate(items):
            iloc += struct.pack(">HHH", i + 2, 0, len(parts)) + b"".join(struct.pack(">II", *where[i, p]) for p in range(len(parts)))
        return box(
            b"meta",
            bytes(4)
            + box(b"pitm", struct.pack(">IH", 0, 1))
            + box(b"iinf", struct.pack(">IH", 0, listed or 1 + len(items)) + entries)
            + box(b"iref", bytes(4) + box(b"cdsc", struct.pack(">HHH", own, 1, 1)))
            + box(
                b"iprp",
                box(b"ipco", box(b"ispe", struct.pack(">III", 0, 40, 30)) + box(b"irot", b"\1") + properties)
                + box(b"ipma", struct.pack(">IIHB", 0, 1, 1, len(associated)) + bytes(associated)),
            )
            + box(b"iloc", struct.pack(">IHH", 0, 0x4400, 1 + len(items)) + iloc),
        )

    start = len(ftyp) + len(laid(0)) + len(boxes) + 8
    media = b"".join(body for _, body in sorted((n, b) for _, _, parts in items for n, b in parts))
    return ftyp + laid(start) + boxes + box(b"mdat", media)


def box(kind, body):
    return struct.pack(">I", 8 + len(body)) + kind + body


def walks():
    rows = []
    shown, unread = {"width": 40, "height": 30}, {"width": 40, "height": 30, "place": "unread"}

    def row(name, data, said=shown):
        rows.append({"name": name, "file": data.hex(), "info": said})

    there = d.block("<", [], None, place((51, 1, 30, 1, 2650, 100), (0, 1, 7, 1, 3900, 100), east=b"W\0"))
    nowhere = d.block("<", [(0x010F, ASCII, b"Apple\0")])

    # JPEG.
    exif = lambda tiff: segment(0xE1, b"Exif\0\0" + tiff)
    packet = lambda body: segment(0xE1, b"http://ns.adobe.com/xap/1.0/\0" + body)
    pixels = b"\x12\xff\0\x34\xff\xd0\x56\xff\xff"
    jpeg = lambda *parts, frame=FRAME: b"\xff\xd8" + b"".join(parts) + frame + SCAN + pixels + b"\xff\xd9"
    photoshop = lambda *all: segment(0xED, b"Photoshop 3.0\0" + b"".join(all))
    iptc = lambda dataset, body: struct.pack(">BBBH", 0x1C, 2, dataset, len(body)) + body
    plain = [
        segment(0xE0, b"JFIF\0\1\1\0\0\1\0\1\0\0"), packet(XMP_PLAIN), segment(0xE2, b"ICC_PROFILE\0\1\1profile"), segment(0xE2, b"MPF\0MM"),
        segment(0xE2, b"urn:iso:std:iso:ts:21496:-1\0"), segment(0xEC, b"Ducky\0\1\0\4\0\0\0\x3c"), segment(0xEE, b"Adobe\0\x64\0\0\0\0\1"),
        photoshop(resource(0x03ED, b"\0\x48"), resource(0x0404, iptc(5, b"Title") + iptc(120, b"Caption") + b"\0")),
        segment(0xFE, b"Made with a camera"), segment(0xDB, bytes(65)), segment(0xC4, bytes(17)), segment(0xDD, b"\0\4"),
    ]
    row("a JPEG of parts that say nothing of a place", jpeg(*plain))
    row("a JPEG without any", jpeg())
    row("zeros after its end", jpeg() + bytes(99))
    row("a picture after it, with its own XMP", jpeg() + jpeg(packet(XMP_PLAIN)))
    row("a picture after it, with its own camera", jpeg() + jpeg(exif(nowhere)))
    row("a picture after it, with a place", jpeg() + jpeg(exif(there)), unread)
    row("a video after it", jpeg() + box(b"ftyp", b"mp42"), unread)
    row("a few bytes after it", jpeg() + b"\0\0SEFT", unread)
    # What a Samsung phone writes there: the network's country is a place.
    row("the time after it", jpeg() + samsung(TAKEN))
    row("the time after it, past zeros", jpeg() + samsung(TAKEN, gap=bytes(5)))
    row("the time after a second picture", jpeg() + jpeg() + samsung(TAKEN))
    row("the time and the network's country after it", jpeg() + samsung(TAKEN, NETWORK), unread)
    row("the network's country after it, emptied", jpeg() + samsung((0x0AA1, b"MCC_Data", bytes(3)), TAKEN))
    row("another app's words after it", jpeg() + samsung(TAKEN, (0x0BA1, b"PhotoEditor_Re_Edit_Data", b'{"path":"/Nice"}')), unread)
    row("something before the blocks after it", jpeg() + samsung(TAKEN, gap=b"\0Nice"), unread)
    row("a block after it that isn't where the list says", jpeg() + samsung(TAKEN, longer=-1), unread)
    row("a block after it of another kind than the list says", jpeg() + samsung(TAKEN, first=1), unread)
    row("a list after it that leaves something out", jpeg() + samsung(TAKEN) + b"Nice" + samsung(TAKEN), unread)
    row("a list after it of nothing", jpeg() + samsung(), unread)
    row("a list after it shorter than its own head", jpeg() + b"SEFH" + struct.pack("<II", 107, 8) + b"SEFT", unread)
    row("cut in its pixels", jpeg()[:-2], unread)
    row("cut before them", b"\xff\xd8" + FRAME, unread)
    for marker, body in ((0xE4, b"SEC\0"), (0xEB, b"JP\0\1\0\0\0\1jumb"), (0xE1, b"PIC\0"), (0xE2, b"FPXR\0"), (0xED, b"Photoshop 4.0\0"), (0xF0, b"")):
        row(f"a segment it doesn't know: {marker:X}, {body.split(bytes(1))[0].decode()}", jpeg(segment(marker, body)), unread)
    for kind, body, said in ((0x10, jpeg(), unread), (0x11, bytes(2 + 768 + 4), shown), (0x13, b"\1\1\0\0\0", shown)):
        row(f"a JFXX thumbnail of kind {kind:02X}", jpeg(segment(0xE0, b"JFXX\0" + bytes([kind]) + body)), said)
    row("Apple's gain curve", jpeg(segment(0xEA, b"AROT\0\0\0\0\0\1" + bytes(4))))
    row("another segment of its number", jpeg(segment(0xEA, b"AROT\0Nice")), unread)
    row("a second EXIF block with a place", jpeg(exif(nowhere), exif(there)), unread | {"camera": "Apple"})
    row("EXIF that isn't any", jpeg(segment(0xE1, b"Exif\0\0not a block")), unread)
    row("a segment past the end", b"\xff\xd8" + FRAME + b"\xff\xe1\xff\xff", unread)

    # XMP, the same in every kind of file.
    row("XMP with coordinates", jpeg(packet(XMP_GPS)), unread)
    row("XMP with a destination", jpeg(packet(xmp(' e:GPSDestLatitude="51,30.44N"', e="http://ns.adobe.com/exif/1.0/"))), unread)
    for name, body in ORDINARY.items():
        row(f"XMP as an ordinary photo has it, {name}", jpeg(packet(body)))
    row("XMP with every property that names no place", jpeg(packet(every_name())))
    row("a place in Dublin Core", jpeg(packet(xmp(' dc:coverage="Nice"', dc=DC))), unread)
    row("Dublin Core's keywords, which are often places", jpeg(packet(xmp(' dc:subject="Nice"', dc=DC))), unread)
    row("a place in Google's depth photos", jpeg(packet(xmp(' EarthPose:Latitude="51.5"', EarthPose="http://ns.google.com/photos/dd/1.0/earthpose/"))), unread)
    row("a property of another namespace it knows", jpeg(packet(xmp(' dc:CreateDate="2026"', dc=DC))), unread)
    row("a namespace below one it knows", jpeg(packet(xmp(' a:Make="x"', a="http://ns.adobe.com/tiff/1.0/here/"))), unread)
    row("a property whose namespace isn't declared", jpeg(packet(xmp(' dc:format="image/jpeg"'))), unread)
    inside = b'<rdf:Description xmlns:dc="http://example.com/"><dc:title xmlns:dc="' + DC.encode() + b'"/><dc:format/></rdf:Description>'
    row("a name declared anew inside its own", jpeg(packet(xmp().replace(b"<rdf:Description/>", inside))), unread)
    # An element without a prefix is in the namespace declared for it in its own element or the nearest around it; an attribute without one is in none.
    within = lambda body: xmp().replace(b"<rdf:Description/>", b"<rdf:Description>" + body + b"</rdf:Description>")
    dc = b' xmlns="' + DC.encode() + b'"'
    other = b' xmlns="http://example.com/"'
    for name, body, said in (
        ("elements in a namespace without a prefix", b"<format" + dc + b">image/jpeg</format><title" + dc + b"><rdf:Alt/></title>", shown),
        ("a namespace without a prefix, inside another", b"<title" + dc + b"><Alt xmlns='" + RDF.encode() + b"'><li/></Alt></title><format" + dc + b"/>", shown),
        ("an element under the one its namespace is declared in", b"<rdf:li" + dc + b"><rdf:li><format/></rdf:li></rdf:li>", shown),
        ("a place in a namespace without a prefix", b"<coverage" + dc + b">Nice</coverage>", unread),
        ("an attribute without a prefix", b"<rdf:li" + dc + b' format="image/jpeg"/>', unread),
        ("an attribute without a prefix, named as its element", b"<format" + dc + b' format="image/jpeg"/>', unread),
        ("an element after the one its namespace is declared in", b"<format" + dc + b"/><title/>", unread),
        ("an element after one closed with its namespace", b"<format" + dc + b"></format><title/>", unread),
        ("an element whose namespace another was declared over", b"<rdf:li" + dc + b"><rdf:li" + other + b"><title/></rdf:li></rdf:li>", unread),
        ("an element whose namespace was taken back", b"<rdf:li" + dc + b'><rdf:li xmlns=""><title/></rdf:li></rdf:li>', unread),
        ("more elements closed than opened", b"</rdf:li></rdf:li></rdf:li></rdf:li>", unread),
        ("an element never closed", b"<rdf:li>", unread),
        ("an attribute that runs over the elements after it", b"<rdf:li xmlns:q><dc:coverage>Nice</dc:coverage =''/>", unread),
        ("an attribute named in two words", b"<rdf:li xmlns:q r=''/>", unread),
    ):
        row(f"XMP: {name}", jpeg(packet(within(body))), said)
    row("XMP: an element closed before any was opened", jpeg(packet(b"</rdf:li>" + XMP_PLAIN + b'<rdf:li xmlns:rdf="' + RDF.encode() + b'">')), unread)
    row("a name declared twice", jpeg(packet(xmp(' dc:format="x"', dc=DC).replace(b"<rdf:Description", b'<rdf:Description xmlns:dc="http://ns.adobe.com/tiff/1.0/"'))), unread)
    row("a property without a namespace", jpeg(packet(xmp(' Place="Nice"'))), unread)
    row("XMP that breaks off in a tag", jpeg(packet(XMP_PLAIN[:-14])), unread)
    row("XMP in a namespace it doesn't know", jpeg(packet(xmp(' drone:Lat="51.5"', drone="http://www.dji.com/drone-dji/1.0/"))), unread)
    row("XMP with a namespace in single quotes", jpeg(packet(XMP_PLAIN.replace(b'"http://purl.org/dc/elements/1.1/"', b"'http://example.com/'"))), unread)
    row("XMP in UTF-16", jpeg(packet(XMP_PLAIN.decode().encode("utf-16"))), unread)
    row("XMP that isn't any", jpeg(packet(b"hello")), unread)
    row("XMP that defines its own words", jpeg(packet(b'<!DOCTYPE x [<!ENTITY n "GPSLatitude">]>' + XMP_PLAIN)), unread)
    whose = b"0123456789ABCDEF0123456789ABCDEF"

    def extended(body, *cuts, all=None, order=None, others=whose):
        parts = [body[start:end] for start, end in zip((0, *cuts), (*cuts, len(body)))]
        ats = (0, *cuts)
        head = lambda at: b"http://ns.adobe.com/xmp/extension/\0" + (others if at else whose) + struct.pack(">II", all or len(body), at)
        return [segment(0xE1, head(ats[i]) + parts[i]) for i in order or range(len(parts))]

    middle = XMP_GPS.index(b"GPSLat") + 3
    row("XMP in two segments", jpeg(packet(XMP_PLAIN), *extended(XMP_PLAIN, 90)))
    row("XMP in two segments, a place across them", jpeg(*extended(XMP_GPS, middle)), unread)
    row("XMP whose end isn't there", jpeg(*extended(XMP_PLAIN, 90, all=len(XMP_PLAIN) + 1)), unread)
    row("XMP whose second segment is another packet's", jpeg(*extended(XMP_PLAIN, 90, others=whose[::-1])), unread)
    row("a segment of XMP that says nothing of itself", jpeg(segment(0xE1, b"http://ns.adobe.com/xmp/extension/\0" + whose)), unread)
    row("XMP whose segments don't follow", jpeg(*extended(XMP_PLAIN, 90, order=(1, 0))), unread)

    # IPTC and what else Photoshop writes.
    row("IPTC with a city", jpeg(photoshop(resource(0x0404, iptc(90, b"Nice")))), unread)
    row("IPTC with more than is read", jpeg(photoshop(resource(0x0404, b"\x1c\2\5\x80\4\0\0\0\1a"))), unread)
    row("IPTC that breaks off", jpeg(photoshop(resource(0x0404, iptc(5, b"Title")[:-1]))), unread)
    row("a resource that goes on in the next segment", jpeg(photoshop(resource(0x0404, iptc(5, b"Title"))[:-3]), photoshop(b"tle")), unread)
    thumbnail = resource_thumbnail
    row("Photoshop's thumbnail", jpeg(photoshop(thumbnail(jpeg()))))
    row("Photoshop's thumbnail, as pixels", jpeg(photoshop(thumbnail(bytes(4), 0))))
    row("Photoshop's thumbnail, with a place", jpeg(photoshop(thumbnail(jpeg(exif(there))))), unread)
    row("Photoshop's older thumbnail", jpeg(photoshop(thumbnail(jpeg(), number=0x0409))))
    row("Photoshop's older thumbnail, with a place", jpeg(photoshop(thumbnail(jpeg(exif(there)), number=0x0409))), unread)
    row("Photoshop's thumbnail, of a kind there isn't", jpeg(photoshop(thumbnail(bytes(4), 2))), unread)
    row("Photoshop's thumbnail, cut", jpeg(photoshop(thumbnail(jpeg()[:-2]))), unread)
    row("Photoshop's own EXIF", jpeg(photoshop(resource(0x0422, there))), unread)

    # PNG.
    chunk = d.png_chunk
    idat = chunk(b"IDAT", b"pixels")
    png = lambda *parts: PNG_HEAD + b"".join(parts) + IEND
    kept = [chunk(kind, b"\0") for kind in (b"sRGB", b"gAMA", b"cHRM", b"iCCP", b"pHYs", b"tIME", b"bKGD", b"tRNS", b"iDOT", b"acTL", b"fcTL")]
    words = [chunk(b"tEXt", b"Comment\0Hello"), chunk(b"zTXt", b"Title\0\0packed"), chunk(b"iTXt", b"Author\0\0\0en\0\0Jamie"), chunk(b"tEXt", b"date:create\0now")]
    spoken = lambda packed, body: chunk(b"iTXt", b"XML:com.adobe.xmp\0" + bytes([packed]) + b"\0en\0word\0" + body)
    row("a PNG of parts that say nothing of a place", png(*kept, *words, spoken(0, XMP_PLAIN), idat, idat, chunk(b"fdAT", b"more")))
    row("a PNG with XMP after its pixels", png(idat, idat, spoken(0, XMP_GPS)), unread)
    row("a PNG with packed XMP", png(spoken(1, b"packed"), idat), unread)
    row("a PNG with XMP as plain text", png(chunk(b"tEXt", b"XML:com.adobe.xmp\0" + XMP_PLAIN), idat))
    row("a PNG with a chunk it doesn't know", png(chunk(b"caBX", b"claims"), idat), unread)
    row("a PNG with text under a word it doesn't know", png(chunk(b"tEXt", b"exif:GPSLatitude\0" + b"51/1"), idat), unread)
    row("a PNG with text under no word", png(chunk(b"tEXt", b"x" * 200), idat), unread)
    row("a PNG with a second EXIF block, with a place", png(chunk(b"eXIf", nowhere), idat, chunk(b"eXIf", there)), unread | {"camera": "Apple"})
    row("a PNG with something after its end", png(idat) + b"more", unread)
    row("a PNG without its end", PNG_HEAD + idat, unread)

    # WebP.
    vp8 = part(b"VP8 ", bytes(9) + b"\1")
    frame = part(b"ANMF", bytes(16) + part(b"ALPH", b"\0") + vp8)
    row("a WebP of parts that say nothing of a place", riff(CANVAS, part(b"ICCP", b"profile"), part(b"ANIM", bytes(6)), frame, frame, part(b"EXIF", nowhere), part(b"XMP ", XMP_PLAIN)), shown | {"camera": "Apple"})
    row("a WebP with XMP with a place", riff(CANVAS, vp8, part(b"XMP ", XMP_GPS)), unread)
    row("a WebP with a chunk it doesn't know", riff(CANVAS, vp8, part(b"C2PA", b"claims")), unread)
    row("a WebP with one in a frame", riff(CANVAS, part(b"ANMF", bytes(16) + vp8 + part(b"NOTE", b"here"))), unread)
    row("a WebP with a second EXIF block, with a place", riff(CANVAS, vp8, part(b"EXIF", nowhere), part(b"EXIF", there)), unread | {"camera": "Apple"})
    row("a WebP with something after its end", riff(CANVAS, vp8) + b"more", unread)
    row("a WebP that breaks off", riff(CANVAS, vp8)[:-4], unread)

    # HEIF: a picture's size is as it is shown, on its side.
    shown, unread = {"width": 30, "height": 40}, {"width": 30, "height": 40, "place": "unread"}
    packed = lambda tiff: struct.pack(">I", 6) + b"Exif\0\0" + tiff
    rdf = b"application/rdf+xml\0"
    here = {"place": LONDON}
    row("a HEIF without any", heif(), shown)
    row("a HEIF with EXIF and XMP that name no place", heif([(b"Exif", b"", [(0, packed(nowhere))]), (b"mime", rdf, [(1, XMP_PLAIN)])]), shown | {"camera": "Apple"})
    row("a HEIF with a place", heif([(b"Exif", b"", [(0, packed(there))])]), shown | here)
    row("a HEIF's EXIF in parts, back to front", heif([(b"Exif", b"", [(1, packed(there)[:20]), (0, packed(there)[20:])])]), shown | here)
    row("a HEIF's XMP in parts, a place across them", heif([(b"mime", rdf, [(1, XMP_GPS[:middle]), (0, XMP_GPS[middle:])])]), unread)
    row("a HEIF's XMP in parts", heif([(b"mime", rdf, [(1, XMP_PLAIN[:90]), (0, XMP_PLAIN[90:])])]), shown)
    row("a HEIF's XMP, packed", heif([(b"mime", rdf + b"deflate\0", [(0, XMP_PLAIN)])]), unread)
    row("a HEIF's item of another type", heif([(b"mime", b"text/plain\0", [(0, XMP_PLAIN)])]), unread)
    row("another picture's EXIF, with a place", heif([(b"Exif", b"", [(0, packed(nowhere))]), (b"Exif", b"", [(1, packed(there))])]), unread | {"camera": "Apple"})
    row("EXIF that describes no picture, with a place", heif([(b"Exif", b"", [(0, packed(there))])], own=1), unread)
    row("a HEIF with a whole JPEG among its items", heif([(b"jpeg", b"", [(0, jpeg(exif(there)))])]), unread)
    row("a HEIF's own gain map", heif([(b"tmap", b"", [(0, bytes(62))])]), shown)
    row("a HEIF with the time a Samsung phone adds", heif(boxes=box(b"sefd", samsung(TAKEN))), shown)
    row("a HEIF with the network's country", heif(boxes=box(b"sefd", samsung(TAKEN, NETWORK))), unread)
    row("a HEIF item it doesn't know", heif([(b"uri ", b"", [(0, b"here")])]), unread)
    row("a HEIF with EXIF that isn't any", heif([(b"Exif", b"", [(0, b"\0\0\0\6Exif")])]), unread)
    row("a HEIF with a video", heif(boxes=box(b"moov", b"")), unread)
    row("a HEIF with words among its properties", heif(properties=box(b"udes", b"\0\0\0\0en\0Nice\0")), unread)
    clap = lambda *all, off=(0, 1, 0, 1): box(b"clap", struct.pack(">IIIIiIiI", *all, *off))
    for name, crop, said in (
        ("cropped", (36, 1, 20, 1), {"width": 20, "height": 36}), ("cropped by half a pixel", (71, 2, 41, 2), {"width": 21, "height": 36}),
        ("cropped to more than it has", (41, 1, 20, 1), shown), ("cropped to nothing", (0, 1, 20, 1), shown), ("cropped over nothing", (36, 0, 20, 1), shown),
    ):
        row(f"a HEIF {name}", heif(properties=clap(*crop), associated=(1, 3, 2)), said)
    # A crop only counts whole, with numbers, and inside the picture: a 30 by 20 one may move 5 either way across and down.
    cropped, uncropped = {"width": 20, "height": 30}, {"width": 30, "height": 40}
    for name, crop, said in (
        ("cropped at its right edge and its top", clap(30, 1, 20, 1, off=(5, 1, -5, 1)), cropped),
        ("cropped at its left edge, in halves", clap(60, 2, 20, 1, off=(-10, 2, 0, 7)), cropped),
        ("cropped past its right edge", clap(30, 1, 20, 1, off=(11, 2, 0, 1)), uncropped),
        ("cropped past its bottom", clap(30, 1, 20, 1, off=(0, 1, 6, 1)), uncropped),
        ("cropped past its left edge, as far as numbers go", clap(30, 1, 20, 1, off=(-(2**31), 1, 0, 1)), uncropped),
        ("cropped from no place across", clap(30, 1, 20, 1, off=(0, 0, 0, 1)), uncropped),
        ("cropped from no place down", clap(30, 1, 20, 1, off=(0, 1, 0, 0)), uncropped),
        ("whose crop ends after its size", box(b"clap", struct.pack(">IIII", 30, 1, 20, 1)), uncropped),
        ("whose crop is a byte short", box(b"clap", struct.pack(">IIIIiIiI", 30, 1, 20, 1, 0, 1, 0, 256)[:-1]), uncropped),
    ):
        row(f"a HEIF {name}", heif(properties=crop, associated=(1, 3, 2)), said)
    row("a HEIF with a JPEG's tables for a property", heif(properties=box(b"jpgC", b"\xff\xd8")), {"width": 30, "height": 40, "place": "unread"})
    row("a HEIF turned, then cropped", heif(properties=clap(20, 1, 36, 1), associated=(1, 2, 3)), {"width": 20, "height": 36})
    many = [(b"Exif", b"", [(i, packed(nowhere))]) for i in range(300)]
    row("a HEIF of three hundred pictures", heif(many), shown | {"camera": "Apple"})
    row("a HEIF of three hundred pictures, one with a place", heif([*many, (b"Exif", b"", [(300, packed(there))])]), unread | {"camera": "Apple"})
    row("a HEIF that lists more than it names", heif(listed=3), unread)
    row("a HEIF that breaks off", heif([(b"Exif", b"", [(0, packed(nowhere))])])[:-1], unread)
    row("a HEIF that says nothing of where its items are", heif().replace(b"iloc", b"free"), {"width": 30, "height": 40, "place": "unread"})
    row("something after a HEIF's boxes", heif() + b"more", unread)
    row("free space after them", heif() + box(b"free", bytes(9)), shown)
    return rows


def reads(size, steps):
    """What a walk asks for: each step's bytes, from a window of 256 KiB that moves when it doesn't hold them."""
    start = end = 0
    out = []
    for at, length in steps:
        if at < start or at + length > end:
            wanted = min(max(length, WINDOW), size - at)
            out.append([at, wanted])
            start, end = at, at + wanted
    return out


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

    # JPEG: what it says is before the scan, and where that names a place nothing after it is read.
    app1 = segment(0xE1, b"Exif\0\0" + exif)
    row("a JPEG of 20 MiB", 20 * M, [(0, b"\xff\xd8" + app1 + FRAME + SCAN)], [[0, WINDOW]], said)
    profile = b"\xff\xe2\xff\xff"  # 65,537 bytes, all but these zeros
    start = 2 + len(app1)
    pieces = [(0, b"\xff\xd8" + app1), *((start + i * 65537, profile) for i in range(4))]
    far = start + 4 * 65537
    row("a JPEG whose size is past large segments", 20 * M, [*pieces, (far, FRAME + SCAN)], [[0, WINDOW], [far, WINDOW]], said)
    app1s = b"\xff\xe1\xff\xff"
    pieces = [(0, b"\xff\xd8"), *((2 + i * 65537, app1s) for i in range(600))]
    row("a JPEG of nothing but segments", 45 * M, pieces, None, {"place": "unread"})

    # One that names none is walked to its last byte, the end of each window read again with what follows it.
    bare = segment(0xE1, b"Exif\0\0" + d.block("<", [(0x010F, ASCII, b"Apple\0")]))
    head = b"\xff\xd8" + bare + FRAME + SCAN
    size = M + 100
    walk = [[0, WINDOW], *([i * (WINDOW - 1), WINDOW] for i in range(1, 4)), [4 * (WINDOW - 1), size - 4 * (WINDOW - 1)]]
    apple = {"camera": "Apple", "width": 40, "height": 30}
    row("a JPEG that names no place", size, [(0, head), (size - 2, b"\xff\xd9")], walk, apple)
    end = size - len(app1) - 6
    walk = [*walk[:4], [end + 14, size - end - 14]]
    row("a JPEG with EXIF in a picture after it", size, [(0, head), (end, b"\xff\xd9\xff\xd8" + app1 + b"\xff\xd9")], walk, apple | {"place": "unread"})
    row("a JPEG with more pixels than are read", 40 * M, [(0, head), (40 * M - 2, b"\xff\xd9")], None, apple | {"place": "unread"})

    # PNG: what it says may be after the pixels, which are stepped over by their chunks' lengths.
    pixels = lambda length: struct.pack(">I", length) + b"IDAT"
    last = d.png_chunk(b"eXIf", exif) + IEND

    def png(name, starts, each, last, said, pieces=()):
        after = starts[-1] + 12 + each
        size = after + len(last)
        steps = [(0, 16), (8, 8), *((at, 8) for at in starts), (after, 8)]
        row(name, size, [(0, PNG_HEAD), *((at, pixels(each)) for at in starts), *pieces, (after, last)], reads(size, steps), said)

    png("a PNG with its pixels in one chunk", [len(PNG_HEAD)], 20 * M, last, said)
    for each, count in ((8 * K, 400), (900 * K, 25)):
        png(f"a PNG with its pixels in chunks of {each // K} KiB", [len(PNG_HEAD) + i * (12 + each) for i in range(count)], each, last, said)
    # What it says of its place is before them: the rest is never asked for.
    starts = [len(PNG_HEAD) + len(last) - 12 + i * (12 + 8 * K) for i in range(400)]
    size = starts[-1] + 12 + 8 * K + 12
    pieces = [(0, PNG_HEAD + last[:-12]), *((at, pixels(8 * K)) for at in starts), (size - 12, IEND)]
    row("a PNG that names its place before its pixels", size, pieces, [[0, WINDOW]], said)
    # An end among the pixels, where a walk that begins in the middle of them would take it for the file's.
    starts = [len(PNG_HEAD) + i * (12 + 100 * K) for i in range(20)]
    named = d.png_chunk(b"iTXt", b"XML:com.adobe.xmp\0\0\0\0\0" + XMP_GPS)
    early = starts[-1] + 12 + 100 * K + len(named) + 12 - WINDOW - 100 * K + 50
    png("a PNG with an end among its pixels", starts, 100 * K, named + IEND, unread, [(early, d.png_chunk(b"IDAT", b"") + IEND)])
    after = len(PNG_HEAD) + 12 + 8 * K
    size = after + 12 + 2 * M + 12
    pieces = [(0, PNG_HEAD + pixels(8 * K)), (after, struct.pack(">I", 2 * M) + b"iTXtXML:com.adobe.xmp\0"), (size - 12, IEND)]
    row("a PNG with more XMP than is read", size, pieces, [[0, WINDOW], [size - 12, 12]], unread)

    # WebP: EXIF is after the pixels.
    head = lambda rest: b"RIFF" + struct.pack("<I", 4 + len(CANVAS) + 8 + 20 * M + rest) + b"WEBP" + CANVAS + b"VP8 " + struct.pack("<I", 20 * M)
    after = len(head(0)) + 20 * M
    last = part(b"EXIF", exif)
    row("a WebP of 20 MiB", after + len(last), [(0, head(len(last))), (after, last)], [[0, WINDOW], [after, len(last)]], said)
    large = b"XMP " + struct.pack("<I", 2 * M)
    row("a WebP with more XMP than is read", after + 8 + 2 * M, [(0, head(8 + 2 * M)), (after, large)], [[0, WINDOW], [after, WINDOW]], unread)

    # HEIF: `meta` says where its EXIF is, read after the boxes.
    kind = box(b"ftyp", b"heic\0\0\0\0mif1heic")
    item = struct.pack(">I", 6) + b"Exif\0\0" + exif
    turned = {"width": 30, "height": 40}
    for at, length, read, info in ((10 * M, len(item), [[10 * M, WINDOW]], CAMERA | turned), (65 * M, len(item), [[65 * M, WINDOW]], CAMERA | turned), (10 * M, M + 1, [], turned | {"place": "unread"})):
        meta = heif_meta(at, length)
        size = 70 * M
        media = struct.pack(">I", size - len(kind) - len(meta)) + b"mdat"
        name = f"a HEIF with its EXIF at {at // M} MiB" if length < M else "a HEIF with more EXIF than is read"
        row(name, size, [(0, kind + meta + media), (at, item)], [[0, WINDOW], *read], info)
    row("a file that isn't a photo", 20 * M, [(0, b"%PDF-1.7")], [[0, WINDOW]], {"place": "unread"})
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


def lists():
    """What each reader takes to name no place, the same in both: neither may know a kind the other doesn't."""
    return {
        "xmp": {address: names.split() for address, names in NAMES.items()},
        "pngChunks": "IHDR PLTE IDAT tRNS cHRM gAMA iCCP sBIT sRGB cICP mDCV cLLI bKGD hIST pHYs sPLT tIME oFFs sTER acTL fcTL fdAT iDOT orNT vpAg caNv".split(),
        "pngWords": ["Title", "Author", "Description", "Copyright", "Creation Time", "Software", "Disclaimer", "Warning", "Source", "Comment",
                     "date:create", "date:modify", "date:timestamp"],
        "samsungWords": ["Image_UTC_Data", "Burst_Shot_Info", "Front_Cam_Selfie_Info", "Panorama_Shot_Info"],
        "heifItems": "hvc1 hev1 av01 avc1 vvc1 grid iovl iden tmap".split(),
        "heifBoxes": "hdlr pitm iinf iloc iref iprp idat dinf grpl free".split(),
        "heifProperties": "hvcC av1C avcC vvcC ispe pixi colr irot imir clap pasp auxC clli mdcv amve cclv rloc lsel a1lx a1op".split(),
    }


if __name__ == "__main__":
    with open(os.path.join(HERE, "info.json"), "w") as file:
        json.dump({"files": files(), "blocks": blocks(), "walks": walks(), "plans": plans(), "kinds": kinds(), "addresses": addresses(), "lists": lists()}, file, indent=1, ensure_ascii=False)
        file.write("\n")
