//! A file sealed in content suite 4 to be uploaded (`docs/identity-v3-design.md`, section 5): its parts, the hash of
//! each, and the root over them that its version is signed with. `content_v4.rs` says how each piece is sealed.
//!
//! **No two contents are ever sealed under one key and nonce.** An [`UploadSealer`] makes its own, nobody hands it any,
//! and it works in one of two ways:
//!
//! - *once*: each part is sealed a single time, whichever way and whatever comes of it. What the network needs again is
//!   sent again from the sealed bytes. A part that was lost can't be made again: the file begins anew. After the app ended
//!   such an upload can be sent and signed, and seals nothing more.
//! - *recorded* ([`UploadFile::part_hashes`]): the hash of every part of the file is known before the first is sealed, and
//!   a part is held to its own before anything is sealed of it. So it may be sealed again, also after the app ended.
//!
//! What an app saves to go on after it ended: [`UploadSealer::keep`], once, before the upload is begun, and
//! [`UploadSealer::keep_hashes`], a few parts at a time, before the server is asked for their addresses. Neither ever
//! changes. [`UploadSealer::resume`] goes on from both. A new sealer has another key, and is another upload.
//!
//! And no file is sent that never opens: every part is opened again and compared before it has a hash, and the hash is
//! made of the very bytes that are sent. For a part that went to a file these are the file's, read back ([`PartCheck`]).

use crate::drive::backup_waiting::{WaitingKey, WaitingPlace};
use crate::drive::chunk_opening::{key_stream, ChunkTag};
use crate::drive::chunk_sealing::Sealing;
use crate::drive::content_root::{content_root, hash, StoredObject, CHUNK_HASH_BYTES};
use crate::drive::content_v4::{
    signed_chunk_context, signed_content_layout, signed_thumbnail_decrypt, signed_thumbnail_encrypt,
    signed_version_open, signed_version_seal, SignedVersionRecord, SIGNED_CONTENT_SUITE,
};
use crate::drive::drive::{
    chunk_length, chunk_nonce, chunk_plaintext_len, Content, ContentLayout, VersionContext, CHUNK_BYTES,
    CONTENT_NONCE_BYTES, CONTENT_SUITE,
};
use crate::drive::photo::{photo_seal, PhotoContext, PhotoDetails, PhotoOwner};
use crate::drive::signed_records::{record_sign, record_statement, RecordForm, SignedRecord, StoredBytes};
use crate::drive::upload_steps::{AddressedPart, PartHeader};
use crate::primitives::bytes::{decode, encode, random, KEY_BYTES, TAG_BYTES};
use crate::primitives::error::{input, upgrade_first, CoreError, CoreResult};
use crate::primitives::signature_batch::RecordWriter;
use crate::primitives::signatures::VersionStatement;
use base64::prelude::{Engine as _, BASE64_STANDARD};
use chacha20::cipher::StreamCipher as _;
use chacha20::XChaCha20;
use md5::Md5;
use serde::{Deserialize, Serialize};
use sha2_chunks::{Digest as _, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex, MutexGuard};
use zeroize::Zeroizing;

/* As many parts as a file store takes for one object (packages/drive's MAX_PARTS). */
const MOST_PARTS: u64 = 10_000;
/// The most parts whose hashes are kept in one piece ([`UploadSealer::keep_hashes`]).
pub const KEPT_HASHES: usize = 64;
/* A part's index, its SHA-256 and its MD5. */
const KEPT_BYTES: usize = 8 + CHUNK_HASH_BYTES + 16;
/* How much is opened at once to be compared. */
const PIECE: usize = 64 << 10;

type Hash = [u8; CHUNK_HASH_BYTES];

fn source_changed() -> CoreError {
    CoreError::Changed("This file changed while it was uploading. Upload it again.".into())
}
/* What was sealed doesn't open to what it was sealed from: the device's fault, and it may work the next time. */
fn not_whole() -> CoreError {
    CoreError::Sealed("This didn’t go through. Try again.".into())
}

/// The content suite an account's next upload is in. `identity_version` is the one its keys are in now, `takes` what the
/// server says it takes (`contentSuites`), `None` while that isn't known.
///
/// An account with version 3 keys writes suite 4 and nothing else: where that isn't offered it doesn't upload, and
/// **never falls back to suite 3**. Version 1 signs nothing before it is upgraded.
///
/// ```
/// use hushos_core::{upload_suite, CoreError};
/// assert_eq!(upload_suite(2, Some(vec![3, 4]))?, 3);
/// assert_eq!(upload_suite(2, None)?, 3);
/// assert_eq!(upload_suite(3, Some(vec![3, 4]))?, 4);
/// assert!(upload_suite(3, Some(vec![3])).is_err() && upload_suite(3, None).is_err());
/// // Older keys at a server that takes signed files alone, and keys this app doesn't know.
/// assert!(matches!(upload_suite(2, Some(vec![4])), Err(CoreError::UpgradeFirst(_))));
/// assert!(matches!(upload_suite(1, None), Err(CoreError::UpgradeFirst(_))));
/// assert!(matches!(upload_suite(4, Some(vec![3, 4])), Err(CoreError::UnknownSuite(_))));
/// # Ok::<(), CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn upload_suite(identity_version: u32, takes: Option<Vec<u32>>) -> CoreResult<u32> {
    let takes = |suite| takes.as_ref().map(|suites| suites.contains(&suite));
    match identity_version {
        2 if takes(CONTENT_SUITE) != Some(false) => Ok(CONTENT_SUITE),
        1 | 2 => Err(upgrade_first()),
        3 if takes(SIGNED_CONTENT_SUITE) == Some(true) => Ok(SIGNED_CONTENT_SUITE),
        3 => Err(input("Files can’t be uploaded right now. Try again later.")),
        _ => Err(CoreError::UnknownSuite("Update HushOS to upload.".into())),
    }
}

fn no_hash() -> CoreError {
    input("This part isn't sealed yet.")
}
/* What was kept is damaged, or another's: of another account, drive or version, or from before the account key changed. */
fn cannot_go_on() -> CoreError {
    CoreError::Sealed("This upload can’t go on. Upload the file again.".into())
}

/// A file about to be uploaded.
#[derive(Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct UploadFile {
    pub workspace_id: String,
    /// The id the stored object will have.
    pub object_id: String,
    pub plaintext_size: u64,
    /// The small picture stored behind the file, at most 64 KiB.
    pub thumbnail: Option<Vec<u8>>,
    /// Given, the upload is a *recorded* one: the SHA-256 of the file's bytes in each part, one after another, from
    /// **one** reading of the whole file. 32 bytes for each 8 MiB begun, none for an empty file.
    pub part_hashes: Option<Vec<u8>>,
}

/// What the server is told of a sealed part when it is asked for the address to send it to.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PartAsk {
    /// From 1, as a file store counts.
    pub part_number: u64,
    /// Base64url, 32 bytes.
    pub sha256: String,
    /// Base64url, 16 bytes. Sent along always: some stores check a part by this one, and the server leaves it out for the
    /// others.
    pub md5: String,
}

/* Of a part as it is sent. */
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PartHashes {
    sha256: Hash,
    md5: [u8; 16],
}

/// An upload's version as it is begun or put in: its envelope, which only the upload's sealer makes.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct UploadVersion {
    at: VersionContext,
    /* The upload's own: another of the same file has another. */
    content_nonce: Vec<u8>,
    envelope: Vec<u8>,
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl UploadVersion {
    /// Each one is other bytes, and the server compares a begin that is sent again: save this one, and send the same.
    pub fn envelope(&self) -> Vec<u8> {
        self.envelope.clone()
    }
}

/// What an upload's version is signed as: its envelope and the root over the very parts its sealer sealed. Nothing else
/// makes one, so no root that a server answers is ever signed.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct UploadRecord {
    record: SignedRecord,
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl UploadRecord {
    /// What the ML-DSA half is over, for [`crate::batch_sign`].
    pub fn statement(&self, form: RecordForm, writer: RecordWriter) -> CoreResult<Vec<u8>> {
        record_statement(self.record.clone(), form, writer)
    }

    /// The Ed25519 half.
    pub fn sign(&self, signing_seed: Vec<u8>, form: RecordForm, writer: RecordWriter) -> CoreResult<Vec<u8>> {
        record_sign(signing_seed, self.record.clone(), form, writer)
    }
}

