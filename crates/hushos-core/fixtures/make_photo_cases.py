"""Writes photo-cases.json: the sealed `photo` value worked out by a third implementation.

The format is stated in packages/crypto/src/drive/photo.ts. Both twins (photo.ts and
src/drive/photo.rs) must write each case's `body` and `value` from its `details`, and read them back,
so neither can drift and neither is what says who is right. Python's standard library only:

    python3 crates/hushos-core/fixtures/make_photo_cases.py
"""

import base64
import hashlib
import hmac
import json
import pathlib
import struct


def b64(data):
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def compact(parts):
    return json.dumps(parts, separators=(",", ":")).encode()


def rotl(value, bits):
    return ((value << bits) | (value >> (32 - bits))) & 0xFFFFFFFF


def rounds(state):
    x = list(state)

    def quarter(a, b, c, d):
        x[a] = (x[a] + x[b]) & 0xFFFFFFFF
        x[d] = rotl(x[d] ^ x[a], 16)
        x[c] = (x[c] + x[d]) & 0xFFFFFFFF
        x[b] = rotl(x[b] ^ x[c], 12)
        x[a] = (x[a] + x[b]) & 0xFFFFFFFF
        x[d] = rotl(x[d] ^ x[a], 8)
        x[c] = (x[c] + x[d]) & 0xFFFFFFFF
        x[b] = rotl(x[b] ^ x[c], 7)

    for _ in range(10):
        quarter(0, 4, 8, 12)
        quarter(1, 5, 9, 13)
        quarter(2, 6, 10, 14)
        quarter(3, 7, 11, 15)
        quarter(0, 5, 10, 15)
        quarter(1, 6, 11, 12)
        quarter(2, 7, 8, 13)
        quarter(3, 4, 9, 14)
    return x


SIGMA = struct.unpack("<4I", b"expand 32-byte k")


def block(key, counter, nonce):
    state = [*SIGMA, *struct.unpack("<8I", key), counter, *struct.unpack("<3I", nonce)]
    return struct.pack("<16I", *((a + b) & 0xFFFFFFFF for a, b in zip(rounds(state), state)))


def poly1305(key, data):
    r = int.from_bytes(key[:16], "little") & 0x0FFFFFFC0FFFFFFC0FFFFFFC0FFFFFFF
    total = 0
    for at in range(0, len(data), 16):
        total = (total + int.from_bytes(data[at : at + 16] + b"\x01", "little")) * r % (2**130 - 5)
    return ((total + int.from_bytes(key[16:], "little")) % 2**128).to_bytes(16, "little")


