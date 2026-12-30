//! Content suite 4 (`docs/identity-v3-design.md`, sections 5 and 6), twin of the web's `content-v4.ts`: the layout and
//! padding of suite 3, for a file whose sealed bytes its writer signs (`content_root.rs`). New in it: the version
//! envelope holds the hash of the sealed thumbnail, so that one can be checked by itself, and the size of a chunk,
//! which each chunk is bound to as well. 8 MiB is the only size anything here takes.
//!
//! The apps read it through [`crate::version_open`], [`crate::chunk_decrypt`] and the other readers, which take the
//! checked list from the [`Content`] (`content_reading.rs`) and refuse a file without it. Nothing seals it yet:
//! [`crate::chunk_encrypt`] and the rest go on refusing it.

use crate::drive::content_root::{hash, CheckedHashes, CHUNK_HASH_BYTES};
use crate::drive::drive::{
    chunk_nonce, chunk_plaintext_len, content_layout, context_id, derive_subkey, trailer_len,
    version_context, Content, ContentKey, ContentLayout, VersionContext, CHUNK_BYTES, CONTENT_SUITE,
    THUMBNAIL_KDF_CONTEXT, THUMBNAIL_KDF_SUBKEY, THUMBNAIL_MAX_BYTES,
};
use crate::primitives::bytes::{expect_len, Redacted, SecretBytes, KEY_BYTES, TAG_BYTES};
use crate::primitives::envelope::{context, open, open_with_nonce, seal, seal_with_nonce};
use crate::primitives::error::{changed, input, unknown_suite, CoreError, CoreResult};
use crate::primitives::signatures::MAX_SAFE_INTEGER;
use crate::primitives::sizes::{VERSION_ENVELOPE_4, VERSION_RECORD_4};
use serde_json::json;
use std::fmt;
use zeroize::Zeroizing;

pub(crate) const SIGNED_CONTENT_SUITE: u32 = 4;

/* key || size (u64) || thumbnail length (u32) || sha256(sealed thumbnail) || chunk size (u32), big endian. */
const THUMBNAIL_AT: usize = KEY_BYTES + 8;
const HASH_AT: usize = THUMBNAIL_AT + 4;
const CHUNK_AT: usize = HASH_AT + CHUNK_HASH_BYTES;

/// What a version envelope of suite 4 holds.
#[derive(Clone, PartialEq, Eq)]
pub struct SignedVersionRecord {
    /// The content key: wiped when the record is dropped.
    pub key: SecretBytes,
    pub plaintext_size: u64,
    pub thumbnail_bytes: u32,
    /// The hash of the thumbnail as it is stored; `None` for a file without one.
    pub thumbnail_hash: Option<Vec<u8>>,
}

impl From<SignedVersionRecord> for ContentKey {
    fn from(record: SignedVersionRecord) -> Self {
        let SignedVersionRecord { key, plaintext_size, thumbnail_bytes, thumbnail_hash } = record;
        ContentKey { key, plaintext_size, thumbnail_bytes, thumbnail_hash }
    }
}

impl From<ContentKey> for SignedVersionRecord {
    fn from(content: ContentKey) -> Self {
        let ContentKey { key, plaintext_size, thumbnail_bytes, thumbnail_hash } = content;
        SignedVersionRecord { key, plaintext_size, thumbnail_bytes, thumbnail_hash }
    }
}

impl fmt::Debug for SignedVersionRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SignedVersionRecord")
            .field("key", &Redacted)
            .field("plaintext_size", &self.plaintext_size)
            .field("thumbnail_bytes", &self.thumbnail_bytes)
            .field("thumbnail_hash", &self.thumbnail_hash)
            .finish()
    }
}

/* The version envelope's associated data. What a key change compares and carries is sealed under it too. */
pub(crate) fn signed_version_context(ctx: &VersionContext) -> CoreResult<Vec<u8>> {
    version_context(ctx, SIGNED_CONTENT_SUITE)
}

/// How suite 4 lays a file out: as suite 3 does.
pub fn signed_content_layout(plaintext_size: u64, thumbnail_bytes: u32) -> CoreResult<ContentLayout> {
    content_layout(CONTENT_SUITE, plaintext_size, thumbnail_bytes)
}

