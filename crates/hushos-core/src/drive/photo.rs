//! The sealed `photo` value (docs/photos-design.md 5.2): what a file's record
//! says of the bytes it stands for, so that every device can sort, place and
//! compare files without fetching them. Every new file has one, a photo or not,
//! as the attribute [`PHOTO_ATTRIBUTE`] beside its name.
//!
//! The twin of `packages/crypto/src/drive/photo.ts`, where the format, the key
//! and the reasons are written out; `fixtures/photo-cases.json`, written by a
//! third implementation, holds both to the same bytes. In short: `"1."` and
//! base64url of a nonce and XChaCha20-Poly1305 over a body of 131 bytes, under
//! subkey 3 of the content key ("hushphot"), bound to the workspace and the
//! stored object. Zero always means "not known", and so does a state this app
//! doesn't know.

use hkdf::hmac::{Hmac, Mac};
use serde_json::json;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::drive::drive::derive_subkey;
use crate::primitives::bytes::{decode, encode, random, SecretBytes, KEY_BYTES, NONCE_BYTES};
use crate::primitives::canonical::uuid;
use crate::primitives::envelope::{context, open, seal_with_nonce};
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::sizes::{PHOTO_1, PHOTO_BODY};
use crate::trust::contacts::hkdf;

/// The attribute's name. A record that would be too long with it is saved without it (`metadata_seal`).
pub(crate) const PHOTO_ATTRIBUTE: &str = "photo";
const VERSION: u8 = 1;
const PREFIX: &str = "1.";
const LAYOUT: u8 = 1;
const EDITED: u16 = 1;
const TAG_LABEL: &str = "hushos/photo-tag/v1";
/* What JavaScript's Date can hold; and the farthest a clock is from UTC, 18 hours. */
const TIME_MAX: i64 = 8_640_000_000_000_000;
const OFFSET_MAX: i16 = 18 * 60;
const LATITUDE_MAX: i32 = 90_000_000;
const LONGITUDE_MAX: i32 = 180_000_000;

const KIND: usize = 1;
const MARKS: usize = 2;
const TIME_STATE: usize = 4;
const TIME: usize = 5;
const OFFSET: usize = 13;
const PLACE_STATE: usize = 15;
const LATITUDE: usize = 16;
const LONGITUDE: usize = 20;
const LENGTH: usize = 24;
const PAIR_ROLE: usize = 28;
const PAIR_ID: usize = 29;
const PRINT_STATE: usize = 45;
const PRINT: usize = 46;
const TAG: usize = 78;
const TAG_BYTES: usize = 16;

/// What the stored bytes are.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoKind {
    Unknown,
    /// Neither a picture nor a video.
    Other,
    Picture,
    Video,
}

/// When it was taken, as the stored bytes themselves say it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoTaken {
    Unknown,
    /// The bytes were read, and have no time.
    None,
    /// What the camera's clock said, in milliseconds as if that were UTC, and how far it was from UTC.
    Local {
        at: i64,
        offset_minutes: i16,
    },
    LocalNoOffset {
        at: i64,
    },
    /// The moment itself, with nothing of what a clock there said: how most videos keep it.
    Utc {
        at: i64,
    },
}

/// Where it was taken, as the stored bytes themselves say it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoSpot {
    /// Not read far enough, or something there isn't understood: it may name a place.
    Unknown,
    /// All of it read and understood, and no place in it.
    None,
    At {
        latitude_e6: i32,
        longitude_e6: i32,
    },
}

/// A half of two files that are one photo. `id` is 16 random bytes in lowercase
/// hex, the same in both halves. It pairs files of one folder only.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoPair {
    Unknown,
    None,
    LiveStill { id: String },
    LiveVideo { id: String },
    Raw { id: String },
    RawJpeg { id: String },
}

/// What a file's record says of its bytes. Time and place are read from the
/// bytes that are sent, never taken from the phone's library or from another
/// file's value: a photo would go on naming a place after someone removed it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoDetails {
    pub kind: PhotoKind,
    pub edited: bool,
    pub taken: PhotoTaken,
    pub place: PhotoSpot,
    /// A video's, in milliseconds; `None` for not known.
    pub length_ms: Option<u32>,
    pub pair: PhotoPair,
    /// SHA-256 of the whole file, base64url; `None` for not known, which is never equal to anything.
    pub fingerprint: Option<String>,
}

/// The stored object the value is sealed for: a copy inside a workspace is
/// another node over the same object, and its value opens.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoContext {
    pub workspace_id: String,
    pub object_id: String,
}

