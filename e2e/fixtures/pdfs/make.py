"""
The PDF tools fixtures of docs/file-tools-design.md, feature (c): small PDFs written byte by byte
here, never through a PDF library that would repair or normalise them. The web's engine
(@cantoo/pdf-lib, apps/web/src/lib/pdf-tools/structure.ts) and the core's (lopdf,
crates/hushos-core/src/tools/pdf_tools.rs) are both held to expected.json: the same page count,
order, sizes and /Rotate, the same refusal, the same warnings, for every file and every
operation listed there.

What each file and each operation must give is worked out here from what this script wrote (the
page sizes and rotations it chose, the pages an operation names), not by either engine.

Every page draws its own number and a canary string. The canary lets the end-to-end tests check
that no plaintext of a source reaches storage; the Info dictionary's canary lets every test check
that no output carries the source's document information (an output has no Info at all).

    python3 -I e2e/fixtures/pdfs/make.py

Deterministic: running it again rewrites the same bytes.
"""

import hashlib
import json
import os
import struct
import sys
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))

CANARY = "HUSHOS-CANARY-PDF-5b1e"
INFO_CANARY = "HUSHOS-CANARY-INFO-c37a"
# A fixed file identifier: the encrypted fixture's key is derived from it.
FILE_ID = bytes.fromhex("8f1c2a7d4b5e6f708192a3b4c5d6e7f8")

LETTER = (612, 792)
A4 = (595, 842)
SMALL = (400, 600)
WIDE = (720, 405)

# Fill colours per page number, so a rendered page says which page it is.
COLOURS = [(0.85, 0.1, 0.1), (0.1, 0.6, 0.2), (0.1, 0.2, 0.85), (0.9, 0.7, 0.1), (0.5, 0.1, 0.6)]


def content(number, size):
    r, g, b = COLOURS[(number - 1) % len(COLOURS)]
    w, h = size
    return (
        f"{r} {g} {b} rg 36 36 {w - 72} {h / 3:.0f} re f\n"
        f"0 0 0 rg BT /F1 24 Tf 48 {h - 96} Td (Page {number}) Tj ET\n"
        f"BT /F1 9 Tf 48 {h - 120} Td ({CANARY}) Tj ET\n"
    ).encode()


def stream(dictionary, data):
    return b"<< " + dictionary + b" /Length " + str(len(data)).encode() + b" >>\nstream\n" + data + b"\nendstream"


class Pdf:
    """Objects by number, written in order with a classic cross-reference table."""

    def __init__(self, version="1.7"):
        self.version = version
        self.objects = {}

    def add(self, number, body):
        self.objects[number] = body if isinstance(body, bytes) else body.encode()

    def body(self):
        out = bytearray(f"%PDF-{self.version}\n%\xe2\xe3\xcf\xd3\n".encode("latin-1"))
        offsets = {}
        for number in sorted(self.objects):
            offsets[number] = len(out)
            out += f"{number} 0 obj\n".encode() + self.objects[number] + b"\nendobj\n"
        return out, offsets

    def write(self, trailer):
        out, offsets = self.body()
        size = max(self.objects) + 1
        xref = len(out)
        out += f"xref\n0 {size}\n0000000000 65535 f \n".encode()
        for number in range(1, size):
            if number in offsets:
                out += f"{offsets[number]:010} 00000 n \n".encode()
            else:
                out += b"0000000000 65535 f \n"
        out += f"trailer\n<< /Size {size} {trailer} >>\nstartxref\n{xref}\n%%EOF\n".encode()
        return bytes(out)


FONT = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
INFO = f"<< /Title ({INFO_CANARY}) /Producer (HushOS fixtures) /CreationDate (D:20260101000000Z) >>"


def simple(pages, *, page_extra=None, catalog_extra="", tree_extra="", first=10):
    """Catalog 1, page tree 2, font 3, info 4; each page and its content from `first` on."""
    pdf = Pdf()
    kids = []
    number = first
    for index, size in enumerate(pages):
        page, data = number, number + 1
        number += 2
        kids.append(page)
        extra = (page_extra or {}).get(index, "")
        pdf.add(
            page,
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {size[0]} {size[1]}] "
            f"/Resources << /Font << /F1 3 0 R >> >> /Contents {data} 0 R{extra} >>",
        )
        pdf.add(data, stream(b"", content(index + 1, size)))
    pdf.add(1, f"<< /Type /Catalog /Pages 2 0 R{catalog_extra} >>")
    pdf.add(2, f"<< /Type /Pages /Kids [{' '.join(f'{k} 0 R' for k in kids)}] /Count {len(kids)}{tree_extra} >>")
    pdf.add(3, FONT)
    pdf.add(4, INFO)
    return pdf, number


def page_entry(size, rotate=0):
    return {"width": size[0], "height": size[1], "rotate": rotate}


# ---------------------------------------------------------------------------------------------
# The files
# ---------------------------------------------------------------------------------------------


def plain():
    sizes = [LETTER, A4, SMALL]
    pdf, _ = simple(sizes)
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry(s) for s in sizes]


def rotated():
    """Page 1 inherits /Rotate 180 from the page tree; page 2 sets its own 90 (over the tree's)."""
    sizes = [LETTER, WIDE]
    pdf, _ = simple(sizes, page_extra={1: " /Rotate 90"}, tree_extra=" /Rotate 180")
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry(LETTER, 180), page_entry(WIDE, 90)]


