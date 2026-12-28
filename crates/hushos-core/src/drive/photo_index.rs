//! The photo index (docs/photos-design.md 4.2): what Photos draws from before the tree is open, one for
//! each space on a phone, a copy of what the tree says and never more than that. The bytes, the seal and
//! every rule are written down in `fixtures/photo-index-cases.md`; the web's twin is
//! `packages/crypto/src/drive/photo-index.ts`, and both are held to `fixtures/photo-index-cases.json`.
//!
//! The index stays in the core, where 50,000 photos are 4 MB in one piece: an app tells it what the tree
//! has, and asks for the few photos it draws ([`crate::photo_timeline`]). It fetches nothing and opens no
//! file; the app reads and writes the sealed bytes.
//!
//! How an app keeps one in step:
//!
//! 1. [`photo_index`] with what the phone kept, and draw from it at once.
//! 2. As the tree opens, hand its files over ([`PhotoIndex::rows`]); all of them once, between
//!    [`PhotoIndex::walk_begins`] and [`PhotoIndex::walk_ends`], and after that whatever changed.
//! 3. While [`PhotoIndex::due`] names files, open their `photo` values ([`PhotoIndex::opened`]).
//! 4. Now and then, and before the app sleeps, keep [`PhotoIndex::seal`]'s bytes.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::json;
use zeroize::Zeroizing;

use crate::drive::free_name::split_name;
use crate::drive::photo::{
    photo_open_tagged, photo_tag_key, OpenedPhoto, PhotoContext, PhotoDetails, PhotoKind, PhotoOwner,
    PhotoPair, PhotoSpot, PhotoTaken,
};
use crate::primitives::bytes::{random, Redacted, SecretBytes, KEY_BYTES, NONCE_BYTES};
use crate::primitives::canonical::uuid;
use crate::primitives::envelope::{context, open, seal_with_nonce};
use crate::primitives::error::{input, CoreResult};
use crate::tools::photo_said::kind_of;
use crate::trust::contacts::hkdf;

const LAYOUT: u8 = 1;
const HEAD: usize = 16;
const EARLIER_KEYS: usize = 8;
const ENTRY: usize = 80;
/* An index is a whole number of these: a locked phone doesn't say how many photos it has. */
const STEP: usize = 64 * 1024;
const SEAL: u8 = 1;

const VERSION: usize = 16;
const DETAILS: usize = 32;
const KIND: usize = 36;
const MARKS: usize = 37;
const TIME_STATE: usize = 38;
const PLACE_STATE: usize = 39;
const TIME: usize = 40;
const OFFSET: usize = 48;
const PAIR_ROLE: usize = 50;
const LATITUDE: usize = 52;
const LONGITUDE: usize = 56;
const LENGTH: usize = 60;
const PAIR_ID: usize = 64;

pub(crate) const SHOWN: u8 = 1;
const THUMBNAIL: u8 = 2;
const EDITED: u8 = 4;
/* This account sealed what the entry says. */
const OWN: u8 = 8;
/* In a family's index: one's own, and in Yours too. Worked out from the tree, as `SHOWN`. */
pub(crate) const YOURS: u8 = 16;

const PICTURE: u8 = 2;
const VIDEO: u8 = 3;
const LOCAL: u8 = 2;
const LOCAL_NO_OFFSET: u8 = 3;
const UTC: u8 = 4;
const LIVE_STILL: u8 = 2;
const LIVE_VIDEO: u8 = 3;
const RAW: u8 = 4;
const RAW_JPEG: u8 = 5;

/*
 * What a camera writes, by name or by type: JPEG, HEIC and RAW. Those are in the timeline as they are; any
 * other picture, also of a format nobody here has heard of, only once it says when it was taken.
 */
const CAMERA: &str =
    "jpg jpeg jpe jfif heic heif hif dng cr2 cr3 crw nef nrw arw srf sr2 raf orf rw2 pef srw \
    x3f raw rwl iiq 3fr erf";
const CAMERA_TYPES: &str =
    "jpeg jpg pjpeg heic heif heic-sequence heif-sequence dng x-adobe-dng x-canon-cr2 \
    x-canon-cr3 x-canon-crw x-nikon-nef x-nikon-nrw x-sony-arw x-sony-srf x-sony-sr2 x-fuji-raf \
    x-olympus-orf x-panasonic-rw2 x-panasonic-raw x-pentax-pef x-samsung-srw x-sigma-x3f x-leica-rwl \
    x-phaseone-iiq x-hasselblad-3fr x-epson-erf";

pub(crate) type Id = [u8; 16];

