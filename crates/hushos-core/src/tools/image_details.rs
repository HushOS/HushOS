//! What an edited image keeps of its photo's details (docs/editing-design.md, section 2, "Location
//! and camera details"): the date, the camera and the place, in an EXIF block written here from a
//! list of tags, never the source's block with parts cut out. A camera's block embeds pictures of
//! the photo as it was taken (IFD1's thumbnail, the previews in a MakerNote), so whatever isn't on
//! the list, and every byte between the values, never reaches an edited image, whose crop or
//! redaction it would undo. XMP, IPTC and the rest aren't EXIF and are never read.
//!
//! Two steps, so nothing reads EXIF twice: `read` takes a block to its listed tags as checked, typed
//! values (`Details`), and `rebuilt` writes those as the block an edit keeps. Info shows the same
//! values (photo_info.rs).
//!
//! Both phones call it; the web's twin is apps/web/src/lib/images/details.ts, held to the same bytes
//! by e2e/fixtures/images/edit/details/details.json and fuzzed against it
//! (apps/web/src/lib/images/differential.ts --target details).

use crate::tools::image_convert::exif_block;

/// The largest block read: what a PNG, WebP or HEIF may hold past a JPEG's one segment.
const SOURCE_MAX: usize = 1024 * 1024;
/// The most entries a directory may have.
const ENTRIES_MAX: usize = 512;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    /// ASCII or Exif 3's UTF-8, to its first NUL, no control characters; `size` is the most bytes
    /// it takes written, its NUL included. A longer one is left out, never cut.
    Text,
    /// SHORT or LONG, exactly `size` of them.
    Whole,
    /// RATIONAL or SRATIONAL, exactly `size` of them.
    Ratio,
    /// BYTE, exactly `size` of them.
    Byte,
}

struct Kept {
    tag: u16,
    kind: Kind,
    size: u32,
}

const fn kept(tag: u16, kind: Kind, size: u32) -> Kept {
    Kept { tag, kind, size }
}

pub(crate) const COPYRIGHT: u16 = 0x8298;
pub(crate) const LATITUDE: u16 = 0x02;
pub(crate) const LONGITUDE: u16 = 0x04;
pub(crate) const TO_LATITUDE: u16 = 0x14;
pub(crate) const TO_LONGITUDE: u16 = 0x16;
const EXIF_POINTER: u16 = 0x8769;
const GPS_POINTER: u16 = 0x8825;

/// The tags kept, each directory's in order. Not here, and so never kept: IFD1 (the thumbnail),
/// MakerNote, UserComment and GPS's processing method and area (UNDEFINED, whatever an app put
/// there), anything that describes the source's own pixels (ColorSpace, YCbCrPositioning,
/// SubjectArea, the focal plane's resolution), ImageUniqueID, and any tag not known here.
const IMAGE: [Kept; 10] = [
    kept(0x010E, Kind::Text, 2048), // ImageDescription
    kept(0x010F, Kind::Text, 256),  // Make
    kept(0x0110, Kind::Text, 256),  // Model
    kept(0x011A, Kind::Ratio, 1),   // XResolution
    kept(0x011B, Kind::Ratio, 1),   // YResolution
    kept(0x0128, Kind::Whole, 1),   // ResolutionUnit
    kept(0x0131, Kind::Text, 256),  // Software
    kept(0x0132, Kind::Text, 32),   // DateTime
    kept(0x013B, Kind::Text, 1024), // Artist
    kept(COPYRIGHT, Kind::Text, 1024),
];

/// How the source's pixels are stored: read, never kept.
const ORIENTATION: [Kept; 1] = [kept(0x0112, Kind::Whole, 1)];

