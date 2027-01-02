//! A file's past keys (docs/version-history-design.md 4): the name a key goes
//! by, the entry that carries a past key under the file's present one, and the
//! signed list of the versions a key had when it was closed.
//!
//! The twin of `packages/crypto/src/drive/history.ts`, where the forms are
//! written out and explained. `fixtures/history-cases.json` holds both to the
//! same bytes. Change neither twin alone.

use crate::drive::record_signature::{record_signature_read, ServedSignature, SignatureForm, WriterKind};
use crate::drive::signed_records::{bytes_parts, Asked, StoredBytes, WriterKeys};
use crate::primitives::bytes::{encode, expect_len, same_bytes, SecretBytes, KEY_BYTES};
use crate::primitives::canonical::{encode_statement, integer, uuid, MAX_STATEMENT_INTEGER};
use crate::primitives::envelope::{open, seal};
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::signature_batch::{batch_verify, RecordWriter};
use crate::primitives::signatures::{digest, sign, verify, TrustedKeys};
use crate::primitives::sizes::{HISTORY_ENTRY, RECORD_SIGNATURE_2};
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
    if matches!(version, 1 | 2) {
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
/// change's signature, and `signer_id` is whose device made it; an older signature
/// still beside it covers no origin and counts for nothing. Signatures are as they
/// are stored (`record_signature.rs`).
#[derive(Debug, Clone)]
pub struct ListedVersion {
    pub version_id: String,
    pub object_id: String,
    pub content_suite: u32,
    pub content_key_envelope: Vec<u8>,
    /// What its record says of the stored bytes. Only a line of version 2 has it.
    pub bytes: StoredBytes,
    /// None for a link's, whose signature names it, and for an account that is gone.
    pub signer_id: Option<String>,
    pub signature: Option<Vec<u8>>,
    pub rekey_signature: Option<Vec<u8>>,
}

/// A version's 32 bytes on a list; none for one that nobody signed, or nobody
/// who can be named: it is on none.
///
/// A line of version 1 has the signature's digest as it is stored, a head
/// included. It names the writer by account alone and has no words for a link, so
/// whoever signs lists in version 1 leaves such a version to somebody else's
/// device. A line of version 2 has the digest of the Ed25519 half, and names the
/// writer as the signed statement does. A version 1 signature says nothing of the
/// key version, and neither does the line then.
///
/// What is no signature at all is on a list of version 1 as it is, as it always
/// was: it verifies for nobody there.
pub fn history_listed_version(list_version: u32, version: ListedVersion) -> CoreResult<Option<Vec<u8>>> {
    let list_version = known(list_version)?;
    let Some(stored) = version.rekey_signature.or(version.signature) else {
        return Ok(None);
    };
    let account = |signer_id: String| -> CoreResult<Vec<Value>> {
        Ok(vec![json!("account"), json!(uuid(&signer_id, "user id")?)])
    };
    let signed = match record_signature_read(stored.clone()) {
        Err(_) if list_version == 1 => ServedSignature::V1 { signature: stored.clone() },
        read => read?,
    };
    let (mut writer, key_version, ed25519) = match (signed, version.signer_id) {
        (ServedSignature::Newer, _) => return Err(input("Invalid signature.")),
        (ServedSignature::V2 { signed }, signer_id) => {
            let writer = match (signed.link_id, signer_id) {
                (Some(_), _) if list_version == 1 => return Err(input("Invalid writer.")),
                (Some(link_id), _) => vec![json!("link"), json!(uuid(&link_id, "link id")?)],
                (None, Some(signer_id)) => account(signer_id)?,
                (None, None) => return Ok(None),
            };
            (writer, Some(signed.version), signed.signature)
        }
        (ServedSignature::V1 { .. }, None) => return Ok(None),
        (ServedSignature::V1 { signature }, Some(signer_id)) => (account(signer_id)?, None, signature),
    };
    let mut parts = vec![
        json!("hushos/drive/listed"),
        json!(list_version),
        json!(uuid(&version.version_id, "version id")?),
        json!(uuid(&version.object_id, "object id")?),
        json!(integer(version.content_suite.into(), "content suite")?),
        json!(digest(&version.content_key_envelope)),
    ];
    if list_version == 1 {
        parts.extend([json!(writer), json!(digest(&stored))]);
    } else {
        writer.extend(key_version.map(|version| json!(version)));
        let bytes = bytes_parts(version.content_suite, &version.bytes)?;
        parts.extend([json!(writer), bytes, json!(digest(&ed25519))]);
    }
    Ok(Some(Sha256::digest(encode_statement(&parts)?).to_vec()))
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
    /// Everything there was before the upgrade, which no list of these versions may say.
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

/// The Ed25519 signature over a list, and the digest of what it signs: the
/// entry's second part. In version 2 `statement` goes into the signer's batch as
/// well (`batch_sign`), and the row takes the signature with its head
/// (`record_signature_pack`, as `Written`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedHistoryList {
    pub signature: Vec<u8>,
    pub statement_digest: Vec<u8>,
    pub statement: Vec<u8>,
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
        statement,
    })
}

