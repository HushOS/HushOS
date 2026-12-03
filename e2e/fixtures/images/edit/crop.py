"""
crop.json, which make.py has this write: the crop box while it is being chosen, held by the core
(crates/hushos-core/src/tools/image_crop.rs), which the phones call, and its web twin
(apps/web/src/lib/images/edit-crop.ts). Every outcome is worked out by hand, not as the clients do it.
A box is [left, top, width, height]; a handle is named by where it is on the box.
"""

import json

CORNER = "south-east"


def numbers():
    """A ratio's field, and what it says in hundredths; null is marked."""
    rows = [
        ("4", 400), ("2.39", 239), ("2,39", 239), ("1.5", 150), (".5", 50), ("2.", 200), (" 3 ", 300), ("007", 700),
        ("0.01", 1), ("10000", 1_000_000), ("10000.00", 1_000_000),
        ("10000.01", None), ("10001", None), ("99999999999999999999", None), ("0", None), ("0.00", None), ("", None), (".", None),
        ("1.234", None), ("1.2.3", None), ("1 000", None), ("-1", None), ("+1", None), ("1e3", None), ("٣", None), ("four", None),
    ]
    return [{"text": text, "out": out} for text, out in rows]


def drags():
    """One drag of a box, free or with a shape (across, down)."""
    photo, start = (400, 300), [100, 100, 120, 80]
    tall = [100, 100, 80, 120]
    film, whole = (1000, 667), [0, 124, 1000, 418]
    rows = [
        # Free: the corner goes where the finger does, to the nearest pixel.
        ("free", photo, start, None, CORNER, (10, -20), [100, 100, 130, 60]),
        ("free, from the other corner", photo, start, None, "north-west", (-30, -10), [70, 90, 150, 90]),
        ("free, between pixels", photo, start, None, CORNER, (10.4, 10.5), [100, 100, 130, 91]),
        ("free, past the opposite corner: a pixel is left", photo, start, None, "north-west", (500, 500), [219, 179, 1, 1]),
        ("free, out of the image", photo, start, None, CORNER, (900, 900), [100, 100, 300, 200]),
        ("free, an edge", photo, start, None, "west", (-20, 50), [80, 100, 140, 80]),
        ("free, the bottom edge", photo, start, None, "south", (50, 5), [100, 100, 120, 85]),
        ("moved, stopped at the left", photo, start, None, "move", (-150, 30), [0, 130, 120, 80]),
        ("moved, stopped in the corner, a shape or none", photo, start, (3, 2), "move", (400, 400), [280, 220, 120, 80]),
        # 3:2, from every corner.
        ("3:2 along its diagonal", photo, start, (3, 2), CORNER, (30, 20), [100, 100, 150, 100]),
        ("3:2 north-west", photo, start, (3, 2), "north-west", (-30, -20), [70, 80, 150, 100]),
        ("3:2 north-east", photo, start, (3, 2), "north-east", (30, -20), [100, 80, 150, 100]),
        ("3:2 south-west", photo, start, (3, 2), "south-west", (-30, 20), [70, 100, 150, 100]),
        # The diagonal's point nearest the finger: (146 x 3 + 80 x 2) / 13 = 46 boxes of 3 by 2, and (120 x 3 + 119 x 2) / 13.
        ("3:2 pulled only across", photo, start, (3, 2), CORNER, (26, 0), [100, 100, 138, 92]),
        ("3:2 pulled only down", photo, start, (3, 2), CORNER, (0, 39), [100, 100, 138, 92]),
        # At the edges of the image it stops whole.
        ("3:2 into the corner of the image", photo, start, (3, 2), CORNER, (900, 900), [100, 100, 300, 200]),
        ("3:2 stopped by the top", photo, start, (3, 2), "north-east", (900, -900), [100, 0, 270, 180]),
        ("3:2 stopped by the left", photo, start, (3, 2), "south-west", (-900, 900), [0, 100, 220, 147]),
        ("3:2 as small as it goes", photo, start, (3, 2), CORNER, (-500, -500), [100, 100, 2, 1]),
        ("3:2 by an edge, the other side from it", photo, start, (3, 2), "east", (30, 99), [100, 100, 150, 100]),
        ("3:2 by the top edge", photo, start, (3, 2), "north", (70, -20), [100, 80, 150, 100]),
        ("3:2 by the top edge, stopped by the top", photo, start, (3, 2), "north", (0, -900), [100, 0, 270, 180]),
        # Taller than wide.
        ("2:3", photo, tall, (2, 3), CORNER, (20, 30), [100, 100, 100, 150]),
        ("2:3 stopped by the bottom", photo, tall, (2, 3), CORNER, (900, 900), [100, 100, 133, 200]),
        # 2.39:1 in hundredths: (900 x 239 + 418 x 100) / 67121 x 239 = 914.7.
        ("2.39:1", film, whole, (239, 100), "north-west", (100, 0), [85, 159, 915, 383]),
        # A pixel on the shorter side is where a shape ends.
        ("100:1 as small as it goes", photo, [0, 10, 200, 2], (100, 1), CORNER, (-500, 0), [0, 10, 100, 1]),
        ("1:100 as small as it goes", photo, [10, 0, 2, 200], (1, 100), CORNER, (0, -500), [10, 0, 1, 100]),
        # An odd image's own shape: 51.08 wide, and 33.8 tall from 51.
        ("101:67", (101, 67), [0, 0, 101, 67], (101, 67), CORNER, (-50, -33), [0, 0, 51, 34]),
    ]
    return [
        {"name": name, "width": w, "height": h, "box": box, "shape": shape and list(shape), "handle": handle, "by": list(by), "out": out}
        for name, (w, h), box, shape, handle, by, out in rows
    ]