/// The account whose tag is written, or asked about.
#[derive(Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoOwner {
    pub user_id: String,
    /// The account root, 32 bytes.
    pub account_key: SecretBytes,
}

/// What became of opening a value.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum OpenedPhoto {
    /// `own`: this account sealed exactly this, every byte of it, for this very
    /// object. Anyone else who can write to the file can seal anything they
    /// like. A value without a fingerprint is tagged as well, so whoever asks
    /// "is this file already there?" needs both: `own`, and a fingerprint that
    /// is present.
    Open { details: PhotoDetails, own: bool },
    /// A later app's: nothing in it is known here, and it is never written over.
    Later,
    /// Another version's, or not a value at all: as if there were none.
    Unopened,
}

type Body = Zeroizing<Vec<u8>>;

fn invalid() -> CoreError {
    input("Invalid photo details.")
}

fn take<const N: usize>(body: &[u8], at: usize) -> [u8; N] {
    body[at..at + N].try_into().expect("inside the body")
}

fn put(body: &mut [u8], at: usize, bytes: &[u8]) {
    body[at..at + bytes.len()].copy_from_slice(bytes);
}

fn time_holds(at: i64, offset: i16) -> bool {
    (-TIME_MAX..=TIME_MAX).contains(&at) && (-OFFSET_MAX..=OFFSET_MAX).contains(&offset)
}

fn place_holds(latitude: i32, longitude: i32) -> bool {
    (-LATITUDE_MAX..=LATITUDE_MAX).contains(&latitude)
        && (-LONGITUDE_MAX..=LONGITUDE_MAX).contains(&longitude)
}

fn pair_id(id: &str) -> Option<[u8; 16]> {
    if id.len() != 32 || !id.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    let mut bytes = [0u8; 16];
    for (at, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&id[at * 2..at * 2 + 2], 16).ok()?;
    }
    (bytes != [0; 16]).then_some(bytes)
}

/*
 * `body` with what `details` knows written into it; what it doesn't know, and every byte this app has no
 * field for, stays.
 */
fn write(body: &mut [u8], details: &PhotoDetails) -> CoreResult<()> {
    match details.kind {
        PhotoKind::Unknown => {}
        PhotoKind::Other => body[KIND] = 1,
        PhotoKind::Picture => body[KIND] = 2,
        PhotoKind::Video => body[KIND] = 3,
    }
    if details.edited {
        let marks = u16::from_be_bytes(take(body, MARKS)) | EDITED;
        put(body, MARKS, &marks.to_be_bytes());
    }
    let taken = match details.taken {
        PhotoTaken::Unknown => None,
        PhotoTaken::None => Some((1, 0, 0)),
        PhotoTaken::Local { at, offset_minutes } => Some((2, at, offset_minutes)),
        PhotoTaken::LocalNoOffset { at } => Some((3, at, 0)),
        PhotoTaken::Utc { at } => Some((4, at, 0)),
    };
    if let Some((state, at, offset)) = taken {
        if !time_holds(at, offset) {
            return Err(invalid());
        }
        body[TIME_STATE] = state;
        put(body, TIME, &at.to_be_bytes());
        put(body, OFFSET, &offset.to_be_bytes());
    }
    let place = match details.place {
        PhotoSpot::Unknown => None,
        PhotoSpot::None => Some((1, 0, 0)),
        PhotoSpot::At { latitude_e6, longitude_e6 } => Some((2, latitude_e6, longitude_e6)),
    };
    if let Some((state, latitude, longitude)) = place {
        if !place_holds(latitude, longitude) {
            return Err(invalid());
        }
        body[PLACE_STATE] = state;
        put(body, LATITUDE, &latitude.to_be_bytes());
        put(body, LONGITUDE, &longitude.to_be_bytes());
    }
    if let Some(length) = details.length_ms {
        put(body, LENGTH, &length.to_be_bytes());
    }
    let pair = match &details.pair {
        PhotoPair::Unknown => None,
        PhotoPair::None => Some((1, None)),
        PhotoPair::LiveStill { id } => Some((2, Some(id))),
        PhotoPair::LiveVideo { id } => Some((3, Some(id))),
        PhotoPair::Raw { id } => Some((4, Some(id))),
        PhotoPair::RawJpeg { id } => Some((5, Some(id))),
    };
    if let Some((role, id)) = pair {
        let id = id.map_or(Ok([0; 16]), |id| pair_id(id).ok_or_else(invalid))?;
        body[PAIR_ROLE] = role;
        put(body, PAIR_ID, &id);
    }
    if let Some(fingerprint) = &details.fingerprint {
        body[PRINT_STATE] = 1;
        put(body, PRINT, &decode("fingerprint", fingerprint, Some(32))?);
    }
    Ok(())
}