const CAMERA: [Kept; 41] = [
    kept(0x829A, Kind::Ratio, 1),  // ExposureTime
    kept(0x829D, Kind::Ratio, 1),  // FNumber
    kept(0x8822, Kind::Whole, 1),  // ExposureProgram
    kept(0x8827, Kind::Whole, 1),  // PhotographicSensitivity (ISO)
    kept(0x8830, Kind::Whole, 1),  // SensitivityType
    kept(0x8831, Kind::Whole, 1),  // StandardOutputSensitivity
    kept(0x8832, Kind::Whole, 1),  // RecommendedExposureIndex
    kept(0x8833, Kind::Whole, 1),  // ISOSpeed
    kept(0x9003, Kind::Text, 32),  // DateTimeOriginal
    kept(0x9004, Kind::Text, 32),  // DateTimeDigitized
    kept(0x9010, Kind::Text, 16),  // OffsetTime
    kept(0x9011, Kind::Text, 16),  // OffsetTimeOriginal
    kept(0x9012, Kind::Text, 16),  // OffsetTimeDigitized
    kept(0x9201, Kind::Ratio, 1),  // ShutterSpeedValue
    kept(0x9202, Kind::Ratio, 1),  // ApertureValue
    kept(0x9203, Kind::Ratio, 1),  // BrightnessValue
    kept(0x9204, Kind::Ratio, 1),  // ExposureBiasValue
    kept(0x9205, Kind::Ratio, 1),  // MaxApertureValue
    kept(0x9206, Kind::Ratio, 1),  // SubjectDistance
    kept(0x9207, Kind::Whole, 1),  // MeteringMode
    kept(0x9208, Kind::Whole, 1),  // LightSource
    kept(0x9209, Kind::Whole, 1),  // Flash
    kept(0x920A, Kind::Ratio, 1),  // FocalLength
    kept(0x9290, Kind::Text, 16),  // SubSecTime
    kept(0x9291, Kind::Text, 16),  // SubSecTimeOriginal
    kept(0x9292, Kind::Text, 16),  // SubSecTimeDigitized
    kept(0xA215, Kind::Ratio, 1),  // ExposureIndex
    kept(0xA217, Kind::Whole, 1),  // SensingMethod
    kept(0xA402, Kind::Whole, 1),  // ExposureMode
    kept(0xA403, Kind::Whole, 1),  // WhiteBalance
    kept(0xA404, Kind::Ratio, 1),  // DigitalZoomRatio
    kept(0xA405, Kind::Whole, 1),  // FocalLengthIn35mmFilm
    kept(0xA406, Kind::Whole, 1),  // SceneCaptureType
    kept(0xA407, Kind::Whole, 1),  // GainControl
    kept(0xA40C, Kind::Whole, 1),  // SubjectDistanceRange
    kept(0xA430, Kind::Text, 256), // CameraOwnerName
    kept(0xA431, Kind::Text, 256), // BodySerialNumber
    kept(0xA432, Kind::Ratio, 4),  // LensSpecification
    kept(0xA433, Kind::Text, 256), // LensMake
    kept(0xA434, Kind::Text, 256), // LensModel
    kept(0xA435, Kind::Text, 256), // LensSerialNumber
];

const PLACE: [Kept; 30] = [
    kept(0x00, Kind::Byte, 4), // GPSVersionID
    kept(0x01, Kind::Text, 8), // GPSLatitudeRef
    kept(LATITUDE, Kind::Ratio, 3),
    kept(0x03, Kind::Text, 8), // GPSLongitudeRef
    kept(LONGITUDE, Kind::Ratio, 3),
    kept(0x05, Kind::Byte, 1),  // GPSAltitudeRef
    kept(0x06, Kind::Ratio, 1), // GPSAltitude
    kept(0x07, Kind::Ratio, 3), // GPSTimeStamp
    kept(0x08, Kind::Text, 64), // GPSSatellites
    kept(0x09, Kind::Text, 8),  // GPSStatus
    kept(0x0A, Kind::Text, 8),  // GPSMeasureMode
    kept(0x0B, Kind::Ratio, 1), // GPSDOP
    kept(0x0C, Kind::Text, 8),  // GPSSpeedRef
    kept(0x0D, Kind::Ratio, 1), // GPSSpeed
    kept(0x0E, Kind::Text, 8),  // GPSTrackRef
    kept(0x0F, Kind::Ratio, 1), // GPSTrack
    kept(0x10, Kind::Text, 8),  // GPSImgDirectionRef
    kept(0x11, Kind::Ratio, 1), // GPSImgDirection
    kept(0x12, Kind::Text, 64), // GPSMapDatum
    kept(0x13, Kind::Text, 8),  // GPSDestLatitudeRef
    kept(TO_LATITUDE, Kind::Ratio, 3),
    kept(0x15, Kind::Text, 8), // GPSDestLongitudeRef
    kept(TO_LONGITUDE, Kind::Ratio, 3),
    kept(0x17, Kind::Text, 8),  // GPSDestBearingRef
    kept(0x18, Kind::Ratio, 1), // GPSDestBearing
    kept(0x19, Kind::Text, 8),  // GPSDestDistanceRef
    kept(0x1A, Kind::Ratio, 1), // GPSDestDistance
    kept(0x1D, Kind::Text, 32), // GPSDateStamp
    kept(0x1E, Kind::Whole, 1), // GPSDifferential
    kept(0x1F, Kind::Ratio, 1), // GPSHPositioningError
];

