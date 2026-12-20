use hkdf::hmac::{Hmac, Mac};
use sha2::Sha256;

use crate::primitives::bytes::random_bytes;
use crate::primitives::error::{input, CoreResult};

/// What a clean-up says it is deleting forever: an item it made and everything
/// it put below it, as it made them. The server deletes the item only while
/// that is still all there is (packages/db/src/drive.ts `stillAsMade`).
///
/// `count` is how many items, the one deleted included; `digest` the XOR of one
/// HMAC-SHA-256 per item under `key`, all in lowercase hex. The key is random
/// and never shown to anyone but the server, so an editor of a shared folder,
/// who can read every id in it, can't make other contents add up to the same
/// digest. The web's twin, where the rule and its limits are written out, is
/// packages/crypto/src/drive/made.ts; `fixtures/made-cases.json` holds both to it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct Made {
    pub key: String,
    pub count: u32,
    pub digest: String,
}

/// One item as it was made: the folder it was made in, its metadata's version
/// (1 until it is given a new name or colour), and a file's version.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MadeItem {
    pub id: String,
    pub parent_id: String,
    pub metadata_version: u32,
    pub version_id: Option<String>,
}

const BYTES: usize = 32;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn read(text: &str) -> CoreResult<[u8; BYTES]> {
    let broken = || input("This record of what was made can’t be read.");
    if text.len() != BYTES * 2 || !text.is_ascii() {
        return Err(broken());
    }
    let mut bytes = [0; BYTES];
    for (at, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[at * 2..at * 2 + 2], 16).map_err(|_| broken())?;
    }
    Ok(bytes)
}

/// Nothing yet, under a new random key.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn nothing_made() -> CoreResult<Made> {
    Ok(Made { key: hex(&random_bytes(BYTES as u32)?), count: 0, digest: hex(&[0; BYTES]) })
}

/// `made` with `item` in it too. The order items are added in doesn't matter.
///
/// ```
/// use hushos_core::{made_with, nothing_made, MadeItem};
/// let folder = MadeItem { id: "a".into(), parent_id: "top".into(), metadata_version: 1, version_id: None };
/// let file = MadeItem { id: "b".into(), parent_id: "a".into(), metadata_version: 1, version_id: Some("v".into()) };
/// let nothing = nothing_made()?;
/// let both = made_with(made_with(nothing.clone(), folder.clone())?, file.clone())?;
/// assert_eq!(both.count, 2);
/// assert_eq!(both, made_with(made_with(nothing, file.clone())?, folder.clone())?);
/// // Under another key the same items are another digest.
/// assert_ne!(both.digest, made_with(made_with(nothing_made()?, folder)?, file)?.digest);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn made_with(made: Made, item: MadeItem) -> CoreResult<Made> {
    let MadeItem { id, parent_id, metadata_version, version_id } = item;
    let version = version_id.as_deref().unwrap_or("-");
    let line = format!("{id} {parent_id} {metadata_version} {version}").to_lowercase();
    let mut mac = Hmac::<Sha256>::new_from_slice(&read(&made.key)?).expect("HMAC takes a key of any length");
    mac.update(line.as_bytes());
    let mut digest: [u8; BYTES] = mac.finalize().into_bytes().into();
    for (byte, before) in digest.iter_mut().zip(read(&made.digest)?) {
        *byte ^= before;
    }
    Ok(Made { key: made.key, count: made.count + 1, digest: hex(&digest) })
}
