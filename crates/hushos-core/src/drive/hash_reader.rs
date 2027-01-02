//! The list of a stored file's hashes made from the file itself, where the server has none of it: the way
//! `content_reading.rs` checks a file of content suite 4 without one.

use crate::drive::content_reading::{content_checked, object_of, JudgedRoot};
use crate::drive::content_root::CHUNK_HASH_BYTES;
use crate::drive::drive::{layout_of, Content, ContentLayout, CHUNK_BYTES};
use crate::primitives::bytes::TAG_BYTES;
use crate::primitives::error::{changed, CoreResult};
use sha2_chunks::{Digest as _, Sha256};
use std::sync::{Arc, Mutex, MutexGuard};

struct Reading {
    chunk: Sha256,
    /* How much of the chunk came, and of the whole object. */
    in_chunk: u64,
    taken: u64,
    hashes: Vec<u8>,
}

/// The list of a stored file made from all of it, for a file the server has no list of. Every stored byte in order to
/// `take`, the thumbnail behind the last chunk too, then `finish`. It opens nothing and gives nothing of the file out:
/// what it took is read or fetched again, and [`crate::chunk_decrypt`] and the other readers hold it to the list then,
/// chunk by chunk.
///
/// It holds the hashes alone, 32 bytes for 8 MiB of the file.
///
/// ```
/// use hushos_core::*;
/// # let content = Content { workspace_id: "11111111-1111-4111-8111-111111111111".into(), object_id: "44444444-4444-4444-8444-444444444444".into(), suite: 4, key: random_bytes(32)?.into(), nonce: random_bytes(16)?, plaintext_size: 5, thumbnail_bytes: 0, thumbnail_hash: None, hashes: None };
/// # let stored = signed_chunk_encrypt(content.clone(), 0, b"hello".to_vec())?;
/// # let object = StoredObject { object_id: content.object_id.clone(), content_nonce: content.nonce.clone(), object_bytes: stored.len() as u64 };
/// # let root = content_root(object, chunk_hash(stored.clone()))?;
/// # let statement = VersionStatement { workspace_id: content.workspace_id.clone(), node_id: "22222222-2222-4222-8222-222222222222".into(), version_id: "33333333-3333-4333-8333-333333333333".into(), object_id: content.object_id.clone(), content_suite: 4 };
/// # let record = ServedRecord { statement: RecordStatement::Version { statement, content_root: Some(root) }, key_epoch: None, envelope: b"sealed".to_vec(), signer: None, signature: None, rekey: None };
/// # let keys = TrustedKeys { current: signing_public_key(random_bytes(32)?)?, retired: vec![], seen: false, only_version2: vec![] };
/// # let me = RecordReader { user_id: "00000001-abcd-4abc-8abc-abcdefabcdef".into(), keys, identities: vec![] };
/// # let judged = drive_record_verdicts(me, vec![], vec![record], None).remove(0);
/// # let root = judged.root.unwrap();
/// let reader = HashReader::new(content)?;
/// for piece in stored.chunks(3) {
///     reader.take(piece.to_vec())?;
/// }
/// let content = reader.finish(root)?;
/// assert_eq!(chunk_decrypt(content, 0, stored)?, b"hello");
/// # Ok::<(), CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct HashReader {
    content: Content,
    layout: ContentLayout,
    state: Mutex<Reading>,
}

impl HashReader {
    fn lock(&self) -> MutexGuard<'_, Reading> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl HashReader {
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(content: Content) -> CoreResult<Arc<HashReader>> {
        let layout = layout_of(&content)?;
        object_of(&content, &layout)?;
        // The size is what the file's record says, so the list grows as the bytes come.
        let state = Mutex::new(Reading { chunk: Sha256::new(), in_chunk: 0, taken: 0, hashes: vec![] });
        Ok(Arc::new(HashReader { content, layout, state }))
    }