pub fn signed_version_seal(
    ctx: VersionContext,
    node_key: Vec<u8>,
    record: SignedVersionRecord,
) -> CoreResult<Vec<u8>> {
    let node_key = Zeroizing::new(node_key);
    expect_len("nodeKey", &node_key, KEY_BYTES)?;
    seal(&node_key, &signed_record_bytes(&record)?, &signed_version_context(&ctx)?)
}

/* What a version's envelope and a sent file's box (add_files.rs) hold of its bytes. */
pub(crate) fn signed_record_bytes(record: &SignedVersionRecord) -> CoreResult<Zeroizing<Vec<u8>>> {
    expect_len("contentKey", &record.key, KEY_BYTES)?;
    signed_content_layout(record.plaintext_size, record.thumbnail_bytes)?;
    let hash = record.thumbnail_hash.as_deref();
    if hash.map(<[u8]>::len) != (record.thumbnail_bytes > 0).then_some(CHUNK_HASH_BYTES) {
        return Err(input("Invalid thumbnail."));
    }
    let mut body = Zeroizing::new(Vec::with_capacity(VERSION_RECORD_4));
    body.extend_from_slice(&record.key);
    body.extend_from_slice(&record.plaintext_size.to_be_bytes());
    body.extend_from_slice(&record.thumbnail_bytes.to_be_bytes());
    body.extend_from_slice(hash.unwrap_or(&[0; CHUNK_HASH_BYTES]));
    body.extend_from_slice(&(CHUNK_BYTES as u32).to_be_bytes());
    Ok(body)
}

pub fn signed_version_open(
    ctx: VersionContext,
    node_key: Vec<u8>,
    envelope: Vec<u8>,
) -> CoreResult<SignedVersionRecord> {
    let node_key = Zeroizing::new(node_key);
    expect_len("nodeKey", &node_key, KEY_BYTES)?;
    expect_len("envelope", &envelope, VERSION_ENVELOPE_4)?;
    read_signed_record(&Zeroizing::new(open(&node_key, &envelope, &signed_version_context(&ctx)?)?))
}

pub(crate) fn read_signed_record(body: &[u8]) -> CoreResult<SignedVersionRecord> {
    expect_len("record", body, VERSION_RECORD_4)?;
    let four = |at: usize| u32::from_be_bytes(body[at..at + 4].try_into().expect("4 bytes"));
    if u64::from(four(CHUNK_AT)) != CHUNK_BYTES {
        return Err(unknown_suite());
    }
    let plaintext_size = u64::from_be_bytes(body[KEY_BYTES..THUMBNAIL_AT].try_into().expect("8 bytes"));
    let thumbnail_bytes = four(THUMBNAIL_AT);
    let hash = &body[HASH_AT..CHUNK_AT];
    if plaintext_size > MAX_SAFE_INTEGER
        || thumbnail_bytes > THUMBNAIL_MAX_BYTES
        || (thumbnail_bytes == 0 && hash.iter().any(|byte| *byte != 0))
    {
        return Err(CoreError::Sealed("Invalid version envelope.".into()));
    }
    Ok(SignedVersionRecord {
        key: body[..KEY_BYTES].to_vec().into(),
        plaintext_size,
        thumbnail_bytes,
        thumbnail_hash: (thumbnail_bytes > 0).then(|| hash.to_vec()),
    })
}

/* The layout of a file in suite 4; any other suite's is refused here, as suite 4 is by theirs. */
fn layout_of(content: &Content) -> CoreResult<ContentLayout> {
    if content.suite != SIGNED_CONTENT_SUITE {
        return Err(input("This file isn't in content suite 4."));
    }
    signed_content_layout(content.plaintext_size, content.thumbnail_bytes)
}

pub(crate) fn signed_chunk_context(content: &Content, index: u64, chunk_count: u64) -> CoreResult<Vec<u8>> {
    Ok(context(&[
        json!("hushos/drive/content"),
        json!(SIGNED_CONTENT_SUITE),
        json!(context_id(&content.workspace_id, "workspace id")?),
        json!(context_id(&content.object_id, "object id")?),
        json!(index),
        json!(chunk_count),
        json!(content.plaintext_size),
        json!(CHUNK_BYTES),
    ]))
}

