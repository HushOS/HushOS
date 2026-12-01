//! Browsing and extracting tar and tar.gz archives in the phone apps (docs/file-tools-design.md,
//! section 1 (g) and section 6). The web's twin is `apps/web/src/lib/archives/tar-format.ts` (the
//! parser) and `tar-archive.ts` (the gzip stream); both are held to
//! `e2e/fixtures/archives/tar/tar.json`, so a change to one is a change to both.
//!
//! Our own parser, a port of the web's, rather than the `tar` crate: that crate reads a GNU long
//! name or a pax record whole whatever it declares, and reads a link's declared size as data
//! where other readers don't, and the two clients must list one archive the same way. Our own gzip
//! framing too, over flate2's raw inflater rather than its `MultiGzDecoder`, so every member's CRC
//! and size are checked, nothing may follow the last member, a header can't be made to hold memory,
//! and the stream is held to the same running ratio as on the web.
//!
//! A tar's entries are listed into the zip's `Entry` records, so the listing, the extraction plan,
//! the path rules and the session are a zip's; only reading an entry's bytes is this module's
//! (`read_entry`): by range from a plain tar, by decompressing from the start (or from where the
//! last read stopped) for a tar.gz.

use std::sync::{Arc, Mutex};

use super::archive::{ArchiveError, Entry, Lock, RangeRead, Refusal};

type Result<T> = std::result::Result<T, ArchiveError>;

const MIB: u64 = 1024 * 1024;
const BLOCK: usize = 512;

/// The largest pax or long-name record read.
pub(crate) const TAR_RECORD_MAX: u64 = MIB;
/// The most name and record bytes a listing holds in all (the web's TAR_LIMITS.metadataBytes):
/// every pax, long-name and long-link record, pending ones included, and every ustar name. Past
/// it the archive is refused as `directory-too-large`, before more is read.
pub(crate) const TAR_METADATA_MAX: u64 = 32 * MIB;

/// Pax keys and values by key: a later record of a key replaces it, an empty value deletes it.
type Pax = std::collections::HashMap<String, String>;
/// What a tar.gz may decompress to while it is listed.
pub(crate) const TAR_GZIP_MAX: u64 = 32 * 1024 * MIB;
/// 200:1 on the gzip stream as a whole, once 1 MiB has come out.
const RATIO: u64 = 200;
const RATIO_FROM: u64 = MIB;
/// Compressed input that brings out nothing: a header or stream built to be held, not decoded.
const QUIET_MAX: u64 = MIB;
/// What is read from the archive at a time, and fed to the inflater at a time (the web's sizes).
const READ_BYTES: u64 = 256 * 1024;
const FEED_BYTES: usize = 16 * 1024;
/// What an entry is handed on in.
const PIECE_BYTES: u64 = MIB;
/// An entry HushOS can't read (sparse, multi-volume): `support_of` says `method` for it.
pub(crate) const UNSUPPORTED_METHOD: u16 = 0xffff;

fn damaged<T>() -> Result<T> {
    Err(Refusal::Damaged.into())
}

/// A plain tar, or a gzipped one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TarFormat {
    Plain,
    Gzip,
}

// ---------------------------------------------------------------------------
// The tar parser
// ---------------------------------------------------------------------------

/// What reads the archive forward: a plain tar by range, a tar.gz as it is decompressed.
pub(crate) trait TarInput {
    fn position(&self) -> u64;
    /// The next `length` bytes, fewer only at the end.
    fn read(&mut self, length: u64) -> Result<Vec<u8>>;
    /// Moves past the next `length` bytes, returning how many there were.
    fn skip(&mut self, length: u64) -> Result<u64>;
}

/// A name's bytes: UTF-8 when they are, else Latin-1.
pub(crate) fn decode_name(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => bytes.iter().map(|&byte| byte as char).collect(),
    }
}

/// A field's bytes up to its first NUL.
fn c_string(field: &[u8]) -> &[u8] {
    match field.iter().position(|&byte| byte == 0) {
        Some(nul) => &field[..nul],
        None => field,
    }
}