fn id_of(text: &str, what: &str) -> CoreResult<Id> {
    let text = text.to_ascii_lowercase();
    let hex = uuid(&text, what)?.replace('-', "");
    Ok(u128::from_str_radix(&hex, 16).expect("32 hex digits").to_be_bytes())
}

pub(crate) fn id_text(id: &Id) -> String {
    let hex = format!("{:032x}", u128::from_be_bytes(*id));
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/* One photo's 80 bytes. */
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Entry([u8; ENTRY]);

impl Entry {
    fn take<const N: usize>(&self, at: usize) -> [u8; N] {
        self.0[at..at + N].try_into().expect("inside the entry")
    }
    fn put(&mut self, at: usize, bytes: &[u8]) {
        self.0[at..at + bytes.len()].copy_from_slice(bytes);
    }
    pub(crate) fn id(&self) -> Id {
        self.take(0)
    }
    pub(crate) fn version(&self) -> Id {
        self.take(VERSION)
    }
    fn details(&self) -> u32 {
        u32::from_be_bytes(self.take(DETAILS))
    }
    pub(crate) fn marks(&self) -> u8 {
        self.0[MARKS]
    }
    pub(crate) fn is_video(&self) -> bool {
        self.0[KIND] == VIDEO
    }
    pub(crate) fn has_thumbnail(&self) -> bool {
        self.marks() & THUMBNAIL != 0
    }
    /* What the camera's clock said: the time stands as it is, wherever it was. */
    pub(crate) fn is_local(&self) -> bool {
        matches!(self.0[TIME_STATE], LOCAL | LOCAL_NO_OFFSET)
    }
    /* It says when it was taken. A state added later doesn't, until this app knows it. */
    pub(crate) fn is_dated(&self) -> bool {
        self.is_local() || self.0[TIME_STATE] == UTC
    }
    pub(crate) fn time(&self) -> i64 {
        i64::from_be_bytes(self.take(TIME))
    }
    pub(crate) fn length_ms(&self) -> Option<u32> {
        Some(u32::from_be_bytes(self.take(LENGTH))).filter(|length| *length > 0)
    }
    fn role(&self) -> u8 {
        self.0[PAIR_ROLE]
    }
    fn pair(&self) -> Id {
        self.take(PAIR_ID)
    }
}

/* All an entry says of the file itself; whether it's shown hangs on more (`Inner::judge`). */
fn entry_of(row: &Row, details: u32, said: Option<(&PhotoDetails, bool)>) -> Entry {
    let mut entry = Entry([0; ENTRY]);
    entry.put(0, &row.id);
    entry.put(VERSION, &row.version);
    entry.put(DETAILS, &details.to_be_bytes());
    entry.0[KIND] = if row.video { VIDEO } else { PICTURE };
    entry.0[MARKS] = if row.thumbnail { THUMBNAIL } else { 0 };
    entry.put(TIME, &row.changed_at.to_be_bytes());
    let Some((said, own)) = said else { return entry };
    if said.edited {
        entry.0[MARKS] |= EDITED;
    }
    if own {
        entry.0[MARKS] |= OWN;
    }
    let (state, at, offset) = match said.taken {
        PhotoTaken::Unknown => (0, row.changed_at, 0),
        PhotoTaken::None => (1, row.changed_at, 0),
        PhotoTaken::Local { at, offset_minutes } => (LOCAL, at, offset_minutes),
        PhotoTaken::LocalNoOffset { at } => (LOCAL_NO_OFFSET, at, 0),
        PhotoTaken::Utc { at } => (UTC, at, 0),
    };
    entry.0[TIME_STATE] = state;
    entry.put(TIME, &at.to_be_bytes());
    entry.put(OFFSET, &offset.to_be_bytes());
    entry.0[PLACE_STATE] = match said.place {
        PhotoSpot::Unknown => 0,
        PhotoSpot::None => 1,
        PhotoSpot::At { latitude_e6, longitude_e6 } => {
            entry.put(LATITUDE, &latitude_e6.to_be_bytes());
            entry.put(LONGITUDE, &longitude_e6.to_be_bytes());
            2
        }
    };
    if row.video {
        entry.put(LENGTH, &said.length_ms.unwrap_or(0).to_be_bytes());
    }
    let (role, pair) = match &said.pair {
        PhotoPair::Unknown => (0, None),
        PhotoPair::None => (1, None),
        PhotoPair::LiveStill { id } => (LIVE_STILL, Some(id)),
        PhotoPair::LiveVideo { id } => (LIVE_VIDEO, Some(id)),
        PhotoPair::Raw { id } => (RAW, Some(id)),
        PhotoPair::RawJpeg { id } => (RAW_JPEG, Some(id)),
    };
    entry.0[PAIR_ROLE] = role;
    if let Some(id) = pair.and_then(|id| u128::from_str_radix(id, 16).ok()) {
        entry.put(PAIR_ID, &id.to_be_bytes());
    }
    entry
}

/* The bytes that are sealed: a head, the entries, and zeros up to the next step. */
fn pack(entries: &[Entry], earlier_keys: u8) -> Vec<u8> {
    let filled = HEAD + entries.len() * ENTRY;
    let mut out = Vec::with_capacity(filled.next_multiple_of(STEP));
    out.resize(HEAD, 0);
    out[0] = LAYOUT;
    out[4..8].copy_from_slice(&(entries.len() as u32).to_be_bytes());
    out[EARLIER_KEYS] = earlier_keys;
    for entry in entries {
        out.extend_from_slice(&entry.0);
    }
    out.resize(filled.next_multiple_of(STEP), 0);
    out
}

/* The entries of an opened index, and how many earlier keys it was made with; `None` for one of another
 * layout, or of a length its head doesn't make. */
fn unpack(body: &[u8]) -> Option<(Vec<Entry>, u8)> {
    if body.len() < HEAD || body[0] != LAYOUT {
        return None;
    }
    let count = u32::from_be_bytes(body[4..8].try_into().expect("four bytes")) as usize;
    let filled = count.checked_mul(ENTRY)?.checked_add(HEAD)?;
    if body.len() != filled.checked_next_multiple_of(STEP)? {
        return None;
    }
    let (entries, _) = body[HEAD..filled].as_chunks::<ENTRY>();
    Some((entries.iter().copied().map(Entry).collect(), body[EARLIER_KEYS]))
}

/* The half that stands for a pair: a Live Photo's still, or a RAW's JPEG. */
fn is_picture(entry: &Entry) -> bool {
    matches!(entry.role(), LIVE_STILL | RAW_JPEG)
}

/* What an index is sealed under and bound to, for one account and one space. */
struct Place {
    key: Zeroizing<[u8; KEY_BYTES]>,
    bound: Vec<u8>,
}

impl Place {
    fn new(owner: &PhotoOwner, workspace_id: &str) -> CoreResult<Self> {
        if owner.account_key.len() != KEY_BYTES {
            return Err(input("Invalid account key."));
        }
        let user = owner.user_id.to_ascii_lowercase();
        let (user, space) = (uuid(&user, "user id")?, uuid(workspace_id, "workspace id")?);
        let info = context(&[json!("hushos/photo-index/v1"), json!(user), json!(space)]);
        Ok(Self {
            key: hkdf(&owner.account_key, &info)?,
            bound: context(&[json!("hushos/photo-index"), json!(SEAL), json!(user), json!(space)]),
        })
    }
    fn seal(&self, body: &[u8], nonce: &[u8]) -> CoreResult<Vec<u8>> {
        let mut out = vec![SEAL];
        out.extend_from_slice(nonce);
        out.extend(seal_with_nonce(self.key.as_ref(), nonce, body, &self.bound)?);
        Ok(out)
    }
    /* What an index holds; `None` for one that doesn't open here, which is thrown away and built again. */
    fn open(&self, sealed: &[u8]) -> Option<(Vec<Entry>, u8)> {
        let (SEAL, sealed) = sealed.split_first().map(|(first, rest)| (*first, rest))? else { return None };
        unpack(&open(self.key.as_ref(), sealed, &self.bound).ok()?)
    }
}

/// A file as the tree has it now, whatever kind of file it is: the index takes the pictures and the
/// videos. Never one that is in the Trash or below a folder that is, that didn't open, or that has no
/// version yet.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoRow {
    pub id: String,
    /// Its current version's.
    pub version_id: String,
    /// The number of its sealed details (`metadataVersion`).
    pub details_version: u32,
    pub name: String,
    pub mime: Option<String>,
    pub folder_id: String,
    /// Below a folder one of this person's phones backs up to, at any depth.
    pub backed_up: bool,
    /// Right in an album ([`crate::is_album`]), not in a folder below one.
    #[cfg_attr(feature = "uniffi", uniffi(default = false))]
    pub album: bool,
    /// When it was last changed, in milliseconds since 1970: `modified` in its sealed details, else when
    /// its version was made. Never the server's `updatedAt`, which a move changes too.
    pub changed_at: i64,
    pub thumbnail: bool,
    /// Whether its details have a `photo` value ([`crate::photo_attribute`]).
    pub has_value: bool,
}

