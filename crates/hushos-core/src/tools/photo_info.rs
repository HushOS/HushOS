//! Photo details in Info (docs/editing-design.md, "As built: photo details in Info"): when, where and
//! with what a JPEG, PNG, WebP or HEIF was taken, for the phones. The web's twin is
//! apps/web/src/lib/images/photo-info.ts, held to the same values by
//! e2e/fixtures/images/info/info.json and fuzzed against it (apps/web/src/lib/images/differential.ts
//! --target details).
//!
//! Read by range: the container is walked by its own lengths, and only its metadata kept. A photo is
//! said to name no place only when all of it was walked and all of it is known (`Walk::clean`), which
//! takes a JPEG without one to its last byte; anything else may name one. EXIF itself is read by
//! image_details.rs's `read`, as an edit reads it, and XMP's places are image_edit.rs's.

use std::sync::Arc;

use crate::primitives::error::CoreResult;
use crate::tools::archive::LocalSource;
use crate::tools::image_convert::{heif_boxes, heif_metadata, png_chunks, read_be, HeifBox};
use crate::tools::image_details::{
    read, Details, Tags, Value, COPYRIGHT, LATITUDE, LONGITUDE, TO_LATITUDE, TO_LONGITUDE,
};
use crate::tools::image_edit::{is_xmp, xmp_location, IPTC_PLACES};
use crate::tools::tools::{RunControl, VersionReader};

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
}

/// A photo's details, read through `reader` by range. Fails as a read fails (offline, the run ended);
/// a file that isn't a photo, or whose metadata can't be read, has none, and may name a place.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_info(reader: Arc<VersionReader>) -> CoreResult<PhotoInfo> {
    Ok(described(look(&|offset, length| reader.read_at(offset, length), reader.size())?))
}

/// The same of a copy this phone keeps, under `control`: no key and no network.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_info_local(source: Arc<dyn LocalSource>, control: Arc<RunControl>) -> CoreResult<PhotoInfo> {
    let read = |offset, length| {
        control.check()?;
        source.read_at(offset, length).map_err(|error| crate::primitives::error::input(error.to_string()))
    };
    Ok(described(look(&read, source.size())?))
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
}

/// What the walk found.
struct Found {
    header: Vec<u8>,
    details: Option<Details>,
    clean: bool,
}

