//! Who a family's members are, as this device keeps them for the next launch
//! (docs/family-fast-open-design.md, 3.1), so an item read from the device
//! ([`AreaLedger::read_device_node`]) can say who wrote it before the server
//! is asked. The kept member list alone can't: it has no names, none of the
//! links between a member's old and new keys, and not which members this
//! person checked.
//!
//! - **what is kept** ([`FamilyPeople`]) is what the last accepted check
//!   judged by: each writer as [`AreaLedger::record_verdict`] takes them, with
//!   this person's pin; this account's own signing keys; the names. Sealed as
//!   the member list record is, in the device store named `people`;
//! - **it speaks only beside what it was kept with**: the same member list,
//!   the same contacts, the same account key. Anything else, and nobody is
//!   open from the device, so every mark waits for the server;
//! - **it never accuses on old knowledge.** A member may have replaced their
//!   keys, or joined, since. So a signature that fits none of the kept keys is
//!   unchecked here ([`AreaLedger::device_verdicts`]), not a bad one;
//! - **nor does it vouch for anyone the list doesn't name**, whoever this
//!   person checked: someone let go of since would read as fine;
//! - **it ends with the check's answer.** An accepted list closes it, a refused
//!   one too, so no mark from the device can stand beside the server's word.
//!
//! For marks and names only. A write, a share, a key change and all else that
//! signs, seals or opens asks the server for its own.
//!
//! The web keeps none of this: it shows no mark until its check has answered.

use crate::account::device_record::{open_bytes, seal_bytes, FamilyGuard, RECORD_UNREADABLE};
use crate::groups::area_ledger::{AreaLedger, NO_CHAIN};
use crate::groups::device_ledger::{covers, GUARD_NOT_KEPT};
use crate::groups::group_trust::{group_pin_check, GroupIntegrity, GroupVerdict, SuccessionCache};
use crate::groups::group_verdicts::{GroupWriter, RecordReader, RecordVerdict, ServedRecord};
use crate::primitives::canonical::uuid;
use crate::primitives::error::{input, CoreError, CoreResult};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// Someone who may have written what a family's folders hold.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FamilyPerson {
    pub writer: GroupWriter,
    /// As the family's page names them; none for someone it doesn't list.
    pub name: Option<String>,
    pub email: Option<String>,
    /// This person's own contact, where their pin says a name.
    pub contact: Option<FamilyContact>,
}

/// A contact's name, and the family it was taken from, if it was.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FamilyContact {
    pub name: String,
    pub email: String,
    pub family: Option<String>,
}

/// A family's writers as an accepted check judged by them.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct FamilyPeople {
    /// This account and its own signing keys.
    pub reader: RecordReader,
    pub people: Vec<FamilyPerson>,
    /// Whether this person vouched for the family; if not, what its member
    /// list vouches for reads as a first-seen contact's work.
    pub checked: bool,
    /// Which contacts these are: anything that changes with the contacts this
    /// device goes by. [`AreaLedger::open_people`] wants the same again.
    pub contacts: String,
}

const PEOPLE: &str = "people";
const FORM: u32 = 1;

#[derive(Serialize, Deserialize)]
struct Kept {
    v: u32,
    /* The digest of the member list they were kept beside. */
    roster: String,
    people: FamilyPeople,
}

/* What a device ledger judges by, once open (area_ledger.rs, `Device`). */
pub(crate) struct DevicePeople {
    pub(crate) reader: RecordReader,
    pub(crate) writers: Vec<GroupWriter>,
    pub(crate) cache: Arc<SuccessionCache>,
}

/*
 * A verdict from keys that may be older than the record: none of them fitting says nothing. Nor does a
 * fitting one of somebody the list doesn't name, as `listed` says.
 */
fn from_device(verdict: GroupIntegrity, listed: bool) -> GroupIntegrity {
    match verdict.verdict {
        GroupVerdict::Unsigned | GroupVerdict::NewerApp => verdict,
        GroupVerdict::BadSignature | GroupVerdict::UnknownSigner => UNCHECKED,
        _ if !listed => UNCHECKED,
        _ => verdict,
    }
}

