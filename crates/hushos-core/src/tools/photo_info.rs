//! Photo details in Info (docs/editing-design.md, "As built: photo details in Info"): when, where and
//! with what a JPEG, PNG, WebP or HEIF was taken, for the phones. The web's twin is
//! apps/web/src/lib/images/photo-info.ts, held to the same values by
//! e2e/fixtures/images/info/info.json and fuzzed against it (apps/web/src/lib/images/differential.ts
//! --target details).
//!
//! Read by range: the container is walked by its own lengths, and only its metadata kept. A photo is
//! said to name no place only when all of it was walked and all of it is known (`Walk::clean`), which
//! takes a JPEG without one to its last byte; anything else may name one. EXIF itself is read by
//! image_details.rs's `read`, as an edit reads it.

use std::collections::HashMap;
use std::sync::Arc;

use crate::primitives::error::CoreResult;
use crate::tools::image_convert::{heif_boxes, heif_metadata, png_chunks, read_be, HeifBox};
use crate::tools::image_details::{
    read, Details, Tags, Value, COPYRIGHT, LATITUDE, LONGITUDE, TO_LATITUDE, TO_LONGITUDE,
};
use crate::tools::image_edit::IPTC_PLACES;
use crate::tools::tools::{LocalSource, RunControl, VersionReader};

/// What one read asks for at least: a camera's metadata is inside the first.
const WINDOW: u64 = 256 * 1024;
/// The largest single piece of metadata read.
const ITEM_MAX: u64 = 1024 * 1024;
/// The largest XMP packet put together of a JPEG's segments, and the most of a HEIF's items read.
const PACKET_MAX: usize = 8 * 1024 * 1024;
/// The most read of one file, whatever it claims: past it there may be more that isn't read.
const READ_MAX: u64 = 32 * 1024 * 1024;
/// The most segments, chunks or boxes walked.
const STEPS_MAX: usize = 4096;
/// The most names read of one XMP packet.
const XMP_NAMES_MAX: usize = 10_000;
/// The largest HEIF `meta` box read.
const META_MAX: u64 = 4 * 1024 * 1024;

/// Where a photo says it was taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoPlace {
    /// It names none: all of it was walked, and all of it is known.
    None,
    /// In millionths of a degree, north and east positive, within the earth.
    At { latitude_e6: i32, longitude_e6: i32 },
    /// It may name one, where HushOS doesn't read it: XMP, IPTC, a PNG's packed text, a GPS directory
    /// that isn't as EXIF has it, or anything that was skipped, can't be read or isn't known.
    Unread,
}

/// A point in millionths of a degree, north and east positive, within the earth.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoPoint {
    pub latitude_e6: i32,
    pub longitude_e6: i32,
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
    /// Where the camera was going, or what it was pointed at, when the photo recorded it.
    pub destination: Option<PhotoPoint>,
    /// Its coordinates are in a datum (GPSMapDatum) that isn't WGS 84, a map's: the same numbers are another
    /// place there, so no map is opened at them.
    pub off_map: bool,
}

/// A photo's details, read through `reader` by range. Fails as a read fails (offline, the run ended);
/// a file that isn't a photo, or whose metadata can't be read, has none, and may name a place.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_info(reader: Arc<VersionReader>) -> CoreResult<PhotoInfo> {
    Ok(described(look(&|offset, length| reader.read_at(offset, length), reader.size(), false, READ_MAX)?))
}

/// The same of a copy this phone keeps, under `control`: no key and no network.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_info_local(source: Arc<dyn LocalSource>, control: Arc<RunControl>) -> CoreResult<PhotoInfo> {
    Ok(described(look(&by_range(&*source, &control), source.size(), false, READ_MAX)?))
}

/// A copy on this phone, as a header is read of it, for as long as its run lasts.
pub(super) fn by_range<'a>(
    source: &'a dyn LocalSource,
    control: &'a RunControl,
) -> impl Fn(u64, u64) -> CoreResult<Vec<u8>> + 'a {
    |offset, length| {
        control.check()?;
        source.read_at(offset, length).map_err(|error| crate::primitives::error::input(error.to_string()))
    }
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

pub(super) type Read<'a> = &'a dyn Fn(u64, u64) -> CoreResult<Vec<u8>>;

/// The file a window at a time: what is asked for, and what is likely asked for next with it.
pub(super) struct Window<'a> {
    read: Read<'a>,
    size: u64,
    start: u64,
    bytes: Vec<u8>,
    /// How much was read, all together, and the most that is.
    spent: u64,
    most: u64,
}

impl<'a> Window<'a> {
    pub(super) fn new(read: Read<'a>, size: u64, most: u64) -> Self {
        Window { read, size, start: 0, bytes: Vec::new(), spent: 0, most }
    }

    /// `length` bytes at `at`; none when the file ends before them, or too much was read already.
    pub(super) fn get(&mut self, at: u64, length: u64) -> CoreResult<Option<&[u8]>> {
        let Some(end) = at.checked_add(length).filter(|&end| end <= self.size) else { return Ok(None) };
        if at < self.start || end > self.start + self.bytes.len() as u64 {
            let wanted = length.max(WINDOW).min(self.size - at);
            self.spent = self.spent.saturating_add(wanted);
            if self.spent > self.most {
                self.spent = u64::MAX;
                return Ok(None);
            }
            self.bytes = (self.read)(at, wanted)?;
            self.start = at;
        }
        let from = (at - self.start) as usize;
        Ok(self.bytes.get(from..from + length as usize))
    }

    /// What is at hand from `at` on, two bytes of it at least but at the file's end.
    fn run(&mut self, at: u64) -> CoreResult<&[u8]> {
        let least = 2.min(self.size.saturating_sub(at));
        if least == 0 || self.get(at, least)?.is_none() {
            return Ok(&[]);
        }
        Ok(&self.bytes[(at - self.start) as usize..])
    }

    /// Where the first byte after `at` that isn't a zero is: nothing says anything in between.
    fn past_zeros(&mut self, mut at: u64) -> CoreResult<u64> {
        loop {
            let run = self.run(at)?;
            match run.iter().position(|&byte| byte != 0) {
                Some(found) => return Ok(at + found as u64),
                None if run.is_empty() => return Ok(self.size),
                None => at += run.len() as u64,
            }
        }
    }