/// Which version of a list a stored signature is over, and its Ed25519 half.
/// None for a head that isn't of the account and key version the row names, and
/// for a form no list is signed in: neither is a list's signature.
pub fn history_list_signature(
    stored: Vec<u8>,
    signer_key_version: u64,
) -> CoreResult<Option<(u32, Vec<u8>)>> {
    Ok(match record_signature_read(stored)? {
        ServedSignature::V1 { signature } => Some((1, signature)),
        ServedSignature::V2 { signed }
            if signed.form == SignatureForm::Written
                && signed.writer == WriterKind::Account
                && u64::from(signed.version) == signer_key_version =>
        {
            Some((2, signed.signature))
        }
        ServedSignature::V2 { .. } | ServedSignature::Newer => None,
    })
}

/// The digest of a served version 1 list's statement when its signature holds under
/// `signing_public_key`, else none. Whether that person may sign it, and
/// whether the entry names this very list, is for whoever asks.
pub fn history_checked_list(
    list: HistoryList,
    listed: Vec<u8>,
    signature: Vec<u8>,
    signing_public_key: Vec<u8>,
) -> Option<Vec<u8>> {
    // Version 2 needs both halves: Ed25519 alone is no signature there.
    if list.version != 1 {
        return None;
    }
    let statement = statement(&list, versions_on(&listed).ok()?, &Sha256::digest(&listed)).ok()?;
    verify(&signing_public_key, &statement, &signature).then(|| Sha256::digest(&statement).to_vec())
}

/// The same for a list of version 2, by the one pair of its signer's keys that the
/// statement names; `No` where `keys` are another's, or of another version.
/// [`Asked::Proof`] with none: the server gave no lattice half, which is
/// `Unchecked`. [`Asked::Not`] goes by the Ed25519 half alone, as a row that is
/// only listed does.
pub fn history_checked_list_v2(
    list: &HistoryList,
    listed: &[u8],
    signature: &[u8],
    asked: Asked,
    keys: &WriterKeys,
) -> ListHeld {
    let by = RecordWriter::Account { user_id: list.signer_id.clone(), key_version: list.signer_key_version };
    if list.version != 2 || !by.same(&keys.writer) {
        return ListHeld::No;
    }
    let message = versions_on(listed).and_then(|count| statement(list, count, &Sha256::digest(listed)));
    let message = match message {
        Ok(message) if verify(&keys.signing_public_key, &message, signature) => message,
        _ => return ListHeld::No,
    };
    match asked {
        Asked::Proof(None) => return ListHeld::Unchecked,
        Asked::Proof(Some(proof)) if !batch_verify(&by, &keys.ml_dsa_public_key, &message, proof) => {
            return ListHeld::No
        }
        Asked::Proof(Some(_)) | Asked::Not => {}
    }
    ListHeld::By(Sha256::digest(&message).to_vec())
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

impl ListSigner {
    /*
     * Somebody who may, by the keys known of them, but for those that never signed version 1: only a list of that
     * version is held to these (list_by).
     */
    pub(crate) fn of(known: &TrustedKeys, links_loaded: bool) -> ListSigner {
        let (current, retired) = known.in_version_one();
        ListSigner::Known { keys: current.into_iter().chain(retired).cloned().collect(), links_loaded }
    }
}

/// What a list says, by whoever may sign it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ListHeld {
    /// It holds: the digest of its statement, which an entry names.
    By(Vec<u8>),
    Unchecked,
    No,
}

/*
 * history_checked_list by whoever may sign it. A signature of version 2 is `Unchecked`: `signer` has no pairs to check it
 * with, and nothing may be said against the list for that.
 */
pub(crate) fn list_by(list: &HistoryList, listed: &[u8], signature: &[u8], signer: &ListSigner) -> ListHeld {
    let (keys, links_loaded) = match signer {
        ListSigner::Nobody => return ListHeld::No,
        ListSigner::Unchecked => return ListHeld::Unchecked,
        ListSigner::Known { keys, links_loaded } => (keys, *links_loaded),
    };
    if signature.len() == RECORD_SIGNATURE_2 {
        return ListHeld::Unchecked;
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    /// A reader that knows no pairs of keys yet can't tell, and says so instead of calling the list wrong.
    #[test]
    fn a_list_of_version_2_is_never_called_wrong_for_want_of_a_pair() {
        let id = "3a9e88e4-a097-4a2f-849a-29e83c1bb1f5".to_string();
        let list = HistoryList {
            version: 1,
            workspace_id: id.clone(),
            node_id: id.clone(),
            closes: HistoryCloses::Key { key_id: vec![5; KEY_ID_BYTES] },
            signer_id: id,
            signer_key_version: 2,
        };
        let signer = ListSigner::Known { keys: vec![vec![7; 32]], links_loaded: true };
        let by = |signature: usize| list_by(&list, &[3; LISTED_BYTES], &vec![2; signature], &signer);
        assert_eq!([by(RECORD_SIGNATURE_2), by(64)], [ListHeld::Unchecked, ListHeld::No]);
    }
}
