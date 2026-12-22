//! The files a phone keeps, sealed on it (docs/phone-lock-design.md, section 3).
//! Only the phones have this; the web keeps no files, so there is no twin.
//!
//! A kept file is two files: the **object**, the store's own ciphertext byte for
//! byte (or one sealed on the phone, [`content_new`]), and the **card**, what
//! opening it needs. The app reads and writes both; nothing here touches a disk.
//!
//! Copies key: 32 random bytes, one per account and phone, sealed under
//! HKDF-SHA-256 of the account's settings key (salt 32 zero bytes, info
//! `hushos/copies-key/v1`). The settings key exists once per account and every
//! change of the account key seals the same one again, so whoever can open the
//! account can open the copies key. Under the account key itself, a change made
//! on another device would lose every kept file.
//!
//! Its file: the compact JSON
//! `["hushos/copies-key",1,settingsNonce,settingsCiphertext,sealed]`: the settings
//! key's envelope as last seen, so it opens without a connection, and the copies
//! key (base64url of nonce, ciphertext and tag), bound to
//! `["hushos/copies-key",1,userId]`.
//!
//! Card: `[1][24-byte nonce][XChaCha20-Poly1305]`, under HKDF of the copies key
//! with the info `["hushos/copies-card/v1",userId,workspaceId,nodeId,versionId]`
//! and bound to `["hushos/copies-card",1,userId,workspaceId,nodeId,versionId]`, so
//! one moved to another item or version doesn't open. Plaintext: the content key
//! (32), the content nonce (16), then the rest as JSON, padded with spaces to
//! 512-byte steps so the card's length says nothing of the name's.

use crate::drive::drive::{content_layout, Content};
use crate::primitives::bytes::{
    decode, encode, expect_len, random, Redacted, SecretBytes, KEY_BYTES, NONCE_BYTES, TAG_BYTES,
};
use crate::primitives::canonical::{encode_statement, number, parse_statement, text, uuid};
use crate::primitives::envelope::{open, open_key, seal};
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::ids::{new_id, IdKind};
use crate::tools::tools::{LocalSource, RunControl, VersionReader};
use crate::trust::contacts::{hkdf, settings_key_open, SettingsKeyEnvelope};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use zeroize::Zeroizing;

const KEY_DOMAIN: &str = "hushos/copies-key";
const KEY_LABEL: &[u8] = b"hushos/copies-key/v1";
const CARD_DOMAIN: &str = "hushos/copies-card";
const CARD_LABEL: &str = "hushos/copies-card/v1";
const VERSION: u8 = 1;
const CONTENT_NONCE_BYTES: usize = 16;
const CARD_STEP: usize = 512;
/* Names are 255 characters at most; far past it, and small enough to read whole. */
const CARD_MAX_BYTES: usize = 16 * 1024;
const COMPARE_STEP: u64 = 1024 * 1024;
const UNREADABLE: &str = "This kept file could not be opened. It may be damaged.";
const NEWER: &str = "This was made by a newer version of HushOS. Update the app to open it.";

fn refused() -> CoreError {
    CoreError::Sealed(UNREADABLE.into())
}

fn lower(value: &str, what: &str) -> CoreResult<String> {
    let lowered = value.to_lowercase();
    uuid(&lowered, what)?;
    Ok(lowered)
}

/// The one key a phone's kept files are under, for one account. It stays in the core: an app holds
/// this, and seals and opens cards with it. Wiped when the last holder lets go.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct CopiesKey {
    user: String,
    key: SecretBytes,
}

impl std::fmt::Debug for CopiesKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CopiesKey").field("user", &self.user).field("key", &Redacted).finish()
    }
}

/// A copies key and the file to keep it in.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SealedCopiesKey {
    pub key: Arc<CopiesKey>,
    /// Replaces the file whole. Read back from disk and opened before anything is sealed under the key.
    pub file: Vec<u8>,
}

/// What a copies key's file gave.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum CopiesKeyOpening {
    Opened {
        key: Arc<CopiesKey>,
    },
    /// The account key was changed since the file was written: ask the server for the settings key's
    /// envelope, then [`copies_key_renew`]. Nothing kept is lost, and nothing may be deleted.
    NeedsSettingsKey,
    /// A later app wrote it. Nothing may be written over it.
    Newer,
}

fn key_context(user: &str) -> CoreResult<Vec<u8>> {
    encode_statement(&[json!(KEY_DOMAIN), json!(VERSION), json!(user)])
}

