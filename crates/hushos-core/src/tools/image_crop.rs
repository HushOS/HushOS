//! The image editor's crop box while it is being chosen (docs/editing-design.md, "As built: a crop's
//! shape"): the ratio picked or typed, the shape Shift holds, and the box a drag leaves, always whole
//! pixels inside the image. What it ends as is an ordinary `ImageEditOp::Crop`.
//!
//! A shape is two whole numbers, across by down, never a fraction: a typed one is in hundredths, the
//! box's own is its pixels, so 2.39:1 and a 3,119 by 2,041 box are both exactly what they are. A box of a
//! shape has its longer side in whole pixels and the other from it, within half a pixel. Pure; the web's
//! twin is apps/web/src/lib/images/edit-crop.ts, and both are held to
//! e2e/fixtures/images/edit/crop.json, stated by crop.py beside it.

use super::image_edit::inside;
use super::image_marks::{EditSpot, MarkHandle};

/// The largest number a ratio's field takes, in hundredths.
const MOST: u32 = 1_000_000;

/// The largest number a box's own shape is shown in whole numbers with (16 : 9, not 92 : 91).
const SMALL: u32 = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct CropBox {
    pub left: u32,
    pub top: u32,
    pub width: u32,
    pub height: u32,
}

/// Proportions, across by down.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct CropShape {
    pub across: u32,
    pub down: u32,
}

/// What the ratio control offers. All but `Custom` follow the image: 4:3 is 3 wide by 4 tall on a
/// portrait one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum CropPick {
    Free,
    Square,
    FourThree,
    ThreeTwo,
    SixteenNine,
    Custom,
}

/// A drag of the box: what it held, where it began, and where it is.
#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct CropGrab {
    pub start: CropBox,
    pub handle: MarkHandle,
    pub from: EditSpot,
    pub to: EditSpot,
}

/// The crop being chosen, as one value: every function here takes one and gives the next.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ImageCrop {
    pub area: CropBox,
    pub pick: CropPick,
    /// The shape the box keeps; none while it is free.
    pub shape: Option<CropShape>,
    /// The shape a free box keeps while Shift is down: its own when Shift went down.
    pub held: Option<CropShape>,
    /// Custom's two fields, as typed.
    pub across: String,
    pub down: String,
    /// What the fields say: the box's own shape until a number is typed, none while one of them is no number.
    pub asked: Option<CropShape>,
    /// The fields to mark: not a number this takes, or a ratio this image has no box of.
    pub across_wrong: bool,
    pub down_wrong: bool,
    pub grab: Option<CropGrab>,
}

/// `value * by / of` to the nearest whole number, a half up.
fn scaled(value: u32, by: u32, of: u32) -> u64 {
    let of = u128::from(of.max(1));
    ((2 * u128::from(value) * u128::from(by) + of) / (2 * of)).min(u128::from(u64::MAX)) as u64
}

fn round(value: f64) -> f64 {
    (value + 0.5).floor()
}

/// Whether the image has a box of `shape` with a pixel on its shorter side.
fn holds(width: u32, height: u32, shape: CropShape) -> bool {
    let (across, down) = (u64::from(shape.across), u64::from(shape.down));
    across > 0 && down > 0 && u64::from(width) * down >= across && u64::from(height) * across >= down
}

/// The largest box of `shape`, centred.
fn fitted(width: u32, height: u32, shape: CropShape) -> CropBox {
    let mut w = u64::from(width);
    let mut h = scaled(width, shape.down, shape.across);
    if h > u64::from(height) {
        h = u64::from(height);
        w = scaled(height, shape.across, shape.down);
    }
    let w = w.clamp(1, u64::from(width.max(1))) as u32;
    let h = h.clamp(1, u64::from(height.max(1))) as u32;
    CropBox { left: width.saturating_sub(w) / 2, top: height.saturating_sub(h) / 2, width: w, height: h }
}

