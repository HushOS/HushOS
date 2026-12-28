//! One stored chunk opened in pieces, for a process that can't hold a chunk:
//! iOS ends a Files extension at 20 MB, and a chunk is 8 MB.
//!
//! The same XChaCha20-Poly1305 as [`crate::chunk_decrypt`], with the same
//! rule: nothing is opened before the whole chunk is proven. So the sealed
//! bytes go through twice. First each piece is taken in as it comes from the
//! store (`take`) while the app writes it aside, and `prove` holds the tag
//! against it. Then the app reads them back and `open`s them. What it reads
//! back is proven once more, and the chunk's last piece is given out only
//! after that: bytes that changed in between never make a whole chunk.

use crate::drive::drive::{
    chunk_context, chunk_length, chunk_nonce, chunk_plaintext_len, layout_of, Content,
};
use crate::primitives::bytes::{KEY_BYTES, NONCE_BYTES, TAG_BYTES};
use crate::primitives::error::{input, CoreError, CoreResult};
use chacha20::cipher::{KeyIvInit as _, StreamCipher as _, StreamCipherSeek as _};
use chacha20::XChaCha20;
use poly1305::universal_hash::{KeyInit as _, UniversalHash as _};
use poly1305::Poly1305;
use std::sync::{Arc, Mutex, MutexGuard};
use zeroize::Zeroizing;

const BLOCK: usize = 16;
/// Where the message's keystream begins: the block before it keys the tag.
const FIRST_BLOCK: u64 = 64;

fn damaged() -> CoreError {
    CoreError::Sealed("This file could not be decrypted. It may be damaged.".into())
}

/* The tag over a chunk's context and its ciphertext, taken in order in pieces of any size (chunk_sealing.rs makes it, this file checks it). */
pub(crate) struct ChunkTag {
    mac: Poly1305,
    /* The last bytes that don't fill a block of the tag's yet. */
    spare: Vec<u8>,
    context: u64,
    taken: u64,
}

impl ChunkTag {
    pub(crate) fn update(&mut self, sealed: &[u8]) {
        self.taken += sealed.len() as u64;
        let mut left = sealed;
        if !self.spare.is_empty() {
            let (fill, after) = left.split_at((BLOCK - self.spare.len()).min(left.len()));
            self.spare.extend_from_slice(fill);
            left = after;
        }
        if self.spare.len() == BLOCK {
            self.mac.update_padded(&self.spare);
            self.spare.clear();
        }
        if !left.is_empty() {
            let whole = left.len() - left.len() % BLOCK;
            self.mac.update_padded(&left[..whole]);
            self.spare.extend_from_slice(&left[whole..]);
        }
    }

    fn ended(&self) -> Poly1305 {
        let mut mac = self.mac.clone();
        mac.update_padded(&self.spare);
        let mut lengths = [0u8; BLOCK];
        lengths[..8].copy_from_slice(&self.context.to_le_bytes());
        lengths[8..].copy_from_slice(&self.taken.to_le_bytes());
        mac.update_padded(&lengths);
        mac
    }

    pub(crate) fn finish(&self) -> [u8; TAG_BYTES] {
        self.ended().finalize().into()
    }
}

/* A chunk's keystream, where its first byte takes it, and the tag it keys. */
pub(crate) fn key_stream(
    key: &[u8; KEY_BYTES],
    nonce: &[u8; NONCE_BYTES],
    context: &[u8],
) -> (XChaCha20, ChunkTag) {
    let mut cipher = XChaCha20::new(key.into(), nonce.into());
    let mut tag_key = Zeroizing::new([0u8; KEY_BYTES]);
    cipher.apply_keystream(tag_key.as_mut());
    cipher.seek(FIRST_BLOCK);
    let mut mac = Poly1305::new(tag_key.as_slice().into());
    mac.update_padded(context);
    let tag = ChunkTag { mac, spare: Vec::with_capacity(BLOCK), context: context.len() as u64, taken: 0 };
    (cipher, tag)
}

