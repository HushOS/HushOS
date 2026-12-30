//! The keys of a link that lets people add files (docs/editable-links-design.md
//! 17), as `packages/crypto/src/drive/add-files.ts` makes them. Whoever has the
//! link seals files to keys of the link's own, and only who holds the link's
//! seed opens them: in My files the person who made it, in a family's folder
//! its members too (`add_links_document.rs`).
//!
//! - The seed makes the link's X25519 and ML-KEM-1024 keys. It stays in the
//!   maker's record, sealed under a key from their settings key.
//! - The box holds the public halves, under the link key every link has
//!   (`links.rs`). The secret in the address is a digest over them, so a server
//!   that swaps them is refused before anything is sent.
//! - The pin stands in the address beside them: in a family's folder it names
//!   the key the family signed with when the link was made, in My files it is
//!   zeros. Nothing goes by it yet; an address can't be given it later.
//! - The pass is what a visitor shows the server: it follows from the link key,
//!   so a wrong password gives another one.
//! - A drop is one sent file: a key sealed to the link's public keys, and under
//!   it the box: which content suite the file is in, what that suite needs to
//!   open it, and what the sender's device says of it.
//!
//! Every key is HKDF-SHA-256 with one salt and an info that names its use and
//! the link. Every seal is a 24-byte nonce and XChaCha20-Poly1305 bound to what
//! it belongs to. One version, one length, but for a maker's record from before
//! there were pins ([`records_seed`]).

use crate::drive::content_v4::{read_signed_record, signed_record_bytes, SIGNED_CONTENT_SUITE};
use crate::drive::drive::{
    ambiguous_json, check_name, read_version_record, version_record, ContentKey, CONTENT_SUITE,
};
use crate::drive::short_text::{
    pack_short_text, showable_short_text, shows_something, tidy_short_text, unpack_short_text,
    ShortTextRefusal, LINK_TEXT_MAX_CHARACTERS, SENDER_NAME_MAX_CHARACTERS,
};
use crate::primitives::bytes::{
    encode, expect_len, random, same_bytes, Redacted, SecretBytes, KEY_BYTES, NONCE_BYTES, TAG_BYTES,
};
use crate::primitives::canonical::{digest_of, encode_statement, integer, uuid};
use crate::primitives::envelope::{open, seal};
use crate::primitives::error::{input, unknown_suite, CoreError, CoreResult};
use crate::primitives::ids::{derive_id, IdKind, NewId, ID_SEED_BYTES};
use crate::primitives::pq_v3::kem_1024_public_key;
use crate::primitives::sealing_v3::{open_anonymous_v3, seal_anonymous_v3, AnonymousKind};
use crate::primitives::sizes::{
    ADD_FILES_BOX, ADD_FILES_MAKER_RECORD, ADD_FILES_MAKER_RECORD_BEFORE, ADD_FILES_PUBLIC_KEYS,
    ADD_FILES_TITLE, ML_KEM_1024, VERSION_RECORD, VERSION_RECORD_4,
};
use hkdf::Hkdf;
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};
use std::fmt;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

const SALT: &[u8] = b"hushos/drive/request/v1";
const DOMAIN: &str = "hushos/drive/request";
const DROP: &str = "hushos/drive/request-drop";
const DROP_INFO: &[u8] = b"hushos/drive/request-drop/v1";
/*
 * A drop's box, before it is sealed: its form, the content suite, what that suite needs, the details as
 * JSON, and spaces up to a whole number of steps. The first two bytes stay where they are in every later form.
 */
const BOX_FORM: u8 = 2;
const BOX_HEAD: usize = 2;
const BOX_STEP: usize = 256;
const BOX_STEPS_MAX: usize = 17;
const ROOT_BYTES: usize = 32;

const LINK_CHANGED: &str = "This link could not be opened. It may be incomplete or damaged.";
const RECORD_UNREADABLE: &str = "This link’s keys could not be opened.";
const DROP_UNREADABLE: &str = "This file could not be opened. It may be damaged.";

/// The link a box, a title or a secret belongs to.
#[derive(Debug, Clone)]
pub struct AddFilesContext {
    pub workspace_id: String,
    pub link_id: String,
}

/// What binds a maker's record to their account, the folder and the link.
#[derive(Debug, Clone)]
pub struct MakerContext {
    pub user_id: String,
    pub workspace_id: String,
    pub node_id: String,
    pub link_id: String,
    /// Goes up with every new password, so that a record from before one is told apart.
    pub generation: u64,
}

/// What binds a sent file to the link it came through and to its object.
#[derive(Debug, Clone)]
pub struct DropContext {
    pub workspace_id: String,
    pub link_id: String,
    pub drop_id: String,
    pub object_id: String,
}

fn id(value: &str, what: &str) -> CoreResult<Value> {
    let lower = value.to_lowercase();
    uuid(&lower, what)?;
    Ok(json!(lower))
}

fn link_statement(name: &str, ctx: &AddFilesContext) -> CoreResult<Vec<u8>> {
    encode_statement(&[
        json!(format!("{DOMAIN}/{name}")),
        json!(1),
        id(&ctx.workspace_id, "workspace id")?,
        id(&ctx.link_id, "link id")?,
    ])
}

fn exactly(value: &[u8], length: usize, what: &str) -> CoreResult<()> {
    if value.len() != length {
        return Err(input(format!("Invalid {what}.")));
    }
    Ok(())
}

fn derive(from: &[u8], name: &str, length: usize, link_id: &str) -> CoreResult<Zeroizing<Vec<u8>>> {
    derive_of(from, name, length, link_id, vec![])
}

/* `of`: what else it is for, where the link alone doesn't say it. */
fn derive_of(
    from: &[u8],
    name: &str,
    length: usize,
    link_id: &str,
    of: Vec<Value>,
) -> CoreResult<Zeroizing<Vec<u8>>> {
    exactly(from, KEY_BYTES, "link key")?;
    let mut info = vec![json!(DOMAIN), json!(1), json!(name), id(link_id, "link id")?];
    info.extend(of);
    let info = encode_statement(&info)?;
    let mut key = Zeroizing::new(vec![0u8; length]);
    Hkdf::<Sha256>::new(Some(SALT), from).expand(&info, &mut key).map_err(|_| input("HKDF failed"))?;
    Ok(key)
}

fn unsealed(key: &[u8], envelope: &[u8], aad: &[u8], refused: &str) -> CoreResult<Zeroizing<Vec<u8>>> {
    open(key, envelope, aad).map(Zeroizing::new).map_err(|_| CoreError::Sealed(refused.into()))
}

// ---------------------------------------------------------------------------
// The link's keys, its box and the secret in its address
// ---------------------------------------------------------------------------

/// The keys a link's seed makes.
#[derive(Clone)]
pub struct AddFilesKeys {
    /// 1600 bytes: X25519, then ML-KEM-1024, as the box holds them.
    pub public_keys: Vec<u8>,
    pub private_key: SecretBytes,
    pub kem_seed: SecretBytes,
}

impl fmt::Debug for AddFilesKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AddFilesKeys").field("private_key", &Redacted).finish_non_exhaustive()
    }
}

