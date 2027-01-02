//! The family write rules (docs/groups-design.md 2.6 and 2.10, flags F9 and
//! F14) and the keys they hold, the twin of the web worker's area ledger
//! (`packages/crypto/src/groups/area-ledger.ts`, which `session.ts` and
//! `session-groups.ts` use):
//!
//! - an area is written only under its **write version**: the latest the
//!   committed chain lists, held by a grant at that version, with the server
//!   agreeing and a root opened at that version whose key the chain committed
//!   to ([`AreaLedger::open_area`], [`AreaLedger::open_listed_node`]);
//! - every node key is held with the area key version its path is **rooted
//!   at** (the root opened under the area key at that version, each child
//!   under its parent's current key); a key reached through any previous key
//!   (option A's previous-root envelope, a parent's previous key, a walk's old
//!   key) is rooted nowhere: it reads and never writes ([`KEY_CHANGE_PENDING`]);
//! - a walk is held to the same rule: its fresh key goes only under a parent
//!   rooted at the write version (or pending in the same walk, made since the
//!   area's latest roster), a node at the target is carried only when its key
//!   is rooted there ([`NOT_CARRIED`]), and the area's root is re-keyed only by
//!   a roster ([`AREA_ROOT`]).
//!
//! The web keeps these in its crypto worker; the apps keep one `AreaLedger`
//! per unlocked session (the File Provider and the DocumentsProvider build
//! theirs from listings, as the worker does after a reload). It holds keys
//! and decides; it never fetches. The shared fixtures run the same scenarios
//! through both twins (`fixtures/web-area-ledger.json`, written by
//! `packages/crypto/scripts/area-ledger-fixtures.ts`, and
//! `packages/crypto/src/__fixtures__/core-area-ledger.json`, by
//! `examples/area_ledger_fixtures.rs`), and the fuzz target `area_ledger`
//! compares them on any sequence of steps.
//!
//! Area state is kept per (family, area): an area resolves only through the
//! family [`AreaLedger::open_area`] derived its id under, so another family's
//! member list (one a removed member manages, say) can neither move an area's
//! write version nor drop its keys; its listing of the area, or of the
//! account's own workspace ([`AreaLedger::open_personal_workspace`]), is
//! ignored and reported ([`AreaLedger::foreign_listings`]). A chain older than
//! the one held, or another at its version, is refused.
//!
//! A walk runs one node at a time through [`AreaLedger::rotate_node`], which
//! makes the fresh key, re-keys the node's records with it
//! (`rotation_records.rs`, the twin of the worker's `rekeyNode`) and only then
//! marks the key pending, as the worker's `rotateKey` does: a node whose
//! records do not re-key leaves nothing behind. A refused batch is dropped
//! with [`AreaLedger::rotate_drop`], or [`AreaLedger::rotate_drop_all`] when
//! the app lost track of it. [`AreaLedger::record_verdict`] and
//! [`AreaLedger::copy_form`] judge records against the chain this ledger
//! committed (`group_verdicts.rs`, the twin of the worker's `recordVerdicts`
//! and `judgeWith`).

use crate::account::identity::IdentityKeys;
use crate::drive::add_links_document::ADD_LINKS_DOCUMENT;
use crate::drive::drive::{
    document_open, document_plaintext, document_seal, node_open_checked, node_wrap_checked,
    version_envelope_len, DocumentContext, NodeKeyContext,
};
use crate::drive::kept::{judge_kept_in, KeptFamily, KeptKeys, KeptWorkspaceKey};
use crate::drive::look::{judge_look_in, KeptLook, LookPaths};
use crate::drive::past::{VersionRead, VersionToRead};
use crate::drive::record_verdicts::{asked_prior, family_copy_prior, key_change_prior, lacks_half};
use crate::drive::signature_halves::SignatureHalves;
use crate::drive::walk_looks::{LookStep, WalkLooks};
use crate::groups::area_batch::{AheadKeys, Unwrapped};
use crate::groups::device_people::DevicePeople;
use crate::groups::family_shares::{EndedShare, FamilyCarry};
use crate::groups::group_trust::{AcceptedRosters, GroupPin};
use crate::groups::group_trust::{GroupReading, GroupVerdict, SuccessionCache};
use crate::groups::group_verdicts::{
    copy_prior, Closers, GroupWriter, Judge, JudgedRecord, PastSigners, RecordReader, RecordStatement,
    RecordVerdict, ServedRecord,
};
use crate::groups::groups::{area_key_commitment, area_root_check, area_write_version};
use crate::groups::replaced_look::{Asking, Ground, PutBack, Waiting};
use crate::groups::rotation_records::{
    carried_only, carry_items, opens_whole, rekey_node_records, rekey_past, reseal_grants, OldKeys,
    ResealedGrants, RotatedNode, RotatingNode,
};
use crate::primitives::bytes::{random, SecretBytes};
use crate::primitives::canonical::uuid;
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::ids::{check_id, IdKind};
use crate::primitives::signatures::{signing_public_key_of, Integrity};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

/// A write in a family folder under a key whose path is not rooted at the
/// folder's current key: a key change has not reached it yet. Uploads wait it
/// out, as for the server's 409 `rotating`.
pub const KEY_CHANGE_PENDING: &str = "This folder’s keys changed: the key change has not reached it yet.";
/// A walk handed a key it reached only through one the rotation replaces: the
/// item is not carried into the new tree.
pub const NOT_CARRIED: &str =
    "This item was added under a key the key change replaces, so it is not carried over.";
/// A write under keys the session no longer has as current.
pub const KEYS_CHANGED: &str = "This folder’s keys changed. Reload to continue.";
/// A family folder read before its member list was checked on this device.
pub const NOT_CHECKED_KEYS: &str = "Couldn’t check this folder’s keys. Reload to continue.";
/// Anything in Drive that would wrap a key straight under a family folder's area key.
pub const AREA_ROOT: &str = "A family folder’s top level changes only with the family’s member list.";
/// A family folder's top level whose key is not the one its member list committed to.
pub const NOT_COMMITTED_ROOT: &str = "This folder’s key is not the one the family’s member list names.";
const OPEN_DRIVE: &str = "Open Drive again to continue.";
const OLDER_WORKSPACE_KEY: &str = "This folder was wrapped under an older workspace key.";
const OPEN_PARENT: &str = "Open the containing folder first.";
const OLDER_FOLDER_KEY: &str = "This item was wrapped under an older folder key.";
const OWN_WORKSPACE: &str = "This was refused: it claims to be a folder of your own.";
pub(crate) const NO_CHAIN: &str = "Check the family’s member list first.";
/// Nothing of the family is open from what this device kept ([`AreaLedger::open_device`]).
pub const DEVICE_CLOSED: &str = "This family isn’t open from this device.";
pub(crate) const NOT_THE_FAMILYS: &str = "This folder does not belong to the family.";
pub(crate) const NOT_LISTED: &str = "This folder is not on the family’s member list.";
const ITEM_CHANGED: &str = "This item changed since it was opened. Refresh and retry.";
const FAMILY_FOLDER: &str = "This was refused: it is a family folder.";
/* The web worker's words for a family folder's document that does not open under its current key. */
pub const DOCUMENT_NOT_CURRENT: &str = "This document is not sealed under the folder’s current key.";
/// The list of what opens a folder's links has calls of its own (drive/add_links.rs).
const LINKS_STAY: &str = "The keys of a folder’s links don’t leave the core.";
const NOT_AREA_DOCUMENT: &str = "Only a family folder's documents are sealed here.";
/// A walk handed a node outside the family folders: personal rotations re-seal as the apps always have.
pub const NOT_A_FAMILY_FOLDER: &str = "Only a family folder's items are re-keyed here.";
/// A node in a family folder with a share or link the walk was not told to carry
/// (docs/family-sharing-design.md 3): only shares whose record verifies and whose
/// digest is on the folder's list are re-sealed ([`AreaLedger::rotate_node_carrying`]),
/// since re-sealing one the server alone lists would hand the fresh node key to
/// whoever it names.
pub const SHARED_IN_FAMILY: &str =
    "This item has a share or link this device couldn’t check, so it was not re-keyed.";
/// A copy out of, or a verdict in, a folder the family's committed chain does not list, or that was
/// not opened under this family here.
pub const NOT_THIS_FAMILYS: &str = "This folder is not one of this family’s.";
/// A verdict or a walk before the account was opened on the ledger ([`AreaLedger::open_account`]).
pub const NO_ACCOUNT: &str = "Unlock your account first.";
/// A reader or signing seed that is not the unlocked account's.
pub const NOT_THIS_ACCOUNT: &str = "These keys are not this account's. Unlock again and retry.";
/// A chain older than the one this device already holds for the family (a
/// background acceptance that lost a race with the foreground's): refused,
/// and nothing of it (the record, the pin) is to be written.
pub const OLDER_CHAIN: &str = "This device already holds a later member list for this family. Sync again.";
/// Another chain at the very roster version held for the family, with another
/// digest: a split view, never committed. An app reports it as the fork (the
/// hard warning); acceptance with the session's committed chain as a mark
/// (core step 3, `accept_served`) answers the fork before this.
pub const SPLIT_CHAIN: &str = "This family’s member list was shown differently to this device.";
/// An acceptance of a family [`AreaLedger::forget_group`] let go of after the
/// acceptance began: what it verified was against what the wipe dropped, so
/// nothing of it is committed, uncommitted or kept, and it is never tried again
/// within the call (an account error). The web's `FAMILY_FORGOTTEN`.
pub const FAMILY_FORGOTTEN: &str =
    "This family was removed from this device while it was being checked. Sync again.";
/// A wipe ([`AreaLedger::forget_group`]) whose held guard disagrees with the
/// session's floor (other first keys, or another roster or group key at one
/// version): two histories this device accepted. Nothing is dropped, so the
/// floor stays a mark. The web's `GUARD_CONFLICT`.
pub const GUARD_CONFLICT: &str =
    "This family looks different from what this device already checked, so nothing of it was removed.";
/// A wipe ([`AreaLedger::forget_group`]) whose held guard is past the
/// session's floor (a later roster or group key): it holds digests only at its
/// own versions, so it cannot show the floor is on its history. Nothing is
/// dropped; the app accepts up to the guard first (which checks the history
/// between them, and reports a fork), then wipes. The web's `GUARD_AHEAD`.
pub const GUARD_AHEAD: &str =
    "This device already checked a later member list for this family. Sync it first, then remove it.";

/// Settings served as none after settings that opened, within one unlock.
pub(crate) const OLDER_SETTINGS: &str =
    "The server sent older settings than this device has opened, so nothing was changed.";
/// An acceptance before the app opened the account's settings.
pub(crate) const OPEN_SETTINGS: &str = "Open your settings first.";

/* A live area as a roster call grants it: its write version, the key held there, and its id seed. */
pub(crate) type HeldArea = (u64, Zeroizing<Vec<u8>>, String);

/* What a roster call is built from (AreaLedger::call_state). */
pub(crate) struct CallState {
    pub(crate) generation: u64,
    pub(crate) chain: Option<Arc<AcceptedRosters>>,
    pub(crate) seed: Option<Zeroizing<Vec<u8>>>,
    pub(crate) areas: Vec<(String, Option<HeldArea>)>,
}

/* What an acceptance needs of the unlocked account. */
pub(crate) struct ServedAccount {
    pub(crate) user_id: String,
    pub(crate) signing_public_key: Vec<u8>,
    pub(crate) store_key: Zeroizing<[u8; 32]>,
    pub(crate) generation: u64,
}

/// Why a family folder may not be written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum AreaBlock {
    /// The grant this device holds is for an earlier version than the chain's latest.
    NoGrantAtLatest,
    /// The server reports an earlier version than the chain lists.
    ServerBehind,
    /// The server reports a later version than the chain lists.
    ServerAhead,
    /// No root has been opened at the latest version yet.
    RootUnknown,
    /// The root last opened was at an earlier version.
    RootBehind,
}

impl AreaBlock {
    /// The web's name for it (`groupOpenArea`'s `reason`).
    pub fn name(self) -> &'static str {
        match self {
            AreaBlock::NoGrantAtLatest => "no-grant-at-latest",
            AreaBlock::ServerBehind => "server-behind",
            AreaBlock::ServerAhead => "server-ahead",
            AreaBlock::RootUnknown => "root-unknown",
            AreaBlock::RootBehind => "root-behind",
        }
    }
}

/// One node of a walk that carries shares and links
/// ([`AreaLedger::rotate_node_carrying`]): the node as the rotation call sends
/// it, the shares and links carried (ids, in the order judged), those ended
/// and why, and how many carried records are by people since removed that
/// this device could not check against a list it saw before (for the manager
/// to look over: "shares carried: N, from people now removed: M").
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct CarriedNode {
    pub node: RotatedNode,
    pub carried: Vec<String>,
    pub ended: Vec<EndedShare>,
    pub from_removed: u32,
}

/// What opening a family folder's key found: the version held, and whether
/// (and why not) the folder may be written now.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct AreaOpened {
    pub version: u64,
    pub writable: bool,
    pub reason: Option<AreaBlock>,
    /// The area as a pin may record it ([`crate::merge_pin`]): the only way an area enters one.
    pub pin_area: Arc<crate::account::device_record::OpenedArea>,
}

/* Forget a family as an app does with a guard store that works: store each guard handed back, then ask again. */
#[cfg(test)]
pub(crate) fn forget_fully(ledger: &AreaLedger, group_id: &str) {
    let mut held = crate::account::device_record::FamilyGuard::Absent;
    while let Some(pin) =
        ledger.forget_group(group_id.into(), held, "2026-10-15T00:00:00.000Z".into()).unwrap().guard
    {
        held = crate::account::device_record::FamilyGuard::Held { pin };
    }
}

/// What [`AreaLedger::forget_group`] did: `forgotten` (whether this session
/// held anything of the family) when it forgot, with `guard` none; or nothing
/// dropped, and `guard` the family guard to store before asking again
/// (`unreadable` when the held guard could not be read: the floor's alone).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct GroupForget {
    pub forgotten: bool,
    pub guard: Option<GroupPin>,
    /// The floor's digests, which `guard` is merged by ([`crate::merge_pin`]); none with it.
    pub history: Option<Arc<crate::account::device_record::PinHistory>>,
    pub unreadable: bool,
}

/// A family folder's workspace document as sealed here: the envelope, and the
/// area key version it went under, which the write names so the server can
/// refuse a list sealed under a key a key change has replaced (a first list
/// written by a device that has not caught up, which no other member could open).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SealedDocument {
    pub envelope: Vec<u8>,
    pub key_version: u64,
}

/// A node key envelope as a listing serves it, with its previous one while a rotation runs.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ServedNodeKey {
    pub node_id: String,
    pub parent_id: String,
    pub parent_key_epoch: u64,
    pub key_epoch: u64,
    pub key_envelope: Vec<u8>,
    pub prev_key_envelope: Option<Vec<u8>>,
    pub prev_key_epoch: Option<u64>,
    pub prev_parent_key_epoch: Option<u64>,
}

/// A node as rotation work serves it, as far as its key goes.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RotatingNodeKey {
    pub node_id: String,
    pub parent_id: String,
    /// The parent's key epoch the node's key is wrapped under now: the walk's target for a rotated parent.
    pub parent_key_epoch: u64,
    /// The node's key epoch now, and the parent epoch its envelope was wrapped under.
    pub key_epoch: u64,
    pub wrapped_parent_key_epoch: u64,
    pub key_envelope: Vec<u8>,
}

/// A committed chain listing a workspace that is not its family's: a folder
/// another family opened here (`opened_by`), or the account's own workspace
/// (`opened_by` none). Ignored for every decision; shown as a warning.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ForeignListing {
    pub group_id: String,
    pub workspace_id: String,
    pub opened_by: Option<String>,
}

/// A node key the session holds, at its epoch: the app's copy to wipe.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct HeldNodeKey {
    pub key: SecretBytes,
    pub epoch: u64,
}

/// A new node's key and its envelope under the parent.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct NewNodeKey {
    pub key: SecretBytes,
    pub key_envelope: Vec<u8>,
}

/// One node of a walk's key half ([`AreaLedger::rotate_key`], for the shared
/// scenarios and the fuzz target): its key envelope under the parent's key at
/// the target; the node's key as it was (`old_key`); and, unless the node was
/// only re-wrapped under a re-keyed parent (`rewrap`), the fresh key that
/// replaces it. Apps never see one: [`AreaLedger::rotate_node`] keeps both keys.
#[derive(Debug, Clone)]
pub struct RotatedKey {
    pub key_envelope: Vec<u8>,
    pub rewrap: bool,
    pub old_key: Option<SecretBytes>,
    pub fresh_key: Option<SecretBytes>,
}

type Slot = (String, String);
/* Whether a key opens a node's name and every version. */
type Whole<'a> = &'a dyn Fn(&[u8]) -> bool;
/* (group id, workspace id). */
type AreaSlot = (String, String);

struct Held {
    key: Zeroizing<Vec<u8>>,
    epoch: u64,
    own: bool,
}

struct Pending {
    fresh: Zeroizing<Vec<u8>>,
    epoch: u64,
    /* None for a node whose own key opens for nobody: only what was kept opens what is inside. */
    old: Option<Zeroizing<Vec<u8>>>,
    old_epoch: u64,
    /* What the parent key the fresh one is wrapped under is rooted at. */
    rooted_at: Option<u64>,
}

#[derive(Default)]
struct WorkspaceKeys {
    current: u64,
    keys: BTreeMap<u64, Zeroizing<Vec<u8>>>,
}

#[derive(Clone)]
struct OpenedArea {
    #[allow(dead_code)]
    id_seed: String,
    version: u64,
}

/* The worker's Drive key store (session.ts) and its group session's area state (session-groups.ts). */
#[derive(Default)]
struct State {
    workspace_keys: HashMap<String, WorkspaceKeys>,
    own: HashMap<Slot, Held>,
    guest: HashMap<Slot, Held>,
    own_prev: HashMap<Slot, Held>,
    guest_prev: HashMap<Slot, Held>,
    lineage: HashMap<Slot, Option<u64>>,
    pending: HashMap<Slot, Pending>,
    root_opened_under: HashMap<Slot, u64>,
    /* Per (family, area): never per area alone, so one family's chain never moves another's area. */
    area_write: HashMap<AreaSlot, u64>,
    blocked: HashMap<AreaSlot, AreaBlock>,
    root_seen_at: HashMap<AreaSlot, u64>,
    /* Each area's root node: the first top-level row, at the write version, whose key the chain committed to. */
    root_ids: HashMap<AreaSlot, String>,
    /* The account's own workspaces: never an area, whatever a family's roster lists. */
    personal: std::collections::HashSet<String>,
    /* What the web's group session holds: committed chains by group, and areas opened per group. */
    chains: HashMap<String, Arc<AcceptedRosters>>,
    opened: HashMap<String, BTreeMap<String, OpenedArea>>,
    /* Families whose last acceptance was the fork (uncommit with fork): verdicts by personal keys alone; their folders' keys are held back (held_back). */
    forked: std::collections::HashSet<String>,
    /*
     * Families whose list was refused, a fork or not, and none accepted since: nothing of them is opened
     * from what this device kept, whose list is the one from before the refusal (begin_device).
     */
    refused: std::collections::HashSet<String>,
    /* The unlocked account: its user id and current signing public key (open_account). */
    account: Option<(String, Vec<u8>)>,
    /* The device store key, derived from the account root at open_account; wiped when dropped. */
    store_key: Option<Zeroizing<[u8; 32]>>,
    /* The account root itself, for the identities' private halves (consent.rs); wiped when dropped. */
    account_root: Option<Zeroizing<Vec<u8>>>,
    /*
     * Drawn afresh (next_generation) by every ledger and by open_account and clear: an acceptance commits
     * only under the account it began with, and nothing begun in one ledger matches another's.
     */
    generation: u64,
    /* The settings document's group pins as last opened (use_settings), and whether it opened. */
    settings: Option<Settings>,
    /*
     * Per family, the highest chain committed in this session: accept_served's
     * floor and mark. A refusal's uncommit never drops it; only forget_group and
     * clear do, so a run that lost to a later commit can never take an older chain.
     */
    floors: HashMap<String, Arc<AcceptedRosters>>,
    /*
     * Per family, bumped by every forget_group and kept through it (a new state, a new generation,
     * starts it again): an acceptance commits only into the family as it found it (commit_served).
     */
    forgets: HashMap<String, u64>,
    /* Joining (join.rs): the hidden positions issued per code, the family's wrong pair, the joins records used. */
    joins: crate::groups::join::JoinBook,
    /*
     * Group key seeds this device opened (roster_calls.rs, open_group_key), by (family, key
     * version): only the committed chain's current key is kept, and a commit that moves the
     * family to a later key drops the earlier ones, as the worker's `seeds`.
     */
    seeds: HashMap<(String, u64), Zeroizing<Vec<u8>>>,
    /* What this device kept of each family, open to be read before the server is asked (device_ledger.rs). */
    devices: HashMap<String, Device>,
    /* What a look at a member's batch still asks of an item, or puts back in its key change (replaced_look.rs). */
    waiting: HashMap<Slot, Waiting>,
    /* The highest version of a family folder's list of its links read here (drive/add_links.rs). */
    links_seen: HashMap<String, u64>,
    /* Per folder, who may close a file's past keys (use_past_signers). */
    past_signers: HashMap<String, Arc<PastSigners>>,
}

/*
 * A family's device ledger: an area ledger apart from this one, so no key, lineage or root seen
 * crosses either way. `closed` counts how often it was taken back, by a refused list, a wipe or the
 * app: an opening begun before that holds nothing (hold_device).
 */
#[derive(Default)]
struct Device {
    ledger: Option<Arc<AreaLedger>>,
    /* Its writers as they were kept (device_people.rs), none until they are open too. */
    people: Option<DevicePeople>,
    closed: u64,
}

/* A family folder's key as this session opened it, at the version the member list has now (area_to_keep). */
pub(crate) struct AreaToKeep {
    pub(crate) user_id: String,
    pub(crate) store_key: Zeroizing<[u8; 32]>,
    pub(crate) chain: Arc<AcceptedRosters>,
    pub(crate) version: u64,
    pub(crate) id_seed: String,
    pub(crate) key: Zeroizing<Vec<u8>>,
}

/* A family as its accepted member list and this session have it (stored_family.rs). */
pub(crate) struct FamilyNow {
    pub(crate) account: ServedAccount,
    pub(crate) member: bool,
    /* The folders the list names now, those deleted from it, and those opened here at the version they are written under. */
    pub(crate) listed: Vec<String>,
    pub(crate) retired: Vec<String>,
    pub(crate) opened: HashMap<String, u64>,
}

/* What an opening from the device began with: the account, and how often the family was taken back. */
pub(crate) struct DeviceBegun {
    pub(crate) account: ServedAccount,
    epoch: u64,
    closed: u64,
}

/*
 * The settings last used for the account (use_settings_envelope): the document's group pins and
 * contact pins as the worker keeps them (`{ ...settings.groups }`, `{ ...settings.contacts }`), or
 * none when no document opened.
 */
pub(crate) struct Settings {
    pub(crate) user_id: String,
    /* By family id, exactly as filed: checked only when acceptance reads the family's (HeldPin). */
    pub(crate) pins: HashMap<String, HeldPin>,
    /* The contacts object's members in document order: the only pins a roster call or join code reads. */
    pub(crate) contacts: Vec<(String, serde_json::Value)>,
    /* By family id, the family check records as filed (`familyChecks`): read only when acceptance takes the family's marks. */
    pub(crate) checks: HashMap<String, serde_json::Value>,
    pub(crate) opened: bool,
    /*
     * The highest settings version opened in this unlock (0: none opened): a document below it is
     * an older copy the server served again, and would drop pins (refused, OLDER_SETTINGS).
     */
    pub(crate) settings_version: u64,
}

/* What a settings document gives the ledger: the group pins, the contacts in order, the family checks. */
pub(crate) type SettingsParts =
    (HashMap<String, HeldPin>, Vec<(String, serde_json::Value)>, HashMap<String, serde_json::Value>);

/* A family's settings pin as held: the raw JSON a document carried, or one the fixtures handed in typed. */
#[derive(Clone)]
pub(crate) enum HeldPin {
    Raw(serde_json::Value),
    #[cfg(feature = "fixtures")]
    Typed(GroupPin),
}

/* The session rows opened in, and whether their folder was open: what `still_opens` asks afterwards. */
#[derive(Clone, Copy)]
pub(crate) struct LeftAs {
    generation: u64,
    open: bool,
}

fn slot(workspace_id: &str, node_id: &str) -> Slot {
    (workspace_id.to_string(), node_id.to_string())
}

fn refused(message: &str) -> CoreError {
    input(message)
}

/*
 * Why `chain` may not be committed over `held` (a family's floor, or the chain
 * committed now), or none when it extends it: it must reach as far
 * (OLDER_CHAIN otherwise: a roster or a group key short of it) and pass
 * through it, its roster digest at the held roster version and its group key
 * at the held key version (SPLIT_CHAIN otherwise: another history beside it).
 * The roster alone is not enough: two successions to other keys at one roster
 * version leave the roster digest the same. The web's `overtakenBy`.
 */
fn overtaken_by(held: &AcceptedRosters, chain: &AcceptedRosters) -> Option<&'static str> {
    if held.roster.roster_version > chain.roster.roster_version {
        return Some(OLDER_CHAIN);
    }
    let at = |version: u64| version.checked_sub(1).and_then(|at| usize::try_from(at).ok());
    let digest = at(held.roster.roster_version).and_then(|at| chain.roster_digests.get(at));
    if digest != Some(&held.roster_digest) {
        return Some(SPLIT_CHAIN);
    }
    if held.group_key_version > chain.group_key_version {
        return Some(OLDER_CHAIN);
    }
    let key = at(held.group_key_version).and_then(|at| chain.group_keys.get(at));
    if key != Some(&held.group_key) {
        return Some(SPLIT_CHAIN);
    }
    None
}

fn ctx(
    workspace_id: &str,
    node_id: &str,
    parent_id: &str,
    parent_key_epoch: u64,
    key_epoch: u64,
) -> NodeKeyContext {
    NodeKeyContext {
        workspace_id: workspace_id.to_string(),
        node_id: node_id.to_string(),
        parent_id: parent_id.to_string(),
        parent_key_epoch,
        key_epoch,
    }
}

impl State {
    /* ------------------------------------------------------------ */
    /* Which workspaces are areas, and the version each is written under */
    /* ------------------------------------------------------------ */

    /* The families that opened the area here (one, unless something is badly wrong). */
    fn opened_by(&self, workspace_id: &str) -> Vec<String> {
        let mut groups: Vec<String> = self
            .opened
            .iter()
            .filter(|(_, areas)| areas.contains_key(workspace_id))
            .map(|(group_id, _)| group_id.clone())
            .collect();
        groups.sort();
        groups
    }

    /*
     * A family folder whose family has no chain committed here now: a refusal or a fork since it
     * was opened (`uncommit`). None of its keys is handed out or used, held or listed, until a
     * chain is committed again (the worker's `heldBack`); forgetting the family drops them.
     */
    fn held_back(&self, workspace_id: &str) -> bool {
        self.opened_by(workspace_id).iter().any(|group_id| !self.chains.contains_key(group_id))
    }

    /* How many committed chains list the area. */
    fn listings(&self, workspace_id: &str) -> usize {
        self.chains.values().filter(|chain| chain.area_keys.contains_key(workspace_id)).count()
    }

    /*
     * The family an area is resolved through: the one it was opened under (open_area checked its
     * id as derived under it), and only while no second committed chain lists it.
     */
    fn family_of(&self, workspace_id: &str) -> Option<String> {
        // The family it was opened under, whatever another family's chain lists (only a warning:
        // `foreign_listings`); an area no family opened resolves through none.
        let families = self.opened_by(workspace_id);
        if families.len() != 1 {
            return None;
        }
        families.into_iter().next()
    }

    fn foreign_listings(&self) -> Vec<ForeignListing> {
        let mut out = vec![];
        for (group_id, chain) in &self.chains {
            for workspace_id in chain.area_keys.keys() {
                let families = self.opened_by(workspace_id);
                if self.personal.contains(workspace_id) {
                    out.push(ForeignListing {
                        group_id: group_id.clone(),
                        workspace_id: workspace_id.clone(),
                        opened_by: None,
                    });
                } else if !families.is_empty() && !families.contains(group_id) {
                    out.push(ForeignListing {
                        group_id: group_id.clone(),
                        workspace_id: workspace_id.clone(),
                        opened_by: families.into_iter().next(),
                    });
                }
            }
        }
        out.sort_by(|a, b| (&a.group_id, &a.workspace_id).cmp(&(&b.group_id, &b.workspace_id)));
        out
    }

    fn is_area(&self, workspace_id: &str) -> bool {
        if self.personal.contains(workspace_id) {
            return false;
        }
        !self.opened_by(workspace_id).is_empty()
            || self.listings(workspace_id) > 0
            || self.area_write.keys().any(|(_, ws)| ws == workspace_id)
            || self.blocked.keys().any(|(_, ws)| ws == workspace_id)
            || self.root_seen_at.keys().any(|(_, ws)| ws == workspace_id)
    }

    /* The family and version an area is read under; none for a workspace that is no family's area. */
    fn read_at(&self, workspace_id: &str) -> CoreResult<Option<(AreaSlot, u64)>> {
        if !self.is_area(workspace_id) {
            return Ok(None);
        }
        let group_id = self.family_of(workspace_id).ok_or_else(|| refused(NOT_CHECKED_KEYS))?;
        let at = (group_id, workspace_id.to_string());
        let version = *self.area_write.get(&at).ok_or_else(|| refused(NOT_CHECKED_KEYS))?;
        Ok(Some((at, version)))
    }

    fn read_version(&self, workspace_id: &str) -> CoreResult<Option<u64>> {
        Ok(self.read_at(workspace_id)?.map(|(_, version)| version))
    }

    fn write_version(&self, workspace_id: &str) -> CoreResult<Option<u64>> {
        let Some((at, version)) = self.read_at(workspace_id)? else {
            return Ok(None);
        };
        if self.blocked.contains_key(&at) {
            return Err(refused(KEYS_CHANGED));
        }
        // Only once a root wrapped under this very version was opened here. A root seen under
        // an earlier version is a key change this device committed but has not listed yet (a
        // sync between its acceptance and its root listing): a wait, which the next listing
        // ends. No root seen at all, or one past the chain, is not.
        match self.root_seen_at.get(&at) {
            Some(seen) if *seen == version => Ok(Some(version)),
            Some(seen) if *seen < version => Err(refused(KEY_CHANGE_PENDING)),
            _ => Err(refused(KEYS_CHANGED)),
        }
    }

    fn unwritable(&self, at: &AreaSlot, latest: u64) -> Option<AreaBlock> {
        if let Some(reason) = self.blocked.get(at) {
            return Some(*reason);
        }
        match self.root_seen_at.get(at) {
            Some(seen) if *seen == latest => None,
            None => Some(AreaBlock::RootUnknown),
            Some(_) => Some(AreaBlock::RootBehind),
        }
    }

    fn require_writable(&self, workspace_id: &str) -> CoreResult<()> {
        if let Some(version) = self.write_version(workspace_id)? {
            let held = self.workspace_keys.get(workspace_id).is_some_and(|w| w.keys.contains_key(&version));
            if !held {
                return Err(refused(KEYS_CHANGED));
            }
        }
        Ok(())
    }

    /*
     * A root a listing just opened under the area key at `parent_key_epoch`: seen only when its
     * family's chain committed to its key there; an older root that holds never lowers what was
     * seen, and the first that holds is the area's root node from then on.
     */
    fn root_seen(
        &mut self,
        workspace_id: &str,
        node_id: &str,
        parent_key_epoch: u64,
        root_key: &[u8],
    ) -> CoreResult<bool> {
        if !self.is_area(workspace_id) {
            return Ok(true);
        }
        // Without its family's committed chain nothing says which root is current: no write until one.
        let Some(group_id) = self.family_of(workspace_id) else {
            return Ok(true);
        };
        let Some(chain) = self.chains.get(&group_id).cloned() else {
            return Ok(true);
        };
        let at = (group_id, workspace_id.to_string());
        if area_root_check(chain, workspace_id.to_string(), parent_key_epoch, root_key.to_vec()).is_err() {
            // A root refused at the version seen, or at the write version itself, leaves no root
            // seen: the area reads as a key change that went wrong (KEYS_CHANGED), not one still on
            // its way, until a committed root at the write version opens.
            if self.root_seen_at.get(&at) == Some(&parent_key_epoch)
                || self.area_write.get(&at) == Some(&parent_key_epoch)
            {
                self.root_seen_at.remove(&at);
            }
            return Ok(false);
        }
        let seen = self.root_seen_at.get(&at).copied();
        if seen.is_none_or(|seen| seen < parent_key_epoch) {
            self.root_seen_at.insert(at.clone(), parent_key_epoch);
        }
        // Only a root at the area's write version names the root node: an older top-level row (one
        // a removed member holding an old area key could plant) never wins it.
        if self.area_write.get(&at) == Some(&parent_key_epoch) {
            self.root_ids.entry(at).or_insert_with(|| node_id.to_string());
        }
        Ok(true)
    }

    /* Whether a top-level row is another node than the root its family's area already has. */
    fn not_the_root(&self, workspace_id: &str, node_id: &str) -> bool {
        let Some(group_id) = self.family_of(workspace_id) else {
            return false;
        };
        self.root_ids.get(&(group_id, workspace_id.to_string())).is_some_and(|root| root != node_id)
    }

    fn commit(&mut self, chain: Arc<AcceptedRosters>) -> CoreResult<()> {
        // The family's floor first: the highest chain committed this session, which a refusal's
        // uncommit leaves in place, so no chain below it (or beside it) is ever committed again;
        // then the chain committed now. The whole of each, its group key included, checked here
        // again: a run verified against an earlier floor commits nothing beside a later one.
        for held in [self.floors.get(&chain.group_id), self.chains.get(&chain.group_id)].into_iter().flatten()
        {
            if let Some(refusal) = overtaken_by(held, &chain) {
                return Err(refused(refusal));
            }
        }
        let group_id = chain.group_id.clone();
        for workspace_id in chain.area_keys.keys() {
            let at = (group_id.clone(), workspace_id.clone());
            match area_write_version_of(&chain, workspace_id) {
                None => {
                    self.area_write.remove(&at);
                    self.root_seen_at.remove(&at);
                }
                Some(version) => {
                    self.area_write.insert(at, version);
                }
            }
        }
        self.forked.remove(&group_id);
        self.refused.remove(&group_id);
        // The floor moves to a later roster, or to a later group key at the same roster (a
        // succession the roster that dropped a holder ties to itself, served after it).
        let higher = self.floors.get(&group_id).is_none_or(|floor| {
            floor.roster.roster_version < chain.roster.roster_version
                || (floor.roster.roster_version == chain.roster.roster_version
                    && floor.group_key_version < chain.group_key_version)
        });
        if higher {
            self.floors.insert(group_id.clone(), Arc::clone(&chain));
        }
        // Seeds of keys the family has replaced sign nothing any more.
        let current = chain.group_key_version;
        self.seeds.retain(|(group, version), _| *group != group_id || *version >= current);
        // The check has answered: from here on its word says who wrote what, not the device's (device_people.rs).
        if let Some(device) = self.devices.get_mut(&group_id) {
            device.people = None;
        }
        self.chains.insert(group_id, chain);
        Ok(())
    }

    /* What the device kept of the family is read no more: none of its keys stays here. */
    fn close_device(&mut self, group_id: &str) {
        let device = self.devices.entry(group_id.to_string()).or_default();
        device.ledger = None;
        device.people = None;
        device.closed += 1;
    }

