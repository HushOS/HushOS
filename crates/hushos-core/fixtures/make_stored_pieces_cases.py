"""Writes stored-pieces-cases.json: where a file's chunks are in its pieces, worked out by a third implementation.

`drive/stored_pieces.rs` and the web's `stored-pieces.ts` read them. A case without `asks` is a cut both refuse; an
ask whose `is` is null is one they refuse. Every range has both ends in it. Python's standard library only:

    bun run --cwd packages/crypto fixtures:stored-pieces
"""

import json
import pathlib

CHUNK = 8 * 1024 * 1024
SEALED = CHUNK + 16
WINDOW = 64 * 1024 + 16


def padded(length):
    if length <= 256:
        return 256
    exponent = length.bit_length() - 1
    step = 1 << (exponent - exponent.bit_length())
    return -(-length // step) * step


def layout(suite, size, thumbnail):
    """How many chunks, and how long the stored file is."""
    trailer = thumbnail + 16 if thumbnail else 0
    length = size if suite < 3 else padded(size + trailer) - trailer
    chunks = max(1, -(-length // CHUNK))
    return chunks, length + 16 * chunks + trailer


def piece(start, length):
    return {"from": str(start), "bytes": str(length)}


cases = []


def case(name, suite, size, thumbnail, begins, asks):
    """`begins`: where the pieces after the first begin."""
    chunks, end = layout(suite, size, thumbnail)
    begins = [0, *begins]
    ends = [*begins[1:], end]

    def find(first, last):
        [(at, start)] = [(at, a) for at, (a, z) in enumerate(zip(begins, ends)) if a <= first and last < z]
        return {"piece": at, "start": first - start, "end": last - start}

    def chunk(index):
        return find(index * SEALED, end - 1 if index == chunks - 1 else (index + 1) * SEALED - 1)

    answered = []
    for ask in asks:
        if ask == "thumbnail":
            answered.append({"thumbnail": True, "is": find(max(0, end - WINDOW), end - 1)})
        elif isinstance(ask, int):
            answered.append({"chunk": ask, "is": chunk(ask) if ask < chunks else None})
        else:
            offset, length = ask
            index, skip = divmod(offset, CHUNK)
            found = length > 0 and offset + length <= size
            answered.append(
                {
                    "offset": offset,
                    "length": length,
                    "is": {"index": index, **chunk(index), "skip": skip, "take": min(length, CHUNK - skip)}
                    if found
                    else None,
                }
            )
    cases.append(
        {
            "name": name,
            "suite": suite,
            "plaintextSize": size,
            "thumbnailBytes": thumbnail,
            "pieces": [piece(a, z - a) for a, z in zip(begins, ends)],
            "asks": answered,
        }
    )


def refused(name, pieces, suite=4, size=20_000_000):
    thumbnail = 500 if suite == 4 else 2000
    given = [each if isinstance(each, dict) else piece(*each) for each in pieces]
    cases.append(
        {
            "name": name,
            "suite": suite,
            "plaintextSize": size,
            "thumbnailBytes": thumbnail,
            "pieces": given,
            "asks": None,
        }
    )


SIZE = 20_000_000
case("one piece", 4, SIZE, 500, [], [0, 1, 2, 3, "thumbnail", (0, 1), (CHUNK - 1, 2), (CHUNK, SIZE - CHUNK), (SIZE - 1, 1), (SIZE - 1, 2), (SIZE, 1), (5, 0)])
case("a piece for each chunk", 4, SIZE, 500, [SEALED, 2 * SEALED], [0, 1, 2, 3, "thumbnail", (CHUNK - 1, 2), (2 * CHUNK, SIZE - 2 * CHUNK)])
case("pieces of different sizes", 4, SIZE, 0, [2 * SEALED], [0, 1, 2, (CHUNK + 7, 3000), (2 * CHUNK - 1, 100), (2 * CHUNK, 100)])
# Of several chunks the last is never shorter than this, and a thumbnail's window never longer.
assert layout(4, CHUNK + 3000, 65_536) == (2, SEALED + 262_160) and 262_160 > WINDOW
case("the shortest last chunk beside another", 4, CHUNK + 3000, 65_536, [SEALED], [1, "thumbnail", (CHUNK, 3000)])
case("an empty file", 4, 0, 0, [], [0, 1, (0, 1), (0, 0)])
case("32 GB in pieces of 5 GiB", 4, 32_000_000_000, 60_000, [k * 639 * SEALED for k in range(1, 6)], [0, 638, 639, 3814, "thumbnail", (639 * CHUNK - 1, CHUNK), (31_999_999_999, 1)])
LONG = 2000 * CHUNK + 5
CHUNKS, _ = layout(4, LONG, 0)
assert CHUNKS > 2001
case("chunks of padding alone", 4, LONG, 0, [2001 * SEALED], [2000, 2001, CHUNKS - 1, CHUNKS, (LONG - 1, 1)])
case("a file of suite 3", 3, SIZE, 500, [], [2, "thumbnail", (CHUNK + 1, 9)])
case("a file of suite 2, without padding", 2, CHUNK + 10, 2000, [], [1, "thumbnail", (CHUNK, 10), (CHUNK, 11)])

_, END = layout(4, SIZE, 500)
refused("no pieces", [])
refused("the last piece missing", [(0, SEALED), (SEALED, SEALED)])
refused("a byte short", [(0, END - 1)])
refused("a byte more", [(0, END + 1)])
refused("a gap", [(0, SEALED), (2 * SEALED, END - 2 * SEALED)])
refused("a chunk twice", [(0, 2 * SEALED), (SEALED, END - SEALED)])
refused("out of order", [(SEALED, END - SEALED), (0, SEALED)])
refused("beginning behind the first byte", [(SEALED, END - SEALED)])
refused("a chunk in two pieces", [(0, SEALED + 1), (SEALED + 1, END - SEALED - 1)])
refused("an empty piece", [(0, SEALED), (SEALED, 0), (SEALED, END - SEALED)])
# The last chunk is full, so the thumbnail behind it begins where another chunk would.
refused("the thumbnail in a piece of its own", [(0, SEALED), (SEALED, 2016)], suite=2, size=CHUNK)
for name, start, length in [
    ("a number with a zero before it", "00", str(END)),
    ("a number with a sign", "+0", str(END)),
    ("a number with a space", " 0", str(END)),
    ("no number", "0", ""),
    ("a number with an exponent", "0", "2e7"),
    ("a number below nothing", "0", f"-{END}"),
    ("a number past what every client counts to", "0", str(2**53)),
]:
    refused(name, [{"from": start, "bytes": length}])
refused("more bytes than any file, in two", [(0, SEALED), (SEALED, 2**64 - 1)])

out = pathlib.Path(__file__).with_name("stored-pieces-cases.json")
out.write_text(json.dumps({"cases": cases}, indent=4, ensure_ascii=False) + "\n")