    /// Where a JPEG's scan, its pixels begun at `at`, ends: the next marker that isn't part of it.
    fn past_scan(&mut self, mut at: u64) -> CoreResult<u64> {
        loop {
            let run = self.run(at)?;
            let ends = |pair: &[u8]| pair[0] == 0xFF && !matches!(pair[1], 0 | 0xD0..=0xD7);
            if let Some(found) = run.windows(2).position(ends) {
                return Ok(at + found as u64);
            }
            // The last byte again, with what follows it.
            match run.len() as u64 {
                0 | 1 => return Ok(self.size),
                length => at += length - 1,
            }
            if at + 1 >= self.size {
                return Ok(self.size);
            }
        }
    }
}

/// A photo's container walked from its start, for what it says of itself.
struct Walk<'a> {
    window: Window<'a>,
    /// A picture inside another (a thumbnail), which isn't looked into for one of its own.
    inner: bool,
    /// The little of the file that says how large the picture is.
    header: Vec<u8>,
    /// The picture's own EXIF was found, and what it says when it can be read.
    has_exif: bool,
    details: Option<Details>,
    /// An XMP packet a JPEG carries in many segments: whose it is, how long it is and what there is of it.
    extended: Option<([u8; 32], usize, Vec<u8>)>,
    /// All of the file so far is known, and none of it could name a place but what is in `details`.
    /// Only a walk that ends here at the end of the file may say there is none: whatever is skipped,
    /// too large, in pieces that don't fit, unreadable or not known goes through `unknown`.
    clean: bool,
    has_gps: bool,
}

/// Whether a whole JPEG inside a photo, its thumbnail, is known to name no place: it may have EXIF and XMP of
/// its own. Its place wouldn't be the photo's, so it is never shown. And whether it has a GPS directory.
fn read_thumbnail(jpeg: &[u8]) -> (bool, bool) {
    let read = |offset: u64, length: u64| Ok(jpeg[offset as usize..(offset + length) as usize].to_vec());
    let has = |found: &Found, tag| {
        found.details.as_ref().is_some_and(|details| number(&details.place, tag).is_some())
    };
    if !jpeg.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return (false, false);
    }
    let Ok(found) = look(&read, jpeg.len() as u64, true, READ_MAX) else { return (false, false) };
    let named = [LATITUDE, LONGITUDE, TO_LATITUDE, TO_LONGITUDE].iter().any(|&tag| has(&found, tag));
    (found.clean && !named, found.has_gps)
}

/// What the walk found.
struct Found {
    header: Vec<u8>,
    details: Option<Details>,
    clean: bool,
    /// An EXIF block it met, a thumbnail's too, has something in its GPS directory.
    has_gps: bool,
}

fn look(read: Read, size: u64, inner: bool, most: u64) -> CoreResult<Found> {
    let window = Window::new(read, size, most);
    let mut walk = Walk {
        window,
        inner,
        header: Vec::new(),
        has_exif: false,
        details: None,
        extended: None,
        clean: true,
        has_gps: false,
    };
    let head = walk.window.get(0, size.min(16))?.unwrap_or_default().to_vec();
    // Whether the walk got to the end of the file, everything in its place.
    let ended = if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
        walk.jpeg()?
    } else if head.starts_with(b"\x89PNG\r\n\x1a\n") {
        walk.png()?
    } else if head.len() >= 12 && head.starts_with(b"RIFF") && &head[8..12] == b"WEBP" {
        walk.webp()?
    } else if head.len() >= 8 && &head[4..8] == b"ftyp" {
        walk.heif()?
    } else {
        false
    };
    if !ended || walk.window.spent > most {
        walk.unknown();
    }
    Ok(Found { header: walk.header, details: walk.details, clean: walk.clean, has_gps: walk.has_gps })
}

