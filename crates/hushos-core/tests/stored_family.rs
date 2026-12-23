//! Where the account stands with a family, as this device keeps it for the
//! next launch, over the lists of `fixtures/device-ledger-cases.json`: 4 has
//! everybody and both folders, 5 deleted Photos, 6 let Kim, this account, go.

mod common;
#[path = "common/device_ledger.rs"]
mod device_ledger;

use common::groups::*;
use device_ledger::*;
use hushos_core::*;
use serde_json::Value;
use std::sync::Arc;

const FILES: &str = "80558a81-8dfc-8914-8447-0417b55e2ec5";
const PHOTOS: &str = "24fc87b4-0743-82c0-bec7-d54b04bea48b";

struct Phone {
    shared: Value,
    ledger: Arc<AreaLedger>,
    row: Option<StoredFamily>,
}

impl Phone {
    fn new() -> Phone {
        let shared = cases();
        let ledger = launched(&shared);
        Phone { shared, ledger, row: None }
    }

    fn group(&self) -> String {
        s(&self.shared, "groupId")
    }

    /* The family's first `list` lists accepted, and `opened` opened with the server's keys. */
    fn check(&self, list: usize, opened: &[(&str, u64)]) -> String {
        let record = serve(&self.ledger, &self.shared, list, &self.guard(1)).unwrap();
        for (folder, version) in opened {
            let areas = self.shared["served"]["areas"].as_array().unwrap();
            let area = areas.iter().find(|area| s(area, "workspaceId") == *folder).unwrap();
            let key = s(&serde_json::json!({ "key": area["keys"][*version as usize - 1] }), "key");
            let key = base64url_decode(key).unwrap();
            self.ledger
                .open_area(self.group(), folder.to_string(), s(area, "idSeed"), *version, key, *version)
                .unwrap();
        }
        record
    }

    fn guard(&self, list: usize) -> GroupPin {
        guard_of(&self.shared["guards"][format!("list {list}")])
    }

    fn change(&mut self, change: FamilyChange) {
        if let Some(row) = self.ledger.change_family(self.group(), self.row.clone(), change).unwrap() {
            self.row = Some(row);
        }
    }

    /* An accepted check that opened both folders, and their keys kept beside the state. */
    fn checked(list: usize) -> Phone {
        let mut phone = Phone::new();
        phone.check(list, &[(FILES, 2), (PHOTOS, 1)]);
        phone.change(FamilyChange::Accepted { known: vec![] });
        phone.row.as_mut().unwrap().keys =
            keep_all(&phone.ledger, &phone.shared, &phone.guard(list)).unwrap();
        phone
    }

    fn standing(&self) -> Option<FamilyStanding> {
        self.ledger.family_standing(self.group(), self.row.clone().unwrap()).unwrap()
    }

    fn shows(&self) -> Vec<String> {
        ids(&self.standing().unwrap().shows)
    }
}

fn ids(keys: &[KeptArea]) -> Vec<String> {
    let mut ids: Vec<String> = keys.iter().map(|key| key.workspace_id.clone()).collect();
    ids.sort();
    ids
}

#[test]
fn the_next_launch_shows_the_folders_the_last_check_opened() {
    let phone = Phone::checked(4);
    assert_eq!(phone.shows(), [PHOTOS, FILES]);
    let (next, group) = (launched(&phone.shared), phone.group());
    let standing = next.family_standing(group.clone(), phone.row.clone().unwrap()).unwrap().unwrap();
    let record = accepted(&phone.shared, 4).1;
    let guard = FamilyGuard::Held { pin: phone.guard(4) };
    assert_eq!(next.open_device(group, record, guard, standing.shows).unwrap().len(), 2);
}