const BYTE: u16 = 1;
const ASCII: u16 = 2;
const SHORT: u16 = 3;
const LONG: u16 = 4;
const RATIONAL: u16 = 5;
const UNDEFINED: u16 = 7;
const SRATIONAL: u16 = 10;
/// Exif 3's own type for UTF-8 text.
const UTF8: u16 = 129;

/// The EXIF an edited image carries when its details are kept: the source's (JPEG, PNG, WebP or
/// HEIF, as `image_exif` finds it) rebuilt from the tags on the list above, with the orientation
/// upright and the pixel dimensions `width` by `height`, the result's. A TIFF structure for
/// `image_add_exif`, big-endian whatever the source's order. None when the source has none of them,
/// or a block that can't be read safely: a directory outside it, with more than 512 entries or
/// overlapping another (a cycle), or a block past 1 MiB. A value that isn't as the list has it (its
/// type, its count, its place in the block) is left out alone.
///
/// ```
/// assert_eq!(hushos_core::image_edit_exif(b"not an image".to_vec(), 4, 3), None);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_edit_exif(source: Vec<u8>, width: u32, height: u32) -> Option<Vec<u8>> {
    let source = zeroize::Zeroizing::new(source);
    details_of(&source, width, height)
}

pub(crate) fn details_of(source: &[u8], width: u32, height: u32) -> Option<Vec<u8>> {
    let details = read(&exif_block(source)?).filter(|details| !details.is_empty())?;
    Some(rebuilt(details, width, height))
}

/// A listed tag's value, checked against the list.
pub(crate) enum Value {
    /// Without its closing NUL; a copyright's two parts are parted by one.
    Text(Vec<u8>),
    /// The same, not all ASCII, from a field of Exif 3's UTF-8 type, which it keeps: written as ASCII,
    /// a reader would take its bytes for Latin-1.
    Utf8(Vec<u8>),
    Byte(Vec<u8>),
    Short(Vec<u16>),
    Long(Vec<u32>),
    Ratio(Vec<(u32, u32)>),
    SignedRatio(Vec<(i32, i32)>),
    /// ExifVersion's.
    Version([u8; 4]),
}

impl Value {
    /// As TIFF writes it: its type, its count and its bytes, big-endian.
    fn packed(&self) -> (u16, u32, Vec<u8>) {
        let (kind, count, bytes) = match self {
            Value::Text(text) => (ASCII, text.len() + 1, [text.as_slice(), &[0]].concat()),
            Value::Utf8(text) => (UTF8, text.len() + 1, [text.as_slice(), &[0]].concat()),
            Value::Byte(bytes) => (BYTE, bytes.len(), bytes.clone()),
            Value::Short(all) => (SHORT, all.len(), all.iter().flat_map(|n| n.to_be_bytes()).collect()),
            Value::Long(all) => (LONG, all.len(), all.iter().flat_map(|n| n.to_be_bytes()).collect()),
            Value::Ratio(all) => (
                RATIONAL,
                all.len(),
                all.iter().flat_map(|(n, d)| [n.to_be_bytes(), d.to_be_bytes()].concat()).collect(),
            ),
            Value::SignedRatio(all) => (
                SRATIONAL,
                all.len(),
                all.iter().flat_map(|(n, d)| [n.to_be_bytes(), d.to_be_bytes()].concat()).collect(),
            ),
            Value::Version(version) => (UNDEFINED, 4, version.to_vec()),
        };
        (kind, count as u32, bytes)
    }
}

pub(crate) type Tags = Vec<(u16, Value)>;

/// What a photo says of itself: the listed tags of IFD0 (`image`), the Exif directory (`camera`)
/// and the GPS one (`place`), each in tag order, and how its pixels are stored (`orientation`, 1 to
/// 8; 1 when it doesn't say), which an edit never keeps: its pixels are upright.
pub(crate) struct Details {
    pub image: Tags,
    pub camera: Tags,
    pub place: Tags,
    pub orientation: u16,
    /// Something in it may name a place that isn't in `place` (`Block::place_unread`).
    pub place_unread: bool,
    /// Its GPS directory has something in it, listed here or not: how high it was taken, say.
    pub has_gps: bool,
    /// The JPEG in IFD1: empty when it isn't in the block whole.
    pub thumbnail: Option<Vec<u8>>,
    /// Its GPS directory names a datum that isn't WGS 84, or that can't be read.
    pub other_datum: bool,
}