/// A file whose `photo` value is to be opened.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoDue {
    pub id: String,
    /// Which of its rows asks: given back with the value ([`PhotoValue`]).
    pub turn: u64,
}

/// A file [`PhotoIndex::due`] named, with its `photo` value.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoValue {
    /// The one it was named with. The index heard of the file since (it changed, or it is gone): then the value
    /// says of what it was, and is dropped.
    pub turn: u64,
    /// As the tree has it now, read after it was named: that may be more than the index knew when it asked.
    pub row: PhotoRow,
    /// The stored object of its version.
    pub object_id: String,
    pub value: String,
    /// Its content key; `None` where it isn't there now. The photo then stands at the day its file was
    /// changed, and is asked for again after the next start.
    pub content_key: Option<SecretBytes>,
}

/// How an index stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoProgress {
    /// Another number than before: something changed, so what was drawn is drawn again.
    pub revision: u64,
    /// The whole tree was handed over, and every photo in here is as the tree has it.
    pub settled: bool,
    /// Photos whose value is still to be opened.
    pub to_read: u32,
}

/// An index as the phone keeps it.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SealedPhotoIndex {
    pub bytes: Vec<u8>,
    /// What it holds ([`PhotoProgress`]): kept again once there is another.
    pub revision: u64,
}

/// A file as the index read it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoFileRef {
    pub id: String,
    pub version_id: String,
    pub details_version: u32,
}

