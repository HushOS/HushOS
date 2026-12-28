//! Sharing from family folders (docs/family-sharing-design.md 2-4), the twin
//! of `packages/crypto/src/groups/family-shares.ts`.
//!
//! A share or link made in a family folder carries a record its granter
//! signed (hybrid, under their identity), naming the member list under which
//! the family's sharing policy let them share. Each family folder keeps a
//! sealed workspace document, `family-shares`, listing the digest of every
//! live record, each version signed by its writer. A key change carries a
//! share or link forward only when its record verifies and its digest is on
//! the newest list ([`carry_shares`]): the server alone can add neither. The
//! web makes and accepts the same bytes, pinned by the shared fixtures
//! (`fixtures/web-family-sharing.json`, `core-family-sharing.json`).

use crate::account::identity::IdentityKeys;
use crate::groups::area_ledger::AreaLedger;
use crate::groups::group_trust::AcceptedRosters;
use crate::groups::groups::{parse_roster, MemberStatus, Roster};
use crate::groups::policies::may_share_policy;
use crate::primitives::bytes::{decode, encode};
use crate::primitives::canonical::{
    digest_of, encode_statement, integer, number, parse_statement, require_canonical, text, uuid,
};
use crate::primitives::error::{input, CoreResult};
use crate::primitives::identity_signatures::{
    decode_ml_dsa_public_key, is_kem_public_key, sign_identity, verify_identity,
};
use crate::primitives::signatures::{digest, HybridPublicKey};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

/// The kind of a family folder's workspace document that lists its live shares.
pub const FAMILY_SHARES_DOCUMENT: &str = "family-shares";
const RECORD_DOMAIN: &str = "hushos/group/share";
const LIST_DOMAIN: &str = "hushos/group/family-shares";
/// The most records one folder's list may hold: entries of about 140 bytes, about 760 KB as the
/// document's base64url statement, inside a document's 1 MiB.
pub const MAX_FAMILY_SHARES: usize = 4096;
/// A share or link the family's sharing setting does not allow this person to make.
pub const SHARING_NOT_ALLOWED: &str = "Your family’s managers haven’t turned on sharing for you.";
/// A folder's list of shares that does not verify: not this folder's, not its writer's, or damaged.
pub const FAMILY_SHARES_UNCHECKED: &str = "This folder’s list of shares could not be checked.";
/// A list older than the newest this device has seen of the folder (a replay), or none after one.
pub const OLDER_LIST: &str =
    "The server sent an older list of this folder’s shares than this device has seen.";
/// The very next version after the one this device saw, naming another as its previous (a fork).
pub const UNLINKED_LIST: &str =
    "The server sent a list of this folder’s shares that does not follow the one this device saw.";
/// A list after versions this device never saw, written by someone the family's head marks as left.
pub const GAP_WRITER_LEFT: &str = "This folder’s list of shares was last written by someone no longer in the family, after versions this device never saw.";
/// What a manager's device repairs ([`repair_family_shares`]): a list someone with the folder's key
/// wrote that doesn't follow what this device saw. Never [`OLDER_LIST`], which a server can bring
/// about alone by serving an earlier copy.
pub const REPAIRABLE_LISTS: [&str; 2] = [UNLINKED_LIST, GAP_WRITER_LEFT];
/// A repair asked of someone who doesn't manage the family.
pub const ONLY_MANAGERS_REPAIR: &str = "A manager’s device puts this folder’s list of shares right.";
/// How far a list's version may be above its document's number (the web's `LIST_VERSIONS_AHEAD`).
/// Both go up by one at each write of the list, and the number alone when a key change seals it
/// again, so a list is above only where a server went back to a backup, by the writes since it. A
/// version from further out is one its writer made up, to leave none for a next list. Measured from
/// the number, the room is never used up.
pub const LIST_VERSIONS_AHEAD: u64 = 1 << 32;
/// One id named for two shares or links of an item: a carried id must name one only.
pub const DUPLICATE_GRANT: &str = "The server named one share or link twice on this item.";
const NOT_YOUR_KEYS: &str = "These are not your keys on the family’s member list.";
const ONLY_MEMBERS: &str = "Only family members keep this list.";
const UPGRADE_KEYS: &str = "Your keys need upgrading first. Unlock again and retry.";
const BAD_RECORD: &str = "Invalid share record.";
const BAD_LIST: &str = "Invalid family share list.";
const BAD_MARK: &str = "Invalid family share mark.";
/* The most roster versions a device's mark remembers: the newest 64. */
const MARK_ENTRIES: usize = 64;
/*
 * The most record digests a mark keeps across its rows (one full list): past
 * it, the oldest rows' sets are dropped first (the row stays, for freshness),
 * and a row without its set judges nothing, as no mark.
 */
const MARK_RECORDS: usize = MAX_FAMILY_SHARES;

/// The role a share gives its grantee; a link's is always `Viewer`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum ShareRole {
    Viewer,
    Editor,
}

impl ShareRole {
    fn as_str(self) -> &'static str {
        match self {
            ShareRole::Viewer => "viewer",
            ShareRole::Editor => "editor",
        }
    }
}

/// `["hushos/group/share",1,groupId,workspaceId,nodeId,grantee,granteeKeyDigest,role,granterUserId,granterKeyVersion,rosterVersion]`:
/// `grantee` is the grantee's user id, or `link:<linkId>` for a link. A user's
/// `grantee_key_digest` is [`grantee_keys_digest`] of the keys the share is
/// sealed to; that of a link with role `Editor` is
/// [`link_keys_digest`](crate::link_keys_digest) of the keys it writes with;
/// and a link with role `Viewer` has none, "".
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ShareRecord {
    pub group_id: String,
    pub workspace_id: String,
    pub node_id: String,
    pub grantee: String,
    pub grantee_key_digest: String,
    pub role: ShareRole,
    pub granter_user_id: String,
    pub granter_key_version: u64,
    pub roster_version: u64,
}

/// A record as the server stores and serves it beside its share or link,
/// base64url: its statement, the granter's hybrid signature, and the
/// granter's ML-DSA key when they signed (its digest must be their entry's
/// on the named roster). JSON `{statement, signature, granterMlDsaPublicKey}`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SignedShareRecord {
    pub statement: String,
    pub signature: String,
    pub granter_ml_dsa_public_key: String,
}

/// Whom a family folder's share or link is made for ([`AreaLedger::family_share_record`]).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum ShareGrantee {
    /// A person, with the X25519 (32 bytes) and ML-KEM-768 (1184 bytes) keys
    /// the share is sealed to, both checked against their pin by the caller.
    User { user_id: String, encryption_public_key: Vec<u8>, kem_public_key: Vec<u8> },
    /// A link, by its id.
    Link { link_id: String },
}

/// The grantee a link's record names: `link:<linkId>`.
///
/// ```
/// use hushos_core::link_grantee;
/// assert_eq!(link_grantee("c1c1c1c1-0000-4000-8000-000000000001".into())?, "link:c1c1c1c1-0000-4000-8000-000000000001");
/// assert!(link_grantee("C1C1C1C1-0000-4000-8000-000000000001".into()).is_err());
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn link_grantee(link_id: String) -> CoreResult<String> {
    Ok(format!("link:{}", uuid(&link_id, "link id")?))
}

/* Whether a grantee names a link: `link:` and a lowercase UUID. */
fn is_link(grantee: &str) -> bool {
    grantee.strip_prefix("link:").is_some_and(|id| uuid(id, "link id").is_ok())
}

pub(crate) fn share_record_statement(record: &ShareRecord) -> CoreResult<Vec<u8>> {
    let link = is_link(&record.grantee);
    if !link {
        uuid(&record.grantee, "grantee")?;
    }
    // A view link has no keys of its own to name; one that edits signs with some, and names them.
    let keyless = link && record.role == ShareRole::Viewer;
    if keyless && !record.grantee_key_digest.is_empty() {
        return Err(input(BAD_RECORD));
    }
    encode_statement(&[
        json!(RECORD_DOMAIN),
        json!(1),
        json!(uuid(&record.group_id, "group id")?),
        json!(uuid(&record.workspace_id, "workspace id")?),
        json!(uuid(&record.node_id, "node id")?),
        json!(record.grantee),
        json!(if keyless { "" } else { digest_of(&record.grantee_key_digest, "grantee key digest")? }),
        json!(record.role.as_str()),
        json!(uuid(&record.granter_user_id, "user id")?),
        json!(integer(record.granter_key_version, "key version")?),
        json!(integer(record.roster_version, "roster version")?),
    ])
}

pub(crate) fn parse_share_record(statement: &[u8]) -> CoreResult<ShareRecord> {
    let parts = parse_statement(statement, "share record")?;
    if parts.len() != 11 || parts[0] != json!(RECORD_DOMAIN) || parts[1] != json!(1) {
        return Err(input(BAD_RECORD));
    }
    let role = match text(&parts[7], "share role")? {
        "viewer" => ShareRole::Viewer,
        "editor" => ShareRole::Editor,
        _ => return Err(input("Invalid share role.")),
    };
    let record = ShareRecord {
        group_id: text(&parts[2], "group id")?.into(),
        workspace_id: text(&parts[3], "workspace id")?.into(),
        node_id: text(&parts[4], "node id")?.into(),
        grantee: text(&parts[5], "grantee")?.into(),
        grantee_key_digest: text(&parts[6], "grantee key digest")?.into(),
        role,
        granter_user_id: text(&parts[8], "user id")?.into(),
        granter_key_version: number(&parts[9], "key version")?,
        roster_version: number(&parts[10], "roster version")?,
    };
    require_canonical(statement, &share_record_statement(&record)?, "share record")?;
    Ok(record)
}

/// What a share record's statement says (base64url, as served), refused
/// unless it is the canonical encoding of one: for showing who shared an
/// item, never for trusting it ([`AreaLedger::family_shares_check`] and the
/// walk verify).
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn share_record_parse(statement: String) -> CoreResult<ShareRecord> {
    parse_share_record(&decode("statement", &statement, None)?)
}

/// SHA-256(X25519 key (32) || ML-KEM key), base64url: the keys a share is
/// sealed to, of either identity version, as its record names them.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn grantee_keys_digest(encryption_public_key: Vec<u8>, kem_public_key: Vec<u8>) -> CoreResult<String> {
    if encryption_public_key.len() != 32 || !is_kem_public_key(&kem_public_key) {
        return Err(input("Invalid grantee keys."));
    }
    Ok(digest(&[encryption_public_key, kem_public_key].concat()))
}

/// A record's entry on a folder's list: its digest, and the item and
/// recipient its statement names (refused unless canonical). Not exported to
/// the apps.
#[doc(hidden)]
pub fn family_list_entry(record: &SignedShareRecord) -> CoreResult<FamilyListEntry> {
    let statement = decode("statement", &record.statement, None)?;
    let parsed = parse_share_record(&statement)?;
    Ok(FamilyListEntry { digest: digest(&statement), node_id: parsed.node_id, grantee: parsed.grantee })
}

/// SHA-256 of a record's statement, base64url: what a folder's list holds.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn share_record_digest(record: SignedShareRecord) -> CoreResult<String> {
    Ok(digest(&decode("statement", &record.statement, None)?))
}

/* Whether `signature` (base64url) is `user_id`'s hybrid signature over `statement` under their entry on `roster`. */
fn signed_under(roster: &Roster, user_id: &str, statement: &[u8], signature: &str, ml_dsa: &str) -> bool {
    let Some(entry) = roster.entry(user_id) else { return false };
    let (Ok(ml_dsa), Ok(signature), Ok(signing)) = (
        decode_ml_dsa_public_key(ml_dsa),
        decode("signature", signature, None),
        decode("signingPublicKey", &entry.signing_public_key, Some(32)),
    ) else {
        return false;
    };
    digest(&ml_dsa) == entry.ml_dsa_public_key_digest
        && verify_identity(
            &HybridPublicKey { signing_public_key: signing, ml_dsa_public_key: ml_dsa },
            statement,
            &signature,
        )
}

/* The open identity's hybrid signature over `statement`, with its ML-DSA key, both base64url. */
fn sign_with(signer: &IdentityKeys, statement: &[u8]) -> CoreResult<(String, String)> {
    let ml_dsa = signer.ml_dsa_public_key.clone().ok_or_else(|| input(UPGRADE_KEYS))?;
    if signer.ml_dsa_seed.is_empty() {
        return Err(input(UPGRADE_KEYS));
    }
    Ok((encode(&sign_identity(signer, statement)?), ml_dsa))
}

/// A record signed by its granter (the web's `signShareRecord`), checked
/// first as every reader will check it at the chain's head: the granter
/// active there, allowed by the family's sharing policy
/// ([`SHARING_NOT_ALLOWED`]), signing with the keys and key version their
/// entry names. So a member never signs a record the family would not carry.
/// Not exported to the apps ([`AreaLedger::family_share_record`] signs for them).
#[doc(hidden)]
pub fn sign_share_record(
    chain: &AcceptedRosters,
    workspace_id: &str,
    node_id: &str,
    grantee: &ShareGrantee,
    role: ShareRole,
    granter_user_id: &str,
    signer: &IdentityKeys,
) -> CoreResult<SignedShareRecord> {
    let (grantee, grantee_key_digest, role) = match grantee {
        ShareGrantee::User { user_id, encryption_public_key, kem_public_key } => (
            user_id.clone(),
            grantee_keys_digest(encryption_public_key.clone(), kem_public_key.clone())?,
            role,
        ),
        ShareGrantee::Link { link_id } => (link_grantee(link_id.clone())?, String::new(), ShareRole::Viewer),
    };
    let named = NamedGrantee { grantee, grantee_key_digest, role };
    sign_record(chain, workspace_id, node_id, named, granter_user_id, signer)
}

/// The same for a link that lets people edit, whose record names the keys it writes with
/// ([`link_keys_digest`](crate::link_keys_digest)). No app makes one yet.
#[doc(hidden)]
pub fn sign_edit_link_record(
    chain: &AcceptedRosters,
    workspace_id: &str,
    node_id: &str,
    link_id: &str,
    link_keys: &str,
    granter_user_id: &str,
    signer: &IdentityKeys,
) -> CoreResult<SignedShareRecord> {
    let named = NamedGrantee {
        grantee: link_grantee(link_id.into())?,
        grantee_key_digest: link_keys.into(),
        role: ShareRole::Editor,
    };
    sign_record(chain, workspace_id, node_id, named, granter_user_id, signer)
}