impl Walk<'_> {
    /// There is something here that isn't read, so it may name a place.
    fn unknown(&mut self) {
        self.clean = false;
    }

    /// `length` bytes at `at`, as metadata is read: never more than `ITEM_MAX` of them.
    fn item(&mut self, at: u64, length: u64) -> CoreResult<Option<Vec<u8>>> {
        let found = if length > ITEM_MAX { None } else { self.window.get(at, length)?.map(<[u8]>::to_vec) };
        if found.is_none() {
            self.unknown();
        }
        Ok(found)
    }

    /// Whether a picture in this one is known to name no place. One inside another isn't looked into.
    fn thumbnail_names_no_place(&mut self, jpeg: &[u8]) -> bool {
        if self.inner {
            return false;
        }
        let (names_no_place, has_gps) = read_thumbnail(jpeg);
        self.has_gps |= has_gps;
        names_no_place
    }

    /// An EXIF block: the picture's `own`, or another one beside it, whose place isn't this picture's.
    fn exif(&mut self, tiff: &[u8], own: bool) {
        let Some(details) = read(tiff) else {
            self.has_exif |= own;
            return self.unknown();
        };
        self.has_gps |= details.has_gps;
        let has = |tag| number(&details.place, tag).is_some();
        let unread = [(LATITUDE, LONGITUDE), (TO_LATITUDE, TO_LONGITUDE)].into_iter().any(|(north, east)| {
            (has(north) || has(east)) && (!own || coordinates(&details.place, north, east).is_none())
        });
        // The JPEG beside a camera's block, in nearly every photo: walked like any other.
        let thumbnail = details.thumbnail.as_ref();
        let bare = thumbnail.is_none_or(|jpeg| self.thumbnail_names_no_place(jpeg));
        if unread || details.place_unread || !bare {
            self.unknown();
        }
        if own {
            self.has_exif = true;
            self.details = Some(details);
        }
    }

    fn xmp(&mut self, packet: &[u8]) {
        if !xmp_names_no_place(packet) {
            self.unknown();
        }
    }

    /// The picture's own EXIF was read, and says where.
    fn placed(&self) -> bool {
        self.details.as_ref().is_some_and(|all| coordinates(&all.place, LATITUDE, LONGITUDE).is_some())
    }

    /// Whether reading on can't change what is said of the place.
    fn decided(&self) -> bool {
        !self.clean || self.placed()
    }

    /// Every segment before the scan and, only where nothing so far could name a place, all after it: the
    /// pixels are walked to their end, where a phone puts a second picture (walked too) or a video.
    fn jpeg(&mut self) -> CoreResult<bool> {
        let (mut at, mut first) = (2, true);
        for _ in 0..STEPS_MAX {
            let Some(&[lead, marker]) = self.window.get(at, 2)? else { return Ok(false) };
            match (lead, marker) {
                (0xFF, 0xFF) => at += 1,
                (0xFF, 0x01 | 0xD0..=0xD7) => at += 2,
                (0xFF, 0xD9) => {
                    self.extended_ends();
                    let end = at + 2;
                    at = self.window.past_zeros(end)?;
                    if at == self.window.size {
                        return Ok(true);
                    }
                    if self.window.get(at, 3)? != Some(&[0xFF, 0xD8, 0xFF]) {
                        let rest = self.item(end, self.window.size - end)?;
                        return Ok(rest.is_some_and(|rest| samsung_names_no_place(&rest)));
                    }
                    (at, first) = (at + 2, false);
                }
                (0xFF, 0x02..) if marker != 0xD8 => {
                    let Some(&[high, low]) = self.window.get(at + 2, 2)? else { return Ok(false) };
                    let length = u64::from(u16::from_be_bytes([high, low]));
                    if length < 2 {
                        return Ok(false);
                    }
                    if marker == 0xDA {
                        self.extended_ends();
                        if self.decided() {
                            return Ok(false);
                        }
                        at = self.window.past_scan(at + 2 + length)?;
                        continue;
                    }
                    self.segment(marker, at + 4, length - 2, first)?;
                    at += 2 + length;
                }
                _ => return Ok(false),
            }
        }
        Ok(false)
    }

    fn segment(&mut self, marker: u8, at: u64, length: u64, first: bool) -> CoreResult<()> {
        let name = self.window.get(at, length.min(XMP_EXTENSION.len() as u64))?.unwrap_or_default().to_vec();
        let named = |names: &[&[u8]]| names.iter().any(|each| name.starts_with(each));
        match marker {
            _ if is_frame(marker) => {
                if first && self.header.is_empty() && length >= 5 {
                    let frame = self.window.get(at - 4, 9)?.unwrap_or_default();
                    self.header = [&[0xFF, 0xD8], frame].concat();
                }
            }
            // Tables, what is to come of the picture, and a comment: text without a place of its own.
            0xC4 | 0xCC | 0xDB..=0xDF | 0xFE => {}
            0xE0 if named(&[b"JFIF\0"]) => {}
            // A thumbnail of plain pixels, with a palette or without; 0x10 is a whole JPEG.
            0xE0 if named(&[b"JFXX\0\x11", b"JFXX\0\x13"]) => {}
            0xE1 if named(&[b"Exif\0\0"]) => {
                if let Some(body) = self.item(at + 6, length - 6)? {
                    self.exif(&body, first && !self.has_exif);
                }
            }
            0xE1 if named(&[XMP]) => {
                let skip = XMP.len() as u64;
                if let Some(body) = self.item(at + skip, length - skip)? {
                    self.xmp(&body);
                }
            }
            0xE1 if named(&[XMP_EXTENSION]) => {
                if let Some(body) = self.item(at, length)? {
                    self.extend(&body[XMP_EXTENSION.len()..]);
                }
            }
            0xE2 if named(&[b"ICC_PROFILE\0", b"MPF\0", b"urn:iso:std:iso:ts:21496:-1\0"]) => {}
            // Apple's gain curve: numbers.
            0xEA if named(&[b"AROT\0\0"]) => {}
            0xEC if named(&[b"Ducky"]) => {}
            0xED if named(&[b"Adobe_CM\0"]) => {}
            0xED if named(&[b"Photoshop 3.0\0"]) => {
                let body = self.item(at + 14, length - 14)?;
                let bare = &mut |jpeg: &[u8]| self.thumbnail_names_no_place(jpeg);
                if !body.is_some_and(|body| photoshop_names_no_place(&body, bare)) {
                    self.unknown();
                }
            }
            0xEE if named(&[b"Adobe"]) => {}
            _ => self.unknown(),
        }
        Ok(())
    }

    /// A part of a packet in many segments: whose it is (32 bytes), how long it is and where this part goes.
    fn extend(&mut self, body: &[u8]) {
        let (Some(whose), Some(part)) = (body.first_chunk::<32>(), body.get(40..)) else {
            return self.unknown();
        };
        let word =
            |at: usize| u32::from_be_bytes([body[at], body[at + 1], body[at + 2], body[at + 3]]) as usize;
        let (all, at) = (word(32), word(36));
        let (_, _, so_far) = self.extended.get_or_insert_with(|| (*whose, all, Vec::new()));
        let fits = at == so_far.len() && at + part.len() <= all.min(PACKET_MAX);
        if fits {
            so_far.extend_from_slice(part);
        }
        if !fits || !self.extended.as_ref().is_some_and(|begun| begun.0 == *whose && begun.1 == all) {
            self.unknown();
        }
    }

    fn extended_ends(&mut self) {
        if let Some((_, all, packet)) = self.extended.take() {
            if packet.len() == all {
                self.xmp(&packet);
            } else {
                self.unknown();
            }
        }
    }

    /// Every chunk, by its length, until its place is known: what it says may be after its pixels, which many
    /// encoders write in chunks of a few KiB, so such a file without a place is read whole and one of a
    /// single chunk isn't.
    fn png(&mut self) -> CoreResult<bool> {
        let mut at = 8;
        for _ in 0..STEPS_MAX {
            if !self.header.is_empty() && self.placed() {
                return Ok(false);
            }
            let Some(head) = self.window.get(at, 8)? else { return Ok(false) };
            let length = u64::from(u32::from_be_bytes([head[0], head[1], head[2], head[3]]));
            let kind = [head[4], head[5], head[6], head[7]];
            match &kind {
                b"IEND" => {
                    let end = at + 12 + length;
                    return Ok(end <= self.window.size && self.window.past_zeros(end)? == self.window.size);
                }
                b"IHDR" if self.header.is_empty() && length < 64 => {
                    let chunk = self.window.get(at, 12 + length)?.unwrap_or_default();
                    self.header = [b"\x89PNG\r\n\x1a\n", chunk].concat();
                }
                b"eXIf" => {
                    if let Some(tiff) = self.item(at + 8, length)? {
                        self.exif(&tiff, !self.has_exif);
                    }
                }
                b"tEXt" | b"zTXt" | b"iTXt" => self.png_text(&kind, at + 8, length)?,
                _ if PNG_PLAIN.contains(&&kind) => {}
                _ => self.unknown(),
            }
            at += 12 + length;
        }
        Ok(false)
    }

    fn png_text(&mut self, kind: &[u8; 4], at: u64, length: u64) -> CoreResult<()> {
        let head = self.window.get(at, length.min(80))?.unwrap_or_default();
        let keyword = head.split(|&byte| byte == 0).next().unwrap_or_default().to_vec();
        if PNG_WORDS.contains(&keyword.as_slice()) {
            return Ok(());
        }
        // An XMP packet as it is, in text that isn't packed; any other text is another program's.
        let packed = kind == b"zTXt" || keyword != b"XML:com.adobe.xmp";
        let Some(body) = (if packed { None } else { self.item(at, length)? }) else {
            self.unknown();
            return Ok(());
        };
        let rest = body.get(keyword.len() + 1..).unwrap_or_default();
        // International text: whether it is packed and how, then a language and a translated keyword.
        let packet = match (kind, rest) {
            (b"iTXt", [0, _, rest @ ..]) => rest.splitn(3, |&byte| byte == 0).nth(2),
            (b"iTXt", _) => None,
            _ => Some(rest),
        };
        match packet {
            Some(packet) => self.xmp(packet),
            None => self.unknown(),
        }
        Ok(())
    }

    /// Every chunk, by its header: none of the pixels are read.
    fn webp(&mut self) -> CoreResult<bool> {
        let said = self.window.get(4, 4)?.map_or(0, |b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
        let end = 8 + u64::from(said) + u64::from(said & 1);
        let mut at = 12;
        for _ in 0..STEPS_MAX {
            if at == end {
                return Ok(end <= self.window.size && self.window.past_zeros(end)? == self.window.size);
            }
            let Some(head) = self.window.get(at, 8)? else { return Ok(false) };
            let length = u64::from(u32::from_le_bytes([head[4], head[5], head[6], head[7]]));
            let kind = [head[0], head[1], head[2], head[3]];
            if self.header.is_empty() {
                // The first chunk's first ten bytes hold the size.
                let first = self.window.get(at, 8 + length.min(10))?.unwrap_or_default();
                self.header = [b"RIFF\0\0\0\0WEBP", first].concat();
            }
            match &kind {
                b"EXIF" => {
                    if let Some(body) = self.item(at + 8, length)? {
                        self.exif(body.strip_prefix(b"Exif\0\0").unwrap_or(&body), !self.has_exif);
                    }
                }
                b"XMP " => {
                    if let Some(packet) = self.item(at + 8, length)? {
                        self.xmp(&packet);
                    }
                }
                b"VP8X" | b"VP8 " | b"VP8L" | b"ALPH" | b"ANIM" | b"ICCP" => {}
                // A frame: where it goes, then chunks of its own.
                b"ANMF" => {
                    at += 8 + 16;
                    continue;
                }
                _ => self.unknown(),
            }
            at += 8 + length + (length & 1);
        }
        Ok(false)
    }

    /// Every box, by its header, then what `meta` lists that isn't a picture, wherever in the file it is.
    fn heif(&mut self) -> CoreResult<bool> {
        let (mut at, mut meta) = (0, None);
        for _ in 0..STEPS_MAX {
            if at == self.window.size {
                return match meta {
                    Some((from, meta)) => self.heif_items(from, meta).map(|()| true),
                    None => Ok(false),
                };
            }
            let header = 16.min(self.window.size - at);
            let Some(head) = self.window.get(at, header)?.filter(|head| head.len() >= 8) else { break };
            let kind = [head[4], head[5], head[6], head[7]];
            let short = read_be(head, 0, 4, 8).unwrap_or(0);
            let (length, least) = match short {
                0 => (self.window.size - at, 8),
                1 => (read_be(head, 8, 8, head.len()).unwrap_or(0), 16),
                short => (short, 8),
            };
            if length < least || length > self.window.size - at {
                break;
            }
            match &kind {
                b"meta" if meta.is_none() && length <= META_MAX => {
                    let Some(bytes) = self.window.get(at, length)?.map(<[u8]>::to_vec) else { break };
                    meta = Some((at, bytes));
                }
                b"ftyp" | b"mdat" | b"free" | b"skip" => {}
                b"sefd" => {
                    let body = self.item(at + least, length - least)?;
                    if !body.is_some_and(|body| samsung_names_no_place(&body)) {
                        self.unknown();
                    }
                }
                _ => self.unknown(),
            }
            at += length;
        }
        // Cut short: what `meta` says is still said, never that there is nothing else.
        if let Some((from, meta)) = meta {
            self.heif_items(from, meta)?;
        }
        Ok(false)
    }

    /// `meta`, the box whole, `from` there in the file.
    fn heif_items(&mut self, from: u64, meta: Vec<u8>) -> CoreResult<()> {
        self.header = meta;
        let Some(found) = heif_metadata(&self.header, from, self.window.size) else {
            self.unknown();
            return Ok(());
        };
        if !found.whole || !heif_boxes_known(&self.header) {
            self.unknown();
        }
        let mut read = 0;
        // The picture's own EXIF first, so that another's is told from it.
        let own = found.exif.map(|at| &found.items[at]);
        let others = found.items.iter().enumerate().filter(|(at, _)| Some(*at) != found.exif);
        for (item, own) in
            own.map(|item| (item, true)).into_iter().chain(others.map(|(_, item)| (item, false)))
        {
            if HEIF_PICTURES.contains(&&item.kind) {
                continue;
            }
            let spans = item.spans.as_deref().filter(|_| matches!(&item.kind, b"Exif" | b"mime"));
            let length: u64 = spans.unwrap_or_default().iter().map(|(start, end)| end - start).sum();
            read += length;
            let mut body = Vec::new();
            for &(start, end) in spans.unwrap_or_default() {
                // In the order it is listed, wherever each part is.
                if read <= PACKET_MAX as u64 {
                    body.extend_from_slice(self.window.get(start, end - start)?.unwrap_or_default());
                }
            }
            if spans.is_none() || body.len() as u64 != length {
                self.unknown();
            } else if &item.kind == b"mime" {
                if !item.is_xmp {
                    self.unknown();
                }
                self.xmp(&body);
            } else {
                // Where the block starts, past what is before it.
                let skip = read_be(&body, 0, 4, body.len()).map(|skip| 4 + skip as usize);
                self.exif(skip.and_then(|at| body.get(at..)).unwrap_or_default(), own);
            }
        }
        Ok(())
    }
}

