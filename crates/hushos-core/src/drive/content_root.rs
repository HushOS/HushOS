//! The hash of a stored file (`docs/identity-v3-design.md`, section 5), twin of the web's `content-root.ts`: one
//! SHA-256 for each sealed chunk, kept beside the object, and a root over their list that the writer signs with the
//! version.
//!
//! ```text
//! leaf_i = sha256(sealed chunk i), the last one of everything to the end of
//!          the object, so of the thumbnail behind the last chunk too
//! root   = sha256(["hushos/drive/content-root", 1, objectId, contentNonce,
//!          chunkBytes, n, objectBytes, sha256(leaf_0 ... leaf_(n-1))])
//! ```
//!
//! It is over the sealed bytes, so it takes no key to work out and says nothing about the contents.

use crate::drive::drive::{context_id, CHUNK_BYTES, CONTENT_NONCE_BYTES, THUMBNAIL_MAX_BYTES};
use crate::primitives::bytes::{encode, expect_len, TAG_BYTES};
use crate::primitives::envelope::context;
use crate::primitives::error::{changed, input, CoreResult};
use crate::primitives::signatures::{digest, MAX_SAFE_INTEGER};
use serde_json::json;
use sha2_chunks::{Digest as _, Sha256};

pub(crate) const CHUNK_HASH_BYTES: usize = 32;

/// An object as the server's row has it: nothing here is secret.
#[derive(Debug, Clone)]
pub struct StoredObject {
    pub object_id: String,
    pub content_nonce: Vec<u8>,
    pub object_bytes: u64,
}

pub(crate) fn hash(part: &[u8]) -> [u8; CHUNK_HASH_BYTES] {
    Sha256::digest(part).into()
}

/// The hash of one part as it is stored: a sealed chunk, the last with the thumbnail behind it.
pub fn chunk_hash(part: Vec<u8>) -> Vec<u8> {
    hash(&part).to_vec()
}

/*
 * Whether an object of `chunks` chunks can be `bytes` long: every part but the last is a full chunk and its tag, and
 * the last holds at least a tag (one byte more unless it is the only one) and at most a full chunk and thumbnail.
 */
fn fits(bytes: u64, chunks: u64) -> bool {
    let tag = TAG_BYTES as u64;
    let Some(before) = chunks.checked_sub(1).and_then(|full| full.checked_mul(CHUNK_BYTES + tag)) else {
        return false;
    };
    let least = if chunks == 1 { tag } else { tag + 1 };
    let most = CHUNK_BYTES + tag + THUMBNAIL_MAX_BYTES as u64 + tag;
    bytes <= MAX_SAFE_INTEGER && bytes.checked_sub(before).is_some_and(|last| (least..=most).contains(&last))
}

/// The root of an object from its whole list, 32 bytes a chunk, or a refusal where the list can't be this object's.
pub fn content_root(object: StoredObject, hashes: Vec<u8>) -> CoreResult<String> {
    root(&object, &hashes)
}

fn root(object: &StoredObject, hashes: &[u8]) -> CoreResult<String> {
    let chunks = (hashes.len() / CHUNK_HASH_BYTES) as u64;
    if !hashes.len().is_multiple_of(CHUNK_HASH_BYTES) || !fits(object.object_bytes, chunks) {
        return Err(input("Invalid file size."));
    }
    expect_len("content nonce", &object.content_nonce, CONTENT_NONCE_BYTES)?;
    Ok(digest(&context(&[
        json!("hushos/drive/content-root"),
        json!(1),
        json!(context_id(&object.object_id, "object id")?),
        json!(encode(&object.content_nonce)),
        json!(CHUNK_BYTES),
        json!(chunks),
        json!(object.object_bytes),
        json!(digest(hashes)),
    ])))
}

/// The list as a reader may use it: held to the root the version's signature covers, once, before any chunk is opened
/// by it. The apps get one inside a [`crate::Content`] and hand it back there ([`crate::content_checked`]).
#[derive(Debug)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct CheckedHashes {
    object: StoredObject,
    list: Vec<u8>,
}

