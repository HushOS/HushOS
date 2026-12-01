//! The image editor's rules (docs/editing-design.md, section 2, "Images"; editing milestone 3):
//! the operations an edit records, the size they leave, and what a save is called. The phones draw
//! and encode with their own image stacks (Core Image and ImageIO on iOS, Bitmap and Canvas on
//! Android); what must agree with the web is here, held with the web's twin
//! (apps/web/src/lib/images/edit-ops.ts) to e2e/fixtures/images/edit/edit.json, which make.py works
//! out on its own with Pillow.
//!
//! An operation acts on the image as the operations before it left it: its coordinates are pixels
//! of that image, upright (the source's EXIF orientation applied first). Crops and redactions must
//! lie inside it; annotations may run past an edge and are clipped where they are drawn.

/// The most operations one edit may record, and the most an annotation may carry.
pub const IMAGE_EDIT_MAX_OPERATIONS: u32 = 1_000;
pub const IMAGE_EDIT_MAX_POINTS: u32 = 10_000;
pub const IMAGE_EDIT_MAX_TEXT: u32 = 500;
/// A stroke's width and a text's size, in pixels of the image they are drawn on.
pub const IMAGE_EDIT_MAX_STROKE: u32 = 2_048;
pub const IMAGE_EDIT_MAX_TEXT_SIZE: u32 = 4_096;
/// A highlighter's opacity over what is under it, in percent (one stroke never doubles over itself).
pub const IMAGE_EDIT_HIGHLIGHT_PERCENT: u32 = 40;

/// The annotation colours, and the two a redaction may be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum EditColour {
    Red,
    Yellow,
    Blue,
    Black,
    White,
}

