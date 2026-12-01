//! Extracting a zip into a new folder (docs/file-tools-design.md, feature (d) and section 3): the
//! plan made from the archive's listing before anything is created, and each planned file
//! inflated in turn: whole when it is small enough to hold (`extract_limits`' `hold_bytes`), else
//! a piece at a time into the app's upload (`ZipArchiveSession::extract_file_to`). The twin of
//! apps/web/src/lib/extract/plan.ts and engine.ts, held to the same plans and bytes by the fixtures
//! in e2e/fixtures/archives and their extract.json. Change one, change both.
//!
//! - The caps first, on what the directory declares: at most 10,000 entries, 4 GiB in all, and a
//!   declared ratio of at most 200:1 once an entry declares over 1 MiB. No cap on one entry: one
//!   too large to hold streams. A kept file HushOS can't decode refuses the run.
//! - One path function (`entry_path`): backslashes separate; an absolute path, a drive letter, a UNC
//!   path or any `..` is refused, never resolved; `.` and empty parts go; each part is made safe as
//!   a download's name is (`save_name`); more than 32 parts refuses the entry.
//! - Names in a folder compare as every client's next-name does (case aside, after NFC): folders
//!   named alike are one, in the first spelling; a file whose name a folder or an earlier file has
//!   takes the next number, in the directory's order.
//! - Links and special files, refused paths and entries too deep are left out and named; Mac
//!   resource entries are left out quietly and counted.

use super::archive::{save_name, ArchiveError, Entry, Listing, Lock, Zip};
use std::collections::{HashMap, HashSet};

const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;

/// At most this many entries in an archive to extract.
pub const EXTRACT_MAX_ENTRIES: u64 = 10_000;
/// At most this many bytes declared by an entry held whole while it uploads (a phone with little
/// memory holds less); a larger one streams (`ZipArchiveSession::extract_file_to`).
pub const EXTRACT_HOLD_BYTES: u64 = 256 * MIB;
/// How much of a streamed entry is handed to the app at a time.
pub(crate) const EXTRACT_PIECE_BYTES: usize = MIB as usize;
/// At most this many bytes declared in all.
pub const EXTRACT_MAX_TOTAL_BYTES: u64 = 4 * GIB;
/// At most this many parts in a path kept.
pub const EXTRACT_MAX_DEPTH: u32 = 32;
/// At most this many folders made, the new one aside.
pub const EXTRACT_MAX_FOLDERS: u64 = 10_000;
/// Drive's height bound: the destination's depth, the new folder and the deepest path together.
pub const EXTRACT_DRIVE_DEPTH: u32 = 64;
/// Past this many bytes declared, the sheet asks first.
pub const EXTRACT_CARD_BYTES: u64 = GIB;
const RATIO: u64 = 200;
const RATIO_FROM: u64 = MIB;

/// A folder the plan makes: its parent (0 is the new folder itself; folders count from 1, each
/// after its parent) and its name there.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ExtractFolder {
    pub parent: u32,
    pub name: String,
}

/// A file the plan makes: the entry it comes from, its folder, its name there and its declared
/// size, with the entry's own times for the app to date it by.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ExtractFile {
    pub index: u32,
    pub folder: u32,
    pub name: String,
    pub size: u64,
    /// MS-DOS date and time as stored (date << 16 | time), and the Unix time when the archive kept one.
    pub dos: u32,
    pub mtime_millis: Option<i64>,
}

/// An entry left out, by a path the person can read, and why: "link", "special", "unsafe-path"
/// or "too-deep".
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ExtractLeft {
    pub path: String,
    pub reason: String,
}

/// What extracting the archive makes: its folders, its files in the order of their data in the
/// archive (the order they are inflated in), what is left out, the Mac resource files left out
/// quietly, the deepest path's parts, the bytes declared, and whether a kept file needs the password.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ExtractPlan {
    pub folders: Vec<ExtractFolder>,
    pub files: Vec<ExtractFile>,
    pub left: Vec<ExtractLeft>,
    pub mac: u32,
    pub depth: u32,
    pub total: u64,
    pub locked: bool,
    /// The kept locked file a password is tried on first (the lowest in the directory): a Mac resource
    /// entry left out, under another password, never decides whether the right one opens the archive.
    pub locked_index: Option<u32>,
}

