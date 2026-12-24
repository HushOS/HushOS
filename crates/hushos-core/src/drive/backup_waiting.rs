//! What a phone keeps of a photo whose bytes are all at the server and which isn't a file there yet
//! (docs/photos-design.md 3.9). If its folder's keys change meanwhile, the photo is given new ones from
//! this, and no byte is sent again. Only the phones have this; the web keeps no such list.
//!
//! `[1][24-byte nonce][XChaCha20-Poly1305]`, under HKDF-SHA-256 of the account key (salt 32 zero bytes)
//! with the info `["hushos/waiting-photo/v1",userId]`, bound to
//! `["hushos/waiting-photo",1,userId,workspaceId,versionId]`: one moved to another photo doesn't open.
//! Plaintext: the content key (32), then the rest as JSON, padded with spaces to 512-byte steps so its
//! length says nothing of the name's.
//!
//! Under the account key and not one that outlives it: after "Rotate account key" it doesn't open, and
//! that photo is sent again. It waits three days at most, so few ever are.

use crate::drive::drive::{content_layout, Content, NodeMetadata};
use crate::primitives::bytes::{expect_len, KEY_BYTES, NONCE_BYTES, TAG_BYTES};
use crate::primitives::canonical::{encode_statement, uuid};
use crate::primitives::envelope::{open, seal};
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::trust::contacts::hkdf;
use serde::{Deserialize, Serialize};
use serde_json::json;
use zeroize::Zeroizing;

const VERSION: u8 = 1;
const PAD_STEP: usize = 512;
const CONTENT_NONCE_BYTES: usize = 16;

/// Which photo of whose: the account it is sent by, the drive it goes to, and its version's id.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct WaitingPlace {
    pub user_id: String,
    pub workspace_id: String,
    pub version_id: String,
}

/// What a file is made of again under other keys: how its bytes were sealed, and its own record.
#[derive(Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct WaitingPhoto {
    pub content: Content,
    pub metadata: NodeMetadata,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WaitingText {
    object_id: String,
    suite: u32,
    nonce: Vec<u8>,
    size: u64,
    thumbnail_bytes: u32,
    metadata: NodeMetadata,
}

fn refused() -> CoreError {
    CoreError::Sealed("This photo's keys could not be opened.".into())
}

/* The key, what the seal is bound to, and the drive's id as it is written. */
fn place(account_key: &[u8], at: &WaitingPlace) -> CoreResult<(Zeroizing<[u8; KEY_BYTES]>, Vec<u8>, String)> {
    expect_len("accountKey", account_key, KEY_BYTES)?;
    let lower = |id: &str, what: &str| {
        let id = id.to_lowercase();
        uuid(&id, what)?;
        Ok::<_, CoreError>(id)
    };
    let user = lower(&at.user_id, "user id")?;
    let workspace = lower(&at.workspace_id, "workspace id")?;
    let version = lower(&at.version_id, "version id")?;
    let info = encode_statement(&[json!("hushos/waiting-photo/v1"), json!(user)])?;
    let context = encode_statement(&[
        json!("hushos/waiting-photo"),
        json!(VERSION),
        json!(user),
        json!(workspace),
        json!(version),
    ])?;
    Ok((hkdf(account_key, &info)?, context, workspace))
}