/// The colour's sRGB value, as every client draws it.
///
/// ```
/// use hushos_core::{image_edit_rgb, EditColour};
/// assert_eq!(image_edit_rgb(EditColour::Red), vec![229, 57, 53]);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_edit_rgb(colour: EditColour) -> Vec<u8> {
    match colour {
        EditColour::Red => vec![229, 57, 53],
        EditColour::Yellow => vec![255, 214, 10],
        EditColour::Blue => vec![0, 113, 227],
        EditColour::Black => vec![0, 0, 0],
        EditColour::White => vec![255, 255, 255],
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct EditPoint {
    pub x: i32,
    pub y: i32,
}

/// One recorded operation, on the image as the ones before it left it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum ImageEditOp {
    Crop {
        left: u32,
        top: u32,
        width: u32,
        height: u32,
    },
    /// Clockwise quarter turns, 1 to 3.
    Rotate {
        turns: u32,
    },
    /// Left for right (`horizontal`) or top for bottom.
    Flip {
        horizontal: bool,
    },
    /// To exactly this size, never larger on either side.
    Resize {
        width: u32,
        height: u32,
    },
    /// A solid box, black or white, over everything under it: nothing of it survives.
    Redact {
        left: u32,
        top: u32,
        width: u32,
        height: u32,
        colour: EditColour,
    },
    /// A line from (x1, y1) to (x2, y2) with an open head at (x2, y2): two wings of the same stroke,
    /// each max(12, 4 x stroke) long at 28 degrees from the shaft.
    Arrow {
        x1: i32,
        y1: i32,
        x2: i32,
        y2: i32,
        colour: EditColour,
        stroke: u32,
    },
    /// A rectangle's outline, its stroke centred on the rectangle's edges.
    Box {
        left: i32,
        top: i32,
        width: u32,
        height: u32,
        colour: EditColour,
        stroke: u32,
    },
    /// A line through the points, round caps and joins, at IMAGE_EDIT_HIGHLIGHT_PERCENT over the image.
    Highlight {
        points: Vec<EditPoint>,
        colour: EditColour,
        stroke: u32,
    },
    /// Text whose em box's top-left is (x, y), `size` pixels tall, in the system's bold sans-serif.
    Text {
        x: i32,
        y: i32,
        text: String,
        colour: EditColour,
        size: u32,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ImageEditSize {
    pub width: u32,
    pub height: u32,
}

fn inside(left: u32, top: u32, width: u32, height: u32, image: (u32, u32)) -> bool {
    width >= 1
        && height >= 1
        && u64::from(left) + u64::from(width) <= u64::from(image.0)
        && u64::from(top) + u64::from(height) <= u64::from(image.1)
}

fn stroke_fits(stroke: u32) -> bool {
    (1..=IMAGE_EDIT_MAX_STROKE).contains(&stroke)
}

/// The size `operations` leave an upright `width` by `height` image at, or none when the list is
/// refused: a crop or a redaction not inside the image as it is then, an empty one, a resize that
/// would enlarge either side, a turn that isn't one to three quarters, an annotation with no
/// stroke, no text or no points, or past the bounds above. A client saves nothing it refuses.
///
/// ```
/// use hushos_core::{image_edit_size, ImageEditOp};
/// let turned = image_edit_size(96, 64, vec![ImageEditOp::Rotate { turns: 1 }]).unwrap();
/// assert_eq!((turned.width, turned.height), (64, 96));
/// let outside = ImageEditOp::Crop { left: 1, top: 0, width: 96, height: 64 };
/// assert!(image_edit_size(96, 64, vec![outside]).is_none());
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_edit_size(width: u32, height: u32, operations: Vec<ImageEditOp>) -> Option<ImageEditSize> {
    if width == 0 || height == 0 || operations.len() > IMAGE_EDIT_MAX_OPERATIONS as usize {
        return None;
    }
    let mut size = (width, height);
    for operation in &operations {
        match *operation {
            ImageEditOp::Crop { left, top, width, height } => {
                if !inside(left, top, width, height, size) {
                    return None;
                }
                size = (width, height);
            }
            ImageEditOp::Rotate { turns } => {
                if !(1..=3).contains(&turns) {
                    return None;
                }
                if turns % 2 == 1 {
                    size = (size.1, size.0);
                }
            }
            ImageEditOp::Flip { .. } => {}
            ImageEditOp::Resize { width, height } => {
                if !(1..=size.0).contains(&width) || !(1..=size.1).contains(&height) {
                    return None;
                }
                size = (width, height);
            }
            ImageEditOp::Redact { left, top, width, height, .. } => {
                if !inside(left, top, width, height, size) {
                    return None;
                }
            }
            ImageEditOp::Arrow { stroke, .. } => {
                if !stroke_fits(stroke) {
                    return None;
                }
            }
            ImageEditOp::Box { width, height, stroke, .. } => {
                if !stroke_fits(stroke) || width == 0 || height == 0 {
                    return None;
                }
            }
            ImageEditOp::Highlight { ref points, stroke, .. } => {
                if !stroke_fits(stroke) || points.is_empty() || points.len() > IMAGE_EDIT_MAX_POINTS as usize
                {
                    return None;
                }
            }
            ImageEditOp::Text { ref text, size: text_size, .. } => {
                let characters = text.chars().count();
                if characters == 0
                    || characters > IMAGE_EDIT_MAX_TEXT as usize
                    || !(1..=IMAGE_EDIT_MAX_TEXT_SIZE).contains(&text_size)
                {
                    return None;
                }
            }
        }
    }
    Some(ImageEditSize { width: size.0, height: size.1 })
}

/// Whether the edit holds a redaction: it then saves beside its source by default, never as a new
/// version that leaves the unredacted one in its history.
///
/// ```
/// use hushos_core::{image_edit_redacts, ImageEditOp, EditColour};
/// let box_ = ImageEditOp::Redact { left: 0, top: 0, width: 4, height: 4, colour: EditColour::Black };
/// assert!(image_edit_redacts(vec![ImageEditOp::Rotate { turns: 1 }, box_]));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_edit_redacts(operations: Vec<ImageEditOp>) -> bool {
    operations.iter().any(|operation| matches!(operation, ImageEditOp::Redact { .. }))
}

/// Why an edited image is saved beside its source rather than as a new version of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum EditedMark {
    /// Nothing: a HEIC's JPEG, or a copy saved by choice.
    None,
    /// It holds a redaction: "<name> (redacted)".
    Redacted,
    /// Its location was removed from a shared image: "<name> (no location)".
    NoLocation,
}

