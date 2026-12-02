//! Photo details in Info (docs/editing-design.md, "As built: photo details in Info"): when, where and
//! with what a JPEG, PNG, WebP or HEIF was taken, for the phones. The web's twin is
//! apps/web/src/lib/images/photo-info.ts, held to the same values by
//! e2e/fixtures/images/info/info.json and fuzzed against it (apps/web/src/lib/images/differential.ts
//! --target details).
//!
//! Read by range, never the whole of a large photo: the container is walked by its own lengths and
//! only its metadata kept, as a small stand-in of the file (`Skim`) that the readers an edit uses
//! take as they take the file: `exif_block` and image_details.rs's `read` for EXIF, image_edit.rs's
//! for a place anywhere else. Nothing here parses EXIF itself.

use std::sync::Arc;

use crate::primitives::error::CoreResult;
use crate::tools::archive::LocalSource;
use crate::tools::image_convert::{
    exif_block, heif_boxes, heif_metadata, is_tiff, png_chunks, read_be, HeifBox,
};
use crate::tools::image_details::{read, Details, Tags, Value, COPYRIGHT, LATITUDE, LONGITUDE};
use crate::tools::image_edit::{location_beside_exif, tiff_has_gps};
use crate::tools::tools::{RunControl, VersionReader};

/// What one read asks for at least: a camera's metadata is inside the first.
const WINDOW: u64 = 256 * 1024;
/// The largest single piece of metadata read, and the most of them all together.
const ITEM_MAX: u64 = 1024 * 1024;
const SKIM_MAX: usize = 8 * 1024 * 1024;
/// The most read of one file, whatever it claims: past it there may be more that isn't read.
const READ_MAX: u64 = 32 * 1024 * 1024;
/// The most segments, chunks or boxes walked.
const STEPS_MAX: usize = 4096;
/// The largest HEIF `meta` box read, and the furthest into a HEIF its metadata may lie.
const META_MAX: u64 = 4 * 1024 * 1024;
const REACH_MAX: u64 = 64 * 1024 * 1024;

/// Where a photo says it was taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoPlace {
    /// It names none.
    None,
    /// In millionths of a degree, north and east positive, within the earth.
    At { latitude_e6: i32, longitude_e6: i32 },
    /// It may name one, where HushOS doesn't read it: XMP, IPTC, a PNG's packed text, a GPS directory
    /// that isn't as EXIF has it, or metadata past what is read.
    Unread,
}

/// What a photo says of itself, each only when it does. Texts are one line, without control or
/// direction characters.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoInfo {
    /// "2026-11-30T16:20:05": the photo's own local time, whatever zone it is read in.
    pub taken: Option<String>,
    /// That time's offset, "+01:00", when the photo recorded one.
    pub taken_offset: Option<String>,
    pub camera: Option<String>,
    pub lens: Option<String>,
    /// "1/250 s · f/1.8 · ISO 64 · 6.8 mm", those it has.
    pub exposure: Option<String>,
    /// Upright, as it is shown.
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub software: Option<String>,
    pub author: Option<String>,
    pub copyright: Option<String>,
    pub caption: Option<String>,
    pub place: PhotoPlace,
}

/// A photo's details, read through `reader` by range. Fails as a read fails (offline, the run ended);
/// a file that isn't a photo, or whose metadata can't be read, has none.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_info(reader: Arc<VersionReader>) -> CoreResult<PhotoInfo> {
    let skim = skim(&|offset, length| reader.read_at(offset, length), reader.size())?;
    Ok(described(&skim))
}

/// The same of a copy this phone keeps, under `control`: no key and no network.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_info_local(source: Arc<dyn LocalSource>, control: Arc<RunControl>) -> CoreResult<PhotoInfo> {
    let read = |offset, length| {
        control.check()?;
        source.read_at(offset, length).map_err(|error| crate::primitives::error::input(error.to_string()))
    };
    Ok(described(&skim(&read, source.size())?))
}

/// A place's coordinates as text, latitude first: "51.507361, -0.127500".
///
/// ```
/// assert_eq!(hushos_core::photo_coordinates(51_507_361, -127_500), "51.507361, -0.127500");
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_coordinates(latitude_e6: i32, longitude_e6: i32) -> String {
    format!("{}, {}", degrees(latitude_e6), degrees(longitude_e6))
}

