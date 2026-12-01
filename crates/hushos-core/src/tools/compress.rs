//! Compress a selection into a zip saved in Drive (docs/file-tools-design.md, feature (f)), the
//! phones' twin of apps/web/src/lib/compress (plan.ts, format.ts, engine.ts), held to the same plans
//! and bytes by e2e/fixtures/archives/compress.json. Change one, change both.
//!
//! - **The plan** (`compress_plan`): the selection as the app walked it, each item after its folder,
//!   becomes the zip's entries in that order: a directory entry for every folder (empty ones kept),
//!   a file entry for every file. Names are Drive's, a backslash made `_` (a zip separates with `/`
//!   only); a name a sibling took first (case aside, after NFC, as every client's next-name compares)
//!   takes the next number. At most 10,000 files, 10,000 folders and 1 GiB in all.
//! - **The method by name**: images, audio, video, archives, PDF and Office files (zips themselves)
//!   are stored; anything else is deflated, and stored after all when deflating didn't make it smaller.
//! - **Two passes**, because an upload's begin must declare its exact size and every sealed chunk is
//!   bound to the file's chunk count: the size has to be known before the first byte goes up.
//!   `measure` reads each file once for its CRC-32 and, when deflated, its packed size, keeping the
//!   file's bytes when they fit what may be kept (`keep_bytes`, 64 MiB); then the zip's length is
//!   known (`length`), the app begins one upload of exactly that size, and `write` hands the zip
//!   over a MiB at a time: each file read again (or taken from what was kept), packed again, and
//!   held to what `measure` found, its CRC and its packed size, at the byte past it. Nothing past
//!   the length is ever handed over; a file that comes out different fails the run.
//! - **The layout** is fixed so its length is known from the sizes alone: a local header with the
//!   CRC and sizes in it (no data descriptors), UTF-8 names flagged, the MS-DOS time as local time
//!   and the Unix time in an extended-timestamp field, Unix modes (0644 files, 0755 folders). Under
//!   the caps no field reaches ZIP64's thresholds, so none is written, and a layout that would need
//!   one is refused. No password, ever.

use super::archive::{ArchiveError, EntrySink, ZIP_DIRECTORY_MAX_BYTES};
use super::extract::{name_key, numbered};
use super::tools::{FetchError, RunControl, VersionReader};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;

/// At most this many files in one zip.
pub const COMPRESS_MAX_FILES: u64 = 10_000;
/// At most this many folders in one zip (each is a listing to walk).
pub const COMPRESS_MAX_FOLDERS: u64 = 10_000;
/// At most this many files and folders together: every one is an entry, and our extraction opens at most this many.
pub const COMPRESS_MAX_ITEMS: u64 = super::extract::EXTRACT_MAX_ENTRIES;
/// At most this many bytes of files in one zip.
pub const COMPRESS_MAX_INPUT_BYTES: u64 = GIB;
/// Past this many bytes of files, the sheet asks first.
pub const COMPRESS_CARD_BYTES: u64 = 256 * MIB;
/// Files whose bytes `measure` keeps for `write`, rather than reading them again, at most this many in all.
pub const COMPRESS_KEEP_BYTES: u64 = 64 * MIB;
/* What is read, packed and handed over at a time. */
const PIECE: usize = MIB as usize;

/* The readers' declared-ratio rule (extract.rs, archive.rs): at most 200:1 once an entry declares over 1 MiB. */
const RATIO: u64 = 200;
const RATIO_FROM: u64 = MIB;

const LOCAL: u64 = 30;
const CENTRAL: u64 = 46;
const END: u64 = 22;
/* The extended timestamp (0x5455) with the modification time only: its header and five bytes. */
const UT_EXTRA: u64 = 9;
const FLAG_UTF8: u16 = 0x0800;
const VERSION_NEEDED: u16 = 20;
/* Made by Unix (3), version 2.0: the external attributes are Unix modes. */
const VERSION_MADE_BY: u16 = 0x0314;
const FILE_MODE: u32 = 0o100644 << 16;
/* The Unix mode, and MS-DOS's directory bit for readers that look only at that. */
const FOLDER_MODE: u32 = (0o040755 << 16) | 0x10;