impl CheckedHashes {
    pub fn new(object: StoredObject, hashes: Vec<u8>, content_root: String) -> CoreResult<CheckedHashes> {
        if root(&object, &hashes).is_ok_and(|found| found == content_root) {
            return Ok(CheckedHashes { object, list: hashes });
        }
        Err(changed())
    }

    /// Whether it is the list of `object`, in `chunks` chunks.
    pub(crate) fn is_of(&self, object: &StoredObject, chunks: u64) -> bool {
        self.object.object_id.eq_ignore_ascii_case(&object.object_id)
            && self.object.content_nonce == object.content_nonce
            && self.object.object_bytes == object.object_bytes
            && (self.list.len() / CHUNK_HASH_BYTES) as u64 == chunks
    }

    /// The hash of chunk `index` as its writer stored it.
    pub(crate) fn at(&self, index: u64) -> Option<&[u8; CHUNK_HASH_BYTES]> {
        self.list.as_chunks().0.get(usize::try_from(index).ok()?)
    }

    /// Whether `part` is chunk `index` as its writer stored it.
    pub(crate) fn holds(&self, index: u64, part: &[u8]) -> bool {
        self.at(index) == Some(&hash(part))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn object(bytes: u64) -> StoredObject {
        StoredObject {
            object_id: "44444444-4444-4444-8444-444444444444".into(),
            content_nonce: vec![3; 16],
            object_bytes: bytes,
        }
    }

    #[test]
    fn a_list_counts_for_the_object_it_was_signed_for_alone() {
        let hashes = [hash(b"one"), hash(b"two")].concat();
        let signed = object(CHUNK_BYTES + 16 + 500);
        let root = content_root(signed.clone(), hashes.clone()).unwrap();
        let list = CheckedHashes::new(signed.clone(), hashes.clone(), root.clone()).unwrap();
        assert!(list.holds(0, b"one") && list.holds(1, b"two"));
        assert!(!list.holds(1, b"one") && !list.holds(2, b"one") && !list.holds(u64::MAX, b"one"));

        let mut flipped = hashes.clone();
        flipped[40] ^= 1;
        let nonce = StoredObject { content_nonce: vec![4; 16], ..signed.clone() };
        let other =
            StoredObject { object_id: "33333333-3333-4333-8333-333333333333".into(), ..signed.clone() };
        let shorter = object(signed.object_bytes - 1);
        for (object, list) in [
            (signed.clone(), flipped),
            (signed.clone(), [&hashes[32..], &hashes[..32]].concat()),
            (signed, hashes[..32].to_vec()),
            (nonce, hashes.clone()),
            (other, hashes.clone()),
            (shorter, hashes),
        ] {
            assert!(CheckedHashes::new(object, list, root.clone()).is_err());
        }
    }

    #[test]
    fn an_object_has_the_chunks_its_length_needs() {
        let full = CHUNK_BYTES + 16;
        for (bytes, chunks, fit) in [
            (0, 0, false),
            (15, 1, false),
            (16, 1, true),
            (full + 65_536 + 16, 1, true),
            (full + 65_536 + 17, 1, false),
            (full + 16, 2, false),
            (full + 17, 2, true),
            // Ten terabytes, and one chunk too few.
            (10 * (1 << 40), 1_310_718, true),
            (10 * (1 << 40), 1_310_717, false),
            (MAX_SAFE_INTEGER + 1, (MAX_SAFE_INTEGER + 1).div_ceil(full), false),
        ] {
            assert_eq!(fits(bytes, chunks), fit, "{bytes} bytes in {chunks}");
        }
        assert!(content_root(object(100), vec![0; 32]).is_ok());
        assert!(content_root(object(100), vec![0; 40]).is_err());
        assert!(content_root(object(100), vec![0; 64]).is_err());
        assert!(content_root(object(100), vec![]).is_err());
        let longer = StoredObject { content_nonce: vec![3; 24], ..object(100) };
        assert!(content_root(longer, vec![0; 32]).is_err());
    }
}
