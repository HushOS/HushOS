//! What a manager's device makes of a file's past keys after a key change's
//! batch from somebody who doesn't manage the family (docs/drive-design.md,
//! "What a member's batch replaced"), and what a reader finds an earlier
//! version under (docs/version-history-design.md 4).
//!
//! The twin of `packages/crypto/src/drive/replaced-history.ts`, where the
//! comparison's rules are explained, and `past-versions.ts` beside it.
//! `fixtures/past-cases.md` states both, and `judged` and `versions` in
//! `fixtures/past-cases.json` hold the twins to one answer. Change neither
//! alone.

use crate::drive::content_reading::{content_suite_known, JudgedRoot};
use crate::drive::drive::{version_envelope_len, version_open, version_reseal, ContentKey, VersionContext};
use crate::drive::history::{
    key_id_of, list_by, HistoryEntry, ListHeld, ListSigner, KEY_ID_BYTES, LISTED_BYTES,
};
use crate::drive::record_signature::record_signature_read;
use crate::drive::replaced::{By, ReplacedWait};
use crate::drive::ring::{
    digest_of, line_of, list_of, own_list_signer, ById, FileAt, HeldKey, NamedKey, PastRepair, Secret, MOST,
};
use crate::drive::row_verdict::version_two_integrity;
use crate::drive::signature_halves::is_longer;
use crate::drive::signed_records::Asked;
use crate::groups::group_trust::GroupIntegrity;
use crate::groups::group_verdicts::{RecordReader, RecordStatement, RecordVerdict};
use crate::groups::rotation_records::{RotatingVersion, ServedRekey};
use crate::primitives::bytes::{decode, expect_len, SecretBytes};
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::signatures::{
    signable, version_integrity, version_reseal_sign, Integrity, ServedOrigin, TrustedKeys, VersionStatement,
    MAX_SAFE_INTEGER,
};
use crate::trust::only_version2::SigningIdentity;
use serde::Deserialize;
use std::sync::Arc;
use zeroize::Zeroizing;