fn read(body: &[u8]) -> PhotoDetails {
    let at = i64::from_be_bytes(take(body, TIME));
    let offset_minutes = i16::from_be_bytes(take(body, OFFSET));
    let latitude_e6 = i32::from_be_bytes(take(body, LATITUDE));
    let longitude_e6 = i32::from_be_bytes(take(body, LONGITUDE));
    let id = || body[PAIR_ID..PAIR_ID + 16].iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    let paired = body[PAIR_ID..PAIR_ID + 16] != [0; 16];
    PhotoDetails {
        kind: match body[KIND] {
            1 => PhotoKind::Other,
            2 => PhotoKind::Picture,
            3 => PhotoKind::Video,
            _ => PhotoKind::Unknown,
        },
        edited: u16::from_be_bytes(take(body, MARKS)) & EDITED != 0,
        taken: match body[TIME_STATE] {
            1 => PhotoTaken::None,
            2 if time_holds(at, offset_minutes) => PhotoTaken::Local { at, offset_minutes },
            3 if time_holds(at, 0) => PhotoTaken::LocalNoOffset { at },
            4 if time_holds(at, 0) => PhotoTaken::Utc { at },
            _ => PhotoTaken::Unknown,
        },
        place: match body[PLACE_STATE] {
            1 => PhotoSpot::None,
            2 if place_holds(latitude_e6, longitude_e6) => PhotoSpot::At { latitude_e6, longitude_e6 },
            _ => PhotoSpot::Unknown,
        },
        length_ms: Some(u32::from_be_bytes(take(body, LENGTH))).filter(|length| *length > 0),
        pair: match body[PAIR_ROLE] {
            1 => PhotoPair::None,
            2 if paired => PhotoPair::LiveStill { id: id() },
            3 if paired => PhotoPair::LiveVideo { id: id() },
            4 if paired => PhotoPair::Raw { id: id() },
            5 if paired => PhotoPair::RawJpeg { id: id() },
            _ => PhotoPair::Unknown,
        },
        fingerprint: (body[PRINT_STATE] == 1).then(|| encode(&body[PRINT..TAG])),
    }
}

fn associated(domain: &str, ctx: &PhotoContext, more: &[&str]) -> CoreResult<Vec<u8>> {
    let checked = |id, what: &str| uuid(id, what).map_err(|_| input(format!("Invalid {what}.")));
    let mut parts = vec![
        json!(domain),
        json!(VERSION),
        json!(checked(&ctx.workspace_id, "workspace id")?),
        json!(checked(&ctx.object_id, "object id")?),
    ];
    parts.extend(more.iter().map(|part| json!(part)));
    Ok(context(&parts))
}

/// The key `owner`'s tags are made with, which leads back to nothing: not to
/// the account key it comes from. A new account key ends every tag, so the
/// sealed `backup` record keeps the ones before ([`crate::BackupChange::OldKey`]).
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_tag_key(owner: PhotoOwner) -> CoreResult<SecretBytes> {
    tag_key(&owner)
}
fn tag_key(owner: &PhotoOwner) -> CoreResult<SecretBytes> {
    let user_id = owner.user_id.to_lowercase();
    if uuid(&user_id, "user id").is_err() || owner.account_key.len() != KEY_BYTES {
        return Err(input("Invalid account key."));
    }
    let key = hkdf(&owner.account_key, &context(&[json!(TAG_LABEL), json!(user_id)]))?;
    Ok(SecretBytes::new(key.as_ref().to_vec()))
}