type Result<T> = std::result::Result<T, ArchiveError>;

fn refused<T>(code: &str) -> Result<T> {
    Err(ArchiveError::Refused { code: code.into() })
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// An item of the selection as the app walked it: its folder (an earlier item that is a folder;
/// none for the items selected), its name in Drive, whether it is a folder, a file's size, and its
/// modification time with the device's offset from UTC at that time, for the MS-DOS time.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct CompressItem {
    pub parent: Option<u32>,
    pub name: String,
    pub folder: bool,
    pub size: u64,
    pub modified_millis: Option<i64>,
    pub offset_seconds: i32,
}

/// One entry of the zip, in the order written: the item it comes from, its path (a folder's
/// without the trailing slash), its size, whether it is stored by its name, the MS-DOS date and
/// time (date << 16 | time) and the Unix time written beside it, when there is one that fits.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct CompressEntry {
    pub item: u32,
    pub path: String,
    pub folder: bool,
    pub size: u64,
    pub stored: bool,
    pub dos: u32,
    pub mtime: Option<u32>,
}

/// What the zip will hold: its entries, how many files and folders, their bytes in all, and the
/// zip's length were every file stored (the most it can be: what room is asked for).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct CompressPlan {
    pub entries: Vec<CompressEntry>,
    pub files: u32,
    pub folders: u32,
    pub total: u64,
    pub most: u64,
}

/// The caps, the same on every client: streaming keeps memory to a few pieces whatever the size.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct CompressLimits {
    pub files: u64,
    pub folders: u64,
    pub items: u64,
    pub input_bytes: u64,
    pub card_bytes: u64,
    pub keep_bytes: u64,
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn compress_limits() -> CompressLimits {
    CompressLimits {
        files: COMPRESS_MAX_FILES,
        folders: COMPRESS_MAX_FOLDERS,
        items: COMPRESS_MAX_ITEMS,
        input_bytes: COMPRESS_MAX_INPUT_BYTES,
        card_bytes: COMPRESS_CARD_BYTES,
        keep_bytes: COMPRESS_KEEP_BYTES,
    }
}

/* Extensions of files that are compressed already: deflating them again costs time and saves nothing. */
const STORED: &[&str] = &[
    // Images
    "jpg", "jpeg", "jpe", "jfif", "png", "gif", "webp", "heic", "heif", "avif", "jxl", // Audio
    "mp3", "m4a", "m4b", "aac", "ogg", "oga", "opus", "flac", "wma", "amr", // Video
    "mp4", "m4v", "mov", "mkv", "webm", "avi", "wmv", "3gp", "flv", "mpg", "mpeg", "ts",
    // Archives
    "zip", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar", "lz", "lzma", "br", "jar", "apk", "ipa", "dmg",
    // Documents
    "pdf", "epub", "docx", "xlsx", "pptx", "docm", "xlsm", "pptm", "odt", "ods", "odp", "pages", "numbers",
    "key", // Fonts
    "woff", "woff2",
];

/// Whether a file of this name is stored rather than deflated: compressed already, by its extension.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn compress_stores(name: String) -> bool {
    stored_by_name(&name)
}

pub(crate) fn stored_by_name(name: &str) -> bool {
    match name.rfind('.') {
        Some(dot) if dot > 0 => STORED.contains(&name[dot + 1..].to_lowercase().as_str()),
        _ => false,
    }
}

/// The zip's name before the next free number: "<name>.zip" for one item; for several, the
/// folder they are in ("<folder>.zip"), or "HushOS files.zip" at the top of the Drive, as a
/// download of the selection is named.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn compress_zip_name(items: Vec<String>, folder: Option<String>) -> String {
    let base = match (items.as_slice(), folder) {
        ([one], _) => one.clone(),
        (_, Some(folder)) if !folder.is_empty() => folder,
        _ => return "HushOS files.zip".into(),
    };
    // Drive takes 255 code points: room for ".zip" and the next free number (" (9999)") a save may add.
    format!("{}.zip", base.chars().take(ZIP_NAME_BASE_MAX).collect::<String>())
}

