//! The roster calls a family manager sends from a phone (groups 1d, Core 5a:
//! docs/groups-mobile-plan.md), the twin of the worker's `groupStage` for the
//! admission and role changes, `groupOpenSeal`, `groupJoinCode`
//! (`packages/crypto/src/groups/session-groups.ts`), and of the outbox's reading and
//! answer table (`packages/crypto/src/groups/outbox.ts`, which
//! `apps/web/src/lib/groups/outbox.ts` drives).
//!
//! - A call is built on the family's committed chain only (the one
//!   [`AreaLedger::accept_served`] committed from what the server served),
//!   signed once with the group key's seed this device opened
//!   ([`AreaLedger::open_group_key`]) and the account's open identity, and
//!   accepted as a **staged chain**: acceptance itself, continuing the
//!   committed chain's cache with the call's own roster (and succession), so
//!   only a roster every device holding the chain would take is ever sent.
//!   The staged chain seals and grants for that call, and nothing else: it is
//!   never committed, never cached, never a mark, never handed to the app.
//! - Every key the call needs is the ledger's: the seed, the areas' keys at
//!   their write version and their id seeds (as [`AreaLedger::open_area`]
//!   holds them), the identity's private halves (opened from the envelope
//!   under the account root [`AreaLedger::open_account`] holds). No key
//!   crosses the FFI.
//! - The result is a [`StagedCall`]: the JSON body to send, and the outbox
//!   entry sealed under the device store key, which the app keeps **before**
//!   the first send and sends again, byte for byte, until a definite answer
//!   (F7: [`outbox_step`]). [`AreaLedger::outbox_open`] reads it back after a
//!   lock or a relaunch.
//!
//! Removal, a folder's key replacement and deletion, the previous-root repair
//! (Core 5b) and a new family folder ([`AreaLedger::area_create_body`]) are
//! built in `removal.rs` over the same staging. Not here: a family's creation.

use crate::account::consent::{served_keys_of, NOT_OWN_IDENTITY};
use crate::account::device_record::{open_bytes, seal_bytes, OPEN_IDENTITY, RECORD_UNREADABLE};
use crate::account::identity::{IdentityEnvelope, IdentityKeys, PublicIdentity, ServedKeys};
use crate::account::identity_v3::{own_identity_open, IdentityLink};
use crate::drive::drive::{
    metadata_seal_with, node_wrap_checked, MetadataContext, NodeKeyContext, NodeMetadata,
};
use crate::groups::area_ledger::{
    area_write_version_of, AreaLedger, CallState, HeldArea, NOT_THIS_ACCOUNT, NO_ACCOUNT, NO_CHAIN,
};
use crate::groups::group_trust::{
    accept_rosters, fold_in_entry, roster_after, roster_entry_new, AcceptedRosters, OwnIdentities,
    RosterChain,
};
use crate::groups::groups::{
    area_grant_seal, group_key_open, group_key_seal, group_public_key_of, group_succession_sign,
    member_recipient, parse_roster, roster_digest, roster_sign_as, AreaGrantContext, AreaKey,
    GroupKeySealContext, GroupKeySet, GroupKeySuccession, GroupRole, MemberStatus, RosterMember,
    SignedGroupStatement, SignerHistory,
};
use crate::groups::invitation::{
    invited_roles_on, sign_invitation, AdmitInvitation, GroupInvitation, SignedInvitation,
};
use crate::groups::join::{admitted_at, code_at};
use crate::groups::ledger_settings::ContactPin;
use crate::groups::policies::{changed_policies, next_policies, stand_in_of};
use crate::primitives::bytes::{decode, encode, random};
use crate::primitives::canonical::uuid;
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::ids::{new_id, IdKind, NewId};
use crate::primitives::signatures::digest as sha256_base64url;
use crate::primitives::signatures::{metadata_sign_with, MetadataStatement};
use crate::trust::contacts::{pin_verified, same_key_digest};
use crate::NodeKind;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::Arc;
use zeroize::Zeroizing;

/* The worker's words for RosterCall::OpenFoldersFirst (unreachable here: stage answers it first). */
const NOT_OPENED: &str = "Open every family folder first.";
/* The same words, for the ledger's rotation root key. */
pub(crate) const NOT_OPENED_FOLDERS: &str = NOT_OPENED;
/// A role change that would leave nobody active holding `billing`.
pub const ORGANIZER_FIRST: &str = "Make someone else the organizer first.";
/// Someone without `members` asked for a roster call: nothing is signed.
pub const NOT_MANAGER: &str = "Only someone who manages the family can change its members.";
/// An admission for someone this account holds no contact pin of (their words never checked).
pub const NOT_CHECKED: &str = "Check their words first.";
/// An admission naming a role of its own: the roles an admission gives come only from the
/// inviter's signed invitation, checked on the committed chain ([`AdmitInvitation`],
/// docs/groups-design.md 3.2), never from the caller or the server's word. The worker's
/// `groupStage` twin.
pub const ADMIT_AS_MEMBER: &str = "Let them in first. Roles are given afterwards.";
/// A policy change that changes nothing.
pub const SETTINGS_UNCHANGED: &str = "That doesn’t change the family’s settings.";
/// A role change that changes nothing (a grant to a holder, a take from a non-holder).
pub const UNCHANGED: &str = "That doesn’t change their roles.";
/// Taking `members` from oneself: the succession must be signed by someone who keeps it.
pub const SELF_TAKE: &str = "Ask another manager to take this role from you.";
const ALREADY_IN: &str = "This person is in the family already.";
const NOT_THE_PINNED_KEYS: &str = "These are not the keys whose words were checked.";
const NOT_IN: &str = "This person is not in the family now.";
const KEYS_MISSING: &str = "HushOS couldn’t load everyone’s keys. Try again.";
const ONE_AT_A_TIME: &str = "Give one person the role at a time.";
const NOT_FOLLOWING: &str = "This change does not follow the family’s member list.";
const KEY_NOT_TAKEN: &str = "The family’s new key would not be taken.";
const SUCCESSION_WITH_IT: &str = "The family’s key must be replaced in the same change.";
const STALE_ENTRY: &str =
    "Your entry on the family’s member list is not your current keys. Fold in your new keys first.";
const NOT_THE_STAND_IN: &str = "You aren’t the stand-in for this family.";
const NOT_THE_LISTED_KEYS: &str = "The family’s member list names other keys of yours.";
const EARLIER_KEYS_NEEDED: &str = "Your earlier keys are needed to sign this. Unlock again and retry.";
/* The worker's words for RosterCall::OpenKeyFirst, where there is no other answer to give. */
const NO_SEED: &str = "Open the family’s key first.";
const TOO_MANY_AT_ONCE: &str = "Too many people to fold in at once. Try again.";
/// Nobody's keys are other ones than the member list names, and nobody left: there is nothing to sign.
pub const KEYS_UNCHANGED: &str = "Everyone’s keys are up to date.";
const NOT_ACTIVE: &str = "Areas are granted only to active members.";
/// An outbox entry that opened but is not one (the web's `isEntry` refuses it, and deletes it).
const NOT_AN_ENTRY: &str = "This saved change can’t be read on this device.";
/// `outbox_open` for another account than the one unlocked: an app's mistake, never a deletion.
const OTHER_ACCOUNT: &str = "This saved change belongs to another account.";
/* The roster format this core writes, as the worker's ROSTER_FORMAT (docs/groups-design.md 2.10). */
const ROSTER_FORMAT: u8 = 2;
const OUTBOX: &str = "outbox";
/* Route 22's cap on grants in one call (MAX_GRANTS_PER_CALL in @hushos/groups/protocol). */
const MAX_GRANTS_PER_CALL: usize = 256;

/*
 * The grants of a roster call's new keys it carries, chosen before any is sealed. Route 22's cap holds for a roster
 * call too: owed more than fit, the call carries a full 256 and the device that sent it fills the rest on route 22 once
 * it lands (docs/groups-server.md, grants owed); route 3 lists them as `due.grants`. This account's own go first
 * (route 22 refuses a grant to oneself), then the rest as built; a call that fits keeps the order built. The worker's
 * twin is partsOf.
 */
fn carried<T>(owed: Vec<T>, mine: impl Fn(&T) -> bool) -> Vec<T> {
    if owed.len() <= MAX_GRANTS_PER_CALL {
        return owed;
    }
    let (mut first, rest): (Vec<T>, Vec<T>) = owed.into_iter().partition(|grant| mine(grant));
    first.extend(rest);
    first.truncate(MAX_GRANTS_PER_CALL);
    first
}

/* Types ------------------------------------------------------------------- */

/// A group key seal as route 8 serves it to this account.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ServedKeySeal {
    pub group_key_version: u64,
    pub holder_key_version: u64,
    pub sealer_user_id: String,
    pub roster_version: u64,
    pub roster_digest: String,
    pub envelope: Vec<u8>,
}

/// Where a roster call goes (the web's `ChainRoute`): route 1 (`Create`), 7
/// (`Rosters`), 17 (`Admit`), 18 (`Member`), 19 (`Remove`), 21 (`Areas`), 24
/// (`Rotation`) and 30 (`Delete`). This core builds every one but `Create`;
/// every route reads back from an outbox entry.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum ChainRoute {
    Create,
    Rosters,
    Admit {
        user_id: String,
    },
    Member {
        user_id: String,
    },
    /// `ends_lapsed`: the lapsed plans (ids) the remover confirmed end, sent with the call.
    Remove {
        user_id: String,
        ends_lapsed: Vec<String>,
    },
    Areas,
    Rotation {
        workspace_id: String,
    },
    Delete {
        workspace_id: String,
    },
}

/// A signed roster call: `body`, the JSON to send to `route`, and `entry`,
/// the outbox entry sealed under the device store key. Keep `entry` (by
/// `outbox_id`) before the first send; send `body` again, unchanged, after
/// any answer [`outbox_step`] calls `Resend`; drop the entry on a definite one.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct StagedCall {
    pub outbox_id: String,
    pub route: ChainRoute,
    pub body: String,
    pub entry: String,
    /// The workspace documents a rotation could not open and carried on empty (Core 5b): said, never silent.
    pub replaced: Vec<ReplacedDocument>,
    /// What each rotated folder's root did with its shares and links (docs/family-sharing-design.md 3).
    #[cfg_attr(feature = "uniffi", uniffi(default = []))]
    pub carries: Vec<FamilyCarryReport>,
    /// The folders' lists of their links that were opened for this.
    #[cfg_attr(feature = "uniffi", uniffi(default = []))]
    pub links_read: Vec<LinksRead>,
}

/// What a roster call builder answers: the signed call, or what this device
/// must do first (then build it again). Refusals the person reads (someone
/// already in, keys not checked, the last organizer) are errors.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum RosterCall {
    /// Keep `call.entry`, then send `call.body`.
    Staged { call: StagedCall },
    /// No member list is committed for the family here, or another was
    /// committed while this was signed: sync the family, then build it again.
    SyncFirst,
    /// The family's group key is not open here: fetch route 8, open it with
    /// [`AreaLedger::open_group_key`], then build it again.
    OpenKeyFirst,
    /// A live family folder is not open here (an admission grants each one's
    /// key): open them with [`AreaLedger::open_area`], then build it again.
    OpenFoldersFirst,
    /// These members' served keys are other ones than the list names, and no
    /// signed link leads to them ([`AreaLedger::new_keys_body`]): a manager
    /// lets them back in with Continue first. Nothing was signed.
    NeedsCheck { user_ids: Vec<String> },
}

/// A member's identity and links as route 6 serves them, for [`AreaLedger::new_keys_body`].
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct MemberKeys {
    pub user_id: String,
    pub identity: PublicIdentity,
    pub links: Vec<IdentityLink>,
}

/// What a person was told waits behind one link that takes files, in a folder they delete (the web's `WaitingTold`):
/// how many files, and when the last of them came. `until` is the server's own text, to the microsecond: never made
/// into a date and back, which the server refuses.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct WaitingTold {
    pub link_id: String,
    pub files: u32,
    pub until: String,
}

/// What a removal's own list takes beside the removal ([`AreaLedger::removal_body`]):
/// `left`, whoever left and isn't marked so yet (route 3's `due.markLeft`), and
/// everyone else's new keys, as [`AreaLedger::new_keys_body`] takes them.
#[derive(Debug, Clone, Default)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct AlsoOnList {
    pub left: Vec<String>,
    pub members: Vec<MemberKeys>,
    pub history: Vec<IdentityEnvelope>,
}

