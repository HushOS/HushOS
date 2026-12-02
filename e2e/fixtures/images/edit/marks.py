"""
marks.json, which make.py has this write: the image editor's marks as objects, held by the core
(crates/hushos-core/src/tools/image_marks.rs) and its web twin (apps/web/src/lib/images/edit-marks.ts).

Outcomes are stated here by hand, from pictures small enough to work out on paper, not computed as the
clients compute them; only `maps` is worked out, a point carried through the operations one by one.
Points are continuous: the first pixel's centre is (0.5, 0.5).
"""

import json

RED, YELLOW, BLUE, BLACK = 0xE53935, 0xFFD60A, 0x0071E3, 0x000000
W, H = 96, 64


def crop(left, top, width, height):
    return {"op": "crop", "left": left, "top": top, "width": width, "height": height}


def turn(turns):
    return {"op": "rotate", "turns": turns}


def flip(direction):
    return {"op": "flip", "direction": direction}


def resize(width, height):
    return {"op": "resize", "width": width, "height": height}


def redact(left, top, width, height, colour=BLACK):
    return {"op": "redact", "left": left, "top": top, "width": width, "height": height, "colour": colour}


def box(left, top, width, height, colour=RED, stroke=4, angle=0):
    return {"op": "box", "left": left, "top": top, "width": width, "height": height, "colour": colour, "stroke": stroke, "angle": angle}


def arrow(x1, y1, x2, y2, colour=BLUE, stroke=4):
    return {"op": "arrow", "x1": x1, "y1": y1, "x2": x2, "y2": y2, "colour": colour, "stroke": stroke}


def line(points, colour=YELLOW, stroke=8, angle=0):
    return {"op": "highlight", "points": [list(p) for p in points], "colour": colour, "stroke": stroke, "angle": angle}


def text(x, y, words="Hello", colour=RED, size=10, angle=0, mirrored=False):
    return {"op": "text", "x": x, "y": y, "text": words, "colour": colour, "size": size, "angle": angle, "mirrored": mirrored}


def carried(point, ops):
    """A point of the first image after `ops`, one operation at a time."""
    x, y = point
    width, height = W, H
    for op in ops:
        if op["op"] == "crop":
            x, y, width, height = x - op["left"], y - op["top"], op["width"], op["height"]
        elif op["op"] == "flip":
            x, y = (width - x, y) if op["direction"] == "horizontal" else (x, height - y)
        elif op["op"] == "rotate":
            for _ in range(op["turns"]):
                x, y, width, height = height - y, x, height, width
        elif op["op"] == "resize":
            x, y, width, height = x * op["width"] / width, y * op["height"] / height, op["width"], op["height"]
    return [x, y]


def maps():
    mark = box(10, 10, 20, 12)
    lists = [
        [],
        [crop(8, 4, 60, 50)],
        [turn(1)],
        [turn(2)],
        [turn(3)],
        [flip("horizontal")],
        [flip("vertical")],
        # A resize whose sides don't round alike: 96 x 64 to 47 x 31.
        [resize(47, 31)],
        [crop(8, 4, 60, 50), turn(1), resize(25, 30), flip("vertical"), crop(3, 2, 20, 25), turn(3)],
        [turn(1), turn(1), flip("horizontal"), box(0, 0, 5, 5), resize(33, 17), flip("vertical")],
    ]
    points = [[10, 10], [30, 22], [0.5, 63.5]]
    return [
        {"width": W, "height": H, "ops": [mark, *after], "index": 0, "points": points, "out": [carried(p, after) for p in points]}
        for after in lists
    ]


def names():
    return [
        {"op": arrow(0, 0, 9, 9, RED), "out": "Arrow, red"},
        {"op": box(0, 0, 9, 9, BLUE), "out": "Box, blue"},
        {"op": line([(0, 0)]), "out": "Highlight, yellow"},
        {"op": redact(0, 0, 9, 9), "out": "Redaction, black"},
        {"op": redact(0, 0, 9, 9, 0x0A7C5C), "out": "Redaction, #0A7C5C"},
        {"op": text(0, 0, " Hello there "), "out": "Text, Hello there"},
        {"op": text(0, 0, "Hello\nthere"), "out": "Text, Hello there"},
        {"op": turn(1), "out": None},
    ]


def sizes():
    """The least, the usual and the most of what the size control offers: a quarter to four times it (a text from 0.4)."""
    return [
        {"kind": "arrow", "width": 4000, "height": 3000, "out": [5, 20, 80]},
        {"kind": "box", "width": 96, "height": 64, "out": [1, 2, 8]},
        {"kind": "highlight", "width": 3000, "height": 4000, "out": [25, 100, 400]},
        {"kind": "highlight", "width": 96, "height": 64, "out": [2, 8, 32]},
        {"kind": "text", "width": 4000, "height": 3000, "out": [67, 167, 668]},
        {"kind": "text", "width": 96, "height": 64, "out": [6, 16, 64]},
        # Never past what an operation may hold.
        {"kind": "text", "width": 90000, "height": 90000, "out": [1638, 4096, 4096]},
    ]


