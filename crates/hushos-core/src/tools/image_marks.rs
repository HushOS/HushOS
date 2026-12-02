//! The image editor's marks as objects (docs/editing-design.md, "As built: marks that stay objects"):
//! where a recorded arrow, box, highlight, text or redaction is on the picture as it is now, which one
//! is under a finger, what a drag makes of it, and whether a save hides something the last save showed.
//!
//! A mark stays at its own place in the list: its coordinates are pixels of the image as the operations
//! before it left it, and the crops, turns, flips and resizes after it carry it to the picture on
//! screen. So everything here takes the list and the mark's index, works in the finished picture's
//! full-resolution pixels (continuous: a pixel's centre is at half), and answers with an operation to
//! put back at the same index. A box, a highlight and a text may be turned: their outline, handles and
//! what is inside them are then worked out in their own upright pixels (`upright` carries those to the
//! image). Pure; the web's twin is apps/web/src/lib/images/edit-marks.ts, and both
//! are held to e2e/fixtures/images/edit/marks.json, stated by marks.py beside it.

use std::collections::HashMap;

use super::image_edit::{
    size_after, EditPoint, ImageEditOp, IMAGE_EDIT_LINE_PERCENT, IMAGE_EDIT_MAX_STROKE,
    IMAGE_EDIT_MAX_TEXT_SIZE, IMAGE_EDIT_TURN, PRESETS,
};

/// A point of the picture, continuous: the first pixel's centre is (0.5, 0.5).
#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct EditSpot {
    pub x: f64,
    pub y: f64,
}

/// How one image's pixels lie on another: x' = a x + c y + e, y' = b x + d y + f. Turns, flips and
/// scales, never a shear.
#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MarkMap {
    pub a: f64,
    pub b: f64,
    pub c: f64,
    pub d: f64,
    pub e: f64,
    pub f: f64,
}

/// What of a mark a drag holds: all of it, an arrow's end, the handle that turns it, or an edge or
/// corner, named in the mark's own upright pixels (turned, its north-west corner is elsewhere on screen).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum MarkHandle {
    Move,
    Start,
    End,
    Rotate,
    NorthWest,
    North,
    NorthEast,
    East,
    SouthEast,
    South,
    SouthWest,
    West,
}

#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MarkHandleSpot {
    pub handle: MarkHandle,
    pub x: f64,
    pub y: f64,
}

/// A mark's outline on the picture (four corners, or an arrow's two ends) and the handles it has there.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MarkShape {
    pub outline: Vec<EditSpot>,
    pub handles: Vec<MarkHandleSpot>,
}

/// A mark and what of it was pressed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MarkGrab {
    pub index: u32,
    pub handle: MarkHandle,
}

/// How near is near, in the finished picture's pixels: a press may miss a stroke by `slop` and a handle
/// by `reach`; the handle that turns a mark stands `arm` outside it.
#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MarkReach {
    pub slop: f64,
    pub reach: f64,
    pub arm: f64,
}

/// Where a mark goes among the others: past the next one above or below it, or past them all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum MarkOrder {
    Forward,
    Backward,
    Front,
    Back,
}

/// The list with a mark elsewhere in it, and where.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MarkReordered {
    pub operations: Vec<ImageEditOp>,
    pub index: u32,
}

/// The marks that have a thickness, and the text that has a size.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum MarkKind {
    Arrow,
    Box,
    Highlight,
    Text,
}

fn round(value: f64) -> f64 {
    (value + 0.5).floor()
}

fn is_mark(op: &ImageEditOp) -> bool {
    !is_geometry(op)
}

fn is_geometry(op: &ImageEditOp) -> bool {
    matches!(
        op,
        ImageEditOp::Crop { .. }
            | ImageEditOp::Rotate { .. }
            | ImageEditOp::Flip { .. }
            | ImageEditOp::Resize { .. }
    )
}

/// The cosine and sine of tenths of a degree, quarter turns exactly.
fn cos_sin(angle: u32) -> (f64, f64) {
    match angle % IMAGE_EDIT_TURN {
        0 => (1.0, 0.0),
        900 => (0.0, 1.0),
        1_800 => (-1.0, 0.0),
        2_700 => (0.0, -1.0),
        angle => {
            let radians = (f64::from(angle) / 10.0).to_radians();
            (radians.cos(), radians.sin())
        }
    }
}

fn whole_turn(angle: f64) -> u32 {
    round(angle).rem_euclid(f64::from(IMAGE_EDIT_TURN)) as u32
}

impl MarkMap {
    const NONE: Self = Self { a: 1.0, b: 0.0, c: 0.0, d: 1.0, e: 0.0, f: 0.0 };

    fn at(&self, x: f64, y: f64) -> (f64, f64) {
        (self.a * x + self.c * y + self.e, self.b * x + self.d * y + self.f)
    }

    /// This map, then `next`.
    fn then(&self, next: &Self) -> Self {
        let (e, f) = next.at(self.e, self.f);
        Self {
            a: next.a * self.a + next.c * self.b,
            b: next.b * self.a + next.d * self.b,
            c: next.a * self.c + next.c * self.d,
            d: next.b * self.c + next.d * self.d,
            e,
            f,
        }
    }

    /// The way back. Every map here has a scale above nothing, so there is one.
    fn back(&self) -> Self {
        let det = self.a * self.d - self.b * self.c;
        let (a, b, c, d) = (self.d / det, -self.b / det, -self.c / det, self.a / det);
        Self { a, b, c, d, e: -(a * self.e + c * self.f), f: -(b * self.e + d * self.f) }
    }

    /// A direction carried: no place, only a way.
    fn way(&self, x: f64, y: f64) -> (f64, f64) {
        (self.a * x + self.c * y, self.b * x + self.d * y)
    }

    fn mirrors(&self) -> bool {
        self.a * self.d - self.b * self.c < 0.0
    }

    /// Turned by tenths of a degree about (x, y), and first mirrored there left for right.
    fn turned(x: f64, y: f64, angle: u32, mirrored: bool) -> Self {
        let (cos, sin) = cos_sin(angle);
        let side = if mirrored { -1.0 } else { 1.0 };
        let (a, b, c, d) = (cos * side, sin * side, -sin, cos);
        Self { a, b, c, d, e: x - (a * x + c * y), f: y - (b * x + d * y) }
    }

    /// How much larger a length is after it (the two axes' mean: a resize may round one a little).
    fn scale(&self) -> f64 {
        (self.a.hypot(self.b) + self.c.hypot(self.d)) / 2.0
    }

    fn step(op: &ImageEditOp, width: f64, height: f64) -> Self {
        match *op {
            ImageEditOp::Crop { left, top, .. } => {
                Self { e: -f64::from(left), f: -f64::from(top), ..Self::NONE }
            }
            ImageEditOp::Flip { horizontal: true } => Self { a: -1.0, e: width, ..Self::NONE },
            ImageEditOp::Flip { horizontal: false } => Self { d: -1.0, f: height, ..Self::NONE },
            ImageEditOp::Rotate { turns } => match turns % 4 {
                1 => Self { a: 0.0, b: 1.0, c: -1.0, d: 0.0, e: height, f: 0.0 },
                2 => Self { a: -1.0, b: 0.0, c: 0.0, d: -1.0, e: width, f: height },
                3 => Self { a: 0.0, b: -1.0, c: 1.0, d: 0.0, e: 0.0, f: width },
                _ => Self::NONE,
            },
            ImageEditOp::Resize { width: w, height: h } => {
                Self { a: f64::from(w) / width, d: f64::from(h) / height, ..Self::NONE }
            }
            _ => Self::NONE,
        }
    }
}

/// From a mark's own upright pixels to the image it is drawn on: a box turned about its middle, a
/// highlight about the middle of what its points span, a text about its first em box's corner.
fn upright(op: &ImageEditOp) -> MarkMap {
    match *op {
        ImageEditOp::Box { angle, .. } | ImageEditOp::Highlight { angle, .. } if angle != 0 => {
            let (left, top, right, bottom) = match op {
                ImageEditOp::Highlight { points, .. } => spanned(points, 0.0),
                _ => rectangle(op, 0.0).unwrap_or_default(),
            };
            MarkMap::turned((left + right) / 2.0, (top + bottom) / 2.0, angle, false)
        }
        ImageEditOp::Text { x, y, angle, mirrored, .. } if angle != 0 || mirrored => {
            MarkMap::turned(f64::from(x), f64::from(y), angle, mirrored)
        }
        _ => MarkMap::NONE,
    }
}

/// The picture's size before `operations[index]` and at the end, the map from the one to the other
/// (`map`), and from the mark's own upright pixels to the end (`all`).
struct Place {
    here: (f64, f64),
    end: (f64, f64),
    map: MarkMap,
    all: MarkMap,
}

fn place(width: u32, height: u32, operations: &[ImageEditOp], index: usize) -> Option<Place> {
    let op = operations.get(index)?;
    if !is_mark(op) {
        return None;
    }
    let here = size_after(width, height, &operations[..index])?;
    let mut size = (here.width, here.height);
    let mut map = MarkMap::NONE;
    for later in &operations[index + 1..] {
        map = map.then(&MarkMap::step(later, f64::from(size.0), f64::from(size.1)));
        let after = size_after(size.0, size.1, std::slice::from_ref(later))?;
        size = (after.width, after.height);
    }
    Some(Place {
        here: (f64::from(here.width), f64::from(here.height)),
        end: (f64::from(size.0), f64::from(size.1)),
        map,
        all: upright(op).then(&map),
    })
}