    fn uncommit(&mut self, group_id: &str, fork: bool) {
        self.close_device(group_id);
        self.area_write.retain(|(group, _), _| group != group_id);
        self.chains.remove(group_id);
        self.refused.insert(group_id.to_string());
        if fork {
            self.forked.insert(group_id.to_string());
        } else {
            self.forked.remove(group_id);
        }
    }

    fn forget_group(&mut self, group_id: &str) {
        self.close_device(group_id);
        let opened: Vec<String> =
            self.opened.get(group_id).map(|areas| areas.keys().cloned().collect()).unwrap_or_default();
        for workspace_id in opened {
            self.drop_workspace(&workspace_id);
        }
        self.area_write.retain(|(group, _), _| group != group_id);
        self.blocked.retain(|(group, _), _| group != group_id);
        self.root_seen_at.retain(|(group, _), _| group != group_id);
        self.root_ids.retain(|(group, _), _| group != group_id);
        self.opened.remove(group_id);
        self.chains.remove(group_id);
        self.forked.remove(group_id);
        self.floors.remove(group_id);
        // An acceptance begun before this commits nothing (commit_served).
        *self.forgets.entry(group_id.to_string()).or_default() += 1;
        self.seeds.retain(|(group, _), _| group != group_id);
        // A join that committed and then could not be kept may run again; the hidden positions stay.
        self.joins.forget(group_id);
    }

    /* The reader the app passes, held to the unlocked account: its id and its current signing key. */
    fn check_reader(&self, reader: &RecordReader) -> CoreResult<()> {
        let (user_id, signing_public_key) = self.account.as_ref().ok_or_else(|| refused(NO_ACCOUNT))?;
        if !reader.user_id.eq_ignore_ascii_case(user_id) || reader.keys.current != *signing_public_key {
            return Err(refused(NOT_THIS_ACCOUNT));
        }
        Ok(())
    }

    /* A signing seed the app passes, held to the unlocked account's current signing key. */
    fn check_seed(&self, signing_seed: &[u8]) -> CoreResult<()> {
        let (_, signing_public_key) = self.account.as_ref().ok_or_else(|| refused(NO_ACCOUNT))?;
        if signing_public_key_of(signing_seed)? != *signing_public_key {
            return Err(refused(NOT_THIS_ACCOUNT));
        }
        Ok(())
    }

    /* The family a folder is read under: the one it was opened under here, and only that one. */
    fn check_family(&self, group_id: &str, workspace_id: &str) -> CoreResult<()> {
        if self.family_of(workspace_id).as_deref() != Some(group_id) {
            return Err(refused(NOT_THIS_FAMILYS));
        }
        Ok(())
    }

    fn admit_area_key(
        &mut self,
        group_id: &str,
        workspace_id: &str,
        version: u64,
        key: Vec<u8>,
        served: u64,
        latest: u64,
    ) -> Option<AreaBlock> {
        let reason = if version < latest {
            Some(AreaBlock::NoGrantAtLatest)
        } else if served < latest {
            Some(AreaBlock::ServerBehind)
        } else if served > latest {
            Some(AreaBlock::ServerAhead)
        } else {
            None
        };
        self.hold_workspace_key(workspace_id, version, key);
        let at = (group_id.to_string(), workspace_id.to_string());
        match reason {
            Some(reason) => self.blocked.insert(at.clone(), reason),
            None => self.blocked.remove(&at),
        };
        // The root is the listing's to decide: until one is opened at the latest version, the
        // area reads root-unknown (or root-behind) and is not written.
        self.unwritable(&at, latest)
    }

    /* ------------------------------------------------------------ */
    /* Workspace and node keys                                       */
    /* ------------------------------------------------------------ */

    fn hold_workspace_key(&mut self, workspace_id: &str, version: u64, key: Vec<u8>) {
        let entry = self
            .workspace_keys
            .entry(workspace_id.to_string())
            .or_insert_with(|| WorkspaceKeys { current: version, keys: BTreeMap::new() });
        entry.keys.insert(version, Zeroizing::new(key));
        entry.current = entry.current.max(version);
    }

    fn drop_workspace(&mut self, workspace_id: &str) {
        self.workspace_keys.remove(workspace_id);
        for pool in [&mut self.own, &mut self.guest, &mut self.own_prev, &mut self.guest_prev] {
            pool.retain(|(ws, _), _| ws != workspace_id);
        }
        self.root_opened_under.retain(|(ws, _), _| ws != workspace_id);
        self.lineage.retain(|(ws, _), _| ws != workspace_id);
        self.pending.retain(|(ws, _), _| ws != workspace_id);
        self.waiting.retain(|(ws, _), _| ws != workspace_id);
        self.past_signers.remove(workspace_id);
    }

    fn pool(&self, workspace_id: &str) -> &HashMap<Slot, Held> {
        if self.workspace_keys.contains_key(workspace_id) {
            &self.own
        } else {
            &self.guest
        }
    }

    fn pool_mut(&mut self, workspace_id: &str) -> &mut HashMap<Slot, Held> {
        if self.workspace_keys.contains_key(workspace_id) {
            &mut self.own
        } else {
            &mut self.guest
        }
    }

    fn prev_pool(&self, workspace_id: &str) -> &HashMap<Slot, Held> {
        if self.workspace_keys.contains_key(workspace_id) {
            &self.own_prev
        } else {
            &self.guest_prev
        }
    }

    fn prev_pool_mut(&mut self, workspace_id: &str) -> &mut HashMap<Slot, Held> {
        if self.workspace_keys.contains_key(workspace_id) {
            &mut self.own_prev
        } else {
            &mut self.guest_prev
        }
    }

    fn node_key(&self, workspace_id: &str, node_id: &str) -> Option<&Held> {
        if self.held_back(workspace_id) {
            return None;
        }
        self.pool(workspace_id).get(&slot(workspace_id, node_id))
    }

    /* The node's previous key as held, none while the family is held back. */
    fn prev_node_key(&self, workspace_id: &str, node_id: &str) -> Option<&Held> {
        if self.held_back(workspace_id) {
            return None;
        }
        self.prev_pool(workspace_id).get(&slot(workspace_id, node_id))
    }

    fn key_at_epoch(&self, workspace_id: &str, node_id: &str, epoch: u64) -> Option<Vec<u8>> {
        // Through the held-back gates of node_key and prev_node_key.
        if let Some(current) = self.node_key(workspace_id, node_id) {
            if current.epoch == epoch {
                return Some(current.key.to_vec());
            }
        }
        let previous = self.prev_node_key(workspace_id, node_id)?;
        (previous.epoch == epoch).then(|| previous.key.to_vec())
    }

    fn lineage_of(&self, workspace_id: &str, node_id: &str) -> Option<u64> {
        self.lineage.get(&slot(workspace_id, node_id)).copied().flatten()
    }

    /* The key a node is wrapped under, to open it, and what its path is rooted at. */
    fn parent_key_and_root(
        &self,
        workspace_id: &str,
        parent_id: &str,
        parent_key_epoch: u64,
    ) -> CoreResult<(Zeroizing<Vec<u8>>, Option<u64>)> {
        // Reached only behind a held-back gate: open_listed_node's, or require_writable's for writes.
        if parent_id == workspace_id {
            let workspace = self.workspace_keys.get(workspace_id).ok_or_else(|| refused(OPEN_DRIVE))?;
            let key = workspace.keys.get(&parent_key_epoch).ok_or_else(|| refused(OLDER_WORKSPACE_KEY))?;
            return Ok((key.clone(), Some(parent_key_epoch)));
        }
        if let Some(pending) = self.pending.get(&slot(workspace_id, parent_id)) {
            if pending.epoch == parent_key_epoch {
                return Ok((pending.fresh.clone(), pending.rooted_at));
            }
            if pending.old_epoch == parent_key_epoch {
                let old = pending.old.clone().ok_or_else(|| refused(OLDER_FOLDER_KEY))?;
                return Ok((old, None));
            }
        }
        let parent = self.node_key(workspace_id, parent_id).ok_or_else(|| refused(OPEN_PARENT))?;
        if parent.epoch == parent_key_epoch {
            return Ok((parent.key.clone(), self.lineage_of(workspace_id, parent_id)));
        }
        if let Some(previous) = self.prev_pool(workspace_id).get(&slot(workspace_id, parent_id)) {
            if previous.epoch == parent_key_epoch {
                return Ok((previous.key.clone(), None));
            }
        }
        Err(refused(OLDER_FOLDER_KEY))
    }

    fn rooted_now(&self, workspace_id: &str, rooted_at: Option<u64>) -> CoreResult<bool> {
        let Some(rooted_at) = rooted_at else {
            return Ok(false);
        };
        Ok(Some(rooted_at) == self.write_version(workspace_id)?)
    }

    fn rooted_at_write_version(&self, workspace_id: &str, node_id: &str) -> CoreResult<bool> {
        self.rooted_now(workspace_id, self.lineage_of(workspace_id, node_id))
    }

    fn writable_node_key(&self, workspace_id: &str, node_id: &str) -> CoreResult<Option<&Held>> {
        if self.held_back(workspace_id) {
            return Err(refused(NO_CHAIN));
        }
        let node = self.node_key(workspace_id, node_id);
        if node.is_some()
            && self.is_area(workspace_id)
            && !self.rooted_at_write_version(workspace_id, node_id)?
        {
            return Err(refused(KEY_CHANGE_PENDING));
        }
        Ok(node)
    }

    fn write_version_of(&self, workspace_id: &str) -> CoreResult<(u64, Zeroizing<Vec<u8>>)> {
        let workspace = self.workspace_keys.get(workspace_id).ok_or_else(|| refused(OPEN_DRIVE))?;
        let version = match self.write_version(workspace_id)? {
            Some(version) => version,
            None => workspace.current,
        };
        let key = workspace.keys.get(&version).ok_or_else(|| refused(KEYS_CHANGED))?;
        Ok((version, key.clone()))
    }

    /* The key a new or re-wrapped node goes under. */
    fn wrap_key_for(
        &self,
        workspace_id: &str,
        parent_id: &str,
        parent_key_epoch: u64,
    ) -> CoreResult<Zeroizing<Vec<u8>>> {
        if parent_id == workspace_id {
            // A family folder has one root, made and re-keyed only with its roster.
            if self.is_area(workspace_id) {
                return Err(refused(AREA_ROOT));
            }
            let (version, key) = self.write_version_of(workspace_id)?;
            if version != parent_key_epoch {
                return Err(refused(KEYS_CHANGED));
            }
            return Ok(key);
        }
        if !self.is_area(workspace_id) {
            return Ok(self.parent_key_and_root(workspace_id, parent_id, parent_key_epoch)?.0);
        }
        // A write needs a parent whose key path is rooted at the area's write version (F14).
        let pending = self.pending.get(&slot(workspace_id, parent_id));
        if let Some(pending) = pending {
            if pending.epoch == parent_key_epoch {
                if !self.rooted_now(workspace_id, pending.rooted_at)? {
                    return Err(refused(KEY_CHANGE_PENDING));
                }
                return Ok(pending.fresh.clone());
            }
        }
        let parent = self.node_key(workspace_id, parent_id).ok_or_else(|| refused(OPEN_PARENT))?;
        if !self.rooted_at_write_version(workspace_id, parent_id)? {
            return Err(refused(KEY_CHANGE_PENDING));
        }
        if parent.epoch == parent_key_epoch && !pending.is_some_and(|p| p.old_epoch == parent_key_epoch) {
            return Ok(parent.key.clone());
        }
        Err(refused(KEYS_CHANGED))
    }

    fn remember_node_key(
        &mut self,
        workspace_id: &str,
        node_id: &str,
        key: Vec<u8>,
        epoch: u64,
        rooted_at: Option<u64>,
    ) {
        let at = slot(workspace_id, node_id);
        self.pool_mut(workspace_id).insert(at.clone(), Held { key: Zeroizing::new(key), epoch, own: false });
        self.lineage.insert(at.clone(), rooted_at);
        // Whatever opened it before, this key was not opened from a root row here.
        self.root_opened_under.remove(&at);
    }

    fn remember_prev_node_key(
        &mut self,
        workspace_id: &str,
        node_id: &str,
        key: Vec<u8>,
        epoch: u64,
        own: bool,
    ) {
        self.prev_pool_mut(workspace_id)
            .insert(slot(workspace_id, node_id), Held { key: Zeroizing::new(key), epoch, own });
    }

    /* ------------------------------------------------------------ */
    /* Listings, new nodes and rotations                             */
    /* ------------------------------------------------------------ */

    fn open_listed_node(&mut self, workspace_id: &str, node: &ServedNodeKey) -> CoreResult<Vec<u8>> {
        self.open_listed_with(workspace_id, node, &Unwrapped::default())
    }

    /* The same, with what its envelopes opened to ahead of it (area_batch.rs). */
    fn open_listed_with(
        &mut self,
        workspace_id: &str,
        node: &ServedNodeKey,
        ahead: &Unwrapped,
    ) -> CoreResult<Vec<u8>> {
        if self.held_back(workspace_id) {
            return Err(refused(NO_CHAIN));
        }
        let at = slot(workspace_id, &node.node_id);
        let area_root = node.parent_id == workspace_id && self.is_area(workspace_id);
        // Another top-level node than the area's root: nothing in Drive goes there (wrap_key_for),
        // so it is planted, and it decides nothing about the area.
        if area_root && self.not_the_root(workspace_id, &node.node_id) {
            return Err(refused(NOT_COMMITTED_ROOT));
        }
        let cached = self.node_key(workspace_id, &node.node_id).map(|held| (held.key.to_vec(), held.epoch));
        // A group area's root is taken from the cache only under the area key version it was
        // opened under: a row that names another is opened again.
        let mut key = self.held_listed(workspace_id, node, area_root).cloned();
        // An area root re-keyed since this device opened it: the key it held is the root's
        // previous one, kept if the served previous envelope does not open.
        let mut held_previous: Option<Zeroizing<Vec<u8>>> = match (&cached, key.is_none()) {
            (Some((cached_key, epoch)), true)
                if area_root && node.prev_key_epoch == Some(*epoch) && *epoch != node.key_epoch =>
            {
                Some(Zeroizing::new(cached_key.clone()))
            }
            _ => None,
        };
        if key.is_none() {
            let (parent_key, rooted_at) =
                self.parent_key_and_root(workspace_id, &node.parent_id, node.parent_key_epoch)?;
            let opened = Zeroizing::new(ahead.current(
                &ctx(workspace_id, &node.node_id, &node.parent_id, node.parent_key_epoch, node.key_epoch),
                &parent_key,
                &node.key_envelope,
            )?);
            self.remember_node_key(workspace_id, &node.node_id, opened.to_vec(), node.key_epoch, rooted_at);
            if area_root {
                self.root_opened_under.insert(at.clone(), node.parent_key_epoch);
            }
            key = Some(opened);
        }
        let key = key.expect("opened or cached");
        // A group area's root decides whether the area may be written: only one whose envelope
        // opened under the area's write version, and whose key the roster committed to there.
        if area_root && !self.root_seen(workspace_id, &node.node_id, node.parent_key_epoch, &key)? {
            self.pool_mut(workspace_id).remove(&at);
            self.root_opened_under.remove(&at);
            return Err(refused(NOT_COMMITTED_ROOT));
        }
        // Mid-rotation: the same key under the previous parent key opens children the rotation
        // has not reached; failure to open it is not failure to open the node.
        let prev = match (&node.prev_key_envelope, node.prev_parent_key_epoch, node.prev_key_epoch) {
            (Some(envelope), Some(parent_epoch), Some(epoch))
                if !envelope.is_empty() && parent_epoch != 0 && epoch != 0 =>
            {
                Some((envelope.clone(), parent_epoch, epoch))
            }
            _ => None,
        };
        if let Some((envelope, prev_parent_epoch, prev_epoch)) = prev {
            let previous = (|| -> CoreResult<Vec<u8>> {
                let (previous_parent, _) =
                    self.parent_key_and_root(workspace_id, &node.parent_id, prev_parent_epoch)?;
                let context =
                    ctx(workspace_id, &node.node_id, &node.parent_id, prev_parent_epoch, prev_epoch);
                ahead.previous(area_root, &context, &previous_parent, &envelope)
            })()
            .ok()
            .map(Zeroizing::new);
            // An area root's old key this device opened itself outranks whatever the served
            // envelope opens to.
            let kept = self
                .prev_pool(workspace_id)
                .get(&at)
                .filter(|kept| area_root && kept.own && kept.epoch == prev_epoch)
                .map(|kept| Zeroizing::new(kept.key.to_vec()));
            let own = held_previous.take().or(kept);
            if let Some(own) = own {
                self.remember_prev_node_key(workspace_id, &node.node_id, own.to_vec(), prev_epoch, true);
            } else if let Some(previous) = previous {
                self.remember_prev_node_key(
                    workspace_id,
                    &node.node_id,
                    previous.to_vec(),
                    prev_epoch,
                    false,
                );
            }
        }
        Ok(key.to_vec())
    }

    /* The key held for a listed row, where it answers for it: a family folder's top level only as opened
     * under the area key version the row names. */
    fn held_listed(
        &self,
        workspace_id: &str,
        node: &ServedNodeKey,
        area_root: bool,
    ) -> Option<&Zeroizing<Vec<u8>>> {
        let held = self.node_key(workspace_id, &node.node_id).filter(|held| held.epoch == node.key_epoch)?;
        let under = || self.root_opened_under.get(&slot(workspace_id, &node.node_id));
        (!area_root || under() == Some(&node.parent_key_epoch)).then_some(&held.key)
    }

    fn new_node_key(
        &mut self,
        workspace_id: &str,
        node_id: &str,
        parent_id: &str,
        parent_key_epoch: u64,
        key_epoch: u64,
    ) -> CoreResult<NewNodeKey> {
        let made = self.unheld_node_key(workspace_id, node_id, parent_id, parent_key_epoch, key_epoch)?;
        // Rooted where its parent is (wrap_key_for saw to it).
        let rooted_at = self.parent_key_and_root(workspace_id, parent_id, parent_key_epoch)?.1;
        self.remember_node_key(workspace_id, node_id, made.key.to_vec(), key_epoch, rooted_at);
        Ok(made)
    }

    fn unheld_node_key(
        &self,
        workspace_id: &str,
        node_id: &str,
        parent_id: &str,
        parent_key_epoch: u64,
        key_epoch: u64,
    ) -> CoreResult<NewNodeKey> {
        let parent_key = self.wrap_key_for(workspace_id, parent_id, parent_key_epoch)?;
        let key = Zeroizing::new(random(32));
        let key_envelope = node_wrap_checked(
            &ctx(workspace_id, node_id, parent_id, parent_key_epoch, key_epoch),
            &parent_key,
            &key,
        )?;
        Ok(NewNodeKey { key: SecretBytes::new(key.to_vec()), key_envelope })
    }

    fn current_key_of(&self, workspace_id: &str, node: &RotatingNodeKey) -> CoreResult<Zeroizing<Vec<u8>>> {
        if let Some(cached) = self.node_key(workspace_id, &node.node_id) {
            if cached.epoch == node.key_epoch {
                return Ok(cached.key.clone());
            }
        }
        let (parent_key, _) =
            self.parent_key_and_root(workspace_id, &node.parent_id, node.wrapped_parent_key_epoch)?;
        Ok(Zeroizing::new(node_open_checked(
            &ctx(workspace_id, &node.node_id, &node.parent_id, node.wrapped_parent_key_epoch, node.key_epoch),
            &parent_key,
            &node.key_envelope,
        )?))
    }

    fn rotation_old_key(&self, workspace_id: &str, node: &RotatingNodeKey) -> CoreResult<Zeroizing<Vec<u8>>> {
        if node.parent_id == workspace_id && self.is_area(workspace_id) {
            return Err(refused(AREA_ROOT));
        }
        self.current_key_of(workspace_id, node)
    }

    fn rewrap_at_target(
        &mut self,
        workspace_id: &str,
        node: &RotatingNodeKey,
        old: Zeroizing<Vec<u8>>,
    ) -> CoreResult<Vec<u8>> {
        let cached = self.node_key(workspace_id, &node.node_id).map(|held| held.epoch);
        // What the key is rooted at: this device's own copy, or the envelope's path.
        let rooted_at = if cached == Some(node.key_epoch) {
            self.lineage_of(workspace_id, &node.node_id)
        } else {
            self.parent_key_and_root(workspace_id, &node.parent_id, node.wrapped_parent_key_epoch)?.1
        };
        // In a group area, a key reached through one the rotation replaces is anyone's who held
        // that key: only a key rooted at the write version is carried into the new tree.
        if self.is_area(workspace_id) && !self.rooted_now(workspace_id, rooted_at)? {
            return Err(refused(NOT_CARRIED));
        }
        let parent_key = self.wrap_key_for(workspace_id, &node.parent_id, node.parent_key_epoch)?;
        let key_envelope = node_wrap_checked(
            &ctx(workspace_id, &node.node_id, &node.parent_id, node.parent_key_epoch, node.key_epoch),
            &parent_key,
            &old,
        )?;
        // The same key, still, rooted where it was: never vouched for by this re-wrap.
        if cached.is_none() {
            self.remember_node_key(workspace_id, &node.node_id, old.to_vec(), node.key_epoch, rooted_at);
        }
        Ok(key_envelope)
    }

    /*
     * One node of a walk to `target_epoch` (the worker's rotateKey): a node
     * already at the target is re-wrapped, only if its key is rooted at the
     * write version (NOT_CARRIED); any other gets a fresh key under a parent
     * the rules allow, handed to `rekey` with the key it replaces, and is
     * marked pending only once `rekey` succeeded. A family folder's top level
     * is never a walk's (AREA_ROOT).
     *
     * `kept`: every key the node and its folders have had (kept.rs), for a node this ledger's own
     * keys don't open. `rekey` is given its present key, if it has one that opens, and then each.
     *
     * `relabel`, a holder's walk alone: one that fails under its label's key is tried with its folder's
     * present key at that label too. A released app once wrapped a child that way mid-change. Only a
     * key that opens its name and every version counts (`whole`); a key swapped in can't pass, its
     * envelope being made under the folder's key before.
     *
     * `had`: a key it had before the one it has, which goes back in this change (replaced_look.rs).
     */
    #[allow(clippy::too_many_arguments)]
    fn rotate_key_with<T>(
        &mut self,
        workspace_id: &str,
        node: &RotatingNodeKey,
        target_epoch: u64,
        kept: Option<&KeptKeys>,
        relabel: Option<Whole>,
        had: Option<&Zeroizing<Vec<u8>>>,
        rekey: impl FnOnce(&OldKeys, &[u8]) -> CoreResult<T>,
    ) -> CoreResult<Rotation<T>> {
        // As the web's driveRotateNodes: no walk in a family folder this device found unwritable.
        self.require_writable(workspace_id)?;
        let mut kept_open = None;
        let mut relabeled = false;
        if had.is_some() && node.parent_id == workspace_id {
            return Err(refused(AREA_ROOT));
        }
        let old = match (self.rotation_old_key(workspace_id, node), kept) {
            _ if had.is_some() => {
                kept_open = had.cloned();
                had.cloned()
            }
            (Ok(old), _) => Some(old),
            (Err(refusal), Some(kept)) if node.parent_id != workspace_id => {
                let under = ctx(
                    workspace_id,
                    &node.node_id,
                    &node.parent_id,
                    node.wrapped_parent_key_epoch,
                    node.key_epoch,
                );
                kept_open = kept.open_under(&under, &node.key_envelope);
                if kept_open.is_some() || kept.had(&node.node_id, node.key_epoch).next().is_some() {
                    kept_open.clone()
                } else {
                    let opened = relabel.and_then(|whole| {
                        let present = self
                            .node_key(workspace_id, &node.parent_id)
                            .filter(|held| held.epoch != node.wrapped_parent_key_epoch)?;
                        node_open_checked(&under, &present.key, &node.key_envelope)
                            .ok()
                            .map(Zeroizing::new)
                            .filter(|key| whole(key))
                    });
                    relabeled = opened.is_some();
                    Some(opened.ok_or_else(|| lost_key(refusal))?)
                }
            }
            (Err(refusal), _) => return Err(lost_key(refusal)),
        };
        // Already at the target, only wrapped under an unrotated parent: the same key, re-wrapped.
        if node.key_epoch >= target_epoch {
            // One only a kept key opens is never carried: who sealed under that is anyone's guess, a
            // removed member with the server's help included. An honest item is below the target.
            let old = match kept_open {
                None => old.ok_or_else(|| refused(NOT_CARRIED))?,
                Some(_) => return Err(refused(NOT_CARRIED)),
            };
            let key = old.clone();
            let key_envelope = self.rewrap_at_target(workspace_id, node, old)?;
            return Ok(Rotation::Rewrap { key_envelope, key });
        }
        // A second walk of the node to the same target while the first is pending: the first's fresh
        // key would be replaced under children already wrapped under it.
        if self.pending.get(&slot(workspace_id, &node.node_id)).is_some_and(|p| p.epoch == target_epoch) {
            return Err(refused(ITEM_CHANGED));
        }
        let fresh = Zeroizing::new(random(32));
        // A fresh key is a write like any other (F14): its parent is pending in this walk or
        // rooted at the write version.
        let parent_key = self.wrap_key_for(workspace_id, &node.parent_id, node.parent_key_epoch)?;
        let rooted_at = self.parent_key_and_root(workspace_id, &node.parent_id, node.parent_key_epoch)?.1;
        let key_envelope = node_wrap_checked(
            &ctx(workspace_id, &node.node_id, &node.parent_id, node.parent_key_epoch, target_epoch),
            &parent_key,
            &fresh,
        )?;
        // The node's records, re-keyed before anything is held: a failure leaves no pending key.
        let former =
            kept.into_iter().flat_map(|kept| kept.had(&node.node_id, node.key_epoch)).map(|key| &key[..]);
        let result =
            rekey(&OldKeys { present: old.as_ref().map(|key| &key[..]), former: former.collect() }, &fresh)?;
        // As it should have been wrapped, where the folder's key at the epoch it names is held: a device
        // that resumes the walk opens what is still under this key with it.
        let corrected_prev = old.as_ref().filter(|_| relabeled).and_then(|old| {
            let under = self
                .parent_key_and_root(workspace_id, &node.parent_id, node.wrapped_parent_key_epoch)
                .ok()?
                .0;
            let context = ctx(
                workspace_id,
                &node.node_id,
                &node.parent_id,
                node.wrapped_parent_key_epoch,
                node.key_epoch,
            );
            node_wrap_checked(&context, &under, old).ok()
        });
        self.pending.insert(
            slot(workspace_id, &node.node_id),
            Pending {
                fresh: fresh.clone(),
                epoch: target_epoch,
                old: old.clone(),
                old_epoch: node.key_epoch,
                rooted_at,
            },
        );
        Ok(Rotation::Fresh { key_envelope, old, fresh, result, corrected_prev })
    }

    /* What goes back of an item, if it is still as it was compared. */
    fn put_back_of(&self, workspace_id: &str, node_id: &str, change_seq: u64) -> Option<Arc<PutBack>> {
        match self.waiting.get(&slot(workspace_id, node_id)) {
            Some(Waiting::Due(due)) if due.change_seq == change_seq => Some(Arc::clone(due)),
            _ => None,
        }
    }

    fn commit_pending(&mut self, workspace_id: &str, node_ids: &[String]) -> u32 {
        let mut count = 0;
        for node_id in node_ids {
            let Some(pending) = self.pending.remove(&slot(workspace_id, node_id)) else {
                continue;
            };
            count += 1;
            if let Some(old) = &pending.old {
                self.remember_prev_node_key(workspace_id, node_id, old.to_vec(), pending.old_epoch, true);
            }
            // A fresh key: rooted where the parent it was wrapped under was.
            self.remember_node_key(
                workspace_id,
                node_id,
                pending.fresh.to_vec(),
                pending.epoch,
                pending.rooted_at,
            );
        }
        count
    }

    fn drop_all_pending(&mut self, workspace_id: &str) -> u32 {
        let before = self.pending.len();
        self.pending.retain(|(ws, _), _| ws != workspace_id);
        (before - self.pending.len()) as u32
    }

    fn drop_pending(&mut self, workspace_id: &str, node_ids: &[String]) -> u32 {
        let mut count = 0;
        for node_id in node_ids {
            if self.pending.remove(&slot(workspace_id, node_id)).is_some() {
                count += 1;
            }
        }
        count
    }
}

impl State {
    fn served_account(&self) -> Option<ServedAccount> {
        let (user_id, signing_public_key) = self.account.clone()?;
        let store_key = self.store_key.clone()?;
        Some(ServedAccount { user_id, signing_public_key, store_key, generation: self.generation })
    }

    /* Who may close a past key in a folder now, once a walk said whom its work names (use_past_signers). */
    fn closers_of(&self, workspace_id: &str) -> Option<Closers> {
        let (user_id, signing_public_key) = self.account.clone()?;
        // Said for keys the account has renewed since: they would sign as the version before.
        let past = self.past_signers.get(workspace_id);
        let past = Arc::clone(past.filter(|past| past.signing_public_key == signing_public_key)?);
        let chain = Arc::clone(self.chains.get(&self.family_of(workspace_id)?)?);
        Some(Closers { past, chain, user_id })
    }

    /*
     * The verdict glue's view of a family (the worker's verdicts): its
     * committed chain, or the fork its last acceptance was, or nothing; the
     * areas it opened here at the version opened.
     */
    fn judge(
        &self,
        group_id: &str,
        workspace_id: &str,
        reader: RecordReader,
        writers: Vec<GroupWriter>,
        halves: Option<Arc<SignatureHalves>>,
        cache: Option<Arc<SuccessionCache>>,
    ) -> Judge {
        let reading = match self.chains.get(group_id) {
            Some(chain) => GroupReading::Accepted { chain: Arc::clone(chain) },
            None if self.forked.contains(group_id) => GroupReading::Fork,
            None => GroupReading::Unavailable,
        };
        let areas = self
            .opened
            .get(group_id)
            .map(|areas| areas.iter().map(|(at, area)| (at.clone(), area.version)).collect())
            .unwrap_or_default();
        Judge::new(group_id.to_string(), workspace_id.to_string(), reading, areas, reader, writers, cache)
            .with_halves(halves)
    }
}

/* The workspace and node a record belongs to, as its statement names them. */
fn record_node(statement: &RecordStatement) -> (&str, &str) {
    match statement {
        RecordStatement::Metadata { statement } => (&statement.workspace_id, &statement.node_id),
        RecordStatement::Version { statement, .. } => (&statement.workspace_id, &statement.node_id),
    }
}

/*
 * A walk's node whose folder is open here, with no key at the epoch the node names: a batch wrapped it
 * under one its folder has lost since. Trying again changes nothing, as for one that doesn't open, so
 * it is refused as that, and a look decides (docs/drive-design.md, "The look").
 */
fn lost_key(refusal: CoreError) -> CoreError {
    match refusal {
        CoreError::Input(words) if words == OLDER_FOLDER_KEY => CoreError::Sealed(words),
        other => other,
    }
}

/* What a walk did with one node's key: re-wrapped it at the target, or replaced it (pending). */
enum Rotation<T> {
    Rewrap {
        key_envelope: Vec<u8>,
        key: Zeroizing<Vec<u8>>,
    },
    Fresh {
        key_envelope: Vec<u8>,
        old: Option<Zeroizing<Vec<u8>>>,
        fresh: Zeroizing<Vec<u8>>,
        result: T,
        /* For one opened only by its folder's present key: its key under the one its envelope names. */
        corrected_prev: Option<Vec<u8>>,
    },
}

pub(crate) fn area_write_version_of(chain: &AcceptedRosters, workspace_id: &str) -> Option<u64> {
    if chain.retired_areas.iter().any(|retired| retired == workspace_id) {
        return None;
    }
    chain.area_keys.get(workspace_id).map(|list| list.len() as u64)
}

/// The keys an unlocked session holds for Drive, and the family write rules
/// that decide which of them a write may use (module docs). One per session:
/// the app's Vault, its File Provider extension and its DocumentsProvider each
/// keep one, filled from listings as they open folders. It holds keys only in
/// memory; dropping it wipes them.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct AreaLedger {
    state: Mutex<State>,
    /* Draws standing in for the system CSPRNG, for the shared fixtures and the fuzz targets only (with_draws). */
    draws: Option<Mutex<std::collections::VecDeque<u32>>>,
    /* Run once by the next acceptance verified, before it commits, outside the lock (once_verified). */
    #[cfg(test)]
    verified: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

/*
 * A generation no other ledger in this process holds, nor this one before. Counted from 0, each
 * ledger's generations collided across ledgers: a join showing from one ledger whose hidden
 * positions happened to match was taken by another as its own.
 */
fn next_generation() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/* An empty state under a generation of its own. */
fn fresh_state() -> State {
    State { generation: next_generation(), ..State::default() }
}

impl Default for AreaLedger {
    fn default() -> Self {
        AreaLedger {
            state: Mutex::new(fresh_state()),
            draws: None,
            #[cfg(test)]
            verified: Mutex::new(None),
        }
    }
}