/// A photo, and the file that stands hidden behind it: a Live Photo's video, or a JPEG's RAW.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoHalves {
    pub photo: PhotoFileRef,
    pub behind: PhotoFileRef,
}

/* What of a file's place in the tree says whether it's in the timeline. */
#[derive(Clone, Copy)]
struct Standing {
    folder: Id,
    /* A camera's own format, which is a photo without a date too. */
    camera: bool,
    backed_up: bool,
    album: bool,
}

/* A file as the tree last had it. */
struct Row {
    id: Id,
    version: Id,
    details: u32,
    video: bool,
    changed_at: i64,
    thumbnail: bool,
    /* Its name before the ending, in lower case. */
    stem: Box<str>,
    now: Standing,
    /* As it stood when its entry was made, which is drawn until the new value is read; `None` for one kept
     * from an earlier start that the tree has changed since: that stays as it was kept. */
    drawn: Option<Standing>,
    /* Which handing over it came with (`Inner::turn`). */
    turn: u64,
    /* Asked for without its key: not again in this run. */
    asked: bool,
    /* The walk it was last handed over in. */
    walk: u32,
}

fn listed(list: &str, word: &str) -> bool {
    list.split_ascii_whitespace().any(|one| one == word)
}

fn is_cameras(name: &str, mime: &str) -> bool {
    let ending = name.rfind('.').filter(|at| *at > 0).map(|at| name[at + 1..].to_lowercase());
    let mut parts = mime.split('/');
    ending.is_some_and(|ending| listed(CAMERA, &ending))
        || (parts.next() == Some("image") && listed(CAMERA_TYPES, parts.next().unwrap_or_default()))
}

/// Whether a file on its way up won't be among the photos (`said`: what its bytes say, [`crate::photo_read`]): a
/// picture without a date taken, in no format a camera writes. Someone who adds it from Photos is told.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_left_out(name: String, mime: Option<String>, said: PhotoDetails) -> bool {
    let dated = !matches!(said.taken, PhotoTaken::Unknown | PhotoTaken::None);
    said.kind == PhotoKind::Picture && !dated && !is_cameras(&name, &mime.unwrap_or_default().to_lowercase())
}

/// That, of everything one upload from Photos added; `None` where nothing was left out.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photos_left_out(count: u32) -> Option<String> {
    match count {
        0 => None,
        1 => Some("1 photo has no date, so it’ll only show in My files.".into()),
        _ => Some(format!("{count} photos have no date, so they’ll only show in My files.")),
    }
}

impl Row {
    /* `None` for what is neither a picture nor a video. */
    fn of(row: &PhotoRow, walk: u32) -> CoreResult<(Id, Option<Self>)> {
        let id = id_of(&row.id, "file id")?;
        let mime = row.mime.as_deref().unwrap_or_default().to_lowercase();
        let video = match kind_of(&row.name, &mime) {
            PhotoKind::Picture => false,
            PhotoKind::Video => true,
            _ => return Ok((id, None)),
        };
        let row = Self {
            id,
            version: id_of(&row.version_id, "version id")?,
            details: row.details_version,
            video,
            changed_at: row.changed_at,
            thumbnail: row.thumbnail,
            stem: split_name(&row.name).0.to_lowercase().into(),
            now: Standing {
                folder: id_of(&row.folder_id, "folder id")?,
                camera: is_cameras(&row.name, &mime),
                backed_up: row.backed_up,
                album: row.album,
            },
            drawn: None,
            turn: 0,
            asked: false,
            walk,
        };
        Ok((id, Some(row)))
    }
    /* Whether `entry` was made from this very version and these very details. */
    fn made(&self, entry: &Entry) -> bool {
        entry.version() == self.version
            && (entry.details() == self.details || (self.asked && entry.details() == 0))
    }
}