/// One upload in content suite 4. Parts may be sealed in any order.
///
/// ```
/// use hushos_core::*;
/// let at = VersionContext {
///     workspace_id: "11111111-1111-4111-8111-111111111111".into(), node_id: "22222222-2222-4222-8222-222222222222".into(),
///     version_id: "33333333-3333-4333-8333-333333333333".into(), object_id: "44444444-4444-4444-8444-444444444444".into(),
/// };
/// let file = UploadFile {
///     workspace_id: at.workspace_id.clone(), object_id: at.object_id.clone(), plaintext_size: 5,
///     thumbnail: Some(b"picture".to_vec()), part_hashes: None,
/// };
/// let upload = UploadSealer::new(file.clone())?;
/// let version = upload.version(at, random_bytes(32)?)?;
/// assert!(upload.record_to_publish(&version).is_err(), "not a part of it is sealed");
/// let sealed = upload.part(0, b"hello".to_vec())?;
/// assert_eq!(sealed.len() as u64, upload.layout().ciphertext_size, "with the thumbnail behind it");
/// assert_eq!(upload.asks(vec![0])?[0].part_number, 1);
/// // Sent again it is these bytes, never sealed again.
/// assert!(upload.part(0, b"hello".to_vec()).is_err());
///
/// // Now, and no sooner, whatever could still stop it has been asked.
/// let record = upload.record_to_publish(&version)?;
/// let me = RecordWriter::Account { user_id: "00000001-abcd-4abc-8abc-abcdefabcdef".into(), key_version: 1 };
/// assert_eq!(record.sign(random_bytes(32)?, RecordForm::Written, me)?.len(), 64);
///
/// // With the hashes of the file's parts, the same part may be sealed again, and no other.
/// let upload = UploadSealer::new(UploadFile { part_hashes: Some(chunk_hash(b"hello".to_vec())), ..file })?;
/// assert_eq!(upload.part(0, b"hello".to_vec())?, upload.part(0, b"hello".to_vec())?);
/// assert!(matches!(upload.part(0, b"jello".to_vec()), Err(CoreError::Changed(_))));
/// # Ok::<(), CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct UploadSealer {
    content: Content,
    layout: ContentLayout,
    /* As it is stored, tag and all. Sealed once, for its hash is in the version's envelope. */
    thumbnail: Vec<u8>,
    seals: Seals,
    /* The pieces of kept hashes this upload was resumed with. */
    kept: u32,
    parts: Mutex<Parts>,
}

/* When a part may be sealed. */
enum Seals {
    Once,
    /* From the bytes with these hashes, however often. */
    Recorded(Vec<u8>),
    /* One that seals once, after the app ended: nobody knows any more which parts were begun. */
    Never,
}

impl Seals {
    fn recorded(&self) -> Option<&Vec<u8>> {
        match self {
            Seals::Recorded(hashes) => Some(hashes),
            Seals::Once | Seals::Never => None,
        }
    }
}

/* What `keep` seals behind the file's key. The thumbnail as it is stored, so that it too is never sealed again. */
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Kept {
    object_id: String,
    nonce: String,
    size: u64,
    thumbnail_bytes: u32,
    thumbnail: String,
    /* None for an upload that seals each part once. */
    part_hashes: Option<String>,
}