fn key_file(settings: &SettingsKeyEnvelope, sealed: &str) -> CoreResult<Vec<u8>> {
    encode_statement(&[
        json!(KEY_DOMAIN),
        json!(VERSION),
        json!(settings.nonce),
        json!(settings.ciphertext),
        json!(sealed),
    ])
}

/* The settings key's envelope and the sealed copies key; none when a later app wrote the file.
 * The version is read before this version's grammar and size are asked for: a later file may keep to
 * neither, and called damaged it would be replaced, with every kept file lost. */
fn read_key_file(file: &[u8]) -> CoreResult<Option<(SettingsKeyEnvelope, String)>> {
    let made: Vec<Value> = serde_json::from_slice(file).map_err(|_| refused())?;
    let [domain, version, ..] = made.as_slice() else { return Err(refused()) };
    if domain.as_str() != Some(KEY_DOMAIN) {
        return Err(refused());
    }
    if version.as_u64().ok_or_else(refused)? > u64::from(VERSION) {
        return Ok(None);
    }
    let parts = parse_statement(file, "file").map_err(|_| refused())?;
    let [_, version, rest @ ..] = parts.as_slice() else { return Err(refused()) };
    if number(version, "file").map_err(|_| refused())? != u64::from(VERSION) {
        return Err(refused());
    }
    let [nonce, ciphertext, sealed] = rest else { return Err(refused()) };
    let part = |value| text(value, "file").map(str::to_string).map_err(|_| refused());
    Ok(Some((SettingsKeyEnvelope { nonce: part(nonce)?, ciphertext: part(ciphertext)? }, part(sealed)?)))
}

fn open_copies_key(user: String, settings_key: &[u8], sealed: &str) -> CoreResult<Arc<CopiesKey>> {
    let sealed = decode("key", sealed, Some(NONCE_BYTES + KEY_BYTES + TAG_BYTES)).map_err(|_| refused())?;
    let wrap = hkdf(settings_key, KEY_LABEL)?;
    let key =
        open_key(wrap.as_slice(), &sealed, &key_context(&user)?, "kept file key").map_err(|_| refused())?;
    Ok(Arc::new(CopiesKey { user, key: key.into() }))
}

/// A fresh copies key, for a phone that has none: `settings_key` is the envelope the server stores
/// (an account without one gets one first, `settingsKeyCreate`). Made under the lock that keeps the
/// app and its share sheet to one, which looks for the file again inside it.
///
/// ```
/// use hushos_core::{copies_key_create, copies_key_open, random_bytes, settings_key_create, CopiesKeyOpening};
/// let user = "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b".to_string();
/// let account_key = random_bytes(32)?;
/// let settings = settings_key_create(user.clone(), account_key.clone())?;
/// let made = copies_key_create(user.clone(), account_key.clone(), settings.envelope)?;
/// assert!(matches!(copies_key_open(user.clone(), account_key, made.file.clone())?, CopiesKeyOpening::Opened { .. }));
/// let other = random_bytes(32)?;
/// assert!(matches!(copies_key_open(user, other, made.file)?, CopiesKeyOpening::NeedsSettingsKey));
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn copies_key_create(
    user_id: String,
    account_key: Vec<u8>,
    settings_key: SettingsKeyEnvelope,
) -> CoreResult<SealedCopiesKey> {
    let account_key = Zeroizing::new(account_key);
    let user = lower(&user_id, "user id")?;
    let settings = settings_key_opened(&user, &account_key, &settings_key)?;
    let key = SecretBytes::from(random(KEY_BYTES));
    let wrap = hkdf(&settings, KEY_LABEL)?;
    let sealed = encode(&seal(wrap.as_slice(), &key, &key_context(&user)?)?);
    let file = key_file(&settings_key, &sealed)?;
    Ok(SealedCopiesKey { key: Arc::new(CopiesKey { user, key }), file })
}

fn settings_key_opened(
    user: &str,
    account_key: &Zeroizing<Vec<u8>>,
    envelope: &SettingsKeyEnvelope,
) -> CoreResult<Zeroizing<Vec<u8>>> {
    settings_key_open(user.to_string(), account_key.to_vec(), envelope.clone()).map(Zeroizing::new)
}

