//! What a phone's video says of itself in its header (docs/photos-design.md 5.2): how long it plays, when it
//! was made and where. MP4, MOV, M4V and 3GP, which are all one container; of any other nothing is known.
//!
//! These files come from strangers. Boxes are walked by range from one to the next, at levels that are fixed
//! here (the file, `moov`, what is in it, an entry of `ilst`), so nothing nests deeper than that; no length
//! the file claims is allocated or believed before it fits what holds it; and both the boxes and the bytes
//! read have a limit. Whatever is odd isn't known.

use crate::primitives::error::CoreResult;
use crate::tools::image_convert::read_be;
use crate::tools::photo_info::{Read, Window};

/// The most read of one file, as on the web (video-length.ts).
const READ_MAX: u64 = 8 * 1024 * 1024;
/// The most boxes, and names of `keys`, walked in one file.
const BOXES_MAX: usize = 4096;
/// The longest text read: a date, or a place.
const TEXT_MAX: u64 = 256;
/// From 1 January 1904, which a header counts from, to 1970; and to the year 10000.
const TO_1970: u64 = 2_082_844_800;
const TO_10000: u64 = TO_1970 + 253_402_300_800;

const MADE: &[u8] = b"com.apple.quicktime.creationdate";
const PLACE: &[u8] = b"com.apple.quicktime.location.ISO6709";
/// What an iPhone, iPad or Mac calls the tracks of every video it writes: "Core Media Video".
const APPLE: &[u8] = b"Core Media ";

/// In millionths of a degree, latitude first.
type Point = (i32, i32);

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct VideoInfo {
    /// To the end of the last of its tracks, in milliseconds; never 0.
    pub length_ms: Option<u32>,
    /// Apple's own date as it stands there, by the clock there: "2026-11-30T16:20:05+0100".
    pub made_there: Option<Vec<u8>>,
    /// The header's date, in milliseconds since 1970; none where it is only when the file was written.
    pub made: Option<i64>,
    pub place: Option<Point>,
}

/// Fails as a read fails. A file that is no such video, or is cut before its header, says nothing.
pub(crate) fn video_info(read: Read, size: u64) -> CoreResult<VideoInfo> {
    let mut header = Header { window: Window::new(read, size, READ_MAX), boxes: 0 };
    let ([moov], _) = header.find(Span { from: 0, end: size }, [b"moov"])?;
    let Some(moov) = moov else { return Ok(VideoInfo::default()) };
    let ([mvhd, mvex, trak, meta, udta], whole) =
        header.find(moov, [b"mvhd", b"mvex", b"trak", b"meta", b"udta"])?;
    let mut said = VideoInfo::default();
    if let Some(mvhd) = mvhd {
        let (made, scale, length) = header.movie(mvhd)?;
        said.made = made;
        // One in pieces says its length elsewhere, or not at all; and it may be one where the walk was cut short.
        let length = match mvex {
            Some(mvex) => header.pieces(mvex)?,
            None => length.filter(|_| whole),
        };
        said.length_ms = length.and_then(|length| milliseconds(length, scale));
    }
    // Apple's list stands in `moov`; a tool that made the file again may have put it in `udta`. An MP4 of
    // Apple's has neither, but `date` and `loci` there, where Android's place is too.
    let ([other, android, date, place], _) = match udta {
        Some(udta) => header.find(udta, [b"meta", b"\xA9xyz", b"date", b"loci"])?,
        None => ([None; 4], true),
    };
    for meta in [meta, other].into_iter().flatten() {
        let (made_there, place) = header.apple(meta)?;
        said.made_there = said.made_there.or(made_there);
        said.place = said.place.or(place);
    }
    if let (None, Some(date)) = (&said.made_there, date) {
        said.made_there = header.text(date)?;
    }
    if let (None, Some(android)) = (said.place, android) {
        said.place = header.android(android)?;
    }
    if let (None, Some(place)) = (said.place, place) {
        said.place = header.filmed_at(place)?;
    }
    // Apple's cameras and its screen recorder write their own date. In the header of what Apple writes is
    // when it wrote that: also of a video trimmed in Photos, or sent by an app, which may have lost the other.
    if said.made.is_some() && trak.map_or(Ok(!whole), |trak| header.maybe_apple(trak))? {
        said.made = None;
    }
    Ok(said)
}