/* ------------------------------------------------------------------ */
/* A file's past, as the server has it for a comparison                */
/* ------------------------------------------------------------------ */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EntryRow {
    key_id: String,
    key_envelope: Option<String>,
    key_epoch: u64,
    of_epoch: Option<u64>,
    waits: bool,
    listed: String,
    signer_id: String,
    signer_key_version: u64,
    signature: String,
    rest: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeptRow {
    key_id: String,
    key_envelope: String,
    key_epoch: u64,
    #[serde(default)]
    since: bool,
}

/* The server names the version, whose row is with the item. */
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VersionRow {
    id: String,
    key_id: Option<String>,
}

/* A version as its line on a list is made of it. */
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EarlierRow {
    pub(crate) object_id: String,
    pub(crate) content_suite: u32,
    pub(crate) content_key_envelope: String,
    pub(crate) signer: Option<By>,
    pub(crate) signature: Option<String>,
    pub(crate) rekey: Option<RekeyRow>,
}

#[derive(Deserialize)]
pub(crate) struct RekeyRow {
    signature: String,
}

/// `past` of an item, as the server sends it.
#[derive(Deserialize)]
pub struct PastPage {
    entries: Vec<EntryRow>,
    kept: Vec<KeptRow>,
    versions: Vec<VersionRow>,
}

/* Bytes that are there: only a list may be of none. */
fn some(what: &str, text: &str) -> CoreResult<Vec<u8>> {
    let bytes = decode(what, text, None)?;
    if bytes.is_empty() {
        return Err(input(format!("{what} is empty")));
    }
    Ok(bytes)
}

impl EarlierRow {
    pub(crate) fn version(&self, id: &str) -> CoreResult<RotatingVersion> {
        // Only that a key change sealed it again, and with which signature: its origin is no part of a line.
        let rekey = |rekey: &RekeyRow| {
            Ok(ServedRekey {
                origin: ServedOrigin {
                    envelope: vec![],
                    signer_id: None,
                    signature: None,
                    key_envelope: vec![],
                },
                signature: some("signature", &rekey.signature)?,
            })
        };
        Ok(RotatingVersion {
            version_id: id.to_owned(),
            object_id: self.object_id.clone(),
            content_suite: self.content_suite,
            envelope: some("contentKeyEnvelope", &self.content_key_envelope)?,
            signer: self.signer.as_ref().map(|by| by.id().to_owned()),
            signature: self.signature.as_deref().map(|text| some("signature", text)).transpose()?,
            rekey: self.rekey.as_ref().map(rekey).transpose()?,
            unopened: false,
        })
    }
}

struct Entry {
    key_id: Vec<u8>,
    key_envelope: Option<Vec<u8>>,
    key_epoch: u64,
    of_epoch: Option<u64>,
    /* Closed since the file was last confirmed. */
    waits: bool,
    listed: Vec<u8>,
    signer_id: String,
    signer_key_version: u64,
    signature: Vec<u8>,
    /* Of one that waits: the lines of the versions under it that aren't in `versions`. */
    rest: Vec<u8>,
}

struct KeptEntry {
    key_id: Vec<u8>,
    key_envelope: Vec<u8>,
    key_epoch: u64,
    /* It was itself made since then, so it may be wrong too. */
    since: bool,
}

/* A file's past keys, each with its list; of each entry replaced since then, the first; the earlier versions. */
pub(crate) struct ServedPast {
    entries: Vec<Entry>,
    kept: Vec<KeptEntry>,
    versions: Vec<(RotatingVersion, Option<Vec<u8>>)>,
}

impl PastPage {
    /* More than a key change takes with one file: nothing of it could go back, so nothing is compared. */
    pub(crate) fn is_too_much(&self) -> bool {
        self.entries.len() > MOST || self.kept.len() > MOST || self.versions.len() > MOST
    }

    /* `of` has each version named here, by its place and its id. One that isn't there is left out, as the web leaves it. */
    pub(crate) fn read<'a>(
        &self,
        of: impl Fn(usize, &str) -> Option<&'a EarlierRow>,
    ) -> CoreResult<ServedPast> {
        let key_id = |text: &str| decode("keyId", text, Some(KEY_ID_BYTES));
        // A list may be of none, and then it has no bytes at all.
        let listed = |text: &str| decode("listed", text, None);
        let epoch = |epoch: u64| {
            Some(epoch).filter(|epoch| *epoch <= MAX_SAFE_INTEGER).ok_or_else(|| input("Invalid key epoch."))
        };
        let entries = self.entries.iter().map(|row| {
            Ok(Entry {
                key_id: key_id(&row.key_id)?,
                key_envelope: row
                    .key_envelope
                    .as_deref()
                    .filter(|text| !text.is_empty())
                    .map(|text| decode("keyEnvelope", text, None))
                    .transpose()?,
                key_epoch: epoch(row.key_epoch)?,
                of_epoch: row.of_epoch.map(epoch).transpose()?,
                waits: row.waits,
                listed: listed(&row.listed)?,
                signer_id: row.signer_id.clone(),
                signer_key_version: epoch(row.signer_key_version)?,
                signature: some("signature", &row.signature)?,
                rest: listed(row.rest.as_deref().unwrap_or_default())?,
            })
        });
        let kept = self.kept.iter().map(|row| {
            Ok(KeptEntry {
                key_id: key_id(&row.key_id)?,
                key_envelope: some("keyEnvelope", &row.key_envelope)?,
                key_epoch: epoch(row.key_epoch)?,
                since: row.since,
            })
        });
        let versions = self.versions.iter().enumerate().filter_map(|(at, row)| {
            let there = of(at, &row.id)?;
            let named = || row.key_id.as_deref().map(key_id).transpose();
            Some(there.version(&row.id).and_then(|version| Ok((version, named()?))))
        });
        Ok(ServedPast {
            entries: entries.collect::<CoreResult<_>>()?,
            kept: kept.collect::<CoreResult<_>>()?,
            versions: versions.collect::<CoreResult<_>>()?,
        })
    }
}

/* ------------------------------------------------------------------ */
/* The comparison                                                      */
/* ------------------------------------------------------------------ */