struct NamedGrantee {
    grantee: String,
    grantee_key_digest: String,
    role: ShareRole,
}

fn sign_record(
    chain: &AcceptedRosters,
    workspace_id: &str,
    node_id: &str,
    named: NamedGrantee,
    granter_user_id: &str,
    signer: &IdentityKeys,
) -> CoreResult<SignedShareRecord> {
    let entry = chain.roster.entry(granter_user_id);
    if !may_share_policy(&chain.roster, entry, true) {
        return Err(input(SHARING_NOT_ALLOWED));
    }
    let record = ShareRecord {
        group_id: chain.group_id.clone(),
        workspace_id: workspace_id.to_string(),
        node_id: node_id.to_string(),
        grantee: named.grantee,
        grantee_key_digest: named.grantee_key_digest,
        role: named.role,
        granter_user_id: granter_user_id.to_string(),
        granter_key_version: entry.map_or(0, |entry| entry.key_version),
        roster_version: chain.roster.roster_version,
    };
    let statement = share_record_statement(&record)?;
    let (signature, ml_dsa) = sign_with(signer, &statement)?;
    // Under the very keys the entry names, or nothing is sent.
    if !signed_under(&chain.roster, granter_user_id, &statement, &signature, &ml_dsa) {
        return Err(input(NOT_YOUR_KEYS));
    }
    Ok(SignedShareRecord { statement: encode(&statement), signature, granter_ml_dsa_public_key: ml_dsa })
}

/// The rosters a check needs, by version, from statements the server served
/// (base64url): each kept only if its digest is the chain's at its version,
/// so the server can serve no member list the family did not sign. The
/// chain's head is always there. Not exported to the apps.
#[doc(hidden)]
pub fn rosters_on_chain(chain: &AcceptedRosters, served: &[String]) -> BTreeMap<u64, Roster> {
    let mut out = BTreeMap::new();
    for bytes in served {
        let Ok(statement) = decode("roster", bytes, None) else { continue };
        let Ok(roster) = parse_roster(&statement) else { continue };
        let at = usize::try_from(roster.roster_version).ok().and_then(|v| v.checked_sub(1));
        if roster.group_id == chain.group_id
            && at
                .and_then(|at| chain.roster_digests.get(at))
                .is_some_and(|known| *known == digest(&statement))
        {
            out.insert(roster.roster_version, roster);
        }
    }
    // The head is always the chain's own.
    out.insert(chain.roster.roster_version, chain.roster.clone());
    out
}

/// Why a record does not vouch for a share or link (the web's `RecordVerdict` reasons).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareRecordRefusal {
    Invalid,
    OtherItem,
    NoRoster,
    NotAllowed,
    Keys,
}

impl ShareRecordRefusal {
    /// The web's word for it.
    pub fn name(self) -> &'static str {
        match self {
            ShareRecordRefusal::Invalid => "invalid",
            ShareRecordRefusal::OtherItem => "other-item",
            ShareRecordRefusal::NoRoster => "no-roster",
            ShareRecordRefusal::NotAllowed => "not-allowed",
            ShareRecordRefusal::Keys => "keys",
        }
    }
}

/// A share's grantee keys as this device trusts them: X25519 (32 bytes) and ML-KEM-768 (1184 bytes).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct GranteeKeys {
    pub encryption_public_key: Vec<u8>,
    pub kem_public_key: Vec<u8>,
}

/// What a record must say to vouch for the share or link it is served beside.
#[derive(Debug, Clone)]
pub struct ShareExpect<'a> {
    pub workspace_id: &'a str,
    pub node_id: &'a str,
    pub grantee: &'a str,
    pub grantee_keys: Option<&'a GranteeKeys>,
    /// The digest of the keys a link that edits writes with ([`link_keys_digest`](crate::link_keys_digest)); none for a
    /// view link and for a person.
    pub link_keys: Option<&'a str>,
}

/// Whether a served record vouches for a share or link (design 2; the web's
/// `verifyShareRecord`): its statement canonical and naming this family, item
/// and grantee; the roster it names on the chain (`rosters`, from
/// [`rosters_on_chain`]); the granter active and allowed to share on it, at
/// the key version their entry names; the signature theirs under that entry;
/// and, for a user, the keys the share is sealed to the ones it names. A
/// link's record has to be of the kind the link is served as. The
/// record and its digest, or why not. Not exported to the apps.
#[doc(hidden)]
pub fn verify_share_record(
    chain: &AcceptedRosters,
    rosters: &BTreeMap<u64, Roster>,
    signed: &SignedShareRecord,
    expect: &ShareExpect,
) -> Result<(ShareRecord, String), ShareRecordRefusal> {
    let Some((statement, record)) = decode("statement", &signed.statement, None)
        .ok()
        .and_then(|statement| parse_share_record(&statement).ok().map(|record| (statement, record)))
    else {
        return Err(ShareRecordRefusal::Invalid);
    };
    if record.group_id != chain.group_id
        || record.workspace_id != expect.workspace_id
        || record.node_id != expect.node_id
        || record.grantee != expect.grantee
    {
        return Err(ShareRecordRefusal::OtherItem);
    }
    let Some(roster) = rosters.get(&record.roster_version) else { return Err(ShareRecordRefusal::NoRoster) };
    let entry = roster.entry(&record.granter_user_id);
    if !may_share_policy(roster, entry, true)
        || entry.map(|entry| entry.key_version) != Some(record.granter_key_version)
    {
        return Err(ShareRecordRefusal::NotAllowed);
    }
    if !signed_under(
        roster,
        &record.granter_user_id,
        &statement,
        &signed.signature,
        &signed.granter_ml_dsa_public_key,
    ) {
        return Err(ShareRecordRefusal::Invalid);
    }
    if !record.grantee.starts_with("link:") {
        let Some(keys) = expect.grantee_keys else { return Err(ShareRecordRefusal::Keys) };
        match grantee_keys_digest(keys.encryption_public_key.clone(), keys.kem_public_key.clone()) {
            Ok(named) if named == record.grantee_key_digest => {}
            _ => return Err(ShareRecordRefusal::Keys),
        }
    } else if record.grantee_key_digest != expect.link_keys.unwrap_or_default() {
        return Err(ShareRecordRefusal::Keys);
    }
    let digest = digest(&statement);
    Ok((record, digest))
}

/// The recipient's check of a family share (the web's `checkRecordAsGrantee`):
/// someone outside the family holds no member list, so the record is checked
/// against the sharer's identity as the recipient already trusts it (`sharer`,
/// the Ed25519 and ML-DSA keys of their pin, or of one pinned on first sight),
/// never the ML-DSA key the record carries. True only when its statement is
/// canonical and names this item (`workspace_id`, `node_id`), this recipient
/// (`grantee_user_id`) and one of their identities' keys (`grantee_keys`), as
/// made by `sharer_user_id`, and their hybrid signature over it holds. What it
/// vouches for is who shared the item with them and to which keys, whoever
/// sealed the share last (a key change seals it again under a manager's
/// keys). Anything malformed is false, never an error.
///
/// ```
/// use hushos_core::*;
/// let record = SignedShareRecord { statement: "AA".into(), signature: "AA".into(), granter_ml_dsa_public_key: "AA".into() };
/// let sharer = HybridPublicKey { signing_public_key: vec![0; 32], ml_dsa_public_key: vec![0; 1952] };
/// let id = "00000002-abcd-4abc-8abc-abcdefabcdef".to_string();
/// assert!(!share_record_check_as_grantee(record, id.clone(), sharer, id.clone(), id.clone(), id, vec![]));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn share_record_check_as_grantee(
    record: SignedShareRecord,
    sharer_user_id: String,
    sharer: HybridPublicKey,
    workspace_id: String,
    node_id: String,
    grantee_user_id: String,
    grantee_keys: Vec<GranteeKeys>,
) -> bool {
    let Ok(statement) = decode("statement", &record.statement, None) else { return false };
    let Ok(parsed) = parse_share_record(&statement) else { return false };
    let Ok(signature) = decode("signature", &record.signature, None) else {
        return false;
    };
    if parsed.workspace_id != workspace_id
        || parsed.node_id != node_id
        || parsed.grantee != grantee_user_id
        || parsed.granter_user_id != sharer_user_id
    {
        return false;
    }
    // Keys of another shape name nothing.
    let named = grantee_keys.into_iter().any(|keys| {
        grantee_keys_digest(keys.encryption_public_key, keys.kem_public_key)
            .is_ok_and(|digest| digest == parsed.grantee_key_digest)
    });
    named && verify_identity(&sharer, &statement, &signature)
}

/* The list (design 3) ------------------------------------------------------ */

/// `["hushos/group/family-shares",1,groupId,workspaceId,listVersion,previousDigest,writerUserId,writerKeyVersion,rosterVersion,entries]`
/// with `entries = [[recordDigest,addedAt,nodeId,grantee],...]`, sorted by
/// digest, each digest once: each live record, the list version that added
/// it, and the item and recipient (a user id, or `link:<linkId>`) it is for. A
/// key change carries a record only where its own item and recipient are the
/// entry's, so a share is taken off the list by its item and recipient alone.
/// `previous_digest` is the digest of the version before's statement, empty at
/// version 1 and only then.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FamilySharesList {
    pub group_id: String,
    pub workspace_id: String,
    pub list_version: u64,
    pub previous_digest: String,
    pub writer_user_id: String,
    pub writer_key_version: u64,
    pub roster_version: u64,
    pub entries: Vec<FamilyShareEntry>,
}

/// One live share or link on a folder's list, as signed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FamilyShareEntry {
    pub digest: String,
    pub added_at: u64,
    pub node_id: String,
    /// A user id, or `link:<linkId>`.
    pub grantee: String,
}

/// One live share or link as the apps read and write a folder's list
/// ([`AreaLedger::family_shares_check`], [`AreaLedger::family_shares_sign`]):
/// its record's digest, and the item and recipient (a user id, or
/// `link:<linkId>`) it is for.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FamilyListEntry {
    pub digest: String,
    pub node_id: String,
    pub grantee: String,
}

/* A recipient as the list names one: a user id, or `link:<linkId>`. */
fn grantee_of(grantee: &str) -> CoreResult<&str> {
    if is_link(grantee) {
        Ok(grantee)
    } else {
        uuid(grantee, "grantee")
    }
}

/// A verified list, with its statement's digest (the next version's previous digest) and the
/// number of the document it was opened as: what the envelope is sealed to, so nobody without the
/// folder's key gives a list another, and the server adds one at every write of it. None only where
/// no document was opened (the key-change rules on their own).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedFamilyShares {
    pub list: FamilySharesList,
    pub digest: String,
    pub document_version: Option<u64>,
}

pub(crate) fn family_shares_statement(list: &FamilySharesList) -> CoreResult<Vec<u8>> {
    let version = integer(list.list_version, "list version")?;
    if (version == 1) != list.previous_digest.is_empty() || list.entries.len() > MAX_FAMILY_SHARES {
        return Err(input(BAD_LIST));
    }
    let mut entries = Vec::with_capacity(list.entries.len());
    for entry in &list.entries {
        if integer(entry.added_at, "list version")? > version {
            return Err(input(BAD_LIST));
        }
        entries.push(json!([
            digest_of(&entry.digest, "record digest")?,
            entry.added_at,
            uuid(&entry.node_id, "node id")?,
            grantee_of(&entry.grantee)?,
        ]));
    }
    if !list.entries.windows(2).all(|pair| pair[0].digest.as_bytes() < pair[1].digest.as_bytes()) {
        return Err(input(BAD_LIST));
    }
    encode_statement(&[
        json!(LIST_DOMAIN),
        json!(1),
        json!(uuid(&list.group_id, "group id")?),
        json!(uuid(&list.workspace_id, "workspace id")?),
        json!(version),
        json!(if version == 1 { "" } else { digest_of(&list.previous_digest, "list digest")? }),
        json!(uuid(&list.writer_user_id, "user id")?),
        json!(integer(list.writer_key_version, "key version")?),
        json!(integer(list.roster_version, "roster version")?),
        Value::Array(entries),
    ])
}

pub(crate) fn parse_family_shares(statement: &[u8]) -> CoreResult<FamilySharesList> {
    let parts = parse_statement(statement, "family share list")?;
    if parts.len() != 10 || parts[0] != json!(LIST_DOMAIN) || parts[1] != json!(1) {
        return Err(input(BAD_LIST));
    }
    let entries = parts[9]
        .as_array()
        .ok_or_else(|| input(BAD_LIST))?
        .iter()
        .map(|row| match row.as_array().map(Vec::as_slice) {
            Some([record, at, node, grantee]) => Ok(FamilyShareEntry {
                digest: text(record, "record digest")?.to_string(),
                added_at: number(at, "list version")?,
                node_id: text(node, "node id")?.to_string(),
                grantee: text(grantee, "grantee")?.to_string(),
            }),
            _ => Err(input(BAD_LIST)),
        })
        .collect::<CoreResult<Vec<_>>>()?;
    let list = FamilySharesList {
        group_id: text(&parts[2], "group id")?.into(),
        workspace_id: text(&parts[3], "workspace id")?.into(),
        list_version: number(&parts[4], "list version")?,
        previous_digest: text(&parts[5], "list digest")?.into(),
        writer_user_id: text(&parts[6], "user id")?.into(),
        writer_key_version: number(&parts[7], "key version")?,
        roster_version: number(&parts[8], "roster version")?,
        entries,
    };
    require_canonical(statement, &family_shares_statement(&list)?, "family share list")?;
    Ok(list)
}