impl std::fmt::Debug for AreaLedger {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AreaLedger(<keys>)")
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl AreaLedger {
    /// An empty ledger.
    ///
    /// ```
    /// use hushos_core::AreaLedger;
    /// let ledger = AreaLedger::new();
    /// assert!(!ledger.is_area("11111111-1111-4111-8111-111111111111".into()));
    /// ```
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new() -> Arc<AreaLedger> {
        Arc::new(AreaLedger::default())
    }

    /// The last attempt of an acceptance refused (`fork` false) or a fork (`fork` true) for the
    /// family: until a chain is committed again none of its folders is read or written. No key of
    /// theirs is handed out or used: `open_listed_node` and `writable_node_key` refuse
    /// (`Check the family’s member list first.`), `node_key` and `key_at_epoch` give none, and every
    /// write is refused. The keys stay held, so the next commit reads on without the grants opened
    /// again; forgetting the family drops them. A fork is remembered for
    /// [`AreaLedger::record_verdict`] until a commit or forgetting the family clears it.
    pub fn uncommit(&self, group_id: String, fork: bool) {
        self.lock().uncommit(&group_id, fork);
    }

    /// The unlocked account: its user id and current signing public key, as its open identity
    /// proves them, and its root (`account_key`, 32 bytes), from which the device store's key is
    /// derived and held (`hushos/group/device-store/v1`). Every verdict's reader, every walk's
    /// signing seed and every device record must be this account's; a lock
    /// ([`AreaLedger::clear`]) forgets it and wipes the key. Opening another account clears every
    /// family's state and keeps no acceptance begun under the last one; opening the same account
    /// again (after a master-key rotation) keeps it all, and later records seal under the new key.
    pub fn open_account(
        &self,
        user_id: String,
        signing_public_key: Vec<u8>,
        account_key: Vec<u8>,
    ) -> CoreResult<()> {
        let account_key = Zeroizing::new(account_key);
        uuid(&user_id, "user id")?;
        if signing_public_key.len() != 32 {
            return Err(input("Invalid signing key."));
        }
        let store_key = crate::account::device_record::store_key(&account_key)?;
        let mut state = self.lock();
        // Another account than the one open: nothing of the last one stays (keys, chains, floors,
        // settings), as the web's unlock of another user forgets the Drive keys and the families.
        let another = state.account.as_ref().is_some_and(|(held, _)| !held.eq_ignore_ascii_case(&user_id));
        if another {
            *state = fresh_state();
        }
        state.account = Some((user_id.to_lowercase(), signing_public_key));
        state.store_key = Some(store_key);
        state.account_root = Some(Zeroizing::new(account_key.to_vec()));
        Ok(())
    }

    /// Settings served as a version 1 document, which opens nowhere and is not
    /// "no settings" either (the worker's `legacySettings`): after settings that
    /// opened in this unlock it is a rollback, refused; otherwise nothing is set,
    /// so acceptance stays refused until settings that open are used.
    pub fn legacy_settings(&self, user_id: String) -> CoreResult<()> {
        uuid(&user_id, "user id")?;
        let state = self.lock();
        let held = state.settings.as_ref().filter(|held| held.user_id.eq_ignore_ascii_case(&user_id));
        if held.is_some_and(|held| held.opened) {
            return Err(refused(OLDER_SETTINGS));
        }
        Ok(())
    }

    /// A family the person no longer reads (a `not-member` wipe, or a join
    /// committed here and not kept on the device): the keys of the areas it
    /// opened, and all it knew of them. Another family's chain listing those
    /// areas touches nothing.
    ///
    /// Store before delete, enforced here (docs/optional-verification.md 2.8):
    /// `guard` is the family guard this device holds and `checked_at` the time
    /// a guard made here records. When the held guard does not cover the
    /// highest chain this session accepted for the family (its floor), nothing
    /// is dropped and [`GroupForget::guard`] is the one to store: the held one
    /// moved on to that floor with the folders opened here (`guard_after`'s
    /// rule). The app stores it, merged into what it holds and never lower,
    /// and asks again. Only a held guard that covers the floor, or no floor,
    /// forgets: only one equal to the floor at the floor's own roster and key
    /// versions. A held guard that is no pin is refused. One that disagrees
    /// with the floor (another roster or group key at one version, crossed
    /// versions, other first keys) is refused ([`GUARD_CONFLICT`]); one past
    /// it, which cannot show the floor is on its history, is refused
    /// ([`GUARD_AHEAD`]) until acceptance brings the floor up to it. Either
    /// way nothing is dropped. An unreadable
    /// one does not hold the wipe up with no floor; with one, nothing is
    /// dropped and the floor's guard comes back with `unreadable`, to store
    /// once the entry reads again or the person resets it.
    pub fn forget_group(
        &self,
        group_id: String,
        guard: crate::account::device_record::FamilyGuard,
        checked_at: String,
    ) -> CoreResult<GroupForget> {
        use crate::account::device_record::FamilyGuard;
        uuid(&group_id, "group id")?;
        let (held, unreadable) = match guard {
            FamilyGuard::Absent => (None, false),
            FamilyGuard::Unreadable => (None, true),
            FamilyGuard::Held { pin } => {
                (Some(crate::groups::group_trust::group_pin_check(group_id.clone(), pin)?), false)
            }
        };
        // Worked out and forgotten under one lock: no acceptance commits in between.
        let mut state = self.lock();
        if let Some(floor) = state.floors.get(&group_id).cloned() {
            let history = crate::account::device_record::PinHistory::of(&floor)?;
            let pin = crate::groups::group_trust::pin_after(vec![], floor, checked_at)?;
            let to_store = match crate::account::device_record::guard_after(
                &group_id,
                held.as_ref(),
                &pin,
                Arc::clone(&history),
                state.opened_areas(&group_id),
            )? {
                crate::account::device_record::GuardAfter::Store(pin) => Some(pin),
                crate::account::device_record::GuardAfter::Covered => None,
                // A held guard that disagrees with the floor covers nothing: two histories this
                // device accepted. Wiping would erase the floor, the only evidence of one of them.
                crate::account::device_record::GuardAfter::Conflict => return Err(refused(GUARD_CONFLICT)),
                // Past the floor: no proof the floor is on the guard's history.
                crate::account::device_record::GuardAfter::Ahead => return Err(refused(GUARD_AHEAD)),
            };
            if unreadable {
                return Ok(GroupForget {
                    forgotten: false,
                    guard: Some(to_store.unwrap_or(pin)),
                    history: Some(history),
                    unreadable: true,
                });
            }
            if to_store.is_some() {
                return Ok(GroupForget {
                    forgotten: false,
                    guard: to_store,
                    history: Some(history),
                    unreadable: false,
                });
            }
        }
        let known = state.chains.contains_key(&group_id)
            || state.opened.contains_key(&group_id)
            || state.forked.contains(&group_id);
        state.forget_group(&group_id);
        Ok(GroupForget { forgotten: known, guard: None, history: None, unreadable: false })
    }

    /// Every key, wiped: a lock or a sign-out.
    pub fn clear(&self) {
        *self.lock() = fresh_state();
    }

    /// The account's own workspace, its key at `version` opened from its grant
    /// (`workspace_open`): never a family folder, whatever a family's roster
    /// lists, so a hostile family naming it cannot lock the drive. Call it
    /// when the session opens its personal workspace, before any family sync.
    /// Refused for a family folder this session opened (its id derived under its family).
    pub fn open_personal_workspace(
        &self,
        workspace_id: String,
        version: u64,
        workspace_key: Vec<u8>,
    ) -> CoreResult<()> {
        let workspace_key = Zeroizing::new(workspace_key);
        let mut state = self.lock();
        if !state.opened_by(&workspace_id).is_empty() {
            return Err(refused(FAMILY_FOLDER));
        }
        state.personal.insert(workspace_id.clone());
        state.hold_workspace_key(&workspace_id, version, workspace_key.to_vec());
        Ok(())
    }

    /// Committed chains listing a family folder another family opened here,
    /// or the account's own workspace: what a hostile family's roster names,
    /// ignored for every decision, for the app to tell the person about.
    pub fn foreign_listings(&self) -> Vec<ForeignListing> {
        self.lock().foreign_listings()
    }

    /// Whether the workspace is a family folder this session knows.
    pub fn is_area(&self, workspace_id: String) -> bool {
        self.lock().is_area(&workspace_id)
    }

    /// The version a family folder is read under, none for a workspace that is no family's.
    pub fn read_version(&self, workspace_id: String) -> CoreResult<Option<u64>> {
        self.lock().read_version(&workspace_id)
    }

    /// The version a family folder is written under, none for a workspace that
    /// is no family's; refused while it may not be written.
    pub fn write_version(&self, workspace_id: String) -> CoreResult<Option<u64>> {
        self.lock().write_version(&workspace_id)
    }

    /// Refuses every write into a family folder this session has not found
    /// writable: blocked, not checked against a committed chain, without the
    /// key at the write version, or with no root seen at it (F9).
    pub fn require_writable(&self, workspace_id: String) -> CoreResult<()> {
        self.lock().require_writable(&workspace_id)
    }

    /// A family folder's workspace document (its tag list) sealed for
    /// `version` under the area key at the folder's write version, as the web
    /// worker's driveSealDocument seals it: refused, in the ledger's words,
    /// while the folder may not be written here, and for any workspace that
    /// is no family folder of this session (the account's own is sealed
    /// under its own key, never here).
    pub fn seal_document(
        &self,
        workspace_id: String,
        kind: String,
        version: u64,
        json: String,
    ) -> CoreResult<SealedDocument> {
        if kind == ADD_LINKS_DOCUMENT {
            return Err(refused(LINKS_STAY));
        }
        self.seal_area_document(workspace_id, kind, version, json)
    }

    /// A family folder's workspace document opened, as the web worker's
    /// openDocumentUnderAny opens one in a family folder: under the area key
    /// at the version the folder is read under and no other, so a document a
    /// key change re-sealed opens with the new key, and one sealed under a
    /// key the change replaced (by a device that had not caught up) is
    /// refused rather than read. Refused for any workspace that is no family
    /// folder of this session.
    pub fn open_document(
        &self,
        workspace_id: String,
        kind: String,
        version: u64,
        envelope: Vec<u8>,
    ) -> CoreResult<String> {
        if kind == ADD_LINKS_DOCUMENT {
            return Err(refused(LINKS_STAY));
        }
        let (_, key) = self.area_read_key(&workspace_id)?;
        document_open(DocumentContext { workspace_id, kind, version }, key.to_vec(), envelope)
            .map_err(|_| refused(DOCUMENT_NOT_CURRENT))
    }

    /// A listed node's key, opened (or taken from the session) and held with
    /// what its path is rooted at, and its previous key while a rotation runs.
    /// A family folder's top level decides whether the folder may be written:
    /// one whose key is not the one the chain committed to is dropped and
    /// refused ([`NOT_COMMITTED_ROOT`]).
    pub fn open_listed_node(&self, workspace_id: String, node: ServedNodeKey) -> CoreResult<SecretBytes> {
        self.lock().open_listed_node(&workspace_id, &node).map(SecretBytes::new)
    }

    /// The node's current key as the session holds it.
    pub fn node_key(&self, workspace_id: String, node_id: String) -> Option<HeldNodeKey> {
        self.lock()
            .node_key(&workspace_id, &node_id)
            .map(|held| HeldNodeKey { key: SecretBytes::new(held.key.to_vec()), epoch: held.epoch })
    }

    /// The node's key at `epoch` (its current key, or the previous one a
    /// rotation in progress keeps), for a re-keyed record's check; none when
    /// the session holds neither, which reads unchecked.
    pub fn key_at_epoch(&self, workspace_id: String, node_id: String, epoch: u64) -> Option<SecretBytes> {
        self.lock().key_at_epoch(&workspace_id, &node_id, epoch).map(SecretBytes::new)
    }

    /// A node's key for a write that puts something under it (its metadata, a
    /// version, a re-wrap): in a family folder only one whose path is rooted
    /// at the folder's write version, never one reached through a previous
    /// key ([`KEY_CHANGE_PENDING`]). None when the session holds none.
    pub fn writable_node_key(
        &self,
        workspace_id: String,
        node_id: String,
    ) -> CoreResult<Option<HeldNodeKey>> {
        let state = self.lock();
        Ok(state
            .writable_node_key(&workspace_id, &node_id)?
            .map(|held| HeldNodeKey { key: SecretBytes::new(held.key.to_vec()), epoch: held.epoch }))
    }

    /// A new node's key, made and wrapped under its parent by the write rules
    /// (never straight under a family folder's area key, never under a key not
    /// rooted at the write version), and held rooted where its parent is.
    pub fn new_node_key(
        &self,
        workspace_id: String,
        node_id: String,
        parent_id: String,
        parent_key_epoch: u64,
        key_epoch: u64,
    ) -> CoreResult<NewNodeKey> {
        let mut state = self.lock();
        state.require_writable(&workspace_id)?;
        state.new_node_key(&workspace_id, &node_id, &parent_id, parent_key_epoch, key_epoch)
    }

    /// The same for a node whose id another device may have used already (a file
    /// taken in, `sent_file_ids`): made and wrapped by the same rules, and not
    /// held, since the ledger may hold that node's own key under the id. Once the
    /// server has published this very envelope, the node is opened from its row
    /// ([`AreaLedger::open_listed_node`]).
    ///
    /// ```
    /// use hushos_core::*;
    /// let ledger = AreaLedger::new();
    /// let drive = "f0f0f0f0-0000-4000-8000-00000000000f";
    /// let file = "0e0e0e0e-0000-4000-8000-000000000002";
    /// ledger.open_personal_workspace(drive.into(), 1, random_bytes(32)?)?;
    /// let own = ledger.new_node_key(drive.into(), file.into(), drive.into(), 1, 2)?;
    /// // Made again for the same id: what the ledger holds stays.
    /// let made = ledger.unheld_node_key(drive.into(), file.into(), drive.into(), 1, 3)?;
    /// assert_eq!(ledger.node_key(drive.into(), file.into()).unwrap().key, own.key);
    /// // The server published it: the row opens, and its key is the ledger's.
    /// let row = ServedNodeKey {
    ///     node_id: file.into(), parent_id: drive.into(), parent_key_epoch: 1, key_epoch: 3,
    ///     key_envelope: made.key_envelope,
    ///     prev_key_envelope: None, prev_key_epoch: None, prev_parent_key_epoch: None,
    /// };
    /// assert_eq!(ledger.open_listed_node(drive.into(), row)?, made.key);
    /// assert_eq!(ledger.node_key(drive.into(), file.into()).unwrap().key, made.key);
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    pub fn unheld_node_key(
        &self,
        workspace_id: String,
        node_id: String,
        parent_id: String,
        parent_key_epoch: u64,
        key_epoch: u64,
    ) -> CoreResult<NewNodeKey> {
        let state = self.lock();
        state.require_writable(&workspace_id)?;
        state.unheld_node_key(&workspace_id, &node_id, &parent_id, parent_key_epoch, key_epoch)
    }

    /// A new node key made in a batch the server refused: dropped from the session.
    pub fn forget_node_key(&self, workspace_id: String, node_id: String) {
        let mut state = self.lock();
        state.pool_mut(&workspace_id).remove(&slot(&workspace_id, &node_id));
    }

    /// A move: the node's key (at `key_epoch`, as opened) wrapped under its new parent by the write rules.
    pub fn rewrap_node(
        &self,
        workspace_id: String,
        node_id: String,
        parent_id: String,
        parent_key_epoch: u64,
        key_epoch: u64,
    ) -> CoreResult<Vec<u8>> {
        let state = self.lock();
        state.require_writable(&workspace_id)?;
        let entry = state.writable_node_key(&workspace_id, &node_id)?.ok_or_else(|| refused(OPEN_PARENT))?;
        if entry.epoch != key_epoch {
            return Err(refused(ITEM_CHANGED));
        }
        let key = entry.key.clone();
        let parent_key = state.wrap_key_for(&workspace_id, &parent_id, parent_key_epoch)?;
        node_wrap_checked(
            &ctx(&workspace_id, &node_id, &parent_id, parent_key_epoch, key_epoch),
            &parent_key,
            &key,
        )
    }

    /// One node of a walk to `target_epoch` in a family folder, whole: a node
    /// already at the target is re-wrapped under its re-keyed parent, only if
    /// its key is rooted at the write version ([`NOT_CARRIED`]), its records
    /// untouched (`rewrap`); any other gets a fresh key under a parent the
    /// rules allow, and its metadata and versions are re-keyed raw under it
    /// and signed with `signing_seed`, which must be the unlocked account's
    /// ([`AreaLedger::open_account`]): an origin already kept is carried after
    /// the bound check, or dropped (`drop_origin`, re-sealed) when it does not
    /// bind, its writer is gone, or it names a writer with no signature; a
    /// signed record becomes its own origin; an unsigned one is re-sealed as the
    /// walker's (docs/integrity-design.md, "What the check does not stop"). No legacy
    /// signature goes beside a re-key. The fresh key is pending, for the
    /// node's children in the same walk, only once every record re-keyed,
    /// until [`AreaLedger::rotate_commit`]; it never leaves the ledger, and a
    /// second walk of the node to the same target meanwhile is refused
    /// (`ITEM_CHANGED`). Refused for a workspace that is no family folder
    /// ([`NOT_A_FAMILY_FOLDER`]), a node with shares or links
    /// ([`SHARED_IN_FAMILY`]), and a family folder's top level ([`AREA_ROOT`]).
    ///
    /// ```
    /// use hushos_core::*;
    /// let ledger = AreaLedger::new();
    /// let seed = random_bytes(32)?;
    /// ledger.open_account("00000001-abcd-4abc-8abc-abcdefabcdef".into(), signing_public_key(seed.clone())?, vec![9u8; 32])?;
    /// let personal = "f0f0f0f0-0000-4000-8000-00000000000f";
    /// ledger.open_personal_workspace(personal.into(), 1, random_bytes(32)?)?;
    /// let node = RotatingNode {
    ///     node_id: "0e0e0e0e-0000-4000-8000-000000000002".into(), parent_id: personal.into(),
    ///     parent_key_epoch: 1, key_epoch: 1, wrapped_parent_key_epoch: 1, key_envelope: vec![0; 72],
    ///     kind: NodeKind::File, metadata_version: 1, metadata_envelope: vec![0; 64],
    ///     metadata_signer: None, metadata_signature: None, metadata_rekey: None,
    ///     versions: vec![], share_ids: vec![], link_ids: vec![], shares: vec![], links: vec![],
    ///     metadata_unopened: false, again_at: None, name_before: None, parts: None, change_seq: None, history: None,
    /// };
    /// // Another identity's seed is refused before anything is made.
    /// let other = ledger.rotate_node(personal.into(), node.clone(), 2, random_bytes(32)?).unwrap_err();
    /// assert_eq!(other.to_string(), NOT_THIS_ACCOUNT);
    /// // A personal folder's walk stays with the app's own re-sealing.
    /// let refused = ledger.rotate_node(personal.into(), node, 2, seed).unwrap_err();
    /// assert_eq!(refused.to_string(), NOT_A_FAMILY_FOLDER);
    /// assert_eq!(ledger.rotate_drop_all(personal.into()), 0, "nothing pending");
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    pub fn rotate_node(
        &self,
        workspace_id: String,
        node: RotatingNode,
        target_epoch: u64,
        signing_seed: Vec<u8>,
    ) -> CoreResult<RotatedNode> {
        let signing_seed = Zeroizing::new(signing_seed);
        self.rotate_records(&workspace_id, node, target_epoch, &signing_seed, None, None)
    }

    /// [`AreaLedger::rotate_node`] for a node with shares or links in a family
    /// folder (docs/family-sharing-design.md 3): each one is judged by `carry`
    /// (built once per walk with [`AreaLedger::family_carry`]) against the
    /// folder's list, and only those whose record verifies and is listed are
    /// sealed again under the fresh key, by the unlocked account as their
    /// granter (`walker`, its open identity; a share to the grantee keys its
    /// record names, a link from its sealed secret, or `unsealable_links` when
    /// that no longer opens). The rest are left out, so they end when the node
    /// moves to its new key, and are reported in `ended`; `from_removed`
    /// counts carried records of people since removed that this device could
    /// not check against a list it saw before. A share or link named only in
    /// `share_ids` or `link_ids`, with nothing to judge it by, refuses the node
    /// ([`SHARED_IN_FAMILY`]); so does a list older than the mark
    /// (`OLDER_LIST`). The twin of the worker's `driveRotateNodes` with
    /// `familyShares`.
    pub fn rotate_node_carrying(
        &self,
        workspace_id: String,
        node: RotatingNode,
        target_epoch: u64,
        walker: IdentityKeys,
        carry: Arc<FamilyCarry>,
    ) -> CoreResult<CarriedNode> {
        self.rotate_carried(&workspace_id, node, target_epoch, &walker, &carry, None)
    }

    /// [`AreaLedger::rotate_node`], or with `carry`
    /// [`AreaLedger::rotate_node_carrying`], for a node those refused: before
    /// anything in an item is called broken, every key the item and its
    /// folder have had is tried (`kept`, [`AreaLedger::judge_kept`]), each
    /// record and link with the one that opens it. A device that still held a
    /// key swapped in by someone's move wrote under it, and only the kept copy
    /// opens that. A node already at the target that only a kept key opens is
    /// not carried ([`NOT_CARRIED`]), unless a look gave it another epoch
    /// ([`RotatingNode::again_at`]). A child a released app wrapped under its
    /// folder's present key with the label of the one before is opened that way
    /// too, if its name and every version open with what it gives.
    pub fn rotate_node_with_kept(
        &self,
        workspace_id: String,
        node: RotatingNode,
        target_epoch: u64,
        walker: IdentityKeys,
        carry: Option<Arc<FamilyCarry>>,
        kept: Arc<KeptKeys>,
    ) -> CoreResult<CarriedNode> {
        if let Some(carry) = carry {
            return self.rotate_carried(&workspace_id, node, target_epoch, &walker, &carry, Some(&kept));
        }
        let signing_seed = Zeroizing::new(walker.signing_seed.to_vec());
        let node =
            self.rotate_records(&workspace_id, node, target_epoch, &signing_seed, None, Some(&kept))?;
        Ok(CarriedNode { node, carried: vec![], ended: vec![], from_removed: 0 })
    }

    /// What this family manager's device makes of a page of the folder's kept
    /// keys and names ([`crate::judge_kept`], with this ledger's keys): no
    /// folder key leaves it. Refused unless the folder can be written now, its
    /// top folder opened here under the key its member list names.
    pub fn judge_kept(
        &self,
        workspace_id: String,
        page: String,
        tries: Option<u32>,
    ) -> CoreResult<Arc<KeptKeys>> {
        let (keys, family) = self.page_keys(&workspace_id)?;
        // Outside the lock: a page can take seconds.
        judge_kept_in(workspace_id, keys, Some(&family), &page, tries).map(Arc::new)
    }

    /// [`WalkLooks::answered`] for a walk in a family folder this account
    /// manages, with this ledger's keys. Refused as [`AreaLedger::judge_kept`] is.
    pub fn look_answered(
        &self,
        workspace_id: String,
        looks: Arc<WalkLooks>,
        page: String,
    ) -> CoreResult<LookStep> {
        let (keys, family) = self.page_keys(&workspace_id)?;
        looks.answered_in(&keys, Some(&family), &page)
    }

    /// [`crate::judge_look`] in a family folder this account manages, for one
    /// item looked at by itself.
    pub fn judge_look(&self, workspace_id: String, page: String) -> CoreResult<Arc<KeptLook>> {
        let (keys, family) = self.page_keys(&workspace_id)?;
        judge_look_in(workspace_id, &keys, Some(&family), &page, &LookPaths::default(), None).map(Arc::new)
    }

    /// Whether the key this ledger holds for a listed node is the one this very
    /// row wraps. What is held answers for its whole epoch, and a key swapped
    /// in by someone's move has the epoch of the one it replaced: only a row
    /// this says yes to may be named, by its change number, as the one a move,
    /// a restore or a rename is made from.
    pub fn holds_key_of(&self, workspace_id: String, node: ServedNodeKey) -> bool {
        let state = self.lock();
        let Some(held) = state.node_key(&workspace_id, &node.node_id).filter(|h| h.epoch == node.key_epoch)
        else {
            return false;
        };
        let under = ctx(&workspace_id, &node.node_id, &node.parent_id, node.parent_key_epoch, node.key_epoch);
        state
            .parent_key_and_root(&workspace_id, &node.parent_id, node.parent_key_epoch)
            .and_then(|(parent, _)| node_open_checked(&under, &parent, &node.key_envelope))
            .is_ok_and(|key| *Zeroizing::new(key) == *held.key)
    }

    /// The right key of an item of `kept`, wrapped by the write rules under the
    /// folder a move puts it in ([`KeptKeys::put_back`] in a family folder).
    /// The key this ledger holds for the item is dropped: it has the epoch of
    /// the one going back, so only the row as it is after the move says which
    /// is the item's.
    pub fn put_back_kept(
        &self,
        workspace_id: String,
        kept: Arc<KeptKeys>,
        node_id: String,
        parent_id: String,
        parent_key_epoch: u64,
    ) -> CoreResult<Vec<u8>> {
        let mut state = self.lock();
        state.require_writable(&workspace_id)?;
        if !state.is_area(&workspace_id) || !kept.is_of(&workspace_id) {
            return Err(refused(NOT_A_FAMILY_FOLDER));
        }
        let parent_key = state.wrap_key_for(&workspace_id, &parent_id, parent_key_epoch)?;
        let envelope = kept.put_back(node_id.clone(), parent_id, parent_key.to_vec(), parent_key_epoch)?;
        state.pool_mut(&workspace_id).remove(&slot(&workspace_id, &node_id));
        Ok(envelope)
    }

    /// What a reader shows for one record in a family folder (design 2.8): a
    /// signed record by this account under its own keys, anyone else's as the
    /// family's committed chain says ([`crate::group_writer_trust`], each
    /// writer's pin, served identity and links from `writers`, and their
    /// personal keys where the roster does not speak); a re-keyed one with the
    /// node's key at `record.key_epoch` as this ledger holds it (unchecked
    /// without an epoch), its origin judged as its writer's trust says and the
    /// re-keyer (the record's signer) as theirs. The family is the one the
    /// folder was opened under here: another `group_id` is refused
    /// ([`NOT_THIS_FAMILYS`]). Without a committed chain the verdict is
    /// unchecked, or, when its last acceptance was the fork
    /// ([`AreaLedger::uncommit`]), by personal keys alone; either way no key of
    /// the family's folders is handed out then, so nothing new opens to be
    /// judged until a chain is committed again. `reader` must be the
    /// unlocked account ([`AreaLedger::open_account`]). `cache` is the
    /// session's, shared across calls. `halves` are those asked for by
    /// [`crate::signature_half_ids`]: a record in version 2 whose half isn't
    /// there is unchecked.
    ///
    /// ```
    /// use hushos_core::*;
    /// let seed = random_bytes(32)?;
    /// let me = TrustedKeys { current: signing_public_key(seed.clone())?, retired: vec![], seen: false, only_version2: vec![] };
    /// let statement = MetadataStatement {
    ///     workspace_id: "80558a81-8dfc-8914-8447-0417b55e2ec5".into(),
    ///     node_id: "0e0e0e0e-0000-4000-8000-000000000002".into(), kind: NodeKind::File, metadata_version: 1,
    /// };
    /// let record = ServedRecord {
    ///     statement: RecordStatement::Metadata { statement: statement.clone() },
    ///     key_epoch: Some(1), envelope: b"sealed".to_vec(), signer: None,
    ///     signature: Some(metadata_sign(seed, statement, b"sealed".to_vec())?), rekey: None,
    /// };
    /// let ledger = AreaLedger::new();
    /// let account = "00000001-abcd-4abc-8abc-abcdefabcdef";
    /// ledger.open_account(account.into(), me.current.clone(), vec![9u8; 32])?;
    /// let reader = RecordReader { user_id: account.into(), keys: me, identities: vec![] };
    /// // A folder no family opened here: no family speaks for it.
    /// let refused = ledger
    ///     .record_verdict("0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".into(), reader, vec![], record, None, None)
    ///     .unwrap_err();
    /// assert_eq!(refused.to_string(), NOT_THIS_FAMILYS);
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    pub fn record_verdict(
        &self,
        group_id: String,
        reader: RecordReader,
        writers: Vec<GroupWriter>,
        record: ServedRecord,
        cache: Option<Arc<SuccessionCache>>,
        halves: Option<Arc<SignatureHalves>>,
    ) -> CoreResult<RecordVerdict> {
        let mut found = self.record_verdicts(group_id, reader, writers, vec![record], cache, halves)?;
        Ok(found.remove(0).verdict)
    }

    /// [`AreaLedger::record_verdict`] of every record of a page, in their
    /// order, each writer's trust looked up once. All of them are of the
    /// family's folder the first one names; `writers` has everybody any of
    /// them names. With each comes what a file in content suite 4 is opened
    /// by ([`crate::content_checked`]).
    pub fn record_verdicts(
        &self,
        group_id: String,
        reader: RecordReader,
        writers: Vec<GroupWriter>,
        records: Vec<ServedRecord>,
        cache: Option<Arc<SuccessionCache>>,
        halves: Option<Arc<SignatureHalves>>,
    ) -> CoreResult<Vec<JudgedRecord>> {
        let (judge, node_keys) = {
            let state = self.lock();
            state.check_reader(&reader)?;
            let Some(first) = records.first() else { return Ok(vec![]) };
            let (folder, _) = record_node(&first.statement);
            state.check_family(&group_id, folder)?;
            let mut node_keys = Vec::with_capacity(records.len());
            for record in &records {
                let (workspace_id, node_id) = record_node(&record.statement);
                if workspace_id != folder {
                    return Err(refused(NOT_THIS_FAMILYS));
                }
                let key = record.key_epoch.and_then(|epoch| state.key_at_epoch(folder, node_id, epoch));
                node_keys.push(key.map(Zeroizing::new));
            }
            (state.judge(&group_id, folder, reader, writers, halves, cache), node_keys)
        };
        // Outside the lock: a page of signatures takes its time.
        let judged = |(record, key)| JudgedRecord::of(record, judge.record(record, key));
        Ok(records.iter().zip(node_keys).map(judged).collect())
    }

    /// Who may close a past key in this family folder, before a walk that
    /// carries files' past keys ([`RotatingNode::history`]): `writers`, as
    /// [`AreaLedger::record_verdict`] has them, for everybody the walk's work
    /// names as having closed one. It takes the place of what was said before;
    /// whether they are members still is looked up at each file. `reader` is
    /// the walker, who signs with the keys of `key_version`: once the account
    /// has others, a file's past keys are refused until it is said again.
    pub fn use_past_signers(
        &self,
        group_id: String,
        workspace_id: String,
        reader: RecordReader,
        writers: Vec<GroupWriter>,
        key_version: u64,
        cache: Option<Arc<SuccessionCache>>,
    ) -> CoreResult<()> {
        let (generation, judge) = {
            let state = self.lock();
            state.check_reader(&reader)?;
            state.check_family(&group_id, &workspace_id)?;
            (state.generation, state.judge(&group_id, &workspace_id, reader.clone(), writers, None, cache))
        };
        // Outside the lock: a chain of successions takes its time.
        let signing_public_key = reader.keys.current.clone();
        let past = PastSigners { key_version, signing_public_key, signers: judge.list_signers() };
        let mut state = self.lock();
        if state.generation != generation {
            return Err(refused(NOT_THIS_ACCOUNT));
        }
        // The account's keys may have been renewed meanwhile.
        state.check_reader(&reader)?;
        state.check_family(&group_id, &workspace_id)?;
        state.past_signers.insert(workspace_id, Arc::new(past));
        Ok(())
    }

    /// A version of a file in a family folder, opened under the file's key at
    /// `key_epoch` as this ledger holds it (or the past key that one opens),
    /// and checked as [`AreaLedger::record_verdict`] checks a record. Any
    /// member's device closes a past key, so `writers` has whoever closed this
    /// one too. In a drive that is no family's, [`crate::version_read`].
    /// `restore_as` is as [`AreaLedger::copy_form`] has it: by the keys the
    /// server kept of somebody who is gone nothing is signed otherwise.
    #[allow(clippy::too_many_arguments)]
    pub fn version_read(
        &self,
        group_id: String,
        reader: RecordReader,
        writers: Vec<GroupWriter>,
        version: VersionToRead,
        key_epoch: u64,
        cache: Option<Arc<SuccessionCache>>,
        halves: Option<Arc<SignatureHalves>>,
    ) -> CoreResult<VersionRead> {
        let kept = writers.iter().any(|writer| writer.gone);
        let (judge, signing, node_key) = {
            let state = self.lock();
            state.check_reader(&reader)?;
            state.check_family(&group_id, &version.workspace_id)?;
            let node_key = state.key_at_epoch(&version.workspace_id, &version.node_id, key_epoch);
            let judge = || {
                let (reader, writers) = (reader.clone(), writers.clone());
                state.judge(&group_id, &version.workspace_id, reader, writers, halves.clone(), cache.clone())
            };
            (judge(), kept.then(|| judge().signing()), node_key)
        };
        let of = &version.version;
        let record_at = |epoch: Option<u64>| ServedRecord {
            statement: version.record_statement(),
            key_epoch: Some(epoch.unwrap_or(key_epoch)),
            envelope: of.envelope.clone(),
            signer: of.signer.clone(),
            signature: of.signature.clone(),
            rekey: of.rekey.clone(),
        };
        let verdict = |judge: &Judge, key: Option<&Zeroizing<Vec<u8>>>, epoch: Option<u64>| {
            judge.record(&record_at(epoch), key.cloned())
        };
        let node_key = node_key.map(Zeroizing::new);
        let read = |by: &Judge| {
            let said = |key: Option<&Zeroizing<Vec<u8>>>, epoch| verdict(by, key, epoch);
            let prior = |said: &RecordVerdict| {
                let is_short = lacks_half(&record_at(None), said, halves.as_deref());
                Judge::prior_of(said).filter(|_| !is_short)
            };
            version.read(node_key.as_ref(), &|id| by.list_signer(id), said, prior)
        };
        let mut found = read(&judge);
        if let Some(signing) = signing {
            found.restore_as = read(&signing).restore_as;
        }
        Ok(found)
    }

    /// How a copy of `record` out of a family folder signs it: the prior to
    /// pass to [`crate::metadata_copy_sign`] or [`crate::version_copy_sign`]
    /// with `from_link` false. `Verified` and `SavedFromLink` stay so; a
    /// former member's record, a key conflict's, a re-keyed record whose
    /// origin does not bind (or whose node key this ledger does not hold), and
    /// anything else read `Resealed`; an unchecked record is refused, so
    /// nothing is vouched for blind, and so is a re-keyed record served
    /// without its key epoch (never judged through the walker's legacy
    /// columns). Refused for a folder the family's committed chain does not
    /// list or that was not opened under this family here
    /// ([`NOT_THIS_FAMILYS`]), and for a `reader` that is not the unlocked
    /// account.
    ///
    /// ```
    /// use hushos_core::*;
    /// let seed = random_bytes(32)?;
    /// let me = TrustedKeys { current: signing_public_key(seed.clone())?, retired: vec![], seen: false, only_version2: vec![] };
    /// let statement = MetadataStatement {
    ///     workspace_id: "80558a81-8dfc-8914-8447-0417b55e2ec5".into(),
    ///     node_id: "0e0e0e0e-0000-4000-8000-000000000002".into(), kind: NodeKind::File, metadata_version: 1,
    /// };
    /// let record = ServedRecord {
    ///     statement: RecordStatement::Metadata { statement: statement.clone() },
    ///     key_epoch: Some(1), envelope: b"sealed".to_vec(), signer: None,
    ///     signature: Some(metadata_sign(seed, statement, b"sealed".to_vec())?), rekey: None,
    /// };
    /// let ledger = AreaLedger::new();
    /// let account = "00000001-abcd-4abc-8abc-abcdefabcdef";
    /// ledger.open_account(account.into(), me.current.clone(), vec![9u8; 32])?;
    /// let reader = RecordReader { user_id: account.into(), keys: me, identities: vec![] };
    /// // No family chain committed here: nothing is copied out on its word.
    /// let refused = ledger
    ///     .copy_form("0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".into(), reader, vec![], record, None, None)
    ///     .unwrap_err();
    /// assert_eq!(refused.to_string(), NOT_THIS_FAMILYS);
    /// # Ok::<(), hushos_core::CoreError>(())
    /// ```
    pub fn copy_form(
        &self,
        group_id: String,
        reader: RecordReader,
        writers: Vec<GroupWriter>,
        record: ServedRecord,
        cache: Option<Arc<SuccessionCache>>,
        halves: Option<Arc<SignatureHalves>>,
    ) -> CoreResult<Integrity> {
        let held = halves.clone();
        let verdict = self.verdict_to_sign(&group_id, reader, writers, &record, cache, halves)?;
        // A re-keyed record without its epoch: its signature columns are the walker's, so nothing about its writer can
        // be judged.
        if record.rekey.is_some() && record.key_epoch.is_none() {
            return copy_prior(GroupVerdict::Unchecked);
        }
        family_copy_prior(&record, &verdict, held.as_deref())
    }

    /// How something a person asks for in a family folder (a rename, a new
    /// version's name) signs a record again: [`crate::record_prior`] there,
    /// refused as that one is. It is judged here and never by a verdict made
    /// for a screen, which may rest on the keys the server kept of somebody who
    /// is gone. For the folder and the reader as [`AreaLedger::copy_form`].
    pub fn record_prior(
        &self,
        group_id: String,
        reader: RecordReader,
        writers: Vec<GroupWriter>,
        record: ServedRecord,
        cache: Option<Arc<SuccessionCache>>,
        halves: Option<Arc<SignatureHalves>>,
    ) -> CoreResult<Integrity> {
        let held = halves.clone();
        let verdict = self.verdict_to_sign(&group_id, reader, writers, &record, cache, halves)?;
        asked_prior(&record, &verdict, held.as_deref())
    }

    /// The same of a name that goes back within a key change
    /// ([`crate::WalkLooks::checked`]) or after one. Only the folder and the
    /// reader are refused as there: one that can't be told, in either version,
    /// or that a half is missing of, its writer's or that of whoever changed
    /// its keys, is `Resealed`, as in [`crate::key_change_priors`]. Every other record a
    /// family's key change locks again keeps its writer's signature whoever
    /// they are, so nobody asks this of one ([`AreaLedger::rotate_node`]).
    pub fn key_change_prior(
        &self,
        group_id: String,
        reader: RecordReader,
        writers: Vec<GroupWriter>,
        record: ServedRecord,
        cache: Option<Arc<SuccessionCache>>,
        halves: Option<Arc<SignatureHalves>>,
    ) -> CoreResult<Integrity> {
        let held = halves.clone();
        let verdict = self.verdict_to_sign(&group_id, reader, writers, &record, cache, halves)?;
        Ok(key_change_prior(&record, &verdict, held.as_deref()))
    }

    /// The server took the batch: each node's fresh key is its own, the key it replaced its previous one.
    pub fn rotate_commit(&self, workspace_id: String, node_ids: Vec<String>) -> u32 {
        self.lock().commit_pending(&workspace_id, &node_ids)
    }

    /// The server refused the batch (or re-keying a node's records failed): the fresh keys are dropped.
    pub fn rotate_drop(&self, workspace_id: String, node_ids: Vec<String>) -> u32 {
        self.lock().drop_pending(&workspace_id, &node_ids)
    }

    /// A walk abandoned, or a batch whose node list the app lost: every fresh key pending in the
    /// workspace, dropped. What an app calls when it cannot tell which nodes a failed batch held.
    pub fn rotate_drop_all(&self, workspace_id: String) -> u32 {
        self.lock().drop_all_pending(&workspace_id)
    }

    /// A share, link or report naming one of this session's own workspaces: a key planted, never taken.
    pub fn refuse_own_workspace(&self, workspace_id: String) -> CoreResult<()> {
        if self.lock().workspace_keys.contains_key(&workspace_id) {
            return Err(refused(OWN_WORKSPACE));
        }
        Ok(())
    }
}

impl AreaLedger {
    /// A family folder's key at `version`, as a grant (`area_grant_open`) or
    /// self-grant opened it, with the version the server reports
    /// (`served_version`). Refused unless the group's chain is committed here,
    /// the folder's id is derived under the group from `id_seed`, and the
    /// chain lists the folder with this key's commitment at that version.
    /// Writable only once a root at the chain's latest version is listed too.
    /// Not exported (Core 6): apps open a family folder from what route 25
    /// serves through [`AreaLedger::open_family_area`], which opens the grant
    /// or self-grant here; the shared scenarios and tests hand keys in directly.
    pub fn open_area(
        &self,
        group_id: String,
        workspace_id: String,
        id_seed: String,
        version: u64,
        area_key: Vec<u8>,
        served_version: u64,
    ) -> CoreResult<AreaOpened> {
        self.open_area_in(
            group_id,
            workspace_id,
            id_seed,
            version,
            Zeroizing::new(area_key),
            served_version,
            None,
        )
    }