#[test]
fn each_end_takes_the_keys_with_it_on_a_locked_account_too_and_the_folders_stay_known() {
    for end in [FamilyChange::Suspended, FamilyChange::Removed, FamilyChange::Leaving] {
        for locked in [false, true] {
            let mut phone = Phone::checked(4);
            if locked {
                phone.ledger.clear();
            }
            phone.change(end.clone());
            let row = phone.row.clone().unwrap();
            assert!(row.keys.is_empty(), "{end:?}, locked: {locked}");
            assert_eq!(row.folders.len(), 2, "{end:?}, locked: {locked}");
            assert_eq!(row.envelope.is_none(), locked, "{end:?}");
            if !locked {
                let standing = phone.standing().unwrap();
                let said = [standing.suspended, standing.removed, standing.leaving];
                assert_eq!(said.iter().filter(|said| **said).count(), 1, "{end:?}: {standing:?}");
            }
            // A key somebody puts back beside it shows nothing either.
            let kept = Phone::checked(4).row.unwrap().keys;
            let ledger = launched(&phone.shared);
            let row = StoredFamily { keys: kept, ..row };
            let standing = ledger.family_standing(phone.group(), row).unwrap();
            assert!(standing.is_none_or(|standing| standing.shows.is_empty()), "{end:?}, locked: {locked}");
        }
    }
}

#[test]
fn only_a_later_accepted_check_ends_a_refusal_and_a_leave_the_server_refused_ends_at_once() {
    let mut phone = Phone::checked(4);
    phone.change(FamilyChange::Suspended);
    phone.change(FamilyChange::Leaving);
    phone.change(FamilyChange::Stays);
    let standing = phone.standing().unwrap();
    assert!(standing.suspended && !standing.leaving);
    phone.check(4, &[(FILES, 2), (PHOTOS, 1)]);
    phone.change(FamilyChange::Accepted { known: vec![] });
    let standing = phone.standing().unwrap();
    assert!(!standing.suspended && !standing.removed && !standing.leaving);
    // The keys went with the refusal: the folders show once they are kept again.
    assert!(standing.shows.is_empty());
}

/* The check began before the leave was sent and ends after: the server may take the leave yet. */
#[test]
fn a_check_that_ends_while_a_leave_is_out_leaves_the_family_hidden_until_the_leave_is_settled() {
    let mut phone = Phone::checked(4);
    let keys = phone.row.clone().unwrap().keys;
    phone.change(FamilyChange::Leaving);
    phone.change(FamilyChange::Accepted { known: vec![] });
    phone.row.as_mut().unwrap().keys = keys.clone();
    let standing = phone.standing().unwrap();
    assert!(standing.leaving && standing.shows.is_empty());
    phone.change(FamilyChange::Accepted { known: vec![] });
    assert!(phone.row.as_ref().unwrap().keys.is_empty());
    phone.change(FamilyChange::Stays);
    phone.row.as_mut().unwrap().keys = keys;
    assert_eq!(phone.shows(), [PHOTOS, FILES]);
}

#[test]
fn a_check_that_ends_after_the_family_was_refused_writes_nothing() {
    // Another history than the guard's, and one that stops before it.
    for (list, guard) in [(4, "list 3, another history"), (5, "list 6")] {
        let mut phone = Phone::checked(4);
        let guard = guard_of(&phone.shared["guards"][guard]);
        assert!(serve(&phone.ledger, &phone.shared, list, &guard).is_err());
        phone.change(FamilyChange::Suspended);
        let late = FamilyChange::Accepted { known: vec![] };
        assert!(phone.ledger.change_family(phone.group(), phone.row.clone(), late).is_err(), "{list}");
        assert!(phone.standing().unwrap().suspended, "{list}");
    }
}

#[test]
fn a_folder_deleted_from_the_family_stops_showing_and_stays_known_until_its_copy_has_gone() {
    let mut phone = Phone::checked(4);
    phone.check(5, &[(FILES, 2)]);
    phone.change(FamilyChange::Accepted { known: vec![] });
    assert_eq!(phone.shows(), [FILES]);
    assert_eq!(phone.standing().unwrap().retired, [PHOTOS]);
    assert_eq!(phone.row.as_ref().unwrap().folders, [PHOTOS, FILES]);
    // A folder still in the family isn't cleared by naming it.
    phone.change(FamilyChange::Cleared { workspace_ids: vec![PHOTOS.to_uppercase(), FILES.into()] });
    assert_eq!(phone.shows(), [FILES]);
    assert_eq!(phone.row.as_ref().unwrap().folders, [FILES]);
    assert!(phone.standing().unwrap().retired.is_empty());
}