/// A numeric field: octal digits after optional spaces, ended by a space or NUL (all blank is 0),
/// or GNU's base-256. None when it is neither, negative, or past 2^53 - 1 (the web's numbers).
pub(crate) fn read_number(field: &[u8]) -> Option<u64> {
    const SAFE: u64 = (1 << 53) - 1;
    let first = field[0];
    if first & 0x80 != 0 {
        if first == 0xff {
            return None;
        }
        let mut value = (first & 0x7f) as u64;
        for &byte in &field[1..] {
            value = value.checked_mul(256)? + byte as u64;
            if value > SAFE {
                return None;
            }
        }
        return Some(value);
    }
    let mut i = 0;
    while i < field.len() && field[i] == b' ' {
        i += 1;
    }
    let (mut value, mut digits) = (0u64, 0);
    while i < field.len() {
        let byte = field[i];
        if byte == 0 || byte == b' ' {
            break;
        }
        if !(b'0'..=b'7').contains(&byte) {
            return None;
        }
        value = value * 8 + (byte - b'0') as u64;
        digits += 1;
        if value > SAFE {
            return None;
        }
        i += 1;
    }
    if field[i..].iter().any(|&byte| byte != 0 && byte != b' ') {
        return None;
    }
    Some(if digits > 0 { value } else { 0 })
}

/// Whether the header's checksum matches its bytes, summed unsigned or (as old tars did) signed.
pub(crate) fn checksum_ok(block: &[u8]) -> bool {
    let Some(stored) = read_number(&block[148..156]) else { return false };
    let (mut unsigned, mut signed) = (0i64, 0i64);
    for (i, &byte) in block.iter().enumerate() {
        let byte = if (148..156).contains(&i) { b' ' } else { byte };
        unsigned += byte as i64;
        signed += byte as i8 as i64;
    }
    stored as i64 == unsigned || stored as i64 == signed
}

/// Pax records: each `length key=value\n`, its length counting itself; an empty value deletes.
pub(crate) fn read_pax(data: &[u8], into: &mut Pax) -> Result<()> {
    let mut at = 0;
    while at < data.len() {
        let mut length = 0usize;
        let mut i = at;
        while i < data.len() && data[i].is_ascii_digit() {
            length = length * 10 + (data[i] - b'0') as usize;
            if length > data.len() {
                return damaged();
            }
            i += 1;
        }
        if i == at || data.get(i) != Some(&b' ') || length <= i - at + 1 {
            return damaged();
        }
        let end = at + length;
        if end > data.len() || data[end - 1] != b'\n' {
            return damaged();
        }
        let record = &data[i + 1..end - 1];
        let Some(equals) = record.iter().position(|&byte| byte == b'=') else { return damaged() };
        if equals == 0 {
            return damaged();
        }
        let key: String = record[..equals].iter().map(|&byte| byte as char).collect();
        let value = decode_name(&record[equals + 1..]);
        if value.is_empty() {
            into.remove(&key);
        } else {
            into.insert(key, value);
        }
        at = end;
    }
    Ok(())
}

fn pax_get<'a>(pax: &'a Pax, key: &str) -> Option<&'a str> {
    pax.get(key).map(String::as_str)
}

/// A pax size: decimal digits only, within 2^53 - 1.
fn pax_size(value: &str) -> Result<u64> {
    if value.is_empty() || value.len() > 16 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return damaged();
    }
    let size: u64 = value.parse().map_err(|_| ArchiveError::from(Refusal::Damaged))?;
    if size > (1 << 53) - 1 {
        return damaged();
    }
    Ok(size)
}

/// A pax time (seconds, maybe a fraction, maybe negative) in milliseconds, as the web rounds it.
fn pax_time(value: &str) -> Result<i64> {
    let digits = value.strip_prefix('-').unwrap_or(value);
    let (whole, fraction) = match digits.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (digits, None),
    };
    let ok = !whole.is_empty()
        && whole.len() <= 15
        && whole.bytes().all(|byte| byte.is_ascii_digit())
        && fraction
            .is_none_or(|fraction| fraction.len() <= 9 && fraction.bytes().all(|byte| byte.is_ascii_digit()));
    if !ok {
        return damaged();
    }
    let seconds: f64 = value.parse().map_err(|_| ArchiveError::from(Refusal::Damaged))?;
    Ok((seconds * 1000.0).round() as i64)
}

const fn round_up(size: u64) -> u64 {
    size.div_ceil(BLOCK as u64) * BLOCK as u64
}

