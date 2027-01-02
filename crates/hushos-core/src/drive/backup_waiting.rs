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
//! that photo is sent again. It waits three days at most, a large video a week, so few ever are.

use crate::drive::drive::{sealing_layout, Content, NodeMetadata};
use crate::drive::upload_sealing::cannot_go_on;
use crate::primitives::bytes::{encode, expect_len, KEY_BYTES, NONCE_BYTES, TAG_BYTES};
use crate::primitives::canonical::{encode_statement, uuid};
use crate::primitives::envelope::{open, seal};
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::trust::contacts::hkdf;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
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

/* The key of one kind of record, what a record is bound to, and the drive's id as it is written. */
pub(crate) struct WaitingKey {
    key: Zeroizing<[u8; KEY_BYTES]>,
    context: Vec<u8>,
    pub(crate) workspace: String,
}

impl WaitingKey {
    fn photo(account_key: &[u8], at: &WaitingPlace) -> CoreResult<Self> {
        Self::of("hushos/waiting-photo", account_key, at, &[])
    }
    /* Of a large one's parts (`LargeBackup`). */
    pub(crate) fn parts(account_key: &[u8], at: &WaitingPlace) -> CoreResult<Self> {
        Self::of("hushos/waiting-parts", account_key, at, &[])
    }
    /* Of a name alone, beside an upload in content suite 4. */
    fn name(account_key: &[u8], at: &WaitingPlace) -> CoreResult<Self> {
        Self::of("hushos/waiting-name", account_key, at, &[])
    }
    /* Of an upload in content suite 4 (`UploadSealer::keep`). */
    pub(crate) fn upload(account_key: &[u8], at: &WaitingPlace) -> CoreResult<Self> {
        Self::of("hushos/waiting-upload", account_key, at, &[])
    }
    /* Of the hashes of its parts, `number`th of all their pieces, for the upload with this nonce alone. */
    pub(crate) fn upload_hashes(
        account_key: &[u8],
        at: &WaitingPlace,
        nonce: &[u8],
        number: u32,
    ) -> CoreResult<Self> {
        Self::of("hushos/waiting-hashes", account_key, at, &[json!(encode(nonce)), json!(number)])
    }

    /* `more`: what a record of this kind is bound to beside its place, at the end of the one context. */
    fn of(kind: &str, account_key: &[u8], at: &WaitingPlace, more: &[Value]) -> CoreResult<Self> {
        expect_len("accountKey", account_key, KEY_BYTES)?;
        let lower = |id: &str, what: &str| {
            let id = id.to_lowercase();
            uuid(&id, what)?;
            Ok::<_, CoreError>(id)
        };
        let user = lower(&at.user_id, "user id")?;
        let workspace = lower(&at.workspace_id, "workspace id")?;
        let version = lower(&at.version_id, "version id")?;
        let info = encode_statement(&[json!(format!("{kind}/v1")), json!(user)])?;
        let place = [json!(kind), json!(VERSION), json!(user), json!(workspace), json!(version)];
        let context = encode_statement(&[&place, more].concat())?;
        Ok(Self { key: hkdf(account_key, &info)?, context, workspace })
    }

    pub(crate) fn seal(&self, plaintext: &[u8]) -> CoreResult<Vec<u8>> {
        let mut out = vec![VERSION];
        out.extend(seal(self.key.as_slice(), plaintext, &self.context)?);
        Ok(out)
    }