/// How the image `operations[index]` is drawn on lies on the finished picture (a mark's own turn is in
/// the mark); none when it isn't a mark or the list is refused.
///
/// ```
/// use hushos_core::{image_mark_map, ImageEditOp};
/// let list = vec![
///     ImageEditOp::Redact { left: 10, top: 0, width: 4, height: 4, colour: 0 },
///     ImageEditOp::Crop { left: 8, top: 0, width: 20, height: 20 },
/// ];
/// let map = image_mark_map(96, 64, list, 0).unwrap();
/// assert_eq!((map.a, map.d, map.e), (1.0, 1.0, -8.0));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_map(width: u32, height: u32, operations: Vec<ImageEditOp>, index: u32) -> Option<MarkMap> {
    place(width, height, &operations, index as usize).map(|place| place.map)
}

/// How a mark's own upright pixels lie on the image it is drawn on: turned and mirrored as it is (a box
/// about its middle, a highlight about the middle of what its points span, a text about its corner). A
/// client draws the mark upright through it.
///
/// ```
/// use hushos_core::{image_mark_upright, ImageEditOp};
/// let box_ = ImageEditOp::Box { left: 20, top: 20, width: 40, height: 20, colour: 0, stroke: 2, angle: 900 };
/// let map = image_mark_upright(box_);
/// // Its own top left corner is at the top right once it is turned.
/// assert_eq!((map.a * 20.0 + map.c * 20.0 + map.e, map.b * 20.0 + map.d * 20.0 + map.f), (50.0, 10.0));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_upright(operation: ImageEditOp) -> MarkMap {
    upright(&operation)
}

/// The least, the usual and the most a mark's size control offers on a `width` by `height` picture: a new
/// mark gets the usual one, so it looks the same on a screenshot and on a 48 MP photo.
///
/// ```
/// use hushos_core::{image_mark_sizes, MarkKind};
/// assert_eq!(image_mark_sizes(MarkKind::Arrow, 4_000, 3_000), vec![5, 20, 80]);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_sizes(kind: MarkKind, width: u32, height: u32) -> Vec<u32> {
    let short = f64::from(width.min(height));
    let (least, most, parts, small, large) = match kind {
        MarkKind::Arrow | MarkKind::Box => (2.0, IMAGE_EDIT_MAX_STROKE, 150.0, 0.25, 4.0),
        MarkKind::Highlight => (8.0, IMAGE_EDIT_MAX_STROKE, 30.0, 0.25, 4.0),
        MarkKind::Text => (16.0, IMAGE_EDIT_MAX_TEXT_SIZE, 18.0, 0.4, 4.0),
    };
    let most = f64::from(most);
    let middle = round(short / parts).max(least).min(most);
    [round(middle * small).max(1.0), middle, round(middle * large).min(most)]
        .iter()
        .map(|&size| size as u32)
        .collect()
}

/// A colour in words: a preset's name in lower case, or its hex ("#7C5CBF").
fn colour_name(colour: u32) -> String {
    PRESETS
        .iter()
        .find(|&&(_, preset)| preset == colour)
        .map_or_else(|| format!("#{colour:06X}"), |(name, _)| name.to_lowercase())
}

/// A mark's name for a screen reader: "Arrow, red", "Redaction, black", "Text, Hello" (its lines as one); none for a crop,
/// turn, flip or resize.
///
/// ```
/// use hushos_core::{image_mark_name, ImageEditOp};
/// let redaction = ImageEditOp::Redact { left: 0, top: 0, width: 4, height: 4, colour: 0x7C5CBF };
/// assert_eq!(image_mark_name(redaction).as_deref(), Some("Redaction, #7C5CBF"));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_name(operation: ImageEditOp) -> Option<String> {
    Some(match operation {
        ImageEditOp::Redact { colour, .. } => format!("Redaction, {}", colour_name(colour)),
        ImageEditOp::Arrow { colour, .. } => format!("Arrow, {}", colour_name(colour)),
        ImageEditOp::Box { colour, .. } => format!("Box, {}", colour_name(colour)),
        ImageEditOp::Highlight { colour, .. } => format!("Highlight, {}", colour_name(colour)),
        ImageEditOp::Text { text, .. } => format!("Text, {}", text.trim().replace('\n', " ")),
        _ => return None,
    })
}

type Rect = (f64, f64, f64, f64);

/// How tall a text is: each line its size, a line's step apart.
fn block_height(text: &str, size: u32) -> f64 {
    let breaks = text.matches('\n').count() as f64;
    f64::from(size) * (1.0 + breaks * f64::from(IMAGE_EDIT_LINE_PERCENT) / 100.0)
}

/// A box's, redaction's or text's rectangle (left, top, right, bottom) in its own upright pixels.
fn rectangle(op: &ImageEditOp, text_width: f64) -> Option<Rect> {
    match *op {
        ImageEditOp::Redact { left, top, width, height, .. } => {
            let (left, top) = (f64::from(left), f64::from(top));
            Some((left, top, left + f64::from(width), top + f64::from(height)))
        }
        ImageEditOp::Box { left, top, width, height, .. } => {
            let (left, top) = (f64::from(left), f64::from(top));
            Some((left, top, left + f64::from(width), top + f64::from(height)))
        }
        ImageEditOp::Text { x, y, ref text, size, .. } => {
            let (x, y) = (f64::from(x), f64::from(y));
            Some((x, y, x + text_width.max(1.0), y + block_height(text, size)))
        }
        _ => None,
    }
}

/// The rectangle points span, and `by` round it.
fn spanned(points: &[EditPoint], by: f64) -> Rect {
    points.iter().fold(
        (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY),
        |(left, top, right, bottom), point| {
            let (x, y) = (f64::from(point.x), f64::from(point.y));
            (left.min(x - by), top.min(y - by), right.max(x + by), bottom.max(y + by))
        },
    )
}

/// Everything a mark draws lies in this rectangle, in its own upright pixels (a text's as `rectangle`
/// has it).
fn extent(op: &ImageEditOp, text_width: f64) -> Rect {
    match op {
        ImageEditOp::Arrow { x1, y1, x2, y2, stroke, .. } => {
            let half = f64::from(*stroke) / 2.0;
            let head = wing(*stroke) + half;
            let (x1, y1, x2, y2) = (f64::from(*x1), f64::from(*y1), f64::from(*x2), f64::from(*y2));
            (
                (x1 - half).min(x2 - head),
                (y1 - half).min(y2 - head),
                (x1 + half).max(x2 + head),
                (y1 + half).max(y2 + head),
            )
        }
        ImageEditOp::Highlight { points, stroke, .. } => spanned(points, f64::from(*stroke) / 2.0),
        ImageEditOp::Box { stroke, .. } => {
            let half = f64::from(*stroke) / 2.0;
            let (left, top, right, bottom) = rectangle(op, 0.0).unwrap_or_default();
            (left - half, top - half, right + half, bottom + half)
        }
        _ => rectangle(op, text_width).unwrap_or_default(),
    }
}

/// An arrow's wings are this long (image_edit.rs says how they lie).
fn wing(stroke: u32) -> f64 {
    4.0 * f64::from(stroke)
}

/// The handles of a mark in its own upright pixels, the one that turns it aside. An edge too short to keep its middle apart from its
/// corners (`reach`, in the same pixels, round each) has no middle one.
fn own_handles(op: &ImageEditOp, text_width: f64, reach: f64) -> Vec<(MarkHandle, f64, f64)> {
    if let ImageEditOp::Arrow { x1, y1, x2, y2, .. } = *op {
        return vec![
            (MarkHandle::Start, f64::from(x1), f64::from(y1)),
            (MarkHandle::End, f64::from(x2), f64::from(y2)),
        ];
    }
    let Some((left, top, right, bottom)) = rectangle(op, text_width) else { return Vec::new() };
    let mut handles = vec![
        (MarkHandle::NorthWest, left, top),
        (MarkHandle::NorthEast, right, top),
        (MarkHandle::SouthEast, right, bottom),
        (MarkHandle::SouthWest, left, bottom),
    ];
    if matches!(op, ImageEditOp::Text { .. }) {
        return handles;
    }
    let (middle, centre) = ((left + right) / 2.0, (top + bottom) / 2.0);
    if right - left >= 3.0 * reach {
        handles.extend([(MarkHandle::North, middle, top), (MarkHandle::South, middle, bottom)]);
    }
    if bottom - top >= 3.0 * reach {
        handles.extend([(MarkHandle::East, right, centre), (MarkHandle::West, left, centre)]);
    }
    handles
}