fn read_all(input: &mut dyn TarInput, length: u64) -> Result<Vec<u8>> {
    let bytes = input.read(length)?;
    if bytes.len() as u64 != length {
        return damaged();
    }
    Ok(bytes)
}

/// A record (pax or long name): capped, read whole, its padding skipped.
fn read_record(input: &mut dyn TarInput, size: u64) -> Result<Vec<u8>> {
    if size > TAR_RECORD_MAX {
        return damaged();
    }
    let data = read_all(input, size)?;
    input.skip(round_up(size) - size)?;
    Ok(data)
}

/// The kind of a listed entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TarKind {
    File,
    Directory,
    Link,
    Special,
    Unsupported,
}

impl TarKind {
    #[cfg(test)]
    pub(crate) fn code(self) -> &'static str {
        match self {
            TarKind::File => "file",
            TarKind::Directory => "directory",
            TarKind::Link => "link",
            TarKind::Special => "special",
            TarKind::Unsupported => "unsupported",
        }
    }
}

/// What an entry's kind is, from an `Entry` this module made.
#[cfg(test)]
pub(crate) fn kind_of(entry: &Entry) -> TarKind {
    if entry.method == UNSUPPORTED_METHOD {
        TarKind::Unsupported
    } else if entry.link {
        TarKind::Link
    } else if entry.special {
        TarKind::Special
    } else if entry.directory {
        TarKind::Directory
    } else {
        TarKind::File
    }
}

/// Lists the archive from `input`, as the web's `listTar`: each entry's path, kind, size, time and
/// where its data starts, at most `entries_max`. Refusals are the zip's codes.
pub(crate) fn list_tar(input: &mut dyn TarInput, entries_max: u64) -> Result<Vec<Entry>> {
    let mut entries: Vec<Entry> = Vec::new();
    let mut pax = Pax::new();
    // The name and record bytes held so far: charged before a record is read, never after.
    let mut metadata = 0u64;
    let mut charge = |bytes: u64| -> Result<()> {
        metadata += bytes;
        if metadata > TAR_METADATA_MAX {
            return Err(Refusal::DirectoryTooLarge.into());
        }
        Ok(())
    };
    let mut long_name: Option<String> = None;
    let mut pending = false;
    loop {
        let block = input.read(BLOCK as u64)?;
        if block.is_empty() {
            if pending {
                return damaged();
            }
            return Ok(entries);
        }
        if block.len() < BLOCK {
            return damaged();
        }
        if block.iter().all(|&byte| byte == 0) {
            if pending {
                return damaged();
            }
            return Ok(entries);
        }
        if !checksum_ok(&block) {
            return damaged();
        }
        let kind_byte = block[156];
        let Some(header_size) = read_number(&block[124..136]) else { return damaged() };
        match kind_byte {
            b'x' => {
                charge(header_size)?;
                read_pax(&read_record(input, header_size)?, &mut pax)?;
                pending = true;
                continue;
            }
            b'g' => {
                // Global records change nothing here: read past, within the cap.
                read_pax(&read_record(input, header_size)?, &mut Pax::new())?;
                continue;
            }
            b'L' => {
                charge(header_size)?;
                let data = read_record(input, header_size)?;
                long_name = Some(decode_name(c_string(&data)));
                pending = true;
                continue;
            }
            b'K' => {
                charge(header_size)?;
                read_record(input, header_size)?;
                pending = true;
                continue;
            }
            _ => {}
        }
        let size = match pax_get(&pax, "size") {
            Some(value) => pax_size(value)?,
            None => header_size,
        };
        let mut name = if let Some(path) = pax_get(&pax, "path") {
            path.to_owned()
        } else if let Some(long) = &long_name {
            long.clone()
        } else {
            let own = c_string(&block[..100]);
            let posix = &block[257..263] == b"ustar\0";
            let prefix = if posix { c_string(&block[345..500]) } else { &[][..] };
            charge((own.len() + prefix.len()) as u64)?;
            if prefix.is_empty() {
                decode_name(own)
            } else {
                let mut joined = prefix.to_vec();
                joined.push(b'/');
                joined.extend_from_slice(own);
                decode_name(&joined)
            }
        };
        let sparse = pax.iter().any(|(key, _)| key.starts_with("GNU.sparse."));
        let kind = if sparse {
            if let Some(real) = pax_get(&pax, "GNU.sparse.name") {
                name = real.to_owned();
            }
            TarKind::Unsupported
        } else {
            match kind_byte {
                b'1' | b'2' => TarKind::Link,
                b'3' | b'4' | b'6' => TarKind::Special,
                b'5' => TarKind::Directory,
                b'S' | b'M' | b'V' => TarKind::Unsupported,
                _ if name.ends_with('/') => TarKind::Directory,
                _ => TarKind::File,
            }
        };
        // Data where none is allowed: some readers skip it, some read on from it. Refused, a folder
        // by its trailing slash alone too: its data would be skipped unseen.
        if size != 0 && (matches!(kind_byte, b'1'..=b'6') || kind == TarKind::Directory) {
            return damaged();
        }
        // An old GNU sparse header's extension blocks, after the header, outside its size.
        if kind_byte == b'S' && block[482] != 0 {
            let mut blocks = 0u64;
            loop {
                let extension = read_all(input, BLOCK as u64)?;
                blocks += 1;
                if blocks > TAR_RECORD_MAX / BLOCK as u64 {
                    return damaged();
                }
                if extension[504] == 0 {
                    break;
                }
            }
        }
        let mut mtime = match pax_get(&pax, "mtime") {
            Some(value) => Some(pax_time(value)?),
            None => read_number(&block[136..148]).map(|seconds| seconds as i64 * 1000),
        };
        if mtime.is_some_and(|ms| ms.unsigned_abs() > 8_640_000_000_000_000) {
            mtime = None;
        }
        let offset = input.position();
        entries.push(Entry {
            index: entries.len() as u32,
            raw: Vec::new(),
            path: name,
            directory: kind == TarKind::Directory,
            flags: 0,
            method: if kind == TarKind::Unsupported { UNSUPPORTED_METHOD } else { 0 },
            crc: 0,
            packed: size,
            size,
            offset,
            bound: offset + size,
            dos: 0,
            mtime,
            lock: Lock::None,
            aes_method: None,
            aes_strength: 0,
            aes_version: 0,
            link: kind == TarKind::Link,
            special: kind == TarKind::Special,
        });
        if entries.len() as u64 > entries_max {
            return Err(Refusal::TooManyEntries.into());
        }
        if input.skip(size)? != size {
            return damaged();
        }
        input.skip(round_up(size) - size)?;
        pax.clear();
        long_name = None;
        pending = false;
    }
}

