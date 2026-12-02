//! The rules against e2e/fixtures/images/edit/marks.json, whose outcomes marks.py beside it states by
//! hand, and which the web's twin (apps/web/src/lib/images/edit-marks.ts) is held to as well.

use std::collections::HashSet;

use serde_json::Value;

use super::*;
use crate::tools::image_edit::{
    image_edit_text,
    tests::{operation, operations, table},
};

fn rows(kind: &str, least: usize) -> Vec<Value> {
    let rows = table("marks.json")[kind].as_array().unwrap().clone();
    assert!(rows.len() >= least, "{kind}");
    rows
}

fn number(row: &Value, key: &str) -> f64 {
    row[key].as_f64().unwrap()
}

fn size(row: &Value) -> (u32, u32) {
    (number(row, "width") as u32, number(row, "height") as u32)
}

fn spot(value: &Value) -> EditSpot {
    EditSpot { x: value[0].as_f64().unwrap(), y: value[1].as_f64().unwrap() }
}

fn widths(row: &Value) -> Vec<f64> {
    row["widths"].as_array().unwrap().iter().map(|width| width.as_f64().unwrap()).collect()
}

fn handle(name: &Value) -> MarkHandle {
    match name.as_str().unwrap() {
        "move" => MarkHandle::Move,
        "start" => MarkHandle::Start,
        "end" => MarkHandle::End,
        "rotate" => MarkHandle::Rotate,
        "north-west" => MarkHandle::NorthWest,
        "north" => MarkHandle::North,
        "north-east" => MarkHandle::NorthEast,
        "east" => MarkHandle::East,
        "south-east" => MarkHandle::SouthEast,
        "south" => MarkHandle::South,
        "south-west" => MarkHandle::SouthWest,
        "west" => MarkHandle::West,
        other => panic!("no handle {other}"),
    }
}

fn expected(row: &Value) -> Option<ImageEditOp> {
    (!row["out"].is_null()).then(|| operation(&row["out"]))
}

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-6
}

#[test]
fn a_mark_is_carried_to_the_picture_and_back_as_the_table_says() {
    for row in rows("maps", 8) {
        let (width, height) = size(&row);
        let map = image_mark_map(width, height, operations(&row["ops"]), 0).unwrap();
        for (from, to) in row["points"].as_array().unwrap().iter().zip(row["out"].as_array().unwrap()) {
            let (from, to) = (spot(from), spot(to));
            let (x, y) = map.at(from.x, from.y);
            assert!(close(x, to.x) && close(y, to.y), "{row}: {x} {y}");
            let (x, y) = map.back().at(to.x, to.y);
            assert!(close(x, from.x) && close(y, from.y), "{row}: back to {x} {y}");
        }
    }
}

#[test]
fn names_and_sizes_are_the_tables() {
    for row in rows("names", 7) {
        assert_eq!(image_mark_name(operation(&row["op"])).as_deref(), row["out"].as_str(), "{row}");
    }
    for row in rows("sizes", 7) {
        let kind = match row["kind"].as_str().unwrap() {
            "arrow" => MarkKind::Arrow,
            "box" => MarkKind::Box,
            "highlight" => MarkKind::Highlight,
            "text" => MarkKind::Text,
            other => panic!("no kind {other}"),
        };
        let (width, height) = size(&row);
        let out: Vec<u32> =
            row["out"].as_array().unwrap().iter().map(|value| value.as_u64().unwrap() as u32).collect();
        assert_eq!(image_mark_sizes(kind, width, height), out, "{row}");
    }
}

#[test]
fn a_press_finds_the_mark_the_table_says() {
    for row in rows("unders", 24) {
        let (width, height) = size(&row);
        let found = image_mark_under(
            width,
            height,
            operations(&row["ops"]),
            spot(&row["at"]),
            number(&row, "slop"),
            widths(&row),
        );
        assert_eq!(found.map(u64::from), row["out"].as_u64(), "{row}");
    }
    for row in rows("presses", 26) {
        let (width, height) = size(&row);
        let grab = image_mark_press(
            width,
            height,
            operations(&row["ops"]),
            row["selected"].as_u64().map(|index| index as u32),
            row["drawing"].as_bool().unwrap(),
            spot(&row["at"]),
            MarkReach {
                slop: number(&row["near"], "slop"),
                reach: number(&row["near"], "reach"),
                arm: number(&row["near"], "arm"),
            },
            widths(&row),
        );
        let out = (!row["out"].is_null()).then(|| MarkGrab {
            index: row["out"]["index"].as_u64().unwrap() as u32,
            handle: handle(&row["out"]["handle"]),
        });
        assert_eq!(grab, out, "{row}");
    }
}