/// What [`AreaLedger::invitation_sign`] answers.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum InvitationSigned {
    /// Send `invitation` with route 11, under the id it was signed for.
    Signed { invitation: SignedInvitation },
    /// No member list is committed for the family here: sync it, then ask again.
    SyncFirst,
}

/// Granting or taking away `members` ([`AreaLedger::roles_body`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum MembersRole {
    /// The current group key is sealed to them in the same call.
    Grant,
    /// The group key is replaced in the same call (a succession), and the new
    /// one sealed to every holder who remains.
    Take,
}

/// One of the organizer handover's two calls ([`AreaLedger::handover_body`]),
/// as the web hands over: first `billing` to another active member, then,
/// once that landed and the family was synced, the caller lets go of it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum Handover {
    To { user_id: String },
    StepDown,
}

/// The join code an admin reads out to someone they let in
/// ([`AreaLedger::member_join_code`]).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum MemberJoinCode {
    /// Their entry on the roster that let them in names exactly the keys of
    /// the admin's contact pin of them: read these twelve words out.
    Code { roster_version: u64, code: Vec<String> },
    /// They were let in at `roster_version` with other keys than the admin's
    /// pin of them holds (someone else let them in, or their account changed):
    /// no code is given; check their words again.
    OtherKeys { roster_version: u64 },
    /// The committed chain has no active entry for them at its head: sync
    /// once more (the admission may have landed since), then say not yet.
    NotAdmitted,
    /// No member list is committed for the family here: sync it, then ask again.
    SyncFirst,
    /// The settings this account opened hold no contact pin of them (their
    /// words never checked here): no code; check their words first.
    NotPinned,
}

/// Why an outbox entry is kept but not sent ([`OutboxCall::Hold`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum OutboxHold {
    /// An earlier web version's admission held back until its join code was
    /// typed: never sent; drop it, and let the person in again.
    AwaitingCheck,
    /// An admission sealed to other keys than the admin's pin of the person
    /// holds now (or with no pin given): never sent; the admin drops it
    /// knowingly, then lets them in again over their checked keys.
    OtherKeys,
    /// A creation the server stored whose first acceptance has not written
    /// the record and the pin yet (the web's `committed`; creations are not
    /// this core's yet).
    Committed,
}

/// An outbox entry read back ([`AreaLedger::outbox_open`]).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum OutboxCall {
    /// Send `body` to `route`: the very bytes the call was signed as.
    Send { outbox_id: String, route: ChainRoute, body: String },
    /// Kept, never sent (no body: nothing to send).
    Hold { outbox_id: String, route: ChainRoute, reason: OutboxHold },
    /// The family's committed chain already holds the call's roster: it
    /// landed (this device's earlier send, or a resend another answered).
    /// Drop the entry; nothing is sent.
    Landed { outbox_id: String, route: ChainRoute },
    /// The committed chain moved off the roster the call was built on without
    /// it: it can never land. Drop the entry, and build it again over the new
    /// head only if it still applies.
    Superseded { outbox_id: String, route: ChainRoute },
}

/// A grant owed on the committed chain, as route 3's `due.grants` or a 409
/// `grants-due`'s `missing` names it, with the grantee's ML-KEM key as route
/// 6 serves it (checked against their entry when sealed).
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct OwedGrant {
    pub workspace_id: String,
    pub user_id: String,
    pub kem_public_key: String,
}

/// Route 22's body for one family folder: post `body` to
/// `/groups/:id/areas/:workspace_id/grants`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct GrantsRequest {
    pub workspace_id: String,
    pub body: String,
}

/// What [`AreaLedger::grants_body`] answers.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum GrantsCall {
    /// Post each request in order, then send the kept call that met
    /// `grants-due` again, byte for byte.
    Grants { requests: Vec<GrantsRequest> },
    /// No member list is committed for the family here, or another was
    /// committed while these were sealed: sync, then ask again.
    SyncFirst,
    /// A folder named is not open here: open it, then ask again.
    OpenFoldersFirst,
}

/// What one answer to a roster call means for its outbox entry (F7; the
/// worker's outbox table in `packages/crypto/src/groups/outbox.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum OutboxStep {
    /// 2xx, a replay of a stored call included: drop the entry, then sync.
    Landed,
    /// No definite answer (no answer, a 5xx, a 4xx without a code, any 4xx
    /// `signed-out` or `rate-limited`): keep the entry, send the same bytes
    /// again. A 4xx with any other code is a refusal, whatever its status.
    Resend,
    /// 409 `grants-due`: send the grants route 22 asks for, then the same bytes.
    SendGrants,
    /// 409 `rotating`, `epoch-stale`, `root-moved`, `document-stale`: rebuild
    /// the call's rotations with the same roster (Core 5b), then send again.
    Rebuild,
    /// 409 `stale`: another roster won at that version. Drop it, sync, and
    /// build it again over the winner only if it still applies.
    Stale,
    /// 409 `members-changed` or `left-due`: drop it, never resend; sync and
    /// build again (after marking the departed left, for `left-due`).
    MembershipMoved,
    /// Any other refusal with a code: final for these bytes. Drop it, and say
    /// the server's sentence; sync after `forbidden`.
    Refused,
    /// 404 `not-member`: the only answer that wipes the family from this device.
    Wiped,
}

/* The answer table --------------------------------------------------------- */

/// What an answer to a roster call means (F7, docs/groups-server.md 6):
/// `status` is the HTTP status (0 when no answer came back), `code` the
/// refusal's code when the server gave one. Only a definite answer moves an
/// entry on; everything else is [`OutboxStep::Resend`] of the same bytes.
///
/// ```
/// use hushos_core::{outbox_step, OutboxStep};
/// assert_eq!(outbox_step(201, None), OutboxStep::Landed);
/// assert_eq!(outbox_step(0, None), OutboxStep::Resend);
/// assert_eq!(outbox_step(503, Some("unavailable".into())), OutboxStep::Resend);
/// assert_eq!(outbox_step(429, Some("rate-limited".into())), OutboxStep::Resend);
/// assert_eq!(outbox_step(409, Some("stale".into())), OutboxStep::Stale);
/// assert_eq!(outbox_step(409, Some("grants-due".into())), OutboxStep::SendGrants);
/// assert_eq!(outbox_step(404, Some("not-member".into())), OutboxStep::Wiped);
/// // A 404 that is not `not-member` never wipes anything: final for these bytes.
/// assert_eq!(outbox_step(404, Some("not-found".into())), OutboxStep::Refused);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn outbox_step(status: u16, code: Option<String>) -> OutboxStep {
    if (200..300).contains(&status) {
        return OutboxStep::Landed;
    }
    let code = code.as_deref();
    if status == 404 && code == Some("not-member") {
        return OutboxStep::Wiped;
    }
    // A refusal: a 4xx with a code, but not the session's or the rate limiter's.
    let refusal = (400..500).contains(&status) && !matches!(code, None | Some("signed-out" | "rate-limited"));
    if !refusal {
        return OutboxStep::Resend;
    }
    match code.unwrap_or_default() {
        "grants-due" => OutboxStep::SendGrants,
        "rotating" | "epoch-stale" | "root-moved" | "document-stale" => OutboxStep::Rebuild,
        "stale" => OutboxStep::Stale,
        "members-changed" | "left-due" => OutboxStep::MembershipMoved,
        _ => OutboxStep::Refused,
    }
}

/* The outbox entry --------------------------------------------------------- */

fn route_json(route: &ChainRoute) -> Value {
    match route {
        ChainRoute::Create => json!({ "kind": "create" }),
        ChainRoute::Rosters => json!({ "kind": "rosters" }),
        ChainRoute::Admit { user_id } => json!({ "kind": "admit", "userId": user_id }),
        ChainRoute::Member { user_id } => json!({ "kind": "member", "userId": user_id }),
        ChainRoute::Remove { user_id, ends_lapsed } if ends_lapsed.is_empty() => {
            json!({ "kind": "remove", "userId": user_id })
        }
        ChainRoute::Remove { user_id, ends_lapsed } => {
            json!({ "kind": "remove", "userId": user_id, "endsLapsed": ends_lapsed })
        }
        ChainRoute::Areas => json!({ "kind": "areas" }),
        ChainRoute::Rotation { workspace_id } => json!({ "kind": "rotation", "workspaceId": workspace_id }),
        ChainRoute::Delete { workspace_id } => json!({ "kind": "delete", "workspaceId": workspace_id }),
    }
}

/* A route as an entry holds it; none for anything else (the entry is then no entry). */
fn route_of(value: &Value) -> Option<ChainRoute> {
    let id = |key: &str| -> Option<String> {
        let text = value.get(key)?.as_str()?;
        uuid(text, key).ok().map(str::to_string)
    };
    Some(match value.get("kind")?.as_str()? {
        "create" => ChainRoute::Create,
        "rosters" => ChainRoute::Rosters,
        "admit" => ChainRoute::Admit { user_id: id("userId")? },
        "member" => ChainRoute::Member { user_id: id("userId")? },
        "remove" => ChainRoute::Remove {
            user_id: id("userId")?,
            // Absent is none; anything there must be a list of strings, or the entry is no entry.
            ends_lapsed: match value.get("endsLapsed") {
                None => vec![],
                Some(list) => list
                    .as_array()?
                    .iter()
                    .map(|id| id.as_str().map(str::to_string))
                    .collect::<Option<Vec<String>>>()?,
            },
        },
        "areas" => ChainRoute::Areas,
        "rotation" => ChainRoute::Rotation { workspace_id: id("workspaceId")? },
        "delete" => ChainRoute::Delete { workspace_id: id("workspaceId")? },
        _ => return None,
    })
}

/*
 * An outbox entry's JSON as this core writes it: the web's `OutboxEntry`
 * version 1 (`stagedEnvelope` empty: nothing a Core 5a resend needs is
 * secret; `state` ready; `joinCode` none), with the body as the exact text
 * sent, and the head the call was built on and its own roster by digest.
 */
fn entry_json(
    outbox_id: &str,
    group_id: &str,
    route: &ChainRoute,
    body: &str,
    admits: Option<(&str, &str)>,
    digests: (&str, &str),
) -> Value {
    let mut entry = json!({
        "v": 1,
        "id": outbox_id,
        "groupId": group_id,
        "route": route_json(route),
        "body": body,
        "previousRosterDigest": digests.0,
        "rosterDigest": digests.1,
        "stagedEnvelope": "",
        "state": "ready",
        "attempts": 0,
        "joinCode": null,
    });
    if let Some((user_id, keys)) = admits {
        entry["admits"] = json!({ "userId": user_id, "keys": keys });
    }
    entry
}

/*
 * The keys a kept admission was staged over, as its `admits` names them
 * (packages/crypto's admittedKeys): `keys`, their key commitment, when the
 * entry carries it; else an older entry's `fingerprint`, which is the key
 * commitment exactly when the pin it came from held them. `keys` present but
 * not a string is none, never a fall back to `fingerprint`.
 */
pub(crate) fn admitted_keys(admits: &serde_json::Map<String, Value>) -> Option<&str> {
    match admits.get("keys") {
        Some(keys) => keys.as_str(),
        None => admits.get("fingerprint")?.as_str(),
    }
}

/* A contact pin's key commitment ([`crate::key_commitment`]), from the fields the ledger reads. */
fn pin_commitment(pin: &crate::groups::ledger_settings::ContactPin) -> Option<String> {
    crate::key_commitment(crate::PinKeys {
        key_version: None,
        encryption_public_key: pin.encryption_public_key.clone()?,
        signing_public_key: pin.signing_public_key.clone()?,
        ml_dsa_public_key_hash: pin.ml_dsa_public_key_hash.clone(),
        kem_public_key_hash: pin.kem_public_key_hash.clone(),
        fingerprint: String::new(),
        only_version2: vec![],
    })
}

/* What the reader is given beside the entry: its id, the admin's pin of an admission's person, the committed head. */
struct Reading<'a> {
    id: Option<&'a str>,
    pin: &'a dyn Fn(&str) -> Option<(String, String)>,
    /* The committed chain's roster digests, version 1 first; none without one. */
    head: Option<&'a [String]>,
}

/// An outbox entry's JSON as the reader takes it, for the shared fixtures and
/// the fuzz targets: what [`AreaLedger::outbox_open`] answers for `value`
/// (opened from the device store) in `group_id`, kept under `id` (none: any),
/// with the admin's pin of an admission's person (`pin`: their user id and
/// its key commitment) and the committed chain's roster digests (`head`). `None`:
/// not an entry (deleted, and counted as lost).
#[cfg(feature = "fixtures")]
#[doc(hidden)]
pub fn outbox_entry_read(
    value: &Value,
    group_id: &str,
    id: Option<&str>,
    pin: Option<(&str, &str)>,
    head: Option<&[String]>,
) -> Option<OutboxCall> {
    let pin = pin.map(|(user, print)| (user.to_string(), print.to_string()));
    let lookup = move |_: &str| pin.clone();
    entry_read(value, group_id, &Reading { id, pin: &lookup, head })
}