const UNCHECKED: GroupIntegrity = GroupIntegrity { verdict: GroupVerdict::Unchecked, via: None };

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl AreaLedger {
    /// The family's writers sealed for this device to keep, after an accepted
    /// check, beside its member list record and under the same condition as
    /// [`AreaLedger::keep_area`]: only once the stored `guard` covers the
    /// accepted list ([`GUARD_NOT_KEPT`]). The reader is the unlocked account.
    ///
    /// ```
    /// use hushos_core::*;
    /// # fn main() -> CoreResult<()> {
    /// let ledger = AreaLedger::new();
    /// let (user, signing) = ("00000001-abcd-4abc-8abc-abcdefabcdef".to_string(), signing_public_key(vec![5u8; 32])?);
    /// ledger.open_account(user.clone(), signing.clone(), vec![9u8; 32])?;
    /// let people = FamilyPeople {
    ///     reader: RecordReader { user_id: user, keys: TrustedKeys { current: signing, retired: vec![], seen: false, only_version2: vec![] }, identities: vec![] },
    ///     people: vec![], checked: true, contacts: "7".into(),
    /// };
    /// // Nobody is kept of a family whose member list this session hasn't accepted.
    /// let family = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".to_string();
    /// let kept = ledger.keep_people(family, people, FamilyGuard::Absent);
    /// assert!(kept.unwrap_err().to_string().contains("Check the family’s member list first."));
    /// # Ok(())
    /// # }
    /// ```
    pub fn keep_people(
        &self,
        group_id: String,
        people: FamilyPeople,
        guard: FamilyGuard,
    ) -> CoreResult<String> {
        uuid(&group_id, "group id")?;
        let (account, chain) = self.list_to_keep(&group_id, &people.reader)?;
        let guard = guard.pin()?.ok_or_else(|| input(GUARD_NOT_KEPT))?;
        if !covers(&group_id, &group_pin_check(group_id.clone(), guard.clone())?, &chain)? {
            return Err(input(GUARD_NOT_KEPT));
        }
        let kept = Kept { v: FORM, roster: chain.roster_digest.clone(), people };
        let kept = serde_json::to_vec(&kept).expect("the people are JSON");
        seal_bytes(&account.store_key, &account.user_id, &group_id, PEOPLE, &kept)
    }

    /// The writers this device kept, for the family as it is open from the
    /// device ([`AreaLedger::open_device`] first): what
    /// [`AreaLedger::device_verdicts`] judges by from then on, returned for
    /// their names. Refused, and every mark then waits for the server, unless
    /// they were kept beside the very member list that is open, with the same
    /// `contacts` and by this account with the signing key it has now. Refused
    /// too once this session accepted a list from the server.
    ///
    /// ```
    /// use hushos_core::*;
    /// # fn main() -> CoreResult<()> {
    /// let ledger = AreaLedger::new();
    /// ledger.open_account("00000001-abcd-4abc-8abc-abcdefabcdef".into(), signing_public_key(vec![5u8; 32])?, vec![9u8; 32])?;
    /// // Another account's, a damaged one, or one of a family that isn't open: nobody.
    /// assert!(ledger.open_people("0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".into(), "AA".into(), "7".into()).is_err());
    /// # Ok(())
    /// # }
    /// ```
    pub fn open_people(
        &self,
        group_id: String,
        envelope: String,
        contacts: String,
    ) -> CoreResult<FamilyPeople> {
        uuid(&group_id, "group id")?;
        let account = self.account_for_records()?;
        let kept = open_bytes(&account.store_key, &account.user_id, &group_id, PEOPLE, &envelope)?;
        let kept: Kept =
            serde_json::from_slice(&kept).map_err(|_| CoreError::Sealed(RECORD_UNREADABLE.into()))?;
        if kept.v != FORM || kept.people.contacts != contacts {
            return Err(input(NO_CHAIN));
        }
        let people = DevicePeople {
            reader: kept.people.reader.clone(),
            writers: kept.people.people.iter().map(|person| person.writer.clone()).collect(),
            cache: SuccessionCache::new(),
        };
        self.hold_people(&group_id, &account, &kept.roster, people)?;
        Ok(kept.people)
    }

    /// Who wrote each of `records`, items of one folder read from the device:
    /// [`AreaLedger::record_verdict`] by what was kept, in their order. Read an
    /// item's name first ([`AreaLedger::read_device_node`]): a re-keyed record
    /// is judged with its item's key. A signature that fits none of the kept
    /// keys is unchecked, since its writer may have new ones, and so is any of
    /// somebody the member list doesn't name. Refused while nobody is open from
    /// the device ([`AreaLedger::open_people`]).
    ///
    /// ```
    /// use hushos_core::*;
    /// let ledger = AreaLedger::new();
    /// let (family, folder) = ("0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a", "80558a81-8dfc-8914-8447-0417b55e2ec5");
    /// assert!(ledger.device_verdicts(family.into(), folder.into(), vec![]).is_err());
    /// ```
    pub fn device_verdicts(
        &self,
        group_id: String,
        workspace_id: String,
        records: Vec<ServedRecord>,
    ) -> CoreResult<Vec<RecordVerdict>> {
        // Judged apart from this ledger's lock: signatures take their time, and a close meanwhile lets the
        // device's keys go all the same.
        let (device, judge) = self.device_judge(&group_id, &workspace_id)?;
        records
            .iter()
            .map(|record| {
                let node_key = device.record_key(&workspace_id, record)?;
                let signer = judge.names(record.signer.as_deref());
                Ok(match judge.record(record, node_key.clone()) {
                    RecordVerdict::Signed { verdict } => {
                        RecordVerdict::Signed { verdict: from_device(verdict, signer) }
                    }
                    RecordVerdict::Rekeyed { mut verdict } => {
                        // An origin that doesn't open is held against it on its re-keyer's signature, and theirs is
                        // judged by a kept key: only words that differ from the signed ones, whoever re-keyed it, stand.
                        if verdict.bound == Some(false) {
                            let unnamed = ServedRecord { signer: None, ..record.clone() };
                            if let RecordVerdict::Rekeyed { verdict: alone } =
                                judge.record(&unnamed, node_key)
                            {
                                (verdict.bound, verdict.origin) = (alone.bound, alone.origin);
                            }
                        }
                        if verdict.bound != Some(false) {
                            let writer = record.rekey.as_ref().and_then(|at| at.origin.signer_id.as_deref());
                            verdict.origin = from_device(verdict.origin, judge.names(writer));
                        }
                        verdict.rekeyer = from_device(verdict.rekeyer, signer);
                        RecordVerdict::Rekeyed { verdict }
                    }
                })
            })
            .collect()
    }
}
