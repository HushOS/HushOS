//! The `backup` record (docs/photos-design.md 3.3): which of a person's
//! devices back photos up, to which folders, and who they said may see what
//! arrives there. One sealed document of their own drive (`document_seal`,
//! kind `backup`), so nobody else opens it.
//!
//! The twin of `packages/crypto/src/drive/backup-record.ts`.
//! `fixtures/backup-record-cases.json` holds both to one answer. Change
//! neither alone.
//!
//! Pure: a row as the server gave it in, a decision or the next document out.
//! Reading, sealing and sending are the caller's, who sends one set of changes
//! made on the newest row, and makes them again on the next one when the
//! server says `stale`. Never a document prepared earlier: that is what keeps
//! two devices from undoing each other without a clock.
//!
//! The rule under all of it: no answer is never "nobody", and never a yes.

use crate::drive::drive::DOCUMENT_MAX_BYTES;
use crate::primitives::bytes::encode;
use crate::primitives::error::{input, CoreResult};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::sync::Arc;

const VERSION: u64 = 1;
const SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// How long a yes may stand without its share, by the server's clock. A yes is
/// saved before the share is made, and the server makes the share's id, so for
/// a moment there is none to name. An app that ended in between leaves one
/// behind; past this it goes.
const SHARE_WAIT_SECONDS: u64 = 600;

/* ------------------------------------------------------------------ */
/* What goes in and out                                                */
/* ------------------------------------------------------------------ */

/// The record's row as the server gave it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum BackupRow {
    /// Nothing came back.
    NoAnswer,
    /// There is none.
    Missing,
    /// `document`: what it holds, none if it didn't open. `age`: seconds since
    /// it was written, both times the server's (the row's `updatedAt` against
    /// the same answer's `Date`), none if not known.
    Served { version: u64, document: Option<String>, age: Option<u64> },
}

/// What this device keeps of the record between reads.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct BackupMark {
    /// The newest version it opened, 0 for none.
    pub version: u64,
    /// Which record that was.
    pub id: Option<String>,
    /// The records that one replaced.
    pub past: Vec<String>,
    /// The version it couldn't use at the last read, so that one bad read
    /// decides nothing.
    pub unread: Option<u64>,
}

/// Someone who can open the folder now, as the server's audience spells them
/// (`person:<account>`, `link:<link>`, `family:<group>`), and a person's live
/// shares.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct BackupViewer {
    pub who: String,
    pub shares: Vec<String>,
}

/// A folder, by its drive's id and its own.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct BackupPlace {
    pub space: String,
    pub folder: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum BackupState {
    Ready,
    /// None, and this device never saw one.
    New,
    NoAnswer,
    /// It can't be used: read it again before anything else.
    Again,
    /// Not the record this device knows: older, one it replaced, another
    /// altogether, or gone.
    Older,
    Broken,
    /// Written by a later app: never written over.
    Later,
}