#[derive(Default)]
struct Parts {
    /* Of an upload that seals once: the parts that were begun. None is ever taken out again. */
    begun: BTreeSet<u64>,
    sealed: BTreeMap<u64, PartHashes>,
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl UploadSealer {
    /// Refused for a file of more than 10,000 parts, which no file store takes.
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(file: UploadFile) -> CoreResult<Arc<UploadSealer>> {
        Self::under(random(KEY_BYTES), random(CONTENT_NONCE_BYTES), file)
    }

    /// What to save of an upload so that it can go on after the app ended ([`UploadSealer::resume`]): sealed for this
    /// account, and for this version alone. It never changes, so once is enough, and before the upload is begun. Beside it
    /// the app saves the envelope it begins with ([`UploadVersion::envelope`]).
    pub fn keep(&self, account_key: Vec<u8>, at: WaitingPlace) -> CoreResult<Vec<u8>> {
        let account_key = Zeroizing::new(account_key);
        let key = WaitingKey::upload(&account_key, &at)?;
        self.its_drive(&key)?;
        let Content { object_id, nonce, plaintext_size, thumbnail_bytes, .. } = &self.content;
        let kept = serde_json::to_vec(&Kept {
            object_id: object_id.clone(),
            nonce: encode(nonce),
            size: *plaintext_size,
            thumbnail_bytes: *thumbnail_bytes,
            thumbnail: encode(&self.thumbnail),
            part_hashes: self.seals.recorded().map(|hashes| encode(hashes)),
        })
        .map_err(|_| input("This upload can't be kept."))?;
        let mut plaintext = Zeroizing::new(Vec::with_capacity(KEY_BYTES + kept.len()));
        plaintext.extend_from_slice(&self.content.key);
        plaintext.extend_from_slice(&kept);
        key.seal(&plaintext)
    }

    /// The hashes of these parts to be saved, at most [`KEPT_HASHES`]: sealed as the `number`th piece of this upload's,
    /// counted from 0 and from [`UploadSealer::kept_pieces`] after a resume. **Saved before the server is asked for the
    /// addresses of these parts**: it holds a part to the first hash it was told, and one that was sealed once can't be
    /// hashed again when its sealed bytes are gone. Refused for a part that has no hash yet.
    pub fn keep_hashes(
        &self,
        account_key: Vec<u8>,
        at: WaitingPlace,
        number: u32,
        indexes: Vec<u64>,
    ) -> CoreResult<Vec<u8>> {
        let account_key = Zeroizing::new(account_key);
        let key = WaitingKey::upload_hashes(&account_key, &at, &self.content.nonce, number)?;
        self.its_drive(&key)?;
        if indexes.is_empty() || indexes.len() > KEPT_HASHES {
            return Err(input("Too many parts at once."));
        }
        let parts = self.lock();
        let mut plaintext = Vec::with_capacity(indexes.len() * KEPT_BYTES);
        for index in indexes {
            let PartHashes { sha256, md5 } = parts.sealed.get(&index).ok_or_else(no_hash)?;
            plaintext.extend_from_slice(&index.to_be_bytes());
            plaintext.extend_from_slice(sha256);
            plaintext.extend_from_slice(md5);
        }
        key.seal(&plaintext)
    }

    /// The upload that [`UploadSealer::keep`] was asked of, with the hashes from `pieces`, all that
    /// [`UploadSealer::keep_hashes`] gave, in their order. A *recorded* one seals the parts it has no hash of again, to the
    /// same bytes, and refuses others. One that seals each part once **seals nothing more**: where
    /// [`UploadSealer::unhashed`] names a part, the file begins anew.
    ///
    /// The pieces are read up to the first that isn't the next of this upload: one that was lost at the end, or never
    /// written whole, costs the parts in it. [`UploadSealer::kept_pieces`] says how many held; the app throws the others
    /// away before it saves another.
    ///
    /// [`CoreError::Sealed`] where `kept` isn't this version's, is damaged, or is from before the account key changed: the
    /// file begins anew.
    ///
    /// ```
    /// use hushos_core::*;
    /// let drive = "11111111-1111-4111-8111-111111111111".to_string();
    /// let at = WaitingPlace {
    ///     user_id: "00000001-abcd-4abc-8abc-abcdefabcdef".into(), workspace_id: drive.clone(),
    ///     version_id: "33333333-3333-4333-8333-333333333333".into(),
    /// };
    /// let account_key = random_bytes(32)?;
    /// let upload = UploadSealer::new(UploadFile {
    ///     workspace_id: drive, object_id: "44444444-4444-4444-8444-444444444444".into(), plaintext_size: 5,
    ///     thumbnail: None, part_hashes: Some(chunk_hash(b"hello".to_vec())),
    /// })?;
    /// let kept = upload.keep(account_key.clone(), at.clone())?;
    /// let sent = upload.part(0, b"hello".to_vec())?;
    /// let hashes = upload.keep_hashes(account_key.clone(), at.clone(), 0, vec![0])?;
    /// let asked = upload.asks(vec![0])?;
    ///
    /// // The app ended, and is opened again.
    /// let upload = UploadSealer::resume(account_key.clone(), at.clone(), kept.clone(), vec![hashes])?;
    /// assert_eq!((upload.unhashed(), upload.kept_pieces()), (vec![], 1));
    /// assert_eq!(upload.asks(vec![0])?, asked);
    ///
    /// // Without the hashes: sealed again, it is the same.
    /// let upload = UploadSealer::resume(account_key, at, kept, vec![])?;
    /// assert_eq!(upload.unhashed(), vec![0]);
    /// assert_eq!(upload.part(0, b"hello".to_vec())?, sent);
    /// assert!(matches!(upload.part(0, b"jello".to_vec()), Err(CoreError::Changed(_))));
    /// # Ok::<(), CoreError>(())
    /// ```
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn resume(
        account_key: Vec<u8>,
        at: WaitingPlace,
        kept: Vec<u8>,
        pieces: Vec<Vec<u8>>,
    ) -> CoreResult<Arc<UploadSealer>> {
        let account_key = Zeroizing::new(account_key);
        let place = WaitingKey::upload(&account_key, &at)?;
        let plaintext = place.open(&kept).ok_or_else(cannot_go_on)?;
        let mut upload = Self::opened(place.workspace, &plaintext).map_err(|_| cannot_go_on())?;
        let mut parts = Parts::default();
        for (number, piece) in (0..).zip(pieces) {
            let key = WaitingKey::upload_hashes(&account_key, &at, &upload.content.nonce, number)?;
            let Some(hashes) = key.open(&piece).and_then(|piece| upload.kept_hashes(&piece)) else {
                break;
            };
            parts.sealed.extend(hashes);
            upload.kept += 1;
        }
        upload.parts = Mutex::new(parts);
        Ok(Arc::new(upload))
    }

    /// How many pieces of [`UploadSealer::keep_hashes`] this upload was resumed with, and so the number of the next.
    pub fn kept_pieces(&self) -> u32 {
        self.kept
    }

    /// The parts that have no hash yet, in order.
    pub fn unhashed(&self) -> Vec<u64> {
        let parts = self.lock();
        (0..self.layout.chunk_count).filter(|index| !parts.sealed.contains_key(index)).collect()
    }

    /// Whether this upload can still seal the parts it has no hash of. Not after the app ended, for one that seals each
    /// part once.
    pub fn seals(&self) -> bool {
        !matches!(self.seals, Seals::Never)
    }

    pub fn layout(&self) -> ContentLayout {
        self.layout.clone()
    }

    /// What the upload is begun with, beside its layout and [`UploadVersion::envelope`].
    pub fn content_nonce(&self) -> Vec<u8> {
        self.content.nonce.clone()
    }

    pub fn thumbnail_bytes(&self) -> u32 {
        self.content.thumbnail_bytes
    }

    /// The `photo` value for the file's record ([`crate::photo_seal`]), under this file's key.
    pub fn photo_value(&self, details: PhotoDetails, owner: Option<PhotoOwner>) -> CoreResult<String> {
        let Content { workspace_id, object_id, key, .. } = self.content.clone();
        photo_seal(details, key.to_vec(), PhotoContext { workspace_id, object_id }, owner)
    }

    /// The version under its file's key: what the upload begins with, and another when the file got a new key meanwhile.
    pub fn version(&self, at: VersionContext, node_key: Vec<u8>) -> CoreResult<Arc<UploadVersion>> {
        let node_key = Zeroizing::new(node_key);
        let envelope = signed_version_seal(at.clone(), node_key.to_vec(), self.version_record(&at)?)?;
        // One that doesn't open to this key would lose the file, however well its parts are sealed.
        self.begun_version(at, node_key.to_vec(), envelope).map_err(|_| not_whole())
    }

    /// The version this upload was begun with, from the envelope the app saved: the server holds the signature to that
    /// very one. [`CoreError::Sealed`] for one that doesn't open to this file's key.
    pub fn begun_version(
        &self,
        at: VersionContext,
        node_key: Vec<u8>,
        envelope: Vec<u8>,
    ) -> CoreResult<Arc<UploadVersion>> {
        if signed_version_open(at.clone(), node_key, envelope.clone())? != self.version_record(&at)? {
            return Err(cannot_go_on());
        }
        Ok(Arc::new(UploadVersion { at, content_nonce: self.content_nonce(), envelope }))
    }

    /// Part `index` whole, as it is sent, from the file's bytes in it ([`crate::chunk_length`] of them; none where it is
    /// padding alone).
    ///
    /// [`CoreError::Changed`] where the file isn't the one this upload is of any more, and [`CoreError::Input`] for a
    /// part that was begun before and can't be sealed again: either way the file begins anew, with a new sealer.
    pub fn part(&self, index: u64, plaintext: Vec<u8>) -> CoreResult<Vec<u8>> {
        let plaintext = Zeroizing::new(plaintext);
        self.context(index)?;
        if plaintext.len() as u64 != chunk_length(self.content.plaintext_size, index) {
            return Err(source_changed());
        }
        self.may_seal(index, &plaintext)?;
        let mut sealing = self.sealing(index)?;
        let behind = self.behind(index);
        let length =
            chunk_plaintext_len(self.layout.content_length, index) as usize + TAG_BYTES + behind.len();
        let mut sealed = Vec::with_capacity(length);
        sealed.extend_from_slice(&plaintext);
        if !sealing.seal(&mut sealed) {
            return Err(source_changed());
        }
        while let Some(more) = sealing.rest().filter(|more| !more.is_empty()) {
            sealed.extend_from_slice(&more);
        }
        sealed.extend_from_slice(behind);

        let mut reopening = self.reopening(index)?;
        let mut at = 0;
        let mut same = true;
        for piece in sealed.chunks(PIECE) {
            reopening.take(piece, |opened| {
                same &= plaintext.get(at..at + opened.len()) == Some(opened);
                at += opened.len();
            });
        }
        let hashes =
            reopening.finish(behind).filter(|_| same && at == plaintext.len()).ok_or_else(not_whole)?;
        self.note(index, hashes)?;
        Ok(sealed)
    }

    /// The same in pieces, for a process that can't hold a part: written to a file, read back, and only then known. The
    /// part counts as begun from here on, also where nobody ends it. Refused for a recorded upload: whether the pieces are
    /// the file's would be known only after they were given out.
    pub fn part_writer(self: Arc<Self>, index: u64) -> CoreResult<Arc<PartWriter>> {
        self.context(index)?;
        if self.seals.recorded().is_some() {
            return Err(input("The parts of this upload are sealed whole."));
        }
        self.may_seal(index, &[])?;
        let writing = Writing {
            sealing: self.sealing(index)?,
            thumbnail: false,
            over: false,
            read: Sha256::new(),
            written: Sha256::new(),
            length: 0,
        };
        Ok(Arc::new(PartWriter { upload: self, index, state: Mutex::new(writing) }))
    }

    /// What the server is asked for the addresses of these parts with. Refused for one that has no hash yet.
    pub fn asks(&self, indexes: Vec<u64>) -> CoreResult<Vec<PartAsk>> {
        let parts = self.lock();
        let ask = |index: u64| {
            let PartHashes { sha256, md5 } = parts.sealed.get(&index)?;
            Some(PartAsk { part_number: index + 1, sha256: encode(sha256), md5: encode(md5) })
        };
        indexes.into_iter().map(ask).collect::<Option<_>>().ok_or_else(no_hash)
    }

    /// The version with the root over all of its parts, to be signed. Refused until every part has its hash.
    ///
    /// **The last call of an upload: once this is signed and the last part is sent, the file can be published, whether or
    /// not the app asks for it.** So everything that can still say no comes before it: that the source is still the file
    /// it was and has ended, that its folder may be written to, that nobody pressed Cancel, and the note on the device that
    /// this file may be there from now on.
    pub fn record_to_publish(&self, version: &UploadVersion) -> CoreResult<Arc<UploadRecord>> {
        let UploadVersion { at, content_nonce, envelope } = version.clone();
        if content_nonce != self.content.nonce {
            return Err(input("This upload is another file's."));
        }
        let root = self.root().ok_or_else(|| input("Parts of this file aren't sealed yet."))?;
        let statement = VersionStatement {
            workspace_id: at.workspace_id,
            node_id: at.node_id,
            version_id: at.version_id,
            object_id: at.object_id,
            content_suite: SIGNED_CONTENT_SUITE,
        };
        let record = SignedRecord::Version { statement, envelope, bytes: StoredBytes::Root { root } };
        Ok(Arc::new(UploadRecord { record }))
    }
}

impl UploadSealer {
    /* Beside `new` only for the fuzz target, which holds the bytes to the web's (`fuzzing::upload_sealer`). */
    pub(crate) fn under(key: Vec<u8>, nonce: Vec<u8>, file: UploadFile) -> CoreResult<Arc<UploadSealer>> {
        let UploadFile { workspace_id, object_id, plaintext_size, thumbnail, part_hashes } = file;
        let thumbnail = thumbnail.map(Zeroizing::new).filter(|bytes| !bytes.is_empty());
        let thumbnail_bytes = thumbnail.as_ref().map_or(0, |bytes| bytes.len());
        let thumbnail_bytes = u32::try_from(thumbnail_bytes).map_err(|_| input("Invalid thumbnail size."))?;
        let mut content = Content {
            workspace_id,
            object_id,
            suite: SIGNED_CONTENT_SUITE,
            key: key.into(),
            nonce,
            plaintext_size,
            thumbnail_bytes,
            thumbnail_hash: None,
            hashes: None,
        };
        let layout = Self::layout_of(&content, part_hashes.as_deref())?;
        let mut stored = vec![];
        if let Some(thumbnail) = thumbnail {
            stored = signed_thumbnail_encrypt(content.clone(), thumbnail.to_vec())?.sealed;
            Self::hold_thumbnail(&mut content, &stored, Some(&thumbnail))?;
        }
        let (seals, parts) = (part_hashes.map_or(Seals::Once, Seals::Recorded), Mutex::default());
        Ok(Arc::new(UploadSealer { content, layout, thumbnail: stored, seals, kept: 0, parts }))
    }

    /* The thumbnail as it is stored gets its hash once it opened, to `plain` where that is still known. */
    fn hold_thumbnail(content: &mut Content, stored: &[u8], plain: Option<&[u8]>) -> CoreResult<()> {
        let length = match content.thumbnail_bytes as usize {
            0 => 0,
            bytes => bytes + TAG_BYTES,
        };
        if stored.len() != length {
            return Err(not_whole());
        }
        if stored.is_empty() {
            return Ok(());
        }
        let hash = hash(stored).to_vec();
        let opened = signed_thumbnail_decrypt(content.clone(), hash.clone(), stored.to_vec())
            .map(Zeroizing::new)
            .map_err(|_| not_whole())?;
        if plain.is_some_and(|plain| *plain != opened[..]) {
            return Err(not_whole());
        }
        content.thumbnail_hash = Some(hash);
        Ok(())
    }

