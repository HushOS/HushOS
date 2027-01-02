//! The files a phone keeps, sealed on it (docs/phone-lock-design.md, section 3).
//! Only the phones have this; the web keeps no files, so there is no twin.
//!
//! A kept file is two files: the **object**, the store's own ciphertext byte for
//! byte (or one sealed on the phone, [`content_new`]), and the **card**, what
//! opening it needs. The app reads and writes both; nothing here touches a disk.
//!
//! Kept key: 32 random bytes, one per account and phone, sealed under
//! HKDF-SHA-256 of the account's settings key (salt 32 zero bytes, info
//! `hushos/copies-key/v1`). The settings key exists once per account and every
//! change of the account key seals the same one again, so whoever can open the
//! account can open the kept key. Under the account key itself, a change made
//! on another device would lose every kept file.
//!
//! **Its file is never replaced while there is any card, whatever opening it
//! answered**, an error included: the key in it is the only one those cards open
//! with. [`kept_file_key_renew`]'s file is no exception, since it holds the same key.
//!
//! The labels say "copies": they are part of every seal, so they stay.
//!
//! Its file: the compact JSON
//! `["hushos/copies-key",1,settingsNonce,settingsCiphertext,sealed]`: the settings
//! key's envelope as last seen, so it opens without a connection, and the copies
//! key (base64url of nonce, ciphertext and tag), bound to
//! `["hushos/copies-key",1,userId]`.
//!
//! Card: `[1][24-byte nonce][XChaCha20-Poly1305]`, under HKDF of the kept key
//! with the info `["hushos/copies-card/v1",userId,workspaceId,nodeId,versionId]`
//! and bound to `["hushos/copies-card",1,userId,workspaceId,nodeId,versionId]`, so
//! one moved to another item or version doesn't open. Plaintext: the content key
//! (32), the content nonce (16), then the rest as JSON, padded with spaces to
//! 512-byte steps so the card's length says nothing of the name's.
//!
//! The card of a file in content suite 4 has a 2 for the 1, in its first byte and
//! in what it is bound to, and two values more in the JSON: `root` and, with a
//! thumbnail, `thumbnailHash`, both base64url. An app that doesn't read the suite
//! then finds a card newer than itself, and not a damaged one.
//!
//! List: what is kept, as the app writes it down. The same envelope as a card's,
//! under HKDF of the kept key with the info `["hushos/copies-list/v1",userId]` and
//! bound to `["hushos/copies-list",1,userId]`. Plaintext: the length of the app's
//! bytes (8, big-endian), the bytes, then zeros to a 512-byte step. It has no
//! limit: a list that couldn't be written would lose what was kept last.

use crate::drive::content_reading::{content_suite_known, JudgedRoot};
use crate::drive::content_v4::SIGNED_CONTENT_SUITE;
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
const LIST_DOMAIN: &str = "hushos/copies-list";
const LIST_LABEL: &str = "hushos/copies-list/v1";
const VERSION: u8 = 1;
/* A card's, of a file in content suite 4. */
const SIGNED_CARD_VERSION: u8 = 2;
const CONTENT_NONCE_BYTES: usize = 16;
const PAD_STEP: usize = 512;
/* Names are 255 characters at most; far past it, and small enough to read whole. */
const CARD_MAX_BYTES: usize = 16 * 1024;
const LENGTH_BYTES: usize = 8;
const COMPARE_STEP: u64 = 1024 * 1024;
const UNREADABLE: &str = "This kept file could not be opened. It may be damaged.";
const LIST_UNREADABLE: &str = "The files kept on this phone could not be read.";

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
pub struct KeptFileKey {
    user: String,
    key: SecretBytes,
}

impl std::fmt::Debug for KeptFileKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeptFileKey").field("user", &self.user).field("key", &Redacted).finish()
    }
}

/// A kept key and the file to keep it in.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SealedKeptFileKey {
    pub key: Arc<KeptFileKey>,
    /// Written whole. Read back from disk and opened before anything is sealed under the key.
    pub file: Vec<u8>,
}

/// What a kept key's file gave. None of these, nor an error, lets it be replaced while there is a card.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum KeptFileKeyOpening {
    Opened {
        key: Arc<KeptFileKey>,
    },
    /// The account key was changed since the file was written: ask the server for the settings key's
    /// envelope, then [`kept_file_key_renew`]. Nothing kept is lost, and nothing may be deleted.
    NeedsSettingsKey,
    /// The settings key opened and the kept key under it did not. Either the file is damaged, or the
    /// kept key was sealed under another settings key than the one beside it: two devices each made
    /// a first one and the server kept the other's. The two can't be told apart, so nothing may be
    /// deleted or written over.
    DoesNotOpen,
    /// A later app wrote it. Nothing may be written over it.
    Newer,
}

/// What [`kept_file_key_renew`] gave.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum KeptFileKeyRenewal {
    Renewed {
        sealed: SealedKeptFileKey,
    },
    /// As [`KeptFileKeyOpening::DoesNotOpen`]: the settings key is right for the account and the kept
    /// key isn't under it. The file stays as it is.
    DoesNotOpen,
    /// As [`KeptFileKeyOpening::Newer`].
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

/* The settings key's envelope and the sealed kept key; none when a later app wrote the file.
 * The version is read before this version's grammar and size are asked for: a later file may keep to
 * neither, and is not to be called damaged. */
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

