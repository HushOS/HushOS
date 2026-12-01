//! The rules against e2e/fixtures/images/edit/edit.json, the table make.py works out with Pillow and
//! the web's twin (apps/web/src/lib/images/edit-ops.ts) is held to as well.

use std::path::PathBuf;

use serde_json::Value;

use super::*;

fn table() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../e2e/fixtures/images/edit/edit.json");
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn colour(name: &Value) -> EditColour {
    match name.as_str().unwrap() {
        "red" => EditColour::Red,
        "yellow" => EditColour::Yellow,
        "blue" => EditColour::Blue,
        "black" => EditColour::Black,
        "white" => EditColour::White,
        other => panic!("no colour {other}"),
    }
}

fn u(op: &Value, key: &str) -> u32 {
    u32::try_from(op[key].as_u64().unwrap()).unwrap()
}

fn i(op: &Value, key: &str) -> i32 {
    i32::try_from(op[key].as_i64().unwrap()).unwrap()
}

/// An operation as the fixture writes it (the web's JSON form).
pub(crate) fn operation(op: &Value) -> ImageEditOp {
    match op["op"].as_str().unwrap() {
        "crop" => ImageEditOp::Crop {
            left: u(op, "left"),
            top: u(op, "top"),
            width: u(op, "width"),
            height: u(op, "height"),
        },
        "rotate" => ImageEditOp::Rotate { turns: u(op, "turns") },
        "flip" => ImageEditOp::Flip { horizontal: op["direction"] == "horizontal" },
        "resize" => ImageEditOp::Resize { width: u(op, "width"), height: u(op, "height") },
        "redact" => ImageEditOp::Redact {
            left: u(op, "left"),
            top: u(op, "top"),
            width: u(op, "width"),
            height: u(op, "height"),
            colour: colour(&op["colour"]),
        },
        "arrow" => ImageEditOp::Arrow {
            x1: i(op, "x1"),
            y1: i(op, "y1"),
            x2: i(op, "x2"),
            y2: i(op, "y2"),
            colour: colour(&op["colour"]),
            stroke: u(op, "stroke"),
        },
        "box" => ImageEditOp::Box {
            left: i(op, "left"),
            top: i(op, "top"),
            width: u(op, "width"),
            height: u(op, "height"),
            colour: colour(&op["colour"]),
            stroke: u(op, "stroke"),
        },
        "highlight" => ImageEditOp::Highlight {
            points: op["points"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| EditPoint { x: p[0].as_i64().unwrap() as i32, y: p[1].as_i64().unwrap() as i32 })
                .collect(),
            colour: colour(&op["colour"]),
            stroke: u(op, "stroke"),
        },
        "text" => ImageEditOp::Text {
            x: i(op, "x"),
            y: i(op, "y"),
            text: op["text"].as_str().unwrap().into(),
            colour: colour(&op["colour"]),
            size: u(op, "size"),
        },
        other => panic!("no operation {other}"),
    }
}

fn operations(list: &Value) -> Vec<ImageEditOp> {
    list.as_array().unwrap().iter().map(operation).collect()
}

#[test]
fn sizes_match_the_shared_table() {
    let table = table();
    let rows = table["sizes"].as_array().unwrap();
    assert!(rows.len() >= 15);
    for row in rows {
        let size = image_edit_size(u(row, "width"), u(row, "height"), operations(&row["ops"]));
        let out = &row["out"];
        let expected =
            (!out.is_null()).then(|| ImageEditSize { width: u(out, "width"), height: u(out, "height") });
        assert_eq!(size, expected, "{row}");
    }
}