/* The MAC over the whole body, the tag's own bytes as zeros, for its first 16 bytes to be written or compared. */
fn tag_of(body: &[u8], key: &[u8], ctx: &PhotoContext) -> CoreResult<Hmac<Sha256>> {
    if key.len() != KEY_BYTES {
        return Err(input("Invalid photo tag key."));
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes a key of any length");
    let mut whole: Body = Zeroizing::new(body.to_vec());
    whole[TAG..TAG + TAG_BYTES].fill(0);
    mac.update(&associated("hushos/drive/photo-tag", ctx, &[&encode(&whole)])?);
    Ok(mac)
}

fn put_tag(body: &mut [u8], owner: Option<&PhotoOwner>, ctx: &PhotoContext) -> CoreResult<()> {
    if let Some(owner) = owner {
        let tag = tag_of(body, &tag_key(owner)?, ctx)?.finalize().into_bytes();
        put(body, TAG, &tag[..TAG_BYTES]);
    }
    Ok(())
}

fn is_own(body: &[u8], owner: Option<&PhotoOwner>, ctx: &PhotoContext) -> CoreResult<bool> {
    owner.map_or(Ok(false), |owner| is_tagged(body, &tag_key(owner)?, ctx))
}
fn is_tagged(body: &[u8], key: &[u8], ctx: &PhotoContext) -> CoreResult<bool> {
    // Compared in constant time.
    Ok(tag_of(body, key, ctx)?.verify_truncated_left(&body[TAG..TAG + TAG_BYTES]).is_ok())
}

pub(crate) fn seal_body(
    body: &[u8],
    content_key: &[u8],
    ctx: &PhotoContext,
    nonce: &[u8],
) -> CoreResult<String> {
    let key = derive_subkey(content_key, 3, "hushphot")?;
    let mut sealed = nonce.to_vec();
    sealed.extend(seal_with_nonce(key.as_ref(), nonce, body, &associated("hushos/drive/photo", ctx, &[])?)?);
    Ok(format!("{PREFIX}{}", encode(&sealed)))
}

enum Opened {
    Body(Body),
    Later,
    Not,
}

fn open_body(value: &str, content_key: &[u8], ctx: &PhotoContext) -> CoreResult<Opened> {
    let bound = associated("hushos/drive/photo", ctx, &[])?;
    let key = derive_subkey(content_key, 3, "hushphot")?;
    let Some(sealed) = value.strip_prefix(PREFIX) else {
        let number = value.split_once('.').map_or("", |(number, _)| number);
        let later = !number.starts_with('0')
            && !number.is_empty()
            && number.bytes().all(|byte| byte.is_ascii_digit());
        return Ok(if later { Opened::Later } else { Opened::Not });
    };
    let Ok(sealed) = decode("photo", sealed, Some(PHOTO_1)) else { return Ok(Opened::Not) };
    Ok(match open(key.as_ref(), &sealed, &bound).map(Zeroizing::new) {
        Ok(body) if body[0] == LAYOUT => Opened::Body(body),
        Ok(_) => Opened::Later,
        Err(_) => Opened::Not,
    })
}

/* The body alone, for the fuzz target (lib.rs, `fuzzing`). */
#[cfg(feature = "fuzzing")]
pub(crate) fn body_of(value: &str, content_key: &[u8], ctx: &PhotoContext) -> Option<Vec<u8>> {
    match open_body(value, content_key, ctx) {
        Ok(Opened::Body(body)) => Some(body.to_vec()),
        _ => None,
    }
}

fn seal_photo_with_nonce(
    details: &PhotoDetails,
    content_key: &[u8],
    ctx: &PhotoContext,
    owner: Option<&PhotoOwner>,
    nonce: &[u8],
) -> CoreResult<String> {
    let mut body: Body = Zeroizing::new(vec![0; PHOTO_BODY]);
    body[0] = LAYOUT;
    write(&mut body, details)?;
    put_tag(&mut body, owner, ctx)?;
    seal_body(&body, content_key, ctx, nonce)
}

/// The value for a new object, tagged as `owner`'s. `owner` is `None` for a
/// writer without an account's keys: the value is then nobody's.
///
/// ```
/// use hushos_core::*;
/// let key = random_bytes(32)?;
/// let ctx = PhotoContext {
///     workspace_id: "0d4f2a1b-9c8e-4f7a-b6d5-e4c3b2a1f0e9".into(),
///     object_id: "5f0c1d2e-3a4b-4c5d-9e6f-7a8b9c0d1e2f".into(),
/// };
/// let owner = PhotoOwner {
///     user_id: "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b".into(),
///     account_key: SecretBytes::new(random_bytes(32)?),
/// };
/// let details = PhotoDetails {
///     kind: PhotoKind::Picture,
///     edited: false,
///     taken: PhotoTaken::Local { at: 1_718_390_520_000, offset_minutes: 60 },
///     place: PhotoSpot::None,
///     length_ms: None,
///     pair: PhotoPair::None,
///     fingerprint: Some(base64url_encode(random_bytes(32)?)),
/// };
/// let value = photo_seal(details.clone(), key.clone(), ctx.clone(), Some(owner.clone()))?;
/// assert_eq!(value.len(), 230, "whatever it says");
/// let opened = photo_open(value, key, ctx, Some(owner))?;
/// assert_eq!(opened, OpenedPhoto::Open { details, own: true });
/// # Ok::<(), CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_seal(
    details: PhotoDetails,
    content_key: Vec<u8>,
    ctx: PhotoContext,
    owner: Option<PhotoOwner>,
) -> CoreResult<String> {
    let content_key = Zeroizing::new(content_key);
    seal_photo_with_nonce(&details, &content_key, &ctx, owner.as_ref(), &random(NONCE_BYTES))
}

