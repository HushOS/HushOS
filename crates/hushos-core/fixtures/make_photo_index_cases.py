"""Writes photo-index-cases.json: the photo index worked out by a third implementation.

The format and the rules are in photo-index-cases.md. Every expected answer about the timeline is
stated here by hand; the bytes are put together here, and the cipher is make_photo_cases.py's. Python's
standard library only:

    bun run --cwd packages/crypto fixtures:photo-index
"""

import hashlib
import json
import pathlib
import struct

from make_photo_cases import b64, compact, hkdf32, xchacha20poly1305

STEP = 64 * 1024
USER = "11111111-1111-4111-8111-111111111111"
SPACE = "22222222-2222-4222-8222-222222222222"
ROOT = bytes(range(32))
NONCE = bytes(range(0x40, 0x58))
PAIR = "5f4e3d2c1b0a99887766554433221100"
OTHER_PAIR = "00112233445566778899aabbccddeeff"
JUNE = 1718390520000  # 14 June 2024, 18:42 by the clock there

KINDS = {"picture": 2, "video": 3}
TIMES = ["unknown", "none", "local", "local-no-offset", "utc"]
PLACES = ["unknown", "none", "at"]
PAIRS = ["unknown", "none", "live-still", "live-video", "raw", "raw-jpeg"]


def photo_id(n):
    return f"a0000000-0000-4000-8000-{n:012d}"


def raw(text):
    return bytes.fromhex(text.replace("-", ""))


def entry(n=1, **said):
    return {
        "id": photo_id(n),
        "versionId": f"b0000000-0000-4000-8000-{n:012d}",
        "detailsVersion": 1,
        "kind": "picture",
        "marks": 1,
        "taken": {"state": "local-no-offset", "at": JUNE},
        "place": {"state": "unknown"},
        "lengthMs": None,
        "pair": {"state": "unknown"},
        **said,
    }


def packed(e):
    taken, place, pair = e["taken"], e["place"], e["pair"]
    out = raw(e["id"]) + raw(e["versionId"])
    out += struct.pack(">IBBBB", e["detailsVersion"], KINDS[e["kind"]], e["marks"], TIMES.index(taken["state"]), PLACES.index(place["state"]))
    out += struct.pack(">qhBB", taken["at"], taken.get("offsetMinutes", 0), PAIRS.index(pair["state"]), 0)
    out += struct.pack(">iiI", place.get("latitudeE6", 0), place.get("longitudeE6", 0), e["lengthMs"] or 0)
    out += raw(pair["id"]) if "id" in pair else bytes(16)
    assert len(out) == 80
    return out


def body(entries, earlier=0):
    out = struct.pack(">B3xIB7x", 1, len(entries), earlier) + b"".join(packed(e) for e in entries)
    return out + bytes(-len(out) % STEP)


def sealed(plain, user=USER, space=SPACE):
    key = hkdf32(ROOT, compact(["hushos/photo-index/v1", user, space]))
    about = compact(["hushos/photo-index", 1, user, space])
    return b"\x01" + NONCE + xchacha20poly1305(key, NONCE, plain, about)


ENTRIES = [
    ("everything at once", entry(1, detailsVersion=4294967295, marks=15, taken={"state": "local", "at": JUNE, "offsetMinutes": 60}, place={"state": "at", "latitudeE6": 38711900, "longitudeE6": -9130400}, pair={"state": "live-still", "id": PAIR})),
    ("nothing but when it was changed", entry(2, marks=0, taken={"state": "unknown", "at": 1734000000123})),
    ("before 1970, west by its clock, at the edges of the map", entry(3, taken={"state": "local", "at": -86400000, "offsetMinutes": -570}, place={"state": "at", "latitudeE6": -90000000, "longitudeE6": 180000000}, pair={"state": "raw", "id": PAIR})),
    ("read, and it has neither time nor place, and is no half of anything", entry(4, taken={"state": "none", "at": 0}, place={"state": "none"}, pair={"state": "none"})),
    ("a video, its moment in UTC, as long as can be said", entry(5, kind="video", taken={"state": "utc", "at": JUNE}, lengthMs=4294967295, pair={"state": "live-video", "id": PAIR})),
]