/// The outlines asked for all at once are the ones asked for one by one, for every mark of every list here.
#[test]
fn the_outlines_of_a_list_are_each_marks_own() {
    let mut marks = 0;
    for row in rows("orders", 10).into_iter().chain(rows("unders", 24)) {
        let (width, height) = size(&row);
        let list = operations(&row["ops"]);
        let widths: Vec<f64> = (0..list.len()).map(|index| 7.0 * index as f64).collect();
        let outlines = image_mark_outlines(width, height, list.clone(), widths.clone());
        assert_eq!(outlines.len(), list.iter().filter(|op| is_mark(op)).count());
        for each in outlines {
            let near = MarkReach { slop: 0.0, reach: 0.0, arm: 0.0 };
            let width_of = widths[each.index as usize];
            let own = image_mark_shape(width, height, list.clone(), each.index, width_of, near).unwrap();
            assert_eq!(each.outline, own.outline);
            marks += 1;
        }
    }
    assert!(marks > 40);
}

#[test]
fn a_drag_a_nudge_and_a_copy_make_what_the_table_says() {
    for row in rows("drags", 44) {
        let (width, height) = size(&row);
        let made = image_mark_dragged(
            width,
            height,
            operations(&row["ops"]),
            0,
            handle(&row["handle"]),
            spot(&row["from"]),
            spot(&row["to"]),
            number(&row, "textWidth"),
            number(&row, "unit"),
            row["stepped"].as_bool().unwrap(),
        );
        assert_eq!(made, expected(&row), "{}", row["name"]);
    }
    for row in rows("nudges", 7) {
        let (width, height) = size(&row);
        let made = image_mark_nudged(
            width,
            height,
            operations(&row["ops"]),
            0,
            number(&row, "dx"),
            number(&row, "dy"),
            number(&row, "textWidth"),
        );
        assert_eq!(made, expected(&row), "{}", row["name"]);
    }
    for row in rows("copies", 3) {
        let (width, height) = size(&row);
        let made = image_mark_copied(
            width,
            height,
            operations(&row["ops"]),
            0,
            number(&row, "by"),
            number(&row, "textWidth"),
        );
        assert_eq!(made, expected(&row), "{}", row["name"]);
    }
}

#[test]
fn a_turn_by_keys_and_a_new_order_are_what_the_table_says() {
    for row in rows("turns", 6) {
        let (width, height) = size(&row);
        let by = row["by"].as_i64().unwrap() as i32;
        let made =
            image_mark_turned(width, height, operations(&row["ops"]), 0, by, number(&row, "textWidth"));
        assert_eq!(made, expected(&row), "{}", row["name"]);
    }
    for row in rows("orders", 24) {
        let (width, height) = size(&row);
        let order = match row["order"].as_str().unwrap() {
            "forward" => MarkOrder::Forward,
            "backward" => MarkOrder::Backward,
            "front" => MarkOrder::Front,
            "back" => MarkOrder::Back,
            other => panic!("no order {other}"),
        };
        let index = number(&row, "index") as u32;
        let made = image_mark_reordered(width, height, operations(&row["ops"]), index, order);
        let out = (!row["out"].is_null()).then(|| MarkReordered {
            operations: operations(&row["out"]["ops"]),
            index: number(&row["out"], "index") as u32,
        });
        assert_eq!(made, out, "{}", row["name"]);
    }
}

#[test]
fn what_is_typed_is_held_as_the_table_says() {
    for row in rows("texts", 20) {
        let (before, typed) = (row["before"].as_str().unwrap_or(""), row["typed"].as_str().unwrap());
        let out = row["out"].as_str().unwrap();
        assert_eq!(image_edit_text(before.into(), typed.into()), out, "{typed:?}");
        // What it makes is always a text the rules take.
        let text =
            ImageEditOp::Text { x: 0, y: 0, text: out.into(), colour: 0, size: 9, angle: 0, mirrored: false };
        assert!(size_after(10, 10, &[text]).is_some(), "{out:?}");
    }
}

