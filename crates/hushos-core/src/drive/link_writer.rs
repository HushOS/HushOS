//! The keys of a link that lets people edit (docs/editable-links-design.md 18), as
//! `packages/crypto/src/drive/link-writer.ts` makes them. Whoever has the whole address, and the password if there is
//! one, signs what they change with keys of the link's own.
//!
//! - The writing keys follow from the whole address and the password, for one generation: a new password, a new
//!   address, or a link that starts to edit, starts another.
//! - The server holds the public keys and is never the one to say whose they are. In My files the maker signs a word
//!   for them, new at each key change; in a family folder the link's record names them.
//! - What opens the link again is in a record of its own: in My files the maker's, under a key from their settings key;
//!   in a family folder the family's, under a key from the folder's, so that any member's device can show the address
//!   and seal the link for new keys, whoever made it.
//! - A ticket shows the server that a visitor has the writing keys, before they send anything.
//! - The name a visitor types travels with the version they saved, sealed for whoever can open it.
//!
//! What a link signs over a name or a version is the one form everybody signs (`signed_records.rs`), as the writer
//! `["link", linkId, generation]`. No app calls any of this yet.

use crate::account::identity::IdentityKeys;
use crate::drive::add_files::sender_name_clean;
use crate::drive::links::{link_key, LINK_TOKEN_BYTES};
use crate::drive::short_text::{
    pack_short_text, showable_short_text, shows_something, unpack_short_text, SENDER_NAME_MAX_CHARACTERS,
};
use crate::drive::signed_records::{SignedVerdict, TrustedWriter, WriterKeys};
use crate::groups::family_shares::{
    link_grantee, share_record_statement, ShareRecord, ShareRole, VerifiedFamilyShares,
};
use crate::primitives::bytes::{encode, Redacted, SecretBytes, KEY_BYTES};
use crate::primitives::canonical::{encode_statement, integer, uuid};
use crate::primitives::envelope::{open, seal};
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::pq_v3::{ml_dsa_87_public_key, ml_dsa_87_sign, ml_dsa_87_verify};
use crate::primitives::signature_batch::{RecordWriter, LINK_WRITER_SIGNATURE_CONTEXT};
use crate::primitives::signatures::{digest, sign, signing_public_key_of, verify, HybridPublicKey};
use crate::primitives::signatures_v3::{sign_hybrid_v3, verify_hybrid_v3};
use crate::primitives::sizes::{
    ED25519, LINK_WRITER_NAME, LINK_WRITER_RECORD, LINK_WRITER_TICKET, ML_DSA_87,
};
use hkdf::Hkdf;
use serde_json::{json, Value};
use sha2::Sha256;
use std::fmt;
use zeroize::Zeroizing;

const SALT: &[u8] = b"hushos/drive/link-write/v1";
const DOMAIN: &str = "hushos/drive/link-write";
const WORD: &str = "hushos/drive/link-writer";
const RECORD_UNREADABLE: &str = "This link’s keys could not be opened.";
const NAME_UNREADABLE: &str = "This name could not be opened. It may be damaged.";

/// One generation of a link: it goes up with every new password and address.
#[derive(Debug, Clone)]
pub struct LinkGeneration {
    pub workspace_id: String,
    pub link_id: String,
    pub generation: u64,
}

fn id(value: &str, what: &str) -> CoreResult<String> {
    let lower = value.to_lowercase();
    uuid(&lower, what)?;
    Ok(lower)
}

fn exactly(value: &[u8], length: usize, what: &str) -> CoreResult<()> {
    if value.len() != length {
        return Err(input(format!("Invalid {what}.")));
    }
    Ok(())
}

impl LinkGeneration {
    fn parts(&self) -> CoreResult<[Value; 3]> {
        Ok([
            json!(id(&self.workspace_id, "workspace id")?),
            json!(id(&self.link_id, "link id")?),
            json!(integer(self.generation, "link generation")?),
        ])
    }

    fn writer(&self) -> CoreResult<RecordWriter> {
        Ok(RecordWriter::Link {
            link_id: id(&self.link_id, "link id")?,
            generation: integer(self.generation, "link generation")?,
        })
    }

    /* A statement that begins with `head` and ends with the link and its generation. */
    fn statement(&self, head: &[Value]) -> CoreResult<Vec<u8>> {
        encode_statement(&[head, &self.parts()?].concat())
    }
}

/* HKDF-SHA-256 of 32 bytes, with an info that names the use, the link and its generation. */
fn derive(from: &[u8], name: &str, at: &LinkGeneration) -> CoreResult<Zeroizing<Vec<u8>>> {
    expand(from, &at.statement(&[json!(DOMAIN), json!(1), json!(name)])?)
}

fn expand(from: &[u8], info: &[u8]) -> CoreResult<Zeroizing<Vec<u8>>> {
    exactly(from, KEY_BYTES, "link key")?;
    let mut key = Zeroizing::new(vec![0u8; KEY_BYTES]);
    Hkdf::<Sha256>::new(Some(SALT), from).expand(info, &mut key).map_err(|_| input("HKDF failed"))?;
    Ok(key)
}

fn unsealed(key: &[u8], envelope: &[u8], aad: &[u8], refused: &str) -> CoreResult<Zeroizing<Vec<u8>>> {
    open(key, envelope, aad).map(Zeroizing::new).map_err(|_| CoreError::Sealed(refused.into()))
}

// ---------------------------------------------------------------------------
// The writing keys, and who vouches for them
// ---------------------------------------------------------------------------

/// What a link signs with, in one generation. Both private halves are 32-byte seeds.
#[derive(Clone)]
pub struct LinkWritingKeys {
    pub writer: RecordWriter,
    pub signing_seed: SecretBytes,
    pub ml_dsa_seed: SecretBytes,
    pub public_keys: LinkPublicKeys,
}

impl fmt::Debug for LinkWritingKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinkWritingKeys")
            .field("writer", &self.writer)
            .field("signing_seed", &Redacted)
            .finish_non_exhaustive()
    }
}

/// A generation's public keys as the server serves them: nobody's word yet.
#[derive(Debug, Clone)]
pub struct LinkPublicKeys {
    pub signing_public_key: Vec<u8>,
    pub ml_dsa_public_key: Vec<u8>,
}

