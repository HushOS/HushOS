//! A file's past keys (docs/version-history-design.md 4): the name a key goes
//! by, the entry that carries a past key under the file's present one, and the
//! signed list of the versions a key had when it was closed.
//!
//! The twin of `packages/crypto/src/drive/history.ts`, where the forms are
//! written out and explained. `fixtures/history-cases.json` holds both to the
//! same bytes. Change neither twin alone.

use crate::primitives::bytes::{encode, expect_len, same_bytes, SecretBytes, KEY_BYTES};
use crate::primitives::canonical::{encode_statement, integer, uuid, MAX_STATEMENT_INTEGER};
use crate::primitives::envelope::{open, seal};
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::signature_batch::RecordWriter;
use crate::primitives::signatures::{digest, sign, verify};
use crate::primitives::sizes::HISTORY_ENTRY;
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};
use zeroize::Zeroizing;

pub(crate) const KEY_ID_BYTES: usize = 16;
pub(crate) const LISTED_BYTES: usize = 32;
const KEY_ID_LABEL: &[u8] = b"hushos/drive/key-id/v1\0";
const NONE: [u8; LISTED_BYTES] = [0; LISTED_BYTES];
const DAMAGED: &str = "This encrypted envelope is damaged.";

/* The one place that says which versions of a list and its statement this app makes and reads. */
fn known(version: u32) -> CoreResult<u32> {
    if version == 1 {
        Ok(version)
    } else {
        Err(input("Invalid list."))
    }
}

/// What names a file's key: two keys at one epoch, after a move, have two names.
/// A saved version says with it which key it is under.
///
/// ```
/// use hushos_core::*;
/// let key = random_bytes(32)?;
/// assert_eq!(history_key_id(key.clone().into())?.len(), 16);
/// assert_ne!(history_key_id(key.into())?, history_key_id(random_bytes(32)?.into())?);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn history_key_id(key: SecretBytes) -> CoreResult<Vec<u8>> {
    key_id_of(&key)
}

pub(crate) fn key_id_of(key: &[u8]) -> CoreResult<Vec<u8>> {
    expect_len("key", key, KEY_BYTES)?;
    let named = Sha256::new().chain_update(KEY_ID_LABEL).chain_update(key).finalize();
    Ok(named[..KEY_ID_BYTES].to_vec())
}

/// A version as its row has it. One that a key change sealed again has that
/// change's signature, and `writer` is whose device made it; an older signature
/// still beside it covers no origin and counts for nothing.
#[derive(Debug, Clone)]
pub struct ListedVersion {
    pub version_id: String,
    pub object_id: String,
    pub content_suite: u32,
    pub content_key_envelope: Vec<u8>,
    pub writer: RecordWriter,
    pub signature: Option<Vec<u8>>,
    pub rekey_signature: Option<Vec<u8>>,
}

/// A version's 32 bytes on a list; none for one nobody signed, which is on none.
pub fn history_listed_version(list_version: u32, version: ListedVersion) -> CoreResult<Option<Vec<u8>>> {
    let list_version = known(list_version)?;
    let Some(signature) = version.rekey_signature.or(version.signature) else {
        return Ok(None);
    };
    let statement = encode_statement(&[
        json!("hushos/drive/listed"),
        json!(list_version),
        json!(uuid(&version.version_id, "version id")?),
        json!(uuid(&version.object_id, "object id")?),
        json!(integer(version.content_suite.into(), "content suite")?),
        json!(digest(&version.content_key_envelope)),
        listed_writer(&version.writer)?,
        json!(digest(&signature)),
    ])?;
    Ok(Some(Sha256::digest(statement).to_vec()))
}

/*
 * The writer in a version 1 entry: a row says which account signed it and not under which of its keys. A link signs
 * none of these.
 */
fn listed_writer(writer: &RecordWriter) -> CoreResult<Value> {
    match writer {
        RecordWriter::Account { user_id, .. } => Ok(json!(["account", uuid(user_id, "user id")?])),
        _ => Err(input("Invalid writer.")),
    }
}

