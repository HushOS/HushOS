//! What a new file's record says of it (docs/photos-design.md 5.2), for the phones: from its own bytes
//! alone, as Info reads them. The web's twin is apps/web/src/lib/images/photo-value.ts; both are held to
//! e2e/fixtures/images/said.json. A video's header is read here alone (video_info.rs): the web takes
//! its length from its media library, and not yet when or where it was made. The fingerprint is the
//! app's to add, with the hash its phone has.

use std::sync::Arc;

use crate::drive::photo::{PhotoDetails, PhotoKind, PhotoPair, PhotoSpot, PhotoTaken, PHOTO_ATTRIBUTE};
use crate::primitives::error::CoreResult;
use crate::tools::photo_info::{by_range, local_time, photo_info_local, PhotoInfo, PhotoPlace};
use crate::tools::tools::{LocalSource, RunControl};
use crate::tools::video_info::{video_info, VideoInfo};

const PICTURES: &str = "png jpg jpeg gif webp avif bmp svg ico heic heif hif jpe jfif jxl tif tiff psd dng \
    cr2 cr3 crw nef nrw arw srf sr2 raf orf rw2 pef srw x3f raw rwl iiq 3fr erf";
const VIDEOS: &str = "mp4 m4v webm mov ogv avi mkv 3gp 3g2 mts m2ts mpg mpeg wmv flv";
/* A transport stream's type is TypeScript's too, so it says nothing by itself. */
const TRANSPORT_STREAM: [&str; 2] = ["video/mp2t", "video/vnd.dlna.mpeg-tts"];

/// The name the value goes by in a file's attributes. Whatever is there belongs to the bytes it was
/// sealed for: a new version, or a copy that is another object, never takes it along.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_attribute() -> String {
    PHOTO_ATTRIBUTE.to_owned()
}

/// What is said of a file nobody read, or whose bytes changed on the way: its kind, by its name and type.
/// It errs towards "not known": of an unnamed type, only a picture's or a video's name says anything.
///
/// ```
/// use hushos_core::{photo_unread, PhotoKind, PhotoSpot};
/// let said = photo_unread("IMG_1.HEIC".into(), None);
/// assert_eq!((said.kind, said.place), (PhotoKind::Picture, PhotoSpot::Unknown));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_unread(name: String, mime: Option<String>) -> PhotoDetails {
    PhotoDetails {
        kind: kind_of(&name, &mime.unwrap_or_default().to_lowercase()),
        edited: false,
        taken: PhotoTaken::Unknown,
        place: PhotoSpot::Unknown,
        length_ms: None,
        pair: PhotoPair::Unknown,
        fingerprint: None,
    }
}

/// What a picture's or a video's own bytes say of it: when, where, and how long a video plays. Of anything
/// else, only its kind. Fails as a read fails, or as the run ended. A video may name a place where it isn't
/// looked for, so it is never said to have none. A RAW, and a video that is no MP4, MOV or 3GP, isn't read yet.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_read(
    name: String,
    mime: Option<String>,
    source: Arc<dyn LocalSource>,
    control: Arc<RunControl>,
) -> CoreResult<PhotoDetails> {
    let said = photo_unread(name, mime);
    match said.kind {
        PhotoKind::Picture => {
            let info = photo_info_local(source, control)?;
            Ok(PhotoDetails { taken: taken_of(&info), place: place_of(&info), ..said })
        }
        PhotoKind::Video => {
            let info = video_info(&by_range(&*source, &control), source.size())?;
            let place = info.place.map_or(PhotoSpot::Unknown, |(latitude_e6, longitude_e6)| PhotoSpot::At {
                latitude_e6,
                longitude_e6,
            });
            Ok(PhotoDetails { taken: made_of(&info), place, length_ms: info.length_ms, ..said })
        }
        _ => Ok(said),
    }
}

/// `read`, of a copy in another drive, with what the original's value says where the copy's bytes weren't
/// read for it. Only for a value of one's own. Never its place, since whoever sealed it may have said there
/// is none; nor its pair, which names a file of the folder it left; nor its fingerprint.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_copied(read: PhotoDetails, original: PhotoDetails) -> PhotoDetails {
    PhotoDetails {
        kind: if read.kind == PhotoKind::Unknown { original.kind } else { read.kind },
        edited: read.edited || original.edited,
        taken: if read.taken == PhotoTaken::Unknown { original.taken } else { read.taken },
        length_ms: read.length_ms.or(original.length_ms),
        ..read
    }
}