/// The address a maps app opens at a place: `geo:` as Android's intents take it, with a pin. None
/// outside the earth.
///
/// ```
/// let address = hushos_core::photo_map_address(51_507_361, -127_500).unwrap();
/// assert_eq!(address, "geo:51.507361,-0.127500?q=51.507361,-0.127500");
/// assert_eq!(hushos_core::photo_map_address(90_000_001, 0), None);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_map_address(latitude_e6: i32, longitude_e6: i32) -> Option<String> {
    let inside = latitude_e6.unsigned_abs() <= 90_000_000 && longitude_e6.unsigned_abs() <= 180_000_000;
    let at = format!("{},{}", degrees(latitude_e6), degrees(longitude_e6));
    inside.then(|| format!("geo:{at}?q={at}"))
}

fn degrees(e6: i32) -> String {
    let all = e6.unsigned_abs();
    format!("{}{}.{:06}", if e6 < 0 { "-" } else { "" }, all / 1_000_000, all % 1_000_000)
}

// ---------------------------------------------------------------------------
// Reading by range
// ---------------------------------------------------------------------------

type Read<'a> = &'a dyn Fn(u64, u64) -> CoreResult<Vec<u8>>;

/// The file a window at a time: what is asked for, and what is likely asked for next with it.
struct Window<'a> {
    read: Read<'a>,
    size: u64,
    start: u64,
    bytes: Vec<u8>,
    /// How much was read, all together.
    spent: u64,
}

impl Window<'_> {
    /// `length` bytes at `at`; none when the file ends before them, or too much was read already.
    fn get(&mut self, at: u64, length: u64) -> CoreResult<Option<&[u8]>> {
        let Some(end) = at.checked_add(length).filter(|&end| end <= self.size) else { return Ok(None) };
        if at < self.start || end > self.start + self.bytes.len() as u64 {
            let wanted = length.max(WINDOW).min(self.size - at);
            if self.spent + wanted > READ_MAX {
                self.spent = u64::MAX - READ_MAX;
                return Ok(None);
            }
            self.spent += wanted;
            self.bytes = (self.read)(at, wanted)?;
            self.start = at;
        }
        let from = (at - self.start) as usize;
        Ok(self.bytes.get(from..from + length as usize))
    }
}

/// A photo's metadata as a small file of its kind, without its pixels.
struct Skim {
    file: Vec<u8>,
    /// There is metadata that could name a place and wasn't read: too large, or not found again.
    lost: bool,
}

impl Skim {
    /// A piece kept, unless there is too much already.
    fn keep(&mut self, piece: &[u8]) {
        if self.file.len() + piece.len() > SKIM_MAX {
            self.lost = true;
        } else {
            self.file.extend_from_slice(piece);
        }
    }
}

fn skim(read: Read, size: u64) -> CoreResult<Skim> {
    let mut window = Window { read, size, start: 0, bytes: Vec::new(), spent: 0 };
    let head = window.get(0, size.min(16))?.unwrap_or_default().to_vec();
    let mut out = if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
        skim_jpeg(&mut window)
    } else if head.starts_with(b"\x89PNG\r\n\x1a\n") {
        skim_png(&mut window)
    } else if head.len() >= 12 && head.starts_with(b"RIFF") && &head[8..12] == b"WEBP" {
        skim_webp(&mut window)
    } else if head.len() >= 8 && &head[4..8] == b"ftyp" {
        skim_heif(&mut window)
    } else {
        Ok(Skim { file: Vec::new(), lost: false })
    }?;
    out.lost |= window.spent > READ_MAX;
    Ok(out)
}

/// The frame header, and every APP1 and APP13 before the scan.
fn skim_jpeg(window: &mut Window) -> CoreResult<Skim> {
    let mut out = Skim { file: vec![0xFF, 0xD8], lost: false };
    let mut at = 2;
    for _ in 0..STEPS_MAX {
        let Some(&[lead, marker, high, low]) = window.get(at, 4)? else { return Ok(out) };
        if lead != 0xFF {
            return Ok(out);
        }
        if marker == 0xFF {
            at += 1;
            continue;
        }
        let length = u64::from(u16::from_be_bytes([high, low]));
        if matches!(marker, 0xDA | 0xD9) || length < 2 {
            return Ok(out);
        }
        if matches!(marker, 0xE1 | 0xED) || is_frame(marker) {
            let Some(segment) = window.get(at, 2 + length)? else { return Ok(out) };
            out.keep(segment);
        }
        at += 2 + length;
    }
    out.lost = true;
    Ok(out)
}