/// The list a sealed document holds, verified (the web's
/// `verifyFamilyShares`): `{format:1, statement, signature, mlDsaPublicKey}`,
/// canonical, for this family and folder, written by a member active on the
/// roster it names (on the chain), at their entry's key version, and signed by
/// them under that entry. Anything else is [`FAMILY_SHARES_UNCHECKED`]. Not
/// exported to the apps.
#[doc(hidden)]
pub fn verify_family_shares(
    chain: &AcceptedRosters,
    rosters: &BTreeMap<u64, Roster>,
    workspace_id: &str,
    document: &Value,
    document_version: Option<u64>,
) -> CoreResult<VerifiedFamilyShares> {
    let bad = || input(FAMILY_SHARES_UNCHECKED);
    let field = |key: &str| document.get(key).and_then(Value::as_str);
    // `1`, `1.0` and `1e0` alike, as JavaScript's `=== 1` reads them.
    let (Some(1.0), Some(statement), Some(signature), Some(ml_dsa)) = (
        document.get("format").and_then(Value::as_f64),
        field("statement"),
        field("signature"),
        field("mlDsaPublicKey"),
    ) else {
        return Err(bad());
    };
    let statement = decode("statement", statement, None).map_err(|_| bad())?;
    let list = parse_family_shares(&statement).map_err(|_| bad())?;
    if list.group_id != chain.group_id || list.workspace_id != workspace_id {
        return Err(bad());
    }
    let roster = rosters.get(&list.roster_version).ok_or_else(bad)?;
    let entry = roster.entry(&list.writer_user_id).ok_or_else(bad)?;
    if entry.status != MemberStatus::Active
        || entry.key_version != list.writer_key_version
        || !signed_under(roster, &list.writer_user_id, &statement, signature, ml_dsa)
    {
        return Err(bad());
    }
    if let Some(number) = document_version {
        integer(number, "document version")?;
    }
    Ok(VerifiedFamilyShares { list, digest: digest(&statement), document_version })
}

/// The list's next version by `writer_user_id`, signed (the web's
/// `writeFamilyShares`): `entries` as the caller wants them
/// ([`family_shares_merge`] on a conflict), each digest once (the same one for
/// two items or recipients is refused), each new digest added at this version
/// and each kept one at the version that added it, following `current` (none
/// for the first). Signed only by a member active at the chain's head, under
/// the keys their entry names. The document as JSON text, and what it verifies
/// as. Not exported to the apps.
#[doc(hidden)]
pub fn write_family_shares(
    chain: &AcceptedRosters,
    workspace_id: &str,
    current: Option<&VerifiedFamilyShares>,
    entries: &[FamilyListEntry],
    writer_user_id: &str,
    signer: &IdentityKeys,
) -> CoreResult<(String, VerifiedFamilyShares)> {
    let entry = chain
        .roster
        .entry(writer_user_id)
        .filter(|entry| entry.status == MemberStatus::Active)
        .ok_or_else(|| input(ONLY_MEMBERS))?;
    let version = current.map_or(0, |current| current.list.list_version) + 1;
    let before: BTreeMap<&str, u64> = current
        .map(|current| current.list.entries.iter().map(|at| (at.digest.as_str(), at.added_at)).collect())
        .unwrap_or_default();
    // Sorted by digest and each once, as the web's uniqueEntries (ASCII, so by bytes).
    let mut unique: BTreeMap<&str, &FamilyListEntry> = BTreeMap::new();
    for at in entries {
        if let Some(seen) = unique.insert(at.digest.as_str(), at) {
            if seen.node_id != at.node_id || seen.grantee != at.grantee {
                return Err(input(BAD_LIST));
            }
        }
    }
    let list = FamilySharesList {
        group_id: chain.group_id.clone(),
        workspace_id: uuid(workspace_id, "workspace id")?.to_string(),
        list_version: version,
        previous_digest: current.map(|current| current.digest.clone()).unwrap_or_default(),
        writer_user_id: writer_user_id.to_string(),
        writer_key_version: entry.key_version,
        roster_version: chain.roster.roster_version,
        entries: unique
            .into_values()
            .map(|at| FamilyShareEntry {
                digest: at.digest.clone(),
                added_at: before.get(at.digest.as_str()).copied().unwrap_or(version),
                node_id: at.node_id.clone(),
                grantee: at.grantee.clone(),
            })
            .collect(),
    };
    let statement = family_shares_statement(&list)?;
    let (signature, ml_dsa) = sign_with(signer, &statement)?;
    if !signed_under(&chain.roster, writer_user_id, &statement, &signature, &ml_dsa) {
        return Err(input(NOT_YOUR_KEYS));
    }
    let document = json!({ "format": 1, "statement": encode(&statement), "signature": signature, "mlDsaPublicKey": ml_dsa });
    // Stored over the document `current` was opened as, or as the folder's first.
    let document_version = match current {
        None => Some(1),
        Some(current) => current.document_version.map(|number| number + 1),
    };
    Ok((document.to_string(), VerifiedFamilyShares { list, digest: digest(&statement), document_version }))
}

/// Three ways, as the tag list merges (design 3), on entries by digest: what
/// the other writer holds (`theirs`), with what this one added since `base`
/// and without what it removed. Sorted by digest.
///
/// ```
/// use hushos_core::{family_shares_merge, FamilyListEntry};
/// let at = |d: &str| FamilyListEntry { digest: d.into(), node_id: "n".into(), grantee: "g".into() };
/// let s = |list: &[&str]| list.iter().map(|d| at(d)).collect::<Vec<_>>();
/// // This device added c and removed a; the other writer added d.
/// assert_eq!(family_shares_merge(s(&["a", "b"]), s(&["b", "c"]), s(&["a", "b", "d"])), s(&["b", "c", "d"]));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn family_shares_merge(
    base: Vec<FamilyListEntry>,
    mine: Vec<FamilyListEntry>,
    theirs: Vec<FamilyListEntry>,
) -> Vec<FamilyListEntry> {
    let was: HashSet<&str> = base.iter().map(|at| at.digest.as_str()).collect();
    let now: HashSet<&str> = mine.iter().map(|at| at.digest.as_str()).collect();
    let mut out: BTreeMap<String, FamilyListEntry> =
        theirs.into_iter().map(|at| (at.digest.clone(), at)).collect();
    for at in &mine {
        if !was.contains(at.digest.as_str()) {
            out.insert(at.digest.clone(), at.clone());
        }
    }
    for at in &base {
        if !now.contains(at.digest.as_str()) {
            out.remove(&at.digest);
        }
    }
    out.into_values().collect()
}

/// A folder's list as a key change reads it (the web's `FamilyListRead`):
/// none when the folder has none, verified, or unreadable when what the
/// server holds does not parse or verify (damaged, sealed under another key,
/// or naming a member list that was not served). A key change does not stall
/// on that, nor trust it: it carries none of the folder's shares and links
/// ([`CarryReason::ListUnreadable`]) and writes the list again, empty
/// ([`replace_family_shares`]). Only the server can damage it, and it could
/// delete those shares anyway.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FamilyListRead {
    None,
    Verified(VerifiedFamilyShares),
    Unreadable,
}

/// The web's `readFamilyShares`: `document` as the app opened it (JSON
/// text), none when the folder has no list. Not exported to the apps.
#[doc(hidden)]
pub fn read_family_shares(
    chain: &AcceptedRosters,
    rosters: &BTreeMap<u64, Roster>,
    workspace_id: &str,
    document: Option<&str>,
    document_version: Option<u64>,
) -> FamilyListRead {
    let Some(text) = document else { return FamilyListRead::None };
    let Ok(value) = serde_json::from_str::<Value>(text) else { return FamilyListRead::Unreadable };
    match verify_family_shares(chain, rosters, workspace_id, &value, document_version) {
        Ok(verified) => FamilyListRead::Verified(verified),
        Err(_) => FamilyListRead::Unreadable,
    }
}

/* Every item ended for `reason`, after the same refusal of one id twice as carry_shares makes. */
fn end_all(items: &[CarryItem], reason: CarryReason) -> CoreResult<CarryReport> {
    let ids: HashSet<&str> = items.iter().map(|item| item.id.as_str()).collect();
    if ids.len() != items.len() {
        return Err(input(DUPLICATE_GRANT));
    }
    Ok(CarryReport {
        carried: vec![],
        ended: items.iter().map(|item| EndedShare { id: item.id.clone(), reason }).collect(),
        from_removed: 0,
    })
}

/// [`carry_shares`] over a list as [`read_family_shares`] read it: one that
/// did not read ends every item ([`CarryReason::ListUnreadable`]). Not
/// exported to the apps.
#[doc(hidden)]
pub fn carry_read(
    chain: &AcceptedRosters,
    rosters: &BTreeMap<u64, Roster>,
    workspace_id: &str,
    list: &FamilyListRead,
    mark: Option<&FamilySharesMark>,
    items: &[CarryItem],
) -> CoreResult<CarryReport> {
    match list {
        FamilyListRead::Unreadable => end_all(items, CarryReason::ListUnreadable),
        FamilyListRead::None => carry_shares(chain, rosters, workspace_id, None, mark, items),
        FamilyListRead::Verified(verified) => {
            carry_shares(chain, rosters, workspace_id, Some(verified), mark, items)
        }
    }
}

/// A fresh, empty list in place of one that did not read (the web's
/// `replaceFamilyShares`), signed by `writer_user_id` (active at the chain's
/// head). Its version is one more than the larger of the served document's
/// version (`served`, which moves with every write of the list, so it is
/// never below the list's own version) and the newest list version in
/// `mark`. It names as its previous the newest list in the mark when it is
/// that list's very next version; otherwise the SHA-256 of the served
/// envelope's bytes, naming what it replaced, and other devices read it across
/// versions they never saw (its writer active at the head, so it is taken).
/// Version 1 when there is neither a mark nor a served document. Of the mark
/// only rows a list could have count ([`rows_in_reach`]), for the version and
/// for the mark alike. The document as JSON text, what it verifies as, and the
/// mark once it is stored. Not exported to the apps.
#[doc(hidden)]
pub fn replace_family_shares(
    chain: &AcceptedRosters,
    workspace_id: &str,
    mark: Option<&FamilySharesMark>,
    served: Option<(u64, &[u8])>,
    writer_user_id: &str,
    signer: &IdentityKeys,
) -> CoreResult<(String, VerifiedFamilyShares, FamilySharesMark)> {
    let at = served.map(|(version, _)| version);
    let reachable = rows_in_reach(mark, at);
    let newest = highest(&reachable);
    let version = served.map_or(0, |(version, _)| version).max(newest.map_or(0, |row| row.list_version)) + 1;
    let previous_digest = match newest {
        _ if version == 1 => String::new(),
        Some(row) if version == row.list_version + 1 => row.digest.clone(),
        _ => digest(served.map_or(&[][..], |(_, envelope)| envelope)),
    };
    // The version before, as write_family_shares follows it: nothing of it is kept.
    let before = (version > 1).then(|| VerifiedFamilyShares {
        list: FamilySharesList {
            group_id: chain.group_id.clone(),
            workspace_id: workspace_id.to_string(),
            list_version: version - 1,
            previous_digest: String::new(),
            writer_user_id: writer_user_id.to_string(),
            writer_key_version: 1,
            roster_version: chain.roster.roster_version,
            entries: vec![],
        },
        digest: previous_digest,
        document_version: Some(served.map_or(0, |(version, _)| version)),
    });
    let (document, verified) =
        write_family_shares(chain, workspace_id, before.as_ref(), &[], writer_user_id, signer)?;
    let after = mark_after_read(mark_in_reach(mark, at).as_ref(), &chain.roster, Some(&verified))?;
    Ok((document, verified, after))
}

/* The device's mark (design 3) ---------------------------------------------- */

/// One row of a device's mark: at roster `roster_version`, the newest list
/// version it read of the folder, that version's digest, and the record
/// digests it listed (sorted; none once dropped for size, or in a mark kept
/// before the sets were).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SeenList {
    pub roster_version: u64,
    pub list_version: u64,
    pub digest: String,
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub records: Option<Vec<String>>,
}

/// What this device has seen of a folder's list, outside a key change (the
/// web's `{seen:[[rosterVersion,listVersion,digest,records],...]}`), sorted
/// by roster version, at most 64 rows and 8,192 record digests in all (older
/// rows' sets dropped first). A key change refuses a list older than the
/// newest seen (a replay) or one that does not follow it, and, for someone the
/// chain's head marks as left, carries only what this device saw listed
/// before the roster that marked them: the sets are this device's own
/// snapshot, where a list's `addedAt` is only what its last writer claims.
/// Kept by the app per folder, never synced.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FamilySharesMark {
    pub seen: Vec<SeenList>,
    /// The highest document number a list was taken at, moved with the rows. What is written
    /// later has a higher one, whatever version its writer gives the list: so a list behind the
    /// newest seen, under a higher number than this, is no replay but a list someone with the
    /// folder's key wrote out of turn ([`REPAIRABLE_LISTS`]). None in a mark kept before it was,
    /// which can't tell the two apart and takes neither. Keep it where a build from before it
    /// can't drop it (the web keeps it under a key of its own).
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub document_version: Option<u64>,
}

/// A mark as the app kept it, checked (the web's `checkMark`). Not exported to the apps.
#[doc(hidden)]
pub fn check_mark(mark: &FamilySharesMark) -> CoreResult<()> {
    if mark.seen.len() > MARK_ENTRIES {
        return Err(input(BAD_MARK));
    }
    let mut total = 0;
    for row in &mark.seen {
        integer(row.roster_version, "roster version")?;
        integer(row.list_version, "list version")?;
        digest_of(&row.digest, "list digest")?;
        if let Some(records) = &row.records {
            if records.len() > MAX_FAMILY_SHARES {
                return Err(input(BAD_MARK));
            }
            for record in records {
                digest_of(record, "record digest")?;
            }
            if !records.windows(2).all(|pair| pair[0].as_bytes() < pair[1].as_bytes()) {
                return Err(input(BAD_MARK));
            }
            total += records.len();
        }
    }
    if total > MARK_RECORDS {
        return Err(input(BAD_MARK));
    }
    if let Some(number) = mark.document_version {
        integer(number, "document version")?;
    }
    Ok(())
}

/// Whether a list version is one no list at this document number has ([`LIST_VERSIONS_AHEAD`]).
fn out_of_reach(list_version: u64, document_version: Option<u64>) -> bool {
    document_version.is_some_and(|number| list_version > number.saturating_add(LIST_VERSIONS_AHEAD))
}

