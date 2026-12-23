//! What a device kept of a family, opened before the server is asked: the
//! cases both languages are held to, among them families with some members on
//! identity version 2 and some on 3. The web reads the same file
//! (`packages/crypto/src/groups/device-ledger-cases.test.ts`).

mod common;
#[path = "common/device_ledger.rs"]
mod device_ledger;

use common::groups::*;
use device_ledger::*;
use hushos_core::*;
use std::collections::BTreeMap;

#[test]
fn both_languages_open_the_same_families_and_read_the_same_items() {
    let shared = cases();
    let list = shared["cases"].as_array().unwrap();
    assert!(list.len() > 30);
    for case in list {
        let name = s(case, "name");
        let group = s(&shared, "groupId");
        let (ledger, at_once) = (launched(&shared), launched(&shared));
        let areas: Vec<KeptArea> = case["areas"]
            .as_array()
            .unwrap()
            .iter()
            .map(|at| kept_of(&shared["kept"][at.as_str().unwrap()]))
            .collect();
        let guard = guard_of(&shared["guards"][s(case, "guard")]);
        for served in case["serves"].as_array().into_iter().flatten() {
            let list = served["list"].as_u64().unwrap() as usize;
            for ledger in [&ledger, &at_once] {
                assert_eq!(
                    serve(ledger, &shared, list, &guard).is_ok(),
                    served["accepted"],
                    "{name}: {list}"
                );
            }
        }
        let guard = FamilyGuard::Held { pin: guard };
        let record = s(&shared["records"], &s(case, "record"));
        let _ = at_once.open_device(group.clone(), record.clone(), guard.clone(), areas.clone());
        let opened = ledger.open_device(group, record, guard, areas);
        match case["opens"].as_array() {
            Some(folders) => {
                let opened = opened.unwrap_or_else(|error| panic!("{name}: {error}"));
                let ids: Vec<&str> = opened.iter().map(|at| at.workspace_id.as_str()).collect();
                let expected: Vec<&str> = folders.iter().map(|id| id.as_str().unwrap()).collect();
                assert_eq!(ids, expected, "{name}");
                assert!(opened.iter().all(|at| at.family == s(&shared, "family")), "{name}");
            }
            None => assert_eq!(opened.unwrap_err().to_string(), s(&case["opens"], "refused"), "{name}"),
        }
        for read_at in case["reads"].as_array().into_iter().flatten() {
            let row = read_at[0].as_str().unwrap();
            assert_eq!(read(&ledger, &shared, row).ok().as_deref(), read_at[1].as_str(), "{name}: {row}");
        }
        // Read in one call, folder by folder: the same names.
        let mut folders: BTreeMap<String, (Vec<&str>, Vec<Option<String>>)> = BTreeMap::new();
        for read_at in case["reads"].as_array().into_iter().flatten() {
            let row = read_at[0].as_str().unwrap();
            let (rows, names) = folders.entry(s(&shared["rows"][row], "workspaceId")).or_default();
            rows.push(row);
            names.push(read_at[1].as_str().map(str::to_string));
        }
        for (folder, (rows, names)) in folders {
            assert_eq!(read_batch(&at_once, &shared, &folder, &rows), names, "{name}: {rows:?} at once");
        }
    }
}

#[test]
fn what_a_session_keeps_is_read_at_the_next_launch_whichever_versions_the_members_are_on() {
    let shared = cases();
    // Maya alone on version 3; then everybody, under the larger family key.
    for list in [3, 4] {
        let guard = guard_of(&shared["guards"][format!("list {list}")]);
        let (session, record) = accepted(&shared, list);
        let kept = keep_all(&session, &shared, &guard).unwrap();
        let next = launched(&shared);
        let open = |ledger: &AreaLedger| {
            let guard = FamilyGuard::Held { pin: guard.clone() };
            ledger.open_device(s(&shared, "groupId"), record.clone(), guard, kept.clone())
        };
        assert_eq!(open(&next).unwrap().len(), 2, "list {list}");
        assert_eq!(read(&next, &shared, "files").unwrap(), "Family files", "list {list}");
        assert_eq!(read(&next, &shared, "letter").unwrap(), "letter.txt", "list {list}");
    }
}

#[test]
fn nothing_is_kept_until_the_stored_guard_has_reached_the_accepted_list() {
    let shared = cases();
    let (session, _) = accepted(&shared, 4);
    for behind in ["list 1", "list 3", "list 3, another history"] {
        let refused = keep_all(&session, &shared, &guard_of(&shared["guards"][behind])).unwrap_err();
        assert_eq!(refused.to_string(), GUARD_NOT_KEPT, "{behind}");
    }
    // Another process has gone further than this session: what it holds may be an old key by now.
    let ahead = keep_all(&session, &shared, &guard_of(&shared["guards"]["list 5"])).unwrap_err();
    assert_eq!(ahead.to_string(), GUARD_NOT_KEPT);
    assert_eq!(keep_all(&session, &shared, &guard_of(&shared["guards"]["list 4"])).unwrap().len(), 2);
}

#[test]
fn what_is_open_from_the_device_gives_the_session_nothing_and_ends_with_a_refusal_a_wipe_or_a_lock() {
    let shared = cases();
    let (group, guard) = (s(&shared, "groupId"), guard_of(&shared["guards"]["list 3"]));
    let areas = ["files 2", "photos 1"].map(|at| kept_of(&shared["kept"][at])).to_vec();
    let opened = || {
        let ledger = launched(&shared);
        let guard = FamilyGuard::Held { pin: guard.clone() };
        ledger.open_device(group.clone(), s(&shared["records"], "list 3"), guard, areas.clone()).unwrap();
        assert_eq!(read(&ledger, &shared, "files").unwrap(), "Family files");
        ledger
    };
    let files = areas[0].workspace_id.clone();

    let ledger = opened();
    assert!(!ledger.is_area(files.clone()));
    assert!(ledger.node_key(files.clone(), s(&shared["rows"]["files"], "id")).is_none());
    assert_eq!(
        keep_all(&ledger, &shared, &guard).unwrap_err().to_string(),
        "Check the family’s member list first."
    );

    // One folder let go of leaves the other.
    ledger.close_device(group.clone(), Some(files));
    assert!(read(&ledger, &shared, "files").is_err());
    assert_eq!(read(&ledger, &shared, "photos").unwrap(), "Photos");

    type End = fn(&AreaLedger, String);
    let ends: [(&str, End); 4] = [
        ("let go of", |ledger, group| ledger.close_device(group, None)),
        ("refused", |ledger, group| ledger.uncommit(group, false)),
        ("wiped", |ledger, group| {
            ledger.forget_group(group, FamilyGuard::Absent, CHECKED.into()).unwrap();
        }),
        ("locked", |ledger, _| ledger.clear()),
    ];
    for (name, end) in ends {
        let ledger = opened();
        end(&ledger, group.clone());
        for row in ["files", "photos"] {
            assert_eq!(read(&ledger, &shared, row).unwrap_err().to_string(), DEVICE_CLOSED, "{name}");
        }
    }
}