/// A plain tar read forward by range, a window at a time.
pub(crate) struct RangeInput<'a> {
    source: &'a dyn RangeRead,
    position: u64,
    window: Vec<u8>,
    window_at: u64,
}

impl<'a> RangeInput<'a> {
    pub(crate) fn new(source: &'a dyn RangeRead) -> Self {
        RangeInput { source, position: 0, window: Vec::new(), window_at: 0 }
    }
}

impl TarInput for RangeInput<'_> {
    fn position(&self) -> u64 {
        self.position
    }

    fn read(&mut self, length: u64) -> Result<Vec<u8>> {
        let size = self.source.size();
        let end = size.min(self.position + length);
        if end <= self.position {
            return Ok(Vec::new());
        }
        let want = end - self.position;
        let inside = self.position >= self.window_at
            && self.position + want <= self.window_at + self.window.len() as u64;
        if !inside {
            let take = (size - self.position).min(want.max(64 * 1024));
            self.window = self.source.read_at(self.position, take)?;
            // Each window read is work done: the watchdog starts over, as for a tar.gz's refill.
            self.source.progress()?;
            self.window_at = self.position;
            if (self.window.len() as u64) < want {
                return damaged();
            }
        }
        let at = (self.position - self.window_at) as usize;
        self.position = end;
        Ok(self.window[at..at + want as usize].to_vec())
    }

    fn skip(&mut self, length: u64) -> Result<u64> {
        let moved = length.min(self.source.size().saturating_sub(self.position));
        self.position += moved;
        Ok(moved)
    }
}

// ---------------------------------------------------------------------------
// gzip
// ---------------------------------------------------------------------------

/// What the stream has decompressed, held to the ratio, the cap and the quiet rule.
struct GzipCounter {
    produced: u64,
    consumed: u64,
    quiet_from: u64,
    cap: u64,
}

