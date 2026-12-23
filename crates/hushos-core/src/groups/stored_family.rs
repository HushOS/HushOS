//! What this device keeps of where the account stands with a family, for the
//! next launch (docs/family-fast-open-design.md, 3.1), the twin of the web's
//! `kept-state.ts` and the state written after a check (`keepState` in
//! `apps/web/src/lib/groups/sync.ts`):
//!
//! - **the row** ([`StoredFamily`]) is what the app stores, whole and unread: the
//!   state, sealed as the member list record is (the device store named
//!   `states`), the ids of the family's folders in the clear, for deleting
//!   their copies while the account is locked, and the folders' sealed keys;
//! - **a change** ([`AreaLedger::change_family`]) is made here, from the row as
//!   it stands to the next one. The app reads, asks and writes under one lock,
//!   and writes before it does what follows from the change;
//! - **the keys go with the state.** Each change after which nothing of the
//!   family may show leaves none in the row, so there is one write to lose and
//!   not two.
//!
//! What sealing can't catch is an older row put back whole. The family guard
//! catches that when the family is opened, and the sync after it.

use crate::account::device_record::{open_bytes, seal_bytes};
use crate::groups::area_ledger::{AreaLedger, FamilyNow, ServedAccount};
use crate::groups::device_ledger::KeptArea;
use crate::primitives::canonical::uuid;
use crate::primitives::error::CoreResult;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// What the app stores of one family beside its member list record. It writes
/// the row as it gets it and reads nothing from it but `folders`, and that only
/// to delete their copies.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct StoredFamily {
    /// base64url. None: nothing of the family may show until a check is accepted.
    pub envelope: Option<String>,
    pub folders: Vec<String>,
    pub keys: Vec<KeptArea>,
}

/// What happened to a family, as far as what is kept of it goes.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum FamilyChange {
    /// A check of it was accepted, its folders were opened and the settings pin
    /// is settled. What the member list says is taken from the ledger. `known`:
    /// folders the settings pin names, for a device that kept no state yet; one
    /// that was never this family's counts for nothing.
    ///
    /// It doesn't end a leave: the check may have begun before the leave was
    /// sent, and the server take it all the same.
    Accepted { known: Vec<String> },
    /// The server showed another history than the one checked.
    Suspended,
    /// This account left it or was removed, and what is kept is about to go.
    Removed,
    /// A leave is about to be sent.
    Leaving,
    /// The server refused the leave, or a check begun after the leave ended
    /// without an answer still has this account in the family.
    Stays,
    /// The copies of these folders, deleted from the family, are gone.
    Cleared { workspace_ids: Vec<String> },
}

/// What a kept row says. Nothing of the family is drawn from the device but the
/// folders of `shows`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FamilyStanding {
    /// Its cleanup hasn't finished.
    pub removed: bool,
    pub suspended: bool,
    pub leaving: bool,
    /// The kept keys for [`AreaLedger::open_device`].
    pub shows: Vec<KeptArea>,
    /// Folders deleted from the family whose copies here still have to go.
    pub retired: Vec<String>,
}

const STATES: &str = "states";

