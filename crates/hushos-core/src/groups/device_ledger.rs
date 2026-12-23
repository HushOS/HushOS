//! A family read from what this device kept, before the server is asked
//! (docs/family-fast-open-design.md, section 3), the twin of the web worker's
//! `groupKeepArea`, `groupOpenDevice` and `groupReadDevice`
//! (`packages/crypto/src/groups/session-groups.ts`, `device-ledgers.ts`):
//!
//! - **a folder's kept key** ([`AreaLedger::keep_area`]) is sealed under the
//!   device store's key as the member list record is, bound by its associated
//!   data `["hushos/group/device-store",1,userId,groupId,"area-key",
//!   workspaceId,keyVersion]` to the account, the family, the folder and the
//!   key's version. It holds `[u32 header length][header JSON: the folder's id
//!   seed and the family's name][32 key bytes]`;
//! - **the family opened from the device** ([`AreaLedger::open_device`]) is its
//!   kept member list, held to the family guard as acceptance holds a served
//!   one, and every folder whose kept key that list commits to at the version
//!   it is written under now. It lies in a ledger of its own: nothing in it
//!   reaches the session's keys, and no write finds it;
//! - **reading it** ([`AreaLedger::read_device_node`]) gives an item's name and
//!   details, never its key. Every refused list, a wipe, a lock and
//!   [`AreaLedger::close_device`] end it.
//!
//! Nobody is asked to sign anything here, and no key size is assumed: a member
//! list may name people on identity versions 2 and 3 side by side, under a
//! family key of either set. `fixtures/device-ledger-cases.json` holds both
//! languages to the same answers.

use crate::account::device_record::{
    area_context, chain_record_open, guard_after, open_under, seal_under, FamilyGuard, GuardAfter,
    PinHistory, RecordCache, BAD_CACHE, RECORD_UNREADABLE,
};
use crate::drive::drive::{metadata_open, MetadataContext, NodeMetadata};
use crate::groups::area_ledger::{AreaLedger, ServedAccount, ServedNodeKey, NO_CHAIN};
use crate::groups::group_trust::{accept_kept, group_pin_check, pin_after, AcceptedRosters, GroupPin};
use crate::groups::groups::area_write_version;
use crate::primitives::bytes::KEY_BYTES;
use crate::primitives::canonical::uuid;
use crate::primitives::error::{input, CoreError, CoreResult};
use serde_json::{json, Value};
use std::sync::Arc;
use zeroize::Zeroizing;

/// The family guard this device stored doesn't cover the member list the
/// session accepted yet, so no folder key is kept beside it.
pub const GUARD_NOT_KEPT: &str = "This couldn’t be saved here. Free up some space, then try again.";

/// A family folder's key as this device keeps it, sealed: what
/// [`AreaLedger::keep_area`] makes and [`AreaLedger::open_device`] takes.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct KeptArea {
    pub workspace_id: String,
    pub key_version: u64,
    /// base64url.
    pub envelope: String,
}

/// A family folder open from the device, and the family's name as it was when
/// the key was kept, to show until the server is asked.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct DeviceArea {
    pub workspace_id: String,
    pub family: String,
}

/* What a kept key's envelope holds, opened. */
struct Kept {
    id_seed: String,
    family: String,
    key: Zeroizing<Vec<u8>>,
}

fn kept_bytes(id_seed: &str, family: &str, key: &[u8]) -> CoreResult<Zeroizing<Vec<u8>>> {
    let header = json!({ "idSeed": id_seed, "family": family }).to_string();
    let length = u32::try_from(header.len()).map_err(|_| input("Invalid family name."))?;
    let mut out = Zeroizing::new(Vec::with_capacity(4 + header.len() + key.len()));
    out.extend_from_slice(&length.to_be_bytes());
    out.extend_from_slice(header.as_bytes());
    out.extend_from_slice(key);
    Ok(out)
}

fn kept_of(bytes: &[u8]) -> CoreResult<Kept> {
    let unreadable = || CoreError::Sealed(RECORD_UNREADABLE.into());
    let (length, rest) = bytes.split_first_chunk::<4>().ok_or_else(unreadable)?;
    let length = usize::try_from(u32::from_be_bytes(*length)).map_err(|_| unreadable())?;
    if rest.len().checked_sub(KEY_BYTES) != Some(length) {
        return Err(unreadable());
    }
    let (header, key) = rest.split_at(length);
    let header: Value = serde_json::from_slice(header).map_err(|_| unreadable())?;
    let text = |name: &str| header.get(name).and_then(Value::as_str).map(str::to_string);
    let (Some(id_seed), Some(family)) = (text("idSeed"), text("family")) else {
        return Err(unreadable());
    };
    Ok(Kept { id_seed, family, key: Zeroizing::new(key.to_vec()) })
}