    /* Of a file that can be uploaded, with as many hashes as it has parts if it has any: asked before anything is sealed. */
    fn layout_of(content: &Content, part_hashes: Option<&[u8]>) -> CoreResult<ContentLayout> {
        let layout = signed_content_layout(content.plaintext_size, content.thumbnail_bytes)?;
        if layout.chunk_count > MOST_PARTS {
            return Err(input("This file is too large."));
        }
        let own = content.plaintext_size.div_ceil(CHUNK_BYTES) as usize;
        if part_hashes.is_some_and(|hashes| hashes.len() != own * CHUNK_HASH_BYTES) {
            return Err(input("These are not the hashes of this file."));
        }
        signed_chunk_context(content, 0, layout.chunk_count)?;
        Ok(layout)
    }

    /* A piece of kept hashes, or none where it isn't one of this file's. */
    fn kept_hashes(&self, piece: &[u8]) -> Option<Vec<(u64, PartHashes)>> {
        let (parts, rest) = piece.as_chunks::<KEPT_BYTES>();
        let read = |part: &[u8; KEPT_BYTES]| {
            let (index, hashes) = part.split_first_chunk::<8>()?;
            let (sha256, md5) = hashes.split_first_chunk::<CHUNK_HASH_BYTES>()?;
            let index = u64::from_be_bytes(*index);
            let hashes = PartHashes { sha256: *sha256, md5: md5.try_into().ok()? };
            (index < self.layout.chunk_count).then_some((index, hashes))
        };
        parts.iter().map(read).collect::<Option<_>>().filter(|_| rest.is_empty())
    }

    fn its_drive(&self, key: &WaitingKey) -> CoreResult<()> {
        if self.content.workspace_id.eq_ignore_ascii_case(&key.workspace) {
            return Ok(());
        }
        Err(input("This upload is another file's."))
    }

    fn opened(workspace_id: String, plaintext: &[u8]) -> CoreResult<UploadSealer> {
        let (key, kept) = plaintext.split_at_checked(KEY_BYTES).ok_or_else(cannot_go_on)?;
        let kept: Kept = serde_json::from_slice(kept).map_err(|_| cannot_go_on())?;
        let nonce = decode("nonce", &kept.nonce, Some(CONTENT_NONCE_BYTES))?;
        let thumbnail = decode("thumbnail", &kept.thumbnail, None)?;
        let part_hashes = kept.part_hashes.map(|hashes| decode("part hashes", &hashes, None)).transpose()?;
        let mut content = Content {
            workspace_id,
            object_id: kept.object_id,
            suite: SIGNED_CONTENT_SUITE,
            key: key.to_vec().into(),
            nonce,
            plaintext_size: kept.size,
            thumbnail_bytes: kept.thumbnail_bytes,
            thumbnail_hash: None,
            hashes: None,
        };
        let layout = Self::layout_of(&content, part_hashes.as_deref())?;
        Self::hold_thumbnail(&mut content, &thumbnail, None)?;
        let (seals, parts) = (part_hashes.map_or(Seals::Never, Seals::Recorded), Mutex::default());
        Ok(UploadSealer { content, layout, thumbnail, seals, kept: 0, parts })
    }

    fn version_record(&self, at: &VersionContext) -> CoreResult<SignedVersionRecord> {
        let Content { workspace_id, object_id, key, plaintext_size, thumbnail_bytes, thumbnail_hash, .. } =
            self.content.clone();
        let its = |id: &str, own: &str| id.eq_ignore_ascii_case(own);
        if !its(&at.workspace_id, &workspace_id) || !its(&at.object_id, &object_id) {
            return Err(input("This upload is another file's."));
        }
        Ok(SignedVersionRecord { key, plaintext_size, thumbnail_bytes, thumbnail_hash })
    }

    pub(crate) fn hash_of(&self, index: u64) -> Option<[u8; CHUNK_HASH_BYTES]> {
        self.lock().sealed.get(&index).map(|part| part.sha256)
    }

    /* The root over what this sealer sealed, once that is every part. */
    pub(crate) fn root(&self) -> Option<String> {
        let parts = self.lock();
        // Keyed by index, and none past the end is ever noted: as many as there are parts are all of them, in order.
        if parts.sealed.len() as u64 != self.layout.chunk_count {
            return None;
        }
        let object = StoredObject {
            object_id: self.content.object_id.clone(),
            content_nonce: self.content.nonce.clone(),
            object_bytes: self.layout.ciphertext_size,
        };
        content_root(object, parts.sealed.values().flat_map(|part| part.sha256).collect()).ok()
    }

    /// An address the server gave is for a part of this file as it was sealed: its length and, in one of the three forms
    /// that are known, its hash. [`CoreError::UnknownSuite`] for a header that isn't one of them.
    pub(crate) fn check_address(&self, part: &AddressedPart) -> CoreResult<()> {
        let count = self.layout.chunk_count;
        let index = part.part_number.checked_sub(1).filter(|index| *index < count);
        let index = index.ok_or_else(|| input("Invalid part number."))?;
        let hashes = *self.lock().sealed.get(&index).ok_or_else(no_hash)?;
        let length = chunk_plaintext_len(self.layout.content_length, index)
            + (TAG_BYTES + self.behind(index).len()) as u64;
        if part.length != length {
            return Err(input("This address is for another part."));
        }
        for PartHeader { name, value } in &part.headers {
            let own = match name.to_ascii_lowercase().as_str() {
                "x-amz-checksum-sha256" => BASE64_STANDARD.encode(hashes.sha256),
                "x-amz-content-sha256" => hashes.sha256.iter().map(|byte| format!("{byte:02x}")).collect(),
                "content-md5" => BASE64_STANDARD.encode(hashes.md5),
                _ => return Err(CoreError::UnknownSuite("Update HushOS to upload.".into())),
            };
            if *value != own {
                return Err(input("This address is for another part."));
            }
        }
        Ok(())
    }

    fn lock(&self) -> MutexGuard<'_, Parts> {
        self.parts.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /* Asked before the first byte of a part is sealed, and answered yes once, or for the recorded bytes alone. */
    fn may_seal(&self, index: u64, plaintext: &[u8]) -> CoreResult<()> {
        let hashes = match &self.seals {
            Seals::Recorded(hashes) => hashes,
            Seals::Once if self.lock().begun.insert(index) => return Ok(()),
            Seals::Once | Seals::Never => {
                return Err(input("This part was sealed before. The file has to be uploaded anew."));
            }
        };
        match hashes.as_chunks::<CHUNK_HASH_BYTES>().0.get(index as usize) {
            Some(recorded) if *recorded != hash(plaintext) => Err(source_changed()),
            // One that is padding alone has nothing of the file, and no hash.
            _ => Ok(()),
        }
    }

    /* Everything a chunk is sealed with; past the end of the file there is none. */
    fn context(&self, index: u64) -> CoreResult<Vec<u8>> {
        if index >= self.layout.chunk_count {
            return Err(input("chunk index is past the end"));
        }
        signed_chunk_context(&self.content, index, self.layout.chunk_count)
    }

    fn sealing(&self, index: u64) -> CoreResult<Sealing> {
        Sealing::new(&self.content, index, self.layout.content_length, &self.context(index)?)
    }

    fn reopening(&self, index: u64) -> CoreResult<Reopening> {
        let mut key = Zeroizing::new([0u8; KEY_BYTES]);
        key.copy_from_slice(&self.content.key);
        let (cipher, tag) = key_stream(&key, &chunk_nonce(&self.content, index)?, &self.context(index)?);
        let file = chunk_length(self.content.plaintext_size, index);
        Ok(Reopening {
            cipher,
            tag,
            file,
            padding: chunk_plaintext_len(self.layout.content_length, index) - file,
            zeros: true,
            behind: vec![],
            opened: Zeroizing::new(Vec::with_capacity(PIECE)),
            sha256: Sha256::new(),
            md5: Md5::new(),
        })
    }

    /* What a part has behind its chunk: the thumbnail, for the last one. */
    fn behind(&self, index: u64) -> &[u8] {
        if index + 1 == self.layout.chunk_count {
            &self.thumbnail
        } else {
            &[]
        }
    }

    /* A recorded part that is sealed again comes out the same, or something here is broken. */
    fn note(&self, index: u64, new: PartHashes) -> CoreResult<()> {
        if *self.lock().sealed.entry(index).or_insert(new) == new {
            return Ok(());
        }
        Err(not_whole())
    }