/// Where the handle that turns a mark stands on the picture: `arm` outside the middle of one of its
/// sides, its own top first, the first that is in the picture; for a mark that fills it, `arm` inside
/// its top, or in its middle. None for what isn't turned: an arrow (its ends do it) and a redaction,
/// whose edges stay whole pixels so nothing under them shows through.
fn turner(op: &ImageEditOp, place: &Place, text_width: f64, arm: f64) -> Option<(f64, f64)> {
    if arm <= 0.0 || !turns(op) {
        return None;
    }
    let (left, top, right, bottom) = outlined(op, text_width);
    let (x, y) = ((left + right) / 2.0, (top + bottom) / 2.0);
    let arm = arm / place.all.scale();
    let spots = [
        (x, top - arm),
        (x, bottom + arm),
        (left - arm, y),
        (right + arm, y),
        (x, top + arm),
        (x, bottom - arm),
        (x, y),
    ]
    .map(|(x, y)| place.all.at(x, y));
    let seen = |&&(x, y): &&(f64, f64)| x >= 0.0 && x <= place.end.0 && y >= 0.0 && y <= place.end.1;
    spots.iter().find(seen).or(spots.last()).copied()
}

fn turns(op: &ImageEditOp) -> bool {
    matches!(op, ImageEditOp::Box { .. } | ImageEditOp::Highlight { .. } | ImageEditOp::Text { .. })
}

/// The rectangle a mark is outlined by, in its own upright pixels.
fn outlined(op: &ImageEditOp, text_width: f64) -> Rect {
    rectangle(op, text_width).unwrap_or_else(|| extent(op, text_width))
}

/// A mark's outline (four corners, an arrow's two ends) through `map`, from its own upright pixels.
fn outline(op: &ImageEditOp, map: &MarkMap, text_width: f64) -> Vec<EditSpot> {
    let spot = |(x, y): (f64, f64)| {
        let (x, y) = map.at(x, y);
        EditSpot { x, y }
    };
    if let ImageEditOp::Arrow { x1, y1, x2, y2, .. } = *op {
        return vec![spot((f64::from(x1), f64::from(y1))), spot((f64::from(x2), f64::from(y2)))];
    }
    let (left, top, right, bottom) = outlined(op, text_width);
    [(left, top), (right, top), (right, bottom), (left, bottom)].into_iter().map(spot).collect()
}

/// Where a mark is on the finished picture: its outline (four corners, an arrow's two ends) and its
/// handles, the one that turns it last. `text_width`: the widest line of the text in its own pixels, as
/// this client's font draws it (nothing for another mark). An `arm` of nothing leaves the turning handle
/// out.
///
/// ```
/// use hushos_core::{image_mark_shape, ImageEditOp, MarkReach};
/// let arrow = ImageEditOp::Arrow { x1: 0, y1: 0, x2: 30, y2: 10, colour: 0, stroke: 2 };
/// let near = MarkReach { slop: 4.0, reach: 8.0, arm: 20.0 };
/// let shape = image_mark_shape(96, 64, vec![arrow], 0, 0.0, near).unwrap();
/// assert_eq!((shape.outline.len(), shape.handles.len()), (2, 2));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_shape(
    width: u32,
    height: u32,
    operations: Vec<ImageEditOp>,
    index: u32,
    text_width: f64,
    near: MarkReach,
) -> Option<MarkShape> {
    let place = place(width, height, &operations, index as usize)?;
    let op = &operations[index as usize];
    let spot = |(x, y): (f64, f64)| {
        let (x, y) = place.all.at(x, y);
        EditSpot { x, y }
    };
    let outline = outline(op, &place.all, text_width);
    let mut handles: Vec<MarkHandleSpot> = own_handles(op, text_width, near.reach / place.all.scale())
        .into_iter()
        .map(|(handle, x, y)| {
            let at = spot((x, y));
            MarkHandleSpot { handle, x: at.x, y: at.y }
        })
        .collect();
    handles.extend(turner(op, &place, text_width, near.arm).map(|(x, y)| MarkHandleSpot {
        handle: MarkHandle::Rotate,
        x,
        y,
    }));
    Some(MarkShape { outline, handles })
}

fn to_segment(x: f64, y: f64, (ax, ay): (f64, f64), (bx, by): (f64, f64)) -> f64 {
    let (vx, vy) = (bx - ax, by - ay);
    let length = vx * vx + vy * vy;
    let t = if length > 0.0 { (((x - ax) * vx + (y - ay) * vy) / length).clamp(0.0, 1.0) } else { 0.0 };
    (x - ax - t * vx).hypot(y - ay - t * vy)
}

fn within((left, top, right, bottom): Rect, x: f64, y: f64, by: f64) -> bool {
    x >= left - by && x <= right + by && y >= top - by && y <= bottom + by
}

/// Whether what the mark draws is under (x, y), its own pixels, give or take `slop`.
fn on_ink(op: &ImageEditOp, text_width: f64, x: f64, y: f64, slop: f64) -> bool {
    if !within(extent(op, text_width), x, y, slop) {
        return false;
    }
    match op {
        ImageEditOp::Box { stroke, .. } => {
            let reach = f64::from(*stroke) / 2.0 + slop;
            rectangle(op, 0.0).is_some_and(|(left, top, right, bottom)| {
                let inner = (left + reach, top + reach, right - reach, bottom - reach);
                !(x > inner.0 && x < inner.2 && y > inner.1 && y < inner.3)
            })
        }
        ImageEditOp::Arrow { x1, y1, x2, y2, stroke, .. } => {
            let reach = f64::from(*stroke) / 2.0 + slop;
            let (tail, tip) = ((f64::from(*x1), f64::from(*y1)), (f64::from(*x2), f64::from(*y2)));
            if to_segment(x, y, tail, tip) <= reach {
                return true;
            }
            let back = (tail.1 - tip.1).atan2(tail.0 - tip.0);
            let spread = 28f64.to_radians();
            [back - spread, back + spread].into_iter().any(|angle| {
                let end = (tip.0 + angle.cos() * wing(*stroke), tip.1 + angle.sin() * wing(*stroke));
                to_segment(x, y, tip, end) <= reach
            })
        }
        ImageEditOp::Highlight { points, stroke, .. } => {
            let reach = f64::from(*stroke) / 2.0 + slop;
            let at = |i: usize| (f64::from(points[i].x), f64::from(points[i].y));
            (0..points.len().max(2) - 1)
                .any(|i| to_segment(x, y, at(i), at((i + 1).min(points.len() - 1))) <= reach)
        }
        // A redaction and a text are solid to the touch.
        _ => true,
    }
}

/// The maps back to every mark's own upright pixels from the finished picture, by index; none when refused.
fn ways_back(width: u32, height: u32, operations: &[ImageEditOp]) -> Option<Vec<MarkMap>> {
    Some(ways(width, height, operations)?.iter().map(MarkMap::back).collect())
}

/// The map from every mark's own upright pixels to the finished picture, by index, in one pass.
fn ways(width: u32, height: u32, operations: &[ImageEditOp]) -> Option<Vec<MarkMap>> {
    let mut sizes = Vec::with_capacity(operations.len());
    let mut size = (width, height);
    for op in operations {
        sizes.push(size);
        let after = size_after(size.0, size.1, std::slice::from_ref(op))?;
        size = (after.width, after.height);
    }
    let mut map = MarkMap::NONE;
    let mut ways = vec![MarkMap::NONE; operations.len()];
    for (index, op) in operations.iter().enumerate().rev() {
        ways[index] = upright(op).then(&map);
        map = MarkMap::step(op, f64::from(sizes[index].0), f64::from(sizes[index].1)).then(&map);
    }
    Some(ways)
}

/// The topmost mark whose ink is within `slop` of `at`.
fn inked(
    operations: &[ImageEditOp],
    back: &[MarkMap],
    at: EditSpot,
    slop: f64,
    text_widths: &[f64],
) -> Option<usize> {
    (0..operations.len()).rev().find(|&index| {
        let (x, y) = back[index].at(at.x, at.y);
        is_mark(&operations[index])
            && on_ink(&operations[index], width_of(text_widths, index), x, y, slop * back[index].scale())
    })
}

fn width_of(text_widths: &[f64], index: usize) -> f64 {
    text_widths.get(index).copied().unwrap_or_default()
}

/// The topmost mark whose ink is under `at` (the finished picture's pixels), else the topmost within
/// `slop` of it; none over empty picture. Inside a box's outline is empty. `text_widths`: each
/// operation's text width by index (image_mark_shape), nothing for the rest.
///
/// ```
/// use hushos_core::{image_mark_under, EditSpot, ImageEditOp};
/// let outline = ImageEditOp::Box { left: 10, top: 10, width: 40, height: 40, colour: 0, stroke: 2, angle: 0 };
/// let look = |x: f64| image_mark_under(96, 64, vec![outline.clone()], EditSpot { x, y: 30.0 }, 3.0, vec![]);
/// assert_eq!((look(12.0), look(30.0)), (Some(0), None));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_under(
    width: u32,
    height: u32,
    operations: Vec<ImageEditOp>,
    at: EditSpot,
    slop: f64,
    text_widths: Vec<f64>,
) -> Option<u32> {
    let back = ways_back(width, height, &operations)?;
    // What is right under it first: a thin stroke's slop never takes what is plainly another mark.
    inked(&operations, &back, at, 0.0, &text_widths)
        .or_else(|| inked(&operations, &back, at, slop, &text_widths))
        .map(|index| index as u32)
}

/// A mark's place in the list and its outline on the picture.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MarkOutline {
    pub index: u32,
    pub outline: Vec<EditSpot>,
}