def nested():
    """A page tree two levels deep, the MediaBox and Resources inherited from the middle node."""
    pdf = Pdf()
    pdf.add(1, "<< /Type /Catalog /Pages 2 0 R >>")
    pdf.add(2, "<< /Type /Pages /Kids [5 0 R 12 0 R] /Count 3 >>")
    pdf.add(3, FONT)
    pdf.add(4, INFO)
    pdf.add(
        5,
        f"<< /Type /Pages /Parent 2 0 R /Kids [10 0 R 14 0 R] /Count 2 /MediaBox [0 0 {A4[0]} {A4[1]}] "
        "/Resources << /Font << /F1 3 0 R >> >> /Rotate 270 >>",
    )
    pdf.add(10, "<< /Type /Page /Parent 5 0 R /Contents 11 0 R >>")
    pdf.add(11, stream(b"", content(1, A4)))
    pdf.add(14, "<< /Type /Page /Parent 5 0 R /Contents 15 0 R /Rotate -90 >>")
    pdf.add(15, stream(b"", content(2, A4)))
    pdf.add(
        12,
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {SMALL[0]} {SMALL[1]}] "
        "/Resources << /Font << /F1 3 0 R >> >> /Contents 13 0 R >>",
    )
    pdf.add(13, stream(b"", content(3, SMALL)))
    # -90 is 270, read the same by every engine.
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry(A4, 270), page_entry(A4, 270), page_entry(SMALL)]


def signed():
    """A signature field whose value has a /ByteRange: a warning, never a refusal."""
    sizes = [LETTER]
    pdf, n = simple(
        sizes,
        page_extra={0: f" /Annots [{30} 0 R]"},
        catalog_extra=" /AcroForm << /Fields [30 0 R] /SigFlags 3 >>",
    )
    pdf.add(
        30,
        "<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /Rect [0 0 0 0] /F 132 /P 10 0 R /V 31 0 R >>",
    )
    pdf.add(
        31,
        "<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached "
        "/ByteRange [0 1024 2048 512] /Contents <" + "00" * 64 + "> /M (D:20260101000000Z) >>",
    )
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry(s) for s in sizes]


def unsigned_field():
    """An empty signature field (no value, so no /ByteRange): a form, not a signature."""
    sizes = [LETTER]
    pdf, _ = simple(sizes, catalog_extra=" /AcroForm << /Fields [30 0 R] >>")
    pdf.add(30, "<< /FT /Sig /T (Sign here) /Kids [31 0 R] >>")
    # The kid inherits /FT /Sig from its parent and has a value, but the value has no /ByteRange.
    pdf.add(31, "<< /Type /Annot /Subtype /Widget /Parent 30 0 R /Rect [0 0 0 0] /V << /Type /Sig >> >>")
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry(s) for s in sizes]


def outline_form():
    """Bookmarks and a text field."""
    sizes = [LETTER, LETTER]
    pdf, _ = simple(
        sizes,
        page_extra={0: " /Annots [40 0 R]"},
        catalog_extra=" /Outlines 30 0 R /AcroForm << /Fields [40 0 R] >>",
    )
    pdf.add(30, "<< /Type /Outlines /First 31 0 R /Last 32 0 R /Count 2 >>")
    pdf.add(31, "<< /Title (One) /Parent 30 0 R /Next 32 0 R /Dest [10 0 R /Fit] >>")
    pdf.add(32, "<< /Title (Two) /Parent 30 0 R /Prev 31 0 R /Dest [12 0 R /Fit] >>")
    pdf.add(
        40,
        "<< /Type /Annot /Subtype /Widget /FT /Tx /T (Name) /V (Ada) /Rect [72 72 300 96] /P 10 0 R >>",
    )
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry(s) for s in sizes]


# --- Encryption (the standard security handler, revision 3, RC4 128-bit, empty user password) --

PAD = bytes.fromhex("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a")


def rc4(key, data):
    s = list(range(256))
    j = 0
    for i in range(256):
        j = (j + s[i] + key[i % len(key)]) % 256
        s[i], s[j] = s[j], s[i]
    out = bytearray()
    i = j = 0
    for byte in data:
        i = (i + 1) % 256
        j = (j + s[i]) % 256
        s[i], s[j] = s[j], s[i]
        out.append(byte ^ s[(s[i] + s[j]) % 256])
    return bytes(out)


def padded(password):
    return (password + PAD)[:32]


def owner_value(owner, user):
    key = hashlib.md5(padded(owner)).digest()
    for _ in range(50):
        key = hashlib.md5(key).digest()
    value = rc4(key, padded(user))
    for i in range(1, 20):
        value = rc4(bytes(b ^ i for b in key), value)
    return value


def file_key(user, o, p):
    digest = hashlib.md5(padded(user) + o + struct.pack("<i", p) + FILE_ID).digest()
    for _ in range(50):
        digest = hashlib.md5(digest).digest()
    return digest


def user_value(key):
    value = rc4(key, hashlib.md5(PAD + FILE_ID).digest())
    for i in range(1, 20):
        value = rc4(bytes(b ^ i for b in key), value)
    return value + bytes(16)


def object_key(key, number):
    return hashlib.md5(key + struct.pack("<I", number)[:3] + b"\x00\x00").digest()[:16]


def encrypted(extra=None, encrypt_key="/Encrypt"):
    """`extra` objects go in beside the rest, in the table; `encrypt_key` is how the trailer spells /Encrypt
    (None for no password at all: the same file otherwise)."""
    sizes = [LETTER, A4]
    p = -3904  # print and copy refused: the kind of PDF people meet
    o = owner_value(b"owner-secret", b"")
    key = file_key(b"", o, p)
    pdf = Pdf()
    pdf.add(1, "<< /Type /Catalog /Pages 2 0 R >>")
    pdf.add(2, "<< /Type /Pages /Kids [10 0 R 12 0 R] /Count 2 >>")
    pdf.add(3, FONT)
    for index, (page, size) in enumerate(zip((10, 12), sizes)):
        pdf.add(
            page,
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {size[0]} {size[1]}] "
            f"/Resources << /Font << /F1 3 0 R >> >> /Contents {page + 1} 0 R >>",
        )
        pdf.add(page + 1, stream(b"", rc4(object_key(key, page + 1), content(index + 1, size))))
    pdf.add(
        20,
        f"<< /Filter /Standard /V 2 /R 3 /Length 128 /P {p} /O <{o.hex()}> /U <{user_value(key).hex()}> >>",
    )
    for number, body in (extra or {}).items():
        pdf.add(number, body)
    password = f" {encrypt_key} 20 0 R" if encrypt_key else ""
    trailer = f"/Root 1 0 R{password} /ID [<{FILE_ID.hex()}> <{FILE_ID.hex()}>]"
    return pdf.write(trailer), [page_entry(s) for s in sizes]


