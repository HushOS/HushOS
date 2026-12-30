//! A file's past keys in the key change that gives it a new one
//! (docs/version-history-design.md 4): the entries sealed again, one made for
//! each key that ends, that key's list signed once, and the versions nobody
//! named the key of given the name of the one that opens them. Nothing of an
//! earlier version is sealed again.
//!
//! The twin of `packages/crypto/src/drive/ring.ts`. `fixtures/past-cases.md`
//! states the rules, and `rings` in `fixtures/past-cases.json` holds both to
//! one answer. Change neither twin alone.
//!
//! In a drive of one's own the app hands over what the change's work says of
//! the file and gets the whole answer ([`rotate_past_keys`]); in a family
//! folder it is part of [`crate::AreaLedger::rotate_node`].

use crate::account::identity::IdentityKeys;
use crate::drive::content_v4::SIGNED_CONTENT_SUITE;
use crate::drive::drive::{version_context, version_envelope_len, VersionContext};
use crate::drive::history::{
    history_entry_open, history_entry_seal, history_listed_version, history_sign_list, key_id_of, list_by,
    HistoryCloses, HistoryEntry, HistoryEntryContext, HistoryList, ListHeld, ListSigner, ListedVersion,
    KEY_ID_BYTES, LISTED_BYTES,
};
use crate::drive::kept::KeptKeys;
use crate::drive::signed_records::StoredBytes;
use crate::groups::group_verdicts::RecordReader;
use crate::groups::rotation_records::RotatingVersion;
use crate::primitives::bytes::{expect_len, SecretBytes};
use crate::primitives::envelope::open;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signatures::NodeKind;
use sha2::{Digest as _, Sha256};
use std::collections::HashSet;
use std::sync::Arc;
use zeroize::Zeroizing;

pub(crate) const LIST_VERSION: u32 = 1;
/* As many past keys, and versions named at once, as the server takes with a file. */
pub(crate) const MOST: usize = 1000;
const INVALID_LIST: &str = "Invalid list.";

pub(crate) type Secret = Zeroizing<Vec<u8>>;
pub(crate) type KeyId = Vec<u8>;

/* ------------------------------------------------------------------ */
/* What a change's work says of a file, and the answer                 */
/* ------------------------------------------------------------------ */

/// Where a key was closed without being there: the list there is, and who
/// signed it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PastKeyClosed {
    pub listed: Vec<u8>,
    pub signer_id: String,
    pub signer_key_version: u64,
    pub signature: Vec<u8>,
}

/// A past key of a file that a list closes.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PastKeyEntry {
    pub key_id: Vec<u8>,
    pub key_envelope: Option<Vec<u8>>,
    /// The epoch of the key it is sealed under.
    pub key_epoch: u64,
    /// The past key's own, where a version says it.
    pub of_epoch: Option<u64>,
    pub closed: Option<PastKeyClosed>,
}

/// A key of a file that ends without a list yet: how many versions are under
/// it, the digest of their list, and that list where one may be added to it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct EndingKey {
    pub key_id: Vec<u8>,
    pub count: u64,
    pub digest: Vec<u8>,
    pub listed: Option<Vec<u8>>,
}

/// What a file the running change gave a key already had before that, at the
/// epoch its key had.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FileHistoryBefore {
    pub entries: Vec<PastKeyEntry>,
    pub open: Vec<EndingKey>,
    pub key_epoch: u64,
}

/// A file's past, as the work of a change that carries past keys has it (the
/// item's `history`). A file without any has an empty one, and a folder, or a
/// file in another change, none at all.
#[derive(Debug, Clone, Default)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FileHistory {
    pub entries: Vec<PastKeyEntry>,
    pub open: Vec<EndingKey>,
    /// The earlier versions whose key the server has no name of: of the
    /// item's `versions`, those `unnamed` names. The rest of them are the
    /// change's to seal again.
    pub unnamed: Vec<RotatingVersion>,
    pub before: Option<FileHistoryBefore>,
    /// The item is given its key again from the envelope it had before the
    /// change ([`crate::RotatingNode::again_at`]).
    #[cfg_attr(feature = "uniffi", uniffi(default = false))]
    pub from_before: bool,
}

/// One past key's entry under the file's new key; no envelope where the key
/// isn't here.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RingEntry {
    pub key_id: Vec<u8>,
    pub key_envelope: Option<Vec<u8>>,
}

/// The signature on the list of a key that ends in this change.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RingClose {
    pub key_id: Vec<u8>,
    pub signature: Vec<u8>,
}

/// A key by its name, with the epoch the file had it at.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct NamedKey {
    pub id: Vec<u8>,
    pub epoch: u64,
}

/// The key a version nobody had named turned out to be under, or none here.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RingName {
    pub version_id: String,
    pub key: Option<NamedKey>,
}

/// A file's past keys in its key change, as the batch sends them (`ring`).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PastKeyRing {
    /// The name of the file's new key.
    pub key_id: Vec<u8>,
    pub entries: Vec<RingEntry>,
    pub closes: Vec<RingClose>,
    pub named: Vec<RingName>,
    /// Made from what the file had before the running change.
    pub from_before: bool,
}

/// Whether every past key opened, and the key of every version was found. A
/// ring that isn't whole is worth another try with the item's kept keys.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn past_keys_whole(ring: PastKeyRing) -> bool {
    ring.entries.iter().all(|entry| entry.key_envelope.is_some())
        && ring.named.iter().all(|named| named.key.is_some())
}

/* ------------------------------------------------------------------ */
/* What both the change and the comparison are made of                 */
/* ------------------------------------------------------------------ */

/* By a key's name, in the order they came: which key is tried first is part of the answer. */
#[derive(Clone)]
pub(crate) struct ById<T>(Vec<(KeyId, T)>);

impl<T> Default for ById<T> {
    fn default() -> Self {
        ById(vec![])
    }
}

impl<T> ById<T> {
    pub(crate) fn get(&self, id: &[u8]) -> Option<&T> {
        self.0.iter().find(|(each, _)| each == id).map(|(_, it)| it)
    }
    pub(crate) fn has(&self, id: &[u8]) -> bool {
        self.get(id).is_some()
    }
    /* In the place of the one there, or after all others. */
    pub(crate) fn set(&mut self, id: KeyId, it: T) {
        match self.0.iter_mut().find(|(each, _)| *each == id) {
            Some((_, there)) => *there = it,
            None => self.0.push((id, it)),
        }
    }
    pub(crate) fn or_new(&mut self, id: &[u8]) -> &mut T
    where
        T: Default,
    {
        let at = self.0.iter().position(|(each, _)| each == id).unwrap_or_else(|| {
            self.0.push((id.to_vec(), T::default()));
            self.0.len() - 1
        });
        &mut self.0[at].1
    }
    /* The first that `is` holds for. */
    pub(crate) fn first(
        &self,
        mut is: impl FnMut(&T) -> CoreResult<bool>,
    ) -> CoreResult<Option<(&KeyId, &T)>> {
        for (id, it) in &self.0 {
            if is(it)? {
                return Ok(Some((id, it)));
            }
        }
        Ok(None)
    }
    pub(crate) fn iter(&self) -> impl Iterator<Item = (&KeyId, &T)> {
        self.0.iter().map(|(id, it)| (id, it))
    }
    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

#[derive(Clone)]
pub(crate) struct HeldKey {
    pub(crate) key: Secret,
    pub(crate) epoch: u64,
}

#[derive(Clone, Copy)]
pub(crate) struct FileAt<'a> {
    pub(crate) workspace_id: &'a str,
    pub(crate) node_id: &'a str,
}