impl Default for Details {
    fn default() -> Self {
        Details {
            image: Vec::new(),
            camera: Vec::new(),
            place: Vec::new(),
            orientation: 1,
            place_unread: false,
            has_gps: false,
            thumbnail: None,
            other_datum: false,
        }
    }
}

impl Details {
    fn is_empty(&self) -> bool {
        self.image.is_empty() && self.camera.is_empty() && self.place.is_empty()
    }
}

struct Entry {
    tag: u16,
    kind: u16,
    count: u32,
    /// Where its value (or the value's offset) is in the block.
    at: usize,
}

struct Directory {
    start: usize,
    end: usize,
    entries: Vec<Entry>,
}

struct Block<'a> {
    bytes: &'a [u8],
    little: bool,
}

impl<'a> Block<'a> {
    fn open(bytes: &'a [u8]) -> Option<Self> {
        if !(8..=SOURCE_MAX).contains(&bytes.len()) {
            return None;
        }
        let little = bytes.starts_with(b"II*\0");
        (little || bytes.starts_with(b"MM\0*")).then_some(Block { bytes, little })
    }

    fn u16(&self, at: usize) -> Option<u16> {
        let b: [u8; 2] = self.bytes.get(at..at.checked_add(2)?)?.try_into().ok()?;
        Some(if self.little { u16::from_le_bytes(b) } else { u16::from_be_bytes(b) })
    }

    fn u32(&self, at: usize) -> Option<u32> {
        let b: [u8; 4] = self.bytes.get(at..at.checked_add(4)?)?.try_into().ok()?;
        Some(if self.little { u32::from_le_bytes(b) } else { u32::from_be_bytes(b) })
    }

    /// The directory at `start`, past the header and whole inside the block; its link to the next
    /// one (IFD1, the thumbnail's) is never read.
    fn directory(&self, start: u32) -> Option<Directory> {
        let start = start as usize;
        let count = usize::from(self.u16(start)?);
        let end = start.checked_add(2 + count * 12)?;
        if start < 8 || count > ENTRIES_MAX || end > self.bytes.len() {
            return None;
        }
        let entries = (0..count)
            .map(|index| {
                let at = start + 2 + index * 12;
                Some(Entry {
                    tag: self.u16(at)?,
                    kind: self.u16(at + 2)?,
                    count: self.u32(at + 4)?,
                    at: at + 8,
                })
            })
            .collect::<Option<Vec<_>>>()?;
        Some(Directory { start, end, entries })
    }

    /// The directory `tag` points at: an empty one where there is no pointer (or one of 0, TIFF's
    /// "none"); None where it can't be read.
    fn pointed(&self, from: &Directory, tag: u16) -> Option<Directory> {
        let none = Directory { start: 0, end: 0, entries: Vec::new() };
        let Some(entry) = from.entries.iter().find(|entry| entry.tag == tag) else { return Some(none) };
        // LONG, or TIFF's own IFD type.
        if !matches!(entry.kind, LONG | 13) || entry.count != 1 {
            return None;
        }
        match self.u32(entry.at)? {
            0 => Some(none),
            start => self.directory(start),
        }
    }

    /// Where an entry's value, `size` bytes, is in the block: in the entry when it fits its four,
    /// else where they point; None past the block.
    fn value(&self, entry: &Entry, size: usize) -> Option<usize> {
        let start = if size <= 4 { entry.at } else { self.u32(entry.at)? as usize };
        (start.checked_add(size)? <= self.bytes.len()).then_some(start)
    }

    /// The directory's values on the list, as the list has them, in the list's order. The first
    /// entry of a tag is the one read.
    fn keep(&self, from: &Directory, list: &[Kept]) -> Tags {
        list.iter()
            .filter_map(|kept| {
                let entry = from.entries.iter().find(|entry| entry.tag == kept.tag)?;
                let value = match kept.kind {
                    Kind::Text => self.text(entry, kept),
                    _ => self.numbers(entry, kept),
                };
                Some((kept.tag, value?))
            })
            .collect()
    }

