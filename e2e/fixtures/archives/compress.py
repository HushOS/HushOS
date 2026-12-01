"""Writes compress.json: what Compress makes of a selection (docs/file-tools-design.md, feature (f)).

The table both twins are held to: apps/web/src/lib/compress (format.test.ts) and
crates/hushos-core/src/tools/compress (tests.rs), and through the core the phones' suites.

- `plans`: a selection as walked (each item after its folder) and the zip's entries the plan makes:
  paths written out by hand, the method chosen by name, the MS-DOS time, the Unix time, and the
  zip's length were every file stored, worked out here from the layout below.
- `zips`: selections whose every entry is stored (folders, files compressed already, empty files),
  so their bytes do not depend on a deflater: the exact zip, written here by this script's own
  writer, as base64 with its SHA-256. Python's zipfile reads each back before it is written out.
- `names`: the zip's name for a selection.

Run with `python3 -I e2e/fixtures/archives/compress.py`. Standard library only.
"""

import base64
import hashlib
import io
import json
import pathlib
import struct
import zipfile
import zlib

CANARY = b"HUSHOS-CANARY-ZIP-5b1e9c"
HERE = pathlib.Path(__file__).resolve().parent

# 2024-06-01T10:00:00Z, two hours ahead of UTC: 12:00:00 local.
JUNE = 1717236000000
# 1979-12-31T23:59:59Z: before MS-DOS time begins.
BEFORE_DOS = 315532799000