/// The caps for extraction on a phone, by its memory. An entry of at most a sixteenth of the
/// device's memory (64 to 256 MiB) is held whole while it uploads; a larger one streams, a piece at
/// a time. The sheet asks first past a quarter of memory (256 MiB to 1 GiB) declared in all. The
/// rest are section 3's, as on the web.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ExtractLimits {
    pub hold_bytes: u64,
    pub card_bytes: u64,
    pub total_bytes: u64,
    pub entries: u64,
    pub folders: u64,
    pub depth: u32,
    pub drive_depth: u32,
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn extract_limits(memory_bytes: u64) -> ExtractLimits {
    ExtractLimits {
        hold_bytes: (memory_bytes / 16).clamp(64 * MIB, EXTRACT_HOLD_BYTES),
        card_bytes: (memory_bytes / 4).clamp(256 * MIB, EXTRACT_CARD_BYTES),
        total_bytes: EXTRACT_MAX_TOTAL_BYTES,
        entries: EXTRACT_MAX_ENTRIES,
        folders: EXTRACT_MAX_FOLDERS,
        depth: EXTRACT_MAX_DEPTH,
        drive_depth: EXTRACT_DRIVE_DEPTH,
    }
}

/// What the plan needs of each entry.
#[derive(Debug, Clone)]
pub(crate) struct PlanEntry {
    pub index: u32,
    pub path: String,
    pub directory: bool,
    pub link: bool,
    pub special: bool,
    pub hidden: bool,
    pub size: u64,
    pub packed: u64,
    pub offset: u64,
    /// "ok", "method" or "encryption".
    pub support: &'static str,
    pub locked: bool,
    pub dos: u32,
    pub mtime: Option<i64>,
    /// A tar's sparse or multi-volume entry: the run can't be made without it, wherever it sits.
    pub stops: bool,
}

fn plan_refused<T>(code: &str) -> Result<T, ArchiveError> {
    Err(ArchiveError::Refused { code: code.into() })
}

/// A part as Drive keeps it: `save_name`'s rules (NFC, forbidden and invisible characters as `_`, no
/// dots or spaces at its end, a leading `_` for a Windows device name, at most 255 bytes), except that
/// its leading dots stay (owner, 2026-11-29): ".gitignore" stays ".gitignore". `.` and `..` never get
/// here; a part of dots alone ("...") is kept as it is, at most 255 of them. The web's `extractName`.
pub(crate) fn extract_name(part: &str) -> String {
    let dots = part.len() - part.trim_start_matches('.').len();
    if dots == part.len() {
        return part[..dots.min(255)].to_owned();
    }
    let lead = &part[..dots.min(200)];
    let rest = save_name(&part[dots..]);
    if lead.is_empty() || lead.len() + rest.len() <= 255 {
        return format!("{lead}{rest}");
    }
    // Too long with its dots: the rest cut between whole characters before its extension.
    let (stem, extension) = match rest.rfind('.') {
        Some(dot) if dot > 0 && rest.len() - dot <= 32 => (&rest[..dot], &rest[dot..]),
        _ => (&rest[..], ""),
    };
    let room = 255 - lead.len() - extension.len();
    let mut kept = String::new();
    for c in stem.chars() {
        if kept.len() + c.len_utf8() > room {
            break;
        }
        kept.push(c);
    }
    format!("{lead}{kept}{extension}")
}

/// The parts an entry is extracted to, or why it is refused ("unsafe-path", "too-deep"). No parts
/// at all is an empty list (the caller decides).
pub(crate) fn entry_path(path: &str) -> Result<Vec<String>, &'static str> {
    let slashed = path.replace('\\', "/");
    if slashed.starts_with('/') {
        return Err("unsafe-path");
    }
    let first = slashed.split('/').next().unwrap_or("").as_bytes();
    if first.len() >= 2 && first[0].is_ascii_alphabetic() && first[1] == b':' {
        return Err("unsafe-path");
    }
    let mut kept = Vec::new();
    for part in slashed.split('/') {
        match part {
            "" | "." => continue,
            ".." => return Err("unsafe-path"),
            _ => kept.push(part),
        }
    }
    if kept.len() > EXTRACT_MAX_DEPTH as usize {
        return Err("too-deep");
    }
    Ok(kept.into_iter().map(extract_name).collect())
}