#[derive(Default)]
struct Inner {
    /* Shared with the timelines made from it; copied when it changes while one is held. */
    table: Arc<Vec<Entry>>,
    slots: HashMap<Id, usize>,
    /* The photos of the tree, those whose value is still to be opened too. */
    rows: HashMap<Id, Row>,
    /* Those, by when they were changed. */
    due: BTreeSet<(i64, Id)>,
    /* The last row's that was handed over: no two have one. */
    turn: u64,
    revision: u64,
    /* What is shown was worked out since the last change. */
    judged: bool,
    whole: bool,
    walk: u32,
}

impl Inner {
    fn holding(table: Vec<Entry>) -> Option<Self> {
        let slots: HashMap<Id, usize> =
            table.iter().enumerate().map(|(slot, entry)| (entry.id(), slot)).collect();
        // A photo in it twice: nothing here writes that.
        (slots.len() == table.len()).then(|| Self { table: Arc::new(table), slots, ..Self::default() })
    }

    fn changed(&mut self) {
        self.revision += 1;
        self.judged = false;
    }

    fn put(&mut self, entry: Entry) {
        let table = Arc::make_mut(&mut self.table);
        match self.slots.get(&entry.id()) {
            Some(slot) => table[*slot] = entry,
            None => {
                self.slots.insert(entry.id(), table.len());
                table.push(entry);
            }
        }
        self.changed();
    }

    fn lose(&mut self, id: &Id) {
        if let Some(row) = self.rows.remove(id) {
            self.due.remove(&(row.changed_at, *id));
            self.judged = false;
        }
        let Some(slot) = self.slots.remove(id) else { return };
        let table = Arc::make_mut(&mut self.table);
        table.swap_remove(slot);
        if let Some(moved) = table.get(slot) {
            self.slots.insert(moved.id(), slot);
        }
        self.changed();
    }

    /* The tree has this file, and its value where it was opened (`asked` where that was tried). */
    fn stands(&mut self, mut row: Row, has_value: bool) {
        let id = row.id;
        if let Some(before) = self.rows.get(&id) {
            self.due.remove(&(before.changed_at, id));
            row.asked = before.asked && before.version == row.version && before.details == row.details;
            row.drawn = before.drawn;
        }
        if self.slots.get(&id).is_some_and(|slot| row.made(&self.table[*slot])) {
            row.drawn = Some(row.now);
        } else if has_value {
            // Drawn as it was until it's read; one never seen comes then.
            self.due.insert((row.changed_at, id));
        } else {
            row.drawn = Some(row.now);
            self.put(entry_of(&row, row.details, None));
        }
        self.keep(row);
    }

    fn keep(&mut self, mut row: Row) {
        self.turn += 1;
        row.turn = self.turn;
        self.rows.insert(row.id, row);
        self.judged = false;
    }

    /* What the value of the row of `turn` says; nothing where another was handed over since, or it's gone. */
    fn opened(&mut self, id: Id, turn: u64, row: Option<Row>, said: Option<OpenedPhoto>) {
        let Some(before) = self.rows.get(&id).filter(|before| before.turn == turn) else { return };
        // No picture any more: its news is on its way.
        let Some(mut row) = row else { return self.lose(&id) };
        self.due.remove(&(before.changed_at, id));
        row.walk = before.walk;
        row.drawn = Some(row.now);
        row.asked = said.is_none();
        let entry = match &said {
            // No details have the number 0: the next start asks again.
            None => entry_of(&row, 0, None),
            Some(OpenedPhoto::Open { details, own }) => entry_of(&row, row.details, Some((details, *own))),
            Some(_) => entry_of(&row, row.details, None),
        };
        self.put(entry);
        self.keep(row);
    }