fn is_frame(marker: u8) -> bool {
    matches!(marker, 0xC0..=0xCF) && !matches!(marker, 0xC4 | 0xC8 | 0xCC)
}

/// A PNG's chunks that say anything, before its image data and after it. Image data in one large chunk
/// is stepped over; in many (an encoder's few KiB each) the file's last part is read, which holds the
/// last of them, and the chunks found in it again.
fn skim_png(window: &mut Window) -> CoreResult<Skim> {
    let mut out = Skim { file: b"\x89PNG\r\n\x1a\n".to_vec(), lost: false };
    let mut at = 8;
    for _ in 0..STEPS_MAX {
        let Some(head) = window.get(at, 8)? else { return Ok(out) };
        let length = u64::from(u32::from_be_bytes([head[0], head[1], head[2], head[3]]));
        let kind = [head[4], head[5], head[6], head[7]];
        if &kind == b"IEND" {
            return Ok(out);
        }
        if &kind == b"IDAT" && length < ITEM_MAX {
            let from = at.max(window.size.saturating_sub(length + WINDOW));
            let tail = window.get(from, window.size - from)?.unwrap_or_default().to_vec();
            return Ok(png_tail(out, &tail, from == at));
        }
        if png_says(&kind) {
            if length > ITEM_MAX {
                out.lost = true;
            } else {
                let Some(chunk) = window.get(at, 12 + length)? else { return Ok(out) };
                out.keep(chunk);
            }
        }
        at += 12 + length;
    }
    out.lost = true;
    Ok(out)
}

fn png_says(kind: &[u8; 4]) -> bool {
    matches!(kind, b"IHDR" | b"eXIf" | b"tEXt" | b"zTXt" | b"iTXt")
}

/// The chunks of a PNG's last part: from its start when a chunk is known to `begin` there, or the first
/// "IDAT" in it whose chunks lead to the file's end.
fn png_tail(mut out: Skim, tail: &[u8], begins: bool) -> Skim {
    let chunk = |at: usize| -> Option<(&[u8], usize)> {
        let length = u32::from_be_bytes(tail.get(at..at + 4)?.try_into().ok()?) as usize;
        let end = at.checked_add(12)?.checked_add(length).filter(|&end| end <= tail.len())?;
        Some((&tail[at + 4..at + 8], end))
    };
    let leads = |start: usize| {
        let mut at = start;
        while let Some((kind, end)) = chunk(at) {
            if kind == b"IEND" {
                return true;
            }
            at = end;
        }
        false
    };
    let starts = tail.windows(4).enumerate().filter(|(at, kind)| *at >= 4 && *kind == b"IDAT");
    let mut starts = starts.map(|(at, _)| at - 4).take(64);
    let found = if begins { Some(0) } else { starts.find(|&start| leads(start)) };
    let Some(mut at) = found else {
        // More after the image data than was read.
        out.lost = true;
        return out;
    };
    while let Some((kind, end)) = chunk(at).filter(|(kind, _)| *kind != b"IEND") {
        if kind != b"IHDR" && png_says(kind.try_into().unwrap_or(b"    ")) {
            out.keep(&tail[at..end]);
        }
        at = end;
    }
    out
}

/// A WebP's `EXIF` and `XMP ` chunks, and the start of its first one, which holds its size.
fn skim_webp(window: &mut Window) -> CoreResult<Skim> {
    let mut out = Skim { file: b"RIFF\0\0\0\0WEBP".to_vec(), lost: false };
    let mut at = 12;
    for step in 0..STEPS_MAX {
        let Some(head) = window.get(at, 8)? else { return Ok(out) };
        let length = u64::from(u32::from_le_bytes([head[4], head[5], head[6], head[7]]));
        let kind = [head[0], head[1], head[2], head[3]];
        let says = matches!(&kind, b"EXIF" | b"XMP ");
        // Never the first chunk's pixels: its first ten bytes hold the size.
        let wanted = if says { length } else { length.min(10) };
        if says && length > ITEM_MAX {
            out.lost = true;
        } else if says || step == 0 {
            let Some(body) = window.get(at + 8, wanted)? else { return Ok(out) };
            let mut chunk = [kind.as_slice(), &(wanted as u32).to_le_bytes(), body].concat();
            chunk.resize(chunk.len() + (chunk.len() & 1), 0);
            out.keep(&chunk);
        }
        at += 8 + length + (length & 1);
    }
    out.lost = true;
    Ok(out)
}