def object_streams():
    """PDF 1.5: every dictionary in one object stream, a cross-reference stream, no table."""
    sizes = [A4, LETTER, WIDE]
    loose = {}  # objects outside the stream: the content streams
    packed = {}  # objects inside it
    packed[1] = "<< /Type /Catalog /Pages 2 0 R >>"
    packed[2] = "<< /Type /Pages /Kids [10 0 R 12 0 R 14 0 R] /Count 3 >>"
    packed[3] = FONT
    packed[4] = INFO
    for index, size in enumerate(sizes):
        page = 10 + index * 2
        packed[page] = (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {size[0]} {size[1]}] "
            f"/Resources << /Font << /F1 3 0 R >> >> /Contents {page + 1} 0 R"
            + (" /Rotate 90" if index == 2 else "")
            + " >>"
        )
        loose[page + 1] = stream(b"", content(index + 1, size))
    objstm_number = 20
    xref_number = 21
    header = []
    body = bytearray()
    for number in sorted(packed):
        header.append(f"{number} {len(body)}")
        body += packed[number].encode() + b"\n"
    head = (" ".join(header) + "\n").encode()
    data = zlib.compress(head + bytes(body), 9)
    out = bytearray(b"%PDF-1.5\n%\xe2\xe3\xcf\xd3\n")
    offsets = {}
    for number in sorted(loose):
        offsets[number] = len(out)
        out += f"{number} 0 obj\n".encode() + loose[number] + b"\nendobj\n"
    offsets[objstm_number] = len(out)
    out += f"{objstm_number} 0 obj\n".encode()
    out += stream(f"/Type /ObjStm /N {len(packed)} /First {len(head)} /Filter /FlateDecode".encode(), data)
    out += b"\nendobj\n"
    size = xref_number + 1
    rows = bytearray()
    index_in_stream = {number: i for i, number in enumerate(sorted(packed))}
    xref_offset = len(out)
    for number in range(size):
        if number == 0:
            rows += struct.pack(">BIH", 0, 0, 65535)
        elif number in packed:
            rows += struct.pack(">BIH", 2, objstm_number, index_in_stream[number])
        elif number in offsets:
            rows += struct.pack(">BIH", 1, offsets[number], 0)
        elif number == xref_number:
            rows += struct.pack(">BIH", 1, xref_offset, 0)
        else:
            rows += struct.pack(">BIH", 0, 0, 0)
    out += f"{xref_number} 0 obj\n".encode()
    out += stream(
        f"/Type /XRef /Size {size} /W [1 4 2] /Root 1 0 R /Info 4 0 R /Filter /FlateDecode".encode(),
        zlib.compress(bytes(rows), 9),
    )
    out += f"\nendobj\nstartxref\n{xref_offset}\n%%EOF\n".encode()
    return bytes(out), [page_entry(A4), page_entry(LETTER), page_entry(WIDE, 90)]


def incremental():
    """Two pages, then an update appended after %%EOF: page 1 turned to 270 and a third page added."""
    sizes = [LETTER, A4]
    pdf, _ = simple(sizes)
    base = pdf.write("/Root 1 0 R /Info 4 0 R")
    prev = int(base.rsplit(b"startxref\n", 1)[1].split(b"\n")[0])
    out = bytearray(base)
    updates = {
        10: f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {LETTER[0]} {LETTER[1]}] "
        "/Resources << /Font << /F1 3 0 R >> >> /Contents 11 0 R /Rotate 270 >>",
        2: "<< /Type /Pages /Kids [10 0 R 12 0 R 14 0 R] /Count 3 >>",
        14: f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {SMALL[0]} {SMALL[1]}] "
        "/Resources << /Font << /F1 3 0 R >> >> /Contents 15 0 R >>",
        15: stream(b"", content(3, SMALL)).decode("latin-1"),
    }
    offsets = {}
    for number in sorted(updates):
        offsets[number] = len(out)
        out += f"{number} 0 obj\n".encode() + updates[number].encode("latin-1") + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 1\n0000000000 65535 f \n"
    for number in sorted(offsets):
        out += f"{number} 1\n{offsets[number]:010} 00000 n \n".encode()
    out += f"trailer\n<< /Size 16 /Root 1 0 R /Info 4 0 R /Prev {prev} >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out), [page_entry(LETTER, 270), page_entry(A4), page_entry(SMALL)]


def damaged():
    """Cut off inside the first page's content: no catalog, no page tree, nothing to recover."""
    data, _ = plain()
    cut = data.index(b"stream\n") + 40
    return data[:cut], None


def truncated_tail():
    """The cross-reference table and trailer lost: every object is still there to be found."""
    data, pages = plain()
    return data[: data.rindex(b"xref\n")], pages