def unders():
    """Which mark is under a point. `widths`: each text's width, by index."""
    outline = box(10, 10, 40, 40)  # ink: 8..12 and 48..52 each way
    cases = [
        ("inside a box's outline is empty", [outline], (30, 30), 2, None),
        ("a box's stroke, within the slop", [outline], (14, 30), 2.5, 0),
        ("a box's stroke, past the slop", [outline], (15, 30), 2.5, None),
        ("the topmost of two", [redact(10, 10, 30, 30), redact(20, 20, 30, 30)], (25, 25), 2, 1),
        ("only the lower one there", [redact(10, 10, 30, 30), redact(20, 20, 30, 30)], (12, 12), 0, 0),
        # What is right under the point is taken before a stroke merely near it.
        ("a thin arrow near, a box under", [redact(10, 10, 30, 30), arrow(43, 0, 43, 60, stroke=2)], (39, 20), 6, 0),
        ("an arrow's shaft", [arrow(10, 10, 80, 10)], (40, 13), 2, 0),
        # Its wings: 16 long at 28 degrees back from the tip at (80, 30), so near (70, 25).
        ("an arrow's wing", [arrow(10, 30, 80, 30)], (70, 24.7), 0, 0),
        ("between its wings' ends and shaft", [arrow(10, 30, 80, 30)], (64, 34), 0, None),
        ("a line's bend", [line([(10, 10), (40, 10), (40, 50)])], (42, 30), 0, 0),
        ("inside a line's bend", [line([(10, 10), (40, 10), (40, 50)])], (30, 30), 2, None),
        ("a dot", [line([(40, 30)])], (43, 31), 0, 0),
        ("a text, by its width", [text(10, 10)], (38, 15), 0, 0),
        ("past a text's end", [text(10, 10)], (42, 15), 0, None),
        # After a crop and a turn, a press is looked up where the mark now is: (12, 12) is at (4, 8) after
        # the crop, then at (50 - 8, 4) after the quarter turn of a 60 x 50 picture.
        ("after a crop and a turn", [redact(10, 10, 4, 4), crop(8, 4, 60, 50), turn(1)], (42, 4), 0, 0),
        ("where it was before them", [redact(10, 10, 4, 4), crop(8, 4, 60, 50), turn(1)], (12, 12), 0, None),
        # At half the size a slop of 2 is 4 of the mark's own pixels.
        ("the slop after a resize", [redact(10, 10, 4, 4), resize(48, 32)], (8.5, 6), 2, 0),
        # Two lines of 10, the second 12 below the first: 22 tall.
        ("a text's second line", [text(10, 10, "Hello\nthere")], (20, 31), 0, 0),
        ("below it", [text(10, 10, "Hello\nthere")], (20, 33), 0, None),
        # Turned a quarter about its middle (40, 30), 40 by 20 is 30..50 by 10..50.
        ("a turned box's stroke", [box(20, 20, 40, 20, angle=900)], (40, 49), 0, 0),
        ("where it was before the turn", [box(20, 20, 40, 20, angle=900)], (21, 30), 0, None),
        # A square of 20 about (40, 30) turned an eighth: its corner is 14.1 right of the middle.
        ("a tilted box's corner", [box(30, 20, 20, 20, stroke=2, angle=450)], (53.5, 30), 0, 0),
        ("beside its tilted side", [box(30, 20, 20, 20, stroke=2, angle=450)], (49, 21), 0, None),
        ("a turned line", [line([(20, 30), (60, 30)], angle=900)], (40, 48), 0, 0),
        ("and where it was", [line([(20, 30), (60, 30)], angle=900)], (25, 30), 0, None),
        # Turned about its corner (40, 10): down from there, its letters' tops to the right.
        ("a turned text", [text(40, 10, angle=900)], (35, 35), 0, 0),
        ("a mirrored text goes the other way", [text(40, 10, mirrored=True)], (20, 15), 0, 0),
        ("a redaction over a text hides it from a press", [text(10, 10), redact(8, 8, 40, 16)], (20, 15), 2, 1),
    ]
    return [
        {"name": name, "width": W, "height": H, "ops": ops, "at": list(at), "slop": slop, "widths": [30 if op["op"] == "text" else 0 for op in ops], "out": out}
        for name, ops, at, slop, out in cases
    ]


def presses():
    """What a press takes: (index, handle) or nothing."""
    outline = box(10, 10, 40, 40)
    small = box(40, 30, 8, 8, stroke=2)
    two = [outline, small]
    cases = [
        ("no selection: a box's inside is empty", [outline], None, False, (30, 30), None),
        ("selected: its inside moves it", [outline], 0, False, (30, 25), (0, "move")),
        ("a corner of the selected one", [outline], 0, False, (52, 51), (0, "south-east")),
        ("its edge's middle", [outline], 0, False, (30, 9), (0, "north")),
        ("a corner is no handle until it is selected", [outline], None, False, (51, 51), (0, "move")),
        ("a mark inside the selected box is taken first", two, 0, False, (40, 34), (1, "move")),
        ("a small mark still moves from its middle", [small], 0, False, (44, 34), (0, "move")),
        ("and stretches from outside it", [small], 0, False, (50, 40), (0, "south-east")),
        # 8 wide: no room for handles at its edges' middles.
        ("a short edge has no middle handle: the nearer corner", [small], 0, False, (45, 28), (0, "north-east")),
        ("an arrow's end", [arrow(10, 10, 80, 10)], 0, False, (82, 11), (0, "end")),
        ("an arrow's start", [arrow(10, 10, 80, 10)], 0, False, (9, 9), (0, "start")),
        ("an arrow's middle", [arrow(10, 10, 80, 10)], 0, False, (45, 10), (0, "move")),
        ("a highlight only moves", [line([(10, 10), (80, 10)])], 0, False, (10, 10), (0, "move")),
        ("a text's corner", [text(10, 30)], 0, False, (42, 42), (0, "south-east")),
        ("empty picture", two, 0, False, (80, 60), None),
        # With a tool chosen, only the selected mark is taken: a new box may start over an old one.
        ("drawing: another mark is drawn over", [redact(10, 10, 20, 20), outline], 1, True, (80, 60), None),
        ("drawing over an old mark", [redact(60, 10, 30, 40), small], 1, True, (75, 30), None),
        ("drawing: the selected one still moves", [redact(60, 10, 30, 40), small], 0, True, (75, 30), (0, "move")),
        ("drawing: nothing selected", [redact(60, 10, 30, 40)], None, True, (75, 30), None),
        # An operation that isn't a mark can't be held.
        ("a selection that is a turn", [turn(2), redact(60, 10, 30, 40)], 0, False, (75, 30), (1, "move")),
        # Flipped, its own north-west corner is on the right: at (96 - 10, 10).
        ("handles after a flip", [outline, flip("horizontal")], 0, False, (87, 9), (0, "north-west")),
        # The handle that turns a mark: 12 above the middle of its top.
        ("the turning handle", [box(30, 30, 40, 20)], 0, False, (50, 17), (0, "rotate")),
        ("below it when its top is at the picture's", [box(30, 6, 40, 20)], 0, False, (51, 39), (0, "rotate")),
        ("beside it when that is past the picture too", [box(30, 6, 40, 52)], 0, False, (18, 32), (0, "rotate")),
        ("inside it when it fills the picture", [box(2, 2, 92, 60)], 0, False, (48, 14), (0, "rotate")),
        ("a turned one's is on its own top", [box(20, 20, 40, 20, angle=900)], 0, False, (62, 30), (0, "rotate")),
        ("a redaction has none", [redact(30, 30, 40, 20)], 0, False, (50, 18), None),
        ("nor has an arrow", [arrow(30, 40, 70, 40)], 0, False, (50, 26), None),
        # Turned a quarter, its own east side is at the bottom.
        ("a turned box's side", [box(20, 20, 40, 20, angle=900)], 0, False, (40, 52), (0, "east")),
    ]
    return [
        {
            "name": name, "width": W, "height": H, "ops": ops, "selected": selected, "drawing": drawing, "at": list(at), "near": {"slop": 3, "reach": 5, "arm": 12},
            "widths": [30 if op["op"] == "text" else 0 for op in ops], "out": out and {"index": out[0], "handle": out[1]},
        }
        for name, ops, selected, drawing, at, out in cases
    ]