fn is_frame(marker: u8) -> bool {
    matches!(marker, 0xC0..=0xCF) && !matches!(marker, 0xC4 | 0xC8 | 0xCC)
}

const XMP: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";
const XMP_EXTENSION: &[u8] = b"http://ns.adobe.com/xmp/extension/\0";

/// A PNG's chunks that hold its picture, its colours or a date.
const PNG_PLAIN: [&[u8; 4]; 26] = [
    b"IHDR", b"PLTE", b"IDAT", b"tRNS", b"cHRM", b"gAMA", b"iCCP", b"sBIT", b"sRGB", b"cICP", b"mDCV",
    b"cLLI", b"bKGD", b"hIST", b"pHYs", b"sPLT", b"tIME", b"oFFs", b"sTER", b"acTL", b"fcTL", b"fdAT",
    b"iDOT", b"orNT", b"vpAg", b"caNv",
];

/// The keywords PNG gives text, and the dates ImageMagick adds: words of their own, without a place.
const PNG_WORDS: [&[u8]; 13] = [
    b"Title",
    b"Author",
    b"Description",
    b"Copyright",
    b"Creation Time",
    b"Software",
    b"Disclaimer",
    b"Warning",
    b"Source",
    b"Comment",
    b"date:create",
    b"date:modify",
    b"date:timestamp",
];