/// What a save of an edited image is called when it is a new file beside its source: a HEIC (or
/// HEIF) always becomes a JPEG, "IMG_0001.jpg"; a redacted image is "<name> (redacted).<ext>" and a
/// shared one saved without its location "<name> (no location).<ext>" (a HEIC's, ".jpg"). None for
/// anything else: a new version of the same file. The save path takes the next free name in the
/// folder.
///
/// ```
/// use hushos_core::{image_edited_name, EditedMark};
/// assert_eq!(image_edited_name("IMG_0001.HEIC".into(), true, EditedMark::Redacted).as_deref(), Some("IMG_0001 (redacted).jpg"));
/// assert_eq!(image_edited_name("photo.png".into(), false, EditedMark::NoLocation).as_deref(), Some("photo (no location).png"));
/// assert_eq!(image_edited_name("photo.png".into(), false, EditedMark::None), None);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_edited_name(source: String, heic: bool, mark: EditedMark) -> Option<String> {
    if !heic && mark == EditedMark::None {
        return None;
    }
    let (base, extension) = match source.rfind('.') {
        Some(dot) if dot > 0 => (&source[..dot], Some(&source[dot + 1..])),
        _ => (source.as_str(), None),
    };
    // Trimmed of whitespace as JavaScript's trim() does (Unicode's White_Space, not only ASCII).
    let base = base.trim();
    let base = if base.is_empty() { "Image" } else { base };
    let extension = if heic { Some("jpg") } else { extension };
    let marked = match mark {
        EditedMark::None => "",
        EditedMark::Redacted => " (redacted)",
        EditedMark::NoLocation => " (no location)",
    };
    Some(match extension {
        Some(extension) => format!("{base}{marked}.{extension}"),
        None => format!("{base}{marked}"),
    })
}

/// Whether the image carries a location: its EXIF (JPEG, PNG, WebP or HEIF, as `image_exif` reads
/// it) points at a GPS directory with at least one entry. A save of an edited image drops it; when
/// the file is shared, that save offers the redaction's choices, since the earlier version keeps it.
///
/// ```
/// assert!(!hushos_core::image_has_location(b"not an image".to_vec()));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_has_location(bytes: Vec<u8>) -> bool {
    crate::tools::image_convert::image_exif(bytes).is_some_and(|tiff| tiff_has_gps(&tiff))
}

/// IFD0's GPS pointer (0x8825), and a directory there with at least one entry inside the block.
pub(crate) fn tiff_has_gps(tiff: &[u8]) -> bool {
    let little = tiff.starts_with(b"II");
    let u16_at = |at: usize| -> Option<u16> {
        let b: [u8; 2] = tiff.get(at..at.checked_add(2)?)?.try_into().ok()?;
        Some(if little { u16::from_le_bytes(b) } else { u16::from_be_bytes(b) })
    };
    let u32_at = |at: usize| -> Option<u32> {
        let b: [u8; 4] = tiff.get(at..at.checked_add(4)?)?.try_into().ok()?;
        Some(if little { u32::from_le_bytes(b) } else { u32::from_be_bytes(b) })
    };
    let Some(ifd0) = u32_at(4).map(|at| at as usize) else { return false };
    let count = u16_at(ifd0).map_or(0, usize::from).min(512);
    (0..count)
        .map(|entry| ifd0 + 2 + entry * 12)
        .find(|&at| u16_at(at) == Some(0x8825))
        .and_then(|at| u32_at(at + 8))
        .and_then(|gps| u16_at(gps as usize))
        .is_some_and(|entries| entries > 0)
}

#[cfg(test)]
mod tests;