def drags():
    shrunk = [resize(48, 32)]
    cases = [
        ("a box moves", [box(10, 10, 20, 20)], "move", (20, 20), (25, 18), box(15, 8, 20, 20)),
        ("by whole pixels", [box(10, 10, 20, 20)], "move", (20, 20), (21.4, 18.7), box(11, 9, 20, 20)),
        ("a box may hang over the edge", [box(10, 10, 20, 20)], "move", (12, 12), (2, 2), box(0, 0, 20, 20)),
        ("but what was grabbed stays in the picture", [box(10, 10, 20, 20)], "move", (28, 28), (-50, 28), box(-18, 10, 20, 20)),
        ("a redaction stays inside its image", [redact(10, 10, 20, 20)], "move", (28, 28), (5, 5), redact(0, 0, 20, 20)),
        ("and at the far side", [redact(10, 10, 20, 20)], "move", (12, 12), (94, 62), redact(76, 44, 20, 20)),
        ("a line moves whole", [line([(10, 10), (40, 12)])], "move", (20, 10), (25, 30), line([(15, 30), (45, 32)])),
        ("a corner", [box(10, 10, 20, 20)], "south-east", (30, 30), (40, 35), box(10, 10, 30, 25)),
        ("an edge moves only itself", [box(10, 10, 20, 20)], "west", (10, 20), (4, 50), box(4, 10, 26, 20)),
        ("a corner past the opposite one turns the box over", [box(30, 30, 20, 20)], "south-east", (50, 50), (20, 25), box(20, 25, 10, 5)),
        ("an edge past the opposite one", [redact(30, 30, 20, 20)], "north", (40, 30), (40, 60), redact(30, 50, 20, 10)),
        ("never nothing", [box(10, 10, 20, 20)], "east", (30, 20), (10, 20), box(10, 10, 1, 20)),
        ("a redaction never nothing, at the image's edge", [redact(86, 10, 10, 20)], "west", (86, 20), (96, 20), redact(95, 10, 1, 20)),
        ("a redaction covers every pixel it touches", [redact(10, 10, 20, 20)], "north-west", (10, 10), (8.4, 8.6), redact(8, 8, 22, 22)),
        ("grabbed a little off the corner, it doesn't jump", [box(10, 10, 20, 20)], "south-east", (32, 31), (42, 36), box(10, 10, 30, 25)),
        ("an arrow's end alone", [arrow(10, 10, 60, 10)], "end", (60, 10), (70, 40), arrow(10, 10, 70, 40)),
        ("an arrow's start alone", [arrow(10, 10, 60, 10)], "start", (10, 10), (0, 5), arrow(0, 5, 60, 10)),
        ("an arrow has no corners", [arrow(10, 10, 60, 10)], "south-east", (60, 10), (70, 40), None),
        ("a line has none either", [line([(10, 10), (40, 12)])], "south-east", (40, 12), (50, 40), None),
        # 30 wide, 10 tall, from its lower right corner twice as far along the diagonal.
        ("a text's corner changes its size", [text(10, 10)], "south-east", (40, 20), (70, 30), text(10, 10, size=20)),
        ("from the other side, the far corner stays", [text(40, 30)], "north-west", (40, 30), (10, 20), text(10, 20, size=20)),
        ("never turned over nor too small to take", [text(10, 10)], "south-east", (40, 20), (0, 0), text(10, 10, size=8)),
        # Turning: about the middle (48, 32), from straight above it.
        ("turned a quarter", [box(38, 22, 20, 20)], "rotate", (48, 12), (68, 32), box(38, 22, 20, 20, angle=900)),
        ("turned the other way", [box(38, 22, 20, 20, angle=100)], "rotate", (48, 12), (28, 32), box(38, 22, 20, 20, angle=2800)),
        # 12 across and 16 up: 36.87 degrees.
        ("turned freely, to a tenth of a degree", [box(38, 22, 20, 20)], "rotate", (48, 12), (60, 16), box(38, 22, 20, 20, angle=369)),
        ("near a quarter turn it is one", [box(38, 22, 20, 20)], "rotate", (48, 12), (68, 32.6), box(38, 22, 20, 20, angle=900)),
        ("a line about the middle of what it spans", [line([(28, 32), (68, 32)])], "rotate", (48, 12), (60, 16), line([(28, 32), (68, 32)], angle=369)),
        # The middle of 30 by 10 at (40, 30) is (55, 35); turned, its corner is 5 right and 15 above it.
        ("a text's middle stays", [text(40, 30)], "rotate", (55, 15), (75, 35), text(60, 20, angle=900)),
        ("turned in the picture's sense after a flip", [box(38, 22, 20, 20), flip("horizontal")], "rotate", (48, 12), (60, 16), box(38, 22, 20, 20, angle=3231)),
        ("a redaction never turns", [redact(38, 22, 20, 20)], "rotate", (48, 12), (68, 32), None),
        ("nor an arrow, but by its ends", [arrow(38, 22, 60, 22)], "rotate", (48, 12), (68, 32), None),
        # A turned mark's own sides: 30..50 by 10..50, its east side the lower one.
        ("a turned box's side, its far one staying", [box(20, 20, 40, 20, angle=900)], "east", (40, 50), (40, 60), box(15, 25, 50, 20, angle=900)),
        ("a turned box moves as the picture does", [box(20, 20, 40, 20, angle=900)], "move", (40, 12), (45, 15), box(25, 23, 40, 20, angle=900)),
        # From (40, 10) its 30 run down and its 10 to the left: its own lower right corner is (30, 40).
        ("a turned text's corner", [text(40, 10, size=10, angle=900)], "south-east", (30, 40), (20, 63), text(40, 10, size=18, angle=900)),
        ("a mirrored text's, its far corner staying", [text(40, 30, mirrored=True)], "south-east", (10, 40), (4, 42), text(40, 30, size=12, mirrored=True)),
        # Two lines are 22 tall: from 37.2 along the diagonal to twice that.
        ("a text of two lines", [text(10, 10, "Hello\nthere")], "south-east", (40, 32), (70, 54), text(10, 10, "Hello\nthere", size=20)),
        # After what came later: the pointer's way back to the mark's own pixels.
        ("after a half turn, right is left", [box(40, 20, 20, 20), turn(2)], "move", (50, 30), (60, 30), box(30, 20, 20, 20)),
        ("after a quarter turn, down is right", [box(40, 20, 20, 20), turn(1)], "move", (34, 50), (34, 60), box(50, 20, 20, 20)),
        ("after a crop, in the crop's pixels", [box(40, 20, 20, 20), crop(30, 10, 40, 40)], "move", (20, 20), (22, 24), box(42, 24, 20, 20)),
        ("held to the crop", [box(40, 20, 20, 20), crop(30, 10, 40, 40)], "move", (20, 20), (90, 20), box(60, 20, 20, 20)),
        ("at half the size, twice as far", [box(40, 20, 20, 20), *shrunk], "move", (25, 15), (28, 16), box(46, 22, 20, 20)),
        ("a redaction's edge at half the size", [redact(40, 20, 20, 20), *shrunk], "east", (30, 15), (33.2, 15), redact(40, 20, 27, 20)),
        ("flipped, the held corner is its own", [box(10, 10, 20, 20), flip("horizontal")], "north-west", (86, 10), (90, 6), box(6, 6, 24, 24)),
        ("not a mark", [turn(1)], "move", (5, 5), (6, 6), None),
    ]
    return [
        {"name": name, "width": W, "height": H, "ops": ops, "index": 0, "handle": handle, "from": list(a), "to": list(b), "textWidth": 30, "unit": 1, "stepped": False, "out": out}
        for name, ops, handle, a, b, out in cases
    ] + [
        {
            "name": f"stepped: {name}", "width": W, "height": H, "ops": [box(38, 22, 20, 20, angle=angle)], "index": 0, "handle": "rotate",
            "from": [48, 12], "to": to, "textWidth": 0, "unit": 1, "stepped": True, "out": box(38, 22, 20, 20, angle=out),
        }
        # 36.87 degrees is nearest 30 from upright, and 45 from 10.
        for name, angle, to, out in [("from upright", 0, [60, 16], 300), ("from a tilt", 100, [60, 16], 450)]
    ]