    /*
     * Which photos are in the timeline, as the tree now has them. Of a Live Photo's two files, and of a RAW
     * and its JPEG, the picture every app can show stands for both, where both are in one folder: the same
     * id in another folder is no pair. One whose row isn't here yet stays as it was kept, and one that is still
     * to be read again as it stood when it was read: what the tree says of it now and what its entry says are
     * of two files.
     */
    fn judge(&mut self) {
        if self.judged {
            return;
        }
        let known: Vec<(usize, &Entry, Standing)> = self
            .table
            .iter()
            .enumerate()
            .filter_map(|(slot, entry)| Some((slot, entry, self.rows.get(&entry.id())?.drawn?)))
            .collect();
        let pictures: HashSet<(u8, Id, Id)> = known
            .iter()
            .filter(|(_, entry, _)| is_picture(entry))
            .map(|(_, entry, stood)| (entry.role(), stood.folder, entry.pair()))
            .collect();
        let shown = |entry: &Entry, stood: &Standing| {
            let hidden = match entry.role() {
                LIVE_VIDEO => pictures.contains(&(LIVE_STILL, stood.folder, entry.pair())),
                RAW => pictures.contains(&(RAW_JPEG, stood.folder, entry.pair())),
                _ => false,
            };
            !hidden
                && (entry.is_video() || entry.is_dated() || stood.backed_up || stood.album || stood.camera)
        };
        // A family's photo is in Yours too where it is one's own, unless it was put into an album: there it is
        // a copy of what Yours has.
        let yours =
            |entry: &Entry, stood: &Standing| entry.marks() & OWN != 0 && (!stood.album || stood.backed_up);
        let turned: Vec<(usize, u8)> = known
            .iter()
            .map(|(slot, entry, stood)| {
                let mark = |on: bool, mark: u8| if on { mark } else { 0 };
                let now = mark(shown(entry, stood), SHOWN) | mark(yours(entry, stood), YOURS);
                (*slot, (entry.marks() & (SHOWN | YOURS)) ^ now)
            })
            .filter(|(_, turned)| *turned != 0)
            .collect();
        if !turned.is_empty() {
            let table = Arc::make_mut(&mut self.table);
            for (slot, marks) in turned {
                table[slot].0[MARKS] ^= marks;
            }
            self.revision += 1;
        }
        self.judged = true;
    }

    fn settled(&self) -> bool {
        self.whole
            && self.due.iter().all(|(_, id)| {
                // One that isn't drawn yet is on its way; one that is, is not what the tree has.
                !self.slots.contains_key(id)
            })
    }

    /*
     * What goes along with a photo: only what is certainly its own half, as a video left behind is a small
     * thing and another photo's in the Trash isn't. A copy of a pair has the number of the first. So of
     * several in a folder two belong together by their name before its ending, where no other of them has
     * it; and so do two alone while photos are still to be read, when the rest of them may be missing.
     */
    fn behind(&self, id: &Id, pairs: &HashMap<(bool, Id), Vec<usize>>) -> Option<PhotoHalves> {
        let picture = &self.table[*self.slots.get(id)?];
        let live = match picture.role() {
            LIVE_STILL => true,
            RAW_JPEG => false,
            _ => return None,
        };
        let of_pair: Option<Vec<(&Entry, &Row)>> = pairs[&(live, picture.pair())]
            .iter()
            .map(|slot| &self.table[*slot])
            // A video that is shown stands behind nothing.
            .filter(|entry| is_picture(entry) || entry.marks() & SHOWN == 0)
            // One the tree hasn't shown yet may be in the folder too, under any name.
            .map(|entry| Some((entry, self.rows.get(&entry.id())?)))
            .collect();
        let of_pair = of_pair?;
        let own = self.rows.get(id)?;
        let (mut pictures, mut behind): (Vec<_>, Vec<_>) = of_pair
            .into_iter()
            .filter(|(_, row)| row.now.folder == own.now.folder)
            .partition(|(entry, _)| is_picture(entry));
        if !self.whole || !self.due.is_empty() || pictures.len() > 1 || behind.len() > 1 {
            // Names are one where only their case tells them apart: then neither says whose it is.
            pictures.retain(|(_, row)| row.stem == own.stem);
            behind.retain(|(_, row)| row.stem == own.stem);
        }
        let ([(photo, photo_row)], [(other, other_row)]) = (&pictures[..], &behind[..]) else { return None };
        // Replaced elsewhere, either may be of no pair any more.
        let as_read =
            |entry: &Entry, row: &Row| entry.version() == row.version && entry.details() == row.details;
        let named = |entry: &Entry| PhotoFileRef {
            id: id_text(&entry.id()),
            version_id: id_text(&entry.version()),
            details_version: entry.details(),
        };
        (as_read(photo, photo_row) && as_read(other, other_row))
            .then(|| PhotoHalves { photo: named(photo), behind: named(other) })
    }
}

/// The photos of one space on this phone, a person's own drive or a family's folder, for one account.
/// Holds no key but its own two, which open nothing else; both are wiped with it.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct PhotoIndex {
    workspace_id: String,
    place: Place,
    tag_key: SecretBytes,
    inner: Mutex<Inner>,
}