/// Every mark's outline on the picture as `image_mark_shape` has it, in one pass over the list: what a
/// screen reader's elements stand on. `text_widths`: a text's widest line, by index. Empty when the list is
/// refused.
///
/// ```
/// use hushos_core::{image_mark_outlines, ImageEditOp};
/// let list = vec![
///     ImageEditOp::Rotate { turns: 2 },
///     ImageEditOp::Redact { left: 10, top: 0, width: 4, height: 4, colour: 0 },
/// ];
/// let outlines = image_mark_outlines(96, 64, list, vec![0.0, 0.0]);
/// assert_eq!((outlines.len(), outlines[0].index, outlines[0].outline[0].x), (1, 1, 10.0));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_outlines(
    width: u32,
    height: u32,
    operations: Vec<ImageEditOp>,
    text_widths: Vec<f64>,
) -> Vec<MarkOutline> {
    let Some(ways) = ways(width, height, &operations) else { return Vec::new() };
    let marks = operations.iter().zip(&ways).enumerate().filter(|(_, (op, _))| is_mark(op));
    marks
        .map(|(index, (op, way))| MarkOutline {
            index: index as u32,
            outline: outline(op, way, width_of(&text_widths, index)),
        })
        .collect()
}

/// What a press at `at` takes hold of, in this order: a handle of the selected mark (within reach),
/// the ink right under it (the selected mark's, else the topmost's), ink within the slop of it (the same
/// way), and last the inside of the selected box. While `drawing` only the selected mark is taken: a
/// tool draws over the others. None: empty picture, or a new mark's start.
///
/// Inside the mark its handles give way (to a quarter of its shorter side, a third of an arrow), so a
/// small mark can still be moved; outside it they reach all the way.
///
/// ```
/// use hushos_core::{image_mark_press, EditSpot, ImageEditOp, MarkHandle, MarkReach};
/// let outline = ImageEditOp::Box { left: 10, top: 10, width: 40, height: 40, colour: 0, stroke: 2, angle: 0 };
/// let at = EditSpot { x: 30.0, y: 25.0 };
/// let near = MarkReach { slop: 3.0, reach: 6.0, arm: 12.0 };
/// let press = |selected| image_mark_press(96, 64, vec![outline.clone()], selected, false, at, near, vec![]);
/// assert!(press(None).is_none());
/// assert_eq!(press(Some(0)).unwrap().handle, MarkHandle::Move);
/// ```
#[allow(clippy::too_many_arguments)]
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_press(
    width: u32,
    height: u32,
    operations: Vec<ImageEditOp>,
    selected: Option<u32>,
    drawing: bool,
    at: EditSpot,
    near: MarkReach,
    text_widths: Vec<f64>,
) -> Option<MarkGrab> {
    let back = ways_back(width, height, &operations)?;
    let held = selected
        .map(|index| index as usize)
        .filter(|&index| operations.get(index).is_some_and(is_mark))
        .map(|index| {
            let (x, y) = back[index].at(at.x, at.y);
            (index, x, y, back[index].scale(), width_of(&text_widths, index))
        });
    let grab = |index: usize, handle| Some(MarkGrab { index: index as u32, handle });
    if let Some((index, x, y, scale, text_width)) = held {
        let op = &operations[index];
        if place(width, height, &operations, index)
            .and_then(|place| turner(op, &place, text_width, near.arm))
            .is_some_and(|(tx, ty)| (at.x - tx).hypot(at.y - ty) <= near.reach)
        {
            return grab(index, MarkHandle::Rotate);
        }
        let reach = near.reach * scale;
        let body = match op {
            ImageEditOp::Arrow { x1, y1, x2, y2, .. } => {
                on_ink(op, 0.0, x, y, 0.0).then(|| f64::from(x2 - x1).hypot(f64::from(y2 - y1)) / 3.0)
            }
            _ => rectangle(op, text_width)
                .filter(|&area| within(area, x, y, 0.0))
                .map(|(left, top, right, bottom)| (right - left).min(bottom - top) / 4.0),
        };
        let most = body.map_or(reach, |most| reach.min(most));
        let nearest = own_handles(op, text_width, reach)
            .into_iter()
            .map(|(handle, hx, hy)| (handle, (x - hx).hypot(y - hy)))
            .filter(|&(_, distance)| distance <= most)
            .min_by(|a, b| a.1.total_cmp(&b.1));
        if let Some((handle, _)) = nearest {
            return grab(index, handle);
        }
    }
    for slop in [0.0, near.slop] {
        let own = held.filter(|&(index, x, y, scale, text_width)| {
            on_ink(&operations[index], text_width, x, y, slop * scale)
        });
        let other = || inked(&operations, &back, at, slop, &text_widths).filter(|_| !drawing);
        if let Some(index) = own.map(|(index, ..)| index).or_else(other) {
            return grab(index, MarkHandle::Move);
        }
    }
    held.and_then(|(index, x, y, _, text_width)| {
        rectangle(&operations[index], text_width)
            .filter(|&area| within(area, x, y, 0.0))
            .and_then(|_| grab(index, MarkHandle::Move))
    })
}

/// A whole number of pixels, held to what an operation's field takes.
fn pixel(value: f64) -> i32 {
    round(value) as i32
}

/// `op` moved by whole pixels of its own; a redaction stays inside its image.
fn moved(op: &ImageEditOp, dx: f64, dy: f64, (width, height): (f64, f64)) -> ImageEditOp {
    let mut op = op.clone();
    let (whole_x, whole_y) = (pixel(dx), pixel(dy));
    match &mut op {
        ImageEditOp::Redact { left, top, width: w, height: h, .. } => {
            *left = (f64::from(*left) + round(dx)).clamp(0.0, width - f64::from(*w)) as u32;
            *top = (f64::from(*top) + round(dy)).clamp(0.0, height - f64::from(*h)) as u32;
        }
        ImageEditOp::Box { left, top, .. } => {
            *left = left.saturating_add(whole_x);
            *top = top.saturating_add(whole_y);
        }
        ImageEditOp::Arrow { x1, y1, x2, y2, .. } => {
            for x in [x1, x2] {
                *x = x.saturating_add(whole_x);
            }
            for y in [y1, y2] {
                *y = y.saturating_add(whole_y);
            }
        }
        ImageEditOp::Highlight { points, .. } => {
            for point in points {
                point.x = point.x.saturating_add(whole_x);
                point.y = point.y.saturating_add(whole_y);
            }
        }
        ImageEditOp::Text { x, y, .. } => {
            *x = x.saturating_add(whole_x);
            *y = y.saturating_add(whole_y);
        }
        _ => {}
    }
    op
}

/// Which edges a handle moves: (left, top, right, bottom).
fn edges(handle: MarkHandle) -> (bool, bool, bool, bool) {
    use MarkHandle::{East, North, NorthEast, NorthWest, South, SouthEast, SouthWest, West};
    (
        matches!(handle, NorthWest | West | SouthWest),
        matches!(handle, NorthWest | North | NorthEast),
        matches!(handle, NorthEast | East | SouthEast),
        matches!(handle, SouthWest | South | SouthEast),
    )
}

/// A rectangle with the held edges moved, turned the right way round when one passed the other.
fn stretched((left, top, right, bottom): Rect, handle: MarkHandle, dx: f64, dy: f64) -> Rect {
    let (w, n, e, s) = edges(handle);
    let moved = |held: bool, at: f64, by: f64| if held { at + by } else { at };
    let (left, right) = (moved(w, left, dx), moved(e, right, dx));
    let (top, bottom) = (moved(n, top, dy), moved(s, bottom, dy));
    (left.min(right), top.min(bottom), left.max(right), top.max(bottom))
}

/// The middle of a mark in its own upright pixels.
fn middle(op: &ImageEditOp, text_width: f64) -> (f64, f64) {
    let (left, top, right, bottom) = outlined(op, text_width);
    ((left + right) / 2.0, (top + bottom) / 2.0)
}

/// `op` turned to `angle` about its middle, which stays where it is (a text's corner, whole pixels,
/// moves round it).
fn turned_to(op: &ImageEditOp, angle: u32, text_width: f64) -> ImageEditOp {
    let (x, y) = middle(op, text_width);
    let held = upright(op).at(x, y);
    let mut op = op.clone();
    match &mut op {
        ImageEditOp::Box { angle: own, .. } | ImageEditOp::Highlight { angle: own, .. } => *own = angle,
        ImageEditOp::Text { x: own_x, y: own_y, angle: own, mirrored, .. } => {
            let from = (f64::from(*own_x), f64::from(*own_y));
            let (across, down) = MarkMap::turned(0.0, 0.0, angle, *mirrored).way(x - from.0, y - from.1);
            *own = angle;
            (*own_x, *own_y) = (pixel(held.0 - across), pixel(held.1 - down));
        }
        _ => {}
    }
    op
}

fn angle_of(op: &ImageEditOp) -> u32 {
    match *op {
        ImageEditOp::Box { angle, .. }
        | ImageEditOp::Highlight { angle, .. }
        | ImageEditOp::Text { angle, .. } => angle,
        _ => 0,
    }
}

/// Every 15 degrees, for a turn with Shift held.
const TURN_STEP: f64 = 150.0;
/// A turn let go of within 2 degrees of upright or a quarter turn is that.
const TURN_NEAR: f64 = 20.0;