/// An outbox entry as [`AreaLedger::outbox_open`] seals its JSON, for the
/// shared fixtures: any value, in any family, under `account_key`.
#[cfg(feature = "fixtures")]
#[doc(hidden)]
pub fn outbox_entry_seal(
    account_key: &[u8],
    user_id: &str,
    group_id: &str,
    value: &Value,
) -> CoreResult<String> {
    crate::account::device_record::device_store_seal_value(account_key, user_id, group_id, OUTBOX, value)
}

/* A body as an entry holds it: this core's exact text (a JSON object), or the web's object. */
fn body_text(value: &Value) -> Option<String> {
    match value {
        Value::Object(_) => Some(value.to_string()),
        Value::String(text) => {
            serde_json::from_str::<Value>(text).ok().filter(Value::is_object).map(|_| text.clone())
        }
        _ => None,
    }
}

fn entry_read(value: &Value, group_id: &str, reading: &Reading<'_>) -> Option<OutboxCall> {
    // The web's isEntry, field by field in its order: version, id, family, staged envelope, state,
    // body; then the route this core needs to send it.
    let entry = value.as_object()?;
    // `1`, `1.0` and `1e0` alike, as JavaScript's `=== 1` reads them.
    if entry.get("v").and_then(Value::as_f64) != Some(1.0) {
        return None;
    }
    let outbox_id = entry.get("id")?.as_str().filter(|id| !id.is_empty())?;
    // The kept id compared without ASCII case, as user ids are.
    if reading.id.is_some_and(|id| !id.eq_ignore_ascii_case(outbox_id)) {
        return None;
    }
    if entry.get("groupId")?.as_str()? != group_id {
        return None;
    }
    entry.get("stagedEnvelope")?.as_str()?;
    let state = entry.get("state")?.as_str()?;
    if !["awaiting-check", "ready", "committed"].contains(&state) {
        return None;
    }
    let body = body_text(entry.get("body")?)?;
    let route = route_of(entry.get("route")?)?;
    let outbox_id = outbox_id.to_string();
    let hold = |reason| Some(OutboxCall::Hold { outbox_id: outbox_id.clone(), route: route.clone(), reason });
    if state == "awaiting-check" {
        return hold(OutboxHold::AwaitingCheck);
    }
    // Answered here when the committed chain says so: it landed, or it can never.
    let digest = |key: &str| entry.get(key).and_then(Value::as_str).filter(|d| !d.is_empty());
    if let (Some(head), Some(previous), Some(own)) =
        (reading.head, digest("previousRosterDigest"), digest("rosterDigest"))
    {
        if head.iter().any(|at| at == own) {
            return Some(OutboxCall::Landed { outbox_id, route });
        }
        // Superseded only when the chain passed through the head it was built on and moved on: a
        // head that never held it (another history, a cut) says nothing, and the bytes go.
        if head.iter().any(|at| at == previous) && head.last().map(String::as_str) != Some(previous) {
            return Some(OutboxCall::Superseded { outbox_id, route });
        }
    }
    // An admission goes only to the keys the admin's pin of the person holds now, told by their
    // key commitment: every first-seen pin's fingerprint is "".
    if let ChainRoute::Admit { user_id } = &route {
        let admits = entry.get("admits").and_then(Value::as_object);
        let kept = admits.and_then(|at| Some((at.get("userId")?.as_str()?, admitted_keys(at)?)));
        let pin = (reading.pin)(user_id);
        let same = matches!((kept, pin.as_ref()), (Some((kept_user, kept_keys)), Some((user, keys)))
            if kept_user == user_id && user == user_id && !keys.is_empty() && kept_keys == keys);
        if !same {
            return hold(OutboxHold::OtherKeys);
        }
    }
    if state == "committed" {
        return hold(OutboxHold::Committed);
    }
    Some(OutboxCall::Send { outbox_id, route, body })
}

/* Wires ------------------------------------------------------------------- */

fn statement_wire(signed: &SignedGroupStatement) -> Value {
    json!({
        "statement": encode(&signed.statement),
        "signature": { "ed25519": encode(&signed.signature.ed25519), "mlDsa": encode(&signed.signature.ml_dsa) },
        "signerSignature": encode(&signed.signer_signature),
    })
}

/* What a call is built from: the account, its identity opened, and the family as the ledger holds it. */
struct Caller {
    me: OwnIdentities,
    keys: IdentityKeys,
    served: ServedKeys,
    state: CallState,
    chain: Arc<AcceptedRosters>,
    seed: Option<Zeroizing<Vec<u8>>>,
}

/* The change a call makes to the roster (one per call, moved straight in: its size does not matter). */
#[allow(clippy::large_enum_variant)]
enum Change {
    Admit {
        user_id: String,
        served: PublicIdentity,
        roles: Vec<GroupRole>,
        invitation: Option<AdmitInvitation>,
    },
    Roles {
        user_id: String,
        roles: fn(&[GroupRole]) -> Vec<GroupRole>,
    },
    /* `account_key_version`: the account key's version, which each rotation's self-grant names. */
    Remove {
        user_id: String,
        ends_lapsed: Vec<String>,
        also: AlsoOnList,
        rotations: Vec<AreaRotation>,
        account_key_version: u64,
    },
    MarkLeft {
        user_ids: Vec<String>,
        rotations: Vec<AreaRotation>,
        account_key_version: u64,
    },
    /* Members' new keys taken into their entries, and in the same roster the departed (`left`) marked left. */
    NewKeys {
        members: Vec<MemberKeys>,
        history: Vec<IdentityEnvelope>,
        continued: Vec<String>,
        left: Vec<String>,
        rotations: Vec<AreaRotation>,
        account_key_version: u64,
    },
    Rotate {
        rotation: AreaRotation,
        account_key_version: u64,
    },
    Retire {
        workspace_id: String,
        waiting: Option<Vec<WaitingTold>>,
    },
    /* A new family folder named `name` (checked); `account_key_version` names its self-grant. */
    Create {
        name: String,
        account_key_version: u64,
    },
    /* The family's policies changed by name (docs/family-sharing-design.md 1). */
    Policies {
        policies: HashMap<String, String>,
    },
}

fn with_role(roles: &[GroupRole], role: GroupRole, on: bool) -> Vec<GroupRole> {
    let mut out: Vec<GroupRole> = roles.iter().copied().filter(|at| *at != role).collect();
    if on {
        out.push(role);
    }
    out.sort();
    out
}

/* Whether an entry names exactly these keys: X25519, Ed25519 and the ML-DSA key by digest (the worker's entryNames). */
fn entry_names(entry: Option<&RosterMember>, keys: &ServedKeys) -> bool {
    let Some(entry) = entry else { return false };
    let digest = decode("mlDsaPublicKey", &keys.ml_dsa_public_key, None).map(|key| sha256_base64url(&key));
    entry.encryption_public_key == keys.encryption_public_key
        && entry.signing_public_key == keys.signing_public_key
        && digest.is_ok_and(|digest| digest == entry.ml_dsa_public_key_digest)
}

/* Whether an entry names exactly the keys a contact pin holds, the lattice keys by digest (the worker's entryIsPin). */
fn entry_is_pin(entry: Option<&RosterMember>, pin: &ContactPin) -> bool {
    entry.is_some_and(|entry| {
        pin.encryption_public_key.as_ref() == Some(&entry.encryption_public_key)
            && pin.signing_public_key.as_ref() == Some(&entry.signing_public_key)
            && same_key_digest(pin.ml_dsa_public_key_hash.clone(), entry.ml_dsa_public_key_digest.clone())
            && same_key_digest(pin.kem_public_key_hash.clone(), entry.kem_public_key_digest.clone())
    })
}

/* Every identity's ML-DSA key by its SHA-256, as acceptance takes signers' keys. */
fn ml_dsa_keys_of(identities: &[ServedKeys]) -> HashMap<String, String> {
    identities
        .iter()
        .filter_map(|keys| {
            let key = decode("mlDsaPublicKey", &keys.ml_dsa_public_key, None).ok()?;
            Some((sha256_base64url(&key), keys.ml_dsa_public_key.clone()))
        })
        .collect()
}

/*
 * A new family folder's root (the worker's newRoot): a folder at key epoch 1 under the area key at
 * version 1, its id from a fresh seed in the folder, named in a sealed record, signed by its creator.
 */
fn new_area_root(
    workspace_id: &str,
    keys_at: &RotationKeys,
    name: &str,
    signing_seed: &[u8],
) -> CoreResult<Value> {
    let node = new_id(IdKind::Node, workspace_id.to_string())?;
    // Every key and the seed borrowed, never copied: nothing of them is freed unwiped.
    let key_envelope = node_wrap_checked(
        &NodeKeyContext {
            workspace_id: workspace_id.to_string(),
            node_id: node.id.clone(),
            parent_id: workspace_id.to_string(),
            parent_key_epoch: 1,
            key_epoch: 1,
        },
        &keys_at.area,
        &keys_at.root,
    )?;
    let metadata_envelope = metadata_seal_with(
        &MetadataContext {
            workspace_id: workspace_id.to_string(),
            node_id: node.id.clone(),
            metadata_version: 1,
        },
        &keys_at.root,
        NodeMetadata {
            name: name.to_string(),
            mime: None,
            size: None,
            modified: None,
            attributes: HashMap::new(),
        },
    )?;
    let signature = metadata_sign_with(
        signing_seed,
        &MetadataStatement {
            workspace_id: workspace_id.to_string(),
            node_id: node.id.clone(),
            kind: NodeKind::Folder,
            metadata_version: 1,
        },
        &metadata_envelope,
    )?;
    Ok(json!({
        "id": node.id,
        "idSeed": node.seed,
        "keyEpoch": 1,
        "parentKeyEpoch": 1,
        "keyEnvelope": encode(&key_envelope),
        "metadataEnvelope": encode(&metadata_envelope),
        "metadataSignature": encode(&signature),
    }))
}