def dos(year, month, day, hour, minute, second):
    return ((year - 1980) << 9 | month << 5 | day) << 16 | (hour << 11 | minute << 5 | second // 2)


FIRST_DOS = dos(1980, 1, 1, 0, 0, 0)


def item(parent, name, folder=False, size=0, modified=None, offset=0):
    return {
        "parent": parent,
        "name": name,
        "folder": folder,
        "size": size,
        "modifiedMillis": modified,
        "offsetSeconds": offset,
    }


def entry_length(path, folder, mtime):
    name = len(path.encode()) + (1 if folder else 0)
    extra = 9 if mtime is not None else 0
    return 30 + name + extra, 46 + name + extra


def most(entries):
    local = central = 0
    for entry in entries:
        a, b = entry_length(entry["path"], entry["folder"], entry["mtime"])
        local += a + entry["size"]
        central += b
    return local + central + 22


# The tree case: a folder with a deflated file, an image stored by name, an empty folder, a case
# twin numbered, a backslash made `_`, a decomposed name composed, a folder inside, and times.
TREE_ITEMS = [
    item(None, "Trip", folder=True, modified=JUNE, offset=7200),
    item(0, "notes.txt", size=120, modified=JUNE, offset=7200),
    item(0, "photo.JPG", size=2000, modified=JUNE),
    item(0, "empty", folder=True),
    item(0, "Notes.TXT", size=5, modified=0),
    item(0, "back\\slash.md", size=3, modified=-1000),
    item(None, "café.txt", size=10, modified=BEFORE_DOS),
    item(0, "sub", folder=True, modified=JUNE),
    item(7, "deep.pdf", size=1, modified=JUNE),
    item(7, "Deep.pdf", size=1, modified=JUNE),
    item(7, "deep (2).pdf", size=1),
]
TREE_ENTRIES = [
    {"path": "Trip", "folder": True, "size": 0, "stored": True, "dos": dos(2024, 6, 1, 12, 0, 0), "mtime": 1717236000},
    {"path": "Trip/notes.txt", "folder": False, "size": 120, "stored": False, "dos": dos(2024, 6, 1, 12, 0, 0), "mtime": 1717236000},
    {"path": "Trip/photo.JPG", "folder": False, "size": 2000, "stored": True, "dos": dos(2024, 6, 1, 10, 0, 0), "mtime": 1717236000},
    {"path": "Trip/empty", "folder": True, "size": 0, "stored": True, "dos": FIRST_DOS, "mtime": None},
    {"path": "Trip/Notes (2).TXT", "folder": False, "size": 5, "stored": False, "dos": FIRST_DOS, "mtime": 0},
    {"path": "Trip/back_slash.md", "folder": False, "size": 3, "stored": False, "dos": FIRST_DOS, "mtime": None},
    {"path": "café.txt", "folder": False, "size": 10, "stored": False, "dos": FIRST_DOS, "mtime": 315532799},
    {"path": "Trip/sub", "folder": True, "size": 0, "stored": True, "dos": dos(2024, 6, 1, 10, 0, 0), "mtime": 1717236000},
    {"path": "Trip/sub/deep.pdf", "folder": False, "size": 1, "stored": True, "dos": dos(2024, 6, 1, 10, 0, 0), "mtime": 1717236000},
    # Its name taken (case aside): the next number, 2.
    {"path": "Trip/sub/Deep (2).pdf", "folder": False, "size": 1, "stored": True, "dos": dos(2024, 6, 1, 10, 0, 0), "mtime": 1717236000},
    # Its own name taken by the number before it: the next free one.
    {"path": "Trip/sub/deep (2) (2).pdf", "folder": False, "size": 1, "stored": True, "dos": FIRST_DOS, "mtime": None},
]

PLANS = [
    {
        "name": "tree",
        "items": TREE_ITEMS,
        "outcome": "ok",
        "entries": TREE_ENTRIES,
        "files": 8,
        "folders": 3,
        "total": 2141,
        "most": most(TREE_ENTRIES),
    },
    {"name": "nothing", "items": [], "outcome": "empty"},
    {
        "name": "a child before its folder",
        "items": [item(1, "a.txt", size=1), item(None, "f", folder=True)],
        "outcome": "damaged",
    },
    {
        "name": "a file as a folder",
        "items": [item(None, "a.txt", size=1), item(0, "b.txt", size=1)],
        "outcome": "damaged",
    },
    {
        "name": "one byte past 1 GiB",
        "items": [item(None, "a.bin", size=1 << 29), item(None, "b.bin", size=(1 << 29) + 1)],
        "outcome": "too-large",
    },
    {
        "name": "exactly 1 GiB",
        "items": [item(None, "a.bin", size=1 << 29), item(None, "b.bin", size=1 << 29)],
        "outcome": "ok",
        "entries": [
            {"path": "a.bin", "folder": False, "size": 1 << 29, "stored": False, "dos": FIRST_DOS, "mtime": None},
            {"path": "b.bin", "folder": False, "size": 1 << 29, "stored": False, "dos": FIRST_DOS, "mtime": None},
        ],
        "files": 2,
        "folders": 0,
        "total": 1 << 30,
    },
]
PLANS[-1]["most"] = most(PLANS[-1]["entries"])


def put_zip(entries):
    """This script's own writer, from the layout in compress.rs's note: stored entries only."""
    out = bytearray()
    central = bytearray()
    for entry in entries:
        name = entry["path"].encode() + (b"/" if entry["folder"] else b"")
        data = entry["data"]
        crc = zlib.crc32(data) & 0xFFFFFFFF
        extra = b"" if entry["mtime"] is None else struct.pack("<HHBI", 0x5455, 5, 1, entry["mtime"])
        time, date = entry["dos"] & 0xFFFF, entry["dos"] >> 16
        offset = len(out)
        out += struct.pack("<IHHHHHIIIHH", 0x04034B50, 20, 0x0800, 0, time, date, crc, len(data), len(data), len(name), len(extra))
        out += name + extra + data
        mode = (0o040755 << 16 | 0x10) if entry["folder"] else (0o100644 << 16)
        central += struct.pack(
            "<IHHHHHHIIIHHHHHII", 0x02014B50, 0x0314, 20, 0x0800, 0, time, date, crc, len(data), len(data),
            len(name), len(extra), 0, 0, 0, mode, offset,
        )
        central += name + extra
    start = len(out)
    out += central
    out += struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, len(entries), len(entries), len(central), start, 0)
    return bytes(out)


