use sha2::{Digest, Sha256};

use crate::primitives::error::{input, CoreResult};

/// What a clean-up says it is deleting forever: an item it made and everything
/// it put below it, as it made them. The server deletes the item only while
/// that is still all there is (packages/db/src/drive.ts `stillAsMade`).
///
/// `count` is how many items, the one deleted included; `digest` the XOR of one
/// SHA-256 per item, in lowercase hex. The web's twin, where the rule is
/// written out, is packages/crypto/src/drive/made.ts; `fixtures/made-cases.json`
/// holds both to it. A precondition, not a proof: it catches what changed, and
/// authenticates nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct Made {
    pub count: u32,
    pub digest: String,
}

/// One item as it was made: the folder it was made in, its metadata's version
/// (1 until someone renames or tags it), and a file's version.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MadeItem {
    pub id: String,
    pub parent_id: String,
    pub metadata_version: u32,
    pub version_id: Option<String>,
}

/// `made` with `item` in it too; none is nothing yet. The order items are added
/// in doesn't matter.
///
/// ```
/// use hushos_core::{made_with, MadeItem};
/// let folder = MadeItem { id: "a".into(), parent_id: "top".into(), metadata_version: 1, version_id: None };
/// let file = MadeItem { id: "b".into(), parent_id: "a".into(), metadata_version: 1, version_id: Some("v".into()) };
/// let both = made_with(Some(made_with(None, folder.clone())?), file.clone())?;
/// assert_eq!(both.count, 2);
/// assert_eq!(both, made_with(Some(made_with(None, file)?), folder)?);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn made_with(made: Option<Made>, item: MadeItem) -> CoreResult<Made> {
    let MadeItem { id, parent_id, metadata_version, version_id } = item;
    let version = version_id.as_deref().unwrap_or("-");
    let line = format!("{id} {parent_id} {metadata_version} {version}").to_lowercase();
    let mut digest: [u8; 32] = Sha256::digest(line).into();
    let count = made.as_ref().map_or(0, |made| made.count) + 1;
    if let Some(made) = made {
        let broken = || input("This record of what was made can’t be read.");
        if made.digest.len() != 64 || !made.digest.is_ascii() {
            return Err(broken());
        }
        for (at, byte) in digest.iter_mut().enumerate() {
            *byte ^= u8::from_str_radix(&made.digest[at * 2..at * 2 + 2], 16).map_err(|_| broken())?;
        }
    }
    Ok(Made { count, digest: digest.iter().map(|byte| format!("{byte:02x}")).collect() })
}