/// The inside of a box: where it begins in the file, and where it ends.
#[derive(Clone, Copy)]
struct Span {
    from: u64,
    end: u64,
}

struct Header<'a> {
    window: Window<'a>,
    /// Walked so far, in the whole file.
    boxes: usize,
}

impl Header<'_> {
    /// Another box or name is walked; false once that was too many.
    fn step(&mut self) -> bool {
        self.boxes += 1;
        self.boxes <= BOXES_MAX
    }

    /// The first box of each of `kinds` directly in `inside`, and whether the walk got as far as it was
    /// needed: to them all, or to the end. A length that doesn't fit ends it there.
    fn find<const N: usize>(
        &mut self,
        inside: Span,
        kinds: [&[u8; 4]; N],
    ) -> CoreResult<([Option<Span>; N], bool)> {
        let mut found = [None; N];
        let mut at = inside.from;
        while found.iter().any(Option::is_none) {
            let left = inside.end.saturating_sub(at);
            // QuickTime ends some lists with four zeros.
            if left < 8 {
                return Ok((found, true));
            }
            if !self.step() {
                return Ok((found, false));
            }
            let Some(head) = self.window.get(at, left.min(16))? else { return Ok((found, false)) };
            let kind = [head[4], head[5], head[6], head[7]];
            let (length, least) = match read_be(head, 0, 4, 8).unwrap_or(0) {
                // To the end of what holds it.
                0 => (left, 8),
                1 => (read_be(head, 8, 8, head.len()).unwrap_or(0), 16),
                short => (short, 8),
            };
            if length < least || length > left {
                return Ok((found, false));
            }
            // Within `left`, so it can't pass the end.
            let next = at + length;
            if let Some(which) = kinds.iter().position(|wanted| **wanted == kind) {
                found[which].get_or_insert(Span { from: at + least, end: next });
            }
            at = next;
        }
        Ok((found, true))
    }

    /// The first bytes of a box, `most` or as many as it has.
    fn start(&mut self, of: Span, most: u64) -> CoreResult<Vec<u8>> {
        Ok(self.window.get(of.from, most.min(of.end - of.from))?.unwrap_or_default().to_vec())
    }

    /// A box's whole text; none when it is longer than any date or place.
    fn text(&mut self, of: Span) -> CoreResult<Option<Vec<u8>>> {
        let length = of.end - of.from;
        if length > TEXT_MAX {
            return Ok(None);
        }
        Ok(self.window.get(of.from, length)?.map(<[u8]>::to_vec))
    }

    /// `mvhd`: when it was made, how many units a second has, and how many it plays; each where it says so.
    fn movie(&mut self, mvhd: Span) -> CoreResult<(Option<i64>, u64, Option<u64>)> {
        let head = self.start(mvhd, 32)?;
        let long = head.first() == Some(&1);
        let field = |at: usize, width: usize| read_be(&head, at, width, head.len());
        let (made, scale, length) = if long {
            (field(4, 8), field(20, 4), field(24, 8).filter(|&length| length != u64::MAX))
        } else {
            (field(4, 4), field(12, 4), field(16, 4).filter(|&length| length != u64::from(u32::MAX)))
        };
        let made = made
            .filter(|made| (TO_1970 + 1..TO_10000).contains(made))
            .map(|made| (made - TO_1970) as i64 * 1000);
        Ok((made, scale.unwrap_or(0), length))
    }

    /// Whether Apple's own writer made the file, by the name of a track's handler; true too where the walk or
    /// the reading was cut short before it.
    fn maybe_apple(&mut self, trak: Span) -> CoreResult<bool> {
        let ([mdia], whole) = self.find(trak, [b"mdia"])?;
        let Some(mdia) = mdia else { return Ok(!whole) };
        let ([hdlr], whole) = self.find(mdia, [b"hdlr"])?;
        let Some(hdlr) = hdlr else { return Ok(!whole) };
        let Some(head) = self.window.get(hdlr.from, (hdlr.end - hdlr.from).min(64))? else { return Ok(true) };
        // Behind 24 bytes; a MOV has its length first.
        Ok([24, 25].iter().any(|&at| head.get(at..).is_some_and(|name| name.starts_with(APPLE))))
    }

    /// `mvex`: how long a video in pieces plays, pieces and all, where its header knew.
    fn pieces(&mut self, mvex: Span) -> CoreResult<Option<u64>> {
        let ([Some(mehd)], _) = self.find(mvex, [b"mehd"])? else { return Ok(None) };
        let head = self.start(mehd, 12)?;
        let width = if head.first() == Some(&1) { 8 } else { 4 };
        Ok(read_be(&head, 4, width, head.len()))
    }

    /// Apple's `meta`: a list of names (`keys`), and the values by their number in it (`ilst`).
    fn apple(&mut self, meta: Span) -> CoreResult<(Option<Vec<u8>>, Option<Point>)> {
        // In an MP4 it has a version of four bytes first; in a MOV its boxes begin at once.
        let head = self.start(meta, 8)?;
        let from = if head.get(4..8) == Some(b"hdlr") { meta.from } else { (meta.from + 4).min(meta.end) };
        let ([Some(keys), Some(values)], _) = self.find(Span { from, end: meta.end }, [b"keys", b"ilst"])?
        else {
            return Ok((None, None));
        };
        let [made, place] = self.numbers(keys, [MADE, PLACE])?;
        let made = self.value(values, made)?;
        let place = self.value(values, place)?.and_then(|text| place_of(&text));
        Ok((made, place))
    }

    /// Where each of `wanted` stands in the list of names, from 1.
    fn numbers<const N: usize>(&mut self, keys: Span, wanted: [&[u8]; N]) -> CoreResult<[Option<u32>; N]> {
        let mut found = [None; N];
        let mut at = keys.from.saturating_add(8);
        for number in 1.. {
            if at.saturating_add(8) > keys.end || !self.step() || found.iter().all(Option::is_some) {
                break;
            }
            let Some(head) = self.window.get(at, 8)? else { break };
            let length = read_be(head, 0, 4, 8).unwrap_or(0);
            if length < 8 || length > keys.end - at {
                break;
            }
            if let Some(name) = self.text(Span { from: at + 8, end: at + length })? {
                if let Some(which) = wanted.iter().position(|wanted| **wanted == *name) {
                    found[which].get_or_insert(number);
                }
            }
            at += length;
        }
        Ok(found)
    }

    /// The text at that number of `ilst`.
    fn value(&mut self, values: Span, number: Option<u32>) -> CoreResult<Option<Vec<u8>>> {
        let Some(number) = number else { return Ok(None) };
        let ([Some(item)], _) = self.find(values, [&number.to_be_bytes()])? else { return Ok(None) };
        let ([Some(data)], _) = self.find(item, [b"data"])? else { return Ok(None) };
        // What kind it is, 1 for text, and which language: four bytes each.
        if data.end - data.from < 8 || self.start(data, 4)? != [0, 0, 0, 1] {
            return Ok(None);
        }
        self.text(Span { from: data.from + 8, end: data.end })
    }

    /// The place as Android writes it: its length and language, two bytes each, and the text.
    fn android(&mut self, place: Span) -> CoreResult<Option<Point>> {
        let Some(whole) = self.text(place)? else { return Ok(None) };
        let length = read_be(&whole, 0, 2, whole.len()).unwrap_or(0) as usize;
        Ok(whole.get(4..4 + length).and_then(place_of))
    }

    /// `loci`: four bytes of version and two of language, a name, what kind of place it is, and where.
    fn filmed_at(&mut self, place: Span) -> CoreResult<Option<Point>> {
        let head = self.start(place, TEXT_MAX)?;
        Ok(head.get(6..).filter(|_| head[0] == 0).and_then(after_name).and_then(filmed_place))
    }
}