/// Who closes a file's past keys, for a page of them: whose signature may, and
/// who is on the member list now.
pub struct PastTrust<'a> {
    pub signer: &'a dyn Fn(&str) -> ListSigner,
    pub here: &'a dyn Fn(&str) -> bool,
}

pub(crate) struct PastLook<'a> {
    pub(crate) at: FileAt<'a>,
    pub(crate) past: &'a ServedPast,
    /* The file's present key, and any a move left waiting beside it. */
    pub(crate) present: &'a [Secret],
    /* The keys it had at an epoch, of those kept with what was replaced, that opened here. */
    pub(crate) had: &'a [HeldKey],
    /* A key on the way to one of those isn't here: another device, or this one later, may open more. */
    pub(crate) missing: bool,
}

struct Read {
    /* The entry under the present key, and the one from before. */
    own: Option<HistoryEntry>,
    first: Option<HistoryEntry>,
    /* That one is from before the last confirmation. */
    closed: bool,
}

/* A file's past keys as they opened here. */
pub(crate) struct OpenedPast {
    /* The kept keys of the file, by their names, and with them every past one that opened. */
    kept: ById<HeldKey>,
    pub(crate) known: ById<HeldKey>,
    read: ById<Read>,
    /* A key on the way to one isn't here. */
    pub(crate) missing: bool,
}

pub(crate) struct PastVerdict {
    pub(crate) repair: Option<PastRepair>,
    /* `Key`: one is missing here. `List`: who signed one can't be told now. `Unnamed`: a version nothing opens. */
    pub(crate) wait: Option<ReplacedWait>,
}

fn is_on(listed: &[u8], line: &[u8]) -> bool {
    listed.chunks(LISTED_BYTES).any(|each| each == line)
}

pub(crate) fn open_past(look: &PastLook) -> CoreResult<OpenedPast> {
    let PastLook { at, past, present, had, .. } = look;
    let mut missing = false;
    let mut kept: ById<HeldKey> = ById::default();
    for each in *had {
        kept.set(key_id_of(&each.key)?, each.clone());
    }
    let mut known = kept.clone();
    let mut read = ById::default();
    for entry in &past.entries {
        let id = &entry.key_id;
        let now = |keys: &mut dyn Iterator<Item = &Secret>| {
            at.open_entry(id, entry.key_epoch, entry.key_envelope.as_ref()?, keys)
        };
        let own = now(&mut present.iter());
        let before = past.kept.iter().find(|each| each.key_id == *id);
        let earlier = || had.iter().map(|each| &each.key);
        let replaced = before.and_then(|b| at.open_entry(id, b.key_epoch, &b.key_envelope, earlier()));
        let closed = replaced.is_some() && before.is_some_and(|before| !before.since);
        // One that went along as it was is still under a key the file had.
        let first = replaced.or_else(|| if own.is_some() { None } else { now(&mut earlier()) });
        // The first may be the one that is right, or its key the only one there is.
        if look.missing && first.is_none() && (before.is_some() || (own.is_none() && !kept.has(id))) {
            missing = true;
        }
        // Where no version left says its epoch, the entry's stands in, and a record re-keyed since reads as
        // not checked (as in ring.rs).
        if let Some(HistoryEntry { key, .. }) = own.as_ref().or(first.as_ref()).filter(|_| !kept.has(id)) {
            let epoch = entry.of_epoch.unwrap_or(entry.key_epoch);
            known.set(id.clone(), HeldKey { key: Zeroizing::new(key.to_vec()), epoch });
        }
        read.set(id.clone(), Read { own, first, closed });
    }
    Ok(OpenedPast { kept, known, read, missing })
}