/// A HEIF's items that are nothing but a picture's pixels, its thumbnails and gain maps among them, or put
/// together of them. Not `jpeg`: a whole file, with whatever it has in it.
const HEIF_PICTURES: [&[u8; 4]; 9] =
    [b"hvc1", b"hev1", b"av01", b"avc1", b"vvc1", b"grid", b"iovl", b"iden", b"tmap"];

/// What Samsung's phones write after a picture, by name, that is a time or their own mode's name.
const SAMSUNG_WORDS: [&[u8]; 4] =
    [b"Image_UTC_Data", b"Burst_Shot_Info", b"Front_Cam_Selfie_Info", b"Panorama_Shot_Info"];

/// What a Samsung phone writes after a picture, or in a HEIF's `sefd` box: blocks, each with its kind, a name
/// and a value, then a list of them ("SEFH", a version, how many; for each its kind, how far before the list
/// it is and how long), the list's length and "SEFT". Zeros before the first; everything else must be one of
/// the blocks, listed in the file's order. One may be the network's country (`MCC_Data`), an app's own words or
/// a video: only the ones known, and those emptied, name no place.
fn samsung_names_no_place(tail: &[u8]) -> bool {
    let word = |at: usize| {
        let four = tail.get(at..at.checked_add(4)?)?;
        Some(u32::from_le_bytes([four[0], four[1], four[2], four[3]]) as usize)
    };
    let known = || {
        let end = tail.strip_suffix(b"SEFT")?.len().checked_sub(4)?;
        let list = end.checked_sub(word(end)?)?;
        let entries = (end - list).checked_sub(12)?;
        let count = word(list + 8)?;
        if !tail[list..].starts_with(b"SEFH") || count == 0 || count.checked_mul(12)? != entries {
            return None;
        }
        let mut at = list.checked_sub(word(list + 16)?)?;
        let mut clean = tail[..at].iter().all(|&byte| byte == 0);
        for entry in (0..count).map(|index| list + 12 + index * 12) {
            let size = word(entry + 8)?;
            if list.checked_sub(word(entry + 4)?)? != at || size < 8 || word(at)? != word(entry)? {
                return None;
            }
            let block = tail.get(at + 8..at.checked_add(size)?)?;
            let (name, value) = (block.get(..word(at + 4)?)?, block.get(word(at + 4)?..)?);
            clean &= SAMSUNG_WORDS.contains(&name) || value.iter().all(|&byte| byte == 0);
            at += size;
        }
        Some(clean && at == list)
    };
    known().unwrap_or(false)
}

/// A HEIF's boxes in `meta`, and the properties of its pictures, that hold no words.
const HEIF_PLAIN: [&[u8; 4]; 10] =
    [b"hdlr", b"pitm", b"iinf", b"iloc", b"iref", b"iprp", b"idat", b"dinf", b"grpl", b"free"];
const HEIF_PROPERTIES: [&[u8; 4]; 20] = [
    b"hvcC", b"av1C", b"avcC", b"vvcC", b"ispe", b"pixi", b"colr", b"irot", b"imir", b"clap", b"pasp",
    b"auxC", b"clli", b"mdcv", b"amve", b"cclv", b"rloc", b"lsel", b"a1lx", b"a1op",
];

fn heif_boxes_known(meta: &[u8]) -> bool {
    let all = |start: usize, end: usize, known: &[&[u8; 4]]| {
        heif_boxes(meta, start, end).filter(|all| all.iter().all(|each| known.contains(&&each.0)))
    };
    let Some(outer) = heif_boxes(meta, 0, meta.len()).and_then(|all| all.first().copied()) else {
        return false;
    };
    let Some(inner) = all(outer.1 + 4, outer.2, &HEIF_PLAIN) else { return false };
    inner.iter().filter(|each| &each.0 == b"iprp").all(|iprp| {
        all(iprp.1, iprp.2, &[b"ipco", b"ipma"]).is_some_and(|parts| {
            parts
                .iter()
                .filter(|part| &part.0 == b"ipco")
                .all(|ipco| all(ipco.1, ipco.2, &HEIF_PROPERTIES).is_some())
        })
    })
}