/// What a question was shown on.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct BackupAsked {
    /// None while there is no record.
    pub record: Option<String>,
    /// How much was taken back in it by then.
    pub undone: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum BackupVerdict {
    /// Back up, naming `audience`. `seen`: changes to save with the next
    /// write, not worth waiting for.
    Go { audience: Vec<String>, seen: Vec<BackupChange> },
    /// Ask about these. A yes carries `asked`.
    Ask { who: Vec<BackupViewer>, asked: BackupAsked },
    /// The record can't be gone by, for this reason.
    Wait { state: BackupState },
    /// A kind of viewer this app doesn't know can open the folder.
    WaitUnknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum BackupChange {
    /// A new record: the first, or in place of one that couldn't be used
    /// twice. `by`: this device.
    Start {
        id: String,
        by: String,
    },
    /// This device's entry, whole.
    Device {
        id: String,
        name: String,
        to: Vec<BackupPlace>,
    },
    DropDevice {
        id: String,
    },
    /// `shares` empty: the share is still to be made.
    Yes {
        place: BackupPlace,
        who: String,
        shares: Vec<String>,
        asked: BackupAsked,
    },
    TakeBack {
        place: BackupPlace,
        who: String,
    },
    /// Shares a yes covers and doesn't name yet (`BackupVerdict::Go`'s `seen`).
    Seen {
        place: BackupPlace,
        who: String,
        shares: Vec<String>,
    },
    /// Members the person has been told of, and ones who are in the family no
    /// more.
    Told {
        family: String,
        add: Vec<String>,
        gone: Vec<String>,
    },
    /// Drops the devices that aren't among `devices`, the account's own (none
    /// if not known), and each yes that has waited too long for its share:
    /// after any `Seen` of the same write, which gives it one.
    Tidy {
        devices: Option<Vec<String>>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct BackupWrite {
    /// What to seal as version `over` + 1; none when nothing changes.
    pub document: Option<String>,
    pub over: u64,
    /// Whether each change stands. A yes that doesn't: ask the question again,
    /// if there still is one.
    pub applied: Vec<bool>,
    /// It would pass the document's limit: nothing was changed.
    pub full: bool,
    /// To be kept once the server took it: a record started over an older row
    /// has a lower version than before.
    pub mark: Option<BackupMark>,
}

/* ------------------------------------------------------------------ */
/* The document                                                        */
/* ------------------------------------------------------------------ */

enum Parsed {
    Record(Map<String, Value>),
    Later,
    Broken,
}

fn is_uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/* Whether a `who` is of a kind this app knows, whatever follows. */
fn known_kind(who: &str) -> Option<&str> {
    ["person:", "link:", "family:"].iter().find_map(|kind| who.strip_prefix(kind))
}
fn is_known(who: &str) -> bool {
    known_kind(who).is_some_and(is_uuid)
}

/* A whole number JavaScript holds exactly, however it is written. */
fn count(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && (0.0..=SAFE_INTEGER).contains(&number)).then_some(number as u64)
}
fn uuid_at(value: &Value, key: &str) -> bool {
    value[key].as_str().is_some_and(is_uuid)
}
fn list_of(value: &Value, is: fn(&Value) -> bool) -> bool {
    value.as_array().is_some_and(|items| items.iter().all(is))
}
fn is_id(value: &Value) -> bool {
    value.as_str().is_some_and(is_uuid)
}
fn is_place(value: &Value) -> bool {
    value.is_object() && uuid_at(value, "space") && uuid_at(value, "folder")
}
/* A `who` this app doesn't know is somebody's all the same: kept, and it counts for nothing. */
fn is_yes(value: &Value) -> bool {
    let Some(who) = value["who"].as_str() else { return false };
    (known_kind(who).is_none() || is_known(who))
        && (!who.starts_with("person:") || list_of(&value["seen"], is_id))
}
fn is_folder(value: &Value) -> bool {
    is_place(value) && list_of(&value["yes"], is_yes)
}
fn is_device(value: &Value) -> bool {
    uuid_at(value, "id") && value["name"].is_string() && list_of(&value["to"], is_place)
}
fn is_family(value: &Value) -> bool {
    uuid_at(value, "id") && list_of(&value["told"], is_id)
}

fn parse(document: &str) -> Parsed {
    let Ok(Value::Object(record)) = serde_json::from_str(document) else { return Parsed::Broken };
    let value = Value::Object(record);
    match count(&value["version"]) {
        Some(version) if version > VERSION => return Parsed::Later,
        Some(VERSION) => {}
        _ => return Parsed::Broken,
    }
    let valid = uuid_at(&value, "id")
        && uuid_at(&value, "by")
        && list_of(&value["replaces"], is_id)
        && count(&value["undone"]).is_some()
        && list_of(&value["devices"], is_device)
        && list_of(&value["folders"], is_folder)
        && list_of(&value["families"], is_family);
    match value {
        Value::Object(record) if valid => Parsed::Record(record),
        _ => Parsed::Broken,
    }
}

/* Lists and texts of a record that was read: `parse` said they are there. */
fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().map_or(&[], Vec::as_slice)
}
fn list_mut<'a>(value: &'a mut Value, key: &str) -> &'a mut Vec<Value> {
    if !value[key].is_array() {
        value[key] = json!([]);
    }
    value[key].as_array_mut().expect("just made one")
}
fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}
fn strings(value: &Value, key: &str) -> Vec<String> {
    list(value, key).iter().filter_map(Value::as_str).map(str::to_owned).collect()
}