pub(crate) fn judge_past(
    look: &PastLook,
    opened: &OpenedPast,
    trust: Option<&PastTrust>,
) -> CoreResult<PastVerdict> {
    let PastLook { at, past, present, missing, .. } = look;
    let OpenedPast { kept, known, read, .. } = opened;
    // What nothing may be written before; and a version nothing here opens, which hinders nothing.
    let mut wait = opened.missing.then_some(ReplacedWait::Key);
    let mut nameless = false;
    let mut repair = PastRepair::default();
    let checked = |entry: &Entry| {
        let signer = trust.map_or(ListSigner::Unchecked, |trust| (trust.signer)(&entry.signer_id));
        let list = at.list(&entry.key_id, &entry.signer_id, entry.signer_key_version);
        list_by(&list, &entry.listed, &entry.signature, &signer)
    };
    let here = |entry: &Entry| trust.is_some_and(|trust| (trust.here)(&entry.signer_id));

    /* What each version is under, once all of this has gone back. */
    let own = present.iter().map(|key| Ok((key, key_id_of(key)?))).collect::<CoreResult<Vec<_>>>()?;
    let mut under: ById<Vec<&RotatingVersion>> = ById::default();
    for (version, said) in &past.versions {
        // Saved over since: under the file's own key, which no list closes. Without a name it gets it in the next
        // change, and one with another key's gets the right one there.
        let mut now = None;
        for (key, id) in &own {
            if at.opens(version, key)? {
                now = Some(id);
                break;
            }
        }
        if let Some(now) = now {
            if said.as_ref().is_some_and(|said| said != now) {
                repair.name(version, None);
            }
            continue;
        }
        let mut id = None;
        if let Some((said, each)) = said.as_ref().and_then(|said| Some((said, known.get(said)?))) {
            id = at.opens(version, &each.key)?.then(|| said.clone());
        }
        if id.is_none() {
            id = known.first(|each| at.opens(version, &each.key))?.map(|(id, _)| id.clone());
        }
        match &id {
            None if *missing => {
                wait.get_or_insert(ReplacedWait::Key);
                continue;
            }
            None => nameless = true,
            Some(id) => under.or_new(id).push(version),
        }
        if id != *said {
            let key = id.and_then(|id| Some(NamedKey { epoch: known.get(&id)?.epoch, id }));
            repair.name(version, key);
        }
    }

    for entry in &past.entries {
        let Some(HeldKey { key, .. }) = known.get(&entry.key_id) else { continue };
        let Some(Read { own, first, closed }) = read.get(&entry.key_id) else { continue };
        let holding = |list, upgrade, reserved| HistoryEntry {
            key: SecretBytes::new(key.to_vec()),
            list,
            upgrade,
            reserved,
        };
        // The key was closed before where the entry kept from then opens, also where its list is said to wait.
        if !entry.waits || *closed {
            if first.is_none() && own.is_some() {
                continue;
            }
            let right = match first {
                Some(first) => holding(first.list.clone(), first.upgrade.clone(), first.reserved.clone()),
                None => match checked(entry) {
                    ListHeld::Unchecked => {
                        wait.get_or_insert(ReplacedWait::List);
                        continue;
                    }
                    ListHeld::By(digest) if here(entry) => holding(Some(digest), None, None),
                    ListHeld::By(_) | ListHeld::No => holding(None, None, None),
                },
            };
            // Nobody has cause to change either in an entry that is there, so what it held is right.
            let as_it_was = |own: &HistoryEntry| {
                own.list == right.list && own.upgrade == right.upgrade && own.reserved == right.reserved
            };
            if !own.as_ref().is_some_and(as_it_was) {
                repair.entries.set(entry.key_id.clone(), right);
            }
            continue;
        }
        let list = match checked(entry) {
            ListHeld::Unchecked => {
                wait.get_or_insert(ReplacedWait::List);
                continue;
            }
            ListHeld::By(digest) => Some(digest),
            ListHeld::No => None,
        };
        let mut found = vec![];
        for version in under.get(&entry.key_id).into_iter().flatten() {
            found.extend(line_of(version)?);
        }
        let right = list_of(&entry.rest, &found)?;
        let on_it = |line: &[u8]| is_on(&entry.listed, line);
        let mut whole = list.is_some() && right.chunks(LISTED_BYTES).all(on_it);
        if whole && own.as_ref().is_some_and(|own| own.list == list && own.upgrade.is_none()) {
            continue;
        }
        whole = whole && here(entry);
        // Nothing is left under it that a list could say: the server drops it once the file is confirmed.
        if !whole && right.is_empty() && own.is_some() {
            continue;
        }
        if !whole && !right.is_empty() {
            repair.sign.set(entry.key_id.clone(), ((right.len() / LISTED_BYTES) as u64, digest_of(&right)));
        }
        repair.entries.set(entry.key_id.clone(), holding(list.filter(|_| whole), None, None));
    }

    // Nothing is written from half a view.
    if wait.is_some() {
        return Ok(PastVerdict { repair: None, wait });
    }
    // What a version nothing opens waits for hinders nothing else, so it is never what is said while something else waits.
    let wait = nameless.then_some(ReplacedWait::Unnamed);
    if repair.entries.is_empty() && repair.sign.is_empty() && repair.names.is_empty() {
        return Ok(PastVerdict { repair: None, wait });
    }
    repair.keys = kept.clone();
    Ok(PastVerdict { repair: Some(repair), wait })
}