/// A HEIF with only its `meta` box and the items in it that say anything, each where it is in the
/// file, as `iloc` names them.
fn skim_heif(window: &mut Window) -> CoreResult<Skim> {
    let mut out = Skim { file: Vec::new(), lost: false };
    let mut at = 0u64;
    let place = |file: &mut Vec<u8>, at: u64, bytes: &[u8]| {
        let end = at as usize + bytes.len();
        if file.len() < end {
            file.resize(end, 0);
        }
        file[at as usize..end].copy_from_slice(bytes);
    };
    for _ in 0..1024 {
        let header = 16.min(window.size.saturating_sub(at));
        if header < 8 || at > REACH_MAX {
            out.lost = at > REACH_MAX;
            return Ok(out);
        }
        let Some(head) = window.get(at, header)?.map(<[u8]>::to_vec) else { return Ok(out) };
        let short = u64::from(u32::from_be_bytes([head[0], head[1], head[2], head[3]]));
        let length = match short {
            0 => window.size - at,
            1 => read_be(&head, 8, 8, head.len()).unwrap_or(0),
            short => short,
        };
        if length < if short == 1 { 16 } else { 8 } || length > window.size - at {
            return Ok(out);
        }
        if &head[4..8] != b"meta" {
            place(&mut out.file, at, &head[..head.len().min(length as usize)]);
            at += length;
            continue;
        }
        if length > META_MAX {
            out.lost = true;
            return Ok(out);
        }
        let Some(meta) = window.get(at, length)?.map(<[u8]>::to_vec) else { return Ok(out) };
        place(&mut out.file, at, &meta);
        // A box's length of 0 runs to the file's end: the walk below must see it end here.
        if short == 0 {
            out.lost = true;
            return Ok(out);
        }
        let Some(found) = heif_metadata(&out.file, window.size) else { return Ok(out) };
        out.lost = found.lost;
        let mut total = 0;
        for &(start, end) in found.exif.iter().chain(&found.mime).flatten() {
            total += end - start;
            if end > REACH_MAX || total > META_MAX {
                out.lost = true;
                continue;
            }
            if let Some(bytes) = window.get(start, end - start)?.map(<[u8]>::to_vec) {
                place(&mut out.file, start, &bytes);
            }
        }
        return Ok(out);
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// What it says
// ---------------------------------------------------------------------------

#[cfg(any(test, feature = "fuzzing"))]
pub(crate) fn info_of(bytes: &[u8]) -> PhotoInfo {
    let read = |offset: u64, length: u64| Ok(bytes[offset as usize..(offset + length) as usize].to_vec());
    described(&skim(&read, bytes.len() as u64).expect("memory never fails"))
}

fn described(skim: &Skim) -> PhotoInfo {
    let block = exif_block(&skim.file).filter(|block| is_tiff(block));
    let details = block.as_deref().and_then(read);
    let heif = skim.file.get(4..8) == Some(b"ftyp");
    let orientation = details.as_ref().map_or(1, |details| details.orientation);
    let size = stored_size(&skim.file).map(|(width, height, turned)| {
        // A HEIF's own rotation is what is shown, whatever its EXIF says.
        let sideways = if heif { turned } else { orientation >= 5 };
        if sideways {
            (height, width)
        } else {
            (width, height)
        }
    });
    let none = Details {
        image: Vec::new(),
        camera: Vec::new(),
        place: Vec::new(),
        orientation: 1,
        // A block that can't be read, and points at a place.
        place_unread: block.as_deref().is_some_and(|tiff| details.is_none() && tiff_has_gps(tiff)),
    };
    let details = details.unwrap_or(none);
    let image = |tag| text(&details.image, tag);
    let taken = [(0x9003, 0x9011), (0x9004, 0x9012)].into_iter().find_map(|(date, offset)| {
        Some((local_time(words(&details.camera, date)?)?, words(&details.camera, offset).and_then(zone)))
    });
    let place = match coordinates(&details.place) {
        Some((latitude_e6, longitude_e6)) => PhotoPlace::At { latitude_e6, longitude_e6 },
        None if details.place_unread
            || skim.lost
            || number(&details.place, LATITUDE).is_some()
            || number(&details.place, LONGITUDE).is_some()
            || location_beside_exif(&skim.file) =>
        {
            PhotoPlace::Unread
        }
        None => PhotoPlace::None,
    };
    let (taken, taken_offset) = taken.map_or((None, None), |(taken, offset)| (Some(taken), offset));
    PhotoInfo {
        taken,
        taken_offset,
        camera: camera(image(0x010F), image(0x0110)),
        lens: text(&details.camera, 0xA434),
        exposure: exposure(&details.camera),
        width: size.map(|size| size.0),
        height: size.map(|size| size.1),
        software: image(0x0131),
        author: image(0x013B),
        copyright: copyright(&details.image),
        caption: image(0x010E),
        place,
    }
}

fn number(tags: &Tags, tag: u16) -> Option<&Value> {
    tags.iter().find(|(found, _)| *found == tag).map(|(_, value)| value)
}

fn words(tags: &Tags, tag: u16) -> Option<&[u8]> {
    match number(tags, tag) {
        Some(Value::Text(text) | Value::Utf8(text)) => Some(text),
        _ => None,
    }
}

fn text(tags: &Tags, tag: u16) -> Option<String> {
    shown(words(tags, tag)?)
}

/// A text as it is shown: UTF-8, or Latin-1 where it isn't; on one line; without control, invisible
/// or direction characters, which could make it read as something else or turn what follows it. (Not
/// the zero-width joiner and non-joiner, which Persian, Hindi and emoji are written with.)
fn shown(bytes: &[u8]) -> Option<String> {
    let decoded = match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => bytes.iter().map(|&byte| char::from(byte)).collect(),
    };
    let mut out = String::new();
    for character in decoded.chars() {
        match character {
            '\u{9}'..='\u{D}'
            | ' '
            | '\u{85}'
            | '\u{A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}' => {
                if !out.is_empty() && !out.ends_with(' ') {
                    out.push(' ');
                }
            }
            '\0'..='\u{1F}'
            | '\u{7F}'..='\u{9F}'
            | '\u{AD}'
            | '\u{61C}'
            | '\u{180E}'
            | '\u{200B}'
            | '\u{200E}'
            | '\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{206F}'
            | '\u{FEFF}'
            | '\u{FFF9}'..='\u{FFFB}'
            | '\u{E0000}'..='\u{E007F}' => {}
            other => out.push(other),
        }
    }
    let end = out.trim_end_matches(' ').len();
    out.truncate(end);
    (!out.is_empty()).then_some(out)
}

/// The photographer's and the editor's, whichever are there.
fn copyright(tags: &Tags) -> Option<String> {
    let parts: Vec<_> = words(tags, COPYRIGHT)?.split(|&byte| byte == 0).filter_map(shown).collect();
    (!parts.is_empty()).then(|| parts.join(", "))
}

/// "Canon EOS R6", not "Canon Canon EOS R6": the maker before the model unless the model starts with
/// it.
fn camera(make: Option<String>, model: Option<String>) -> Option<String> {
    let (make, model) = match (make, model) {
        (Some(make), Some(model)) => (make, model),
        (make, model) => return model.or(make),
    };
    let first = |text: &str| text.split(' ').next().unwrap_or_default().to_ascii_lowercase();
    Some(if first(&make) == first(&model) { model } else { format!("{make} {model}") })
}

/// EXIF's "2026:11:30 16:20:05" as "2026-11-30T16:20:05"; none for a date or time there isn't.
fn local_time(text: &[u8]) -> Option<String> {
    if text.len() != 19 || text[10] != b' ' || text[13] != b':' || text[16] != b':' {
        return None;
    }
    if !matches!((text[4], text[7]), (b':', b':') | (b'-', b'-')) {
        return None;
    }
    let digits = |from: usize, to: usize| -> Option<u32> {
        text[from..to]
            .iter()
            .try_fold(0, |sum, &byte| byte.is_ascii_digit().then(|| sum * 10 + u32::from(byte - b'0')))
    };
    let (year, month, day) = (digits(0, 4)?, digits(5, 7)?, digits(8, 10)?);
    let (hour, minute, second) = (digits(11, 13)?, digits(14, 16)?, digits(17, 19)?);
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        2 => 28 + u32::from(leap),
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return None,
    };
    if year == 0 || !(1..=days).contains(&day) || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    Some(format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}"))
}