/// The keys of the link whose seed this is: 32 random bytes that never change while it lives.
///
/// ```
/// use hushos_core::{add_files_keys, random_bytes};
/// let link = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
/// let seed = random_bytes(32)?;
/// let keys = add_files_keys(seed.clone(), link.into())?;
/// assert_eq!(keys.public_keys.len(), 1600);
/// assert_eq!(add_files_keys(seed, link.into())?.public_keys, keys.public_keys);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
pub fn add_files_keys(seed: Vec<u8>, link_id: String) -> CoreResult<AddFilesKeys> {
    let seed = Zeroizing::new(seed);
    exactly(&seed, KEY_BYTES, "link seed")?;
    let private_key = derive(&seed, "x25519", KEY_BYTES, &link_id)?;
    let kem_seed = derive(&seed, "ml-kem-1024", ML_KEM_1024.seed, &link_id)?;
    let own = Zeroizing::new(<[u8; KEY_BYTES]>::try_from(private_key.as_slice()).expect("32 bytes"));
    let x25519 = PublicKey::from(&StaticSecret::from(*own)).to_bytes();
    Ok(AddFilesKeys {
        public_keys: [x25519.as_slice(), &kem_1024_public_key(&kem_seed)?].concat(),
        private_key: private_key.to_vec().into(),
        kem_seed: kem_seed.to_vec().into(),
    })
}

/// The key a family signs with now, as this device checked it
/// ([`AcceptedRosters`](crate::AcceptedRosters)).
#[derive(Debug, Clone)]
pub struct FamilyKey {
    pub group_id: String,
    pub group_key_version: u64,
    pub group_key_digest: String,
}

/// The pin of a new link: of the family whose folder it is on, or of My files
/// (`None`), where there is nobody to name. It differs from link to link, so it
/// tells whoever has the address nothing.
pub fn add_files_pin(link_id: String, family: Option<FamilyKey>) -> CoreResult<Vec<u8>> {
    let Some(family) = family else { return Ok(vec![0; KEY_BYTES]) };
    let statement = encode_statement(&[
        json!(format!("{DOMAIN}/renewer")),
        json!(1),
        id(&link_id, "link id")?,
        id(&family.group_id, "group id")?,
        json!(integer(family.group_key_version, "group key version")?),
        json!(digest_of(&family.group_key_digest, "group key digest")?),
    ])?;
    Ok(Sha256::digest(statement).to_vec())
}

/// What stands after the # in the link's address: it names the public keys,
/// blinded, so it says nothing of them, and the pin ([`add_files_pin`]).
pub fn add_files_secret(
    ctx: AddFilesContext,
    blind: Vec<u8>,
    pin: Vec<u8>,
    public_keys: Vec<u8>,
) -> CoreResult<Vec<u8>> {
    secret_of(&ctx, &Zeroizing::new(blind), &pin, &public_keys)
}

fn secret_of(ctx: &AddFilesContext, blind: &[u8], pin: &[u8], public_keys: &[u8]) -> CoreResult<Vec<u8>> {
    exactly(blind, KEY_BYTES, "link blind")?;
    exactly(pin, KEY_BYTES, "link pin")?;
    exactly(public_keys, ADD_FILES_PUBLIC_KEYS, "link keys")?;
    let statement = encode_statement(&[
        json!(format!("{DOMAIN}/secret")),
        json!(1),
        id(&ctx.link_id, "link id")?,
        id(&ctx.workspace_id, "workspace id")?,
        json!(encode(blind)),
        json!(encode(&Sha256::digest(public_keys))),
        json!(encode(pin)),
    ])?;
    Ok(Sha256::digest(statement).to_vec())
}

/// The link's public keys for whoever has its address, and its password if it has one.
pub fn add_files_box_seal(
    ctx: AddFilesContext,
    link_key: Vec<u8>,
    blind: Vec<u8>,
    pin: Vec<u8>,
    public_keys: Vec<u8>,
) -> CoreResult<Vec<u8>> {
    let link_key = Zeroizing::new(link_key);
    let blind = Zeroizing::new(blind);
    exactly(&blind, KEY_BYTES, "link blind")?;
    exactly(&pin, KEY_BYTES, "link pin")?;
    exactly(&public_keys, ADD_FILES_PUBLIC_KEYS, "link keys")?;
    let body = Zeroizing::new([blind.as_slice(), &public_keys, &pin].concat());
    seal(&derive(&link_key, "box", KEY_BYTES, &ctx.link_id)?, &body, &link_statement("box", &ctx)?)
}

/// The link's public keys, only if they are the ones its address names.
/// Refused otherwise, before a visitor's device has sent more than the token:
/// another box than the maker's could hold anybody's.
pub fn add_files_box_open(
    ctx: AddFilesContext,
    link_key: Vec<u8>,
    secret: Vec<u8>,
    envelope: Vec<u8>,
) -> CoreResult<Vec<u8>> {
    let link_key = Zeroizing::new(link_key);
    let changed = || CoreError::Sealed(LINK_CHANGED.into());
    if envelope.len() != ADD_FILES_BOX {
        return Err(changed());
    }
    let key = derive(&link_key, "box", KEY_BYTES, &ctx.link_id)?;
    let body = unsealed(&key, &envelope, &link_statement("box", &ctx)?, LINK_CHANGED)?;
    let (blind, rest) = body.split_at(KEY_BYTES);
    let (public_keys, pin) = rest.split_at(ADD_FILES_PUBLIC_KEYS);
    if !same_bytes(&secret_of(&ctx, blind, pin, public_keys)?, &secret) {
        return Err(changed());
    }
    Ok(public_keys.to_vec())
}

/// What a visitor shows the server for a ticket. The server keeps its SHA-256.
pub fn add_files_pass(link_key: Vec<u8>, link_id: String) -> CoreResult<Vec<u8>> {
    let link_key = Zeroizing::new(link_key);
    Ok(derive(&link_key, "pass", KEY_BYTES, &link_id)?.to_vec())
}

// ---------------------------------------------------------------------------
// The title
// ---------------------------------------------------------------------------

/// The title as it is kept; "" is none. Refused if it can't be one.
///
/// ```
/// use hushos_core::link_title_clean;
/// assert_eq!(link_title_clean(" Tax papers ".into())?, "Tax papers");
/// assert!(link_title_clean("two\nlines".into()).is_err());
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
pub fn link_title_clean(typed: String) -> CoreResult<String> {
    match tidy_short_text(&typed, LINK_TEXT_MAX_CHARACTERS) {
        Ok(text) => Ok(text.as_str().into()),
        Err(ShortTextRefusal::Characters) => Err(input("This title has characters that can’t be saved.")),
        Err(ShortTextRefusal::Length) => {
            Err(input(format!("A title can have at most {LINK_TEXT_MAX_CHARACTERS} characters.")))
        }
    }
}

/// Sealed also when there is none, so the server can't tell.
pub fn link_title_seal(ctx: AddFilesContext, link_key: Vec<u8>, typed: String) -> CoreResult<Vec<u8>> {
    let link_key = Zeroizing::new(link_key);
    let body = pack_short_text(&link_title_clean(typed)?);
    seal(&derive(&link_key, "title", KEY_BYTES, &ctx.link_id)?, &body, &link_statement("title", &ctx)?)
}

/// The title, "" for none and for one that breaks the rules: its page must open all the same.
pub fn link_title_open(ctx: AddFilesContext, link_key: Vec<u8>, envelope: Vec<u8>) -> CoreResult<String> {
    let link_key = Zeroizing::new(link_key);
    if envelope.len() != ADD_FILES_TITLE {
        return Err(CoreError::Sealed(LINK_CHANGED.into()));
    }
    let key = derive(&link_key, "title", KEY_BYTES, &ctx.link_id)?;
    let body = unsealed(&key, &envelope, &link_statement("title", &ctx)?, LINK_CHANGED)?;
    let title = unpack_short_text(&body).filter(|title| showable_short_text(title, LINK_TEXT_MAX_CHARACTERS));
    Ok(title.unwrap_or_default().into())
}