#[test]
fn a_list_this_account_is_no_longer_on_shows_nothing() {
    let mut phone = Phone::checked(4);
    phone.check(6, &[]);
    phone.change(FamilyChange::Accepted { known: vec![] });
    assert!(phone.standing().unwrap().removed);
    assert!(phone.row.unwrap().keys.is_empty());
}

#[test]
fn a_key_from_before_a_key_change_goes_with_the_check_that_opened_the_new_one() {
    let mut phone = Phone::new();
    phone.check(1, &[(FILES, 1), (PHOTOS, 1)]);
    phone.change(FamilyChange::Accepted { known: vec![] });
    phone.row.as_mut().unwrap().keys = keep_all(&phone.ledger, &phone.shared, &phone.guard(1)).unwrap();
    assert_eq!(phone.shows(), [PHOTOS, FILES]);
    phone.check(3, &[(FILES, 2)]);
    phone.change(FamilyChange::Accepted { known: vec![] });
    assert_eq!(phone.shows(), [PHOTOS]);
}

/*
 * The settings pin, or a row whose state doesn't open, names folders this device can't vouch for any more: one of
 * another family or of the drive among them loses nothing by it.
 */
#[test]
fn a_folder_named_from_elsewhere_loses_its_copy_only_if_this_family_deleted_it() {
    const ELSEWHERE: &str = "0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c";
    for unreadable in [false, true] {
        let mut phone = Phone::new();
        phone.check(5, &[]);
        let known = vec![FILES.to_string(), PHOTOS.to_uppercase(), ELSEWHERE.to_string()];
        let row = StoredFamily { envelope: Some("AA".into()), folders: known.clone(), keys: vec![] };
        phone.row = unreadable.then_some(row);
        phone.change(FamilyChange::Accepted { known: if unreadable { vec![] } else { known } });
        // One this device had stays known for a cleanup; one the pin alone names counts once it opens here.
        let folders: &[&str] = if unreadable { &[PHOTOS, FILES] } else { &[PHOTOS] };
        assert_eq!(phone.row.as_ref().unwrap().folders, folders, "unreadable: {unreadable}");
        assert_eq!(phone.standing().unwrap().retired, [PHOTOS], "unreadable: {unreadable}");
        assert!(phone.shows().is_empty(), "unreadable: {unreadable}");
    }
}

#[test]
fn a_row_of_another_account_another_family_or_a_changed_one_says_nothing() {
    let phone = Phone::checked(4);
    let row = phone.row.clone().unwrap();
    let says = |ledger: &AreaLedger, group: &str, row: &StoredFamily| {
        ledger.family_standing(group.into(), row.clone()).unwrap().is_some()
    };
    assert!(says(&phone.ledger, &phone.group(), &row));
    let other = AreaLedger::new();
    let (account, root) = (&phone.shared["account"], b(&phone.shared["account"], "root"));
    let signing = b(account, "signingPublicKey");
    other.open_account("00000009-abcd-4abc-8abc-abcdefabcdef".into(), signing.clone(), root).unwrap();
    assert!(!says(&other, &phone.group(), &row));
    // The same account after its key was changed.
    other.clear();
    other.open_account(s(account, "userId"), signing, vec![1; 32]).unwrap();
    assert!(!says(&other, &phone.group(), &row));
    assert!(!says(&phone.ledger, "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b", &row));
    let mut bytes = base64url_decode(row.envelope.clone().unwrap()).unwrap();
    *bytes.last_mut().unwrap() ^= 1;
    assert!(!says(
        &phone.ledger,
        &phone.group(),
        &StoredFamily { envelope: Some(base64url_encode(bytes)), ..row }
    ));
}