/// The most code points of a generated zip's name before ".zip": Drive's 255, less ".zip" and room
/// for the next free number (" (9999)") a save may add.
pub const ZIP_NAME_BASE_MAX: usize = 255 - 4 - 8;

/// Whether `name` is one Drive takes as a file's name (its `checkName`): 1 to 255 code points, no
/// slash, no control characters, not "." or "..". An edited zip name is held to it before a run starts.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn compress_name_valid(name: String) -> bool {
    let count = name.chars().count();
    (1..=255).contains(&count)
        && name != "."
        && name != ".."
        && !name.chars().any(|c| c == '/' || (c as u32) < 0x20 || (0x7f..=0x9f).contains(&(c as u32)))
}

/* A name as the zip holds it: a backslash is a separator to some readers, so it becomes `_`. */
fn zip_name(name: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    name.nfc().map(|c| if c == '\\' { '_' } else { c }).collect()
}

/// MS-DOS date and time (date << 16 | time) of `millis` at `offset_seconds` from UTC: before 1980
/// (or none) is 1980-01-01 00:00, after 2107 is the last second it holds.
pub(crate) fn dos_time(millis: Option<i64>, offset_seconds: i32) -> u32 {
    const FIRST: u32 = (1 << 5 | 1) << 16;
    let Some(millis) = millis else { return FIRST };
    let local = millis.div_euclid(1000) + i64::from(offset_seconds);
    let days = local.div_euclid(86_400);
    let seconds = local.rem_euclid(86_400);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    if year < 1980 {
        return FIRST;
    }
    if year > 2107 {
        return ((127 << 9 | 12 << 5 | 31) << 16) | (23 << 11 | 59 << 5 | 29);
    }
    let date = ((year - 1980) << 9 | month << 5 | day) as u32;
    let time = ((seconds / 3600) << 11 | (seconds % 3600 / 60) << 5 | ((seconds % 60) / 2)) as u32;
    date << 16 | time
}

/// The plan for the selection, or the refusal: `empty`, `too-many-files`, `too-many-folders`,
/// `too-many-items`, `too-large`, or `damaged` for items out of order (a parent after its child, or not a folder).
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn compress_plan(items: Vec<CompressItem>) -> Result<CompressPlan> {
    if items.is_empty() {
        return refused("empty");
    }
    let mut entries = Vec::with_capacity(items.len());
    let (mut files, mut folders, mut total) = (0u64, 0u64, 0u64);
    // Each item's path, and per folder (none for the top) the names taken and the next number to try.
    let mut paths: Vec<String> = Vec::with_capacity(items.len());
    let mut taken: HashSet<(Option<u32>, String)> = HashSet::new();
    let mut next_number: HashMap<(Option<u32>, String), u32> = HashMap::new();
    // The central directory's bytes so far: both readers refuse one past 16 MiB, so the plan does first.
    let mut directory = 0u64;
    for (index, item) in items.iter().enumerate() {
        if let Some(parent) = item.parent {
            if parent as usize >= index || !items[parent as usize].folder {
                return refused("damaged");
            }
        }
        if item.folder {
            folders += 1;
            if folders > COMPRESS_MAX_FOLDERS {
                return refused("too-many-folders");
            }
        } else {
            files += 1;
            if files > COMPRESS_MAX_FILES {
                return refused("too-many-files");
            }
            total = total.saturating_add(item.size);
            if total > COMPRESS_MAX_INPUT_BYTES {
                return refused("too-large");
            }
        }
        if files + folders > COMPRESS_MAX_ITEMS {
            return refused("too-many-items");
        }
        let mut name = zip_name(&item.name);
        if name.is_empty() {
            return refused("damaged");
        }
        let key = (item.parent, name_key(&name));
        if taken.contains(&key) {
            let mut n = next_number.get(&key).copied().unwrap_or(2);
            loop {
                let candidate = numbered(&name, n);
                n += 1;
                let candidate_key = (item.parent, name_key(&candidate));
                if !taken.contains(&candidate_key) {
                    next_number.insert(key.clone(), n);
                    name = candidate;
                    break;
                }
            }
        }
        taken.insert((item.parent, name_key(&name)));
        let mtime = item
            .modified_millis
            .map(|millis| millis.div_euclid(1000))
            .and_then(|seconds| u32::try_from(seconds).ok())
            .filter(|seconds| *seconds <= i32::MAX as u32);
        let path_len = match item.parent {
            Some(parent) => paths[parent as usize].len() + 1 + name.len(),
            None => name.len(),
        } as u64;
        directory += CENTRAL + path_len + u64::from(item.folder) + if mtime.is_some() { UT_EXTRA } else { 0 };
        if directory > ZIP_DIRECTORY_MAX_BYTES {
            return refused("directory-too-large");
        }
        let path = match item.parent {
            Some(parent) => format!("{}/{name}", paths[parent as usize]),
            None => name.clone(),
        };
        entries.push(CompressEntry {
            item: index as u32,
            path: path.clone(),
            folder: item.folder,
            size: if item.folder { 0 } else { item.size },
            stored: item.folder || stored_by_name(&name),
            dos: dos_time(item.modified_millis, item.offset_seconds),
            mtime,
        });
        paths.push(path);
    }
    let packed: Vec<u64> = entries.iter().map(|entry| entry.size).collect();
    let most = zip_length(&entries, &packed)?;
    Ok(CompressPlan { entries, files: files as u32, folders: folders as u32, total, most })
}