    fn numbers(&self, entry: &Entry, kept: &Kept) -> Option<Value> {
        let size = match (kept.kind, entry.kind) {
            (Kind::Byte, BYTE) => 1,
            (Kind::Whole, SHORT) => 2,
            (Kind::Whole, LONG) => 4,
            (Kind::Ratio, RATIONAL | SRATIONAL) => 8,
            _ => return None,
        };
        if entry.count != kept.size {
            return None;
        }
        let at = self.value(entry, size * kept.size as usize)?;
        let each = || (0..kept.size as usize).map(move |index| at + index * size);
        let pair = |at: usize| Some((self.u32(at)?, self.u32(at + 4)?));
        Some(match entry.kind {
            BYTE => Value::Byte(self.bytes[at..at + size * kept.size as usize].to_vec()),
            SHORT => Value::Short(each().map(|at| self.u16(at)).collect::<Option<_>>()?),
            LONG => Value::Long(each().map(|at| self.u32(at)).collect::<Option<_>>()?),
            RATIONAL => Value::Ratio(each().map(pair).collect::<Option<_>>()?),
            _ => Value::SignedRatio(
                each().map(|at| pair(at).map(|(n, d)| (n as i32, d as i32))).collect::<Option<_>>()?,
            ),
        })
    }

    /// A text to its first NUL (a copyright to its second: the photographer's, then the editor's),
    /// so nothing after it comes along.
    fn text(&self, entry: &Entry, kept: &Kept) -> Option<Value> {
        if !matches!(entry.kind, ASCII | UTF8) {
            return None;
        }
        let count = entry.count as usize;
        let at = self.value(entry, count)?;
        let mut parts = self.bytes[at..at + count].split(|&byte| byte == 0);
        let mut text = parts.next().filter(|text| !text.is_empty())?.to_vec();
        if kept.tag == COPYRIGHT {
            if let Some(editor) = parts.next().filter(|text| !text.is_empty()) {
                text.push(0);
                text.extend_from_slice(editor);
            }
        }
        let control = |byte: &u8| matches!(byte, 1..=8 | 11 | 12 | 14..=31 | 127);
        if text.len() >= kept.size as usize || text.iter().any(control) {
            return None;
        }
        // A field of Exif 3's type that is all ASCII is written as ASCII, which every reader reads; a
        // field typed ASCII keeps its type and its bytes whatever they are, as its readers knew it.
        Some(if entry.kind == UTF8 && !text.is_ascii() { Value::Utf8(text) } else { Value::Text(text) })
    }
}