    /*
     * open_area, and with `session` (the generation and account root a key was opened under, outside
     * the lock) only while that is still the account open: NOT_THIS_ACCOUNT after a lock, another
     * account or another root (a master-key rotation), checked under the lock before anything is held.
     */
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn open_area_in(
        &self,
        group_id: String,
        workspace_id: String,
        id_seed: String,
        version: u64,
        area_key: Zeroizing<Vec<u8>>,
        served_version: u64,
        session: Option<(u64, &[u8])>,
    ) -> CoreResult<AreaOpened> {
        let mut state = self.lock();
        if let Some((generation, root)) = session {
            let same_root = state.account_root.as_ref().is_some_and(|held| held.as_slice() == root);
            if state.generation != generation || !same_root {
                return Err(refused(NOT_THIS_ACCOUNT));
            }
        }
        uuid(&group_id, "group id")?;
        let chain = state.chains.get(&group_id).cloned().ok_or_else(|| refused(NO_CHAIN))?;
        uuid(&workspace_id, "workspace id")?;
        if state.personal.contains(&workspace_id) {
            return Err(refused(NOT_THE_FAMILYS));
        }
        check_id(IdKind::Workspace, group_id.clone(), id_seed.clone(), workspace_id.clone())
            .map_err(|_| refused(NOT_THE_FAMILYS))?;
        let latest = area_write_version(Arc::clone(&chain), workspace_id.clone())
            .ok_or_else(|| refused(NOT_LISTED))?;
        let listed = chain.area_keys.get(&workspace_id).cloned().unwrap_or_default();
        let index = usize::try_from(version.wrapping_sub(1)).unwrap_or(usize::MAX);
        let commitment = area_key_commitment(&area_key).map_err(|_| refused(NOT_CHECKED_KEYS))?;
        if version == 0 || listed.get(index) != Some(&commitment) {
            return Err(refused(NOT_CHECKED_KEYS));
        }
        let group_id_of_area = group_id.clone();
        let areas = state.opened.entry(group_id).or_default();
        let before = areas.get(&workspace_id).map(|area| area.version).unwrap_or(0);
        areas.insert(workspace_id.clone(), OpenedArea { id_seed, version: before.max(version) });
        let reason = state.admit_area_key(
            &group_id_of_area,
            &workspace_id,
            version,
            area_key.to_vec(),
            served_version,
            latest,
        );
        Ok(AreaOpened {
            version,
            writable: reason.is_none(),
            reason,
            pin_area: crate::account::device_record::OpenedArea::new(
                group_id_of_area.clone(),
                workspace_id,
                version,
            ),
        })
    }

    /// The settings as typed values, for the shared fixtures and tests only
    /// (apps hand the ledger the served envelopes,
    /// [`AreaLedger::use_settings_envelope`], and the ledger opens them): the
    /// group pins, or `None` pins and no contacts for "no settings", and the
    /// contact pins by user id (each filed under its own id, or all are
    /// refused). Within one unlock, settings that opened never give way to
    /// none (decision D7).
    #[cfg(feature = "fixtures")]
    #[doc(hidden)]
    pub fn use_settings(
        &self,
        user_id: String,
        pins: Option<HashMap<String, GroupPin>>,
        contacts: HashMap<String, crate::groups::group_trust::VerifiedPin>,
    ) -> CoreResult<()> {
        uuid(&user_id, "user id")?;
        if pins.is_none() && !contacts.is_empty() {
            return Err(refused("Contacts come only with a settings document."));
        }
        let mut filed = vec![];
        for (key, pin) in contacts {
            let key = key.to_lowercase();
            if uuid(&key, "user id").is_err() || !pin.user_id.eq_ignore_ascii_case(&key) {
                return Err(refused("A contact pin is filed under another person."));
            }
            filed.push((key, crate::groups::ledger_settings::contact_json(&pin)));
        }
        filed.sort_by(|a, b| a.0.cmp(&b.0));
        let opened = pins.is_some();
        let pins = pins.unwrap_or_default().into_iter().map(|(id, pin)| (id, HeldPin::Typed(pin))).collect();
        self.set_settings(&user_id, opened, 0, (pins, filed, HashMap::new()), None)
    }

    /// The family check records of the settings held for `user_id`
    /// (`familyChecks`, as a document carries it: JSON text of an object by
    /// family id), set beside what [`AreaLedger::use_settings`] set. For the
    /// shared fixtures only: apps hand the ledger envelopes, whose documents
    /// carry their own.
    #[cfg(feature = "fixtures")]
    #[doc(hidden)]
    pub fn use_family_checks(&self, user_id: String, checks: String) -> CoreResult<()> {
        let checks: serde_json::Value =
            serde_json::from_str(&checks).map_err(|_| refused("These family checks are not JSON."))?;
        let mut state = self.lock();
        let held = state
            .settings
            .as_mut()
            .filter(|held| held.user_id.eq_ignore_ascii_case(&user_id))
            .ok_or_else(|| refused(OPEN_SETTINGS))?;
        held.checks = checks.as_object().map(|map| map.clone().into_iter().collect()).unwrap_or_default();
        Ok(())
    }

    /*
     * The settings to hold for `user_id`, refused when they are none after settings that opened in
     * this unlock (OLDER_SETTINGS), and, when `session` says which (generation, account root) the
     * document was opened under, unless that is still the one open (NOT_THIS_ACCOUNT).
     */
    pub(crate) fn set_settings(
        &self,
        user_id: &str,
        opened: bool,
        settings_version: u64,
        (pins, contacts, checks): SettingsParts,
        session: Option<(u64, &[u8])>,
    ) -> CoreResult<()> {
        let mut state = self.lock();
        if let Some((generation, root)) = session {
            let same_root = state.account_root.as_ref().is_some_and(|held| held.as_slice() == root);
            let same_user =
                state.account.as_ref().is_some_and(|(held, _)| held.eq_ignore_ascii_case(user_id));
            if state.generation != generation || !same_root || !same_user {
                return Err(refused(NOT_THIS_ACCOUNT));
            }
        }
        let held = state.settings.as_ref().filter(|held| held.user_id.eq_ignore_ascii_case(user_id));
        // Settings that opened never give way to none, nor to a document older than one opened,
        // whichever of two overlapping reads lands last (decided here, under the lock).
        if held.is_some_and(|held| held.opened && (!opened || settings_version < held.settings_version)) {
            return Err(refused(OLDER_SETTINGS));
        }
        state.settings = Some(Settings {
            user_id: user_id.to_lowercase(),
            opened,
            pins,
            contacts,
            checks,
            settings_version,
        });
        Ok(())
    }

    /*
     * What something in a family folder is signed by: the record judged as `Judge::signing` has it, never as a screen
     * shows it. Only in a folder the family's committed chain lists.
     */
    fn verdict_to_sign(
        &self,
        group_id: &str,
        reader: RecordReader,
        writers: Vec<GroupWriter>,
        record: &ServedRecord,
        cache: Option<Arc<SuccessionCache>>,
        halves: Option<Arc<SignatureHalves>>,
    ) -> CoreResult<RecordVerdict> {
        let (judge, node_key) = {
            let state = self.lock();
            state.check_reader(&reader)?;
            let (workspace_id, node_id) = record_node(&record.statement);
            let listed =
                state.chains.get(group_id).is_some_and(|chain| chain.area_keys.contains_key(workspace_id));
            if !listed {
                return Err(refused(NOT_THIS_FAMILYS));
            }
            state.check_family(group_id, workspace_id)?;
            let node_key =
                record.key_epoch.and_then(|epoch| state.key_at_epoch(workspace_id, node_id, epoch));
            let judge = state.judge(group_id, workspace_id, reader, writers, halves, cache);
            (judge.signing(), node_key.map(Zeroizing::new))
        };
        Ok(judge.record(record, node_key))
    }

    /* One node of a walk with its records, its carried grants sealed again by `granter`: none is judged here. */
    /* What opens a page of kept envelopes in a family folder that can be written now. */
    /* What a look needs of the ledger (replaced_look.rs), all of one moment. */
    pub(crate) fn replaced_ground(
        &self,
        group_id: &str,
        workspace_id: &str,
        reader: RecordReader,
        writers: Vec<GroupWriter>,
        halves: Option<Arc<SignatureHalves>>,
        cache: Option<Arc<SuccessionCache>>,
    ) -> CoreResult<Ground> {
        let (keys, family) = self.page_keys(workspace_id)?;
        let state = self.lock();
        state.check_reader(&reader)?;
        state.check_family(group_id, workspace_id)?;
        let chain = state.chains.get(group_id).cloned().ok_or_else(|| refused(NO_CHAIN))?;
        let area = state.opened.get(group_id).and_then(|areas| areas.get(workspace_id));
        Ok(Ground {
            generation: state.generation,
            user_id: reader.user_id.to_lowercase(),
            chain,
            id_seed: area.ok_or_else(|| refused(NOT_CHECKED_KEYS))?.id_seed.clone(),
            keys,
            family,
            // What goes back is signed by what it says.
            judge: state.judge(group_id, workspace_id, reader, writers, halves, cache).signing(),
        })
    }

    pub(crate) fn chain_of_folder(&self, workspace_id: &str) -> CoreResult<Arc<AcceptedRosters>> {
        let state = self.lock();
        let group_id = state.family_of(workspace_id).ok_or_else(|| refused(NOT_A_FAMILY_FOLDER))?;
        state.chains.get(&group_id).cloned().ok_or_else(|| refused(NO_CHAIN))
    }

    /*
     * What a look left of each item, in place of what an earlier one did; nothing of it where the
     * account was locked, or the folder forgotten, since the look began.
     */
    pub(crate) fn keep_waiting(
        &self,
        generation: u64,
        workspace_id: &str,
        waiting: Vec<(String, Option<Waiting>)>,
    ) -> CoreResult<()> {
        let mut state = self.lock();
        if state.generation != generation || !state.is_area(workspace_id) {
            return Err(refused(NOT_THIS_ACCOUNT));
        }
        for (node_id, left) in waiting {
            let at = slot(workspace_id, &node_id);
            match left {
                Some(left) => state.waiting.insert(at, left),
                None => state.waiting.remove(&at),
            };
        }
        Ok(())
    }

    /* Taken out: put back by whoever works on it, or the item is looked at again. */
    pub(crate) fn take_asking(
        &self,
        workspace_id: &str,
        node_id: &str,
        change_seq: u64,
    ) -> Option<(u64, Box<Asking>)> {
        let mut state = self.lock();
        let at = slot(workspace_id, node_id);
        match state.waiting.remove(&at) {
            Some(Waiting::Asking(asking)) if asking.is_at(change_seq) => Some((state.generation, asking)),
            Some(other) => {
                state.waiting.insert(at, other);
                None
            }
            None => None,
        }
    }

    fn page_keys(&self, workspace_id: &str) -> CoreResult<(Vec<KeptWorkspaceKey>, KeptFamily)> {
        let state = self.lock();
        state.require_writable(workspace_id)?;
        let Some((at, version)) = state.read_at(workspace_id)? else {
            return Err(refused(NOT_A_FAMILY_FOLDER));
        };
        let root = state.root_ids.get(&at).ok_or_else(|| refused(KEYS_CHANGED))?;
        if state.lineage_of(workspace_id, root) != Some(version) {
            return Err(refused(KEY_CHANGE_PENDING));
        }
        let root = state.node_key(workspace_id, root).ok_or_else(|| refused(KEYS_CHANGED))?;
        let held = state.workspace_keys.get(workspace_id).ok_or_else(|| refused(OPEN_DRIVE))?;
        let copy = |(version, key): (&u64, &Zeroizing<Vec<u8>>)| KeptWorkspaceKey {
            version: *version,
            key: SecretBytes::new(key.to_vec()),
        };
        let keys = held.keys.iter().map(copy).collect();
        Ok((keys, KeptFamily { version, top_key: SecretBytes::new(root.key.to_vec()) }))
    }

    fn rotate_records(
        &self,
        workspace_id: &str,
        node: RotatingNode,
        target_epoch: u64,
        signing_seed: &[u8],
        granter: Option<(&str, &IdentityKeys)>,
        kept: Option<&KeptKeys>,
    ) -> CoreResult<RotatedNode> {
        let mut state = self.lock();
        state.check_seed(signing_seed)?;
        state.require_writable(workspace_id)?;
        if !state.is_area(workspace_id) {
            return Err(refused(NOT_A_FAMILY_FOLDER));
        }
        // No share or link is carried without a granter: rotate_carried judged those it passes.
        if granter.is_none() && node.has_grants() {
            return Err(refused(SHARED_IN_FAMILY));
        }
        // Before any key is judged by what it opens: of these it couldn't be told.
        for version in &node.versions {
            version_envelope_len(version.content_suite)?;
        }
        let key = RotatingNodeKey {
            node_id: node.node_id.clone(),
            parent_id: node.parent_id.clone(),
            parent_key_epoch: node.parent_key_epoch,
            key_epoch: node.key_epoch,
            wrapped_parent_key_epoch: node.wrapped_parent_key_epoch,
            key_envelope: node.key_envelope.clone(),
        };
        // Another than the target's, for one the change gave a dead key already.
        let target_epoch = node.again_at.unwrap_or(target_epoch);
        // What goes back of what a member's batch replaced, with a key of its own to go under.
        let due = (node.key_epoch < target_epoch)
            .then_some(node.change_seq)
            .flatten()
            .and_then(|at| state.put_back_of(workspace_id, &node.node_id, at));
        let mut node = node;
        if let Some(due) = &due {
            node.parts = Some(due.parts(&node));
        }
        // Its earlier versions that go back are sealed under its new key as well (rekeyNode's `earlier`).
        if let (Some(due), Some(_)) = (&due, &node.history) {
            node.versions.extend(due.earlier.iter().cloned());
        }
        let node = node;
        let closers = state.closers_of(workspace_id);
        let whole = |key: &[u8]| opens_whole(workspace_id, &node, key);
        // Whoever has kept keys was served them, which the server does for a holder alone.
        let relabel = (kept.is_some() && due.is_none()).then_some(&whole as Whole);
        let again = node.history.as_ref().is_some_and(|history| history.from_before);
        let had = due.as_ref().and_then(|due| due.key.as_ref());
        let due = due.as_deref();
        let rotation =
            state.rotate_key_with(workspace_id, &key, target_epoch, kept, relabel, had, |old, fresh| {
                let records =
                    rekey_node_records(workspace_id, &node, old, fresh, target_epoch, signing_seed, due)?;
                let grants = granter
                    .map(|(user_id, keys)| {
                        reseal_grants(workspace_id, &node, old, fresh, target_epoch, user_id, keys)
                    })
                    .transpose()?;
                let ring = rekey_past(
                    workspace_id,
                    &node,
                    old,
                    kept,
                    fresh,
                    target_epoch,
                    signing_seed,
                    due,
                    closers.as_ref(),
                )?;
                Ok((records, grants, ring))
            })?;
        Ok(match rotation {
            Rotation::Rewrap { key_envelope, .. } => RotatedNode {
                node_id: node.node_id,
                key_envelope,
                rewrap: true,
                metadata: None,
                versions: vec![],
                shares: vec![],
                links: vec![],
                unsealable_links: vec![],
                unopened_links: vec![],
                metadata_from_kept: None,
                metadata_from_replaced: None,
                hold: false,
                prev_key_envelope: None,
                ring: None,
                past_from_replaced: false,
            },
            Rotation::Fresh { key_envelope, result: (records, grants, ring), corrected_prev, .. } => {
                let ResealedGrants { shares, links, unsealable_links, unopened_links } =
                    grants.unwrap_or_default();
                RotatedNode {
                    node_id: node.node_id,
                    key_envelope,
                    rewrap: false,
                    metadata: Some(records.metadata),
                    versions: records.versions,
                    shares,
                    links,
                    unsealable_links,
                    unopened_links,
                    metadata_from_kept: records.from_kept,
                    metadata_from_replaced: records.from_replaced,
                    hold: node.parts.is_some_and(|parts| parts.hold),
                    prev_key_envelope: corrected_prev,
                    past_from_replaced: ring.is_some() && !again && due.is_some_and(|due| due.past.is_some()),
                    ring,
                }
            }
        })
    }

    fn rotate_carried(
        &self,
        workspace_id: &str,
        node: RotatingNode,
        target_epoch: u64,
        walker: &IdentityKeys,
        carry: &FamilyCarry,
        kept: Option<&KeptKeys>,
    ) -> CoreResult<CarriedNode> {
        let granter_user_id = self.signer_of(walker)?;
        if carry.workspace_id != workspace_id {
            return Err(refused(NOT_THIS_FAMILYS));
        }
        // Every share and link the server listed must be one this walk can judge.
        let items = carry_items(&node)?;
        // Judged before anything is made: a refusal (an older list) leaves nothing pending.
        let report = carry.judge(&items)?;
        let sent = carried_only(&node, &report.carried);
        let signing_seed = Zeroizing::new(walker.signing_seed.to_vec());
        let granter = Some((granter_user_id.as_str(), walker));
        let node = self.rotate_records(workspace_id, sent, target_epoch, &signing_seed, granter, kept)?;
        Ok(CarriedNode {
            node,
            carried: report.carried,
            ended: report.ended,
            from_removed: report.from_removed,
        })
    }

    /* The unlocked account's user id, generation and root, for work done outside the lock. */
    pub(crate) fn unlocked(&self) -> Option<(String, u64, Zeroizing<Vec<u8>>)> {
        let state = self.lock();
        let (user_id, _) = state.account.clone()?;
        Some((user_id, state.generation, state.account_root.clone()?))
    }

    /// A walk's key half alone, for the shared scenarios and the fuzz target
    /// (Rust callers only, never exported to the apps): [`AreaLedger::rotate_node`]
    /// with no records, the fresh key pending once it is wrapped.
    #[doc(hidden)]
    pub fn rotate_key(
        &self,
        workspace_id: String,
        node: RotatingNodeKey,
        target_epoch: u64,
    ) -> CoreResult<RotatedKey> {
        Ok(
            match self.lock().rotate_key_with(
                &workspace_id,
                &node,
                target_epoch,
                None,
                None,
                None,
                |_, _| Ok(()),
            )? {
                Rotation::Rewrap { key_envelope, key } => RotatedKey {
                    key_envelope,
                    rewrap: true,
                    old_key: Some(SecretBytes::new(key.to_vec())),
                    fresh_key: None,
                },
                Rotation::Fresh { key_envelope, old, fresh, .. } => RotatedKey {
                    key_envelope,
                    rewrap: false,
                    old_key: old.map(|old| SecretBytes::new(old.to_vec())),
                    fresh_key: Some(SecretBytes::new(fresh.to_vec())),
                },
            },
        )
    }

    /// A family's chain, accepted from what the server served (never a staged
    /// one): its areas are written under the versions it lists, and only its
    /// own areas (an area is resolved only through the family it was opened
    /// under; another family listing it is only reported). A new write
    /// version needs its root seen again; a retired area is written no more.
    /// Refused ([`OLDER_CHAIN`]) for a chain older than the family's floor (the
    /// highest committed this session, kept across refusals) or the one held,
    /// and ([`SPLIT_CHAIN`]) for another chain at that version. Not exported:
    /// apps commit only through [`AreaLedger::accept_served`] (Core 4's join
    /// and creation will go through it too); the shared scenarios and tests
    /// call it directly.
    pub fn commit(&self, chain: Arc<AcceptedRosters>) -> CoreResult<()> {
        self.lock().commit(chain)
    }

    /* The chain committed for the family, if any (accept_served's mark and floor). */
    #[cfg(test)]
    pub(crate) fn held_chain(&self, group_id: &str) -> Option<Arc<AcceptedRosters>> {
        self.lock().chains.get(group_id).cloned()
    }

    #[cfg(test)]
    pub(crate) fn is_forked(&self, group_id: &str) -> bool {
        self.lock().forked.contains(group_id)
    }

    /* The family's committed chain, if any: none after a refusal or a fork (held_back). */
    pub(crate) fn committed_chain(&self, group_id: &str) -> Option<Arc<AcceptedRosters>> {
        self.lock().chains.get(group_id).cloned()
    }

    /*
     * The committed chain of the family whose folder `workspace_id` is, opened here (the worker's
     * familyChainOf): what a share's record and the folder's list of shares are made and checked
     * against. NOT_THIS_FAMILYS for a folder no family (or more than one) opened here, or that its
     * chain does not list; NO_CHAIN while the family has none committed.
     */
    pub(crate) fn family_chain_of(&self, workspace_id: &str) -> CoreResult<Arc<AcceptedRosters>> {
        let state = self.lock();
        let group_id = state.family_of(workspace_id).ok_or_else(|| refused(NOT_THIS_FAMILYS))?;
        let chain = state.chains.get(&group_id).cloned().ok_or_else(|| refused(NO_CHAIN))?;
        if !chain.area_keys.contains_key(workspace_id) {
            return Err(refused(NOT_THIS_FAMILYS));
        }
        Ok(chain)
    }

    /* A family folder's document sealed under the key it is written under now (seal_document). */
    fn seal_area_document(
        &self,
        workspace_id: String,
        kind: String,
        version: u64,
        json: String,
    ) -> CoreResult<SealedDocument> {
        let (key_version, key) = {
            let state = self.lock();
            if !state.is_area(&workspace_id) {
                return Err(refused(NOT_AREA_DOCUMENT));
            }
            state.require_writable(&workspace_id)?;
            state.write_version_of(&workspace_id)?
        };
        let envelope = document_seal(DocumentContext { workspace_id, kind, version }, key.to_vec(), json)?;
        Ok(SealedDocument { envelope, key_version })
    }

    /* The version a family folder is read under, and its key: what opens the folder's documents. */
    fn area_read_key(&self, workspace_id: &str) -> CoreResult<(u64, Zeroizing<Vec<u8>>)> {
        let state = self.lock();
        if !state.is_area(workspace_id) {
            return Err(refused(NOT_AREA_DOCUMENT));
        }
        let read = state.read_version(workspace_id)?.ok_or_else(|| refused(NOT_AREA_DOCUMENT))?;
        let held = state.workspace_keys.get(workspace_id).and_then(|held| held.keys.get(&read));
        Ok((read, held.cloned().ok_or_else(|| refused(DOCUMENT_NOT_CURRENT))?))
    }

    /*
     * The family whose folder a link is made on, by its checked chain; none for this account's own
     * drive. Refused for one that isn't open here: a family's folder must not pass for one's own.
     */
    pub(crate) fn links_family(&self, workspace_id: &str) -> CoreResult<Option<Arc<AcceptedRosters>>> {
        if self.lock().personal.contains(workspace_id) {
            return Ok(None);
        }
        self.family_chain_of(workspace_id).map(Some)
    }

    /*
     * A family folder's list of its links, as text. None for bytes that don't open under the folder's
     * present key though they are said to be under it; refused for one sealed under another, which this
     * device or the row is behind.
     */
    pub(crate) fn open_links(
        &self,
        workspace_id: &str,
        version: u64,
        key_version: u64,
        envelope: &[u8],
    ) -> CoreResult<Option<Zeroizing<String>>> {
        let (read, key) = self.area_read_key(workspace_id)?;
        if key_version != read {
            return Err(refused(DOCUMENT_NOT_CURRENT));
        }
        let ctx =
            DocumentContext { workspace_id: workspace_id.into(), kind: ADD_LINKS_DOCUMENT.into(), version };
        Ok(document_plaintext(&ctx, &key, envelope).ok().map(Zeroizing::new))
    }

    pub(crate) fn seal_links(
        &self,
        workspace_id: &str,
        version: u64,
        json: &str,
    ) -> CoreResult<SealedDocument> {
        self.seal_area_document(workspace_id.into(), ADD_LINKS_DOCUMENT.into(), version, json.into())
    }

    /* The key of a folder at an epoch, as its rows open under it. None where this device doesn't have it, now or any more. */
    pub(crate) fn folder_key_at(
        &self,
        workspace_id: &str,
        folder_id: &str,
        epoch: u64,
    ) -> Option<Zeroizing<Vec<u8>>> {
        let state = self.lock();
        if state.held_back(workspace_id) || folder_id == workspace_id {
            return None;
        }
        state.parent_key_and_root(workspace_id, folder_id, epoch).ok().map(|(key, _)| key)
    }

    /* The highest version of that list read in this session, `read` with it. */
    pub(crate) fn links_seen(&self, workspace_id: &str, read: u64) -> u64 {
        let mut state = self.lock();
        let seen = state.links_seen.entry(workspace_id.into()).or_default();
        *seen = read.max(*seen);
        *seen
    }

    pub(crate) fn all_links_seen(&self) -> HashMap<String, u64> {
        self.lock().links_seen.clone()
    }

    /* The unlocked account's user id, for keys that must be its open identity (check_seed). */
    pub(crate) fn signer_of(&self, keys: &IdentityKeys) -> CoreResult<String> {
        let state = self.lock();
        state.check_seed(&keys.signing_seed)?;
        let (user_id, _) = state.account.as_ref().ok_or_else(|| refused(NO_ACCOUNT))?;
        Ok(user_id.clone())
    }

    /*
     * A family folder root's key as it is now, for its roster rotation (the
     * worker's currentKeyOf): the key this device holds for it at its epoch,
     * else its served envelope opened under the area key at the version it was
     * wrapped under (which this device must hold).
     */
    pub(crate) fn rotation_root_key(
        &self,
        workspace_id: &str,
        root: &crate::groups::rotation_records::RotatingNode,
    ) -> CoreResult<Zeroizing<Vec<u8>>> {
        let state = self.lock();
        if let Some(held) =
            state.node_key(workspace_id, &root.node_id).filter(|held| held.epoch == root.key_epoch)
        {
            return Ok(held.key.clone());
        }
        let area_key = state
            .workspace_keys
            .get(workspace_id)
            .and_then(|held| held.keys.get(&root.wrapped_parent_key_epoch))
            .cloned()
            .ok_or_else(|| input(crate::groups::roster_calls::NOT_OPENED_FOLDERS))?;
        drop(state);
        let ctx = NodeKeyContext {
            workspace_id: workspace_id.into(),
            node_id: root.node_id.clone(),
            parent_id: root.parent_id.clone(),
            parent_key_epoch: root.wrapped_parent_key_epoch,
            key_epoch: root.key_epoch,
        };
        Ok(Zeroizing::new(crate::drive::drive::node_open(ctx, area_key.to_vec(), root.key_envelope.clone())?))
    }

    /* Tests only: a node's previous key held as this device's own (`own`) or as a served envelope gave it. */
    #[cfg(test)]
    pub(crate) fn hold_previous_node_key(
        &self,
        workspace_id: &str,
        node_id: &str,
        key: Vec<u8>,
        epoch: u64,
        own: bool,
    ) {
        self.lock().remember_prev_node_key(workspace_id, node_id, key, epoch, own);
    }

    /*
     * A node's previous key as this device opened it itself (the worker's
     * previousNodeKey): never one a served envelope gave, and only at `epoch`.
     * What a previous-root repair may wrap again; none while the family is held back.
     */
    pub(crate) fn own_previous_node_key(
        &self,
        workspace_id: &str,
        node_id: &str,
        epoch: u64,
    ) -> Option<Zeroizing<Vec<u8>>> {
        let state = self.lock();
        state
            .prev_node_key(workspace_id, node_id)
            .filter(|held| held.own && held.epoch == epoch)
            .map(|held| held.key.clone())
    }

    /* The unlocked account's root, as open_account held it; none while locked. */
    pub(crate) fn account_root(&self) -> Option<Zeroizing<Vec<u8>>> {
        self.lock().account_root.clone()
    }

    /* The join book, with the account it belongs to and the session's generation (join.rs). */
    pub(crate) fn join_book<R>(&self, work: impl FnOnce(&mut crate::groups::join::JoinBook, u64) -> R) -> R {
        let mut state = self.lock();
        let generation = state.generation;
        work(&mut state.joins, generation)
    }

    /* A u32 from the system CSPRNG, or the next injected draw (with_draws). */
    pub(crate) fn next_u32(&self) -> u32 {
        use rand::RngCore as _;
        match &self.draws {
            None => rand::rngs::OsRng.next_u32(),
            Some(draws) => draws
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .pop_front()
                .expect("the injected draws ran out"),
        }
    }

    /// A ledger whose hidden join positions come from `draws` in order, in
    /// place of the system CSPRNG: for the shared fixtures and the fuzz
    /// targets, so both twins draw the same positions. Never exported to the
    /// apps; a ledger that runs out of draws panics.
    #[cfg(feature = "fixtures")]
    #[doc(hidden)]
    pub fn with_draws(draws: Vec<u32>) -> Arc<AreaLedger> {
        Arc::new(AreaLedger {
            state: Mutex::new(fresh_state()),
            draws: Some(Mutex::new(draws.into())),
            #[cfg(test)]
            verified: Mutex::new(None),
        })
    }

    /* The areas this session opened for the family, at the versions opened: what a guard folds in. */
    pub(crate) fn opened_areas(&self, group_id: &str) -> Vec<Arc<crate::account::device_record::OpenedArea>> {
        self.lock().opened_areas(group_id)
    }

    /* Whether this session holds the family: a committed chain, or a fork (the worker's `marks` counts both). */
    pub(crate) fn holds_family(&self, group_id: &str) -> bool {
        let state = self.lock();
        state.chains.contains_key(group_id) || state.forked.contains(group_id)
    }
}

impl State {
    /* The session (`generation`) and the family (`epoch`) an acceptance began with, both still here. */
    fn still_began(&self, group_id: &str, generation: u64, epoch: u64) -> CoreResult<()> {
        if self.generation != generation || self.account.is_none() {
            return Err(refused(NOT_THIS_ACCOUNT));
        }
        if self.forgets.get(group_id).copied().unwrap_or(0) != epoch {
            return Err(refused(FAMILY_FORGOTTEN));
        }
        Ok(())
    }

    /* The family's areas opened here, as a pin may record them (the ledger's opened_areas). */
    fn opened_areas(&self, group_id: &str) -> Vec<Arc<crate::account::device_record::OpenedArea>> {
        self.opened
            .get(group_id)
            .map(|areas| {
                areas
                    .iter()
                    .map(|(workspace_id, area)| {
                        crate::account::device_record::OpenedArea::new(
                            group_id.into(),
                            workspace_id.clone(),
                            area.version,
                        )
                    })
                    .collect()
            })
            .unwrap_or_default()
    }
}

impl AreaLedger {
    /* The unlocked account as an acceptance runs for it: user id, signing key, store key and generation. */
    pub(crate) fn served_account(&self) -> Option<ServedAccount> {
        self.lock().served_account()
    }

    /*
     * The settings pin for the family, from the settings the account last used; refused
     * (OPEN_SETTINGS) before any. Inside, the pin's own verdict, as acceptance takes it: none for
     * no member or a JSON null (the worker filters both out), else checked as checkGroupPin
     * checks the raw value (`pin_of`), its words kept for the refusal.
     */
    pub(crate) fn settings_pin(
        &self,
        user_id: &str,
        group_id: &str,
    ) -> CoreResult<CoreResult<Option<GroupPin>>> {
        let state = self.lock();
        let settings = state
            .settings
            .as_ref()
            .filter(|held| held.user_id.eq_ignore_ascii_case(user_id))
            .ok_or_else(|| refused(OPEN_SETTINGS))?;
        Ok(match settings.pins.get(group_id) {
            None | Some(HeldPin::Raw(serde_json::Value::Null)) => Ok(None),
            Some(HeldPin::Raw(value)) => crate::account::device_record::pin_of(group_id, value).map(Some),
            #[cfg(feature = "fixtures")]
            Some(HeldPin::Typed(pin)) => {
                crate::groups::group_trust::group_pin_check(group_id.into(), pin.clone()).map(Some)
            }
        })
    }

    /*
     * The family's check record, from the settings the account last used (the worker's
     * familyCheckOf): whether there is one (any value but none or a JSON null) and the pair mark
     * acceptance holds it as. A record without a `code` (the migration's `before` record) is a mark
     * but no pair mark; anything else is a pair mark, refused for this family alone when it is not
     * one. Refused (OPEN_SETTINGS) before any settings.
     */
    pub(crate) fn family_check(
        &self,
        user_id: &str,
        group_id: &str,
    ) -> CoreResult<CoreResult<(bool, Vec<crate::groups::group_trust::PairMark>)>> {
        let state = self.lock();
        let settings = state
            .settings
            .as_ref()
            .filter(|held| held.user_id.eq_ignore_ascii_case(user_id))
            .ok_or_else(|| refused(OPEN_SETTINGS))?;
        Ok(crate::groups::ledger_settings::family_check_of(&settings.checks, group_id))
    }