/// One chunk sealed. `plaintext` is the file's bytes for the index, exactly [`crate::chunk_length`] of them; the
/// zeros the layout calls for are added here. The last part of the object is this and then the thumbnail.
pub fn signed_chunk_encrypt(content: Content, index: u64, plaintext: Vec<u8>) -> CoreResult<Vec<u8>> {
    let mut plaintext = Zeroizing::new(plaintext);
    let layout = layout_of(&content)?;
    if index >= layout.chunk_count {
        return Err(input("chunk index is past the end"));
    }
    if plaintext.len() as u64 != chunk_plaintext_len(content.plaintext_size, index) {
        return Err(input("the chunk does not have the length its index requires"));
    }
    plaintext.resize(chunk_plaintext_len(layout.content_length, index) as usize, 0);
    let nonce = chunk_nonce(&content, index)?;
    seal_with_nonce(
        &content.key,
        &nonce,
        &plaintext,
        &signed_chunk_context(&content, index, layout.chunk_count)?,
    )
}

/// One chunk opened: the file's bytes in it, padding dropped. A part that isn't in the checked list, whoever sealed it,
/// is refused before it is decrypted. The last one may come with the thumbnail behind it.
pub fn signed_chunk_decrypt(
    content: Content,
    hashes: &CheckedHashes,
    index: u64,
    ciphertext: Vec<u8>,
) -> CoreResult<Vec<u8>> {
    if index >= layout_of(&content)?.chunk_count {
        return Err(input("chunk index is past the end"));
    }
    if !hashes.holds(index, &ciphertext) {
        return Err(changed());
    }
    unlisted_chunk_open(&content, index, &ciphertext)
}

/* The same without the list: whether a record's key opens the chunk. Of what the file is worth it says nothing. */
pub(crate) fn unlisted_chunk_open(content: &Content, index: u64, ciphertext: &[u8]) -> CoreResult<Vec<u8>> {
    let damaged = || CoreError::Sealed("This file could not be decrypted. It may be damaged.".into());
    let layout = layout_of(content)?;
    let length = chunk_plaintext_len(layout.content_length, index) as usize + TAG_BYTES;
    let last = index + 1 == layout.chunk_count;
    if ciphertext.len() < length || (!last && ciphertext.len() != length) {
        return Err(damaged());
    }
    let nonce = chunk_nonce(content, index)?;
    let aad = signed_chunk_context(content, index, layout.chunk_count)?;
    let mut plaintext =
        open_with_nonce(&content.key, &nonce, &ciphertext[..length], &aad).map_err(|_| damaged())?;
    plaintext.truncate(chunk_plaintext_len(content.plaintext_size, index) as usize);
    Ok(plaintext)
}

/// A sealed thumbnail, and its hash for the version envelope.
#[derive(Debug, Clone)]
pub struct SealedThumbnail {
    pub sealed: Vec<u8>,
    pub hash: Vec<u8>,
}

/* What a thumbnail is sealed with: its own key, its nonce (one after the last chunk's) and its associated data. */
struct ThumbnailSeal {
    key: Zeroizing<[u8; KEY_BYTES]>,
    nonce: [u8; 24],
    aad: Vec<u8>,
}

fn thumbnail_seal(content: &Content) -> CoreResult<ThumbnailSeal> {
    let nonce = chunk_nonce(content, layout_of(content)?.chunk_count)?;
    let aad = context(&[
        json!("hushos/drive/thumbnail"),
        json!(SIGNED_CONTENT_SUITE),
        json!(context_id(&content.workspace_id, "workspace id")?),
        json!(context_id(&content.object_id, "object id")?),
        json!(content.thumbnail_bytes),
    ]);
    let key = derive_subkey(&content.key, THUMBNAIL_KDF_SUBKEY, THUMBNAIL_KDF_CONTEXT)?;
    Ok(ThumbnailSeal { key, nonce, aad })
}

pub fn signed_thumbnail_encrypt(content: Content, thumbnail: Vec<u8>) -> CoreResult<SealedThumbnail> {
    if thumbnail.is_empty() || thumbnail.len() as u64 != u64::from(content.thumbnail_bytes) {
        return Err(input("the thumbnail does not have the length the version was sealed with"));
    }
    let seal = thumbnail_seal(&content)?;
    let sealed = seal_with_nonce(seal.key.as_slice(), &seal.nonce, &thumbnail, &seal.aad)?;
    let hash = hash(&sealed).to_vec();
    Ok(SealedThumbnail { sealed, hash })
}