/// The properties XMP may hold and still name no place, by their namespace, each matched exactly: what
/// iPhones, Pixels, Samsungs, Lightroom and Photoshop write in an ordinary photo. A place may be in any
/// other, and is in some of these namespaces' own (`dc:coverage`, `photoshop:City`, `exif:GPSLatitude`), as
/// it often is in keywords (`dc:subject`, `lr:hierarchicalSubject`). What a Google camera keeps for itself
/// (`hdrp_makernote`, `shot_log_data`) is taken as any maker's note is. e2e/fixtures/images/info/make_info.py
/// holds the same list, the web's and this one to it.
const XMP_KNOWN: [(&str, &str); 27] = [
    (
        "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
        "RDF Description Bag Seq Alt li about parseType resource value type ID nodeID",
    ),
    (
        "adobe:ns:meta/",
        "xmpmeta xmptk",
    ),
    (
        "http://www.w3.org/XML/1998/namespace",
        "lang",
    ),
    (
        "http://purl.org/dc/elements/1.1/",
        "format creator rights title description",
    ),
    (
        "http://ns.adobe.com/xap/1.0/",
        "CreateDate ModifyDate MetadataDate CreatorTool Rating Label",
    ),
    (
        "http://ns.adobe.com/xap/1.0/rights/",
        "Marked WebStatement UsageTerms Owner",
    ),
    (
        "http://ns.adobe.com/xap/1.0/mm/",
        "DocumentID InstanceID OriginalDocumentID PreservedFileName DerivedFrom History",
    ),
    (
        "http://ns.adobe.com/xap/1.0/sType/ResourceRef#",
        "instanceID documentID originalDocumentID",
    ),
    (
        "http://ns.adobe.com/xap/1.0/sType/ResourceEvent#",
        "action instanceID when softwareAgent changed parameters",
    ),
    (
        "http://ns.adobe.com/xap/1.0/sType/Dimensions#",
        "w h unit",
    ),
    (
        "http://ns.adobe.com/xmp/sType/Area#",
        "x y w h d unit",
    ),
    (
        "http://ns.adobe.com/xmp/note/",
        "HasExtendedXMP",
    ),
    (
        "http://ns.adobe.com/photoshop/1.0/",
        "DateCreated ColorMode ICCProfile LegacyIPTCDigest SidecarForExtension DocumentAncestors Credit \
         Source AuthorsPosition CaptionWriter Headline Instructions",
    ),
    (
        "http://ns.adobe.com/tiff/1.0/",
        "Make Model Orientation XResolution YResolution ResolutionUnit ImageWidth ImageLength BitsPerSample \
         Compression PhotometricInterpretation SamplesPerPixel PlanarConfiguration YCbCrSubSampling \
         YCbCrPositioning Software DateTime Artist Copyright ImageDescription NativeDigest",
    ),
    (
        "http://ns.adobe.com/exif/1.0/",
        "ExifVersion FlashpixVersion ColorSpace ComponentsConfiguration CompressedBitsPerPixel \
         PixelXDimension PixelYDimension UserComment DateTimeOriginal DateTimeDigitized ExposureTime FNumber \
         ExposureProgram ISOSpeedRatings ShutterSpeedValue ApertureValue BrightnessValue ExposureBiasValue \
         MaxApertureValue SubjectDistance MeteringMode LightSource Flash Fired Return Mode Function \
         RedEyeMode FocalLength FocalPlaneXResolution FocalPlaneYResolution FocalPlaneResolutionUnit \
         ExposureIndex SensingMethod FileSource SceneType CustomRendered ExposureMode WhiteBalance \
         DigitalZoomRatio FocalLengthIn35mmFilm SceneCaptureType GainControl Contrast Saturation Sharpness \
         SubjectDistanceRange ImageUniqueID NativeDigest",
    ),
    (
        "http://cipa.jp/exif/1.0/",
        "PhotographicSensitivity SensitivityType StandardOutputSensitivity RecommendedExposureIndex \
         CameraOwnerName BodySerialNumber LensSpecification LensMake LensModel LensSerialNumber OffsetTime \
         OffsetTimeOriginal OffsetTimeDigitized",
    ),
    (
        "http://ns.adobe.com/exif/1.0/aux/",
        "SerialNumber LensInfo Lens LensID LensSerialNumber ImageNumber ApproximateFocusDistance \
         FlashCompensation Firmware OwnerName DistortionCorrectionAlreadyApplied \
         LateralChromaticAberrationCorrectionAlreadyApplied VignetteCorrectionAlreadyApplied",
    ),
    (
        "http://ns.adobe.com/hdr-gain-map/1.0/",
        "Version BaseRenditionIsHDR GainMapMin GainMapMax Gamma OffsetSDR OffsetHDR HDRCapacityMin \
         HDRCapacityMax",
    ),
    (
        "http://iptc.org/std/Iptc4xmpExt/2008-02-29/",
        "DigitalSourceType DigitalSourceFileType",
    ),
    (
        "http://ns.google.com/photos/1.0/camera/",
        "MotionPhoto MotionPhotoVersion MotionPhotoPresentationTimestampUs MicroVideo MicroVideoVersion \
         MicroVideoOffset MicroVideoPresentationTimestampUs SpecialTypeID hdrp_makernote HdrPlusMakernote \
         shot_log_data",
    ),
    (
        "http://ns.google.com/photos/1.0/container/",
        "Directory Item",
    ),
    (
        "http://ns.google.com/photos/1.0/container/item/",
        "Mime Semantic Length Padding Label",
    ),
    (
        "http://ns.apple.com/HDRGainMap/1.0/",
        "HDRGainMapVersion HDRGainMapHeadroom",
    ),
    (
        "http://ns.apple.com/pixeldatainfo/1.0/",
        "AuxiliaryImageType NativeFormat StoredFormat",
    ),
    (
        "http://ns.apple.com/faceinfo/1.0/",
        "AngleInfoRoll AngleInfoYaw ConfidenceLevel FaceID Timestamp",
    ),
    (
        "http://www.metadataworkinggroup.com/schemas/regions/",
        "Regions RegionList AppliedToDimensions Area Type Name FocusUsage Extensions",
    ),
    (
        "http://ns.adobe.com/camera-raw-settings/1.0/",
        "Version ProcessVersion WhiteBalance Temperature Tint Exposure2012 Contrast2012 Highlights2012 \
         Shadows2012 Whites2012 Blacks2012 Texture Clarity2012 Dehaze Vibrance Saturation \
         IncrementalTemperature IncrementalTint ParametricShadows ParametricDarks ParametricLights \
         ParametricHighlights ParametricShadowSplit ParametricMidtoneSplit ParametricHighlightSplit Sharpness \
         SharpenRadius SharpenDetail SharpenEdgeMasking LuminanceSmoothing LuminanceNoiseReductionDetail \
         LuminanceNoiseReductionContrast ColorNoiseReduction ColorNoiseReductionDetail \
         ColorNoiseReductionSmoothness SplitToningShadowHue SplitToningShadowSaturation \
         SplitToningHighlightHue SplitToningHighlightSaturation SplitToningBalance ColorGradeMidtoneHue \
         ColorGradeMidtoneSat ColorGradeShadowLum ColorGradeMidtoneLum ColorGradeHighlightLum \
         ColorGradeBlending ColorGradeGlobalHue ColorGradeGlobalSat ColorGradeGlobalLum AutoLateralCA \
         LensProfileEnable LensProfileSetup LensProfileName LensProfileFilename LensProfileDigest \
         LensProfileDistortionScale LensProfileVignettingScale LensManualDistortionAmount VignetteAmount \
         VignetteMidpoint DefringePurpleAmount DefringePurpleHueLo DefringePurpleHueHi DefringeGreenAmount \
         DefringeGreenHueLo DefringeGreenHueHi PerspectiveUpright PerspectiveVertical PerspectiveHorizontal \
         PerspectiveRotate PerspectiveAspect PerspectiveScale PerspectiveX PerspectiveY GrainAmount GrainSize \
         GrainFrequency PostCropVignetteAmount PostCropVignetteMidpoint PostCropVignetteFeather \
         PostCropVignetteRoundness PostCropVignetteStyle PostCropVignetteHighlightContrast ShadowTint RedHue \
         RedSaturation GreenHue GreenSaturation BlueHue BlueSaturation OverrideLookVignette ToneCurveName2012 \
         ToneCurvePV2012 ToneCurvePV2012Red ToneCurvePV2012Green ToneCurvePV2012Blue CameraProfile \
         CameraProfileDigest HasSettings CropTop CropLeft CropBottom CropRight CropAngle CropConstrainToWarp \
         HasCrop AlreadyApplied RawFileName Look Name Amount UUID SupportsAmount SupportsMonochrome \
         SupportsOutputReferred Copyright Group Parameters ConvertToGrayscale LookTable HDREditMode \
         CurveRefineSaturation HueAdjustmentRed HueAdjustmentOrange HueAdjustmentYellow HueAdjustmentGreen \
         HueAdjustmentAqua HueAdjustmentBlue HueAdjustmentPurple HueAdjustmentMagenta SaturationAdjustmentRed \
         SaturationAdjustmentOrange SaturationAdjustmentYellow SaturationAdjustmentGreen \
         SaturationAdjustmentAqua SaturationAdjustmentBlue SaturationAdjustmentPurple \
         SaturationAdjustmentMagenta LuminanceAdjustmentRed LuminanceAdjustmentOrange \
         LuminanceAdjustmentYellow LuminanceAdjustmentGreen LuminanceAdjustmentAqua LuminanceAdjustmentBlue \
         LuminanceAdjustmentPurple LuminanceAdjustmentMagenta",
    ),
];