/// A mark sent past a crop, a turn, a flip and a resize and brought back is where it was, give or take a
/// resize's rounding: its corners on the picture don't wander with its place in the list.
#[test]
fn a_new_order_moves_nothing_on_the_picture() {
    let geometry = [
        ImageEditOp::Crop { left: 120, top: 80, width: 900, height: 640 },
        ImageEditOp::Rotate { turns: 1 },
        ImageEditOp::Flip { horizontal: true },
        ImageEditOp::Resize { width: 427, height: 600 },
        ImageEditOp::Rotate { turns: 3 },
        ImageEditOp::Flip { horizontal: false },
    ];
    let other = ImageEditOp::Arrow { x1: 1, y1: 1, x2: 9, y2: 9, colour: 0, stroke: 3 };
    let marks = [
        ImageEditOp::Box { left: 300, top: 200, width: 240, height: 130, colour: 0, stroke: 12, angle: 333 },
        ImageEditOp::Highlight {
            points: vec![
                EditPoint { x: 300, y: 200 },
                EditPoint { x: 420, y: 250 },
                EditPoint { x: 610, y: 330 },
            ],
            colour: 0,
            stroke: 30,
            angle: 1_234,
        },
        ImageEditOp::Text {
            x: 400,
            y: 300,
            text: "two\nlines".into(),
            colour: 0,
            size: 60,
            angle: 710,
            mirrored: true,
        },
        ImageEditOp::Arrow { x1: 300, y1: 200, x2: 600, y2: 500, colour: 0, stroke: 12 },
    ];
    for mark in marks {
        let mut list = vec![other.clone(), mark];
        list.extend(geometry.clone());
        list.push(other.clone());
        let near = MarkReach { slop: 1.0, reach: 1.0, arm: 0.0 };
        // The text's width is its font's, as large as its size: 2 of its sizes wide here.
        let outline = |list: &[ImageEditOp], index: usize| {
            let wide = match list[index] {
                ImageEditOp::Text { size, .. } => f64::from(size) * 2.0,
                _ => 0.0,
            };
            image_mark_shape(1_200, 800, list.to_vec(), index as u32, wide, near).unwrap().outline
        };
        let before = outline(&list, 1);
        let above = image_mark_reordered(1_200, 800, list.clone(), 1, MarkOrder::Front).unwrap();
        let after = outline(&above.operations, above.index as usize);
        // The corners may be named another way round (a flip, a quarter turn): each is beside one.
        for spot in &before {
            let nearest = after.iter().map(|other| (other.x - spot.x).hypot(other.y - spot.y));
            assert!(nearest.fold(f64::INFINITY, f64::min) < 1.5, "{before:?} {after:?}");
        }
        let back =
            image_mark_reordered(1_200, 800, above.operations.clone(), above.index, MarkOrder::Back).unwrap();
        assert_eq!((above.index, back.index), (8, 0));
        for (spot, other) in before.iter().zip(outline(&back.operations, 0)) {
            assert!((spot.x - other.x).hypot(spot.y - other.y) < 2.0, "{before:?}");
        }
    }
}

fn inks(row: &Value, list: &str) -> Vec<Option<TextInk>> {
    let one = |ink: &Value| {
        let at = |side: usize| ink[side].as_f64().unwrap();
        ink.is_array().then(|| TextInk { left: at(0), top: at(1), right: at(2), bottom: at(3) })
    };
    row["inks"][list].as_array().unwrap().iter().map(one).collect()
}

#[test]
fn a_save_that_hides_more_than_the_last_one_is_told_from_one_that_does_not() {
    for row in rows("hides", 98) {
        let (width, height) = size(&row);
        let (saved, now) = (operations(&row["saved"]), operations(&row["now"]));
        assert_eq!(
            image_edit_hides_more(width, height, saved, now, inks(&row, "saved"), inks(&row, "now")),
            row["out"].as_bool().unwrap(),
            "{}",
            row["name"]
        );
    }
}