/// `operations[index]` after a drag of `handle` from one point of the finished picture to another, both
/// held to the picture, so what was grabbed never leaves it. Worked out from the mark as it was when
/// the drag began, never from the step before. An edge dragged past the opposite one turns the box
/// over; a redaction stays inside its image and covers every pixel it touches; a text's corner changes
/// its size, the opposite corner staying, never under eight screen pixels a line (`unit`: the picture's
/// pixels in one of the screen's); a turned mark's edges and corners move along its own sides. The
/// turning handle turns it about its middle, onto a quarter turn when near one, or (`stepped`) by whole
/// steps of 15 degrees. None when there is nothing to drag (or a list the rules refuse).
///
/// ```
/// use hushos_core::{image_mark_dragged, EditSpot, ImageEditOp, MarkHandle};
/// let box_ = ImageEditOp::Redact { left: 10, top: 10, width: 20, height: 20, colour: 0 };
/// let (from, to) = (EditSpot { x: 20.0, y: 20.0 }, EditSpot { x: 90.0, y: 25.0 });
/// let after = image_mark_dragged(96, 64, vec![box_], 0, MarkHandle::Move, from, to, 0.0, 1.0, false);
/// assert_eq!(after, Some(ImageEditOp::Redact { left: 76, top: 15, width: 20, height: 20, colour: 0 }));
/// ```
#[allow(clippy::too_many_arguments)]
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_dragged(
    width: u32,
    height: u32,
    operations: Vec<ImageEditOp>,
    index: u32,
    handle: MarkHandle,
    from: EditSpot,
    to: EditSpot,
    text_width: f64,
    unit: f64,
    stepped: bool,
) -> Option<ImageEditOp> {
    let place = place(width, height, &operations, index as usize)?;
    let op = &operations[index as usize];
    let back = place.map.back();
    let own = upright(op);
    let held = |spot: EditSpot| back.at(spot.x.clamp(0.0, place.end.0), spot.y.clamp(0.0, place.end.1));
    let ((x0, y0), (x1, y1)) = (held(from), held(to));
    // As the image has it, and as the mark's own sides lie.
    let (dx, dy) = (x1 - x0, y1 - y0);
    let (along_x, along_y) = own.back().way(dx, dy);
    let (wide, tall) = place.here;
    let after = match (op, handle) {
        (_, MarkHandle::Move) => moved(op, dx, dy, place.here),
        (_, MarkHandle::Rotate) => {
            if !turns(op) {
                return None;
            }
            let (x, y) = middle(op, text_width);
            let (cx, cy) = own.at(x, y);
            let way = |spot: EditSpot| {
                let (x, y) = back.at(spot.x, spot.y);
                (y - cy).atan2(x - cx).to_degrees() * 10.0
            };
            let angle = f64::from(angle_of(op)) + way(to) - way(from);
            let quarter = round(angle / 900.0) * 900.0;
            let angle = if stepped {
                round(angle / TURN_STEP) * TURN_STEP
            } else if (angle - quarter).abs() <= TURN_NEAR {
                quarter
            } else {
                angle
            };
            turned_to(op, whole_turn(angle), text_width)
        }
        (ImageEditOp::Arrow { x1, y1, x2, y2, colour, stroke }, MarkHandle::Start) => ImageEditOp::Arrow {
            x1: pixel(f64::from(*x1) + dx),
            y1: pixel(f64::from(*y1) + dy),
            x2: *x2,
            y2: *y2,
            colour: *colour,
            stroke: *stroke,
        },
        (ImageEditOp::Arrow { x1, y1, x2, y2, colour, stroke }, MarkHandle::End) => ImageEditOp::Arrow {
            x1: *x1,
            y1: *y1,
            x2: pixel(f64::from(*x2) + dx),
            y2: pixel(f64::from(*y2) + dy),
            colour: *colour,
            stroke: *stroke,
        },
        (_, MarkHandle::Start | MarkHandle::End) => return None,
        (ImageEditOp::Box { colour, stroke, angle, .. }, _) => {
            let (left, top, right, bottom) = stretched(rectangle(op, 0.0)?, handle, along_x, along_y);
            let (mut left, mut top, across, down) = (
                round(left),
                round(top),
                (round(right) - round(left)).max(1.0),
                (round(bottom) - round(top)).max(1.0),
            );
            if *angle != 0 {
                // Its new middle, carried to the image, is what it turns about from now on.
                let (cx, cy) = own.at(left + across / 2.0, top + down / 2.0);
                (left, top) = (round(cx - across / 2.0), round(cy - down / 2.0));
            }
            ImageEditOp::Box {
                left: left as i32,
                top: top as i32,
                width: across as u32,
                height: down as u32,
                colour: *colour,
                stroke: *stroke,
                angle: *angle,
            }
        }
        (ImageEditOp::Redact { colour, .. }, _) => {
            let (left, top, right, bottom) = stretched(rectangle(op, 0.0)?, handle, dx, dy);
            let (left, right) = covering(left, right, wide);
            let (top, bottom) = covering(top, bottom, tall);
            ImageEditOp::Redact {
                left: left as u32,
                top: top as u32,
                width: (right - left) as u32,
                height: (bottom - top) as u32,
                colour: *colour,
            }
        }
        (ImageEditOp::Text { x, y, text, colour, size, angle, mirrored }, _) => {
            let (west, north, east, south) = edges(handle);
            if west == east || north == south {
                return None;
            }
            let (wide, tall) = (text_width.max(1.0), block_height(text, *size));
            // Along the diagonal from the corner that stays to the one held.
            let (across, down) = (if west { -wide } else { wide }, if north { -tall } else { tall });
            let along =
                ((across + along_x) * across + (down + along_y) * down) / (across * across + down * down);
            let least = (8.0 * unit * back.scale()).ceil().max(1.0).min(f64::from(*size));
            let made = round(f64::from(*size) * along).clamp(least, f64::from(IMAGE_EDIT_MAX_TEXT_SIZE));
            let times = made / f64::from(*size);
            let (x, y) = (f64::from(*x), f64::from(*y));
            // The corner that stays is as far from the first as the text is now large.
            let stay = (if west { wide } else { 0.0 }, if north { tall } else { 0.0 });
            let (shift_x, shift_y) = own.way(stay.0 * (1.0 - times), stay.1 * (1.0 - times));
            ImageEditOp::Text {
                x: pixel(x + shift_x),
                y: pixel(y + shift_y),
                text: text.clone(),
                colour: *colour,
                size: made as u32,
                angle: *angle,
                mirrored: *mirrored,
            }
        }
        // A highlighter's stroke only moves and turns.
        _ => return None,
    };
    size_after(place.here.0 as u32, place.here.1 as u32, std::slice::from_ref(&after)).map(|_| after)
}

/// How far `operations[index]` is turned as the finished picture shows it, in tenths of a degree
/// clockwise; none for what isn't turned (an arrow, a redaction).
///
/// ```
/// use hushos_core::{image_mark_angle, ImageEditOp};
/// let box_ = ImageEditOp::Box { left: 10, top: 10, width: 20, height: 20, colour: 0, stroke: 2, angle: 150 };
/// let flipped = vec![box_, ImageEditOp::Flip { horizontal: true }];
/// assert_eq!(image_mark_angle(96, 64, flipped, 0), Some(3_450));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_angle(width: u32, height: u32, operations: Vec<ImageEditOp>, index: u32) -> Option<u32> {
    let place = place(width, height, &operations, index as usize)?;
    let op = &operations[index as usize];
    turns(op).then(|| angle_after(&place.map, angle_of(op), false).0)
}

/// `operations[index]` turned by `by` tenths of a degree, clockwise on the finished picture, about its
/// middle: a key's step. A step of 15 degrees or more lands on whole steps of it.
///
/// ```
/// use hushos_core::{image_mark_turned, ImageEditOp};
/// let box_ = |angle| ImageEditOp::Box { left: 10, top: 10, width: 20, height: 20, colour: 0, stroke: 2, angle };
/// assert_eq!(image_mark_turned(96, 64, vec![box_(0)], 0, -10, 0.0), Some(box_(3_590)));
/// assert_eq!(image_mark_turned(96, 64, vec![box_(70)], 0, 150, 0.0), Some(box_(150)));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_turned(
    width: u32,
    height: u32,
    operations: Vec<ImageEditOp>,
    index: u32,
    by: i32,
    text_width: f64,
) -> Option<ImageEditOp> {
    let place = place(width, height, &operations, index as usize)?;
    let op = &operations[index as usize];
    if !turns(op) {
        return None;
    }
    let by = if place.map.mirrors() { -f64::from(by) } else { f64::from(by) };
    let angle = f64::from(angle_of(op)) + by;
    let angle = if by.abs() >= TURN_STEP {
        // The next whole step the way it is turned.
        let steps = angle / TURN_STEP;
        (if by > 0.0 { steps.floor() } else { steps.ceil() }) * TURN_STEP
    } else {
        angle
    };
    Some(turned_to(op, whole_turn(angle), text_width))
}

/// The whole pixels from `low` to `high`, every one they touch, at least one, inside [0, most].
fn covering(low: f64, high: f64, most: f64) -> (f64, f64) {
    let low = low.floor().clamp(0.0, most - 1.0);
    (low, high.ceil().clamp(low + 1.0, most))
}