    /// How many of the stored bytes came: where a read that broke off goes on, from this address or a new one.
    pub fn taken(&self) -> u64 {
        self.lock().taken
    }

    /// The next stored bytes, in a piece of any size. More than the file has are refused, none of them taken.
    pub fn take(&self, piece: Vec<u8>) -> CoreResult<()> {
        let mut state = self.lock();
        if state.taken + piece.len() as u64 > self.layout.ciphertext_size {
            return Err(changed());
        }
        let mut left = &piece[..];
        while !left.is_empty() {
            // The last part runs to the end of the object.
            let last = (state.hashes.len() / CHUNK_HASH_BYTES) as u64 + 1 == self.layout.chunk_count;
            let whole = if last { u64::MAX } else { CHUNK_BYTES + TAG_BYTES as u64 };
            let (part, rest) = left.split_at((whole - state.in_chunk).min(left.len() as u64) as usize);
            state.chunk.update(part);
            state.in_chunk += part.len() as u64;
            state.taken += part.len() as u64;
            if state.in_chunk == whole {
                let hash = state.chunk.finalize_reset();
                state.hashes.extend_from_slice(&hash);
                state.in_chunk = 0;
            }
            left = rest;
        }
        Ok(())
    }

    /// Every byte came: the content with its list, ready to open. Refused with [`crate::CoreError::Changed`] unless
    /// they are the bytes the writer stored. `root` as for [`content_checked`].
    pub fn finish(&self, root: Arc<JudgedRoot>) -> CoreResult<Content> {
        let state = self.lock();
        if state.taken < self.layout.ciphertext_size {
            return Err(changed());
        }
        let last = state.chunk.clone().finalize();
        content_checked(self.content.clone(), [&state.hashes[..], &last].concat(), root)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::content_reading::tests::{signed, whole, Signed, CHUNK};
    use crate::primitives::error::CoreError;

    fn read(file: &Signed, stored: &[u8], step: usize) -> CoreResult<Content> {
        let reader = HashReader::new(file.content.clone())?;
        for piece in stored.chunks(step) {
            reader.take(piece.to_vec())?;
        }
        reader.finish(file.root.clone())
    }

    #[test]
    fn a_file_without_a_list_opens_once_all_of_it_was_read_and_only_as_it_was_read() {
        let file = signed(CHUNK as u64 + 5000, 500);
        let stored = file.parts.concat();
        // Pieces that end off the chunks, on one, and one that holds several.
        for step in [1_000_003, CHUNK + 16, stored.len()] {
            let content = read(&file, &stored, step).unwrap();
            assert!(whole(&content, &file.parts).unwrap() == file.plain, "by {step}");
        }
        for at in [0, CHUNK + 15, CHUNK + 16, stored.len() - 1] {
            let mut changed = stored.clone();
            changed[at] ^= 1;
            assert!(matches!(read(&file, &changed, 1 << 20), Err(CoreError::Changed(_))), "byte {at}");
        }
        let longer = [&stored[..], &[0]].concat();
        for stored in [&stored[..stored.len() - 1], &stored[..CHUNK + 16], &longer] {
            assert!(matches!(read(&file, stored, 1 << 20), Err(CoreError::Changed(_))));
        }
        // More than the file has is refused as it comes: a server that never stops sending is not read for ever.
        let reader = HashReader::new(file.content.clone()).unwrap();
        reader.take(stored.clone()).unwrap();
        assert!(matches!(reader.take(vec![0]), Err(CoreError::Changed(_))));
        assert_eq!(reader.taken(), stored.len() as u64);
        assert!(reader.finish(file.root.clone()).is_ok());
        // It was whole when it was read; what comes the second time isn't.
        let content = read(&file, &stored, 1 << 20).unwrap();
        let mut parts = file.parts.clone();
        parts[1][3] ^= 1;
        assert!(matches!(whole(&content, &parts), Err(CoreError::Changed(_))));
    }
}