impl FileAt<'_> {
    pub(crate) fn entry(&self, key_id: &[u8], key_epoch: u64) -> HistoryEntryContext {
        HistoryEntryContext {
            workspace_id: self.workspace_id.to_owned(),
            node_id: self.node_id.to_owned(),
            key_id: key_id.to_vec(),
            key_epoch,
        }
    }

    pub(crate) fn list(&self, key_id: &[u8], signer_id: &str, signer_key_version: u64) -> HistoryList {
        HistoryList {
            version: LIST_VERSION,
            workspace_id: self.workspace_id.to_owned(),
            node_id: self.node_id.to_owned(),
            closes: HistoryCloses::Key { key_id: key_id.to_vec() },
            signer_id: signer_id.to_owned(),
            signer_key_version,
        }
    }

    /* An entry under the first of the keys that opens it. */
    pub(crate) fn open_entry<'k>(
        &self,
        key_id: &[u8],
        key_epoch: u64,
        envelope: &[u8],
        keys: impl IntoIterator<Item = &'k Secret>,
    ) -> Option<HistoryEntry> {
        keys.into_iter().find_map(|key| {
            let key = SecretBytes::new(key.to_vec());
            history_entry_open(self.entry(key_id, key_epoch), key, envelope.to_vec()).ok()
        })
    }

    /* Whether a version's record opens under this key of its file. Refused for a row no honest server sends. */
    pub(crate) fn opens(&self, version: &RotatingVersion, key: &[u8]) -> CoreResult<bool> {
        let context = VersionContext {
            workspace_id: self.workspace_id.to_owned(),
            node_id: self.node_id.to_owned(),
            version_id: version.version_id.clone(),
            object_id: version.object_id.clone(),
        };
        let suite = version.content_suite;
        // One of a suite this release doesn't know is refused: it would be put down as under no key the file has had.
        // So is a record in suite 4 with another suite's length, as the web refuses the suite.
        if version.envelope.len() != version_envelope_len(suite)? {
            return if suite == SIGNED_CONTENT_SUITE {
                Err(input("Invalid file record."))
            } else {
                Ok(false)
            };
        }
        let aad = version_context(&context, suite)?;
        Ok(open(key, &version.envelope, &aad).map(Zeroizing::new).is_ok())
    }
}

/* A version's line on a list, as the server has the version. None: signed by nobody who can be named, and on no list. */
pub(crate) fn line_of(version: &RotatingVersion) -> CoreResult<Option<Vec<u8>>> {
    history_listed_version(
        LIST_VERSION,
        ListedVersion {
            version_id: version.version_id.clone(),
            object_id: version.object_id.clone(),
            content_suite: version.content_suite,
            content_key_envelope: version.envelope.clone(),
            // A line of version 1 has no word for them.
            bytes: StoredBytes::Unread,
            signer_id: version.signer.clone().filter(|signer| !signer.is_empty()),
            signature: version.signature.clone().filter(|signature| !signature.is_empty()),
            rekey_signature: version.rekey.as_ref().map(|rekey| rekey.signature.clone()),
        },
    )
}

/* The lines of a list, those it had and the ones found since: each once, in the order everybody makes it in. */
pub(crate) fn list_of(had: &[u8], found: &[Vec<u8>]) -> CoreResult<Vec<u8>> {
    if !had.len().is_multiple_of(LISTED_BYTES) {
        return Err(input(INVALID_LIST));
    }
    let mut lines: Vec<&[u8]> = had
        .as_chunks::<LISTED_BYTES>()
        .0
        .iter()
        .map(|line| &line[..])
        .chain(found.iter().map(Vec::as_slice))
        .collect();
    lines.sort_unstable();
    Ok(lines.concat())
}

/* A list without the lines of versions that turned out to be under another key than the one they were named with. */
fn without(listed: &[u8], moved: &[Vec<u8>]) -> Vec<u8> {
    let mut lines: Vec<&[u8]> = listed.chunks(LISTED_BYTES).collect();
    for line in moved {
        if let Some(at) = lines.iter().position(|each| each == line) {
            lines.remove(at);
        }
    }
    lines.concat()
}

pub(crate) fn digest_of(listed: &[u8]) -> Vec<u8> {
    Sha256::digest(listed).to_vec()
}

/* What a file's next key change puts right of its past (`past.rs`). */
#[derive(Clone, Default)]
pub(crate) struct PastRepair {
    /* Kept keys of the file. */
    pub(crate) keys: ById<HeldKey>,
    /* What an entry has to hold, in place of what the one there does. */
    pub(crate) entries: ById<HistoryEntry>,
    /* The lists to sign again: how many versions are on each, and its digest. */
    pub(crate) sign: ById<(u64, Vec<u8>)>,
    pub(crate) names: Vec<(RotatingVersion, Option<NamedKey>)>,
}

impl PastRepair {
    pub(crate) fn name(&mut self, version: &RotatingVersion, key: Option<NamedKey>) {
        match self.names.iter_mut().find(|(each, _)| each.version_id == version.version_id) {
            Some(there) => *there = (version.clone(), key),
            None => self.names.push((version.clone(), key)),
        }
    }
}

/* ------------------------------------------------------------------ */
/* The key change                                                      */
/* ------------------------------------------------------------------ */

pub(crate) struct RingSigner<'a> {
    pub(crate) user_id: &'a str,
    pub(crate) key_version: u64,
    pub(crate) signing_seed: &'a [u8],
}

pub(crate) struct RingChange<'a> {
    pub(crate) at: FileAt<'a>,
    pub(crate) kind: NodeKind,
    pub(crate) entries: &'a [PastKeyEntry],
    pub(crate) open: &'a [EndingKey],
    pub(crate) unnamed: &'a [RotatingVersion],
    /*
     * The keys the file has had that this device has, the one that ends first: at its epoch, and before, which an
     * entry may still be sealed under that went along as it was.
     */
    pub(crate) keys: Vec<HeldKey>,
    pub(crate) key_epoch: u64,
    pub(crate) fresh: &'a [u8],
    pub(crate) target_epoch: u64,
    pub(crate) back: Option<&'a PastRepair>,
    /* Earlier versions this change seals under the new key, as they are now: no key that ends has them under it. */
    pub(crate) leave: &'a [RotatingVersion],
    pub(crate) signer: RingSigner<'a>,
    /* Whose signature is taken for a past key that comes without its entry: of those who are here now. */
    pub(crate) closer: &'a dyn Fn(&str) -> ListSigner,
    /* The key that ends here was put in the place of a later one: a change before this may have ended it too. */
    pub(crate) goes_back: bool,
}

