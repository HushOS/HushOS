"""Writes sent-box-cases.json: the box of a file sent through a link, worked out by a third implementation.

The format is stated in docs/editable-links-design.md 17. Both twins (packages/crypto/src/drive/add-files.ts and
src/drive/add_files.rs) must write each case's `plain` from what stands beside it, bind it to `bound`, and read every
row of `read` as its outcome says. Python's standard library only:

    python3 crates/hushos-core/fixtures/make_sent_box_cases.py
"""

import base64
import json
import pathlib
import struct

CHUNK = 8 * 1024 * 1024
KEY, HASH, ROOT = bytes(range(32)), bytes(range(32, 64)), bytes(range(64, 96))
PLACE = {
    "workspaceId": "0190A8C0-1111-4111-8111-111111111111",
    "linkId": "0190A8C0-2222-4222-8222-222222222222",
    "dropId": "0190A8C0-5555-4555-8555-555555555555",
    "objectId": "0190A8C0-6666-4666-8666-666666666666",
}
DETAILS = {
    "name": "Quittung “März” 📁.pdf",
    "mime": "application/pdf",
    "modified": "2026-12-01T09:00:00.000Z",
    "from": "José",
}
BARE = {"name": "a", "mime": None, "modified": None, "from": None}


def b64(data):
    return None if data is None else base64.urlsafe_b64encode(data).decode().rstrip("=")


def part(suite, size, thumbnail, thumbnail_hash=None, root=ROOT, chunk=CHUNK):
    record = KEY + struct.pack(">QI", size, thumbnail)
    if suite == 3:
        return record
    return record + (thumbnail_hash or bytes(32)) + struct.pack(">I", chunk) + root


def plain(suite, rest, details=DETAILS, form=2):
    said = json.dumps(details, separators=(",", ":"), ensure_ascii=False).encode()
    box = bytes([form, suite]) + rest + said
    return box + b" " * (-len(box) % 256)


def sealed(name, suite, size, thumbnail, thumbnail_hash, details):
    return {
        "name": name,
        "suite": suite,
        "contentKey": b64(KEY),
        "plaintextSize": size,
        "thumbnailBytes": thumbnail,
        "thumbnailHash": b64(thumbnail_hash),
        "root": b64(ROOT) if suite == 4 else None,
        "details": details,
        "plain": b64(plain(suite, part(suite, size, thumbnail, thumbnail_hash), details)),
    }


def read(name, served, box, outcome):
    return {"name": name, "served": served, "plain": b64(box), "outcome": outcome}


THREE, FOUR = part(3, 5, 500), part(4, 5, 500, HASH)
LONG = {**DETAILS, "name": "📁" * 100}
cases = {
    "place": PLACE,
    "bound": json.dumps(
        ["hushos/drive/request-drop/body", 2, *(value.lower() for value in PLACE.values())], separators=(",", ":")
    ),
    "boxes": [
        sealed("suite 3", 3, 5_000_000_000, 1234, None, DETAILS),
        sealed("suite 3, nothing in it", 3, 0, 0, None, BARE),
        sealed("suite 4", 4, 5_000_000_000, 1234, HASH, DETAILS),
        sealed("suite 4 without a thumbnail", 4, 2**45, 0, None, BARE),
        sealed("suite 4, more than a step", 4, 5, 500, HASH, LONG),
    ],
    # `served`: the suite the server has on the stored file. `damaged` or `later`.
    "read": [
        read("the server says 4, the box 3", 4, plain(3, THREE), "damaged"),
        read("the server says 3, the box 4", 3, plain(4, FOUR), "damaged"),
        read("the server says 2, the box 3", 2, plain(3, THREE), "damaged"),
        read("both say 2, in which nothing is sent", 2, plain(2, THREE), "damaged"),
        read("a suite only the server names", 5, plain(3, THREE), "later"),
        read("a suite only the box names", 3, plain(5, THREE), "later"),
        read("a suite both name", 5, plain(5, FOUR), "later"),
        read("a later form", 3, plain(3, THREE, form=3), "later"),
        read("a form there never was", 3, plain(3, THREE, form=1), "damaged"),
        read("suite 4 in chunks of another size", 4, plain(4, part(4, 5, 500, HASH, chunk=2 * CHUNK)), "later"),
        read("suite 4, a thumbnail and no hash", 4, plain(4, part(4, 5, 500)), "damaged"),
        read("suite 4, a hash and no thumbnail", 4, plain(4, part(4, 5, 0, HASH)), "damaged"),
        read("suite 4, too long a thumbnail", 4, plain(4, part(4, 5, 65_537, HASH)), "damaged"),
        read("suite 4, a size no file has", 4, plain(4, part(4, 2**53, 500, HASH)), "damaged"),
        read("suite 3, too long a thumbnail", 3, plain(3, part(3, 5, 65_537)), "damaged"),
        read("suite 3, a size no file has", 3, plain(3, part(3, 2**53, 0)), "damaged"),
        read("a byte short of its second step", 3, plain(3, THREE, LONG)[:-1], "damaged"),
        read("no step at all", 3, b"", "damaged"),
        read("a step too many", 3, plain(3, THREE) + b" " * (17 * 256), "damaged"),
    ],
}
path = pathlib.Path(__file__).with_name("sent-box-cases.json")
path.write_text(json.dumps(cases, indent=4, ensure_ascii=True) + "\n")