/// `length` units of `scale` a second, to the nearest millisecond; none for no time at all, or more than fits.
fn milliseconds(length: u64, scale: u64) -> Option<u32> {
    let scale = u128::from(scale);
    let ms = (u128::from(length) * 1000 + scale / 2).checked_div(scale)?;
    u32::try_from(ms).ok().filter(|&ms| ms > 0)
}

/// ISO 6709 in degrees, as phones write it: "+51.5074-000.1275+011.000/". None for minutes and seconds, or a
/// map that isn't WGS 84. Nor for 0, 0: it is what a phone writes that had no place yet, and is open sea.
fn place_of(text: &[u8]) -> Option<Point> {
    let text = text.trim_ascii_end();
    let (latitude, rest) = degrees(text, 2, 90)?;
    let (longitude, rest) = degrees(rest, 3, 180)?;
    let map = rest.windows(3).position(|part| part == b"CRS").map(|at| &rest[at..]);
    let known = map.is_none_or(|map| map.strip_suffix(b"/").unwrap_or(map) == b"CRSWGS_84");
    let ends = matches!(rest.first(), None | Some(b'/' | b'+' | b'-' | b'C'));
    (known && ends && (latitude, longitude) != (0, 0)).then_some((latitude, longitude))
}

/// What follows a text that ends with a zero: of two bytes, where it begins as UTF-16 does.
fn after_name(text: &[u8]) -> Option<&[u8]> {
    let width = if matches!(text.get(..2), Some([0xFE, 0xFF] | [0xFF, 0xFE])) { 2 } else { 1 };
    let end = text.chunks_exact(width).position(|letter| letter.iter().all(|&byte| byte == 0))?;
    text.get((end + 1) * width..)
}