def tree_cycle():
    """The page tree points back at itself: refused, never walked forever."""
    pdf = Pdf()
    pdf.add(1, "<< /Type /Catalog /Pages 2 0 R >>")
    pdf.add(2, "<< /Type /Pages /Kids [5 0 R] /Count 1 >>")
    pdf.add(3, FONT)
    pdf.add(5, "<< /Type /Pages /Parent 2 0 R /Kids [10 0 R 2 0 R] /Count 1 >>")
    pdf.add(
        10,
        f"<< /Type /Page /Parent 5 0 R /MediaBox [0 0 {LETTER[0]} {LETTER[1]}] "
        "/Resources << /Font << /F1 3 0 R >> >> /Contents 11 0 R >>",
    )
    pdf.add(11, stream(b"", content(1, LETTER)))
    return pdf.write("/Root 1 0 R"), None


def reference_cycle():
    """Resources that reach themselves through references, and a /Parent loop above the page:
    copying the page must stop at objects already copied, and inheritance at nodes already seen."""
    pdf = Pdf()
    pdf.add(1, "<< /Type /Catalog /Pages 2 0 R >>")
    pdf.add(2, f"<< /Type /Pages /Kids [10 0 R] /Count 1 /Parent 6 0 R /MediaBox [0 0 {A4[0]} {A4[1]}] >>")
    pdf.add(6, "<< /Type /Pages /Parent 2 0 R /Kids [] /Count 0 >>")
    pdf.add(3, FONT)
    pdf.add(7, "<< /Font << /F1 3 0 R >> /Hush 8 0 R >>")
    pdf.add(8, "<< /Back 7 0 R /Self 8 0 R >>")
    pdf.add(10, "<< /Type /Page /Parent 2 0 R /Resources 7 0 R /Contents 11 0 R >>")
    pdf.add(11, stream(b"", content(1, A4)))
    return pdf.write("/Root 1 0 R"), [page_entry(A4)]


def deep_tree():
    """300 page tree nodes, one inside the next: past the walk's depth bound of 256."""
    pdf = Pdf()
    depth = 300
    pdf.add(1, "<< /Type /Catalog /Pages 100 0 R >>")
    pdf.add(3, FONT)
    for level in range(depth):
        number = 100 + level
        child = number + 1 if level < depth - 1 else 10
        parent = f" /Parent {number - 1} 0 R" if level else ""
        pdf.add(number, f"<< /Type /Pages{parent} /Kids [{child} 0 R] /Count 1 >>")
    pdf.add(
        10,
        f"<< /Type /Page /Parent {100 + depth - 1} 0 R /MediaBox [0 0 {LETTER[0]} {LETTER[1]}] "
        "/Resources << /Font << /F1 3 0 R >> >> /Contents 11 0 R >>",
    )
    pdf.add(11, stream(b"", content(1, LETTER)))
    return pdf.write("/Root 1 0 R"), None


def deep_array():
    """The only page's dictionary holds arrays nested 50,000 deep: no parser may recurse into it."""
    pdf = Pdf()
    pdf.add(1, "<< /Type /Catalog /Pages 2 0 R >>")
    pdf.add(2, "<< /Type /Pages /Kids [10 0 R] /Count 1 >>")
    pdf.add(3, FONT)
    deep = "[" * 50_000 + "]" * 50_000
    pdf.add(
        10,
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {LETTER[0]} {LETTER[1]}] "
        f"/Resources << /Font << /F1 3 0 R >> >> /Contents 11 0 R /Deep {deep} >>",
    )
    pdf.add(11, stream(b"", content(1, LETTER)))
    return pdf.write("/Root 1 0 R"), None


def layered(base_off=False):
    """Two optional content groups, "Shown" and "Hidden", the second switched off: a blue square in
    the first, a red one in the second. Copying a page must keep the second hidden."""
    sizes = [LETTER]
    pdf, _ = simple(sizes, catalog_extra=" /OCProperties 22 0 R")
    layers = (
        "q /OC /L1 BDC 0 0 1 rg 72 400 100 100 re f EMC "
        "/OC /L2 BDC 1 0 0 rg 300 400 100 100 re f EMC Q\n"
    ).encode()
    pdf.add(
        10,
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {LETTER[0]} {LETTER[1]}] "
        "/Resources << /Font << /F1 3 0 R >> /Properties << /L1 20 0 R /L2 21 0 R >> >> /Contents [11 0 R 12 0 R] >>",
    )
    pdf.add(12, stream(b"", layers))
    pdf.add(20, "<< /Type /OCG /Name (Shown) >>")
    pdf.add(21, "<< /Type /OCG /Name (Hidden) >>")
    config = "<< /BaseState /OFF /ON [20 0 R] /Order [20 0 R 21 0 R] >>" if base_off else "<< /OFF [21 0 R] /Order [20 0 R 21 0 R] >>"
    pdf.add(22, f"<< /OCGs [20 0 R 21 0 R] /D {config} >>")
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry(s) for s in sizes]


def layered_base_off():
    return layered(base_off=True)


def null_inherited():
    """The page's own /Resources and /MediaBox are null: both are its tree's, A4 and the font."""
    pdf, _ = simple([LETTER], tree_extra=f" /MediaBox [0 0 {A4[0]} {A4[1]}] /Resources << /Font << /F1 3 0 R >> >>")
    pdf.add(10, "<< /Type /Page /Parent 2 0 R /MediaBox null /Resources null /CropBox null /Contents 11 0 R >>")
    pdf.add(11, stream(b"", content(1, A4)))
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry(A4)]


def null_indirect():
    """The page's own /MediaBox and /Resources are references to null, its /CropBox a reference to
    nothing: each is absent, so the tree's A4 and font are the page's."""
    pdf, _ = simple([LETTER], tree_extra=f" /MediaBox [0 0 {A4[0]} {A4[1]}] /Resources << /Font << /F1 3 0 R >> >>")
    pdf.add(10, "<< /Type /Page /Parent 2 0 R /MediaBox 20 0 R /Resources 21 0 R /CropBox 29 0 R /Contents 11 0 R >>")
    pdf.add(11, stream(b"", content(1, A4)))
    pdf.add(20, "null")
    pdf.add(21, "null")
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry(A4)]