/// The keys a link makes in one generation: from its link key ([`link_key`](crate::link_key)) and the token in its
/// address. So the digest somebody signed of these keys holds the whole address and the password: nobody can put
/// another token beside the right secret, and have an address shown that leads elsewhere.
///
/// ```
/// use hushos_core::{link_writing_keys, random_bytes, LinkGeneration};
/// let at = |generation| LinkGeneration {
///     workspace_id: "22222222-2222-4222-8222-222222222222".into(),
///     link_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb".into(),
///     generation,
/// };
/// let (link_key, token) = (random_bytes(32)?, random_bytes(32)?);
/// let first = link_writing_keys(link_key.clone(), token.clone(), at(1))?.public_keys;
/// assert_eq!(first.ml_dsa_public_key.len(), 2592);
/// assert_ne!(link_writing_keys(link_key, token, at(2))?.public_keys.signing_public_key, first.signing_public_key);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
pub fn link_writing_keys(
    link_key: Vec<u8>,
    token: Vec<u8>,
    at: LinkGeneration,
) -> CoreResult<LinkWritingKeys> {
    writing_keys(&Zeroizing::new(link_key), &token, &at)
}

fn writing_keys(link_key: &[u8], token: &[u8], at: &LinkGeneration) -> CoreResult<LinkWritingKeys> {
    exactly(token, LINK_TOKEN_BYTES, "link token")?;
    let [workspace, link, generation] = at.parts()?;
    let seed = |name: &str| {
        let info = [json!(DOMAIN), json!(1), json!(name)];
        let whole = [workspace.clone(), link.clone(), generation.clone(), json!(encode(token))];
        expand(link_key, &encode_statement(&[&info[..], &whole].concat())?)
    };
    let (signing_seed, ml_dsa_seed) = (seed("ed25519")?, seed("ml-dsa-87")?);
    Ok(LinkWritingKeys {
        writer: at.writer()?,
        public_keys: LinkPublicKeys {
            signing_public_key: signing_public_key_of(&signing_seed)?,
            ml_dsa_public_key: ml_dsa_87_public_key(&ml_dsa_seed)?,
        },
        signing_seed: signing_seed.to_vec().into(),
        ml_dsa_seed: ml_dsa_seed.to_vec().into(),
    })
}

/// SHA-256 of `["hushos/drive/link-writer-keys",1,workspaceId,linkId,generation,ed25519,sha256(mlDsa87)]`, base64url:
/// the keys as whoever vouches for them names them. The link and its generation are in it, so no other link's keys
/// fit, nor this one's of another generation.
pub fn link_keys_digest(keys: LinkPublicKeys, at: LinkGeneration) -> CoreResult<String> {
    keys_digest(&keys, &at)
}

fn keys_digest(keys: &LinkPublicKeys, at: &LinkGeneration) -> CoreResult<String> {
    exactly(&keys.signing_public_key, ED25519.public_key, "link keys")?;
    exactly(&keys.ml_dsa_public_key, ML_DSA_87.public_key, "link keys")?;
    let [workspace, link, generation] = at.parts()?;
    Ok(digest(&encode_statement(&[
        json!(format!("{WORD}-keys")),
        json!(1),
        workspace,
        link,
        generation,
        json!(encode(&keys.signing_public_key)),
        json!(digest(&keys.ml_dsa_public_key)),
    ])?))
}

/// What the maker of a link in My files says of its keys, for the folder's (or file's) key at one epoch.
#[derive(Debug, Clone)]
pub struct LinkWord {
    pub at: LinkGeneration,
    pub node_id: String,
    pub key_epoch: u64,
    pub granter_user_id: String,
    pub granter_key_version: u64,
}

/// `["hushos/drive/link-writer",1,workspaceId,nodeId,keyEpoch,linkId,generation,keysDigest,granterUserId,granterKeyVersion]`
pub fn link_word_statement(word: LinkWord, keys: LinkPublicKeys) -> CoreResult<Vec<u8>> {
    word_statement(&word, &keys)
}

fn word_statement(word: &LinkWord, keys: &LinkPublicKeys) -> CoreResult<Vec<u8>> {
    let [workspace, link, generation] = word.at.parts()?;
    encode_statement(&[
        json!(WORD),
        json!(1),
        workspace,
        json!(id(&word.node_id, "node id")?),
        json!(integer(word.key_epoch, "key epoch")?),
        link,
        generation,
        json!(keys_digest(keys, &word.at)?),
        json!(id(&word.granter_user_id, "user id")?),
        json!(integer(word.granter_key_version, "key version")?),
    ])
}

/// The maker's word, signed by their version 3 identity, the only one that can.
pub fn link_word_sign(word: LinkWord, keys: LinkPublicKeys, maker: IdentityKeys) -> CoreResult<Vec<u8>> {
    if maker.identity_version != 3 {
        return Err(input("Invalid identity key."));
    }
    sign_hybrid_v3(&maker.signing_seed, &maker.ml_dsa_seed, &word_statement(&word, &keys)?)
}

/// What tells whether a generation still goes on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkStanding {
    /// The key epoch the maker's word names.
    Word { key_epoch: u64 },
    /// The family's signed list has the link's record.
    Listed,
    /// It no longer does. The list says that a link ended and not when: `last_key_epoch` is the last key of the linked
    /// item it still went with, as the server says, or `None` if it doesn't.
    Unlisted { last_key_epoch: Option<u64> },
}

/// Keys somebody the reader trusts has vouched for.
#[derive(Debug, Clone)]
pub struct VouchedLink {
    pub keys: WriterKeys,
    pub standing: LinkStanding,
}

fn vouched(at: &LinkGeneration, keys: LinkPublicKeys, standing: LinkStanding) -> Option<VouchedLink> {
    let LinkPublicKeys { signing_public_key, ml_dsa_public_key } = keys;
    let writer = at.writer().ok()?;
    Some(VouchedLink { keys: WriterKeys { writer, signing_public_key, ml_dsa_public_key }, standing })
}