FULL = [e for _, e in ENTRIES]
MANY = [entry(n) for n in range(1, 820)]
index = []
for name, entries, earlier in [
    ("no photos", [], 0),
    ("five", FULL, 0),
    ("five, made with two earlier keys", FULL, 2),
    ("819, the most that go into one step", MANY[:819], 0),
    ("820, the first of the next", [*MANY, entry(820)], 0),
]:
    plain = body(entries, earlier)
    index.append({
        "name": name,
        "count": len(entries),
        "earlierKeys": earlier,
        **({"entries": entries} if len(entries) < 10 else {"ids": [entries[0]["id"], entries[-1]["id"]]}),
        "bytes": len(plain),
        "bodySha256": hashlib.sha256(plain).hexdigest(),
        "sealedSha256": hashlib.sha256(sealed(plain)).hexdigest(),
    })

# Whole by its length, and thrown away all the same.
refused = [{"name": "one photo twice", "entries": [FULL[0], FULL[1], {**FULL[2], "id": FULL[0]["id"]}]}]

# A file in the tree, and what its entry says. `said`: its opened `photo` value.
UNKNOWN = {"kind": "unknown", "edited": False, "taken": {"state": "unknown"}, "place": {"state": "unknown"}, "lengthMs": None, "pair": {"state": "unknown"}, "fingerprint": None}


def file(n=1, **has):
    return {"id": photo_id(n), "versionId": f"b0000000-0000-4000-8000-{n:012d}", "detailsVersion": 3, "kind": "picture", "changedAt": 1734000000000, "thumbnail": False, "said": None, **has}


def of(n=1, **says):
    return entry(n, **{"detailsVersion": 3, "marks": 0, "taken": {"state": "unknown", "at": 1734000000000}, **says})


files = [
    {"name": "no value: it stands at the day it was changed", "file": file(thumbnail=True), "entry": of(marks=2)},
    {
        "name": "this account's own value, all of it",
        "file": file(thumbnail=True, said={"own": True, "details": {**UNKNOWN, "kind": "picture", "edited": True, "taken": {"state": "local", "at": JUNE, "offsetMinutes": 60}, "place": {"state": "none"}, "pair": {"state": "raw-jpeg", "id": PAIR}, "fingerprint": "A" * 43}}),
        "entry": of(marks=2 | 4 | 8, taken={"state": "local", "at": JUNE, "offsetMinutes": 60}, place={"state": "none"}, pair={"state": "raw-jpeg", "id": PAIR}),
    },
    {
        "name": "somebody else's: the same, and not one's own",
        "file": file(said={"own": False, "details": {**UNKNOWN, "taken": {"state": "utc", "at": JUNE}}}),
        "entry": of(taken={"state": "utc", "at": JUNE}),
    },
    {
        "name": "read, and it has no time: not the same as never read",
        "file": file(said={"own": True, "details": {**UNKNOWN, "taken": {"state": "none"}}}),
        "entry": of(marks=8, taken={"state": "none", "at": 1734000000000}),
    },
    {
        "name": "a length is a video's alone",
        "file": file(said={"own": False, "details": {**UNKNOWN, "lengthMs": 5000}}),
        "entry": of(),
    },
    {
        "name": "a video's length",
        "file": file(kind="video", said={"own": False, "details": {**UNKNOWN, "lengthMs": 5000}}),
        "entry": of(kind="video", lengthMs=5000),
    },
]

DATED = {"state": "local-no-offset", "at": JUNE}
UNDATED = {"state": "none", "at": 1734000000000}