/// `operations[index]` moved by (dx, dy) of the finished picture's pixels, at least one of its own along
/// the way asked: an arrow key's step. A mark stops with its middle at the picture's edge, and a
/// redaction at its image's.
///
/// ```
/// use hushos_core::{image_mark_nudged, ImageEditOp};
/// let box_ = ImageEditOp::Redact { left: 10, top: 10, width: 20, height: 20, colour: 0 };
/// let after = image_mark_nudged(96, 64, vec![box_], 0, 0.2, 0.0, 0.0);
/// assert_eq!(after, Some(ImageEditOp::Redact { left: 11, top: 10, width: 20, height: 20, colour: 0 }));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_nudged(
    width: u32,
    height: u32,
    operations: Vec<ImageEditOp>,
    index: u32,
    dx: f64,
    dy: f64,
    text_width: f64,
) -> Option<ImageEditOp> {
    let place = place(width, height, &operations, index as usize)?;
    let op = &operations[index as usize];
    let back = place.map.back();
    let whole =
        |value: f64| if value.abs() < 1e-9 { 0.0 } else { value.signum() * round(value.abs().max(1.0)) };
    let (x, y) = (whole(back.a * dx + back.c * dy), whole(back.b * dx + back.d * dy));
    let after = moved(op, x, y, place.here);
    // Further from the picture than it was, and its middle past the edge: it stays.
    let away = |op: &ImageEditOp| {
        let (left, top, right, bottom) = extent(op, text_width);
        let (x, y) = upright(op).then(&place.map).at((left + right) / 2.0, (top + bottom) / 2.0);
        (x - x.clamp(0.0, place.end.0)).abs() + (y - y.clamp(0.0, place.end.1)).abs()
    };
    let gone = away(&after);
    Some(if gone > 0.0 && gone >= away(op) { op.clone() } else { after })
}

/// A copy of `operations[index]` set `by` pixels of the finished picture right and down of it (left and
/// up where there is no room), to go right after it in the list.
///
/// ```
/// use hushos_core::{image_mark_copied, ImageEditOp};
/// let box_ = ImageEditOp::Redact { left: 76, top: 44, width: 20, height: 20, colour: 0 };
/// let copy = image_mark_copied(96, 64, vec![box_], 0, 5.0, 0.0);
/// assert_eq!(copy, Some(ImageEditOp::Redact { left: 71, top: 39, width: 20, height: 20, colour: 0 }));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_copied(
    width: u32,
    height: u32,
    operations: Vec<ImageEditOp>,
    index: u32,
    by: f64,
    text_width: f64,
) -> Option<ImageEditOp> {
    let op = operations.get(index as usize)?.clone();
    let step = |by| image_mark_nudged(width, height, operations.clone(), index, by, by, text_width);
    let copy = step(by)?;
    if copy == op {
        step(-by)
    } else {
        Some(copy)
    }
}

/// Where a text's letters are, in its own upright pixels from its corner: as a client's font draws them,
/// colour glyphs, accents and letters that run left included.
#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct TextInk {
    pub left: f64,
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
}

impl TextInk {
    fn is_known(&self) -> bool {
        [self.left, self.top, self.right, self.bottom].iter().all(|value| value.is_finite())
    }
}

/// Whether a save of `now` hides something the last save of this session (`saved`, empty before the
/// first) left to be seen: a redaction in `now` that covers anything not already covered in `saved`.
/// The version that save left in the file's history would then still show it, so the save asks first.
///
/// A redaction counts as saved only when `saved` has one over the same pixels after the same crops,
/// turns, flips and resizes, and every mark under it now that touches it was under that one, looking
/// exactly the same there (in whatever order, before or after whichever turn), each matched to one of its
/// own. Where marks that look alike make it unclear which was seen, it asks: one more of them under it than
/// there was, or one over it. Anything else asks: a new redaction, one moved or resized, one whose image an
/// undone or redone crop changed, one now over a mark that was beside it, above it or different. A new
/// colour over the same place hides nothing more, and a redaction under another is asked about for itself.
///
/// And while a redaction covers any of a text, it asks unless every text the saved version shows is still
/// shown as it was (`shows_less`): the one taken away, changed or covered may say what is hidden here, and
/// the history would show it. By place and looks alone, never by what the words say: two that read the same
/// needn't be the same letters.
///
/// `saved_inks`, `now_inks`: where the letters of each list's texts are, by index; a text without one
/// touches, and is covered by nothing.
///
/// Every list is read once and each mark compared as it lies on the source, so a list as long as an edit
/// holds costs a few comparisons a mark and redaction.
///
/// ```
/// use hushos_core::{image_edit_hides_more, ImageEditOp};
/// let at = |left| ImageEditOp::Redact { left, top: 0, width: 10, height: 10, colour: 0 };
/// assert!(!image_edit_hides_more(96, 64, vec![at(0)], vec![at(0)], vec![], vec![]));
/// assert!(image_edit_hides_more(96, 64, vec![at(0)], vec![at(1)], vec![], vec![]));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_edit_hides_more(
    width: u32,
    height: u32,
    saved: Vec<ImageEditOp>,
    now: Vec<ImageEditOp>,
    saved_inks: Vec<Option<TextInk>>,
    now_inks: Vec<Option<TextInk>>,
) -> bool {
    hides_more(width, height, (&saved, &saved_inks), (&now, &now_inks), &mut 0)
}

/// `image_edit_hides_more`, counting what it looks at and compares, for the test that bounds it.
fn hides_more(
    width: u32,
    height: u32,
    (saved, saved_inks): (&[ImageEditOp], &[Option<TextInk>]),
    (now, now_inks): (&[ImageEditOp], &[Option<TextInk>]),
    work: &mut usize,
) -> bool {
    let Some(here) = laid(width, height, now) else { return now.iter().any(|op| solid(op).is_some()) };
    let redactions = last_redactions(now, &here);
    if redactions.is_empty() {
        return false;
    }
    let Some(there) = laid(width, height, saved) else { return true };
    *work += now.len() + saved.len();
    // How many of the crops, turns, flips and resizes are the same from the start.
    let steps =
        |list: &'_ [ImageEditOp]| list.iter().filter(|op| is_geometry(op)).cloned().collect::<Vec<_>>();
    let alike = steps(now).iter().zip(&steps(saved)).take_while(|(a, b)| a == b).count();
    let known = last_redactions(saved, &there);
    let mut pairs = Vec::new();
    for (place, &index) in &redactions {
        match known.get(place) {
            Some(&before) if here.at[index].1 <= alike => pairs.push((index, before)),
            _ => return true,
        }
    }
    let ink = |inks: &[Option<TextInk>], index: usize| inks.get(index).copied().flatten();
    // The places in `saved` of the marks that look so, in order.
    let mut looked: HashMap<Look, Vec<usize>> = HashMap::new();
    for (index, op) in saved.iter().enumerate().filter(|(_, op)| is_mark(op)) {
        looked.entry(look(op, &there.at[index].0)).or_default().push(index);
    }
    let mut counted: HashMap<&Look, usize> = HashMap::new();
    let mut marks = Vec::new();
    for (index, op) in now.iter().enumerate().filter(|(_, op)| is_mark(op)) {
        let to_source = &here.at[index].0;
        let places = looked.get_key_value(&look(op, to_source));
        let before = places.map_or(0, |(seen, _)| {
            let count = counted.entry(seen).or_default();
            *count += 1;
            *count - 1
        });
        marks.push(Laid {
            index,
            was: places.and_then(|(_, places)| places.last().copied()),
            matched: places.is_some_and(|(_, places)| places.len() > before),
            reach: reach_on_source(op, to_source, ink(now_inks, index)),
        });
    }
    *work += marks.len() + saved.len();
    // What a redaction may hide: any mark but another redaction, which is asked about for itself.
    let covered: Vec<&Laid> = marks.iter().filter(|mark| solid(&now[mark.index]).is_none()).collect();
    let mut hides_text = false;
    for (index, before) in pairs {
        // One pixel more each way, for what a resize's filter and an edge's smoothing spread.
        let Some(area) = area_on_source(&now[index], &here.at[index].0, 1.0) else { return true };
        for mark in covered.iter().take_while(|mark| mark.index < index) {
            *work += 1;
            // As low in `saved` as a redaction must lie over: over the last of its looks, where it is one of them.
            let more = !mark.matched || mark.was.is_none_or(|was| was >= before);
            let text = !hides_text && matches!(now[mark.index], ImageEditOp::Text { .. });
            if (more || text) && mark.reach.as_ref().is_none_or(|reach| reach.meets(&area)) {
                if more {
                    return true;
                }
                hides_text = true;
            }
        }
    }
    hides_text && {
        let letters =
            |index: usize| letters_on_source(&saved[index], &there.at[index].0, ink(saved_inks, index));
        shows_less((saved, &there, &looked), (now, &here, &marks), letters, work)
    }
}

/// A mark of the list being saved: the last place in the saved one of the marks that look the same,
/// whether it is one of them (there were as many), and where it may draw, none when that can't be told.
struct Laid {
    index: usize,
    was: Option<usize>,
    matched: bool,
    reach: Option<Reach>,
}