/* ------------------------------------------------------------------ */
/* Reading an earlier version                                          */
/* ------------------------------------------------------------------ */

/// A past key as the server has it beside a version: its entry, and the list
/// that closed it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PastKey {
    pub key_id: Vec<u8>,
    /// None where the device that closed it didn't have it.
    pub key_envelope: Option<Vec<u8>>,
    /// The epoch of the key the entry is sealed under.
    pub key_epoch: u64,
    /// The past key's own.
    pub of_epoch: Option<u64>,
    pub listed: Vec<u8>,
    pub signer_id: String,
    pub signer_key_version: u64,
    pub signature: Vec<u8>,
}

/// Whether a version is on the list that closed the key it is under.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum Listed {
    Listed,
    /// It isn't: that it was there when the key ended, nobody says.
    Unlisted,
    /// Whose signature it is, or the version itself, can't be told now.
    Unchecked,
}

/* What a version is under, where that isn't the file's present key. */
pub(crate) struct UnderPast {
    pub(crate) key: Option<Secret>,
    pub(crate) epoch: Option<u64>,
    pub(crate) listed: Listed,
}

impl UnderPast {
    fn unknown() -> UnderPast {
        UnderPast { key: None, epoch: None, listed: Listed::Unchecked }
    }
}

/* None for one under the file's present key, which needs no list. */
pub(crate) fn under_past_key(
    at: FileAt,
    present: Option<&Secret>,
    version: &RotatingVersion,
    past: &PastKey,
    signer_of: &dyn Fn(&str) -> ListSigner,
) -> CoreResult<Option<UnderPast>> {
    // Without that key nobody can say what the version is under.
    let Some(present) = present else { return Ok(Some(UnderPast::unknown())) };
    if at.opens(version, present)? {
        return Ok(None);
    }
    let Some(envelope) = &past.key_envelope else { return Ok(Some(UnderPast::unknown())) };
    expect_len("key id", &past.key_id, KEY_ID_BYTES)?;
    let entry = at.open_entry(&past.key_id, past.key_epoch, envelope, [present]);
    let Some(HistoryEntry { key, list: named, .. }) = entry else { return Ok(Some(UnderPast::unknown())) };
    if !at.opens(version, &key)? {
        return Ok(Some(UnderPast::unknown()));
    }
    let on_it = || {
        // An entry that names no list: whoever sealed it could say nothing of its versions.
        let Some(named) = &named else { return Listed::Unlisted };
        // Without a signature nobody signed it, and no key of its signer's that is still to come changes that.
        if past.signature.is_empty() {
            return Listed::Unlisted;
        }
        let list = at.list(&past.key_id, &past.signer_id, past.signer_key_version);
        match list_by(&list, &past.listed, &past.signature, &signer_of(&past.signer_id)) {
            ListHeld::Unchecked => Listed::Unchecked,
            ListHeld::By(digest)
                if digest == *named
                    && line_of(version).ok().flatten().is_some_and(|line| is_on(&past.listed, &line)) =>
            {
                Listed::Listed
            }
            ListHeld::By(_) | ListHeld::No => Listed::Unlisted,
        }
    };
    let listed = on_it();
    Ok(Some(UnderPast { key: Some(Zeroizing::new(key.to_vec())), epoch: past.of_epoch, listed }))
}