/* The state as the web writes it: the same words, so either could read the other's. */
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct State {
    membership: Membership,
    trust: Trust,
    leaving: bool,
    folders: BTreeMap<String, Folder>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Membership {
    Member,
    Removed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Trust {
    Ok,
    Suspended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Folder {
    Open,
    Retired,
}

impl State {
    fn may_show(&self) -> bool {
        self.membership == Membership::Member && self.trust == Trust::Ok && !self.leaving
    }

    fn shows(&self, workspace_id: &str) -> bool {
        self.may_show() && self.folders.get(workspace_id) == Some(&Folder::Open)
    }

    /* The row that says this, with those of `keys` whose folder it lets show. */
    fn row(&self, account: &ServedAccount, group_id: &str, keys: Vec<KeptArea>) -> CoreResult<StoredFamily> {
        let value = serde_json::to_vec(self).expect("a state is JSON");
        let envelope = seal_bytes(&account.store_key, &account.user_id, group_id, STATES, &value)?;
        Ok(StoredFamily {
            envelope: Some(envelope),
            folders: self.folders.keys().cloned().collect(),
            keys: keys.into_iter().filter(|key| self.shows(&key.workspace_id)).collect(),
        })
    }
}

/* What the row says; none when it says nothing, or nothing this account sealed for this family. */
fn state_in(account: &ServedAccount, group_id: &str, row: &StoredFamily) -> Option<State> {
    let envelope = row.envelope.as_ref()?;
    let value = open_bytes(&account.store_key, &account.user_id, group_id, STATES, envelope).ok()?;
    serde_json::from_slice(&value).ok()
}

/*
 * The state an accepted check leaves. A folder counts once its key opened here, now or before (`had`: those of the
 * state, or of a row whose state doesn't open). One the member list says was deleted from the family has its copy here
 * go, also when only the settings pin names it. One the list never had is no folder of this family's, whoever named it,
 * and nothing is said of it.
 */
fn accepted(now: &FamilyNow, before: Option<&State>, had: &[String], known: &[String]) -> State {
    let had: BTreeSet<String> = match before {
        Some(state) => state.folders.keys().cloned().collect(),
        None => had.iter().map(|id| id.to_lowercase()).collect(),
    };
    let known = known.iter().filter(|_| before.is_none()).map(|id| id.to_lowercase());
    let mut folders: BTreeMap<String, Folder> = (known.chain(had.iter().cloned()))
        .filter(|id| now.retired.contains(id))
        .map(|id| (id, Folder::Retired))
        .collect();
    let open = had.into_iter().filter(|id| now.listed.contains(id));
    folders.extend(open.chain(now.opened.keys().cloned()).map(|id| (id, Folder::Open)));
    let membership = if now.member { Membership::Member } else { Membership::Removed };
    State { membership, trust: Trust::Ok, leaving: before.is_some_and(|state| state.leaving), folders }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl AreaLedger {
    /// The row to store after `change`, from the one stored now (none: nothing
    /// is kept of the family). None: the stored one stays as it is.
    ///
    /// A change that ends the showing works on a locked account too: the sealed
    /// state goes then, with the keys, which also says that nothing may show.
    /// The others are refused while it is locked, and an accepted check's also
    /// when the ledger holds no accepted list of the family, or refused one
    /// since.
    ///
    /// ```
    /// use hushos_core::*;
    /// # fn main() -> CoreResult<()> {
    /// let ledger = AreaLedger::new();
    /// let family = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".to_string();
    /// let row = StoredFamily { envelope: Some("AA".into()), folders: vec!["f".into()], keys: vec![] };
    /// // Locked: closed all the same, with the folders still known.
    /// let closed = ledger.change_family(family.clone(), Some(row), FamilyChange::Removed)?.unwrap();
    /// assert_eq!((closed.envelope, closed.folders), (None, vec!["f".to_string()]));
    /// // Nothing is written of a family no check of which was accepted.
    /// assert!(ledger.change_family(family, None, FamilyChange::Accepted { known: vec![] }).is_err());
    /// # Ok(())
    /// # }
    /// ```
    pub fn change_family(
        &self,
        group_id: String,
        kept: Option<StoredFamily>,
        change: FamilyChange,
    ) -> CoreResult<Option<StoredFamily>> {
        uuid(&group_id, "group id")?;
        if let FamilyChange::Accepted { known } = change {
            let now = self.family_now(&group_id)?;
            let before = kept.as_ref().and_then(|row| state_in(&now.account, &group_id, row));
            let row = kept.unwrap_or(StoredFamily { envelope: None, folders: vec![], keys: vec![] });
            // Only the keys this check opened again: another is not one the family's keys stand at now.
            let keys = row
                .keys
                .into_iter()
                .filter(|key| now.opened.get(&key.workspace_id) == Some(&key.key_version));
            // A row sealed under an earlier account key, or closed while locked: its folders are checked again.
            return accepted(&now, before.as_ref(), &row.folders, &known)
                .row(&now.account, &group_id, keys.collect())
                .map(Some);
        }
        let Some(row) = kept else { return Ok(None) };
        let account = self.served_account();
        let state = account.as_ref().and_then(|account| state_in(account, &group_id, &row));
        let closes =
            matches!(change, FamilyChange::Suspended | FamilyChange::Removed | FamilyChange::Leaving);
        let (Some(account), Some(mut state)) = (account, state) else {
            if closes {
                return Ok(Some(StoredFamily { envelope: None, folders: row.folders, keys: vec![] }));
            }
            // Locked, or a row that says nothing: the next accepted check writes it anew.
            return self.account_for_records().map(|_| None);
        };
        match change {
            FamilyChange::Accepted { .. } => unreachable!("answered above"),
            FamilyChange::Suspended => state.trust = Trust::Suspended,
            FamilyChange::Removed => state.membership = Membership::Removed,
            FamilyChange::Leaving => state.leaving = true,
            FamilyChange::Stays => state.leaving = false,
            // Only what was deleted from the family: a folder still in it isn't cleared by its id.
            FamilyChange::Cleared { workspace_ids } => state.folders.retain(|id, folder| {
                *folder == Folder::Open || !workspace_ids.iter().any(|gone| gone.eq_ignore_ascii_case(id))
            }),
        }
        state.row(&account, &group_id, row.keys).map(Some)
    }

    /// What the stored row says of the family; none where it says nothing this
    /// account sealed, and then nothing shows. Whether a cleanup is owed is then
    /// told by the member list record, which goes last in every cleanup: the
    /// server is asked about a family whose record is still here. Refused on a
    /// locked account.
    pub fn family_standing(
        &self,
        group_id: String,
        kept: StoredFamily,
    ) -> CoreResult<Option<FamilyStanding>> {
        uuid(&group_id, "group id")?;
        let account = self.account_for_records()?;
        Ok(state_in(&account, &group_id, &kept).map(|state| FamilyStanding {
            removed: state.membership == Membership::Removed,
            suspended: state.trust == Trust::Suspended,
            leaving: state.leaving,
            shows: kept.keys.into_iter().filter(|key| state.shows(&key.workspace_id)).collect(),
            retired: (state.folders.into_iter())
                .filter_map(|(id, folder)| (folder == Folder::Retired).then_some(id))
                .collect(),
        }))
    }
}