/// "+01:00", as recorded; "Z" is "+00:00".
fn zone(text: &[u8]) -> Option<String> {
    if text == b"Z" {
        return Some("+00:00".into());
    }
    let [sign @ (b'+' | b'-'), a, b, b':', c, d] = *text else { return None };
    let digit = |byte: u8| byte.is_ascii_digit().then(|| byte - b'0');
    let (hours, minutes) = (digit(a)? * 10 + digit(b)?, digit(c)? * 10 + digit(d)?);
    (hours <= 14 && minutes <= 59).then(|| format!("{}{hours:02}:{minutes:02}", char::from(sign)))
}

/// A ratio above zero, its two parts.
fn ratio(tags: &Tags, tag: u16) -> Option<(u64, u64)> {
    let (n, d) = match number(tags, tag)? {
        Value::Ratio(all) => (i64::from(all[0].0), i64::from(all[0].1)),
        Value::SignedRatio(all) => (i64::from(all[0].0), i64::from(all[0].1)),
        _ => return None,
    };
    (n > 0 && d > 0).then(|| (n.unsigned_abs(), d.unsigned_abs()))
}

/// To a tenth, a half up; the tenth left out when it is none.
fn tenths((n, d): (u64, u64)) -> String {
    let all = (n * 20 + d) / (2 * d);
    if all % 10 == 0 {
        (all / 10).to_string()
    } else {
        format!("{}.{}", all / 10, all % 10)
    }
}