/// Fails for a malformed argument only, never for the value itself: one that
/// doesn't open says nothing about the file it is on.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_open(
    value: String,
    content_key: Vec<u8>,
    ctx: PhotoContext,
    owner: Option<PhotoOwner>,
) -> CoreResult<OpenedPhoto> {
    let content_key = Zeroizing::new(content_key);
    opened(&value, &content_key, &ctx, |body| is_own(body, owner.as_ref(), &ctx))
}

fn opened(
    value: &str,
    content_key: &[u8],
    ctx: &PhotoContext,
    own: impl FnOnce(&[u8]) -> CoreResult<bool>,
) -> CoreResult<OpenedPhoto> {
    Ok(match open_body(value, content_key, ctx)? {
        Opened::Body(body) => OpenedPhoto::Open { details: read(&body), own: own(&body)? },
        Opened::Later => OpenedPhoto::Later,
        Opened::Not => OpenedPhoto::Unopened,
    })
}

/* As [`photo_open`], for many values of one account: its tag key is worked out once. */
pub(crate) fn photo_open_tagged(
    value: &str,
    content_key: &[u8],
    ctx: &PhotoContext,
    tag_key: &[u8],
) -> CoreResult<OpenedPhoto> {
    opened(value, content_key, ctx, |body| is_tagged(body, tag_key, ctx))
}