/* The first row with the highest list version, as the web's reduce keeps it. */
fn highest<'a>(rows: &[&'a SeenList]) -> Option<&'a SeenList> {
    let mut best: Option<&SeenList> = None;
    for row in rows {
        if best.is_none_or(|at| row.list_version > at.list_version) {
            best = Some(row);
        }
    }
    best
}

/*
 * The rows of a mark that name a list a device could have seen (the web's `rowsInReach`): within
 * reach of the number the mark was kept at, and of the document read now. One beyond was taken
 * before such lists were refused. Only reach drops a row: the server chooses which document it
 * serves, and an older one's lower number must never take away the rows that would refuse it.
 */
fn rows_in_reach(mark: Option<&FamilySharesMark>, document_version: Option<u64>) -> Vec<&SeenList> {
    let Some(mark) = mark else { return vec![] };
    mark.seen
        .iter()
        .filter(|row| {
            !out_of_reach(row.list_version, mark.document_version)
                && !out_of_reach(row.list_version, document_version)
        })
        .collect()
}

/*
 * The mark a list written over the document at `document_version` is taken by: its rows in reach. Those
 * beyond would refuse every list this device could write, so they go with the write.
 */
fn mark_in_reach(mark: Option<&FamilySharesMark>, document_version: Option<u64>) -> Option<FamilySharesMark> {
    mark.map(|kept| FamilySharesMark {
        seen: rows_in_reach(mark, document_version).into_iter().cloned().collect(),
        document_version: kept.document_version,
    })
}

/*
 * The records of the list `row` names (the web's `recordsOf`), from the newest row for that very list
 * that kept any. One list seen at two roster versions has two rows: an edit may have moved the older one
 * with fewer than a family check saw since, and only the newer one's fit a full mark.
 */
fn records_of<'a>(mark: Option<&'a FamilySharesMark>, row: &SeenList) -> Option<&'a Vec<String>> {
    mark?
        .seen
        .iter()
        .filter(|at| at.list_version == row.list_version && at.digest == row.digest && at.records.is_some())
        .max_by_key(|at| at.roster_version)
        .and_then(|at| at.records.as_ref())
}

/*
 * How `verified` stands against the newest list this device has seen (the
 * web's `freshness`; design 3, "Older copies"):
 * - none at all, or older, or another list at that version: refused. As OLDER_LIST, unless its
 *   document's number is above every one this device took a list at: then someone with the
 *   folder's key wrote it out of turn (UNLINKED_LIST);
 * - at a version out of reach (LIST_VERSIONS_AHEAD): refused the same two ways;
 * - any row of the mark out of reach: refused the same two ways, never taken (the server chooses
 *   the document, and with it the number rows are measured from);
 * - the very next version: it must name the one seen as its previous
 *   (UNLINKED_LIST), so the chain from what this device saw is unbroken;
 * - further on (versions this device never saw, so no path to check): the
 *   list's writer must be active at the chain's head (GAP_WRITER_LEFT), and
 *   the caller carries no record by someone the head marks as left unless
 *   the newest list seen held it (Some, with that list's records).
 * A manager's device repairs what is UNLINKED_LIST or GAP_WRITER_LEFT (repair_family_shares).
 */
fn freshness<'a>(
    mark: Option<&'a FamilySharesMark>,
    head: &Roster,
    verified: Option<&VerifiedFamilyShares>,
) -> CoreResult<Option<BTreeSet<&'a str>>> {
    let at = verified.and_then(|verified| verified.document_version);
    let reachable = rows_in_reach(mark, at);
    let newest = highest(&reachable);
    let Some(verified) = verified else {
        return if newest.is_some() { Err(input(OLDER_LIST)) } else { Ok(None) };
    };
    let numbered = mark.and_then(|mark| mark.document_version);
    let later = matches!((at, numbered), (Some(at), Some(number)) if at > number);
    let out_of_turn = || input(if later || numbered.is_none() { UNLINKED_LIST } else { OLDER_LIST });
    if out_of_reach(verified.list.list_version, at) {
        return Err(out_of_turn());
    }
    let all: Vec<&SeenList> = mark.map(|mark| mark.seen.iter().collect()).unwrap_or_default();
    let top = highest(&all);
    // A row out of reach is never what lets a list in.
    if top.map(std::ptr::from_ref) != newest.map(std::ptr::from_ref) {
        return Err(out_of_turn());
    }
    let Some(newest) = newest else { return Ok(None) };
    let version = verified.list.list_version;
    if version < newest.list_version || (version == newest.list_version && verified.digest != newest.digest) {
        return Err(input(if later { UNLINKED_LIST } else { OLDER_LIST }));
    }
    if version == newest.list_version {
        return Ok(None);
    }
    if version == newest.list_version + 1 {
        if verified.list.previous_digest != newest.digest {
            return Err(input(UNLINKED_LIST));
        }
        return Ok(None);
    }
    if head.entry(&verified.list.writer_user_id).map(|entry| entry.status) != Some(MemberStatus::Active) {
        return Err(input(GAP_WRITER_LEFT));
    }
    Ok(Some(records_of(mark, newest).into_iter().flatten().map(String::as_str).collect()))
}

/// The mark after a read of `verified` with the chain's head at `head` (the
/// web's `markAfterRead`), refused as a key change refuses that list
/// ([`OLDER_LIST`], [`UNLINKED_LIST`], [`GAP_WRITER_LEFT`]): the row at the
/// head's version takes this list if it is newer, with its records. Not
/// exported to the apps.
#[doc(hidden)]
pub fn mark_after_read(
    mark: Option<&FamilySharesMark>,
    head: &Roster,
    verified: Option<&VerifiedFamilyShares>,
) -> CoreResult<FamilySharesMark> {
    freshness(mark, head, verified)?;
    let mut seen: Vec<SeenList> = match verified {
        Some(verified) => rows_in_reach(mark, verified.document_version).into_iter().cloned().collect(),
        None => mark.map(|mark| mark.seen.clone()).unwrap_or_default(),
    };
    let number = mark
        .and_then(|mark| mark.document_version)
        .max(verified.and_then(|verified| verified.document_version));
    let Some(verified) = verified else { return Ok(FamilySharesMark { seen, document_version: number }) };
    let row = SeenList {
        roster_version: head.roster_version,
        list_version: verified.list.list_version,
        digest: verified.digest.clone(),
        records: Some(verified.list.entries.iter().map(|at| at.digest.clone()).collect()),
    };
    match seen.iter_mut().find(|at| at.roster_version == head.roster_version) {
        None => seen.push(row),
        Some(at) if at.list_version < row.list_version => *at = row,
        Some(_) => {}
    }
    seen.sort_by_key(|row| row.roster_version);
    let skip = seen.len().saturating_sub(MARK_ENTRIES);
    let mut kept = seen.split_off(skip);
    // Newest first, the sets that fit; older ones dropped.
    let mut total = 0;
    for row in kept.iter_mut().rev() {
        let Some(records) = &row.records else { continue };
        if total + records.len() > MARK_RECORDS {
            row.records = None;
        } else {
            total += records.len();
        }
    }
    Ok(FamilySharesMark { seen: kept, document_version: number })
}

/// The next version of a list refused as one to repair, written by a manager's device so everyone's
/// goes on (the web's `repairFamilyShares`). An entry stays only when the served list holds it, the
/// newest list this device saw held it (by the mark's record digests; a device that never saw one
/// takes the served list's), and `live` (the record digests of the folder's shares and links the
/// server lists now) holds it, less what this device ended and still owes the list (`ended`, item
/// and recipient). Its version is one past the largest of the document's number, the newest
/// version seen and the served list's, the last two only where in reach of that number, so it is
/// in reach of its own; it names the served list as its previous (the newest seen, where it is that
/// one's very next). None when the list is fine as it is, or the mark kept no record digests; one an
/// older copy would explain is refused still. The document as JSON text, what it verifies as, and
/// the mark once it is stored. Not exported to the apps ([`AreaLedger::family_shares_repair`]).
#[doc(hidden)]
#[allow(clippy::too_many_arguments)]
pub fn repair_family_shares(
    chain: &AcceptedRosters,
    workspace_id: &str,
    served: &VerifiedFamilyShares,
    mark: Option<&FamilySharesMark>,
    live: &HashSet<String>,
    ended: &[FamilyListEntry],
    writer_user_id: &str,
    signer: &IdentityKeys,
) -> CoreResult<Option<(String, VerifiedFamilyShares, FamilySharesMark)>> {
    let head = &chain.roster;
    let manages = head.entry(writer_user_id).is_some_and(|entry| {
        entry.status == MemberStatus::Active
            && entry.roles.contains(&crate::groups::groups::GroupRole::Members)
    });
    if !manages {
        return Err(input(ONLY_MANAGERS_REPAIR));
    }
    match freshness(mark, head, Some(served)) {
        Ok(_) => return Ok(None),
        Err(error) if REPAIRABLE_LISTS.contains(&error.to_string().as_str()) => {}
        Err(error) => return Err(error),
    }
    // The newest row, one out of reach included: what a device that took a planted list saw then.
    // The live check bounds what it keeps.
    let all: Vec<&SeenList> = mark.map(|mark| mark.seen.iter().collect()).unwrap_or_default();
    let seen = highest(&all);
    let held: Option<HashSet<&str>> = match seen {
        None => None,
        Some(row) => match records_of(mark, row) {
            None => return Ok(None),
            Some(records) => Some(records.iter().map(String::as_str).collect()),
        },
    };
    let entries: Vec<FamilyListEntry> = served
        .list
        .entries
        .iter()
        .filter(|at| {
            held.as_ref().is_none_or(|held| held.contains(at.digest.as_str()))
                && live.contains(&at.digest)
                && !ended.iter().any(|pair| pair.node_id == at.node_id && pair.grantee == at.grantee)
        })
        .map(|at| FamilyListEntry {
            digest: at.digest.clone(),
            node_id: at.node_id.clone(),
            grantee: at.grantee.clone(),
        })
        .collect();
    let at = served.document_version;
    let reachable = rows_in_reach(mark, at);
    let newest = highest(&reachable);
    let before = at
        .unwrap_or(0)
        .max(newest.map_or(0, |row| row.list_version))
        .max(if out_of_reach(served.list.list_version, at) { 0 } else { served.list.list_version });
    let current = VerifiedFamilyShares {
        list: FamilySharesList { list_version: before, entries: vec![], ..served.list.clone() },
        digest: match newest {
            Some(row) if row.list_version == before => row.digest.clone(),
            _ => served.digest.clone(),
        },
        document_version: at,
    };
    let (document, verified) =
        write_family_shares(chain, workspace_id, Some(&current), &entries, writer_user_id, signer)?;
    // Taken over the mark's rows in reach: those beyond it go, as they would for any list it takes.
    let after = mark_after_read(mark_in_reach(mark, at).as_ref(), head, Some(&verified))?;
    Ok(Some((document, verified, after)))
}

/* The key change (design 3, 4) ---------------------------------------------- */

/// Why a key change ended a share or link rather than carry it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum CarryReason {
    /// Served with no record.
    NoRecord,
    /// Its grantee was active on a member list from the record's through the head.
    GranteeMember,
    /// Its record does not verify.
    Record,
    /// Its record is not on the folder's list.
    NotListed,
    /// A member list between the record's and the head's was not served.
    NoRoster,
    /// It is a link that edits, and its granter was not in the family on every member list since the record's.
    MakerLeft,
    /// The family's setting stopped allowing its granter at some member list since the record's.
    NotAllowed,
    /// Its granter was removed, and it was not on the list this device saw before that.
    AddedAfterRemoval,
    /// The folder's list did not open or verify: the key change carries nothing, and writes it again, empty.
    ListUnreadable,
    /// Its record is listed under another item or recipient than its own.
    ListMismatch,
}

impl CarryReason {
    /// The web's word for it.
    pub fn name(self) -> &'static str {
        match self {
            CarryReason::NoRecord => "no-record",
            CarryReason::GranteeMember => "grantee-member",
            CarryReason::Record => "record",
            CarryReason::NotListed => "not-listed",
            CarryReason::NoRoster => "no-roster",
            CarryReason::MakerLeft => "maker-left",
            CarryReason::NotAllowed => "not-allowed",
            CarryReason::AddedAfterRemoval => "added-after-removal",
            CarryReason::ListUnreadable => "list-unreadable",
            CarryReason::ListMismatch => "list-mismatch",
        }
    }
}

/// A share or link a key change ended, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct EndedShare {
    pub id: String,
    pub reason: CarryReason,
}

/// One share or link of a folder, as a key change judges it.
#[derive(Debug, Clone)]
pub struct CarryItem {
    /// The share's or link's id.
    pub id: String,
    pub node_id: String,
    /// A user id, or [`link_grantee`] of the link's id.
    pub grantee: String,
    /// A share's grantee keys, as this device trusts them (none for a link, or none trusted).
    pub grantee_keys: Option<GranteeKeys>,
    /// The digest of the keys a link that edits writes with ([`link_keys_digest`](crate::link_keys_digest)); none for a
    /// view link and for a person.
    pub link_keys: Option<String>,
    pub record: Option<SignedShareRecord>,
}

/// What a key change carries and ends of a folder's shares and links.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CarryReport {
    /// Carried, in the order judged.
    pub carried: Vec<String>,
    /// Ended, in the order judged.
    pub ended: Vec<EndedShare>,
    /// Carried records by people the chain's head marks as left, which this
    /// device could not check against a list it saw before.
    pub from_removed: u32,
}