// ---------------------------------------------------------------------------
// The maker's record
// ---------------------------------------------------------------------------

/// Everything the maker needs to open what was sent, show the address again and change the link.
#[derive(Clone, PartialEq, Eq)]
pub struct MakerRecord {
    pub seed: SecretBytes,
    pub blind: SecretBytes,
    pub token: SecretBytes,
    /// The password stretched ([`link_password_key`](crate::link_password_key)), or 32 zeros without one.
    pub from_password: SecretBytes,
    /// [`add_files_pin`].
    pub pin: Vec<u8>,
}

impl fmt::Debug for MakerRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MakerRecord").field("seed", &Redacted).finish_non_exhaustive()
    }
}

fn maker_statement(ctx: &MakerContext) -> CoreResult<Vec<u8>> {
    encode_statement(&[
        json!(format!("{DOMAIN}/maker")),
        json!(1),
        id(&ctx.user_id, "user id")?,
        id(&ctx.workspace_id, "workspace id")?,
        id(&ctx.node_id, "node id")?,
        id(&ctx.link_id, "link id")?,
        json!(integer(ctx.generation, "link generation")?),
    ])
}

pub fn maker_record_seal(
    ctx: MakerContext,
    settings_key: Vec<u8>,
    record: MakerRecord,
) -> CoreResult<Vec<u8>> {
    let settings_key = Zeroizing::new(settings_key);
    exactly(&settings_key, KEY_BYTES, "settings key")?;
    let mut body = Zeroizing::new(Vec::with_capacity(5 * KEY_BYTES));
    let MakerRecord { seed, blind, token, from_password, pin } = &record;
    let fields: [&[u8]; 5] = [seed, blind, token, from_password, pin];
    for field in fields {
        exactly(field, KEY_BYTES, "link record")?;
        body.extend_from_slice(field);
    }
    seal(&derive(&settings_key, "maker", KEY_BYTES, &ctx.link_id)?, &body, &maker_statement(&ctx)?)
}

pub fn maker_record_open(
    ctx: MakerContext,
    settings_key: Vec<u8>,
    envelope: Vec<u8>,
) -> CoreResult<MakerRecord> {
    let settings_key = Zeroizing::new(settings_key);
    if envelope.len() != ADD_FILES_MAKER_RECORD {
        return Err(CoreError::Sealed(RECORD_UNREADABLE.into()));
    }
    let body = record_body(&ctx, &settings_key, &envelope)?;
    let field = |at| key_at(&body, at);
    Ok(MakerRecord {
        seed: field(0).into(),
        blind: field(1).into(),
        token: field(2).into(),
        from_password: field(3).into(),
        pin: field(4),
    })
}

fn record_body(ctx: &MakerContext, settings_key: &[u8], envelope: &[u8]) -> CoreResult<Zeroizing<Vec<u8>>> {
    exactly(settings_key, KEY_BYTES, "settings key")?;
    let key = derive(settings_key, "maker", KEY_BYTES, &ctx.link_id)?;
    unsealed(&key, envelope, &maker_statement(ctx)?, RECORD_UNREADABLE)
}

fn key_at(body: &[u8], at: usize) -> Vec<u8> {
    body[at * KEY_BYTES..(at + 1) * KEY_BYTES].to_vec()
}

/// What opens the files sent through one link and names it in its address.
#[derive(Clone, PartialEq, Eq)]
pub struct LinkSeed {
    pub seed: SecretBytes,
    pub blind: SecretBytes,
    pub token: SecretBytes,
    pub pin: Vec<u8>,
}

impl fmt::Debug for LinkSeed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinkSeed").field("seed", &Redacted).finish_non_exhaustive()
    }
}

/// What a maker's record says of what was sent, also one from before there were
/// pins: 32 bytes shorter, its pin zeros here. That is for opening the files
/// that still wait and for the family's list of them, never for the address,
/// the title or the password: the links of those records have ended, and none
/// of their addresses is one of now.
pub fn records_seed(ctx: MakerContext, settings_key: Vec<u8>, envelope: Vec<u8>) -> CoreResult<LinkSeed> {
    let settings_key = Zeroizing::new(settings_key);
    let old = envelope.len() == ADD_FILES_MAKER_RECORD_BEFORE;
    if !old && envelope.len() != ADD_FILES_MAKER_RECORD {
        return Err(CoreError::Sealed(RECORD_UNREADABLE.into()));
    }
    let body = record_body(&ctx, &settings_key, &envelope)?;
    let field = |at| key_at(&body, at);
    let pin = if old { vec![0; KEY_BYTES] } else { field(4) };
    Ok(LinkSeed { seed: field(0).into(), blind: field(1).into(), token: field(2).into(), pin })
}

// ---------------------------------------------------------------------------
// Drops
// ---------------------------------------------------------------------------

/// The ids a sent file has once it is in the drive, with the seeds the server asks for: the file's and
/// its version's. They follow from the link's seed and the object, so every device that takes it in makes
/// the same file.
pub fn sent_file_ids(seed: &[u8], ctx: &AddFilesContext, object_id: &str) -> CoreResult<[NewId; 2]> {
    let object = id(object_id, "object id")?;
    let made = |kind, name| -> CoreResult<NewId> {
        let seed = encode(&derive_of(seed, name, ID_SEED_BYTES, &ctx.link_id, vec![object.clone()])?);
        Ok(NewId { id: derive_id(kind, ctx.workspace_id.to_lowercase(), seed.clone())?, seed })
    };
    Ok([made(IdKind::Node, "node")?, made(IdKind::Version, "version")?])
}

/// What the sender's device says of the file. Nobody has checked any of it.
#[derive(Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct DropDetails {
    /// Opened, `None` when it can't be a file's name, so that the file can still be added.
    pub name: Option<String>,
    pub mime: Option<String>,
    pub modified: Option<String>,
    /// The name the sender typed.
    pub from: Option<String>,
}

/* Names are what the server must not learn, so they are kept out of prints and logs as well. */
impl fmt::Debug for DropDetails {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DropDetails")
            .field("name", &Redacted)
            .field("mime", &self.mime)
            .field("modified", &self.modified)
            .field("from", &Redacted)
            .finish()
    }
}

/// One sent file as the server keeps it.
#[derive(Debug, Clone)]
pub struct SealedDrop {
    /// 1704 bytes.
    pub key_envelope: Vec<u8>,
    /// 296 to 4392 bytes, in steps of 256.
    pub body_envelope: Vec<u8>,
}

/// What opens a sent file's object, by the content suite it is in.
#[derive(Debug, Clone)]
pub enum DropFile {
    /// Suite 3.
    Padded(ContentKey),
    /// Suite 4: `root` is the 32 bytes over its sealed chunks (`content_root.rs`), as the sender's device made it.
    /// Whoever takes the file in holds the stored object to it before signing.
    Signed { content: ContentKey, root: Vec<u8> },
}

/// One sent file opened: what opens its object, and what was said of it.
#[derive(Debug, Clone)]
pub struct OpenedDrop {
    pub file: DropFile,
    pub details: DropDetails,
}

/// The name a sender typed as it is sent; `None` for none. Refused if it can't be one.
pub fn sender_name_clean(typed: String) -> CoreResult<Option<String>> {
    match tidy_short_text(&typed, SENDER_NAME_MAX_CHARACTERS) {
        Ok(text) if text.is_empty() => Ok(None),
        Ok(text) if shows_something(&text) => Ok(Some(text.as_str().into())),
        Ok(_) | Err(ShortTextRefusal::Characters) => {
            Err(input("This name has characters that can’t be sent."))
        }
        Err(ShortTextRefusal::Length) => {
            Err(input(format!("A name can have at most {SENDER_NAME_MAX_CHARACTERS} characters.")))
        }
    }
}

