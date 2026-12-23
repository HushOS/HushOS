"""
The image editor's fixtures (docs/editing-design.md, section 2, "Images"), and edit.json, the table
every client is held to: what a list of editing operations makes of an image, worked out here with
Pillow, never by any client.

    python3 -I e2e/fixtures/images/edit/make.py            # everything but the HEIC
    python3 -I e2e/fixtures/images/edit/make.py --heic     # the HEIC too (macOS: sips)

An operation acts on the image as the operations before it left it: its coordinates are pixels of
that image, upright (the source's EXIF orientation applied first). edit.json holds:

- `palette`: the colours offered by name, in order (any other 24-bit sRGB colour may be used), and the
  highlighter's opacity. A colour is a number, 0xRRGGBB.
- `names`: what a save is called. A redacted image saves beside its source as "<name> (redacted)"
  in its own format, a shared one saved without its location as "<name> (no location)"; a HEIC
  always saves as a new JPEG beside it; anything else is a new version of the same file (`out`
  null).
- `sizes`: the size a list of operations leaves, or null when the list is refused (a crop or a
  redaction outside the image, an empty one, a resize that enlarges, a turn that isn't a quarter, a
  colour past 24 bits).
- `pixels`: a source, its operations, the output size, and points whose colour each client must
  reproduce within a tolerance: only points well inside a flat area (a cell, a solid box, the
  middle of a thick stroke), so resampling filters and anti-aliasing never decide them. `solid`
  rectangles must be one colour throughout (redaction), in the output and its thumbnail.

marks.json, one row to a line, is marks.py's: recorded marks as objects, where each is on the finished
picture, which one a press takes, what a drag, a turn or a new order makes of it, and when a save hides
more than the last one did.
"""

import io
import math
import struct
import json
import os
import subprocess
import sys
import zlib

from PIL import Image, ImageDraw, PngImagePlugin

HERE = os.path.dirname(os.path.abspath(__file__))
# Run isolated (-I), Python leaves this folder off its path: crop.py and marks.py are loaded from beside this file.
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import crop as crop_table  # noqa: E402
import marks as marks_table  # noqa: E402

CONVERT = os.path.join(HERE, "..", "convert")
P3 = "/System/Library/ColorSync/Profiles/Display P3.icc"

PALETTE = {
    "red": (229, 57, 53),
    "yellow": (255, 214, 10),
    "blue": (0, 113, 227),
    "black": (0, 0, 0),
    "white": (255, 255, 255),
}
HIGHLIGHT_ALPHA = 0.4
# Colours of nobody's palette, from the picker.
PLUM = 0x7C5CBF
TEAL = 0x00807A


def number(name):
    r, g, b = PALETTE[name]
    return r << 16 | g << 8 | b


def rgb(colour):
    return (colour >> 16 & 255, colour >> 8 & 255, colour & 255)


# 4 x 4 cells of 24 x 16 on a 96 x 64 image, each its own colour, far from the palette's.
CELL_W, CELL_H = 24, 16
CELLS = [
    (128, 0, 0), (0, 128, 0), (0, 0, 128), (128, 128, 0),
    (128, 0, 128), (0, 128, 128), (192, 96, 32), (32, 96, 192),
    (96, 192, 32), (192, 32, 96), (64, 64, 64), (160, 160, 220),
    (220, 160, 160), (160, 220, 160), (40, 160, 90), (90, 40, 160),
]
CANARY_MAKE = "HushCanaryCam"