fn new_outbox_id() -> String {
    let mut bytes = random(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

/* Whether `served` are this account's keys now: none of the identities the app knows of it is newer. */
fn is_present(me: &OwnIdentities, served: &ServedKeys) -> bool {
    me.identities.iter().max_by_key(|keys| keys.key_version).is_none_or(|newest| {
        newest.key_version < served.key_version
            || (newest.key_version == served.key_version
                && newest.ml_dsa_public_key == served.ml_dsa_public_key)
    })
}

impl AreaLedger {
    /*
     * The identity of this account that `entry` names, opened from the ones before: only for the
     * roster that takes its new keys, which acceptance checks under the entry before it.
     */
    fn earlier_keys(
        &self,
        entry: Option<&RosterMember>,
        history: &[IdentityEnvelope],
    ) -> CoreResult<IdentityKeys> {
        let account = self.served_account().ok_or_else(|| input(NO_ACCOUNT))?;
        let root = self.account_root().ok_or_else(|| input(NO_ACCOUNT))?;
        let named = history
            .iter()
            .find(|envelope| served_keys_of(envelope).is_some_and(|keys| entry_names(entry, &keys)))
            .ok_or_else(|| input(EARLIER_KEYS_NEEDED))?;
        own_identity_open(account.user_id, root.to_vec(), named.clone())
            .map_err(|_| input(EARLIER_KEYS_NEEDED))
    }

    /*
     * The caller of a roster call, in the worker's order: the account `me`
     * names (`NO_ACCOUNT`), then the family's committed chain (`SyncFirst`,
     * the worker's NO_CHAIN), `members` on it (`NOT_MANAGER`, before any
     * key is asked for), the current key's seed when `seed` is asked
     * (`OpenKeyFirst`, the worker's NO_SEED), then the identity, which must
     * open under this account and be the one it unlocked with (`OPEN_IDENTITY`).
     */
    fn caller(
        &self,
        me: OwnIdentities,
        identity: IdentityEnvelope,
        group_id: &str,
        manager: bool,
    ) -> CoreResult<Result<Caller, RosterCall>> {
        let account = self.served_account().ok_or_else(|| input(NO_ACCOUNT))?;
        let root = self.account_root().ok_or_else(|| input(NO_ACCOUNT))?;
        if !me.user_id.eq_ignore_ascii_case(&account.user_id) {
            return Err(input(NO_ACCOUNT));
        }
        let state = self.call_state(group_id);
        if state.generation != account.generation {
            return Err(input(NOT_THIS_ACCOUNT));
        }
        let Some(chain) = state.chain.clone() else { return Ok(Err(RosterCall::SyncFirst)) };
        let mine = chain.roster.entry(&account.user_id);
        if manager && !mine.is_some_and(|e| e.active_with(Some(GroupRole::Members))) {
            return Err(input(NOT_MANAGER));
        }
        let seed = state.seed.clone();
        if manager && seed.is_none() {
            return Ok(Err(RosterCall::OpenKeyFirst));
        }
        let own_key = encode(&account.signing_public_key);
        let served = served_keys_of(&identity).filter(|keys| keys.signing_public_key == own_key);
        let Some(served) = served else { return Err(input(OPEN_IDENTITY)) };
        if !me.identities.iter().any(|keys| keys.signing_public_key == own_key) {
            return Err(input(OPEN_IDENTITY));
        }
        // An upgrade keeps the signing key, so it no longer tells this account's keys now from those before it: never back
        // from the newest one opened here, but for the ones the list still names, under which a member's own word counts.
        let listed = !manager && entry_names(mine, &served);
        if !listed && !is_present(&me, &served) {
            return Err(input(OPEN_IDENTITY));
        }
        let keys = own_identity_open(account.user_id.clone(), root.to_vec(), identity)
            .map_err(|_| input(OPEN_IDENTITY))?;
        Ok(Ok(Caller { me, keys, served, state, chain, seed }))
    }

    /*
     * One roster call, as the worker's groupStage builds it: the roster from
     * the committed chain with the change; the signer's entry; every live
     * folder open for an admission; signed; the succession when it takes
     * `members` from someone; the staged chain; the seals and grants it makes
     * due; then, under the lock, still the session and the chain it was built
     * on, and the outbox entry sealed.
     */
    fn stage(
        &self,
        caller: Caller,
        group_id: &str,
        expected_revision: u64,
        change: Change,
        kems: HashMap<String, String>,
    ) -> CoreResult<RosterCall> {
        let Caller { me, keys, served, state, chain, seed } = caller;
        let seed = seed.ok_or_else(|| input(NOT_MANAGER))?;
        let me_id = me.user_id.to_lowercase();
        let mut kems = kems;
        let next = chain.roster.roster_version + 1;
        let mut members = chain.roster.members.clone();
        let put = |members: &mut Vec<RosterMember>, entry: RosterMember| {
            members.retain(|at| at.user_id != entry.user_id);
            members.push(entry);
        };
        // Core 5b: the folders a call rotates (each with its keys), and the one a deletion retires.
        let mut rotations: Vec<AreaRotation> = vec![];
        let mut rotate_one: Option<String> = None;
        let mut retire: Option<String> = None;
        let mut waiting: Option<Vec<WaitingTold>> = None;
        // A new family folder (route 21): its id from a fresh seed in the family, and its name.
        let mut new_area: Option<(NewId, String)> = None;
        // The account key's version a rotation's self-grant names (the worker's unlocked().keyVersion):
        // never the identity's, which moves on its own (a succession) and the server refuses.
        let mut self_grant_version: Option<u64> = None;
        let active = |members: &[RosterMember], user_id: &str| -> CoreResult<RosterMember> {
            members
                .iter()
                .find(|at| at.user_id == user_id)
                .filter(|at| at.active_with(None))
                .cloned()
                .ok_or_else(|| input(NOT_IN))
        };
        // The policies a call changes; every other call carries the chain's as they stand.
        let mut policies: Option<HashMap<String, String>> = None;
        // Whose entries took new keys, and this account's identities before the open one.
        let mut folded: Vec<String> = vec![];
        let mut earlier: Vec<IdentityEnvelope> = vec![];
        // Members' new keys into their entries, each where a signed link leads to them; whoever none
        // reaches is answered. Whoever goes (`gone`) gets no keys, so theirs are never judged.
        // `continued`: whom Continue lets back in though no link does; every family folder rotates then.
        let mut let_back_in = false;
        /* The stand-in is let back in under keys nothing vouches for: nobody is named any more. */
        let mut drop_stand_in = false;
        let mut all_new = false;
        let mut take_keys = |members: &mut Vec<RosterMember>,
                             served: Vec<MemberKeys>,
                             gone: &[String],
                             continued: &[String]| {
            let mut unknown = vec![];
            for MemberKeys { user_id, identity, links } in served {
                let user_id = user_id.to_lowercase();
                if gone.contains(&user_id) {
                    continue;
                }
                let entry = active(members, &user_id)?;
                kems.insert(user_id.clone(), identity.kem_public_key.clone());
                let result = fold_in_entry(entry.clone(), identity.clone(), &links, next)?;
                if result.changed {
                    put(members, result.entry);
                    folded.push(user_id);
                } else if result.needs_check && continued.contains(&user_id) {
                    // Continue (3.3): from this account's own pin of the served keys, which Continue
                    // or a check wrote, never from the caller's word. The role that holds the
                    // family's key stays only over a checked pin (3.6).
                    let found = self.contact_pin(&user_id).ok_or_else(|| input(NOT_CHECKED))?;
                    let pin = found.checked().ok_or_else(|| input(NOT_THE_PINNED_KEYS))?;
                    let checked = pin_verified(
                        pin.encryption_public_key.clone(),
                        pin.signing_public_key.clone(),
                        Some(pin.ml_dsa_public_key_hash.clone()),
                        Some(pin.kem_public_key_hash.clone()),
                        pin.fingerprint.clone(),
                    );
                    // Nor do they stay the stand-in over keys nobody compared: a manager names them
                    // again (docs/groups-design.md 3.7).
                    if !checked && stand_in_of(&chain.roster) == Some(user_id.as_str()) {
                        drop_stand_in = true;
                    }
                    let roles = entry
                        .roles
                        .into_iter()
                        .filter(|role| checked || *role != GroupRole::Members)
                        .collect();
                    let entry = roster_entry_new(pin, identity, roles, next)?;
                    if entry.user_id != user_id {
                        return Err(input(NOT_THE_PINNED_KEYS));
                    }
                    put(members, entry);
                    folded.push(user_id);
                    let_back_in = true;
                } else if result.needs_check {
                    unknown.push(user_id);
                }
            }
            CoreResult::Ok(unknown)
        };
        let (route, admits) = match change {
            Change::NewKeys {
                members: served,
                history,
                continued,
                left,
                rotations: named,
                account_key_version,
            } => {
                earlier = history;
                let unknown = take_keys(&mut members, served, &left, &continued)?;
                // Marking someone left, and letting someone back in, give every member each folder's
                // new key: one whose keys no link reaches is let back in too, or nothing is signed. So does
                // a list with more keys to hand out than a call holds, where the caller named the folders:
                // the grants of a new key that don't fit are named by route 3, those of a present one never.
                let folders = crate::groups::groups::live_areas(&chain).len();
                let too_many = folded.len() * folders > MAX_GRANTS_PER_CALL && !named.is_empty();
                all_new = let_back_in || too_many;
                let rotates = all_new || !left.is_empty();
                if !unknown.is_empty() && (rotates || folded.is_empty()) {
                    return Ok(RosterCall::NeedsCheck { user_ids: unknown });
                }
                if left.is_empty() && folded.is_empty() {
                    return Err(input(KEYS_UNCHANGED));
                }
                for user_id in &left {
                    let entry = active(&members, user_id)?;
                    put(&mut members, RosterMember { status: MemberStatus::Left, ..entry });
                }
                rotations = if rotates { named } else { vec![] };
                self_grant_version = Some(account_key_version);
                (ChainRoute::Rosters, None)
            }
            Change::Remove { user_id, ends_lapsed, also, rotations: named, account_key_version } => {
                earlier = also.history;
                let mut gone = also.left;
                gone.push(user_id.clone());
                let unknown = take_keys(&mut members, also.members, &gone, &[])?;
                if !unknown.is_empty() {
                    return Ok(RosterCall::NeedsCheck { user_ids: unknown });
                }
                for user_id in &gone {
                    let entry = active(&members, user_id)?;
                    put(&mut members, RosterMember { status: MemberStatus::Left, ..entry });
                }
                rotations = named;
                self_grant_version = Some(account_key_version);
                (ChainRoute::Remove { user_id, ends_lapsed }, None)
            }
            Change::MarkLeft { user_ids, rotations: named, account_key_version } => {
                for user_id in &user_ids {
                    let entry = active(&members, user_id)?;
                    put(&mut members, RosterMember { status: MemberStatus::Left, ..entry });
                }
                rotations = named;
                self_grant_version = Some(account_key_version);
                (ChainRoute::Rosters, None)
            }
            Change::Rotate { rotation, account_key_version } => {
                let workspace_id = rotation.workspace_id.clone();
                rotate_one = Some(workspace_id.clone());
                rotations = vec![rotation];
                self_grant_version = Some(account_key_version);
                (ChainRoute::Rotation { workspace_id }, None)
            }
            Change::Retire { workspace_id, waiting: told } => {
                if area_write_version_of(&chain, &workspace_id).is_none() {
                    return Err(input(NOT_ON_LIST));
                }
                retire = Some(workspace_id.clone());
                waiting = told;
                (ChainRoute::Delete { workspace_id }, None)
            }
            Change::Policies { policies: asked } => {
                // next_policies refuses a change while the chain lists a policy this core does not know.
                let next = next_policies(&chain.roster.policies, Some(&asked))?;
                if changed_policies(&chain.roster.policies, &next).is_empty() {
                    return Err(input(SETTINGS_UNCHANGED));
                }
                policies = Some(asked);
                (ChainRoute::Rosters, None)
            }
            Change::Create { name, account_key_version } => {
                new_area = Some((new_id(IdKind::Workspace, chain.group_id.clone())?, name));
                self_grant_version = Some(account_key_version);
                (ChainRoute::Areas, None)
            }
            Change::Admit { user_id, served: newcomer, roles, invitation } => {
                if chain.roster.entry(&user_id).is_some_and(|e| e.active_with(None)) {
                    return Err(input(ALREADY_IN));
                }
                // Only the account's own contact pin of them, from settings the ledger opened: the
                // keys their words check confirmed (a group's word, or a pin short of a key part,
                // admits no one, as the worker's newRosterEntry refuses it).
                let found = self.contact_pin(&user_id).ok_or_else(|| input(NOT_CHECKED))?;
                // Never with a role of the caller's ([`ADMIT_AS_MEMBER`]): only what the inviter signed.
                if !roles.is_empty() {
                    return Err(input(ADMIT_AS_MEMBER));
                }
                // The roles the inviter's statement gives, checked on the committed chain (an
                // active manager signed it for this family, invitation and address); one that does
                // not hold gives none, a plain member. A new manager's seal goes in this same call.
                let roles = invitation
                    .as_ref()
                    .and_then(|given| invited_roles_on(&chain.roster, given, None))
                    .unwrap_or_default();
                // Let in over a first-seen pin as over a verified one (docs/optional-verification.md
                // 3.2, the worker's groupStage since #231): roster_entry_new builds from either, never
                // from a family's word (`checked` refuses a pin trusted via a group).
                let pin = found.checked().ok_or_else(|| input(NOT_THE_PINNED_KEYS))?;
                // The newcomer's ML-KEM key is the one their entry is made from.
                kems.insert(user_id.clone(), newcomer.kem_public_key.clone());
                let entry = roster_entry_new(pin.clone(), newcomer, roles, next)?;
                // A pin whose userId is the person's in another case names someone else (the worker's check).
                if entry.user_id != user_id {
                    return Err(input(NOT_THE_PINNED_KEYS));
                }
                let user_id = entry.user_id.clone();
                put(&mut members, entry);
                // Kept by the keys it is built from, never by the pin's fingerprint.
                let keys = pin_commitment(&found).ok_or_else(|| input(NOT_THE_PINNED_KEYS))?;
                (ChainRoute::Admit { user_id }, Some(keys))
            }
            Change::Roles { user_id, roles } => {
                let before = chain
                    .roster
                    .entry(&user_id)
                    .filter(|e| e.active_with(None))
                    .ok_or_else(|| input(NOT_IN))?
                    .clone();
                let after = RosterMember { roles: roles(&before.roles), ..before.clone() };
                if after.roles == before.roles {
                    return Err(input(UNCHANGED));
                }
                // The succession must be signed by someone who keeps `members`: never oneself.
                if user_id == me_id
                    && before.roles.contains(&GroupRole::Members)
                    && !after.roles.contains(&GroupRole::Members)
                {
                    return Err(input(SELF_TAKE));
                }
                // No check is asked first: the manager rule was dropped 2026-12-01
                // (docs/optional-verification.md 3.6); checking stays optional and later.
                // Someone active keeps `billing`: the server refuses a family without an organizer.
                let others_bill =
                    members.iter().any(|e| e.user_id != user_id && e.active_with(Some(GroupRole::Billing)));
                if before.roles.contains(&GroupRole::Billing)
                    && !after.roles.contains(&GroupRole::Billing)
                    && !others_bill
                {
                    return Err(input(ORGANIZER_FIRST));
                }
                put(&mut members, after);
                (ChainRoute::Member { user_id }, None)
            }
        };
        // A family's removal, letting someone back in, and too many new keys at once rotate every live folder; a key replacement the one it
        // names; the rotations must be exactly those, before any key is made (the worker's check).
        let to_rotate = match &rotate_one {
            Some(workspace_id) => vec![workspace_id.clone()],
            None if all_new => crate::groups::groups::live_areas(&chain),
            None => crate::groups::groups::areas_to_rotate(Arc::clone(&chain), members.clone()),
        };
        check_rotations(&chain, &to_rotate, &rotations)?;
        let fresh: Vec<(String, RotationKeys)> = to_rotate
            .iter()
            .map(|workspace_id| {
                (
                    workspace_id.clone(),
                    RotationKeys { area: Zeroizing::new(random(32)), root: Zeroizing::new(random(32)) },
                )
            })
            .collect();
        // A new folder's area key and its root's, listed after any rotation's, as the worker lists them.
        let created: Option<(NewId, String, RotationKeys)> = new_area.map(|(made, name)| {
            (made, name, RotationKeys { area: Zeroizing::new(random(32)), root: Zeroizing::new(random(32)) })
        });
        // Format 2 (design 2.10): each new key commits to its root's key too.
        let area_keys: Vec<AreaKey> = fresh
            .iter()
            .map(|(workspace_id, at)| (workspace_id, at))
            .chain(created.iter().map(|(made, _, at)| (&made.id, at)))
            .map(|(workspace_id, at)| AreaKey {
                workspace_id: workspace_id.clone(),
                workspace_key: at.area.to_vec(),
                root_key: Some(at.root.to_vec()),
            })
            .collect();
        let roster = roster_after(
            &chain,
            members,
            me_id.clone(),
            (!area_keys.is_empty()).then_some(area_keys),
            retire.map(|workspace_id| vec![workspace_id]),
            // Never below the chain's own, and format 3 for a policy change: the first one moves a
            // format 2 family up (asking for 2 then would be refused as a downgrade).
            Some(ROSTER_FORMAT.max(chain.roster.format).max(if policies.is_some() { 3 } else { 0 })),
            policies,
            drop_stand_in,
        )?;
        // Signed with the keys the entry before names: the open identity's, or for the roster that
        // takes this account's own new keys, the ones it had when the entry was made (the worker's signerFor).
        let before = chain.roster.entry(&me_id);
        let older = if entry_names(before, &served) {
            None
        } else if folded.contains(&me_id) && entry_names(roster.entry(&me_id), &served) {
            Some(self.earlier_keys(before, &earlier)?)
        } else {
            return Err(input(STALE_ENTRY));
        };
        // Who is given every live folder's present key: a newcomer, or members under their new keys, unless
        // the folders get new ones. Each must be open here, before anything is signed.
        let receivers = match &route {
            ChainRoute::Admit { user_id } => vec![user_id.clone()],
            _ if fresh.is_empty() => folded.clone(),
            _ => vec![],
        };
        // Never cut: grants of a present key that a member's new identity is owed are named by no route 3.
        if !matches!(route, ChainRoute::Admit { .. })
            && receivers.len() * state.areas.len() > MAX_GRANTS_PER_CALL
        {
            return Err(input(TOO_MANY_AT_ONCE));
        }
        if !receivers.is_empty() && state.areas.iter().any(|(_, held)| held.is_none()) {
            return Ok(RosterCall::OpenFoldersFirst);
        }
        // A rotation re-keys a folder under the key it is open at here: each must be open first.
        let held = |workspace_id: &str| -> Option<HeldArea> {
            state.areas.iter().find(|(id, _)| id == workspace_id).and_then(|(_, held)| held.clone())
        };
        if fresh.iter().any(|(workspace_id, _)| held(workspace_id).is_none()) {
            return Ok(RosterCall::OpenFoldersFirst);
        }
        let set = GroupKeySet::of(&chain.group_key)?;
        let signed = roster_sign_as(&roster, &seed, set, older.as_ref().unwrap_or(&keys))?;
        // A roster that takes a holder away is the last under its key: the succession rides with it.
        let drops = chain.roster.members.iter().any(|entry| {
            entry.active_with(Some(GroupRole::Members))
                && !roster
                    .entry(&entry.user_id)
                    .is_some_and(|after| after.active_with(Some(GroupRole::Members)))
        });
        let mut successor: Option<Zeroizing<Vec<u8>>> = None;
        let mut succession: Option<SignedGroupStatement> = None;
        if drops {
            let fresh = Zeroizing::new(random(64));
            let old = group_public_key_of(&seed, set)?;
            let new = group_public_key_of(&fresh, new_group_key_set(&keys, set))?;
            succession = Some(group_succession_sign(
                GroupKeySuccession {
                    group_id: chain.group_id.clone(),
                    old_version: chain.group_key_version,
                    new_version: chain.group_key_version + 1,
                    old_ed25519_public_key: old.ed25519_public_key,
                    old_ml_dsa_public_key: old.ml_dsa_public_key,
                    new_ed25519_public_key: new.ed25519_public_key,
                    new_ml_dsa_public_key: new.ml_dsa_public_key,
                    last_roster_version: next,
                    last_roster_digest: roster_digest(signed.statement.clone()),
                    signer_user_id: me_id.clone(),
                },
                seed.to_vec(),
                keys.clone(),
            )?);
            successor = Some(fresh);
        }
        let staged = stage_chain(&chain, &signed, succession.as_ref(), &me)?;
        let body = parts(Parts {
            chain: &chain,
            staged: &staged,
            folded: &folded,
            receivers: &receivers,
            areas: &state.areas,
            me: &me_id,
            served: &served,
            keys: &keys,
            seed: &seed,
            successor: successor.as_ref(),
            kems: &kems,
        })?;
        let mut call = Map::new();
        call.insert("expectedRevision".into(), json!(expected_revision));
        call.insert("roster".into(), statement_wire(&signed));
        if let Some(succession) = &succession {
            call.insert("succession".into(), statement_wire(succession));
        }
        for (key, value) in body {
            call.insert(key, value);
        }
        // Core 5b: each new key to every member active on the staged roster, and the rotations.
        let mut replaced = vec![];
        let mut links_read = vec![];
        let mut carries = vec![];
        if !fresh.is_empty() {
            let account = self.served_account().ok_or_else(|| input(NO_ACCOUNT))?;
            let account_root = self.account_root().ok_or_else(|| input(NO_ACCOUNT))?;
            let at = (staged.roster.roster_version, staged.roster_digest.clone());
            let kem_for = |user_id: &str| -> CoreResult<Vec<u8>> {
                let value = if user_id == me_id { Some(&served.kem_public_key) } else { kems.get(user_id) };
                decode("kemPublicKey", value.ok_or_else(|| input(KEYS_MISSING))?, None)
            };
            let version_of =
                |workspace_id: &str| staged.area_keys.get(workspace_id).map(Vec::len).unwrap_or(0) as u64;
            let mut owed = vec![];
            for (workspace_id, keys_at) in &fresh {
                let (_, _, id_seed) = held(workspace_id).ok_or_else(|| input(NOT_OPENED))?;
                for member in staged.roster.members.iter().filter(|entry| entry.active_with(None)) {
                    owed.push((workspace_id, keys_at, id_seed.clone(), member));
                }
            }
            // Everyone owed a grant has the key the staged roster lists, those left for route 22 too: checked here as
            // sealing checks it, since route 22 fills a grant only to that key, and a call that lands owing one it can
            // never fill would leave that member without the folder.
            for member in staged.roster.members.iter().filter(|entry| entry.active_with(None)) {
                member_recipient(member, &kem_for(&member.user_id)?)?;
            }
            let mut grants = vec![];
            for (workspace_id, keys_at, id_seed, member) in carried(owed, |owed| owed.3.user_id == me_id) {
                let version = version_of(workspace_id);
                let ctx = AreaGrantContext {
                    group_id: staged.group_id.clone(),
                    workspace_id: workspace_id.clone(),
                    workspace_key_version: version,
                    grantee_user_id: member.user_id.clone(),
                    grantee_key_version: member.key_version,
                    granter_user_id: me_id.clone(),
                    roster_version: at.0,
                    roster_digest: at.1.clone(),
                };
                let envelope = area_grant_seal(
                    keys_at.area.to_vec(),
                    ctx,
                    Arc::clone(&staged),
                    id_seed,
                    kem_for(&member.user_id)?,
                    keys.clone(),
                )?;
                #[cfg(test)]
                GRANTS_SEALED.with(|sealed| sealed.set(sealed.get() + 1));
                grants.push(json!({
                    "workspaceId": workspace_id,
                    "workspaceKeyVersion": version,
                    "granteeUserId": member.user_id,
                    "granteeKeyVersion": member.key_version,
                    "rosterVersion": at.0,
                    "rosterDigest": at.1,
                    "envelope": encode(&envelope),
                }));
            }
            let mut wires = vec![];
            for rotation in &rotations {
                let workspace_id = rotation.workspace_id.as_str();
                let keys_at =
                    &fresh.iter().find(|(id, _)| id == workspace_id).ok_or_else(|| input(EVERY_FOLDER))?.1;
                let version = version_of(workspace_id);
                let (from_version, from_key, _) = held(workspace_id).ok_or_else(|| input(NOT_OPENED))?;
                if from_version + 1 != version {
                    return Err(input(NOT_OPENED));
                }
                let self_grant = self_grant_wire(
                    &keys_at.area,
                    &account_root,
                    &account.user_id,
                    &chain.group_id,
                    workspace_id,
                    self_grant_version.ok_or_else(|| input(EVERY_FOLDER))?,
                    version,
                )?;
                let old = || self.rotation_root_key(workspace_id, &rotation.root);
                wires.push(rotation_wire(
                    rotation,
                    from_version,
                    &from_key,
                    old,
                    keys_at,
                    self_grant,
                    &keys.signing_seed,
                    &mut replaced,
                    &mut links_read,
                    |read| self.links_seen(workspace_id, read),
                    RootCarry {
                        chain: &staged,
                        granter_user_id: &me_id,
                        granter: &keys,
                        carries: &mut carries,
                    },
                )?);
            }
            if rotate_one.is_some() {
                call.insert("rotation".into(), wires.into_iter().next().ok_or_else(|| input(EVERY_FOLDER))?);
            } else if !wires.is_empty() {
                call.insert("rotations".into(), Value::Array(wires));
            }
            if !grants.is_empty() {
                call.insert("grants".into(), Value::Array(grants));
            }
        }
        // A new family folder (the worker's partsOf `newArea`): its key at version 1 to every member
        // active on the staged roster, this account's self-grant, and its root folder, named and
        // sealed here under a fresh root key and signed by its creator.
        if let Some((made, name, keys_at)) = &created {
            let account = self.served_account().ok_or_else(|| input(NO_ACCOUNT))?;
            let account_root = self.account_root().ok_or_else(|| input(NO_ACCOUNT))?;
            let workspace_id = made.id.as_str();
            if staged.area_keys.get(workspace_id).map(Vec::len) != Some(1) {
                return Err(input(NOT_FOLLOWING));
            }
            let at = (staged.roster.roster_version, staged.roster_digest.clone());
            let kem_for = |user_id: &str| -> CoreResult<Vec<u8>> {
                let value = if user_id == me_id { Some(&served.kem_public_key) } else { kems.get(user_id) };
                decode("kemPublicKey", value.ok_or_else(|| input(KEYS_MISSING))?, None)
            };
            let owed: Vec<&RosterMember> =
                staged.roster.members.iter().filter(|entry| entry.active_with(None)).collect();
            // Every member's key checked against the staged roster first, those left for route 22 too (as above).
            for member in &owed {
                member_recipient(member, &kem_for(&member.user_id)?)?;
            }
            let mut grants = vec![];
            for member in carried(owed, |member| member.user_id == me_id) {
                let kem = kem_for(&member.user_id)?;
                let ctx = AreaGrantContext {
                    group_id: staged.group_id.clone(),
                    workspace_id: workspace_id.to_string(),
                    workspace_key_version: 1,
                    grantee_user_id: member.user_id.clone(),
                    grantee_key_version: member.key_version,
                    granter_user_id: me_id.clone(),
                    roster_version: at.0,
                    roster_digest: at.1.clone(),
                };
                let envelope = area_grant_seal(
                    keys_at.area.to_vec(),
                    ctx,
                    Arc::clone(&staged),
                    made.seed.clone(),
                    kem,
                    keys.clone(),
                )?;
                #[cfg(test)]
                GRANTS_SEALED.with(|sealed| sealed.set(sealed.get() + 1));
                grants.push(json!({
                    "workspaceId": workspace_id,
                    "workspaceKeyVersion": 1,
                    "granteeUserId": member.user_id,
                    "granteeKeyVersion": member.key_version,
                    "rosterVersion": at.0,
                    "rosterDigest": at.1,
                    "envelope": encode(&envelope),
                }));
            }
            let self_grant = self_grant_wire(
                &keys_at.area,
                &account_root,
                &account.user_id,
                &chain.group_id,
                workspace_id,
                self_grant_version.ok_or_else(|| input(NO_ACCOUNT))?,
                1,
            )?;
            let root = new_area_root(workspace_id, keys_at, name, &keys.signing_seed)?;
            call.insert(
                "area".into(),
                json!({ "workspaceId": workspace_id, "idSeed": made.seed, "root": root, "selfGrant": self_grant }),
            );
            call.insert("grants".into(), Value::Array(grants));
        }
        if let ChainRoute::Remove { ends_lapsed, .. } = &route {
            if !ends_lapsed.is_empty() {
                call.insert("endsLapsed".into(), json!(ends_lapsed));
            }
        }
        // Beside the signed roster, never in it. An empty list says that nothing waited; none, that nobody was asked.
        if let Some(waiting) = waiting {
            let told =
                |at: &WaitingTold| json!({ "linkId": at.link_id, "files": at.files, "until": at.until });
            call.insert("waiting".into(), waiting.iter().map(told).collect());
        }
        // The grants of a new key are cut to fit as they are chosen (`carried`); any others (an admission's, in a family
        // with more folders than fit) are cut the same way: this account's own first, then the rest as built.
        if let Some(Value::Array(grants)) = call.get_mut("grants") {
            if grants.len() > MAX_GRANTS_PER_CALL {
                grants.sort_by_key(|grant| grant["granteeUserId"].as_str() != Some(me_id.as_str()));
                grants.truncate(MAX_GRANTS_PER_CALL);
            }
        }
        let body = Value::Object(call).to_string();
        #[cfg(test)]
        self.after_signing();
        // Under the lock: the session and the committed chain this was built on, or nothing is kept.
        let Some((user_id, store_key)) = self.call_still_holds(group_id, state.generation, &chain)? else {
            return Ok(RosterCall::SyncFirst);
        };
        let outbox_id = new_outbox_id();
        let digests = (chain.roster_digest.as_str(), staged.roster_digest.as_str());
        let admits = match (&route, &admits) {
            (ChainRoute::Admit { user_id }, Some(keys)) => Some((user_id.as_str(), keys.as_str())),
            _ => None,
        };
        let mut entry = entry_json(&outbox_id, &chain.group_id, &route, &body, admits, digests);
        // A rotating call's keys, for a rebuild with the same roster (sealed with the entry, never sent).
        if !fresh.is_empty() {
            entry["rotationKeys"] = keys_json(&fresh);
        }
        let plaintext = Zeroizing::new(entry.to_string().into_bytes());
        let entry = seal_bytes(&store_key, &user_id, &chain.group_id, OUTBOX, &plaintext)?;
        Ok(RosterCall::Staged {
            call: StagedCall { outbox_id, route, body, entry, replaced, carries, links_read },
        })
    }
}

/*
 * The set of a family key this device makes: the larger one once its own
 * identity has it, and never a smaller one than the key it replaces
 * (docs/identity-v3-design.md 3). It waits for no other manager: each gets it
 * sealed to the keys they have.
 */
fn new_group_key_set(own: &IdentityKeys, replaced: GroupKeySet) -> GroupKeySet {
    if own.identity_version == 3 {
        GroupKeySet::MlDsa87
    } else {
        replaced
    }
}

/*
 * The staged chain of a call: its roster (and succession) accepted on top of
 * the committed chain's cache, never as a mark, and only if every device
 * holding the committed chain would take it (the worker's stageChain).
 */
fn stage_chain(
    chain: &Arc<AcceptedRosters>,
    signed: &SignedGroupStatement,
    succession: Option<&SignedGroupStatement>,
    me: &OwnIdentities,
) -> CoreResult<Arc<AcceptedRosters>> {
    let accepted = accept_rosters(
        chain.group_id.clone(),
        chain.group_keys[0].clone(),
        None,
        vec![],
        vec![signed.clone()],
        succession.into_iter().cloned().collect(),
        ml_dsa_keys_of(&me.identities),
        me.clone(),
        Some(chain.cache.clone()),
    )?;
    let RosterChain::Accepted { chain: staged } = accepted else {
        return Err(input(NOT_FOLLOWING));
    };
    if staged.roster.roster_version != chain.roster.roster_version + 1 {
        return Err(input(NOT_FOLLOWING));
    }
    if succession.is_some() && staged.group_key_version != chain.group_key_version + 1 {
        return Err(input(KEY_NOT_TAKEN));
    }
    if staged.succession_due {
        return Err(input(SUCCESSION_WITH_IT));
    }
    Ok(staged)
}

/* The family key at `chain`'s version sealed to `holder`, as routes 7 and 18 take it. */
fn key_seal_wire(
    chain: &Arc<AcceptedRosters>,
    seed: &[u8],
    holder: &RosterMember,
    kem_public_key: Vec<u8>,
    sealer: &str,
    keys: &IdentityKeys,
) -> CoreResult<Value> {
    let ctx = GroupKeySealContext {
        group_id: chain.group_id.clone(),
        group_key_version: chain.group_key_version,
        holder_user_id: holder.user_id.clone(),
        holder_key_version: holder.key_version,
        sealer_user_id: sealer.to_string(),
        roster_version: chain.roster.roster_version,
        roster_digest: chain.roster_digest.clone(),
    };
    let envelope = group_key_seal(seed.to_vec(), ctx, Arc::clone(chain), kem_public_key, keys.clone())?;
    Ok(json!({
        "groupKeyVersion": chain.group_key_version,
        "holderUserId": holder.user_id,
        "holderKeyVersion": holder.key_version,
        "rosterVersion": chain.roster.roster_version,
        "rosterDigest": chain.roster_digest,
        "envelope": encode(&envelope),
    }))
}

struct Parts<'a> {
    chain: &'a AcceptedRosters,
    staged: &'a Arc<AcceptedRosters>,
    folded: &'a [String],
    receivers: &'a [String],
    areas: &'a [(String, Option<HeldArea>)],
    me: &'a str,
    served: &'a ServedKeys,
    keys: &'a IdentityKeys,
    seed: &'a Zeroizing<Vec<u8>>,
    successor: Option<&'a Zeroizing<Vec<u8>>>,
    kems: &'a HashMap<String, String>,
}

/*
 * The seals and grants a call carries, made against its staged chain (the
 * worker's partsOf): a succession's new seed to every holder on the new
 * roster, else the current seed to the one member it newly gives `members` and
 * to each of `folded` who keeps it, for the keys the list names now (one call,
 * and no seal for their earlier keys stays in use, though it opens too), but
 * this account, whose own device holds it; and every live area's current key to
 * each of `receivers` (someone let in, or members under their new keys).
 */
fn parts(p: Parts<'_>) -> CoreResult<Vec<(String, Value)>> {
    let after = &p.staged.roster;
    let at = (p.staged.roster.roster_version, p.staged.roster_digest.clone());
    let kem_for = |user_id: &str| -> CoreResult<Vec<u8>> {
        let value = if user_id == p.me { Some(&p.served.kem_public_key) } else { p.kems.get(user_id) };
        let value = value.ok_or_else(|| input(KEYS_MISSING))?;
        decode("kemPublicKey", value, None)
    };
    let seal_to = |seed: &[u8], holder: &RosterMember| {
        key_seal_wire(p.staged, seed, holder, kem_for(&holder.user_id)?, p.me, p.keys)
    };
    let mut out = vec![];
    if let Some(successor) = p.successor {
        let mut seals = vec![];
        for holder in after.members.iter().filter(|e| e.active_with(Some(GroupRole::Members))) {
            seals.push(seal_to(successor, holder)?);
        }
        out.push(("seals".to_string(), Value::Array(seals)));
    } else {
        let promoted: Vec<&RosterMember> = after
            .members
            .iter()
            .filter(|e| {
                e.active_with(Some(GroupRole::Members))
                    && !p
                        .chain
                        .roster
                        .entry(&e.user_id)
                        .is_some_and(|b| b.active_with(Some(GroupRole::Members)))
            })
            .collect();
        if promoted.len() > 1 {
            return Err(input(ONE_AT_A_TIME));
        }
        if let Some(holder) = promoted.first() {
            out.push(("keySeal".to_string(), seal_to(p.seed, holder)?));
        }
        let mut seals = vec![];
        for holder in after.members.iter().filter(|e| {
            e.active_with(Some(GroupRole::Members)) && e.user_id != p.me && p.folded.contains(&e.user_id)
        }) {
            seals.push(seal_to(p.seed, holder)?);
        }
        if !seals.is_empty() {
            out.push(("seals".to_string(), Value::Array(seals)));
        }
    }
    let mut grants = vec![];
    for user_id in p.receivers {
        let grantee = after.entry(user_id).ok_or_else(|| input(NOT_FOLLOWING))?;
        for (workspace_id, held) in p.areas {
            let (version, key, id_seed) = held.as_ref().ok_or_else(|| input(NOT_OPENED))?;
            let ctx = AreaGrantContext {
                group_id: p.staged.group_id.clone(),
                workspace_id: workspace_id.clone(),
                workspace_key_version: *version,
                grantee_user_id: grantee.user_id.clone(),
                grantee_key_version: grantee.key_version,
                granter_user_id: p.me.to_string(),
                roster_version: at.0,
                roster_digest: at.1.clone(),
            };
            let envelope = area_grant_seal(
                key.to_vec(),
                ctx,
                Arc::clone(p.staged),
                id_seed.clone(),
                kem_for(&grantee.user_id)?,
                p.keys.clone(),
            )?;
            grants.push(json!({
                "workspaceId": workspace_id,
                "workspaceKeyVersion": version,
                "granteeUserId": grantee.user_id,
                "granteeKeyVersion": grantee.key_version,
                "rosterVersion": at.0,
                "rosterDigest": at.1,
                "envelope": encode(&envelope),
            }));
        }
    }
    if !grants.is_empty() {
        out.push(("grants".to_string(), Value::Array(grants)));
    }
    Ok(out)
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl AreaLedger {
    /// Opens the family's group key seal to this account (route 8) and keeps
    /// the seed here, the worker's `groupOpenSeal`: only against the committed
    /// chain (`NO_CHAIN`: sync first), sealed to `holder`'s key version (the
    /// identity of this account it was sealed to, opened under the account
    /// root), by a holder whose signature holds through the roster
    /// (`sealer_history` as for [`crate::group_key_open`]), and of the key the
    /// chain has at that version. The seed is kept only while it is the
    /// committed chain's current key (re-checked under the lock, with the
    /// session), a commit to a later key drops it, and it never leaves the
    /// ledger. Returns the key version the seal was of.
    ///
    /// ```
    /// use hushos_core::*;
    /// let ledger = AreaLedger::new();
    /// let me = OwnIdentities { user_id: "00000001-abcd-4abc-8abc-abcdefabcdef".into(), identities: vec![] };
    /// let user = me.user_id.clone();
    /// let root = vec![7u8; 32];
    /// let holder = identity_create(user.clone(), root.clone(), 1)?;
    /// let seal = ServedKeySeal {
    ///     group_key_version: 1, holder_key_version: 1, sealer_user_id: user.clone(),
    ///     roster_version: 1, roster_digest: "AA".into(), envelope: vec![0; 10],
    /// };
    /// let group = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".to_string();
    /// // Locked: nothing opens.
    /// assert!(ledger.open_group_key(me.clone(), group.clone(), seal.clone(), vec![], None, holder.clone()).is_err());
    /// ledger.open_account(user, base64url_decode(holder.signing_public_key.clone())?, root)?;
    /// // Unlocked, but no member list committed for the family: still nothing.
    /// let refused = ledger.open_group_key(me, group, seal, vec![], None, holder).unwrap_err();
    /// assert_eq!(refused.to_string(), "Check the family’s member list first.");
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    pub fn open_group_key(
        &self,
        me: OwnIdentities,
        group_id: String,
        seal: ServedKeySeal,
        sealer_ml_dsa_public_key: Vec<u8>,
        sealer_history: Option<SignerHistory>,
        holder: IdentityEnvelope,
    ) -> CoreResult<u64> {
        let account = self.served_account().ok_or_else(|| input(NO_ACCOUNT))?;
        let root = self.account_root().ok_or_else(|| input(NO_ACCOUNT))?;
        if !me.user_id.eq_ignore_ascii_case(&account.user_id) {
            return Err(input(NO_ACCOUNT));
        }
        let state = self.call_state(&group_id);
        if state.generation != account.generation {
            return Err(input(NOT_THIS_ACCOUNT));
        }
        let chain = state.chain.ok_or_else(|| input(NO_CHAIN))?;
        let reader_key_version = holder.key_version;
        let keys = own_identity_open(account.user_id.clone(), root.to_vec(), holder)
            .map_err(|_| input(NOT_OWN_IDENTITY))?;
        let version = seal.group_key_version;
        let seed = group_key_open(
            seal.envelope,
            GroupKeySealContext {
                group_id: chain.group_id.clone(),
                group_key_version: version,
                holder_user_id: account.user_id.clone(),
                holder_key_version: seal.holder_key_version,
                sealer_user_id: seal.sealer_user_id,
                roster_version: seal.roster_version,
                roster_digest: seal.roster_digest,
            },
            Arc::clone(&chain),
            sealer_ml_dsa_public_key,
            sealer_history,
            account.user_id,
            reader_key_version,
            keys,
        )?;
        // Tests only: a lock or another account while the seal was opened.
        #[cfg(test)]
        AFTER_OPENING.with(|hook| {
            if let Some(hook) = hook.borrow().as_ref() {
                hook(self)
            }
        });
        self.hold_seed(&chain.group_id, version, Zeroizing::new(seed.to_vec()), state.generation)?;
        Ok(version)
    }

    /// "Let them in" (route 17), the worker's `groupStage` admission:
    /// `user_id`'s entry made only from the keys their words check confirmed
    /// (the contact pin of them in the settings this account last opened,
    /// [`AreaLedger::use_settings_envelope`], and `served`, their served identity:
    /// [`crate::roster_entry_new`]) as a plain member: `roles` must be empty
    /// ([`ADMIT_AS_MEMBER`] otherwise, after the contact pin is found), since
    /// an invitation's roles are only the server's word. The roster signed
    /// over the committed chain, and the newcomer granted every live family
    /// folder's current key. `me` is the account the ledger opened with its
    /// identities, `identity` its open identity's envelope; `kems` every
    /// member's ML-KEM key as route 6 served it (each checked against its
    /// entry when sealed); `expected_revision` the head's revision from route
    /// 3. In the worker's order: the account (error), the chain
    /// ([`RosterCall::SyncFirst`]), `members` ([`NOT_MANAGER`]), the seed
    /// ([`RosterCall::OpenKeyFirst`]), the identity (error), someone already
    /// in, no contact pin ([`NOT_CHECKED`]), a role ([`ADMIT_AS_MEMBER`]), keys not the pinned ones (errors
    /// the person reads), then every live folder open
    /// ([`RosterCall::OpenFoldersFirst`], before anything is signed; a deleted
    /// folder is granted nothing).
    ///
    /// ```
    /// use hushos_core::*;
    /// use std::collections::HashMap;
    /// let ledger = AreaLedger::new();
    /// let user = "00000001-abcd-4abc-8abc-abcdefabcdef".to_string();
    /// let root = vec![7u8; 32];
    /// let identity = identity_create(user.clone(), root.clone(), 1)?;
    /// let me = OwnIdentities { user_id: user.clone(), identities: vec![] };
    /// let newcomer = public_identity(identity_create("00000002-abcd-4abc-8abc-abcdefabcdef".into(), vec![8u8; 32], 1)?)?;
    /// ledger.open_account(user, base64url_decode(identity.signing_public_key.clone())?, root)?;
    /// let group = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".to_string();
    /// // No member list committed here: nothing is signed, and nothing is kept to send.
    /// let first = ledger.admit_body(me, identity, group, 5, "00000002-abcd-4abc-8abc-abcdefabcdef".into(), newcomer, vec![], None, HashMap::new())?;
    /// assert_eq!(first, RosterCall::SyncFirst);
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    #[allow(clippy::too_many_arguments)]
    pub fn admit_body(
        &self,
        me: OwnIdentities,
        identity: IdentityEnvelope,
        group_id: String,
        expected_revision: u64,
        user_id: String,
        served: PublicIdentity,
        roles: Vec<GroupRole>,
        invitation: Option<AdmitInvitation>,
        kems: HashMap<String, String>,
    ) -> CoreResult<RosterCall> {
        let user_id = user_id.to_lowercase();
        uuid(&user_id, "user id")?;
        let caller = match self.caller(me, identity, &group_id, true)? {
            Ok(caller) => caller,
            Err(first) => return Ok(first),
        };
        self.stage(
            caller,
            &group_id,
            expected_revision,
            Change::Admit { user_id, served, roles, invitation },
            kems,
        )
    }

    /// The roles a waiting person's invitation gives on the family's committed
    /// chain, for Let them in to say what will happen (the worker's
    /// `groupInvitedRoles`): `None` when it gives none, or when no member list
    /// is committed here. [`AreaLedger::admit_body`] checks it again.
    pub fn invited_roles(&self, group_id: String, invitation: AdmitInvitation) -> Option<Vec<GroupRole>> {
        let chain = self.call_state(&group_id).chain?;
        invited_roles_on(&chain.roster, &invitation, None)
    }

    /// Invite someone (the worker's `groupInviteSign`): the invitation
    /// statement for `invitation_id` (chosen here and sent as the invitation's
    /// id, route 11) with this account's hybrid identity signature, as a
    /// manager on the committed chain whose entry names the open identity, at
    /// that entry's key version, expiring at `expires_at` (whole seconds; the
    /// invitation route 11 creates must expire then, 7 days on). [`InvitationSigned::SyncFirst`] with no
    /// member list committed here.
    #[allow(clippy::too_many_arguments)]
    pub fn invitation_sign(
        &self,
        me: OwnIdentities,
        identity: IdentityEnvelope,
        group_id: String,
        invitation_id: String,
        email: String,
        roles: Vec<GroupRole>,
        expires_at: u64,
    ) -> CoreResult<InvitationSigned> {
        let invitation_id = invitation_id.to_lowercase();
        uuid(&invitation_id, "invitation id")?;
        let caller = match self.caller(me, identity, &group_id, false)? {
            Ok(caller) => caller,
            Err(_) => return Ok(InvitationSigned::SyncFirst),
        };
        let me_id = caller.me.user_id.to_lowercase();
        let entry = caller.chain.roster.entry(&me_id).filter(|e| e.active_with(Some(GroupRole::Members)));
        let Some(entry) = entry else { return Err(input(NOT_MANAGER)) };
        if !entry_names(Some(entry), &caller.served) {
            return Err(input(STALE_ENTRY));
        }
        let mut roles = roles;
        roles.sort();
        roles.dedup();
        let signed = sign_invitation(
            &GroupInvitation {
                group_id: caller.chain.group_id.clone(),
                invitation_id,
                email_digest: crate::groups::invitation::group_invitation_email_digest(email),
                roles,
                inviter_user_id: me_id,
                inviter_key_version: entry.key_version,
                expires_at,
            },
            &caller.keys,
        )?;
        Ok(InvitationSigned::Signed { invitation: signed })
    }

    /// Granting or taking away `members` (route 18), the worker's `groupStage`
    /// role change: [`MembersRole::Grant`] seals the current group key to them
    /// in the call; [`MembersRole::Take`] replaces the group key in the call
    /// (the succession, signed with the old key) and seals the new one to
    /// every holder who remains. Refused as [`AreaLedger::admit_body`] up to
    /// the identity, then: someone not in the family now, a change that
    /// changes nothing ([`UNCHANGED`]), taking it from oneself ([`SELF_TAKE`]:
    /// another holder must sign the succession). The last holder is never let
    /// go of (acceptance's rules).
    ///
    /// ```
    /// use hushos_core::*;
    /// use std::collections::HashMap;
    /// let ledger = AreaLedger::new();
    /// let me = OwnIdentities { user_id: "00000001-abcd-4abc-8abc-abcdefabcdef".into(), identities: vec![] };
    /// let identity = identity_create(me.user_id.clone(), vec![7u8; 32], 1)?;
    /// // Locked: refused before anything is read.
    /// let refused = ledger
    ///     .roles_body(me, identity, "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".into(), 5,
    ///         "00000002-abcd-4abc-8abc-abcdefabcdef".into(), MembersRole::Take, HashMap::new())
    ///     .unwrap_err();
    /// assert_eq!(refused.to_string(), "Unlock your account first.");
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    #[allow(clippy::too_many_arguments)]
    pub fn roles_body(
        &self,
        me: OwnIdentities,
        identity: IdentityEnvelope,
        group_id: String,
        expected_revision: u64,
        user_id: String,
        change: MembersRole,
        kems: HashMap<String, String>,
    ) -> CoreResult<RosterCall> {
        let user_id = user_id.to_lowercase();
        uuid(&user_id, "user id")?;
        let caller = match self.caller(me, identity, &group_id, true)? {
            Ok(caller) => caller,
            Err(first) => return Ok(first),
        };
        let roles: fn(&[GroupRole]) -> Vec<GroupRole> = match change {
            MembersRole::Grant => |roles| with_role(roles, GroupRole::Members, true),
            MembersRole::Take => |roles| with_role(roles, GroupRole::Members, false),
        };
        self.stage(caller, &group_id, expected_revision, Change::Roles { user_id, roles }, kems)
    }

    /// A change to the family's policies (docs/family-sharing-design.md 1),
    /// by name and statement value (route 7): `{"sharing": "managers"}`, say,
    /// the value from [`crate::sharing_policy_value`]. The roster moves to
    /// format 3 and carries every other policy the chain lists unchanged.
    /// Refused while the chain lists a policy this core does not know, or the
    /// change names one ([`crate::UNKNOWN_POLICY`]), and for a change that
    /// changes nothing ([`SETTINGS_UNCHANGED`]); only someone who manages the
    /// family signs it ([`NOT_MANAGER`]), as the registry asks. Otherwise as
    /// [`AreaLedger::roles_body`]. The twin of the worker's `groupStage` kind `policies`.
    ///
    /// ```
    /// use hushos_core::*;
    /// use std::collections::HashMap;
    /// let ledger = AreaLedger::new();
    /// let me = OwnIdentities { user_id: "00000001-abcd-4abc-8abc-abcdefabcdef".into(), identities: vec![] };
    /// let identity = identity_create(me.user_id.clone(), vec![7u8; 32], 1)?;
    /// let asked = HashMap::from([("sharing".to_string(), sharing_policy_value(SharingPolicy::Managers))]);
    /// let refused = ledger.policies_body(me, identity, "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".into(), 5, asked).unwrap_err();
    /// assert_eq!(refused.to_string(), "Unlock your account first.");
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    pub fn policies_body(
        &self,
        me: OwnIdentities,
        identity: IdentityEnvelope,
        group_id: String,
        expected_revision: u64,
        policies: HashMap<String, String>,
    ) -> CoreResult<RosterCall> {
        let caller = match self.caller(me, identity, &group_id, true)? {
            Ok(caller) => caller,
            Err(first) => return Ok(first),
        };
        self.stage(caller, &group_id, expected_revision, Change::Policies { policies }, HashMap::new())
    }

    /// The organizer handover (route 18, twice), as the web hands over:
    /// [`Handover::To`] gives another active member `billing`; once that has
    /// landed and the family was synced, [`Handover::StepDown`] takes it from
    /// the caller, refused with [`ORGANIZER_FIRST`] while nobody else active
    /// holds it (the server refuses a family without one too). Giving it to
    /// someone who holds it, or stepping down without it, is [`UNCHANGED`].
    /// Milestone 1 has no child accounts, so any active member may take it.
    /// Otherwise as [`AreaLedger::roles_body`].
    ///
    /// ```
    /// use hushos_core::*;
    /// use std::collections::HashMap;
    /// let ledger = AreaLedger::new();
    /// let me = OwnIdentities { user_id: "00000001-abcd-4abc-8abc-abcdefabcdef".into(), identities: vec![] };
    /// let identity = identity_create(me.user_id.clone(), vec![7u8; 32], 1)?;
    /// let refused = ledger
    ///     .handover_body(me, identity, "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".into(), 5, Handover::StepDown, HashMap::new())
    ///     .unwrap_err();
    /// assert_eq!(refused.to_string(), "Unlock your account first.");
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    pub fn handover_body(
        &self,
        me: OwnIdentities,
        identity: IdentityEnvelope,
        group_id: String,
        expected_revision: u64,
        step: Handover,
        kems: HashMap<String, String>,
    ) -> CoreResult<RosterCall> {
        let user_id = match &step {
            Handover::To { user_id } => user_id.to_lowercase(),
            Handover::StepDown => me.user_id.to_lowercase(),
        };
        uuid(&user_id, "user id")?;
        let caller = match self.caller(me, identity, &group_id, true)? {
            Ok(caller) => caller,
            Err(first) => return Ok(first),
        };
        let roles: fn(&[GroupRole]) -> Vec<GroupRole> = match step {
            Handover::To { .. } => |roles| with_role(roles, GroupRole::Billing, true),
            Handover::StepDown => |roles| with_role(roles, GroupRole::Billing, false),
        };
        self.stage(caller, &group_id, expected_revision, Change::Roles { user_id, roles }, kems)
    }

    /// Grants owed on the committed chain (route 22), the worker's
    /// `groupGrants`: each folder's current key to an active member, for a
    /// call that met `grants-due` (its `missing`) or route 3's `due.grants`.
    /// From any active member (the server refuses grants to oneself on route
    /// 22, so `missing` never names `me`). Refused unless every grantee is
    /// active on the chain (an error); [`GrantsCall::OpenFoldersFirst`] for a
    /// folder not open here; [`GrantsCall::SyncFirst`] without a committed
    /// chain or when another was committed while they were sealed. Requests
    /// are per folder, at most 256 grants each.
    ///
    /// ```
    /// use hushos_core::*;
    /// let ledger = AreaLedger::new();
    /// let user = "00000001-abcd-4abc-8abc-abcdefabcdef".to_string();
    /// let identity = identity_create(user.clone(), vec![7u8; 32], 1)?;
    /// ledger.open_account(user.clone(), base64url_decode(identity.signing_public_key.clone())?, vec![7u8; 32])?;
    /// let me = OwnIdentities { user_id: user, identities: vec![] };
    /// let owed = ledger.grants_body(me, identity, "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".into(), vec![])?;
    /// assert_eq!(owed, GrantsCall::SyncFirst);
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    pub fn grants_body(
        &self,
        me: OwnIdentities,
        identity: IdentityEnvelope,
        group_id: String,
        missing: Vec<OwedGrant>,
    ) -> CoreResult<GrantsCall> {
        let caller = match self.caller(me, identity, &group_id, false)? {
            Ok(caller) => caller,
            Err(_) => return Ok(GrantsCall::SyncFirst),
        };
        let Caller { keys, state, chain, me, .. } = caller;
        let me_id = me.user_id.to_lowercase();
        let mut by_area: Vec<(String, Vec<Value>)> = vec![];
        // Folder and person ids as the ledger keeps them (lowercase), each owed grant once.
        let mut seen = std::collections::HashSet::new();
        let missing: Vec<OwedGrant> = missing
            .into_iter()
            .map(|owed| OwedGrant {
                workspace_id: owed.workspace_id.to_ascii_lowercase(),
                user_id: owed.user_id.to_ascii_lowercase(),
                ..owed
            })
            .filter(|owed| seen.insert((owed.workspace_id.clone(), owed.user_id.clone())))
            .collect();
        for owed in &missing {
            let grantee = chain
                .roster
                .entry(&owed.user_id.to_lowercase())
                .filter(|e| e.active_with(None))
                .ok_or_else(|| input(NOT_ACTIVE))?
                .clone();
            let held = state
                .areas
                .iter()
                .find(|(at, _)| *at == owed.workspace_id)
                .and_then(|(_, held)| held.as_ref());
            let Some((version, key, id_seed)) = held else { return Ok(GrantsCall::OpenFoldersFirst) };
            let ctx = AreaGrantContext {
                group_id: chain.group_id.clone(),
                workspace_id: owed.workspace_id.clone(),
                workspace_key_version: *version,
                grantee_user_id: grantee.user_id.clone(),
                grantee_key_version: grantee.key_version,
                granter_user_id: me_id.clone(),
                roster_version: chain.roster.roster_version,
                roster_digest: chain.roster_digest.clone(),
            };
            let envelope = area_grant_seal(
                key.to_vec(),
                ctx,
                Arc::clone(&chain),
                id_seed.clone(),
                decode("kemPublicKey", &owed.kem_public_key, None)?,
                keys.clone(),
            )?;
            let grant = json!({
                "workspaceId": owed.workspace_id,
                "workspaceKeyVersion": version,
                "granteeUserId": grantee.user_id,
                "granteeKeyVersion": grantee.key_version,
                "rosterVersion": chain.roster.roster_version,
                "rosterDigest": chain.roster_digest,
                "envelope": encode(&envelope),
            });
            match by_area.iter_mut().find(|(at, _)| *at == owed.workspace_id) {
                Some((_, list)) => list.push(grant),
                None => by_area.push((owed.workspace_id.clone(), vec![grant])),
            }
        }
        #[cfg(test)]
        self.after_signing();
        if self.call_still_holds(&group_id, state.generation, &chain)?.is_none() {
            return Ok(GrantsCall::SyncFirst);
        }
        let requests = by_area
            .into_iter()
            .flat_map(|(workspace_id, list)| {
                list.chunks(MAX_GRANTS_PER_CALL)
                    .map(|chunk| GrantsRequest {
                        workspace_id: workspace_id.clone(),
                        body: json!({ "grants": chunk }).to_string(),
                    })
                    .collect::<Vec<_>>()
            })
            .collect();
        Ok(GrantsCall::Grants { requests })
    }

    /// The join code an admin reads to someone they let in, the worker's
    /// `groupJoinCode`: over the committed chain ([`MemberJoinCode::SyncFirst`]
    /// without one), the roster at which `user_id`'s entry last became active,
    /// from `rosters` (route 5 from version 1; only those whose digest is the
    /// committed chain's at their version are read, and one missing from the
    /// run is refused). The code is given only when their entry there names
    /// exactly the keys of this account's contact pin of them, from the
    /// settings it last opened ([`MemberJoinCode::NotPinned`] without one,
    /// [`MemberJoinCode::OtherKeys`] for other keys).
    ///
    /// ```
    /// use hushos_core::*;
    /// let ledger = AreaLedger::new();
    /// let code = ledger.member_join_code(
    ///     "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".into(), "00000002-abcd-4abc-8abc-abcdefabcdef".into(), vec![])?;
    /// assert_eq!(code, MemberJoinCode::SyncFirst);
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    pub fn member_join_code(
        &self,
        group_id: String,
        user_id: String,
        rosters: Vec<SignedGroupStatement>,
    ) -> CoreResult<MemberJoinCode> {
        let user_id = user_id.to_lowercase();
        let Some(chain) = self.call_state(&group_id).chain else { return Ok(MemberJoinCode::SyncFirst) };
        let Some(version) = admitted_at(&chain.roster_digests, &rosters, &user_id)? else {
            return Ok(MemberJoinCode::NotAdmitted);
        };
        let Some(pin) = self.contact_pin(&user_id).filter(|pin| pin.user_id.eq_ignore_ascii_case(&user_id))
        else {
            return Ok(MemberJoinCode::NotPinned);
        };
        let digest = &chain.roster_digests[(version - 1) as usize];
        let entry = rosters
            .iter()
            .find(|signed| roster_digest(signed.statement.clone()) == *digest)
            .and_then(|signed| parse_roster(&signed.statement).ok())
            .and_then(|roster| roster.entry(&user_id).cloned());
        if !entry_is_pin(entry.as_ref(), &pin) {
            return Ok(MemberJoinCode::OtherKeys { roster_version: version });
        }
        Ok(MemberJoinCode::Code { roster_version: version, code: code_at(&chain, version)? })
    }

    /// An outbox entry read back after a lock or a relaunch, the worker's
    /// outbox reading (`readOutboxEntry`): `entry`, kept under `outbox_id` for
    /// `group_id` by `user_id`, opened under the device store key, then
    /// answered against the committed chain: [`OutboxCall::Landed`] when it
    /// holds the call's roster, [`OutboxCall::Superseded`] when it moved off
    /// the head the call was built on, [`OutboxCall::Hold`] when it is never
    /// sent (an admission is sent only while this account's contact pin of the
    /// person, from the settings it last opened, holds the keys the entry was
    /// built from, by key commitment; an app asks again before every attempt,
    /// after each wait and fix, since the pin can move between them), and only otherwise [`OutboxCall::Send`] with the very
    /// bytes the call was signed as. `CoreError::Sealed`: the entry did not
    /// open (another account root, after a master-key rotation; another
    /// family) or is not an entry, or not the one kept under `outbox_id`:
    /// delete it and tell the person a change was lost. Any other error
    /// (locked, `user_id` not the account unlocked) keeps it.
    ///
    /// ```
    /// use hushos_core::*;
    /// let ledger = AreaLedger::new();
    /// let user = "00000001-abcd-4abc-8abc-abcdefabcdef".to_string();
    /// let identity = identity_create(user.clone(), vec![7u8; 32], 1)?;
    /// ledger.open_account(user.clone(), base64url_decode(identity.signing_public_key.clone())?, vec![7u8; 32])?;
    /// let group = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".to_string();
    /// let id = "11111111-1111-4111-8111-111111111111".to_string();
    /// // Bytes that are no entry of this account's: unreadable, so the app deletes them.
    /// let lost = ledger.outbox_open(group.clone(), id.clone(), user, "AAAA".into());
    /// assert!(matches!(lost, Err(CoreError::Sealed(_))));
    /// // Asked for another account: an input error, and nothing is deleted.
    /// let other = ledger.outbox_open(group, id, "00000002-abcd-4abc-8abc-abcdefabcdef".into(), "AAAA".into());
    /// assert!(matches!(other, Err(CoreError::Input(_))));
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    pub fn outbox_open(
        &self,
        group_id: String,
        outbox_id: String,
        user_id: String,
        entry: String,
    ) -> CoreResult<OutboxCall> {
        let account = self.served_account().ok_or_else(|| input(NO_ACCOUNT))?;
        if !user_id.eq_ignore_ascii_case(&account.user_id) {
            return Err(input(OTHER_ACCOUNT));
        }
        let plaintext = open_bytes(&account.store_key, &account.user_id, &group_id, OUTBOX, &entry)?;
        let value: Value =
            serde_json::from_slice(&plaintext).map_err(|_| CoreError::Sealed(RECORD_UNREADABLE.into()))?;
        let head = self.call_state(&group_id).chain.map(|chain| chain.roster_digests.clone());
        let lookup = |user: &str| {
            let pin = self.contact_pin(user)?;
            Some((pin.user_id.to_lowercase(), pin_commitment(&pin)?))
        };
        let reading = Reading { id: Some(&outbox_id), pin: &lookup, head: head.as_deref() };
        entry_read(&value, &group_id, &reading).ok_or_else(|| CoreError::Sealed(NOT_AN_ENTRY.into()))
    }
}

#[cfg(test)]
type LedgerHook = Option<Box<dyn Fn(&AreaLedger)>>;
#[cfg(test)]
thread_local! {
    static AFTER_SIGNING: std::cell::RefCell<LedgerHook> = const { std::cell::RefCell::new(None) };
    static AFTER_OPENING: std::cell::RefCell<LedgerHook> = const { std::cell::RefCell::new(None) };
    /* Area grants this thread has sealed for a roster call's new keys: a full call seals only what it carries. */
    static GRANTS_SEALED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
impl AreaLedger {
    /* A lock, another account, or a commit while a call was signed: right before call_still_holds. */
    fn after_signing(&self) {
        AFTER_SIGNING.with(|hook| {
            if let Some(hook) = hook.borrow().as_ref() {
                hook(self)
            }
        });
    }
}

pub(crate) mod larger_key;
mod removal;
mod takeover;
pub use removal::*;

#[cfg(test)]
mod tests;