def cropped():
    """What a reader shows is the CropBox clipped to the MediaBox. Page 1 is cropped inside Letter
    (its corners written in reverse), page 2 inherits a CropBox from its tree that runs past its A4
    MediaBox, page 3's CropBox misses its MediaBox altogether (so the MediaBox is shown)."""
    pdf, _ = simple(
        [LETTER, A4, SMALL],
        page_extra={0: " /CropBox [576 756 36 36]", 2: " /CropBox [1000 1000 1200 1200]"},
        tree_extra=" /CropBox [-100 -100 400 300]",
    )
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry((540, 720)), page_entry((400, 300)), page_entry(SMALL)]


MiB = 1024 * 1024


def bomb(sizes):
    """A plain one-page PDF beside object streams that each unpack to `sizes` MiB: a header, one
    null, and spaces, deflated twice so the file stays small."""
    pdf, _ = simple([LETTER])
    for index, size in enumerate(sizes):
        head = f"{90 + index} 0\n".encode()
        data = head + b"null" + b" " * (size * MiB)
        packed = zlib.compress(zlib.compress(data, 9), 9)
        pdf.add(
            30 + index,
            stream(f"/Type /ObjStm /N 1 /First {len(head)} /Filter [/FlateDecode /FlateDecode]".encode(), packed),
        )
    return pdf.write("/Root 1 0 R /Info 4 0 R"), None


def inflate_stream():
    """One object stream unpacking past 64 MiB: refused, never inflated whole."""
    return bomb([65])


def inflate_document():
    """Three object streams of 50 MiB each, every one within 64 MiB but past 128 MiB together."""
    return bomb([50, 50, 50])


def inflate_xref():
    """Three cross-reference streams in one /Prev chain, 50 MiB each unpacked (their rows, then zeros),
    deflated twice: every one within 64 MiB, past 128 MiB together."""
    pdf, _ = simple([LETTER])
    out, offsets = pdf.body()
    size = 23
    previous = None
    for number in (20, 21, 22):
        offsets[number] = len(out)
        rows = bytearray()
        for n in range(size):
            if n in offsets:
                rows += struct.pack(">BIH", 1, offsets[n], 0)
            else:
                rows += struct.pack(">BIH", 0, 0, 65535 if n == 0 else 0)
        data = bytes(rows) + bytes(50 * MiB - len(rows))
        prev = f" /Prev {previous}" if previous is not None else ""
        out += f"{number} 0 obj\n".encode()
        out += stream(
            f"/Type /XRef /Size {size} /W [1 4 2] /Root 1 0 R /Info 4 0 R{prev} /Filter [/FlateDecode /FlateDecode]".encode(),
            zlib.compress(zlib.compress(data, 9), 9),
        )
        out += b"\nendobj\n"
        previous = offsets[number]
    out += f"startxref\n{previous}\n%%EOF\n".encode()
    return bytes(out), None


def inflating_object_stream():
    """An object stream unpacking past 64 MiB (a header, one null, spaces), deflated twice."""
    head = b"90 0\n"
    packed = zlib.compress(zlib.compress(head + b"null" + b" " * (65 * MiB), 9), 9)
    return stream(f"/Type /ObjStm /N 1 /First {len(head)} /Filter [/FlateDecode /FlateDecode]".encode(), packed)


def encrypted_inflating():
    """A password (encrypted.pdf's) and an object stream unpacking past 64 MiB, in the table: the password
    is said. `inflating-control.pdf` is the same file without the password, and is too complex."""
    data, _ = encrypted(extra={30: inflating_object_stream()})
    return data, None


def inflating_control():
    data, _ = encrypted(extra={30: inflating_object_stream()}, encrypt_key=None)
    return data, None


def encrypted_escaped():
    """encrypted.pdf with its trailer's /Encrypt spelled /Encr#79pt, as a PDF name may be: still a password."""
    data, _ = encrypted(encrypt_key="/Encr#79pt")
    return data, None


def encrypted_xref_inflating():
    """Its trailer lives in a cross-reference stream naming /Encrypt, met after an object stream past 64 MiB:
    the password is still said, from the stream's dictionary, without unpacking anything more."""
    pdf, _ = simple([LETTER])
    pdf.add(20, "<< /Filter /Standard /V 2 /R 3 /Length 128 /P -3904 /O <" + "00" * 32 + "> /U <" + "00" * 32 + "> >>")
    pdf.add(30, inflating_object_stream())
    out, offsets = pdf.body()
    size = 32
    offset = len(out)
    rows = bytearray()
    for n in range(size):
        if n == 31:
            rows += struct.pack(">BIH", 1, offset, 0)
        elif n in offsets:
            rows += struct.pack(">BIH", 1, offsets[n], 0)
        else:
            rows += struct.pack(">BIH", 0, 0, 65535 if n == 0 else 0)
    out += b"31 0 obj\n"
    out += stream(
        f"/Type /XRef /Size {size} /W [1 4 2] /Root 1 0 R /Encrypt 20 0 R /ID [<{FILE_ID.hex()}> <{FILE_ID.hex()}>] /Filter /FlateDecode".encode(),
        zlib.compress(bytes(rows), 9),
    )
    out += f"\nendobj\nstartxref\n{offset}\n%%EOF\n".encode()
    return bytes(out), None