/// One version of a file as the server lists it.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct VersionToRead {
    pub workspace_id: String,
    pub node_id: String,
    pub version: RotatingVersion,
    /// The size on the row, for suite 1 alone.
    pub plaintext_size: Option<u64>,
    /// The past key an earlier version is under.
    pub past_key: Option<PastKey>,
    /// As in [`RecordStatement::Version`].
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub content_root: Option<String>,
}

/// A version opened and checked.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct VersionRead {
    /// What opens its stored file; none where no key here opens the version, and where `unknown_suite` says why not.
    pub content: Option<ContentKey>,
    /// What its own signature says.
    pub verdict: RecordVerdict,
    /// As in [`crate::JudgedRecord`].
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub root: Option<Arc<JudgedRoot>>,
    /// Of one under a past key.
    pub listed: Option<Listed>,
    /// Whether the verdict counts. One under a past key that isn't on its list
    /// is what its writer signed, but nobody can say that it is as old as it
    /// says: it "couldn't be checked", with its date and its writer.
    pub confirmed: bool,
    /// How a new version made of this one is signed ([`version_restore`]); none
    /// while that can't be told.
    pub restore_as: Option<Integrity>,
    /// The file is stored in a way only a later version of the app knows. Said as that, never as one that is damaged
    /// or that nobody has the key of.
    #[cfg_attr(feature = "uniffi", uniffi(default = false))]
    pub unknown_suite: bool,
}

impl VersionToRead {
    pub(crate) fn at(&self) -> FileAt<'_> {
        FileAt { workspace_id: &self.workspace_id, node_id: &self.node_id }
    }

    pub(crate) fn statement(&self) -> VersionStatement {
        VersionStatement {
            workspace_id: self.workspace_id.clone(),
            node_id: self.node_id.clone(),
            version_id: self.version.version_id.clone(),
            object_id: self.version.object_id.clone(),
            content_suite: self.version.content_suite,
        }
    }

    /* What its record is judged by, and its root taken from. */
    pub(crate) fn record_statement(&self) -> RecordStatement {
        RecordStatement::Version { statement: self.statement(), content_root: self.content_root.clone() }
    }

    /* Under the file's present key, or the past one it is served with. */
    pub(crate) fn open(&self, present: &Secret) -> CoreResult<ContentKey> {
        let version = &self.version;
        version_envelope_len(version.content_suite)?;
        // A key change found that no key opened it: none is tried, whatever the file's is by now.
        if version.unopened {
            return Err(input(NOTHING_OPENS));
        }
        let context = VersionContext {
            workspace_id: self.workspace_id.clone(),
            node_id: self.node_id.clone(),
            version_id: version.version_id.clone(),
            object_id: version.object_id.clone(),
        };
        let open = |key: Vec<u8>| {
            version_open(
                context.clone(),
                version.content_suite,
                key,
                version.envelope.clone(),
                self.plaintext_size,
            )
        };
        open(present.to_vec()).or_else(|refusal| {
            // It opened, to something only a later release knows.
            if matches!(refusal, CoreError::UnknownSuite(_)) {
                return Err(refusal);
            }
            let past = self.past_key.as_ref();
            let entry = past.and_then(|past| {
                self.at().open_entry(&past.key_id, past.key_epoch, past.key_envelope.as_ref()?, [present])
            });
            open(entry.ok_or(refusal)?.key.to_vec())
        })
    }

    /*
     * The version read with the key its file has here. `verdict` judges its record with the key and the epoch the
     * record was sealed at; `prior` says how a copy of what that found signs.
     */
    pub(crate) fn read(
        &self,
        node_key: Option<&Secret>,
        signer_of: &dyn Fn(&str) -> ListSigner,
        verdict: impl FnOnce(Option<&Secret>, Option<u64>) -> RecordVerdict,
        prior: impl FnOnce(&RecordVerdict) -> Option<Integrity>,
    ) -> VersionRead {
        // A row no honest server sends is under nothing that can be told.
        let past = self.past_key.as_ref().and_then(|past| {
            under_past_key(self.at(), node_key, &self.version, past, signer_of)
                .unwrap_or_else(|_| Some(UnderPast::unknown()))
        });
        let verdict = match &past {
            Some(past) => verdict(past.key.as_ref(), past.epoch),
            None => verdict(node_key, None),
        };
        let listed = past.map(|past| past.listed);
        // Nothing goes back while something that is missing, such as the other half of a signature in version 2, could
        // change what is said of its writer. `prior` sees to that. Of one that isn't on its key's list nothing could:
        // it goes back as nobody's, whatever its signature says, so there no half is asked for.
        let restore_as = match listed {
            None | Some(Listed::Listed) => prior(&verdict),
            Some(Listed::Unlisted) => Some(Integrity::Resealed),
            Some(Listed::Unchecked) => None,
        };
        let opened = node_key.map(|key| self.open(key));
        let unknown_suite = matches!(opened, Some(Err(CoreError::UnknownSuite(_))))
            || !content_suite_known(self.version.content_suite);
        VersionRead {
            content: opened.and_then(Result::ok),
            verdict,
            root: JudgedRoot::of(&self.record_statement()),
            listed,
            confirmed: listed.is_none_or(|listed| listed == Listed::Listed),
            restore_as,
            unknown_suite,
        }
    }
}

