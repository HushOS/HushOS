"""Motion-photo fixtures for cleaning (docs/editing-design.md, "As built: cleaned share copies").

A motion photo is a JPEG a phone wrote with a short video after the picture: cleaning it would
keep the still and lose the video, so no client may clean or replace one. Built from
quadrants.jpg, each with a tiny MP4 (an ftyp box and an empty mdat) after the picture:

- motion-google.jpg: as a Pixel writes one, XMP naming it (GCamera:MotionPhoto="1"), the video
  appended after the JPEG's end.
- motion-microvideo.jpg: the older Pixel form, XMP GCamera:MicroVideo="1", the video appended.
- motion-samsung.jpg: as a Samsung phone writes one, no XMP, a trailer marked MotionPhoto_Data
  and the video after it.
- motion-off.jpg: XMP saying it is not one (GCamera:MotionPhoto="0") and no video: a still,
  which must still be cleaned.

Run: python3 -I make_motion.py
"""

import struct

STILL = open("quadrants.jpg", "rb").read()
assert STILL[:2] == b"\xff\xd8" and STILL[-2:] == b"\xff\xd9"

XMP_HEAD = b"http://ns.adobe.com/xap/1.0/\x00"


def xmp(attributes: str) -> bytes:
    packet = (
        '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF '
        'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        '<rdf:Description rdf:about="" xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" '
        f"{attributes}/></rdf:RDF></x:xmpmeta>"
    ).encode()
    body = XMP_HEAD + packet
    return b"\xff\xe1" + struct.pack(">H", len(body) + 2) + body


def with_segment(segment: bytes) -> bytes:
    # After SOI and the JFIF APP0, as cameras place it.
    app0_end = 2 + 2 + struct.unpack(">H", STILL[4:6])[0]
    return STILL[:app0_end] + segment + STILL[app0_end:]


def mp4() -> bytes:
    ftyp = struct.pack(">I", 24) + b"ftypmp42" + struct.pack(">I", 0) + b"isommp42"
    mdat = struct.pack(">I", 16) + b"mdat" + b"\x00" * 8
    return ftyp + mdat


open("motion-google.jpg", "wb").write(
    with_segment(xmp('GCamera:MotionPhoto="1" GCamera:MotionPhotoVersion="1"')) + mp4()
)
open("motion-microvideo.jpg", "wb").write(
    with_segment(xmp('GCamera:MicroVideo="1" GCamera:MicroVideoVersion="1"')) + mp4()
)
open("motion-samsung.jpg", "wb").write(STILL + b"MotionPhoto_Data" + mp4())
open("motion-off.jpg", "wb").write(with_segment(xmp('GCamera:MotionPhoto="0"')))