def nudges():
    cases = [
        ("a step right", [box(10, 10, 20, 20)], (1, 0), box(11, 10, 20, 20)),
        ("a step less than a pixel is one", [box(10, 10, 20, 20)], (0, -0.25), box(10, 9, 20, 20)),
        ("after a quarter turn, up is left", [box(40, 20, 20, 20), turn(1)], (0, -1), box(39, 20, 20, 20)),
        ("at half the size, two", [box(10, 10, 20, 20), resize(48, 32)], (1, 0), box(12, 10, 20, 20)),
        ("a redaction at its image's edge stays", [redact(0, 10, 20, 20)], (-1, 0), redact(0, 10, 20, 20)),
        ("its middle at the edge, a box stays", [box(-10, 10, 20, 20)], (-1, 0), box(-10, 10, 20, 20)),
        ("and comes back", [box(-10, 10, 20, 20)], (1, 0), box(-9, 10, 20, 20)),
    ]
    return [
        {"name": name, "width": W, "height": H, "ops": ops, "index": 0, "dx": by[0], "dy": by[1], "textWidth": 30, "out": out}
        for name, ops, by, out in cases
    ]


def copies():
    cases = [
        ("right and down", [box(10, 10, 20, 20)], 6, box(16, 16, 20, 20)),
        ("left and up where there is no room", [redact(76, 44, 20, 20)], 6, redact(70, 38, 20, 20)),
        ("in the picture's directions after a half turn", [box(40, 20, 20, 20), turn(2)], 6, box(34, 14, 20, 20)),
    ]
    return [
        {"name": name, "width": W, "height": H, "ops": ops, "index": 0, "by": by, "textWidth": 30, "out": out} for name, ops, by, out in cases
    ]