fn at_place(place: &BackupPlace, value: &Value) -> bool {
    text(value, "space") == place.space && text(value, "folder") == place.folder
}
fn yes_to<'a>(record: &'a Value, place: &BackupPlace, who: &str) -> Option<&'a Value> {
    let folder = list(record, "folders").iter().find(|folder| at_place(place, folder))?;
    list(folder, "yes").iter().find(|yes| text(yes, "who") == who)
}
/* A person's yes holds while one of the shares it was seen on is live, or while it waits for its first. */
fn covers(yes: &Value, shares: &[String]) -> bool {
    if !text(yes, "who").starts_with("person:") {
        return true;
    }
    let seen = strings(yes, "seen");
    seen.is_empty() || seen.iter().any(|share| shares.contains(share))
}
fn said_yes_to_family(record: &Value, family: &str) -> bool {
    let who = format!("family:{family}");
    list(record, "folders").iter().any(|folder| list(folder, "yes").iter().any(|yes| text(yes, "who") == who))
}
fn backs_up_to(record: &Value, place: &BackupPlace) -> bool {
    list(record, "devices").iter().any(|device| list(device, "to").iter().any(|to| at_place(place, to)))
}
fn union(a: &[String], b: &[String]) -> Vec<String> {
    let mut all: Vec<String> = Vec::new();
    for item in a.iter().chain(b) {
        if !all.contains(item) {
            all.push(item.clone());
        }
    }
    all
}

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

/// One answer of the server, read. Everything is asked of this, never of the
/// row again: the mark it gives already counts this read, and one bad answer
/// looked at twice would pass for two.
#[derive(Debug)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct BackupReading {
    state: BackupState,
    mark: Option<BackupMark>,
    restarted: bool,
    started_by: Option<String>,
    version: u64,
    record: Option<Value>,
    /// What a new record replaces.
    past: Vec<String>,
    age: Option<u64>,
}

/// Reads the server's answer against what this device keeps of earlier ones.
///
/// ```
/// use hushos_core::*;
/// // None yet, and this device never saw one: a private folder needs no record.
/// let reading = backup_record_read(BackupRow::Missing, None);
/// assert_eq!(reading.state(), BackupState::New);
/// let place = BackupPlace { space: "s".into(), folder: "f".into() };
/// assert_eq!(
///     reading.check(place, vec![]),
///     BackupVerdict::Go { audience: vec![], seen: vec![] },
/// );
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn backup_record_read(row: BackupRow, mark: Option<BackupMark>) -> Arc<BackupReading> {
    Arc::new(read(row, mark))
}