fn name_of(entry: &CompressEntry) -> Vec<u8> {
    let mut name = entry.path.clone().into_bytes();
    if entry.folder {
        name.push(b'/');
    }
    name
}

fn extra_len(entry: &CompressEntry) -> u64 {
    if entry.mtime.is_some() {
        UT_EXTRA
    } else {
        0
    }
}

/// The zip's exact length when each entry's data is `packed[i]` bytes, or `too-large` where a field
/// would need ZIP64 (never under the caps).
pub(crate) fn zip_length(entries: &[CompressEntry], packed: &[u64]) -> Result<u64> {
    if entries.len() != packed.len() || entries.len() >= 0xffff {
        return refused("too-large");
    }
    let mut offset = 0u64;
    let mut directory = 0u64;
    for (entry, packed) in entries.iter().zip(packed) {
        let name = name_of(entry).len() as u64;
        if name > 0xffff || *packed >= 0xffff_ffff || entry.size >= 0xffff_ffff {
            return refused("too-large");
        }
        offset += LOCAL + name + extra_len(entry) + packed;
        directory += CENTRAL + name + extra_len(entry);
    }
    if offset >= 0xffff_ffff || directory >= 0xffff_ffff {
        return refused("too-large");
    }
    Ok(offset + directory + END)
}

fn put16(out: &mut Vec<u8>, value: u16) {
    out.extend_from_slice(&value.to_le_bytes());
}
fn put32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

/* What `measure` found of one entry: its CRC-32, whether it is stored, and its data's length. */
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Measured {
    crc: u32,
    stored: bool,
    packed: u64,
}

fn local_header(entry: &CompressEntry, measured: Measured) -> Vec<u8> {
    let name = name_of(entry);
    let mut out = Vec::with_capacity(LOCAL as usize + name.len() + UT_EXTRA as usize);
    put32(&mut out, 0x0403_4b50);
    put16(&mut out, VERSION_NEEDED);
    put16(&mut out, FLAG_UTF8);
    put16(&mut out, if measured.stored { 0 } else { 8 });
    put16(&mut out, entry.dos as u16);
    put16(&mut out, (entry.dos >> 16) as u16);
    put32(&mut out, measured.crc);
    put32(&mut out, measured.packed as u32);
    put32(&mut out, entry.size as u32);
    put16(&mut out, name.len() as u16);
    put16(&mut out, extra_len(entry) as u16);
    out.extend_from_slice(&name);
    extra(&mut out, entry);
    out
}