/// Whether one of `keys`, the ones the account had before
/// ([`crate::BackupReading::photo_keys`]), made this value's tag. That is less
/// than `own`: whoever has had one of those account keys can make its tags for
/// good, and somebody may have, or it wouldn't have been replaced. So it counts
/// only where nobody but this person can change the file, or where the
/// signature on its version is this person's own.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_tagged_before(
    value: String,
    content_key: Vec<u8>,
    ctx: PhotoContext,
    keys: Vec<SecretBytes>,
) -> CoreResult<bool> {
    let content_key = Zeroizing::new(content_key);
    let Opened::Body(body) = open_body(&value, &content_key, &ctx)? else { return Ok(false) };
    for key in &keys {
        if is_tagged(&body, key, &ctx)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `value` with what `known` knows filled in and everything else in it as it
/// was, what a later app wrote included. `None` when nothing may be written over
/// it (a later app's) or it isn't this object's: the second is sealed anew
/// instead ([`photo_seal`]). Only what was `owner`'s own before is after:
/// filling in someone else's value must not make what they wrote one's own.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_refill(
    value: String,
    known: PhotoDetails,
    content_key: Vec<u8>,
    ctx: PhotoContext,
    owner: Option<PhotoOwner>,
) -> CoreResult<Option<String>> {
    let content_key = Zeroizing::new(content_key);
    let Opened::Body(mut body) = open_body(&value, &content_key, &ctx)? else { return Ok(None) };
    let mine = is_own(&body, owner.as_ref(), &ctx)?;
    let before = body.clone();
    write(&mut body, &known)?;
    if mine {
        put_tag(&mut body, owner.as_ref(), &ctx)?;
    } else if body != before {
        put(&mut body, TAG, &[0; TAG_BYTES]);
    }
    seal_body(&body, &content_key, &ctx, &random(NONCE_BYTES)).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn shared() -> Value {
        serde_json::from_str(include_str!("../../fixtures/photo-cases.json")).unwrap()
    }

    fn text(value: &Value, key: &str) -> String {
        value[key].as_str().unwrap().to_owned()
    }

    fn setting(cases: &Value) -> (Vec<u8>, PhotoContext, PhotoOwner) {
        let bytes = |key: &str| decode(key, &text(cases, key), None).unwrap();
        let ctx =
            PhotoContext { workspace_id: text(cases, "workspaceId"), object_id: text(cases, "objectId") };
        let owner =
            PhotoOwner { user_id: text(cases, "userId"), account_key: SecretBytes::new(bytes("accountKey")) };
        (bytes("contentKey"), ctx, owner)
    }

    fn details(value: &Value) -> PhotoDetails {
        let state = |key: &str| text(&value[key], "state");
        let at = value["taken"]["at"].as_i64().unwrap_or_default();
        let id = value["pair"]["id"].as_str().unwrap_or_default().to_owned();
        PhotoDetails {
            kind: match value["kind"].as_str().unwrap() {
                "unknown" => PhotoKind::Unknown,
                "other" => PhotoKind::Other,
                "picture" => PhotoKind::Picture,
                "video" => PhotoKind::Video,
                other => panic!("{other}"),
            },
            edited: value["edited"].as_bool().unwrap(),
            taken: match state("taken").as_str() {
                "unknown" => PhotoTaken::Unknown,
                "none" => PhotoTaken::None,
                "local" => PhotoTaken::Local {
                    at,
                    offset_minutes: value["taken"]["offsetMinutes"].as_i64().unwrap() as i16,
                },
                "local-no-offset" => PhotoTaken::LocalNoOffset { at },
                "utc" => PhotoTaken::Utc { at },
                other => panic!("{other}"),
            },
            place: match state("place").as_str() {
                "unknown" => PhotoSpot::Unknown,
                "none" => PhotoSpot::None,
                "at" => PhotoSpot::At {
                    latitude_e6: value["place"]["latitudeE6"].as_i64().unwrap() as i32,
                    longitude_e6: value["place"]["longitudeE6"].as_i64().unwrap() as i32,
                },
                other => panic!("{other}"),
            },
            length_ms: value["lengthMs"].as_u64().map(|length| length as u32),
            pair: match state("pair").as_str() {
                "unknown" => PhotoPair::Unknown,
                "none" => PhotoPair::None,
                "live-still" => PhotoPair::LiveStill { id },
                "live-video" => PhotoPair::LiveVideo { id },
                "raw" => PhotoPair::Raw { id },
                "raw-jpeg" => PhotoPair::RawJpeg { id },
                other => panic!("{other}"),
            },
            fingerprint: value["fingerprint"].as_str().map(str::to_owned),
        }
    }

    const NOTHING: PhotoDetails = PhotoDetails {
        kind: PhotoKind::Unknown,
        edited: false,
        taken: PhotoTaken::Unknown,
        place: PhotoSpot::Unknown,
        length_ms: None,
        pair: PhotoPair::Unknown,
        fingerprint: None,
    };

    /* The answers are a third implementation's: a field, a label or a context changed here alone is a value the
     * web can't read, and the other way round. */
    #[test]
    fn writes_and_reads_every_stated_case_byte_for_byte() {
        let cases = shared();
        let (key, ctx, owner) = setting(&cases);
        let nonce = decode("nonce", &text(&cases, "nonce"), None).unwrap();
        let open = |value: &str| {
            photo_open(value.to_owned(), key.clone(), ctx.clone(), Some(owner.clone())).unwrap()
        };
        let written = cases["written"].as_array().unwrap();
        assert!(written.len() >= 9);
        for case in written {
            let (known, tagged) = (details(&case["details"]), case["tagged"].as_bool().unwrap());
            let value = seal_photo_with_nonce(&known, &key, &ctx, tagged.then_some(&owner), &nonce).unwrap();
            assert_eq!(value, case["value"], "{}", case["name"]);
            assert_eq!(open(&value), OpenedPhoto::Open { details: known, own: tagged }, "{}", case["name"]);
        }
        let read = cases["read"].as_array().unwrap();
        assert!(read.len() >= 29);
        for case in read {
            let expected =
                OpenedPhoto::Open { details: details(&case["details"]), own: case["own"].as_bool().unwrap() };
            assert_eq!(open(&text(case, "value")), expected, "{}", case["name"]);
        }
        for case in cases["later"].as_array().unwrap() {
            let value = text(case, "value");
            assert_eq!(open(&value), OpenedPhoto::Later, "{}", case["name"]);
            let refilled = photo_refill(value, NOTHING, key.clone(), ctx.clone(), None).unwrap();
            assert_eq!(refilled, None, "never written over: {}", case["name"]);
        }
    }

    #[test]
    fn opens_for_no_other_key_object_or_workspace_and_never_with_a_bit_changed() {
        let cases = shared();
        let (key, ctx, owner) = setting(&cases);
        let value = text(&cases["written"][4], "value");
        let open = |value: &str, key: &[u8], ctx: &PhotoContext| {
            photo_open(value.to_owned(), key.to_vec(), ctx.clone(), Some(owner.clone())).unwrap()
        };
        assert_ne!(open(&value, &key, &ctx), OpenedPhoto::Unopened);
        assert_eq!(open(&value, &random(32), &ctx), OpenedPhoto::Unopened);
        let elsewhere = "1f0c1d2e-3a4b-4c5d-9e6f-7a8b9c0d1e2f".to_owned();
        for at in [
            PhotoContext { object_id: elsewhere.clone(), ..ctx.clone() },
            PhotoContext { workspace_id: elsewhere, ..ctx.clone() },
        ] {
            assert_eq!(open(&value, &key, &at), OpenedPhoto::Unopened);
            assert_eq!(photo_refill(value.clone(), NOTHING, key.clone(), at, None).unwrap(), None);
        }
        let mut sealed = decode("value", &value[2..], None).unwrap();
        for at in 0..sealed.len() {
            sealed[at] ^= 1;
            assert_eq!(
                open(&format!("1.{}", encode(&sealed)), &key, &ctx),
                OpenedPhoto::Unopened,
                "byte {at}"
            );
            sealed[at] ^= 1;
        }
        for not in ["", "1.", "1", "red", "01.x", ".", "é.x", &value[..229], &format!("{value}A")] {
            assert_eq!(open(not, &key, &ctx), OpenedPhoto::Unopened, "{not:?}");
        }
    }

    #[test]
    fn a_fingerprint_is_ones_own_only_under_ones_own_tag_for_this_object() {
        let cases = shared();
        let (key, ctx, owner) = setting(&cases);
        let print = PhotoDetails { fingerprint: Some(encode(&random(32))), ..NOTHING };
        let own = |value: String, by: &PhotoOwner| match photo_open(
            value,
            key.clone(),
            ctx.clone(),
            Some(by.clone()),
        ) {
            Ok(OpenedPhoto::Open { own, .. }) => own,
            other => panic!("{other:?}"),
        };
        let seal = |by: Option<&PhotoOwner>| {
            photo_seal(print.clone(), key.clone(), ctx.clone(), by.cloned()).unwrap()
        };
        assert!(own(seal(Some(&owner)), &owner));
        // Planted: with none, and by an editor who holds the content key and knows this account's id.
        assert!(!own(seal(None), &owner));
        let posing = PhotoOwner { account_key: SecretBytes::new(random(32)), ..owner.clone() };
        assert!(!own(seal(Some(&posing)), &owner));
        assert!(!own(seal(Some(&owner)), &posing));
        // This account's own tag from another object, beside the same fingerprint on this one.
        let at = PhotoContext { object_id: "1f0c1d2e-3a4b-4c5d-9e6f-7a8b9c0d1e2f".into(), ..ctx.clone() };
        let theirs = photo_seal(print.clone(), key.clone(), at.clone(), Some(owner.clone())).unwrap();
        let Opened::Body(body) = open_body(&theirs, &key, &at).unwrap() else { panic!("opens") };
        assert!(!own(seal_body(&body, &key, &ctx, &random(NONCE_BYTES)).unwrap(), &owner));
    }

    #[test]
    fn a_tag_from_before_the_account_key_was_replaced_is_known_by_its_key_alone() {
        let cases = shared();
        let (key, ctx, before) = setting(&cases);
        let kept = photo_tag_key(before.clone()).unwrap();
        assert_eq!(encode(&kept), text(&cases, "tagKey"));
        let now = PhotoOwner { account_key: SecretBytes::new(random(32)), ..before.clone() };
        let own = photo_tag_key(now.clone()).unwrap();
        let print = PhotoDetails { fingerprint: Some(encode(&random(32))), ..NOTHING };
        let value = photo_seal(print, key.clone(), ctx.clone(), Some(before)).unwrap();
        let by = |value: &str, at: &PhotoContext, keys: &[&SecretBytes]| {
            let keys = keys.iter().map(|key| (*key).clone()).collect();
            photo_tagged_before(value.into(), key.clone(), at.clone(), keys).unwrap()
        };
        assert!(by(&value, &ctx, &[&own, &kept]));
        assert!(!by(&value, &ctx, &[&own]) && !by(&value, &ctx, &[]));
        // Under the present key it is nobody's: only who asks for the keys before hears of them.
        let opened = photo_open(value.clone(), key.clone(), ctx.clone(), Some(now)).unwrap();
        assert!(matches!(opened, OpenedPhoto::Open { own: false, .. }));
        // Changed by somebody without the key; or taken from another file.
        let Opened::Body(mut body) = open_body(&value, &key, &ctx).unwrap() else { panic!("opens") };
        let at = PhotoContext { object_id: "1f0c1d2e-3a4b-4c5d-9e6f-7a8b9c0d1e2f".into(), ..ctx.clone() };
        assert!(!by(&seal_body(&body, &key, &at, &random(NONCE_BYTES)).unwrap(), &at, &[&kept]));
        body[PRINT] ^= 1;
        assert!(!by(&seal_body(&body, &key, &ctx, &random(NONCE_BYTES)).unwrap(), &ctx, &[&kept]));
        assert!(photo_tagged_before(value, key.clone(), ctx.clone(), vec![SecretBytes::new(vec![0; 31])])
            .is_err());
        // A later app's value says nothing here, and a wrong content key is a mistake with that one too.
        let later = || "2.".to_owned();
        assert!(!by(&later(), &ctx, &[&kept]));
        assert!(photo_tagged_before(later(), key[1..].to_vec(), ctx, vec![kept]).is_err());
    }

    #[test]
    fn filling_in_anothers_value_never_makes_it_ones_own() {
        let cases = shared();
        let (key, ctx, owner) = setting(&cases);
        let other = PhotoOwner { account_key: SecretBytes::new(random(32)), ..owner.clone() };
        let said = PhotoDetails { taken: PhotoTaken::Utc { at: 929_385_720_000 }, ..NOTHING };
        let print = PhotoDetails { fingerprint: Some(encode(&random(32))), ..NOTHING };
        let filled = |by: Option<PhotoOwner>| {
            let value = photo_seal(said.clone(), key.clone(), ctx.clone(), by).unwrap();
            let filled =
                photo_refill(value, print.clone(), key.clone(), ctx.clone(), Some(owner.clone())).unwrap();
            photo_open(filled.unwrap(), key.clone(), ctx.clone(), Some(owner.clone())).unwrap()
        };
        let details = PhotoDetails { fingerprint: print.fingerprint.clone(), ..said.clone() };
        for (by, own) in [(Some(owner.clone()), true), (Some(other), false), (None, false)] {
            assert_eq!(filled(by), OpenedPhoto::Open { details: details.clone(), own });
        }
    }

    #[test]
    fn a_refill_keeps_what_it_does_not_understand() {
        let cases = shared();
        let (key, ctx, owner) = setting(&cases);
        let later = cases["read"].as_array().unwrap().last().unwrap();
        let refill = |known: PhotoDetails, by: Option<&PhotoOwner>| {
            let value = photo_refill(text(later, "value"), known, key.clone(), ctx.clone(), by.cloned());
            let Opened::Body(body) = open_body(&value.unwrap().unwrap(), &key, &ctx).unwrap() else {
                panic!("opens")
            };
            body.to_vec()
        };
        let hex = text(later, "body");
        let mut expected: Vec<u8> =
            (0..PHOTO_BODY).map(|at| u8::from_str_radix(&hex[at * 2..at * 2 + 2], 16).unwrap()).collect();
        assert_eq!(expected[94..], [1; 37], "a later app's fields");
        assert_eq!(refill(NOTHING, None), expected);
        assert_eq!(refill(NOTHING, Some(&owner)), expected);
        // The place is another now and its coordinates are gone; whoever hasn't the account's keys ends its tag.
        expected[PLACE_STATE] = 1;
        expected[LATITUDE..LENGTH].fill(0);
        let known = PhotoDetails { place: PhotoSpot::None, ..NOTHING };
        let own = refill(known.clone(), Some(&owner));
        assert!(is_own(&own, Some(&owner), &ctx).unwrap());
        expected[TAG..TAG + TAG_BYTES].fill(0);
        assert_eq!(refill(known, None), expected);
        expected[TAG..TAG + TAG_BYTES].copy_from_slice(&own[TAG..TAG + TAG_BYTES]);
        assert_eq!(own, expected);
    }

    #[test]
    fn refuses_to_seal_what_no_reader_would_take_back() {
        let (key, ctx, _) = setting(&shared());
        let bad = [
            PhotoDetails { taken: PhotoTaken::Local { at: 1, offset_minutes: 1081 }, ..NOTHING },
            PhotoDetails { taken: PhotoTaken::Utc { at: TIME_MAX + 1 }, ..NOTHING },
            PhotoDetails { taken: PhotoTaken::Utc { at: i64::MIN }, ..NOTHING },
            PhotoDetails {
                place: PhotoSpot::At { latitude_e6: LATITUDE_MAX + 1, longitude_e6: 0 },
                ..NOTHING
            },
            PhotoDetails { pair: PhotoPair::Raw { id: "0".repeat(32) }, ..NOTHING },
            PhotoDetails { pair: PhotoPair::LiveStill { id: "é".repeat(16) }, ..NOTHING },
            PhotoDetails { fingerprint: Some("AAAA".into()), ..NOTHING },
        ];
        for each in bad {
            assert!(photo_seal(each.clone(), key.clone(), ctx.clone(), None).is_err(), "{each:?}");
        }
    }
}