/// The copies key out of its file, without a connection. An error is a file that is damaged.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn copies_key_open(user_id: String, account_key: Vec<u8>, file: Vec<u8>) -> CoreResult<CopiesKeyOpening> {
    let account_key = Zeroizing::new(account_key);
    expect_len("accountKey", &account_key, KEY_BYTES)?;
    let user = lower(&user_id, "user id")?;
    let Some((envelope, sealed)) = read_key_file(&file)? else { return Ok(CopiesKeyOpening::Newer) };
    match settings_key_opened(&user, &account_key, &envelope) {
        Ok(settings) => Ok(CopiesKeyOpening::Opened { key: open_copies_key(user, &settings, &sealed)? }),
        Err(_) => Ok(CopiesKeyOpening::NeedsSettingsKey),
    }
}

/// The same copies key with the settings key's envelope as the server has it now: after
/// [`CopiesKeyOpening::NeedsSettingsKey`], and when this phone changes the account key itself.
///
/// ```
/// use hushos_core::{copies_key_create, copies_key_open, copies_key_renew, random_bytes, settings_key_create, settings_key_rewrap, CopiesKeyOpening};
/// let user = "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b".to_string();
/// let (before, after) = (random_bytes(32)?, random_bytes(32)?);
/// let settings = settings_key_create(user.clone(), before.clone())?.envelope;
/// let made = copies_key_create(user.clone(), before.clone(), settings.clone())?;
/// // Another device changed the account key.
/// let now = settings_key_rewrap(user.clone(), before, after.clone(), settings)?;
/// let renewed = copies_key_renew(user.clone(), after.clone(), now, made.file)?;
/// assert!(matches!(copies_key_open(user, after, renewed.file)?, CopiesKeyOpening::Opened { .. }));
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn copies_key_renew(
    user_id: String,
    account_key: Vec<u8>,
    settings_key: SettingsKeyEnvelope,
    file: Vec<u8>,
) -> CoreResult<SealedCopiesKey> {
    let account_key = Zeroizing::new(account_key);
    let user = lower(&user_id, "user id")?;
    let Some((_, sealed)) = read_key_file(&file)? else { return Err(input(NEWER)) };
    let settings = settings_key_opened(&user, &account_key, &settings_key)?;
    let key = open_copies_key(user, &settings, &sealed)?;
    Ok(SealedCopiesKey { key, file: key_file(&settings_key, &sealed)? })
}

/// Which version of which item a card is for. `workspace_id` is the drive it was kept from: two
/// people's shares can hold the same item and version ids.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct CopyPlace {
    pub workspace_id: String,
    pub node_id: String,
    pub version_id: String,
}

/// What opening a kept file needs, and what a list shows of it without a connection.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct CopyCard {
    /// For [`VersionReader::over_file`] over the object beside the card.
    pub content: Content,
    pub name: String,
    pub mime: Option<String>,
    /// ISO 8601, as the item's own record has it.
    pub modified: Option<String>,
    /// The object was sealed on this phone, from a copy kept readable before, so it is not the
    /// store's own bytes and a check of those can't be made on it.
    pub sealed_here: bool,
}

/// What a card gave.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum CopyCardOpening {
    Opened {
        card: CopyCard,
    },
    /// A later app wrote it: neither the card nor its object may be deleted or written over.
    Newer,
}

/* The card but for the content key and nonce, which go before it as they are. */
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CardText {
    object_id: String,
    suite: u32,
    size: u64,
    thumbnail_bytes: u32,
    name: String,
    mime: Option<String>,
    modified: Option<String>,
    sealed_here: bool,
}

struct Place {
    key: Zeroizing<[u8; KEY_BYTES]>,
    context: Vec<u8>,
    workspace: String,
}

impl CopiesKey {
    fn place(&self, at: &CopyPlace) -> CoreResult<Place> {
        let workspace = lower(&at.workspace_id, "workspace id")?;
        let node = lower(&at.node_id, "node id")?;
        let version = lower(&at.version_id, "version id")?;
        let ids = [json!(self.user), json!(workspace), json!(node), json!(version)];
        let info = encode_statement(&[&[json!(CARD_LABEL)], ids.as_slice()].concat())?;
        let context = encode_statement(&[&[json!(CARD_DOMAIN), json!(VERSION)], ids.as_slice()].concat())?;
        Ok(Place { key: hkdf(&self.key, &info)?, context, workspace })
    }
}