impl Block<'_> {
    /// Where the directory after `from` is; 0, TIFF's "none", for a block that ends before it says.
    fn next(&self, from: &Directory) -> u32 {
        self.u32(from.end).unwrap_or(0)
    }

    /// The JPEG IFD1 points at (JPEGInterchangeFormat and its length): empty when it isn't in the block whole.
    fn thumbnail(&self, first: &Directory) -> Option<Vec<u8>> {
        let second =
            Some(self.next(first)).filter(|&start| start != 0).and_then(|start| self.directory(start))?;
        let value = |tag| {
            let entry = second.entries.iter().find(|entry| entry.tag == tag)?;
            Some(if entry.kind == LONG && entry.count == 1 { self.u32(entry.at) } else { None })
        };
        let (start, length) = (value(0x0201)?, value(0x0202).flatten());
        let whole = start.zip(length).and_then(|(start, length)| {
            let start = start as usize;
            self.bytes.get(start..start.checked_add(length as usize)?)
        });
        Some(whole.unwrap_or_default().to_vec())
    }

    /// Whether the GPS directory names a datum its coordinates are in that isn't a map's, WGS 84: not where it
    /// says none, as most don't, and not for the ways that one is written.
    fn other_datum(&self, gps: &Directory) -> bool {
        gps.entries.iter().find(|entry| entry.tag == 0x12).is_some_and(|entry| {
            let count = entry.count as usize;
            let text = (entry.kind == ASCII && count <= 64).then_some(entry);
            let name: Option<Vec<u8>> = text.and_then(|entry| self.value(entry, count)).map(|at| {
                let name = self.bytes[at..at + count].iter().take_while(|&&byte| byte != 0);
                name.filter(|byte| !matches!(byte, b' ' | b'-' | b'_' | b'.'))
                    .map(u8::to_ascii_uppercase)
                    .collect()
            });
            let same = [b"".as_slice(), b"WGS84", b"WGS1984", b"WORLDGEODETICSYSTEM1984", b"EPSG:4326"];
            !name.is_some_and(|name| same.contains(&name.as_slice()))
        })
    }

    /// Whether a place may be somewhere in the block besides `place`, the GPS directory's values as the
    /// list has them: a latitude or longitude that isn't, the area's name, a tag of that directory not
    /// known, a second directory for the first one's, a whole XMP, IPTC or Photoshop block in a tag,
    /// directories of further pictures, or
    /// a maker's note that may name one (`note_names_place`).
    fn place_unread(&self, [first, exif, gps]: [&Directory; 3], place: &Tags) -> bool {
        let others = |tag: u16| matches!(tag, 0x014A | 0x02BC | 0x83BB | 0x8649 | GPS_POINTER);
        let twice = |tag: u16| first.entries.iter().filter(|entry| entry.tag == tag).count() > 1;
        // IFD1, the thumbnail's, and whatever it links to.
        let thumbnail = self.next(first) != 0
            && self.directory(self.next(first)).is_none_or(|second| {
                self.next(&second) != 0
                    || second.entries.iter().any(|entry| others(entry.tag) || entry.tag == EXIF_POINTER)
            });
        let note = |entry: &Entry| {
            let at = self.u32(entry.at).map_or(0, |at| at as usize);
            entry.tag == 0x927C
                && self.bytes.get(at..).is_some_and(|note| {
                    note_names_place(&note[..note.len().min(entry.count as usize)], self.little)
                })
        };
        thumbnail
            || twice(GPS_POINTER)
            || twice(EXIF_POINTER)
            || first.entries.iter().any(|entry| others(entry.tag) && entry.tag != GPS_POINTER)
            || exif.entries.iter().any(|entry| others(entry.tag) || note(entry))
            || gps.entries.iter().any(|entry| match entry.tag {
                LATITUDE | LONGITUDE | TO_LATITUDE | TO_LONGITUDE => {
                    !place.iter().any(|(tag, _)| *tag == entry.tag)
                }
                // How the place was found, "GPS" or "CELLID", is no place; the area's name is.
                0x1C => true,
                tag => tag > 0x1F,
            })
    }
}

/// Whether a maker's note may name a place: the travel mode's of a Panasonic, or a Leica made as one, the
/// nearest known place of a Nikon with GPS and the names of a Samsung camera's. By the tag alone: where its value is
/// differs by model. One of theirs that can't be read may; any other maker's note is taken to name none, since
/// every camera writes one and nothing would be without a warning.
fn note_names_place(note: &[u8], little: bool) -> bool {
    let named = |at: usize, little: bool, places: &[u16]| {
        let block = Block { bytes: note, little };
        let Some(count) = block.u16(at).map(usize::from) else { return true };
        if count > ENTRIES_MAX || at + 2 + count * 12 > note.len() {
            return true;
        }
        (0..count).any(|index| block.u16(at + 2 + index * 12).is_some_and(|tag| places.contains(&tag)))
    };
    const TRAVEL: [u16; 6] = [0x67, 0x69, 0x6B, 0x6D, 0x6F, 0x80];
    const CAMERA_NAMES: [u16; 2] = [0x30, 0x31];
    if note.starts_with(b"Panasonic") {
        return named(12, little, &TRAVEL);
    }
    if note.starts_with(b"LEICA\0\0\0") {
        return named(8, little, &TRAVEL);
    }
    if note.starts_with(b"LEICA CAMERA AG\0") {
        return named(18, little, &TRAVEL);
    }
    if note.starts_with(b"Nikon\0\x02") {
        // A block of its own, with its own order.
        let own = note.get(10..).and_then(Block::open);
        return own
            .and_then(|own| own.u32(4).map(|at| (at as usize, own.little)))
            .is_none_or(|(at, little)| at.checked_add(10).is_none_or(|at| named(at, little, &[0x39])));
    }
    // Its first entry, a version of "0100", tells it from others that begin with a directory.
    match note.get(2..14) {
        Some(b"\x01\0\x07\0\x04\0\0\x000100") => named(0, true, &CAMERA_NAMES),
        Some(b"\0\x01\0\x07\0\0\0\x040100") => named(0, false, &CAMERA_NAMES),
        _ => false,
    }
}

fn overlap(a: &Directory, b: &Directory) -> bool {
    a.start < b.end && b.start < a.end
}