/// An XMP packet that can be read and has nothing in it but properties that name no place.
fn xmp_names_no_place(packet: &[u8]) -> bool {
    let rdf = (XMP_KNOWN[0].0, "RDF");
    let known = |(space, name): &(&str, &str)| {
        XMP_KNOWN.iter().any(|(known, names)| known == space && names.split(' ').any(|each| each == *name))
    };
    let names = std::str::from_utf8(packet).ok().and_then(|text| XmpReader::new(text).names());
    names.is_some_and(|names| names.contains(&rdf) && names.iter().all(known))
}

/// Reads a packet's names, and how far it got: each one it meets, a declaration too, is counted as it is read,
/// and it goes no further than XMP_NAMES_MAX of them.
struct XmpReader<'a> {
    rest: &'a str,
    read: usize,
}

impl<'a> XmpReader<'a> {
    fn new(text: &'a str) -> Self {
        Self { rest: text, read: 0 }
    }

    /// Every element and attribute of the packet, each with its namespace. None for anything XMP isn't written
    /// with that could make one read as another: a declaration of its own words, an attribute without a
    /// namespace, a prefix that isn't declared in or above its tag, or is declared as two, or elements that
    /// don't close; and for more names than are read.
    fn names(&mut self) -> Option<Vec<(&'a str, &'a str)>> {
        let mut spaces = HashMap::from([("xml", "http://www.w3.org/XML/1998/namespace")]);
        // The namespace of an element without a prefix, in each element that is open; first, outside them all.
        let mut open = vec![""];
        let mut out = Vec::new();
        while let Some(at) = self.rest.find('<') {
            self.rest = &self.rest[at + 1..];
            if let Some(after) = self.rest.strip_prefix('?') {
                self.rest = &after[after.find("?>")? + 2..];
                continue;
            }
            if let Some(after) = self.rest.strip_prefix('/') {
                self.rest = &after[after.find('>')? + 1..];
                open.pop();
                open.last()?;
                continue;
            }
            let element = self.name()?;
            let mut around = *open.last()?;
            let mut attributes = Vec::new();
            self.space();
            while !self.rest.starts_with(['/', '>']) {
                let name = self.name()?;
                self.space();
                self.rest = self.rest.strip_prefix('=')?;
                self.space();
                let quote = self.rest.chars().next().filter(|quote| matches!(quote, '"' | '\''))?;
                let (value, after) = self.rest[1..].split_once(quote)?;
                self.rest = after;
                self.space();
                if name == "xmlns" {
                    around = value;
                } else if let Some(prefix) = name.strip_prefix("xmlns:") {
                    if *spaces.entry(prefix).or_insert(value) != value {
                        return None;
                    }
                } else {
                    attributes.push(name);
                }
            }
            let closed = self.rest.strip_prefix('/');
            self.rest = closed.unwrap_or(self.rest).strip_prefix('>')?;
            if closed.is_none() {
                open.push(around);
            }
            out.push(match element.split_once(':') {
                Some((prefix, local)) => (*spaces.get(prefix)?, local),
                None => (around, element),
            });
            for name in attributes {
                let (prefix, local) = name.split_once(':')?;
                out.push((*spaces.get(prefix)?, local));
            }
        }
        (open.len() == 1).then_some(out)
    }

    /// What is next as a name, counted.
    fn name(&mut self) -> Option<&'a str> {
        self.read += 1;
        if self.read > XMP_NAMES_MAX {
            return None;
        }
        let end = self.rest.find(['=', '<', '>', '/', '"', '\'', ' ', '\t', '\r', '\n'])?;
        let (name, rest) = self.rest.split_at(end);
        self.rest = rest;
        (!name.is_empty()).then_some(name)
    }

    fn space(&mut self) {
        self.rest = self.rest.trim_start_matches([' ', '\t', '\r', '\n']);
    }
}