/* None when it isn't under this settings key, or is damaged. */
fn open_kept_key(user: &str, settings_key: &[u8], sealed: &str) -> CoreResult<Option<Arc<KeptFileKey>>> {
    let sealed = decode("key", sealed, Some(NONCE_BYTES + KEY_BYTES + TAG_BYTES)).map_err(|_| refused())?;
    let wrap = hkdf(settings_key, KEY_LABEL)?;
    let key = open_key(wrap.as_slice(), &sealed, &key_context(user)?, "kept file key").ok();
    Ok(key.map(|key| Arc::new(KeptFileKey { user: user.to_string(), key: key.into() })))
}

/// A fresh kept key, for a phone that has neither its file nor any card: `settings_key` is the
/// envelope the server stores (an account without one gets one first, `settingsKeyCreate`). Made
/// under the lock that keeps the app and its share sheet to one, which looks again inside it.
///
/// ```
/// use hushos_core::{kept_file_key_create, kept_file_key_open, random_bytes, settings_key_create, KeptFileKeyOpening};
/// let user = "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b".to_string();
/// let account_key = random_bytes(32)?;
/// let settings = settings_key_create(user.clone(), account_key.clone())?;
/// let made = kept_file_key_create(user.clone(), account_key.clone(), settings.envelope)?;
/// assert!(matches!(kept_file_key_open(user.clone(), account_key, made.file.clone())?, KeptFileKeyOpening::Opened { .. }));
/// let other = random_bytes(32)?;
/// assert!(matches!(kept_file_key_open(user, other, made.file)?, KeptFileKeyOpening::NeedsSettingsKey));
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn kept_file_key_create(
    user_id: String,
    account_key: Vec<u8>,
    settings_key: SettingsKeyEnvelope,
) -> CoreResult<SealedKeptFileKey> {
    let account_key = Zeroizing::new(account_key);
    let user = lower(&user_id, "user id")?;
    let settings = settings_key_opened(&user, &account_key, &settings_key)?;
    let key = SecretBytes::from(random(KEY_BYTES));
    let wrap = hkdf(&settings, KEY_LABEL)?;
    let sealed = encode(&seal(wrap.as_slice(), &key, &key_context(&user)?)?);
    let file = key_file(&settings_key, &sealed)?;
    Ok(SealedKeptFileKey { key: Arc::new(KeptFileKey { user, key }), file })
}

fn settings_key_opened(
    user: &str,
    account_key: &Zeroizing<Vec<u8>>,
    envelope: &SettingsKeyEnvelope,
) -> CoreResult<Zeroizing<Vec<u8>>> {
    settings_key_open(user.to_string(), account_key.to_vec(), envelope.clone()).map(Zeroizing::new)
}

/// The kept key out of its file, without a connection. An error is a file that is damaged.
/// It isn't replaced either while there is a card.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn kept_file_key_open(
    user_id: String,
    account_key: Vec<u8>,
    file: Vec<u8>,
) -> CoreResult<KeptFileKeyOpening> {
    let account_key = Zeroizing::new(account_key);
    expect_len("accountKey", &account_key, KEY_BYTES)?;
    let user = lower(&user_id, "user id")?;
    let Some((envelope, sealed)) = read_key_file(&file)? else { return Ok(KeptFileKeyOpening::Newer) };
    let Ok(settings) = settings_key_opened(&user, &account_key, &envelope) else {
        return Ok(KeptFileKeyOpening::NeedsSettingsKey);
    };
    Ok(match open_kept_key(&user, &settings, &sealed)? {
        Some(key) => KeptFileKeyOpening::Opened { key },
        None => KeptFileKeyOpening::DoesNotOpen,
    })
}

/// The same kept key with the settings key's envelope as the server has it now: after
/// [`KeptFileKeyOpening::NeedsSettingsKey`], and when this phone changes the account key itself.
/// An error is a file that is damaged, or an envelope that isn't under this account key. The file
/// stays as it is then too.
///
/// ```
/// use hushos_core::{kept_file_key_create, kept_file_key_open, kept_file_key_renew, random_bytes, settings_key_create, settings_key_rewrap, KeptFileKeyOpening, KeptFileKeyRenewal};
/// let user = "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b".to_string();
/// let (before, after) = (random_bytes(32)?, random_bytes(32)?);
/// let settings = settings_key_create(user.clone(), before.clone())?.envelope;
/// let made = kept_file_key_create(user.clone(), before.clone(), settings.clone())?;
/// // Another device changed the account key.
/// let now = settings_key_rewrap(user.clone(), before, after.clone(), settings)?;
/// let KeptFileKeyRenewal::Renewed { sealed } = kept_file_key_renew(user.clone(), after.clone(), now, made.file)? else { panic!() };
/// assert!(matches!(kept_file_key_open(user, after, sealed.file)?, KeptFileKeyOpening::Opened { .. }));
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn kept_file_key_renew(
    user_id: String,
    account_key: Vec<u8>,
    settings_key: SettingsKeyEnvelope,
    file: Vec<u8>,
) -> CoreResult<KeptFileKeyRenewal> {
    let account_key = Zeroizing::new(account_key);
    let user = lower(&user_id, "user id")?;
    let Some((_, sealed)) = read_key_file(&file)? else { return Ok(KeptFileKeyRenewal::Newer) };
    let settings = settings_key_opened(&user, &account_key, &settings_key)?;
    let Some(key) = open_kept_key(&user, &settings, &sealed)? else {
        return Ok(KeptFileKeyRenewal::DoesNotOpen);
    };
    let file = key_file(&settings_key, &sealed)?;
    Ok(KeptFileKeyRenewal::Renewed { sealed: SealedKeptFileKey { key, file } })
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
    /// Of a file in content suite 4, always: the one its version was judged with when it was kept, and of that version:
    /// the card of another refuses it. The list of its chunks lies beside the object, and `content` opens with the two of them
    /// ([`crate::content_checked`]); where that list is gone or damaged, [`crate::HashReader`] makes it from the
    /// object. `content` itself comes back without one.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub root: Option<Arc<JudgedRoot>>,
    /// The version of the item's record that `name`, `mime` and `modified` are of. `None` on a card
    /// from before it was noted: they may be from before a rename.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub metadata_version: Option<u64>,
}

