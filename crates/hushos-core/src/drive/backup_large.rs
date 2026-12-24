//! A video too large to be copied and sealed in one go (docs/photos-design.md 3.8). Its parts are read
//! straight from the phone's library, some now and others on another day, and the library may hand over
//! other bytes by then. A part's nonce is fixed by its number, so other bytes sealed for the same part
//! would use one key and nonce twice. So the phone keeps the SHA-256 of every part from the one reading
//! that said what the video is, and [`LargeBackup`] seals no part whose bytes have another. The small
//! picture is under the same rule and could come out otherwise the next time it is made, so it is kept
//! itself.
//!
//! What is kept: `[1][24-byte nonce][XChaCha20-Poly1305]`, under HKDF-SHA-256 of the account key (salt
//! 32 zero bytes) with the info `["hushos/waiting-parts/v1",userId]`, bound to
//! `["hushos/waiting-parts",1,userId,workspaceId,versionId]`. Plaintext: the hashes in order, 32 bytes
//! each, then the small picture. How many there are of each follows from the photo's own record
//! ([`crate::waiting_photo_seal`]), without which nothing here opens. Neither a list somebody else
//! wrote, nor another video's, can lead to a part being sealed.

use crate::drive::backup_waiting::{waiting_photo_open, WaitingKey, WaitingPhoto, WaitingPlace};
use crate::drive::drive::{
    chunk_encrypt, content_layout, thumbnail_encrypt, Content, ContentLayout, CHUNK_BYTES,
};
use crate::primitives::bytes::TAG_BYTES;
use crate::primitives::error::{input, CoreError, CoreResult};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use zeroize::Zeroizing;

const HASH_BYTES: usize = 32;
/// A file over this goes in parts, straight from the library.
const LARGE_BYTES: u64 = 64 << 20;
/// What stays free on the phone whatever is sent.
const SPARE_BYTES: u64 = 100 << 20;
const WAVE_BYTES: (u64, u64) = (128 << 20, 1 << 30);

/// Whether a file is sent part by part, without a copy of it on the phone.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn backup_is_large(size: u64) -> bool {
    size > LARGE_BYTES
}

/// How many parts are sealed ahead and handed to the system at once, of the `left` still to be sent, on
/// a phone with `free` bytes: a quarter of what may be used, at least 128 MB and at most 1 GB. 0: there
/// is no room even for the least.
///
/// ```
/// use hushos_core::backup_wave;
///
/// let (mb, gb) = (1u64 << 20, 1u64 << 30);
/// // 100 MB stay free.
/// assert_eq!(backup_wave(100 * mb + 2 * gb, 640), 64);
/// assert_eq!(backup_wave(100 * mb + 200 * mb, 640), 16);
/// assert_eq!(backup_wave(100 * mb + 100 * mb, 640), 0);
/// assert_eq!(backup_wave(100 * gb, 640), 128);
/// // The last ones need no more than they take.
/// assert_eq!(backup_wave(100 * mb + 50 * mb, 3), 3);
/// assert_eq!(backup_wave(0, 640), 0);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn backup_wave(free: u64, left: u64) -> u64 {
    let room = free.saturating_sub(SPARE_BYTES);
    let most = (room / 4).clamp(WAVE_BYTES.0, WAVE_BYTES.1) / CHUNK_BYTES;
    let parts = most.min(left);
    // The small picture and its tag lie behind the last part.
    let takes = parts * (CHUNK_BYTES + TAG_BYTES as u64) + (64 << 10) + TAG_BYTES as u64;
    if takes <= room {
        parts
    } else {
        0
    }
}

/// What seals the parts of one large video, each only as it was first read.
///
/// ```
/// use hushos_core::{content_layout, content_new, random_bytes, waiting_photo_seal, LargeBackup, NodeMetadata, WaitingPhoto, WaitingPlace};
/// use sha2::{Digest, Sha256};
/// let at = WaitingPlace {
///     user_id: "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b".into(),
///     workspace_id: "11111111-1111-4111-8111-111111111111".into(),
///     version_id: "44444444-4444-4444-8444-444444444444".into(),
/// };
/// let (key, picture) = (random_bytes(32)?, vec![7u8; 900]);
/// let (first, last) = (vec![1u8; 8 << 20], vec![2u8; 100]);
/// let photo = WaitingPhoto {
///     content: content_new(at.workspace_id.clone(), (8 << 20) + 100, 900)?,
///     metadata: NodeMetadata { name: "IMG_1.MOV".into(), mime: None, size: None, modified: None, attributes: Default::default() },
/// };
/// let hashes = [Sha256::digest(&first), Sha256::digest(&last)].concat();
/// let video = LargeBackup::new(photo.clone(), hashes.clone(), Some(picture.clone()))?;
/// let sealed = [video.part(0, first.clone())?.unwrap(), video.part(1, last.clone())?.unwrap()].concat();
/// assert_eq!(sealed.len() as u64, content_layout(photo.content.suite, (8 << 20) + 100, 900)?.ciphertext_size);
///
/// // On another day, from what the phone kept: the very same bytes.
/// let kept = (waiting_photo_seal(key.clone(), at.clone(), photo.clone())?, video.kept(key.clone(), at.clone())?);
/// let again = LargeBackup::open(key.clone(), at.clone(), kept.0.clone(), kept.1.clone())?;
/// assert_eq!([again.part(0, first.clone())?.unwrap(), again.part(1, last.clone())?.unwrap()].concat(), sealed);
///
/// // Cut or edited since: nothing is sealed of what is there now.
/// let mut other = last.clone();
/// other[99] ^= 1;
/// assert!(again.part(1, other)?.is_none());
/// assert!(again.part(1, vec![2; 50])?.is_none());
/// assert!(again.part(0, last)?.is_none());
/// assert!(again.part(2, vec![]).is_err(), "past the end");
///
/// // Neither with another key, nor as another video's, nor once a byte of it changed.
/// assert!(LargeBackup::open(random_bytes(32)?, at.clone(), kept.0.clone(), kept.1.clone()).is_err());
/// let elsewhere = WaitingPlace { version_id: "55555555-5555-4555-8555-555555555555".into(), ..at.clone() };
/// let theirs = video.kept(key.clone(), elsewhere)?;
/// assert!(LargeBackup::open(key.clone(), at.clone(), kept.0.clone(), theirs).is_err());
/// for at_byte in [0, 1, kept.1.len() - 1] {
///     let mut changed = kept.1.clone();
///     changed[at_byte] ^= 1;
///     assert!(LargeBackup::open(key.clone(), at.clone(), kept.0.clone(), changed).is_err());
/// }
/// // A hash or a small picture that is missing.
/// assert!(LargeBackup::new(photo.clone(), hashes[..32].to_vec(), Some(picture)).is_err());
/// assert!(LargeBackup::new(photo, hashes, None).is_err());
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct LargeBackup {
    photo: WaitingPhoto,
    layout: ContentLayout,
    hashes: Vec<u8>,
    thumbnail: Option<Vec<u8>>,
}