STORED_CONTENT = {
    1: b"\xff\xd8\xff\xe0 not really a JPEG, stored by its name " + CANARY + b"\n" * 40,
    3: b"\x89PNG\r\n\x1a\n " + CANARY + b" " * 300,
    4: b"%PDF-1.7\n% " + CANARY + b"\n%%EOF\n",
    5: b"",
}
STORED_ITEMS = [
    item(None, "Album", folder=True, modified=JUNE, offset=-18000),
    item(0, "a.jpg", size=len(STORED_CONTENT[1]), modified=JUNE, offset=3600),
    item(0, "empty", folder=True),
    item(0, "über.PNG", size=len(STORED_CONTENT[3]), modified=BEFORE_DOS),
    item(None, "readme.pdf", size=len(STORED_CONTENT[4]), modified=JUNE),
    item(None, "zero.txt", size=0, modified=JUNE),
]
STORED_ENTRIES = [
    {"path": "Album", "folder": True, "dos": dos(2024, 6, 1, 5, 0, 0), "mtime": 1717236000},
    {"path": "Album/a.jpg", "folder": False, "dos": dos(2024, 6, 1, 11, 0, 0), "mtime": 1717236000},
    {"path": "Album/empty", "folder": True, "dos": FIRST_DOS, "mtime": None},
    {"path": "Album/über.PNG", "folder": False, "dos": FIRST_DOS, "mtime": 315532799},
    {"path": "readme.pdf", "folder": False, "dos": dos(2024, 6, 1, 10, 0, 0), "mtime": 1717236000},
    {"path": "zero.txt", "folder": False, "dos": dos(2024, 6, 1, 10, 0, 0), "mtime": 1717236000},
]
for index, entry in enumerate(STORED_ENTRIES):
    entry["data"] = STORED_CONTENT.get(index, b"")

stored_zip = put_zip(STORED_ENTRIES)
with zipfile.ZipFile(io.BytesIO(stored_zip)) as check:
    assert check.testzip() is None
    names = check.namelist()
    assert names == ["Album/", "Album/a.jpg", "Album/empty/", "Album/über.PNG", "readme.pdf", "zero.txt"], names
    for entry in STORED_ENTRIES:
        if not entry["folder"]:
            assert check.read(entry["path"]) == entry["data"]

ZIPS = [
    {
        "name": "stored",
        "items": STORED_ITEMS,
        "contents": [base64.b64encode(STORED_CONTENT[i]).decode() if i in STORED_CONTENT else None for i in range(len(STORED_ITEMS))],
        "length": len(stored_zip),
        "sha256": hashlib.sha256(stored_zip).hexdigest(),
        "base64": base64.b64encode(stored_zip).decode(),
    }
]

NAMES = [
    {"items": ["Report.pdf"], "folder": "Work", "zip": "Report.pdf.zip"},
    {"items": ["Photos"], "folder": None, "zip": "Photos.zip"},
    {"items": ["a.txt", "b.txt"], "folder": "Work", "zip": "Work.zip"},
    {"items": ["a.txt", "b.txt"], "folder": None, "zip": "HushOS files.zip"},
    {"items": ["a.txt", "b.txt"], "folder": "", "zip": "HushOS files.zip"},
    # Drive takes 255 code points: the base is cut to 243, room for ".zip" and a save's " (9999)".
    {"items": ["é" * 255], "folder": None, "zip": "é" * 243 + ".zip"},
    {"items": ["a.txt", "b.txt"], "folder": "f" * 250, "zip": "f" * 243 + ".zip"},
    {"items": ["x" * 243], "folder": None, "zip": "x" * 243 + ".zip"},
]

STORES = {
    "IMG_0001.HEIC": True,
    "song.mp3": True,
    "clip.MOV": True,
    "bundle.zip": True,
    "site.tar.gz": True,
    "paper.pdf": True,
    "letter.docx": True,
    "notes.txt": False,
    "data.csv": False,
    "image.bmp": False,
    "Makefile": False,
    ".jpg": False,
    "jpg": False,
}

table = {
    "about": "What Compress makes of a selection (docs/file-tools-design.md, feature (f)), held on the web (apps/web/src/lib/compress/format.test.ts) and in the core (crates/hushos-core/src/tools/compress/tests.rs). `plans`: items as walked (each after its folder, `parent` an earlier item) and the entries the plan makes, or its refusal; `most` is the zip's length were every file stored. `zips`: selections of stored entries only, whose exact bytes do not depend on a deflater, written by compress.py's own writer and read back by Python's zipfile. `names`: the zip's name before the next free number. `stores`: whether a file of that name is stored rather than deflated. Written by compress.py; never edit by hand.",
    "plans": PLANS,
    "zips": ZIPS,
    "names": NAMES,
    "stores": STORES,
}
(HERE / "compress.json").write_text(json.dumps(table, indent=4, ensure_ascii=False) + "\n")