def inflate_superseded():
    """Three revisions, each with its own cross-reference stream as object 20, 50 MiB unpacked each: only the
    newest is in the final table, but every one is read, so together they pass 128 MiB."""
    pdf, _ = simple([LETTER])
    out, offsets = pdf.body()
    size = 21
    previous = None
    for _ in range(3):
        offset = len(out)
        rows = bytearray()
        for n in range(size):
            if n == 20:
                rows += struct.pack(">BIH", 1, offset, 0)
            elif n in offsets:
                rows += struct.pack(">BIH", 1, offsets[n], 0)
            else:
                rows += struct.pack(">BIH", 0, 0, 65535 if n == 0 else 0)
        data = bytes(rows) + bytes(50 * MiB - len(rows))
        prev = f" /Prev {previous}" if previous is not None else ""
        out += b"20 0 obj\n"
        out += stream(
            f"/Type /XRef /Size {size} /W [1 4 2] /Root 1 0 R /Info 4 0 R{prev} /Filter [/FlateDecode /FlateDecode]".encode(),
            zlib.compress(zlib.compress(data, 9), 9),
        )
        out += b"\nendobj\n"
        previous = offset
    out += f"startxref\n{previous}\n%%EOF\n".encode()
    return bytes(out), None


def inflate_hidden():
    """Its cross-reference table leads to no page tree (object 2's row points at the page), and lists no
    object stream: lopdf then reads it again from a scan of its objects, and the scan meets an object stream
    unpacking past 64 MiB."""
    pdf, _ = simple([LETTER])
    head = b"90 0\n"
    packed = zlib.compress(zlib.compress(head + b"null" + b" " * (65 * MiB), 9), 9)
    pdf.add(30, stream(f"/Type /ObjStm /N 1 /First {len(head)} /Filter [/FlateDecode /FlateDecode]".encode(), packed))
    out, offsets = pdf.body()
    xref = len(out)
    rows = {1: offsets[1], 2: offsets[10], 3: offsets[3]}
    out += b"xref\n0 4\n0000000000 65535 f \n"
    for number in (1, 2, 3):
        out += f"{rows[number]:010} 00000 n \n".encode()
    out += f"trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out), None


def crop_no_media():
    """No MediaBox anywhere, a CropBox of 300 by 400: a reader takes Letter for the MediaBox, then crops it."""
    pdf = Pdf()
    pdf.add(1, "<< /Type /Catalog /Pages 2 0 R >>")
    pdf.add(2, "<< /Type /Pages /Kids [10 0 R] /Count 1 >>")
    pdf.add(3, FONT)
    pdf.add(4, INFO)
    pdf.add(10, "<< /Type /Page /Parent 2 0 R /CropBox [100 100 400 500] /Resources << /Font << /F1 3 0 R >> >> /Contents 11 0 R >>")
    pdf.add(11, stream(b"", content(1, LETTER)))
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry((300, 400))]


def user_unit():
    """A 300 by 200 page in units of two points (/UserUnit 2): 600 by 400 points."""
    size = (300, 200)
    pdf, _ = simple([size], page_extra={0: " /UserUnit 2"})
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry((600, 400))]


def empty_wide():
    """2,300 empty page tree nodes beside one page: more pending work than 2,000 pages allow."""
    pdf = Pdf()
    count = 2_300
    kids = " ".join(f"{100 + i} 0 R" for i in range(count))
    pdf.add(1, "<< /Type /Catalog /Pages 2 0 R >>")
    pdf.add(2, f"<< /Type /Pages /Kids [10 0 R {kids}] /Count 1 >>")
    pdf.add(3, FONT)
    for i in range(count):
        pdf.add(100 + i, "<< /Type /Pages /Parent 2 0 R /Kids [] /Count 0 >>")
    pdf.add(
        10,
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {LETTER[0]} {LETTER[1]}] "
        "/Resources << /Font << /F1 3 0 R >> >> /Contents 11 0 R >>",
    )
    pdf.add(11, stream(b"", content(1, LETTER)))
    return pdf.write("/Root 1 0 R"), None


def annotated():
    """A square annotation filled blue, by its appearance and by its interior colour (for a reader that draws its own)."""
    pdf, _ = simple([LETTER], page_extra={0: " /Annots [30 0 R]"})
    pdf.add(
        30,
        "<< /Type /Annot /Subtype /Square /Rect [100 300 300 500] /F 4 /C [0 0 1] /IC [0 0 1] /AP << /N 31 0 R >> >>",
    )
    pdf.add(31, stream(b"/Type /XObject /Subtype /Form /BBox [0 0 200 200]", b"0 0 1 rg 0 0 200 200 re f"))
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry(LETTER)]


def transparency():
    """A transparency group drawn on the page: pdf.js draws it on a canvas of its own."""
    pdf, _ = simple([LETTER])
    pdf.add(
        10,
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {LETTER[0]} {LETTER[1]}] "
        "/Resources << /Font << /F1 3 0 R >> /XObject << /G1 20 0 R >> /ExtGState << /A 21 0 R >> >> /Contents [11 0 R 12 0 R] >>",
    )
    pdf.add(12, stream(b"", b"q /A gs 1 0 0 1 100 400 cm /G1 Do Q\n"))
    pdf.add(
        20,
        stream(
            b"/Type /XObject /Subtype /Form /BBox [0 0 200 200] /Group << /S /Transparency /I true /K true >>",
            b"0 0.6 0 rg 0 0 200 200 re f 0 0 1 rg 50 50 100 100 re f",
        ),
    )
    pdf.add(21, "<< /Type /ExtGState /ca 0.5 /CA 0.5 >>")
    return pdf.write("/Root 1 0 R /Info 4 0 R"), [page_entry(LETTER)]


SCAN_CANARIES = ["HUSHOS-SCAN-ONE-81fa", "HUSHOS-SCAN-TWO-29cd", "HUSHOS-SCAN-THREE-c04e"]