fn drop_statement(head: &[Value], ctx: &DropContext) -> CoreResult<Vec<u8>> {
    let mut parts = head.to_vec();
    parts.push(id(&ctx.workspace_id, "workspace id")?);
    parts.push(id(&ctx.link_id, "link id")?);
    parts.push(id(&ctx.drop_id, "drop id")?);
    parts.push(id(&ctx.object_id, "object id")?);
    encode_statement(&parts)
}

fn drop_kind(ctx: &DropContext) -> CoreResult<AnonymousKind<'static>> {
    Ok(AnonymousKind {
        info: DROP_INFO,
        fields: drop_statement(&[json!(DROP), json!(1), json!("ml-kem-1024")], ctx)?,
        invalid: DROP_UNREADABLE,
        other: DROP_UNREADABLE,
    })
}

fn body_statement(ctx: &DropContext) -> CoreResult<Vec<u8>> {
    drop_statement(&[json!(format!("{DROP}/body")), json!(2)], ctx)
}

/* A type and its subtype as they are registered (RFC 6838), without parameters. */
fn is_type(text: &str) -> bool {
    let named = |part: &str| {
        part.len() <= 127
            && part.starts_with(|c: char| c.is_ascii_alphanumeric())
            && part.chars().all(|c| c.is_ascii_alphanumeric() || "!#$&^_.+-".contains(c))
    };
    text.split_once('/').is_some_and(|(kind, subtype)| named(kind) && named(subtype))
}

/* A time in UTC as ISO 8601 writes it, `2026-12-01T09:00:00.000Z`, with up to nine digits of a second or none. */
fn is_time(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() < 20 || bytes.last() != Some(&b'Z') {
        return false;
    }
    let (whole, rest) = (&bytes[..19], &bytes[19..bytes.len() - 1]);
    let shaped = whole.iter().zip(b"0000-00-00T00:00:00").all(|(byte, shape)| match shape {
        b'0' => byte.is_ascii_digit(),
        _ => byte == shape,
    });
    let fraction = rest.is_empty()
        || (rest[0] == b'.' && (2..=10).contains(&rest.len()) && rest[1..].iter().all(u8::is_ascii_digit));
    if !shaped || !fraction {
        return false;
    }
    let number =
        |from: usize, to: usize| whole[from..to].iter().fold(0u32, |n, byte| n * 10 + u32::from(byte - b'0'));
    let (year, month, day) = (number(0, 4), number(5, 7), number(8, 10));
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => 0,
    };
    (1..=days).contains(&day) && number(11, 13) < 24 && number(14, 16) < 60 && number(17, 19) < 60
}

/// A file's key and details for the link's maker alone; `public_keys` are
/// those [`add_files_box_open`] gave.
///
/// ```
/// use hushos_core::*;
/// let link = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb".to_string();
/// let keys = add_files_keys(random_bytes(32)?, link.clone())?;
/// let ctx = DropContext { workspace_id: "22222222-2222-4222-8222-222222222222".into(), link_id: link, drop_id: "44444444-4444-4444-8444-444444444444".into(), object_id: "66666666-6666-4666-8666-666666666666".into() };
/// let file = DropFile::Padded(ContentKey { key: random_bytes(32)?.into(), plaintext_size: 1000, thumbnail_bytes: 0, thumbnail_hash: None });
/// let details = DropDetails { name: Some("tax.pdf".into()), mime: None, modified: None, from: Some("Erik".into()) };
/// let sealed = drop_seal(ctx.clone(), keys.public_keys.clone(), file, details.clone())?;
/// assert_eq!((sealed.key_envelope.len(), sealed.body_envelope.len()), (1704, 296));
/// assert_eq!(drop_open(ctx, keys, sealed, 3)?.details, details);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
pub fn drop_seal(
    ctx: DropContext,
    public_keys: Vec<u8>,
    file: DropFile,
    details: DropDetails,
) -> CoreResult<SealedDrop> {
    exactly(&public_keys, ADD_FILES_PUBLIC_KEYS, "link keys")?;
    let body = box_bytes(&file, details)?;
    let key = Zeroizing::new(random(KEY_BYTES));
    let (x25519, kem) = public_keys.split_at(KEY_BYTES);
    Ok(SealedDrop {
        key_envelope: seal_anonymous_v3(&key, x25519, kem, &drop_kind(&ctx)?)?,
        body_envelope: seal(&key, &body, &body_statement(&ctx)?)?,
    })
}

fn box_bytes(file: &DropFile, details: DropDetails) -> CoreResult<Zeroizing<Vec<u8>>> {
    let from = details.from.map(sender_name_clean).transpose()?.flatten();
    // In the order the web writes them.
    let mut said = Zeroizing::new(b"{\"name\":".to_vec());
    let name = check_name(details.name.unwrap_or_default())?;
    for (label, value) in [
        ("", Some(name)),
        (",\"mime\":", details.mime.filter(|mime| is_type(mime))),
        (",\"modified\":", details.modified.filter(|modified| is_time(modified))),
        (",\"from\":", from),
    ] {
        said.extend_from_slice(label.as_bytes());
        said.extend_from_slice(json!(value).to_string().as_bytes());
    }
    said.push(b'}');
    let (suite, record, root) = match file {
        DropFile::Padded(ContentKey { key, plaintext_size, thumbnail_bytes, .. }) => {
            expect_len("contentKey", key, KEY_BYTES)?;
            (CONTENT_SUITE, version_record(key, *plaintext_size, *thumbnail_bytes), &[] as &[u8])
        }
        DropFile::Signed { content, root } => {
            exactly(root, ROOT_BYTES, "file root")?;
            (SIGNED_CONTENT_SUITE, signed_record_bytes(&content.clone().into())?, &root[..])
        }
    };
    // Never past BOX_STEPS_MAX: each part has its own limit, and all of them together are shorter.
    let length = (BOX_HEAD + record.len() + root.len() + said.len()).next_multiple_of(BOX_STEP);
    // Made at its full length, so that no key is left behind in memory by a move.
    let mut body = Zeroizing::new(Vec::with_capacity(length));
    body.extend_from_slice(&[BOX_FORM, suite as u8]);
    for part in [&record[..], root, &said] {
        body.extend_from_slice(part);
    }
    body.resize(length, b' ');
    // What the maker couldn't open is never sent.
    read_box(&body, suite).map_err(|_| input("Invalid file key or size."))?;
    Ok(body)
}

/// Asked before anything of a sent file is decoded or its length looked at: a later suite's may be another.
pub(crate) fn sent_suite_known(content_suite: u32) -> CoreResult<()> {
    if content_suite > SIGNED_CONTENT_SUITE {
        return Err(unknown_suite());
    }
    Ok(())
}