impl std::fmt::Debug for LargeBackup {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LargeBackup").field("content", &self.photo.content).finish_non_exhaustive()
    }
}

/* An empty file is one part too. */
fn hashes_of(content: &Content) -> usize {
    content.plaintext_size.div_ceil(CHUNK_BYTES).max(1) as usize * HASH_BYTES
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl LargeBackup {
    /// `hashes`: the SHA-256 of each part of the file as it was read once, one after the other.
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(photo: WaitingPhoto, hashes: Vec<u8>, thumbnail: Option<Vec<u8>>) -> CoreResult<Arc<Self>> {
        let content = &photo.content;
        if hashes.len() != hashes_of(content)
            || thumbnail.as_ref().map_or(0, Vec::len) as u64 != content.thumbnail_bytes as u64
        {
            return Err(input("These aren't the parts of this file."));
        }
        let layout = content_layout(content.suite, content.plaintext_size, content.thumbnail_bytes)?;
        Ok(Arc::new(Self { photo, layout, hashes, thumbnail }))
    }

    /// From what the phone keeps of it: `photo` of [`crate::waiting_photo_seal`], `parts` of [`Self::kept`].
    /// An error as [`crate::waiting_photo_open`]'s: the video goes from its beginning.
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn open(
        account_key: Vec<u8>,
        at: WaitingPlace,
        photo: Vec<u8>,
        parts: Vec<u8>,
    ) -> CoreResult<Arc<Self>> {
        let account_key = Zeroizing::new(account_key);
        let photo = waiting_photo_open(account_key.to_vec(), at.clone(), photo)?;
        let refused = || CoreError::Sealed("This photo's parts could not be opened.".into());
        let kept = WaitingKey::parts(&account_key, &at)?.open(&parts).ok_or_else(refused)?;
        let (hashes, picture) = kept.split_at_checked(hashes_of(&photo.content)).ok_or_else(refused)?;
        let picture = (!picture.is_empty()).then(|| picture.to_vec());
        Self::new(photo, hashes.to_vec(), picture).map_err(|_| refused())
    }

    /// What the phone keeps beside the photo's own record, for [`Self::open`].
    pub fn kept(&self, account_key: Vec<u8>, at: WaitingPlace) -> CoreResult<Vec<u8>> {
        let account_key = Zeroizing::new(account_key);
        let picture = self.thumbnail.as_deref().unwrap_or_default();
        WaitingKey::parts(&account_key, &at)?.seal(&[&self.hashes, picture].concat())
    }

    /// How many parts it goes in; those behind the file's own bytes are padding.
    pub fn count(&self) -> u64 {
        self.layout.chunk_count
    }

    /// One part sealed, the last with the small picture behind it. `plaintext`: the file's bytes there now,
    /// none for a part behind its end. None if they aren't those it was found to have: the file changed.
    pub fn part(&self, index: u64, plaintext: Vec<u8>) -> CoreResult<Option<Vec<u8>>> {
        let plaintext = Zeroizing::new(plaintext);
        let same =
            match self.hashes.as_chunks::<HASH_BYTES>().0.get(usize::try_from(index).unwrap_or(usize::MAX)) {
                Some(hash) => Sha256::digest(plaintext.as_slice()).as_slice() == hash,
                None => plaintext.is_empty(),
            };
        if !same {
            return Ok(None);
        }
        let content = &self.photo.content;
        let mut sealed = chunk_encrypt(content.clone(), index, plaintext.to_vec())?;
        if let Some(picture) = self.thumbnail.as_ref().filter(|_| index + 1 == self.layout.chunk_count) {
            sealed.extend(thumbnail_encrypt(content.clone(), picture.clone())?);
        }
        Ok(Some(sealed))
    }
}