fn extra(out: &mut Vec<u8>, entry: &CompressEntry) {
    if let Some(mtime) = entry.mtime {
        put16(out, 0x5455);
        put16(out, 5);
        out.push(1);
        put32(out, mtime);
    }
}

fn central_header(entry: &CompressEntry, measured: Measured, offset: u64) -> Vec<u8> {
    let name = name_of(entry);
    let mut out = Vec::with_capacity(CENTRAL as usize + name.len() + UT_EXTRA as usize);
    put32(&mut out, 0x0201_4b50);
    put16(&mut out, VERSION_MADE_BY);
    put16(&mut out, VERSION_NEEDED);
    put16(&mut out, FLAG_UTF8);
    put16(&mut out, if measured.stored { 0 } else { 8 });
    put16(&mut out, entry.dos as u16);
    put16(&mut out, (entry.dos >> 16) as u16);
    put32(&mut out, measured.crc);
    put32(&mut out, measured.packed as u32);
    put32(&mut out, entry.size as u32);
    put16(&mut out, name.len() as u16);
    put16(&mut out, extra_len(entry) as u16);
    put16(&mut out, 0);
    put16(&mut out, 0);
    put16(&mut out, 0);
    put32(&mut out, if entry.folder { FOLDER_MODE } else { FILE_MODE });
    put32(&mut out, offset as u32);
    out.extend_from_slice(&name);
    extra(&mut out, entry);
    out
}

fn end_record(entries: u64, directory: u64, offset: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(END as usize);
    put32(&mut out, 0x0605_4b50);
    put16(&mut out, 0);
    put16(&mut out, 0);
    put16(&mut out, entries as u16);
    put16(&mut out, entries as u16);
    put32(&mut out, directory as u32);
    put32(&mut out, offset as u32);
    put16(&mut out, 0);
    out
}

/*
 * One file's bytes packed: read a piece at a time from offset 0 (the same pieces on both passes),
 * the CRC-32 over them, and what goes into the zip handed to `out`: the bytes themselves when
 * stored, else raw deflate at the default level. Answers the CRC and the bytes handed over.
 */
fn pack(
    size: u64,
    stored: bool,
    read: &mut dyn FnMut(u64, usize) -> Result<Vec<u8>>,
    control: &RunControl,
    out: &mut dyn FnMut(&[u8]) -> Result<()>,
) -> Result<(u32, u64)> {
    let mut crc = crc32fast::Hasher::new();
    let mut handed = 0u64;
    let mut deflate = (!stored).then(|| flate2::Compress::new(flate2::Compression::default(), false));
    let mut buffer: Vec<u8> = Vec::with_capacity(if stored { 0 } else { PIECE + 1024 });
    let mut offset = 0u64;
    loop {
        let want = (size - offset).min(PIECE as u64) as usize;
        let piece = if want == 0 { Vec::new() } else { read(offset, want)? };
        if piece.len() != want {
            return refused("changed");
        }
        offset += want as u64;
        crc.update(&piece);
        control.progress().map_err(ArchiveError::from)?;
        let last = offset == size;
        match deflate.as_mut() {
            None => {
                handed += piece.len() as u64;
                out(&piece)?;
            }
            Some(compressor) => {
                let flush = if last { flate2::FlushCompress::Finish } else { flate2::FlushCompress::None };
                let mut input = piece.as_slice();
                loop {
                    buffer.clear();
                    let before_in = compressor.total_in();
                    let status = compressor
                        .compress_vec(input, &mut buffer, flush)
                        .map_err(|_| ArchiveError::Refused { code: "damaged".into() })?;
                    input = &input[(compressor.total_in() - before_in) as usize..];
                    handed += buffer.len() as u64;
                    out(&buffer)?;
                    let finished = matches!(status, flate2::Status::StreamEnd);
                    if finished || (!last && input.is_empty() && buffer.len() < buffer.capacity()) {
                        break;
                    }
                }
            }
        }
        if last {
            break;
        }
    }
    Ok((crc.finalize(), handed))
}