    /* None for one that is another's, damaged, or of a later version. */
    pub(crate) fn open(&self, sealed: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
        let (version, sealed) = sealed.split_first()?;
        if *version != VERSION || sealed.len() < NONCE_BYTES + TAG_BYTES {
            return None;
        }
        open(self.key.as_slice(), sealed, &self.context).ok().map(Zeroizing::new)
    }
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
    let key = WaitingKey::photo(&account_key, &at)?;
    check(&photo.content)?;
    if photo.content.workspace_id.to_lowercase() != key.workspace {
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
    key.seal(&padded(&[&photo.content.key, &text]))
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
    let key = WaitingKey::photo(&account_key, &at)?;
    let plaintext = key.open(&sealed).ok_or_else(refused)?;
    let (content_key, text) = plaintext.split_at_checked(KEY_BYTES).ok_or_else(refused)?;
    let text: WaitingText = serde_json::from_slice(text).map_err(|_| refused())?;
    let content = Content {
        workspace_id: key.workspace,
        object_id: text.object_id,
        suite: text.suite,
        key: content_key.to_vec().into(),
        nonce: text.nonce,
        plaintext_size: text.size,
        thumbnail_bytes: text.thumbnail_bytes,
        thumbnail_hash: None,
        hashes: None,
    };
    check(&content).map_err(|_| refused())?;
    Ok(WaitingPhoto { content, metadata: text.metadata })
}

/// A file's name record for the phone's own list, beside what [`crate::UploadSealer::keep`] gives of its upload: together
/// they make a file of the same bytes under other keys. Sealed as [`waiting_photo_seal`] does it, for the same place, and
/// neither opens as the other.
///
/// ```
/// use hushos_core::*;
/// let at = WaitingPlace {
///     user_id: "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b".into(),
///     workspace_id: "11111111-1111-4111-8111-111111111111".into(),
///     version_id: "44444444-4444-4444-8444-444444444444".into(),
/// };
/// let key = random_bytes(32)?;
/// let name = NodeMetadata { name: "IMG_1.HEIC".into(), mime: None, size: Some(1000), modified: None, attributes: Default::default() };
/// let sealed = waiting_name_seal(key.clone(), at.clone(), name.clone())?;
/// assert!(waiting_name_open(key.clone(), at.clone(), sealed.clone())? == name);
///
/// // For no other photo, and not once the account key changed.
/// let other = WaitingPlace { version_id: "55555555-5555-4555-8555-555555555555".into(), ..at.clone() };
/// assert!(matches!(waiting_name_open(key.clone(), other, sealed.clone()), Err(CoreError::Sealed(_))));
/// assert!(matches!(waiting_name_open(random_bytes(32)?, at.clone(), sealed.clone()), Err(CoreError::Sealed(_))));
///
/// // It says nothing of how long the name is.
/// let longer = NodeMetadata { name: "The day we met, by the old harbour.HEIC".into(), ..name };
/// assert_eq!(waiting_name_seal(key, at, longer)?.len(), sealed.len());
/// # Ok::<(), CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn waiting_name_seal(
    account_key: Vec<u8>,
    at: WaitingPlace,
    metadata: NodeMetadata,
) -> CoreResult<Vec<u8>> {
    let key = WaitingKey::name(&Zeroizing::new(account_key), &at)?;
    let text = serde_json::to_vec(&metadata).map_err(|_| input("Invalid name record."))?;
    key.seal(&padded(&[&Zeroizing::new(text)]))
}

/// What [`waiting_name_seal`] was given. [`CoreError::Sealed`] as [`crate::UploadSealer::resume`] has it: the file begins
/// anew.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn waiting_name_open(
    account_key: Vec<u8>,
    at: WaitingPlace,
    sealed: Vec<u8>,
) -> CoreResult<NodeMetadata> {
    let key = WaitingKey::name(&Zeroizing::new(account_key), &at)?;
    let text = key.open(&sealed).ok_or_else(cannot_go_on)?;
    serde_json::from_slice(&text).map_err(|_| cannot_go_on())
}

/* All of it, with spaces behind: its length says nothing of a name's. */
fn padded(parts: &[&[u8]]) -> Zeroizing<Vec<u8>> {
    let length = parts.iter().map(|part| part.len()).sum::<usize>().next_multiple_of(PAD_STEP);
    let mut plaintext = Zeroizing::new(Vec::with_capacity(length));
    parts.iter().for_each(|part| plaintext.extend_from_slice(part));
    plaintext.resize(length, b' ');
    plaintext
}

/* A content a file can be made of: refused on the way in as on the way out. */
fn check(content: &Content) -> CoreResult<()> {
    uuid(&content.object_id, "object id")?;
    expect_len("key", &content.key, KEY_BYTES)?;
    expect_len("nonce", &content.nonce, CONTENT_NONCE_BYTES)?;
    sealing_layout(content)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /* What is on a device is bound to these very bytes: another spelling, and it doesn't open after an update. */
    #[test]
    fn what_an_upload_keeps_is_bound_to_these_contexts() {
        let at = WaitingPlace {
            user_id: "00000001-ABCD-4abc-8abc-abcdefabcdef".into(),
            workspace_id: "11111111-1111-4111-8111-111111111111".into(),
            version_id: "33333333-3333-4333-8333-333333333333".into(),
        };
        let place = concat!(
            r#","00000001-abcd-4abc-8abc-abcdefabcdef","11111111-1111-4111-8111-111111111111","#,
            r#""33333333-3333-4333-8333-333333333333""#
        );
        let context = |key: WaitingKey| String::from_utf8(key.context).unwrap();
        let account_key = [9; 32];
        let upload = context(WaitingKey::upload(&account_key, &at).unwrap());
        assert_eq!(upload, format!(r#"["hushos/waiting-upload",1{place}]"#));
        let photo = context(WaitingKey::photo(&account_key, &at).unwrap());
        assert_eq!(photo, format!(r#"["hushos/waiting-photo",1{place}]"#));
        let name = context(WaitingKey::name(&account_key, &at).unwrap());
        assert_eq!(name, format!(r#"["hushos/waiting-name",1{place}]"#));
        let hashes = context(WaitingKey::upload_hashes(&account_key, &at, &[255; 16], 12).unwrap());
        assert_eq!(hashes, format!(r#"["hushos/waiting-hashes",1{place},"_____________________w",12]"#));
    }
}