/* One time through the sealed bytes, in order, in pieces of any size. */
struct Pass {
    cipher: XChaCha20,
    sum: ChunkTag,
    /* How long the chunk's ciphertext is without its tag, and how much of it came. */
    length: u64,
    taken: u64,
    tag: Vec<u8>,
    /* Only the last chunk may have something behind it: the thumbnail. */
    last: bool,
    surplus: bool,
}

impl Pass {
    fn new(
        key: &[u8; KEY_BYTES],
        nonce: &[u8; NONCE_BYTES],
        context: &[u8],
        length: u64,
        last: bool,
    ) -> Pass {
        let (cipher, sum) = key_stream(key, nonce, context);
        Pass { cipher, sum, length, taken: 0, tag: Vec::with_capacity(TAG_BYTES), last, surplus: false }
    }

    /* The piece's bytes of ciphertext; the tag's are kept, and what is behind it is passed over. */
    fn take<'a>(&mut self, piece: &'a [u8]) -> &'a [u8] {
        let (sealed, rest) = piece.split_at((self.length - self.taken).min(piece.len() as u64) as usize);
        self.taken += sealed.len() as u64;
        self.sum.update(sealed);
        let missing = (TAG_BYTES - self.tag.len()).min(rest.len());
        self.tag.extend_from_slice(&rest[..missing]);
        self.surplus |= rest.len() > missing;
        sealed
    }

    fn prove(&self) -> CoreResult<()> {
        // Its bytes are taken last: a whole tag has the whole ciphertext before it.
        if self.tag.len() < TAG_BYTES || (self.surplus && !self.last) {
            return Err(damaged());
        }
        self.sum.ended().verify(self.tag.as_slice().into()).map_err(|_| damaged())
    }
}

fn lock(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

enum State {
    Taking(Pass),
    /* `held`: the file's last bytes in the chunk, until the tag behind them (and any padding) proves them again. */
    Opening { pass: Pass, held: Zeroizing<Vec<u8>> },
    Ended,
}

/// One chunk of a stored file, opened in pieces. In order: every sealed piece
/// to `take`, then `prove`, then the same bytes again to `open`.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct ChunkOpener {
    key: Zeroizing<[u8; KEY_BYTES]>,
    nonce: [u8; NONCE_BYTES],
    context: Vec<u8>,
    /* The ciphertext without its tag, and the file's bytes in it: the rest is padding. */
    length: u64,
    file: u64,
    last: bool,
    state: Mutex<State>,
}