/// `name` with the number `n`, as every client's next-name writes it ("a (2).txt"), its base cut
/// between whole characters so the whole stays within 255 bytes of UTF-8.
pub(crate) fn numbered(name: &str, n: u32) -> String {
    // A name's leading dots are part of its base, never where its extension starts: "..hidden" is
    // "..hidden (2)", ".env.local" is ".env (2).local".
    let lead = name.len() - name.trim_start_matches('.').len();
    let (mut base, mut extension) = match name.rfind('.') {
        Some(dot) if dot >= lead && dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name, ""),
    };
    if format!(" ({n}){extension}").len() > 200 {
        base = name;
        extension = "";
    }
    // A base of dots alone takes the number without a space ("...(2)"): a space after leading dots
    // is an edge a name's safe form drops, so "... (2)" would not be a name the path function makes.
    let space = if base.chars().all(|c| c == '.') { "" } else { " " };
    let suffix = format!("{space}({n}){extension}");
    let room = 255 - suffix.len();
    let mut kept = String::new();
    for c in base.chars() {
        if kept.len() + c.len_utf8() > room {
            break;
        }
        kept.push(c);
    }
    kept + &suffix
}

/// How names in one folder are compared: as every client's next-name does, case aside.
pub(crate) fn name_key(name: &str) -> String {
    name.to_lowercase()
}