fn read(row: BackupRow, mark: Option<BackupMark>) -> BackupReading {
    let served = match &row {
        BackupRow::Served { version, .. } => *version,
        _ => 0,
    };
    let age = match &row {
        BackupRow::Served { age, .. } => *age,
        _ => None,
    };
    let known = mark.clone().unwrap_or(BackupMark { version: 0, id: None, past: vec![], unread: None });
    let past = union(&known.past, known.id.as_slice());
    let plain = |state, mark| BackupReading {
        state,
        mark,
        restarted: false,
        started_by: None,
        version: served,
        record: None,
        past: past.clone(),
        age,
    };
    // Twice at one version before it is believed: a bad answer may be the only one of its kind.
    let unusable = |state, others: &[String]| {
        let state = if known.unread == Some(served) { state } else { BackupState::Again };
        let mark = BackupMark { unread: Some(served), ..known.clone() };
        BackupReading { past: union(&past, others), ..plain(state, Some(mark)) }
    };
    let document = match row {
        BackupRow::NoAnswer => return plain(BackupState::NoAnswer, mark),
        BackupRow::Missing if known.version > 0 => return unusable(BackupState::Older, &[]),
        BackupRow::Missing => return plain(BackupState::New, mark),
        BackupRow::Served { document, .. } => document,
    };
    let record = match document.map_or(Parsed::Broken, |document| parse(&document)) {
        // What can't be used proves nothing, its version included: the mark stays where it was.
        Parsed::Broken => return unusable(BackupState::Broken, &[]),
        Parsed::Later => {
            let mark = BackupMark { version: served.max(known.version), unread: None, ..known.clone() };
            return plain(BackupState::Later, Some(mark));
        }
        Parsed::Record(record) => Value::Object(record),
    };
    let own = text(&record, "id").to_owned();
    let replaces = strings(&record, "replaces");
    // One that names the record known here as replaced was started by a device of this person's, whatever its
    // version. Any other is not to be gone by: the server may have kept an old one, and what was taken back
    // since would count again.
    let restarted = known.id.as_ref().is_some_and(|id| replaces.contains(id));
    let follows = known.id.as_ref().is_none_or(|id| *id == own);
    if known.past.contains(&own) || !(restarted || (follows && served >= known.version)) {
        return unusable(BackupState::Older, &union(&[own], &replaces));
    }
    let started_by = list(&record, "devices")
        .iter()
        .find(|device| restarted && text(device, "id") == text(&record, "by"))
        .map(|device| text(device, "name").to_owned());
    let after =
        BackupMark { version: served, id: Some(own), past: union(&known.past, &replaces), unread: None };
    BackupReading { restarted, started_by, record: Some(record), ..plain(BackupState::Ready, Some(after)) }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl BackupReading {
    pub fn state(&self) -> BackupState {
        self.state
    }

    /// To be kept in place of the one given.
    pub fn mark(&self) -> Option<BackupMark> {
        self.mark.clone()
    }

    /// Another device started the record again: this one says so, and puts its
    /// own entry back. True once.
    pub fn restarted(&self) -> bool {
        self.restarted
    }

    /// That device's name, where the record has it.
    pub fn started_by(&self) -> Option<String> {
        self.started_by.clone()
    }

    /// Whether a photo may go up to where `open` can see it, the backup folder
    /// being `place`. Asked before a batch begins and again before one is
    /// finished, with the record as it is then.
    pub fn check(&self, place: BackupPlace, open: Vec<BackupViewer>) -> BackupVerdict {
        // Nobody but its owner: the server is told so, and refuses if it isn't so.
        if open.is_empty() {
            return BackupVerdict::Go { audience: vec![], seen: vec![] };
        }
        if !matches!(self.state, BackupState::Ready | BackupState::New) {
            return BackupVerdict::Wait { state: self.state };
        }
        if open.iter().any(|viewer| !is_known(&viewer.who)) {
            return BackupVerdict::WaitUnknown;
        }
        let yes = |viewer: &BackupViewer| {
            self.record.as_ref().and_then(|record| yes_to(record, &place, &viewer.who))
        };
        let asked: Vec<BackupViewer> = open
            .iter()
            .filter(|viewer| !yes(viewer).is_some_and(|yes| covers(yes, &viewer.shares)))
            .cloned()
            .collect();
        if !asked.is_empty() {
            let record = self.record.as_ref();
            let asked_on = BackupAsked {
                record: record.map(|record| text(record, "id").to_owned()),
                undone: record.and_then(|record| count(&record["undone"])).unwrap_or(0),
            };
            return BackupVerdict::Ask { who: asked, asked: asked_on };
        }
        let seen = open
            .iter()
            .filter(|viewer| {
                viewer.who.starts_with("person:") && {
                    let seen = yes(viewer).map(|yes| strings(yes, "seen")).unwrap_or_default();
                    viewer.shares.iter().any(|share| !seen.contains(share))
                }
            })
            .map(|viewer| BackupChange::Seen {
                place: place.clone(),
                who: viewer.who.clone(),
                shares: viewer.shares.clone(),
            })
            .collect();
        let audience: BTreeSet<String> = open.into_iter().map(|viewer| viewer.who).collect();
        BackupVerdict::Go { audience: audience.into_iter().collect(), seen }
    }

    /// Who in a family the person hasn't been told of, for the notice "Nora
    /// can now see Summer". `members`: from the family's signed list, without
    /// the person. Backup doesn't wait for it.
    pub fn family_news(&self, family: String, members: Vec<String>) -> Vec<String> {
        let Some(record) = self.record.as_ref().filter(|record| said_yes_to_family(record, &family)) else {
            return vec![];
        };
        let told = list(record, "families")
            .iter()
            .find(|entry| text(entry, "id") == family)
            .map(|entry| strings(entry, "told"))
            .unwrap_or_default();
        let news: BTreeSet<String> = members.into_iter().filter(|member| !told.contains(member)).collect();
        news.into_iter().collect()
    }

    /// The record with these changes made on it. When the server answers
    /// `stale`, the same changes are made on the row it has now, read anew.
    pub fn change(&self, changes: Vec<BackupChange>) -> CoreResult<BackupWrite> {
        let over = self.version;
        let mut record = self.record.clone();
        let mut started = false;
        let mut applied = Vec::with_capacity(changes.len());
        for change in changes {
            applied.push(match change {
                BackupChange::Start { id, by } => {
                    require_ids([&id, &by])?;
                    let may = record.is_none()
                        && matches!(self.state, BackupState::New | BackupState::Older | BackupState::Broken);
                    if may {
                        record = Some(json!({
                            "version": VERSION, "id": id, "by": by, "replaces": self.past, "undone": 0,
                            "devices": [], "folders": [], "families": [],
                        }));
                        started = true;
                    }
                    may
                }
                change => match record.as_mut() {
                    Some(record) => apply(record, change, self.age, started)?,
                    None => false,
                },
            });
        }
        let unchanged =
            |applied| BackupWrite { document: None, over, applied, full: false, mark: self.mark.clone() };
        let Some(mut now) = record else { return Ok(unchanged(applied)) };
        // A folder no device backs up to, and a family nobody said yes to, have nothing left to say.
        let whole = now.clone();
        list_mut(&mut now, "folders").retain(|folder| {
            let place =
                BackupPlace { space: text(folder, "space").into(), folder: text(folder, "folder").into() };
            backs_up_to(&whole, &place)
        });
        let whole = now.clone();
        list_mut(&mut now, "families").retain(|family| said_yes_to_family(&whole, text(family, "id")));
        if self.record.as_ref() == Some(&now) {
            return Ok(unchanged(applied));
        }
        let document = now.to_string();
        if document.len() > DOCUMENT_MAX_BYTES {
            let applied = vec![false; applied.len()];
            return Ok(BackupWrite { full: true, ..unchanged(applied) });
        }
        let past = self.mark.as_ref().map_or(&[][..], |mark| &mark.past);
        let mark = BackupMark {
            version: over + 1,
            id: Some(text(&now, "id").to_owned()),
            past: union(past, &strings(&now, "replaces")),
            unread: None,
        };
        Ok(BackupWrite { document: Some(document), over, applied, full: false, mark: Some(mark) })
    }
}

/* ------------------------------------------------------------------ */
/* Writing                                                             */
/* ------------------------------------------------------------------ */

fn require_ids<'a>(ids: impl IntoIterator<Item = &'a String>) -> CoreResult<()> {
    if ids.into_iter().all(|id| is_uuid(id)) {
        return Ok(());
    }
    Err(input("This backup record change names no valid id."))
}
fn require_who(place: &BackupPlace, who: &str, shares: &[String]) -> CoreResult<()> {
    require_ids([&place.space, &place.folder].into_iter().chain(shares))?;
    if !is_known(who) {
        return Err(input("This backup record change names nobody known."));
    }
    if !shares.is_empty() && !who.starts_with("person:") {
        return Err(input("Only a person’s yes names shares."));
    }
    Ok(())
}