/// Which of a folder's shares and links a key change carries (design 3; the
/// web's `carryShares`), each judged in this order, the first failure ending
/// it: a record ([`CarryReason::NoRecord`]); the record verifies
/// ([`verify_share_record`]); a grantee active on no member list from the
/// record's through the head ([`CarryReason::GranteeMember`], or
/// [`CarryReason::NoRoster`] when one was not served: a share made to a
/// member, or to an outsider who has joined since, ends; one made to someone
/// after they left, who has not been back, is an outsider's); its digest on the newest list, under its own item and recipient ([`CarryReason::ListMismatch`]), checked against
/// this device's mark; every member list from the record's through the head
/// served ([`CarryReason::NoRoster`]); a link that edits having its granter
/// active on each ([`CarryReason::MakerLeft`]: it ends with their membership,
/// and coming back does not revive it, where a share or a view link outlives
/// its maker); each letting its granter share by the
/// roles their entry had on it ([`CarryReason::NotAllowed`]: narrowing and
/// widening again does not revive it); and, for a granter the head marks as
/// left, on the newest list this device saw before the roster that marked
/// them, by the record digests its mark kept ([`CarryReason::AddedAfterRemoval`];
/// with no such set, carried and counted in `from_removed` for the manager to
/// look over). When the list skipped versions this device never saw, such a
/// record must also be on the newest list seen. Two items with one id refuse
/// the whole node ([`DUPLICATE_GRANT`]). Everything not carried is ended and
/// reported, never kept silently. Not exported to the apps
/// ([`AreaLedger::rotate_node_carrying`] and roster rotations run it).
#[doc(hidden)]
pub fn carry_shares(
    chain: &AcceptedRosters,
    rosters: &BTreeMap<u64, Roster>,
    workspace_id: &str,
    list: Option<&VerifiedFamilyShares>,
    mark: Option<&FamilySharesMark>,
    items: &[CarryItem],
) -> CoreResult<CarryReport> {
    let head = &chain.roster;
    let gap = freshness(mark, head, list)?;
    let ids: HashSet<&str> = items.iter().map(|item| item.id.as_str()).collect();
    if ids.len() != items.len() {
        return Err(input(DUPLICATE_GRANT));
    }
    let listed: HashMap<&str, &FamilyShareEntry> = list
        .map(|list| list.list.entries.iter().map(|at| (at.digest.as_str(), at)).collect())
        .unwrap_or_default();
    let mut report = CarryReport::default();
    for item in items {
        let mut end = |reason| report.ended.push(EndedShare { id: item.id.clone(), reason });
        let Some(record) = &item.record else {
            end(CarryReason::NoRecord);
            continue;
        };
        let expect = ShareExpect {
            workspace_id,
            node_id: &item.node_id,
            grantee: &item.grantee,
            grantee_keys: item.grantee_keys.as_ref(),
            link_keys: item.link_keys.as_deref(),
        };
        let Ok((record, digest)) = verify_share_record(chain, rosters, record, &expect) else {
            end(CarryReason::Record);
            continue;
        };
        if let Err(reason) = grantee_was_member(rosters, &record, head.roster_version) {
            end(reason);
            continue;
        }
        let Some(entry) = listed.get(digest.as_str()) else {
            end(CarryReason::NotListed);
            continue;
        };
        // Listed for another item or recipient than its record's: the list is how it is ended, by
        // item and recipient, so a record listed under another pair is never carried.
        if entry.node_id != record.node_id || entry.grantee != record.grantee {
            end(CarryReason::ListMismatch);
            continue;
        }
        if let Err(reason) = allowed_throughout(rosters, &record, head.roster_version) {
            end(reason);
            continue;
        }
        let entry = head.entry(&record.granter_user_id).expect("allowed at the head holds an entry");
        if entry.status != MemberStatus::Active {
            if gap.as_ref().is_some_and(|seen| !seen.contains(digest.as_str())) {
                end(CarryReason::AddedAfterRemoval);
                continue;
            }
            // The newest list this device saw before the roster that marked them left.
            let before = mark
                .map(|mark| mark.seen.as_slice())
                .unwrap_or_default()
                .iter()
                .filter(|row| row.roster_version < entry.since_version)
                .fold(None::<&SeenList>, |best, row| match best {
                    Some(best) if row.roster_version <= best.roster_version => Some(best),
                    _ => Some(row),
                });
            match before.and_then(|row| row.records.as_ref()) {
                None => report.from_removed += 1,
                Some(records) if !records.contains(&digest) => {
                    end(CarryReason::AddedAfterRemoval);
                    continue;
                }
                Some(_) => {}
            }
        }
        report.carried.push(item.id.clone());
    }
    Ok(report)
}

/*
 * Whether a share's grantee is or was in the family since the share was made
 * (the web's granteeWasMember): active on any member list from the one the
 * record names through the head. A share made to a member would only outlive
 * their membership; one made to an outsider who joined since (and maybe left
 * again before this key change) must not hand them the new key either; and a
 * member opens the folder as one. Someone who left before the share was made,
 * and has not been active since, keeps it as any outsider does. A member list
 * in that range that was not served judges nothing (NoRoster).
 */
fn grantee_was_member(
    rosters: &BTreeMap<u64, Roster>,
    record: &ShareRecord,
    head_version: u64,
) -> Result<(), CarryReason> {
    for version in record.roster_version..=head_version {
        let Some(roster) = rosters.get(&version) else { return Err(CarryReason::NoRoster) };
        if roster.entry(&record.grantee).is_some_and(|entry| entry.status == MemberStatus::Active) {
            return Err(CarryReason::GranteeMember);
        }
    }
    Ok(())
}

/*
 * Whether every roster from the record's through `head_version` let its granter share, and, for a link that edits, has
 * them in the family: its maker knows the address, and what it writes counts as what they let in. The role alone
 * doesn't say it is one: a share with somebody who may edit has the same, and outlives its maker like any other.
 */
fn allowed_throughout(
    rosters: &BTreeMap<u64, Roster>,
    record: &ShareRecord,
    head_version: u64,
) -> Result<(), CarryReason> {
    let edit_link = record.role == ShareRole::Editor && is_link(&record.grantee);
    for version in record.roster_version..=head_version {
        let Some(roster) = rosters.get(&version) else { return Err(CarryReason::NoRoster) };
        let granter = roster.entry(&record.granter_user_id);
        if edit_link && granter.is_none_or(|entry| entry.status != MemberStatus::Active) {
            return Err(CarryReason::MakerLeft);
        }
        if !may_share_policy(roster, granter, false) {
            return Err(CarryReason::NotAllowed);
        }
    }
    Ok(())
}

/// What [`AreaLedger::family_shares_check`] found: the list (none when the
/// folder has none) and this device's next mark, to keep for the folder.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FamilySharesChecked {
    pub list: Option<FamilySharesView>,
    pub mark: FamilySharesMark,
}

/// A folder's `family-shares` document as served: its version (the
/// compare-and-set) and its envelope's bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FamilyDocumentServed {
    pub version: u64,
    pub envelope: Vec<u8>,
}

/// What [`AreaLedger::family_shares_repair`] wrote: the document's JSON text to seal, this
/// device's mark once it is stored, and the record digests still on it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FamilySharesRepaired {
    pub document: String,
    pub mark: FamilySharesMark,
    pub kept: Vec<String>,
}

/// What [`AreaLedger::family_shares_sign`] made: the document's JSON text to
/// seal, and this device's mark once it is stored (kept only after the write
/// succeeds).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FamilySharesSigned {
    pub document: String,
    pub mark: FamilySharesMark,
}

/// A verified list as the apps read it: its version, the live shares and
/// links (sorted by digest), and its statement's digest.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FamilySharesView {
    pub list_version: u64,
    pub entries: Vec<FamilyListEntry>,
    pub digest: String,
}

/// A family folder's shares as a key change judges them, built once per walk
/// ([`AreaLedger::family_carry`]) and handed to each
/// [`AreaLedger::rotate_node_carrying`]: the family's committed chain, the
/// rosters its records name, the folder's list verified, and this device's
/// mark of it.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct FamilyCarry {
    pub(crate) workspace_id: String,
    pub(crate) chain: Arc<AcceptedRosters>,
    pub(crate) rosters: BTreeMap<u64, Roster>,
    pub(crate) list: Option<VerifiedFamilyShares>,
    /* The list the app opened did not parse or verify (the web's `unreadable` FamilyListRead). */
    pub(crate) unreadable: bool,
    pub(crate) mark: Option<FamilySharesMark>,
}

impl std::fmt::Debug for FamilyCarry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FamilyCarry")
            .field("workspace_id", &self.workspace_id)
            .field("roster_version", &self.chain.roster.roster_version)
            .field("list_version", &self.list.as_ref().map(|list| list.list.list_version))
            .field("unreadable", &self.unreadable)
            .finish()
    }
}

impl FamilyCarry {
    /*
     * The carry of a folder whose list the app opened (`document`, JSON
     * text, or none), against `chain`: the served rosters kept only on it, the
     * list read (read_family_shares: one that does not parse or verify is
     * unreadable, never an error here), the mark checked.
     */
    pub(crate) fn of(
        chain: Arc<AcceptedRosters>,
        workspace_id: &str,
        document: Option<&str>,
        document_version: Option<u64>,
        rosters: &[String],
        mark: Option<FamilySharesMark>,
    ) -> CoreResult<FamilyCarry> {
        let rosters = rosters_on_chain(&chain, rosters);
        // A document stored is never "no list yet", whatever it opened to: told by its number.
        let document = match (document, document_version) {
            (None, Some(_)) => Some("null"),
            (document, _) => document,
        };
        let (list, unreadable) =
            match read_family_shares(&chain, &rosters, workspace_id, document, document_version) {
                FamilyListRead::None => (None, false),
                FamilyListRead::Verified(verified) => (Some(verified), false),
                FamilyListRead::Unreadable => (None, true),
            };
        if let Some(mark) = &mark {
            check_mark(mark)?;
        }
        Ok(FamilyCarry { workspace_id: workspace_id.to_string(), chain, rosters, list, unreadable, mark })
    }

    /* The list, refused when it did not read (outside a key change, nothing goes on without it). */
    pub(crate) fn readable(&self) -> CoreResult<Option<&VerifiedFamilyShares>> {
        if self.unreadable {
            return Err(input(FAMILY_SHARES_UNCHECKED));
        }
        Ok(self.list.as_ref())
    }