pub(crate) fn kind_of(name: &str, mime: &str) -> PhotoKind {
    // A name that only begins with a dot has no extension.
    let extension = match name.rfind('.') {
        Some(at) if at > 0 => name[at + 1..].to_lowercase(),
        _ => String::new(),
    };
    let named = |list: &str| list.split_whitespace().any(|one| one == extension);
    let video = mime.starts_with("video/");
    if mime.starts_with("image/") || named(PICTURES) {
        PhotoKind::Picture
    } else if named(VIDEOS) || (video && !TRANSPORT_STREAM.contains(&mime)) {
        PhotoKind::Video
    } else if video || mime.is_empty() {
        PhotoKind::Unknown
    } else {
        PhotoKind::Other
    }
}

/* The reader doesn't say whether it read all there is, so no time found is not "it has none". */
fn taken_of(info: &PhotoInfo) -> PhotoTaken {
    let Some(at) = info.taken.as_deref().and_then(millis) else { return PhotoTaken::Unknown };
    match info.taken_offset.as_deref().and_then(minutes) {
        Some(offset_minutes) => PhotoTaken::Local { at, offset_minutes },
        None => PhotoTaken::LocalNoOffset { at },
    }
}

fn place_of(info: &PhotoInfo) -> PhotoSpot {
    match info.place {
        PhotoPlace::None => PhotoSpot::None,
        // In another map's datum the same numbers are somewhere else.
        PhotoPlace::At { latitude_e6, longitude_e6 } if !info.off_map => {
            PhotoSpot::At { latitude_e6, longitude_e6 }
        }
        _ => PhotoSpot::Unknown,
    }
}

/* Apple's date says what the clock there said, and a video that was sent on often keeps it; the header's may be the copy's. */
fn made_of(info: &VideoInfo) -> PhotoTaken {
    let there = info.made_there.as_deref().and_then(clock);
    there.or(info.made.map(|at| PhotoTaken::Utc { at })).unwrap_or(PhotoTaken::Unknown)
}

/* "2026-11-30T16:20:05+0100", with a colon or without, and parts of a second before it, of which the thousandths
 * are kept; "Z" says the moment and nothing of the clock. */
fn clock(text: &[u8]) -> Option<PhotoTaken> {
    let (day, rest) = text.trim_ascii_end().split_at_checked(10)?;
    let (time, zone) = rest.strip_prefix(b"T")?.split_at_checked(8)?;
    let (part, zone) = match zone.strip_prefix(b".") {
        Some(rest) => rest.split_at(rest.iter().take_while(|byte| byte.is_ascii_digit()).count()),
        None => (&b"0"[..], zone),
    };
    if part.is_empty() {
        return None;
    }
    let part = (0..3).fold(0, |sum, at| sum * 10 + part.get(at).map_or(0, |&byte| i64::from(byte - b'0')));
    let at = millis(&local_time(&[day, b" ", time].concat())?)? + part;
    Some(match *zone {
        [] => PhotoTaken::LocalNoOffset { at },
        [b'Z'] => PhotoTaken::Utc { at },
        [sign @ (b'+' | b'-'), a, b, c, d] | [sign @ (b'+' | b'-'), a, b, b':', c, d] => {
            let digit = |byte: u8| byte.is_ascii_digit().then(|| i16::from(byte - b'0'));
            let (hours, minutes) = (digit(a)? * 10 + digit(b)?, digit(c)? * 10 + digit(d)?);
            let all = hours * 60 + minutes;
            if hours > 14 || minutes > 59 {
                return None;
            }
            PhotoTaken::Local { at, offset_minutes: if sign == b'-' { -all } else { all } }
        }
        _ => return None,
    })
}

/// "2026-11-30T16:20:05.000Z", as the server writes a time, in milliseconds since 1970.
pub(crate) fn utc_moment(text: &str) -> Option<i64> {
    match clock(text.as_bytes())? {
        PhotoTaken::Utc { at } => Some(at),
        _ => None,
    }
}

/* "2026-11-30T16:20:05", a time there is (photo_info reads no other), as if it were UTC, in milliseconds. */
fn millis(local: &str) -> Option<i64> {
    let numbers = local.split(['-', 'T', ':']).map(|part| part.parse().ok()).collect::<Option<Vec<i64>>>()?;
    let [year, month, day, hour, minute, second] = <[i64; 6]>::try_from(numbers).ok()?;
    // Days since 1 January 1970, counted in years that begin in March.
    let year = if month <= 2 { year - 1 } else { year };
    let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let days = year * 365 + year / 4 - year / 100 + year / 400 + of_year - 719_468;
    Some((days * 86_400 + hour * 3600 + minute * 60 + second) * 1000)
}

/* "+01:00", in minutes. */
fn minutes(offset: &str) -> Option<i16> {
    let (hours, minutes) = offset.get(1..)?.split_once(':')?;
    let all = hours.parse::<i16>().ok()? * 60 + minutes.parse::<i16>().ok()?;
    Some(if offset.starts_with('-') { -all } else { all })
}

#[cfg(test)]
mod tests;