const NOTHING_OPENS: &str = "This item could not be opened. It may be damaged.";

/// Who closes the past keys of a drive that is no family's: its owner. Their
/// keys as far as they are here, `whole` where none can be missing, which is
/// so for this account's own. `identities` are then those of [`RecordReader`].
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct DriveOwner {
    pub user_id: String,
    pub keys: Option<TrustedKeys>,
    pub whole: bool,
    #[cfg_attr(feature = "uniffi", uniffi(default = []))]
    pub identities: Vec<SigningIdentity>,
}

/// A version of a file in a drive that is no family's, opened under
/// `node_key`, the file's present key (or the past one that key opens), and
/// checked. `signer` is what this account trusts of whoever signed the record.
/// One signed in version 2 is unchecked here, and `restore_as` none, unless it
/// isn't on its key's list or the signature is damaged:
/// [`crate::drive_record_verdicts`] says who wrote it.
/// In a family folder, [`crate::AreaLedger::version_read`].
///
/// ```
/// use hushos_core::*;
/// let (workspace_id, node_id) = ("80558a81-8dfc-8914-8447-0417b55e2ec5", "0e0e0e0e-0000-4000-8000-000000000002");
/// let (version_id, object_id) = ("0e0e0e0e-0000-4000-8000-000000000003", "0e0e0e0e-0000-4000-8000-000000000004");
/// let (seed, node_key, me) = (random_bytes(32)?, random_bytes(32)?, "00000001-abcd-4abc-8abc-abcdefabcdef");
/// let ctx = VersionContext {
///     workspace_id: workspace_id.into(), node_id: node_id.into(),
///     version_id: version_id.into(), object_id: object_id.into(),
/// };
/// let sealed = version_seal(ctx, node_key.clone(), random_bytes(32)?, 5, 0)?;
/// let statement = VersionStatement {
///     workspace_id: workspace_id.into(), node_id: node_id.into(), version_id: version_id.into(),
///     object_id: object_id.into(), content_suite: content_suite(),
/// };
/// let version = RotatingVersion {
///     version_id: version_id.into(), object_id: object_id.into(), content_suite: content_suite(),
///     envelope: sealed.envelope.clone(), signer: Some(me.into()),
///     signature: Some(version_sign(seed.clone(), statement, sealed.envelope)?), rekey: None, unopened: false,
/// };
/// let file = VersionToRead {
///     workspace_id: workspace_id.into(), node_id: node_id.into(), version, plaintext_size: None, past_key: None,
///     content_root: None,
/// };
/// let keys = TrustedKeys { current: signing_public_key(seed)?, retired: vec![], seen: false, only_version2: vec![] };
/// let owner = DriveOwner { user_id: me.into(), keys: Some(keys.clone()), whole: true, identities: vec![] };
/// let read = version_read(file, node_key.into(), Some(keys), owner);
/// assert_eq!(read.content.unwrap().plaintext_size, 5);
/// // Under the file's present key: no list has to name it.
/// assert!(read.confirmed && read.listed.is_none());
/// assert_eq!(read.restore_as, Some(Integrity::Verified));
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn version_read(
    version: VersionToRead,
    node_key: SecretBytes,
    signer: Option<TrustedKeys>,
    owner: DriveOwner,
) -> VersionRead {
    let node_key = Zeroizing::new(node_key.to_vec());
    let signer_of = |user_id: &str| {
        let DriveOwner { user_id: owner_id, keys, whole, identities } = owner.clone();
        let Some(keys) = keys else {
            let theirs = owner_id.eq_ignore_ascii_case(user_id);
            return if theirs { ListSigner::Unchecked } else { ListSigner::Nobody };
        };
        match own_list_signer(&RecordReader { user_id: owner_id, keys, identities }, user_id) {
            ListSigner::Known { keys, .. } => ListSigner::Known { keys, links_loaded: whole },
            other => other,
        }
    };
    let of = &version.version;
    let signed = |verdict| RecordVerdict::Signed { verdict: GroupIntegrity { verdict, via: None } };
    // The owner's own record goes by what their identities show, as the list does.
    let signer = signer.map(|keys| {
        let DriveOwner { user_id, identities, .. } = owner.clone();
        let is_theirs = of.signer.as_ref().is_some_and(|id| id.eq_ignore_ascii_case(&user_id));
        if is_theirs {
            RecordReader { user_id, keys, identities }.trusted()
        } else {
            keys
        }
    });
    // Neither the pair of keys nor the half that one in version 2 needs is given here, and either could change what is
    // said of its writer, whoever that is.
    if let Some(signature) = of.signature.as_deref().filter(|signature| is_longer(signature)) {
        let statement = version.record_statement();
        let (known, signer_id) = (signer.map(|_| None), of.signer.as_deref());
        let found =
            version_two_integrity(&statement, &of.envelope, signer_id, signature, Asked::Proof(None), known);
        // One that is damaged has no other half to wait for: nothing changes that it is nobody's.
        let prior = record_signature_read(signature.to_vec()).is_err().then_some(Integrity::Resealed);
        return version.read(Some(&node_key), &signer_of, |_, _| signed(found.into()), |_| prior);
    }
    // By its legacy signature, as a personal drive's records are read everywhere.
    let integrity = version_integrity(signer, version.statement(), of.envelope.clone(), of.signature.clone());
    version.read(
        Some(&node_key),
        &signer_of,
        |_, _| signed(integrity.into()),
        |_| Some(integrity).filter(|integrity| *integrity != Integrity::Unchecked),
    )
}