def turns():
    """An arrow key's turn on the handle: clockwise on the picture, about the mark's middle."""
    cases = [
        ("a degree", [box(38, 22, 20, 20)], 10, box(38, 22, 20, 20, angle=10)),
        ("back past upright", [box(38, 22, 20, 20)], -10, box(38, 22, 20, 20, angle=3590)),
        ("fifteen, from a tilt: the next whole step", [box(38, 22, 20, 20, angle=70)], 150, box(38, 22, 20, 20, angle=150)),
        ("fifteen back", [box(38, 22, 20, 20, angle=70)], -150, box(38, 22, 20, 20, angle=0)),
        ("clockwise on the picture after a flip", [box(38, 22, 20, 20), flip("vertical")], 10, box(38, 22, 20, 20, angle=3590)),
        ("a redaction", [redact(38, 22, 20, 20)], 10, None),
    ]
    return [
        {"name": name, "width": W, "height": H, "ops": ops, "index": 0, "by": by, "textWidth": 30, "out": out} for name, ops, by, out in cases
    ]


def orders():
    """
    A mark past the others, over or under: across a crop, turn, flip or resize it goes as that leaves it, so
    the picture changes only where it overlaps another. `out`: the list and where the mark is in it.
    """
    a, b, c = box(10, 10, 20, 12, RED), box(40, 10, 20, 12, BLUE), box(60, 40, 20, 12, YELLOW)
    half = resize(48, 32)
    cases = [
        ("forward past one", [a, b, c], 0, "forward", [b, a, c], 1),
        ("backward past one", [a, b, c], 2, "backward", [a, c, b], 1),
        ("to the front", [a, b, c], 0, "front", [b, c, a], 2),
        ("to the back", [a, b, c], 2, "back", [c, a, b], 0),
        ("forward at the front", [a, b], 1, "forward", None, None),
        ("to the front at the front, a turn after it", [a, b, turn(1)], 1, "front", None, None),
        ("backward at the back", [turn(1), a, b], 1, "backward", None, None),
        ("over a redaction", [a, redact(0, 0, 9, 9), b], 0, "forward", [redact(0, 0, 9, 9), a, b], 1),
        ("under a redaction, which stays", [redact(0, 0, 9, 9), a], 1, "backward", [a, redact(0, 0, 9, 9)], 0),
        ("a redaction itself", [redact(0, 0, 9, 9), a], 0, "forward", None, None),
        ("a turn", [turn(1), a, b], 0, "forward", None, None),
        ("over a crop", [a, crop(8, 4, 60, 50), b], 0, "forward", [crop(8, 4, 60, 50), b, box(2, 6, 20, 12, RED)], 2),
        ("back under a crop", [a, crop(8, 4, 60, 50), b], 2, "back", [box(48, 14, 20, 12, BLUE), a, crop(8, 4, 60, 50)], 0),
        # A quarter turn of 96 x 64: (x, y) is (64 - y, x).
        ("over a turn, its sides change places", [a, turn(1), b], 0, "front", [turn(1), b, box(42, 10, 12, 20, RED)], 2),
        ("a tilted one, over a turn", [box(10, 10, 20, 12, angle=300), turn(1), b], 0, "front", [turn(1), b, box(42, 10, 12, 20, angle=300)], 2),
        ("a tilted one, over a flip", [box(10, 10, 20, 12, angle=300), flip("horizontal"), b], 0, "front", [flip("horizontal"), b, box(66, 10, 20, 12, angle=3300)], 2),
        ("a text, over a turn", [text(10, 10), turn(1), b], 0, "front", [turn(1), b, text(54, 10, angle=900)], 2),
        ("a text, over a flip: mirrored", [text(10, 10), flip("horizontal"), b], 0, "front", [flip("horizontal"), b, text(86, 10, mirrored=True)], 2),
        ("a text, over a flip upside down", [text(10, 10), flip("vertical"), b], 0, "front", [flip("vertical"), b, text(10, 54, angle=1800, mirrored=True)], 2),
        ("a tilted mirrored text, over a flip", [text(10, 10, angle=300, mirrored=True), flip("horizontal"), b], 0, "front", [flip("horizontal"), b, text(86, 10, angle=3300)], 2),
        ("a line and its turn, over a flip", [line([(10, 10), (30, 20)], angle=450), flip("horizontal"), b], 0, "front", [flip("horizontal"), b, line([(86, 10), (66, 20)], angle=3150)], 2),
        ("an arrow, over a resize", [arrow(10, 10, 60, 20), half, box(5, 5, 9, 9)], 0, "front", [half, box(5, 5, 9, 9), arrow(5, 5, 30, 10, stroke=2)], 2),
        ("a text, over a resize", [text(10, 10), half, box(5, 5, 9, 9)], 0, "front", [half, box(5, 5, 9, 9), text(5, 5, size=5)], 2),
        ("a box, back under a resize", [a, half, box(5, 5, 10, 10, stroke=2)], 2, "back", [box(10, 10, 20, 20, stroke=4), a, half], 0),
        ("too large under a resize", [a, half, text(5, 5, size=3000)], 2, "back", None, None),
        ("over several", [a, crop(8, 4, 60, 50), turn(1), b, flip("horizontal"), c], 0, "front", [crop(8, 4, 60, 50), turn(1), b, flip("horizontal"), c, box(50 - 44, 2, 12, 20, RED)], 5),
    ]
    return [
        {"name": name, "width": W, "height": H, "ops": ops, "index": index, "order": order, "out": after and {"ops": after, "index": to}}
        for name, ops, index, order, after, to in cases
    ]