def pick(name, box, fields=None):
    return {"do": "pick", "pick": name, "box": box, **({"fields": list(fields)} if fields else {})}


def typed(across, down, box, wrong=(False, False)):
    return {"do": "type", "fields": [across, down], "box": box, "wrong": list(wrong)}


def swap(fields, box, wrong=(False, False)):
    return {"do": "swap", "fields": list(fields), "box": box, "wrong": list(wrong)}


def shift(down, box):
    return {"do": "shift", "down": down, "box": box}


def drag(start, to, box, handle=CORNER):
    """Taken hold of, moved and let go of."""
    return [{"do": "grab", "handle": handle, "at": list(start), "box": None}, move(to, box), {"do": "release", "box": box}]


def move(to, box):
    return {"do": "drag", "to": list(to), "box": box}


def runs():
    """A crop from its opening, step by step, and the box (and Custom's fields, and which are marked) after each."""
    whole = [0, 0, 400, 300]
    rows = [
        ("Shift down before a drag keeps the box's shape, drag after drag", (400, 300), [
            *drag((400, 300), (200, 250), [0, 0, 200, 250]),
            shift(True, [0, 0, 200, 250]),
            *drag((200, 250), (100, 125), [0, 0, 100, 125]),
            # (300 x 200 + 125 x 250) / 102500 of 250: 222.6 tall, and 178.4 wide from 223.
            *drag((100, 125), (300, 125), [0, 0, 178, 223]),
            shift(False, [0, 0, 178, 223]),
            *drag((178, 223), (300, 223), [0, 0, 300, 223]),
        ]),
        ("Shift in the middle of a drag counts at once, and so does letting go", (400, 300), [
            {"do": "grab", "handle": CORNER, "at": [400, 300], "box": whole},
            move((200, 150), [0, 0, 200, 150]),
            shift(True, [0, 0, 200, 150]),
            move((300, 150), [0, 0, 264, 198]),
            shift(False, [0, 0, 300, 150]),
            shift(True, [0, 0, 300, 150]),
            move((400, 200), [0, 0, 400, 200]),
            {"do": "release", "box": [0, 0, 400, 200]},
            shift(False, [0, 0, 400, 200]),
        ]),
        ("With a ratio picked Shift changes nothing", (400, 300), [
            pick("16:9", [0, 37, 400, 225]),
            shift(True, [0, 37, 400, 225]),
            # (240 x 16 + 135 x 9) / 337 x 16 = 240: to its own diagonal.
            *drag((400, 262), (240, 172), [0, 37, 240, 135]),
            shift(False, [0, 37, 240, 135]),
            pick("free", [0, 37, 240, 135]),
            *drag((240, 172), (300, 172), [0, 37, 300, 135]),
        ]),
        ("The fixed ratios follow a portrait image", (300, 400), [
            pick("4:3", [0, 0, 300, 400]),
            pick("3:2", [16, 0, 267, 400]),
            pick("16:9", [37, 0, 225, 400]),
            pick("square", [0, 50, 300, 300]),
            pick("free", [0, 50, 300, 300]),
        ]),
        ("Custom starts as the box's own shape, and keeps it", (400, 300), [
            *drag((400, 300), (200, 250), [0, 0, 200, 250]),
            pick("custom", [0, 0, 200, 250], ("4", "5")),
            *drag((200, 250), (100, 125), [0, 0, 100, 125]),
            pick("custom", [0, 0, 100, 125], ("4", "5")),
            swap(("5", "4"), [12, 0, 375, 300]),
            swap(("4", "5"), [80, 0, 240, 300]),
        ]),
        ("Custom shows it rounded, and keeps it exactly until a number is typed", (400, 300), [
            *drag((400, 300), (301, 200), [0, 0, 301, 200]),
            pick("custom", [0, 0, 301, 200], ("1.51", "1")),
            # 99.7 tall at 301:200; at 1.51:1 it would be 99.
            *drag((301, 200), (150, 100), [0, 0, 150, 100]),
            typed("1.51", "1.0", [0, 17, 400, 265]),
        ]),
        ("Small whole numbers only where they say something: 276 by 273 is no 92:91", (400, 300), [
            *drag((400, 300), (276, 273), [0, 0, 276, 273]),
            pick("custom", [0, 0, 276, 273], ("1.01", "1")),
            pick("free", [0, 0, 276, 273]),
            *drag((276, 273), (320, 180), [0, 0, 320, 180]),
            pick("custom", [0, 0, 320, 180], ("16", "9")),
        ]),
        ("A portrait box is so many to 1 the other way", (400, 300), [
            *drag((400, 300), (200, 299), [0, 0, 200, 299]),
            pick("custom", [0, 0, 200, 299], ("1", "1.5")),
        ]),
        ("A typed ratio is as typed on any photo: 4:5 on a landscape one", (400, 300), [
            pick("custom", whole, ("4", "3")),
            typed("4", "5", [80, 0, 240, 300]),
            swap(("5", "4"), [12, 0, 375, 300]),
            pick("4:3", whole),
            pick("custom", whole, ("4", "3")),
        ]),
        ("and on a portrait one", (300, 400), [
            pick("custom", [0, 0, 300, 400], ("3", "4")),
            typed("4", "5", [0, 12, 300, 375]),
            typed("16", "9", [0, 115, 300, 169]),
        ]),
        ("Two decimals, with a comma as with a full stop", (1000, 667), [
            pick("custom", [0, 0, 1000, 667], ("1.5", "1")),
            typed("2,39", "1", [0, 124, 1000, 418]),
            swap(("1", "2,39"), [360, 0, 279, 667]),
            typed("1", "2.39", [360, 0, 279, 667]),
        ]),
        ("What isn't a number leaves the box and marks its field", (400, 300), [
            pick("custom", whole, ("4", "3")),
            typed("1", "1", [50, 0, 300, 300]),
            typed("", "1", [50, 0, 300, 300], (True, False)),
            typed("0", "1", [50, 0, 300, 300], (True, False)),
            typed("4", "1.234", [50, 0, 300, 300], (False, True)),
            typed("x", "y", [50, 0, 300, 300], (True, True)),
            # The shape it had goes on holding.
            *drag((350, 300), (250, 200), [50, 0, 200, 200]),
            typed("", "4", [50, 0, 200, 200], (True, False)),
            swap(("4", ""), [50, 0, 200, 200], (False, True)),
            typed("4", "3", whole),
        ]),
        ("A ratio the image has no box of is marked whole", (400, 300), [
            pick("custom", whole, ("4", "3")),
            typed("400", "1", [0, 149, 400, 1]),
            typed("401", "1", [0, 149, 400, 1], (True, True)),
            typed("10000", "1", [0, 149, 400, 1], (True, True)),
            swap(("1", "10000"), [0, 149, 400, 1], (True, True)),
            typed("1", "300", [199, 0, 1, 300]),
            typed("1", "301", [199, 0, 1, 300], (True, True)),
            pick("free", [199, 0, 1, 300]),
            pick("custom", [199, 0, 1, 300], ("1", "300")),
            # 300:1 the other way round is a box this image has.
            swap(("300", "1"), [0, 149, 400, 1]),
        ]),
        ("and the shape the box had goes on holding", (400, 300), [
            pick("custom", whole, ("4", "3")),
            typed("1", "1", [50, 0, 300, 300]),
            typed("401", "1", [50, 0, 300, 300], (True, True)),
            *drag((350, 300), (250, 200), [50, 0, 200, 200]),
        ]),
        ("10,000:1 where there is room for it", (10000, 100), [
            pick("custom", [0, 0, 10000, 100], ("100", "1")),
            typed("10000", "1", [0, 49, 10000, 1]),
        ]),
    ]
    return [{"name": name, "width": w, "height": h, "steps": steps} for name, (w, h), steps in rows]


def write(path):
    """Each kind of row under its name, a row to a line; a run's steps one to a line too."""
    def line(row):
        return json.dumps(row, ensure_ascii=False)

    def run(row):
        steps = ",\n".join("   " + line(step) for step in row["steps"])
        head = line({key: value for key, value in row.items() if key != "steps"})
        return f'  {head[:-1]}, "steps": [\n{steps}\n  ]}}'

    kinds = [
        f' "numbers": [\n{",\n".join("  " + line(row) for row in numbers())}\n ]',
        f' "drags": [\n{",\n".join("  " + line(row) for row in drags())}\n ]',
        f' "runs": [\n{",\n".join(run(row) for row in runs())}\n ]',
    ]
    with open(path, "w") as file:
        file.write("{\n" + ",\n".join(kinds) + "\n}\n")


if __name__ == "__main__":
    import os

    write(os.path.join(os.path.dirname(os.path.abspath(__file__)), "crop.json"))