impl std::fmt::Debug for PhotoIndex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PhotoIndex")
            .field("workspace_id", &self.workspace_id)
            .field("keys", &Redacted)
            .finish_non_exhaustive()
    }
}

/// The index `sealed` holds, or an empty one: where the phone kept none, and where it doesn't open (cut,
/// changed, another account's, another space's, sealed before the account's keys were replaced, or of
/// another layout). Bytes that couldn't be read just now are neither: try again before asking for an
/// empty one here, or what is kept next replaces them.
///
/// ```
/// use hushos_core::*;
/// let space = "0d4f2a1b-9c8e-4f7a-b6d5-e4c3b2a1f0e9".to_string();
/// let owner = PhotoOwner {
///     user_id: "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b".into(),
///     account_key: SecretBytes::new(random_bytes(32)?),
/// };
/// let index = photo_index(owner.clone(), space.clone(), None)?;
/// index.walk_begins();
/// index.rows(vec![PhotoRow {
///     id: "5f0c1d2e-3a4b-4c5d-9e6f-7a8b9c0d1e2f".into(),
///     version_id: "7a8b9c0d-1e2f-4a3b-8c5d-9e6f5f0c1d2e".into(),
///     details_version: 1,
///     name: "IMG_1.HEIC".into(),
///     mime: None,
///     folder_id: "1e2f7a8b-9c0d-4c5d-9e6f-5f0c1d2e3a4b".into(),
///     backed_up: false,
///     album: false,
///     changed_at: 1_718_390_520_000,
///     thumbnail: true,
///     has_value: false,
/// }])?;
/// index.walk_ends();
/// let kept = index.seal()?;
///
/// let again = photo_index(owner, space, Some(kept.bytes))?;
/// let drawn = photo_timeline(vec![PhotoSpace { index: again, own_only: false }], vec![]);
/// assert_eq!(drawn.count(), 1);
/// # Ok::<(), CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_index(
    owner: PhotoOwner,
    workspace_id: String,
    sealed: Option<Vec<u8>>,
) -> CoreResult<Arc<PhotoIndex>> {
    let workspace_id = workspace_id.to_ascii_lowercase();
    let place = Place::new(&owner, &workspace_id)?;
    let kept = sealed
        .and_then(|sealed| place.open(&sealed))
        // Nothing here counts a photo as one's own by an earlier key yet.
        .filter(|(_, earlier_keys)| *earlier_keys == 0)
        .and_then(|(entries, _)| Inner::holding(entries));
    Ok(Arc::new(PhotoIndex {
        tag_key: photo_tag_key(owner)?,
        workspace_id,
        place,
        inner: Mutex::new(kept.unwrap_or_default()),
    }))
}