/* A content the chunks can be opened with: refused on the way in as on the way out. */
fn check_content(content: &Content) -> CoreResult<()> {
    uuid(&content.object_id, "object id")?;
    expect_len("key", &content.key, KEY_BYTES)?;
    expect_len("nonce", &content.nonce, CONTENT_NONCE_BYTES)?;
    content_layout(content.suite, content.plaintext_size, content.thumbnail_bytes)?;
    Ok(())
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl CopiesKey {
    /// A kept file's card, sealed for its own account, drive, item and version.
    ///
    /// ```
    /// use hushos_core::{content_new, copies_key_create, random_bytes, settings_key_create, CopyCard, CopyCardOpening, CopyPlace};
    /// let user = "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b".to_string();
    /// let account_key = random_bytes(32)?;
    /// let settings = settings_key_create(user.clone(), account_key.clone())?.envelope;
    /// let key = copies_key_create(user, account_key, settings)?.key;
    /// let place = CopyPlace { workspace_id: "11111111-1111-4111-8111-111111111111".into(), node_id: "22222222-2222-4222-8222-222222222222".into(), version_id: "44444444-4444-4444-8444-444444444444".into() };
    /// let content = content_new(place.workspace_id.clone(), 1000, 0)?;
    /// let card = CopyCard { content, name: "Passport.pdf".into(), mime: None, modified: None, sealed_here: true };
    /// let sealed = key.seal_card(place.clone(), card)?;
    /// let CopyCardOpening::Opened { card } = key.open_card(place.clone(), sealed.clone())? else { panic!() };
    /// assert_eq!(card.name, "Passport.pdf");
    /// let elsewhere = CopyPlace { node_id: "33333333-3333-4333-8333-333333333333".into(), ..place };
    /// assert!(key.open_card(elsewhere, sealed).is_err());
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    pub fn seal_card(&self, place: CopyPlace, card: CopyCard) -> CoreResult<Vec<u8>> {
        let at = self.place(&place)?;
        check_content(&card.content)?;
        if card.content.workspace_id != at.workspace {
            return Err(input("Invalid workspace id."));
        }
        let text = Zeroizing::new(
            serde_json::to_string(&CardText {
                object_id: card.content.object_id.clone(),
                suite: card.content.suite,
                size: card.content.plaintext_size,
                thumbnail_bytes: card.content.thumbnail_bytes,
                name: card.name,
                mime: card.mime,
                modified: card.modified,
                sealed_here: card.sealed_here,
            })
            .map_err(|_| input("Invalid kept file."))?,
        );
        let length = (KEY_BYTES + CONTENT_NONCE_BYTES + text.len()).next_multiple_of(CARD_STEP);
        if length > CARD_MAX_BYTES {
            return Err(input("Invalid kept file."));
        }
        let mut plaintext = Zeroizing::new(Vec::with_capacity(length));
        plaintext.extend_from_slice(&card.content.key);
        plaintext.extend_from_slice(&card.content.nonce);
        plaintext.extend_from_slice(text.as_bytes());
        plaintext.resize(length, b' ');
        let mut out = vec![VERSION];
        out.extend(seal(at.key.as_slice(), &plaintext, &at.context)?);
        Ok(out)
    }

    /// A card opened, only for the place it was sealed for. An error is one that is damaged, or
    /// another place's.
    pub fn open_card(&self, place: CopyPlace, sealed: Vec<u8>) -> CoreResult<CopyCardOpening> {
        let at = self.place(&place)?;
        match sealed.first() {
            Some(&VERSION) if sealed.len() <= 1 + NONCE_BYTES + CARD_MAX_BYTES + TAG_BYTES => {}
            Some(&version) if version > VERSION => return Ok(CopyCardOpening::Newer),
            _ => return Err(refused()),
        }
        let plaintext =
            Zeroizing::new(open(at.key.as_slice(), &sealed[1..], &at.context).map_err(|_| refused())?);
        if plaintext.len() < KEY_BYTES + CONTENT_NONCE_BYTES {
            return Err(refused());
        }
        let (key, rest) = plaintext.split_at(KEY_BYTES);
        let (nonce, text) = rest.split_at(CONTENT_NONCE_BYTES);
        let text: CardText = serde_json::from_slice(text).map_err(|_| refused())?;
        let content = Content {
            workspace_id: at.workspace,
            object_id: text.object_id,
            suite: text.suite,
            key: key.to_vec().into(),
            nonce: nonce.to_vec(),
            plaintext_size: text.size,
            thumbnail_bytes: text.thumbnail_bytes,
        };
        check_content(&content).map_err(|_| refused())?;
        Ok(CopyCardOpening::Opened {
            card: CopyCard {
                content,
                name: text.name,
                mime: text.mime,
                modified: text.modified,
                sealed_here: text.sealed_here,
            },
        })
    }
}

/// What seals one file on this phone, in the store's own format: a fresh key, nonce and object id,
/// for `chunkEncrypt` and `thumbnailEncrypt`. **For one file's bytes, once.** Never the
/// content a version came with: were one byte of the local copy different, the same key and nonce
/// would seal two contents.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn content_new(workspace_id: String, plaintext_size: u64, thumbnail_bytes: u32) -> CoreResult<Content> {
    let workspace_id = lower(&workspace_id, "workspace id")?;
    let content = Content {
        object_id: new_id(IdKind::Object, workspace_id.clone())?.id,
        workspace_id,
        suite: crate::content_suite(),
        key: random(KEY_BYTES).into(),
        nonce: random(CONTENT_NONCE_BYTES),
        plaintext_size,
        thumbnail_bytes,
    };
    check_content(&content)?;
    Ok(content)
}