/// A field's number in hundredths: a whole number or up to two decimals, with a full stop or a comma,
/// from 0.01 to 10,000.
fn hundredths(text: &str) -> Option<u32> {
    let text = text.trim();
    let (whole, part) = text.split_once(['.', ',']).unwrap_or((text, ""));
    let digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    if whole.len() + part.len() == 0 || part.len() > 2 || !digits(whole) || !digits(part) {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    if whole.len() > 5 {
        return None;
    }
    let number = |text: &str| text.parse::<u32>().unwrap_or(0);
    let value = number(whole) * 100 + number(part) * if part.len() == 1 { 10 } else { 1 };
    (1..=MOST).contains(&value).then_some(value)
}

/// A box's own shape as its two fields show it: its proportions in small whole numbers where it has
/// them, else so many to 1, rounded.
fn shown(width: u32, height: u32) -> (String, String) {
    let (mut a, mut b) = (width, height);
    while b > 0 {
        (a, b) = (b, a % b);
    }
    let of = a.max(1);
    if width / of <= SMALL && height / of <= SMALL {
        return ((width / of).to_string(), (height / of).to_string());
    }
    let written = |value: u64| match value % 100 {
        0 => (value / 100).to_string(),
        part if part % 10 == 0 => format!("{}.{}", value / 100, part / 10),
        part => format!("{}.{part:02}", value / 100),
    };
    if width >= height {
        (written(scaled(width, 100, height)), "1".into())
    } else {
        ("1".into(), written(scaled(height, 100, width)))
    }
}

/// The box a drag leaves: whole pixels inside the image, at least one a side, what isn't dragged where it was.
fn dragged(width: u32, height: u32, grab: CropGrab, shape: Option<CropShape>) -> CropBox {
    let CropGrab { start, handle, from, to } = grab;
    if !inside(start.left, start.top, start.width, start.height, (width, height)) {
        return start;
    }
    let (dx, dy) = (to.x - from.x, to.y - from.y);
    let between = |value: f64, least: u32, most: u32| {
        round(value.max(f64::from(least)).min(f64::from(most.max(least)))) as u32
    };
    let (left, top) = (start.left, start.top);
    let (right, bottom) = (left + start.width, top + start.height);
    if handle == MarkHandle::Move {
        return CropBox {
            left: between(f64::from(left) + dx, 0, width - start.width),
            top: between(f64::from(top) + dy, 0, height - start.height),
            ..start
        };
    }
    use MarkHandle::{East, North, NorthEast, NorthWest, South, SouthEast, SouthWest, West};
    let west = matches!(handle, NorthWest | West | SouthWest);
    let east = matches!(handle, NorthEast | East | SouthEast);
    let north = matches!(handle, NorthWest | North | NorthEast);
    let south = matches!(handle, SouthWest | South | SouthEast);
    if !(west || east || north || south) {
        return start;
    }
    let Some(CropShape { across, down }) = shape.filter(|shape| shape.across > 0 && shape.down > 0) else {
        let l = if west { between(f64::from(left) + dx, 0, right - 1) } else { left };
        let r = if east { between(f64::from(right) + dx, left + 1, width) } else { right };
        let t = if north { between(f64::from(top) + dy, 0, bottom - 1) } else { top };
        let b = if south { between(f64::from(bottom) + dy, top + 1, height) } else { bottom };
        return CropBox { left: l, top: t, width: r - l, height: b - t };
    };
    // What the finger asks for, in boxes of the shape: for a corner, the point of its diagonal nearest the finger.
    let wide = f64::from(start.width) + if west { -dx } else { dx };
    let tall = f64::from(start.height) + if north { -dy } else { dy };
    let (a, d) = (f64::from(across), f64::from(down));
    let times = if !(north || south) {
        wide / a
    } else if !(west || east) {
        tall / d
    } else {
        (wide * a + tall * d) / (a * a + d * d)
    };
    let (room_x, room_y) =
        (if west { right } else { width - left }, if north { bottom } else { height - top });
    let lying = across >= down;
    let (long, short) = if lying { (across, down) } else { (down, across) };
    let (room, other) = if lying { (room_x, room_y) } else { (room_y, room_x) };
    // The longest whose other side still has room, and the shortest whose other side is a pixel.
    let most = ((u128::from(long) * (2 * u128::from(other) + 1) - 1) / (2 * u128::from(short)))
        .min(u128::from(room))
        .max(1) as u32;
    let least = scaled(long, 1, short).min(u64::from(most)) as u32;
    let length = between(times * f64::from(long), least, most);
    let breadth = scaled(length, short, long).clamp(1, u64::from(other)) as u32;
    let (w, h) = if lying { (length, breadth) } else { (breadth, length) };
    CropBox {
        left: if west { right - w } else { left },
        top: if north { bottom - h } else { top },
        width: w,
        height: h,
    }
}

/// Crop as it opens: the whole image, free.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_crop_started(width: u32, height: u32) -> ImageCrop {
    ImageCrop {
        area: CropBox { left: 0, top: 0, width, height },
        pick: CropPick::Free,
        shape: None,
        held: None,
        across: String::new(),
        down: String::new(),
        asked: None,
        across_wrong: false,
        down_wrong: false,
        grab: None,
    }
}