pub(crate) fn rekey_ring(change: RingChange) -> CoreResult<PastKeyRing> {
    let RingChange { at, entries, open, unnamed, keys, key_epoch, fresh, target_epoch, .. } = change;
    let (back, leave, signer) = (change.back, change.leave, &change.signer);
    // Only a file has past keys.
    if change.kind != NodeKind::File {
        return Err(input(INVALID_LIST));
    }
    // More than the server takes with one file, before any work on them: what is here goes into the ring whole, but
    // for the versions somebody else settles, and that adds to it (counted again below).
    let names = back.map_or(&[][..], |back| &back.names);
    let elsewhere: HashSet<&str> =
        names.iter().map(|(other, _)| other).chain(leave).map(|other| &other.version_id[..]).collect();
    let settled = |version: &RotatingVersion| elsewhere.contains(&version.version_id[..]);
    let to_name = names.len() + unnamed.iter().filter(|version| !settled(version)).count();
    if entries.len() + open.len() > MOST || to_name > MOST {
        return Err(input(INVALID_LIST));
    }
    // A key is ended once. Said twice, the second word would stand in for what its entry holds.
    let mut said: Vec<&[u8]> =
        entries.iter().map(|entry| &entry.key_id[..]).chain(open.iter().map(|key| &key.key_id[..])).collect();
    for key_id in &said {
        expect_len("key id", key_id, KEY_ID_BYTES)?;
    }
    said.sort_unstable();
    let ends = key_id_of(&keys.first().ok_or_else(|| input(INVALID_LIST))?.key)?;
    if said.windows(2).any(|two| two[0] == two[1])
        || (!change.goes_back && entries.iter().any(|entry| entry.key_id == ends))
    {
        return Err(input(INVALID_LIST));
    }

    let mut past: ById<HistoryEntry> = ById::default();
    // Every key the file has or had, at the epoch it had it. Its own comes first, and the epoch that one has.
    let mut held: ById<HeldKey> = ById::default();
    for each in &keys {
        let id = key_id_of(&each.key)?;
        if !held.has(&id) {
            held.set(id, each.clone());
        }
    }
    for PastKeyEntry { key_id, key_envelope, key_epoch: sealed_at, of_epoch, .. } in entries {
        let of_then = keys.iter().filter(|each| each.epoch == *sealed_at).map(|each| &each.key);
        let Some(entry) =
            key_envelope.as_ref().and_then(|envelope| at.open_entry(key_id, *sealed_at, envelope, of_then))
        else {
            continue;
        };
        // No version left says its epoch: the file's present one stands in, and a record re-keyed since reads
        // as not checked. A version that nobody has named may be under it, and opens with nothing else.
        let key = Zeroizing::new(entry.key.to_vec());
        held.set(key_id.clone(), HeldKey { key, epoch: of_epoch.unwrap_or(key_epoch) });
        past.set(key_id.clone(), entry);
    }
    if let Some(back) = back {
        for (key_id, own) in back.keys.iter() {
            if !held.has(key_id) {
                held.set(key_id.clone(), own.clone());
            }
        }
        for (key_id, entry) in back.entries.iter() {
            past.set(key_id.clone(), entry.clone());
        }
    }

    // Closed by a device that didn't have the key: with it here, from a look, sealed with the list there is, if
    // somebody made it who is here now. Who has left knew the key too, and the entry may have named another list.
    for PastKeyEntry { key_id, key_envelope, closed, .. } in entries {
        let (Some(own), Some(closed), None) = (held.get(key_id), closed, key_envelope) else { continue };
        if past.has(key_id) {
            continue;
        }
        let list = at.list(key_id, &closed.signer_id, closed.signer_key_version);
        let by = (change.closer)(&closed.signer_id);
        let list = match list_by(&list, &closed.listed, &closed.signature, &by) {
            // Who signed it can't be told now: it stays as it is, for a device that can.
            ListHeld::Unchecked => continue,
            ListHeld::By(digest) => Some(digest),
            // With a list that doesn't hold, the versions under it open and none is confirmed.
            ListHeld::No => None,
        };
        let key = SecretBytes::new(own.key.to_vec());
        past.set(key_id.clone(), HistoryEntry { key, list, upgrade: None, reserved: None });
    }

    let mut named: Vec<RingName> = vec![];
    let mut found: ById<Vec<Vec<u8>>> = ById::default();
    let mut name = |version: &RotatingVersion, key: Option<NamedKey>| -> CoreResult<()> {
        if let Some(NamedKey { id, .. }) = &key {
            found.or_new(id).extend(line_of(version)?);
        }
        named.push(RingName { version_id: version.version_id.clone(), key });
        Ok(())
    };
    /* The name of the key that opens a version's record, of those the file has had. */
    let name_of = |version: &RotatingVersion| -> CoreResult<Option<NamedKey>> {
        let found = held.first(|each| at.opens(version, &each.key))?;
        Ok(found.map(|(id, each)| NamedKey { id: id.clone(), epoch: each.epoch }))
    };
    for version in unnamed.iter().filter(|version| !settled(version)) {
        name(version, name_of(version)?)?;
    }
    // The comparison goes by what was kept there; a key this device has of before may still open it.
    let mut moved = vec![];
    for version in leave {
        moved.extend(line_of(version)?);
    }
    for (version, key) in names {
        let key = match key {
            Some(key) => Some(key.clone()),
            None => name_of(version)?,
        };
        name(version, key)?;
        moved.extend(line_of(version)?);
    }

    // Each key that ends here and has no list: the server's digest of what is under it, or the list itself
    // with the versions just found.
    let mut ending: Vec<KeyId> = open.iter().map(|key| key.key_id.clone()).collect();
    for (key_id, _) in found.iter() {
        if !ending.contains(key_id) {
            ending.push(key_id.clone());
        }
    }
    ending.retain(|key_id| !entries.iter().any(|entry| entry.key_id == *key_id));
    let mut closes = vec![];
    let again = back.into_iter().flat_map(|back| back.sign.iter());
    let each = ending.iter().map(|key_id| (key_id, None)).chain(again.map(|(id, sign)| (id, Some(sign))));
    for (key_id, again) in each {
        let extra = found.get(key_id).map_or(&[][..], Vec::as_slice);
        let served = open.iter().find(|key| key.key_id == *key_id);
        let (count, digest) = match (again, served) {
            (Some((count, digest)), _) => (*count, digest.clone()),
            (None, Some(key)) if extra.is_empty() && moved.is_empty() => {
                expect_len("list", &key.digest, LISTED_BYTES)?;
                (key.count, key.digest.clone())
            }
            (None, served) => {
                let had = match served {
                    Some(key) => without(key.listed.as_deref().ok_or_else(|| input(INVALID_LIST))?, &moved),
                    None => vec![],
                };
                let listed = list_of(&had, extra)?;
                ((listed.len() / LISTED_BYTES) as u64, digest_of(&listed))
            }
        };
        let signed = history_sign_list(
            at.list(key_id, signer.user_id, signer.key_version),
            count,
            digest,
            SecretBytes::new(signer.signing_seed.to_vec()),
        )?;
        closes.push(RingClose { key_id: key_id.clone(), signature: signed.signature });
        let own = match again {
            Some(_) => past.get(key_id).map(|entry| entry.key.clone()),
            None => held.get(key_id).map(|own| SecretBytes::new(own.key.to_vec())),
        };
        if let Some(key) = own {
            let list = Some(signed.statement_digest);
            past.set(key_id.clone(), HistoryEntry { key, list, upgrade: None, reserved: None });
        }
    }

    let sealed = entries
        .iter()
        .map(|entry| &entry.key_id)
        .chain(&ending)
        .map(|key_id| {
            let seal = |entry: &HistoryEntry| {
                let fresh = SecretBytes::new(fresh.to_vec());
                history_entry_seal(at.entry(key_id, target_epoch), fresh, entry.clone())
            };
            Ok(RingEntry { key_id: key_id.clone(), key_envelope: past.get(key_id).map(seal).transpose()? })
        })
        .collect::<CoreResult<Vec<_>>>()?;
    // More than the server takes with one file.
    if sealed.len() > MOST || closes.len() > MOST || named.len() > MOST {
        return Err(input(INVALID_LIST));
    }
    Ok(PastKeyRing { key_id: key_id_of(fresh)?, entries: sealed, closes, named, from_before: false })
}