    /*
     * The account's contact pin of `user_id`, from the settings it last used: the worker's
     * contactPin (the first member whose key and `userId` both lowercase to the id); none without.
     */
    pub(crate) fn contact_pin(&self, user_id: &str) -> Option<crate::groups::ledger_settings::ContactPin> {
        let state = self.lock();
        let (account, _) = state.account.as_ref()?;
        let settings = state.settings.as_ref().filter(|held| held.user_id.eq_ignore_ascii_case(account))?;
        crate::groups::ledger_settings::contact_pin_of(&settings.contacts, user_id)
    }

    /* The highest chain committed for the family in this session (accept_served's floor and mark). */
    pub(crate) fn floor(&self, group_id: &str) -> Option<Arc<AcceptedRosters>> {
        self.lock().floors.get(group_id).cloned()
    }

    /*
     * An acceptance's commit, under the lock: still the account it began with
     * (`NOT_THIS_ACCOUNT` after a lock, a sign-out or another account), still
     * the family it began with (`FAMILY_FORGOTTEN` after forget_group since
     * `epoch`), never below or beside the family's floor (`OLDER_CHAIN`,
     * `SPLIT_CHAIN`: a run another overtook, even one a refusal uncommitted
     * since, its group key included), then commit.
     */
    pub(crate) fn commit_served(
        &self,
        chain: Arc<AcceptedRosters>,
        generation: u64,
        epoch: u64,
    ) -> CoreResult<Zeroizing<[u8; 32]>> {
        let mut state = self.lock();
        let store_key = state.store_key.clone().filter(|_| state.generation == generation);
        let Some(store_key) = store_key else {
            return Err(refused(NOT_THIS_ACCOUNT));
        };
        // A family let go of since the run began: committing would take it back after its wipe.
        state.still_began(&chain.group_id, generation, epoch)?;
        state.commit(chain)?;
        // The record is sealed under the key held now (a master-key rotation meanwhile included).
        Ok(store_key)
    }

    /*
     * What a roster call is built from, read under one lock (roster_calls.rs):
     * the session's generation, the family's committed chain, the seed of its
     * current group key if this device opened it, and each live area on the
     * chain (sorted by id) with the key this device holds at its write
     * version and its id seed, when this family opened it here.
     */
    pub(crate) fn call_state(&self, group_id: &str) -> CallState {
        let state = self.lock();
        let chain = state.chains.get(group_id).cloned();
        let seed = chain
            .as_ref()
            .and_then(|chain| state.seeds.get(&(group_id.to_string(), chain.group_key_version)).cloned());
        let mut areas = vec![];
        if let Some(chain) = &chain {
            let mut ids: Vec<&String> = chain.area_keys.keys().collect();
            ids.sort();
            for workspace_id in ids {
                // A retired area (a deleted family folder) is granted no more: it is no area now.
                let Some(version) = area_write_version_of(chain, workspace_id) else { continue };
                let opened = state.opened.get(group_id).and_then(|areas| areas.get(workspace_id));
                let key = state.workspace_keys.get(workspace_id).and_then(|held| held.keys.get(&version));
                let held = match (opened, key) {
                    (Some(opened), Some(key)) => Some((version, key.clone(), opened.id_seed.clone())),
                    _ => None,
                };
                areas.push((workspace_id.clone(), held));
            }
        }
        CallState { generation: state.generation, chain, seed, areas }
    }

    /*
     * Keeps a group key seed this device opened, under the session it was
     * opened in, and only when it is the committed chain's current key:
     * an earlier key signs nothing any more (the worker keeps none either).
     */
    pub(crate) fn hold_seed(
        &self,
        group_id: &str,
        version: u64,
        seed: Zeroizing<Vec<u8>>,
        generation: u64,
    ) -> CoreResult<()> {
        let mut state = self.lock();
        if state.generation != generation || state.account.is_none() {
            return Err(refused(NOT_THIS_ACCOUNT));
        }
        // The key the family's committed chain is under now, whichever roster that is (the worker's rule).
        if state.chains.get(group_id).is_some_and(|chain| chain.group_key_version == version) {
            state.seeds.insert((group_id.to_string(), version), seed);
        }
        Ok(())
    }

    /*
     * A roster call's last step, under the lock: still the session it began
     * in, and the family's committed chain still the one it was built on, by
     * its list and its key: a succession alone replaces the key and leaves
     * the list as it was.
     * Returns the device store key to seal its outbox entry under (the key
     * held now, a master-key rotation meanwhile included), or none when the
     * chain moved on (another acceptance committed while it was signed).
     */
    pub(crate) fn call_still_holds(
        &self,
        group_id: &str,
        generation: u64,
        built_on: &AcceptedRosters,
    ) -> CoreResult<Option<(String, Zeroizing<[u8; 32]>)>> {
        let state = self.lock();
        let (Some((user_id, _)), Some(store_key)) = (state.account.clone(), state.store_key.clone()) else {
            return Err(refused(NOT_THIS_ACCOUNT));
        };
        if state.generation != generation {
            return Err(refused(NOT_THIS_ACCOUNT));
        }
        if state.chains.get(group_id).is_none_or(|chain| {
            chain.roster_digest != built_on.roster_digest
                || chain.group_key_version != built_on.group_key_version
        }) {
            return Ok(None);
        }
        Ok(Some((user_id, store_key)))
    }

    /* The seeds held for a family, by key version: what open_group_key kept (tests only). */
    #[cfg(test)]
    pub(crate) fn held_seed_versions(&self, group_id: &str) -> Vec<u64> {
        let mut versions: Vec<u64> = self
            .lock()
            .seeds
            .keys()
            .filter(|(group, _)| group == group_id)
            .map(|(_, version)| *version)
            .collect();
        versions.sort();
        versions
    }

    /*
     * `NOT_THIS_ACCOUNT` unless the account and session an acceptance began in are still open (the
     * worker's stillTheSession), then `FAMILY_FORGOTTEN` unless the family was not let go of since
     * it began at `epoch` (stillTheFamily).
     */
    pub(crate) fn still_the_session(&self, group_id: &str, generation: u64, epoch: u64) -> CoreResult<()> {
        self.lock().still_began(group_id, generation, epoch)
    }

    /* The family's epoch now (forget_group bumps it): an acceptance takes it when it begins. */
    pub(crate) fn family_epoch(&self, group_id: &str) -> u64 {
        self.lock().forgets.get(group_id).copied().unwrap_or(0)
    }

    /*
     * A refusal (`fork` none: a fork stays a fork) or a fork (`Some(true)`) of an
     * acceptance, under the account and session it began in and of the family
     * as it began (`epoch`); otherwise `NOT_THIS_ACCOUNT` or `FAMILY_FORGOTTEN`,
     * and nothing of the family is touched.
     */
    pub(crate) fn uncommit_served(
        &self,
        group_id: &str,
        generation: u64,
        epoch: u64,
        fork: Option<bool>,
    ) -> CoreResult<()> {
        let mut state = self.lock();
        state.still_began(group_id, generation, epoch)?;
        let fork = fork.unwrap_or_else(|| state.forked.contains(group_id));
        state.uncommit(group_id, fork);
        Ok(())
    }

    /*
     * Interleavings for the tests: `then` runs once, when the next acceptance has verified its
     * chain and before it commits (another acceptance, a wipe), as a thread would run meanwhile.
     */
    #[cfg(test)]
    pub(crate) fn once_verified(&self, then: impl FnOnce() + Send + 'static) {
        *self.verified.lock().unwrap() = Some(Box::new(then));
    }

    #[cfg(test)]
    pub(crate) fn verified_hook(&self) {
        let then = self.verified.lock().unwrap().take();
        if let Some(then) = then {
            then();
        }
    }

    /* The key a folder of the family is kept with: refused unless its list has a committed chain and
     * this session opened the folder at the version it is written under. */
    pub(crate) fn area_to_keep(&self, group_id: &str, workspace_id: &str) -> CoreResult<AreaToKeep> {
        let state = self.lock();
        let (user_id, _) = state.account.clone().ok_or_else(|| refused(NO_ACCOUNT))?;
        let store_key = state.store_key.clone().ok_or_else(|| refused(NO_ACCOUNT))?;
        let chain = state.chains.get(group_id).cloned().ok_or_else(|| refused(NO_CHAIN))?;
        let version = area_write_version_of(&chain, workspace_id).ok_or_else(|| refused(NOT_LISTED))?;
        let opened = state.opened.get(group_id).and_then(|areas| areas.get(workspace_id));
        let key = state.workspace_keys.get(workspace_id).and_then(|held| held.keys.get(&version));
        let (Some(opened), Some(key)) = (opened, key) else {
            return Err(refused(NOT_CHECKED_KEYS));
        };
        Ok(AreaToKeep {
            user_id,
            store_key,
            version,
            id_seed: opened.id_seed.clone(),
            key: key.clone(),
            chain,
        })
    }

    /* The family as it is after an accepted check: refused without one, or once a list was refused since. */
    pub(crate) fn family_now(&self, group_id: &str) -> CoreResult<FamilyNow> {
        let state = self.lock();
        let account = state.served_account().ok_or_else(|| refused(NO_ACCOUNT))?;
        // A refusal let go of the list (uncommit).
        let chain = state.chains.get(group_id).ok_or_else(|| refused(NO_CHAIN))?;
        let versions = (chain.area_keys.keys())
            .filter_map(|id| Some((id.clone(), area_write_version_of(chain, id)?)))
            .collect::<HashMap<_, _>>();
        let listed = versions.keys().cloned().collect();
        let opened = (versions.into_iter())
            .filter(|(id, version)| {
                state.opened.get(group_id).is_some_and(|areas| areas.contains_key(id))
                    && state.workspace_keys.get(id).is_some_and(|held| held.keys.contains_key(version))
            })
            .collect();
        let member = chain.roster.entry(&account.user_id).is_some_and(|entry| entry.active_with(None));
        Ok(FamilyNow { account, member, listed, retired: chain.retired_areas.clone(), opened })
    }

    /*
     * An opening from the device begins: what was open of the family from before goes, whatever this
     * one comes to. Refused for a family whose last list was.
     */
    pub(crate) fn begin_device(&self, group_id: &str) -> CoreResult<DeviceBegun> {
        let account = self.served_account().ok_or_else(|| refused(NO_ACCOUNT))?;
        let mut state = self.lock();
        let epoch = state.forgets.get(group_id).copied().unwrap_or(0);
        state.still_began(group_id, account.generation, epoch)?;
        if state.refused.contains(group_id) {
            return Err(refused(NO_CHAIN));
        }
        state.close_device(group_id);
        let closed = state.devices[group_id].closed;
        Ok(DeviceBegun { account, epoch, closed })
    }

    /* Held only as it began: a lock, a wipe, a refused list or a close meanwhile, and nothing opens. */
    pub(crate) fn hold_device(
        &self,
        group_id: &str,
        begun: &DeviceBegun,
        ledger: Arc<AreaLedger>,
    ) -> CoreResult<()> {
        let mut state = self.lock();
        state.still_began(group_id, begun.account.generation, begun.epoch)?;
        match state.devices.get_mut(group_id) {
            Some(device) if device.closed == begun.closed => device.ledger = Some(ledger),
            _ => return Err(refused(DEVICE_CLOSED)),
        }
        Ok(())
    }

    /*
     * Something read of the family's device ledger, under this ledger's lock: closed meanwhile, it is
     * read before that or not at all.
     */
    pub(crate) fn read_device<R>(
        &self,
        group_id: &str,
        read: impl FnOnce(&AreaLedger) -> CoreResult<R>,
    ) -> CoreResult<R> {
        let state = self.lock();
        let device = state.devices.get(group_id).and_then(|device| device.ledger.as_ref());
        read(device.ok_or_else(|| refused(DEVICE_CLOSED))?)
    }

    /* The accepted list a family's writers are kept beside, and the account, whose reader it has to be. */
    pub(crate) fn list_to_keep(
        &self,
        group_id: &str,
        reader: &RecordReader,
    ) -> CoreResult<(ServedAccount, Arc<AcceptedRosters>)> {
        let account = self.served_account().ok_or_else(|| refused(NO_ACCOUNT))?;
        let state = self.lock();
        state.check_reader(reader)?;
        let chain = state.chains.get(group_id).filter(|_| state.generation == account.generation);
        Ok((account, chain.cloned().ok_or_else(|| refused(NO_CHAIN))?))
    }

    /* The writers held beside the family's device ledger, for the list `roster` only, and this account as it is. */
    pub(crate) fn hold_people(
        &self,
        group_id: &str,
        account: &ServedAccount,
        roster: &str,
        people: DevicePeople,
    ) -> CoreResult<()> {
        let mut state = self.lock();
        state.check_reader(&people.reader)?;
        let waits = state.generation == account.generation && !state.chains.contains_key(group_id);
        let device = state.devices.get_mut(group_id).filter(|_| waits);
        let open = device.filter(|device| {
            device.ledger.as_ref().is_some_and(|ledger| {
                ledger.lock().chains.get(group_id).is_some_and(|chain| chain.roster_digest == roster)
            })
        });
        open.ok_or_else(|| refused(DEVICE_CLOSED))?.people = Some(people);
        Ok(())
    }

    /* What records of a folder open from the device are judged with, and the ledger that has their keys. */
    pub(crate) fn device_judge(
        &self,
        group_id: &str,
        workspace_id: &str,
    ) -> CoreResult<(Arc<AreaLedger>, Judge)> {
        let state = self.lock();
        let device = state.devices.get(group_id);
        let (Some(ledger), Some(people)) = (
            device.and_then(|device| device.ledger.as_ref()),
            device.and_then(|device| device.people.as_ref()),
        ) else {
            return Err(refused(DEVICE_CLOSED));
        };
        let held = ledger.lock();
        held.check_family(group_id, workspace_id)?;
        let cache = Some(Arc::clone(&people.cache));
        let judge =
            held.judge(group_id, workspace_id, people.reader.clone(), people.writers.clone(), None, cache);
        Ok((Arc::clone(ledger), judge))
    }

    /* The key a record of `workspace_id` was re-keyed under, if this ledger holds it; refused for another folder's. */
    pub(crate) fn record_key(
        &self,
        workspace_id: &str,
        record: &ServedRecord,
    ) -> CoreResult<Option<Zeroizing<Vec<u8>>>> {
        let (named, node_id) = record_node(&record.statement);
        if named != workspace_id {
            return Err(refused(NOT_THIS_FAMILYS));
        }
        let key = record.key_epoch.and_then(|epoch| self.lock().key_at_epoch(named, node_id, epoch));
        Ok(key.map(Zeroizing::new))
    }

    /* The family's device ledger, to read many rows of without this one held (area_batch.rs). */
    pub(crate) fn device_of(&self, group_id: &str) -> CoreResult<Arc<AreaLedger>> {
        let state = self.lock();
        let device = state.devices.get(group_id).and_then(|device| device.ledger.clone());
        device.ok_or_else(|| refused(DEVICE_CLOSED))
    }

    /* Whether `device` is still what the family is read from. */
    pub(crate) fn still_the_device(&self, group_id: &str, device: &Arc<AreaLedger>) -> CoreResult<()> {
        let now = self.device_of(group_id)?;
        if !Arc::ptr_eq(&now, device) {
            return Err(refused(DEVICE_CLOSED));
        }
        Ok(())
    }

    /* What this ledger holds now for each row, to open its envelopes ahead with (area_batch.rs). */
    pub(crate) fn keys_ahead(&self, workspace_id: &str, nodes: &[ServedNodeKey]) -> Vec<AheadKeys> {
        let state = self.lock();
        if state.held_back(workspace_id) {
            return nodes.iter().map(|_| AheadKeys::default()).collect();
        }
        let is_area = state.is_area(workspace_id);
        nodes
            .iter()
            .map(|node| {
                let area_root = is_area && node.parent_id == workspace_id;
                let under = |epoch: u64| {
                    state.parent_key_and_root(workspace_id, &node.parent_id, epoch).ok().map(|(key, _)| key)
                };
                AheadKeys {
                    held: state.held_listed(workspace_id, node, area_root).cloned(),
                    parent: under(node.parent_key_epoch),
                    previous_parent: node.prev_parent_key_epoch.and_then(under),
                    area_root,
                }
            })
            .collect()
    }

    /*
     * The rows opened in order under one hold of the ledger, with what was opened ahead; and what
     * `still_opens` asks afterwards.
     */
    pub(crate) fn open_listed_nodes(
        &self,
        workspace_id: &str,
        nodes: &[ServedNodeKey],
        ahead: &[Unwrapped],
    ) -> (LeftAs, Vec<CoreResult<Zeroizing<Vec<u8>>>>) {
        let mut state = self.lock();
        let opened = nodes
            .iter()
            .zip(ahead)
            .map(|(node, ahead)| state.open_listed_with(workspace_id, node, ahead).map(Zeroizing::new))
            .collect();
        let open = state.workspace_keys.contains_key(workspace_id);
        (LeftAs { generation: state.generation, open }, opened)
    }

    /* Whether a workspace is still as `open_listed_nodes` left it: the same session, its folder held or
     * not as it was, none of its keys held back. A refusal that an accepted list followed in the meantime is
     * not seen: the rows are then the accepted family's again, as for a row opened alone. */
    pub(crate) fn still_opens(&self, workspace_id: &str, left: LeftAs) -> bool {
        let state = self.lock();
        state.generation == left.generation
            && !state.held_back(workspace_id)
            && state.workspace_keys.contains_key(workspace_id) == left.open
    }