    /* What a key change carries of `items` (carry_shares; nothing when the list did not read). */
    pub(crate) fn judge(&self, items: &[CarryItem]) -> CoreResult<CarryReport> {
        if self.unreadable {
            return end_all(items, CarryReason::ListUnreadable);
        }
        carry_shares(
            &self.chain,
            &self.rosters,
            &self.workspace_id,
            self.list.as_ref(),
            self.mark.as_ref(),
            items,
        )
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl FamilyCarry {
    /// The folder's list version this carry judges by, none when it has no list.
    pub fn list_version(&self) -> Option<u64> {
        self.list.as_ref().map(|list| list.list.list_version)
    }

    /// Whether the folder's list did not open or verify: every share and link
    /// the walk judges ends ([`CarryReason::ListUnreadable`]), and the app puts
    /// an empty list back ([`AreaLedger::family_shares_replace`]).
    pub fn unreadable(&self) -> bool {
        self.unreadable
    }

    /// This device's mark once it has read the list this carry judges by (it
    /// judges with the mark it was given): to keep after the server takes a
    /// node the walk sealed. None when the list did not read, or was refused
    /// as older than the mark.
    pub fn mark(&self) -> Option<FamilySharesMark> {
        if self.unreadable {
            return None;
        }
        mark_after_read(self.mark.as_ref(), &self.chain.roster, self.list.as_ref()).ok()
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl AreaLedger {
    /// The record a share or link in a family folder carries
    /// (docs/family-sharing-design.md 2), signed by the unlocked account with
    /// `granter` (its open identity, which must be this account's): what the
    /// phone sends beside the share envelope ([`crate::share_seal`]) or the
    /// link ([`crate::link_create`]). Refused unless the folder is writable
    /// here and the family's committed member list lets this account share
    /// ([`SHARING_NOT_ALLOWED`]); a link's record names `link:<id>`, no keys,
    /// and the viewer role whatever `role` says. The twin of the record
    /// `driveSealShare`/`driveSealLink` return in a family folder.
    pub fn family_share_record(
        &self,
        workspace_id: String,
        node_id: String,
        grantee: ShareGrantee,
        role: ShareRole,
        granter: IdentityKeys,
    ) -> CoreResult<SignedShareRecord> {
        self.require_writable(workspace_id.clone())?;
        let user_id = self.signer_of(&granter)?;
        let chain = self.family_chain_of(&workspace_id)?;
        sign_share_record(&chain, &workspace_id, &node_id, &grantee, role, &user_id, &granter)
    }

    /// A family folder's list of shares (docs/family-sharing-design.md 3), as
    /// the app opened its `family-shares` document (JSON text, none when the
    /// folder has none), checked against the family's committed member list:
    /// `rosters` are the statements its writer and records name, as served
    /// (base64url), kept only on the chain. Also moves this device's `mark`
    /// for the folder on (the next one out, to keep), and refuses a list older
    /// than it ([`OLDER_LIST`]). The twin of the worker's `familySharesCheck`.
    pub fn family_shares_check(
        &self,
        workspace_id: String,
        document: Option<String>,
        document_version: Option<u64>,
        rosters: Vec<String>,
        mark: Option<FamilySharesMark>,
    ) -> CoreResult<FamilySharesChecked> {
        let chain = self.family_chain_of(&workspace_id)?;
        let carry = FamilyCarry::of(
            Arc::clone(&chain),
            &workspace_id,
            document.as_deref(),
            document_version,
            &rosters,
            mark,
        )?;
        let mark = mark_after_read(carry.mark.as_ref(), &chain.roster, carry.readable()?)?;
        Ok(FamilySharesChecked {
            list: carry.list.map(|verified| FamilySharesView {
                list_version: verified.list.list_version,
                entries: verified
                    .list
                    .entries
                    .into_iter()
                    .map(|at| FamilyListEntry { digest: at.digest, node_id: at.node_id, grantee: at.grantee })
                    .collect(),
                digest: verified.digest,
            }),
            mark,
        })
    }

    /// The folder's list of shares at its next version, with `entries` as the
    /// live records, written and signed by the unlocked account with `writer`
    /// (its open identity), following `current` (the document the app opened,
    /// JSON text, none for the first), which must not be older than this
    /// device's `mark` of the folder nor fork from it (refused as
    /// [`AreaLedger::family_shares_check`] refuses it). Returns the JSON text
    /// to seal with [`crate::document_seal`] as the `family-shares` document,
    /// and the mark once that version is stored: the app keeps it only after
    /// its write succeeds, so the list from before the edit cannot be replayed
    /// at the next key change. Refused unless the folder is writable here and
    /// this account is active on the family's committed member list. The twin
    /// of the worker's `familySharesSign`.
    #[allow(clippy::too_many_arguments)]
    pub fn family_shares_sign(
        &self,
        workspace_id: String,
        current: Option<String>,
        document_version: Option<u64>,
        rosters: Vec<String>,
        entries: Vec<FamilyListEntry>,
        writer: IdentityKeys,
        mark: Option<FamilySharesMark>,
    ) -> CoreResult<FamilySharesSigned> {
        self.require_writable(workspace_id.clone())?;
        let user_id = self.signer_of(&writer)?;
        let chain = self.family_chain_of(&workspace_id)?;
        let carry = FamilyCarry::of(
            Arc::clone(&chain),
            &workspace_id,
            current.as_deref(),
            document_version,
            &rosters,
            mark,
        )?;
        let seen = mark_after_read(carry.mark.as_ref(), &chain.roster, carry.readable()?)?;
        let (document, written) =
            write_family_shares(&chain, &workspace_id, carry.list.as_ref(), &entries, &user_id, &writer)?;
        let mark = mark_after_read(Some(&seen), &chain.roster, Some(&written))?;
        Ok(FamilySharesSigned { document, mark })
    }

    /// What a walk of a family folder carries its shares and links by
    /// (docs/family-sharing-design.md 3): the folder's list as the app opened
    /// it (JSON text, none when the folder has none), the rosters the records
    /// name (as served, base64url) and this device's mark of the folder,
    /// against the family's committed member list. Built once per walk and
    /// passed to [`AreaLedger::rotate_node_carrying`] for each node with a
    /// share or link. Refused when the list does not verify
    /// ([`FAMILY_SHARES_UNCHECKED`]); an older list than the mark refuses each
    /// node it judges ([`OLDER_LIST`]).
    pub fn family_carry(
        &self,
        workspace_id: String,
        document: Option<String>,
        document_version: Option<u64>,
        rosters: Vec<String>,
        mark: Option<FamilySharesMark>,
    ) -> CoreResult<Arc<FamilyCarry>> {
        let chain = self.family_chain_of(&workspace_id)?;
        Ok(Arc::new(FamilyCarry::of(
            chain,
            &workspace_id,
            document.as_deref(),
            document_version,
            &rosters,
            mark,
        )?))
    }

    /// The next version of a list [`AreaLedger::family_shares_check`] refused as one to repair
    /// ([`REPAIRABLE_LISTS`]), written and signed by the unlocked account with `writer`, who must
    /// manage the family ([`ONLY_MANAGERS_REPAIR`]): what `current` (the document as opened, at
    /// `document_version`, the number it opened under), this device's `mark` and `live` (the record
    /// digests of the folder's shares and links the managers' list serves now) all hold, less
    /// `ended` (shares and links this device ended and still owes the list, by item and recipient;
    /// their digests are not read). None when there is nothing to repair it by; refused as older
    /// when only an older copy explains it. The JSON text to seal at `document_version + 1` and put
    /// at `document_version`, the mark to keep once stored, and the record digests it kept (what
    /// else is live will end). The twin of the worker's `familySharesRepair`.
    #[allow(clippy::too_many_arguments)]
    pub fn family_shares_repair(
        &self,
        workspace_id: String,
        current: String,
        document_version: u64,
        rosters: Vec<String>,
        mark: Option<FamilySharesMark>,
        live: Vec<String>,
        ended: Vec<FamilyListEntry>,
        writer: IdentityKeys,
    ) -> CoreResult<Option<FamilySharesRepaired>> {
        self.require_writable(workspace_id.clone())?;
        let user_id = self.signer_of(&writer)?;
        let chain = self.family_chain_of(&workspace_id)?;
        let carry = FamilyCarry::of(
            Arc::clone(&chain),
            &workspace_id,
            Some(&current),
            Some(document_version),
            &rosters,
            mark,
        )?;
        let served = carry.readable()?.ok_or_else(|| input(FAMILY_SHARES_UNCHECKED))?;
        let live: HashSet<String> = live.into_iter().collect();
        let repaired = repair_family_shares(
            &chain,
            &workspace_id,
            served,
            carry.mark.as_ref(),
            &live,
            &ended,
            &user_id,
            &writer,
        )?;
        Ok(repaired.map(|(document, verified, mark)| FamilySharesRepaired {
            document,
            mark,
            kept: verified.list.entries.into_iter().map(|at| at.digest).collect(),
        }))
    }

    /// When the walk's `carry` found the folder's list unreadable
    /// ([`FamilyCarry::unreadable`]): a fresh, empty list written and signed by
    /// the unlocked account with `writer` (its open identity) in its place
    /// ([`replace_family_shares`]: version and previous from `served`, the
    /// document as the app read it, or none, and the carry's mark), to seal with
    /// [`crate::document_seal`] at `served.version + 1` and put back at
    /// `served.version` (the compare-and-set; 0 when none), and the mark to keep
    /// once it is stored. None when the list read. The twin of the worker's
    /// `driveRotateNodes` `familyShares.replacement`.
    pub fn family_shares_replace(
        &self,
        workspace_id: String,
        carry: Arc<FamilyCarry>,
        served: Option<FamilyDocumentServed>,
        writer: IdentityKeys,
    ) -> CoreResult<Option<FamilySharesSigned>> {
        if carry.workspace_id != workspace_id {
            return Err(input(FAMILY_SHARES_UNCHECKED));
        }
        if !carry.unreadable {
            return Ok(None);
        }
        self.require_writable(workspace_id.clone())?;
        let user_id = self.signer_of(&writer)?;
        let (document, _, mark) = replace_family_shares(
            &carry.chain,
            &workspace_id,
            carry.mark.as_ref(),
            served.as_ref().map(|served| (served.version, served.envelope.as_slice())),
            &user_id,
            &writer,
        )?;
        Ok(Some(FamilySharesSigned { document, mark }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::groups::group_trust::{accept_rosters, roster_next, GroupAnchor, RosterChain};
    use crate::groups::groups::tests::{ml_dsa_keys, History, Person, AREA, GROUP};
    use crate::groups::groups::{GroupKind, GroupRole, RosterMember};
    use crate::groups::policies::{RosterPolicy, SharingPolicy, UNKNOWN_POLICY};
    use std::collections::HashMap;

    const NODE: &str = "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e";
    const OTHER_NODE: &str = "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f";

    /* The manager (1), a member (2), the outsider shared with (3) and someone removed later (4). */
    struct Family {
        manager: Person,
        member: Person,
        outsider: Person,
        leaver: Person,
    }

    impl Family {
        fn new() -> Family {
            Family {
                manager: Person::new(1),
                member: Person::new(2),
                outsider: Person::new(3),
                leaver: Person::new(4),
            }
        }

        fn entries(&self, leaver: MemberStatus, since: u64) -> Vec<RosterMember> {
            vec![
                self.manager.entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active),
                self.member.active(&[]),
                self.leaver.entry(&[], since, leaver),
            ]
        }

        fn people(&self) -> [&Person; 3] {
            [&self.manager, &self.member, &self.leaver]
        }

        /* A format 3 history whose roster v (from 1) sets `settings[v - 1]`, the leaver removed at `removed`. */
        fn history(&self, settings: &[&str], removed: Option<u64>) -> History {
            let mut h = History { format: 3, ..History::new() };
            for (at, setting) in settings.iter().enumerate() {
                let version = at as u64 + 1;
                h.policies = if setting.is_empty() {
                    vec![]
                } else {
                    vec![RosterPolicy { name: "sharing".into(), value: setting.to_string() }]
                };
                let entries = match removed {
                    Some(removed) if version >= removed => self.entries(MemberStatus::Left, removed),
                    _ => self.entries(MemberStatus::Active, 1),
                };
                h.roster(&self.manager, entries, None);
            }
            h
        }

        /* `h` accepted up to roster `version`, as a newcomer outside the family reads it. */
        fn at(&self, h: &History, version: usize) -> CoreResult<Arc<AcceptedRosters>> {
            match accept_rosters(
                GROUP.into(),
                h.key(1),
                Some(GroupAnchor::Created),
                vec![],
                h.rosters[..version].to_vec(),
                h.successions.clone(),
                ml_dsa_keys(&self.people()),
                crate::groups::groups::tests::reader(),
                None,
            )? {
                RosterChain::Accepted { chain } => Ok(chain),
                other => panic!("not a fork: {other:?}"),
            }
        }

        fn served(h: &History) -> Vec<String> {
            h.rosters.iter().map(|r| encode(&r.statement)).collect()
        }

        fn outsider_keys(&self) -> GranteeKeys {
            GranteeKeys {
                encryption_public_key: decode("k", &self.outsider.keys.encryption_public_key, None).unwrap(),
                kem_public_key: self.outsider.kem(),
            }
        }

        fn to_outsider(&self) -> ShareGrantee {
            let keys = self.outsider_keys();
            ShareGrantee::User {
                user_id: self.outsider.user_id.clone(),
                encryption_public_key: keys.encryption_public_key,
                kem_public_key: keys.kem_public_key,
            }
        }

        fn record(&self, chain: &AcceptedRosters, who: &Person, node: &str) -> CoreResult<SignedShareRecord> {
            sign_share_record(
                chain,
                AREA,
                node,
                &self.to_outsider(),
                ShareRole::Viewer,
                &who.user_id,
                &who.keys,
            )
        }

        fn item(&self, id: &str, node: &str, record: Option<&SignedShareRecord>) -> CarryItem {
            CarryItem {
                id: id.into(),
                node_id: node.into(),
                grantee: self.outsider.user_id.clone(),
                grantee_keys: Some(self.outsider_keys()),
                link_keys: None,
                record: record.cloned(),
            }
        }
    }

    fn digest_of(record: &SignedShareRecord) -> String {
        share_record_digest(record.clone()).unwrap()
    }

    fn list(
        chain: &AcceptedRosters,
        by: &Person,
        current: Option<&VerifiedFamilyShares>,
        records: &[&SignedShareRecord],
    ) -> (Value, VerifiedFamilyShares) {
        let entries: Vec<FamilyListEntry> =
            records.iter().map(|record| family_list_entry(record).unwrap()).collect();
        let (document, verified) =
            write_family_shares(chain, AREA, current, &entries, &by.user_id, &by.keys).unwrap();
        (serde_json::from_str(&document).unwrap(), verified)
    }

    fn carried(report: &CarryReport) -> Vec<&str> {
        let mut out: Vec<&str> = report.carried.iter().map(String::as_str).collect();
        out.sort_unstable();
        out
    }

    #[test]
    fn a_setting_the_server_changed_fails_the_member_list_s_signature() {
        let f = Family::new();
        let mut h = f.history(&["", "everyone", "managers"], None);
        assert_eq!(f.at(&h, 3).unwrap().policies().sharing, SharingPolicy::Managers);
        let widened = String::from_utf8(h.rosters[2].statement.clone())
            .unwrap()
            .replace(r#"["sharing","managers"]"#, r#"["sharing","everyone"]"#);
        h.rosters[2].statement = widened.into_bytes();
        assert!(f.at(&h, 3).is_err(), "a setting the server widened is refused");
    }

    #[test]
    fn a_format_1_or_2_member_list_reads_as_off_and_signs_no_record() {
        let f = Family::new();
        for format in [1, 2] {
            let mut h = History { format, ..History::new() };
            h.roster(&f.manager, f.entries(MemberStatus::Active, 1), None);
            let chain = f.at(&h, 1).unwrap();
            assert_eq!(chain.policies().sharing, SharingPolicy::Off, "format {format}");
            assert!(!chain.may_share(f.manager.user_id.clone()));
            assert_eq!(f.record(&chain, &f.manager, NODE).unwrap_err().to_string(), SHARING_NOT_ALLOWED);
        }
    }

    #[test]
    fn a_policy_this_core_does_not_know_is_carried_through_a_role_change_and_blocks_any_policy_change() {
        let f = Family::new();
        let mut h = History { format: 3, ..History::new() };
        h.policies = vec![
            RosterPolicy { name: "downloads".into(), value: "never".into() },
            RosterPolicy { name: "sharing".into(), value: "everyone".into() },
        ];
        h.roster(&f.manager, f.entries(MemberStatus::Active, 1), None);
        let chain = f.at(&h, 1).unwrap();
        assert!(chain.policies().unknown_policies);
        let mut members = f.entries(MemberStatus::Active, 1);
        members[1].roles = vec![GroupRole::Guardian];
        let next = roster_next(
            Arc::clone(&chain),
            members.clone(),
            f.manager.user_id.clone(),
            None,
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(next.policies, h.policies, "carried unchanged");
        let asked = HashMap::from([("sharing".to_string(), "off".to_string())]);
        let refused = roster_next(chain, members, f.manager.user_id.clone(), None, None, None, Some(asked));
        assert_eq!(refused.unwrap_err().to_string(), UNKNOWN_POLICY);
    }

    #[test]
    fn a_value_the_registry_does_not_allow_is_never_built_nor_read() {
        let f = Family::new();
        let h = f.history(&[""], None);
        let chain = f.at(&h, 1).unwrap();
        let asked = HashMap::from([("sharing".to_string(), "all".to_string())]);
        let members = f.entries(MemberStatus::Active, 1);
        assert!(roster_next(
            Arc::clone(&chain),
            members.clone(),
            f.manager.user_id.clone(),
            None,
            None,
            None,
            Some(asked)
        )
        .is_err());
        // The first policy moves the chain to format 3, never a lower one after it.
        let asked = HashMap::from([("sharing".to_string(), "everyone".to_string())]);
        let up = roster_next(
            Arc::clone(&chain),
            members.clone(),
            f.manager.user_id.clone(),
            None,
            None,
            None,
            Some(asked.clone()),
        )
        .unwrap();
        assert_eq!((up.format, up.policies.len()), (3, 1));
        assert!(
            roster_next(chain, members, f.manager.user_id.clone(), None, None, Some(2), Some(asked)).is_err()
        );
        // Read: a roster listing it is refused before any signature is looked at.
        let statement = String::from_utf8(h.rosters[0].statement.clone()).unwrap();
        let bad = statement.replace(",[]]", r#",[["sharing","all"]]]"#);
        assert_ne!(bad, statement);
        assert!(crate::groups::groups::roster_parse(bad.into_bytes()).is_err());
        // In a company, sharing is no policy at all.
        assert!(crate::groups::policies::policy_parts(&up.policies, GroupKind::Org).is_err());
    }

    #[test]
    fn a_record_by_a_granter_the_named_member_list_did_not_allow_is_refused() {
        let f = Family::new();
        let h = f.history(&["", "everyone", "managers"], None);
        let head = f.at(&h, 3).unwrap();
        let rosters = rosters_on_chain(&head, &Family::served(&h));
        assert_eq!(f.record(&head, &f.member, NODE).unwrap_err().to_string(), SHARING_NOT_ALLOWED);
        // The member signs by hand anyway, naming roster 3 (managers only).
        let statement = share_record_statement(&ShareRecord {
            group_id: GROUP.into(),
            workspace_id: AREA.into(),
            node_id: NODE.into(),
            grantee: f.outsider.user_id.clone(),
            grantee_key_digest: grantee_keys_digest(
                f.outsider_keys().encryption_public_key,
                f.outsider.kem(),
            )
            .unwrap(),
            role: ShareRole::Viewer,
            granter_user_id: f.member.user_id.clone(),
            granter_key_version: 1,
            roster_version: 3,
        })
        .unwrap();
        let (signature, ml_dsa) = sign_with(&f.member.keys, &statement).unwrap();
        let forged =
            SignedShareRecord { statement: encode(&statement), signature, granter_ml_dsa_public_key: ml_dsa };
        let keys = f.outsider_keys();
        let expect = ShareExpect {
            workspace_id: AREA,
            node_id: NODE,
            grantee: &f.outsider.user_id,
            grantee_keys: Some(&keys),
            link_keys: None,
        };
        assert_eq!(
            verify_share_record(&head, &rosters, &forged, &expect).unwrap_err(),
            ShareRecordRefusal::NotAllowed
        );
        // Signed while everyone could share, it still verifies at the head: a share outlives a setting's
        // record, and a key change ends it by the head's setting instead.
        let earlier = f.record(&f.at(&h, 2).unwrap(), &f.member, NODE).unwrap();
        assert!(verify_share_record(&head, &rosters, &earlier, &expect).is_ok());
        // A roster the server made up is not on the chain: the record names no roster then.
        let alone = rosters_on_chain(&head, &[]);
        assert_eq!(
            verify_share_record(&head, &alone, &earlier, &expect).unwrap_err(),
            ShareRecordRefusal::NoRoster
        );
    }

    #[test]
    fn a_record_naming_other_grantee_keys_than_the_share_is_sealed_to_is_refused() {
        let f = Family::new();
        let h = f.history(&["everyone"], None);
        let chain = f.at(&h, 1).unwrap();
        let rosters = rosters_on_chain(&chain, &Family::served(&h));
        let record = f.record(&chain, &f.member, NODE).unwrap();
        let theirs = f.outsider_keys();
        let swapped = GranteeKeys {
            encryption_public_key: decode("k", &f.manager.keys.encryption_public_key, None).unwrap(),
            ..theirs.clone()
        };
        let expect = |keys| ShareExpect {
            workspace_id: AREA,
            node_id: NODE,
            grantee: &f.outsider.user_id,
            grantee_keys: keys,
            link_keys: None,
        };
        assert!(verify_share_record(&chain, &rosters, &record, &expect(Some(&theirs))).is_ok());
        assert_eq!(
            verify_share_record(&chain, &rosters, &record, &expect(Some(&swapped))).unwrap_err(),
            ShareRecordRefusal::Keys
        );
        assert_eq!(
            verify_share_record(&chain, &rosters, &record, &expect(None)).unwrap_err(),
            ShareRecordRefusal::Keys
        );
        // Served beside another item, it vouches for nothing there.
        let elsewhere = ShareExpect { node_id: OTHER_NODE, ..expect(Some(&theirs)) };
        assert_eq!(
            verify_share_record(&chain, &rosters, &record, &elsewhere).unwrap_err(),
            ShareRecordRefusal::OtherItem
        );
    }

    #[test]
    fn only_listed_shares_whose_records_verify_are_carried_and_the_rest_are_ended_and_reported() {
        let f = Family::new();
        let h = f.history(&["everyone", "everyone"], None);
        let chain = f.at(&h, 2).unwrap();
        let rosters = rosters_on_chain(&chain, &Family::served(&h));
        let listed = f.record(&chain, &f.member, NODE).unwrap();
        let unlisted = f.record(&chain, &f.manager, NODE).unwrap();
        let mut tampered = f.record(&chain, &f.manager, OTHER_NODE).unwrap();
        tampered.signature = f.record(&chain, &f.member, OTHER_NODE).unwrap().signature;
        let (_, verified) = list(&chain, &f.manager, None, &[&listed, &unlisted, &tampered]);
        let (_, without) = list(&chain, &f.manager, Some(&verified), &[&listed, &tampered]);
        let items = [
            f.item("listed", NODE, Some(&listed)),
            f.item("unlisted", NODE, Some(&unlisted)),
            f.item("tampered", OTHER_NODE, Some(&tampered)),
            f.item("bare", NODE, None),
        ];
        let report = carry_shares(&chain, &rosters, AREA, Some(&without), None, &items).unwrap();
        assert_eq!(carried(&report), ["listed"]);
        assert_eq!(
            report.ended,
            [
                EndedShare { id: "unlisted".into(), reason: CarryReason::NotListed },
                EndedShare { id: "tampered".into(), reason: CarryReason::Record },
                EndedShare { id: "bare".into(), reason: CarryReason::NoRecord },
            ]
        );
        // No list at all carries nothing.
        let none = carry_shares(&chain, &rosters, AREA, None, None, &items).unwrap();
        assert!(none.carried.is_empty());
    }

    #[test]
    fn a_record_listed_under_another_item_or_recipient_than_its_own_ends() {
        let f = Family::new();
        let h = f.history(&["everyone", "everyone"], None);
        let chain = f.at(&h, 2).unwrap();
        let rosters = rosters_on_chain(&chain, &Family::served(&h));
        let record = f.record(&chain, &f.member, NODE).unwrap();
        let entry = family_list_entry(&record).unwrap();
        let items = [f.item("s", NODE, Some(&record))];
        let judge = |listed_as: FamilyListEntry| {
            let (_, verified) =
                write_family_shares(&chain, AREA, None, &[listed_as], &f.member.user_id, &f.member.keys)
                    .unwrap();
            carry_shares(&chain, &rosters, AREA, Some(&verified), None, &items).unwrap()
        };
        for listed_as in [
            FamilyListEntry { node_id: OTHER_NODE.into(), ..entry.clone() },
            FamilyListEntry { grantee: f.member.user_id.clone(), ..entry.clone() },
        ] {
            assert_eq!(
                judge(listed_as).ended,
                [EndedShare { id: "s".into(), reason: CarryReason::ListMismatch }]
            );
        }
        assert_eq!(carried(&judge(entry)), ["s"]);
    }

    #[test]
    fn a_back_dated_record_from_someone_removed_is_not_carried() {
        let f = Family::new();
        let h = f.history(&["everyone", "everyone", "everyone"], Some(3));
        let before = f.at(&h, 2).unwrap();
        let head = f.at(&h, 3).unwrap();
        let rosters = rosters_on_chain(&head, &Family::served(&h));
        let honest = f.record(&before, &f.member, NODE).unwrap();
        let (_, seen) = list(&before, &f.member, None, &[&honest]);
        let mark = mark_after_read(None, &before.roster, Some(&seen)).unwrap();
        // Removed, they sign a record naming roster 2, when they were in: it verifies, and the list lacks it.
        let forged = f.record(&before, &f.leaver, NODE).unwrap();
        let items = [f.item("honest", NODE, Some(&honest)), f.item("forged", NODE, Some(&forged))];
        let report = carry_shares(&head, &rosters, AREA, Some(&seen), Some(&mark), &items).unwrap();
        assert_eq!(carried(&report), ["honest"]);
        assert_eq!(report.ended, [EndedShare { id: "forged".into(), reason: CarryReason::NotListed }]);
        // Listed in the removal's window, by them while they still held the old key: ended too.
        let (_, late) = list(&before, &f.leaver, Some(&seen), &[&honest, &forged]);
        let report = carry_shares(&head, &rosters, AREA, Some(&late), Some(&mark), &items).unwrap();
        assert_eq!(carried(&report), ["honest"]);
        assert_eq!(
            report.ended,
            [EndedShare { id: "forged".into(), reason: CarryReason::AddedAfterRemoval }]
        );
    }

    #[test]
    fn a_replayed_older_list_is_refused() {
        let f = Family::new();
        let h = f.history(&["everyone", "everyone"], None);
        let chain = f.at(&h, 2).unwrap();
        let rosters = rosters_on_chain(&chain, &Family::served(&h));
        let ended = f.record(&chain, &f.member, NODE).unwrap();
        let (first, one) = list(&chain, &f.member, None, &[&ended]);
        let (_, two) = list(&chain, &f.member, Some(&one), &[]);
        let mark = mark_after_read(None, &chain.roster, Some(&two)).unwrap();
        let items = [f.item("ended", NODE, Some(&ended))];
        let replayed = verify_family_shares(&chain, &rosters, AREA, &first, None).unwrap();
        for list in [Some(&replayed), None] {
            let refused = carry_shares(&chain, &rosters, AREA, list, Some(&mark), &items).unwrap_err();
            assert_eq!(refused.to_string(), OLDER_LIST);
            assert_eq!(
                mark_after_read(Some(&mark), &chain.roster, list).unwrap_err().to_string(),
                OLDER_LIST
            );
        }
        // Another version two, written beside the one seen, is no fresher.
        let (_, rival) = list(&chain, &f.manager, Some(&one), &[&ended]);
        assert_eq!(rival.list.list_version, 2);
        assert_eq!(
            carry_shares(&chain, &rosters, AREA, Some(&rival), Some(&mark), &items).unwrap_err().to_string(),
            OLDER_LIST
        );
        assert!(carry_shares(&chain, &rosters, AREA, Some(&two), Some(&mark), &items)
            .unwrap()
            .carried
            .is_empty());
    }

    #[test]
    fn a_removed_sharer_s_earlier_share_is_carried() {
        let f = Family::new();
        let h = f.history(&["everyone", "everyone", "everyone"], Some(3));
        let before = f.at(&h, 2).unwrap();
        let head = f.at(&h, 3).unwrap();
        let rosters = rosters_on_chain(&head, &Family::served(&h));
        let theirs = f.record(&before, &f.leaver, NODE).unwrap();
        let (_, seen) = list(&before, &f.leaver, None, &[&theirs]);
        let items = [f.item("theirs", NODE, Some(&theirs))];
        let mark = mark_after_read(None, &before.roster, Some(&seen)).unwrap();
        let report = carry_shares(&head, &rosters, AREA, Some(&seen), Some(&mark), &items).unwrap();
        assert_eq!((carried(&report), report.from_removed), (vec!["theirs"], 0));
        // A device that never saw the list carries it too, and says so for the manager to look over.
        let report = carry_shares(&head, &rosters, AREA, Some(&seen), None, &items).unwrap();
        assert_eq!((carried(&report), report.from_removed), (vec!["theirs"], 1));
        // A narrower setting at the head ends it: the family no longer allows what they were.
        let narrowed = f.history(&["everyone", "everyone", "managers"], Some(3));
        let head = f.at(&narrowed, 3).unwrap();
        let report = carry_shares(
            &head,
            &rosters_on_chain(&head, &Family::served(&narrowed)),
            AREA,
            Some(&seen),
            Some(&mark),
            &items,
        );
        assert_eq!(
            report.unwrap().ended,
            [EndedShare { id: "theirs".into(), reason: CarryReason::NotAllowed }]
        );
    }

    /* A share of NODE by `who` to `to`, sealed to their keys, and its item. */
    fn to_person(chain: &AcceptedRosters, who: &Person, to: &Person) -> (SignedShareRecord, CarryItem) {
        let keys = GranteeKeys {
            encryption_public_key: decode("k", &to.keys.encryption_public_key, None).unwrap(),
            kem_public_key: to.kem(),
        };
        let grantee = ShareGrantee::User {
            user_id: to.user_id.clone(),
            encryption_public_key: keys.encryption_public_key.clone(),
            kem_public_key: keys.kem_public_key.clone(),
        };
        let record =
            sign_share_record(chain, AREA, NODE, &grantee, ShareRole::Viewer, &who.user_id, &who.keys)
                .unwrap();
        let item = CarryItem {
            id: to.user_id.clone(),
            node_id: NODE.into(),
            grantee: to.user_id.clone(),
            grantee_keys: Some(keys),
            link_keys: None,
            record: Some(record.clone()),
        };
        (record, item)
    }

    #[test]
    fn one_id_named_twice_refuses_the_node_whichever_entry_verifies() {
        let f = Family::new();
        let h = f.history(&["everyone", "everyone"], None);
        let chain = f.at(&h, 2).unwrap();
        let rosters = rosters_on_chain(&chain, &Family::served(&h));
        let listed = f.record(&chain, &f.member, NODE).unwrap();
        let (_, verified) = list(&chain, &f.member, None, &[&listed]);
        // The server names a second share under the listed one's id, sealed to keys of its choosing.
        let items = [f.item("s", NODE, Some(&listed)), f.item("s", NODE, None)];
        let refused = carry_shares(&chain, &rosters, AREA, Some(&verified), None, &items).unwrap_err();
        assert_eq!(refused.to_string(), DUPLICATE_GRANT);
    }

    #[test]
    fn a_removed_sharer_s_share_is_judged_by_the_records_this_device_saw_never_by_the_added_at_claimed() {
        let f = Family::new();
        let h = f.history(&["everyone", "everyone", "everyone"], Some(3));
        let before = f.at(&h, 2).unwrap();
        let head = f.at(&h, 3).unwrap();
        let rosters = rosters_on_chain(&head, &Family::served(&h));
        let theirs = f.record(&before, &f.leaver, NODE).unwrap();
        let (_, one) = list(&before, &f.member, None, &[]);
        let (_, two) = list(&before, &f.member, Some(&one), &[]);
        let mark = mark_after_read(None, &before.roster, Some(&two)).unwrap();
        // Removed, they still hold the old key: version 3 after the one seen, their entry back-dated to 1.
        let forged = FamilySharesList {
            group_id: GROUP.into(),
            workspace_id: AREA.into(),
            list_version: 3,
            previous_digest: two.digest.clone(),
            writer_user_id: f.leaver.user_id.clone(),
            writer_key_version: 1,
            roster_version: 2,
            entries: vec![FamilyShareEntry {
                digest: digest_of(&theirs),
                added_at: 1,
                node_id: NODE.into(),
                grantee: f.outsider.user_id.clone(),
            }],
        };
        let statement = family_shares_statement(&forged).unwrap();
        let (signature, ml_dsa) = sign_with(&f.leaver.keys, &statement).unwrap();
        let document = json!({ "format": 1, "statement": encode(&statement), "signature": signature, "mlDsaPublicKey": ml_dsa });
        let read = verify_family_shares(&head, &rosters, AREA, &document, None).unwrap();
        let items = [f.item("theirs", NODE, Some(&theirs))];
        let report = carry_shares(&head, &rosters, AREA, Some(&read), Some(&mark), &items).unwrap();
        assert_eq!(
            report.ended,
            [EndedShare { id: "theirs".into(), reason: CarryReason::AddedAfterRemoval }]
        );
    }

    #[test]
    fn a_next_version_that_does_not_follow_the_one_seen_is_refused() {
        let f = Family::new();
        let h = f.history(&["everyone", "everyone"], None);
        let chain = f.at(&h, 2).unwrap();
        let rosters = rosters_on_chain(&chain, &Family::served(&h));
        let record = f.record(&chain, &f.member, NODE).unwrap();
        let (_, one) = list(&chain, &f.member, None, &[&record]);
        let (_, seen) = list(&chain, &f.member, Some(&one), &[]);
        let (_, rival) = list(&chain, &f.manager, Some(&one), &[&record]);
        let (_, forked) = list(&chain, &f.manager, Some(&rival), &[&record]);
        let mark = mark_after_read(None, &chain.roster, Some(&seen)).unwrap();
        let items = [f.item("s", NODE, Some(&record))];
        let refused = carry_shares(&chain, &rosters, AREA, Some(&forked), Some(&mark), &items).unwrap_err();
        assert_eq!(refused.to_string(), UNLINKED_LIST);
        assert_eq!(
            mark_after_read(Some(&mark), &chain.roster, Some(&forked)).unwrap_err().to_string(),
            UNLINKED_LIST
        );
        let (_, next) = list(&chain, &f.member, Some(&seen), &[&record]);
        let report = carry_shares(&chain, &rosters, AREA, Some(&next), Some(&mark), &items).unwrap();
        assert_eq!(carried(&report), ["s"]);
    }

    #[test]
    fn across_versions_never_seen_a_removed_sharer_s_unseen_record_ends_and_a_list_they_wrote_is_refused() {
        let f = Family::new();
        let h = f.history(&["everyone", "everyone", "everyone"], Some(3));
        let before = f.at(&h, 2).unwrap();
        let head = f.at(&h, 3).unwrap();
        let rosters = rosters_on_chain(&head, &Family::served(&h));
        let kept = f.record(&before, &f.leaver, NODE).unwrap();
        let added = f.record(&before, &f.leaver, OTHER_NODE).unwrap();
        let (_, one) = list(&before, &f.member, None, &[&kept]);
        // This device first looked after the removal (roster 3): no row from before it.
        let mark = mark_after_read(None, &head.roster, Some(&one)).unwrap();
        let (_, two) = list(&before, &f.member, Some(&one), &[&kept]);
        let (_, three) = list(&before, &f.member, Some(&two), &[&kept, &added]);
        let items = [f.item("kept", NODE, Some(&kept)), f.item("added", OTHER_NODE, Some(&added))];
        let report = carry_shares(&head, &rosters, AREA, Some(&three), Some(&mark), &items).unwrap();
        assert_eq!((carried(&report), report.from_removed), (vec!["kept"], 1));
        assert_eq!(report.ended, [EndedShare { id: "added".into(), reason: CarryReason::AddedAfterRemoval }]);
        let (_, theirs) = list(&before, &f.leaver, Some(&two), &[&kept]);
        let refused =
            carry_shares(&head, &rosters, AREA, Some(&theirs), Some(&mark), &items[..1]).unwrap_err();
        assert_eq!(refused.to_string(), GAP_WRITER_LEFT);
    }

    #[test]
    fn a_share_made_to_a_member_ends_and_one_made_to_someone_after_they_left_is_carried() {
        // Everyone throughout: the leaver active at 1-2, left at 3-4, back at 5, gone again at 6.
        let f = Family::new();
        let mut h = History { format: 3, ..History::new() };
        h.policies = vec![RosterPolicy { name: "sharing".into(), value: "everyone".into() }];
        for (status, since) in [
            (MemberStatus::Active, 1),
            (MemberStatus::Active, 1),
            (MemberStatus::Left, 3),
            (MemberStatus::Left, 3),
            (MemberStatus::Active, 5),
            (MemberStatus::Left, 6),
        ] {
            h.roster(&f.manager, f.entries(status, since), None);
        }
        let (while_in, after_left) = (f.at(&h, 2).unwrap(), f.at(&h, 3).unwrap());
        let (to_member, member_item) = to_person(&while_in, &f.manager, &f.member);
        let (to_leaver_in, leaver_in_item) = to_person(&while_in, &f.member, &f.leaver);
        let (to_leaver_out, leaver_out_item) = to_person(&after_left, &f.member, &f.leaver);
        let (_, verified) = list(&after_left, &f.member, None, &[&to_member, &to_leaver_in, &to_leaver_out]);
        let judge_on = |head: usize, items: &[CarryItem], on: &VerifiedFamilyShares, served: &[usize]| {
            let head = f.at(&h, head).unwrap();
            let served: Vec<String> = served.iter().map(|v| encode(&h.rosters[v - 1].statement)).collect();
            let rosters = rosters_on_chain(&head, &served);
            carry_shares(&head, &rosters, AREA, Some(on), None, items).unwrap()
        };
        let judge = |head: usize, items: &[CarryItem]| judge_on(head, items, &verified, &[1, 2, 3, 4, 5, 6]);
        let reasons = |report: CarryReport| report.ended.iter().map(|end| end.reason).collect::<Vec<_>>();
        let report = judge(4, &[member_item, leaver_in_item]);
        assert!(report.carried.is_empty());
        assert_eq!(
            report.ended.iter().map(|end| end.reason).collect::<Vec<_>>(),
            [CarryReason::GranteeMember, CarryReason::GranteeMember]
        );
        // Made to the leaver after they left: an outsider's share, carried.
        assert_eq!(judge(4, std::slice::from_ref(&leaver_out_item)).carried.len(), 1);
        // Once they are back in the family, it ends: they open the folder as a member.
        assert_eq!(reasons(judge(5, std::slice::from_ref(&leaver_out_item))), [CarryReason::GranteeMember]);
        // Gone again before this key change: a member since it was made, so not theirs either.
        assert_eq!(reasons(judge(6, std::slice::from_ref(&leaver_out_item))), [CarryReason::GranteeMember]);
        // A member list in between that the server withholds: nothing to judge it by.
        assert_eq!(
            reasons(judge_on(6, std::slice::from_ref(&leaver_out_item), &verified, &[1, 2, 3, 4, 6])),
            [CarryReason::NoRoster]
        );
        // Made after their last departure: an outsider's again, carried.
        let last_left = f.at(&h, 6).unwrap();
        let (to_leaver_last, leaver_last_item) = to_person(&last_left, &f.member, &f.leaver);
        let (_, late) = list(&last_left, &f.member, None, &[&to_leaver_last]);
        assert_eq!(judge_on(6, &[leaver_last_item], &late, &[1, 2, 3, 4, 5, 6]).carried.len(), 1);
    }

    #[test]
    fn narrowing_then_widening_does_not_revive_a_share_and_a_withheld_roster_ends_it() {
        let f = Family::new();
        let h = f.history(&["everyone", "off", "everyone"], None);
        let first = f.at(&h, 1).unwrap();
        let head = f.at(&h, 3).unwrap();
        let record = f.record(&first, &f.member, NODE).unwrap();
        let (_, verified) = list(&first, &f.member, None, &[&record]);
        let items = [f.item("s", NODE, Some(&record))];
        let judge = |served: &[usize]| {
            let served: Vec<String> = served.iter().map(|v| encode(&h.rosters[v - 1].statement)).collect();
            let rosters = rosters_on_chain(&head, &served);
            carry_shares(&head, &rosters, AREA, Some(&verified), None, &items).unwrap().ended
        };
        assert_eq!(judge(&[1, 2, 3]), [EndedShare { id: "s".into(), reason: CarryReason::NotAllowed }]);
        assert_eq!(judge(&[1, 3]), [EndedShare { id: "s".into(), reason: CarryReason::NoRoster }]);
    }

    #[test]
    fn the_mark_keeps_each_list_s_records_within_its_bounds() {
        let f = Family::new();
        let h = f.history(&["everyone", "everyone"], None);
        let chain = f.at(&h, 2).unwrap();
        let record = f.record(&chain, &f.member, NODE).unwrap();
        let (_, one) = list(&chain, &f.member, None, &[&record]);
        let mark = mark_after_read(None, &chain.roster, Some(&one)).unwrap();
        assert_eq!(mark.seen[0].records, Some(vec![digest_of(&record)]));
        let row = |roster_version, records: Vec<String>| SeenList {
            roster_version,
            list_version: roster_version,
            digest: one.digest.clone(),
            records: Some(records),
        };
        let mut digests: Vec<String> =
            (0..2049u32).map(|n| encode(&[&n.to_be_bytes()[2..], &[0u8; 30][..]].concat())).collect();
        digests.sort();
        let mut backwards = digests.clone();
        backwards.reverse();
        assert!(
            check_mark(&FamilySharesMark { seen: vec![row(1, backwards)], document_version: None }).is_err()
        );
        let over = FamilySharesMark {
            seen: vec![row(1, digests.clone()), row(2, digests.clone())],
            document_version: None,
        };
        assert_eq!(check_mark(&over).unwrap_err().to_string(), BAD_MARK);
        // Reading past the bound drops the oldest row's set, never the newest: two lists of
        // 2,049 records do not fit together.
        let full = FamilySharesMark { seen: vec![row(1, digests.clone())], document_version: None };
        check_mark(&full).unwrap();
        let mut big = one.clone();
        big.list.list_version = 2;
        big.list.previous_digest = one.digest.clone();
        big.list.entries = digests
            .iter()
            .map(|d| FamilyShareEntry {
                digest: d.clone(),
                added_at: 2,
                node_id: NODE.into(),
                grantee: f.outsider.user_id.clone(),
            })
            .collect();
        big.digest = digests[0].clone();
        let mark = mark_after_read(Some(&full), &chain.roster, Some(&big)).unwrap();
        assert_eq!(
            mark.seen.iter().map(|row| row.records.as_ref().map(Vec::len)).collect::<Vec<_>>(),
            [None, Some(2049)]
        );
        check_mark(&mark).unwrap();
    }

    #[test]
    fn a_list_reads_only_as_its_writer_signed_it_for_this_folder() {
        let f = Family::new();
        let h = f.history(&["everyone"], None);
        let chain = f.at(&h, 1).unwrap();
        let rosters = rosters_on_chain(&chain, &Family::served(&h));
        let record = f.record(&chain, &f.member, NODE).unwrap();
        let (document, verified) = list(&chain, &f.member, None, &[&record]);
        assert_eq!(verify_family_shares(&chain, &rosters, AREA, &document, Some(1)).unwrap(), verified);
        let refused = |document: &Value, workspace_id: &str| {
            verify_family_shares(&chain, &rosters, workspace_id, document, None).unwrap_err().to_string()
        };
        assert_eq!(refused(&document, OTHER_NODE), FAMILY_SHARES_UNCHECKED);
        let mut other_key = document.clone();
        other_key["mlDsaPublicKey"] = json!(f.manager.keys.ml_dsa_public_key.clone().unwrap());
        assert_eq!(refused(&other_key, AREA), FAMILY_SHARES_UNCHECKED);
        let (emptied, _) = list(&chain, &f.member, Some(&verified), &[]);
        let mut dropped = emptied.clone();
        dropped["statement"] = document["statement"].clone();
        assert_eq!(refused(&dropped, AREA), FAMILY_SHARES_UNCHECKED);
        // Someone outside the family keeps no list.
        let outsider = write_family_shares(&chain, AREA, None, &[], &f.outsider.user_id, &f.outsider.keys);
        assert_eq!(outsider.unwrap_err().to_string(), ONLY_MEMBERS);
    }

    #[test]
    fn the_list_merges_three_ways() {
        let at = |d: &str| FamilyListEntry { digest: d.into(), node_id: NODE.into(), grantee: "g".into() };
        let s = |list: &[&str]| list.iter().map(|d| at(d)).collect::<Vec<_>>();
        assert_eq!(
            family_shares_merge(s(&["a", "b"]), s(&["b", "c"]), s(&["a", "b", "d"])),
            s(&["b", "c", "d"])
        );
        // Their removal stands when this writer kept it untouched.
        assert_eq!(family_shares_merge(s(&["a"]), s(&["a"]), s(&[])), s(&[]));
        // Their entry for a digest stands; one this writer added comes with its own item.
        let linked =
            FamilyListEntry { digest: "e".into(), node_id: OTHER_NODE.into(), grantee: "link:x".into() };
        assert_eq!(family_shares_merge(vec![], vec![linked.clone()], s(&["b"])), vec![at("b"), linked]);
    }
}