impl PhotoIndex {
    fn inner(&self) -> MutexGuard<'_, Inner> {
        // A panic with the lock held leaves a copy of the tree half written, which the next walk mends.
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
    /* What is drawn, as it is now. */
    pub(crate) fn shown_now(&self) -> Arc<Vec<Entry>> {
        let mut inner = self.inner();
        inner.judge();
        inner.table.clone()
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl PhotoIndex {
    /// Files as the tree has them now: any number, in any order, and again whenever one changed. A few
    /// hundred at a time leave the other callers their turn.
    pub fn rows(&self, rows: Vec<PhotoRow>) -> CoreResult<()> {
        let mut inner = self.inner();
        for given in &rows {
            match Row::of(given, inner.walk)? {
                (_, Some(row)) => inner.stands(row, given.has_value),
                (id, None) => inner.lose(&id),
            }
        }
        Ok(())
    }

    /// Files that left the tree, or are in the Trash now, or below a folder that is.
    pub fn gone(&self, ids: Vec<String>) -> CoreResult<()> {
        let mut inner = self.inner();
        for id in &ids {
            inner.lose(&id_of(id, "file id")?);
        }
        Ok(())
    }

    /// The whole tree follows, every file of it ([`PhotoIndex::rows`]), up to [`PhotoIndex::walk_ends`].
    /// Until then the index isn't settled, as at the start: what the tree has now isn't known yet.
    pub fn walk_begins(&self) {
        let mut inner = self.inner();
        inner.walk += 1;
        inner.whole = false;
    }

    /// The whole tree was handed over: what it didn't have goes from the index. Never after a walk that
    /// was broken off, or of a tree that isn't open yet.
    pub fn walk_ends(&self) {
        let mut inner = self.inner();
        let walk = inner.walk;
        let here = |id: &Id| inner.rows.get(id).is_some_and(|row| row.walk == walk);
        let left: Vec<Id> =
            inner.slots.keys().chain(inner.rows.keys()).filter(|id| !here(id)).copied().collect();
        for id in &left {
            inner.lose(id);
        }
        inner.whole = true;
    }

    /// The next files whose `photo` value is to be opened ([`PhotoIndex::opened`]), the newest first, at
    /// most `limit`. One that is no longer in the tree is [`PhotoIndex::gone`].
    pub fn due(&self, limit: u32) -> Vec<PhotoDue> {
        let inner = self.inner();
        let next = inner.due.iter().rev().take(limit as usize);
        next.map(|(_, id)| PhotoDue { id: id_text(id), turn: inner.rows[id].turn }).collect()
    }

    /// What the values of these say. A value of somebody else's counts like one's own, but for being in
    /// Yours; one that doesn't open leaves the photo at the day its file was changed. One that was overtaken
    /// while it was read changes nothing, and the file is named again where it's still there.
    pub fn opened(&self, values: Vec<PhotoValue>) -> CoreResult<()> {
        // The ciphers first, with nobody kept waiting.
        let mut said = Vec::with_capacity(values.len());
        for PhotoValue { turn, row, object_id, value, content_key } in values {
            let ctx = PhotoContext { workspace_id: self.workspace_id.clone(), object_id };
            let opened =
                content_key.map(|key| photo_open_tagged(&value, &key, &ctx, &self.tag_key)).transpose()?;
            said.push((turn, row, opened));
        }
        let mut inner = self.inner();
        for (turn, row, opened) in said {
            let (id, row) = Row::of(&row, inner.walk)?;
            inner.opened(id, turn, row, opened);
        }
        Ok(())
    }

    /// Goes over every photo once: for what is drawn, not for each of the files handed over.
    pub fn progress(&self) -> PhotoProgress {
        let mut inner = self.inner();
        inner.judge();
        PhotoProgress { revision: inner.revision, settled: inner.settled(), to_read: inner.due.len() as u32 }
    }

    /// The index for the phone to keep until the next start.
    pub fn seal(&self) -> CoreResult<SealedPhotoIndex> {
        let (table, revision) = {
            let mut inner = self.inner();
            inner.judge();
            (inner.table.clone(), inner.revision)
        };
        let bytes = self.place.seal(&pack(&table, 0), &random(NONCE_BYTES))?;
        Ok(SealedPhotoIndex { bytes, revision })
    }

    /// The files that go along where these photos are moved, copied, downloaded or deleted, for those that
    /// have one. Nothing is done with either before the tree still has both exactly so, by version and
    /// details, outside the Trash, and the server has said so.
    pub fn halves(&self, photos: Vec<String>) -> CoreResult<Vec<PhotoHalves>> {
        let mut inner = self.inner();
        inner.judge();
        let mut pairs: HashMap<(bool, Id), Vec<usize>> = HashMap::new();
        for (slot, entry) in inner.table.iter().enumerate() {
            if (LIVE_STILL..=RAW_JPEG).contains(&entry.role()) {
                let live = matches!(entry.role(), LIVE_STILL | LIVE_VIDEO);
                pairs.entry((live, entry.pair())).or_default().push(slot);
            }
        }
        let mut found = Vec::new();
        for photo in &photos {
            found.extend(inner.behind(&id_of(photo, "file id")?, &pairs));
        }
        Ok(found)
    }
}

/// What an index's bytes say, before they are sealed: for the fuzz crate, which holds the web's reader to it.
#[cfg(feature = "fuzzing")]
pub(crate) fn read_for_fuzzing(body: &[u8]) -> Option<serde_json::Value> {
    let (entries, earlier_keys) = unpack(body)?;
    let table = Inner::holding(entries)?.table;
    let again = unpack(&pack(&table, earlier_keys)).expect("what was read packs");
    assert!(again.0 == *table && again.1 == earlier_keys, "packed, it reads the same");
    let photos: Vec<_> = table
        .iter()
        .map(|entry| {
            let role = (LIVE_STILL..=RAW_JPEG).contains(&entry.role()).then(|| entry.role());
            json!({
                "id": id_text(&entry.id()),
                "versionId": id_text(&entry.version()),
                "detailsVersion": entry.details(),
                "video": entry.is_video(),
                "marks": entry.marks(),
                "local": entry.is_local(),
                "dated": entry.is_dated(),
                "at": entry.time(),
                "lengthMs": entry.length_ms(),
                "pair": role.map(|role| json!([role, id_text(&entry.pair())])),
            })
        })
        .collect();
    Some(json!({ "earlierKeys": earlier_keys, "photos": photos }))
}

#[cfg(test)]
mod tests;
