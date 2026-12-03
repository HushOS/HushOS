//! The crop box against e2e/fixtures/images/edit/crop.json, whose outcomes crop.py beside it states by
//! hand, and which the web's twin (apps/web/src/lib/images/edit-crop.ts) is held to as well.

use serde_json::Value;

use super::*;
use crate::tools::image_edit::tests::table;

fn rows(kind: &str, least: usize) -> Vec<Value> {
    let rows = table("crop.json")[kind].as_array().unwrap().clone();
    assert!(rows.len() >= least, "{kind}");
    rows
}

fn u(value: &Value) -> u32 {
    value.as_u64().unwrap() as u32
}

fn area(value: &Value) -> CropBox {
    CropBox { left: u(&value[0]), top: u(&value[1]), width: u(&value[2]), height: u(&value[3]) }
}

fn spot(value: &Value) -> EditSpot {
    EditSpot { x: value[0].as_f64().unwrap(), y: value[1].as_f64().unwrap() }
}

fn handle(name: &Value) -> MarkHandle {
    match name.as_str().unwrap() {
        "move" => MarkHandle::Move,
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

fn pick(name: &Value) -> CropPick {
    match name.as_str().unwrap() {
        "free" => CropPick::Free,
        "square" => CropPick::Square,
        "4:3" => CropPick::FourThree,
        "3:2" => CropPick::ThreeTwo,
        "16:9" => CropPick::SixteenNine,
        "custom" => CropPick::Custom,
        other => panic!("no ratio {other}"),
    }
}

fn words(value: &Value) -> (String, String) {
    (value[0].as_str().unwrap().into(), value[1].as_str().unwrap().into())
}

#[test]
fn a_field_takes_the_numbers_the_table_says() {
    for row in rows("numbers", 25) {
        let crop = image_crop_picked(40_000, 40_000, image_crop_started(40_000, 40_000), CropPick::Custom);
        let crop = image_crop_typed(40_000, 40_000, crop, row["text"].as_str().unwrap().into(), "7".into());
        assert_eq!(
            crop.asked.map(|shape| shape.across),
            row["out"].as_u64().map(|value| value as u32),
            "{row}"
        );
        assert_eq!((crop.across_wrong, crop.down_wrong), (row["out"].is_null(), false), "{row}");
    }
}

#[test]
fn a_drag_leaves_the_box_the_table_says() {
    for row in rows("drags", 28) {
        let (width, height) = (u(&row["width"]), u(&row["height"]));
        let shape =
            row["shape"].as_array().map(|shape| CropShape { across: u(&shape[0]), down: u(&shape[1]) });
        let crop = ImageCrop { area: area(&row["box"]), shape, ..image_crop_started(width, height) };
        let from = EditSpot { x: 10.25, y: 20.5 };
        let by = spot(&row["by"]);
        let crop = image_crop_grabbed(crop, handle(&row["handle"]), from);
        let crop = image_crop_dragged(width, height, crop, EditSpot { x: from.x + by.x, y: from.y + by.y });
        assert_eq!(crop.area, area(&row["out"]), "{row}");
    }
}

#[test]
fn a_crop_goes_step_by_step_as_the_table_says() {
    for row in rows("runs", 13) {
        let (width, height) = (u(&row["width"]), u(&row["height"]));
        let mut crop = image_crop_started(width, height);
        for step in row["steps"].as_array().unwrap() {
            crop = match step["do"].as_str().unwrap() {
                "pick" => image_crop_picked(width, height, crop, pick(&step["pick"])),
                "type" => {
                    let (across, down) = words(&step["fields"]);
                    image_crop_typed(width, height, crop, across, down)
                }
                "swap" => image_crop_swapped(width, height, crop),
                "shift" => image_crop_shifted(width, height, crop, step["down"].as_bool().unwrap()),
                "grab" => image_crop_grabbed(crop, handle(&step["handle"]), spot(&step["at"])),
                "drag" => image_crop_dragged(width, height, crop, spot(&step["to"])),
                "release" => image_crop_released(crop),
                other => panic!("no step {other}"),
            };
            let at = format!("{}: {step}", row["name"]);
            if !step["box"].is_null() {
                assert_eq!(crop.area, area(&step["box"]), "{at}");
            }
            if !step["fields"].is_null() {
                assert_eq!((crop.across.clone(), crop.down.clone()), words(&step["fields"]), "{at}");
            }
            let wrong = step["wrong"].as_array();
            let wrong = wrong.map_or((false, false), |wrong| (wrong[0] == true, wrong[1] == true));
            if step["do"] != "grab" && step["do"] != "drag" && step["do"] != "release" {
                assert_eq!((crop.across_wrong, crop.down_wrong), wrong, "{at}");
            }
        }
    }
}

/// Whatever the image, the shape and the drag: inside the image, a pixel a side at least, what isn't
/// dragged where it was, and the shape kept to half a pixel (a shape with no room is as near as it goes).
#[test]
fn a_box_never_leaves_the_image_or_its_shape() {
    let mut seed = 7u64;
    let mut next = |most: u32| {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        ((seed >> 33) as u32) % most.max(1)
    };
    let corners =
        [MarkHandle::NorthWest, MarkHandle::NorthEast, MarkHandle::SouthEast, MarkHandle::SouthWest];
    for _ in 0..20_000 {
        let (width, height) = (1 + next(400), 1 + next(400));
        let most = if next(2) == 0 { 20 } else { MOST };
        let shape = CropShape { across: 1 + next(most), down: 1 + next(20) };
        let mut start = image_crop_started(width, height);
        start.area = fitted(width, height, shape);
        let held = holds(width, height, shape);
        start.shape = Some(shape);
        let handle = corners[next(4) as usize];
        let by = |value: u32| f64::from(value) / 2.0 - 400.0;
        let to = EditSpot { x: by(next(1_600)), y: by(next(1_600)) };
        let grabbed = image_crop_grabbed(start.clone(), handle, EditSpot { x: 0.0, y: 0.0 });
        let out = image_crop_dragged(width, height, grabbed, to).area;
        let at = format!("{width} x {height}, {shape:?}, {handle:?} by {to:?}: {out:?}");
        assert!(inside(out.left, out.top, out.width, out.height, (width, height)), "{at}");
        let was = start.area;
        if matches!(handle, MarkHandle::NorthWest | MarkHandle::SouthWest) {
            assert_eq!(out.left + out.width, was.left + was.width, "{at}");
        } else {
            assert_eq!(out.left, was.left, "{at}");
        }
        if matches!(handle, MarkHandle::NorthWest | MarkHandle::NorthEast) {
            assert_eq!(out.top + out.height, was.top + was.height, "{at}");
        } else {
            assert_eq!(out.top, was.top, "{at}");
        }
        if held {
            let (w, h) = (f64::from(out.width), f64::from(out.height));
            let (a, d) = (f64::from(shape.across), f64::from(shape.down));
            assert!((h - w * d / a).abs() <= 0.5 || (w - h * a / d).abs() <= 0.5, "{at}");
        }
    }
}

/// The whole of a 32-bit image, dragged by its largest ratio: nothing overflows.
#[test]
fn the_largest_numbers_hold() {
    let most = u32::MAX;
    let crop = image_crop_picked(most, most, image_crop_started(most, most), CropPick::Custom);
    let crop = image_crop_typed(most, most, crop, "10000".into(), "0.01".into());
    assert_eq!(crop.area.height, 4_295);
    let crop = image_crop_grabbed(crop, MarkHandle::SouthEast, EditSpot { x: 0.0, y: 0.0 });
    let crop = image_crop_dragged(most, most, crop, EditSpot { x: 1e18, y: f64::NAN });
    assert!(inside(crop.area.left, crop.area.top, crop.area.width, crop.area.height, (most, most)));
}