# name, type, taken, kind, pair, folder, below a backup folder, right in an album, whether it is in the timeline
# `later`: byte 38 as a later app would write it, a state nobody here knows
def stands(name, mime, shown, taken=UNDATED, kind="picture", pair=None, folder="c", backed=False, later=None, album=False):
    return {
        **({"laterTime": later} if later else {}),
        "standing": {"name": name, "mime": mime, "folderId": f"c0000000-0000-4000-8000-{ord(folder):012d}", "backedUp": backed, "album": album},
        "entry": {"kind": kind, "taken": taken, "pair": pair or {"state": "none"}},
        "shown": shown,
    }


half = lambda state, pair_id=PAIR: {"state": state, "id": pair_id}
shown = [
    {
        "name": "JPEG, HEIC, RAW and videos are always in; drawings only with a date, in a backup or in an album",
        "photos": [
            stands("IMG_1.JPG", "image/jpeg", True),
            stands("IMG_2.HEIC", None, True),
            stands("IMG_3.dng", "image/x-adobe-dng", True),
            stands("no name of a type", "image/heif", True),
            stands("clip.mov", "video/quicktime", True, kind="video"),
            stands("logo.png", "image/png", False),
            stands("LOGO.PNG", None, False),
            stands("a drawing", "image/webp", False),
            stands("icon.svg", "image/svg+xml", False),
            stands("scan.tiff", None, False),
            stands("unread.gif", None, False, taken={"state": "unknown", "at": JUNE}),
            stands("screenshot.png", "image/png", True, taken=DATED),
            stands("in utc.webp", None, True, taken={"state": "utc", "at": JUNE}),
            stands("backed up.png", "image/png", True, backed=True),
            stands("put into an album.png", "image/png", True, album=True),
        ],
    },
    {
        "name": "only the formats a camera writes go without a date; one nobody has heard of doesn't",
        "photos": [
            stands("one.jfif", None, True),
            stands("two.hif", None, True),
            stands("three.CR3", None, True),
            stands("no name of a type", "image/x-nikon-nef", True),
            stands("no name of a type either", "IMAGE/JPEG", True),
            stands("diagram.xbm", "image/x-xbitmap", False),
            stands("next.jxl", "image/jxl", False),
            stands("later.xyz", "image/x-something-new", False),
            stands("nothing known", "image/", False),
            stands("dated.xyz", "image/x-something-new", True, taken=DATED),
        ],
    },
    {
        "name": "a time in a state of a later app is none",
        "photos": [
            stands("next.png", None, False, taken=DATED, later=5),
            stands("last.png", None, False, taken=DATED, later=255),
            stands("next.jpg", None, True, taken=DATED, later=5),
            stands("backed up.png", None, True, taken=DATED, later=5, backed=True),
        ],
    },
    {
        "name": "one picture stands for a pair, in one folder",
        "photos": [
            stands("IMG_1.HEIC", None, True, pair=half("live-still")),
            stands("IMG_1.MOV", None, False, kind="video", pair=half("live-video")),
            stands("DSC_1.NEF", None, False, pair=half("raw", OTHER_PAIR)),
            stands("DSC_1.JPG", None, True, pair=half("raw-jpeg", OTHER_PAIR)),
            stands("alone.MOV", None, True, kind="video", pair=half("live-video"), folder="d"),
            stands("alone.NEF", None, True, pair=half("raw"), folder="d"),
        ],
    },
    {
        "name": "a pair's id on the wrong halves hides nothing",
        "photos": [
            stands("one.HEIC", None, True, pair=half("live-still")),
            stands("two.HEIC", None, True, pair=half("live-still")),
            stands("three.NEF", None, True, pair=half("raw")),
            stands("four.JPG", None, True, pair=half("raw-jpeg", OTHER_PAIR)),
        ],
    },
]


# A family's photo: whether this account sealed it, whether its folder is an album, whether a phone of this
# person's backs up to there, and whether it is in Yours too.
def in_yours(name, yours, own=True, album=False, backed=False):
    return {"name": name, "own": own, "album": album, "backedUp": backed, "yours": yours}