/* Whether the stored guard has reached the list: its roster and its family key, digests included. */
pub(crate) fn covers(group_id: &str, guard: &GroupPin, chain: &Arc<AcceptedRosters>) -> CoreResult<bool> {
    let pin = pin_after(vec![], Arc::clone(chain), guard.checked_at.clone())?;
    let after = guard_after(group_id, Some(guard), &pin, PinHistory::of(chain)?, vec![])?;
    Ok(after == GuardAfter::Covered)
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl AreaLedger {
    /// A family folder's key as this session opened it from the server, sealed
    /// for this device to keep, so [`AreaLedger::open_device`] can read the
    /// folder at the next launch. Only at the version the committed member list
    /// has now, and only once the stored `guard` covers that list: what is kept
    /// is read against the guard, so it is never ahead of it
    /// ([`GUARD_NOT_KEPT`]). `family` is the family's name, sealed with it.
    ///
    /// ```
    /// use hushos_core::*;
    /// # fn main() -> CoreResult<()> {
    /// let ledger = AreaLedger::new();
    /// let family = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".to_string();
    /// let folder = "80558a81-8dfc-8914-8447-0417b55e2ec5".to_string();
    /// ledger.open_account("00000001-abcd-4abc-8abc-abcdefabcdef".into(), signing_public_key(vec![5u8; 32])?, vec![9u8; 32])?;
    /// // Nothing is kept of a family whose member list this session hasn't accepted.
    /// let kept = ledger.keep_area(family, folder, "Lindqvist".into(), FamilyGuard::Absent);
    /// assert!(kept.unwrap_err().to_string().contains("Check the family’s member list first."));
    /// # Ok(())
    /// # }
    /// ```
    pub fn keep_area(
        &self,
        group_id: String,
        workspace_id: String,
        family: String,
        guard: FamilyGuard,
    ) -> CoreResult<KeptArea> {
        uuid(&group_id, "group id")?;
        uuid(&workspace_id, "workspace id")?;
        let area = self.area_to_keep(&group_id, &workspace_id)?;
        let guard = guard.pin()?.ok_or_else(|| input(GUARD_NOT_KEPT))?;
        if !covers(&group_id, &group_pin_check(group_id.clone(), guard.clone())?, &area.chain)? {
            return Err(input(GUARD_NOT_KEPT));
        }
        let context = area_context(&area.user_id, &group_id, &workspace_id, area.version)?;
        let envelope =
            seal_under(&area.store_key, &context, &kept_bytes(&area.id_seed, &family, &area.key)?)?;
        Ok(KeptArea { workspace_id, key_version: area.version, envelope })
    }

    /// The family opened from what this device kept, to be read with nothing
    /// served: its member list `record` (as [`AreaLedger::accept_served`] sealed
    /// it) and the kept keys of its folders. Returns the folders that opened;
    /// one whose key the list doesn't commit to now is left out.
    ///
    /// Refused whole, and the family then waits for the server as it always
    /// did, unless the list agrees with the family `guard` and with the
    /// record's own pin and reaches both, and has this account as a member now.
    /// A folder opens only with the key everyone has now, never one below the
    /// guard's, and only where the list says which top folder goes with it.
    /// Refused too once the server's list was, until a list is accepted again.
    ///
    /// Whatever was open of the family from before is let go of first, also
    /// when this is refused. Settings and the identity aren't needed.
    ///
    /// ```
    /// use hushos_core::*;
    /// # fn main() -> CoreResult<()> {
    /// let ledger = AreaLedger::new();
    /// ledger.open_account("00000001-abcd-4abc-8abc-abcdefabcdef".into(), signing_public_key(vec![5u8; 32])?, vec![9u8; 32])?;
    /// let family = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".to_string();
    /// // Without a guard, or with one that can't be read, nothing says how far the list has to reach.
    /// assert!(ledger.open_device(family.clone(), "AA".into(), FamilyGuard::Absent, vec![]).is_err());
    /// assert!(ledger.open_device(family, "AA".into(), FamilyGuard::Unreadable, vec![]).is_err());
    /// # Ok(())
    /// # }
    /// ```
    pub fn open_device(
        &self,
        group_id: String,
        record: String,
        guard: FamilyGuard,
        areas: Vec<KeptArea>,
    ) -> CoreResult<Vec<DeviceArea>> {
        uuid(&group_id, "group id")?;
        let begun = self.begin_device(&group_id)?;
        let guard = guard.pin()?.ok_or_else(|| input(NO_CHAIN))?;
        let guard = group_pin_check(group_id.clone(), guard.clone())?;
        let account = &begun.account;
        let record = chain_record_open(&account.store_key, &account.user_id, &group_id, &record)?
            .ok_or_else(|| CoreError::Sealed(RECORD_UNREADABLE.into()))?;
        let cache = match record.cache {
            RecordCache::Held(cache) => *cache,
            RecordCache::None => return Err(input(NO_CHAIN)),
            RecordCache::Refused { .. } => return Err(input(BAD_CACHE)),
        };
        let pins = [guard.clone()].into_iter().chain(record.pin?).collect();
        let chain = Arc::new(accept_kept(&group_id, cache, pins)?);
        if !chain.roster.entry(&account.user_id).is_some_and(|entry| entry.active_with(None)) {
            return Err(input(NO_CHAIN));
        }
        let device = AreaLedger::new();
        device.commit(Arc::clone(&chain))?;
        let opened = areas
            .into_iter()
            .filter_map(|kept| {
                let family = open_kept(&device, account, &chain, &guard, &kept).ok()?;
                Some(DeviceArea { workspace_id: kept.workspace_id, family })
            })
            .collect();
        self.hold_device(&group_id, &begun, device)?;
        Ok(opened)
    }

    /// One item of a family open from the device ([`AreaLedger::open_device`]):
    /// its name and details, opened under the folder's kept key alone, as
    /// [`AreaLedger::open_listed_node`] opens a listed one (the folder it is in
    /// first; a top folder only when the member list commits to it). Its key
    /// stays here, so nothing can be written, shared or downloaded with it.
    ///
    /// ```
    /// use hushos_core::*;
    /// let ledger = AreaLedger::new();
    /// let node = ServedNodeKey {
    ///     node_id: "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e".into(),
    ///     parent_id: "80558a81-8dfc-8914-8447-0417b55e2ec5".into(),
    ///     parent_key_epoch: 1, key_epoch: 1, key_envelope: vec![0; 72],
    ///     prev_key_envelope: None, prev_key_epoch: None, prev_parent_key_epoch: None,
    /// };
    /// let family = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".to_string();
    /// let read = ledger.read_device_node(family, node.parent_id.clone(), node, 1, vec![0; 60]);
    /// assert!(read.unwrap_err().to_string().contains(DEVICE_CLOSED));
    /// ```
    pub fn read_device_node(
        &self,
        group_id: String,
        workspace_id: String,
        node: ServedNodeKey,
        metadata_version: u64,
        metadata_envelope: Vec<u8>,
    ) -> CoreResult<NodeMetadata> {
        self.read_device(&group_id, |device| {
            let node_id = node.node_id.clone();
            let key = device.open_listed_node(workspace_id.clone(), node)?;
            let context = MetadataContext { workspace_id, node_id, metadata_version };
            metadata_open(context, key.to_vec(), metadata_envelope)
        })
    }

    /// What [`AreaLedger::open_device`] opened is let go of: one folder, or the
    /// family. An opening still going on holds nothing when it ends.
    pub fn close_device(&self, group_id: String, workspace_id: Option<String>) {
        self.drop_device(&group_id, workspace_id.as_deref());
    }
}

/* A folder opened into `device` by its kept key; the family's name. */
fn open_kept(
    device: &AreaLedger,
    account: &ServedAccount,
    chain: &Arc<AcceptedRosters>,
    guard: &GroupPin,
    kept: &KeptArea,
) -> CoreResult<String> {
    let workspace_id = uuid(&kept.workspace_id, "workspace id")?.to_string();
    let refused = || input(NO_CHAIN);
    let version = area_write_version(Arc::clone(chain), workspace_id.clone()).ok_or_else(refused)?;
    let root = chain.area_roots.get(&workspace_id).and_then(|roots| roots.last()).cloned().flatten();
    // The key everyone has now, never below the one this device last vouched for, and only where the
    // member list says which top folder goes with it.
    if kept.key_version != version
        || version < guard.areas.get(&workspace_id).copied().unwrap_or(0)
        || root.is_none()
    {
        return Err(refused());
    }
    let context = area_context(&account.user_id, &chain.group_id, &workspace_id, version)?;
    let area = kept_of(&open_under(&account.store_key, &context, &kept.envelope)?)?;
    let group_id = chain.group_id.clone();
    device.open_area_in(group_id, workspace_id, area.id_seed, version, area.key, version, None)?;
    Ok(area.family)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::groups::area_ledger::DEVICE_CLOSED;

    const GROUP: &str = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a";
    const OTHER_GROUP: &str = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";
    const FOLDER: &str = "80558a81-8dfc-8914-8447-0417b55e2ec5";

    fn unlocked(user: &str) -> Arc<AreaLedger> {
        let ledger = AreaLedger::new();
        unlock(&ledger, user);
        ledger
    }

    fn unlock(ledger: &AreaLedger, user: &str) {
        let signing = crate::primitives::signatures::signing_public_key_of(&[5; 32]).unwrap();
        let user = format!("{user}-abcd-4abc-8abc-abcdefabcdef");
        ledger.open_account(user, signing, vec![9; 32]).unwrap();
    }

    fn is_open(ledger: &AreaLedger) -> bool {
        ledger.read_device(GROUP, |_| Ok(())).is_ok()
    }

    /* Phones refuse, wipe and lock on other threads than the one that opens. */
    #[test]
    fn an_opening_that_a_refusal_a_wipe_or_a_lock_overtook_opens_nothing() {
        type Meanwhile = fn(&AreaLedger);
        let ends: [(&str, Meanwhile); 7] = [
            ("the family's list was refused", |ledger| ledger.uncommit(GROUP.into(), false)),
            ("the family's list was a fork", |ledger| ledger.uncommit(GROUP.into(), true)),
            ("the family was wiped", |ledger| {
                ledger
                    .forget_group(GROUP.into(), FamilyGuard::Absent, "2026-12-23T00:00:00.000Z".into())
                    .unwrap();
            }),
            ("the app let go of it", |ledger| ledger.close_device(GROUP.into(), None)),
            ("the app let go of a folder of it", |ledger| {
                ledger.close_device(GROUP.into(), Some(FOLDER.into()))
            }),
            ("the account was locked", |ledger| {
                ledger.clear();
                unlock(ledger, "00000001");
            }),
            ("another account was opened", |ledger| unlock(ledger, "00000002")),
        ];
        for (name, meanwhile) in ends {
            let ledger = unlocked("00000001");
            let begun = ledger.begin_device(GROUP).unwrap();
            meanwhile(&ledger);
            assert!(ledger.hold_device(GROUP, &begun, AreaLedger::new()).is_err(), "{name}");
            assert!(!is_open(&ledger), "{name}");
        }
        // Another family's end is not this one's.
        let ledger = unlocked("00000001");
        let begun = ledger.begin_device(GROUP).unwrap();
        ledger.uncommit(OTHER_GROUP.into(), true);
        ledger.hold_device(GROUP, &begun, AreaLedger::new()).unwrap();
        assert!(is_open(&ledger));
    }

    #[test]
    fn of_two_openings_only_the_later_one_is_held() {
        let ledger = unlocked("00000001");
        let first = ledger.begin_device(GROUP).unwrap();
        let second = ledger.begin_device(GROUP).unwrap();
        let refused = ledger.hold_device(GROUP, &first, AreaLedger::new()).unwrap_err();
        assert!(refused.to_string().contains(DEVICE_CLOSED));
        ledger.hold_device(GROUP, &second, AreaLedger::new()).unwrap();
        assert!(is_open(&ledger));
    }

    #[test]
    fn a_family_whose_last_list_was_refused_is_not_opened_from_the_device() {
        for fork in [true, false] {
            let ledger = unlocked("00000001");
            ledger.uncommit(GROUP.into(), fork);
            assert!(ledger.begin_device(GROUP).is_err(), "fork: {fork}");
            assert!(ledger.begin_device(OTHER_GROUP).is_ok(), "another family's, fork: {fork}");
            // A wipe accepts no list, so it ends nothing; a lock ends the session that saw the refusal.
            let at = "2026-12-23T00:00:00.000Z".to_string();
            ledger.forget_group(GROUP.into(), FamilyGuard::Absent, at).unwrap();
            assert!(ledger.begin_device(GROUP).is_err(), "wiped, fork: {fork}");
            ledger.clear();
            unlock(&ledger, "00000001");
            assert!(ledger.begin_device(GROUP).is_ok(), "fork: {fork}");
        }
    }
}