/// Photoshop's image resources ("8BIM", an id, a padded name, a size, padded data), read to their end: IPTC
/// without a place, no EXIF or XMP of their own, and a thumbnail (28 bytes, then the picture) that is `bare`
/// of one.
fn photoshop_names_no_place(resources: &[u8], bare: &mut dyn FnMut(&[u8]) -> bool) -> bool {
    let mut rest = resources;
    while let Some(after) = rest.strip_prefix(b"8BIM") {
        let Some(name) = after.get(2).map(|&length| 1 + usize::from(length)) else { return false };
        let data = 2 + name + (name & 1) + 4;
        let Some(size) = read_be(after, data - 4, 4, after.len()).map(|size| size as usize) else {
            return false;
        };
        let Some(body) = after.get(data..).and_then(|all| all.get(..size)) else { return false };
        let says = match [after[0], after[1]] {
            [0x04, 0x04] => !iptc_names_no_place(body),
            [0x04, 0x22..=0x24] => true,
            // Its kind, 0 for pixels or 1 for a JPEG, and how many bytes of one there are.
            [0x04, 0x09 | 0x0C] => {
                match (read_be(body, 0, 4, body.len()), read_be(body, 20, 4, body.len())) {
                    (Some(0), _) => false,
                    (Some(1), Some(length)) => {
                        let jpeg = body.get(28..).and_then(|all| all.get(..length as usize));
                        !jpeg.is_some_and(&mut *bare)
                    }
                    _ => true,
                }
            }
            _ => false,
        };
        if says {
            return false;
        }
        rest = after.get(data + size + (size & 1)..).unwrap_or_default();
    }
    rest.iter().all(|&byte| byte == 0)
}

fn iptc_names_no_place(records: &[u8]) -> bool {
    let mut rest = records;
    while let [0x1C, record, dataset, high, low, after @ ..] = rest {
        let size = usize::from(u16::from_be_bytes([*high, *low]));
        // An extended dataset (its size's top bit set) isn't read.
        if size >= 0x8000 || size > after.len() || (*record == 2 && size > 0 && IPTC_PLACES.contains(dataset))
        {
            return false;
        }
        rest = &after[size..];
    }
    rest.iter().all(|&byte| byte == 0)
}

// ---------------------------------------------------------------------------
// What it says
// ---------------------------------------------------------------------------

#[cfg(any(test, feature = "fuzzing"))]
pub(crate) fn info_of(bytes: &[u8]) -> PhotoInfo {
    described(look_at(bytes, READ_MAX))
}

/// Whether a picture that is at hand is known to name no place: all of it walked, however large, and all of
/// it known. Nor has any EXIF block in it, another beside the picture's own or a thumbnail's, a GPS directory,
/// though that says no more than how high it was.
pub(crate) fn names_no_place(bytes: &[u8]) -> bool {
    let found = look_at(bytes, u64::MAX - 1);
    found.clean && !found.has_gps
}

fn look_at(bytes: &[u8], most: u64) -> Found {
    let read = |offset: u64, length: u64| Ok(bytes[offset as usize..(offset + length) as usize].to_vec());
    look(&read, bytes.len() as u64, false, most).expect("memory never fails")
}

fn described(found: Found) -> PhotoInfo {
    let details = found.details.unwrap_or_default();
    // A HEIF's own crop and rotation are what is shown, whatever its EXIF says.
    let heif = !found.header.starts_with(&[0xFF, 0xD8]) && found.header.get(4..8) == Some(b"meta");
    let sideways = !heif && details.orientation >= 5;
    let size = stored_size(&found.header)
        .map(|(width, height)| if sideways { (height, width) } else { (width, height) });
    let image = |tag| text(&details.image, tag);
    let taken = [(0x9003, 0x9011), (0x9004, 0x9012)].into_iter().find_map(|(date, offset)| {
        Some((local_time(words(&details.camera, date)?)?, words(&details.camera, offset).and_then(zone)))
    });
    let place = match coordinates(&details.place, LATITUDE, LONGITUDE) {
        Some((latitude_e6, longitude_e6)) => PhotoPlace::At { latitude_e6, longitude_e6 },
        None if found.clean => PhotoPlace::None,
        None => PhotoPlace::Unread,
    };
    let destination = coordinates(&details.place, TO_LATITUDE, TO_LONGITUDE)
        .map(|(latitude_e6, longitude_e6)| PhotoPoint { latitude_e6, longitude_e6 });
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
        destination,
        off_map: details.other_datum,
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
pub(super) fn local_time(text: &[u8]) -> Option<String> {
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
fn coordinates(tags: &Tags, north: u16, east: u16) -> Option<(i32, i32)> {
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
    Some((side(north, *b"NS", 90.0)?, side(east, *b"EW", 180.0)?))
}

/// An image's size from its header: as stored, or for a HEIF as shown.
fn stored_size(file: &[u8]) -> Option<(u32, u32)> {
    let be16 = |at: usize| file.get(at..at + 2).map(|b| u32::from(u16::from_be_bytes([b[0], b[1]])));
    let be32 = |at: usize| file.get(at..at + 4).map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]));
    let (width, height) = if file.starts_with(b"\x89PNG") {
        let (kind, body) = png_chunks(file).into_iter().next()?;
        if kind != b"IHDR" || body.len() < 8 {
            return None;
        }
        (be32(16)?, be32(20)?)
    } else if file.starts_with(b"RIFF") {
        webp_size(file)?
    } else if file.starts_with(&[0xFF, 0xD8]) {
        (be16(9)?, be16(7)?)
    } else {
        heif_size(file)?
    };
    (width > 0 && height > 0).then_some((width, height))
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

/// The primary image's size as it is shown: its `ispe`, then its crop (`clap`) and its quarter turns (`irot`) in
/// the order `ipma` has them.
fn heif_size(file: &[u8]) -> Option<(u32, u32)> {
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
    let field = |(_, start, end): &HeifBox, at: usize, width| read_be(file, start + at, width, *end);
    let stored = found.iter().find(|property| &property.0 == b"ispe")?;
    let mut size = (field(stored, 4, 4)?, field(stored, 8, 4)?);
    for property in found {
        match &property.0 {
            // Four fractions, its width and height and where its middle is, all there and the whole of it inside
            // the picture; to the nearest pixel.
            b"clap" => {
                let side = |at, most: u64| {
                    let part = |at| field(property, at, 4).map(i128::from);
                    let (n, d) = (part(at)?, part(at + 4)?);
                    // How far its middle is from the picture's, either way.
                    let (off, by) = (i128::from(part(at + 16)? as u32 as i32), part(at + 20)?);
                    let inside = d > 0 && by > 0 && 2 * off.abs() * d <= by * (i128::from(most) * d - n);
                    let side = inside.then(|| (2 * n + d) / (2 * d)).filter(|&side| side >= 1)?;
                    u64::try_from(side).ok()
                };
                if let (Some(width), Some(height)) = (side(0, size.0), side(8, size.1)) {
                    size = (width, height);
                }
            }
            b"irot" if field(property, 0, 1).is_some_and(|turns| turns & 1 == 1) => size = (size.1, size.0),
            _ => {}
        }
    }
    Some((size.0 as u32, size.1 as u32))
}

#[cfg(test)]
mod tests;