yours = [
    in_yours("one's own", True),
    in_yours("somebody else's", False, own=False),
    in_yours("one's own in an album, a copy of what Yours has", False, album=True),
    in_yours("one's own in an album a phone backs up to: there is no other", True, album=True, backed=True),
    in_yours("somebody else's, in the same place", False, own=False, album=True, backed=True),
]


# id, what it says of its time, marks
def at(n, taken, marks=1):
    return {"id": photo_id(n), "taken": taken, "marks": marks}


local = lambda ms, offset=0: {"state": "local", "at": ms, "offsetMinutes": offset}
MAY_31_2330_UTC = 1717198200000
timeline = [
    {
        "name": "by the clock where it was taken; a moment alone, and a day of change, by this device's",
        "zone": [[None, 120]],
        "indexes": [{"wanted": 1, "photos": [
            at(1, local(MAY_31_2330_UTC, 540)),
            at(2, {"state": "utc", "at": MAY_31_2330_UTC}),
            at(3, {"state": "unknown", "at": MAY_31_2330_UTC + 1000}),
            at(4, {"state": "local-no-offset", "at": MAY_31_2330_UTC + 60000}),
        ]}],
        "order": [3, 2, 4, 1],
        "months": [{"year": 2024, "month": 6, "first": 0, "count": 2}, {"year": 2024, "month": 5, "first": 2, "count": 2}],
    },
    {
        "name": "this device's clock as it was then: summer time ends in between",
        # Lisbon: UTC+1 until 27 October 2024, 01:00 UTC.
        "zone": [[None, 60], [1729990800000, 0]],
        "indexes": [{"wanted": 1, "photos": [
            at(1, {"state": "utc", "at": 1729990740000}),
            at(2, {"state": "utc", "at": 1729990860000}),
        ]}],
        "order": [1, 2],
        "months": [{"year": 2024, "month": 10, "first": 0, "count": 2}],
    },
    {
        "name": "taken in one moment: by id, the lowest first",
        "zone": [[None, 0]],
        "indexes": [{"wanted": 1, "photos": [at(3, local(JUNE)), at(1, local(JUNE)), at(2, local(JUNE))]}],
        "order": [1, 2, 3],
        "months": [{"year": 2024, "month": 6, "first": 0, "count": 3}],
    },
    {
        "name": "Yours: all of one's own drive that is shown, and of the family's what is one's own",
        "zone": [[None, 0]],
        "indexes": [
            {"wanted": 1, "photos": [at(1, local(JUNE), 1), at(2, local(JUNE + 1), 2)]},
            {"wanted": 17, "photos": [
                at(3, local(JUNE + 2), 25), at(4, local(JUNE + 3), 1), at(5, local(JUNE + 4), 24), at(6, local(JUNE + 5), 9),
            ]},
        ],
        "order": [3, 1],
        "months": [{"year": 2024, "month": 6, "first": 0, "count": 2}],
    },
    {
        "name": "months without photos aren't there, whatever the years between",
        "zone": [[None, 0]],
        "indexes": [{"wanted": 1, "photos": [
            at(1, local(1704067200000)),  # 1 January 2024, 00:00
            at(2, local(1704067199999)),  # a millisecond before
            at(3, local(-2177452800000)),  # 1 January 1901
            at(4, local(-62125920000000)),  # 23 April of the year 1
            at(5, local(-3600000)),  # 31 December 1969, 23:00
        ]}],
        "order": [1, 2, 5, 3, 4],
        "months": [
            {"year": 2024, "month": 1, "first": 0, "count": 1},
            {"year": 2023, "month": 12, "first": 1, "count": 1},
            {"year": 1969, "month": 12, "first": 2, "count": 1},
            {"year": 1901, "month": 1, "first": 3, "count": 1},
            {"year": 1, "month": 4, "first": 4, "count": 1},
        ],
    },
    {
        "name": "before this device's clock is known, it is the part without a beginning, wherever that stands",
        "zone": [[MAY_31_2330_UTC, 120], [None, 60]],
        "indexes": [{"wanted": 1, "photos": [
            at(1, {"state": "utc", "at": MAY_31_2330_UTC - 1}),
            at(2, {"state": "utc", "at": MAY_31_2330_UTC}),
            at(3, {"state": "local-no-offset", "at": MAY_31_2330_UTC + 3600000}),
        ]}],
        "order": [2, 3, 1],
        "months": [{"year": 2024, "month": 6, "first": 0, "count": 3}],
    },
    {
        "name": "and UTC where there is none",
        "zone": [[MAY_31_2330_UTC, 120]],
        "indexes": [{"wanted": 1, "photos": [
            at(1, {"state": "utc", "at": MAY_31_2330_UTC - 1}),
            at(2, {"state": "utc", "at": MAY_31_2330_UTC}),
        ]}],
        "order": [2, 1],
        "months": [{"year": 2024, "month": 6, "first": 0, "count": 1}, {"year": 2024, "month": 5, "first": 1, "count": 1}],
    },
    {"name": "nothing", "zone": [[None, 0]], "indexes": [{"wanted": 1, "photos": []}], "order": [], "months": []},
]