    /* Whether a part that has a hash can be sealed a second time, to the same bytes. */
    pub(crate) fn seals_again(&self) -> bool {
        self.seals.recorded().is_some()
    }
}

/* A sealed part read through as it will be sent: opened to be compared, and hashed. */
struct Reopening {
    cipher: XChaCha20,
    tag: ChunkTag,
    /* What is still to come of the file's bytes and of the padding behind them, which has to be zeros. */
    file: u64,
    padding: u64,
    zeros: bool,
    /* The tag and the thumbnail. */
    behind: Vec<u8>,
    opened: Zeroizing<Vec<u8>>,
    sha256: Sha256,
    md5: Md5,
}

impl Reopening {
    /* `seen` gets the file's bytes in `sealed`, a few at a time. */
    fn take(&mut self, sealed: &[u8], mut seen: impl FnMut(&[u8])) {
        self.sha256.update(sealed);
        self.md5.update(sealed);
        let (chunk, behind) = sealed.split_at((self.file + self.padding).min(sealed.len() as u64) as usize);
        self.tag.update(chunk);
        for piece in chunk.chunks(PIECE) {
            self.opened.clear();
            self.opened.extend_from_slice(piece);
            self.cipher.apply_keystream(&mut self.opened);
            let (file, padding) = self.opened.split_at(self.file.min(piece.len() as u64) as usize);
            self.file -= file.len() as u64;
            self.padding -= padding.len() as u64;
            self.zeros &= padding.iter().all(|byte| *byte == 0);
            if !file.is_empty() {
                seen(file);
            }
        }
        self.behind.extend_from_slice(behind);
    }

    /* Its hashes, if all of the chunk came and nothing behind it but its tag and `behind`. */
    fn finish(self, behind: &[u8]) -> Option<PartHashes> {
        let whole = self.file + self.padding == 0 && self.zeros;
        let end = self.behind.split_first_chunk::<TAG_BYTES>();
        let ends = end.is_some_and(|(tag, rest)| *tag == self.tag.finish() && rest == behind);
        (whole && ends)
            .then(|| PartHashes { sha256: self.sha256.finalize().into(), md5: self.md5.finalize().into() })
    }
}

struct Writing {
    sealing: Sealing,
    /* Whether the thumbnail was given out; and whether `rest` has nothing more. */
    thumbnail: bool,
    over: bool,
    /* Of the file's bytes as they came, and of everything that was given out. */
    read: Sha256,
    written: Sha256,
    length: u64,
}

impl Writing {
    fn out(&mut self, piece: Vec<u8>) -> Vec<u8> {
        self.written.update(&piece);
        self.length += piece.len() as u64;
        piece
    }
}

/// One part sealed in pieces, each to be written to a file. In order: the file's bytes in it to `seal`, in pieces of any
/// size, then `rest` until it gives nothing, then `check`. **The file isn't sent before its [`PartCheck`] finished:** until
/// then the part has no hash, and so no address.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct PartWriter {
    upload: Arc<UploadSealer>,
    index: u64,
    state: Mutex<Writing>,
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl PartWriter {
    /// The next of the file's bytes in the part, sealed.
    pub fn seal(&self, piece: Vec<u8>) -> CoreResult<Vec<u8>> {
        let mut piece = Zeroizing::new(piece);
        let mut state = self.lock();
        let read = state.read.clone().chain_update(&piece);
        if !state.sealing.seal(&mut piece) {
            return Err(source_changed());
        }
        state.read = read;
        Ok(state.out(std::mem::take(&mut piece)))
    }

    /// What is stored behind the file's bytes, a piece at a time, the thumbnail of a last part included; then nothing.
    /// [`CoreError::Changed`] while bytes of the file are missing: it is shorter than it was.
    pub fn rest(&self) -> CoreResult<Vec<u8>> {
        let mut state = self.lock();
        let more = state.sealing.rest().ok_or_else(source_changed)?;
        if !more.is_empty() {
            return Ok(state.out(more));
        }
        let thumbnail = self.upload.behind(self.index);
        if !std::mem::replace(&mut state.thumbnail, true) && !thumbnail.is_empty() {
            return Ok(state.out(thumbnail.to_vec()));
        }
        state.over = true;
        Ok(vec![])
    }

    /// Everything was written: what the file is read back into. Again for a reading that was cut off.
    pub fn check(&self) -> CoreResult<Arc<PartCheck>> {
        let state = self.lock();
        if !state.over {
            return Err(input("This part isn't sealed yet."));
        }
        let given = Given {
            read: state.read.clone().finalize().into(),
            written: state.written.clone().finalize().into(),
            length: state.length,
        };
        let reading = Reading { part: self.upload.reopening(self.index)?, opened: Sha256::new(), length: 0 };
        let (upload, index) = (self.upload.clone(), self.index);
        Ok(Arc::new(PartCheck { upload, index, given, state: Mutex::new(Some(reading)) }))
    }
}

impl PartWriter {
    fn lock(&self) -> MutexGuard<'_, Writing> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/* What a writer was given of the file and gave out for it. Never told to the app: it is no hash of what lies on the disk. */
struct Given {
    read: Hash,
    written: Hash,
    length: u64,
}

struct Reading {
    part: Reopening,
    opened: Sha256,
    length: u64,
}

/// The file a part was written to, read back as it will be sent: every byte of it to `take`, then `finish`, after which
/// the part has its hash ([`UploadSealer::asks`]).
///
/// ```
/// use hushos_core::*;
/// let file: Vec<u8> = (0..600_000u32).map(|n| (n % 251) as u8).collect();
/// let upload = UploadSealer::new(UploadFile {
///     workspace_id: "11111111-1111-4111-8111-111111111111".into(),
///     object_id: "44444444-4444-4444-8444-444444444444".into(),
///     plaintext_size: file.len() as u64, thumbnail: None, part_hashes: None,
/// })?;
/// let writer = upload.clone().part_writer(0)?;
/// let mut written = vec![];
/// for piece in file.chunks(256 << 10) {
///     written.extend(writer.seal(piece.to_vec())?);
/// }
/// loop {
///     let more = writer.rest()?;
///     if more.is_empty() {
///         break;
///     }
///     written.extend(more);
/// }
/// assert!(upload.asks(vec![0]).is_err(), "nobody has read it back");
/// let check = writer.check()?;
/// for piece in written.chunks(256 << 10) {
///     check.take(piece.to_vec())?;
/// }
/// check.finish()?;
/// assert_eq!(upload.asks(vec![0])?.len(), 1);
/// assert!(upload.part(0, file).is_err(), "the file on the disk is what is sent, however often");
/// # Ok::<(), CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct PartCheck {
    upload: Arc<UploadSealer>,
    index: u64,
    given: Given,
    state: Mutex<Option<Reading>>,
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl PartCheck {
    pub fn take(&self, piece: Vec<u8>) -> CoreResult<()> {
        let mut state = self.lock();
        let reading = state.as_mut().ok_or_else(over)?;
        reading.length += piece.len() as u64;
        // Longer than what was written: some other file, and not to be held in memory.
        if reading.length > self.given.length {
            return Err(not_whole());
        }
        let Reading { part, opened, .. } = reading;
        part.take(&piece, |bytes| opened.update(bytes));
        Ok(())
    }

    /// The part has its hash from here on. [`CoreError::Sealed`] where the file isn't, byte for byte, what the writer gave
    /// out, or doesn't open to what the writer was given: it isn't sent.
    pub fn finish(&self) -> CoreResult<()> {
        let Reading { part, opened, length } = self.lock().take().ok_or_else(over)?;
        let opened = Hash::from(opened.finalize()) == self.given.read;
        let hashes = part
            .finish(self.upload.behind(self.index))
            .filter(|hashes| opened && length == self.given.length && hashes.sha256 == self.given.written)
            .ok_or_else(not_whole)?;
        self.upload.note(self.index, hashes)
    }
}

impl PartCheck {
    fn lock(&self) -> MutexGuard<'_, Option<Reading>> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn over() -> CoreError {
    input("This part was checked already.")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::drive::content_reading::tests::{listed, CHUNK};
    use crate::*;

    const NODE_KEY: [u8; 32] = [4; 32];