def scans():
    """Three scanned pages sharing one /Resources from their tree, each image's bytes a canary of its own.
    Pages 1 and 2 draw their image; page 3 draws a form that draws the third. A page copied alone must
    bring its own image and nothing of the others'."""
    pdf = Pdf()
    pdf.add(1, "<< /Type /Catalog /Pages 2 0 R >>")
    pdf.add(
        2,
        f"<< /Type /Pages /Kids [10 0 R 12 0 R 14 0 R] /Count 3 /MediaBox [0 0 {LETTER[0]} {LETTER[1]}] "
        "/Resources << /Font << /F1 3 0 R >> /XObject << /Im1 20 0 R /Im2 21 0 R /Im3 22 0 R /Fm1 23 0 R >> >> >>",
    )
    pdf.add(3, FONT)
    for index, canary in enumerate(SCAN_CANARIES):
        data = canary.encode()
        pdf.add(
            20 + index,
            stream(
                f"/Type /XObject /Subtype /Image /Width {len(data)} /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8".encode(),
                data,
            ),
        )
    pdf.add(23, stream(b"/Type /XObject /Subtype /Form /BBox [0 0 1 1]", b"/Im3 Do"))
    draws = ["/Im1 Do", "/Im2 Do", "/Fm1 Do"]
    for index, draw in enumerate(draws):
        page = 10 + index * 2
        pdf.add(page, f"<< /Type /Page /Parent 2 0 R /Contents {page + 1} 0 R >>")
        pdf.add(
            page + 1,
            stream(b"", content(index + 1, LETTER) + f"q 200 0 0 20 72 300 cm {draw} Q\n".encode()),
        )
    return pdf.write("/Root 1 0 R"), [page_entry(LETTER)] * 3


FILES = {
    "plain.pdf": (plain, "A plain three-page PDF: Letter, A4 and a small page."),
    "rotated.pdf": (rotated, "Already rotated: one page inherits 180 from its tree, one sets 90."),
    "nested.pdf": (nested, "A two-level page tree with inherited MediaBox, Resources and Rotate."),
    "encrypted.pdf": (encrypted, "A password (/Encrypt): refused."),
    "signed.pdf": (signed, "A signature field with a /ByteRange: a warning."),
    "unsigned-field.pdf": (unsigned_field, "An empty signature field: a form, not a signature."),
    "outline-form.pdf": (outline_form, "Bookmarks and a text field: a warning."),
    "damaged.pdf": (damaged, "Cut off before its catalog: refused as damaged."),
    "truncated-tail.pdf": (truncated_tail, "Its cross-reference table cut off: read anyway."),
    "object-streams.pdf": (object_streams, "Object streams and a cross-reference stream."),
    "incremental.pdf": (incremental, "An incremental update that rotates page 1 and adds page 3."),
    "tree-cycle.pdf": (tree_cycle, "A page tree that points back at itself: refused."),
    "reference-cycle.pdf": (reference_cycle, "Resources that reach themselves: copied once."),
    "deep-tree.pdf": (deep_tree, "A page tree 300 levels deep: refused."),
    "deep-array.pdf": (deep_array, "Arrays nested 50,000 deep in the page: refused."),
    "layered.pdf": (layered, "Two layers, one switched off: it stays off in every copy."),
    "layered-base-off.pdf": (layered_base_off, "Layers off unless listed on: the unlisted one stays off."),
    "null-inherited.pdf": (null_inherited, "A page whose own /Resources and /MediaBox are null: its tree's count."),
    "null-indirect.pdf": (null_indirect, "A page whose /MediaBox and /Resources are references to null: its tree's count."),
    "cropped.pdf": (cropped, "CropBoxes inside, past and outside the MediaBox: the size shown is the clipped CropBox."),
    "inflate-stream.pdf": (inflate_stream, "An object stream unpacking past 64 MiB: refused as too complex."),
    "inflate-document.pdf": (inflate_document, "Object streams unpacking past 128 MiB together: refused as too complex."),
    "inflate-xref.pdf": (inflate_xref, "Cross-reference streams unpacking past 128 MiB together: refused as too complex."),
    "encrypted-inflating.pdf": (encrypted_inflating, "A password and a stream past 64 MiB: the password is said first."),
    "inflating-control.pdf": (inflating_control, "encrypted-inflating.pdf without its password: too complex."),
    "encrypted-xref-inflating.pdf": (encrypted_xref_inflating, "A password named in a cross-reference stream met after a stream past 64 MiB: the password is said."),
    "encrypted-escaped.pdf": (encrypted_escaped, "A password whose trailer name is spelled /Encr#79pt: still a password."),
    "inflate-superseded.pdf": (inflate_superseded, "Three revisions' cross-reference streams of 50 MiB, all object 20: too complex."),
    "inflate-hidden.pdf": (inflate_hidden, "A stream past 64 MiB met only when the file is read again from a scan: too complex."),
    "crop-no-media.pdf": (crop_no_media, "A CropBox and no MediaBox: Letter, cropped to 300 by 400."),
    "user-unit.pdf": (user_unit, "A page in units of two points: its size is twice its MediaBox."),
    "empty-wide.pdf": (empty_wide, "2,300 empty page tree nodes: more work than 2,000 pages allow."),
    "annotated.pdf": (annotated, "A square annotation with its own appearance: drawn in images."),
    "transparency.pdf": (transparency, "A transparency group: drawn on a canvas of its own."),
    "scans.pdf": (scans, "Three scans sharing one /Resources: a page copied alone brings only its own image."),
}

FLAGS = {
    "signed.pdf": {"signed": True, "outline": False, "form": True},
    "unsigned-field.pdf": {"signed": False, "outline": False, "form": True},
    "outline-form.pdf": {"signed": False, "outline": True, "form": True},
}