/// Whether a sealed copy holds the file `original` does, byte for byte, reading both from disk:
/// what lets the readable one go. An error is a sealed copy that doesn't open, or a read that
/// failed. The thumbnail is not looked at.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn copy_matches(
    sealed: Arc<VersionReader>,
    original: Arc<dyn LocalSource>,
    control: Arc<RunControl>,
) -> CoreResult<bool> {
    let size = sealed.size();
    if original.size() != size {
        return Ok(false);
    }
    if size == 0 {
        // Nothing to compare, and still sealed: it opens, or it is damaged.
        sealed.chunk(0)?;
    }
    let mut at = 0;
    while at < size {
        control.check()?;
        let length = COMPARE_STEP.min(size - at);
        let ours = Zeroizing::new(sealed.read_at(at, length)?);
        let theirs = Zeroizing::new(original.read_at(at, length).map_err(|error| input(error.to_string()))?);
        if *ours != *theirs {
            return Ok(false);
        }
        at += length;
        control.progress()?;
    }
    control.check()?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::primitives::bytes::shows;
    use crate::tools::tools::FetchError;
    use crate::{chunk_encrypt, chunk_length, settings_key_create, settings_key_rewrap};

    const USER: &str = "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b";
    const OTHER: &str = "7b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b";
    const CHUNK: u64 = 8 * 1024 * 1024;

    /* Sealed by libsodium and node:crypto from this module's description: account key 32 bytes of 1,
     * settings key of 2, copies key of 3, nonces of 4, 5 and 6, content key of 7 and its nonce of 8. */
    const KEY_FILE: &str = concat!(
        "[\"hushos/copies-key\",1,\"BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE\",\"Kp7-LJU_srJID803iqWMbmy7F4BZGA4pU4U8X",
        "JJ4h5CqaGonomqDVuploOruDi9Z\",\"BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFrKM18iqDSIb7vArocUAOYzKbfGYVGcz_KJ",
        "bLlOs1wIY0w8LRSVm5c-TJaGdDgLjg\"]",
    );
    const CARD: &str = concat!(
        "AQYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBvF_JTLox9vJ1xGBqLn7FojdXJQ1aTalejcVEW1CTd783kCdJkvy1Qg-bkeaXOPr",
        "ghF0P70f_PMMnAsnRmG8RI5ZcMWK7sGscejWS2cEWyYvbShYn-2A7Bm0eV9Hhhtr7S2bxHYiKfBap0ddgPkciBZeeAp6tvrX",
        "-ExwwqLXPTf_mDXc4PKehVsYd4xWyJQz2NsszLf4lAYaTxFy6OCBlEn4guqNwR6FFyoTqTcIZw5G0tJN7SK3ceYpFcjHb4GG",
        "VVrEi54GijjVk5tl68IBl1u_zttOhl6sQwL_TISF8mTN7WFGIU9pNz9fAH8K9TXwRud5GklYFHnJPhshYqHHeQE_N8rdU-Jk",
        "YeMo-qho6-54VpippVXhs1T4XVbCE-6rbJCsRZtatgEr2Kyhb3e219QC2aCzguScuO4YE70sJt4J3PRI7q3bdHkfqGU5gi5s",
        "ARCr0w-OUREJcPf-mzjFKh2vKfMBa3FVPLukf8fVoe_7nF__Vh5V5o0FMp9iuCiFfz0YPfGcDW6Bz4j7lXPE4ZrBcfu5P10v",
        "Ftoiu1sROQ5VFkMUGjfspCr-b1PkQHEygkeGhjfNSMbxfGvx4wqAHmlosHL5pJxWzcI61AT-zvRnhtQ-frNKI1QOlqSk0yzb",
        "wXzxAVAZJNAmxevZSafVqFBzGBKAelSHXX15VF3l4QYse3vU08n_JiBcIu5lkmcQ1g",
    );

    fn place() -> CopyPlace {
        CopyPlace {
            workspace_id: "11111111-1111-4111-8111-111111111111".into(),
            node_id: "22222222-2222-4222-8222-222222222222".into(),
            version_id: "44444444-4444-4444-8444-444444444444".into(),
        }
    }

    fn opened(opening: CopiesKeyOpening) -> Arc<CopiesKey> {
        match opening {
            CopiesKeyOpening::Opened { key } => key,
            other => panic!("{other:?}"),
        }
    }

    fn card_of(opening: CopyCardOpening) -> CopyCard {
        match opening {
            CopyCardOpening::Opened { card } => card,
            other => panic!("{other:?}"),
        }
    }

    fn a_key() -> Arc<CopiesKey> {
        opened(copies_key_open(USER.into(), vec![1; 32], KEY_FILE.into()).unwrap())
    }

    fn a_card(name: &str) -> CopyCard {
        CopyCard {
            content: content_new(place().workspace_id, 1000, 300).unwrap(),
            name: name.into(),
            mime: Some("application/pdf".into()),
            modified: Some("2026-12-22T10:00:00.000Z".into()),
            sealed_here: false,
        }
    }

    /* Files written by one release have to open in the next: a changed label or layout loses them all. */
    #[test]
    fn a_key_and_a_card_another_library_sealed_open() {
        let card = card_of(a_key().open_card(place(), decode("card", CARD, None).unwrap()).unwrap());
        assert_eq!(
            (card.name.as_str(), card.mime.as_deref()),
            ("Reisepass Zo\u{eb}.pdf", Some("application/pdf"))
        );
        assert_eq!((card.modified, card.sealed_here), (None, true));
        assert_eq!(card.content.key, vec![7; 32]);
        assert_eq!(card.content.nonce, vec![8; 16]);
        assert_eq!(card.content.object_id, "66666666-6666-4666-8666-666666666666");
        assert_eq!(
            (card.content.suite, card.content.plaintext_size, card.content.thumbnail_bytes),
            (3, 1000, 0)
        );
    }

    /* Another device changed the account key: what was kept before opens, and asks for no more than the envelope. */
    #[test]
    fn what_was_kept_before_the_account_key_changed_opens_after() {
        let (before, after) = (random(32), random(32));
        let settings = settings_key_create(USER.into(), before.clone()).unwrap().envelope;
        let made = copies_key_create(USER.into(), before.clone(), settings.clone()).unwrap();
        let sealed = made.key.seal_card(place(), a_card("Passport.pdf")).unwrap();

        let opening = copies_key_open(USER.into(), after.clone(), made.file.clone()).unwrap();
        assert!(matches!(opening, CopiesKeyOpening::NeedsSettingsKey), "{opening:?}");
        let now = settings_key_rewrap(USER.into(), before.clone(), after.clone(), settings.clone()).unwrap();
        // The old envelope again, as a server that hasn't heard of the change serves it: nothing is written.
        assert!(copies_key_renew(USER.into(), after.clone(), settings, made.file.clone()).is_err());
        let renewed = copies_key_renew(USER.into(), after.clone(), now, made.file).unwrap();
        let key = opened(copies_key_open(USER.into(), after, renewed.file.clone()).unwrap());
        assert_eq!(card_of(key.open_card(place(), sealed).unwrap()).name, "Passport.pdf");
        assert!(matches!(
            copies_key_open(USER.into(), before, renewed.file).unwrap(),
            CopiesKeyOpening::NeedsSettingsKey
        ));
    }

    #[test]
    fn a_key_file_opens_for_its_own_account_and_not_once_changed() {
        let other = copies_key_open(OTHER.into(), vec![1; 32], KEY_FILE.into()).unwrap();
        assert!(matches!(other, CopiesKeyOpening::NeedsSettingsKey));
        // The settings key of another account, put beside this one's kept key by the server.
        let theirs = settings_key_create(USER.into(), vec![1; 32]).unwrap().envelope;
        assert!(copies_key_renew(USER.into(), vec![1; 32], theirs, KEY_FILE.into()).is_err());
        for index in 0..KEY_FILE.len() {
            let mut changed = KEY_FILE.as_bytes().to_vec();
            changed[index] ^= 1;
            let opening = copies_key_open(USER.into(), vec![1; 32], changed);
            assert!(!matches!(opening, Ok(CopiesKeyOpening::Opened { .. })), "byte {index}");
            changed = KEY_FILE.as_bytes()[..index].to_vec();
            assert!(copies_key_open(USER.into(), vec![1; 32], changed).is_err(), "{index} bytes");
        }
        let error = copies_key_open(USER.into(), vec![1; 31], KEY_FILE.into()).unwrap_err();
        assert!(matches!(error, CoreError::Input(_)), "a short key asks the server for nothing");
    }

    /* "Newer" is what keeps an older app from replacing it: a damaged one may be. */
    #[test]
    fn a_later_app_s_key_file_and_card_are_said_to_be_that() {
        let later = br#"["hushos/copies-key",2,{"x":1}]"#.to_vec();
        let long = format!("[\"hushos/copies-key\",2,\"{}\"]", "A".repeat(256 * 1024)).into_bytes();
        for file in [later, long, KEY_FILE.replace(",1,", ",2,").into_bytes()] {
            let opening = copies_key_open(USER.into(), vec![1; 32], file.clone()).unwrap();
            assert!(matches!(opening, CopiesKeyOpening::Newer));
            let settings = settings_key_create(USER.into(), vec![1; 32]).unwrap().envelope;
            assert!(copies_key_renew(USER.into(), vec![1; 32], settings, file).is_err());
        }
        let mut card = decode("card", CARD, None).unwrap();
        card[0] = 2;
        card.resize(CARD_MAX_BYTES * 2, 0);
        assert!(matches!(a_key().open_card(place(), card).unwrap(), CopyCardOpening::Newer));
    }

    #[test]
    fn a_card_opens_for_its_own_account_drive_item_and_version_alone() {
        let sealed = decode("card", CARD, None).unwrap();
        let elsewhere = "99999999-9999-4999-8999-999999999999".to_string();
        for at in [
            CopyPlace { workspace_id: elsewhere.clone(), ..place() },
            CopyPlace { node_id: elsewhere.clone(), ..place() },
            CopyPlace { version_id: elsewhere, ..place() },
            // Two ids the wrong way round.
            CopyPlace { node_id: place().version_id, version_id: place().node_id, ..place() },
        ] {
            assert!(
                matches!(a_key().open_card(at.clone(), sealed.clone()), Err(CoreError::Sealed(_))),
                "{at:?}"
            );
        }
        let theirs = CopiesKey { user: OTHER.into(), key: vec![3; 32].into() };
        assert!(theirs.open_card(place(), sealed.clone()).is_err(), "the same key under another account");
        let upper = CopyPlace { node_id: place().node_id.to_uppercase(), ..place() };
        assert!(a_key().open_card(upper, sealed).is_ok(), "an id is one id in either case");
    }

    #[test]
    fn a_card_with_one_changed_byte_or_cut_short_is_refused() {
        let sealed = decode("card", CARD, None).unwrap();
        for index in 1..sealed.len() {
            let mut changed = sealed.clone();
            changed[index] ^= 1;
            assert!(matches!(a_key().open_card(place(), changed), Err(CoreError::Sealed(_))), "byte {index}");
        }
        for length in [0, 1, NONCE_BYTES, sealed.len() - 1] {
            assert!(a_key().open_card(place(), sealed[..length].to_vec()).is_err(), "{length} bytes");
        }
    }

    /* Refused before it is written: once the readable copy is gone, a card that can't be read is a lost file. */
    #[test]
    fn a_card_that_could_not_open_its_file_is_never_sealed() {
        let with = |change: fn(&mut CopyCard)| {
            let mut card = a_card("a.pdf");
            change(&mut card);
            a_key().seal_card(place(), card)
        };
        assert!(with(|_| {}).is_ok());
        assert!(with(|card| card.content.workspace_id = OTHER.into()).is_err(), "another drive's");
        assert!(with(|card| card.content.key = vec![7; 31].into()).is_err());
        assert!(with(|card| card.content.nonce = vec![7; 24]).is_err());
        assert!(with(|card| card.content.suite = 9).is_err());
        assert!(with(|card| card.content.object_id = "object".into()).is_err());
        assert!(with(|card| card.name = "x".repeat(CARD_MAX_BYTES)).is_err());
        // The longest a name can be, in the letters that take the most room.
        assert!(with(|card| card.name = "\u{1f600}".repeat(255)).is_ok());
    }

    #[test]
    fn a_card_s_length_says_nothing_of_the_name_and_a_debug_print_nothing_of_the_key() {
        let length = |name: &str| a_key().seal_card(place(), a_card(name)).unwrap().len();
        assert_eq!(length("a.pdf"), length("Contract with a much longer name than that.pdf"));
        assert!(!shows(&format!("{:?}", a_key()), &[3; 32]));
        assert!(!shows(&format!("{:?}", a_card("a")), &a_card("a").content.key));
    }

    /* The same key and nonce over two contents is the one thing the cipher can't take. */
    #[test]
    fn no_two_files_are_sealed_under_one_key_or_nonce() {
        let (a, b) = (a_card("a").content, a_card("a").content);
        assert_ne!(a.key, b.key);
        assert_ne!(a.nonce, b.nonce);
        assert_ne!(a.object_id, b.object_id);
    }

    struct File(Vec<u8>);

    impl LocalSource for File {
        fn size(&self) -> u64 {
            self.0.len() as u64
        }
        fn read_at(&self, offset: u64, length: u64) -> Result<Vec<u8>, FetchError> {
            Ok(self.0[offset as usize..(offset + length) as usize].to_vec())
        }
    }

    /* A file sealed on the phone, as an app does it: its chunks one after another. */
    fn sealed(plain: &[u8]) -> (Content, Vec<u8>) {
        let content = content_new(place().workspace_id, plain.len() as u64, 0).unwrap();
        let layout = content_layout(content.suite, content.plaintext_size, 0).unwrap();
        let mut object = Vec::new();
        for index in 0..layout.chunk_count {
            let start = ((index * layout.chunk_bytes) as usize).min(plain.len());
            let length = chunk_length(content.plaintext_size, index) as usize;
            object.extend(
                chunk_encrypt(content.clone(), index, plain[start..start + length].to_vec()).unwrap(),
            );
        }
        (content, object)
    }

    fn matches(content: &Content, object: &[u8], original: &[u8]) -> CoreResult<bool> {
        let reader = VersionReader::over_file(Arc::new(File(object.to_vec())), content.clone(), None)?;
        copy_matches(reader, Arc::new(File(original.to_vec())), RunControl::new(30_000, None))
    }

    #[test]
    fn a_readable_copy_goes_only_for_a_sealed_one_that_opens_to_the_same_bytes() {
        let plain: Vec<u8> = (0..CHUNK + 1000).map(|i| ((i * 31) >> 3) as u8).collect();
        let (content, object) = sealed(&plain);
        assert_eq!(matches(&content, &object, &plain), Ok(true));
        for index in [0, CHUNK as usize, plain.len() - 1] {
            let mut other = plain.clone();
            other[index] ^= 1;
            assert_eq!(matches(&content, &object, &other), Ok(false), "byte {index}");
        }
        assert_eq!(matches(&content, &object, &plain[..plain.len() - 1]), Ok(false));
        // The last chunk damaged on its way to the disk.
        let mut damaged = object.clone();
        damaged[CHUNK as usize + 16 + 5] ^= 1;
        assert!(matches!(matches(&content, &damaged, &plain), Err(CoreError::Sealed(_))));
        // An empty file has nothing to compare, and must still open.
        let (content, object) = sealed(&[]);
        assert_eq!(matches(&content, &object, &[]), Ok(true));
        let mut damaged = object;
        damaged[0] ^= 1;
        assert!(matches!(matches(&content, &damaged, &[]), Err(CoreError::Sealed(_))));
    }

    #[test]
    fn a_comparison_cut_short_never_says_the_two_are_the_same() {
        let (content, object) = sealed(b"minutes");
        let control = RunControl::new(30_000, None);
        control.cancel();
        let reader = VersionReader::over_file(Arc::new(File(object)), content, None).unwrap();
        assert!(copy_matches(reader, Arc::new(File(b"minutes".to_vec())), control).is_err());
    }
}