# n, name, the half it is. `folder`: another than the first. `unknown`: in the index, and no row of it here.
# `shown`: a video or a RAW that stands in the timeline itself, as no picture of its folder stands for it.
# `now`: what the tree has by now, another version or other details than were read.
def pair_file(n, name, pair, folder="c", unknown=False, now=None, shown=False):
    return {
        "id": photo_id(n),
        "name": name,
        "folderId": f"c0000000-0000-4000-8000-{ord(folder):012d}",
        "pair": pair,
        **({"unknown": True} if unknown else {}),
        **({"now": now} if now else {}),
        **({"shown": True} if shown else {}),
    }


STILL = pair_file(1, "IMG_1.HEIC", half("live-still"))
VIDEO = pair_file(2, "IMG_1.MOV", half("live-video"))
STILL_COPY = pair_file(3, "IMG_1 (copy).HEIC", half("live-still"))
VIDEO_COPY = pair_file(4, "IMG_1 (copy).MOV", half("live-video"))


# `along`: every photo that has a file going along with it, and that file. `reading`: not all is read yet.
def goes(name, files, along, reading=False):
    return {"name": name, "reading": reading, "files": files, "along": [[photo_id(a), photo_id(b)] for a, b in along]}


halves = [
    goes(
        "the file hidden behind it, whatever it is called, and nothing of any other",
        [
            pair_file(1, "Beach.HEIC", half("live-still")),
            VIDEO,
            pair_file(3, "DSC_9.JPG", half("raw-jpeg", OTHER_PAIR)),
            pair_file(4, "DSC_9.ARW", half("raw", OTHER_PAIR)),
            pair_file(6, "IMG_1.MOV", half("live-video", "9" * 32)),
        ],
        [(1, 2), (3, 4)],
    ),
    goes("a Live Photo's number and a RAW's are two, also where they are the same", [STILL, pair_file(2, "IMG_1.DNG", half("raw"))], []),
    goes("of two pairs that were one before they were copied, each its own", [STILL, VIDEO, STILL_COPY, VIDEO_COPY], [(1, 2), (3, 4)]),
    goes("a copy of the picture alone has none: the video is the first one's", [STILL, VIDEO, STILL_COPY], [(1, 2)]),
    goes("nor does a copy of the video alone go along", [STILL, VIDEO, VIDEO_COPY], [(1, 2)]),
    goes("none where two pictures have one name", [STILL, VIDEO, pair_file(5, "img_1.heic", half("live-still"))], []),
    goes("none where two videos have one name", [STILL, VIDEO, pair_file(6, "IMG_1.MOV", half("live-video"))], []),
    goes("two alone in a folder need no name in common", [STILL_COPY, VIDEO], [(3, 2)]),
    goes("while photos are still to be read they do: the first one may be among them", [STILL_COPY, VIDEO], [], reading=True),
    goes("and with it they are a pair before all is read", [STILL, VIDEO], [(1, 2)], reading=True),
    goes("none while a file of the pair isn't known here: it may be beside them", [STILL, VIDEO, {**STILL_COPY, "unknown": True}], []),
    goes("a copy of the video that is shown somewhere else is no reason to leave it behind", [STILL, VIDEO, pair_file(4, "IMG_1.MOV", half("live-video"), folder="d", unknown=True, shown=True)], [(1, 2)]),
    goes("a copy in another folder is no reason to leave it behind", [STILL, VIDEO, pair_file(3, "IMG_1.HEIC", half("live-still"), folder="d")], [(1, 2)]),
    goes("none from another folder", [STILL, pair_file(2, "IMG_1.MOV", half("live-video"), folder="d", shown=True)], []),
    goes("none of another version by now", [STILL, {**VIDEO, "now": "version"}], []),
    goes("none with other details by now", [STILL, {**VIDEO, "now": "details"}], []),
    goes("none for a picture replaced meanwhile", [{**STILL, "now": "version"}, VIDEO], []),
    goes("none for a picture with other details by now", [{**STILL, "now": "details"}, VIDEO], []),
    goes("one half alone is a photo, or a video, like any other", [STILL, pair_file(4, "DSC_9.ARW", half("raw", OTHER_PAIR))], []),
    goes("an ending so long that little is left of the name is none", [pair_file(1, "a." + "b" * 127, half("live-still")), pair_file(2, "a." + "c" * 127, half("live-video"))], [], reading=True),
    goes("one a letter shorter is one", [pair_file(1, "a." + "b" * 126, half("live-still")), pair_file(2, "a." + "c" * 126, half("live-video"))], [(1, 2)], reading=True),
]