/// The shutter as cameras write it: "1/250 s", "0.3 s", "30 s".
fn shutter((n, d): (u64, u64)) -> String {
    if n >= d || (n * 10 >= d * 3 && d % n != 0) {
        format!("{} s", tenths((n, d)))
    } else {
        format!("1/{} s", (d * 2 + n) / (2 * n))
    }
}

fn exposure(tags: &Tags) -> Option<String> {
    let whole = |tag| match number(tags, tag) {
        Some(Value::Short(all)) => Some(u32::from(all[0])),
        Some(Value::Long(all)) => Some(all[0]),
        _ => None,
    };
    // 65,535 in the first says the speed is past it, in one of the others.
    let iso = match whole(0x8827) {
        Some(65_535) | None => [0x8832, 0x8833, 0x8831].into_iter().find_map(whole).or(whole(0x8827)),
        speed => speed,
    };
    let parts: Vec<String> = [
        ratio(tags, 0x829A).map(shutter),
        ratio(tags, 0x829D).map(|stop| format!("f/{}", tenths(stop))),
        iso.filter(|&speed| speed > 0).map(|speed| format!("ISO {speed}")),
        ratio(tags, 0x920A).map(|length| format!("{} mm", tenths(length))),
    ]
    .into_iter()
    .flatten()
    .collect();
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// The place in millionths of a degree: each side's degrees, minutes and seconds, and the letter that
/// says which half of the earth it is in. None unless every part is there and it is on the earth.
fn coordinates(tags: &Tags) -> Option<(i32, i32)> {
    let side = |tag: u16, letters: [u8; 2], most: f64| -> Option<i32> {
        let Value::Ratio(parts) = number(tags, tag)? else { return None };
        let [degrees, minutes, seconds] = *parts.as_slice() else { return None };
        if degrees.1 == 0 || minutes.1 == 0 || seconds.1 == 0 {
            return None;
        }
        let [degrees, minutes, seconds] =
            [degrees, minutes, seconds].map(|(n, d)| f64::from(n) / f64::from(d));
        let all = degrees + minutes / 60.0 + seconds / 3600.0;
        if minutes > 60.0 || seconds > 60.0 || all > most {
            return None;
        }
        // The letter's tag is just before the side's.
        let letter = words(tags, tag - 1)?.first()?.to_ascii_uppercase();
        let e6 = (all * 1e6 + 0.5).floor() as i32;
        (letters.contains(&letter)).then_some(if letter == letters[1] { -e6 } else { e6 })
    };
    Some((side(LATITUDE, *b"NS", 90.0)?, side(LONGITUDE, *b"EW", 180.0)?))
}

/// An image's stored size from its header, and whether a HEIF turns it a quarter to show it.
fn stored_size(file: &[u8]) -> Option<(u32, u32, bool)> {
    let be16 = |at: usize| file.get(at..at + 2).map(|b| u32::from(u16::from_be_bytes([b[0], b[1]])));
    let be32 = |at: usize| file.get(at..at + 4).map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]));
    let (width, height, turned) = if file.starts_with(b"\x89PNG") {
        let (kind, body) = png_chunks(file).into_iter().next()?;
        if kind != b"IHDR" || body.len() < 8 {
            return None;
        }
        (be32(16)?, be32(20)?, false)
    } else if file.starts_with(b"RIFF") {
        let (width, height) = webp_size(file)?;
        (width, height, false)
    } else if file.starts_with(&[0xFF, 0xD8]) {
        let mut at = 2;
        while !is_frame(*file.get(at + 1)?) {
            at += 2 + be16(at + 2)? as usize;
        }
        (be16(at + 7)?, be16(at + 5)?, false)
    } else {
        heif_size(file)?
    };
    (width > 0 && height > 0).then_some((width, height, turned))
}