/// The link's keys if its maker vouches for them in My files. `maker` is whoever may: the drive's owner, as the reader
/// trusts them, never as the server names them. A word by keys they have replaced since is nobody's: their device says
/// it again under the present ones.
pub fn link_vouched_by_maker(
    word: LinkWord,
    keys: LinkPublicKeys,
    signature: Vec<u8>,
    maker: Option<TrustedWriter>,
) -> Option<VouchedLink> {
    let maker = maker?.current;
    let by = RecordWriter::Account {
        user_id: id(&word.granter_user_id, "user id").ok()?,
        key_version: word.granter_key_version,
    };
    if !by.same(&maker.writer) {
        return None;
    }
    let trusted = HybridPublicKey {
        signing_public_key: maker.signing_public_key,
        ml_dsa_public_key: maker.ml_dsa_public_key,
    };
    if !verify_hybrid_v3(&trusted, &word_statement(&word, &keys).ok()?, &signature) {
        return None;
    }
    vouched(&word.at, keys, LinkStanding::Word { key_epoch: word.key_epoch })
}

/// The same in a family folder: `record` is the link's own once `verify_share_record` took it, `last_key_epoch` as in
/// [`LinkStanding::Unlisted`]. A view link's record vouches for no keys.
pub fn link_vouched_by_family(
    at: LinkGeneration,
    keys: LinkPublicKeys,
    record: Option<ShareRecord>,
    listed: bool,
    last_key_epoch: Option<u64>,
) -> Option<VouchedLink> {
    if keys_named(&record?, &at).ok()?? != keys_digest(&keys, &at).ok()? {
        return None;
    }
    let standing = if listed { LinkStanding::Listed } else { LinkStanding::Unlisted { last_key_epoch } };
    vouched(&at, keys, standing)
}

/* The digest of the keys a record names, if it is that of this link, and the link edits. */
fn keys_named(record: &ShareRecord, at: &LinkGeneration) -> CoreResult<Option<String>> {
    let names = record.role == ShareRole::Editor
        && record.workspace_id == id(&at.workspace_id, "workspace id")?
        && record.grantee == link_grantee(id(&at.link_id, "link id")?)?;
    Ok(names.then(|| record.grantee_key_digest.clone()))
}

// ---------------------------------------------------------------------------
// Which of its signatures count
// ---------------------------------------------------------------------------

/// The item a link is on, as the reader's own copy of the drive has it: its present key epoch, and the epoch of the key
/// of it that a record's item hangs from. The two differ while a key change hasn't reached that item, whose folders are
/// still under the key before. An item's own epoch says nothing of that: a new one in My files starts low.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LinkedItem {
    pub key_epoch: u64,
    pub held_by_epoch: u64,
}

/// Where a record a link signed is kept.
#[derive(Debug, Clone, Copy)]
pub enum LinkRecordPlace {
    /// Under its item's present key; `None` for somebody who was only given something inside the item the link is on.
    Present { linked: Option<LinkedItem> },
    /// An earlier version under a past key: whether the signed list that closed that key has it.
    Past { on_closed_list: bool },
}

/// The keys to judge a record by, for [`record_integrity`](crate::record_integrity) and
/// [`whole_integrity`](crate::whole_integrity), or `None` where a link's signature no longer counts. Every end of a
/// generation comes with new keys for the item the link is on. So it counts on what hangs from a key the generation
/// still went with, and on nothing after. Whoever can't see the item the link is on has the server's word for it.
pub fn link_trust(link: Option<VouchedLink>, place: LinkRecordPlace) -> Option<TrustedWriter> {
    let link = link?;
    let counts = match (place, link.standing) {
        (LinkRecordPlace::Past { on_closed_list }, _) => on_closed_list,
        (LinkRecordPlace::Present { linked }, LinkStanding::Word { key_epoch }) => {
            linked.is_none_or(|item| (item.held_by_epoch..=item.key_epoch).contains(&key_epoch))
        }
        (_, LinkStanding::Listed) => true,
        // Off the list, only where the key change that came with it hasn't been.
        (LinkRecordPlace::Present { linked }, LinkStanding::Unlisted { last_key_epoch }) => linked
            .zip(last_key_epoch)
            .is_some_and(|(item, last)| item.held_by_epoch < item.key_epoch && item.held_by_epoch <= last),
    };
    counts.then(|| TrustedWriter { current: link.keys, retired: vec![], seen: false, only_version2: vec![] })
}

/// What a device that gives an item new keys signs over a record a link wrote, by what both halves of the link's
/// signature say ([`whole_integrity`](crate::whole_integrity), or [`kept_integrity`](crate::kept_integrity)'s origin
/// for one locked again before): `true`, that the link wrote it, with the link kept as the writer and `held` true;
/// `false`, that it was locked again and nothing about who wrote it.
pub fn link_kept_as_writer(verdict: SignedVerdict) -> bool {
    verdict == SignedVerdict::ByLink
}

// ---------------------------------------------------------------------------
// The ticket
// ---------------------------------------------------------------------------

/* `["hushos/drive/link-ticket",1,workspaceId,linkId,generation,challenge]`: the 32 random bytes the server asked with. */
fn ticket_statement(at: &LinkGeneration, challenge: &[u8]) -> CoreResult<Vec<u8>> {
    exactly(challenge, KEY_BYTES, "challenge")?;
    let [workspace, link, generation] = at.parts()?;
    let head = json!("hushos/drive/link-ticket");
    encode_statement(&[head, json!(1), workspace, link, generation, json!(encode(challenge))])
}

/// Ed25519, then ML-DSA-87 under the context every link signs in.
pub fn link_ticket_sign(
    keys: LinkWritingKeys,
    at: LinkGeneration,
    challenge: Vec<u8>,
) -> CoreResult<Vec<u8>> {
    let statement = ticket_statement(&at, &challenge)?;
    let mut signature = sign(&keys.signing_seed, &statement)?;
    signature.extend(ml_dsa_87_sign(&keys.ml_dsa_seed, &statement, LINK_WRITER_SIGNATURE_CONTEXT)?);
    Ok(signature)
}

/// Whether a ticket is this generation's answer to the challenge, by both halves. The server's own check is the web's
/// twin; this one holds the two to each other.
pub fn link_ticket_verify(
    keys: LinkPublicKeys,
    at: LinkGeneration,
    challenge: Vec<u8>,
    signature: Vec<u8>,
) -> CoreResult<bool> {
    if signature.len() != LINK_WRITER_TICKET {
        return Ok(false);
    }
    let statement = ticket_statement(&at, &challenge)?;
    let (first, second) = signature.split_at(ED25519.signature);
    Ok(verify(&keys.signing_public_key, &statement, first)
        && ml_dsa_87_verify(&keys.ml_dsa_public_key, &statement, second, LINK_WRITER_SIGNATURE_CONTEXT))
}