    fn at() -> VersionContext {
        VersionContext {
            workspace_id: "11111111-1111-4111-8111-111111111111".into(),
            node_id: "22222222-2222-4222-8222-222222222222".into(),
            version_id: "33333333-3333-4333-8333-333333333333".into(),
            object_id: "44444444-4444-4444-8444-444444444444".into(),
        }
    }
    fn place() -> WaitingPlace {
        WaitingPlace {
            user_id: "00000001-abcd-4abc-8abc-abcdefabcdef".into(),
            workspace_id: at().workspace_id,
            version_id: at().version_id,
        }
    }
    fn file(size: usize, thumbnail: usize) -> UploadFile {
        let VersionContext { workspace_id, object_id, .. } = at();
        let thumbnail = (thumbnail > 0).then(|| random(thumbnail));
        UploadFile { workspace_id, object_id, plaintext_size: size as u64, thumbnail, part_hashes: None }
    }
    /* An upload whose `count` parts are sealed as far as anybody can tell: for what comes after the sealing. */
    fn sealed_parts(upload: &UploadSealer) {
        for index in 0..upload.layout().chunk_count {
            let part = random(32);
            upload.note(index, PartHashes { sha256: hash(&part), md5: Md5::digest(&part).into() }).unwrap();
        }
    }
    /* With so many parts at least: padding leaves some numbers of them out. */
    pub(crate) fn hashed_upload(least: u64) -> Arc<UploadSealer> {
        let plaintext_size = (least - 1) * CHUNK_BYTES + 1;
        let upload = UploadSealer::new(UploadFile { plaintext_size, ..file(0, 0) }).unwrap();
        sealed_parts(&upload);
        upload
    }
    /* An upload with all of its hashes, and the same after the app ended with the one of `lost` gone. */
    pub(crate) fn resumed_without(
        count: u64,
        lost: u64,
        recorded: bool,
    ) -> (Arc<UploadSealer>, Arc<UploadSealer>) {
        let size = hashed_upload(count).content.plaintext_size;
        let part_hashes = recorded.then(|| random(size.div_ceil(CHUNK_BYTES) as usize * CHUNK_HASH_BYTES));
        let upload =
            UploadSealer::new(UploadFile { plaintext_size: size, part_hashes, ..file(0, 0) }).unwrap();
        sealed_parts(&upload);
        let key = vec![9; 32];
        let kept = upload.keep(key.clone(), place()).unwrap();
        let others = (0..count).filter(|index| *index != lost).collect();
        let piece = upload.keep_hashes(key.clone(), place(), 0, others).unwrap();
        (upload, UploadSealer::resume(key, place(), kept, vec![piece]).unwrap())
    }
    /* Seals a part of `upload` again, as it was in `whole`. */
    pub(crate) fn seal_as(whole: &UploadSealer, upload: &UploadSealer, index: u64) {
        let hashes = whole.lock().sealed[&index];
        upload.note(index, hashes).unwrap();
    }
    fn recorded(plain: &[u8], thumbnail: usize) -> Arc<UploadSealer> {
        let part_hashes = Some(plain.chunks(CHUNK).flat_map(hash).collect());
        UploadSealer::new(UploadFile { part_hashes, ..file(plain.len(), thumbnail) }).unwrap()
    }
    fn bytes_of(plain: &[u8], index: u64) -> Vec<u8> {
        plain.chunks(CHUNK).nth(index as usize).unwrap_or_default().to_vec()
    }
    fn written(writer: &PartWriter, plain: &[u8], step: usize) -> CoreResult<Vec<u8>> {
        let mut out = vec![];
        for piece in plain.chunks(step) {
            out.extend(writer.seal(piece.to_vec())?);
        }
        while let Some(more) = Some(writer.rest()?).filter(|more| !more.is_empty()) {
            assert!(more.len() <= 256 << 10);
            out.extend(more);
        }
        Ok(out)
    }
    fn read_back(writer: &PartWriter, stored: &[u8], step: usize) -> CoreResult<()> {
        let check = writer.check()?;
        stored.chunks(step).try_for_each(|piece| check.take(piece.to_vec()))?;
        check.finish()
    }

    /* One key and nonce, one content: whoever comes second gets nothing, from either way to seal. */
    #[test]
    fn a_part_is_sealed_once_whoever_asks_and_whatever_became_of_it() {
        let plain = random(300_000);
        for _ in 0..20 {
            let upload = UploadSealer::new(file(plain.len(), 0)).unwrap();
            let start = std::sync::Barrier::new(8);
            let given = std::thread::scope(|threads| {
                let ask = |by: usize| {
                    let (upload, start, mut plain) = (upload.clone(), &start, plain.clone());
                    plain[0] = by as u8;
                    threads.spawn(move || {
                        start.wait();
                        if by.is_multiple_of(2) {
                            upload.part(0, plain).is_ok()
                        } else {
                            upload.part_writer(0).is_ok()
                        }
                    })
                };
                let asked: Vec<_> = (0..8).map(ask).collect();
                asked.into_iter().map(|one| one.join().unwrap()).filter(|got| *got).count()
            });
            assert_eq!(given, 1);
        }

        // Neither one that was given up, nor one that failed, is given back.
        let upload = UploadSealer::new(file(plain.len(), 0)).unwrap();
        let writer = upload.clone().part_writer(0).unwrap();
        writer.seal(plain[..100].to_vec()).unwrap();
        drop(writer);
        assert!(upload.part(0, plain.clone()).is_err() && upload.clone().part_writer(0).is_err());
        assert!(upload.asks(vec![0]).is_err());

        // Another file is another key.
        let [one, two] = [0, 1].map(|_| UploadSealer::new(file(plain.len(), 0)).unwrap());
        assert!(one.content.key != two.content.key && one.content.nonce != two.content.nonce);
        assert!(one.part(0, plain.clone()).unwrap() != two.part(0, plain).unwrap());
    }

    #[test]
    fn a_recorded_part_is_sealed_again_from_the_same_bytes_alone() {
        // The last part of this one is padding alone.
        let plain = random(5 * CHUNK);
        let upload = recorded(&plain, 100);
        let count = upload.layout().chunk_count;
        assert_eq!(chunk_length(plain.len() as u64, count - 1), 0);
        for index in [0, 4, count - 1] {
            let sealed = upload.part(index, bytes_of(&plain, index)).unwrap();
            assert!(sealed == upload.part(index, bytes_of(&plain, index)).unwrap());
        }
        let mut other = bytes_of(&plain, 1);
        other[CHUNK - 1] ^= 1;
        for (index, bytes) in [(1, other), (1, bytes_of(&plain, 2)), (1, plain[..CHUNK - 1].to_vec())] {
            assert!(matches!(upload.part(index, bytes), Err(CoreError::Changed(_))));
        }
        assert!(matches!(upload.part(count - 1, vec![0]), Err(CoreError::Changed(_))));
        // Pieces are given out before anybody knows whether they are the file's.
        for index in 0..count {
            assert!(matches!(upload.clone().part_writer(index), Err(CoreError::Input(_))));
        }

        for part_hashes in [vec![], vec![0; 32 * 4], vec![0; 32 * 6], vec![0; 32 * 5 - 1]] {
            let file = UploadFile { part_hashes: Some(part_hashes), ..file(plain.len(), 0) };
            assert!(UploadSealer::new(file).is_err());
        }
    }

    /* The app ended half-way: what is at the store already stays good, and what is signed is what was begun. */
    #[test]
    fn a_kept_upload_goes_on_as_the_same_one() {
        let account_key = vec![9; 32];
        let me = || RecordWriter::Account { user_id: place().user_id, key_version: 1 };
        for (size, thumbnail) in [(2 * CHUNK + 5000, 700), (5 * CHUNK, 0), (0, 0)] {
            let plain = random(size);
            let upload = recorded(&plain, thumbnail);
            let count = upload.layout().chunk_count;
            let begun = upload.version(at(), NODE_KEY.to_vec()).unwrap();
            let kept = upload.keep(account_key.clone(), place()).unwrap();
            let sent: Vec<_> = (0..count).map(|n| upload.part(n, bytes_of(&plain, n)).unwrap()).collect();
            let statement =
                upload.record_to_publish(&begun).unwrap().statement(RecordForm::Written, me()).unwrap();
            let asked = upload.asks((0..count).collect()).unwrap();
            drop(upload);

            let again = UploadSealer::resume(account_key.clone(), place(), kept.clone(), vec![]).unwrap();
            assert_eq!((again.layout().chunk_count, again.thumbnail_bytes()), (count, thumbnail as u32));
            let version = again.begun_version(at(), NODE_KEY.to_vec(), begun.envelope()).unwrap();
            assert!(again.record_to_publish(&version).is_err() && again.asks(vec![0]).is_err());
            assert!(again.clone().part_writer(0).is_err());
            for n in (0..count).rev() {
                let mut other = bytes_of(&plain, n);
                match other.last_mut() {
                    Some(last) => *last ^= 1,
                    None => other.push(0),
                }
                assert!(matches!(again.part(n, other), Err(CoreError::Changed(_))));
                assert!(again.part(n, bytes_of(&plain, n)).unwrap() == sent[n as usize], "part {n}");
            }
            assert_eq!(again.asks((0..count).collect()).unwrap(), asked);
            let record = again.record_to_publish(&version).unwrap();
            assert_eq!(record.statement(RecordForm::Written, me()).unwrap(), statement);

            // Another upload of the same file isn't the one that was begun.
            let another = recorded(&plain, thumbnail);
            assert!(another.begun_version(at(), NODE_KEY.to_vec(), begun.envelope()).is_err());

            let elsewhere = at().node_id;
            for (key, place) in [
                (vec![8; 32], place()),
                (account_key.clone(), WaitingPlace { user_id: elsewhere.clone(), ..place() }),
                (account_key.clone(), WaitingPlace { workspace_id: elsewhere.clone(), ..place() }),
                (account_key.clone(), WaitingPlace { version_id: elsewhere.clone(), ..place() }),
            ] {
                assert!(matches!(
                    UploadSealer::resume(key, place, kept.clone(), vec![]),
                    Err(CoreError::Sealed(_))
                ));
            }
            for place_of in [0, 1, kept.len() / 2, kept.len() - 1] {
                let mut damaged = kept.clone();
                damaged[place_of] ^= 1;
                let refused = UploadSealer::resume(account_key.clone(), place(), damaged, vec![]);
                assert!(matches!(refused, Err(CoreError::Sealed(_))));
            }
            let elsewhere = WaitingPlace { workspace_id: elsewhere, ..place() };
            assert!(another.keep(account_key.clone(), elsewhere).is_err());
        }
    }