fn webp_size(file: &[u8]) -> Option<(u32, u32)> {
    let body = file.get(20..30)?;
    let u24 = |at: usize| u32::from_le_bytes([body[at], body[at + 1], body[at + 2], 0]);
    match file.get(12..16)? {
        b"VP8X" => Some((1 + u24(4), 1 + u24(7))),
        b"VP8L" if body[0] == 0x2F => {
            let bits = u32::from_le_bytes([body[1], body[2], body[3], body[4]]);
            Some(((bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1))
        }
        b"VP8 " => Some((
            u32::from(u16::from_le_bytes([body[6], body[7]]) & 0x3FFF),
            u32::from(u16::from_le_bytes([body[8], body[9]]) & 0x3FFF),
        )),
        _ => None,
    }
}

/// The primary image's `ispe` (its size) and `irot` (its quarter turns), by `ipma`.
fn heif_size(file: &[u8]) -> Option<(u32, u32, bool)> {
    let top = heif_boxes(file, 0, file.len())?;
    let meta = top.iter().find(|b| &b.0 == b"meta")?;
    let find = |all: &[([u8; 4], usize, usize)], kind: &[u8; 4]| all.iter().find(|b| &b.0 == kind).copied();
    let inner = heif_boxes(file, meta.1 + 4, meta.2)?;
    let pitm = find(&inner, b"pitm")?;
    let primary = read_be(file, pitm.1 + 4, if *file.get(pitm.1)? == 0 { 2 } else { 4 }, pitm.2)?;
    let iprp = find(&inner, b"iprp")?;
    let parts = heif_boxes(file, iprp.1, iprp.2)?;
    let (ipco, ipma) = (find(&parts, b"ipco")?, find(&parts, b"ipma")?);
    let properties = heif_boxes(file, ipco.1, ipco.2)?;
    let flags = read_be(file, ipma.1, 4, ipma.2)?;
    let (id_width, index_width) = (if flags >> 24 < 1 { 2 } else { 4 }, 1 + (flags & 1) as usize);
    let entries = read_be(file, ipma.1 + 4, 4, ipma.2).filter(|&entries| entries <= STEPS_MAX as u64)?;
    let mut at = ipma.1 + 8;
    let mut next = |width: usize| {
        let value = read_be(file, at, width, ipma.2);
        at += width;
        value
    };
    let mut found: Vec<&HeifBox> = Vec::new();
    'entries: for _ in 0..entries {
        let (Some(item), Some(count)) = (next(id_width), next(1)) else { break };
        for _ in 0..count {
            let Some(index) = next(index_width) else { break 'entries };
            let index = (index & if index_width == 2 { 0x7FFF } else { 0x7F }) as usize;
            if item == primary {
                found.extend(index.checked_sub(1).and_then(|index| properties.get(index)));
            }
        }
    }
    let property = |kind: &[u8; 4]| found.iter().find(|property| &property.0 == kind);
    let (_, start, end) = property(b"ispe")?;
    let side = |at| read_be(file, at, 4, *end).map(|side| side as u32);
    let size = side(start + 4).zip(side(start + 8));
    let turned = property(b"irot")
        .is_some_and(|(_, start, end)| read_be(file, *start, 1, *end).is_some_and(|turns| turns & 1 == 1));
    size.map(|(width, height)| (width, height, turned))
}

#[cfg(test)]
mod tests;