/// An earlier version's record sealed again as a new version's.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RestoredVersion {
    pub envelope: Vec<u8>,
    pub signature: Vec<u8>,
    /// The name of the key it is under now.
    pub key_id: Vec<u8>,
}

/// An earlier version as a new one on top, `version_id`: the same stored
/// bytes, its record sealed again under `node_key`, the file's present key as
/// a write may use it, and signed as [`VersionRead::restore_as`] says. A file
/// in content suite 4 is refused with [`crate::CoreError::UpgradeFirst`].
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn version_restore(
    version: VersionToRead,
    node_key: SecretBytes,
    version_id: String,
    restore_as: Integrity,
    signing_seed: SecretBytes,
) -> CoreResult<RestoredVersion> {
    let statement = VersionStatement { version_id: version_id.clone(), ..version.statement() };
    signable(&statement)?;
    let node_key = Zeroizing::new(node_key.to_vec());
    let content = version.open(&node_key)?;
    let context = VersionContext {
        workspace_id: version.workspace_id.clone(),
        node_id: version.node_id.clone(),
        version_id: version_id.clone(),
        object_id: version.version.object_id.clone(),
    };
    let envelope = version_reseal(context, version.version.content_suite, node_key.to_vec(), content)?;
    let signature = version_reseal_sign(signing_seed.to_vec(), restore_as, statement, envelope.clone())?;
    Ok(RestoredVersion { envelope, signature, key_id: key_id_of(&node_key)? })
}
