//! A picture's unsaved changes, sealed on the phone they were made on (docs/phone-lock-design.md,
//! "Locking loses no work"). Only the phones have this, so there is no twin.
//!
//! Two files, as a kept file is: the **object**, the picture itself as the editor opened it, sealed
//! by [`content_new`](crate::drive::drive::content_new) and its chunks, and the **record** here,
//! which holds the object's key and what was done to the picture. The app reads and writes both.
//! A text's draft can't stand in for it: `drafts.rs` seals text, under 8 MiB, and a text editor
//! opened over a file that was a picture must never be offered one of these.
//!
//! Record: compact JSON `{v, savedAt, sealed}`, as a text's draft and with the same time in the
//! clear, so [`draft_saved_at`](super::drafts::draft_saved_at) and the caps read it alike. Under
//! HKDF of the account root with the info `["hushos/drafts-picture/v1",userId,workspaceId,nodeId]`
//! and bound to `["hushos/drafts-picture",1,userId,workspaceId,nodeId,savedAt]`: one of another
//! account or file, or given another time, doesn't open, nor does a text's. Plaintext: the content
//! key (32), its nonce (16), then the rest as JSON.

use super::drafts::{context_of, derive, envelope_record, open_envelope, place, refused, MAX_SAFE};
use crate::drive::drive::{sealing_layout, Content};
use crate::primitives::bytes::{expect_len, KEY_BYTES};
use crate::primitives::canonical::uuid;
use crate::primitives::error::{input, CoreResult};
use crate::tools::image_edit::ImageEditOp;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

const LABEL: &str = "hushos/drafts-picture/v1";
const DOMAIN: &str = "hushos/drafts-picture";
const CONTENT_NONCE_BYTES: usize = 16;

/// The changes to a picture: what was done to it, in order, and whether its details go.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PictureChanges {
    pub operations: Vec<ImageEditOp>,
    pub remove_details: bool,
}

/// A version of the file this session knows, so the next save asks no less and no more than it would have.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PictureVersion {
    pub version_id: String,
    /// What was done to the picture there.
    pub operations: Vec<ImageEditOp>,
    /// Whether it may name a place.
    pub location: bool,
}

/// An image editor's unsaved work.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PictureDraft {
    /// The file's version a save goes over.
    pub base_version_id: String,
    /// The version the picture came from, which a copy is signed from; it is an older one once this session saved.
    pub source_version_id: Option<String>,
    /// The folder the file was opened in: a save never follows it to another.
    pub parent_id: Option<String>,
    pub saved_at: u64,
    /// For the object beside the record: the picture as the editor opened it, which `changes` are made on.
    pub content: Content,
    /// The opened photo's name: a new file's is made from it.
    pub photo: String,
    /// A save makes a new file beside this one, never a version of it.
    pub apart: bool,
    pub changes: PictureChanges,
    /// What was saved of them last.
    pub saved: PictureChanges,
    pub known: Vec<PictureVersion>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Text {
    base: String,
    source: Option<String>,
    parent: Option<String>,
    object_id: String,
    suite: u32,
    size: u64,
    photo: String,
    apart: bool,
    changes: PictureChanges,
    saved: PictureChanges,
    known: Vec<PictureVersion>,
}

fn check_content(content: &Content) -> CoreResult<()> {
    uuid(&content.object_id, "object id")?;
    expect_len("key", &content.key, KEY_BYTES)?;
    expect_len("nonce", &content.nonce, CONTENT_NONCE_BYTES)?;
    // Sealed here itself, and there is no place in the record for what a file in suite 4 is checked with.
    sealing_layout(content)?;
    Ok(())
}