# A photo that was read, and then changed: other details, or another content too. `waits`: whether it's in the
# timeline while the new value is on its way. `meanwhile`: what happens while it's opened, `gone` (into the
# Trash) or `again` (it changes once more, to `last`). `ends`: when it stands at once all is read; None for not
# in the timeline.
def file_as(name, taken=None, backed=False):
    return {"name": name, "taken": taken, "backedUp": backed}


def turns(name, was, now, waits, ends, meanwhile=None, last=None):
    return {"name": name, "was": was, "now": now, "waits": waits, "meanwhile": meanwhile, "last": last, "ends": ends}


rereads = [
    turns("a JPEG without a date is a PNG now: drawn until it's read, and then not", file_as("a.jpg"), file_as("a.png"), True, None),
    turns("a PNG in a backup, moved out of it", file_as("a.png", backed=True), file_as("a.png"), True, None),
    turns("and one that was in no timeline isn't before it's read", file_as("a.png"), file_as("a.jpg", JUNE), False, JUNE),
    turns("a photo deleted while it's read stays away", file_as("a.jpg", JUNE), file_as("a.jpg", JUNE + 1), True, None, meanwhile="gone"),
    turns("one that changes while it's read is what it is at last", file_as("a.jpg", JUNE), file_as("a.jpg", JUNE + 1), True, JUNE + 2, meanwhile="again", last=file_as("a.jpg", JUNE + 2)),
    turns("one that changes twice stands as it was when it was read", file_as("a.png", backed=True), file_as("a.png"), True, JUNE, meanwhile="again", last=file_as("a.jpg", JUNE)),
]

out = {
    "about": "Written by make_photo_index_cases.py; photo-index-cases.md says what each part is.",
    "root": b64(ROOT),
    "userId": USER,
    "workspaceId": SPACE,
    "nonce": b64(NONCE),
    "entries": [{"name": name, "entry": e, "hex": packed(e).hex()} for name, e in ENTRIES],
    "index": index,
    "refused": refused,
    "files": files,
    "shown": shown,
    "yours": yours,
    "timeline": timeline,
    "halves": halves,
    "rereads": rereads,
}
pathlib.Path(__file__).with_name("photo-index-cases.json").write_text(json.dumps(out, indent=4) + "\n")