/// One sent file, or `Sealed`: anybody with the link can send bytes that are no
/// drop. What a changed page wrote against the rules is left out and the file
/// still opens.
///
/// `content_suite` is the one the server has on the stored object, and the box has to name the same.
/// `UnknownSuite` where either names one that only a later version of the app knows: that says nothing
/// of the file, which is left as it is.
pub fn drop_open(
    ctx: DropContext,
    keys: AddFilesKeys,
    sealed: SealedDrop,
    content_suite: u32,
) -> CoreResult<OpenedDrop> {
    let refused = || CoreError::Sealed(DROP_UNREADABLE.into());
    sent_suite_known(content_suite)?;
    let steps = sealed.body_envelope.len().checked_sub(NONCE_BYTES + TAG_BYTES).ok_or_else(refused)?;
    if !steps.is_multiple_of(BOX_STEP) || !(1..=BOX_STEPS_MAX).contains(&(steps / BOX_STEP)) {
        return Err(refused());
    }
    // Told apart from a bad drop: the ids and keys are ours.
    let (kind, statement) = (drop_kind(&ctx)?, body_statement(&ctx)?);
    exactly(&keys.private_key, KEY_BYTES, "link keys")?;
    exactly(&keys.kem_seed, ML_KEM_1024.seed, "link keys")?;
    let key = open_anonymous_v3(&sealed.key_envelope, &keys.private_key, &keys.kem_seed, &kind)
        .map_err(|_| refused())?;
    let body = unsealed(&key, &sealed.body_envelope, &statement, DROP_UNREADABLE)?;
    read_box(&body, content_suite)
}

/* `body` is at least a step long, which is more than any suite's part. */
fn read_box(body: &[u8], content_suite: u32) -> CoreResult<OpenedDrop> {
    let refused = || CoreError::Sealed(DROP_UNREADABLE.into());
    let (form, suite) = (body[0], u32::from(body[1]));
    if form > BOX_FORM || (form == BOX_FORM && suite > SIGNED_CONTENT_SUITE) {
        return Err(unknown_suite());
    }
    if form != BOX_FORM || suite != content_suite {
        return Err(refused());
    }
    let rest = &body[BOX_HEAD..];
    let (file, said) = match suite {
        CONTENT_SUITE => {
            let (record, said) = rest.split_at(VERSION_RECORD);
            (DropFile::Padded(read_version_record(record).map_err(|_| refused())?), said)
        }
        SIGNED_CONTENT_SUITE => {
            let (record, rest) = rest.split_at(VERSION_RECORD_4);
            let (root, said) = rest.split_at(ROOT_BYTES);
            let record = read_signed_record(record).map_err(|error| match error {
                CoreError::UnknownSuite(_) => error,
                _ => refused(),
            })?;
            // A thumbnail's hash that says there is none.
            if record.thumbnail_hash.as_ref().is_some_and(|hash| hash.iter().all(|byte| *byte == 0)) {
                return Err(refused());
            }
            (DropFile::Signed { content: record.into(), root: root.to_vec() }, said)
        }
        _ => return Err(refused()),
    };
    Ok(OpenedDrop { file, details: read_details(said).ok_or_else(refused)? })
}

/// What [`drop_open`] makes of a box that holds these bytes, whatever they say, sealed to a link of ours as any
/// page with its address can. One key for all of them: only what is inside is of interest.
#[cfg(feature = "fuzzing")]
pub(crate) fn open_for_fuzzing(plain: &[u8], content_suite: u32) -> CoreResult<OpenedDrop> {
    static LINK: std::sync::OnceLock<(AddFilesKeys, Vec<u8>)> = std::sync::OnceLock::new();
    let id = |at: u8| format!("{at}{at}111111-1111-4111-8111-111111111111");
    let ctx = DropContext { workspace_id: id(1), link_id: id(2), drop_id: id(3), object_id: id(4) };
    let (keys, key_envelope) = LINK.get_or_init(|| {
        let keys = add_files_keys(vec![7; 32], ctx.link_id.clone()).expect("a seed");
        let (public_key, kem) = keys.public_keys.split_at(KEY_BYTES);
        let kind = drop_kind(&ctx).expect("ids");
        let sealed = seal_anonymous_v3(&[7; 32], public_key, kem, &kind).expect("keys of ours");
        (keys, sealed)
    });
    let body_envelope = seal(&[7; 32], plain, &body_statement(&ctx)?)?;
    let sealed = SealedDrop { key_envelope: key_envelope.clone(), body_envelope };
    drop_open(ctx, keys.clone(), sealed, content_suite)
}