    /* The family's device ledger let go of, or one folder of it. */
    pub(crate) fn drop_device(&self, group_id: &str, workspace_id: Option<&str>) {
        let mut state = self.lock();
        match workspace_id {
            None => state.close_device(group_id),
            Some(workspace_id) => match state.devices.get(group_id).and_then(|at| at.ledger.as_ref()) {
                Some(device) => device.lock().drop_workspace(workspace_id),
                // One may be opening with the folder in it: it holds nothing then.
                None => state.close_device(group_id),
            },
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        // A panic inside a call leaves nothing half-written that a later call would trust.
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::drive::drive::{node_open, node_wrap, previous_root_key_wrap};
    use crate::drive::record_signature::{record_signature_pack, RecordSignature, SignatureForm, WriterKind};
    use crate::drive::record_verdicts::RECORD_UNSURE;
    use crate::groups::group_trust::{accept_rosters, GroupAnchor, RosterChain};
    use crate::groups::groups::tests::{
        area_key_at, group_seed_at, ml_dsa_keys, reader, Person, AREA, AREA_SEED, GROUP, OTHER_AREA_SEED,
        OTHER_GROUP,
    };
    use crate::groups::groups::{
        area_root_commitment, group_public_key, roster_digest, roster_sign, GroupKind, GroupRole,
        MemberStatus, Roster, RosterArea,
    };

    mod past;
    mod replaced;

    /* What these tests give an area's top level at an area version, and a folder's key. */
    pub(crate) fn root_key(version: u64) -> Vec<u8> {
        vec![150 + version as u8; 32]
    }
    pub(crate) fn key(n: u8) -> Vec<u8> {
        vec![200 + n; 32]
    }
    pub(crate) fn node(n: u32) -> String {
        format!("0e0e0e0e-0000-4000-8000-{n:012x}")
    }
    pub(crate) const ROOT: u32 = 1;

    enum Row {
        Key(u64),
        F1(u64),
        Retired(u64),
    }

    /* A family whose rosters carry `rows` (one list per roster), signed by its only holder and accepted. */
    fn chain(rows: Vec<Vec<Row>>) -> Arc<AcceptedRosters> {
        chain_of(GROUP, rows)
    }

    /* The same for the family `group_id`, whose rosters may list AREA too (another family's chain). */
    fn chain_of(group_id: &str, rows: Vec<Vec<Row>>) -> Arc<AcceptedRosters> {
        // One owner per test (a test runs on a thread of its own), so its chains share their
        // rosters where their rows agree: a later chain passes through an earlier one, as a
        // commit needs (overtaken_by).
        thread_local! {
            static OWNER: Person = Person::new(1);
        }
        let owner = OWNER.with(Person::clone);
        let entry = owner.entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active);
        let mut signed: Vec<crate::groups::groups::SignedGroupStatement> = vec![];
        for (index, rows) in rows.into_iter().enumerate() {
            let format = if rows.iter().any(|row| matches!(row, Row::F1(_))) { 1 } else { 2 };
            let areas = rows
                .into_iter()
                .map(|row| match row {
                    Row::Key(v) => RosterArea {
                        workspace_id: AREA.into(),
                        workspace_key_version: v,
                        commitment: area_key_commitment(&area_key_at(AREA, v)).unwrap(),
                        root_commitment: Some(area_root_commitment(&root_key(v)).unwrap()),
                        retired: false,
                    },
                    Row::F1(v) => RosterArea {
                        workspace_id: AREA.into(),
                        workspace_key_version: v,
                        commitment: area_key_commitment(&area_key_at(AREA, v)).unwrap(),
                        root_commitment: None,
                        retired: false,
                    },
                    Row::Retired(v) => RosterArea {
                        workspace_id: AREA.into(),
                        workspace_key_version: v,
                        commitment: String::new(),
                        root_commitment: None,
                        retired: true,
                    },
                })
                .collect();
            let roster = Roster {
                group_id: group_id.into(),
                kind: GroupKind::Family,
                roster_version: index as u64 + 1,
                previous_roster_digest: signed
                    .last()
                    .map(|s| roster_digest(s.statement.clone()))
                    .unwrap_or_default(),
                group_key_version: 1,
                signer_user_id: owner.user_id.clone(),
                members: vec![entry.clone()],
                areas,
                format,
                policies: vec![],
            };
            signed.push(roster_sign(roster, group_seed_at(1), owner.keys.clone()).unwrap());
        }
        match accept_rosters(
            group_id.into(),
            group_public_key(group_seed_at(1)).unwrap(),
            Some(GroupAnchor::Created),
            vec![],
            signed,
            vec![],
            ml_dsa_keys(&[&owner]),
            reader(),
            None,
        )
        .unwrap()
        {
            RosterChain::Accepted { chain } => chain,
            RosterChain::Fork { .. } => panic!("forked"),
        }
    }

    fn wrap(
        node_id: &str,
        parent_id: &str,
        parent_key_epoch: u64,
        key_epoch: u64,
        under: &[u8],
        key: &[u8],
    ) -> Vec<u8> {
        node_wrap(ctx(AREA, node_id, parent_id, parent_key_epoch, key_epoch), under.to_vec(), key.to_vec())
            .unwrap()
    }

    pub(crate) fn served(
        node_id: &str,
        parent_id: &str,
        parent_key_epoch: u64,
        key_epoch: u64,
        under: &[u8],
        key: &[u8],
    ) -> ServedNodeKey {
        ServedNodeKey {
            node_id: node_id.into(),
            parent_id: parent_id.into(),
            parent_key_epoch,
            key_epoch,
            key_envelope: wrap(node_id, parent_id, parent_key_epoch, key_epoch, under, key),
            prev_key_envelope: None,
            prev_key_epoch: None,
            prev_parent_key_epoch: None,
        }
    }

    /* The top level at area version `v`, with option A's previous key (root `v - 1`) under the new area key. */
    pub(crate) fn root_row(v: u64) -> ServedNodeKey {
        let mut row = served(&node(ROOT), AREA, v, v, &area_key_at(AREA, v), &root_key(v));
        if v > 1 {
            row.prev_key_envelope = Some(
                previous_root_key_wrap(
                    ctx(AREA, &node(ROOT), AREA, v, v - 1),
                    area_key_at(AREA, v),
                    root_key(v - 1),
                )
                .unwrap(),
            );
            row.prev_key_epoch = Some(v - 1);
            row.prev_parent_key_epoch = Some(v);
        }
        row
    }

    fn open(ledger: &AreaLedger, v: u64, served_version: u64) -> AreaOpened {
        ledger
            .open_area(GROUP.into(), AREA.into(), AREA_SEED.into(), v, area_key_at(AREA, v), served_version)
            .unwrap()
    }

    fn message<T: std::fmt::Debug>(result: CoreResult<T>) -> String {
        result.unwrap_err().to_string()
    }

    /* A ledger with the area at `v`, nothing in it listed yet. */
    pub(crate) fn unlisted_at(v: u64) -> Arc<AreaLedger> {
        let ledger = AreaLedger::new();
        ledger.commit(chain((1..=v).map(|at| vec![Row::Key(at)]).collect())).unwrap();
        open(&ledger, v, v);
        ledger
    }

    /* A ledger with the area at `v` (of a chain listing versions 1..=v), its top level opened. */
    pub(crate) fn writable_at(v: u64) -> Arc<AreaLedger> {
        let ledger = unlisted_at(v);
        ledger.open_listed_node(AREA.into(), root_row(v)).unwrap();
        ledger
    }

    /* The family's next member list, with the area under its next key, taken by a ledger at version 1. */
    pub(crate) fn next_list(ledger: &AreaLedger) {
        ledger.commit(chain(vec![vec![Row::Key(1)], vec![Row::Key(2)]])).unwrap();
        open(ledger, 2, 2);
    }

    #[test]
    fn a_key_made_for_an_id_another_device_may_have_used_takes_no_place_until_its_row_is_opened() {
        let ledger = writable_at(1);
        let held = || ledger.node_key(AREA.into(), node(2));
        let own = ledger.new_node_key(AREA.into(), node(2), node(ROOT), 1, 3).unwrap();
        let made = ledger.unheld_node_key(AREA.into(), node(2), node(ROOT), 1, 4).unwrap();
        assert_ne!(made.key, own.key);
        assert_eq!(held().map(|held| (held.key, held.epoch)), Some((own.key, 3)));
        // The server published it: from its row it is held, and may be written under.
        let row = served(&node(2), &node(ROOT), 1, 4, &root_key(1), &made.key);
        let row = ServedNodeKey { key_envelope: made.key_envelope, ..row };
        assert_eq!(ledger.open_listed_node(AREA.into(), row).unwrap(), made.key);
        assert_eq!(ledger.writable_node_key(AREA.into(), node(2)).unwrap().unwrap().key, made.key);
        // A folder whose top was not seen here gets none, as with any new item.
        assert!(unlisted_at(1).unheld_node_key(AREA.into(), node(2), node(ROOT), 1, 4).is_err());
    }

    #[test]
    fn a_family_folder_takes_writes_only_once_its_committed_top_level_is_seen() {
        let ledger = AreaLedger::new();
        ledger.commit(chain(vec![vec![Row::Key(1)]])).unwrap();
        let opened = open(&ledger, 1, 1);
        assert_eq!((opened.writable, opened.reason), (false, Some(AreaBlock::RootUnknown)));
        assert_eq!(message(ledger.require_writable(AREA.into())), KEYS_CHANGED);
        ledger.open_listed_node(AREA.into(), root_row(1)).unwrap();
        assert_eq!(ledger.write_version(AREA.into()), Ok(Some(1)));
        let folder = ledger.new_node_key(AREA.into(), node(2), node(ROOT), 1, 1).unwrap();
        // The folder's envelope opens under the top level's key, and its key is held as writable.
        assert_eq!(
            node_open(ctx(AREA, &node(2), &node(ROOT), 1, 1), root_key(1), folder.key_envelope).unwrap(),
            folder.key
        );
        assert_eq!(ledger.writable_node_key(AREA.into(), node(2)).unwrap().unwrap().key, folder.key);
        // Nothing in Drive wraps a key straight under the area key, nor walks the top level.
        assert_eq!(message(ledger.new_node_key(AREA.into(), node(3), AREA.into(), 1, 1)), AREA_ROOT);
        assert_eq!(message(ledger.unheld_node_key(AREA.into(), node(3), AREA.into(), 1, 1)), AREA_ROOT);
        let rotating = RotatingNodeKey {
            node_id: node(ROOT),
            parent_id: AREA.into(),
            parent_key_epoch: 1,
            key_epoch: 1,
            wrapped_parent_key_epoch: 1,
            key_envelope: root_row(1).key_envelope,
        };
        assert_eq!(message(ledger.rotate_key(AREA.into(), rotating, 2)), AREA_ROOT);
    }

    #[test]
    fn a_top_level_under_the_right_area_key_but_not_the_committed_key_is_dropped() {
        let ledger = AreaLedger::new();
        ledger.commit(chain(vec![vec![Row::Key(1)]])).unwrap();
        open(&ledger, 1, 1);
        let planted = served(&node(ROOT), AREA, 1, 1, &area_key_at(AREA, 1), &key(5));
        assert_eq!(message(ledger.open_listed_node(AREA.into(), planted)), NOT_COMMITTED_ROOT);
        assert!(ledger.key_at_epoch(AREA.into(), node(ROOT), 1).is_none());
        assert_eq!(message(ledger.require_writable(AREA.into())), KEYS_CHANGED);
        // A format 1 version committed to no top level: the envelope opening is the rule there.
        let old = AreaLedger::new();
        old.commit(chain(vec![vec![Row::F1(1)]])).unwrap();
        open(&old, 1, 1);
        old.open_listed_node(AREA.into(), served(&node(ROOT), AREA, 1, 1, &area_key_at(AREA, 1), &key(5)))
            .unwrap();
        assert_eq!(old.write_version(AREA.into()), Ok(Some(1)));
    }

    #[test]
    fn a_folder_reached_through_the_previous_top_level_key_reads_and_never_writes() {
        let ledger = writable_at(2);
        // Option A: the old top-level key opens a folder the walk has not reached.
        assert_eq!(ledger.key_at_epoch(AREA.into(), node(ROOT), 1).unwrap(), root_key(1));
        let folder = served(&node(2), &node(ROOT), 1, 1, &root_key(1), &key(1));
        assert_eq!(ledger.open_listed_node(AREA.into(), folder).unwrap(), key(1));
        assert_eq!(message(ledger.writable_node_key(AREA.into(), node(2))), KEY_CHANGE_PENDING);
        assert_eq!(message(ledger.new_node_key(AREA.into(), node(3), node(2), 1, 1)), KEY_CHANGE_PENDING);
        assert_eq!(message(ledger.rewrap_node(AREA.into(), node(2), node(ROOT), 2, 1)), KEY_CHANGE_PENDING);
        // Under the top level's current key, writes go on.
        assert!(ledger.new_node_key(AREA.into(), node(4), node(ROOT), 2, 2).is_ok());
    }

    #[test]
    fn a_walk_re_keys_under_the_committed_top_level_and_its_key_writes_once_the_server_takes_it() {
        let ledger = writable_at(2);
        let folder = served(&node(2), &node(ROOT), 1, 1, &root_key(1), &key(1));
        ledger.open_listed_node(AREA.into(), folder.clone()).unwrap();
        let rotating = RotatingNodeKey {
            node_id: node(2),
            parent_id: node(ROOT),
            parent_key_epoch: 2,
            key_epoch: 1,
            wrapped_parent_key_epoch: 1,
            key_envelope: folder.key_envelope,
        };
        let rotated = ledger.rotate_key(AREA.into(), rotating.clone(), 2).unwrap();
        let fresh = rotated.fresh_key.clone().unwrap();
        assert_eq!(rotated.old_key.unwrap(), key(1));
        assert_eq!(
            node_open(ctx(AREA, &node(2), &node(ROOT), 2, 2), root_key(2), rotated.key_envelope).unwrap(),
            fresh
        );
        // Children of the walk wrap under the pending key; the node itself is not writable yet.
        assert!(ledger.new_node_key(AREA.into(), node(3), node(2), 2, 2).is_ok());
        assert_eq!(message(ledger.writable_node_key(AREA.into(), node(2))), KEY_CHANGE_PENDING);
        assert_eq!(ledger.rotate_commit(AREA.into(), vec![node(2)]), 1);
        assert_eq!(ledger.writable_node_key(AREA.into(), node(2)).unwrap().unwrap().key, fresh);
        assert_eq!(ledger.key_at_epoch(AREA.into(), node(2), 1).unwrap(), key(1));
        // A refused batch leaves the old key as it was.
        let again = writable_at(2);
        again
            .open_listed_node(AREA.into(), served(&node(2), &node(ROOT), 1, 1, &root_key(1), &key(1)))
            .unwrap();
        again.rotate_key(AREA.into(), rotating, 2).unwrap();
        assert_eq!(again.rotate_drop(AREA.into(), vec![node(2)]), 1);
        assert!(again.key_at_epoch(AREA.into(), node(2), 2).is_none());
        assert_eq!(message(again.writable_node_key(AREA.into(), node(2))), KEY_CHANGE_PENDING);
    }

    #[test]
    fn a_walk_s_key_made_before_the_next_roster_landed_takes_no_write() {
        let ledger = writable_at(1);
        let folder = served(&node(2), &node(ROOT), 1, 1, &root_key(1), &key(1));
        ledger.open_listed_node(AREA.into(), folder.clone()).unwrap();
        let rotating = RotatingNodeKey {
            node_id: node(2),
            parent_id: node(ROOT),
            parent_key_epoch: 1,
            key_epoch: 1,
            wrapped_parent_key_epoch: 1,
            key_envelope: folder.key_envelope,
        };
        ledger.rotate_key(AREA.into(), rotating, 2).unwrap();
        ledger.commit(chain(vec![vec![Row::Key(1)], vec![Row::Key(2)]])).unwrap();
        assert_eq!(open(&ledger, 2, 2).reason, Some(AreaBlock::RootBehind));
        ledger.open_listed_node(AREA.into(), root_row(2)).unwrap();
        assert_eq!(message(ledger.new_node_key(AREA.into(), node(3), node(2), 2, 2)), KEY_CHANGE_PENDING);
        ledger.rotate_commit(AREA.into(), vec![node(2)]);
        assert_eq!(message(ledger.writable_node_key(AREA.into(), node(2))), KEY_CHANGE_PENDING);
    }

    #[test]
    fn a_node_planted_at_the_target_under_a_folder_s_old_key_is_not_carried() {
        let ledger = writable_at(2);
        let folder = served(&node(2), &node(ROOT), 1, 1, &root_key(1), &key(1));
        ledger.open_listed_node(AREA.into(), folder.clone()).unwrap();
        let planted = RotatingNodeKey {
            node_id: node(3),
            parent_id: node(2),
            parent_key_epoch: 3,
            key_epoch: 3,
            wrapped_parent_key_epoch: 1,
            key_envelope: wrap(&node(3), &node(2), 1, 3, &key(1), &key(7)),
        };
        assert_eq!(message(ledger.rotate_key(AREA.into(), planted, 3)), NOT_CARRIED);
        assert!(ledger.key_at_epoch(AREA.into(), node(3), 3).is_none());
        // Once the folder is re-keyed in the walk, a node at the target under it is carried.
        let rotated = ledger
            .rotate_key(
                AREA.into(),
                RotatingNodeKey {
                    node_id: node(2),
                    parent_id: node(ROOT),
                    parent_key_epoch: 2,
                    key_epoch: 1,
                    wrapped_parent_key_epoch: 1,
                    key_envelope: folder.key_envelope,
                },
                3,
            )
            .unwrap();
        let fresh = rotated.fresh_key.unwrap().to_vec();
        let honest = RotatingNodeKey {
            node_id: node(3),
            parent_id: node(2),
            parent_key_epoch: 3,
            key_epoch: 3,
            wrapped_parent_key_epoch: 3,
            key_envelope: wrap(&node(3), &node(2), 3, 3, &fresh, &key(7)),
        };
        let carried = ledger.rotate_key(AREA.into(), honest, 3).unwrap();
        assert!(carried.rewrap);
        assert_eq!(
            node_open(ctx(AREA, &node(3), &node(2), 3, 3), fresh, carried.key_envelope).unwrap(),
            key(7)
        );
    }

    #[test]
    fn a_grant_below_the_latest_a_server_out_of_step_or_a_key_the_chain_did_not_list_blocks_the_folder() {
        let ledger = AreaLedger::new();
        assert_eq!(
            message(ledger.open_area(
                GROUP.into(),
                AREA.into(),
                AREA_SEED.into(),
                1,
                area_key_at(AREA, 1),
                1
            )),
            NO_CHAIN
        );
        ledger.commit(chain(vec![vec![Row::Key(1)], vec![Row::Key(2)]])).unwrap();
        assert_eq!(open(&ledger, 1, 2).reason, Some(AreaBlock::NoGrantAtLatest));
        assert_eq!(open(&ledger, 2, 1).reason, Some(AreaBlock::ServerBehind));
        assert_eq!(open(&ledger, 2, 3).reason, Some(AreaBlock::ServerAhead));
        ledger.open_listed_node(AREA.into(), root_row(2)).unwrap();
        assert_eq!(message(ledger.require_writable(AREA.into())), KEYS_CHANGED);
        assert!(open(&ledger, 2, 2).writable);
        let wrong = ledger.open_area(GROUP.into(), AREA.into(), AREA_SEED.into(), 2, key(3), 2);
        assert_eq!(message(wrong), NOT_CHECKED_KEYS);
        let unlisted =
            ledger.open_area(GROUP.into(), AREA.into(), AREA_SEED.into(), 3, area_key_at(AREA, 3), 3);
        assert_eq!(message(unlisted), NOT_CHECKED_KEYS);
        let other =
            ledger.open_area(GROUP.into(), AREA.into(), OTHER_AREA_SEED.into(), 2, area_key_at(AREA, 2), 2);
        assert_eq!(message(other), NOT_THE_FAMILYS);
        assert!(ledger.require_writable(AREA.into()).is_ok());
    }

    #[test]
    fn a_deleted_folder_is_read_and_never_written_and_forgetting_the_family_wipes_its_keys() {
        let ledger = writable_at(1);
        let folder = ledger.new_node_key(AREA.into(), node(2), node(ROOT), 1, 1).unwrap();
        ledger.commit(chain(vec![vec![Row::Key(1)], vec![Row::Retired(2)]])).unwrap();
        assert_eq!(message(ledger.write_version(AREA.into())), NOT_CHECKED_KEYS);
        assert_eq!(message(ledger.new_node_key(AREA.into(), node(3), node(2), 1, 1)), NOT_CHECKED_KEYS);
        assert_eq!(ledger.key_at_epoch(AREA.into(), node(2), 1).unwrap(), folder.key);
        // A refusal for the group stops writes until a chain is committed again.
        let refused = writable_at(1);
        let held = refused.held_chain(GROUP).unwrap();
        refused.uncommit(GROUP.into(), false);
        assert_eq!(message(refused.require_writable(AREA.into())), NOT_CHECKED_KEYS);
        // The same chain again (another one at its version would be below or beside the floor).
        refused.commit(held).unwrap();
        assert!(refused.require_writable(AREA.into()).is_ok());
        crate::groups::area_ledger::forget_fully(&refused, GROUP);
        assert!(!refused.is_area(AREA.into()));
        assert!(refused.key_at_epoch(AREA.into(), node(ROOT), 1).is_none());
        ledger.clear();
        assert!(ledger.node_key(AREA.into(), node(2)).is_none());
    }

    #[test]
    fn the_top_level_s_previous_key_this_device_opened_outranks_a_served_previous_envelope() {
        let ledger = writable_at(1);
        ledger.commit(chain(vec![vec![Row::Key(1)], vec![Row::Key(2)]])).unwrap();
        open(&ledger, 2, 2);
        let mut row = root_row(2);
        row.prev_key_envelope = Some(
            previous_root_key_wrap(ctx(AREA, &node(ROOT), AREA, 2, 1), area_key_at(AREA, 2), key(4)).unwrap(),
        );
        ledger.open_listed_node(AREA.into(), row).unwrap();
        assert_eq!(ledger.key_at_epoch(AREA.into(), node(ROOT), 1).unwrap(), root_key(1));
    }

    #[test]
    fn a_key_reached_through_a_folder_s_previous_key_is_rooted_nowhere_even_at_the_area_s_version_number() {
        let ledger = writable_at(2);
        // A Drive rotation below the top level moved the folder from epoch 2 to 3: its previous key is
        // at epoch 2, the same number as the area's write version.
        let mut folder = served(&node(2), &node(ROOT), 2, 3, &root_key(2), &key(2));
        folder.prev_key_envelope = Some(wrap(&node(2), &node(ROOT), 2, 2, &root_key(2), &key(1)));
        folder.prev_key_epoch = Some(2);
        folder.prev_parent_key_epoch = Some(2);
        ledger.open_listed_node(AREA.into(), folder).unwrap();
        assert!(ledger.writable_node_key(AREA.into(), node(2)).unwrap().is_some());
        ledger.open_listed_node(AREA.into(), served(&node(3), &node(2), 2, 2, &key(1), &key(3))).unwrap();
        assert_eq!(message(ledger.writable_node_key(AREA.into(), node(3))), KEY_CHANGE_PENDING);
        assert_eq!(message(ledger.new_node_key(AREA.into(), node(4), node(3), 2, 2)), KEY_CHANGE_PENDING);
    }

    #[test]
    fn a_top_level_is_never_a_walk_s_even_one_this_device_cannot_open() {
        let ledger = writable_at(2);
        // Served under the area key at version 1, which this device does not hold.
        let rotating = RotatingNodeKey {
            node_id: node(ROOT),
            parent_id: AREA.into(),
            parent_key_epoch: 2,
            key_epoch: 1,
            wrapped_parent_key_epoch: 1,
            key_envelope: wrap(&node(ROOT), AREA, 1, 1, &area_key_at(AREA, 1), &root_key(1)),
        };
        assert_eq!(message(ledger.rotate_key(AREA.into(), rotating, 3)), AREA_ROOT);
    }

    #[test]
    fn no_write_without_the_area_key_at_the_write_version_even_with_its_top_level_seen() {
        // Not reachable through the API today (keys leave only with the area's whole state); held
        // as the worker holds it, so a later path that drops keys alone still writes nothing.
        let ledger = writable_at(1);
        ledger.lock().workspace_keys.get_mut(AREA).unwrap().keys.clear();
        assert_eq!(message(ledger.require_writable(AREA.into())), KEYS_CHANGED);
    }

    fn tags_ctx(version: u64) -> DocumentContext {
        DocumentContext { workspace_id: AREA.into(), kind: "tags".into(), version }
    }
    const TAGS: &str = r#"{"version":2,"tags":[{"id":"t","name":"Beach","colour":"blue"}],"items":{}}"#;

    #[test]
    fn a_family_folder_s_tag_list_is_sealed_under_its_area_key_and_only_while_it_may_be_written() {
        let ledger = writable_at(1);
        let SealedDocument { envelope: sealed, key_version } =
            ledger.seal_document(AREA.into(), "tags".into(), 3, TAGS.into()).unwrap();
        // Under the area key at the write version, which it names, bound to the workspace, kind and version.
        assert_eq!(key_version, 1);
        assert_eq!(document_open(tags_ctx(3), area_key_at(AREA, 1), sealed.clone()).unwrap(), TAGS);
        assert!(document_open(tags_ctx(4), area_key_at(AREA, 1), sealed.clone()).is_err());
        assert_eq!(ledger.open_document(AREA.into(), "tags".into(), 3, sealed).unwrap(), TAGS);
        // Not writable here (its top level not seen yet): nothing is sealed.
        let unseen = AreaLedger::new();
        unseen.commit(chain(vec![vec![Row::Key(1)]])).unwrap();
        open(&unseen, 1, 1);
        assert_eq!(message(unseen.seal_document(AREA.into(), "tags".into(), 1, TAGS.into())), KEYS_CHANGED);
        // A key change opened here whose new top level is not listed yet: a wait, so the client syncs and retries.
        let behind = writable_at(1);
        behind.commit(chain(vec![vec![Row::Key(1)], vec![Row::Key(2)]])).unwrap();
        open(&behind, 2, 2);
        assert_eq!(
            message(behind.seal_document(AREA.into(), "tags".into(), 1, TAGS.into())),
            KEY_CHANGE_PENDING
        );
        // Read-only here (no grant at the latest key): nothing is sealed under the older key it holds.
        let read_only = AreaLedger::new();
        read_only.commit(chain(vec![vec![Row::Key(1)], vec![Row::Key(2)]])).unwrap();
        assert_eq!(open(&read_only, 1, 2).reason, Some(AreaBlock::NoGrantAtLatest));
        assert!(read_only.seal_document(AREA.into(), "tags".into(), 1, TAGS.into()).is_err());
    }

    #[test]
    fn a_tag_list_reads_under_the_folder_s_current_key_after_a_key_change_and_never_under_the_replaced_one() {
        let ledger = writable_at(1);
        let before = ledger.seal_document(AREA.into(), "tags".into(), 1, TAGS.into()).unwrap().envelope;
        assert_eq!(ledger.open_document(AREA.into(), "tags".into(), 1, before.clone()).unwrap(), TAGS);
        // The key change: version 2 committed, opened and its top level listed.
        ledger.commit(chain(vec![vec![Row::Key(1)], vec![Row::Key(2)]])).unwrap();
        open(&ledger, 2, 2);
        ledger.open_listed_node(AREA.into(), root_row(2)).unwrap();
        // The list the change re-sealed under the new key (at the next version) opens.
        let resealed = document_seal(tags_ctx(2), area_key_at(AREA, 2), TAGS.into()).unwrap();
        assert_eq!(ledger.open_document(AREA.into(), "tags".into(), 2, resealed).unwrap(), TAGS);
        // One still under the replaced key (a device that had not caught up wrote it) is refused, not read.
        let stale = document_seal(tags_ctx(2), area_key_at(AREA, 1), TAGS.into()).unwrap();
        assert_eq!(message(ledger.open_document(AREA.into(), "tags".into(), 2, stale)), DOCUMENT_NOT_CURRENT);
        // And what this device seals now goes under the new key.
        let now = ledger.seal_document(AREA.into(), "tags".into(), 3, TAGS.into()).unwrap();
        assert_eq!(now.key_version, 2);
        assert_eq!(document_open(tags_ctx(3), area_key_at(AREA, 2), now.envelope).unwrap(), TAGS);
    }

    #[test]
    fn a_tag_list_under_a_personal_key_never_opens_as_a_family_s_and_the_own_workspace_is_never_sealed_here()
    {
        let personal = "f0f0f0f0-0000-4000-8000-00000000000f";
        let ledger = writable_at(1);
        ledger.open_personal_workspace(personal.into(), 1, key(9)).unwrap();
        let planted = document_seal(tags_ctx(1), key(9), TAGS.into()).unwrap();
        assert_eq!(
            message(ledger.open_document(AREA.into(), "tags".into(), 1, planted)),
            DOCUMENT_NOT_CURRENT
        );
        assert_eq!(
            message(ledger.seal_document(personal.into(), "tags".into(), 1, TAGS.into())),
            NOT_AREA_DOCUMENT
        );
        let own = document_seal(
            DocumentContext { workspace_id: personal.into(), kind: "tags".into(), version: 1 },
            key(9),
            TAGS.into(),
        )
        .unwrap();
        assert_eq!(message(ledger.open_document(personal.into(), "tags".into(), 1, own)), NOT_AREA_DOCUMENT);
    }

    /* Version 2 writable with both area keys held (version 1 first, as a reader catching up opens them). */
    fn writable_with_both() -> Arc<AreaLedger> {
        let ledger = AreaLedger::new();
        ledger.commit(chain(vec![vec![Row::Key(1)], vec![Row::Key(2)]])).unwrap();
        assert_eq!(open(&ledger, 1, 2).reason, Some(AreaBlock::NoGrantAtLatest));
        open(&ledger, 2, 2);
        ledger.open_listed_node(AREA.into(), root_row(2)).unwrap();
        assert_eq!(ledger.write_version(AREA.into()), Ok(Some(2)));
        ledger
    }

    #[test]
    fn another_family_s_chain_listing_an_area_never_moves_its_write_version() {
        // The reviewers' attack: a removed member who manages another family the person is in
        // lists this family's folder at its old version; the server serves the old top level.
        let ledger = writable_with_both();
        ledger.commit(chain_of(OTHER_GROUP, vec![vec![Row::Key(1)]])).unwrap();
        // Opened under this family, its id derived under it: the folder stays this family's.
        assert_eq!(ledger.write_version(AREA.into()), Ok(Some(2)));
        let old_root = served(&node(ROOT), AREA, 1, 1, &area_key_at(AREA, 1), &root_key(1));
        ledger.open_listed_node(AREA.into(), old_root).unwrap();
        assert_eq!(ledger.write_version(AREA.into()), Ok(Some(2)));
        assert_eq!(message(ledger.new_node_key(AREA.into(), node(2), node(ROOT), 1, 1)), KEY_CHANGE_PENDING);
        ledger.uncommit(OTHER_GROUP.into(), false);
        assert_eq!(ledger.write_version(AREA.into()), Ok(Some(2)));
        ledger.open_listed_node(AREA.into(), root_row(2)).unwrap();
        assert!(ledger.new_node_key(AREA.into(), node(2), node(ROOT), 2, 2).is_ok());
    }

    #[test]
    fn another_family_uncommitted_or_forgotten_leaves_this_family_s_folder_alone() {
        let ledger = writable_at(1);
        let folder = ledger.new_node_key(AREA.into(), node(2), node(ROOT), 1, 1).unwrap();
        // Its chain refused, or forgotten, without ever being committed here: nothing changes.
        ledger.uncommit(OTHER_GROUP.into(), false);
        crate::groups::area_ledger::forget_fully(&ledger, OTHER_GROUP);
        assert!(ledger.require_writable(AREA.into()).is_ok());
        // Committed listing the area, then forgotten: the folder's keys stay, and it is written again.
        ledger.commit(chain_of(OTHER_GROUP, vec![vec![Row::Key(1)]])).unwrap();
        crate::groups::area_ledger::forget_fully(&ledger, OTHER_GROUP);
        assert_eq!(ledger.key_at_epoch(AREA.into(), node(2), 1).unwrap(), folder.key);
        assert_eq!(ledger.key_at_epoch(AREA.into(), node(ROOT), 1).unwrap(), root_key(1));
        assert!(ledger.new_node_key(AREA.into(), node(3), node(2), 1, 1).is_ok());
    }

    #[test]
    fn an_older_chain_for_the_family_is_refused_and_changes_nothing() {
        let ledger = AreaLedger::new();
        let held = chain(vec![vec![Row::Key(1)], vec![Row::Key(2)]]);
        ledger.commit(Arc::clone(&held)).unwrap();
        open(&ledger, 2, 2);
        ledger.open_listed_node(AREA.into(), root_row(2)).unwrap();
        assert_eq!(message(ledger.commit(chain(vec![vec![Row::Key(1)]]))), OLDER_CHAIN);
        assert_eq!(ledger.write_version(AREA.into()), Ok(Some(2)));
        // The same chain again is taken (a re-sync).
        assert!(ledger.commit(held).is_ok());
    }

    #[test]
    fn an_old_top_level_served_again_or_another_top_level_node_never_lowers_what_was_seen() {
        let ledger = writable_with_both();
        let old_root = served(&node(ROOT), AREA, 1, 1, &area_key_at(AREA, 1), &root_key(1));
        ledger.open_listed_node(AREA.into(), old_root).unwrap();
        assert_eq!(ledger.write_version(AREA.into()), Ok(Some(2)));
        let planted = served(&node(9), AREA, 2, 2, &area_key_at(AREA, 2), &key(5));
        assert_eq!(message(ledger.open_listed_node(AREA.into(), planted)), NOT_COMMITTED_ROOT);
        assert!(ledger.key_at_epoch(AREA.into(), node(9), 2).is_none());
        assert_eq!(ledger.write_version(AREA.into()), Ok(Some(2)));
        // The real top level served under the right area version with another key still is a rollback.
        let rolled = served(&node(ROOT), AREA, 2, 2, &area_key_at(AREA, 2), &key(6));
        assert_eq!(message(ledger.open_listed_node(AREA.into(), rolled)), NOT_COMMITTED_ROOT);
        assert_eq!(message(ledger.write_version(AREA.into())), KEYS_CHANGED);
    }

    #[test]
    fn a_walk_needs_a_writable_folder_and_an_abandoned_one_drops_every_pending_key() {
        let unseen = AreaLedger::new();
        unseen.commit(chain(vec![vec![Row::Key(1)]])).unwrap();
        open(&unseen, 1, 1);
        let any = RotatingNodeKey {
            node_id: node(2),
            parent_id: node(ROOT),
            parent_key_epoch: 1,
            key_epoch: 1,
            wrapped_parent_key_epoch: 1,
            key_envelope: wrap(&node(2), &node(ROOT), 1, 1, &root_key(1), &key(1)),
        };
        assert_eq!(message(unseen.rotate_key(AREA.into(), any, 2)), KEYS_CHANGED);
        let ledger = writable_at(2);
        for (n, k) in [(2, 1), (3, 2)] {
            let folder = served(&node(n), &node(ROOT), 1, 1, &root_key(1), &key(k));
            ledger.open_listed_node(AREA.into(), folder.clone()).unwrap();
            let rotating = RotatingNodeKey {
                node_id: node(n),
                parent_id: node(ROOT),
                parent_key_epoch: 2,
                key_epoch: 1,
                wrapped_parent_key_epoch: 1,
                key_envelope: folder.key_envelope,
            };
            ledger.rotate_key(AREA.into(), rotating, 2).unwrap();
        }
        assert_eq!(ledger.rotate_drop_all(AREA.into()), 2);
        assert_eq!(ledger.rotate_drop_all(AREA.into()), 0);
        assert!(ledger.key_at_epoch(AREA.into(), node(2), 2).is_none());
        assert_eq!(message(ledger.new_node_key(AREA.into(), node(4), node(2), 2, 2)), KEY_CHANGE_PENDING);
    }

    #[test]
    fn a_walk_s_fresh_key_never_goes_under_a_parent_reached_through_a_previous_key() {
        let ledger = writable_at(2);
        ledger
            .open_listed_node(AREA.into(), served(&node(2), &node(ROOT), 1, 1, &root_key(1), &key(1)))
            .unwrap();
        let child = served(&node(3), &node(2), 1, 1, &key(1), &key(7));
        ledger.open_listed_node(AREA.into(), child.clone()).unwrap();
        let rotating = RotatingNodeKey {
            node_id: node(3),
            parent_id: node(2),
            parent_key_epoch: 1,
            key_epoch: 1,
            wrapped_parent_key_epoch: 1,
            key_envelope: child.key_envelope,
        };
        assert_eq!(message(ledger.rotate_key(AREA.into(), rotating, 2)), KEY_CHANGE_PENDING);
        assert!(ledger.key_at_epoch(AREA.into(), node(3), 2).is_none());
    }

    #[test]
    fn forgetting_the_family_mid_walk_drops_the_walk_s_pending_keys() {
        let ledger = writable_at(2);
        let folder = served(&node(2), &node(ROOT), 1, 1, &root_key(1), &key(1));
        ledger.open_listed_node(AREA.into(), folder.clone()).unwrap();
        let rotating = RotatingNodeKey {
            node_id: node(2),
            parent_id: node(ROOT),
            parent_key_epoch: 2,
            key_epoch: 1,
            wrapped_parent_key_epoch: 1,
            key_envelope: folder.key_envelope.clone(),
        };
        ledger.rotate_key(AREA.into(), rotating, 2).unwrap();
        crate::groups::area_ledger::forget_fully(&ledger, GROUP);
        // Back in the family: the walk's fresh key is gone, nothing goes under it, nothing commits it.
        ledger.commit(chain(vec![vec![Row::Key(1)], vec![Row::Key(2)]])).unwrap();
        open(&ledger, 2, 2);
        ledger.open_listed_node(AREA.into(), root_row(2)).unwrap();
        ledger.open_listed_node(AREA.into(), folder).unwrap();
        assert_eq!(message(ledger.new_node_key(AREA.into(), node(3), node(2), 2, 2)), KEY_CHANGE_PENDING);
        assert_eq!(ledger.rotate_commit(AREA.into(), vec![node(2)]), 0);
    }

    #[test]
    fn another_chain_at_the_version_held_is_never_committed() {
        let ledger = writable_at(2);
        // Roster 2 with no rows: the same version, another digest.
        let split = chain(vec![vec![Row::Key(1)], vec![]]);
        assert_eq!(message(ledger.commit(split)), SPLIT_CHAIN);
        assert_eq!(ledger.write_version(AREA.into()), Ok(Some(2)));
    }

    #[test]
    fn a_family_naming_the_account_s_own_workspace_or_another_family_s_folder_locks_nothing() {
        let personal = "f0f0f0f0-0000-4000-8000-00000000000f";
        let ledger = writable_at(1);
        // The hostile family lists this family's folder and the account's own workspace.
        let hostile = chain_of(OTHER_GROUP, vec![vec![Row::Key(1)]]);
        ledger.commit(hostile).unwrap();
        ledger.open_personal_workspace(personal.into(), 1, key(9)).unwrap();
        // A family folder this session opened is never taken as the account's own.
        assert_eq!(message(ledger.open_personal_workspace(AREA.into(), 1, key(9))), FAMILY_FOLDER);
        assert!(!ledger.is_area(personal.into()));
        assert_eq!(ledger.write_version(personal.into()), Ok(None));
        assert!(ledger.new_node_key(personal.into(), node(5), personal.into(), 1, 1).is_ok());
        // The family's folder stays the family's: written, and the listing only a warning.
        assert_eq!(ledger.write_version(AREA.into()), Ok(Some(1)));
        assert!(ledger.new_node_key(AREA.into(), node(2), node(ROOT), 1, 1).is_ok());
        assert_eq!(
            ledger.foreign_listings(),
            vec![ForeignListing {
                group_id: OTHER_GROUP.into(),
                workspace_id: AREA.into(),
                opened_by: Some(GROUP.into())
            }]
        );
        // And the account's own workspace is never opened as a family folder.
        let refused =
            ledger.open_area(GROUP.into(), personal.into(), AREA_SEED.into(), 1, area_key_at(AREA, 1), 1);
        assert_eq!(message(refused), NOT_THE_FAMILYS);
    }

    #[test]
    fn an_old_version_top_node_never_takes_the_root_from_the_real_one() {
        let ledger = AreaLedger::new();
        ledger.commit(chain(vec![vec![Row::Key(1)], vec![Row::Key(2)]])).unwrap();
        open(&ledger, 1, 2);
        open(&ledger, 2, 2);
        // A removed member holding area key 1 and the old top level's key plants another node with it.
        let planted = served(&node(9), AREA, 1, 1, &area_key_at(AREA, 1), &root_key(1));
        ledger.open_listed_node(AREA.into(), planted).unwrap();
        ledger.open_listed_node(AREA.into(), root_row(2)).unwrap();
        assert_eq!(ledger.write_version(AREA.into()), Ok(Some(2)));
        assert!(ledger.new_node_key(AREA.into(), node(2), node(ROOT), 2, 2).is_ok());
    }

    /* ---------------------------------------------------------------- */
    /* Core 2: a walk's records, and the verdicts that read them         */
    /* ---------------------------------------------------------------- */

    use crate::drive::drive::{
        metadata_seal, origin_key_wrap, origin_opening_key, version_rekey, version_seal, MetadataContext,
        NodeMetadata, OriginKeyContext, OriginRecord, VersionContext,
    };
    use crate::groups::group_trust::{GroupIntegrity, GroupRekeyedVerdict, WriterPin};
    use crate::groups::rotation_records::{
        CarriedParts, PutBackName, ReplacedName, RotatedRecord, RotatingVersion, ServedRekey,
    };
    use crate::primitives::signatures::{
        metadata_resealed_verify, metadata_sign, metadata_verify, signing_public_key, version_rekey_sign,
        version_sign, Integrity, MetadataStatement, NodeKind, RecordOrigin, ServedOrigin, TrustedKeys,
        VersionStatement,
    };

    /*
     * The walk tests' family: 1 manages and walks, 2 writes, 3 was removed at roster 2, 4 reads.
     * Format 3, with sharing open to everyone (docs/family-sharing-design.md 1), so a walk can carry
     * a member's share.
     */
    struct Family {
        people: Vec<Person>,
        chain: Arc<AcceptedRosters>,
    }

    fn family() -> Family {
        let people: Vec<Person> = (1..=4).map(Person::new).collect();
        let entries = |removed: bool| {
            let mut out = vec![
                people[0].entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active),
                people[1].entry(&[], 1, MemberStatus::Active),
                if removed {
                    people[2].entry(&[], 2, MemberStatus::Left)
                } else {
                    people[2].entry(&[], 1, MemberStatus::Active)
                },
                people[3].entry(&[], 1, MemberStatus::Active),
            ];
            out.sort_by(|a, b| a.user_id.cmp(&b.user_id));
            out
        };
        let row = |v: u64| RosterArea {
            workspace_id: AREA.into(),
            workspace_key_version: v,
            commitment: area_key_commitment(&area_key_at(AREA, v)).unwrap(),
            root_commitment: Some(area_root_commitment(&root_key(v)).unwrap()),
            retired: false,
        };
        let mut signed: Vec<crate::groups::groups::SignedGroupStatement> = vec![];
        for (version, removed) in [(1u64, false), (2, true)] {
            let roster = Roster {
                group_id: GROUP.into(),
                kind: GroupKind::Family,
                roster_version: version,
                previous_roster_digest: signed
                    .last()
                    .map(|s| roster_digest(s.statement.clone()))
                    .unwrap_or_default(),
                group_key_version: 1,
                signer_user_id: people[0].user_id.clone(),
                members: entries(removed),
                areas: vec![row(version)],
                format: 3,
                policies: vec![crate::groups::policies::RosterPolicy {
                    name: "sharing".into(),
                    value: "everyone".into(),
                }],
            };
            signed.push(roster_sign(roster, group_seed_at(1), people[0].keys.clone()).unwrap());
        }
        let everyone: Vec<&Person> = people.iter().collect();
        let chain = match accept_rosters(
            GROUP.into(),
            group_public_key(group_seed_at(1)).unwrap(),
            Some(GroupAnchor::Created),
            vec![],
            signed,
            vec![],
            ml_dsa_keys(&everyone),
            reader(),
            None,
        )
        .unwrap()
        {
            RosterChain::Accepted { chain } => chain,
            RosterChain::Fork { .. } => panic!("forked"),
        };
        Family { people, chain }
    }

    impl Family {
        fn seed(&self, n: usize) -> Vec<u8> {
            self.people[n - 1].keys.signing_seed.to_vec()
        }
        fn id(&self, n: usize) -> String {
            self.people[n - 1].user_id.clone()
        }
        fn keys(&self, n: usize) -> TrustedKeys {
            TrustedKeys {
                current: signing_public_key(self.seed(n)).unwrap(),
                retired: vec![],
                seen: false,
                only_version2: vec![],
            }
        }
        /* Person `n`'s ledger: the account opened, the area writable at version 2, its top level opened. */
        fn ledger(&self, n: usize) -> Arc<AreaLedger> {
            let ledger = AreaLedger::new();
            ledger.open_account(self.id(n), self.keys(n).current, vec![9u8; 32]).unwrap();
            ledger.commit(Arc::clone(&self.chain)).unwrap();
            open(&ledger, 2, 2);
            ledger.open_listed_node(AREA.into(), root_row(2)).unwrap();
            ledger
        }
        fn reader(&self, n: usize) -> RecordReader {
            RecordReader { user_id: self.id(n), keys: self.keys(n), identities: vec![] }
        }
        /* Every member as a writer: their identity and links loaded, their personal keys known too. */
        fn writers(&self) -> Vec<GroupWriter> {
            (1..=4)
                .map(|n| {
                    let served = self.people[n - 1].served();
                    GroupWriter {
                        user_id: self.id(n),
                        pinned: None,
                        served: Some(crate::account::identity::ServedKeys {
                            key_version: served.key_version,
                            encryption_public_key: served.encryption_public_key,
                            signing_public_key: served.signing_public_key,
                            ml_dsa_public_key: served.ml_dsa_public_key,
                            kem_public_key: served.kem_public_key,
                        }),
                        links: Some(vec![]),
                        personal: Some(self.keys(n)),
                        gone: false,
                        kept: None,
                        keys_signature: None,
                        pin: None,
                    }
                })
                .collect()
        }
        /*
         * The same once person 2's account is gone, with what the server kept: they took person 3's keys, by a link of
         * their own that no member list has yet.
         */
        fn writers_kept(&self) -> Vec<GroupWriter> {
            let mut writers = self.writers();
            let (old, next) = (writers[1].served.clone().unwrap(), writers[2].served.clone().unwrap());
            let mut link = crate::SuccessionLink {
                old_key_version: old.key_version,
                new_key_version: 2,
                old_encryption_public_key: old.encryption_public_key,
                old_signing_public_key: old.signing_public_key,
                old_ml_dsa_public_key: old.ml_dsa_public_key,
                new_encryption_public_key: next.encryption_public_key.clone(),
                new_signing_public_key: next.signing_public_key.clone(),
                new_ml_dsa_public_key: next.ml_dsa_public_key.clone(),
                new_kem_public_key: next.kem_public_key.clone(),
                signature: String::new(),
                consent: None,
            };
            let statement =
                crate::primitives::signatures::succession_statement(self.id(2), link.clone()).unwrap();
            let keys = &self.people[1].keys;
            let (ed, ml) = (keys.signing_seed.to_vec(), keys.ml_dsa_seed.to_vec());
            let signature = crate::primitives::signatures::hybrid_sign(ed, ml, statement);
            link.signature = crate::primitives::bytes::base64url_encode(signature.unwrap());
            let served = crate::account::identity::ServedKeys { key_version: 2, ..next };
            writers[1] = GroupWriter {
                served: Some(served),
                links: Some(vec![link.into()]),
                gone: true,
                ..writers[1].clone()
            };
            writers
        }
    }

    use crate::drive::drive::{metadata_open, version_open};
    use crate::drive::kept::KeptAnswer;

    const FILE: u32 = 2;
    fn version_id(n: u32) -> String {
        format!("5e5e5e5e-0000-4000-8000-{n:012x}")
    }
    fn object_id(n: u32) -> String {
        format!("0b0b0b0b-0000-4000-8000-{n:012x}")
    }
    fn meta_statement() -> MetadataStatement {
        MetadataStatement {
            workspace_id: AREA.into(),
            node_id: node(FILE),
            kind: NodeKind::File,
            metadata_version: 1,
        }
    }
    fn version_ctx(n: u32) -> VersionContext {
        VersionContext {
            workspace_id: AREA.into(),
            node_id: node(FILE),
            version_id: version_id(n),
            object_id: object_id(n),
        }
    }
    fn version_statement(n: u32) -> VersionStatement {
        VersionStatement {
            workspace_id: AREA.into(),
            node_id: node(FILE),
            version_id: version_id(n),
            object_id: object_id(n),
            content_suite: 3,
        }
    }
    /* Version `n` sealed under `under` (content key pattern n), signed by person `by` when given. */
    fn version_by(f: &Family, n: u32, under: &[u8], by: Option<usize>) -> RotatingVersion {
        let envelope = version_seal(version_ctx(n), under.to_vec(), vec![n as u8; 32], 100 * n as u64, 0)
            .unwrap()
            .envelope;
        RotatingVersion {
            version_id: version_id(n),
            object_id: object_id(n),
            content_suite: 3,
            envelope: envelope.clone(),
            signer: by.map(|who| f.id(who)),
            signature: by.map(|who| version_sign(f.seed(who), version_statement(n), envelope).unwrap()),
            rekey: None,
            unopened: false,
        }
    }
    /* The same in content suite 4, its thumbnail's hash given or none. */
    fn version_by_v4(f: &Family, n: u32, under: &[u8], by: usize, hash: Option<Vec<u8>>) -> RotatingVersion {
        let content = crate::ContentKey {
            key: vec![n as u8; 32].into(),
            plaintext_size: 100 * n as u64,
            thumbnail_bytes: if hash.is_some() { 300 } else { 0 },
            thumbnail_hash: hash,
        };
        let envelope = crate::version_reseal(version_ctx(n), 4, under.to_vec(), content).unwrap();
        RotatingVersion {
            content_suite: 4,
            envelope,
            // Whatever it says: a version 1 signature doesn't cover it.
            signature: Some(vec![7; 64]),
            ..version_by(f, n, under, Some(by))
        }
    }
    /*
     * Version `n` as an earlier walk from epoch 1 (`first`) to 2 (`now`) left it: written by
     * `writer` under `first`, re-keyed raw under `now`, attested by `rekeyer` at epoch 2.
     */
    fn version_rekeyed(
        f: &Family,
        n: u32,
        first: &[u8],
        now: &[u8],
        writer: usize,
        rekeyer: usize,
    ) -> RotatingVersion {
        let written = version_by(f, n, first, Some(writer));
        let envelope =
            version_rekey(version_ctx(n), 3, first.to_vec(), now.to_vec(), written.envelope.clone()).unwrap();
        let key_envelope = origin_key_wrap(
            OriginKeyContext {
                workspace_id: AREA.into(),
                node_id: node(FILE),
                key_epoch: 2,
                record: OriginRecord::Version { version_id: version_id(n) },
                origin_envelope: written.envelope.clone(),
            },
            now.to_vec(),
            origin_opening_key(written.envelope.clone(), first.to_vec()).unwrap(),
        )
        .unwrap();
        let origin = RecordOrigin {
            envelope: written.envelope.clone(),
            signer_id: f.id(writer),
            signature: written.signature.clone().unwrap(),
            key_envelope: key_envelope.clone(),
        };
        let signature =
            version_rekey_sign(f.seed(rekeyer), version_statement(n), 2, envelope.clone(), origin).unwrap();
        RotatingVersion {
            envelope,
            signer: Some(f.id(rekeyer)),
            signature: None,
            rekey: Some(ServedRekey {
                origin: ServedOrigin {
                    envelope: written.envelope.clone(),
                    signer_id: Some(f.id(writer)),
                    signature: written.signature.clone(),
                    key_envelope,
                },
                signature,
            }),
            ..written
        }
    }
    /* The file node at `key_epoch` (key `key`) under the top level's key at `parent_epoch`, named by `by`. */
    fn file_node(
        f: &Family,
        key: &[u8],
        key_epoch: u64,
        parent_epoch: u64,
        by: Option<usize>,
    ) -> RotatingNode {
        let envelope = metadata_seal(
            MetadataContext { workspace_id: AREA.into(), node_id: node(FILE), metadata_version: 1 },
            key.to_vec(),
            NodeMetadata {
                name: "plan.txt".into(),
                mime: None,
                size: None,
                modified: None,
                attributes: Default::default(),
            },
        )
        .unwrap();
        RotatingNode {
            node_id: node(FILE),
            parent_id: node(ROOT),
            parent_key_epoch: 2,
            key_epoch,
            wrapped_parent_key_epoch: parent_epoch,
            key_envelope: wrap(
                &node(FILE),
                &node(ROOT),
                parent_epoch,
                key_epoch,
                &root_key(parent_epoch),
                key,
            ),
            kind: NodeKind::File,
            metadata_version: 1,
            metadata_envelope: envelope.clone(),
            metadata_signer: by.map(|who| f.id(who)),
            metadata_signature: by.map(|who| metadata_sign(f.seed(who), meta_statement(), envelope).unwrap()),
            metadata_rekey: None,
            versions: vec![],
            share_ids: vec![],
            link_ids: vec![],
            shares: vec![],
            links: vec![],
            metadata_unopened: false,
            again_at: None,
            name_before: None,
            parts: None,
            change_seq: None,
            history: None,
        }
    }
    /* The node's key as a listing serves it, opened on `ledger`. */
    fn list(ledger: &AreaLedger, n: &RotatingNode) {
        ledger
            .open_listed_node(
                AREA.into(),
                ServedNodeKey {
                    node_id: n.node_id.clone(),
                    parent_id: n.parent_id.clone(),
                    parent_key_epoch: n.wrapped_parent_key_epoch,
                    key_epoch: n.key_epoch,
                    key_envelope: n.key_envelope.clone(),
                    prev_key_envelope: None,
                    prev_key_epoch: None,
                    prev_parent_key_epoch: None,
                },
            )
            .unwrap();
    }
    /*
     * The origin the server keeps for each record of `before` once a walk re-keyed it: the origin
     * it already carried, or the writer's record itself; none for an unsigned one.
     */
    fn kept_origins(before: &RotatingNode) -> Vec<Option<ServedOrigin>> {
        let of = |envelope: &Vec<u8>,
                  signer: &Option<String>,
                  signature: &Option<Vec<u8>>,
                  rekey: &Option<ServedRekey>| {
            match (rekey, signer, signature) {
                (Some(rekey), _, _) => Some(rekey.origin.clone()),
                (None, Some(signer), Some(signature)) => Some(ServedOrigin {
                    envelope: envelope.clone(),
                    signer_id: Some(signer.clone()),
                    signature: Some(signature.clone()),
                    key_envelope: vec![],
                }),
                _ => None,
            }
        };
        let mut out = vec![of(
            &before.metadata_envelope,
            &before.metadata_signer,
            &before.metadata_signature,
            &before.metadata_rekey,
        )];
        out.extend(before.versions.iter().map(|v| of(&v.envelope, &v.signer, &v.signature, &v.rekey)));
        out
    }
    /* The records of `rotated` as a listing serves them once the server stored the walk. */
    fn served_after(
        f: &Family,
        before: &RotatingNode,
        rotated: &RotatedNode,
        target: u64,
        walker: usize,
    ) -> Vec<ServedRecord> {
        let origins = kept_origins(before);
        let served = |statement: RecordStatement, record: &RotatedRecord, origin: &Option<ServedOrigin>| {
            ServedRecord {
                statement,
                key_epoch: Some(target),
                envelope: record.envelope.clone(),
                signer: Some(f.id(walker)),
                signature: record.signature.clone(),
                rekey: record.rekey.as_ref().map(|out| ServedRekey {
                    origin: ServedOrigin {
                        key_envelope: out.origin_key_envelope.clone(),
                        ..origin.clone().expect("a re-keyed record keeps an origin")
                    },
                    signature: out.signature.clone(),
                }),
            }
        };
        let mut out = vec![served(
            RecordStatement::Metadata { statement: meta_statement() },
            rotated.metadata.as_ref().unwrap(),
            &origins[0],
        )];
        for (index, version) in rotated.versions.iter().enumerate() {
            let n = u32::from_str_radix(&version.version_id[24..], 16).unwrap();
            out.push(served(
                RecordStatement::Version { statement: version_statement(n), content_root: None },
                &version.record,
                &origins[index + 1],
            ));
        }
        out
    }
    /* Person `reader`'s fresh ledger holding the node's new key, opened from the walk's envelope under the top level. */
    fn reading_ledger(f: &Family, rotated: &RotatedNode, target: u64, reader: usize) -> Arc<AreaLedger> {
        let ledger = f.ledger(reader);
        ledger
            .open_listed_node(
                AREA.into(),
                ServedNodeKey {
                    node_id: node(FILE),
                    parent_id: node(ROOT),
                    parent_key_epoch: 2,
                    key_epoch: target,
                    key_envelope: rotated.key_envelope.clone(),
                    prev_key_envelope: None,
                    prev_key_epoch: None,
                    prev_parent_key_epoch: None,
                },
            )
            .unwrap();
        ledger
    }
    fn read_all(
        f: &Family,
        ledger: &AreaLedger,
        records: Vec<ServedRecord>,
        reader: usize,
    ) -> Vec<RecordVerdict> {
        let found = ledger.record_verdicts(GROUP.into(), f.reader(reader), f.writers(), records, None, None);
        found.unwrap().into_iter().map(|judged| judged.verdict).collect()
    }
    fn side(verdict: GroupVerdict, via: bool) -> GroupIntegrity {
        GroupIntegrity { verdict, via: via.then(|| GROUP.to_string()) }
    }
    fn rekeyed(origin: GroupIntegrity, rekeyer: GroupIntegrity, bound: Option<bool>) -> RecordVerdict {
        RecordVerdict::Rekeyed { verdict: GroupRekeyedVerdict { origin, rekeyer, bound } }
    }
    fn signed(verdict: GroupVerdict) -> RecordVerdict {
        RecordVerdict::Signed { verdict: side(verdict, false) }
    }