// ---------------------------------------------------------------------------
// What opens the link again: the maker's record, and the family's
// ---------------------------------------------------------------------------

/// What a device needs to show the address, change the link and seal it for new keys.
#[derive(Clone, PartialEq, Eq)]
pub struct LinkWriterRecord {
    pub secret: SecretBytes,
    pub token: SecretBytes,
    /// The password stretched ([`link_password_key`](crate::link_password_key)), or 32 zeros without one.
    pub from_password: SecretBytes,
}

impl fmt::Debug for LinkWriterRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinkWriterRecord").field("secret", &Redacted).finish_non_exhaustive()
    }
}

fn record_seal(key: &[u8], context: &[u8], record: &LinkWriterRecord) -> CoreResult<Vec<u8>> {
    let mut body = Zeroizing::new(Vec::with_capacity(3 * KEY_BYTES));
    for field in [&record.secret, &record.token, &record.from_password] {
        exactly(field, KEY_BYTES, "link record")?;
        body.extend_from_slice(field);
    }
    seal(key, &body, context)
}

fn record_open(key: &[u8], context: &[u8], envelope: &[u8]) -> CoreResult<LinkWriterRecord> {
    if envelope.len() != LINK_WRITER_RECORD {
        return Err(CoreError::Sealed(RECORD_UNREADABLE.into()));
    }
    let body = unsealed(key, envelope, context, RECORD_UNREADABLE)?;
    let field = |at: usize| SecretBytes::from(body[at * KEY_BYTES..(at + 1) * KEY_BYTES].to_vec());
    Ok(LinkWriterRecord { secret: field(0), token: field(1), from_password: field(2) })
}

/// What binds the record in My files to its maker's account, whom nobody else can stand in for, the item and the
/// generation. It names no key epoch: a key change leaves it as it is.
#[derive(Debug, Clone)]
pub struct LinkWriterRecordContext {
    pub at: LinkGeneration,
    pub user_id: String,
    pub node_id: String,
}

fn record_context(ctx: &LinkWriterRecordContext) -> CoreResult<Vec<u8>> {
    ctx.at.statement(&[
        json!(format!("{DOMAIN}/maker")),
        json!(1),
        json!(id(&ctx.user_id, "user id")?),
        json!(id(&ctx.node_id, "node id")?),
    ])
}

pub fn link_writer_record_seal(
    ctx: LinkWriterRecordContext,
    settings_key: Vec<u8>,
    record: LinkWriterRecord,
) -> CoreResult<Vec<u8>> {
    let settings_key = Zeroizing::new(settings_key);
    exactly(&settings_key, KEY_BYTES, "settings key")?;
    record_seal(&derive(&settings_key, "maker", &ctx.at)?, &record_context(&ctx)?, &record)
}

pub fn link_writer_record_open(
    ctx: LinkWriterRecordContext,
    settings_key: Vec<u8>,
    envelope: Vec<u8>,
) -> CoreResult<LinkWriterRecord> {
    let settings_key = Zeroizing::new(settings_key);
    exactly(&settings_key, KEY_BYTES, "settings key")?;
    record_open(&derive(&settings_key, "maker", &ctx.at)?, &record_context(&ctx)?, &envelope)
}

/// What binds the record in a family folder. It is under a key from the folder's own key (the area key), which only
/// members have. Never the item's: whoever the item is shared with holds that, and so does a view link's visitor. It
/// names the version of the folder's key and no account: whoever made the link may be gone.
#[derive(Debug, Clone)]
pub struct FamilyLinkRecordContext {
    pub at: LinkGeneration,
    pub group_id: String,
    pub area_key_version: u64,
    pub node_id: String,
}

fn family_context(ctx: &FamilyLinkRecordContext) -> CoreResult<Vec<u8>> {
    ctx.at.statement(&[
        json!(format!("{DOMAIN}/family")),
        json!(1),
        json!(id(&ctx.group_id, "group id")?),
        json!(integer(ctx.area_key_version, "workspace key version")?),
        json!(id(&ctx.node_id, "node id")?),
    ])
}

pub fn family_link_record_seal(
    ctx: FamilyLinkRecordContext,
    area_key: Vec<u8>,
    record: LinkWriterRecord,
) -> CoreResult<Vec<u8>> {
    let area_key = Zeroizing::new(area_key);
    exactly(&area_key, KEY_BYTES, "workspace key")?;
    record_seal(&derive(&area_key, "family", &ctx.at)?, &family_context(&ctx)?, &record)
}

/// The family's record of a link. That it opens says only that somebody with the folder's key at that version sealed
/// it: any member, or one who has left since. So it is given out only if it is the link that somebody signed for:
/// `record`, the link's own once `verify_share_record` took it, on the folder's signed `list`, names the very keys that
/// this secret, token and password make. Without that, a device could seal the item's new key for a stranger's secret.
/// That is why the version may be an earlier one, which a key change by an older app left it under.
pub fn family_link_record_open(
    ctx: FamilyLinkRecordContext,
    area_key: Vec<u8>,
    envelope: Vec<u8>,
    record: Option<ShareRecord>,
    list: Option<&VerifiedFamilyShares>,
) -> CoreResult<LinkWriterRecord> {
    let area_key = Zeroizing::new(area_key);
    exactly(&area_key, KEY_BYTES, "workspace key")?;
    let refused = || CoreError::Sealed(RECORD_UNREADABLE.into());
    let context = family_context(&ctx)?;
    let named = match (record, list) {
        (Some(record), Some(list)) => listed_keys(&record, list, &ctx)?,
        _ => None,
    }
    .ok_or_else(refused)?;
    let opened = record_open(&derive(&area_key, "family", &ctx.at)?, &context, &envelope)?;
    let link_key = link_key(&opened.secret, &opened.from_password)?;
    let keys = writing_keys(link_key.as_slice(), &opened.token, &ctx.at)?.public_keys;
    if keys_digest(&keys, &ctx.at)? != named {
        return Err(refused());
    }
    Ok(opened)
}