/// Whether a version is on a list.
pub fn history_is_listed(listed: Vec<u8>, entry: Vec<u8>) -> CoreResult<bool> {
    versions_on(&listed)?;
    expect_len("list entry", &entry, LISTED_BYTES)?;
    Ok(listed.as_chunks::<LISTED_BYTES>().0.iter().any(|one| same_bytes(one, &entry)))
}

fn versions_on(listed: &[u8]) -> CoreResult<u64> {
    if !listed.len().is_multiple_of(LISTED_BYTES) {
        return Err(input("Invalid list."));
    }
    Ok((listed.len() / LISTED_BYTES) as u64)
}

/// What a list closes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HistoryCloses {
    /// One of the file's keys, by its name.
    Key { key_id: Vec<u8> },
    /// Everything there was before the upgrade, which no list of version 1 may say.
    Upgrade,
}

/// What a list closes, and who signs it.
#[derive(Debug, Clone)]
pub struct HistoryList {
    pub version: u32,
    pub workspace_id: String,
    pub node_id: String,
    pub closes: HistoryCloses,
    pub signer_id: String,
    pub signer_key_version: u64,
}

/* What the device that ends a key signs: the list's digest and how many versions are on it. None is a list too. */
pub(crate) fn statement(list: &HistoryList, versions: u64, listed_digest: &[u8]) -> CoreResult<Vec<u8>> {
    let version = known(list.version)?;
    if versions > MAX_STATEMENT_INTEGER {
        return Err(input("Invalid list."));
    }
    let HistoryCloses::Key { key_id } = &list.closes else {
        return Err(input("Invalid list."));
    };
    expect_len("key id", key_id, KEY_ID_BYTES)?;
    expect_len("list", listed_digest, LISTED_BYTES)?;
    encode_statement(&[
        json!("hushos/drive/sig/history"),
        json!(version),
        json!("written"),
        json!([
            "account",
            uuid(&list.signer_id, "user id")?,
            integer(list.signer_key_version, "key version")?
        ]),
        json!(uuid(&list.workspace_id, "workspace id")?),
        json!(uuid(&list.node_id, "node id")?),
        json!(["key", encode(key_id)]),
        json!(versions),
        json!(encode(listed_digest)),
    ])
}

/// The signature over a list, and the digest of what it signs: the entry's second part.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedHistoryList {
    pub signature: Vec<u8>,
    pub statement_digest: Vec<u8>,
}

/// Signs what closes a key. The device is given the list's digest and how many
/// versions are on it, never the versions: which they were is the server's word.
pub fn history_sign_list(
    list: HistoryList,
    versions: u64,
    listed_digest: Vec<u8>,
    signing_seed: SecretBytes,
) -> CoreResult<SignedHistoryList> {
    let statement = statement(&list, versions, &listed_digest)?;
    Ok(SignedHistoryList {
        signature: sign(&signing_seed, &statement)?,
        statement_digest: Sha256::digest(&statement).to_vec(),
    })
}

/// The digest of a served list's statement when its signature holds under
/// `signing_public_key`, else none. Whether that person may sign it, and
/// whether the entry names this very list, is for whoever asks.
pub fn history_checked_list(
    list: HistoryList,
    listed: Vec<u8>,
    signature: Vec<u8>,
    signing_public_key: Vec<u8>,
) -> Option<Vec<u8>> {
    let statement = statement(&list, versions_on(&listed).ok()?, &Sha256::digest(&listed)).ok()?;
    verify(&signing_public_key, &statement, &signature).then(|| Sha256::digest(&statement).to_vec())
}

/// Whose keys may have signed a list: all that somebody who may has had.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ListSigner {
    /// `links_loaded` false says that one of theirs may be missing here.
    Known { keys: Vec<Vec<u8>>, links_loaded: bool },
    /// It can't be told now.
    Unchecked,
    /// They may not sign one.
    Nobody,
}

/* What a list says, by whoever may sign it. */
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ListHeld {
    /* It holds: the digest of its statement, which an entry names. */
    By(Vec<u8>),
    Unchecked,
    No,
}