/// The thumbnail at the end of `fetched`, held to `thumbnail_hash` (the one in the version's envelope) before it is
/// opened: whoever has the file's key could seal another. Fewer bytes than it has aren't it either.
pub fn signed_thumbnail_decrypt(
    content: Content,
    thumbnail_hash: Vec<u8>,
    fetched: Vec<u8>,
) -> CoreResult<Vec<u8>> {
    let damaged = || CoreError::Sealed("This thumbnail could not be decrypted. It may be damaged.".into());
    let trailer = trailer_len(content.thumbnail_bytes)? as usize;
    if trailer == 0 {
        return Err(damaged());
    }
    let sealed = fetched.len().checked_sub(trailer).map(|at| &fetched[at..]).ok_or_else(changed)?;
    if hash(sealed)[..] != thumbnail_hash[..] {
        return Err(changed());
    }
    let seal = thumbnail_seal(&content)?;
    open_with_nonce(seal.key.as_slice(), &seal.nonce, sealed, &seal.aad).map_err(|_| damaged())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::content_root::{content_root, CheckedHashes, StoredObject};
    use crate::{chunk_decrypt, chunk_length, version_open, version_rekey, version_reseal, ContentKey};

    const WORKSPACE: &str = "11111111-1111-4111-8111-111111111111";
    const OBJECT: &str = "44444444-4444-4444-8444-444444444444";
    const OTHER: &str = "55555555-5555-4555-8555-555555555555";

    fn place() -> VersionContext {
        VersionContext {
            workspace_id: WORKSPACE.into(),
            node_id: "22222222-2222-4222-8222-222222222222".into(),
            version_id: "33333333-3333-4333-8333-333333333333".into(),
            object_id: OBJECT.into(),
        }
    }
    fn content(plaintext_size: u64, thumbnail_bytes: u32) -> Content {
        Content {
            workspace_id: WORKSPACE.into(),
            object_id: OBJECT.into(),
            suite: SIGNED_CONTENT_SUITE,
            key: vec![2; 32].into(),
            nonce: vec![3; 16],
            plaintext_size,
            thumbnail_bytes,
            thumbnail_hash: None,
            hashes: None,
        }
    }
    /* The parts of a file as they are stored, and the thumbnail's hash. */
    fn store(content: &Content) -> (Vec<Vec<u8>>, Option<Vec<u8>>) {
        let count = layout_of(content).unwrap().chunk_count;
        let mut parts: Vec<Vec<u8>> = (0..count)
            .map(|index| {
                let plaintext = vec![index as u8 + 1; chunk_length(content.plaintext_size, index) as usize];
                signed_chunk_encrypt(content.clone(), index, plaintext).unwrap()
            })
            .collect();
        if content.thumbnail_bytes == 0 {
            return (parts, None);
        }
        let thumbnail =
            signed_thumbnail_encrypt(content.clone(), vec![9; content.thumbnail_bytes as usize]).unwrap();
        parts.last_mut().unwrap().extend_from_slice(&thumbnail.sealed);
        (parts, Some(thumbnail.hash))
    }

    #[test]
    fn a_chunk_is_bound_to_exactly_what_the_note_names() {
        let expected = format!(r#"["hushos/drive/content",4,"{WORKSPACE}","{OBJECT}",1,2,8388609,8388608]"#);
        assert_eq!(signed_chunk_context(&content(CHUNK_BYTES + 1, 0), 1, 2).unwrap(), expected.as_bytes());
    }

    #[test]
    fn a_file_opens_part_by_part_each_held_to_its_hash() {
        for (size, thumbnail) in
            [(0, 0), (1, 500), (CHUNK_BYTES - 1, 0), (CHUNK_BYTES, 500), (CHUNK_BYTES + 1, 500)]
        {
            let content = content(size, thumbnail);
            let (parts, thumbnail_hash) = store(&content);
            let hashes: Vec<u8> = parts.iter().flat_map(|part| hash(part)).collect();
            let object = StoredObject {
                object_id: OBJECT.into(),
                content_nonce: content.nonce.clone(),
                object_bytes: parts.iter().map(|part| part.len() as u64).sum(),
            };
            assert_eq!(object.object_bytes, layout_of(&content).unwrap().ciphertext_size);
            let root = content_root(object.clone(), hashes.clone()).unwrap();
            let list = CheckedHashes::new(object, hashes, root).unwrap();
            let mut opened = 0;
            for (index, part) in parts.iter().enumerate() {
                let plaintext =
                    signed_chunk_decrypt(content.clone(), &list, index as u64, part.clone()).unwrap();
                assert!(plaintext.iter().all(|byte| *byte == index as u8 + 1));
                opened += plaintext.len() as u64;
            }
            assert_eq!(opened, size);
            if let Some(hash) = thumbnail_hash {
                let last = parts.last().unwrap().clone();
                assert_eq!(signed_thumbnail_decrypt(content, hash, last).unwrap(), vec![9; 500]);
            }
        }
    }

    #[test]
    fn a_chunk_opens_only_as_the_one_it_was_sealed_as() {
        let sealed_as = content(CHUNK_BYTES + 1, 0);
        let (parts, _) = store(&sealed_as);
        // A list in which the part is right at either place, so that it is the place it was sealed for that refuses it.
        let hashes = [hash(&parts[0]), hash(&parts[0])].concat();
        let object = StoredObject {
            object_id: OBJECT.into(),
            content_nonce: sealed_as.nonce.clone(),
            object_bytes: 2 * CHUNK_BYTES,
        };
        let root = content_root(object.clone(), hashes.clone()).unwrap();
        let list = CheckedHashes::new(object, hashes, root).unwrap();
        let open = |content: Content, index| signed_chunk_decrypt(content, &list, index, parts[0].clone());
        assert!(open(sealed_as.clone(), 0).is_ok());
        assert!(open(sealed_as.clone(), 1).is_err());
        assert!(open(sealed_as.clone(), 9).is_err());
        assert!(open(content(CHUNK_BYTES + 2, 0), 0).is_err());
        assert!(open(Content { object_id: OTHER.into(), ..sealed_as.clone() }, 0).is_err());
        assert!(open(Content { workspace_id: OTHER.into(), ..sealed_as.clone() }, 0).is_err());
        // Neither suite's code opens the other's, though they are laid out alike.
        let as_3 = Content { suite: 3, ..sealed_as.clone() };
        assert!(chunk_decrypt(as_3.clone(), 0, parts[0].clone()).is_err());
        assert!(chunk_decrypt(sealed_as, 0, parts[0].clone()).is_err());
        assert!(open(as_3, 0).is_err());
    }

    /* Whoever has the file's key can seal and sign what no app writes. */
    #[test]
    fn a_part_of_another_length_is_refused_though_the_list_has_it() {
        let content = content(CHUNK_BYTES + 1, 0);
        for length in [0, 2] {
            assert!(signed_chunk_encrypt(content.clone(), 1, vec![1; length]).is_err());
        }
        let (parts, _) = store(&content);
        let longer = [&parts[0][..], &[7]].concat();
        let hashes = [hash(&longer), hash(&longer)].concat();
        let object = StoredObject {
            object_id: OBJECT.into(),
            content_nonce: content.nonce.clone(),
            object_bytes: 2 * CHUNK_BYTES,
        };
        let root = content_root(object.clone(), hashes.clone()).unwrap();
        let list = CheckedHashes::new(object, hashes, root).unwrap();
        assert!(signed_chunk_decrypt(content, &list, 0, longer).is_err());
    }

    #[test]
    fn a_thumbnail_is_the_one_in_the_version_not_another_under_the_files_key() {
        let content = content(10, 500);
        let (_, hash) = store(&content);
        let other = signed_thumbnail_encrypt(content.clone(), vec![8; 500]).unwrap();
        assert!(signed_thumbnail_decrypt(content.clone(), hash.unwrap(), other.sealed.clone()).is_err());
        assert!(signed_thumbnail_decrypt(content.clone(), other.hash.clone(), other.sealed).is_ok());
        let short = signed_thumbnail_decrypt(content.clone(), other.hash, vec![0; 100]);
        assert!(matches!(short, Err(CoreError::Changed(_))));
        for length in [0, 499, 501] {
            assert!(signed_thumbnail_encrypt(content.clone(), vec![9; length]).is_err());
        }
    }

    #[test]
    fn the_version_envelope_gives_back_what_was_sealed_at_its_own_place() {
        let record = SignedVersionRecord {
            key: vec![2; 32].into(),
            plaintext_size: 5_000_000_000_000,
            thumbnail_bytes: 500,
            thumbnail_hash: Some(vec![5; 32]),
        };
        let without = SignedVersionRecord { thumbnail_bytes: 0, thumbnail_hash: None, ..record.clone() };
        let seal_at =
            |record: &SignedVersionRecord| signed_version_seal(place(), vec![1; 32], record.clone());
        for record in [&record, &without] {
            let envelope = seal_at(record).unwrap();
            assert_eq!(envelope.len(), 120);
            assert_eq!(&signed_version_open(place(), vec![1; 32], envelope).unwrap(), record);
        }
        let envelope = seal_at(&record).unwrap();
        for elsewhere in [
            VersionContext { workspace_id: OTHER.into(), ..place() },
            VersionContext { node_id: OTHER.into(), ..place() },
            VersionContext { version_id: OTHER.into(), ..place() },
            VersionContext { object_id: OTHER.into(), ..place() },
        ] {
            assert!(signed_version_open(elsewhere, vec![1; 32], envelope.clone()).is_err());
        }
        // What the apps open, what a key change carries, and what a move seals again.
        let same = |opened: ContentKey| {
            assert_eq!((&opened.key, opened.plaintext_size), (&record.key, record.plaintext_size));
            assert_eq!((opened.thumbnail_bytes, &opened.thumbnail_hash), (500, &record.thumbnail_hash));
            opened
        };
        let opened = same(version_open(place(), 4, vec![1; 32], envelope.clone(), None).unwrap());
        for again in [
            version_rekey(place(), 4, vec![1; 32], vec![9; 32], envelope.clone()).unwrap(),
            version_reseal(place(), 4, vec![9; 32], opened).unwrap(),
        ] {
            assert_eq!(again.len(), 120);
            same(version_open(place(), 4, vec![9; 32], again, None).unwrap());
        }
        for suite in [1, 2, 3, 5] {
            assert!(version_open(place(), suite, vec![1; 32], envelope.clone(), Some(1)).is_err());
        }
        for wrong in [
            SignedVersionRecord { thumbnail_hash: None, ..record.clone() },
            SignedVersionRecord { thumbnail_bytes: 0, ..record.clone() },
            SignedVersionRecord { thumbnail_hash: Some(vec![5; 31]), ..record.clone() },
            SignedVersionRecord { thumbnail_bytes: 65_537, ..record.clone() },
            SignedVersionRecord { plaintext_size: MAX_SAFE_INTEGER + 1, ..record.clone() },
            SignedVersionRecord { key: vec![2; 31].into(), ..record },
        ] {
            assert!(seal_at(&wrong).is_err());
        }
    }

    /* Whoever has the file's key can seal any bytes here. */
    #[test]
    fn a_version_record_nobody_would_write_is_refused() {
        let body = [
            vec![2; 32],
            1000u64.to_be_bytes().to_vec(),
            500u32.to_be_bytes().to_vec(),
            vec![5; 32],
            (CHUNK_BYTES as u32).to_be_bytes().to_vec(),
        ]
        .concat();
        let open_with = |offset: usize, bytes: &[u8]| {
            let mut body = body.clone();
            body[offset..offset + bytes.len()].copy_from_slice(bytes);
            let envelope = seal(&[1; 32], &body, &signed_version_context(&place()).unwrap()).unwrap();
            signed_version_open(place(), vec![1; 32], envelope).map(|opened| opened.plaintext_size)
        };
        assert_eq!(open_with(0, &[]).unwrap(), 1000);
        assert!(open_with(76, &(16u32 << 20).to_be_bytes()).is_err(), "another chunk size");
        assert!(open_with(32, &(MAX_SAFE_INTEGER + 1).to_be_bytes()).is_err(), "too large a file");
        assert!(open_with(40, &65_537u32.to_be_bytes()).is_err(), "too long a thumbnail");
        assert!(open_with(40, &[0; 4]).is_err(), "a hash of no thumbnail");
        for other in [&body[..44], &body[..79], &[&body[..], &[0]].concat()] {
            let envelope = seal(&[1; 32], other, &signed_version_context(&place()).unwrap()).unwrap();
            assert!(signed_version_open(place(), vec![1; 32], envelope).is_err(), "{} bytes", other.len());
        }
    }
}