/// A ratio picked: the largest box of it, centred; Free and Custom leave the box, Custom keeping the
/// shape it has.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_crop_picked(width: u32, height: u32, crop: ImageCrop, pick: CropPick) -> ImageCrop {
    if pick == CropPick::Custom && crop.pick == pick {
        return crop;
    }
    let mut next = ImageCrop { area: crop.area, pick, ..image_crop_started(width, height) };
    let (long, short) = match pick {
        CropPick::Free => return next,
        CropPick::Custom => {
            let own = CropShape { across: crop.area.width, down: crop.area.height };
            (next.across, next.down) = shown(own.across, own.down);
            (next.shape, next.asked) = (Some(own), Some(own));
            return next;
        }
        CropPick::Square => (1, 1),
        CropPick::FourThree => (4, 3),
        CropPick::ThreeTwo => (3, 2),
        CropPick::SixteenNine => (16, 9),
    };
    let shape = if height > width {
        CropShape { across: short, down: long }
    } else {
        CropShape { across: long, down: short }
    };
    next.area = fitted(width, height, shape);
    next.shape = Some(shape);
    next
}

/// Custom's fields as typed: a ratio they give is the largest box of it, centred, never turned with the
/// image; anything else leaves the box and is marked.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_crop_typed(width: u32, height: u32, crop: ImageCrop, across: String, down: String) -> ImageCrop {
    if crop.pick != CropPick::Custom || (crop.across == across && crop.down == down) {
        return crop;
    }
    let parts = (hundredths(&across), hundredths(&down));
    let asked = match parts {
        (Some(across), Some(down)) => Some(CropShape { across, down }),
        _ => None,
    };
    let wrong = (parts.0.is_none(), parts.1.is_none());
    settled(
        width,
        height,
        ImageCrop { across, down, asked, across_wrong: wrong.0, down_wrong: wrong.1, ..crop },
    )
}

/// Custom's two numbers the other way round.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_crop_swapped(width: u32, height: u32, crop: ImageCrop) -> ImageCrop {
    if crop.pick != CropPick::Custom {
        return crop;
    }
    let next = ImageCrop {
        across: crop.down.clone(),
        down: crop.across.clone(),
        asked: crop.asked.map(|shape| CropShape { across: shape.down, down: shape.across }),
        across_wrong: crop.down_wrong,
        down_wrong: crop.across_wrong,
        ..crop
    };
    settled(width, height, next)
}

/// The box of what the fields ask for, where the image has one.
fn settled(width: u32, height: u32, crop: ImageCrop) -> ImageCrop {
    let Some(shape) = crop.asked else { return crop };
    let held = holds(width, height, shape);
    ImageCrop {
        area: if held { fitted(width, height, shape) } else { crop.area },
        shape: if held { Some(shape) } else { crop.shape },
        across_wrong: !held,
        down_wrong: !held,
        grab: None,
        ..crop
    }
}

/// Shift going down or up: a free box keeps the shape it has while it is down, from that moment, in the
/// middle of a drag too. With a ratio it changes nothing.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_crop_shifted(width: u32, height: u32, crop: ImageCrop, down: bool) -> ImageCrop {
    if crop.shape.is_some() || crop.held.is_some() == down {
        return crop;
    }
    let own = CropShape { across: crop.area.width, down: crop.area.height };
    again(width, height, ImageCrop { held: down.then_some(own), ..crop })
}

/// The box, a corner or an edge taken hold of.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_crop_grabbed(crop: ImageCrop, handle: MarkHandle, at: EditSpot) -> ImageCrop {
    ImageCrop { grab: Some(CropGrab { start: crop.area, handle, from: at, to: at }), ..crop }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_crop_dragged(width: u32, height: u32, crop: ImageCrop, to: EditSpot) -> ImageCrop {
    let Some(grab) = crop.grab else { return crop };
    again(width, height, ImageCrop { grab: Some(CropGrab { to, ..grab }), ..crop })
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_crop_released(crop: ImageCrop) -> ImageCrop {
    ImageCrop { grab: None, ..crop }
}

/// The box as the drag has it, with the shape it keeps now.
fn again(width: u32, height: u32, crop: ImageCrop) -> ImageCrop {
    let Some(grab) = crop.grab else { return crop };
    ImageCrop { area: dragged(width, height, grab, crop.shape.or(crop.held)), ..crop }
}

#[cfg(test)]
mod tests;