/// What a card gave.
// Opened one at a time and never held by the many; the bindings take no box.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum CopyCardOpening {
    Opened {
        card: CopyCard,
    },
    /// A later app wrote it, or its file is stored in a way only a later one reads: neither the card nor its object
    /// may be deleted or written over.
    Newer,
}

/// What the sealed list gave.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum KeptListOpening {
    /// The bytes [`KeptFileKey::seal_list`] was given. They hold names, so they never print.
    Opened { contents: SecretBytes },
    /// A later app wrote it. As with an error, what is kept isn't known: nothing may be deleted for
    /// it, and nothing written over it.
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
    /* Of content suite 4 alone, and left out otherwise. */
    #[serde(default, skip_serializing_if = "Option::is_none")]
    root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thumbnail_hash: Option<String>,
    /* An app that doesn't know it reads past it, and a card without it opens. */
    #[serde(default, skip_serializing_if = "Option::is_none")]
    metadata_version: Option<u64>,
}

struct Place {
    key: Zeroizing<[u8; KEY_BYTES]>,
    context: Vec<u8>,
    workspace: String,
}

impl KeptFileKey {
    fn place(&self, at: &CopyPlace, version: u8) -> CoreResult<Place> {
        let workspace = lower(&at.workspace_id, "workspace id")?;
        let node = lower(&at.node_id, "node id")?;
        let of = lower(&at.version_id, "version id")?;
        let ids = [json!(self.user), json!(workspace), json!(node), json!(of)];
        let info = encode_statement(&[&[json!(CARD_LABEL)], ids.as_slice()].concat())?;
        let context = encode_statement(&[&[json!(CARD_DOMAIN), json!(version)], ids.as_slice()].concat())?;
        Ok(Place { key: hkdf(&self.key, &info)?, context, workspace })
    }

    fn list(&self) -> CoreResult<(Zeroizing<[u8; KEY_BYTES]>, Vec<u8>)> {
        let info = encode_statement(&[json!(LIST_LABEL), json!(self.user)])?;
        let context = encode_statement(&[json!(LIST_DOMAIN), json!(VERSION), json!(self.user)])?;
        Ok((hkdf(&self.key, &info)?, context))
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

fn card_version(suite: u32) -> u8 {
    if suite == SIGNED_CONTENT_SUITE {
        SIGNED_CARD_VERSION
    } else {
        VERSION
    }
}

/* What a file in suite 4 is checked with, there for one of those and for no other. */
fn check_signed(content: &Content, root: Option<&JudgedRoot>, at: &CopyPlace) -> CoreResult<()> {
    let signed = content.suite == SIGNED_CONTENT_SUITE;
    let hashed = signed && content.thumbnail_bytes > 0;
    if root.is_some() != signed || content.thumbnail_hash.is_some() != hashed {
        return Err(input("Invalid kept file."));
    }
    if let Some(JudgedRoot { version_id, object_id, root }) = root {
        let is_its_own = version_id.eq_ignore_ascii_case(&at.version_id)
            && object_id.eq_ignore_ascii_case(&content.object_id);
        if !is_its_own {
            return Err(input("This root is another file's."));
        }
        decode("root", root, Some(32))?;
    }
    content.thumbnail_hash.as_ref().map_or(Ok(()), |hash| expect_len("thumbnail hash", hash, 32))
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl KeptFileKey {
    /// A kept file's card, sealed for its own account, drive, item and version.
    ///
    /// ```
    /// use hushos_core::{content_new, kept_file_key_create, random_bytes, settings_key_create, CopyCard, CopyCardOpening, CopyPlace};
    /// let user = "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b".to_string();
    /// let account_key = random_bytes(32)?;
    /// let settings = settings_key_create(user.clone(), account_key.clone())?.envelope;
    /// let key = kept_file_key_create(user, account_key, settings)?.key;
    /// let place = CopyPlace { workspace_id: "11111111-1111-4111-8111-111111111111".into(), node_id: "22222222-2222-4222-8222-222222222222".into(), version_id: "44444444-4444-4444-8444-444444444444".into() };
    /// let content = content_new(place.workspace_id.clone(), 1000, 0)?;
    /// let card = CopyCard { content, name: "Passport.pdf".into(), mime: None, modified: None, sealed_here: true, root: None, metadata_version: Some(1) };
    /// let sealed = key.seal_card(place.clone(), card)?;
    /// let CopyCardOpening::Opened { card } = key.open_card(place.clone(), sealed.clone())? else { panic!() };
    /// assert_eq!(card.name, "Passport.pdf");
    /// let elsewhere = CopyPlace { node_id: "33333333-3333-4333-8333-333333333333".into(), ..place };
    /// assert!(key.open_card(elsewhere, sealed).is_err());
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    pub fn seal_card(&self, place: CopyPlace, card: CopyCard) -> CoreResult<Vec<u8>> {
        let version = card_version(card.content.suite);
        let at = self.place(&place, version)?;
        check_content(&card.content)?;
        check_signed(&card.content, card.root.as_deref(), &place)?;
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
                root: card.root.map(|root| root.root.clone()),
                thumbnail_hash: card.content.thumbnail_hash.as_deref().map(encode),
                metadata_version: card.metadata_version,
            })
            .map_err(|_| input("Invalid kept file."))?,
        );
        let length = (KEY_BYTES + CONTENT_NONCE_BYTES + text.len()).next_multiple_of(PAD_STEP);
        if length > CARD_MAX_BYTES {
            return Err(input("Invalid kept file."));
        }
        let mut plaintext = Zeroizing::new(Vec::with_capacity(length));
        plaintext.extend_from_slice(&card.content.key);
        plaintext.extend_from_slice(&card.content.nonce);
        plaintext.extend_from_slice(text.as_bytes());
        plaintext.resize(length, b' ');
        let mut out = vec![version];
        out.extend(seal(at.key.as_slice(), &plaintext, &at.context)?);
        Ok(out)
    }