impl GzipCounter {
    fn fed(&mut self, total: u64) -> Result<()> {
        self.consumed = self.consumed.max(total);
        if self.consumed - self.quiet_from > QUIET_MAX {
            return damaged();
        }
        Ok(())
    }

    fn wrote(&mut self, bytes: u64) -> Result<()> {
        if bytes == 0 {
            return Ok(());
        }
        self.produced += bytes;
        self.quiet_from = self.consumed;
        if self.produced > self.cap {
            return Err(Refusal::DirectoryTooLarge.into());
        }
        if self.produced > RATIO_FROM && self.produced > RATIO * self.consumed {
            return Err(Refusal::GzipRatio.into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Header,
    Body,
    Trailer,
    Done,
}

/// A gzip file decompressed forward, member after member: each member's CRC-32 and size checked
/// at its end, nothing allowed after the last. Reads the archive through the `source` each call
/// hands it (the same bytes every time: one version), so a stream can be kept between calls.
pub(crate) struct GzipStream {
    size: u64,
    /// The next compressed byte to read, and what was read but not yet consumed.
    at: u64,
    input: Vec<u8>,
    used: usize,
    phase: Phase,
    members: u32,
    inflater: Box<flate2::Decompress>,
    crc: crc32fast::Hasher,
    length: u64,
    /// Decompressed bytes not yet handed out, and how many were handed out in all.
    out: Vec<u8>,
    out_used: usize,
    position: u64,
    counter: GzipCounter,
    /// The stream refused (its decoder, a cap, the store): it can't be read on.
    failed: bool,
}

impl GzipStream {
    pub(crate) fn new(size: u64, cap: u64) -> Self {
        GzipStream {
            size,
            at: 0,
            input: Vec::new(),
            used: 0,
            phase: Phase::Header,
            members: 0,
            inflater: Box::new(flate2::Decompress::new(false)),
            crc: crc32fast::Hasher::new(),
            length: 0,
            out: Vec::new(),
            out_used: 0,
            position: 0,
            counter: GzipCounter { produced: 0, consumed: 0, quiet_from: 0, cap },
            failed: false,
        }
    }

    pub(crate) fn position(&self) -> u64 {
        self.position
    }

    /// Where the compressed bytes consumed so far end.
    fn consumed(&self) -> u64 {
        self.at - (self.input.len() - self.used) as u64
    }

    /// More compressed input when what was read is used up; false at the end of the file.
    fn fill(&mut self, source: &dyn RangeRead) -> Result<bool> {
        if self.used < self.input.len() {
            return Ok(true);
        }
        if self.at >= self.size {
            return Ok(false);
        }
        let take = (self.size - self.at).min(READ_BYTES);
        let bytes = source.read_at(self.at, take)?;
        if bytes.len() as u64 != take {
            return damaged();
        }
        source.progress()?;
        self.at += take;
        self.input = bytes;
        self.used = 0;
        Ok(true)
    }

    /// One byte of a header or trailer, counted toward the quiet rule.
    fn byte(&mut self, source: &dyn RangeRead) -> Result<u8> {
        if !self.fill(source)? {
            return damaged();
        }
        let byte = self.input[self.used];
        self.used += 1;
        self.counter.fed(self.consumed())?;
        Ok(byte)
    }

    /// A member's header, as fflate (the web's final reader) reads one: the magic and method, then
    /// the optional fields its flags name; its other flags and its header CRC are not checked.
    fn header(&mut self, source: &dyn RangeRead) -> Result<()> {
        let mut head = [0u8; 10];
        for slot in head.iter_mut() {
            *slot = self.byte(source)?;
        }
        if head[0] != 0x1f || head[1] != 0x8b || head[2] != 8 {
            return damaged();
        }
        let flags = head[3];
        if flags & 4 != 0 {
            let length = self.byte(source)? as usize | (self.byte(source)? as usize) << 8;
            for _ in 0..length {
                self.byte(source)?;
            }
        }
        for flag in [8u8, 16] {
            if flags & flag != 0 {
                while self.byte(source)? != 0 {}
            }
        }
        if flags & 2 != 0 {
            self.byte(source)?;
            self.byte(source)?;
        }
        *self.inflater = flate2::Decompress::new(false);
        self.crc = crc32fast::Hasher::new();
        self.length = 0;
        self.members += 1;
        Ok(())
    }

    /// Brings out more decompressed bytes into `out`; false at the end of the last member.
    fn produce(&mut self, source: &dyn RangeRead) -> Result<bool> {
        loop {
            if self.out_used < self.out.len() {
                return Ok(true);
            }
            match self.phase {
                Phase::Done => return Ok(false),
                Phase::Header => {
                    // The end of the file after a whole member: the end. Anything else is a member.
                    if self.members > 0 && !self.fill(source)? {
                        self.phase = Phase::Done;
                        continue;
                    }
                    self.header(source)?;
                    self.phase = Phase::Body;
                }
                Phase::Trailer => {
                    let mut trailer = [0u8; 8];
                    for slot in trailer.iter_mut() {
                        *slot = self.byte(source)?;
                    }
                    let crc = u32::from_le_bytes(trailer[..4].try_into().unwrap());
                    let length = u32::from_le_bytes(trailer[4..].try_into().unwrap());
                    let own = std::mem::replace(&mut self.crc, crc32fast::Hasher::new()).finalize();
                    if crc != own || length as u64 != self.length % (1 << 32) {
                        return damaged();
                    }
                    self.phase = Phase::Header;
                }
                Phase::Body => {
                    if !self.fill(source)? {
                        return damaged();
                    }
                    // Fed in the web's pieces: 16 KiB at fixed places in the file, each charged
                    // whole before the decoder sees it, so the ratio is counted at the same points.
                    let from = self.at - self.input.len() as u64;
                    let next = ((from + self.used as u64) / FEED_BYTES as u64 + 1) * FEED_BYTES as u64;
                    let end = self.input.len().min((next - from) as usize);
                    let fed_to = self.at - (self.input.len() - end) as u64;
                    self.counter.fed(fed_to)?;
                    self.out.resize(64 * 1024, 0);
                    let (before_in, before_out) = (self.inflater.total_in(), self.inflater.total_out());
                    let status = self
                        .inflater
                        .decompress(&self.input[self.used..end], &mut self.out, flate2::FlushDecompress::None)
                        .map_err(|_| ArchiveError::from(Refusal::Damaged))?;
                    let consumed = (self.inflater.total_in() - before_in) as usize;
                    let produced = (self.inflater.total_out() - before_out) as usize;
                    self.used += consumed;
                    self.out.truncate(produced);
                    self.out_used = 0;
                    self.crc.update(&self.out);
                    self.length += produced as u64;
                    self.counter.wrote(produced as u64)?;
                    if status == flate2::Status::StreamEnd {
                        self.phase = Phase::Trailer;
                    } else if consumed == 0 && produced == 0 {
                        return damaged();
                    }
                }
            }
        }
    }

    /// The next decompressed bytes, at most `max`; empty at the end.
    pub(crate) fn next(&mut self, source: &dyn RangeRead, max: u64) -> Result<&[u8]> {
        if max == 0 {
            return Ok(&[]);
        }
        match self.produce(source) {
            Ok(true) => {}
            Ok(false) => return Ok(&[]),
            Err(error) => {
                self.failed = true;
                return Err(error);
            }
        }
        let take = (self.out.len() - self.out_used).min(max.min(usize::MAX as u64) as usize);
        let from = self.out_used;
        self.out_used += take;
        self.position += take as u64;
        Ok(&self.out[from..from + take])
    }

    /// Reads to the end of the last member: every member's checks.
    pub(crate) fn drain(&mut self, source: &dyn RangeRead) -> Result<()> {
        while !self.next(source, u64::MAX)?.is_empty() {}
        Ok(())
    }
}

/// A gzip stream read as a tar, through one source.
struct GzipInput<'a> {
    stream: GzipStream,
    source: &'a dyn RangeRead,
}

impl TarInput for GzipInput<'_> {
    fn position(&self) -> u64 {
        self.stream.position()
    }

    fn read(&mut self, length: u64) -> Result<Vec<u8>> {
        let mut out = Vec::with_capacity(length.min(64 * 1024) as usize);
        while (out.len() as u64) < length {
            let piece = self.stream.next(self.source, length - out.len() as u64)?;
            if piece.is_empty() {
                break;
            }
            out.extend_from_slice(piece);
        }
        Ok(out)
    }

    fn skip(&mut self, length: u64) -> Result<u64> {
        let mut moved = 0;
        while moved < length {
            let piece = self.stream.next(self.source, length - moved)?.len() as u64;
            if piece == 0 {
                break;
            }
            moved += piece;
        }
        Ok(moved)
    }
}

/// Lists a tar or (by its first two bytes) a tar.gz: a tar.gz to the end of its gzip stream, so
/// every member is checked before anything is shown, and at most `TAR_GZIP_MAX` decompressed.
pub(crate) fn open_tar(source: &dyn RangeRead, entries_max: u64) -> Result<(Vec<Entry>, TarFormat)> {
    open_tar_capped(source, entries_max, TAR_GZIP_MAX)
}

/// The same, a tar.gz held to `cap` decompressed (the tests' smaller one).
pub(crate) fn open_tar_capped(
    source: &dyn RangeRead,
    entries_max: u64,
    cap: u64,
) -> Result<(Vec<Entry>, TarFormat)> {
    let head = if source.size() >= 2 { source.read_at(0, 2)? } else { Vec::new() };
    if head == [0x1f, 0x8b] {
        let mut input = GzipInput { stream: GzipStream::new(source.size(), cap), source };
        let listing = match list_tar(&mut input, entries_max) {
            Ok(listing) => listing,
            // The tar inside refused: the stream is read to its end first, and a refusal of the
            // stream itself (a bomb, a broken member) comes first, as on the web, whose decoders
            // can meet the two in another order.
            Err(error) => {
                if !input.stream.failed {
                    input.stream.drain(source)?;
                }
                return Err(error);
            }
        };
        input.stream.drain(source)?;
        return Ok((listing, TarFormat::Gzip));
    }
    let listing = list_tar(&mut RangeInput::new(source), entries_max)?;
    Ok((listing, TarFormat::Plain))
}

/// A tar.gz's stream kept between an archive's reads, where the last one stopped.
pub(crate) type Cursor = Arc<Mutex<Option<GzipStream>>>;

/// An entry's bytes through `write`, in pieces of at most a MiB: by range from a plain tar; from a
/// tar.gz, from the kept stream when it hasn't passed the entry, else a new one from the start.
/// `closed` stops it between pieces. A stream that stopped part-way isn't kept.
pub(crate) fn read_entry(
    source: &dyn RangeRead,
    format: TarFormat,
    cursor: &Cursor,
    entry: &Entry,
    closed: &dyn Fn() -> bool,
    write: &mut dyn FnMut(&[u8]) -> Result<()>,
) -> Result<()> {
    let stopped = || -> Result<()> {
        if closed() {
            return Err(ArchiveError::Failed { reason: "The archive was closed.".into() });
        }
        Ok(())
    };
    if format == TarFormat::Plain {
        let mut at = 0;
        while at < entry.size {
            stopped()?;
            let piece = source.read_at(entry.offset + at, (entry.size - at).min(PIECE_BYTES))?;
            if piece.is_empty() {
                return Err(Refusal::Short.into());
            }
            at += piece.len() as u64;
            write(&piece)?;
            source.progress()?;
        }
        return Ok(());
    }
    let kept = cursor.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take();
    let mut stream = match kept {
        Some(stream) if stream.position() <= entry.offset => stream,
        _ => GzipStream::new(source.size(), u64::MAX),
    };
    while stream.position() < entry.offset {
        stopped()?;
        let gap = entry.offset - stream.position();
        if stream.next(source, gap.min(PIECE_BYTES))?.is_empty() {
            return Err(Refusal::Short.into());
        }
    }
    let mut left = entry.size;
    while left > 0 {
        stopped()?;
        let piece = stream.next(source, left.min(PIECE_BYTES))?;
        if piece.is_empty() {
            return Err(Refusal::Short.into());
        }
        left -= piece.len() as u64;
        write(piece)?;
    }
    // Kept only while the archive stands, decided under the cursor's lock: a close sets `closed`
    // before it takes that lock to clear the cursor, so whichever comes first, a closed archive
    // keeps no stream (its inflater and what it decoded).
    let mut kept = cursor.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if !closed() {
        *kept = Some(stream);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