/// The record a phone keeps for a picture's unsaved changes, beside the picture's own object.
///
/// ```
/// use hushos_core::*;
/// let key = vec![7u8; 32];
/// let (user, workspace, node) = (
///     "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b",
///     "0d4f2a1b-9c8e-4f7a-b6d5-e4c3b2a1f0e9",
///     "5f0c1d2e-3a4b-4c5d-9e6f-7a8b9c0d1e2f",
/// );
/// let changes = PictureChanges { operations: vec![ImageEditOp::Rotate { turns: 1 }], remove_details: true };
/// let draft = PictureDraft {
///     base_version_id: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d".into(),
///     source_version_id: None,
///     parent_id: None,
///     saved_at: 1_763_650_440_000,
///     content: content_new(workspace.into(), 1000, 0)?,
///     photo: "Beach.jpg".into(),
///     apart: false,
///     changes: changes.clone(),
///     saved: PictureChanges { operations: vec![], remove_details: false },
///     known: vec![],
/// };
/// let record = picture_draft_seal(key.clone(), user.into(), workspace.into(), node.into(), draft.clone())?;
/// assert_eq!(draft_saved_at(record.clone()), Some(1_763_650_440_000));
/// let open = |key: Vec<u8>, node: &str| picture_draft_open(key, user.into(), workspace.into(), node.into(), record.clone());
/// let back = open(key.clone(), node)?;
/// assert_eq!((back.changes, back.photo.as_str(), back.content.object_id), (changes, "Beach.jpg", draft.content.object_id));
/// assert!(open(key.clone(), "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d").is_err());
/// assert!(open(vec![8u8; 32], node).is_err());
/// // A text editor is never offered it.
/// assert!(draft_open(key, user.into(), workspace.into(), node.into(), record.clone()).is_err());
/// # Ok::<(), CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn picture_draft_seal(
    account_key: Vec<u8>,
    user_id: String,
    workspace_id: String,
    node_id: String,
    draft: PictureDraft,
) -> CoreResult<String> {
    let account_key = Zeroizing::new(account_key);
    let at = place(&user_id, &workspace_id, &node_id)?;
    let base = draft.base_version_id.to_lowercase();
    uuid(&base, "version id")?;
    check_content(&draft.content)?;
    if draft.saved_at > MAX_SAFE {
        return Err(input("Invalid draft time."));
    }
    if draft.content.workspace_id.to_lowercase() != at.workspace || draft.content.thumbnail_bytes != 0 {
        return Err(input("Invalid draft."));
    }
    let text = Zeroizing::new(
        serde_json::to_vec(&Text {
            base,
            source: draft.source_version_id,
            parent: draft.parent_id,
            object_id: draft.content.object_id.clone(),
            suite: draft.content.suite,
            size: draft.content.plaintext_size,
            photo: draft.photo,
            apart: draft.apart,
            changes: draft.changes,
            saved: draft.saved,
            known: draft.known,
        })
        .map_err(|_| input("Invalid draft."))?,
    );
    let mut body = Zeroizing::new(Vec::with_capacity(KEY_BYTES + CONTENT_NONCE_BYTES + text.len()));
    body.extend_from_slice(&draft.content.key);
    body.extend_from_slice(&draft.content.nonce);
    body.extend_from_slice(&text);
    let key = derive(&account_key, LABEL, &at)?;
    envelope_record(key.as_slice(), &context_of(DOMAIN, &at, draft.saved_at)?, draft.saved_at, &body)
}

/// The changes a record holds for this account and file, or `Sealed` when it does not open here.
/// Never "none".
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn picture_draft_open(
    account_key: Vec<u8>,
    user_id: String,
    workspace_id: String,
    node_id: String,
    record: String,
) -> CoreResult<PictureDraft> {
    let account_key = Zeroizing::new(account_key);
    let at = place(&user_id, &workspace_id, &node_id)?;
    let key = derive(&account_key, LABEL, &at)?;
    let (saved_at, body) =
        open_envelope(key.as_slice(), &record, |saved_at| context_of(DOMAIN, &at, saved_at))?;
    if body.len() < KEY_BYTES + CONTENT_NONCE_BYTES {
        return Err(refused());
    }
    let (key, rest) = body.split_at(KEY_BYTES);
    let (nonce, text) = rest.split_at(CONTENT_NONCE_BYTES);
    let text: Text = serde_json::from_slice(text).map_err(|_| refused())?;
    let content = Content {
        workspace_id: at.workspace,
        object_id: text.object_id,
        suite: text.suite,
        key: key.to_vec().into(),
        nonce: nonce.to_vec(),
        plaintext_size: text.size,
        thumbnail_bytes: 0,
        thumbnail_hash: None,
        hashes: None,
    };
    check_content(&content).map_err(|_| refused())?;
    Ok(PictureDraft {
        base_version_id: text.base,
        source_version_id: text.source,
        parent_id: text.parent,
        saved_at,
        content,
        photo: text.photo,
        apart: text.apart,
        changes: text.changes,
        saved: text.saved,
        known: text.known,
    })
}