/// What is at one pixel of a small source as a list leaves it: the photo's own pixel, or one cell of a
/// mark and which way that mark runs and stands on the photo. Worked out pixel by pixel from the operations, with none of the code under test.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Seen {
    Photo,
    Mark(String, i32, i32, [(i32, i32); 2]),
}

/// One pixel of the source as a list leaves it.
struct Pixel {
    /// What is in plain sight there at the end.
    seen: Option<Seen>,
    /// Whether a letter there can be told from what is under it.
    read: bool,
    /// All that a redaction lies over.
    hidden: Vec<Seen>,
}

/// The list played out. `dark`: the photo is as black as the letters, and so is a redaction; a box is white.
fn played(width: u32, height: u32, list: &[ImageEditOp], dark: bool) -> Vec<Pixel> {
    let mut out = Vec::new();
    for y in 0..height {
        for x in 0..width {
            let (mut px, mut py, mut w, mut h) = (x as i32, y as i32, width as i32, height as i32);
            // The photo's own two directions, as they lie on the image so far.
            let mut axes = [(1, 0), (0, 1)];
            let mut layers = vec![Some(Seen::Photo)];
            let mut hidden = Vec::new();
            let mut read = false;
            let mut kept = true;
            for op in list {
                let covers = |left: i32, top: i32, wide: i32, tall: i32| {
                    (left..left + wide).contains(&px) && (top..top + tall).contains(&py)
                };
                match *op {
                    ImageEditOp::Crop { left, top, width, height } => {
                        (px, py, w, h) = (px - left as i32, py - top as i32, width as i32, height as i32);
                        if px < 0 || py < 0 || px >= w || py >= h {
                            kept = false;
                            break;
                        }
                    }
                    ImageEditOp::Flip { horizontal: true } => {
                        px = w - 1 - px;
                        axes = axes.map(|(x, y)| (-x, y));
                    }
                    ImageEditOp::Flip { .. } => {
                        py = h - 1 - py;
                        axes = axes.map(|(x, y)| (x, -y));
                    }
                    ImageEditOp::Rotate { .. } => {
                        (px, py, w, h) = (h - 1 - py, px, h, w);
                        axes = axes.map(|(x, y)| (-y, x));
                    }
                    ImageEditOp::Redact { left, top, width, height, .. } => {
                        if covers(left as i32, top as i32, width as i32, height as i32) {
                            // Each once, however many redactions lie over it.
                            hidden.extend(layers.drain(..).flatten());
                            layers.push(None);
                        }
                    }
                    // Two letters, a pixel each, upright or turned a quarter.
                    ImageEditOp::Text { x, y, ref text, angle, .. } => {
                        let (u, v) = if angle == 0 { (px - x, py - y) } else { (py - y, x - 1 - px) };
                        if (0..2).contains(&u) && v == 0 {
                            let runs = if angle == 0 { [(1, 0), (0, 1)] } else { [(0, 1), (-1, 0)] };
                            let on = |(x, y): (i32, i32)| {
                                (x * axes[0].0 + y * axes[0].1, x * axes[1].0 + y * axes[1].1)
                            };
                            // Two spellings of one word look the same: what is read is the letters.
                            let said = text.replace("e\u{301}", "\u{e9}").replace('\u{feff}', "");
                            let white =
                                matches!(layers.last(), Some(Some(Seen::Mark(under, ..))) if under == "box");
                            read = !dark || white;
                            layers.push(Some(Seen::Mark(said, u, v, runs.map(on))));
                        }
                    }
                    // A stroke of two over a box of one is all of three by three.
                    ImageEditOp::Box { left, top, .. } => {
                        if covers(left - 1, top - 1, 3, 3) {
                            layers.push(Some(Seen::Mark("box".into(), 0, 0, [(0, 0); 2])));
                        }
                    }
                    _ => unreachable!(),
                }
            }
            let seen = if kept { layers.last().unwrap().clone() } else { None };
            let read = read && matches!(&seen, Some(Seen::Mark(words, ..)) if words != "box");
            out.push(Pixel { seen, read, hidden });
        }
    }
    out
}