#[test]
fn every_pixel_case_is_a_list_the_rules_take_at_its_size() {
    let table = table();
    for case in table["pixels"].as_array().unwrap() {
        let ops = operations(&case["ops"]);
        // The sources' upright sizes, as make.py made them.
        let (width, height) = match case["source"].as_str().unwrap() {
            "grid.png" => (96, 64),
            "../convert/quadrants.jpg" => (48, 64),
            "clear.png" => (32, 32),
            other => panic!("no source {other}"),
        };
        let size = image_edit_size(width, height, ops).unwrap_or_else(|| panic!("{}", case["name"]));
        assert_eq!(
            (size.width, size.height),
            (u(&case["out"], "width"), u(&case["out"], "height")),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn names_match_the_shared_table() {
    let table = table();
    let rows = table["names"].as_array().unwrap();
    assert!(rows.len() >= 8);
    for row in rows {
        let mark = match row["mark"].as_str().unwrap() {
            "none" => EditedMark::None,
            "redacted" => EditedMark::Redacted,
            "no-location" => EditedMark::NoLocation,
            other => panic!("no mark {other}"),
        };
        let name = image_edited_name(row["source"].as_str().unwrap().into(), row["kind"] == "heic", mark);
        assert_eq!(name.as_deref(), row["out"].as_str(), "{row}");
    }
}

#[test]
fn the_palette_is_the_tables() {
    let table = table();
    let colours = table["palette"]["colours"].as_object().unwrap();
    for (name, rgb) in colours {
        let expected: Vec<u8> = rgb.as_array().unwrap().iter().map(|v| v.as_u64().unwrap() as u8).collect();
        assert_eq!(image_edit_rgb(colour(&Value::String(name.clone()))), expected, "{name}");
    }
    let alpha = table["palette"]["highlightAlpha"].as_f64().unwrap();
    assert_eq!((alpha * 100.0).round() as u32, IMAGE_EDIT_HIGHLIGHT_PERCENT);
}

#[test]
fn a_redaction_anywhere_in_the_list_counts() {
    let black = ImageEditOp::Redact { left: 0, top: 0, width: 1, height: 1, colour: EditColour::Black };
    assert!(image_edit_redacts(vec![
        ImageEditOp::Rotate { turns: 1 },
        black,
        ImageEditOp::Flip { horizontal: true }
    ]));
    let drawn =
        ImageEditOp::Box { left: 0, top: 0, width: 4, height: 4, colour: EditColour::Black, stroke: 4 };
    // A black box outline is an annotation, not a redaction: it hides nothing.
    assert!(!image_edit_redacts(vec![drawn]));
}

#[test]
fn bounds_are_refused_past_their_limits() {
    let many = vec![ImageEditOp::Flip { horizontal: true }; IMAGE_EDIT_MAX_OPERATIONS as usize + 1];
    assert!(image_edit_size(10, 10, many).is_none());
    let most = vec![ImageEditOp::Flip { horizontal: true }; IMAGE_EDIT_MAX_OPERATIONS as usize];
    assert!(image_edit_size(10, 10, most).is_some());
    let points = vec![EditPoint { x: 1, y: 1 }; IMAGE_EDIT_MAX_POINTS as usize + 1];
    let line = ImageEditOp::Highlight { points, colour: EditColour::Yellow, stroke: 4 };
    assert!(image_edit_size(10, 10, vec![line]).is_none());
    let long = "x".repeat(IMAGE_EDIT_MAX_TEXT as usize + 1);
    let text = ImageEditOp::Text { x: 0, y: 0, text: long, colour: EditColour::Red, size: 12 };
    assert!(image_edit_size(10, 10, vec![text]).is_none());
    // Counted in characters, not bytes: 500 "é" fit.
    let accents = "é".repeat(IMAGE_EDIT_MAX_TEXT as usize);
    let text = ImageEditOp::Text { x: 0, y: 0, text: accents, colour: EditColour::Red, size: 12 };
    assert!(image_edit_size(10, 10, vec![text]).is_some());
    // A crop near u32's end does not wrap around into the image.
    let wrap = ImageEditOp::Crop { left: u32::MAX, top: 0, width: 2, height: 1 };
    assert!(image_edit_size(10, 10, vec![wrap]).is_none());
    assert!(image_edit_size(0, 10, vec![]).is_none());
}

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../e2e/fixtures/images").join(name))
        .unwrap()
}

#[test]
fn a_location_is_found_in_a_photo_and_its_heic_and_not_where_there_is_none() {
    assert!(image_has_location(fixture("edit/photo.jpg")));
    assert!(image_has_location(fixture("edit/photo.heic")));
    assert!(image_has_location(fixture("convert/quadrants.jpg")));
    // Camera details without a place, and no EXIF at all.
    assert!(!image_has_location(fixture("convert/quadrants-420.jpg")));
    assert!(!image_has_location(fixture("edit/grid.png")));
}

#[test]
fn a_gps_pointer_to_an_empty_or_missing_directory_is_no_location() {
    // II, IFD0 at 8 with one entry: 0x8825 LONG 1 -> 26, where a directory of `count` entries sits.
    let block = |count: u16, pointer: u32| {
        let mut tiff = b"II*\0\x08\0\0\0".to_vec();
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x8825u16.to_le_bytes());
        tiff.extend_from_slice(&4u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&pointer.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes());
        tiff.extend_from_slice(&count.to_le_bytes());
        tiff
    };
    assert!(tiff_has_gps(&block(1, 26)));
    assert!(!tiff_has_gps(&block(0, 26)));
    assert!(!tiff_has_gps(&block(1, 4_000)));
    assert!(!tiff_has_gps(&block(1, u32::MAX)));
}

#[test]
fn a_location_outside_exif_is_found_as_the_table_says() {
    let table = table();
    let rows = table["locations"].as_array().unwrap();
    assert!(rows.len() >= 15);
    for row in rows {
        let name = row["file"].as_str().unwrap();
        assert_eq!(
            image_has_location(fixture(&format!("edit/{name}"))),
            row["location"].as_bool().unwrap(),
            "{name}"
        );
    }
}

#[test]
fn iptc_and_png_walks_stop_at_bounds_rather_than_read_past_them() {
    // A resource whose size runs past the block, and an IPTC record cut short: no place, no panic.
    let mut block = b"8BIM\x04\x04\x00\x00".to_vec();
    block.extend_from_slice(&u32::MAX.to_be_bytes());
    assert!(!photoshop_iptc_place(&block));
    assert!(!iptc_place(b"\x1c\x02\x5a\xff"));
    // An extended dataset can't be read, so it is taken to name a place.
    assert!(iptc_place(b"\x1c\x02\x78\x80\x04\x00\x00\x00\x01x"));
    let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
    png.extend_from_slice(&u32::MAX.to_be_bytes());
    png.extend_from_slice(b"tEXtRaw profile type exif");
    assert!(!png_unread_metadata(&png));
}