/* Where `write` puts the zip: pieces of a MiB to the app's sink, never a byte past the length. */
struct Out<'a> {
    sink: &'a dyn EntrySink,
    control: &'a RunControl,
    pending: Vec<u8>,
    written: u64,
    length: u64,
}

impl Out<'_> {
    fn put(&mut self, mut bytes: &[u8]) -> Result<()> {
        if self.written + self.pending.len() as u64 + bytes.len() as u64 > self.length {
            return refused("changed");
        }
        while !bytes.is_empty() {
            let take = (PIECE - self.pending.len()).min(bytes.len());
            self.pending.extend_from_slice(&bytes[..take]);
            bytes = &bytes[take..];
            if self.pending.len() == PIECE {
                self.flush()?;
            }
        }
        Ok(())
    }

    fn flush(&mut self) -> Result<()> {
        if self.pending.is_empty() {
            return Ok(());
        }
        let piece = std::mem::replace(&mut self.pending, Vec::with_capacity(PIECE));
        self.written += piece.len() as u64;
        self.control.progress().map_err(ArchiveError::from)?;
        let written = {
            let _waiting = self.control.hold();
            self.sink.write(piece)
        };
        written.map_err(|FetchError::Failed { reason }| ArchiveError::Failed { reason })?;
        self.control.progress().map_err(ArchiveError::from)?;
        Ok(())
    }
}

/* The composer's state: what was measured and kept, and how far the zip has been written. */
struct State {
    measured: Vec<Option<Measured>>,
    kept: Vec<Option<Vec<u8>>>,
    kept_bytes: u64,
    keep_limit: u64,
    /* The next entry `write` takes, where it starts, and each written entry's offset. */
    next: usize,
    offset: u64,
    offsets: Vec<u64>,
    length: Option<u64>,
    closed: bool,
}

/// The zip being made for one run (see the module's note): `measure` every file, then `length`,
/// then `write` every entry in order and `finish` with the directory. `close_composer` (or dropping it)
/// lets go of the bytes kept. One run's; its calls come from the run's thread.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct ZipComposer {
    plan: CompressPlan,
    state: Mutex<State>,
}

impl std::fmt::Debug for ZipComposer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ZipComposer").field("entries", &self.plan.entries.len()).finish()
    }
}

impl ZipComposer {
    /// For Rust callers: the plan already made.
    pub(crate) fn of(plan: CompressPlan, keep_bytes: u64) -> Arc<Self> {
        let count = plan.entries.len();
        Arc::new(ZipComposer {
            state: Mutex::new(State {
                // A folder needs no measuring: nothing in it, stored, CRC 0.
                measured: plan
                    .entries
                    .iter()
                    .map(|entry| entry.folder.then_some(Measured { crc: 0, stored: true, packed: 0 }))
                    .collect(),
                kept: vec![None; count],
                kept_bytes: 0,
                keep_limit: keep_bytes,
                next: 0,
                offset: 0,
                offsets: Vec::with_capacity(count),
                length: None,
                closed: false,
            }),
            plan,
        })
    }

    fn entry(&self, index: u32) -> Result<&CompressEntry> {
        self.plan.entries.get(index as usize).ok_or(ArchiveError::Refused { code: "damaged".into() })
    }