/// Whether any text the saved version shows is no longer shown as it was. It shows one whose letters its
/// last crop left any of, unless one redaction lies over all of those. It is as it was where a mark looks
/// exactly so, no crop took more of it, the picture is no smaller, and nothing new touches it, over or
/// under it, nor was anything brought over it. (A redaction put over it has asked already.)
fn shows_less(
    (saved, there, looked): (&[ImageEditOp], &Way, &HashMap<Look, Vec<usize>>),
    (now, here, marks): (&[ImageEditOp], &Way, &[Laid]),
    letters: impl Fn(usize) -> Option<Reach>,
    work: &mut usize,
) -> bool {
    let (seen_then, seen_now) = (there.seen(), here.seen());
    let smaller = {
        let (was, is) = (there.pixel(), here.pixel());
        is.0 > was.0 * (1.0 + 1e-9) || is.1 > was.1 * (1.0 + 1e-9)
    };
    // The last place now of the marks that looked as the one last at `was` did.
    let still: HashMap<usize, usize> =
        marks.iter().filter_map(|mark| Some((mark.was?, mark.index))).collect();
    let known: Vec<(usize, Rect)> = saved
        .iter()
        .enumerate()
        .filter_map(|(over, op)| Some((over, area_on_source(op, &there.at[over].0, 0.0)?.area)))
        .collect();
    // Of texts that look the same the last lies over the others, and is the one seen.
    let texts = looked.values().filter_map(|places| places.last().copied());
    texts.filter(|&index| matches!(saved[index], ImageEditOp::Text { .. })).any(|index| {
        let letters = letters(index);
        let seen = letters.as_ref().map_or(seen_then, |letters| shared(letters.area, seen_then));
        if seen.0 >= seen.2 || seen.1 >= seen.3 {
            return false;
        }
        let changed = smaller
            || !holds(seen_now, seen)
            || still.get(&index).is_none_or(|&at| {
                marks.iter().any(|mark| {
                    *work += 1;
                    let new = mark.was.is_none();
                    let touches = if solid(&now[mark.index]).is_some() {
                        new && mark.index < at
                    } else {
                        new || (mark.index > at && mark.was.is_some_and(|was| was < index))
                    };
                    touches
                        && match (&mark.reach, &letters) {
                            (Some(mark), Some(letters)) => mark.meets(letters),
                            _ => true,
                        }
                })
            });
        changed
            && !known.iter().any(|&(over, area)| {
                *work += 1;
                over > index && holds(area, seen)
            })
    })
}

/// What two rectangles share; none of it where the left is past the right, or the top the bottom.
fn shared(a: Rect, b: Rect) -> Rect {
    (a.0.max(b.0), a.1.max(b.1), a.2.min(b.2), a.3.min(b.3))
}

/// Whether all of `inner` is in `outer`, but for what rounding leaves.
fn holds(outer: Rect, inner: Rect) -> bool {
    const NEAR: f64 = 1e-6;
    inner.0 >= outer.0 - NEAR
        && inner.1 >= outer.1 - NEAR
        && inner.2 <= outer.2 + NEAR
        && inner.3 <= outer.3 + NEAR
}

/// A list played: each operation's way from the image it acts on back to the source, and how many crops,
/// turns, flips and resizes come before it; and the finished picture's way back, and its size.
struct Way {
    at: Vec<(MarkMap, usize)>,
    end: (MarkMap, (u32, u32)),
}

impl Way {
    /// What of the source is in the finished picture.
    fn seen(&self) -> Rect {
        let (to_source, (width, height)) = self.end;
        Reach::of((0.0, 0.0, f64::from(width), f64::from(height)), &to_source).area
    }

    /// How much of the source a pixel of the finished picture is, across and down.
    fn pixel(&self) -> (f64, f64) {
        let map = self.end.0;
        (map.a.abs() + map.c.abs(), map.b.abs() + map.d.abs())
    }
}

fn laid(width: u32, height: u32, list: &[ImageEditOp]) -> Option<Way> {
    let mut size = (width, height);
    let mut to_source = MarkMap::NONE;
    let mut after = 0;
    let mut at = Vec::with_capacity(list.len());
    for op in list {
        at.push((to_source, after));
        let next = size_after(size.0, size.1, std::slice::from_ref(op))?;
        if is_geometry(op) {
            to_source = MarkMap::step(op, f64::from(size.0), f64::from(size.1)).back().then(&to_source);
            after += 1;
        }
        size = (next.width, next.height);
    }
    Some(Way { at, end: (to_source, size) })
}

/// A redaction's place: how many crops, turns, flips and resizes come before it, and its pixels then.
type Place4 = (usize, (u32, u32, u32, u32));

/// The last redaction of each place: what an earlier one there hides is under this one too.
fn last_redactions(list: &[ImageEditOp], way: &Way) -> HashMap<Place4, usize> {
    let places =
        list.iter().enumerate().filter_map(|(index, op)| Some(((way.at[index].1, solid(op)?), index)));
    places.collect()
}

fn solid(op: &ImageEditOp) -> Option<(u32, u32, u32, u32)> {
    match *op {
        ImageEditOp::Redact { left, top, width, height, .. } => Some((left, top, width, height)),
        _ => None,
    }
}

/// A redaction's pixels on the source, and `more` of them each way.
fn area_on_source(op: &ImageEditOp, to_source: &MarkMap, more: f64) -> Option<Reach> {
    let (left, top, width, height) = solid(op)?;
    let (left, top) = (f64::from(left), f64::from(top));
    let (right, bottom) = (left + f64::from(width), top + f64::from(height));
    Some(Reach::of((left - more, top - more, right + more, bottom + more), to_source))
}

/// A text's own letters on the source, no wider than they are; none when where they are can't be told.
fn letters_on_source(op: &ImageEditOp, to_source: &MarkMap, ink: Option<TextInk>) -> Option<Reach> {
    let ink = ink.filter(TextInk::is_known)?;
    let ImageEditOp::Text { x, y, .. } = *op else { return None };
    let (x, y) = (f64::from(x), f64::from(y));
    let own = (x + ink.left, y + ink.top, x + ink.right, y + ink.bottom);
    Some(Reach::of(own, &upright(op).then(to_source)))
}

type Look = (char, u32, Vec<i64>, String);

/// What a mark looks like on the source, to a millionth of a pixel: two marks with the same look draw the
/// same letters, strokes and colours in the same place, however each was turned, flipped or resized to
/// get there. Marks that draw the same may have different looks; those ask.
fn look(op: &ImageEditOp, to_source: &MarkMap) -> Look {
    let map = upright(op).then(to_source);
    let fixed = |values: Vec<f64>| values.into_iter().map(|value| round(value * 1e6) as i64).collect();
    let spot = |x: f64, y: f64| {
        let (x, y) = map.at(x, y);
        vec![x, y]
    };
    // A round stroke on the source: how wide, and stretched which way where a resize rounded one side.
    let stroke = |wide: u32| {
        let wide = f64::from(wide) * f64::from(wide);
        vec![
            (map.a * map.a + map.c * map.c) * wide,
            (map.a * map.b + map.c * map.d) * wide,
            (map.b * map.b + map.d * map.d) * wide,
        ]
    };
    match op {
        ImageEditOp::Arrow { x1, y1, x2, y2, colour, stroke: wide } => {
            let mut values = spot(f64::from(*x1), f64::from(*y1));
            values.extend(spot(f64::from(*x2), f64::from(*y2)));
            values.extend(stroke(*wide));
            ('a', *colour, fixed(values), String::new())
        }
        ImageEditOp::Highlight { points, colour, stroke: wide, .. } => {
            let mut values: Vec<f64> =
                points.iter().flat_map(|point| spot(f64::from(point.x), f64::from(point.y))).collect();
            values.extend(stroke(*wide));
            ('h', *colour, fixed(values), String::new())
        }
        ImageEditOp::Box { left, top, width, height, colour, stroke: wide, .. } => {
            // Its middle and its two half sides, whichever way round and whichever comes first.
            let half = |x: f64, y: f64| {
                let (x, y) = map.way(x, y);
                if x < -1e-9 || (x.abs() <= 1e-9 && y < 0.0) {
                    (-x, -y)
                } else {
                    (x, y)
                }
            };
            let (w, h) = (f64::from(*width) / 2.0, f64::from(*height) / 2.0);
            let mut sides = [half(w, 0.0), half(0.0, h)];
            sides.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1)));
            let mut values = spot(f64::from(*left) + w, f64::from(*top) + h);
            values.extend(sides.iter().flat_map(|&(x, y)| [x, y]));
            values.extend(stroke(*wide));
            ('b', *colour, fixed(values), String::new())
        }
        ImageEditOp::Text { x, y, text, colour, size, .. } => {
            let mut values = spot(f64::from(*x), f64::from(*y));
            values.extend([map.a, map.b, map.c, map.d].map(|value| value * f64::from(*size)));
            ('t', *colour, fixed(values), text.clone())
        }
        ImageEditOp::Redact { left, top, width, height, colour } => {
            let (left, top) = (f64::from(*left), f64::from(*top));
            let (right, bottom) = (left + f64::from(*width), top + f64::from(*height));
            let area = Reach::of((left, top, right, bottom), to_source).area;
            ('r', *colour, fixed(vec![area.0, area.1, area.2, area.3]), String::new())
        }
        _ => ('-', 0, Vec::new(), String::new()),
    }
}