/* history_checked_list by whoever may sign it. */
pub(crate) fn list_by(list: &HistoryList, listed: &[u8], signature: &[u8], signer: &ListSigner) -> ListHeld {
    let (keys, links_loaded) = match signer {
        ListSigner::Nobody => return ListHeld::No,
        ListSigner::Unchecked => return ListHeld::Unchecked,
        ListSigner::Known { keys, links_loaded } => (keys, *links_loaded),
    };
    let checked =
        |key: &Vec<u8>| history_checked_list(list.clone(), listed.to_vec(), signature.to_vec(), key.clone());
    match keys.iter().find_map(checked) {
        Some(digest) => ListHeld::By(digest),
        None if links_loaded => ListHeld::No,
        None => ListHeld::Unchecked,
    }
}

/// Where an entry belongs: the past key's name, and the present key's epoch.
#[derive(Debug, Clone)]
pub struct HistoryEntryContext {
    pub workspace_id: String,
    pub node_id: String,
    pub key_id: Vec<u8>,
    pub key_epoch: u64,
}

impl HistoryEntryContext {
    fn aad(&self) -> CoreResult<Vec<u8>> {
        expect_len("key id", &self.key_id, KEY_ID_BYTES)?;
        encode_statement(&[
            json!("hushos/drive/history-key"),
            json!(1),
            json!(uuid(&self.workspace_id, "workspace id")?),
            json!(uuid(&self.node_id, "node id")?),
            json!(encode(&self.key_id)),
            json!(integer(self.key_epoch, "key epoch")?),
        ])
    }
}

/// What an entry holds: the past key, the digests of the statements of its two
/// lists, and what is reserved for a later release, which is copied as it is.
/// None where there are zeros.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryEntry {
    pub key: SecretBytes,
    pub list: Option<Vec<u8>>,
    pub upgrade: Option<Vec<u8>>,
    pub reserved: Option<Vec<u8>>,
}

/// A past key and its lists under the file's present key. Refused for a key that isn't the one named.
pub fn history_entry_seal(
    ctx: HistoryEntryContext,
    present_key: SecretBytes,
    entry: HistoryEntry,
) -> CoreResult<Vec<u8>> {
    let aad = ctx.aad()?;
    if !same_bytes(&key_id_of(&entry.key)?, &ctx.key_id) {
        return Err(input("Invalid key id."));
    }
    let mut inside = Zeroizing::new(Vec::with_capacity(KEY_BYTES + 3 * LISTED_BYTES));
    inside.extend_from_slice(&entry.key);
    for part in [&entry.list, &entry.upgrade, &entry.reserved] {
        let part = part.as_deref();
        if let Some(part) = part {
            expect_len("list", part, LISTED_BYTES)?;
            // Zeros say that there is no list: no digest may be read as that.
            if part == NONE {
                return Err(input("Invalid list."));
            }
        }
        inside.extend_from_slice(part.unwrap_or(&NONE));
    }
    seal(&present_key, &inside, &aad)
}

/// An entry opened. It proves itself: the key inside has to have the name it is served under.
pub fn history_entry_open(
    ctx: HistoryEntryContext,
    present_key: SecretBytes,
    envelope: Vec<u8>,
) -> CoreResult<HistoryEntry> {
    let aad = ctx.aad()?;
    if envelope.len() != HISTORY_ENTRY {
        return Err(CoreError::Sealed(DAMAGED.into()));
    }
    let inside = Zeroizing::new(open(&present_key, &envelope, &aad)?);
    let (key, lists) = inside.split_at(KEY_BYTES);
    if !same_bytes(&key_id_of(key)?, &ctx.key_id) {
        return Err(CoreError::Sealed(DAMAGED.into()));
    }
    let part = |digest: &[u8]| (digest != NONE).then(|| digest.to_vec());
    let (list, rest) = lists.split_at(LISTED_BYTES);
    let (upgrade, reserved) = rest.split_at(LISTED_BYTES);
    Ok(HistoryEntry {
        key: SecretBytes::new(key.to_vec()),
        list: part(list),
        upgrade: part(upgrade),
        reserved: part(reserved),
    })
}