/// Of `loci`: 0 for where it was filmed, not what it shows or plays in; longitude, latitude and height, in
/// degrees of 16 bits and 16 after the point; and which planet. None for 0, 0, as in `place_of`.
fn filmed_place(rest: &[u8]) -> Option<Point> {
    let (&role, rest) = rest.split_first()?;
    let (longitude, rest) = rest.split_first_chunk()?;
    let (latitude, rest) = rest.split_first_chunk()?;
    let planet = rest.get(4..)?;
    let planet = &planet[..planet.iter().position(|&byte| byte == 0)?];
    let on_earth = planet.is_empty() || planet.eq_ignore_ascii_case(b"earth");
    let e6 = |degrees: &[u8; 4], most: i64| {
        let e6 = (i64::from(i32::from_be_bytes(*degrees)) * 1_000_000 + 32_768) >> 16;
        (e6.abs() <= most * 1_000_000).then_some(e6 as i32)
    };
    let at = (e6(latitude, 90)?, e6(longitude, 180)?);
    (role == 0 && on_earth && at != (0, 0)).then_some(at)
}

/// A sign, at most `whole` digits and any after the point, up to `most`: in millionths, and what follows.
fn degrees(text: &[u8], whole: usize, most: i32) -> Option<(i32, &[u8])> {
    let (sign, text) = match text.split_first()? {
        (b'+', rest) => (1, rest),
        (b'-', rest) => (-1, rest),
        _ => return None,
    };
    let digits = |text: &[u8]| text.iter().take_while(|byte| byte.is_ascii_digit()).count();
    let count = digits(text);
    if !(1..=whole).contains(&count) {
        return None;
    }
    let (units, mut rest) = text.split_at(count);
    let mut part: &[u8] = &[];
    if let Some(after) = rest.strip_prefix(b".") {
        (part, rest) = after.split_at(digits(after));
    }
    let digit = |byte: u8| i32::from(byte - b'0');
    // At most three digits and six more: it fits.
    let mut e6 = units.iter().fold(0, |sum, &byte| sum * 10 + digit(byte));
    for at in 0..6 {
        e6 = e6 * 10 + part.get(at).copied().map_or(0, digit);
    }
    e6 += i32::from(part.get(6).is_some_and(|&next| next >= b'5'));
    (e6 <= most * 1_000_000).then_some((sign * e6, rest))
}

#[cfg(test)]
mod tests;