/// Every pair of short lists, over a photo small enough to play out pixel by pixel. Asked about, whatever
/// the code under test thinks of it, is a save after which
/// - something in plain sight at a pixel of the saved version is gone from there and lies under a redaction there;
/// - more copies of one thing lie under redactions at a pixel than did (one was moved there, from anywhere); or
/// - a letter that could be read anywhere in the saved version can be read nowhere, and lies under a redaction
///   somewhere, however either is spelt; or
/// - any letter that could be read at a pixel of the saved version can't be there now, while some text lies under a
///   redaction: gone, covered, or its own colour on what is under it.
///   (The first run of this had only the first, so words moved onto their own hidden twin passed:
///   at the place they left they were merely gone, and at the place they went to they were hidden before.)
#[test]
fn nothing_in_plain_sight_is_hidden_without_asking() {
    let (width, height) = (6, 4);
    let spelt = |text: &str, x, y, angle| ImageEditOp::Text {
        x,
        y,
        text: text.into(),
        colour: 0,
        size: 1,
        angle,
        mirrored: false,
    };
    let text = |x, y, angle| spelt("\u{e9}b", x, y, angle);
    let redact = |left, top, width, height| ImageEditOp::Redact { left, top, width, height, colour: 0 };
    let all = [
        text(1, 1, 0),
        text(2, 1, 0),
        // The same words, where no redaction here reaches.
        text(1, 3, 0),
        // The first, as it is after a quarter turn.
        text(3, 1, 900),
        ImageEditOp::Box { left: 2, top: 1, width: 1, height: 1, colour: 0, stroke: 2, angle: 0 },
        ImageEditOp::Box { left: 4, top: 1, width: 1, height: 1, colour: 0, stroke: 2, angle: 0 },
        redact(1, 1, 2, 1),
        redact(0, 0, 3, 2),
        ImageEditOp::Crop { left: 1, top: 0, width: 4, height: 4 },
        ImageEditOp::Rotate { turns: 1 },
    ];
    let lists = |of: &[ImageEditOp], longest: usize| {
        let mut made: Vec<Vec<ImageEditOp>> = vec![Vec::new()];
        let mut from = 0;
        for _ in 0..longest {
            let end = made.len();
            for at in from..end {
                for op in of {
                    let next = [made[at].as_slice(), std::slice::from_ref(op)].concat();
                    if size_after(width, height, &next).is_some() {
                        made.push(next);
                    }
                }
            }
            from = end;
        }
        made
    };
    let ink = TextInk { left: 0.0, top: 0.0, right: 2.0, bottom: 1.0 };
    let (mut asked, mut quiet) = (0, 0);
    let white = ImageEditOp::Box { left: 4, top: 2, width: 1, height: 1, colour: 0, stroke: 2, angle: 0 };
    for (dark, lists) in [
        (false, lists(&all, 3)),
        (false, lists(&[all[0].clone(), all[2].clone(), all[3].clone(), all[6].clone(), all[9].clone()], 4)),
        // The same letters under other keys, on the first and beside it, and what can take one out of sight.
        (
            false,
            lists(
                &[
                    all[0].clone(),
                    spelt("e\u{301}b", 1, 1, 0),
                    spelt("\u{feff}\u{e9}b", 1, 3, 0),
                    all[7].clone(),
                    ImageEditOp::Crop { left: 0, top: 0, width: 6, height: 3 },
                ],
                4,
            ),
        ),
        // Letters of the photo's own colour: what is under a label is all it is read by.
        (true, lists(&[all[0].clone(), all[7].clone(), white, text(4, 2, 0), text(4, 1, 0)], 4)),
    ] {
        let letter = |one: &Seen| match one {
            Seen::Mark(words, u, _, _) if words != "box" => Some((words.clone(), *u)),
            _ => None,
        };
        // Each list played once: its pixels, the letters that can be read anywhere, and those under a redaction.
        let pictures: Vec<_> = lists
            .iter()
            .map(|list| {
                let picture = played(width, height, list, dark);
                let read: HashSet<_> =
                    picture.iter().filter(|at| at.read).filter_map(|at| letter(at.seen.as_ref()?)).collect();
                let under: HashSet<_> = picture.iter().flat_map(|at| &at.hidden).filter_map(letter).collect();
                (picture, read, under)
            })
            .collect();
        for (now, (after, can, under)) in lists.iter().zip(&pictures) {
            // Nothing is hidden where nothing hides.
            if !now.iter().any(|op| solid(op).is_some()) {
                assert!(!hides_more(width, height, (&lists[1], &[]), (now, &[]), &mut 0));
                continue;
            }
            for (saved, (before, could, _)) in lists.iter().zip(&pictures) {
                let pixels = || before.iter().zip(after);
                let gone = pixels().any(|(was, is)| {
                    was.seen
                        .as_ref()
                        .is_some_and(|seen| is.seen.as_ref() != Some(seen) && is.hidden.contains(seen))
                });
                let copies = |hidden: &[Seen], of: &Seen| hidden.iter().filter(|one| *one == of).count();
                let more = pixels().any(|(had, has)| {
                    let grown = |one: &&Seen| copies(&has.hidden, one) > copies(&had.hidden, one);
                    has.hidden.iter().any(|one| *one != Seen::Photo && grown(&one))
                });
                let lost = under.iter().any(|one| could.contains(one) && !can.contains(one));
                let changed = !under.is_empty()
                    && pixels().any(|(was, is)| was.read && !(is.read && is.seen == was.seen));
                let inks = [Some(ink); 4];
                let asks = hides_more(width, height, (saved, &inks), (now, &inks), &mut 0);
                assert!(
                    asks || !(gone || more || lost || changed),
                    "hidden without asking: {saved:?} then {now:?}"
                );
                if asks {
                    asked += 1;
                } else {
                    quiet += 1;
                }
            }
        }
    }
    // And it isn't by asking about everything.
    assert!(asked > 100_000 && quiet > 1_000, "{asked} {quiet}");
}