pub(crate) fn read_details(bytes: &[u8]) -> Option<DropDetails> {
    let text = std::str::from_utf8(bytes).ok()?;
    // What the web would read differently is refused alike.
    if ambiguous_json(text) {
        return None;
    }
    let Ok(Value::Object(mut said)) = serde_json::from_str::<Value>(text) else { return None };
    let mut text = |field: &str| match said.remove(field) {
        Some(Value::String(text)) => Some(text),
        _ => None,
    };
    Some(DropDetails {
        name: text("name").and_then(|name| check_name(name).ok()),
        mime: text("mime").filter(|mime| is_type(mime)),
        modified: text("modified").filter(|modified| is_time(modified)),
        from: text("from")
            .filter(|from| shows_something(from) && showable_short_text(from, SENDER_NAME_MAX_CHARACTERS)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::links::{link_key, link_password_key};

    const OTHER: &str = "0190a8c0-9999-4999-8999-999999999999";

    fn cases() -> Value {
        serde_json::from_str(include_str!("../../fixtures/add-files-cases.json")).unwrap()
    }
    fn ctx() -> AddFilesContext {
        AddFilesContext {
            workspace_id: "0190a8c0-1111-4111-8111-111111111111".into(),
            link_id: "0190a8c0-2222-4222-8222-222222222222".into(),
        }
    }
    /* The link's context with another link, then with another space. */
    fn elsewhere() -> [AddFilesContext; 2] {
        [
            AddFilesContext { link_id: OTHER.into(), ..ctx() },
            AddFilesContext { workspace_id: OTHER.into(), ..ctx() },
        ]
    }
    fn flipped(bytes: &[u8], at: usize) -> Vec<u8> {
        let mut out = bytes.to_vec();
        out[at] ^= 1;
        out
    }
    fn kept_aside<T>(result: CoreResult<T>) -> bool {
        matches!(result, Err(CoreError::Sealed(_)))
    }

    struct Link {
        seed: Vec<u8>,
        blind: Vec<u8>,
        pin: Vec<u8>,
        keys: AddFilesKeys,
        secret: Vec<u8>,
    }
    fn family() -> FamilyKey {
        FamilyKey {
            group_id: "0190a8c0-7777-4777-8777-777777777777".into(),
            group_key_version: 2,
            group_key_digest: encode(&[7; 32]),
        }
    }
    fn link() -> Link {
        link_of(Some(family()))
    }
    fn link_of(family: Option<FamilyKey>) -> Link {
        let (seed, blind) = (random(32), random(32));
        let pin = add_files_pin(ctx().link_id, family).unwrap();
        let keys = add_files_keys(seed.clone(), ctx().link_id).unwrap();
        let secret = add_files_secret(ctx(), blind.clone(), pin.clone(), keys.public_keys.clone()).unwrap();
        Link { seed, blind, pin, keys, secret }
    }

    #[test]
    fn an_address_names_the_family_s_key_or_nobody() {
        let pin = |link: &str, family| add_files_pin(link.into(), family).unwrap();
        let (id, mine) = (ctx().link_id, family());
        let said = statement(json!([
            "hushos/drive/request/renewer",
            1,
            id,
            mine.group_id,
            mine.group_key_version,
            mine.group_key_digest
        ]));
        let right = pin(&id, Some(mine));
        assert_eq!(right, Sha256::digest(said).to_vec());
        assert_eq!(pin(&id, None), vec![0; 32]);
        for (link, other) in [
            (OTHER, family()),
            (&*id, FamilyKey { group_id: OTHER.into(), ..family() }),
            (&*id, FamilyKey { group_key_version: 3, ..family() }),
            (&*id, FamilyKey { group_key_digest: encode(&[8; 32]), ..family() }),
        ] {
            assert_ne!(pin(link, Some(other)), right);
        }
        let short = FamilyKey { group_key_digest: encode(&[7; 31]), ..family() };
        assert!(add_files_pin(id, Some(short)).is_err());
    }

    #[test]
    fn a_link_of_my_files_and_one_of_a_family_s_never_pass_for_each_other() {
        let link_key = random(32);
        for (of, forged) in [(None, Some(family())), (Some(family()), None)] {
            let Link { blind, keys, secret, .. } = link_of(of);
            let pin = add_files_pin(ctx().link_id, forged).unwrap();
            let sealed = add_files_box_seal(ctx(), link_key.clone(), blind, pin, keys.public_keys).unwrap();
            assert!(kept_aside(add_files_box_open(ctx(), link_key.clone(), secret, sealed)));
        }
    }

    #[test]
    fn a_sent_file_s_ids_are_the_same_everywhere_and_others_for_another() {
        let (seed, object) = (random(32), at().object_id);
        let ids =
            |seed: &[u8], ctx: AddFilesContext, object: &str| sent_file_ids(seed, &ctx, object).unwrap();
        let [node, version] = ids(&seed, ctx(), &object);
        let capitals = AddFilesContext {
            workspace_id: ctx().workspace_id.to_uppercase(),
            link_id: ctx().link_id.to_uppercase(),
        };
        assert_eq!(ids(&seed, capitals, &object.to_uppercase()), [node.clone(), version.clone()]);
        // What the server asks of an id: that its seed makes it, for its kind and its drive.
        for (kind, made) in [(IdKind::Node, &node), (IdKind::Version, &version)] {
            assert_eq!(derive_id(kind, ctx().workspace_id, made.seed.clone()).unwrap(), made.id);
        }
        assert_ne!(node.seed, version.seed);
        let elsewhere = AddFilesContext { link_id: OTHER.into(), ..ctx() };
        for others in
            [ids(&random(32), ctx(), &object), ids(&seed, elsewhere, &object), ids(&seed, ctx(), OTHER)]
        {
            assert!(others[0].id != node.id && others[1].id != version.id);
        }
    }

    #[test]
    fn the_box_gives_the_keys_its_address_names_and_no_others() {
        let (link_key, Link { blind, pin, keys, secret, .. }) = (random(32), link());
        let public_keys = keys.public_keys;
        let seal = |ctx, blind: &[u8], pin: &[u8], held| {
            add_files_box_seal(ctx, link_key.clone(), blind.to_vec(), pin.to_vec(), held).unwrap()
        };
        let sealed = seal(ctx(), &blind, &pin, public_keys.clone());
        let open =
            |ctx, key: &[u8], envelope| add_files_box_open(ctx, key.to_vec(), secret.clone(), envelope);
        assert_eq!(open(ctx(), &link_key, sealed.clone()).unwrap(), public_keys);

        // Whoever knows the address can seal a box: one with other keys is another address's.
        for (what, blind, pin, held) in [
            ("every public key", blind.clone(), pin.clone(), link().keys.public_keys),
            ("one bit of the X25519 key", blind.clone(), pin.clone(), flipped(&public_keys, 0)),
            ("one bit of the ML-KEM key", blind.clone(), pin.clone(), flipped(&public_keys, 1599)),
            ("the blind", random(32), pin.clone(), public_keys.clone()),
            ("the pin", blind.clone(), random(32), public_keys.clone()),
        ] {
            let forged = seal(ctx(), &blind, &pin, held);
            assert!(kept_aside(open(ctx(), &link_key, forged)), "{what}");
        }
        // The same keys sealed for another link or space answer to this address neither here nor there.
        for elsewhere in elsewhere() {
            let moved = seal(elsewhere.clone(), &blind, &pin, public_keys.clone());
            assert!(kept_aside(open(ctx(), &link_key, moved.clone())));
            assert!(kept_aside(open(elsewhere, &link_key, moved)));
        }
        for bad in [flipped(&sealed, 0), flipped(&sealed, 700), sealed[1..].to_vec(), Vec::new()] {
            assert!(kept_aside(open(ctx(), &link_key, bad)));
        }
        assert!(kept_aside(open(ctx(), &random(32), sealed)), "another password");
    }

    #[test]
    fn a_seed_makes_other_keys_for_another_link() {
        let Link { seed, keys, .. } = link();
        let elsewhere = add_files_keys(seed, OTHER.into()).unwrap();
        assert_ne!(elsewhere.public_keys[..32], keys.public_keys[..32]);
        assert_ne!(elsewhere.public_keys[32..], keys.public_keys[32..]);
    }

    #[test]
    fn a_wrong_password_no_password_and_another_link_give_another_pass() {
        let (secret, salt) = (random(32), random(16));
        let pass = |password: Option<&str>, link: &str| {
            let stretched = link_password_key(password.map(str::to_string), salt.clone()).unwrap();
            add_files_pass(link_key(&secret, &stretched).unwrap().to_vec(), link.into()).unwrap()
        };
        let id = ctx().link_id;
        let right = pass(Some("correct horse"), &id);
        assert_eq!(pass(Some("correct horse"), &id), right);
        for wrong in [pass(Some("correct horsf"), &id), pass(None, &id), pass(Some("correct horse"), OTHER)] {
            assert_ne!(wrong, right);
        }
    }

    fn repeated(row: &Value, text: &str, times: &str) -> Option<String> {
        Some(row[text].as_str()?.repeat(row[times].as_u64().unwrap_or(1) as usize))
    }

    #[test]
    fn titles_and_names_are_kept_or_refused_as_the_web_does() {
        for row in cases()["typed"].as_array().unwrap() {
            let typed = repeated(row, "typed", "times").unwrap();
            let kept = row["kept"].as_str().or(row["typed"].as_str()).unwrap();
            let kept = kept.repeat(row["keptTimes"].as_u64().unwrap_or(1) as usize);
            let why = |refused: CoreResult<()>| match refused.unwrap_err().to_string() {
                said if said.contains("at most") => "length",
                said if said.contains("characters that can’t") => "characters",
                said => panic!("{said}"),
            };
            let name = sender_name_clean(typed.clone());
            if let Some(refused) = row["refused"].as_str() {
                assert_eq!(why(link_title_clean(typed.clone()).map(drop)), refused, "{typed:?}");
                assert_eq!(why(name.map(drop)), refused, "{typed:?}");
                continue;
            }
            assert_eq!(link_title_clean(typed.clone()).unwrap(), kept, "{typed:?}");
            match row["refusedAsName"].as_str() {
                Some(refused) => assert_eq!(why(name.map(drop)), refused, "{typed:?}"),
                None => assert_eq!(name.unwrap().unwrap_or_default(), kept, "{typed:?}"),
            }
        }
    }

    /* What the design writes as encode(…), written here without the code under test. */
    fn statement(parts: Value) -> Vec<u8> {
        serde_json::to_vec(&parts).unwrap()
    }

    #[test]
    fn a_title_against_the_rules_reads_as_none() {
        let (link_key, AddFilesContext { workspace_id, link_id }) = (random(32), ctx());
        let mut key = [0u8; 32];
        let info = statement(json!(["hushos/drive/request", 1, "title", link_id]));
        Hkdf::<Sha256>::new(Some(b"hushos/drive/request/v1"), &link_key).expand(&info, &mut key).unwrap();
        let bound = statement(json!(["hushos/drive/request/title", 1, workspace_id, link_id]));
        for row in cases()["titles"].as_array().unwrap() {
            let said = match row["hex"].as_str() {
                Some(hex) => (0..hex.len())
                    .step_by(2)
                    .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap())
                    .collect(),
                None => repeated(row, "text", "times").unwrap().into_bytes(),
            };
            let mut body = vec![0u8; 402];
            body[..2].copy_from_slice(&(row["length"].as_u64().unwrap() as u16).to_be_bytes());
            body[2..2 + said.len()].copy_from_slice(&said);
            let shown = link_title_open(ctx(), link_key.clone(), seal(&key, &body, &bound).unwrap()).unwrap();
            assert_eq!(shown, repeated(row, "shown", "shownTimes").unwrap(), "{row}");
        }
    }

    #[test]
    fn a_title_opens_for_its_own_link_and_key_and_hides_whether_there_is_one() {
        let link_key = random(32);
        let seal = |typed: &str| link_title_seal(ctx(), link_key.clone(), typed.into()).unwrap();
        let open = |ctx, key: &[u8], envelope| link_title_open(ctx, key.to_vec(), envelope);
        for typed in ["", "Tax papers", &"📁".repeat(100)] {
            let sealed = seal(typed);
            assert_eq!(sealed.len(), 442);
            assert_eq!(open(ctx(), &link_key, sealed).unwrap(), typed);
        }
        let sealed = seal("Tax papers");
        for elsewhere in elsewhere() {
            assert!(kept_aside(open(elsewhere, &link_key, sealed.clone())));
        }
        assert!(kept_aside(open(ctx(), &random(32), sealed.clone())));
        assert!(kept_aside(open(ctx(), &link_key, flipped(&sealed, 441))));
        assert!(kept_aside(open(ctx(), &link_key, sealed[..441].to_vec())));
    }

    #[test]
    fn the_maker_s_record_opens_for_its_maker_link_and_generation_alone() {
        let settings_key = random(32);
        let maker = || MakerContext {
            user_id: "0190a8c0-3333-4333-8333-333333333333".into(),
            workspace_id: ctx().workspace_id,
            node_id: "0190a8c0-4444-4444-8444-444444444444".into(),
            link_id: ctx().link_id,
            generation: 2,
        };
        let record = MakerRecord {
            seed: random(32).into(),
            blind: random(32).into(),
            token: random(32).into(),
            from_password: random(32).into(),
            pin: random(32),
        };
        let sealed = maker_record_seal(maker(), settings_key.clone(), record.clone()).unwrap();
        let open = |ctx, envelope: &[u8]| maker_record_open(ctx, settings_key.clone(), envelope.to_vec());
        assert!(open(maker(), &sealed).unwrap() == record);
        for (what, other) in [
            ("an earlier generation", MakerContext { generation: 1, ..maker() }),
            ("a later one", MakerContext { generation: 3, ..maker() }),
            ("the link", MakerContext { link_id: OTHER.into(), ..maker() }),
            ("the folder", MakerContext { node_id: OTHER.into(), ..maker() }),
            ("the space", MakerContext { workspace_id: OTHER.into(), ..maker() }),
            ("the person", MakerContext { user_id: OTHER.into(), ..maker() }),
        ] {
            assert!(kept_aside(open(other, &sealed)), "{what}");
        }
        assert!(kept_aside(open(maker(), &flipped(&sealed, 30))));
        assert!(kept_aside(open(maker(), &sealed[1..])));
        assert!(kept_aside(maker_record_open(maker(), random(32), sealed)));
        for short in [
            MakerRecord { token: random(31).into(), ..record.clone() },
            MakerRecord { pin: random(31), ..record },
        ] {
            assert!(maker_record_seal(maker(), settings_key.clone(), short).is_err());
        }
    }

    fn at() -> DropContext {
        DropContext {
            workspace_id: ctx().workspace_id,
            link_id: ctx().link_id,
            drop_id: "0190a8c0-5555-4555-8555-555555555555".into(),
            object_id: "0190a8c0-6666-4666-8666-666666666666".into(),
        }
    }
    fn content() -> ContentKey {
        ContentKey {
            key: random(32).into(),
            plaintext_size: 5_000_000_000,
            thumbnail_bytes: 1234,
            thumbnail_hash: None,
        }
    }
    fn file() -> DropFile {
        DropFile::Padded(content())
    }
    fn details() -> DropDetails {
        DropDetails {
            name: Some("Steuer 2026 (final).pdf".into()),
            mime: Some("application/pdf".into()),
            modified: Some("2026-12-01T09:00:00.000Z".into()),
            from: Some("Erik".into()),
        }
    }

    #[test]
    fn a_sent_file_opens_for_the_link_s_maker_in_its_own_place_alone() {
        let keys = link().keys;
        let content = content();
        let file = DropFile::Padded(content.clone());
        let sealed = drop_seal(at(), keys.public_keys.clone(), file, details()).unwrap();
        let opened = drop_open(at(), keys.clone(), sealed.clone(), 3).unwrap();
        let DropFile::Padded(same) = opened.file else { panic!("another suite") };
        assert_eq!(same.key, content.key);
        assert_eq!((same.plaintext_size, same.thumbnail_bytes), (5_000_000_000, 1234));
        assert!(opened.details == details());
        for (what, elsewhere) in [
            ("the link", DropContext { link_id: OTHER.into(), ..at() }),
            ("the space", DropContext { workspace_id: OTHER.into(), ..at() }),
            ("the object", DropContext { object_id: OTHER.into(), ..at() }),
            ("the drop", DropContext { drop_id: OTHER.into(), ..at() }),
        ] {
            assert!(kept_aside(drop_open(elsewhere, keys.clone(), sealed.clone(), 3)), "{what}");
        }
        assert!(kept_aside(drop_open(at(), link().keys, sealed, 3)), "another link's keys");
    }

    #[test]
    fn a_sent_file_changed_cut_or_with_another_s_half_is_kept_aside() {
        let keys = link().keys;
        let seal = || drop_seal(at(), keys.public_keys.clone(), file(), details()).unwrap();
        let (sealed, second) = (seal(), seal());
        let with_key = |key_envelope: Vec<u8>| SealedDrop { key_envelope, ..sealed.clone() };
        let with_body = |body_envelope: Vec<u8>| SealedDrop { body_envelope, ..sealed.clone() };
        for (at_case, bad) in [
            with_key(flipped(&sealed.key_envelope, 0)),
            with_key(flipped(&sealed.key_envelope, 100)),
            with_key(flipped(&sealed.key_envelope, 1703)),
            with_key(sealed.key_envelope[1..].to_vec()),
            // An X25519 key of zeros, with which anybody could agree.
            with_key(vec![0; 1704]),
            with_body(flipped(&sealed.body_envelope, 24)),
            with_body(sealed.body_envelope[1..].to_vec()),
            with_body(Vec::new()),
            with_body(second.body_envelope),
        ]
        .into_iter()
        .enumerate()
        {
            assert!(kept_aside(drop_open(at(), keys.clone(), bad, 3)), "case {at_case}");
        }
    }

    #[test]
    fn details_are_as_long_as_the_web_s_and_say_their_length_in_steps_only() {
        let keys = link().keys;
        let length = |name: &str, from: Option<&str>, mime: &str, modified: &str| {
            let details = DropDetails {
                name: Some(name.into()),
                from: from.map(str::to_string),
                mime: Some(mime.into()),
                modified: Some(modified.into()),
            };
            drop_seal(at(), keys.public_keys.clone(), file(), details).unwrap().body_envelope.len()
        };
        assert_eq!(length("a", None, "", ""), 296);
        assert_eq!(length(&"a".repeat(60), Some("Erik"), "application/pdf", ""), 296);
        assert_eq!(length(&"a".repeat(255), None, "", ""), 296 + 256);
        // The longest there is: four bytes a character in the names, and the longest type and time.
        let (name, from) = ("📁".repeat(255), "📁".repeat(60));
        let mime = format!("{}/{}", "a".repeat(127), "b".repeat(127));
        assert!(length(&name, Some(&from), &mime, "2026-12-01T09:00:00.123456789Z") <= 4392 - 68);
        // What isn't a type is left out before it is sealed, and takes no room.
        assert_eq!(length(&"a".repeat(100), None, &"x".repeat(200), "yesterday"), 296);
    }

    /* A drop as a changed page seals it, past every check of ours: `body` is what stands under its key. */
    fn forged(body: &[u8], public_keys: &[u8]) -> SealedDrop {
        let DropContext { workspace_id, link_id, drop_id, object_id } = at();
        let key = random(32);
        let kind = AnonymousKind {
            info: b"hushos/drive/request-drop/v1",
            fields: statement(json!([
                "hushos/drive/request-drop",
                1,
                "ml-kem-1024",
                workspace_id,
                link_id,
                drop_id,
                object_id
            ])),
            invalid: "",
            other: "",
        };
        let bound = statement(json!([
            "hushos/drive/request-drop/body",
            2,
            workspace_id,
            link_id,
            drop_id,
            object_id
        ]));
        SealedDrop {
            key_envelope: seal_anonymous_v3(&key, &public_keys[..32], &public_keys[32..], &kind).unwrap(),
            body_envelope: seal(&key, body, &bound).unwrap(),
        }
    }
    fn body_of(said: &str, size: u64, thumbnail: u32) -> Vec<u8> {
        let mut body =
            [&[2, 3], random(32).as_slice(), &size.to_be_bytes(), &thumbnail.to_be_bytes(), said.as_bytes()]
                .concat();
        body.resize(body.len().next_multiple_of(256), b' ');
        body
    }

    #[test]
    fn what_a_changed_page_wrote_against_the_rules_is_left_out_as_on_the_web() {
        let keys = link().keys;
        for row in cases()["details"].as_array().unwrap() {
            let said = row["json"].as_str().unwrap();
            let opened = drop_open(at(), keys.clone(), forged(&body_of(said, 5, 0), &keys.public_keys), 3);
            if row["opened"].is_null() {
                assert!(kept_aside(opened), "{said}");
                continue;
            }
            let DropDetails { name, mime, modified, from } = opened.unwrap().details;
            let opened = json!({ "name": name, "mime": mime, "modified": modified, "from": from });
            assert_eq!(opened, row["opened"], "{said}");
        }
    }

    /* What a box holds, byte by byte, and what each reader makes of one it can't use: told by neither language alone. */
    #[test]
    fn a_box_says_its_suite_and_a_later_one_is_not_called_damaged() {
        let cases: Value = serde_json::from_str(include_str!("../../fixtures/sent-box-cases.json")).unwrap();
        let bytes = |value: &Value| crate::decode("case", value.as_str().unwrap(), None).unwrap();
        let place = |which: &str| cases["place"][which].as_str().unwrap().to_string();
        let at = DropContext {
            workspace_id: place("workspaceId"),
            link_id: place("linkId"),
            drop_id: place("dropId"),
            object_id: place("objectId"),
        };
        assert_eq!(body_statement(&at).unwrap(), cases["bound"].as_str().unwrap().as_bytes());

        for case in cases["boxes"].as_array().unwrap() {
            let (name, said) = (&case["name"], |key: &str| case["details"][key].as_str().map(str::to_string));
            let details = DropDetails {
                name: said("name"),
                mime: said("mime"),
                modified: said("modified"),
                from: said("from"),
            };
            let key: SecretBytes = bytes(&case["contentKey"]).into();
            let plaintext_size = case["plaintextSize"].as_u64().unwrap();
            let thumbnail_bytes = case["thumbnailBytes"].as_u64().unwrap() as u32;
            let suite = case["suite"].as_u64().unwrap() as u32;
            let thumbnail_hash = case["thumbnailHash"].as_str().map(|_| bytes(&case["thumbnailHash"]));
            let content = ContentKey { key, plaintext_size, thumbnail_bytes, thumbnail_hash };
            let file = if suite == 4 {
                DropFile::Signed { content, root: bytes(&case["root"]) }
            } else {
                DropFile::Padded(content)
            };
            let plain = box_bytes(&file, details.clone()).unwrap();
            assert_eq!(*plain, bytes(&case["plain"]), "{name}");
            let opened = read_box(&plain, suite).unwrap();
            assert!(opened.details == details, "{name}");
            let parts = |file: DropFile| {
                let (content, root) = match file {
                    DropFile::Padded(content) => (content, None),
                    DropFile::Signed { content, root } => (content, Some(root)),
                };
                (content.key, content.plaintext_size, content.thumbnail_bytes, content.thumbnail_hash, root)
            };
            assert_eq!(parts(opened.file), parts(file), "{name}");
        }

        let keys = link().keys;
        for case in cases["read"].as_array().unwrap() {
            let served = case["served"].as_u64().unwrap() as u32;
            let sealed = forged(&bytes(&case["plain"]), &keys.public_keys);
            let opened = drop_open(self::at(), keys.clone(), sealed, served);
            let right = match case["outcome"].as_str().unwrap() {
                "later" => matches!(opened, Err(CoreError::UnknownSuite(_))),
                _ => kept_aside(opened),
            };
            assert!(right, "{}", case["name"]);
        }
        // Named by the server alone, a later suite needs nothing here to be of any form we know.
        let strange = SealedDrop { key_envelope: vec![1; 9], body_envelope: vec![1; 9] };
        assert!(matches!(drop_open(self::at(), keys, strange, 5), Err(CoreError::UnknownSuite(_))));
    }

    #[test]
    fn what_nobody_could_open_is_not_sealed() {
        let keys = link().keys.public_keys;
        let seal = |keys: &[u8], content, details| {
            drop_seal(at(), keys.to_vec(), DropFile::Padded(content), details)
        };
        let bad_name = DropDetails { name: Some("../tax.pdf".into()), ..details() };
        assert!(seal(&keys, content(), bad_name).is_err());
        let bad_sender = DropDetails { from: Some("Erik\nJamie".into()), ..details() };
        assert!(seal(&keys, content(), bad_sender).is_err());
        let unseen = DropDetails { from: Some("\u{200B}".into()), ..details() };
        assert!(seal(&keys, content(), unseen).is_err());
        assert!(seal(&keys[1..], content(), details()).is_err());
        assert!(seal(&keys, ContentKey { plaintext_size: 1 << 53, ..content() }, details()).is_err());
        assert!(seal(&keys, ContentKey { key: random(31).into(), ..content() }, details()).is_err());
        // Nor in suite 4 a thumbnail nobody could check, or a file without its root.
        let hashed = |hash: Option<Vec<u8>>| ContentKey { thumbnail_hash: hash, ..content() };
        for (content, root, sealed) in [
            (hashed(Some(vec![5; 32])), 32, true),
            (hashed(Some(vec![5; 32])), 31, false),
            (hashed(Some(vec![0; 32])), 32, false),
            (hashed(None), 32, false),
        ] {
            let file = DropFile::Signed { content, root: vec![6; root] };
            assert_eq!(drop_seal(at(), keys.clone(), file, details()).is_ok(), sealed);
        }
    }
}