    /// A card opened, only for the place it was sealed for. An error is one that is damaged, or
    /// another place's.
    pub fn open_card(&self, place: CopyPlace, sealed: Vec<u8>) -> CoreResult<CopyCardOpening> {
        let version = match sealed.first() {
            Some(&version) if version > SIGNED_CARD_VERSION => return Ok(CopyCardOpening::Newer),
            Some(&version @ (VERSION | SIGNED_CARD_VERSION))
                if sealed.len() <= 1 + NONCE_BYTES + CARD_MAX_BYTES + TAG_BYTES =>
            {
                version
            }
            _ => return Err(refused()),
        };
        let at = self.place(&place, version)?;
        let plaintext =
            Zeroizing::new(open(at.key.as_slice(), &sealed[1..], &at.context).map_err(|_| refused())?);
        if plaintext.len() < KEY_BYTES + CONTENT_NONCE_BYTES {
            return Err(refused());
        }
        let (key, rest) = plaintext.split_at(KEY_BYTES);
        let (nonce, text) = rest.split_at(CONTENT_NONCE_BYTES);
        let text: CardText = serde_json::from_slice(text).map_err(|_| refused())?;
        if !content_suite_known(text.suite) {
            return Ok(CopyCardOpening::Newer);
        }
        if version != card_version(text.suite) {
            return Err(refused());
        }
        let thumbnail_hash = text.thumbnail_hash.map(|hash| decode("thumbnail hash", &hash, Some(32)));
        let content = Content {
            workspace_id: at.workspace,
            object_id: text.object_id,
            suite: text.suite,
            key: key.to_vec().into(),
            nonce: nonce.to_vec(),
            plaintext_size: text.size,
            thumbnail_bytes: text.thumbnail_bytes,
            thumbnail_hash: thumbnail_hash.transpose().map_err(|_| refused())?,
            hashes: None,
        };
        check_content(&content).map_err(|_| refused())?;
        // It was judged before it was kept, and the card opens for that version alone.
        let root = text.root.map(|root| {
            let (version_id, object_id) = (place.version_id.clone(), content.object_id.clone());
            Arc::new(JudgedRoot { version_id, object_id, root })
        });
        check_signed(&content, root.as_deref(), &place).map_err(|_| refused())?;
        Ok(CopyCardOpening::Opened {
            card: CopyCard {
                content,
                name: text.name,
                mime: text.mime,
                modified: text.modified,
                sealed_here: text.sealed_here,
                root,
                metadata_version: text.metadata_version,
            },
        })
    }

    /// The list of what is kept, sealed for its account: the app's own bytes, which come back as
    /// they are. No bytes at all are refused, since no list is written as nothing.
    ///
    /// ```
    /// use hushos_core::{kept_file_key_create, random_bytes, settings_key_create, KeptListOpening};
    /// let user = "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b".to_string();
    /// let account_key = random_bytes(32)?;
    /// let settings = settings_key_create(user.clone(), account_key.clone())?.envelope;
    /// let key = kept_file_key_create(user, account_key, settings)?.key;
    /// let sealed = key.seal_list(b"[]".to_vec())?;
    /// let KeptListOpening::Opened { contents } = key.open_list(sealed)? else { panic!() };
    /// assert_eq!(contents.to_vec(), b"[]");
    /// // A file cut to nothing is not an empty list.
    /// assert!(key.open_list(vec![]).is_err());
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    pub fn seal_list(&self, contents: Vec<u8>) -> CoreResult<Vec<u8>> {
        let contents = Zeroizing::new(contents);
        if contents.is_empty() {
            return Err(input("Invalid list."));
        }
        let (key, context) = self.list()?;
        let length = (LENGTH_BYTES + contents.len()).next_multiple_of(PAD_STEP);
        let mut plaintext = Zeroizing::new(Vec::with_capacity(length));
        plaintext.extend_from_slice(&(contents.len() as u64).to_be_bytes());
        plaintext.extend_from_slice(&contents);
        plaintext.resize(length, 0);
        let mut out = vec![VERSION];
        out.extend(seal(key.as_slice(), &plaintext, &context)?);
        Ok(out)
    }