/// A path for the person to read in the run's summary: controls and direction marks as `_`, at
/// most 200 characters.
pub(crate) fn shown_path(path: &str) -> String {
    let chars: Vec<char> = path
        .chars()
        .map(|c| {
            let code = c as u32;
            if code < 0x20
                || (0x7f..=0x9f).contains(&code)
                || code == 0x061c
                || code == 0x200e
                || code == 0x200f
                || (0x202a..=0x202e).contains(&code)
                || (0x2066..=0x2069).contains(&code)
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    if chars.len() > 200 {
        chars[..199].iter().collect::<String>() + "…"
    } else {
        chars.into_iter().collect()
    }
}

/// The plan, or the run's refusal. The caps are weighed in the web's order: the count, then each
/// kept file's method and encryption, the total, each declared ratio; then the folders.
pub(crate) fn plan_extraction(entries: &[PlanEntry]) -> Result<ExtractPlan, ArchiveError> {
    if entries.len() as u64 > EXTRACT_MAX_ENTRIES {
        return plan_refused("too-many-entries");
    }
    // Before any path is left out: a sparse or multi-volume entry stops the run even where the
    // plan would have left it out (a Mac resource folder, a path outside the folder).
    if entries.iter().any(|entry| entry.stops) {
        return plan_refused("method");
    }
    let mut left = Vec::new();
    let mut mac = 0u32;
    let mut kept: Vec<(&PlanEntry, Vec<String>)> = Vec::new();
    for entry in entries {
        if entry.hidden {
            if !entry.directory {
                mac += 1;
            }
            continue;
        }
        let mut leave =
            |reason: &str| left.push(ExtractLeft { path: shown_path(&entry.path), reason: reason.into() });
        if entry.link {
            leave("link");
            continue;
        }
        if entry.special {
            leave("special");
            continue;
        }
        match entry_path(&entry.path) {
            Err(reason) => leave(reason),
            Ok(parts) if parts.is_empty() => {
                if !entry.directory {
                    leave("unsafe-path");
                }
            }
            Ok(parts) => kept.push((entry, parts)),
        }
    }
    let files = || kept.iter().filter(|(entry, _)| !entry.directory);
    for (entry, _) in files() {
        if entry.support != "ok" {
            return plan_refused(entry.support);
        }
    }
    let mut total = 0u64;
    for (entry, _) in files() {
        total = total.saturating_add(entry.size);
    }
    if total > EXTRACT_MAX_TOTAL_BYTES {
        return plan_refused("too-large");
    }
    for (entry, _) in files() {
        if entry.size > RATIO_FROM && entry.size > RATIO.saturating_mul(entry.packed) {
            return plan_refused("ratio");
        }
    }

    let mut folders: Vec<ExtractFolder> = Vec::new();
    let mut taken: HashMap<u32, HashSet<String>> = HashMap::from([(0, HashSet::new())]);
    let mut children: HashMap<(u32, String), u32> = HashMap::new();
    let mut folder_of = |parts: &[String],
                         folders: &mut Vec<ExtractFolder>,
                         taken: &mut HashMap<u32, HashSet<String>>|
     -> Result<u32, ArchiveError> {
        let mut at = 0u32;
        for part in parts {
            let key = (at, name_key(part));
            let next = match children.get(&key) {
                Some(next) => *next,
                None => {
                    if folders.len() as u64 >= EXTRACT_MAX_FOLDERS {
                        return plan_refused("too-many-folders");
                    }
                    folders.push(ExtractFolder { parent: at, name: part.clone() });
                    let next = folders.len() as u32;
                    taken.entry(at).or_default().insert(key.1.clone());
                    taken.insert(next, HashSet::new());
                    children.insert(key, next);
                    next
                }
            };
            at = next;
        }
        Ok(at)
    };
    // Every entry kept is already in the directory's order.
    let mut depth = 0u32;
    for (entry, parts) in &kept {
        let parents = if entry.directory { &parts[..] } else { &parts[..parts.len() - 1] };
        folder_of(parents, &mut folders, &mut taken)?;
        depth = depth.max(parts.len() as u32);
    }
    let mut named: Vec<(u64, ExtractFile)> = Vec::new();
    // The next number to try for a name in a folder, once it has been numbered.
    let mut next: HashMap<(u32, String), u32> = HashMap::new();
    for (entry, parts) in files() {
        let folder = folder_of(&parts[..parts.len() - 1], &mut folders, &mut taken)?;
        let names = taken.entry(folder).or_default();
        let wanted = &parts[parts.len() - 1];
        let mut name = wanted.clone();
        // Numbering goes on from where this name's last stopped (every number below it is taken),
        // so 10,000 files of one name cost 10,000 tries, not 50 million.
        let counter = (folder, name_key(wanted));
        let mut n = next.get(&counter).copied().unwrap_or(2);
        while names.contains(&name_key(&name)) {
            name = numbered(wanted, n);
            n += 1;
        }
        if &name != wanted {
            next.insert(counter, n);
        }
        names.insert(name_key(&name));
        named.push((
            entry.offset,
            ExtractFile {
                index: entry.index,
                folder,
                name,
                size: entry.size,
                dos: entry.dos,
                mtime_millis: entry.mtime,
            },
        ));
    }
    if named.is_empty() && folders.is_empty() {
        return plan_refused("empty");
    }
    named.sort_by_key(|(offset, file)| (*offset, file.index));
    let locked = files().any(|(entry, _)| entry.locked);
    let locked_index = files().filter(|(entry, _)| entry.locked).map(|(entry, _)| entry.index).min();
    Ok(ExtractPlan {
        folders,
        files: named.into_iter().map(|(_, file)| file).collect(),
        left,
        mac,
        depth,
        total,
        locked,
        locked_index,
    })
}

/// What the plan needs of each entry of an open archive, in the directory's order.
/// `tar`: a tar's listing, whose unsupported entries (sparse, multi-volume) stop the run.
pub(crate) fn plan_entries(listing: &Listing, tar: bool) -> Vec<PlanEntry> {
    let listed: HashMap<u32, (&str, bool)> =
        listing.listed.iter().map(|item| (item.index, (item.path.as_str(), item.hidden))).collect();
    listing
        .entries
        .iter()
        .map(|entry: &Entry| {
            let (path, hidden) = listed.get(&entry.index).copied().unwrap_or((entry.path.as_str(), false));
            PlanEntry {
                index: entry.index,
                path: path.to_owned(),
                directory: entry.directory,
                link: entry.link,
                special: entry.special,
                hidden,
                size: entry.size,
                packed: entry.packed,
                offset: entry.offset,
                support: super::archive::support_of(entry),
                locked: entry.lock != Lock::None,
                dos: entry.dos,
                mtime: entry.mtime,
                stops: tar && entry.method == super::tar::UNSUPPORTED_METHOD,
            }
        })
        .collect()
}

impl Zip {
    /// The plan for extracting this archive.
    pub(crate) fn extraction_plan(&self) -> Result<ExtractPlan, ArchiveError> {
        let listing = self.listing()?;
        plan_extraction(&plan_entries(&listing, self.tar.is_some()))
    }
}

/// Each folder's and file's whole path inside the new folder, `/` between parts.
#[cfg(test)]
pub(crate) fn plan_paths(plan: &ExtractPlan) -> (Vec<String>, Vec<String>) {
    let mut paths = vec![String::new()];
    for folder in &plan.folders {
        let path = if folder.parent == 0 {
            folder.name.clone()
        } else {
            format!("{}/{}", paths[folder.parent as usize], folder.name)
        };
        paths.push(path);
    }
    let files = plan
        .files
        .iter()
        .map(|file| {
            if file.folder == 0 {
                file.name.clone()
            } else {
                format!("{}/{}", paths[file.folder as usize], file.name)
            }
        })
        .collect();
    (paths[1..].to_vec(), files)
}

#[cfg(test)]
mod tests;