/* The keys the link's record names, if the record is of this item and on this folder's list as that. */
fn listed_keys(
    record: &ShareRecord,
    list: &VerifiedFamilyShares,
    ctx: &FamilyLinkRecordContext,
) -> CoreResult<Option<String>> {
    let Some(named) = keys_named(record, &ctx.at)? else { return Ok(None) };
    let its_digest = digest(&share_record_statement(record)?);
    let list = &list.list;
    let listed = list.group_id == record.group_id
        && list.workspace_id == record.workspace_id
        && list.entries.iter().any(|entry| {
            entry.digest == its_digest && entry.node_id == record.node_id && entry.grantee == record.grantee
        });
    let its_own =
        record.group_id == id(&ctx.group_id, "group id")? && record.node_id == id(&ctx.node_id, "node id")?;
    Ok((listed && its_own).then_some(named))
}

// ---------------------------------------------------------------------------
// The name somebody typed
// ---------------------------------------------------------------------------

/// The version a typed name was saved with.
#[derive(Debug, Clone)]
pub struct WriterNameContext {
    pub at: LinkGeneration,
    pub node_id: String,
    pub version_id: String,
    pub object_id: String,
}

fn name_context(ctx: &WriterNameContext) -> CoreResult<Vec<u8>> {
    ctx.at.statement(&[
        json!(format!("{DOMAIN}/name")),
        json!(1),
        json!(id(&ctx.node_id, "node id")?),
        json!(id(&ctx.version_id, "version id")?),
        json!(id(&ctx.object_id, "object id")?),
    ])
}

/// The name typed by whoever saved a version through a link, "" for none: sealed either way, so the server can't tell.
/// Its key follows from the version's content key, which no key change touches, so whoever can open the version can
/// read it and nothing has to be sealed again. It proves nothing: everyone with the link can type any name, and it is
/// not signed.
pub fn writer_name_seal(ctx: WriterNameContext, content_key: Vec<u8>, typed: String) -> CoreResult<Vec<u8>> {
    let content_key = Zeroizing::new(content_key);
    exactly(&content_key, KEY_BYTES, "content key")?;
    let body = pack_short_text(&sender_name_clean(typed)?.unwrap_or_default());
    seal(&derive(&content_key, "name", &ctx.at)?, &body, &name_context(&ctx)?)
}