    /// The list opened. **An error is "can't tell", never "nothing is kept"**: the list is damaged or
    /// another account's, and what it named may still be there. An older list put back is not noticed.
    pub fn open_list(&self, sealed: Vec<u8>) -> CoreResult<KeptListOpening> {
        let unreadable = || CoreError::Sealed(LIST_UNREADABLE.into());
        match sealed.first() {
            Some(&VERSION) => {}
            Some(&version) if version > VERSION => return Ok(KeptListOpening::Newer),
            _ => return Err(unreadable()),
        }
        let (key, context) = self.list()?;
        let plaintext =
            Zeroizing::new(open(key.as_slice(), &sealed[1..], &context).map_err(|_| unreadable())?);
        let (length, rest) = plaintext.split_first_chunk::<LENGTH_BYTES>().ok_or_else(unreadable)?;
        let length = usize::try_from(u64::from_be_bytes(*length)).map_err(|_| unreadable())?;
        let contents = rest.get(..length).ok_or_else(unreadable)?;
        Ok(KeptListOpening::Opened { contents: contents.to_vec().into() })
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
        thumbnail_hash: None,
        hashes: None,
    };
    check_content(&content)?;
    Ok(content)
}

/// Whether a sealed copy holds the file `original` does, byte for byte, reading both from disk:
/// what lets the readable one go. An error is a sealed copy that doesn't open, or a read that
/// failed. The thumbnail has to open too, when there is one: nothing on the phone could make up for
/// it later, and the sealed copy of a waiting upload is the one the server gets.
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
    sealed.check_thumbnail()?;
    control.check()?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::primitives::bytes::shows;
    use crate::tools::tools::FetchError;
    use crate::{chunk_encrypt, chunk_length, settings_key_create, settings_key_rewrap, thumbnail_encrypt};

    const USER: &str = "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b";
    const OTHER: &str = "7b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b";
    const CHUNK: u64 = 8 * 1024 * 1024;

    /* Sealed by libsodium and node:crypto from this module's description: account key 32 bytes of 1,
     * settings key of 2, kept key of 3, nonces of 4, 5 and 6, content key of 7 and its nonce of 8. */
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

    /* The same way for a file in suite 4, with a nonce of 10, a root of 11 and the thumbnail's hash of 12. */
    const CARD_2: &str = concat!(
        "AgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCuNtbeu0YURYs-iw7D9TK6wBQljrUvFRCFSH1JDYTlD9Y82VDt5UCETDymSl2Svx7",
        "c63bAvuUOqbMg7yDknSZudY9t1vA09vtWj-xQj_KPA2ArQv_sXBM_8J6ILnTFIzGTBPuWIeEcPFFtMCuxFQ72qT2OA5vdl5-C",
        "rYVtNrhpAR9s5MNdmP0O-2y3WoyFVBvIg_JM4vK0pyzSi57h32YG-XuXF0yFqw7srdfu7p5jaxkKcZD6me91_XxjvTDS11bsK",
        "KzEKEwJSnx32w_JjeHqvTAmg3KFp-AsC2i5HwfeuQXlltmAMf1Z1DuIHBmaGaoM0g9s9sEwAMXMWGeEqyaNP05q8KaEuffYdr",
        "dbqE3jfbaeWzkodn8mrMucHFMjE6TyloJrpmbgV9BWG376SClLjRp-7lHy6XQnGJY24djYl1FzFECLaDn6Nik1VkFpkQJC-ol",
        "j9G_Am6evywqVTKGSB189nYEi5RIIXRf6sbiT7HcSiMC0JldtltPQ8_-RcWA3dzDUs0YXCX54G90WRsPQvQGB76eEgGNqYE7P",
        "emN_z1Lp6cKWbTmGC-gfZpuFrlfpSZoAsX6qHAO8Vmp3X5tAu5MKCkpngRWBrJ_pj3r0367uh4m4XPoY1hXGbBvuzV3XvgN-S",
        "NALVvb_wb40JrTsHt7FAGFhqrlTjCCSpJpPi_WGFgYmQP6xfaSwI7_oemTw",
    );

    /* The same way, under the same kept key, with a nonce of 9. */
    const LIST: &str = concat!(
        "AQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCUocdRb6-EVUG1D-Gb_B29mNeKxXWyOiMOkRGbYZYTcQCLdqCgQJJ1aP27Mp8xAa",
        "4_aqc--5Bbd_-A3PCKoHx7J2LZQkIC38d4FqfXItRgjnGOV9dbAXL8BGI8gi3BenOEIFTAtnkfG4zaFd1kokOX69MZ7arVW7",
        "SfeAL5CPgZdqZXdOyaBmmIwv7oYOHFowKvLMRjMGZJE9JgdpFOrwgsWWQOIm2_WS4ttACcGlIF_EyrEoVrhigEoGpRkKjtwK",
        "WBdjsKYWjkMODqCd7PoXBH_K13dHe1j1lP5MbP22oZeLcUdOTIrb4ZMTnSzv6vA1Mfs9Yr0Qnx8xls1UTdo6wf9k-3zrASY3",
        "oSKv1yFfCnBLb89PP28xqkQZWn1gYWBaPDyVmv2pXWRIaxVi2mVn7Lw4yG3pnP-npAw1sY087NsS0otxlda779uDtuGWzn7C",
        "_0hd2rTstvQQKB2FR9UBZf66pRav1IwQ827fGAeYC-LdmHh-tL3n_0Qjo7lYCJBVk3U1T7FYFyJVDGjbnbMGrNDtf2-lywWC",
        "5RvWCC3U-gtqI7BjenF8bW8jgoCqfs7fLJDDigumgWLYwE_QhYTq074gVCSJysMvWGAQtuEmOXCjT0IIsOBV4daX9yHsZq_r",
        "VS-NAR5xSTnlC-nYvFZzKJQS2ALMEus3s0zP1wwEqrihbzhDaUvjsWkpP_DmPBRV4w",
    );
    const LISTED: &str = r#"{"files":[{"name":"Reisepass Zo\u00eb.pdf"}]}"#;

    fn place() -> CopyPlace {
        CopyPlace {
            workspace_id: "11111111-1111-4111-8111-111111111111".into(),
            node_id: "22222222-2222-4222-8222-222222222222".into(),
            version_id: "44444444-4444-4444-8444-444444444444".into(),
        }
    }

    fn opened(opening: KeptFileKeyOpening) -> Arc<KeptFileKey> {
        match opening {
            KeptFileKeyOpening::Opened { key } => key,
            other => panic!("{other:?}"),
        }
    }

    fn card_of(opening: CopyCardOpening) -> CopyCard {
        match opening {
            CopyCardOpening::Opened { card } => card,
            other => panic!("{other:?}"),
        }
    }

    fn a_key() -> Arc<KeptFileKey> {
        opened(kept_file_key_open(USER.into(), vec![1; 32], KEY_FILE.into()).unwrap())
    }

    fn a_card(name: &str) -> CopyCard {
        CopyCard {
            content: content_new(place().workspace_id, 1000, 300).unwrap(),
            name: name.into(),
            mime: Some("application/pdf".into()),
            modified: Some("2026-12-22T10:00:00.000Z".into()),
            sealed_here: false,
            root: None,
            metadata_version: Some(7),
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
        // From before the record's version was noted: the name says nothing of being the latest.
        assert_eq!(card.metadata_version, None);
        assert_eq!(card.content.key, vec![7; 32]);
        assert_eq!(card.content.nonce, vec![8; 16]);
        assert_eq!(card.content.object_id, "66666666-6666-4666-8666-666666666666");
        assert_eq!(
            (card.content.suite, card.content.plaintext_size, card.content.thumbnail_bytes),
            (3, 1000, 0)
        );

        let card = card_of(a_key().open_card(place(), decode("card", CARD_2, None).unwrap()).unwrap());
        assert_eq!((card.name.as_str(), card.content.suite), ("Reisepass Zo\u{eb}.pdf", 4));
        assert_eq!(card.content.thumbnail_hash, Some(vec![12; 32]));
        let root = card.root.unwrap();
        assert_eq!((&root.root, &root.version_id), (&encode(&[11; 32]), &place().version_id));
    }

    /* Another device changed the account key: what was kept before opens, and asks for no more than the envelope. */
    #[test]
    fn what_was_kept_before_the_account_key_changed_opens_after() {
        let (before, after) = (random(32), random(32));
        let settings = settings_key_create(USER.into(), before.clone()).unwrap().envelope;
        let made = kept_file_key_create(USER.into(), before.clone(), settings.clone()).unwrap();
        let sealed = made.key.seal_card(place(), a_card("Passport.pdf")).unwrap();

        let opening = kept_file_key_open(USER.into(), after.clone(), made.file.clone()).unwrap();
        assert!(matches!(opening, KeptFileKeyOpening::NeedsSettingsKey), "{opening:?}");
        let now = settings_key_rewrap(USER.into(), before.clone(), after.clone(), settings.clone()).unwrap();
        // The old envelope again, as a server that hasn't heard of the change serves it: nothing is written.
        assert!(kept_file_key_renew(USER.into(), after.clone(), settings, made.file.clone()).is_err());
        let renewal = kept_file_key_renew(USER.into(), after.clone(), now, made.file).unwrap();
        let KeptFileKeyRenewal::Renewed { sealed: renewed } = renewal else { panic!("{renewal:?}") };
        let key = opened(kept_file_key_open(USER.into(), after, renewed.file.clone()).unwrap());
        let card = card_of(key.open_card(place(), sealed).unwrap());
        assert_eq!((card.name.as_str(), card.metadata_version), ("Passport.pdf", Some(7)));
        assert!(matches!(
            kept_file_key_open(USER.into(), before, renewed.file).unwrap(),
            KeptFileKeyOpening::NeedsSettingsKey
        ));
    }

    #[test]
    fn a_key_file_opens_for_its_own_account_and_not_once_changed() {
        let other = kept_file_key_open(OTHER.into(), vec![1; 32], KEY_FILE.into()).unwrap();
        assert!(matches!(other, KeptFileKeyOpening::NeedsSettingsKey));
        for index in 0..KEY_FILE.len() {
            let mut changed = KEY_FILE.as_bytes().to_vec();
            changed[index] ^= 1;
            let opening = kept_file_key_open(USER.into(), vec![1; 32], changed);
            assert!(!matches!(opening, Ok(KeptFileKeyOpening::Opened { .. })), "byte {index}");
            changed = KEY_FILE.as_bytes()[..index].to_vec();
            assert!(kept_file_key_open(USER.into(), vec![1; 32], changed).is_err(), "{index} bytes");
        }
        let error = kept_file_key_open(USER.into(), vec![1; 31], KEY_FILE.into()).unwrap_err();
        assert!(matches!(error, CoreError::Input(_)), "a short key asks the server for nothing");
    }

    /* Two devices each made a first settings key, and the server kept the one this phone didn't seal
     * under. Nothing is damaged, and said to be, the file would be replaced and every kept file lost. */
    #[test]
    fn a_kept_key_under_another_settings_key_than_the_server_s_is_not_called_damaged() {
        let mine = settings_key_create(USER.into(), vec![1; 32]).unwrap().envelope;
        let made = kept_file_key_create(USER.into(), vec![1; 32], mine).unwrap();
        let theirs = settings_key_create(USER.into(), vec![1; 32]).unwrap().envelope;
        let renewal = kept_file_key_renew(USER.into(), vec![1; 32], theirs.clone(), made.file.clone());
        assert!(matches!(renewal, Ok(KeptFileKeyRenewal::DoesNotOpen)), "{renewal:?}");
        let (_, sealed) = read_key_file(&made.file).unwrap().unwrap();
        let beside = key_file(&theirs, &sealed).unwrap();
        let opening = kept_file_key_open(USER.into(), vec![1; 32], beside);
        assert!(matches!(opening, Ok(KeptFileKeyOpening::DoesNotOpen)), "{opening:?}");
    }

    /* "Newer" is what an older app can say of it; "damaged" would be a guess. */
    #[test]
    fn a_later_app_s_key_file_and_card_are_said_to_be_that() {
        let later = br#"["hushos/copies-key",2,{"x":1}]"#.to_vec();
        let long = format!("[\"hushos/copies-key\",2,\"{}\"]", "A".repeat(256 * 1024)).into_bytes();
        for file in [later, long, KEY_FILE.replace(",1,", ",2,").into_bytes()] {
            let opening = kept_file_key_open(USER.into(), vec![1; 32], file.clone()).unwrap();
            assert!(matches!(opening, KeptFileKeyOpening::Newer));
            let settings = settings_key_create(USER.into(), vec![1; 32]).unwrap().envelope;
            let renewal = kept_file_key_renew(USER.into(), vec![1; 32], settings, file);
            assert!(matches!(renewal, Ok(KeptFileKeyRenewal::Newer)));
        }
        let mut card = decode("card", CARD, None).unwrap();
        card[0] = SIGNED_CARD_VERSION + 1;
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
        let theirs = KeptFileKey { user: OTHER.into(), key: vec![3; 32].into() };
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

    fn listed(opening: CoreResult<KeptListOpening>) -> Vec<u8> {
        match opening {
            Ok(KeptListOpening::Opened { contents }) => contents.to_vec(),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_list_another_library_sealed_opens() {
        assert_eq!(listed(a_key().open_list(decode("list", LIST, None).unwrap())), LISTED.as_bytes());
    }

    /* What the app wrote comes back to the byte, at each side of a step and at a size no limit was thought of for. */
    #[test]
    fn a_list_of_any_length_comes_back_as_it_was() {
        for length in [1, 503, 504, 505, 8 * 1024 * 1024] {
            // It ends in zeros, as the padding does.
            let mut contents = vec![7; length];
            contents[length / 2..].fill(0);
            let sealed = a_key().seal_list(contents.clone()).unwrap();
            assert!(listed(a_key().open_list(sealed)) == contents, "{length} bytes");
        }
    }

    /* Read as empty, a damaged list would be written over by the next file kept, and every copy it named lost. */
    #[test]
    fn a_list_that_is_damaged_or_another_account_s_is_an_error_and_never_an_empty_one() {
        let sealed = decode("list", LIST, None).unwrap();
        for index in [0, 1, NONCE_BYTES, NONCE_BYTES + 1, 500, sealed.len() - 1] {
            let mut changed = sealed.clone();
            changed[index] ^= 1;
            assert!(matches!(a_key().open_list(changed), Err(CoreError::Sealed(_))), "byte {index}");
        }
        for length in [0, 1, NONCE_BYTES, sealed.len() - 1] {
            let answer = a_key().open_list(sealed[..length].to_vec());
            assert!(matches!(answer, Err(CoreError::Sealed(_))), "{length} bytes");
        }
        let theirs = KeptFileKey { user: OTHER.into(), key: vec![3; 32].into() };
        assert!(theirs.open_list(sealed).is_err(), "the same key under another account");
        assert!(a_key().seal_list(vec![]).is_err(), "a list that failed to be written down");
    }

    #[test]
    fn a_later_app_s_list_is_said_to_be_that() {
        for later in [vec![2], [vec![2], decode("list", LIST, None).unwrap()].concat()] {
            assert!(matches!(a_key().open_list(later), Ok(KeptListOpening::Newer)));
        }
    }

    #[test]
    fn a_list_s_length_says_nothing_of_its_names_and_a_debug_print_shows_none() {
        let length = |name: &str| a_key().seal_list(name.into()).unwrap().len();
        assert_eq!(length("a.pdf"), length("Contract with a much longer name than that.pdf"));
        let opening = a_key().open_list(decode("list", LIST, None).unwrap()).unwrap();
        let printed = format!("{opening:?}");
        assert!(!printed.contains("Reisepass") && !shows(&printed, LISTED.as_bytes()), "{printed}");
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
    fn sealed(plain: &[u8], thumbnail: &[u8]) -> (Content, Vec<u8>) {
        let bytes = thumbnail.len() as u32;
        let content = content_new(place().workspace_id, plain.len() as u64, bytes).unwrap();
        let layout = content_layout(content.suite, content.plaintext_size, bytes).unwrap();
        let mut object = Vec::new();
        for index in 0..layout.chunk_count {
            let start = ((index * layout.chunk_bytes) as usize).min(plain.len());
            let length = chunk_length(content.plaintext_size, index) as usize;
            object.extend(
                chunk_encrypt(content.clone(), index, plain[start..start + length].to_vec()).unwrap(),
            );
        }
        if !thumbnail.is_empty() {
            object.extend(thumbnail_encrypt(content.clone(), thumbnail.to_vec()).unwrap());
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
        let (content, object) = sealed(&plain, &[]);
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
        let (content, object) = sealed(&[], &[]);
        assert_eq!(matches(&content, &object, &[]), Ok(true));
        let mut damaged = object;
        damaged[0] ^= 1;
        assert!(matches!(matches(&content, &damaged, &[]), Err(CoreError::Sealed(_))));
    }

    /* The readable copy goes afterwards: a thumbnail damaged on its way to the disk is seen now or never. */
    #[test]
    fn a_readable_copy_goes_only_once_the_thumbnail_opens_too() {
        for plain in [&b"a photo"[..], &[]] {
            let (content, object) = sealed(plain, &[9; 300]);
            assert_eq!(matches(&content, &object, plain), Ok(true));
            for from_the_end in [1, 16 + 300] {
                let mut damaged = object.clone();
                let at = damaged.len() - from_the_end;
                damaged[at] ^= 1;
                let answer = matches(&content, &damaged, plain);
                assert!(matches!(answer, Err(CoreError::Sealed(_))), "{from_the_end} from the end");
            }
        }
    }

    #[test]
    fn a_comparison_cut_short_never_says_the_two_are_the_same() {
        let (content, object) = sealed(b"minutes", &[]);
        let control = RunControl::new(30_000, None);
        control.cancel();
        let reader = VersionReader::over_file(Arc::new(File(object)), content, None).unwrap();
        assert!(copy_matches(reader, Arc::new(File(b"minutes".to_vec())), control).is_err());
    }

    /* What a file in suite 4 is checked with is kept with it: a phone without a connection has nowhere else to ask. */
    #[test]
    fn a_kept_file_in_suite_4_keeps_what_it_is_checked_with() {
        use crate::drive::content_reading::tests::signed;
        let file = signed(1000, 300);
        let of = |version_id: String, object_id: String| JudgedRoot {
            version_id,
            object_id,
            root: file.root.root.clone(),
        };
        let root = of(place().version_id, file.content.object_id.clone());
        let content = Content { workspace_id: place().workspace_id, ..file.content.clone() };
        let card =
            CopyCard { content: content.clone(), root: Some(root.clone().into()), ..a_card("Passport.pdf") };
        let key = a_key();
        let sealed = key.seal_card(place(), card.clone()).unwrap();
        // An app that knows version 1 alone finds a card newer than itself, by the byte, and leaves it where it is.
        assert_eq!((sealed[0], key.seal_card(place(), a_card("a.pdf")).unwrap()[0]), (2, 1));
        assert!(key.open_card(place(), [&[1], &sealed[1..]].concat()).is_err());
        let opened = card_of(key.open_card(place(), sealed.clone()).unwrap());
        assert_eq!(opened.content.thumbnail_hash, content.thumbnail_hash);
        let checked =
            crate::content_checked(opened.content, file.list.clone(), opened.root.unwrap()).unwrap();
        assert_eq!(crate::chunk_decrypt(checked, 0, file.parts[0].clone()).unwrap(), file.plain);

        let unhashed = Content { thumbnail_hash: None, ..content };
        for lacking in [
            CopyCard { root: None, ..card.clone() },
            CopyCard { root: Some(JudgedRoot { root: "a".into(), ..root.clone() }.into()), ..card.clone() },
            // Another version's, and another file's.
            CopyCard { root: Some(of(OTHER.into(), root.object_id.clone()).into()), ..card.clone() },
            CopyCard { root: Some(of(root.version_id.clone(), OTHER.into()).into()), ..card.clone() },
            CopyCard { content: unhashed, ..card },
            CopyCard { root: Some(root.into()), ..a_card("Passport.pdf") },
        ] {
            assert!(key.seal_card(place(), lacking).is_err());
        }

        // A file of a suite only a later release reads: the card opens, and is no damaged one.
        let of = |version, suite: u32| {
            let at = key.place(&place(), version).unwrap();
            let text = format!(
                r#"{{"objectId":"{}","suite":{suite},"size":1,"thumbnailBytes":0,"name":"a","mime":null,"modified":null,"sealedHere":false}}"#,
                place().version_id
            );
            let sealed =
                seal(at.key.as_slice(), &[&[0; 48][..], text.as_bytes()].concat(), &at.context).unwrap();
            key.open_card(place(), [&[version][..], &sealed].concat())
        };
        assert!(matches!(of(1, 5), Ok(CopyCardOpening::Newer)));
        // And a file of suite 3 has a card of version 1 alone.
        assert!(matches!(of(1, 3), Ok(CopyCardOpening::Opened { .. })));
        assert!(of(2, 3).is_err());
    }
}