impl FileHistory {
    /*
     * The ring of a file's key change. `own`: the key that ends, as the walk has it; `others` at the file's epoch and
     * `earlier` before it. A key from before the running change goes with what the file had then: whatever a batch made
     * since was undone.
     *
     * But for what a manager's device puts right, which it found in the entries as they are. Not with a key from a
     * look: a comparison that left the key to it wasn't through, and is asked for again.
     */
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn rekeyed(
        &self,
        at: FileAt,
        kind: NodeKind,
        key_epoch: u64,
        keys: FileKeys,
        fresh: &[u8],
        target_epoch: u64,
        back: Option<&PastRepair>,
        leave: &[RotatingVersion],
        goes_back: bool,
        signer: RingSigner,
        closer: &dyn Fn(&str) -> ListSigner,
    ) -> CoreResult<PastKeyRing> {
        let had = self.before.as_ref().filter(|_| self.from_before || goes_back);
        let had_epoch = had.map_or(key_epoch, |had| had.key_epoch);
        let back = back.filter(|_| !self.from_before);
        let undone = had.filter(|_| back.is_none());
        let (entries, open) =
            undone.map_or((&self.entries, &self.open), |undone| (&undone.entries, &undone.open));
        let FileKeys { own, others, earlier } = keys;
        let mut held = vec![HeldKey { key: own, epoch: had_epoch }];
        held.extend(others.into_iter().map(|key| HeldKey { key, epoch: key_epoch }));
        held.extend(earlier);
        let ring = rekey_ring(RingChange {
            at,
            kind,
            entries,
            open,
            unnamed: &self.unnamed,
            keys: held,
            key_epoch: had_epoch,
            fresh,
            target_epoch,
            back,
            leave,
            signer,
            closer,
            goes_back,
        })?;
        Ok(PastKeyRing { from_before: undone.is_some(), ..ring })
    }
}

/* The keys a file has had that are here, for its past keys alone. */
pub(crate) struct FileKeys {
    pub(crate) own: Secret,
    pub(crate) others: Vec<Secret>,
    pub(crate) earlier: Vec<HeldKey>,
}

/// A file of one's own drive in a key change, for its past keys.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PastKeysChange {
    pub workspace_id: String,
    pub node_id: String,
    /// The item's: a folder has no past keys, and is refused.
    pub kind: NodeKind,
    /// The file's epoch as the work has it, and what it gets.
    pub key_epoch: u64,
    pub target_epoch: u64,
    pub history: FileHistory,
    /// The file's present key, which ends here; none where it opens for
    /// nobody, and one of `kept` opened what is in the file.
    pub old_key: Option<SecretBytes>,
    pub fresh_key: SecretBytes,
    /// Every key the file has had, once looks brought them
    /// ([`crate::judge_kept`]). One of them that a look called right is the
    /// key that ends, whatever was put in its place.
    #[cfg_attr(feature = "uniffi", uniffi(default = []))]
    pub kept: Vec<Arc<KeptKeys>>,
}

/// A file's past keys in a key change of one's own drive: the `ring` of its
/// part of the batch, whole. Nobody but the owner closes a key there: `owner`
/// is the account with every signing key it has had, and `walker` its open
/// identity, which signs. One that isn't whole ([`past_keys_whole`]) is worth
/// one more call with the file's kept keys, and goes as it is after that.
///
/// Refused, and the file with it, for a history no honest server sends, such
/// as a folder's.
///
/// ```
/// use hushos_core::*;
/// let (me, root) = ("00000001-abcd-4abc-8abc-abcdefabcdef", random_bytes(32)?);
/// let walker = identity_open(me.into(), root.clone(), identity_create(me.into(), root, 1)?)?;
/// let seed = walker.signing_seed.to_vec();
/// let keys = TrustedKeys { current: signing_public_key(seed)?, retired: vec![], seen: false, only_version2: vec![] };
/// let owner = RecordReader { user_id: me.into(), keys, identities: vec![] };
/// let fresh_key = random_bytes(32)?;
/// let change = PastKeysChange {
///     workspace_id: "80558a81-8dfc-8914-8447-0417b55e2ec5".into(),
///     node_id: "0e0e0e0e-0000-4000-8000-000000000002".into(), kind: NodeKind::File,
///     key_epoch: 1, target_epoch: 2, history: FileHistory::default(),
///     old_key: Some(random_bytes(32)?.into()), fresh_key: fresh_key.clone().into(), kept: vec![],
/// };
/// // A file with its present version alone: no key of it ends with anything under it.
/// let ring = rotate_past_keys(change, owner, walker)?;
/// assert_eq!(ring.key_id, history_key_id(fresh_key.into())?);
/// assert!(ring.closes.is_empty() && past_keys_whole(ring));
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn rotate_past_keys(
    change: PastKeysChange,
    owner: RecordReader,
    walker: IdentityKeys,
) -> CoreResult<PastKeyRing> {
    let PastKeysChange { workspace_id, node_id, key_epoch, target_epoch, history, .. } = &change;
    let kept: Vec<_> = change.kept.iter().filter(|kept| kept.is_of(workspace_id)).collect();
    let present = change.old_key.as_ref().map(|key| Zeroizing::new(key.to_vec()));
    let had = || kept.iter().flat_map(|kept| kept.had(node_id, *key_epoch));
    let right = kept.iter().find_map(|kept| kept.called_right(node_id, *key_epoch));
    let own = right.or(present.as_ref()).or_else(|| had().next()).ok_or_else(|| input(INVALID_LIST))?.clone();
    let keys = FileKeys {
        others: present.iter().chain(had()).filter(|key| **key != own).cloned().collect(),
        earlier: kept.iter().flat_map(|kept| kept.had_before(node_id, *key_epoch)).collect(),
        own,
    };
    let signer = RingSigner {
        user_id: &owner.user_id,
        key_version: walker.key_version,
        signing_seed: &walker.signing_seed,
    };
    let closer = |user_id: &str| own_list_signer(&owner, user_id);
    let at = FileAt { workspace_id, node_id };
    history.rekeyed(
        at,
        change.kind,
        *key_epoch,
        keys,
        &change.fresh_key,
        *target_epoch,
        None,
        &[],
        false,
        signer,
        &closer,
    )
}