    /* The app ended: nobody knows what was sealed since the last note. So what has its hash is sent and signed, and nothing
     * is sealed any more, whole or in pieces, from the same bytes or others. */
    #[test]
    fn an_upload_that_seals_once_seals_nothing_after_the_app_ended() {
        let plain = random(3 * CHUNK + 5000);
        let account_key = vec![9; 32];
        let me = || RecordWriter::Account { user_id: place().user_id, key_version: 1 };
        let upload = UploadSealer::new(file(plain.len(), 700)).unwrap();
        let begun = upload.version(at(), NODE_KEY.to_vec()).unwrap();
        let kept = upload.keep(account_key.clone(), place()).unwrap();
        let mut pieces = vec![];
        for (number, indexes) in (0..).zip([vec![3, 0], vec![2], vec![1]]) {
            for index in &indexes {
                assert!(upload.keep_hashes(account_key.clone(), place(), number, indexes.clone()).is_err());
                upload.part(*index, bytes_of(&plain, *index)).unwrap();
            }
            pieces.push(upload.keep_hashes(account_key.clone(), place(), number, indexes).unwrap());
        }
        let statement =
            upload.record_to_publish(&begun).unwrap().statement(RecordForm::Written, me()).unwrap();
        let resume = |pieces: &[Vec<u8>]| {
            UploadSealer::resume(account_key.clone(), place(), kept.clone(), pieces.to_vec()).unwrap()
        };

        for (known, missing) in [(3, vec![]), (2, vec![1]), (1, vec![1, 2]), (0, vec![0, 1, 2, 3])] {
            let again = resume(&pieces[..known]);
            assert_eq!((again.kept_pieces() as usize, again.unhashed()), (known, missing.clone()));
            assert!(!again.seals() && upload.seals());
            for index in 0..4 {
                assert!(again.part(index, bytes_of(&plain, index)).is_err());
                assert!(again.clone().part_writer(index).is_err());
            }
            assert_eq!(again.unhashed(), missing);
            let version = again.begun_version(at(), NODE_KEY.to_vec(), begun.envelope()).unwrap();
            let record = again.record_to_publish(&version);
            if missing.is_empty() {
                assert_eq!(record.unwrap().statement(RecordForm::Written, me()).unwrap(), statement);
                assert_eq!(again.asks(vec![0, 1, 2, 3]).unwrap(), upload.asks(vec![0, 1, 2, 3]).unwrap());
            } else {
                assert!(record.is_err() && again.asks(missing).is_err());
            }
        }
        // And kept again from there it stays one that seals nothing.
        let kept = resume(&pieces).keep(account_key.clone(), place()).unwrap();
        assert!(!UploadSealer::resume(account_key, place(), kept, vec![]).unwrap().seals());
    }

    /* A piece in another's place would give parts hashes they don't have, and the file would be signed over them. */
    #[test]
    fn kept_hashes_are_read_as_far_as_they_are_this_uploads_and_in_order() {
        let account_key = vec![9; 32];
        let plain = random(3 * CHUNK + 5000);
        let made = || {
            let upload = recorded(&plain, 0);
            let kept = upload.keep(account_key.clone(), place()).unwrap();
            let piece = |index: u64| {
                upload.part(index, bytes_of(&plain, index)).unwrap();
                upload.keep_hashes(account_key.clone(), place(), index as u32, vec![index]).unwrap()
            };
            let pieces: Vec<_> = (0..3).map(piece).collect();
            (upload, kept, pieces)
        };
        let (upload, kept, pieces) = made();
        let [a, b, c] = [0, 1, 2].map(|n: usize| pieces[n].clone());
        // The same file, account, drive and version, but another upload.
        let (_, _, foreign) = made();
        // And this very one, as another version's.
        let elsewhere = WaitingPlace { version_id: at().node_id, ..place() };
        let moved = upload.keep_hashes(account_key.clone(), elsewhere, 1, vec![1]).unwrap();
        let mut damaged = b.clone();
        damaged[30] ^= 1;
        for (pieces, holds) in [
            (vec![a.clone(), b.clone(), c.clone()], 3),
            (vec![b.clone(), a.clone(), c.clone()], 0),
            (vec![a.clone(), c.clone()], 1),
            (vec![a.clone(), a.clone(), c.clone()], 1),
            (vec![a.clone(), foreign[1].clone(), c.clone()], 1),
            (vec![a.clone(), moved, c.clone()], 1),
            (vec![a.clone(), damaged, c.clone()], 1),
            (vec![a.clone(), b[..b.len() - 1].to_vec()], 1),
            (vec![a.clone(), b.clone(), vec![]], 2),
        ] {
            let again = UploadSealer::resume(account_key.clone(), place(), kept.clone(), pieces).unwrap();
            assert_eq!(again.kept_pieces(), holds);
            assert_eq!(again.unhashed(), (u64::from(holds)..4).collect::<Vec<_>>());
            // The others are made again, and saved from there on.
            for index in again.unhashed() {
                again.part(index, bytes_of(&plain, index)).unwrap();
            }
            upload.part(3, bytes_of(&plain, 3)).unwrap();
            assert_eq!(again.asks(vec![0, 1, 2, 3]).unwrap(), upload.asks(vec![0, 1, 2, 3]).unwrap());
        }
        // Sealed in order and place, and no hash of a part of this file.
        let past = [&4u64.to_be_bytes()[..], &[0; 48]].concat();
        for text in [past, vec![0; KEPT_BYTES - 1], vec![0; KEPT_BYTES + 1]] {
            let key = WaitingKey::upload_hashes(&account_key, &place(), &upload.content_nonce(), 0).unwrap();
            let pieces = vec![key.seal(&text).unwrap()];
            let again = UploadSealer::resume(account_key.clone(), place(), kept.clone(), pieces).unwrap();
            assert_eq!((again.kept_pieces(), again.unhashed().len()), (0, 4));
        }
        for indexes in [vec![], vec![0; KEPT_HASHES + 1]] {
            assert!(upload.keep_hashes(account_key.clone(), place(), 3, indexes).is_err());
        }
    }

    /* A picture that never opens would be behind the file for good: nothing compares it again before it is signed. */
    #[test]
    fn a_thumbnail_is_behind_a_file_only_once_it_opened_to_the_picture() {
        let picture = random(700);
        let upload = |thumbnail: Vec<u8>| {
            let part_hashes = Some(chunk_hash(b"hello".to_vec()));
            let file = UploadFile { thumbnail: Some(thumbnail), part_hashes, ..file(5, 0) };
            UploadSealer::new(file).unwrap()
        };
        let one = upload(picture.clone());
        let stored = &one.thumbnail;
        let mut content = Content { thumbnail_hash: None, ..one.content.clone() };
        let mut hold = |stored: &[u8], plain: Option<&[u8]>| {
            content.thumbnail_hash = None;
            let held = UploadSealer::hold_thumbnail(&mut content, stored, plain).is_ok();
            assert_eq!(content.thumbnail_hash.is_some(), held);
            held
        };
        assert!(hold(stored, Some(&picture)) && hold(stored, None));
        assert!(!hold(stored, Some(&random(700))), "it opens, and to something else");

        let account_key = vec![9; 32];
        // Kept with this for its picture, the key and all else in order.
        let resumed = |upload: &UploadSealer, thumbnail: &[u8]| {
            let key = WaitingKey::upload(&account_key, &place()).unwrap();
            let kept = key.open(&upload.keep(account_key.clone(), place()).unwrap()).unwrap();
            let mut text: serde_json::Value = serde_json::from_slice(&kept[KEY_BYTES..]).unwrap();
            text["thumbnail"] = encode(thumbnail).into();
            let changed = [&kept[..KEY_BYTES], &serde_json::to_vec(&text).unwrap()].concat();
            UploadSealer::resume(account_key.clone(), place(), key.seal(&changed).unwrap(), vec![])
        };
        assert!(resumed(&one, stored).is_ok());
        let flipped = |at: usize| {
            let mut other = stored.clone();
            other[at] ^= 1;
            other
        };
        let another = upload(random(700)).thumbnail.clone();
        let longer = [&[0], &stored[..]].concat();
        for other in [flipped(0), flipped(715), another, stored[..715].to_vec(), longer, vec![]] {
            assert!(!hold(&other, Some(&picture)) && !hold(&other, None));
            assert!(matches!(resumed(&one, &other), Err(CoreError::Sealed(_))));
        }
        // A file without a picture has nothing behind it.
        let none = recorded(b"hello", 0);
        assert!(resumed(&none, &[]).is_ok() && resumed(&none, stored).is_err());
    }