def grid():
    image = Image.new("RGB", (4 * CELL_W, 4 * CELL_H))
    pixels = image.load()
    for y in range(image.height):
        for x in range(image.width):
            pixels[x, y] = CELLS[(y // CELL_H) * 4 + x // CELL_W]
    return image


def exif():
    data = Image.Exif()
    data[0x010F] = CANARY_MAKE
    data[0x0110] = "HushCanaryModel"
    data[0x8825] = {1: "N", 2: (51.0, 30.0, 26.5), 3: "W", 4: (0.0, 7.0, 39.0)}
    return data.tobytes()


def photo(width, height):
    """Busy, photo-like detail, so a redaction box over it shows whether anything under it survived."""
    image = Image.new("RGB", (width, height))
    pixels = image.load()
    for y in range(height):
        for x in range(width):
            pixels[x, y] = ((x * 7 + y * 3) % 256, (x * x + y * 5) % 256, (x * 3 + y * y) % 256)
    return image


# --- The reference: each operation on a Pillow image, and on a point (for the annotations' own points).


def apply(image, op):
    kind = op["op"]
    if kind == "crop":
        return image.crop((op["left"], op["top"], op["left"] + op["width"], op["top"] + op["height"]))
    if kind == "rotate":
        return image.rotate(-90 * op["turns"], expand=True)
    if kind == "flip":
        return image.transpose(
            Image.Transpose.FLIP_LEFT_RIGHT if op["direction"] == "horizontal" else Image.Transpose.FLIP_TOP_BOTTOM
        )
    if kind == "resize":
        return image.resize((op["width"], op["height"]), Image.Resampling.LANCZOS)
    if kind == "redact":
        image = image.copy()
        fill = rgb(op["colour"]) + ((255,) if image.mode == "RGBA" else ())
        image.paste(fill, (op["left"], op["top"], op["left"] + op["width"], op["top"] + op["height"]))
        return image
    image = image.copy()
    draw = ImageDraw.Draw(image, "RGBA")
    colour = rgb(op["colour"])
    if kind == "box" and op["angle"]:
        # A solid outer rectangle and its hole, each turned about the middle.
        half = op["stroke"] / 2
        middle = (op["left"] + op["width"] / 2, op["top"] + op["height"] / 2)

        def corners(by):
            (l, t), (r, b) = (op["left"] - by, op["top"] - by), (op["left"] + op["width"] + by, op["top"] + op["height"] + by)
            return [spun(p, middle, op["angle"]) for p in ((l, t), (r, t), (r, b), (l, b))]

        mask = Image.new("L", image.size, 0)
        ImageDraw.Draw(mask).polygon(corners(half), fill=255)
        ImageDraw.Draw(mask).polygon(corners(-half), fill=0)
        image.paste(colour, (0, 0), mask)
    elif kind == "box":
        half = op["stroke"] / 2
        draw.rectangle(
            (op["left"] - half, op["top"] - half, op["left"] + op["width"] + half - 1, op["top"] + op["height"] + half - 1),
            outline=colour,
            width=op["stroke"],
        )
    elif kind == "arrow":
        draw.line((op["x1"], op["y1"], op["x2"], op["y2"]), fill=colour, width=op["stroke"])
    elif kind == "highlight":
        layer = Image.new("L", image.size, 0)
        xs, ys = zip(*op["points"])
        middle = ((min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2)
        ImageDraw.Draw(layer).line([spun(p, middle, op["angle"]) for p in op["points"]], fill=255, width=op["stroke"], joint="curve")
        tint = Image.new("RGB", image.size, colour)
        mask = layer.point(lambda v: round(v * HIGHLIGHT_ALPHA))
        base = image.convert("RGB")
        base.paste(tint, (0, 0), mask)
        image = base if image.mode == "RGB" else Image.merge("RGBA", (*base.split(), image.split()[3]))
    return image


def spun(point, middle, angle):
    """A point turned clockwise by tenths of a degree about another."""
    radians = math.radians(angle / 10)
    x, y = point[0] - middle[0], point[1] - middle[1]
    return (middle[0] + x * math.cos(radians) - y * math.sin(radians), middle[1] + x * math.sin(radians) + y * math.cos(radians))


def move(point, op, size):
    """Where a point of the image before `op` is after it (crop, rotate and flip only)."""
    x, y = point
    width, height = size
    kind = op["op"]
    if kind == "crop":
        return (x - op["left"], y - op["top"])
    if kind == "flip":
        return (width - 1 - x, y) if op["direction"] == "horizontal" else (x, height - 1 - y)
    if kind == "rotate":
        for _ in range(op["turns"]):
            x, y, width, height = height - 1 - y, x, height, width
        return (x, y)
    return point


def size_after(width, height, ops):
    for op in ops:
        kind = op["op"]
        if kind == "crop":
            if op["width"] < 1 or op["height"] < 1 or op["left"] < 0 or op["top"] < 0:
                return None
            if op["left"] + op["width"] > width or op["top"] + op["height"] > height:
                return None
            width, height = op["width"], op["height"]
        elif kind == "rotate":
            if op["turns"] not in (1, 2, 3):
                return None
            if op["turns"] % 2:
                width, height = height, width
        elif kind == "resize":
            if not (1 <= op["width"] <= width and 1 <= op["height"] <= height):
                return None
            width, height = op["width"], op["height"]
        elif kind == "redact":
            if op["width"] < 1 or op["height"] < 1 or op["left"] < 0 or op["top"] < 0:
                return None
            if op["left"] + op["width"] > width or op["top"] + op["height"] > height:
                return None
    return {"width": width, "height": height}


def flat(image, x, y, reach=3):
    """Whether the colour around (x, y) is one colour, so no filter or edge can decide it."""
    if x - reach < 0 or y - reach < 0 or x + reach >= image.width or y + reach >= image.height:
        return False
    first = image.getpixel((x, y))
    return all(
        image.getpixel((x + dx, y + dy)) == first for dx in range(-reach, reach + 1) for dy in range(-reach, reach + 1)
    )


def case(name, source, ops, image, marks=(), solid=(), step=4, reach=3):
    """A pixel case: lattice points in flat areas of the reference, away from every annotation."""
    out = image
    for op in ops:
        out = apply(out, op)
    keep_off = []
    for left, top, right, bottom in marks:
        keep_off.append((left, top, right, bottom))
    points = []
    for y in range(2, out.height - 2, step):
        for x in range(2, out.width - 2, step):
            if any(l <= x <= r and t <= y <= b for l, t, r, b in keep_off):
                continue
            if not flat(out, x, y, reach):
                continue
            pixel = out.getpixel((x, y))
            point = {"x": x, "y": y, "rgb": list(pixel[:3])}
            if out.mode == "RGBA":
                point["alpha"] = pixel[3]
            points.append(point)
    return {
        "name": name,
        "source": source,
        "ops": ops,
        "out": {"width": out.width, "height": out.height},
        "points": points,
        "solid": list(solid),
    }


def stroke_points(name, ops, at, colour_of):
    """Points on an annotation's middle, where every client's stroke is its colour."""
    return [{"x": x, "y": y, "rgb": list(colour_of)} for x, y in at]


# --- Location outside EXIF: what image_has_location / hasLocation find (conservatively) or don't.

XMP_GPS = (
    b'<?xpacket begin="\xef\xbb\xbf" id="W5M0MpCehiHzreSzNTczkc9d"?>'
    b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    b'<rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:GPSLatitude="51,30.44N" exif:GPSLongitude="0,7.65W"/>'
    b'</rdf:RDF></x:xmpmeta><?xpacket end="w"?>'
)
XMP_PLAIN = XMP_GPS.replace(b'exif:GPSLatitude="51,30.44N" exif:GPSLongitude="0,7.65W"', b'exif:ExposureTime="1/60"').replace(
    b'xmlns:exif="http://ns.adobe.com/exif/1.0/"', b'xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:CreatorTool="Camera"'
)


def xmp_packet(description):
    return (
        b'<?xpacket begin="\xef\xbb\xbf" id="W5M0MpCehiHzreSzNTczkc9d"?>'
        b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        + description
        + b"</rdf:RDF></x:xmpmeta><?xpacket end=\"w\"?>"
    )


def big_exif(gps):
    """EXIF larger than one JPEG segment (a long description), GPS in it or not."""
    data = Image.Exif()
    data[0x010E] = "x" * 70_000
    data[0x010F] = CANARY_MAKE
    if gps:
        data[0x8825] = {1: "N", 2: (51.0, 30.0, 26.5), 3: "W", 4: (0.0, 7.0, 39.0)}
    return data.tobytes()


def jpeg_with(segment):
    buffer = io.BytesIO()
    grid().save(buffer, format="JPEG", quality=90)
    data = buffer.getvalue()
    return data[:2] + segment + data[2:]


def app(marker, body):
    return bytes([0xFF, marker]) + struct.pack(">H", len(body) + 2) + body


def exif_app(make, gps):
    data = Image.Exif()
    data[0x010F] = make
    if gps:
        data[0x8825] = {1: "N", 2: (51.0, 30.0, 26.5), 3: "W", 4: (0.0, 7.0, 39.0)}
    return app(0xE1, b"Exif\x00\x00" + data.tobytes().removeprefix(b"Exif\x00\x00"))


def exif_by_hand(altitude=False, thumbnail=b""):
    """An upright photo's EXIF, with a GPS directory that says only the side of the sea, and a thumbnail."""
    entry = lambda tag, kind, value: struct.pack("<HHII", tag, kind, 1, value)
    entries = [entry(0x0112, 3, 1)]
    after = 8 + 2 + 12 * (1 + altitude) + 4
    if altitude:
        entries.append(entry(0x8825, 4, after))
    gps = struct.pack("<H", 1) + entry(0x05, 1, 0) + bytes(4) if altitude else b""
    second = after + len(gps)
    first = struct.pack("<H", len(entries)) + b"".join(entries) + struct.pack("<I", second if thumbnail else 0)
    if thumbnail:
        at = second + 2 + 24 + 4
        gps += struct.pack("<H", 2) + entry(0x0201, 4, at) + entry(0x0202, 4, len(thumbnail)) + bytes(4) + thumbnail
    return app(0xE1, b"Exif\x00\x00II*\x00\x08\x00\x00\x00" + first + gps)


def extended_xmp(packet, cut):
    """A packet of its own in two segments, as Google's cameras write what one can't hold."""
    head = lambda at: b"http://ns.adobe.com/xmp/extension/\x00" + b"0123456789ABCDEF0123456789ABCDEF" + struct.pack(">II", len(packet), at)
    return app(0xE1, head(0) + packet[:cut]) + app(0xE1, head(cut) + packet[cut:])


def iptc(records):
    data = b"".join(b"\x1c" + bytes([2, dataset]) + struct.pack(">H", len(value)) + value for dataset, value in records)
    resource = b"8BIM" + struct.pack(">H", 0x0404) + b"\x00\x00" + struct.pack(">I", len(data)) + data + (b"\x00" if len(data) % 2 else b"")
    return app(0xED, b"Photoshop 3.0\x00" + resource)


def png_with(extra):
    buffer = io.BytesIO()
    info = PngImagePlugin.PngInfo()
    extra(info)
    grid().save(buffer, format="PNG", pnginfo=info)
    return buffer.getvalue()


def png_exif(exif):
    buffer = io.BytesIO()
    grid().save(buffer, format="PNG", exif=exif)
    return buffer.getvalue()


def webp_exif(exif):
    buffer = io.BytesIO()
    grid().save(buffer, format="WEBP", quality=90, exif=exif)
    return buffer.getvalue()


def webp_with(xmp):
    buffer = io.BytesIO()
    if xmp:
        grid().save(buffer, format="WEBP", quality=90, xmp=xmp)
    else:
        grid().save(buffer, format="WEBP", quality=90)
    return buffer.getvalue()


def locations():
    folder = os.path.join(HERE, "location")
    os.makedirs(folder, exist_ok=True)
    files = {
        "xmp-gps.jpg": (jpeg_with(app(0xE1, b"http://ns.adobe.com/xap/1.0/\x00" + XMP_GPS)), True),
        "xmp-plain.jpg": (jpeg_with(app(0xE1, b"http://ns.adobe.com/xap/1.0/\x00" + XMP_PLAIN)), False),
        "iptc-city.jpg": (jpeg_with(iptc([(5, b"Harbour"), (90, b"London")])), True),
        "iptc-country.jpg": (jpeg_with(iptc([(101, b"United Kingdom")])), True),
        "iptc-caption.jpg": (jpeg_with(iptc([(120, b"A harbour at dawn"), (5, b"Harbour")])), False),
        "itxt-xmp.png": (png_with(lambda info: info.add_itxt("XML:com.adobe.xmp", XMP_GPS.decode("utf-8"))), True),
        "itxt-xmp-plain.png": (png_with(lambda info: info.add_itxt("XML:com.adobe.xmp", XMP_PLAIN.decode("utf-8"))), False),
        # Compressed: not read, so taken to hold a place.
        "itxt-xmp-zipped.png": (png_with(lambda info: info.add_itxt("XML:com.adobe.xmp", XMP_PLAIN.decode("utf-8"), zip=True)), True),
        "raw-profile-exif.png": (png_with(lambda info: info.add_text("Raw profile type exif", "\nexif\n     8\n4578696600004949", zip=True)), True),
        "comment.png": (png_with(lambda info: info.add_text("Comment", "Holiday snaps")), False),
        "xmp-gps.webp": (webp_with(XMP_GPS), True),
        "xmp-plain.webp": (webp_with(XMP_PLAIN), False),
        "plain.webp": (webp_with(None), False),
        # Prefixes are only aliases: the namespace and the local name decide.
        "xmp-ps-prefix.jpg": (
            jpeg_with(app(0xE1, b"http://ns.adobe.com/xap/1.0/\x00" + xmp_packet(
                b'<rdf:Description xmlns:ps="http://ns.adobe.com/photoshop/1.0/" ps:City="London"/>'))),
            True,
        ),
        "xmp-default-namespace.png": (
            png_with(lambda info: info.add_itxt("XML:com.adobe.xmp", xmp_packet(
                b'<rdf:Description><City xmlns="http://ns.adobe.com/photoshop/1.0/">London</City></rdf:Description>').decode("utf-8"))),
            True,
        ),
        "xmp-custom-gps.webp": (
            webp_with(xmp_packet(b'<rdf:Description xmlns:e="http://ns.adobe.com/exif/1.0/" e:GPSLatitude="51,30.44N"/>')),
            True,
        ),
        "xmp-ps-credit.jpg": (
            jpeg_with(app(0xE1, b"http://ns.adobe.com/xap/1.0/\x00" + xmp_packet(
                b'<rdf:Description xmlns:ps="http://ns.adobe.com/photoshop/1.0/" ps:Credit="HushOS"/>'))),
            False,
        ),
        # Where nothing looks for one by name: only a picture known in every part has none.
        "second-exif.jpg": (jpeg_with(exif_app(CANARY_MAKE, False) + exif_app(CANARY_MAKE, True)), True),
        # How high it was, and no point: a GPS directory counts in whichever EXIF it is.
        "second-exif-altitude.jpg": (jpeg_with(exif_by_hand() + exif_by_hand(altitude=True)), True),
        "thumbnail-altitude.jpg": (jpeg_with(exif_by_hand(thumbnail=jpeg_with(exif_by_hand(altitude=True)))), True),
        "thumbnail-plain.jpg": (jpeg_with(exif_by_hand(thumbnail=jpeg_with(exif_by_hand()))), False),
        "xmp-depth-photo.jpg": (
            jpeg_with(app(0xE1, b"http://ns.adobe.com/xap/1.0/\x00" + xmp_packet(
                b'<rdf:Description xmlns:EarthPose="http://ns.google.com/photos/dd/1.0/earthpose/" EarthPose:Latitude="51.5"/>'))),
            True,
        ),
        "xmp-two-segments.jpg": (jpeg_with(extended_xmp(XMP_GPS, XMP_GPS.index(b"GPSLat") + 3)), True),
        "cut.jpg": (jpeg_with(b"")[:-2], True),
        # EXIF larger than a JPEG segment, where PNG and WebP allow it.
        "big-exif.png": (png_exif(big_exif(True)), True),
        "big-exif-no-gps.png": (png_exif(big_exif(False)), False),
        "big-exif.webp": (webp_exif(big_exif(True)), True),
    }
    for name, (data, _) in files.items():
        with open(os.path.join(folder, name), "wb") as file:
            file.write(data)
    table = [{"file": f"location/{name}", "location": found} for name, (_, found) in files.items()]
    table += [
        {"file": "photo.jpg", "location": True},
        {"file": "photo.heic", "location": True},
        {"file": "grid.png", "location": False},
        {"file": "photo.webp", "location": False},
        {"file": "restart.jpg", "location": False},
    ]
    return table


def animations():
    """Two-frame images in each animated format, and their one-frame twins: an edit refuses the first."""
    folder = os.path.join(HERE, "animated")
    os.makedirs(folder, exist_ok=True)
    frames = [grid(), grid().transpose(Image.Transpose.FLIP_LEFT_RIGHT)]
    rows = []
    for name, fmt, extra in [("two.webp", "WEBP", {}), ("two.png", "PNG", {}), ("two.gif", "GIF", {})]:
        frames[0].save(os.path.join(folder, name), format=fmt, save_all=True, append_images=frames[1:], duration=200, loop=0, **extra)
        rows.append({"file": f"animated/{name}", "animated": True})
    for name, fmt in [("one.webp", "WEBP"), ("one.png", "PNG"), ("one.gif", "GIF")]:
        frames[0].save(os.path.join(folder, name), format=fmt)
        rows.append({"file": f"animated/{name}", "animated": False})
    # An APNG with more ancillary chunks before its animation chunk than a bounded walk reads: a walk
    # that stops at its bound must answer animated (refused), never take it for a still.
    many = os.path.join(folder, "many-chunks.png")
    with open(os.path.join(folder, "two.png"), "rb") as file:
        apng = file.read()
    with open(many, "wb") as file:
        file.write(many_chunks(apng, 5000))
    rows.append({"file": "animated/many-chunks.png", "animated": True})
    rows += [{"file": "photo.jpg", "animated": False}, {"file": "photo.heic", "animated": False}, {"file": "photo.webp", "animated": False}]
    return rows


def many_chunks(png, count):
    """`png` with `count` empty private ancillary chunks (pfIl) right after its IHDR."""
    ihdr_end = 8 + 12 + struct.unpack(">I", png[8:12])[0]
    filler = b"".join(struct.pack(">I", 0) + b"pfIl" + struct.pack(">I", zlib.crc32(b"pfIl")) for _ in range(count))
    return png[:ihdr_end] + filler + png[ihdr_end:]


def linear_grey():
    """A profile for grey samples in proportion to light (gamma 1.0): the four tags a version 2 grey display profile must have."""

    def xyz(*values):
        return b"XYZ " + bytes(4) + b"".join(struct.pack(">i", round(value * 65536)) for value in values)

    d50 = (0.9642, 1.0, 0.8249)
    name = b"Linear grey\0"
    tags = [
        (b"desc", b"desc" + bytes(4) + struct.pack(">I", len(name)) + name + bytes(78)),
        (b"cprt", b"text" + bytes(4) + b"None\0"),
        (b"wtpt", xyz(*d50)),
        (b"kTRC", b"curv" + bytes(4) + struct.pack(">IH", 1, 0x0100)),
    ]
    at, table, data = 128 + 4 + 12 * len(tags), b"", b""
    for tag, body in tags:
        table += tag + struct.pack(">II", at + len(data), len(body))
        data += body + bytes(-len(body) % 4)
    size = at + len(data)
    header = struct.pack(">I4sI4s4s4s", size, bytes(4), 0x02100000, b"mntr", b"GRAY", b"XYZ ")
    header += struct.pack(">6H", 2026, 1, 1, 0, 0, 0) + b"acsp" + bytes(28) + xyz(*d50)[8:] + bytes(48)
    return header + struct.pack(">I", len(tags)) + table + data


def main():
    source = grid()
    source.save(os.path.join(HERE, "grid.png"))
    with open(P3, "rb") as file:
        icc = file.read()
    # A photo-like JPEG with a Display P3 profile, GPS and camera details, 4:2:0, 256 x 192 (whole
    # 16 x 16 blocks), baseline: the lossless crop's case, and redaction over busy detail.
    photo(256, 192).save(
        os.path.join(HERE, "photo.jpg"), quality=95, icc_profile=icc, exif=exif(), subsampling=2
    )
    # The same, progressive: never cropped losslessly here (re-encoded).
    photo(256, 192).save(
        os.path.join(HERE, "progressive.jpg"), quality=95, icc_profile=icc, exif=exif(), subsampling=2, progressive=True
    )
    # For the lossless crop's other shapes: restart markers every 5 MCUs, one grey component, 4:4:4.
    photo(256, 192).save(os.path.join(HERE, "restart.jpg"), quality=92, subsampling=2, restart_marker_blocks=5)
    photo(200, 120).convert("L").save(os.path.join(HERE, "grey.jpg"), quality=92)
    photo(120, 80).save(os.path.join(HERE, "photo-444.jpg"), quality=92, subsampling=0)
    # Left half transparent, right half opaque: a redaction over the clear half is opaque.
    clear = Image.new("RGBA", (32, 32), (0, 0, 0, 0))
    for y in range(32):
        for x in range(16, 32):
            clear.putpixel((x, y), (20, 20, 230, 255))
    clear.save(os.path.join(HERE, "clear.png"))
    # Flat grey, and flat CMYK (white paper, a block of black ink at the right): what a colour drawn on
    # them makes of an image that has no such colour.
    Image.new("L", (96, 64), 200).save(os.path.join(HERE, "grey.png"))
    # And a grey whose profile says its numbers are the light itself: its 128 is sRGB's 188.
    Image.new("L", (96, 64), 128).save(os.path.join(HERE, "grey-linear.png"), icc_profile=linear_grey())
    ink = Image.new("CMYK", (96, 64), (0, 0, 0, 0))
    ink.paste((0, 0, 0, 255), (72, 0, 96, 64))
    ink.save(os.path.join(HERE, "cmyk.jpg"), quality=95, subsampling=0)
    # The same busy detail as a lossy WebP (the same format back) and a PNG.
    photo(96, 64).save(os.path.join(HERE, "photo.webp"), quality=90)
    if "--heic" in sys.argv:
        subprocess.run(
            ["sips", "-s", "format", "heic", os.path.join(HERE, "photo.jpg"), "--out", os.path.join(HERE, "photo.heic")],
            check=True,
            capture_output=True,
        )

    cases = []
    cases.append(case("crop", "grid.png", [{"op": "crop", "left": 24, "top": 16, "width": 48, "height": 32}], source))
    cases.append(case("rotate a quarter", "grid.png", [{"op": "rotate", "turns": 1}], source))
    cases.append(case("rotate a half", "grid.png", [{"op": "rotate", "turns": 2}], source))
    cases.append(
        case("three quarters, then flipped", "grid.png", [{"op": "rotate", "turns": 3}, {"op": "flip", "direction": "horizontal"}], source)
    )
    cases.append(case("flip upside down", "grid.png", [{"op": "flip", "direction": "vertical"}], source))
    cases.append(case("resize to half", "grid.png", [{"op": "resize", "width": 48, "height": 32}], source, step=2, reach=1))
    cases.append(
        case(
            "redactions, black and white",
            "grid.png",
            [
                {"op": "redact", "left": 10, "top": 6, "width": 40, "height": 30, "colour": number("black")},
                {"op": "redact", "left": 60, "top": 40, "width": 30, "height": 20, "colour": number("white")},
            ],
            source,
            solid=[
                {"left": 10, "top": 6, "width": 40, "height": 30, "rgb": [0, 0, 0]},
                {"left": 60, "top": 40, "width": 30, "height": 20, "rgb": [255, 255, 255]},
            ],
        )
    )
    redact_then = [
        {"op": "crop", "left": 8, "top": 4, "width": 80, "height": 56},
        {"op": "redact", "left": 4, "top": 4, "width": 20, "height": 12, "colour": number("black")},
        {"op": "rotate", "turns": 1},
    ]
    # The box after the turn: 56 wide stored, so x' = 56 - 1 - y, y' = x.
    cases.append(
        case(
            "crop, redact, then turn",
            "grid.png",
            redact_then,
            source,
            solid=[{"left": 56 - 4 - 12, "top": 4, "width": 12, "height": 20, "rgb": [0, 0, 0]}],
        )
    )
    # Annotations: points on each stroke's middle, then lattice points away from it.
    box = {"op": "box", "left": 12, "top": 10, "width": 60, "height": 40, "colour": number("red"), "stroke": 6, "angle": 0}
    drawn = case("a box", "grid.png", [box], source, marks=[(4, 2, 80, 58)])
    # On each edge, and two pixels outside it: the stroke is centred on the edge, not drawn inside it.
    drawn["points"] += stroke_points(
        "a box",
        [box],
        [(42, 10), (42, 50), (12, 30), (72, 30), (42, 8), (42, 52), (10, 30), (74, 30)],
        PALETTE["red"],
    )
    cases.append(drawn)
    arrow = {"op": "arrow", "x1": 10, "y1": 54, "x2": 86, "y2": 10, "colour": number("blue"), "stroke": 6}
    drawn = case("an arrow", "grid.png", [arrow], source, step=6, marks=[(0, 0, 96, 64)])
    drawn["points"] += stroke_points("an arrow", [arrow], [(29, 43), (48, 32), (58, 26)], PALETTE["blue"])
    cases.append(drawn)
    highlight = {"op": "highlight", "points": [[6, 40], [50, 40], [90, 40]], "colour": number("yellow"), "stroke": 10, "angle": 0}
    drawn = case("a highlight", "grid.png", [highlight], source, marks=[(0, 30, 96, 50)])
    under = CELLS[2 * 4 + 1]  # the cell at (30, 40) and (40, 40): row 2, column 1
    blended = [round(HIGHLIGHT_ALPHA * c + (1 - HIGHLIGHT_ALPHA) * u) for c, u in zip(PALETTE["yellow"], under)]
    drawn["points"] += [{"x": 30, "y": 40, "rgb": blended}, {"x": 40, "y": 40, "rgb": blended}]
    cases.append(drawn)
    # Drawn, then turned: the box's left edge is the top edge afterwards.
    turned_box = {"op": "box", "left": 20, "top": 16, "width": 40, "height": 30, "colour": number("red"), "stroke": 6, "angle": 0}
    turn = {"op": "rotate", "turns": 1}
    drawn = case("a box, then turned", "grid.png", [turned_box, turn], source, marks=[(10, 10, 54, 70)])
    drawn["points"] += stroke_points(
        "a box, then turned", [], [move((20, 31), turn, (96, 64)), move((60, 31), turn, (96, 64))], PALETTE["red"]
    )
    cases.append(drawn)

    # The sideways phone photo (orientation 6, 64 x 48 stored): upright it is 48 x 64.
    with Image.open(os.path.join(CONVERT, "quadrants.jpg")) as file:
        turned = file.convert("RGB").rotate(-90, expand=True)
    cases.append(case("orientation baked", "../convert/quadrants.jpg", [], turned, step=6))
    cases.append(
        case(
            "orientation baked, then cropped",
            "../convert/quadrants.jpg",
            [{"op": "crop", "left": 0, "top": 0, "width": 24, "height": 32}],
            turned,
            step=4,
        )
    )
    # White and black over the clear half, black over the opaque half: every box opaque.
    over_clear = [
        {"op": "redact", "left": 2, "top": 2, "width": 12, "height": 14, "colour": number("white")},
        {"op": "redact", "left": 2, "top": 18, "width": 12, "height": 12, "colour": number("black")},
        {"op": "redact", "left": 18, "top": 2, "width": 12, "height": 28, "colour": number("black")},
    ]
    cases.append(
        case(
            "a redaction over transparency is opaque",
            "clear.png",
            over_clear,
            clear,
            solid=[
                {"left": 2, "top": 2, "width": 12, "height": 14, "rgb": [255, 255, 255]},
                {"left": 2, "top": 18, "width": 12, "height": 12, "rgb": [0, 0, 0]},
                {"left": 18, "top": 2, "width": 12, "height": 28, "rgb": [0, 0, 0]},
            ],
        )
    )

    # A box and a line turned about their middles: points on each side's middle and along the line, and at two
    # corners of the box as it was before the turn, where there is nothing of it now.
    tilted = {"op": "box", "left": 28, "top": 20, "width": 40, "height": 24, "colour": number("red"), "stroke": 6, "angle": 450}
    drawn = case("a box turned 45 degrees", "grid.png", [tilted], source, step=14, marks=[(14, 2, 82, 62)])
    sides = [spun(p, (48, 32), 450) for p in ((48, 20), (48, 44), (28, 32), (68, 32))]
    drawn["points"] += stroke_points("", [], [(math.floor(x), math.floor(y)) for x, y in sides], PALETTE["red"])
    drawn["points"] += [{"x": x, "y": y, "rgb": list(CELLS[(y // CELL_H) * 4 + x // CELL_W])} for x, y in ((68, 20), (28, 44))]
    cases.append(drawn)
    tilted = {"op": "highlight", "points": [[18, 32], [78, 32]], "colour": number("blue"), "stroke": 12, "angle": 200}
    drawn = case("a highlight turned 20 degrees", "grid.png", [tilted], source, step=14, marks=[(8, 8, 88, 56)])
    for x in (30, 60):
        at = tuple(math.floor(v) for v in spun((x, 32), (48, 32), 200))
        under = CELLS[(at[1] // CELL_H) * 4 + at[0] // CELL_W]
        drawn["points"].append(
            {"x": at[0], "y": at[1], "rgb": [round(HIGHLIGHT_ALPHA * c + (1 - HIGHLIGHT_ALPHA) * u) for c, u in zip(PALETTE["blue"], under)]}
        )
    cases.append(drawn)

    # Colours from the picker, on the colour grid, on a grey image and on a CMYK one.
    own = [
        {"op": "redact", "left": 6, "top": 4, "width": 30, "height": 24, "colour": PLUM},
        {"op": "box", "left": 48, "top": 8, "width": 36, "height": 20, "colour": TEAL, "stroke": 6, "angle": 0},
        {"op": "highlight", "points": [[8, 48], [88, 48]], "colour": PLUM, "stroke": 12, "angle": 0},
    ]

    def over(colour, under):
        return [round(HIGHLIGHT_ALPHA * c + (1 - HIGHLIGHT_ALPHA) * u) for c, u in zip(rgb(colour), under)]

    plum_box = [{"left": 6, "top": 4, "width": 30, "height": 24, "rgb": list(rgb(PLUM))}]
    on_box = [(66, 8), (66, 28), (48, 18), (84, 18)]
    drawn = case("colours from the picker", "grid.png", own, source, step=14, marks=[(40, 0, 96, 64), (0, 38, 96, 58)], solid=plum_box)
    drawn["points"] += stroke_points("", [], on_box, rgb(TEAL))
    drawn["points"] += [{"x": x, "y": 46, "rgb": over(PLUM, CELLS[2 * 4 + x // CELL_W])} for x in (12, 36, 60)]
    cases.append(drawn)
    for name, file, paper in [
        ("on a grey image", "grey.png", (200, 200, 200)),
        ("on a grey image with a profile of its own", "grey-linear.png", (188, 188, 188)),
        ("on a CMYK image", "cmyk.jpg", (255, 255, 255)),
    ]:
        flat_source = Image.new("RGB", (96, 64), paper)
        solid = plum_box if file.endswith(".png") else [{"left": 10, "top": 8, "width": 22, "height": 16, "rgb": list(rgb(PLUM)), "near": 28}]
        # Right of the CMYK image's block of ink nothing is stated: what black ink is in sRGB is the profile's business.
        drawn = case(f"colours from the picker, {name}", file, own, flat_source, step=20, marks=[(42, 0, 96, 64), (0, 38, 96, 58)], solid=solid)
        drawn["points"] += stroke_points("", [], on_box[:3], rgb(TEAL))
        drawn["points"] += [{"x": x, "y": 48, "rgb": over(PLUM, paper)} for x in (20, 40, 60)]
        cases.append(drawn)
    # One redaction alone on each: the fill itself makes the colour, with no mark to have done it.
    cases.append(
        case("a redaction of a chosen colour on a grey image", "grey.png", own[:1], Image.new("RGB", (96, 64), (200, 200, 200)), step=20, solid=plum_box)
    )
    cases.append(
        case("a redaction of a chosen colour on a grey image with a profile of its own", "grey-linear.png", own[:1], Image.new("RGB", (96, 64), (188, 188, 188)), step=20, solid=plum_box)
    )
    # And a plain grey, which such an image could hold, but not by the same number: 128 there is sRGB's 188.
    cases.append(
        case(
            "a mid-grey redaction on a grey image with a profile of its own", "grey-linear.png", [{**own[0], "colour": 0x808080}],
            Image.new("RGB", (96, 64), (188, 188, 188)), step=20, solid=[{**plum_box[0], "rgb": [128, 128, 128]}],
        )
    )

    sizes = [
        (96, 64, [], {"width": 96, "height": 64}),
        (96, 64, [{"op": "rotate", "turns": 1}], {"width": 64, "height": 96}),
        (96, 64, [{"op": "rotate", "turns": 2}], {"width": 96, "height": 64}),
        (96, 64, [{"op": "rotate", "turns": 4}], None),
        (96, 64, [{"op": "rotate", "turns": 0}], None),
        (96, 64, [{"op": "crop", "left": 0, "top": 0, "width": 96, "height": 64}], {"width": 96, "height": 64}),
        (96, 64, [{"op": "crop", "left": 1, "top": 0, "width": 96, "height": 64}], None),
        (96, 64, [{"op": "crop", "left": 0, "top": 0, "width": 0, "height": 10}], None),
        (96, 64, [{"op": "rotate", "turns": 1}, {"op": "crop", "left": 0, "top": 0, "width": 64, "height": 96}], {"width": 64, "height": 96}),
        (96, 64, [{"op": "rotate", "turns": 1}, {"op": "crop", "left": 0, "top": 0, "width": 96, "height": 64}], None),
        (96, 64, [{"op": "resize", "width": 48, "height": 32}], {"width": 48, "height": 32}),
        (96, 64, [{"op": "resize", "width": 97, "height": 64}], None),
        (96, 64, [{"op": "resize", "width": 0, "height": 1}], None),
        (96, 64, [{"op": "redact", "left": 90, "top": 60, "width": 6, "height": 4, "colour": number("black")}], {"width": 96, "height": 64}),
        (96, 64, [{"op": "redact", "left": 90, "top": 60, "width": 7, "height": 4, "colour": number("black")}], None),
        (96, 64, [{"op": "flip", "direction": "vertical"}, {"op": "crop", "left": 10, "top": 10, "width": 5, "height": 6}, {"op": "rotate", "turns": 3}], {"width": 6, "height": 5}),
        # Annotations may run past the edge (they are clipped where they are drawn).
        (96, 64, [{"op": "box", "left": -20, "top": -20, "width": 200, "height": 200, "colour": number("red"), "stroke": 4, "angle": 0}], {"width": 96, "height": 64}),
        (96, 64, [{"op": "box", "left": 0, "top": 0, "width": 10, "height": 10, "colour": number("red"), "stroke": 0, "angle": 0}], None),
        (96, 64, [{"op": "text", "x": 4, "y": 4, "text": "", "colour": number("red"), "size": 12, "angle": 0, "mirrored": False}], None),
        (96, 64, [{"op": "highlight", "points": [], "colour": number("yellow"), "stroke": 8, "angle": 0}], None),
        # Any 24-bit colour, and nothing past it: a colour that could carry an alpha is refused.
        (96, 64, [{"op": "redact", "left": 0, "top": 0, "width": 4, "height": 4, "colour": PLUM}], {"width": 96, "height": 64}),
        (96, 64, [{"op": "redact", "left": 0, "top": 0, "width": 4, "height": 4, "colour": 0x1000000}], None),
        (96, 64, [{"op": "arrow", "x1": 0, "y1": 0, "x2": 9, "y2": 9, "colour": 0xFF7C5CBF, "stroke": 4}], None),
        (96, 64, [{"op": "box", "left": 0, "top": 0, "width": 9, "height": 9, "colour": 0x1000000, "stroke": 4, "angle": 0}], None),
        (96, 64, [{"op": "highlight", "points": [[1, 1]], "colour": 0x1000000, "stroke": 4, "angle": 0}], None),
        (96, 64, [{"op": "text", "x": 1, "y": 1, "text": "Hi", "colour": 0x1000000, "size": 12, "angle": 0, "mirrored": False}], None),
        # An angle is whole tenths of a degree under a turn; a text is lines, with no other control characters.
        (96, 64, [marks_table.box(0, 0, 9, 9, angle=3599)], {"width": 96, "height": 64}),
        (96, 64, [marks_table.box(0, 0, 9, 9, angle=3600)], None),
        (96, 64, [marks_table.line([(1, 1)], angle=3600)], None),
        (96, 64, [marks_table.text(1, 1, angle=3600)], None),
        (96, 64, [marks_table.text(1, 1, "two\nlines")], {"width": 96, "height": 64}),
        (96, 64, [marks_table.text(1, 1, "\n" * 49)], {"width": 96, "height": 64}),
        (96, 64, [marks_table.text(1, 1, "\n" * 50)], None),
        (96, 64, [marks_table.text(1, 1, "a\rb")], None),
        (96, 64, [marks_table.text(1, 1, "a\tb")], None),
        (96, 64, [marks_table.text(1, 1, "a\u0085b")], None),
    ]
    for width, height, ops, out in sizes:
        assert size_after(width, height, ops) == out or any(op["op"] in ("box", "text", "highlight") or op.get("colour", 0) > 0xFFFFFF for op in ops), ops

    names = [
        ("IMG_0001.HEIC", "none", "IMG_0001.jpg"),
        ("IMG_0001.HEIC", "redacted", "IMG_0001 (redacted).jpg"),
        ("IMG_0001.HEIC", "no-location", "IMG_0001 (no location).jpg"),
        ("IMG_0001.heif", "none", "IMG_0001.jpg"),
        ("photo.png", "redacted", "photo (redacted).png"),
        ("photo.png", "no-location", "photo (no location).png"),
        ("photo.png", "none", None),
        ("Photo.JPEG", "redacted", "Photo (redacted).JPEG"),
        ("scan.webp", "redacted", "scan (redacted).webp"),
        ("no extension", "redacted", "no extension (redacted)"),
        ("  spaced .jpg", "redacted", "spaced (redacted).jpg"),
        (".jpg", "redacted", ".jpg (redacted)"),
        (" .png", "redacted", "Image (redacted).png"),
        ("é.heic", "none", "é.jpg"),
    ]
    table = {
        "palette": {
            "colours": [{"name": name.capitalize(), "colour": number(name)} for name in PALETTE],
            "highlightAlpha": HIGHLIGHT_ALPHA,
        },
        "names": [{"source": s, "kind": "heic" if s.lower().endswith((".heic", ".heif")) else "same", "mark": m, "out": o} for s, m, o in names],
        "sizes": [{"width": w, "height": h, "ops": ops, "out": out} for w, h, ops, out in sizes],
        "pixels": cases,
        "locations": locations(),
        "animated": animations(),
    }
    with open(os.path.join(HERE, "edit.json"), "w") as file:
        json.dump(table, file, indent=1, ensure_ascii=False)
        file.write("\n")
    # The repository's own layout, so a change shows as what changed: bunx oxfmt e2e/fixtures/images/edit/edit.json
    marks_table.write(os.path.join(HERE, "marks.json"))
    crop_table.write(os.path.join(HERE, "crop.json"))


main()