impl ChunkOpener {
    fn pass(&self) -> Pass {
        Pass::new(&self.key, &self.nonce, &self.context, self.length, self.last)
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl ChunkOpener {
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(content: Content, index: u64) -> CoreResult<Arc<ChunkOpener>> {
        let layout = layout_of(&content)?;
        if index >= layout.chunk_count {
            return Err(input("chunk index is past the end"));
        }
        let nonce = chunk_nonce(&content, index)?;
        let mut key = Zeroizing::new([0u8; KEY_BYTES]);
        key.copy_from_slice(&content.key);
        let context = chunk_context(&content, index, layout.chunk_count);
        let length = chunk_plaintext_len(layout.content_length, index);
        let last = index + 1 == layout.chunk_count;
        let state = Mutex::new(State::Taking(Pass::new(&key, &nonce, &context, length, last)));
        let file = chunk_length(content.plaintext_size, index);
        Ok(Arc::new(ChunkOpener { key, nonce, context, length, file, last, state }))
    }

    /// How many of the chunk's stored bytes are read back to `open`: the
    /// ciphertext and its tag, without the thumbnail behind the last chunk.
    pub fn sealed_length(&self) -> u64 {
        self.length + TAG_BYTES as u64
    }

    /// The next piece as it came from the store.
    pub fn take(&self, piece: Vec<u8>) -> CoreResult<()> {
        match &mut *lock(&self.state) {
            State::Taking(pass) => {
                pass.take(&piece);
                Ok(())
            }
            _ => Err(input("The chunk was proven already.")),
        }
    }

    /// Every piece came: refused unless they are the chunk that was sealed.
    pub fn prove(&self) -> CoreResult<()> {
        let mut state = lock(&self.state);
        let State::Taking(pass) = std::mem::replace(&mut *state, State::Ended) else {
            return Err(input("The chunk was proven already."));
        };
        pass.prove()?;
        *state = State::Opening { pass: self.pass(), held: Zeroizing::new(vec![]) };
        Ok(())
    }

    /// The next of the same bytes, read back: the file's bytes in them. None
    /// for padding, nor for the chunk's last bytes before its tag came again.
    pub fn open(&self, piece: Vec<u8>) -> CoreResult<Vec<u8>> {
        let mut state = lock(&self.state);
        let State::Opening { pass, held } = &mut *state else {
            return Err(input("The chunk isn't proven."));
        };
        let start = pass.taken;
        let mut opened = pass.take(&piece).to_vec();
        pass.cipher.apply_keystream(&mut opened);
        opened.truncate(self.file.saturating_sub(start).min(opened.len() as u64) as usize);
        if pass.taken < self.file {
            return Ok(opened);
        }
        held.append(&mut opened);
        if pass.tag.len() < TAG_BYTES {
            return Ok(vec![]);
        }
        let proven = pass.prove().map(|()| std::mem::take(&mut **held));
        *state = State::Ended;
        proven
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::drive::{chunk_decrypt, chunk_encrypt, content_layout, CHUNK_BYTES};
    use crate::primitives::bytes::random;

    fn content(suite: u32, size: u64) -> Content {
        Content {
            workspace_id: "11111111-1111-4111-8111-111111111111".into(),
            object_id: "66666666-6666-4666-8666-666666666666".into(),
            suite,
            key: random(32).into(),
            nonce: random(16),
            plaintext_size: size,
            thumbnail_bytes: 0,
        }
    }

    fn sealed(content: &Content, index: u64) -> (Vec<u8>, Vec<u8>) {
        let plain = random(chunk_length(content.plaintext_size, index) as usize);
        (chunk_encrypt(content.clone(), index, plain.clone()).unwrap(), plain)
    }

    fn take_all(opener: &ChunkOpener, bytes: &[u8], step: usize) -> CoreResult<()> {
        for piece in bytes.chunks(step) {
            opener.take(piece.to_vec())?;
        }
        opener.prove()
    }

    fn open_all(opener: &ChunkOpener, bytes: &[u8], step: usize) -> (Vec<u8>, CoreResult<()>) {
        let mut out = vec![];
        for piece in bytes[..opener.sealed_length() as usize].chunks(step) {
            match opener.open(piece.to_vec()) {
                Ok(more) => out.extend_from_slice(&more),
                Err(error) => return (out, Err(error)),
            }
        }
        (out, Ok(()))
    }

    /* What `chunk_encrypt` sealed, whatever the pieces: on and off the tag's blocks, the tag cut in two, padding, nothing at all. */
    #[test]
    fn pieces_of_any_size_open_to_the_chunk_that_was_sealed() {
        for suite in [2, 3] {
            for size in [0, 1, 15, 16, 17, 256, 5000, 70_000] {
                let content = content(suite, size);
                let (mut bytes, plain) = sealed(&content, 0);
                bytes.extend_from_slice(b"the thumbnail behind it");
                for step in [1, 7, 16, 100, 4096, 1 << 20] {
                    if step < 100 && size > 5000 {
                        continue;
                    }
                    let opener = ChunkOpener::new(content.clone(), 0).unwrap();
                    take_all(&opener, &bytes, step).unwrap();
                    let (out, end) = open_all(&opener, &bytes, step);
                    assert!(end.is_ok() && out == plain, "suite {suite}, {size} bytes by {step}");
                }
            }
        }
        // A chunk in the middle, and the one after it that is mostly padding.
        let content = content(3, CHUNK_BYTES + 3);
        for index in 0..content_layout(3, CHUNK_BYTES + 3, 0).unwrap().chunk_count {
            let (bytes, plain) = sealed(&content, index);
            let opener = ChunkOpener::new(content.clone(), index).unwrap();
            take_all(&opener, &bytes, 100_003).unwrap();
            let (out, end) = open_all(&opener, &bytes, 256 << 10);
            assert!(end.is_ok() && out == plain, "chunk {index}");
            // Only the last may have a thumbnail behind it, as in one go.
            let long = [&bytes[..], b"more"].concat();
            let opener = ChunkOpener::new(content.clone(), index).unwrap();
            let last = chunk_decrypt(content.clone(), index, long.clone()).is_ok();
            assert_eq!(take_all(&opener, &long, 256 << 10).is_ok(), last, "chunk {index}");
            assert_eq!(last, index == 1);
        }
    }

    /* Fails if a chunk that was changed, cut short, or is another one's is proven, or if anything opens unproven. */
    #[test]
    fn nothing_opens_unless_the_whole_chunk_is_the_sealed_one() {
        let content = content(3, 5000);
        let (bytes, _) = sealed(&content, 0);
        let refused = |bytes: &[u8], content: &Content| {
            let opener = ChunkOpener::new(content.clone(), 0).unwrap();
            assert!(opener.open(bytes[..16].to_vec()).is_err(), "opened before it was proven");
            assert!(matches!(take_all(&opener, bytes, 1000), Err(CoreError::Sealed(_))));
            assert!(opener.open(bytes[..16].to_vec()).is_err(), "opened though it was refused");
        };
        for at in [0, 2500, bytes.len() - 17, bytes.len() - 16, bytes.len() - 1] {
            let mut changed = bytes.clone();
            changed[at] ^= 1;
            refused(&changed, &content);
        }
        for cut in [16, bytes.len() - 16, bytes.len() - 1] {
            refused(&bytes[..cut], &content);
        }
        refused(&bytes, &Content { plaintext_size: 5001, ..content.clone() });
        refused(
            &bytes,
            &Content { object_id: "77777777-7777-4777-8777-777777777777".into(), ..content.clone() },
        );
        assert!(ChunkOpener::new(content.clone(), 1).is_err());
    }

    /* The bytes set aside changed after they were proven: the chunk never comes out whole. */
    #[test]
    fn bytes_that_changed_after_the_proof_never_make_a_whole_chunk() {
        let content = content(3, 5000);
        let (bytes, _) = sealed(&content, 0);
        for at in [0, 4999, opener_length(&content) - 1] {
            let opener = ChunkOpener::new(content.clone(), 0).unwrap();
            take_all(&opener, &bytes, 1000).unwrap();
            let mut changed = bytes.clone();
            changed[at] ^= 1;
            let (_, end) = open_all(&opener, &changed, 1 << 20);
            assert!(matches!(end, Err(CoreError::Sealed(_))), "byte {at}");
        }
        // In small pieces, without padding and with a lot of it: the file's last bytes are missing.
        for whole in [self::content(2, 4096), self::content(3, 4097)] {
            let (bytes, plain) = sealed(&whole, 0);
            let opener = ChunkOpener::new(whole, 0).unwrap();
            take_all(&opener, &bytes, 1000).unwrap();
            let mut changed = bytes.clone();
            changed[0] ^= 1;
            let (out, end) = open_all(&opener, &changed, 100);
            assert!(end.is_err() && out.len() < plain.len());
        }
    }

    fn opener_length(content: &Content) -> usize {
        ChunkOpener::new(content.clone(), 0).unwrap().sealed_length() as usize
    }
}