/// The name, or `None` for none and for one that breaks the rules: a changed page can seal anything.
pub fn writer_name_open(
    ctx: WriterNameContext,
    content_key: Vec<u8>,
    envelope: Vec<u8>,
) -> CoreResult<Option<String>> {
    let content_key = Zeroizing::new(content_key);
    exactly(&content_key, KEY_BYTES, "content key")?;
    if envelope.len() != LINK_WRITER_NAME {
        return Err(CoreError::Sealed(NAME_UNREADABLE.into()));
    }
    let key = derive(&content_key, "name", &ctx.at)?;
    let body = unsealed(&key, &envelope, &name_context(&ctx)?, NAME_UNREADABLE)?;
    let shown = |name: &&str| shows_something(name) && showable_short_text(name, SENDER_NAME_MAX_CHARACTERS);
    Ok(unpack_short_text(&body).filter(shown).map(Into::into))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::identity_v3::{identity_create_v3, identity_open_v3};
    use crate::groups::family_shares::{FamilyShareEntry, FamilySharesList};
    use crate::primitives::bytes::{decode, random};
    use crate::primitives::signatures::Integrity;

    const WORKSPACE: &str = "0190a8c0-1111-4111-8111-111111111111";
    const LINK: &str = "0190a8c0-2222-4222-8222-222222222222";
    const USER: &str = "0190a8c0-3333-4333-8333-333333333333";
    const NODE: &str = "0190a8c0-4444-4444-8444-444444444444";
    const VERSION: &str = "0190a8c0-5555-4555-8555-555555555555";
    const OBJECT: &str = "0190a8c0-6666-4666-8666-666666666666";
    const OTHER: &str = "0190a8c0-9999-4999-8999-999999999999";

    fn cases() -> Value {
        serde_json::from_str(include_str!("../../fixtures/link-writer-cases.json")).unwrap()
    }
    fn at() -> LinkGeneration {
        LinkGeneration { workspace_id: WORKSPACE.into(), link_id: LINK.into(), generation: 2 }
    }
    /* Every way for a record of this generation to be served as another's. */
    fn elsewhere() -> [LinkGeneration; 4] {
        [
            LinkGeneration { workspace_id: OTHER.into(), ..at() },
            LinkGeneration { link_id: OTHER.into(), ..at() },
            LinkGeneration { generation: 1, ..at() },
            LinkGeneration { generation: 3, ..at() },
        ]
    }
    fn flipped(bytes: &[u8], at: usize) -> Vec<u8> {
        let mut out = bytes.to_vec();
        out[at] ^= 1;
        out
    }
    fn kept_shut<T>(result: CoreResult<T>) -> bool {
        matches!(result, Err(CoreError::Sealed(_)))
    }
    fn keys() -> LinkWritingKeys {
        link_writing_keys(vec![7; 32], vec![6; 32], at()).unwrap()
    }
    fn others() -> LinkWritingKeys {
        link_writing_keys(vec![8; 32], vec![6; 32], at()).unwrap()
    }

    /* A person's keys on version 3, and as a reader trusts them. */
    fn identity(key_version: u64) -> (IdentityKeys, TrustedWriter) {
        let root = random(32);
        let made = identity_create_v3(USER.into(), root.clone(), key_version).unwrap();
        let keys = identity_open_v3(USER.into(), root, made).unwrap();
        let current = WriterKeys {
            writer: RecordWriter::Account { user_id: USER.into(), key_version },
            signing_public_key: decode("k", &keys.signing_public_key, None).unwrap(),
            ml_dsa_public_key: decode("k", keys.ml_dsa_public_key.as_ref().unwrap(), None).unwrap(),
        };
        (keys, TrustedWriter { current, retired: vec![], seen: false, only_version2: vec![] })
    }
    fn word() -> LinkWord {
        LinkWord {
            at: at(),
            node_id: NODE.into(),
            key_epoch: 9,
            granter_user_id: USER.into(),
            granter_key_version: 3,
        }
    }

    #[test]
    fn another_link_generation_space_link_key_or_token_makes_other_keys_in_both_halves() {
        let other_token = link_writing_keys(vec![7; 32], vec![5; 32], at()).unwrap();
        assert!(link_writing_keys(vec![7; 32], vec![6; 31], at()).is_err());
        let made: Vec<LinkPublicKeys> = elsewhere()
            .into_iter()
            .map(|at| link_writing_keys(vec![7; 32], vec![6; 32], at).unwrap().public_keys)
            .chain([others(), keys(), other_token].map(|made| made.public_keys))
            .collect();
        for (index, one) in made.iter().enumerate() {
            for other in &made[..index] {
                assert_ne!(one.signing_public_key, other.signing_public_key);
                assert_ne!(one.ml_dsa_public_key, other.ml_dsa_public_key);
            }
        }
    }

    #[test]
    fn the_word_is_the_statement_the_design_writes_down() {
        let public = keys().public_keys;
        let (first, second) = (encode(&public.signing_public_key), digest(&public.ml_dsa_public_key));
        let named =
            format!(r#"["hushos/drive/link-writer-keys",1,"{WORKSPACE}","{LINK}",2,"{first}","{second}"]"#);
        let expected = format!(
            r#"["hushos/drive/link-writer",1,"{WORKSPACE}","{NODE}",9,"{LINK}",2,"{}","{USER}",3]"#,
            digest(named.as_bytes()),
        );
        let written = link_word_statement(word(), public).unwrap();
        assert_eq!(String::from_utf8(written).unwrap(), expected);
    }

    #[test]
    fn a_word_vouches_for_the_very_keys_item_key_and_generation_it_names() {
        let (public, (maker, trusted)) = (keys().public_keys, identity(3));
        let signature = link_word_sign(word(), public.clone(), maker).unwrap();
        let check = |word, keys| link_vouched_by_maker(word, keys, signature.clone(), Some(trusted.clone()));
        let vouched = check(word(), public.clone()).unwrap();
        assert!(vouched.keys.writer.same(&keys().writer));
        assert_eq!(vouched.keys.signing_public_key, public.signing_public_key);
        assert_eq!(vouched.keys.ml_dsa_public_key, public.ml_dsa_public_key);
        assert_eq!(vouched.standing, LinkStanding::Word { key_epoch: 9 });

        // The server's own keys in place of either half.
        let theirs = others().public_keys;
        for swapped in [
            LinkPublicKeys { signing_public_key: theirs.signing_public_key.clone(), ..public.clone() },
            LinkPublicKeys { ml_dsa_public_key: theirs.ml_dsa_public_key.clone(), ..public.clone() },
            theirs,
        ] {
            assert!(check(word(), swapped).is_none());
        }
        for at in elsewhere() {
            assert!(check(LinkWord { at: at.clone(), ..word() }, public.clone()).is_none(), "{at:?}");
        }
        assert!(check(LinkWord { node_id: OTHER.into(), ..word() }, public.clone()).is_none());
        for key_epoch in [8, 10] {
            assert!(check(LinkWord { key_epoch, ..word() }, public.clone()).is_none());
        }
    }

    #[test]
    fn a_word_is_nobody_s_from_anyone_else_from_replaced_keys_or_by_half_a_signature() {
        let (public, (maker, trusted), (stranger, not_trusted)) =
            (keys().public_keys, identity(3), identity(3));
        let signature = link_word_sign(word(), public.clone(), maker.clone()).unwrap();
        let refused = |word, signature: &[u8], by: Option<TrustedWriter>| {
            assert!(link_vouched_by_maker(word, public.clone(), signature.to_vec(), by).is_none());
        };
        refused(word(), &signature, None);
        refused(word(), &signature, Some(not_trusted));
        let forged = link_word_sign(word(), public.clone(), stranger).unwrap();
        refused(word(), &forged, Some(trusted.clone()));
        // Another account than the one the reader trusts for this drive, though it signed for itself.
        let elsewhere = LinkWord { granter_user_id: OTHER.into(), ..word() };
        let signed = link_word_sign(elsewhere.clone(), public.clone(), maker).unwrap();
        refused(elsewhere, &signed, Some(trusted.clone()));
        // Their keys were replaced: the pair that signed is no longer the present one.
        let next = TrustedWriter { retired: vec![trusted.current.clone()], ..identity(4).1 };
        refused(word(), &signature, Some(next));
        // Each half has to hold by itself.
        refused(word(), &[&signature[..64], &forged[64..]].concat(), Some(trusted.clone()));
        refused(word(), &[&forged[..64], &signature[64..]].concat(), Some(trusted));
    }

    #[test]
    fn a_word_takes_an_identity_on_version_3() {
        let before = IdentityKeys { identity_version: 2, ..identity(3).0 };
        assert!(link_word_sign(word(), keys().public_keys, before).is_err());
    }

    #[test]
    fn a_family_s_record_vouches_for_the_keys_it_names_of_the_link_it_is_of() {
        let public = keys().public_keys;
        let record = ShareRecord {
            group_id: OTHER.into(),
            workspace_id: WORKSPACE.into(),
            node_id: NODE.into(),
            grantee: format!("link:{LINK}"),
            grantee_key_digest: link_keys_digest(public.clone(), at()).unwrap(),
            role: ShareRole::Editor,
            granter_user_id: USER.into(),
            granter_key_version: 3,
            roster_version: 4,
        };
        let check = |at, keys: &LinkPublicKeys, record| {
            link_vouched_by_family(at, keys.clone(), Some(record), true, Some(4))
        };
        let vouched = check(at(), &public, record.clone()).unwrap();
        assert_eq!(vouched.keys.signing_public_key, public.signing_public_key);
        assert_eq!(vouched.standing, LinkStanding::Listed);
        let ended =
            link_vouched_by_family(at(), public.clone(), Some(record.clone()), false, Some(4)).unwrap();
        assert_eq!(ended.standing, LinkStanding::Unlisted { last_key_epoch: Some(4) });
        assert!(link_vouched_by_family(at(), public.clone(), None, true, None).is_none());
        assert!(check(at(), &others().public_keys, record.clone()).is_none());
        for at in elsewhere() {
            assert!(check(at.clone(), &public, record.clone()).is_none(), "{at:?}");
        }
        for refused in [
            ShareRecord { role: ShareRole::Viewer, ..record.clone() },
            ShareRecord { grantee: LINK.into(), ..record.clone() },
            ShareRecord { grantee: format!("link:{OTHER}"), ..record.clone() },
            ShareRecord { workspace_id: OTHER.into(), ..record },
        ] {
            assert!(check(at(), &public, refused).is_none());
        }
    }

    /* One counted on one device and not on another would show a file as somebody's here and nobody's there. */
    #[test]
    fn a_signature_counts_where_the_cases_say_and_nowhere_else() {
        let cases = cases();
        for row in cases["trust"].as_array().unwrap() {
            let standing = match row["standing"]["keyEpoch"].as_u64() {
                Some(key_epoch) => LinkStanding::Word { key_epoch },
                None if row["standing"]["listed"].as_bool().unwrap() => LinkStanding::Listed,
                None => LinkStanding::Unlisted { last_key_epoch: row["standing"]["lastKeyEpoch"].as_u64() },
            };
            let place = match row["place"]["onClosedList"].as_bool() {
                Some(on_closed_list) => LinkRecordPlace::Past { on_closed_list },
                None => LinkRecordPlace::Present {
                    linked: row["place"]["linked"].as_object().map(|item| LinkedItem {
                        key_epoch: item["keyEpoch"].as_u64().unwrap(),
                        held_by_epoch: item["heldByEpoch"].as_u64().unwrap(),
                    }),
                },
            };
            let trust = link_trust(vouched(&at(), keys().public_keys, standing), place);
            assert_eq!(trust.is_some(), row["counts"].as_bool().unwrap(), "{}", row["name"]);
            assert!(trust.is_none_or(|trust| trust.retired.is_empty() && !trust.seen));
            assert!(link_trust(None, place).is_none());
        }
        for (verdict, form) in cases["after"].as_object().unwrap() {
            let verdict = match verdict.as_str() {
                "by-link" => SignedVerdict::ByLink,
                "rekeyed" => SignedVerdict::Rekeyed,
                "newer-app" => SignedVerdict::NewerApp,
                name => SignedVerdict::Of(match name {
                    "verified" => Integrity::Verified,
                    "seen" => Integrity::Seen,
                    "saved-from-link" => Integrity::SavedFromLink,
                    "resealed" => Integrity::Resealed,
                    "retired-key" => Integrity::RetiredKey,
                    "unknown-signer" => Integrity::UnknownSigner,
                    "bad-signature" => Integrity::BadSignature,
                    "unsigned" => Integrity::Unsigned,
                    "unchecked" => Integrity::Unchecked,
                    other => panic!("{other}"),
                }),
            };
            assert_eq!(link_kept_as_writer(verdict), form == "rekeyed", "{verdict:?}");
        }
    }

    #[test]
    fn a_ticket_answers_one_challenge_for_one_generation_by_both_halves() {
        let (challenge, public) = (vec![5; 32], keys().public_keys);
        let ticket = link_ticket_sign(keys(), at(), challenge.clone()).unwrap();
        let check = |at, challenge: &[u8], ticket: &[u8]| {
            link_ticket_verify(public.clone(), at, challenge.to_vec(), ticket.to_vec()).unwrap()
        };
        assert!(check(at(), &challenge, &ticket));
        assert!(!check(at(), &flipped(&challenge, 0), &ticket));
        for at in elsewhere() {
            assert!(!check(at.clone(), &challenge, &ticket), "{at:?}");
        }
        let forged = link_ticket_sign(others(), at(), challenge.clone()).unwrap();
        for bad in [
            [&forged[..64], &ticket[64..]].concat(),
            [&ticket[..64], &forged[64..]].concat(),
            forged,
            ticket[1..].to_vec(),
            vec![],
        ] {
            assert!(!check(at(), &challenge, &bad));
        }
    }

    #[test]
    fn the_record_opens_for_its_maker_and_as_no_other_s() {
        let ctx = || LinkWriterRecordContext { at: at(), user_id: USER.into(), node_id: NODE.into() };
        let field = |fill| SecretBytes::from(vec![fill; 32]);
        let record = LinkWriterRecord { secret: field(1), token: field(2), from_password: field(3) };
        let sealed = link_writer_record_seal(ctx(), vec![9; 32], record.clone()).unwrap();
        let open =
            |ctx, key: u8, envelope: &[u8]| link_writer_record_open(ctx, vec![key; 32], envelope.to_vec());
        assert!(open(ctx(), 9, &sealed).unwrap() == record);
        for at in elsewhere() {
            assert!(kept_shut(open(LinkWriterRecordContext { at, ..ctx() }, 9, &sealed)));
        }
        for moved in [
            LinkWriterRecordContext { user_id: OTHER.into(), ..ctx() },
            LinkWriterRecordContext { node_id: OTHER.into(), ..ctx() },
        ] {
            assert!(kept_shut(open(moved, 9, &sealed)));
        }
        assert!(kept_shut(open(ctx(), 8, &sealed)));
        assert!(kept_shut(open(ctx(), 9, &flipped(&sealed, 30))));
        assert!(kept_shut(open(ctx(), 9, &sealed[1..])));
        let cut = LinkWriterRecord { token: vec![2; 31].into(), ..record };
        assert!(link_writer_record_seal(ctx(), vec![9; 32], cut).is_err());
    }

    /* What a list with this record's entry is, or with what `entry` says in place of its own; none for null. */
    fn list_with(
        record: &ShareRecord,
        entry: Option<&Value>,
        folder: &Value,
    ) -> Option<VerifiedFamilyShares> {
        if entry.is_some_and(Value::is_null) {
            return None;
        }
        let said = |key: &str, own: String| {
            entry.and_then(|entry| entry[key].as_str()).map_or(own, |said| said.to_string())
        };
        let entry = FamilyShareEntry {
            digest: said("digest", digest(&share_record_statement(record).unwrap())),
            added_at: 1,
            node_id: said("nodeId", record.node_id.clone()),
            grantee: said("grantee", record.grantee.clone()),
        };
        let list = FamilySharesList {
            group_id: folder["groupId"].as_str().unwrap_or(&record.group_id).into(),
            workspace_id: folder["workspaceId"].as_str().unwrap_or(&record.workspace_id).into(),
            list_version: 1,
            previous_digest: String::new(),
            writer_user_id: record.granter_user_id.clone(),
            writer_key_version: 1,
            roster_version: record.roster_version,
            entries: vec![entry],
        };
        Some(VerifiedFamilyShares { list, digest: "a list's digest".into(), document_version: None })
    }

    /* One the phones opened and the web didn't, or the other way round, is a link one of them shuts for everybody. */
    #[test]
    fn a_family_s_record_opens_where_the_cases_say_and_nowhere_else() {
        let cases = &cases()["family"];
        for row in cases["records"].as_array().unwrap() {
            let name = &row["name"];
            let part = |which: &str| {
                let mut whole = cases["base"].as_object().unwrap().clone();
                whole.extend(row[which].as_object().cloned().unwrap_or_default());
                Value::Object(whole)
            };
            let text = |of: &Value, key: &str| of[key].as_str().unwrap().to_string();
            let filled = |of: &Value, key: &str| vec![of[key].as_u64().unwrap() as u8; 32];
            let place = |of: &Value| FamilyLinkRecordContext {
                at: LinkGeneration {
                    workspace_id: text(of, "workspaceId"),
                    link_id: text(of, "linkId"),
                    generation: of["generation"].as_u64().unwrap(),
                },
                group_id: text(of, "groupId"),
                area_key_version: of["areaKeyVersion"].as_u64().unwrap(),
                node_id: text(of, "nodeId"),
            };
            let (sealed, opened, signed) = (part("sealed"), part("opened"), part("signed"));
            let contents = LinkWriterRecord {
                secret: filled(&sealed, "secret").into(),
                token: filled(&sealed, "token").into(),
                from_password: filled(&sealed, "fromPassword").into(),
            };
            let envelope = if sealed["as"] == "maker" {
                let FamilyLinkRecordContext { at, group_id, node_id, .. } = place(&sealed);
                let ctx = LinkWriterRecordContext { at, user_id: group_id, node_id };
                link_writer_record_seal(ctx, filled(&sealed, "areaKey"), contents.clone())
            } else {
                family_link_record_seal(place(&sealed), filled(&sealed, "areaKey"), contents.clone())
            }
            .unwrap();

            let link_key = link_key(&filled(&signed, "secret"), &filled(&signed, "fromPassword")).unwrap();
            let own = place(&signed).at;
            let keys = link_writing_keys(link_key.to_vec(), filled(&signed, "token"), own.clone()).unwrap();
            let views = signed["role"] == "viewer";
            let record = ShareRecord {
                group_id: text(&signed, "groupId"),
                workspace_id: own.workspace_id.clone(),
                node_id: text(&signed, "nodeId"),
                grantee: signed["grantee"]
                    .as_str()
                    .map_or_else(|| format!("link:{}", own.link_id), |grantee| grantee.to_string()),
                grantee_key_digest: if views {
                    String::new()
                } else {
                    link_keys_digest(keys.public_keys, own).unwrap()
                },
                role: if views { ShareRole::Viewer } else { ShareRole::Editor },
                granter_user_id: signed["granter"].as_str().unwrap_or(USER).into(),
                granter_key_version: 1,
                roster_version: 4,
            };
            let list = list_with(&record, row.get("entry"), &row["list"]);
            let open = |envelope, record| {
                let key = filled(&opened, "areaKey");
                family_link_record_open(place(&opened), key, envelope, record, list.as_ref())
            };
            let read = open(envelope.clone(), Some(record.clone()));
            if row["opens"].as_bool().unwrap() {
                assert!(read.unwrap() == contents, "{name}");
                assert!(kept_shut(open(flipped(&envelope, 30), Some(record.clone()))));
                assert!(kept_shut(open(envelope[1..].to_vec(), Some(record))));
                assert!(kept_shut(open(envelope.clone(), None)));
                // Nor as the record its maker keeps, under the same key and in the same place.
                let FamilyLinkRecordContext { at, group_id, node_id, .. } = place(&opened);
                let ctx = LinkWriterRecordContext { at, user_id: group_id, node_id };
                assert!(kept_shut(link_writer_record_open(ctx, filled(&opened, "areaKey"), envelope)));
            } else {
                assert!(kept_shut(read), "{name}");
            }
        }
    }

    #[test]
    fn a_name_is_as_long_as_none_and_opens_with_its_version_alone() {
        let ctx = || WriterNameContext {
            at: at(),
            node_id: NODE.into(),
            version_id: VERSION.into(),
            object_id: OBJECT.into(),
        };
        let open = |ctx, key: u8, envelope: &[u8]| writer_name_open(ctx, vec![key; 32], envelope.to_vec());
        let most = "📁".repeat(60);
        for (typed, shown) in
            [(" José ", Some("José".to_string())), ("", None), (most.as_str(), Some(most.clone()))]
        {
            let sealed = writer_name_seal(ctx(), vec![4; 32], typed.into()).unwrap();
            assert_eq!(sealed.len(), 442);
            assert_eq!(open(ctx(), 4, &sealed).unwrap(), shown);
        }
        assert!(writer_name_seal(ctx(), vec![4; 32], "📁".repeat(61)).is_err());
        let sealed = writer_name_seal(ctx(), vec![4; 32], "José".into()).unwrap();
        for at in elsewhere() {
            assert!(kept_shut(open(WriterNameContext { at, ..ctx() }, 4, &sealed)));
        }
        for moved in [
            WriterNameContext { node_id: OTHER.into(), ..ctx() },
            WriterNameContext { version_id: OTHER.into(), ..ctx() },
            WriterNameContext { object_id: OTHER.into(), ..ctx() },
        ] {
            assert!(kept_shut(open(moved, 4, &sealed)));
        }
        assert!(kept_shut(open(ctx(), 5, &sealed)));
        assert!(kept_shut(open(ctx(), 4, &sealed[1..])));

        // A changed page can seal anything: what can't be shown is left out.
        let key = derive(&[4; 32], "name", &at()).unwrap();
        for text in ["Maya\u{202E}", "Maya\nSaved by Sam", "\u{200B}\u{200D}", &"a".repeat(61)] {
            let forged = seal(&key, &pack_short_text(text), &name_context(&ctx()).unwrap()).unwrap();
            assert_eq!(open(ctx(), 4, &forged).unwrap(), None, "{text:?}");
        }
        let mut body = pack_short_text("Maya");
        body[1] = 3;
        let forged = seal(&key, &body, &name_context(&ctx()).unwrap()).unwrap();
        assert_eq!(open(ctx(), 4, &forged).unwrap(), None);
    }
}