/* The yes to `who` at `place`, to be changed. */
fn yes_mut<'a>(record: &'a mut Value, place: &BackupPlace, who: &str) -> Option<&'a mut Value> {
    let folder = list_mut(record, "folders").iter_mut().find(|folder| at_place(place, folder))?;
    list_mut(folder, "yes").iter_mut().find(|yes| text(yes, "who") == who)
}

/*
 * Makes one change on `record`, in place, and says whether it stands. `age`: how old the record is that was
 * read. `started`: this write starts it.
 */
fn apply(record: &mut Value, change: BackupChange, age: Option<u64>, started: bool) -> CoreResult<bool> {
    match change {
        BackupChange::Start { .. } => Ok(false),
        BackupChange::Device { id, name, to } => {
            require_ids([&id])?;
            require_ids(to.iter().flat_map(|place| [&place.space, &place.folder]))?;
            let devices = list_mut(record, "devices");
            let at = devices.iter().position(|device| text(device, "id") == id);
            let places: Vec<Value> = to
                .iter()
                .map(|place| {
                    let was =
                        at.and_then(|at| list(&devices[at], "to").iter().find(|to| at_place(place, to)));
                    was.cloned().unwrap_or_else(|| json!({ "space": place.space, "folder": place.folder }))
                })
                .collect();
            match at {
                Some(at) => {
                    devices[at]["name"] = json!(name);
                    devices[at]["to"] = json!(places);
                }
                None => devices.push(json!({ "id": id, "name": name, "to": places })),
            }
            Ok(true)
        }
        BackupChange::DropDevice { id } => {
            require_ids([&id])?;
            list_mut(record, "devices").retain(|device| text(device, "id") != id);
            Ok(true)
        }
        BackupChange::Yes { place, who, shares, asked } => {
            require_who(&place, &who, &shares)?;
            require_ids(&asked.record)?;
            // Another record, or something was taken back in it since the question was shown.
            let shown_on = if started { None } else { record["id"].as_str() };
            if asked.record.as_deref() != shown_on || count(&record["undone"]) != Some(asked.undone) {
                return Ok(false);
            }
            if !backs_up_to(record, &place) {
                return Ok(false);
            }
            let person = who.starts_with("person:");
            if let Some(yes) = yes_mut(record, &place, &who) {
                if person {
                    // With none named, the next share is meant, whatever the ones before.
                    let seen = if shares.is_empty() { vec![] } else { union(&strings(yes, "seen"), &shares) };
                    yes["seen"] = json!(seen);
                }
                return Ok(true);
            }
            let yes = if person {
                json!({ "who": who, "seen": union(&shares, &[]) })
            } else {
                json!({ "who": who })
            };
            let folders = list_mut(record, "folders");
            match folders.iter_mut().find(|folder| at_place(&place, folder)) {
                Some(folder) => list_mut(folder, "yes").push(yes),
                None => folders.push(json!({ "space": place.space, "folder": place.folder, "yes": [yes] })),
            }
            Ok(true)
        }
        BackupChange::TakeBack { place, who } => {
            require_who(&place, &who, &[])?;
            if yes_mut(record, &place, &who).is_none() {
                return Ok(true);
            }
            if let Some(folder) =
                list_mut(record, "folders").iter_mut().find(|folder| at_place(&place, folder))
            {
                list_mut(folder, "yes").retain(|yes| text(yes, "who") != who);
            }
            record["undone"] = json!(count(&record["undone"]).unwrap_or(0) + 1);
            Ok(true)
        }
        BackupChange::Seen { place, who, shares } => {
            require_who(&place, &who, &shares)?;
            if !who.starts_with("person:") {
                return Ok(false);
            }
            let Some(yes) = yes_mut(record, &place, &who).filter(|yes| covers(yes, &shares)) else {
                return Ok(false);
            };
            yes["seen"] = json!(union(&strings(yes, "seen"), &shares));
            Ok(true)
        }
        BackupChange::Told { family, add, gone } => {
            require_ids([&family].into_iter().chain(&add).chain(&gone))?;
            if !said_yes_to_family(record, &family) {
                return Ok(false);
            }
            let families = list_mut(record, "families");
            let at = families.iter().position(|entry| text(entry, "id") == family).unwrap_or_else(|| {
                families.push(json!({ "id": family, "told": [] }));
                families.len() - 1
            });
            let mut told = union(&strings(&families[at], "told"), &add);
            told.retain(|id| !gone.contains(id));
            families[at]["told"] = json!(told);
            Ok(true)
        }
        BackupChange::Tidy { devices } => {
            if let Some(own) = devices {
                list_mut(record, "devices").retain(|device| own.iter().any(|id| id == text(device, "id")));
            }
            if age.is_some_and(|age| age >= SHARE_WAIT_SECONDS) {
                for folder in list_mut(record, "folders") {
                    list_mut(folder, "yes").retain(|yes| {
                        !text(yes, "who").starts_with("person:") || !list(yes, "seen").is_empty()
                    });
                }
            }
            Ok(true)
        }
    }
}

/// What a batch upload sends of who may open the folder: SHA-256 over the
/// label and the entries, sorted, each on a line of its own, as base64url. As
/// the server works it out (`audienceDigest` in `packages/db/src/drive.ts`).
///
/// ```
/// use hushos_core::*;
/// assert_eq!(upload_audience_digest(vec![]), "LFgclD0s6ZP_vePGUJlLo0Rmtjk3pAsNjeEJlagEKRk");
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn upload_audience_digest(audience: Vec<String>) -> String {
    let mut lines = vec!["hushos/upload-audience/v1".to_owned()];
    lines.extend(audience.into_iter().collect::<BTreeSet<_>>());
    encode(&Sha256::digest(lines.join("\n").as_bytes()))
}