    /// `measure` over any source of the file's bytes by range (the tests, the reader).
    pub(crate) fn measure_with(
        &self,
        index: u32,
        size: u64,
        read: &mut dyn FnMut(u64, usize) -> Result<Vec<u8>>,
        control: &RunControl,
    ) -> Result<()> {
        let entry = self.entry(index)?.clone();
        {
            let state = lock(&self.state);
            if state.closed
                || entry.folder
                || state.measured[index as usize].is_some()
                || state.length.is_some()
            {
                return refused("damaged");
            }
        }
        if size != entry.size {
            return refused("changed");
        }
        // Kept whole when it fits what may still be kept; never more than that.
        let keep = {
            let state = lock(&self.state);
            state.kept_bytes + entry.size <= state.keep_limit
        };
        let mut kept: Vec<u8> = Vec::new();
        let mut reading = |offset: u64, length: usize| -> Result<Vec<u8>> {
            let piece = read(offset, length)?;
            if keep {
                kept.extend_from_slice(&piece);
            }
            Ok(piece)
        };
        let (crc, packed) = pack(entry.size, entry.stored, &mut reading, control, &mut |_| Ok(()))?;
        // Deflated and no smaller: stored after all.
        // Stored when deflating didn't make it smaller, and when it made it smaller than both readers
        // take (more than 200:1 once over 1 MiB: extract.rs's ratio), so HushOS opens what it wrote.
        let beyond_ratio = entry.size > RATIO_FROM && entry.size > RATIO.saturating_mul(packed);
        let measured = if entry.stored || packed >= entry.size || beyond_ratio {
            Measured { crc, stored: true, packed: entry.size }
        } else {
            Measured { crc, stored: false, packed }
        };
        let mut state = lock(&self.state);
        if state.closed {
            return refused("damaged");
        }
        state.measured[index as usize] = Some(measured);
        if keep {
            state.kept_bytes += entry.size;
            state.kept[index as usize] = Some(kept);
        }
        Ok(())
    }

    /// `write` of one entry over any source by range (the tests, the reader): its header, then its data.
    pub(crate) fn write_with(
        &self,
        index: u32,
        read: Option<&mut dyn FnMut(u64, usize) -> Result<Vec<u8>>>,
        sink: &dyn EntrySink,
        control: &RunControl,
    ) -> Result<()> {
        let entry = self.entry(index)?.clone();
        let (measured, kept, offset, length) = {
            let mut state = lock(&self.state);
            let Some(length) = state.length else { return refused("damaged") };
            if state.closed || state.next != index as usize {
                return refused("damaged");
            }
            let measured =
                state.measured[index as usize].ok_or(ArchiveError::Refused { code: "damaged".into() })?;
            (measured, state.kept[index as usize].take(), state.offset, length)
        };
        let mut out = Out { sink, control, pending: Vec::with_capacity(PIECE), written: offset, length };
        out.put(&local_header(&entry, measured))?;
        if !entry.folder {
            let mut kept_read = |offset: u64, length: usize| -> Result<Vec<u8>> {
                let kept = kept.as_ref().ok_or(ArchiveError::Refused { code: "damaged".into() })?;
                Ok(kept[offset as usize..offset as usize + length].to_vec())
            };
            let read: &mut dyn FnMut(u64, usize) -> Result<Vec<u8>> = if kept.is_some() {
                &mut kept_read
            } else if let Some(read) = read {
                read
            } else {
                return refused("damaged");
            };
            let mut handed = 0u64;
            let (crc, packed) = pack(entry.size, measured.stored, read, control, &mut |bytes| {
                handed += bytes.len() as u64;
                // Held to what `measure` found at the byte past it, not at the end.
                if handed > measured.packed {
                    return refused("changed");
                }
                out.put(bytes)
            })?;
            if crc != measured.crc || packed != measured.packed {
                return refused("changed");
            }
        }
        out.flush()?;
        let mut state = lock(&self.state);
        if state.closed {
            return refused("damaged");
        }
        state.offsets.push(offset);
        state.offset = out.written;
        state.next += 1;
        Ok(())
    }