/* Who may close a past key in a drive of one's own: its owner alone, whose keys are all here. */
pub(crate) fn own_list_signer(owner: &RecordReader, user_id: &str) -> ListSigner {
    if !owner.user_id.eq_ignore_ascii_case(user_id) {
        return ListSigner::Nobody;
    }
    ListSigner::of(&owner.trusted(), true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::drive::{version_open, version_seal};
    use crate::drive::past::{version_read, version_restore, DriveOwner, Listed, PastKey, VersionToRead};
    use crate::groups::group_trust::{GroupIntegrity, GroupVerdict};
    use crate::groups::group_verdicts::RecordVerdict;
    use crate::primitives::bytes::{base64url_encode, random};
    use crate::primitives::error::CoreError;
    use crate::primitives::signatures::{
        signing_public_key, version_integrity, version_sign, Integrity, TrustedKeys, VersionStatement,
    };
    use crate::primitives::sizes::ML_DSA_87;
    use crate::trust::only_version2::SigningIdentity;

    const DRIVE: &str = "80558a81-8dfc-8914-8447-0417b55e2ec5";
    const FILE: &str = "0e0e0e0e-0000-4000-8000-000000000002";
    const ME: &str = "00000001-abcd-4abc-8abc-abcdefabcdef";
    const SOMEBODY: &str = "00000002-abcd-4abc-8abc-abcdefabcdef";

    fn id(n: u32) -> String {
        format!("0e0e0e0e-0000-4000-8000-1{n:011x}")
    }

    fn statement(version_id: String) -> VersionStatement {
        VersionStatement {
            workspace_id: DRIVE.into(),
            node_id: FILE.into(),
            version_id,
            object_id: id(99),
            content_suite: 3,
        }
    }

    fn context(version_id: String) -> VersionContext {
        VersionContext { workspace_id: DRIVE.into(), node_id: FILE.into(), version_id, object_id: id(99) }
    }

    /* Version `n` of my file under `key`, its content key all `n`. */
    fn version(n: u32, key: &[u8], seed: &[u8]) -> RotatingVersion {
        let sealed = version_seal(context(id(n)), key.to_vec(), vec![n as u8; 32], 5, 0).unwrap();
        RotatingVersion {
            version_id: id(n),
            object_id: id(99),
            content_suite: 3,
            envelope: sealed.envelope.clone(),
            signer: Some(ME.into()),
            signature: Some(version_sign(seed.to_vec(), statement(id(n)), sealed.envelope).unwrap()),
            rekey: None,
            unopened: false,
        }
    }

    /* My open identity, made as an account's is. */
    fn me() -> (IdentityKeys, TrustedKeys) {
        let root = random(32);
        let made = crate::identity_create(ME.into(), root.clone(), 1).unwrap();
        let keys = crate::identity_open(ME.into(), root, made).unwrap();
        let current = signing_public_key(keys.signing_seed.to_vec()).unwrap();
        (keys, TrustedKeys { current, retired: vec![], seen: false, only_version2: vec![] })
    }

    fn owner(keys: &TrustedKeys) -> RecordReader {
        RecordReader { user_id: ME.into(), keys: keys.clone(), identities: vec![] }
    }

    fn change(old: &[u8], epoch: u64, fresh: &[u8], history: FileHistory) -> PastKeysChange {
        PastKeysChange {
            workspace_id: DRIVE.into(),
            node_id: FILE.into(),
            kind: NodeKind::File,
            key_epoch: epoch,
            target_epoch: epoch + 1,
            history,
            old_key: Some(old.to_vec().into()),
            fresh_key: fresh.to_vec().into(),
            kept: vec![],
        }
    }

    #[test]
    fn an_earlier_version_of_one_s_own_reads_and_goes_back_after_two_key_changes() {
        let (walker, keys) = me();
        let [first, second, third] = [(); 3].map(|()| random(32));
        // Saved before past keys were kept: nobody named the key it is under.
        let old = version(1, &first, &walker.signing_seed);
        let history = FileHistory { unnamed: vec![old.clone()], ..FileHistory::default() };
        let ring =
            rotate_past_keys(change(&first, 1, &second, history), owner(&keys), walker.clone()).unwrap();
        assert!(past_keys_whole(ring.clone()));
        let named = ring.named[0].key.clone().unwrap();
        assert_eq!((named.id.clone(), named.epoch), (key_id_of(&first).unwrap(), 1));

        // The next change carries what that one made.
        let entries = vec![PastKeyEntry {
            key_id: named.id.clone(),
            key_envelope: ring.entries[0].key_envelope.clone(),
            key_epoch: 2,
            of_epoch: Some(1),
            closed: None,
        }];
        let history = FileHistory { entries, ..FileHistory::default() };
        let later =
            rotate_past_keys(change(&second, 2, &third, history), owner(&keys), walker.clone()).unwrap();
        assert!(later.closes.is_empty());

        let served = VersionToRead {
            workspace_id: DRIVE.into(),
            node_id: FILE.into(),
            version: old.clone(),
            plaintext_size: None,
            past_key: Some(PastKey {
                key_id: named.id,
                key_envelope: later.entries[0].key_envelope.clone(),
                key_epoch: 3,
                of_epoch: Some(1),
                listed: line_of(&old).unwrap().unwrap(),
                signer_id: ME.into(),
                signer_key_version: 1,
                signature: ring.closes[0].signature.clone(),
            }),
            content_root: None,
        };
        let drive =
            DriveOwner { user_id: ME.into(), keys: Some(keys.clone()), whole: true, identities: vec![] };
        let read = |served: &VersionToRead, drive: DriveOwner| {
            version_read(served.clone(), third.clone().into(), Some(keys.clone()), drive)
        };
        let found = read(&served, drive.clone());
        assert_eq!(found.content.clone().unwrap().key, vec![1; 32]);
        assert_eq!((found.listed, found.confirmed), (Some(Listed::Listed), true));
        assert_eq!(found.restore_as, Some(Integrity::Verified));

        // As a new version on top, under the key the file has now.
        let back = version_restore(
            served.clone(),
            third.clone().into(),
            id(5),
            found.restore_as.unwrap(),
            walker.signing_seed.clone(),
        )
        .unwrap();
        assert_eq!(back.key_id, key_id_of(&third).unwrap());
        let opened = version_open(context(id(5)), 3, third.clone(), back.envelope.clone(), None).unwrap();
        assert_eq!((opened.key.to_vec(), opened.plaintext_size), (vec![1; 32], 5));
        let integrity = version_integrity(
            Some(keys.clone()),
            statement(id(5)),
            back.envelope.clone(),
            Some(back.signature.clone()),
        );
        assert_eq!(integrity, Integrity::Verified);

        // In somebody else's drive a key of theirs may be missing here, and with none loaded nothing is told.
        let theirs = TrustedKeys {
            current: signing_public_key(random(32)).unwrap(),
            retired: vec![],
            seen: false,
            only_version2: vec![],
        };
        for (keys, whole, listed) in [
            (Some(theirs.clone()), false, Listed::Unchecked),
            (Some(theirs), true, Listed::Unlisted),
            (None, false, Listed::Unchecked),
        ] {
            let found = read(&served, DriveOwner { user_id: ME.into(), keys, whole, identities: vec![] });
            assert_eq!((found.listed, found.confirmed), (Some(listed), false));
            assert!(found.content.is_some());
        }
        // Closed by somebody who isn't the owner: whatever they signed.
        let found = read(&served, DriveOwner { user_id: SOMEBODY.into(), ..drive.clone() });
        assert_eq!(found.listed, Some(Listed::Unlisted));
        assert_eq!(found.restore_as, Some(Integrity::Resealed));

        // Closed in version 1 by a key of the owner's own that never signed it, which only their identities say.
        let identity = SigningIdentity {
            key_version: 1,
            signing_public_key: base64url_encode(keys.current.clone()),
            ml_dsa_public_key: Some(base64url_encode(vec![7; ML_DSA_87.public_key])),
        };
        let found = read(&served, DriveOwner { identities: vec![identity.clone()], ..drive.clone() });
        assert_eq!((found.listed, found.confirmed), (Some(Listed::Unlisted), false));
        // The version's own signature by that key is no better, under the present key too. Somebody else's stands.
        let shown = DriveOwner { identities: vec![identity.clone()], ..drive.clone() };
        let present = VersionToRead { past_key: None, ..served.clone() };
        let own = |drive: DriveOwner| {
            let found = version_read(present.clone(), first.clone().into(), Some(keys.clone()), drive);
            (found.verdict, found.restore_as)
        };
        let said = |verdict| RecordVerdict::Signed { verdict: GroupIntegrity { verdict, via: None } };
        assert_eq!(own(shown.clone()), (said(GroupVerdict::BadSignature), Some(Integrity::BadSignature)));
        assert_eq!(read(&served, shown.clone()).verdict, said(GroupVerdict::BadSignature));
        let others = DriveOwner { user_id: SOMEBODY.into(), ..shown };
        assert_eq!(own(others), (said(GroupVerdict::Verified), Some(Integrity::Verified)));
        let closer = RecordReader { identities: vec![identity], ..owner(&keys) };
        assert!(matches!(own_list_signer(&closer, ME), ListSigner::Known { keys, .. } if keys.is_empty()));

        // Signed in version 2: it opens, accuses nobody, and doesn't go back as anybody's.
        let mut later = VersionToRead { past_key: None, ..served.clone() };
        later.version.signature = Some([&[2, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0][..], &[9; 64]].concat());
        // Nor does a stranger's: nobody has looked at it here.
        for (signer, said) in
            [(Some(keys.clone()), GroupVerdict::Unchecked), (None, GroupVerdict::UnknownSigner)]
        {
            let found = version_read(later.clone(), first.clone().into(), signer, drive.clone());
            assert!(found.content.is_some());
            let said = GroupIntegrity { verdict: said, via: None };
            assert_eq!(found.verdict, RecordVerdict::Signed { verdict: said });
            assert_eq!(found.restore_as, None);
        }
        // A damaged one, cut short or too long, has no other half to wait for: it goes back as nobody's, whoever is named.
        // A newer version's isn't damaged, and may still say who wrote it.
        let two = later.version.signature.clone().unwrap();
        let newer = [&[3, 1, 1][..], &two[3..]].concat();
        for (signature, restore_as) in [
            (two[..70].to_vec(), Some(Integrity::Resealed)),
            ([&two[..], &[0]].concat(), Some(Integrity::Resealed)),
            (newer, None),
        ] {
            let mut damaged = later.clone();
            damaged.version.signature = Some(signature);
            for signer in [Some(keys.clone()), None] {
                let found = version_read(damaged.clone(), first.clone().into(), signer, drive.clone());
                assert!(found.content.is_some());
                assert_eq!(found.restore_as, restore_as);
            }
            // Where its key's list can't be told yet, that still decides first.
            let owner = DriveOwner { user_id: ME.into(), keys: None, whole: false, identities: vec![] };
            let past = VersionToRead { past_key: served.past_key.clone(), ..damaged };
            let found = version_read(past, third.clone().into(), Some(keys.clone()), owner);
            assert_eq!((found.listed, found.restore_as), (Some(Listed::Unchecked), None));
        }
        // Off the list its key was closed with it goes back, as nobody's: its half couldn't change that.
        for signer in [Some(keys.clone()), None] {
            let off = VersionToRead { past_key: served.past_key.clone(), ..later.clone() };
            let found = version_read(off, third.clone().into(), signer, drive.clone());
            assert_eq!((found.listed, found.confirmed), (Some(Listed::Unlisted), false));
            assert_eq!((found.content.is_some(), found.restore_as), (true, Some(Integrity::Resealed)));
        }

        // One a key change marked as opening with nothing: no key is tried on it, though one here opens it.
        let mut marked = served;
        marked.version.unopened = true;
        assert!(read(&marked, drive).content.is_none());
        let seed = walker.signing_seed.clone();
        assert!(version_restore(marked, third.into(), id(6), Integrity::Resealed, seed).is_err());
    }

    /* A look at the file in `drive`, which has `present` at epoch 2, or a key nobody has, and `kept` of it. */
    fn looked_in(drive: &str, present: Option<&[u8]>, name: &[u8], kept: &[(u64, &[u8])]) -> Arc<KeptKeys> {
        use crate::primitives::bytes::encode;
        use serde_json::json;
        let workspace = random(32);
        let wrap = |epoch: u64, key: &[u8]| {
            let context = crate::NodeKeyContext {
                workspace_id: drive.into(),
                node_id: FILE.into(),
                parent_id: drive.into(),
                parent_key_epoch: 1,
                key_epoch: epoch,
            };
            encode(&crate::node_wrap(context, workspace.clone(), key.to_vec()).unwrap())
        };
        let node = json!({
            "id": FILE, "parentId": null, "keyEpoch": 2, "parentKeyEpoch": 1, "keyEnvelope": present.map_or(encode(&[7; 72]), |key| wrap(2, key)),
            "prevKeyEnvelope": null, "prevKeyEpoch": null, "prevParentKeyEpoch": null,
            "metadataVersion": 1, "metadataEnvelope": encode(name),
            "metadataSigner": null, "trashedAt": null, "changeSeq": 7, "envelopeSuite": 1,
        });
        let row = |(epoch, key): &(u64, &[u8])| {
            json!({
                "keyEpoch": epoch, "keyEnvelope": wrap(*epoch, key), "parentId": drive, "parentKeyEpoch": 1,
                "replacedBy": null,
            })
        };
        let kept: Vec<_> = kept.iter().map(row).collect();
        let page = json!({
            "items": [{ "node": node, "needsNewKeys": true, "keys": kept, "names": [] }],
            "above": [], "steps": [], "cut": false,
        });
        let held = vec![crate::KeptWorkspaceKey { version: 1, key: workspace.clone().into() }];
        crate::judge_kept(drive.into(), held, page.to_string(), None).unwrap()
    }

    fn looked(present: &[u8], name: &[u8], kept: (u64, &[u8])) -> Arc<KeptKeys> {
        looked_in(DRIVE, Some(present), name, &[kept])
    }

    #[test]
    fn a_past_key_put_in_the_place_of_the_file_s_own_ends_nothing() {
        let (walker, keys) = me();
        let [past, own, fresh] = [(); 3].map(|()| random(32));
        // The name is under the file's own key; the server serves one of its past keys as the present one.
        let name =
            crate::MetadataContext { workspace_id: DRIVE.into(), node_id: FILE.into(), metadata_version: 1 };
        let words = crate::NodeMetadata {
            name: "plan.txt".into(),
            mime: None,
            size: None,
            modified: None,
            attributes: Default::default(),
        };
        let name = crate::metadata_seal(name, own.clone(), words).unwrap();
        let kept = looked(&past, &name, (2, &own));
        let entry = HistoryEntryContext {
            workspace_id: DRIVE.into(),
            node_id: FILE.into(),
            key_id: key_id_of(&past).unwrap(),
            key_epoch: 2,
        };
        let holds = HistoryEntry { key: past.clone().into(), list: None, upgrade: None, reserved: None };
        let entry = PastKeyEntry {
            key_id: entry.key_id.clone(),
            key_envelope: Some(crate::history_entry_seal(entry, own.clone().into(), holds).unwrap()),
            key_epoch: 2,
            of_epoch: Some(1),
            closed: None,
        };
        let last = version(3, &own, &walker.signing_seed);
        let history = FileHistory { entries: vec![entry], unnamed: vec![last], ..FileHistory::default() };
        let served = change(&past, 2, &fresh, history);
        assert!(rotate_past_keys(served.clone(), owner(&keys), walker.clone()).is_err());
        // And where the one served opens for nobody.
        for old_key in [served.old_key.clone(), None] {
            let looked = PastKeysChange { old_key, kept: vec![Arc::clone(&kept)], ..served.clone() };
            let made = rotate_past_keys(looked, owner(&keys), walker.clone()).unwrap();
            assert!(past_keys_whole(made.clone()));
            assert_eq!(made.named[0].key, Some(NamedKey { id: key_id_of(&own).unwrap(), epoch: 2 }));
            assert_eq!(made.closes[0].key_id, key_id_of(&own).unwrap());
        }
        let nothing = PastKeysChange { old_key: None, ..served.clone() };
        assert!(rotate_past_keys(nothing, owner(&keys), walker.clone()).is_err());

        // Saved since by a device that had the one served, before anything said that it is a past key.
        let since = version(4, &past, &walker.signing_seed);
        let history = FileHistory { unnamed: vec![since], ..FileHistory::default() };
        // Served already when the look came, or only since.
        for kept in [kept, looked(&random(32), &name, (2, &own))] {
            let made = PastKeysChange { history: history.clone(), kept: vec![kept], ..served.clone() };
            let made = rotate_past_keys(made, owner(&keys), walker.clone()).unwrap();
            assert_eq!(made.named[0].key, Some(NamedKey { id: key_id_of(&past).unwrap(), epoch: 2 }));
        }
    }

    #[test]
    fn what_a_look_called_right_before_an_earlier_key_change_is_not_the_key_that_ends() {
        let (walker, keys) = me();
        let [past, own, now, fresh] = [(); 4].map(|()| random(32));
        let name =
            crate::MetadataContext { workspace_id: DRIVE.into(), node_id: FILE.into(), metadata_version: 1 };
        let words = crate::NodeMetadata {
            name: "plan.txt".into(),
            mime: None,
            size: None,
            modified: None,
            attributes: Default::default(),
        };
        let name = crate::metadata_seal(name, own.clone(), words).unwrap();
        // At epoch 2 the look called `own` right. The file has another key since, and `own` is closed.
        let kept = looked(&past, &name, (2, &own));
        assert!(kept.called_right(FILE, 2).is_some());
        let entry = |under: &[u8]| {
            let context = HistoryEntryContext {
                workspace_id: DRIVE.into(),
                node_id: FILE.into(),
                key_id: key_id_of(&own).unwrap(),
                key_epoch: 3,
            };
            let holds = HistoryEntry { key: own.clone().into(), list: None, upgrade: None, reserved: None };
            PastKeyEntry {
                key_id: context.key_id.clone(),
                key_envelope: Some(crate::history_entry_seal(context, under.to_vec().into(), holds).unwrap()),
                key_epoch: 3,
                of_epoch: Some(2),
                closed: None,
            }
        };
        let last = version(3, &now, &walker.signing_seed);
        let history =
            FileHistory { entries: vec![entry(&now)], unnamed: vec![last], ..FileHistory::default() };
        let served = PastKeysChange { kept: vec![kept], ..change(&now, 3, &fresh, history) };
        let made = rotate_past_keys(served, owner(&keys), walker).unwrap();
        assert!(past_keys_whole(made.clone()));
        assert_eq!(made.closes[0].key_id, key_id_of(&now).unwrap());
        assert_eq!(made.named[0].key, Some(NamedKey { id: key_id_of(&now).unwrap(), epoch: 3 }));
    }

    #[test]
    fn a_key_only_the_kept_ones_have_is_found_on_the_second_try() {
        let (walker, keys) = me();
        let [first, second, third] = [(); 3].map(|()| random(32));
        let kept = looked(&second, &[7; 60], (1, &first));
        let old = version(1, &first, &walker.signing_seed);
        let history = FileHistory { unnamed: vec![old], ..FileHistory::default() };
        let alone = change(&second, 2, &third, history);
        let made = rotate_past_keys(alone.clone(), owner(&keys), walker.clone()).unwrap();
        assert!(made.named[0].key.is_none() && !past_keys_whole(made));
        let with_kept = PastKeysChange { kept: vec![kept], ..alone.clone() };
        let made = rotate_past_keys(with_kept, owner(&keys), walker.clone()).unwrap();
        assert!(past_keys_whole(made.clone()));
        assert_eq!(made.named[0].key, Some(NamedKey { id: key_id_of(&first).unwrap(), epoch: 1 }));
        // The present key opens for nobody, and of two kept ones the look calls none right: the first of them ends.
        let kept = looked_in(DRIVE, None, &[7; 60], &[(2, &second), (2, &random(32))]);
        assert!(kept.called_right(FILE, 2).is_none());
        let own = version(2, &second, &walker.signing_seed);
        let history = FileHistory { unnamed: vec![own], ..FileHistory::default() };
        let shut = PastKeysChange { old_key: None, kept: vec![kept], history, ..alone.clone() };
        let made = rotate_past_keys(shut, owner(&keys), walker.clone()).unwrap();
        assert_eq!(made.closes[0].key_id, key_id_of(&second).unwrap());
        // The keys of another drive are none of this one's.
        let of_another = looked_in(&id(8), Some(&second), &[7; 60], &[(1, &first)]);
        let other = PastKeysChange { kept: vec![of_another], ..alone };
        assert!(rotate_past_keys(other, owner(&keys), walker).unwrap().named[0].key.is_none());
    }

    #[test]
    fn no_more_goes_with_one_file_than_the_server_takes() {
        let (walker, keys) = me();
        let (old, fresh) = (random(32), random(32));
        let entries = |many: usize| {
            let entry = |n: usize| PastKeyEntry {
                key_id: digest_of(&n.to_be_bytes())[..KEY_ID_BYTES].to_vec(),
                key_envelope: None,
                key_epoch: 1,
                of_epoch: None,
                closed: None,
            };
            (0..many).map(entry).collect::<Vec<_>>()
        };
        let one = version(1, &old, &walker.signing_seed);
        let made = |history: FileHistory| {
            rotate_past_keys(change(&old, 1, &fresh, history), owner(&keys), walker.clone())
        };
        let full = FileHistory { entries: entries(MOST), ..FileHistory::default() };
        assert_eq!(made(full.clone()).unwrap().entries.len(), MOST);
        assert!(made(FileHistory { entries: entries(MOST + 1), ..FileHistory::default() }).is_err());
        // One more would be closed in this change.
        assert!(made(FileHistory { unnamed: vec![one.clone()], ..full }).is_err());
        let named = |many: usize| FileHistory { unnamed: vec![one.clone(); many], ..FileHistory::default() };
        assert!(made(named(MOST)).is_ok());
        assert!(made(named(MOST + 1)).is_err());
        let key = |n: usize| EndingKey {
            key_id: digest_of(&n.to_be_bytes())[..KEY_ID_BYTES].to_vec(),
            count: 1,
            digest: digest_of(b"a list"),
            listed: None,
        };
        let open = |many: usize| FileHistory { open: (0..many).map(key).collect(), ..FileHistory::default() };
        assert_eq!(made(open(MOST)).unwrap().closes.len(), MOST);
        assert!(made(open(MOST + 1)).is_err());

        // Refused for how many there are, before any of them is looked at: either would be refused for what it is.
        let mut keys_too = open(MOST + 1);
        keys_too.open[0].key_id.pop();
        assert_eq!(made(keys_too).unwrap_err().to_string(), INVALID_LIST);
        let mut names_too = named(MOST + 1);
        names_too.unnamed[0].object_id = "no id".into();
        assert_eq!(made(names_too).unwrap_err().to_string(), INVALID_LIST);
    }

    #[test]
    fn versions_the_change_settles_otherwise_are_not_counted_among_those_it_names() {
        let (walker, keys) = me();
        let (old, fresh) = (random(32), random(32));
        let one = version(1, &old, &walker.signing_seed);
        let sealed = version(2, &old, &walker.signing_seed);
        let history = |many: usize| {
            let mut unnamed = vec![one.clone(); many];
            unnamed.push(sealed.clone());
            FileHistory { unnamed, ..FileHistory::default() }
        };
        let made = |history: FileHistory, leave: &[RotatingVersion]| {
            let own = FileKeys { own: old.clone().into(), others: vec![], earlier: vec![] };
            let signer = RingSigner { user_id: ME, key_version: 1, signing_seed: &walker.signing_seed };
            let owner = owner(&keys);
            let closer = |user_id: &str| own_list_signer(&owner, user_id);
            let at = FileAt { workspace_id: DRIVE, node_id: FILE };
            history.rekeyed(at, NodeKind::File, 1, own, &fresh, 2, None, leave, false, signer, &closer)
        };
        assert_eq!(made(history(MOST), std::slice::from_ref(&sealed)).unwrap().named.len(), MOST);
        assert!(made(history(MOST), &[]).is_err());
        assert!(made(history(MOST + 1), std::slice::from_ref(&sealed)).is_err());
    }

    #[test]
    fn a_folder_of_one_s_own_drive_has_no_past_keys() {
        let (walker, keys) = me();
        let (old, fresh) = (random(32), random(32));
        let history =
            FileHistory { unnamed: vec![version(1, &old, &walker.signing_seed)], ..FileHistory::default() };
        let file = change(&old, 1, &fresh, history);
        assert!(rotate_past_keys(file.clone(), owner(&keys), walker.clone()).is_ok());
        let folder = PastKeysChange { kind: NodeKind::Folder, ..file };
        assert!(rotate_past_keys(folder, owner(&keys), walker).is_err());
    }

    /* Its record is sealed again and opens; who has it now can't say so in a version 1 signature. */
    #[test]
    fn a_version_in_suite_4_opens_but_is_not_restored_with_a_version_1_signature() {
        let (walker, keys) = me();
        let key = random(32);
        let content = crate::ContentKey {
            key: random(32).into(),
            plaintext_size: 9,
            thumbnail_bytes: 0,
            thumbnail_hash: None,
        };
        let envelope = crate::version_reseal(context(id(1)), 4, key.clone(), content).unwrap();
        let served = |content_suite, envelope| VersionToRead {
            workspace_id: DRIVE.into(),
            node_id: FILE.into(),
            version: RotatingVersion { content_suite, envelope, ..version(1, &key, &walker.signing_seed) },
            plaintext_size: None,
            past_key: None,
            content_root: None,
        };
        let restore = |version: VersionToRead| {
            version_restore(
                version,
                key.clone().into(),
                id(9),
                Integrity::Resealed,
                walker.signing_seed.clone(),
            )
        };
        let ordinary = version(1, &key, &walker.signing_seed).envelope;
        assert!(restore(served(3, ordinary)).is_ok());
        assert!(matches!(restore(served(4, envelope.clone())), Err(CoreError::UpgradeFirst(_))));

        // Version 1 says nothing of what the bytes are. It opens all the same, by what its row says they are.
        let content_root = Some(base64url_encode(random(32)));
        let drive =
            DriveOwner { user_id: ME.into(), keys: Some(keys.clone()), whole: true, identities: vec![] };
        let bare = served(4, envelope);
        let whole = VersionToRead { content_root: content_root.clone(), ..bare.clone() };
        let read = |version| version_read(version, key.clone().into(), Some(keys.clone()), drive.clone());
        let found = read(whole);
        let unchecked = GroupIntegrity { verdict: GroupVerdict::Unchecked, via: None };
        assert_eq!(found.verdict, RecordVerdict::Signed { verdict: unchecked });
        assert_eq!((found.content.is_some(), found.restore_as), (true, None));
        assert_eq!(found.root.map(|root| root.root.clone()), content_root);
        assert_eq!(read(bare).root, None);
    }

    /* A file saved by a later release: this one can't say what opens it, and must not write down that nothing does. */
    #[test]
    fn a_version_in_a_suite_not_known_here_is_never_called_one_that_no_key_opens() {
        let (walker, keys) = me();
        let [present, fresh] = [random(32), random(32)];
        // Whatever its record's length: the one no suite has, and suite 3's.
        for envelope in [random(200), random(84)] {
            let later =
                RotatingVersion { content_suite: 5, envelope, ..version(1, &present, &walker.signing_seed) };
            let history = FileHistory { unnamed: vec![later.clone()], ..FileHistory::default() };
            let refused =
                rotate_past_keys(change(&present, 1, &fresh, history), owner(&keys), walker.clone());
            assert!(matches!(refused, Err(CoreError::UnknownSuite(_))));

            let drive =
                DriveOwner { user_id: ME.into(), keys: Some(keys.clone()), whole: true, identities: vec![] };
            let served = VersionToRead {
                workspace_id: DRIVE.into(),
                node_id: FILE.into(),
                version: later.clone(),
                plaintext_size: None,
                past_key: None,
                content_root: None,
            };
            let read = version_read(served.clone(), present.clone().into(), Some(keys.clone()), drive);
            assert!(read.unknown_suite && read.content.is_none());
            // Without a key of the file here either: a newer app is what it takes, not another key.
            let verdict = GroupIntegrity { verdict: Integrity::Unchecked.into(), via: None };
            let nobody = |_: &str| ListSigner::Nobody;
            let read = served.read(None, &nobody, |_, _| RecordVerdict::Signed { verdict }, |_| None);
            assert!(read.unknown_suite && read.content.is_none());

            let kept = looked(&present, &random(300), (1, &fresh));
            let (at, sealed) = (context(id(1)), later.envelope);
            let opened = kept.open_version(at.clone(), 2, 5, sealed.clone(), None);
            assert!(matches!(opened, Err(CoreError::UnknownSuite(_))));
            let rekeyed = kept.rekey_version(at, 2, 5, random(32), sealed);
            assert!(matches!(rekeyed, Err(CoreError::UnknownSuite(_))));
        }
    }
}