/// A rectangle turned any way on the source, and the upright one round it.
struct Reach {
    corners: [(f64, f64); 4],
    area: Rect,
}

impl Reach {
    fn of((left, top, right, bottom): Rect, to_source: &MarkMap) -> Self {
        let corners =
            [(left, top), (right, top), (right, bottom), (left, bottom)].map(|(x, y)| to_source.at(x, y));
        let area = corners.iter().fold(
            (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY),
            |(left, top, right, bottom), &(x, y)| (left.min(x), top.min(y), right.max(x), bottom.max(y)),
        );
        Self { corners, area }
    }

    fn meets(&self, other: &Self) -> bool {
        let (a, b) = (self.area, other.area);
        if a.0 >= b.2 || b.0 >= a.2 || a.1 >= b.3 || b.1 >= a.3 {
            return false;
        }
        // Apart when some line parallel to a side of either has one on each side of it.
        !self.sides().iter().chain(&other.sides()).any(|&(nx, ny)| {
            let reach = |shape: &[(f64, f64); 4]| {
                shape.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(low, high), &(x, y)| {
                    let at = x * nx + y * ny;
                    (low.min(at), high.max(at))
                })
            };
            let (a, b) = (reach(&self.corners), reach(&other.corners));
            a.1 <= b.0 || b.1 <= a.0
        })
    }

    fn sides(&self) -> [(f64, f64); 2] {
        let [a, b, _, d] = self.corners;
        [(b.0 - a.0, b.1 - a.1), (d.0 - a.0, d.1 - a.1)]
    }
}

/// Everything a mark may draw, on the source; none when that can't be told.
fn reach_on_source(op: &ImageEditOp, to_source: &MarkMap, ink: Option<TextInk>) -> Option<Reach> {
    let own = match *op {
        // Its letters where the font has them, its em boxes, and half an em more each way.
        ImageEditOp::Text { x, y, ref text, size, .. } => {
            let ink = ink.filter(TextInk::is_known)?;
            let (x, y, over) = (f64::from(x), f64::from(y), f64::from(size) / 2.0);
            (
                x + ink.left.min(0.0) - over,
                y + ink.top.min(0.0) - over,
                x + ink.right.max(0.0) + over,
                y + ink.bottom.max(block_height(text, size)) + over,
            )
        }
        ref other => extent(other, 0.0),
    };
    Some(Reach::of(own, &upright(op).then(to_source)))
}

/// The way from the image `operations[from]` is drawn on to the one `operations[to]` acts on, forward or
/// back along the list, and that image's size.
fn place_on(
    width: u32,
    height: u32,
    operations: &[ImageEditOp],
    from: usize,
    to: usize,
) -> Option<(MarkMap, (u32, u32))> {
    let start = size_after(width, height, &operations[..from.min(to)])?;
    let mut size = (start.width, start.height);
    let mut map = MarkMap::NONE;
    for op in &operations[from.min(to)..from.max(to)] {
        map = map.then(&MarkMap::step(op, f64::from(size.0), f64::from(size.1)));
        let after = size_after(size.0, size.1, std::slice::from_ref(op))?;
        size = (after.width, after.height);
    }
    Some(if from <= to { (map, size) } else { (map.back(), (start.width, start.height)) })
}

/// An angle and a mirroring as they are after `map`: a quarter turn adds to the angle, a flip turns it
/// the other way and mirrors what has a left and a right.
fn angle_after(map: &MarkMap, angle: u32, mirrored: bool) -> (u32, bool) {
    let side = if map.mirrors() { -1.0 } else { 1.0 };
    let quarters = (map.b * side).atan2(map.a * side) / std::f64::consts::FRAC_PI_2;
    (whole_turn(round(quarters) * 900.0 + side * f64::from(angle)), mirrored != map.mirrors())
}

/// `op` on another image, `map` away and `size` large, so that it looks there as it did: its points and
/// sizes to whole pixels, a box's sides with a quarter turn, a text turned and mirrored with it. None
/// where it would be past what an operation holds.
fn carried(op: &ImageEditOp, map: &MarkMap, size: (u32, u32)) -> Option<ImageEditOp> {
    let scaled = |value: u32| round(f64::from(value) * map.scale()).max(1.0) as u32;
    let spot = |x: i32, y: i32| {
        let (x, y) = map.at(f64::from(x), f64::from(y));
        (pixel(x), pixel(y))
    };
    // A box and a highlight are the same turned half round, so a flip of either is its angle the other way.
    let side = |angle: u32| if map.mirrors() { whole_turn(-f64::from(angle)) } else { angle };
    let made = match op {
        ImageEditOp::Arrow { x1, y1, x2, y2, colour, stroke } => {
            let ((x1, y1), (x2, y2)) = (spot(*x1, *y1), spot(*x2, *y2));
            ImageEditOp::Arrow { x1, y1, x2, y2, colour: *colour, stroke: scaled(*stroke) }
        }
        ImageEditOp::Highlight { points, colour, stroke, angle } => ImageEditOp::Highlight {
            points: points
                .iter()
                .map(|point| {
                    let (x, y) = spot(point.x, point.y);
                    EditPoint { x, y }
                })
                .collect(),
            colour: *colour,
            stroke: scaled(*stroke),
            angle: side(*angle),
        },
        ImageEditOp::Box { colour, stroke, angle, .. } => {
            let (left, top, right, bottom) = rectangle(op, 0.0)?;
            let ((ax, ay), (bx, by)) = (map.at(left, top), map.at(right, bottom));
            let (left, top) = (round(ax.min(bx)), round(ay.min(by)));
            ImageEditOp::Box {
                left: left as i32,
                top: top as i32,
                width: (round(ax.max(bx)) - left).max(1.0) as u32,
                height: (round(ay.max(by)) - top).max(1.0) as u32,
                colour: *colour,
                stroke: scaled(*stroke),
                angle: side(*angle),
            }
        }
        ImageEditOp::Text { x, y, text, colour, size, angle, mirrored } => {
            let ((x, y), (angle, mirrored)) = (spot(*x, *y), angle_after(map, *angle, *mirrored));
            ImageEditOp::Text {
                x,
                y,
                text: text.clone(),
                colour: *colour,
                size: scaled(*size),
                angle,
                mirrored,
            }
        }
        ImageEditOp::Redact { colour, .. } => {
            let (left, top, right, bottom) = rectangle(op, 0.0)?;
            let ((ax, ay), (bx, by)) = (map.at(left, top), map.at(right, bottom));
            let (left, right) = covering(ax.min(bx), ax.max(bx), f64::from(size.0));
            let (top, bottom) = covering(ay.min(by), ay.max(by), f64::from(size.1));
            ImageEditOp::Redact {
                left: left as u32,
                top: top as u32,
                width: (right - left) as u32,
                height: (bottom - top) as u32,
                colour: *colour,
            }
        }
        _ => return None,
    };
    size_after(size.0, size.1, std::slice::from_ref(&made)).map(|_| made)
}

/// The list with `operations[index]` past its neighbour above or below, or past all of them, looking the
/// same where nothing is over or under it: it goes to the other side of any crop, turn, flip or resize
/// in between as that leaves it. None at the end already, for a redaction (which stays where it is in
/// the list, before any later resize could blend what it hides into its edge; a mark goes over or under
/// it), and where it would be too large on the other side of a resize.
///
/// ```
/// use hushos_core::{image_mark_reordered, ImageEditOp, MarkOrder};
/// let arrow = ImageEditOp::Arrow { x1: 4, y1: 4, x2: 20, y2: 4, colour: 0, stroke: 2 };
/// let redaction = ImageEditOp::Redact { left: 0, top: 0, width: 8, height: 8, colour: 0 };
/// let list = vec![arrow.clone(), redaction.clone()];
/// let above = image_mark_reordered(96, 64, list.clone(), 0, MarkOrder::Forward).unwrap();
/// assert_eq!((above.operations, above.index), (vec![redaction, arrow], 1));
/// assert!(image_mark_reordered(96, 64, list.clone(), 0, MarkOrder::Back).is_none());
/// assert!(image_mark_reordered(96, 64, list, 1, MarkOrder::Backward).is_none());
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_mark_reordered(
    width: u32,
    height: u32,
    operations: Vec<ImageEditOp>,
    index: u32,
    order: MarkOrder,
) -> Option<MarkReordered> {
    let index = index as usize;
    let op = operations.get(index)?;
    if !is_mark(op) || matches!(op, ImageEditOp::Redact { .. }) {
        return None;
    }
    let mut above = (index + 1..operations.len()).filter(|&at| is_mark(&operations[at]));
    let mut below = (0..index).filter(|&at| is_mark(&operations[at]));
    let to = match order {
        MarkOrder::Forward => above.next(),
        MarkOrder::Front => above.next_back(),
        MarkOrder::Backward => below.next_back(),
        MarkOrder::Back => below.next(),
    }?;
    let (map, size) = place_on(width, height, &operations, index, to)?;
    let there = carried(op, &map, size)?;
    let mut operations = operations;
    operations.remove(index);
    operations.insert(to, there);
    Some(MarkReordered { operations, index: to as u32 })
}

#[cfg(test)]
mod tests;