fn look(read: Read, size: u64) -> CoreResult<Found> {
    let window = Window { read, size, start: 0, bytes: Vec::new(), spent: 0 };
    let mut walk =
        Walk { window, header: Vec::new(), has_exif: false, details: None, extended: None, clean: true };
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
    if !ended || walk.window.spent > READ_MAX {
        walk.unknown();
    }
    Ok(Found { header: walk.header, details: walk.details, clean: walk.clean })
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

    /// An EXIF block: the picture's `own`, or another one beside it, whose place isn't this picture's.
    fn exif(&mut self, tiff: &[u8], own: bool) {
        let Some(details) = read(tiff) else {
            self.has_exif |= own;
            return self.unknown();
        };
        let has = |tag| number(&details.place, tag).is_some();
        let unread = [(LATITUDE, LONGITUDE), (TO_LATITUDE, TO_LONGITUDE)].into_iter().any(|(north, east)| {
            (has(north) || has(east)) && (!own || coordinates(&details.place, north, east).is_none())
        });
        if unread || details.place_unread {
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

    /// Whether reading on can't change what is said of the place.
    fn decided(&self) -> bool {
        let there = |details: &Details| coordinates(&details.place, LATITUDE, LONGITUDE).is_some();
        !self.clean || self.details.as_ref().is_some_and(there)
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
                    at = self.window.past_zeros(at + 2)?;
                    if at == self.window.size {
                        return Ok(true);
                    }
                    if self.window.get(at, 3)? != Some(&[0xFF, 0xD8, 0xFF]) {
                        return Ok(false);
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
            0xE0 if named(&[b"JFIF\0", b"JFXX\0"]) => {}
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
            0xEC if named(&[b"Ducky"]) => {}
            0xED if named(&[b"Adobe_CM\0"]) => {}
            0xED if named(&[b"Photoshop 3.0\0"]) => {
                if !self.item(at + 14, length - 14)?.is_some_and(|body| photoshop_names_no_place(&body)) {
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

    /// Every chunk, by its length: what it says may be after its pixels, which many encoders write in
    /// chunks of a few KiB, so such a file is read whole and one of a single chunk isn't.
    fn png(&mut self) -> CoreResult<bool> {
        let mut at = 8;
        for _ in 0..STEPS_MAX {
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

/// A HEIF's items that are pictures, or put together of them.
const HEIF_PICTURES: [&[u8; 4]; 9] =
    [b"hvc1", b"hev1", b"av01", b"avc1", b"vvc1", b"jpeg", b"grid", b"iovl", b"iden"];

/// A HEIF's boxes in `meta`, and the properties of its pictures, that hold no words.
const HEIF_PLAIN: [&[u8; 4]; 10] =
    [b"hdlr", b"pitm", b"iinf", b"iloc", b"iref", b"iprp", b"idat", b"dinf", b"grpl", b"free"];
const HEIF_PROPERTIES: [&[u8; 4]; 21] = [
    b"hvcC", b"av1C", b"avcC", b"vvcC", b"jpgC", b"ispe", b"pixi", b"colr", b"irot", b"imir", b"clap",
    b"pasp", b"auxC", b"clli", b"mdcv", b"amve", b"cclv", b"rloc", b"lsel", b"a1lx", b"a1op",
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

/// The namespaces XMP is written with that hold no place but the properties `xmp_location` looks for,
/// each with those below it: another may call a place anything.
const XMP_KNOWN: [&str; 22] = [
    "adobe:ns:meta/",
    "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
    "http://purl.org/dc/elements/1.1/",
    "http://ns.adobe.com/xap/1.0/",
    "http://ns.adobe.com/xmp/note/",
    "http://ns.adobe.com/tiff/1.0/",
    "http://ns.adobe.com/exif/1.0/",
    "http://cipa.jp/exif/1.0/",
    "http://ns.adobe.com/photoshop/1.0/",
    "http://ns.adobe.com/camera-raw-settings/1.0/",
    "http://ns.adobe.com/lightroom/1.0/",
    "http://ns.adobe.com/pdf/1.3/",
    "http://ns.adobe.com/hdr-gain-map/1.0/",
    "http://ns.adobe.com/HDRGainMap/1.0/",
    "http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/",
    "http://iptc.org/std/Iptc4xmpExt/2008-02-29/",
    "http://ns.useplus.org/ldf/xmp/1.0/",
    "http://ns.google.com/photos/1.0/",
    "http://ns.google.com/photos/dd/1.0/",
    "http://ns.apple.com/",
    "http://www.metadataworkinggroup.com/schemas/regions/",
    "http://ns.microsoft.com/photo/1.",
];

/// An XMP packet that can be read, says nothing of a place and is written with nothing unknown.
fn xmp_names_no_place(packet: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(packet) else { return false };
    let known = |address: &str| XMP_KNOWN.iter().any(|known| address.starts_with(known));
    // Every namespace it declares: `xmlns:name="address"`.
    let declared = text.split("xmlns").skip(1).all(|after| {
        let Some((name, value)) = after.split_once('=') else { return false };
        let value = value.trim_start_matches([' ', '\t', '\r', '\n']);
        let quote = value.chars().next().filter(|quote| matches!(quote, '"' | '\''));
        let address = quote.and_then(|quote| value[1..].split_once(quote));
        !name.contains(['<', '>', '"', '\'']) && address.is_some_and(|(address, _)| known(address))
    });
    is_xmp(packet) && declared && !text.contains("<!") && !xmp_location(packet)
}

/// Photoshop's image resources ("8BIM", an id, a padded name, a size, padded data), read to their end: IPTC
/// without a place, and no EXIF or XMP of their own.
fn photoshop_names_no_place(resources: &[u8]) -> bool {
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
    let read = |offset: u64, length: u64| Ok(bytes[offset as usize..(offset + length) as usize].to_vec());
    described(look(&read, bytes.len() as u64).expect("memory never fails"))
}

fn described(found: Found) -> PhotoInfo {
    let heif = found.header.get(4..8) == Some(b"meta");
    let details = found.details.unwrap_or_default();
    let size = stored_size(&found.header).map(|(width, height, turned)| {
        // A HEIF's own rotation is what is shown, whatever its EXIF says.
        let sideways = if heif { turned } else { details.orientation >= 5 };
        if sideways {
            (height, width)
        } else {
            (width, height)
        }
    });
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