def texts():
    """What was typed or pasted, as a text holds it."""
    return [
        {"typed": "Hello there", "out": "Hello there"},
        {"typed": "one\r\ntwo\rthree\nfour", "out": "one\ntwo\nthree\nfour"},
        {"typed": "\r\r\n\n", "out": "\n\n\n"},
        {"typed": "a\u2028b\u2029c\u0085d\u000be\u000cf", "out": "a\nb\nc\nd\ne\nf"},
        {"typed": "a\tb\u0000c\u0007d\u001be\u007ff\u009fg", "out": "a bcdefg"},
        {"typed": "  kept as typed ", "out": "  kept as typed "},
        {"typed": "\U0001F469\u200D\U0001F680 \u202eabc", "out": "\U0001F469\u200D\U0001F680 \u202eabc"},
        {"typed": "x" * 501, "out": "x" * 500},
        {"typed": "\U0001F600" * 501, "out": "\U0001F600" * 500},
        {"typed": "\n".join("abc" * 20) + "\nend", "out": "\n".join(("abc" * 20)[:50]) + " " + " ".join(("abc" * 20)[50:]) + " end"},
        # Into a text that is there: as much of what is put in as there is room for, and all of what was round it.
        {"before": "Hello", "typed": "Hello there", "out": "Hello there"},
        {"before": "Hello there", "typed": "Hello", "out": "Hello"},
        {"before": "x" * 499, "typed": "0123456789" + "x" * 499, "out": "0" + "x" * 499},
        {"before": "x" * 250 + "y" * 249, "typed": "x" * 250 + "\U0001F600" * 3 + "y" * 249, "out": "x" * 250 + "\U0001F600" + "y" * 249},
        {"before": "x" * 500, "typed": "x" * 200 + "one" + "x" * 300, "out": "x" * 500},
        {"before": "a" + "x" * 498 + "z", "typed": "new and long" + "z", "out": "new and longz"},
        {"before": "a" + "x" * 498 + "z", "typed": "a" + "b" * 600 + "z", "out": "a" + "b" * 498 + "z"},
        {"before": "a\nb", "typed": "a\r\n\u0007c\nb", "out": "a\nc\nb"},
        # Fifty lines are there: a break put in is a space, and none of theirs is.
        {"before": "\n".join("a" * 50), "typed": "one\ntwo\n" + "\n".join("a" * 50), "out": "one two " + "\n".join("a" * 50)},
        # Two characters that begin alike in a client's own storage are two characters.
        {"before": "\U0001F600", "typed": "\U0001F601", "out": "\U0001F601"},
    ]


def ink(op):
    """Where a text's letters are from its corner: six tenths of its size a letter, and a little of an accent over the top."""
    lines = op["text"].split("\n")
    return [0, -0.1 * op["size"], max(len(line) for line in lines) * 0.6 * op["size"], (1 + 1.2 * (len(lines) - 1)) * op["size"]]


