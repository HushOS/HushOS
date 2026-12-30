//! One chunk of a file sealed in pieces, for a process that can't hold a
//! chunk: the twin of `chunk_opening.rs`, byte for byte what
//! [`crate::chunk_encrypt`] seals in one go.
//!
//! A chunk's nonce is its content's and its index, so a chunk may be sealed
//! once: sealed again from a source that changed meanwhile, two plaintexts
//! would share a keystream. A sealer therefore only goes forward, and the app
//! keeps the sealed bytes and sends those again, never the source's.

use crate::drive::chunk_opening::{key_stream, ChunkTag};
use crate::drive::drive::{
    chunk_context, chunk_length, chunk_nonce, chunk_plaintext_len, sealing_layout, Content,
};
use crate::primitives::bytes::KEY_BYTES;
use crate::primitives::error::{input, CoreError, CoreResult};
use chacha20::cipher::StreamCipher as _;
use chacha20::XChaCha20;
use std::sync::{Arc, Mutex, MutexGuard};
use zeroize::Zeroizing;

/// The most of a chunk's padding given out at once.
const PIECE: u64 = 256 << 10;

/* A chunk on its way through its cipher, in whichever suite: `context` is the suite's own. */
pub(crate) struct Sealing {
    cipher: XChaCha20,
    tag: ChunkTag,
    /* What is still to come: of the file's bytes, of the padding behind them, and the tag. */
    file: u64,
    padding: u64,
    ended: bool,
}

impl Sealing {
    pub(crate) fn new(
        content: &Content,
        index: u64,
        content_length: u64,
        context: &[u8],
    ) -> CoreResult<Self> {
        let nonce = chunk_nonce(content, index)?;
        let mut key = Zeroizing::new([0u8; KEY_BYTES]);
        key.copy_from_slice(&content.key);
        let (cipher, tag) = key_stream(&key, &nonce, context);
        let file = chunk_length(content.plaintext_size, index);
        let padding = chunk_plaintext_len(content_length, index) - file;
        Ok(Sealing { cipher, tag, file, padding, ended: false })
    }

    /* `piece` is sealed where it lies. False, and nothing is done, where the chunk has fewer bytes of the file left. */
    pub(crate) fn seal(&mut self, piece: &mut [u8]) -> bool {
        let Some(left) = self.file.checked_sub(piece.len() as u64) else {
            return false;
        };
        self.file = left;
        self.through(piece);
        true
    }

    /* The padding, a piece at a time, then the tag, then nothing. None while bytes of the file are missing. */
    pub(crate) fn rest(&mut self) -> Option<Vec<u8>> {
        if self.file > 0 {
            return None;
        }
        if self.padding > 0 {
            let mut next = vec![0; self.padding.min(PIECE) as usize];
            self.padding -= next.len() as u64;
            self.through(&mut next);
            return Some(next);
        }
        Some(if std::mem::replace(&mut self.ended, true) { vec![] } else { self.tag.finish().to_vec() })
    }

    fn through(&mut self, piece: &mut [u8]) {
        self.cipher.apply_keystream(piece);
        self.tag.update(piece);
    }
}

/// One chunk of a file, sealed in pieces. In order: the file's bytes in the
/// chunk to `seal`, in pieces of any size, then `rest` until it gives nothing.
///
/// ```
/// use hushos_core::{chunk_encrypt, content_suite, random_bytes, ChunkSealer, Content};
/// let file: Vec<u8> = (0..600_000u32).map(|n| (n % 251) as u8).collect();
/// let content = Content {
///     workspace_id: "11111111-1111-4111-8111-111111111111".into(),
///     object_id: "66666666-6666-4666-8666-666666666666".into(),
///     suite: content_suite(),
///     key: random_bytes(32)?.into(),
///     nonce: random_bytes(16)?,
///     plaintext_size: file.len() as u64,
///     thumbnail_bytes: 0,
///     thumbnail_hash: None,
///     hashes: None,
/// };
/// let sealer = ChunkSealer::new(content.clone(), 0)?;
/// let mut stored = vec![];
/// for piece in file.chunks(256 << 10) {
///     stored.extend(sealer.seal(piece.to_vec())?);
/// }
/// // The file's bytes alone are no chunk yet: the padding and the tag come behind them.
/// loop {
///     let more = sealer.rest()?;
///     if more.is_empty() {
///         break;
///     }
///     stored.extend(more);
/// }
/// assert_eq!(stored, chunk_encrypt(content, 0, file)?);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct ChunkSealer {
    state: Mutex<Sealing>,
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl ChunkSealer {
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(content: Content, index: u64) -> CoreResult<Arc<ChunkSealer>> {
        let layout = sealing_layout(&content)?;
        if index >= layout.chunk_count {
            return Err(input("chunk index is past the end"));
        }
        let context = chunk_context(&content, index, layout.chunk_count);
        let state = Mutex::new(Sealing::new(&content, index, layout.content_length, &context)?);
        Ok(Arc::new(ChunkSealer { state }))
    }

    /// The next of the file's bytes in the chunk, sealed.
    pub fn seal(&self, mut piece: Vec<u8>) -> CoreResult<Vec<u8>> {
        if self.lock().seal(&mut piece) {
            return Ok(piece);
        }
        Err(wrong_length())
    }

    /// What is stored behind the file's bytes: the padding, a piece at a time,
    /// then the tag, then nothing. Refused while bytes of the file are missing.
    pub fn rest(&self) -> CoreResult<Vec<u8>> {
        self.lock().rest().ok_or_else(wrong_length)
    }
}