def xchacha20poly1305(key, nonce, plaintext, associated):
    state = [*SIGMA, *struct.unpack("<8I", key), *struct.unpack("<4I", nonce[:16])]
    mixed = rounds(state)
    subkey = struct.pack("<8I", *mixed[:4], *mixed[12:])
    inner = bytes(4) + nonce[16:]
    stream = b"".join(block(subkey, 1 + n, inner) for n in range((len(plaintext) + 63) // 64))
    sealed = bytes(a ^ b for a, b in zip(plaintext, stream))
    pad = lambda data: data + bytes(-len(data) % 16)
    lengths = struct.pack("<QQ", len(associated), len(sealed))
    return sealed + poly1305(block(subkey, 0, inner)[:32], pad(associated) + pad(sealed) + lengths)


def hkdf32(material, info):
    extracted = hmac.new(bytes(32), material, hashlib.sha256).digest()
    return hmac.new(extracted, info + b"\x01", hashlib.sha256).digest()


# RFC 8439, 2.8.2, by way of draft-irtf-cfrg-xchacha-03, A.3.1: this file is only worth what its cipher is.
assert xchacha20poly1305(
    bytes(range(0x80, 0xA0)),
    bytes(range(0x40, 0x58)),
    b"Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    bytes.fromhex("50515253c0c1c2c3c4c5c6c7"),
)[-16:] == bytes.fromhex("c0875924c1c7987947deafd8780acf49")

WORKSPACE = "0d4f2a1b-9c8e-4f7a-b6d5-e4c3b2a1f0e9"
OBJECT = "5f0c1d2e-3a4b-4c5d-9e6f-7a8b9c0d1e2f"
USER = "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b"
CONTENT_KEY = bytes((i * 7 + 3) & 0xFF for i in range(32))
ACCOUNT_KEY = bytes((i * 11 + 5) & 0xFF for i in range(32))
NONCE = bytes((i * 5 + 1) & 0xFF for i in range(24))

KINDS = ["unknown", "other", "picture", "video"]
TIMES = ["unknown", "none", "local", "local-no-offset", "utc"]
PLACES = ["unknown", "none", "at"]
PAIRS = ["unknown", "none", "live-still", "live-video", "raw", "raw-jpeg"]


TAG_KEY = hkdf32(ACCOUNT_KEY, compact(["hushos/photo-tag/v1", USER]))


def tag(raw, key=TAG_KEY):
    """Over the whole body, its own 16 bytes as zeros."""
    said = compact(["hushos/drive/photo-tag", 1, WORKSPACE, OBJECT, b64(raw[:78] + bytes(16) + raw[94:])])
    return hmac.new(key, said, hashlib.sha256).digest()[:16]


def signed(raw, key=TAG_KEY):
    return raw[:78] + tag(raw, key) + raw[94:]


def body(details, tagged):
    taken, place, pair = details["taken"], details["place"], details["pair"]
    fingerprint = details["fingerprint"]
    raw = base64.urlsafe_b64decode(fingerprint + "=") if fingerprint else None
    out = struct.pack(
        ">BBHBqhBiiIB16sB32s",
        1,
        KINDS.index(details["kind"]),
        1 if details["edited"] else 0,
        TIMES.index(taken["state"]),
        taken.get("at", 0),
        taken.get("offsetMinutes", 0),
        PLACES.index(place["state"]),
        place.get("latitudeE6", 0),
        place.get("longitudeE6", 0),
        details["lengthMs"] or 0,
        PAIRS.index(pair["state"]),
        bytes.fromhex(pair.get("id", "")),
        1 if raw else 0,
        raw or b"",
    )
    assert len(out) == 78
    out += bytes(131 - len(out))
    return signed(out) if tagged else out


def value(raw):
    subkey = hashlib.blake2b(
        digest_size=32,
        key=CONTENT_KEY,
        salt=(3).to_bytes(8, "little") + bytes(8),
        person=b"hushphot" + bytes(8),
    ).digest()
    associated = compact(["hushos/drive/photo", 1, WORKSPACE, OBJECT])
    return "1." + b64(NONCE + xchacha20poly1305(subkey, NONCE, raw, associated))


UNKNOWN = {
    "kind": "unknown",
    "edited": False,
    "taken": {"state": "unknown"},
    "place": {"state": "unknown"},
    "lengthMs": None,
    "pair": {"state": "unknown"},
    "fingerprint": None,
}
PRINT = b64(hashlib.sha256(b"a photo").digest())
PAIR = "00112233445566778899aabbccddeeff"

written = [
    ("nothing known", {}, False),
    ("nothing known, and by this account", {}, True),
    ("a document with its fingerprint", {"kind": "other", "fingerprint": PRINT}, True),
    ("the same without this account's tag", {"kind": "other", "fingerprint": PRINT}, False),
    (
        "a photo with everything",
        {
            "kind": "picture",
            "edited": True,
            "taken": {"state": "local", "at": 1718390520000, "offsetMinutes": 60},
            "place": {"state": "at", "latitudeE6": 38711900, "longitudeE6": -9130400},
            "pair": {"state": "live-still", "id": PAIR},
            "fingerprint": PRINT,
        },
        True,
    ),
    (
        "a photo from before 1970, south and east, west of Greenwich by its clock",
        {
            "kind": "picture",
            "taken": {"state": "local", "at": -86400000, "offsetMinutes": -570},
            "place": {"state": "at", "latitudeE6": -90000000, "longitudeE6": 180000000},
            "pair": {"state": "raw", "id": PAIR},
        },
        False,
    ),
    (
        "a photo without an offset, read and naming no place",
        {
            "kind": "picture",
            "taken": {"state": "local-no-offset", "at": 1718390520000},
            "place": {"state": "none"},
            "pair": {"state": "none"},
        },
        False,
    ),
    (
        "a video that keeps its time in UTC",
        {
            "kind": "video",
            "taken": {"state": "utc", "at": 1718390520000},
            "lengthMs": 4294967295,
            "pair": {"state": "live-video", "id": PAIR},
        },
        False,
    ),
    ("a RAW's JPEG with no time in it", {"kind": "picture", "taken": {"state": "none"}, "pair": {"state": "raw-jpeg", "id": PAIR}}, False),
]
cases = []
for name, known, tagged in written:
    details = {**UNKNOWN, **known}
    raw = body(details, tagged)
    cases.append({"name": name, "details": details, "tagged": tagged, "body": raw.hex(), "value": value(raw)})


FULL = {**UNKNOWN, **next(known for name, known, _ in written if name == "a photo with everything")}


def tampered(at, data):
    """This account's value with one thing in it changed by somebody else, who can't make its tag."""
    raw = bytearray(body(FULL, True))
    raw[at : at + len(data)] = data
    return bytes(raw)


def later(at, data):
    """The same made by this account's own later app, or a broken one of its own."""
    return signed(tampered(at, data))


OTHER_PRINT = hashlib.sha256(b"another photo").digest()
OTHER_PAIR = "ffeeddccbbaa99887766554433221100"
TAKEN, PLACE = FULL["taken"], FULL["place"]
# What a later app, or a broken one, may have sealed: each field that isn't understood is not known, and nothing else is lost.
read = [
    ("a kind of a later app's", later(1, b"\x09"), {**FULL, "kind": "unknown"}, True),
    ("a mark of a later app's", later(2, b"\x80\x01"), FULL, True),
    ("a time of a later app's", later(4, b"\x09"), {**FULL, "taken": {"state": "unknown"}}, True),
    ("a time no calendar has", later(5, struct.pack(">q", 8640000000000001)), {**FULL, "taken": {"state": "unknown"}}, True),
    ("the longest number a time can be", later(5, b"\x7f" + b"\xff" * 7), {**FULL, "taken": {"state": "unknown"}}, True),
    ("an offset no clock has", later(13, struct.pack(">h", 1081)), {**FULL, "taken": {"state": "unknown"}}, True),
    ("a place of a later app's", later(15, b"\x09"), {**FULL, "place": {"state": "unknown"}}, True),
    ("a latitude off the earth", later(16, struct.pack(">i", 90000001)), {**FULL, "place": {"state": "unknown"}}, True),
    ("a longitude off the earth", later(20, struct.pack(">i", -180000001)), {**FULL, "place": {"state": "unknown"}}, True),
    ("a pair of a later app's", later(28, b"\x09"), {**FULL, "pair": {"state": "unknown"}}, True),
    ("a pair with no id", later(29, bytes(16)), {**FULL, "pair": {"state": "unknown"}}, True),
    ("a fingerprint of a later kind", later(45, b"\x02"), {**FULL, "fingerprint": None}, True),
    # One for each field: the tag is over all of it, so none can be changed and still read as this account's.
    ("another kind under this account's tag", tampered(1, b"\x03"), {**FULL, "kind": "video"}, False),
    ("the edited mark taken off under this account's tag", tampered(2, b"\x00\x00"), {**FULL, "edited": False}, False),
    ("another sort of time under this account's tag", tampered(4, b"\x03"), {**FULL, "taken": {"state": "local-no-offset", "at": TAKEN["at"]}}, False),
    ("1999 under this account's tag", tampered(5, struct.pack(">q", 929385720000)), {**FULL, "taken": {**TAKEN, "at": 929385720000}}, False),
    ("another offset under this account's tag", tampered(13, struct.pack(">h", 120)), {**FULL, "taken": {**TAKEN, "offsetMinutes": 120}}, False),
    ("its place said not to be there under this account's tag", tampered(15, b"\x01"), {**FULL, "place": {"state": "none"}}, False),
    ("another latitude under this account's tag", tampered(16, struct.pack(">i", 41149600)), {**FULL, "place": {**PLACE, "latitudeE6": 41149600}}, False),
    ("another longitude under this account's tag", tampered(20, struct.pack(">i", -8611000)), {**FULL, "place": {**PLACE, "longitudeE6": -8611000}}, False),
    ("a length under this account's tag", tampered(24, struct.pack(">I", 4000)), {**FULL, "lengthMs": 4000}, False),
    ("the pair's other half under this account's tag", tampered(28, b"\x03"), {**FULL, "pair": {"state": "live-video", "id": PAIR}}, False),
    ("another pair under this account's tag", tampered(29, bytes.fromhex(OTHER_PAIR)), {**FULL, "pair": {"state": "live-still", "id": OTHER_PAIR}}, False),
    ("its fingerprint taken out under this account's tag", tampered(45, b"\x00"), {**FULL, "fingerprint": None}, False),
    ("another fingerprint under this account's tag", tampered(46, OTHER_PRINT), {**FULL, "fingerprint": b64(OTHER_PRINT)}, False),
    ("a later app's field under this account's tag", tampered(94, b"\x01"), FULL, False),
    ("the last byte under this account's tag", tampered(130, b"\x01"), FULL, False),
    ("a tag with one bit changed", tampered(93, bytes([body(FULL, True)[93] ^ 1])), FULL, False),
    # The key the `photo` fuzz target passes beside this account's.
    ("a tag made under another key", signed(body(FULL, False), bytes([7]) * 32), FULL, False),
    ("fields of a later app's after the last one", later(94, b"\x01" * 37), FULL, True),
]
out = {
    "about": "Written by make_photo_cases.py: a third implementation of packages/crypto/src/drive/photo.ts.",
    "workspaceId": WORKSPACE,
    "objectId": OBJECT,
    "userId": USER,
    "contentKey": b64(CONTENT_KEY),
    "accountKey": b64(ACCOUNT_KEY),
    "tagKey": b64(TAG_KEY),
    "nonce": b64(NONCE),
    "written": cases,
    "read": [
        {"name": name, "body": raw.hex(), "value": value(raw), "details": details, "own": own}
        for name, raw, details, own in read
    ],
    "later": [
        {"name": "a layout of a later app's", "value": value(later(0, b"\x02"))},
        {"name": "a later form of the value", "value": "2." + value(later(0, b"\x01"))[2:]},
    ],
}
path = pathlib.Path(__file__).with_name("photo-cases.json")
# make_photo_index_cases.py takes the cipher from here.
if __name__ == "__main__":
    path.write_text(json.dumps(out, indent=4) + "\n")
    print("wrote", path.name, len(cases), "written,", len(read), "read")