/// `photo` for the phone's own list, so that only this account opens it, and only as this photo.
///
/// ```
/// use hushos_core::{content_new, random_bytes, waiting_photo_open, waiting_photo_seal, NodeMetadata, WaitingPhoto, WaitingPlace};
/// let at = WaitingPlace {
///     user_id: "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b".into(),
///     workspace_id: "11111111-1111-4111-8111-111111111111".into(),
///     version_id: "44444444-4444-4444-8444-444444444444".into(),
/// };
/// let key = random_bytes(32)?;
/// let photo = WaitingPhoto {
///     content: content_new(at.workspace_id.clone(), 1000, 0)?,
///     metadata: NodeMetadata { name: "IMG_1.HEIC".into(), mime: None, size: Some(1000), modified: None, attributes: Default::default() },
/// };
/// let sealed = waiting_photo_seal(key.clone(), at.clone(), photo.clone())?;
/// let opened = waiting_photo_open(key.clone(), at.clone(), sealed.clone())?;
/// assert_eq!(opened.content.key.to_vec(), photo.content.key.to_vec());
/// assert_eq!((opened.content.object_id, opened.content.nonce), (photo.content.object_id.clone(), photo.content.nonce.clone()));
/// assert_eq!(opened.metadata.name, "IMG_1.HEIC");
///
/// // Neither with another key, nor for another account, drive or photo, nor once a byte of it changed.
/// let other = "55555555-5555-4555-8555-555555555555".to_string();
/// assert!(waiting_photo_open(random_bytes(32)?, at.clone(), sealed.clone()).is_err());
/// assert!(waiting_photo_open(key.clone(), WaitingPlace { user_id: other.clone(), ..at.clone() }, sealed.clone()).is_err());
/// assert!(waiting_photo_open(key.clone(), WaitingPlace { workspace_id: other.clone(), ..at.clone() }, sealed.clone()).is_err());
/// assert!(waiting_photo_open(key.clone(), WaitingPlace { version_id: other, ..at.clone() }, sealed.clone()).is_err());
/// for at_byte in [0, 1, sealed.len() - 1] {
///     let mut changed = sealed.clone();
///     changed[at_byte] ^= 1;
///     assert!(waiting_photo_open(key.clone(), at.clone(), changed).is_err());
/// }
///
/// // It says nothing of how long the name is.
/// let mut longer = photo;
/// longer.metadata.name = "The day we met, by the old harbour.HEIC".into();
/// assert_eq!(waiting_photo_seal(key, at, longer)?.len(), sealed.len());
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn waiting_photo_seal(
    account_key: Vec<u8>,
    at: WaitingPlace,
    photo: WaitingPhoto,
) -> CoreResult<Vec<u8>> {
    let account_key = Zeroizing::new(account_key);
    let (key, context, workspace) = place(&account_key, &at)?;
    check(&photo.content)?;
    if photo.content.workspace_id.to_lowercase() != workspace {
        return Err(input("Invalid workspace id."));
    }
    let text = Zeroizing::new(
        serde_json::to_vec(&WaitingText {
            object_id: photo.content.object_id.clone(),
            suite: photo.content.suite,
            nonce: photo.content.nonce.clone(),
            size: photo.content.plaintext_size,
            thumbnail_bytes: photo.content.thumbnail_bytes,
            metadata: photo.metadata,
        })
        .map_err(|_| input("Invalid waiting photo."))?,
    );
    let length = (KEY_BYTES + text.len()).next_multiple_of(PAD_STEP);
    let mut plaintext = Zeroizing::new(Vec::with_capacity(length));
    plaintext.extend_from_slice(&photo.content.key);
    plaintext.extend_from_slice(&text);
    plaintext.resize(length, b' ');
    let mut out = vec![VERSION];
    out.extend(seal(key.as_slice(), &plaintext, &context)?);
    Ok(out)
}

/// What [`waiting_photo_seal`] was given. An error is one that is another photo's or damaged, or from
/// before the account key changed: that photo goes from its beginning.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn waiting_photo_open(
    account_key: Vec<u8>,
    at: WaitingPlace,
    sealed: Vec<u8>,
) -> CoreResult<WaitingPhoto> {
    let account_key = Zeroizing::new(account_key);
    let (key, context, workspace_id) = place(&account_key, &at)?;
    if sealed.first() != Some(&VERSION) || sealed.len() < 1 + NONCE_BYTES + KEY_BYTES + TAG_BYTES {
        return Err(refused());
    }
    let plaintext = Zeroizing::new(open(key.as_slice(), &sealed[1..], &context).map_err(|_| refused())?);
    let (content_key, text) = plaintext.split_at_checked(KEY_BYTES).ok_or_else(refused)?;
    let text: WaitingText = serde_json::from_slice(text).map_err(|_| refused())?;
    let content = Content {
        workspace_id,
        object_id: text.object_id,
        suite: text.suite,
        key: content_key.to_vec().into(),
        nonce: text.nonce,
        plaintext_size: text.size,
        thumbnail_bytes: text.thumbnail_bytes,
    };
    check(&content).map_err(|_| refused())?;
    Ok(WaitingPhoto { content, metadata: text.metadata })
}

/* A content a file can be made of: refused on the way in as on the way out. */
fn check(content: &Content) -> CoreResult<()> {
    uuid(&content.object_id, "object id")?;
    expect_len("key", &content.key, KEY_BYTES)?;
    expect_len("nonce", &content.nonce, CONTENT_NONCE_BYTES)?;
    content_layout(content.suite, content.plaintext_size, content.thumbnail_bytes)?;
    Ok(())
}