impl ChunkSealer {
    fn lock(&self) -> MutexGuard<'_, Sealing> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn wrong_length() -> CoreError {
    input("the chunk does not have the length its index requires")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::drive::{chunk_encrypt, content_layout, CHUNK_BYTES};
    use crate::primitives::bytes::random;

    fn content(suite: u32, size: u64) -> Content {
        Content {
            workspace_id: "11111111-1111-4111-8111-111111111111".into(),
            object_id: "66666666-6666-4666-8666-666666666666".into(),
            suite,
            key: random(32).into(),
            nonce: random(16),
            plaintext_size: size,
            thumbnail_bytes: 9,
            thumbnail_hash: None,
            hashes: None,
        }
    }

    fn in_pieces(content: &Content, index: u64, plain: &[u8], step: usize) -> Vec<u8> {
        let sealer = ChunkSealer::new(content.clone(), index).unwrap();
        let mut out = vec![];
        for piece in plain.chunks(step) {
            out.extend(sealer.seal(piece.to_vec()).unwrap());
        }
        // A chunk of padding, the tag, and nothing.
        for _ in 0..CHUNK_BYTES / PIECE + 2 {
            let more = sealer.rest().unwrap();
            assert!(more.len() <= 256 << 10, "a chunk of padding came at once");
            if more.is_empty() {
                return out;
            }
            out.extend(more);
        }
        panic!("it never ends");
    }

    /* On and off the tag's blocks, with padding and without, and nothing at all. */
    #[test]
    fn pieces_of_any_size_seal_to_what_one_go_seals() {
        for suite in [2, 3] {
            for size in [0, 1, 15, 16, 17, 256, 5000, 70_000] {
                let content = content(suite, size);
                let plain = random(size as usize);
                let whole = chunk_encrypt(content.clone(), 0, plain.clone()).unwrap();
                for step in [1, 7, 16, 100, 4096, 1 << 20] {
                    if step < 100 && size > 5000 {
                        continue;
                    }
                    assert!(
                        in_pieces(&content, 0, &plain, step) == whole,
                        "suite {suite}, {size} bytes by {step}"
                    );
                }
            }
        }
        // A whole chunk, and the ones behind it that are mostly or only padding.
        for size in [CHUNK_BYTES + 3, 40 * CHUNK_BYTES] {
            let content = content(3, size);
            let count = content_layout(3, size, 9).unwrap().chunk_count;
            for index in [0, count - 1] {
                let plain = random(chunk_length(size, index) as usize);
                let whole = chunk_encrypt(content.clone(), index, plain.clone()).unwrap();
                assert!(in_pieces(&content, index, &plain, 256 << 10) == whole, "chunk {index} of {size}");
            }
        }
    }

    /* Fails if a chunk could end short or run long: its nonce is used up, and the store would have a file nobody opens. */
    #[test]
    fn a_chunk_ends_only_with_every_byte_of_the_file_in_it() {
        let content = content(3, 5000);
        let sealer = ChunkSealer::new(content.clone(), 0).unwrap();
        let plain = random(5000);
        let mut out = sealer.seal(plain[..4999].to_vec()).unwrap();
        assert!(sealer.rest().is_err(), "a byte is missing");
        assert!(sealer.seal(vec![1, 2]).is_err(), "a byte too many");
        out.extend(sealer.seal(plain[4999..].to_vec()).unwrap());
        // The padding, then the tag.
        for _ in 0..2 {
            out.extend(sealer.rest().unwrap());
        }
        assert!(sealer.seal(vec![1]).is_err() && sealer.rest().unwrap().is_empty());
        assert_eq!(out, chunk_encrypt(content.clone(), 0, plain).unwrap(), "what was refused left its mark");
        assert!(ChunkSealer::new(content, 1).is_err());
    }
}