/// A block's listed tags (there may be none), or None when it can't be read safely.
pub(crate) fn read(tiff: &[u8]) -> Option<Details> {
    let block = Block::open(tiff)?;
    let first = block.directory(block.u32(4)?)?;
    let exif = block.pointed(&first, EXIF_POINTER)?;
    let gps = block.pointed(&first, GPS_POINTER)?;
    // A directory that is, or runs into, another: a cycle, or a block made to be read two ways.
    if overlap(&first, &exif) || overlap(&first, &gps) || overlap(&exif, &gps) {
        return None;
    }
    let orientation = match block.keep(&first, &ORIENTATION).first() {
        Some((_, Value::Short(stored))) if (1..=8).contains(&stored[0]) => stored[0],
        _ => 1,
    };
    let mut details = Details {
        orientation,
        place_unread: false,
        has_gps: !gps.entries.is_empty(),
        thumbnail: block.thumbnail(&first),
        other_datum: block.other_datum(&gps),
        image: block.keep(&first, &IMAGE),
        camera: block.keep(&exif, &CAMERA),
        place: block.keep(&gps, &PLACE),
    };
    details.place_unread = block.place_unread([&first, &exif, &gps], &details.place);
    // A version alone says nothing of a place.
    if details.place.iter().all(|(tag, _)| *tag == 0) {
        details.place.clear();
    }
    Some(details)
}

/// The details as the block an edited image of `width` by `height` carries.
fn rebuilt(details: Details, width: u32, height: u32) -> Vec<u8> {
    let Details { mut image, mut camera, place, .. } = details;
    image.push((0x0112, Value::Short(vec![1]))); // Orientation: upright, as the pixels are
                                                 // ExifVersion: 3.0 only where a field has the type it brought.
    let utf8 = image.iter().chain(&camera).chain(&place).any(|(_, value)| matches!(value, Value::Utf8(_)));
    camera.push((0x9000, Value::Version(if utf8 { *b"0300" } else { *b"0232" })));
    camera.push((0xA002, Value::Long(vec![width]))); // PixelXDimension
    camera.push((0xA003, Value::Long(vec![height]))); // PixelYDimension
    camera.sort_by_key(|(tag, _)| *tag);
    // The Exif and GPS directories start where IFD0 and its values end, their pointers (12 bytes each) included.
    let pointers = if place.is_empty() { 12 } else { 24 };
    let camera_at = 8 + length(&image) + pointers;
    image.push((EXIF_POINTER, Value::Long(vec![camera_at])));
    if !place.is_empty() {
        image.push((GPS_POINTER, Value::Long(vec![camera_at + length(&camera)])));
    }
    image.sort_by_key(|(tag, _)| *tag);
    let mut out = b"MM\0*\0\0\0\x08".to_vec();
    write(&mut out, &image);
    write(&mut out, &camera);
    if !place.is_empty() {
        write(&mut out, &place);
    }
    out
}

/// A value's bytes after its directory, at an even length; none when it fits its entry.
fn outside(size: usize) -> u32 {
    if size > 4 {
        (size + (size & 1)) as u32
    } else {
        0
    }
}

/// A directory with its values as `write` lays them out.
fn length(tags: &Tags) -> u32 {
    6 + tags.iter().map(|(_, value)| 12 + outside(value.packed().2.len())).sum::<u32>()
}

/// A directory at the end of `out`: its entries, no next directory, then the values that don't fit
/// in their entries, in order.
fn write(out: &mut Vec<u8>, tags: &Tags) {
    let mut at = out.len() as u32 + 6 + 12 * tags.len() as u32;
    let mut after = Vec::new();
    out.extend_from_slice(&(tags.len() as u16).to_be_bytes());
    for (tag, value) in tags {
        let (kind, count, mut bytes) = value.packed();
        out.extend_from_slice(&tag.to_be_bytes());
        out.extend_from_slice(&kind.to_be_bytes());
        out.extend_from_slice(&count.to_be_bytes());
        if bytes.len() > 4 {
            out.extend_from_slice(&at.to_be_bytes());
            at += outside(bytes.len());
            bytes.resize(bytes.len() + (bytes.len() & 1), 0);
            after.append(&mut bytes);
        } else {
            bytes.resize(4, 0);
            out.append(&mut bytes);
        }
    }
    out.extend_from_slice(&[0; 4]);
    out.append(&mut after);
}

#[cfg(test)]
mod tests;