def hides():
    """
    Whether saving `now` hides something the version saved from `saved` still shows. That version stays in
    the file's history, so a yes asks first; a wrong no leaves what was hidden for anyone to open. `inks`:
    where the letters of both lists' texts are, by index (`ink` unless a case says otherwise; null can't be told).
    """
    r = redact(10, 10, 20, 20)
    words = text(12, 12)
    far = box(60, 40, 20, 10)
    # Twelve letters' pixels wide: all of it under the redaction, and all of it beside.
    hi, plain = text(12, 12, "Hi"), text(60, 50, "Hi")
    cases = [
        # Nothing hidden, or nothing new.
        ("nothing at all", [], [], False),
        ("no redaction", [], [box(0, 0, 9, 9), turn(1)], False),
        ("the same list", [r, turn(1)], [r, turn(1)], False),
        ("more drawn over a saved redaction", [r], [r, words, crop(0, 0, 50, 50)], False),
        ("a mark over it changed", [r, words], [r, text(14, 14)], False),
        ("the redaction removed", [r], [], False),
        ("one of two removed", [r, redact(50, 10, 9, 9)], [redact(50, 10, 9, 9)], False),
        ("a mark under it removed", [words, r], [r], False),
        ("another colour over the same place", [r], [redact(10, 10, 20, 20, 0x7C5CBF)], False),
        ("a mark under nothing hidden changed", [far, r], [box(62, 40, 20, 10), r], False),
        ("a later crop undone", [r, crop(0, 0, 50, 50)], [r], False),
        ("marks under it in another order", [hi, far, text(14, 14, "Ho"), r], [text(14, 14, "Ho"), far, hi, r], True),
        ("the same, and one ends in sight over the other", [words, far, text(14, 14, "World"), r], [text(14, 14, "World"), far, words, r], True),
        ("another colour over a text's half", [words, r], [words, redact(10, 10, 20, 20, 0x7C5CBF)], True),
        ("a mark under it brought over it", [words, r], [r, words], False),
        ("a text put on the other side of a turn, none of it under the redaction", [words, turn(1), far, r], [turn(1), far, text(52, 12, angle=900), r], False),
        # Something more is hidden.
        ("a mark over it sent under it", [r, words], [words, r], True),
        ("a mark drawn beside it that reaches it", [r], [box(31, 14, 20, 4), r], True),
        ("the same, turned out of its way", [r], [box(31, 14, 20, 4, angle=900), r], False),
        ("the first redaction, never saved", [], [r], True),
        ("a second redaction", [r], [r, redact(50, 10, 9, 9)], True),
        ("a saved one moved by a pixel", [r], [redact(11, 10, 20, 20)], True),
        ("a saved one made larger", [r], [redact(10, 10, 21, 20)], True),
        ("a saved one made smaller: it can't be told from a moved one", [r], [redact(10, 10, 19, 20)], True),
        ("the same numbers after a crop undone", [crop(5, 5, 60, 50), r], [r], True),
        ("the same numbers after another crop", [crop(5, 5, 60, 50), r], [crop(6, 5, 60, 50), r], True),
        ("the same numbers after a turn added before it", [r], [turn(2), r], True),
        ("a resize redone to another size before it", [resize(48, 32), r], [resize(47, 32), r], True),
        ("a mark moved under it", [text(60, 50), r], [words, r], True),
        ("another mark drawn, then covered", [r], [r, words, r], True),
        # The text was above the saved box, plain to read; now the box is above the text.
        ("deleted and drawn again over a text it was under", [r, words], [words, r], True),
        ("a text whose letters can't be told, moved", [text(60, 50), r], [text(61, 50), r], True, {0: None}),
        ("the same where its letters are known to end short of it", [text(60, 50), r], [text(61, 50), r], False),
        ("a text moved beside it, its letters short of it", [text(40, 12, "Hi"), r], [text(41, 12, "Hi"), r], False),
        ("and its letters running left into it", [text(40, 12, "Hi"), r], [text(41, 12, "Hi"), r], True, {0: [-12, 0, 0, 10]}),
        ("a glyph wider and taller than its size", [text(60, 50, "\U0001f9d1"), r], [text(61, 50, "\U0001f9d1"), r], True, {0: [-30, -30, 12, 10]}),
        # 200 letters of 6: 1,200 wide on a picture 96 wide. Turned half round about a corner far off it, its last letters reach the box.
        ("a long text turned half round, its end over it", [text(1210, 22, "long" * 50, angle=1800), r], [text(1211, 22, "long" * 50, angle=1800), r], True),
        ("a long text turned 45 degrees, over it", [text(-800, -796, "long" * 50, angle=450), r], [text(-801, -796, "long" * 50, angle=450), r], True),
        ("a long text turned 45 degrees, ending short of it", [text(-900, -896, "long" * 50, angle=450), r], [text(-901, -896, "long" * 50, angle=450), r], False),
        # Its far letters are two pixels lower, though its corner and its size are the same to the pixel.
        ("a long text turned by a tenth of a degree", [text(-1100, 14, "long" * 50), r], [text(-1100, 14, "long" * 50, angle=1), r], True),
        # What was seen and what was hidden look the same: which is which can't be told.
        ("a twin over it sent under it", [words, r, words], [words, words, r], True),
        ("a twin over it, and something else changed", [words, r, words], [words, r, words, far], True),
        ("another twin under it, where one was: it may have come from anywhere", [words, r], [words, words, r], True),
        ("the same two twins under it", [words, words, r], [words, words, r, far], False),
        ("one of two twins under it taken away", [words, words, r], [words, r], True),
        # A label that was plain to read is put on its hidden twin: the version saved before still shows it.
        ("moved onto its hidden twin", [words, r, text(60, 50)], [words, r, words], True),
        ("moved under, onto its hidden twin", [words, text(60, 50), r], [words, words, r], True),
        ("a plain twin of hidden words taken away", [words, r, text(60, 50)], [words, r], True),
        ("a plain twin of hidden words, whatever its size and colour", [words, r, text(60, 50, colour=BLUE, size=8, angle=900)], [words, r], True),
        ("hidden words, others taken away: what they say isn't compared", [words, r, text(60, 50, "World")], [words, r], True),
        ("the same words twice, partly in sight, both as they were", [words, text(14, 14), r], [words, text(14, 14), r, far], False),
        ("two copies of the same words, each under a redaction of its own", [text(12, 12, "Hi"), text(52, 12, "Hi"), r, redact(50, 10, 20, 20)], [text(12, 12, "Hi"), text(52, 12, "Hi"), r, redact(50, 10, 20, 20), far], False),
        # While a text is hidden, nothing the saved version was made of is taken away, changed or put in another order, and nothing
        # added touches a text it shows, or it asks: what a label is read by is also what is under it, whatever colours those are.
        ("hidden words, the same ones plain, spelt another way, taken away", [text(12, 12, "caf\u00e9"), r, text(60, 50, "cafe\u0301")], [text(12, 12, "caf\u00e9"), r], True),
        ("and with a mark of no width before them", [hi, r, text(60, 50, "\ufeffHi")], [hi, r], True),
        ("and both as they were", [hi, r, plain], [hi, r, plain, box(2, 40, 9, 9)], False),
        ("the same words hidden and plain, an unrelated arrow drawn", [hi, r, plain], [hi, r, plain, arrow(5, 45, 30, 45)], False),
        ("the same words hidden and plain, the redaction over one of them new", [hi, plain], [hi, r, plain], True),
        ("and moved there", [hi, plain, redact(50, 8, 20, 20)], [hi, plain, r], True),
        ("a redaction moved off the text it hid, on to another", [hi, text(60, 50, "World"), r], [hi, text(60, 50, "World"), redact(58, 46, 34, 18)], True),
        ("a plain text moved by a pixel", [hi, plain, r], [hi, text(61, 50, "Hi"), r], True),
        ("recoloured", [hi, plain, r], [hi, text(60, 50, "Hi", colour=BLUE), r], True),
        ("with a tail typed", [hi, plain, r], [hi, text(60, 50, "Hip"), r], True),
        ("as it was, on the other side of a turn", [hi, r, plain, turn(1)], [hi, r, turn(1), text(14, 60, "Hi", angle=900)], True),
        ("a plain text taken away, the hidden one too", [hi, plain, r], [r], False),
        ("a plain text taken away, the other over the redaction", [r, hi, plain], [r, hi], False),
        ("another text added", [hi, r], [hi, r, plain], False),
        ("a box drawn on the redaction, over the text it hides", [hi, r, plain], [hi, r, plain, box(14, 14, 6, 6)], False),
        ("a box drawn over a plain text", [hi, r, plain], [hi, r, plain, box(62, 52, 4, 4)], True),
        ("a highlight drawn over one", [hi, r, plain], [hi, r, plain, line([[60, 55], [72, 55]])], True),
        ("a box that was under it brought over it", [hi, r, box(62, 52, 4, 4), plain], [hi, r, plain, box(62, 52, 4, 4)], True),
        ("and nothing hidden", [r, box(62, 52, 4, 4), plain], [r, plain, box(62, 52, 4, 4)], False),
        # Black words on a black photo, read by the white box under them alone: taken away, they are still in the list, and can't be read.
        ("what a plain text is read on taken away", [hi, r, box(58, 44, 18, 18, 0xFFFFFF, 30), plain], [hi, r, plain], True),
        ("moved", [hi, r, box(58, 44, 18, 18, 0xFFFFFF, 30), plain], [hi, r, box(20, 44, 18, 18, 0xFFFFFF, 30), plain], True),
        ("recoloured", [hi, r, box(58, 44, 18, 18, 0xFFFFFF, 30), plain], [hi, r, box(58, 44, 18, 18, 0, 30), plain], True),
        ("a mark far from any text taken away", [hi, r, box(2, 44, 9, 9), plain], [hi, r, plain], True),
        ("and one changed", [hi, r, box(2, 44, 9, 9), plain], [hi, r, box(3, 44, 9, 9), plain], True),
        ("and two put in another order", [hi, r, box(2, 44, 9, 9), arrow(5, 5, 8, 8), plain], [hi, r, arrow(5, 5, 8, 8), box(2, 44, 9, 9), plain], True),
        ("a mark drawn under the others, far from any text", [hi, r, plain], [box(2, 44, 9, 9), hi, r, plain], False),
        ("a turn before the last of them: what is after it is elsewhere", [hi, r, turn(2), plain], [hi, r, turn(2), turn(2), plain], True),
        ("a saved turn undone", [hi, r, plain, turn(1)], [hi, r, plain], True),
        ("another colour under it", [hi, r, redact(50, 40, 40, 24), plain], [hi, r, redact(50, 40, 40, 24, 0x7C5CBF), plain], True),
        ("cropped away", [hi, r, plain], [hi, r, plain, crop(0, 0, 50, 64)], True),
        ("cropped through", [hi, r, plain], [hi, r, plain, crop(0, 0, 66, 64)], True),
        ("a crop beside it", [hi, r, plain], [hi, r, plain, crop(0, 0, 80, 64)], False),
        ("a smaller picture", [hi, r, plain], [hi, r, plain, resize(48, 32)], True),
        ("a turned and flipped one", [hi, r, plain], [hi, r, plain, turn(1), flip("horizontal")], False),
        ("a plain text the saved version was cropped short of, something else changed", [hi, plain, r, crop(0, 0, 50, 40)], [hi, plain, r, crop(0, 0, 50, 40), box(40, 30, 5, 5)], False),
        ("and taken away", [hi, plain, r, crop(0, 0, 50, 40)], [hi, r, crop(0, 0, 50, 40)], True),
        ("and one whose letters can't be told, taken away", [hi, plain, r, crop(0, 0, 50, 40)], [hi, r, crop(0, 0, 50, 40)], True, {1: None}),
        ("a plain text under another redaction taken away", [hi, plain, r, redact(50, 40, 40, 24)], [hi, r, redact(50, 40, 40, 24)], True),
        ("and the half of it in sight", [hi, plain, r, redact(50, 40, 16, 24)], [hi, r, redact(50, 40, 16, 24)], True),
        ("two boxes alike, one under it and one elsewhere put there too", [box(12, 12, 6, 6), box(60, 40, 6, 6), r], [box(12, 12, 6, 6), box(12, 12, 6, 6), r], True),
        ("a twin under it, seen before a turn of the whole", [words, r, turn(1), text(52, 12, angle=900)], [words, words, r, turn(1)], True),
        ("recoloured under another redaction", [redact(15, 15, 5, 5), r], [redact(15, 15, 5, 5, RED), r], False),
        # At half the size both are 8 tall, and their ends are 30 pixels of the larger image apart.
        ("a text a little larger before a resize", [text(0, 0, "a" * 50, size=15), resize(48, 32), redact(0, 0, 48, 8)], [text(0, 0, "a" * 50, size=16), resize(48, 32), redact(0, 0, 48, 8)], True),
        ("an arrow whose head reaches it", [r], [arrow(60, 60, 34, 34), r], True),
        ("a mark under it, before a turn", [far, turn(1), redact(10, 10, 20, 20)], [box(14, 34, 20, 10), turn(1), redact(10, 10, 20, 20)], True),
        ("and beside it, before a turn", [far, turn(1), redact(10, 10, 20, 20)], [box(62, 34, 10, 10), turn(1), redact(10, 10, 20, 20)], False),
    ]
    rows = []
    for name, saved, now, out, *told in cases:
        known = told[0] if told else {}
        inks = {
            which: [known.get(index, ink(op)) if op["op"] == "text" else None for index, op in enumerate(ops)]
            for which, ops in (("saved", saved), ("now", now))
        }
        rows.append({"name": name, "width": W, "height": H, "saved": saved, "now": now, "inks": inks, "out": out})
    return rows


def write(path):
    """Each kind of row under its name, a row to a line."""
    kinds = []
    for kind, rows in table().items():
        lines = ",\n".join("  " + json.dumps(row, ensure_ascii=False) for row in rows)
        kinds.append(f' "{kind}": [\n{lines}\n ]')
    with open(path, "w") as file:
        file.write("{\n" + ",\n".join(kinds) + "\n}\n")


def table():
    return {
        "maps": maps(), "names": names(), "sizes": sizes(), "unders": unders(), "presses": presses(), "drags": drags(), "nudges": nudges(),
        "copies": copies(), "turns": turns(), "orders": orders(), "texts": texts(), "hides": hides(),
    }