/// As long a list as an edit holds, under which every mark has moved: looked at once, and compared once
/// with each redaction over it. (Each comparison used to walk the list again: seconds.)
#[test]
fn a_long_list_is_compared_once_a_mark_and_redaction() {
    let mark = |index: u32, by: i32| ImageEditOp::Arrow {
        x1: (index * 7 % 900) as i32,
        y1: by,
        x2: (index * 7 % 900) as i32 + 20,
        y2: by + 10,
        colour: 0,
        stroke: 2,
    };
    let list = |by: i32| {
        let mut list = vec![ImageEditOp::Rotate { turns: 1 }];
        list.extend((0..599).map(|index| mark(index, by)));
        list.extend((0..400).map(|index| ImageEditOp::Redact {
            left: index % 40 * 20,
            top: 500 + index / 40 * 20,
            width: 10,
            height: 10,
            colour: 0,
        }));
        list
    };
    let (saved, now) = (list(0), list(1));
    let mut work = 0;
    assert!(!hides_more(1_000, 1_000, (&saved, &[]), (&now, &[]), &mut work));
    assert!((599 * 400..250_000).contains(&work), "{work}");
}

/// Any drag, from anywhere to anywhere, leaves a list the rules take: a save never fails on one.
#[test]
fn no_drag_makes_an_operation_the_rules_refuse() {
    let marks = table("marks.json")["drags"].as_array().unwrap().clone();
    let points = [-500.0, 0.0, 0.4, 31.7, 64.0, 96.0, 9_000.0];
    let mut made = 0;
    for row in marks {
        let (width, height) = size(&row);
        let list = operations(&row["ops"]);
        for handle in
            [MarkHandle::Move, MarkHandle::NorthWest, MarkHandle::South, MarkHandle::End, MarkHandle::Rotate]
        {
            for (x, y) in points.iter().flat_map(|&x| points.iter().map(move |&y| (x, y))) {
                let from = EditSpot { x: 20.0, y: 20.0 };
                let to = EditSpot { x, y };
                let Some(op) =
                    image_mark_dragged(width, height, list.clone(), 0, handle, from, to, 30.0, 1.0, false)
                else {
                    continue;
                };
                let mut after = list.clone();
                after[0] = op;
                assert!(size_after(width, height, &after).is_some(), "{after:?}");
                made += 1;
            }
        }
    }
    assert!(made > 1_000);
}