    /* A file that isn't what was written would upload whole and never open, or be somebody else's. */
    #[test]
    fn a_part_has_a_hash_only_once_its_file_holds_what_was_sealed() {
        let plain = random(300_000);
        let upload = UploadSealer::new(file(plain.len(), 500)).unwrap();
        let writer = upload.clone().part_writer(0).unwrap();
        writer.seal(plain[..1000].to_vec()).unwrap();
        assert!(matches!(writer.rest(), Err(CoreError::Changed(_))), "it ends too early");
        assert!(writer.check().is_err());
        assert!(matches!(writer.seal(plain.clone()), Err(CoreError::Changed(_))), "it is longer than it was");

        let upload = UploadSealer::new(file(plain.len(), 500)).unwrap();
        let writer = upload.clone().part_writer(0).unwrap();
        let stored = written(&writer, &plain, 70_001).unwrap();
        let end = stored.len();
        let flipped = |place: usize| {
            let mut other = stored.clone();
            other[place] ^= 1;
            other
        };
        // Sealed by somebody with the file's key: its tag is good, and it isn't what this device wrote.
        let mut forged = signed_chunk_encrypt(upload.content.clone(), 0, random(plain.len())).unwrap();
        forged.extend_from_slice(&upload.thumbnail);
        assert_eq!(forged.len(), end);
        for other in [
            flipped(0),
            // In the padding, the tag and the thumbnail.
            flipped(plain.len() + 1),
            flipped(end - 516 - 1),
            flipped(end - 1),
            stored[..end - 1].to_vec(),
            [&stored[..], &[0]].concat(),
            forged,
            vec![],
        ] {
            assert!(matches!(read_back(&writer, &other, 65_537), Err(CoreError::Sealed(_))));
            assert!(upload.asks(vec![0]).is_err());
            assert!(upload.record_to_publish(&upload.version(at(), NODE_KEY.to_vec()).unwrap()).is_err());
        }
        // One that goes on and on is refused as it is read, and never held in memory.
        let check = writer.check().unwrap();
        check.take(stored.clone()).unwrap();
        for _ in 0..3 {
            assert!(check.take(vec![0; 1 << 20]).is_err());
        }
        assert!(check.finish().is_err());
        read_back(&writer, &stored, 65_537).unwrap();
        assert_eq!(upload.asks(vec![0]).unwrap()[0].sha256, encode(&hash(&stored)));
        assert!(upload.asks(vec![1]).is_err());
    }

    /* Everything the readers of a stored file do with what was sealed. */
    fn opens(upload: &UploadSealer, plain: &[u8], thumbnail: Option<&[u8]>, parts: &[Vec<u8>]) {
        let version = upload.version(at(), NODE_KEY.to_vec()).unwrap();
        let record =
            version_open(at(), SIGNED_CONTENT_SUITE, NODE_KEY.to_vec(), version.envelope(), None).unwrap();
        let content = Content {
            key: record.key,
            nonce: upload.content_nonce(),
            plaintext_size: record.plaintext_size,
            thumbnail_bytes: record.thumbnail_bytes,
            thumbnail_hash: record.thumbnail_hash,
            ..upload.content.clone()
        };
        let (list, root) = listed(&content, parts);
        let reader = HashReader::new(content.clone()).unwrap();
        for part in parts {
            part.chunks(300_000).for_each(|piece| reader.take(piece.to_vec()).unwrap());
        }
        reader.finish(root.clone()).unwrap();
        let checked = content_checked(content.clone(), list, root).unwrap();
        for (index, part) in (0..).zip(parts) {
            assert!(
                chunk_decrypt(checked.clone(), index, part.clone()).unwrap() == bytes_of(plain, index),
                "part {index} of {} bytes",
                plain.len()
            );
            let opener = ChunkOpener::new(checked.clone(), index).unwrap();
            part.chunks(300_000).for_each(|piece| opener.take(piece.to_vec()).unwrap());
            opener.prove().unwrap();
        }
        if let Some(thumbnail) = thumbnail {
            assert_eq!(thumbnail_decrypt(content, parts.last().unwrap().clone()).unwrap(), thumbnail);
        }
        let asks = upload.asks((0..parts.len() as u64).collect()).unwrap();
        for (at, part) in parts.iter().enumerate() {
            let md5: [u8; 16] = Md5::digest(part).into();
            let ask = PartAsk { part_number: at as u64 + 1, sha256: encode(&hash(part)), md5: encode(&md5) };
            assert_eq!(asks[at], ask);
        }
    }

    #[test]
    fn whatever_is_sealed_opens_with_the_readers_of_stored_files() {
        let edges = [0, 1, 15, 16, 17, 255, 256, 257, 65_535, 65_536, 65_537];
        let some = (0..1000).map(|_| u32::from_le_bytes(random(4).try_into().unwrap()) as usize % 70_000);
        for size in edges.into_iter().chain(some) {
            let (plain, thumbnail) = (random(size), [0, 0, 1, 900, 65_536][size % 5]);
            let file = file(size, thumbnail);
            let picture = file.thumbnail.clone();
            let (whole, pieces) =
                (UploadSealer::new(file.clone()).unwrap(), UploadSealer::new(file).unwrap());
            opens(&whole, &plain, picture.as_deref(), &[whole.part(0, plain.clone()).unwrap()]);
            let writer = pieces.clone().part_writer(0).unwrap();
            let step = 1 + size / 7;
            let stored = written(&writer, &plain, step).unwrap();
            read_back(&writer, &stored, step * 2).unwrap();
            opens(&pieces, &plain, picture.as_deref(), &[stored]);
        }
        for (size, thumbnail) in [
            (CHUNK - 1, 0),
            (CHUNK, 0),
            (CHUNK, 65_536),
            (CHUNK + 1, 9),
            (2 * CHUNK + 5000, 700),
            (5 * CHUNK, 9),
        ] {
            let plain = random(size);
            let file = file(size, thumbnail);
            let picture = file.thumbnail.clone();
            let upload = UploadSealer::new(file).unwrap();
            let seal = |index: u64| {
                // Both ways in one upload, and from the last part to the first.
                if index.is_multiple_of(2) {
                    return upload.part(index, bytes_of(&plain, index)).unwrap();
                }
                let writer = upload.clone().part_writer(index).unwrap();
                let stored = written(&writer, &bytes_of(&plain, index), 256 << 10).unwrap();
                read_back(&writer, &stored, 256 << 10).unwrap();
                stored
            };
            let mut parts: Vec<_> = (0..upload.layout().chunk_count).rev().map(seal).collect();
            parts.reverse();
            opens(&upload, &plain, picture.as_deref(), &parts);
        }
        assert!(UploadSealer::new(file(0, 65_537)).is_err());
        // 78 GiB: a byte more, and its padding would need more parts than a file store takes.
        let most = UploadFile { plaintext_size: 78 << 30, ..file(0, 0) };
        assert!(UploadSealer::new(UploadFile { plaintext_size: most.plaintext_size + 1, ..most.clone() })
            .is_err());
        assert_eq!(UploadSealer::new(most).unwrap().layout().chunk_count, 9984);
    }

    /* What is signed names these parts and this version, and nothing before every part is there. */
    #[test]
    fn a_version_is_signed_over_its_own_parts_and_only_over_all_of_them() {
        let plain = random(CHUNK + 5000);
        let upload = UploadSealer::new(file(plain.len(), 0)).unwrap();
        let version = upload.version(at(), NODE_KEY.to_vec()).unwrap();
        let last = upload.part(1, bytes_of(&plain, 1)).unwrap();
        assert!(upload.record_to_publish(&version).is_err());
        let first = upload.part(0, bytes_of(&plain, 0)).unwrap();

        let object = StoredObject {
            object_id: at().object_id,
            content_nonce: upload.content_nonce(),
            object_bytes: (first.len() + last.len()) as u64,
        };
        let root = content_root(object, [hash(&first), hash(&last)].concat()).unwrap();
        let VersionContext { workspace_id, node_id, version_id, object_id } = at();
        let statement = VersionStatement { workspace_id, node_id, version_id, object_id, content_suite: 4 };
        let writer = || RecordWriter::Account {
            user_id: "00000001-abcd-4abc-8abc-abcdefabcdef".into(),
            key_version: 2,
        };
        let expected = SignedRecord::Version {
            statement,
            envelope: version.envelope(),
            bytes: StoredBytes::Root { root },
        };
        let record = upload.record_to_publish(&version).unwrap();
        for form in [RecordForm::Written, RecordForm::Saved] {
            assert_eq!(
                record.statement(form.clone(), writer()).unwrap(),
                record_statement(expected.clone(), form, writer()).unwrap()
            );
        }

        // The version of another upload, which could be of the same file.
        let again = UploadSealer::new(file(plain.len(), 0)).unwrap();
        assert!(upload.record_to_publish(&again.version(at(), NODE_KEY.to_vec()).unwrap()).is_err());
        let elsewhere = VersionContext { object_id: at().node_id, ..at() };
        assert!(upload.version(elsewhere, NODE_KEY.to_vec()).is_err());
    }
}