    /* A signature in version 2 by its form, whose other half isn't here. */
    pub(super) fn without_its_half() -> Vec<u8> {
        record_signature_pack(RecordSignature {
            form: SignatureForm::Written,
            writer: WriterKind::Account,
            version: 2,
            link_id: None,
            origin_version: None,
            held: false,
            signature: vec![9; 64],
        })
        .unwrap()
    }

    /* A plain record of version `n` as a listing serves it, signer and signature as given. */
    fn plain(f: &Family, n: u32, signer: Option<usize>, signed_by: Option<usize>) -> ServedRecord {
        let version = version_by(f, n, &key(1), signed_by);
        ServedRecord {
            statement: RecordStatement::Version { statement: version_statement(n), content_root: None },
            key_epoch: Some(1),
            envelope: version.envelope,
            signer: signer.map(|who| f.id(who)),
            signature: version.signature,
            rekey: None,
        }
    }

    #[test]
    fn a_walk_keeps_each_writer_s_record_and_a_reader_names_the_writer_never_the_walker() {
        let f = family();
        let ledger = f.ledger(1);
        // Named by person 3 (since removed), uploaded by person 2; under the top level's old key, as
        // a removal's walk finds it.
        let mut file = file_node(&f, &key(1), 1, 1, Some(3));
        file.versions = vec![version_by(&f, 1, &key(1), Some(2))];
        list(&ledger, &file);
        let rotated = ledger.rotate_node(AREA.into(), file.clone(), 2, f.seed(1)).unwrap();
        assert!(!rotated.rewrap);
        let metadata = rotated.metadata.clone().unwrap();
        assert!(metadata.rekey.is_some() && metadata.signature.is_none() && !metadata.drop_origin);
        let uploaded = &rotated.versions[0].record;
        assert!(uploaded.rekey.is_some() && uploaded.signature.is_none() && !uploaded.drop_origin);
        // Pending only: the fresh key is the node's once the server takes the batch.
        assert!(ledger.key_at_epoch(AREA.into(), node(FILE), 2).is_none());
        assert_eq!(ledger.rotate_commit(AREA.into(), vec![node(FILE)]), 1);
        assert!(ledger.key_at_epoch(AREA.into(), node(FILE), 2).is_some());
        // Person 4 reads it on their own device: the removed member's name stays theirs.
        let reading = reading_ledger(&f, &rotated, 2, 4);
        let verdicts = read_all(&f, &reading, served_after(&f, &file, &rotated, 2, 1), 4);
        let walker = side(GroupVerdict::Verified, true);
        assert_eq!(verdicts[0], rekeyed(side(GroupVerdict::FormerMember, false), walker.clone(), Some(true)));
        assert_eq!(verdicts[1], rekeyed(side(GroupVerdict::Verified, true), walker, Some(true)));
        // The walker reading its own walk: its re-key judged by its own keys, the writers' by the roster.
        let own_ledger = reading_ledger(&f, &rotated, 2, 1);
        let own = read_all(&f, &own_ledger, served_after(&f, &file, &rotated, 2, 1), 1);
        assert_eq!(
            own[1],
            rekeyed(side(GroupVerdict::Verified, true), side(GroupVerdict::Verified, false), Some(true))
        );
        // The origin swapped for another version's record no longer binds.
        let mut swapped = served_after(&f, &file, &rotated, 2, 1);
        let other = version_by(&f, 6, &key(1), Some(2));
        if let Some(rekey) = swapped[1].rekey.as_mut() {
            rekey.origin.envelope = other.envelope;
            rekey.origin.signature = other.signature;
        }
        let RecordVerdict::Rekeyed { verdict } = &read_all(&f, &reading, swapped, 4)[1] else {
            panic!("re-keyed")
        };
        assert_ne!(verdict.bound, Some(true));
    }

    #[test]
    fn an_origin_kept_before_is_carried_only_when_it_binds_and_dropped_otherwise() {
        let f = family();
        let ledger = f.ledger(4);
        // The file was walked once already (epoch 1 to 2, key 0 to key 1): its versions carry origins.
        let mut file = file_node(&f, &key(1), 2, 1, Some(2));
        let carried = version_rekeyed(&f, 2, &key(0), &key(1), 2, 1);
        let mut gone = version_rekeyed(&f, 3, &key(0), &key(1), 2, 1);
        gone.rekey.as_mut().unwrap().origin.signer_id = None;
        // Its current bytes are not its origin's: a dishonest earlier walker re-sealed something else.
        let mut unbound = version_rekeyed(&f, 4, &key(0), &key(1), 2, 1);
        unbound.envelope = version_seal(version_ctx(4), key(1), vec![9; 32], 1, 0).unwrap().envelope;
        // An origin naming its writer with no signature: dropped, never a stop for the node.
        let mut no_signature = version_rekeyed(&f, 5, &key(0), &key(1), 2, 1);
        no_signature.rekey.as_mut().unwrap().origin.signature = None;
        file.versions = vec![carried.clone(), gone, unbound, no_signature];
        list(&ledger, &file);
        let rotated = ledger.rotate_node(AREA.into(), file.clone(), 3, f.seed(4)).unwrap();
        let kept = &rotated.versions[0].record;
        assert!(kept.rekey.is_some() && !kept.drop_origin);
        for dropped in &rotated.versions[1..] {
            assert!(dropped.record.rekey.is_none() && dropped.record.drop_origin, "{}", dropped.version_id);
            assert!(dropped.record.signature.is_some(), "{}", dropped.version_id);
        }
        ledger.rotate_commit(AREA.into(), vec![node(FILE)]);
        // A row not yet walked is read with the node's key at its own epoch (the previous one now).
        let before = ServedRecord {
            statement: RecordStatement::Version { statement: version_statement(2), content_root: None },
            key_epoch: Some(2),
            envelope: carried.envelope.clone(),
            signer: carried.signer.clone(),
            signature: None,
            rekey: carried.rekey.clone(),
        };
        assert_eq!(
            ledger.record_verdict(GROUP.into(), f.reader(4), f.writers(), before, None, None).unwrap(),
            rekeyed(side(GroupVerdict::Verified, true), side(GroupVerdict::Verified, true), Some(true))
        );
        let reading = reading_ledger(&f, &rotated, 3, 1);
        let verdicts = read_all(&f, &reading, served_after(&f, &file, &rotated, 3, 4), 1);
        // Person 2's version, carried through two walks: still theirs, and bound.
        assert_eq!(
            verdicts[1],
            rekeyed(side(GroupVerdict::Verified, true), side(GroupVerdict::Verified, true), Some(true))
        );
        for dropped in &verdicts[2..] {
            assert_eq!(*dropped, signed(GroupVerdict::Resealed));
        }
    }

    #[test]
    fn a_node_whose_records_do_not_re_key_leaves_no_pending_key_behind() {
        let f = family();
        let ledger = f.ledger(1);
        let mut file = file_node(&f, &key(1), 1, 1, Some(2));
        // A version sealed under another key than the node's: the walk cannot re-seal it.
        file.versions = vec![version_by(&f, 1, &key(1), Some(2)), version_by(&f, 2, &key(7), Some(2))];
        list(&ledger, &file);
        assert!(ledger.rotate_node(AREA.into(), file.clone(), 2, f.seed(1)).is_err());
        // Nothing pending: no child goes under a fresh key nobody stored, nothing to commit or drop.
        assert_eq!(ledger.rotate_drop_all(AREA.into()), 0);
        assert_eq!(ledger.rotate_commit(AREA.into(), vec![node(FILE)]), 0);
        assert_eq!(message(ledger.new_node_key(AREA.into(), node(3), node(FILE), 2, 2)), KEY_CHANGE_PENDING);
        // A carried origin whose current envelope the walker's key does not open stops it too.
        let mut stale = file_node(&f, &key(1), 2, 1, Some(2));
        let mut wrong = version_rekeyed(&f, 3, &key(0), &key(1), 2, 1);
        wrong.envelope = version_seal(version_ctx(3), key(8), vec![3; 32], 300, 0).unwrap().envelope;
        stale.versions = vec![wrong];
        let fresh_ledger = f.ledger(1);
        list(&fresh_ledger, &stale);
        assert!(fresh_ledger.rotate_node(AREA.into(), stale, 3, f.seed(1)).is_err());
        assert_eq!(fresh_ledger.rotate_drop_all(AREA.into()), 0);
        // A bad signing seed is refused before anything is made.
        assert!(ledger.rotate_node(AREA.into(), file, 2, vec![1; 31]).is_err());
        assert_eq!(ledger.rotate_drop_all(AREA.into()), 0);
    }

    #[test]
    fn an_unsigned_record_under_the_replaced_key_is_re_sealed_and_reads_as_re_locked_by_the_walker() {
        let f = family();
        // Under the top level's old key, as a removal's walk finds it: a version nobody signed, and
        // one whose writer's account is gone (signature kept, signer served as nobody).
        let ledger = f.ledger(1);
        let mut file = file_node(&f, &key(1), 1, 1, Some(2));
        let mut gone = version_by(&f, 6, &key(1), Some(2));
        gone.signer = None;
        file.versions = vec![version_by(&f, 5, &key(1), None), gone];
        list(&ledger, &file);
        let walked = ledger.rotate_node(AREA.into(), file.clone(), 2, f.seed(1)).unwrap();
        for version in &walked.versions {
            let record = &version.record;
            assert!(record.rekey.is_none() && record.signature.is_some() && !record.drop_origin);
        }
        assert_eq!(ledger.rotate_commit(AREA.into(), vec![node(FILE)]), 1);
        // Read by another member: re-locked by the walker, never written by them (decision D6).
        let reading = reading_ledger(&f, &walked, 2, 4);
        let verdicts = read_all(&f, &reading, served_after(&f, &file, &walked, 2, 1), 4);
        assert_eq!(&verdicts[1..], &[signed(GroupVerdict::Resealed), signed(GroupVerdict::Resealed)]);
    }

    #[test]
    fn a_node_is_walked_once_per_target_while_its_fresh_key_is_pending() {
        let f = family();
        let ledger = f.ledger(1);
        let file = file_node(&f, &key(1), 1, 1, Some(2));
        list(&ledger, &file);
        let first = ledger.rotate_node(AREA.into(), file.clone(), 2, f.seed(1)).unwrap();
        // A child wrapped under the first walk's fresh key would be stranded if a second replaced it.
        assert_eq!(message(ledger.rotate_node(AREA.into(), file.clone(), 2, f.seed(1))), ITEM_CHANGED);
        assert_eq!(ledger.rotate_commit(AREA.into(), vec![node(FILE)]), 1);
        assert_eq!(
            node_open(ctx(AREA, &node(FILE), &node(ROOT), 2, 2), root_key(2), first.key_envelope).unwrap(),
            ledger.key_at_epoch(AREA.into(), node(FILE), 2).unwrap().to_vec()
        );
        // Dropped, the node may be walked again.
        let again = f.ledger(1);
        list(&again, &file);
        again.rotate_node(AREA.into(), file.clone(), 2, f.seed(1)).unwrap();
        assert_eq!(again.rotate_drop(AREA.into(), vec![node(FILE)]), 1);
        assert!(again.rotate_node(AREA.into(), file, 2, f.seed(1)).is_ok());
    }

    #[test]
    fn a_walk_and_a_verdict_are_the_unlocked_account_s_alone() {
        let f = family();
        let ledger = f.ledger(1);
        let file = file_node(&f, &key(1), 1, 1, Some(2));
        list(&ledger, &file);
        // Another member's seed on this account's ledger: refused before anything is made.
        assert_eq!(message(ledger.rotate_node(AREA.into(), file.clone(), 2, f.seed(2))), NOT_THIS_ACCOUNT);
        assert_eq!(ledger.rotate_drop_all(AREA.into()), 0);
        let record = plain(&f, 1, Some(2), Some(2));
        // Another reader, or this account's id with another key: refused.
        assert_eq!(
            message(ledger.record_verdict(
                GROUP.into(),
                f.reader(4),
                f.writers(),
                record.clone(),
                None,
                None
            )),
            NOT_THIS_ACCOUNT
        );
        let posing = RecordReader { user_id: f.id(1), keys: f.keys(2), identities: vec![] };
        assert_eq!(
            message(ledger.record_verdict(
                GROUP.into(),
                posing.clone(),
                f.writers(),
                record.clone(),
                None,
                None
            )),
            NOT_THIS_ACCOUNT
        );
        assert_eq!(
            message(ledger.copy_form(GROUP.into(), posing, f.writers(), record.clone(), None, None)),
            NOT_THIS_ACCOUNT
        );
        // One of another folder among them, which this family has no word on.
        let elsewhere = MetadataStatement { workspace_id: node(1), ..meta_statement() };
        let other =
            ServedRecord { statement: RecordStatement::Metadata { statement: elsewhere }, ..record.clone() };
        let page = vec![record.clone(), other];
        assert_eq!(
            message(ledger.record_verdicts(GROUP.into(), f.reader(1), f.writers(), page, None, None)),
            NOT_THIS_FAMILYS
        );
        // Before the account is opened, nothing is judged or walked; a lock forgets it.
        ledger.clear();
        assert_eq!(
            message(ledger.record_verdict(GROUP.into(), f.reader(1), f.writers(), record, None, None)),
            NO_ACCOUNT
        );
        assert_eq!(message(ledger.rotate_node(AREA.into(), file, 2, f.seed(1))), NO_ACCOUNT);
    }

    #[test]
    fn a_walk_refuses_shares_links_a_personal_workspace_and_the_top_level() {
        let f = family();
        let ledger = f.ledger(1);
        let file = file_node(&f, &key(1), 1, 1, Some(2));
        list(&ledger, &file);
        let shared = RotatingNode { share_ids: vec![version_id(1)], ..file.clone() };
        assert_eq!(message(ledger.rotate_node(AREA.into(), shared, 2, f.seed(1))), SHARED_IN_FAMILY);
        let linked = RotatingNode { link_ids: vec![version_id(1)], ..file.clone() };
        assert_eq!(message(ledger.rotate_node(AREA.into(), linked, 2, f.seed(1))), SHARED_IN_FAMILY);
        assert_eq!(ledger.rotate_drop_all(AREA.into()), 0);
        let personal = "f0f0f0f0-0000-4000-8000-00000000000f";
        ledger.open_personal_workspace(personal.into(), 1, key(9)).unwrap();
        let mine = RotatingNode { parent_id: personal.into(), ..file.clone() };
        assert_eq!(message(ledger.rotate_node(personal.into(), mine, 2, f.seed(1))), NOT_A_FAMILY_FOLDER);
        let top = RotatingNode {
            node_id: node(ROOT),
            parent_id: AREA.into(),
            key_envelope: root_row(2).key_envelope,
            key_epoch: 2,
            wrapped_parent_key_epoch: 2,
            ..file.clone()
        };
        assert_eq!(message(ledger.rotate_node(AREA.into(), top, 3, f.seed(1))), AREA_ROOT);
        // And the walk goes once the node is what a family folder holds.
        assert!(ledger.rotate_node(AREA.into(), file, 2, f.seed(1)).is_ok());
    }

    /*
     * The server's page for the file of `file_node`: as it is in `now`, with each of `former` kept
     * from the same folder, all replaced by person 2. Its one name is the file's own.
     */
    fn kept_page(f: &Family, now: &RotatingNode, former: &[&RotatingNode]) -> String {
        use crate::primitives::bytes::encode;
        use serde_json::json;
        let node = |n: &RotatingNode, parent: Option<&str>| {
            json!({
                "id": n.node_id, "parentId": parent, "keyEpoch": n.key_epoch,
                "parentKeyEpoch": n.wrapped_parent_key_epoch, "keyEnvelope": encode(&n.key_envelope),
                "prevKeyEnvelope": null, "prevKeyEpoch": null, "prevParentKeyEpoch": null,
                "metadataVersion": n.metadata_version, "metadataEnvelope": encode(&n.metadata_envelope),
                "metadataSigner": null, "trashedAt": null, "changeSeq": 7, "envelopeSuite": 1,
            })
        };
        let top = root_row(2);
        let top = RotatingNode {
            node_id: top.node_id,
            key_envelope: top.key_envelope,
            key_epoch: top.key_epoch,
            wrapped_parent_key_epoch: top.parent_key_epoch,
            ..now.clone()
        };
        let keys: Vec<_> = former
            .iter()
            .map(|row| {
                json!({
                    "keyEpoch": row.key_epoch, "keyEnvelope": encode(&row.key_envelope),
                    "parentId": row.parent_id, "parentKeyEpoch": row.wrapped_parent_key_epoch,
                    "replacedBy": { "id": f.id(2) },
                })
            })
            .collect();
        json!({
            "items": [{ "node": node(now, Some(&now.parent_id)), "needsNewKeys": false, "keys": keys, "names": [] }],
            "above": [{ "node": node(&top, None), "needsNewKeys": false, "keys": [], "names": [] }],
            "steps": [], "cut": false,
        })
        .to_string()
    }

    #[test]
    fn a_manager_s_ledger_judges_with_its_own_keys_and_puts_back_the_key_the_name_is_under() {
        let f = family();
        let ledger = f.ledger(1);
        let (right, swapped) = (vec![0x51u8; 32], vec![0x52u8; 32]);
        let before = file_node(&f, &right, 1, 2, Some(2));
        // Person 2 moved it with another key that opens: its name stays under the right one.
        let now = RotatingNode {
            key_envelope: wrap(&node(FILE), &node(ROOT), 2, 1, &root_key(2), &swapped),
            ..before.clone()
        };
        // The ledger answers for the epoch with whichever key it saw first, and says which row that is of.
        list(&ledger, &before);
        list(&ledger, &now);
        let served = |n: &RotatingNode| ServedNodeKey {
            node_id: n.node_id.clone(),
            parent_id: n.parent_id.clone(),
            parent_key_epoch: n.wrapped_parent_key_epoch,
            key_epoch: n.key_epoch,
            key_envelope: n.key_envelope.clone(),
            prev_key_envelope: None,
            prev_key_epoch: None,
            prev_parent_key_epoch: None,
        };
        assert!(ledger.holds_key_of(AREA.into(), served(&before)));
        assert!(!ledger.holds_key_of(AREA.into(), served(&now)));
        let page = kept_page(&f, &now, &[&before]);
        let kept = ledger.judge_kept(AREA.into(), page.clone(), None).unwrap();
        let KeptAnswer::Repair { key: Some(key), new_keys: true, by, .. } = &kept.verdicts()[0].answer else {
            panic!("{kept:?}")
        };
        assert!(key.back && !key.out);
        assert_eq!(by, &Some(f.id(2)));
        let envelope =
            ledger.put_back_kept(AREA.into(), Arc::clone(&kept), node(FILE), node(ROOT), 2).unwrap();
        let under = ctx(AREA, &node(FILE), &node(ROOT), 2, 1);
        assert_eq!(node_open_checked(&under, &root_key(2), &envelope).unwrap(), right);
        // The swapped key has the epoch of the right one: still held, it would answer for the row put right.
        assert!(ledger.node_key(AREA.into(), node(FILE)).is_none());

        // Not before this device opened the top folder the member list names, nor for a personal drive's page.
        let unseen = AreaLedger::new();
        unseen.open_account(f.id(1), f.keys(1).current, vec![9u8; 32]).unwrap();
        unseen.commit(Arc::clone(&f.chain)).unwrap();
        open(&unseen, 2, 2);
        assert_eq!(message(unseen.judge_kept(AREA.into(), page, None)), KEYS_CHANGED);
        let personal = crate::judge_kept(
            "f0f0f0f0-0000-4000-8000-00000000000f".into(),
            vec![],
            r#"{"items":[],"above":[],"steps":[],"cut":false}"#.into(),
            None,
        );
        assert_eq!(
            message(ledger.put_back_kept(AREA.into(), personal.unwrap(), node(FILE), node(ROOT), 2)),
            NOT_A_FAMILY_FOLDER
        );
    }

    #[test]
    fn a_walk_opens_each_record_with_the_kept_key_it_was_written_under() {
        let f = family();
        let (right, swapped) = (vec![0x51u8; 32], vec![0x52u8; 32]);
        let mut now = file_node(&f, &right, 1, 2, Some(2));
        // One version written before the swap, one by a device that still held the swapped key.
        now.versions = vec![version_by(&f, 1, &right, Some(2)), version_by(&f, 2, &swapped, Some(2))];
        let other = file_node(&f, &swapped, 1, 2, None);
        // And with a present key that opens for nobody, which only the kept ones can stand in for.
        let garbage = RotatingNode { key_envelope: vec![7; 72], ..now.clone() };
        for (row, former) in [(&now, vec![&other]), (&garbage, vec![&now, &other])] {
            let ledger = f.ledger(1);
            let kept = ledger.judge_kept(AREA.into(), kept_page(&f, row, &former), None).unwrap();
            assert!(ledger.rotate_node(AREA.into(), row.clone(), 2, f.seed(1)).is_err());
            let walker = f.people[0].keys.clone();
            let carried =
                ledger.rotate_node_with_kept(AREA.into(), row.clone(), 2, walker, None, kept).unwrap();
            assert_eq!(ledger.rotate_commit(AREA.into(), vec![node(FILE)]), 1);
            let fresh = ledger.node_key(AREA.into(), node(FILE)).unwrap();
            assert_eq!(fresh.epoch, 2);
            for (n, version) in [(1, &carried.node.versions[0]), (2, &carried.node.versions[1])] {
                let envelope = version.record.envelope.clone();
                let content = version_open(version_ctx(n), 3, fresh.key.to_vec(), envelope, None).unwrap();
                assert_eq!(content.key, vec![n as u8; 32]);
            }
            let name =
                MetadataContext { workspace_id: AREA.into(), node_id: node(FILE), metadata_version: 1 };
            let sealed = carried.node.metadata.unwrap().envelope;
            assert_eq!(metadata_open(name, fresh.key.to_vec(), sealed).unwrap().name, "plan.txt");
        }
    }

    /*
     * A link made on a device that still held a key swapped in: its item opens by itself, and only what is kept opens the
     * link. Ended for good once a batch names it, so a walk is told which those are and tries what is kept first. One of
     * another derivation is none of them: no key would open it.
     */
    #[test]
    fn a_link_only_a_kept_key_opens_is_named_before_it_would_end_and_then_carried() {
        use crate::drive::links::{link_create, LinkContext, LINK_KDF_VERSION};
        use crate::groups::family_shares::{family_list_entry, sign_share_record, write_family_shares};
        use crate::groups::family_shares::{ShareGrantee, ShareRole};
        use crate::groups::rotation_records::RotatingLink;
        const LINKS: [&str; 2] =
            ["c1c1c1c1-0000-4000-8000-000000000001", "c1c1c1c1-0000-4000-8000-000000000002"];
        let f = family();
        let ledger = f.ledger(1);
        let me = &f.people[0].keys;
        let (right, swapped) = (vec![0x51u8; 32], vec![0x52u8; 32]);
        let mut now = file_node(&f, &right, 1, 2, Some(2));
        let records = LINKS.map(|id| {
            let grantee = ShareGrantee::Link { link_id: id.into() };
            sign_share_record(&f.chain, AREA, &node(FILE), &grantee, ShareRole::Viewer, &f.id(1), me).unwrap()
        });
        let entries = [&records[0], &records[1]].map(|record| family_list_entry(record).unwrap());
        let (document, _) = write_family_shares(&f.chain, AREA, None, &entries, &f.id(1), me).unwrap();
        now.link_ids = LINKS.map(String::from).to_vec();
        now.links = LINKS
            .into_iter()
            .zip(records)
            .zip([LINK_KDF_VERSION, LINK_KDF_VERSION + 1])
            .map(|((id, record), kdf_version)| {
                let at = LinkContext {
                    workspace_id: AREA.into(),
                    node_id: node(FILE),
                    key_epoch: 1,
                    link_id: id.into(),
                };
                let made = link_create(at, swapped.clone(), None).unwrap();
                RotatingLink {
                    id: id.into(),
                    has_password: false,
                    secret_envelope: Some(
                        crate::primitives::bytes::decode("s", &made.secret_envelope, None).unwrap(),
                    ),
                    kdf_version: Some(kdf_version),
                    record: Some(record),
                }
            })
            .collect();
        let carry = ledger.family_carry(AREA.into(), Some(document), Some(1), vec![], None).unwrap();
        let alone = ledger
            .rotate_node_carrying(AREA.into(), now.clone(), 2, me.clone(), Arc::clone(&carry))
            .unwrap()
            .node;
        assert_eq!(alone.unopened_links, [LINKS[0]]);
        assert_eq!(alone.unsealable_links, LINKS);
        assert_eq!(ledger.rotate_drop(AREA.into(), vec![node(FILE)]), 1);
        let page = kept_page(&f, &now, &[&file_node(&f, &swapped, 1, 2, None)]);
        let kept = ledger.judge_kept(AREA.into(), page, None).unwrap();
        let opened =
            ledger.rotate_node_with_kept(AREA.into(), now, 2, me.clone(), Some(carry), kept).unwrap().node;
        assert!(opened.unopened_links.is_empty());
        assert_eq!(opened.links.iter().map(|link| link.id.as_str()).collect::<Vec<_>>(), [LINKS[0]]);
        assert_eq!(opened.unsealable_links, [LINKS[1]]);
    }

    /*
     * A row planted at the target by a removed member, with the server's help, under a key its folder once had: one taken
     * away by a key change (epoch 1), and one replaced at the folder's present epoch, which a put-back might still use. A
     * kept key opens it either way, and carrying it would put their key into the folder's new tree. Nothing is left
     * pending for it, and what is honest beside it goes on.
     */
    #[test]
    fn a_node_at_the_target_that_only_a_kept_key_of_its_folder_opens_is_not_carried() {
        for former_epoch in [1, 2] {
            let f = family();
            let ledger = f.ledger(1);
            let (folder, planted) = (vec![0x61u8; 32], vec![0x62u8; 32]);
            let holder = file_node(&f, &[0x63u8; 32], 2, 2, None);
            let earlier = file_node(&f, &folder, former_epoch, 2, None);
            let kept = ledger.judge_kept(AREA.into(), kept_page(&f, &holder, &[&earlier]), None).unwrap();
            let child = RotatingNode {
                node_id: node(9),
                parent_id: node(FILE),
                parent_key_epoch: 2,
                wrapped_parent_key_epoch: former_epoch,
                key_envelope: wrap(&node(9), &node(FILE), former_epoch, 2, &folder, &planted),
                ..file_node(&f, &planted, 2, 2, None)
            };
            list(&ledger, &holder);
            let walker = f.people[0].keys.clone();
            let refused = ledger.rotate_node_with_kept(AREA.into(), child, 2, walker, None, kept);
            assert_eq!(message(refused), NOT_CARRIED, "a key from epoch {former_epoch}");
            assert!(ledger.node_key(AREA.into(), node(9)).is_none(), "nor held as the item's");
            assert_eq!(ledger.rotate_drop_all(AREA.into()), 0);
        }
    }

    fn name_ctx(metadata_version: u64) -> MetadataContext {
        MetadataContext { workspace_id: AREA.into(), node_id: node(FILE), metadata_version }
    }

    /*
     * An item with a name and a version nothing opens has its key opened, and gets new keys with those two as they were:
     * only by what a look named, since a part this device merely can't open must hold the walk up, never be given up on.
     */
    #[test]
    fn a_walk_takes_along_what_a_look_named_and_nothing_else_that_doesn_t_open() {
        let f = family();
        let ledger = f.ledger(1);
        let mut file = file_node(&f, &key(1), 1, 2, Some(2));
        file.metadata_envelope = vec![7; 96];
        file.versions = vec![version_by(&f, 1, &key(1), Some(2)), version_by(&f, 2, &key(9), Some(2))];
        let named = |name, versions: &[u32]| CarriedParts {
            name,
            versions: versions.iter().map(|n| version_id(*n)).collect(),
            hold: true,
            ..Default::default()
        };
        for parts in [None, Some(named(false, &[2])), Some(named(true, &[])), Some(named(true, &[1]))] {
            let walked = ledger.rotate_node(
                AREA.into(),
                RotatingNode { parts: parts.clone(), ..file.clone() },
                2,
                f.seed(1),
            );
            assert!(walked.is_err(), "{parts:?}");
            assert_eq!(ledger.rotate_drop_all(AREA.into()), 0, "nothing pending: {parts:?}");
        }
        let looked = RotatingNode { parts: Some(named(true, &[2])), ..file.clone() };
        let rotated = ledger.rotate_node(AREA.into(), looked, 2, f.seed(1)).unwrap();
        assert!(rotated.hold, "what is kept for it stays");
        let name = rotated.metadata.unwrap();
        assert!(name.carried && name.signature.is_none() && name.rekey.is_none());
        assert_eq!(name.envelope, file.metadata_envelope);
        assert!(!rotated.versions[0].record.carried && rotated.versions[1].record.carried);
        assert_eq!(rotated.versions[1].record.envelope, file.versions[1].envelope);
        assert_eq!(ledger.rotate_commit(AREA.into(), vec![node(FILE)]), 1);
        let fresh = ledger.node_key(AREA.into(), node(FILE)).unwrap().key.to_vec();
        let sealed = rotated.versions[0].record.envelope.clone();
        assert_eq!(version_open(version_ctx(1), 3, fresh, sealed, None).unwrap().key, vec![1; 32]);
    }

    /* Marked by an earlier change, a part goes along again though a key opens it: whose key that is, nobody can say. */
    #[test]
    fn a_marked_part_goes_along_unopened_and_a_look_isn_t_needed_for_it() {
        let f = family();
        let ledger = f.ledger(1);
        let mut file = file_node(&f, &key(1), 1, 2, Some(2));
        file.metadata_unopened = true;
        file.versions = vec![RotatingVersion { unopened: true, ..version_by(&f, 1, &key(1), Some(2)) }];
        let rotated = ledger.rotate_node(AREA.into(), file.clone(), 2, f.seed(1)).unwrap();
        assert!(rotated.metadata.is_some_and(|name| name.carried && name.envelope == file.metadata_envelope));
        assert!(rotated.versions[0].record.carried);
    }

    /* The words of the kept name, at the version after the present one, signed as its writer's only when they were. */
    #[test]
    fn a_kept_name_goes_back_in_the_place_of_one_nothing_opens() {
        let f = family();
        for prior in [Integrity::Verified, Integrity::UnknownSigner, Integrity::Unchecked] {
            let ledger = f.ledger(1);
            let kept = file_node(&f, &key(1), 1, 2, Some(2)).metadata_envelope;
            let file = RotatingNode {
                metadata_version: 4,
                metadata_envelope: vec![7; 96],
                parts: Some(CarriedParts {
                    put_back: Some(PutBackName { metadata_version: 1, envelope: kept, prior }),
                    ..Default::default()
                }),
                ..file_node(&f, &key(1), 1, 2, Some(2))
            };
            let rotated = ledger.rotate_node(AREA.into(), file, 2, f.seed(1));
            if prior == Integrity::Unchecked {
                assert!(rotated.is_err(), "nothing is signed for unchecked");
                continue;
            }
            let rotated = rotated.unwrap();
            assert_eq!(rotated.metadata_from_kept, Some(1));
            let name = rotated.metadata.unwrap();
            assert_eq!(ledger.rotate_commit(AREA.into(), vec![node(FILE)]), 1);
            let fresh = ledger.node_key(AREA.into(), node(FILE)).unwrap().key.to_vec();
            assert_eq!(metadata_open(name_ctx(5), fresh, name.envelope.clone()).unwrap().name, "plan.txt");
            let statement = MetadataStatement { metadata_version: 5, ..meta_statement() };
            let public = signing_public_key(f.seed(1)).unwrap();
            let signature = name.signature.unwrap();
            let ordinary =
                metadata_verify(public.clone(), statement.clone(), name.envelope.clone(), signature.clone());
            let resealed = metadata_resealed_verify(public, statement, name.envelope, signature);
            let verified = prior == Integrity::Verified;
            assert_eq!((ordinary, resealed), (verified, !verified));
        }
    }