    /// `finish` into any sink (the tests).
    pub(crate) fn finish_with(&self, sink: &dyn EntrySink, control: &RunControl) -> Result<()> {
        let (offsets, measured, start, length) = {
            let state = lock(&self.state);
            let Some(length) = state.length else { return refused("damaged") };
            if state.closed || state.next != self.plan.entries.len() {
                return refused("damaged");
            }
            (state.offsets.clone(), state.measured.clone(), state.offset, length)
        };
        let mut out = Out { sink, control, pending: Vec::with_capacity(PIECE), written: start, length };
        for (index, entry) in self.plan.entries.iter().enumerate() {
            let measured = measured[index].ok_or(ArchiveError::Refused { code: "damaged".into() })?;
            out.put(&central_header(entry, measured, offsets[index]))?;
        }
        let directory = out.written + out.pending.len() as u64 - start;
        out.put(&end_record(self.plan.entries.len() as u64, directory, start))?;
        out.flush()?;
        if out.written != length {
            return refused("changed");
        }
        lock(&self.state).offset = out.written;
        Ok(())
    }
}

fn reading(reader: Arc<VersionReader>) -> impl FnMut(u64, usize) -> Result<Vec<u8>> {
    move |offset, length| reader.read_at(offset, length as u64).map_err(ArchiveError::from)
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl ZipComposer {
    /// The zip for `plan`'s entries, keeping at most `keep_bytes` of files' bytes between the passes.
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(plan: CompressPlan, keep_bytes: u64) -> Arc<Self> {
        Self::of(plan, keep_bytes)
    }

    /// File entry `index` read once through `reader` under `control`: its CRC-32, whether deflating
    /// made it smaller, and its bytes kept when they fit. A reader of another size is `changed`.
    pub fn measure(&self, index: u32, reader: Arc<VersionReader>, control: Arc<RunControl>) -> Result<()> {
        let size = reader.size();
        let mut read = reading(reader);
        self.measure_with(index, size, &mut read, &control)?;
        control.check().map_err(ArchiveError::from)
    }

    /// The zip's exact length, once every file is measured: what the upload is begun at.
    pub fn length(&self) -> Result<u64> {
        let mut state = lock(&self.state);
        if state.closed {
            return refused("damaged");
        }
        let mut packed = Vec::with_capacity(state.measured.len());
        for measured in &state.measured {
            packed.push(measured.ok_or(ArchiveError::Refused { code: "damaged".into() })?.packed);
        }
        let length = zip_length(&self.plan.entries, &packed)?;
        state.length = Some(length);
        Ok(length)
    }

    /// Whether `write` needs a reader for entry `index`: a file whose bytes were not kept.
    pub fn needs_reading(&self, index: u32) -> bool {
        let state = lock(&self.state);
        self.plan.entries.get(index as usize).is_some_and(|entry| !entry.folder)
            && state.kept.get(index as usize).is_some_and(Option::is_none)
    }

    /// Entry `index`, the next in order, into `sink` a MiB at a time: its header, then its data read
    /// again (`reader`, when not kept) and held to what `measure` found. A wait on the sink stops the
    /// watchdog's clock.
    pub fn write(
        &self,
        index: u32,
        reader: Option<Arc<VersionReader>>,
        sink: Arc<dyn EntrySink>,
        control: Arc<RunControl>,
    ) -> Result<()> {
        let mut read = reader.map(reading);
        let read = read.as_mut().map(|read| read as &mut dyn FnMut(u64, usize) -> Result<Vec<u8>>);
        self.write_with(index, read, sink.as_ref(), &control)?;
        control.check().map_err(ArchiveError::from)
    }

    /// The central directory and its end, after the last entry: the zip's last bytes, exactly to its length.
    pub fn finish(&self, sink: Arc<dyn EntrySink>, control: Arc<RunControl>) -> Result<()> {
        self.finish_with(sink.as_ref(), &control)?;
        control.check().map_err(ArchiveError::from)
    }

    /// Lets go of every byte kept; later calls fail. (Not `close`: Kotlin's objects have one of their own.)
    pub fn close_composer(&self) {
        let mut state = lock(&self.state);
        state.closed = true;
        for kept in state.kept.iter_mut() {
            if let Some(bytes) = kept.as_mut() {
                bytes.fill(0);
            }
            *kept = None;
        }
        state.kept_bytes = 0;
    }
}

impl Drop for ZipComposer {
    fn drop(&mut self) {
        self.close_composer();
    }
}

#[cfg(test)]
mod tests;