REFUSED = {
    "encrypted.pdf": "encrypted",
    "damaged.pdf": "damaged",
    "tree-cycle.pdf": "damaged",
    "deep-tree.pdf": "damaged",
    "deep-array.pdf": "damaged",
    "empty-wide.pdf": "too-many-pages",
    "inflate-stream.pdf": "too-complex",
    "inflate-document.pdf": "too-complex",
    "inflate-xref.pdf": "too-complex",
    "encrypted-inflating.pdf": "encrypted",
    "inflating-control.pdf": "too-complex",
    "encrypted-escaped.pdf": "encrypted",
    "encrypted-xref-inflating.pdf": "encrypted",
    "inflate-superseded.pdf": "too-complex",
    "inflate-hidden.pdf": "too-complex",
}

# Optional content: how many groups a file (or an output) has, and how many of them are off.
LAYERS = {
    "layered.pdf": {"layers": 2, "hiddenLayers": 1},
    "layered-base-off.pdf": {"layers": 2, "hiddenLayers": 1},
}


def operations(files):
    """Plans both engines run, each output as pages (file, page index, rotation set), and what
    each output must read back as: its pages' sizes and /Rotate, in order."""

    def page(name, index, rotate=None):
        source = files[name][index]
        return {
            "file": name,
            "page": index,
            "rotate": source["rotate"] if rotate is None else rotate,
        }

    def expect(pages):
        return [
            {
                "width": files[p["file"]][p["page"]]["width"],
                "height": files[p["file"]][p["page"]]["height"],
                "rotate": p["rotate"],
            }
            for p in pages
        ]

    plans = {
        "rotate page 2 of plain": [[page("plain.pdf", 0), page("plain.pdf", 1, 90), page("plain.pdf", 2)]],
        "reorder plain 3, 1, 2": [[page("plain.pdf", 2), page("plain.pdf", 0), page("plain.pdf", 1)]],
        "remove page 2 of plain": [[page("plain.pdf", 0), page("plain.pdf", 2)]],
        "split plain into 1-2 and 3": [
            [page("plain.pdf", 0), page("plain.pdf", 1)],
            [page("plain.pdf", 2)],
        ],
        "split rotated per page": [[page("rotated.pdf", 0)], [page("rotated.pdf", 1)]],
        "rotate the rotated back upright": [[page("rotated.pdf", 0, 0), page("rotated.pdf", 1, 0)]],
        "merge plain, rotated and nested": [
            [page("plain.pdf", i) for i in range(3)]
            + [page("rotated.pdf", i) for i in range(2)]
            + [page("nested.pdf", i) for i in range(3)]
        ],
        "merge object streams and incremental, reversed": [
            [page("incremental.pdf", i) for i in (2, 1, 0)] + [page("object-streams.pdf", i) for i in (2, 1, 0)]
        ],
        "copy the reference cycle": [[page("reference-cycle.pdf", 0, 90)]],
        "copy the signed and the form": [[page("signed.pdf", 0), page("outline-form.pdf", 1), page("outline-form.pdf", 0)]],
        "copy the truncated": [[page("truncated-tail.pdf", 2), page("truncated-tail.pdf", 0)]],
        "copy the layered page turned": [[page("layered.pdf", 0, 90)]],
        "merge both layered PDFs": [[page("layered.pdf", 0), page("layered-base-off.pdf", 0)]],
        "copy the null-inherited page": [[page("null-inherited.pdf", 0)]],
        "copy the null-indirect page": [[page("null-indirect.pdf", 0)]],
        "copy the page cropped without a MediaBox": [[page("crop-no-media.pdf", 0)]],
        "copy the cropped pages, the first turned": [
            [page("cropped.pdf", 0, 90), page("cropped.pdf", 1), page("cropped.pdf", 2)]
        ],
        "copy the user-unit page": [[page("user-unit.pdf", 0, 270)]],
        "copy the transparency and the annotated": [[page("transparency.pdf", 0), page("annotated.pdf", 0)]],
        "split the scans per page": [[page("scans.pdf", 0)], [page("scans.pdf", 1)], [page("scans.pdf", 2)]],
        "remove the second scan": [[page("scans.pdf", 0), page("scans.pdf", 2)]],
    }
    return [
        {
            "name": name,
            "outputs": [
                {
                    "pages": pages,
                    "expected": expect(pages),
                    # Each layered source's groups come along, those off still off.
                    "layers": sum(LAYERS[f]["layers"] for f in sorted({p["file"] for p in pages}) if f in LAYERS),
                    "hiddenLayers": sum(
                        LAYERS[f]["hiddenLayers"] for f in sorted({p["file"] for p in pages}) if f in LAYERS
                    ),
                    # The scans' image bytes: those of the pages kept, and none of the others'.
                    "present": [SCAN_CANARIES[p["page"]] for p in pages if p["file"] == "scans.pdf"],
                    "absent": [
                        canary
                        for i, canary in enumerate(SCAN_CANARIES)
                        if any(p["file"] == "scans.pdf" for p in pages)
                        and i not in {p["page"] for p in pages if p["file"] == "scans.pdf"}
                    ],
                }
                for pages in outputs
            ],
        }
        for name, outputs in plans.items()
    ]


def main():
    cases = []
    pages_of = {}
    for name, (make, note) in FILES.items():
        data, pages = make()
        with open(os.path.join(HERE, name), "wb") as f:
            f.write(data)
        refused = REFUSED.get(name)
        case = {"file": name, "note": note, "sha256": hashlib.sha256(data).hexdigest()}
        if refused:
            case["outcome"] = refused
        else:
            case["outcome"] = "ok"
            case["pages"] = pages
            case.update(FLAGS.get(name, {"signed": False, "outline": False, "form": False}))
            case.update(LAYERS.get(name, {"layers": 0, "hiddenLayers": 0}))
            pages_of[name] = pages
        cases.append(case)
    expected = {
        "canary": CANARY,
        "infoCanary": INFO_CANARY,
        "files": cases,
        "operations": operations(pages_of),
    }
    with open(os.path.join(HERE, "expected.json"), "w") as f:
        json.dump(expected, f, indent=1, ensure_ascii=False)
        f.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