    /*
     * A member's batch gave the item a key nobody has: its present envelope is garbage at the target. It is walked by the
     * one before, to a fresh epoch, from what its writers sealed under that, which stays theirs.
     */
    #[test]
    fn an_item_given_a_dead_key_gets_another_from_the_one_before_it() {
        let f = family();
        let ledger = f.ledger(1);
        let written = file_node(&f, &key(1), 1, 2, Some(3));
        let version = version_by(&f, 1, &key(1), Some(3));
        let origin = |envelope: &[u8], signature: &Option<Vec<u8>>| ServedRekey {
            origin: ServedOrigin {
                envelope: envelope.to_vec(),
                signer_id: Some(f.id(3)),
                signature: signature.clone(),
                key_envelope: vec![7; 72],
            },
            signature: vec![7; 64],
        };
        let dead = RotatingNode {
            metadata_envelope: vec![7; 96],
            metadata_signer: Some(f.id(2)),
            metadata_signature: None,
            metadata_rekey: Some(origin(&written.metadata_envelope, &written.metadata_signature)),
            versions: vec![RotatingVersion {
                envelope: vec![7; version.envelope.len()],
                signer: Some(f.id(2)),
                signature: None,
                rekey: Some(origin(&version.envelope, &version.signature)),
                ..version.clone()
            }],
            ..written.clone()
        };
        assert!(
            ledger.rotate_node(AREA.into(), dead.clone(), 2, f.seed(1)).is_err(),
            "at the target it can't"
        );
        let given = RotatingNode { again_at: Some(7), ..dead.clone() };
        let rotated = ledger.rotate_node(AREA.into(), given, 2, f.seed(1)).unwrap();
        assert_eq!(ledger.rotate_commit(AREA.into(), vec![node(FILE)]), 1);
        let fresh = ledger.node_key(AREA.into(), node(FILE)).unwrap();
        assert_eq!(fresh.epoch, 7);
        let (name, sealed) = (rotated.metadata.unwrap(), rotated.versions[0].record.clone());
        assert!(name.rekey.is_some() && sealed.rekey.is_some(), "still its writer's");
        assert_eq!(metadata_open(name_ctx(1), fresh.key.to_vec(), name.envelope).unwrap().name, "plan.txt");
        let content = version_open(version_ctx(1), 3, fresh.key.to_vec(), sealed.envelope, None).unwrap();
        assert_eq!(content.key, vec![1; 32]);

        // Its origin is older than the key before: the record that batch replaced has the name instead.
        let ledger = f.ledger(1);
        let saved = RotatingNode {
            again_at: Some(7),
            metadata_rekey: Some(origin(&[7; 96], &written.metadata_signature)),
            name_before: Some(ReplacedName {
                metadata_version: 1,
                envelope: written.metadata_envelope.clone(),
                signer: Some(f.id(3)),
                signature: written.metadata_signature.clone(),
                rekey: None,
            }),
            ..dead
        };
        let of_another = RotatingNode { metadata_version: 2, ..saved.clone() };
        assert!(ledger.rotate_node(AREA.into(), of_another, 2, f.seed(1)).is_err(), "a name since replaced");
        let rotated = ledger.rotate_node(AREA.into(), saved, 2, f.seed(1)).unwrap();
        assert!(rotated.metadata.unwrap().rekey.is_some());
    }

    /*
     * A child a released app wrapped under its folder's new key with the label of the old one: a holder's walk opens it so,
     * keeps the envelope it should have had, and only if everything in it opens. Noise inside would mean someone else's key.
     */
    #[test]
    fn a_child_under_its_folder_s_new_key_with_the_old_label_opens_only_whole() {
        let f = family();
        let walker = || f.people[0].keys.clone();
        let mut child = file_node(&f, &key(1), 1, 1, Some(2));
        child.key_envelope = wrap(&node(FILE), &node(ROOT), 1, 1, &root_key(2), &key(1));
        child.versions = vec![version_by(&f, 1, &key(1), Some(2))];
        let kept = |ledger: &AreaLedger, row: &RotatingNode| {
            ledger.judge_kept(AREA.into(), kept_page(&f, row, &[]), None).unwrap()
        };
        let noisy = {
            let mut row = child.clone();
            row.versions[0].envelope = vec![7; child.versions[0].envelope.len()];
            row
        };
        let marked = RotatingNode { metadata_unopened: true, ..child.clone() };
        for row in [noisy, marked] {
            let ledger = f.ledger(1);
            let page = kept(&ledger, &row);
            assert!(ledger.rotate_node_with_kept(AREA.into(), row, 2, walker(), None, page).is_err());
            assert_eq!(ledger.rotate_drop_all(AREA.into()), 0);
        }
        let ledger = f.ledger(1);
        assert!(ledger.rotate_node(AREA.into(), child.clone(), 2, f.seed(1)).is_err(), "not without looking");
        let page = kept(&ledger, &child);
        let rotated = ledger.rotate_node_with_kept(AREA.into(), child, 2, walker(), None, page).unwrap().node;
        let named = ctx(AREA, &node(FILE), &node(ROOT), 1, 1);
        let before = rotated.prev_key_envelope.unwrap();
        assert_eq!(node_open_checked(&named, &root_key(1), &before).unwrap(), key(1));
        assert_eq!(ledger.rotate_commit(AREA.into(), vec![node(FILE)]), 1);
        assert_eq!(ledger.node_key(AREA.into(), node(FILE)).unwrap().epoch, 2);
    }

    /*
     * A member's batch wrapped an item under a key of its folder's that a holder's has since replaced: no later try
     * opens it. Refused as anything but one that doesn't open, no look is asked for and the change stays open for good.
     */
    #[test]
    fn a_node_under_a_key_its_folder_has_lost_is_said_not_to_open() {
        let f = family();
        let ledger = f.ledger(1);
        let holder = file_node(&f, &key(1), 5, 2, None);
        list(&ledger, &holder);
        let child = RotatingNode {
            node_id: node(9),
            parent_id: node(FILE),
            parent_key_epoch: 5,
            wrapped_parent_key_epoch: 3,
            key_envelope: wrap(&node(9), &node(FILE), 3, 1, &key(6), &key(2)),
            ..file_node(&f, &key(2), 1, 2, None)
        };
        let walker = f.people[0].keys.clone();
        let page = ledger.judge_kept(AREA.into(), kept_page(&f, &holder, &[]), None).unwrap();
        for refused in [
            ledger.rotate_node(AREA.into(), child.clone(), 5, f.seed(1)).map(|_| ()),
            ledger.rotate_node_with_kept(AREA.into(), child.clone(), 5, walker, None, page).map(|_| ()),
        ] {
            assert_eq!(refused, Err(CoreError::Sealed(OLDER_FOLDER_KEY.into())));
        }
        // Its folder not open here is another matter: that one may open by a listing.
        let apart = f.ledger(1).rotate_node(AREA.into(), child, 5, f.seed(1)).map(|_| ());
        assert_eq!(apart, Err(refused(OPEN_PARENT)));
    }

    #[test]
    fn a_node_already_at_the_target_is_re_wrapped_with_its_records_untouched() {
        let f = family();
        let ledger = f.ledger(1);
        // Already at epoch 3, written under the top level's current key: only re-wrapped.
        let file = file_node(&f, &key(4), 3, 2, Some(2));
        list(&ledger, &file);
        let rotated = ledger.rotate_node(AREA.into(), file, 3, f.seed(1)).unwrap();
        assert!(rotated.rewrap && rotated.metadata.is_none() && rotated.versions.is_empty());
        assert_eq!(
            node_open(ctx(AREA, &node(FILE), &node(ROOT), 2, 3), root_key(2), rotated.key_envelope).unwrap(),
            key(4)
        );
    }

    #[test]
    fn a_record_s_verdict_follows_the_ledger_s_family_chain_and_fork_and_a_withheld_key_is_unchecked() {
        let f = family();
        let ledger = f.ledger(1);
        let mut file = file_node(&f, &key(1), 1, 1, Some(3));
        file.versions = vec![version_by(&f, 1, &key(1), Some(2))];
        list(&ledger, &file);
        let rotated = ledger.rotate_node(AREA.into(), file.clone(), 2, f.seed(1)).unwrap();
        let reading = reading_ledger(&f, &rotated, 2, 4);
        let records = served_after(&f, &file, &rotated, 2, 1);
        let verdict_of = |ledger: &AreaLedger, reader: usize, record: ServedRecord| {
            ledger.record_verdict(GROUP.into(), f.reader(reader), f.writers(), record, None, None)
        };
        // The node key at another epoch than the record's, or no epoch at all: nothing confirmed.
        for epoch in [Some(5), None] {
            let elsewhere = ServedRecord { key_epoch: epoch, ..records[1].clone() };
            let Ok(RecordVerdict::Rekeyed { verdict }) = verdict_of(&reading, 4, elsewhere) else {
                panic!("re-keyed")
            };
            assert_eq!((verdict.origin.verdict, verdict.bound), (GroupVerdict::Unchecked, None), "{epoch:?}");
        }
        // Another family's id for this folder: refused, never judged under that family's roster.
        assert_eq!(
            message(reading.record_verdict(
                OTHER_GROUP.into(),
                f.reader(4),
                f.writers(),
                records[1].clone(),
                None,
                None
            )),
            NOT_THIS_FAMILYS
        );
        // A plain record by person 2: the roster's word; without the chain unchecked; after a fork,
        // personal keys; once a chain is committed again, the roster's word again.
        let record = plain(&f, 1, Some(2), Some(2));
        assert_eq!(
            verdict_of(&reading, 4, record.clone()),
            Ok(RecordVerdict::Signed { verdict: side(GroupVerdict::Verified, true) })
        );
        reading.uncommit(GROUP.into(), false);
        assert_eq!(verdict_of(&reading, 4, record.clone()), Ok(signed(GroupVerdict::Unchecked)));
        reading.uncommit(GROUP.into(), true);
        assert_eq!(verdict_of(&reading, 4, record.clone()), Ok(signed(GroupVerdict::Verified)));
        reading.commit(Arc::clone(&f.chain)).unwrap();
        assert_eq!(
            verdict_of(&reading, 4, record.clone()),
            Ok(RecordVerdict::Signed { verdict: side(GroupVerdict::Verified, true) })
        );
        // Forgetting the family forgets its fork too.
        reading.uncommit(GROUP.into(), true);
        crate::groups::area_ledger::forget_fully(&reading, GROUP);
        assert_eq!(message(verdict_of(&reading, 4, record.clone())), NOT_THIS_FAMILYS);
        // This account's own record is judged by its own keys, whatever the roster says.
        let own = reading_ledger(&f, &rotated, 2, 2);
        own.uncommit(GROUP.into(), false);
        assert_eq!(verdict_of(&own, 2, record.clone()), Ok(signed(GroupVerdict::Verified)));
        // A stripped signature is unsigned, before any trust is looked up.
        let stripped = ServedRecord { signature: None, ..record };
        assert_eq!(verdict_of(&own, 2, stripped), Ok(signed(GroupVerdict::Unsigned)));
    }

    #[test]
    fn a_copy_vouches_only_for_what_verified_and_never_for_a_removed_member_s_record() {
        let f = family();
        let ledger = f.ledger(1);
        let mut file = file_node(&f, &key(1), 1, 1, Some(3));
        file.versions = vec![version_by(&f, 1, &key(1), Some(2))];
        list(&ledger, &file);
        let rotated = ledger.rotate_node(AREA.into(), file.clone(), 2, f.seed(1)).unwrap();
        let reading = reading_ledger(&f, &rotated, 2, 4);
        let records = served_after(&f, &file, &rotated, 2, 1);
        let form = |record: &ServedRecord, writers: Vec<GroupWriter>| {
            reading.copy_form(GROUP.into(), f.reader(4), writers, record.clone(), None, None)
        };
        assert_eq!(form(&records[0], f.writers()), Ok(Integrity::Resealed), "a removed member's name");
        assert_eq!(form(&records[1], f.writers()), Ok(Integrity::Verified));
        // Person 2 named, person 3's signature; nobody the reader knows; no signature: re-sealed.
        assert_eq!(
            form(&plain(&f, 7, Some(2), Some(3)), f.writers()),
            Ok(Integrity::Resealed),
            "bad signature"
        );
        let stranger = ServedRecord {
            signer: Some("00000009-abcd-4abc-8abc-abcdefabcdef".into()),
            ..plain(&f, 8, None, Some(3))
        };
        assert_eq!(form(&stranger, f.writers()), Ok(Integrity::Resealed), "unknown signer");
        assert_eq!(form(&plain(&f, 9, Some(2), None), f.writers()), Ok(Integrity::Resealed), "unsigned");
        // A re-keyed record whose key epoch is not served: its columns are the walker's, so unchecked.
        let no_epoch = ServedRecord { key_epoch: None, ..records[1].clone() };
        assert!(form(&no_epoch, f.writers()).is_err());
        // Bytes that do not bind are never vouched for.
        let mut unbound = records[1].clone();
        unbound.rekey.as_mut().unwrap().origin.key_envelope[10] ^= 1;
        assert_eq!(form(&unbound, f.writers()), Ok(Integrity::Resealed));
        // A writer the reader cannot check (a pin with an empty origin) stops the copy.
        let mut unsure = f.writers();
        unsure[1].pinned = Some(WriterPin {
            key_version: Some(1),
            encryption_public_key: "x".into(),
            signing_public_key: "x".into(),
            ml_dsa_public_key_hash: "x".into(),
            trusted_via: Some(String::new()),
        });
        assert!(form(&records[1], unsure).is_err());
        // A key nobody can place: refused while their links may still come, re-sealed once the server
        // says the account is gone, and refused again if it said so wrongly and only fails to answer now.
        let writers = |gone: bool| {
            let mut writers = f.writers();
            writers[1] = GroupWriter { served: None, links: None, gone, ..writers[1].clone() };
            writers
        };
        let replaced = plain(&f, 7, Some(2), Some(3));
        assert!(form(&replaced, writers(false)).is_err());
        assert_eq!(form(&replaced, writers(true)), Ok(Integrity::Resealed));
        assert!(form(&replaced, writers(false)).is_err());
        assert_eq!(form(&records[1], writers(true)), Ok(Integrity::Verified), "the listed keys");
        // Whatever it kept of their keys says more on screen, and changes nothing of what is signed by it.
        let kept = f.writers_kept();
        let read =
            reading.record_verdict(GROUP.into(), f.reader(4), kept.clone(), replaced.clone(), None, None);
        assert_eq!(read, Ok(RecordVerdict::Signed { verdict: side(GroupVerdict::Verified, true) }));
        assert_eq!(form(&replaced, kept.clone()), Ok(Integrity::Resealed));
        // A rename, and a name that goes back in a key change, judge it themselves: neither takes the screen's word.
        type Act = fn(
            &AreaLedger,
            String,
            RecordReader,
            Vec<GroupWriter>,
            ServedRecord,
            Option<Arc<SuccessionCache>>,
            Option<Arc<SignatureHalves>>,
        ) -> CoreResult<Integrity>;
        let act = |act: Act, record: &ServedRecord, writers: Vec<GroupWriter>| {
            act(&reading, GROUP.into(), f.reader(4), writers, record.clone(), None, None)
        };
        let acts: [Act; 2] = [AreaLedger::record_prior, AreaLedger::key_change_prior];
        for again in acts {
            assert_eq!(act(again, &replaced, kept.clone()), Ok(Integrity::Resealed));
            assert_eq!(act(again, &records[1], f.writers()), Ok(Integrity::Verified));
            // One in version 1 that can't be told now holds up neither.
            assert_eq!(act(again, &replaced, writers(false)), Ok(Integrity::Resealed));
            assert_eq!(act(again, &no_epoch, f.writers()), Ok(Integrity::Resealed));
        }
        // In version 2 it stops what a person asks for, and never a key change.
        let halved = ServedRecord { signature: Some(without_its_half()), ..replaced.clone() };
        assert_eq!(message(act(AreaLedger::record_prior, &halved, f.writers())), RECORD_UNSURE);
        assert_eq!(act(AreaLedger::key_change_prior, &halved, f.writers()), Ok(Integrity::Resealed));
        // So for a stranger's: without its other half nobody has looked at it.
        let stranger = Some("99999999-9999-4999-8999-999999999999".to_string());
        let theirs = ServedRecord { signer: stranger, ..halved };
        for asked in [AreaLedger::record_prior, AreaLedger::copy_form] {
            assert_eq!(message(act(asked, &theirs, f.writers())), RECORD_UNSURE);
        }
        assert_eq!(act(AreaLedger::key_change_prior, &theirs, f.writers()), Ok(Integrity::Resealed));
        // Nor of what goes back of what a key change replaced.
        let ground = reading.replaced_ground(GROUP, AREA, f.reader(4), kept, None, None).unwrap();
        let ServedRecord { statement, envelope, signer, signature, .. } = &replaced;
        let said = ground.judge.signed(statement, envelope, signer.as_deref(), signature.as_deref());
        assert_eq!(said.verdict, GroupVerdict::UnknownSigner);
        // Only out of a folder this family's chain lists and this device opened under it.
        assert_eq!(
            message(reading.copy_form(
                OTHER_GROUP.into(),
                f.reader(4),
                f.writers(),
                records[1].clone(),
                None,
                None
            )),
            NOT_THIS_FAMILYS
        );
        reading.uncommit(GROUP.into(), false);
        assert_eq!(message(form(&records[1], f.writers())), NOT_THIS_FAMILYS);
        for again in acts {
            assert_eq!(message(act(again, &records[1], f.writers())), NOT_THIS_FAMILYS);
        }
    }

    /* ---------------------------------------------------------------- */
    /* Sharing from family folders: a walk that carries shares and links */
    /* ---------------------------------------------------------------- */

    #[test]
    fn signing_the_folder_s_list_hands_back_the_mark_of_what_it_signed() {
        use crate::groups::family_shares::OLDER_LIST;
        let f = family();
        let ledger = f.ledger(1);
        let ended = crate::groups::family_shares::FamilyListEntry {
            digest: crate::primitives::bytes::encode(&[7u8; 32]),
            node_id: node(FILE),
            grantee: "c1c1c1c1-0000-4000-8000-000000000009".into(),
            added_at: 0,
        };
        let me = f.people[0].keys.clone();
        let one = ledger
            .family_shares_sign(AREA.into(), None, None, vec![], vec![ended.clone()], me.clone(), None)
            .unwrap();
        // The mark is what this device's own check of the stored version would keep.
        let checked = ledger
            .family_shares_check(AREA.into(), Some(one.document.clone()), Some(1), vec![], None)
            .unwrap();
        assert_eq!(one.mark, checked.mark);
        // Ending the share signs version 2; kept once stored, the list from before the edit, which
        // still names it, is refused if the server replays it, and nothing is signed over it.
        let two = ledger
            .family_shares_sign(
                AREA.into(),
                Some(one.document.clone()),
                Some(1),
                vec![],
                vec![],
                me.clone(),
                Some(one.mark),
            )
            .unwrap();
        assert_eq!(two.mark.seen.iter().map(|row| row.list_version).collect::<Vec<_>>(), [2]);
        let replayed = ledger.family_shares_check(
            AREA.into(),
            Some(one.document.clone()),
            Some(1),
            vec![],
            Some(two.mark.clone()),
        );
        assert_eq!(message(replayed), OLDER_LIST);
        let over = ledger.family_shares_sign(
            AREA.into(),
            Some(one.document),
            Some(1),
            vec![],
            vec![ended],
            me,
            Some(two.mark),
        );
        assert_eq!(message(over), OLDER_LIST);
    }

    #[test]
    fn a_list_written_out_of_turn_is_repaired_to_what_this_device_saw() {
        use crate::groups::family_shares::{FamilySharesMark, OLDER_LIST, UNLINKED_LIST};
        let f = family();
        let ledger = f.ledger(1);
        let me = f.people[0].keys.clone();
        let entry = crate::groups::family_shares::FamilyListEntry {
            digest: crate::primitives::bytes::encode(&[7u8; 32]),
            node_id: node(FILE),
            grantee: "c1c1c1c1-0000-4000-8000-000000000009".into(),
            added_at: 0,
        };
        let one = ledger
            .family_shares_sign(AREA.into(), None, None, vec![], vec![entry.clone()], me.clone(), None)
            .unwrap();
        // Another version 1, stored over it as document 2: out of turn, not an older copy.
        let rival =
            ledger.family_shares_sign(AREA.into(), None, None, vec![], vec![], me.clone(), None).unwrap();
        let check = |number: u64, mark: Option<FamilySharesMark>| {
            ledger.family_shares_check(AREA.into(), Some(rival.document.clone()), Some(number), vec![], mark)
        };
        assert_eq!(message(check(2, Some(one.mark.clone()))), UNLINKED_LIST);
        // At the number this device took its list at, it is an older copy, and never repaired.
        assert_eq!(message(check(1, Some(one.mark.clone()))), OLDER_LIST);
        // A document stored, whatever it opened to, is never "no list yet": told by its number.
        assert_eq!(
            message(ledger.family_shares_check(AREA.into(), None, Some(2), vec![], Some(one.mark.clone()))),
            crate::groups::family_shares::FAMILY_SHARES_UNCHECKED
        );
        let repair = |number: u64, live: Vec<String>| {
            ledger.family_shares_repair(
                AREA.into(),
                rival.document.clone(),
                number,
                vec![],
                Some(one.mark.clone()),
                live,
                vec![],
                me.clone(),
            )
        };
        assert_eq!(message(repair(1, vec![entry.digest.clone()])), OLDER_LIST);
        let repaired = repair(2, vec![entry.digest.clone()]).unwrap().unwrap();
        // The rival listed nothing, so nothing of what this device saw stays on it.
        assert!(repaired.kept.is_empty());
        // Every device goes on from it: this one, and one that took the rival.
        let after = ledger
            .family_shares_check(
                AREA.into(),
                Some(repaired.document.clone()),
                Some(3),
                vec![],
                Some(one.mark),
            )
            .unwrap();
        assert_eq!(after.mark, repaired.mark);
        let took = check(2, None).unwrap().mark;
        ledger
            .family_shares_check(AREA.into(), Some(repaired.document), Some(3), vec![], Some(took))
            .unwrap();
    }

    #[test]
    fn a_repair_leaves_out_what_this_device_ended_and_names_it() {
        use crate::groups::family_shares::{FamilyEnd, FamilyListEntry};
        let f = family();
        let ledger = f.ledger(1);
        let me = f.people[0].keys.clone();
        let entry = |at: u8| FamilyListEntry {
            digest: crate::primitives::bytes::encode(&[at; 32]),
            node_id: format!("99999999-9999-4999-8999-99999999999{at}"),
            grantee: "c1c1c1c1-0000-4000-8000-000000000009".into(),
            added_at: 0,
        };
        let list = |entries: Vec<FamilyListEntry>| {
            ledger.family_shares_sign(AREA.into(), None, None, vec![], entries, me.clone(), None).unwrap()
        };
        let (ended, kept, planted) = (entry(1), entry(2), entry(3));
        let one = list(vec![ended.clone(), kept.clone()]);
        // Another version 1, stored over it as document 2.
        let rival = list(vec![ended.clone(), kept.clone(), planted.clone()]);
        let end = |at: &FamilyListEntry, digest: Option<String>| FamilyEnd {
            node_id: at.node_id.clone(),
            grantee: at.grantee.clone(),
            digest,
            ..Default::default()
        };
        let repaired = ledger
            .family_shares_repair(
                AREA.into(),
                rival.document,
                2,
                vec![],
                Some(one.mark),
                vec![ended.digest.clone(), kept.digest.clone()],
                vec![end(&ended, None), end(&kept, Some(planted.digest))],
                me.clone(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(repaired.kept, [kept.digest]);
        assert_eq!(repaired.ended, [FamilyListEntry { added_at: 1, ..ended }]);
    }

    #[test]
    fn a_carrying_walk_seals_listed_shares_and_links_again_and_leaves_out_the_rest() {
        use crate::drive::links::{link_create, link_open, LinkContext};
        use crate::drive::shares::{share_open, ShareContext};
        use crate::groups::family_shares::{
            sign_share_record, write_family_shares, CarryReason, EndedShare, ShareGrantee, ShareRole,
            SignedShareRecord, FAMILY_SHARES_UNCHECKED,
        };
        use crate::groups::rotation_records::{RotatingLink, RotatingShare};
        use crate::primitives::bytes::decode;
        use crate::primitives::signatures::HybridPublicKey;
        let f = family();
        let ledger = f.ledger(1);
        let file = file_node(&f, &key(1), 1, 1, Some(2));
        list(&ledger, &file);
        // Person 2 shares the file with person 5, outside the family, and makes a link; the server
        // adds a share of its own.
        let outsider = Person::new(5);
        let grantee = &outsider;
        let grantee_public = decode("k", &grantee.keys.encryption_public_key, None).unwrap();
        let to_grantee = ShareGrantee::User {
            user_id: grantee.user_id.clone(),
            encryption_public_key: grantee_public.clone(),
            kem_public_key: grantee.kem(),
        };
        const LINK: &str = "c1c1c1c1-0000-4000-8000-000000000001";
        let record = |who: usize, grantee: &ShareGrantee| {
            sign_share_record(
                &f.chain,
                AREA,
                &node(FILE),
                grantee,
                ShareRole::Viewer,
                &f.id(who),
                &f.people[who - 1].keys,
            )
            .unwrap()
        };
        let shared = record(2, &to_grantee);
        let linked = record(2, &ShareGrantee::Link { link_id: LINK.into() });
        let planted = record(1, &to_grantee);
        let entries = [&shared, &linked].map(|r| crate::groups::family_shares::family_list_entry(r).unwrap());
        let (document, _) =
            write_family_shares(&f.chain, AREA, None, &entries, &f.id(2), &f.people[1].keys).unwrap();
        let link_at = |epoch| LinkContext {
            workspace_id: AREA.into(),
            node_id: node(FILE),
            key_epoch: epoch,
            link_id: LINK.into(),
        };
        let made = link_create(link_at(1), key(1), None).unwrap();
        let share = |id: &str, record: &SignedShareRecord| RotatingShare {
            id: id.into(),
            grantee_user_id: grantee.user_id.clone(),
            grantee_public_key: grantee_public.clone(),
            grantee_kem_public_key: Some(grantee.kem()),
            grantee_key_version: None,
            record: Some(record.clone()),
        };
        let shared_node = RotatingNode {
            share_ids: vec!["shared".into(), "planted".into()],
            link_ids: vec![LINK.into()],
            shares: vec![share("shared", &shared), share("planted", &planted)],
            links: vec![RotatingLink {
                id: LINK.into(),
                has_password: false,
                secret_envelope: Some(decode("s", &made.secret_envelope, None).unwrap()),
                kdf_version: Some(crate::drive::links::LINK_KDF_VERSION),
                record: Some(linked.clone()),
            }],
            ..file.clone()
        };
        // The plain walk carries none of them, and neither does a list that does not verify.
        assert_eq!(
            message(ledger.rotate_node(AREA.into(), shared_node.clone(), 2, f.seed(1))),
            SHARED_IN_FAMILY
        );
        let forged = document.replace(
            &f.people[1].keys.ml_dsa_public_key.clone().unwrap(),
            &f.people[0].keys.ml_dsa_public_key.clone().unwrap(),
        );
        // A list that does not verify never stalls the walk: it carries none of them, and the app
        // puts back an empty one this account signs, past the served version.
        let unread = ledger.family_carry(AREA.into(), Some(forged), Some(1), vec![], None).unwrap();
        assert!(unread.unreadable() && unread.mark().is_none());
        let walked = ledger
            .rotate_node_carrying(
                AREA.into(),
                shared_node.clone(),
                2,
                f.people[0].keys.clone(),
                Arc::clone(&unread),
            )
            .unwrap();
        assert!(walked.carried.is_empty() && walked.node.shares.is_empty() && walked.node.links.is_empty());
        assert!(walked.ended.iter().all(|end| end.reason == CarryReason::ListUnreadable));
        assert_eq!(walked.ended.len(), 3);
        ledger.rotate_drop(AREA.into(), vec![node(FILE)]);
        let served =
            crate::groups::family_shares::FamilyDocumentServed { version: 3, envelope: b"junk".to_vec() };
        let fresh = ledger
            .family_shares_replace(AREA.into(), Arc::clone(&unread), Some(served), f.people[0].keys.clone())
            .unwrap()
            .unwrap();
        let checked = ledger
            .family_shares_check(AREA.into(), Some(fresh.document.clone()), Some(4), vec![], None)
            .unwrap();
        assert_eq!(checked.list.as_ref().map(|list| (list.list_version, list.entries.len())), Some((4, 0)));
        assert_eq!(checked.mark, fresh.mark);
        // A mark that holds a version no list could have goes with the new list, never in its way.
        let out_of_reach = crate::groups::family_shares::FamilySharesMark {
            seen: vec![crate::groups::family_shares::SeenList {
                roster_version: 1,
                list_version: (1 << 52) - 1,
                digest: crate::primitives::bytes::encode(&[9u8; 32]),
                records: Some(vec![]),
            }],
            document_version: Some(3),
        };
        let unread =
            ledger.family_carry(AREA.into(), Some("{}".into()), Some(3), vec![], Some(out_of_reach)).unwrap();
        let served =
            crate::groups::family_shares::FamilyDocumentServed { version: 3, envelope: b"junk".to_vec() };
        let past = ledger
            .family_shares_replace(AREA.into(), unread, Some(served), f.people[0].keys.clone())
            .unwrap()
            .unwrap();
        assert_eq!(past.mark.seen.iter().map(|row| row.list_version).collect::<Vec<_>>(), [4]);
        // Outside a key change, an unreadable list is still refused.
        let forged_again = document.replace(
            &f.people[1].keys.ml_dsa_public_key.clone().unwrap(),
            &f.people[0].keys.ml_dsa_public_key.clone().unwrap(),
        );
        assert_eq!(
            message(ledger.family_shares_check(AREA.into(), Some(forged_again), Some(1), vec![], None)),
            FAMILY_SHARES_UNCHECKED
        );
        let carry = ledger.family_carry(AREA.into(), Some(document), Some(1), vec![], None).unwrap();
        // A list that reads needs no replacement, and the walk's mark moves to it.
        assert!(ledger
            .family_shares_replace(AREA.into(), Arc::clone(&carry), None, f.people[0].keys.clone())
            .unwrap()
            .is_none());
        assert_eq!(carry.mark().map(|mark| mark.seen[0].list_version), Some(1));
        // A share the server names by id alone is one nothing can judge.
        let bare = RotatingNode { share_ids: vec!["shared".into(), "unseen".into()], ..shared_node.clone() };
        let refused =
            ledger.rotate_node_carrying(AREA.into(), bare, 2, f.people[0].keys.clone(), Arc::clone(&carry));
        assert_eq!(message(refused), SHARED_IN_FAMILY);
        // One id named for two shares: the listed one would admit the other.
        let twice = RotatingNode {
            share_ids: vec!["shared".into()],
            shares: vec![share("shared", &shared), share("shared", &planted)],
            ..shared_node.clone()
        };
        let refused =
            ledger.rotate_node_carrying(AREA.into(), twice, 2, f.people[0].keys.clone(), Arc::clone(&carry));
        assert_eq!(message(refused), crate::groups::family_shares::DUPLICATE_GRANT);
        // Only the account's own identity walks.
        let other = ledger.rotate_node_carrying(
            AREA.into(),
            shared_node.clone(),
            2,
            f.people[1].keys.clone(),
            Arc::clone(&carry),
        );
        assert_eq!(message(other), NOT_THIS_ACCOUNT);
        let walked = ledger
            .rotate_node_carrying(AREA.into(), shared_node, 2, f.people[0].keys.clone(), carry)
            .unwrap();
        let mut carried = walked.carried.clone();
        carried.sort();
        assert_eq!(carried, ["c1c1c1c1-0000-4000-8000-000000000001", "shared"]);
        assert_eq!(walked.ended, [EndedShare { id: "planted".into(), reason: CarryReason::NotListed }]);
        assert_eq!(walked.from_removed, 0);
        assert_eq!(walked.node.shares.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), ["shared"]);
        assert!(walked.node.unsealable_links.is_empty());
        assert_eq!(ledger.rotate_commit(AREA.into(), vec![node(FILE)]), 1);
        let fresh = ledger.key_at_epoch(AREA.into(), node(FILE), 2).unwrap().to_vec();
        assert_ne!(fresh, key(1));
        // The grantee opens the fresh key from the share, sealed by the walker at the new epoch.
        let walker = &f.people[0].keys;
        let opened = share_open(
            walked.node.shares[0].share_envelope.clone(),
            HybridPublicKey {
                signing_public_key: decode("k", &walker.signing_public_key, None).unwrap(),
                ml_dsa_public_key: decode("k", walker.ml_dsa_public_key.as_ref().unwrap(), None).unwrap(),
            },
            grantee.keys.clone(),
            ShareContext {
                workspace_id: AREA.into(),
                node_id: node(FILE),
                key_epoch: 2,
                grantee_user_id: grantee.user_id.clone(),
                granter_user_id: f.id(1),
            },
        )
        .unwrap();
        assert_eq!(opened, fresh);
        // The walker is not the share's granter (person 2 made it): the node's old key, sealed
        // again by the walker at the old epoch, opens for the grantee under the walker's keys, so
        // what is still under it stays open to them until the walk finishes.
        let previous = walked.node.shares[0].prev_share_envelope.clone().expect("a previous envelope");
        let at_old = ShareContext {
            workspace_id: AREA.into(),
            node_id: node(FILE),
            key_epoch: 1,
            grantee_user_id: grantee.user_id.clone(),
            granter_user_id: f.id(1),
        };
        let walker_keys = HybridPublicKey {
            signing_public_key: decode("k", &walker.signing_public_key, None).unwrap(),
            ml_dsa_public_key: decode("k", walker.ml_dsa_public_key.as_ref().unwrap(), None).unwrap(),
        };
        let opened_old =
            share_open(previous.clone(), walker_keys, grantee.keys.clone(), at_old.clone()).unwrap();
        assert_eq!(opened_old, key(1));
        // Under the maker's keys it does not open: it is the walker's, not a copy of theirs.
        let maker = &f.people[1].keys;
        let maker_keys = HybridPublicKey {
            signing_public_key: decode("k", &maker.signing_public_key, None).unwrap(),
            ml_dsa_public_key: decode("k", maker.ml_dsa_public_key.as_ref().unwrap(), None).unwrap(),
        };
        assert!(share_open(
            previous,
            maker_keys,
            grantee.keys.clone(),
            ShareContext { granter_user_id: f.id(2), ..at_old }
        )
        .is_err());
        // The link's URL is unchanged and opens the fresh key.
        let link = &walked.node.links[0];
        let opened = link_open(
            link_at(2),
            link.link_envelope.clone(),
            decode("s", &made.secret, None).unwrap(),
            None,
            decode("s", &made.link_salt, None).unwrap(),
        )
        .unwrap();
        assert_eq!(opened, fresh);
    }
}
