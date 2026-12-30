//! A family folder's list of shares written out of turn, and its repair, as the web decides it
//! (`crates/hushos-core/fixtures/family-share-repair.json`, written and judged by
//! `packages/crypto/scripts/family-share-repair-fixtures.ts`), decided here the same way. Each case
//! is a check of a served list against a device's mark (`family_shares_check`), a repair of it by
//! someone in the family (`family_shares_repair`), or a list put in place of one that didn't read
//! (`family_shares_replace`). With them, what an end takes off the list (`ends_family_entry`),
//! when two ends are the same one (`family_end_as_closed`), and lists edited one after another by
//! the web and the phones. Regenerate with `bun run fixtures:groups`.

mod common;

use common::groups::*;
use hushos_core::*;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../fixtures/family-share-repair.json"))
        .expect("fixtures/family-share-repair.json is JSON")
}

fn head(fixture: &Value) -> Arc<AcceptedRosters> {
    let chain = &fixture["chain"];
    let rosters: Vec<SignedGroupStatement> =
        chain["rosters"].as_array().unwrap().iter().map(signed_of).collect();
    let keys: HashMap<String, String> = chain["mlDsaKeys"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(digest, key)| (digest.clone(), key.as_str().unwrap().to_string()))
        .collect();
    let accepted = accept_rosters(
        s(chain, "groupId"),
        GroupPublicKey {
            ed25519_public_key: s(&chain["firstKeys"], "ed25519PublicKey"),
            ml_dsa_public_key: s(&chain["firstKeys"], "mlDsaPublicKey"),
        },
        Some(GroupAnchor::Created),
        vec![],
        rosters[..fixture["head"].as_u64().unwrap() as usize].to_vec(),
        chain["successions"].as_array().unwrap().iter().map(signed_of).collect(),
        keys,
        reader(),
        None,
    );
    match accepted {
        Ok(RosterChain::Accepted { chain }) => chain,
        other => panic!("the fixtures' chain is accepted here: {other:?}"),
    }
}

fn mark_of(value: &Value) -> Option<FamilySharesMark> {
    value.as_object()?;
    Some(FamilySharesMark {
        seen: value["seen"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| SeenList {
                roster_version: row[0].as_u64().unwrap(),
                list_version: row[1].as_u64().unwrap(),
                digest: row[2].as_str().unwrap().into(),
                records: row[3]
                    .as_array()
                    .map(|records| records.iter().map(|r| r.as_str().unwrap().to_string()).collect()),
            })
            .collect(),
        document_version: value["documentVersion"].as_u64(),
    })
}

/* A refusal as the fixtures name it. */
fn refusal(error: &str) -> &'static str {
    match error {
        OLDER_LIST => "older",
        UNLINKED_LIST => "unlinked",
        GAP_WRITER_LEFT => "gap-writer-left",
        ONLY_MANAGERS_REPAIR => "only-managers",
        FAMILY_SHARES_UNCHECKED => "unchecked",
        other => panic!("not a refusal the fixtures name: {other}"),
    }
}

fn end_of(value: &Value) -> FamilyEnd {
    let text = |field: &str| value[field].as_str().map(str::to_string);
    FamilyEnd {
        node_id: s(value, "nodeId"),
        grantee: s(value, "grantee"),
        digest: text("digest"),
        added_at: value["addedAt"].as_u64(),
        except: text("except"),
    }
}

fn ends_of(value: &Value) -> Vec<FamilyEnd> {
    value.as_array().unwrap().iter().map(end_of).collect()
}

fn entry_of(value: &Value) -> FamilyListEntry {
    FamilyListEntry {
        digest: s(value, "digest"),
        node_id: s(value, "nodeId"),
        grantee: s(value, "grantee"),
        added_at: value["addedAt"].as_u64().unwrap_or(0),
    }
}

/* What the case comes to here, in the fixtures' terms. */
fn outcome(fixture: &Value, chain: &AcceptedRosters, rosters: &BTreeMap<u64, Roster>, case: &Value) -> Value {
    let area = s(fixture, "area");
    let mark = mark_of(&case["mark"]);
    if let Some(mark) = &mark {
        check_mark(mark).unwrap();
    }
    let document_version = case["documentVersion"].as_u64();
    let read = |document: &Value| -> Result<Option<VerifiedFamilyShares>, CoreError> {
        // As family_shares_check and family_shares_repair read it: a document opened to nothing is no list.
        if document_version.is_none() {
            return Ok(None);
        }
        verify_family_shares(chain, rosters, &area, document, document_version).map(Some)
    };
    let refused = |error: CoreError| serde_json::json!({ "refused": refusal(&error.to_string()) });
    match s(case, "kind").as_str() {
        "replace" => {
            let me = person(1);
            let (_, verified, after) = replace_family_shares(
                chain,
                &area,
                mark.as_ref(),
                Some((case["servedVersion"].as_u64().unwrap(), &[0u8; 8][..])),
                &me.user_id,
                &me.keys,
            )
            .unwrap();
            let newest = mark.as_ref().unwrap().seen.iter().max_by_key(|row| row.list_version).unwrap();
            serde_json::json!({
                "listVersion": verified.list.list_version,
                "previous": if verified.list.previous_digest == newest.digest { "newest" } else { "other" },
                "marked": after.seen.iter().map(|row| row.list_version).max(),
            })
        }
        "check" => match read(&case["document"]) {
            Err(error) => refused(error),
            Ok(served) => match mark_after_read(mark.as_ref(), &chain.roster(), served.as_ref()) {
                Err(error) => refused(error),
                Ok(moved) => serde_json::json!({
                    "listVersion": served.unwrap().list.list_version,
                    "documentVersion": moved.document_version,
                }),
            },
        },
        "repair" => {
            let served = read(&case["document"]).unwrap().unwrap();
            let who = person(case["writer"].as_u64().unwrap() as u8);
            let live: HashSet<String> =
                case["live"].as_array().unwrap().iter().map(|at| at.as_str().unwrap().to_string()).collect();
            let ended = ends_of(&case["ended"]);
            match repair_family_shares(
                chain,
                &area,
                &served,
                mark.as_ref(),
                &live,
                &ended,
                &who.user_id,
                &who.keys,
            ) {
                Err(error) => refused(error),
                Ok(None) => serde_json::json!({ "none": true }),
                Ok(Some((document, verified, after))) => {
                    // As every device reads it, and taken by the device that made it.
                    let read = verify_family_shares(
                        chain,
                        rosters,
                        &area,
                        &serde_json::from_str(&document).unwrap(),
                        verified.document_version,
                    )
                    .unwrap();
                    mark_after_read(Some(&after), &chain.roster(), Some(&read)).unwrap();
                    // And by one that took the served list, where a device could.
                    if let Ok(took) = mark_after_read(None, &chain.roster(), Some(&served)) {
                        mark_after_read(Some(&took), &chain.roster(), Some(&read)).unwrap();
                    }
                    serde_json::json!({
                        "entries": read.list.entries.iter().map(|at| at.digest.clone()).collect::<Vec<_>>(),
                        "listVersion": read.list.list_version,
                        "previous": if read.list.previous_digest == served.digest { "served" } else { "other" },
                    })
                }
            }
        }
        other => panic!("no such kind of case: {other}"),
    }
}

#[test]
fn every_shared_case_comes_out_as_the_web_decided_it() {
    let fixture = fixture();
    let chain = head(&fixture);
    let rosters = rosters_on_chain(
        &chain,
        &fixture["chain"]["rosters"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| s(r, "statement"))
            .collect::<Vec<_>>(),
    );
    let cases = fixture["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 30);
    for case in cases {
        assert_eq!(outcome(&fixture, &chain, &rosters, case), case["expected"], "{}", s(case, "name"));
    }
}

#[test]
fn an_end_takes_off_what_the_web_decided_it_does() {
    let fixture = fixture();
    let ends = fixture["ends"].as_array().unwrap();
    assert_eq!(ends.len(), 14);
    for each in ends {
        let taken = ends_family_entry(&end_of(&each["end"]), &entry_of(&each["entry"]));
        assert_eq!(Value::Bool(taken), each["taken"], "{}", s(each, "name"));
    }
}

#[test]
fn two_ends_are_the_same_one_where_the_web_decided_it() {
    let fixture = fixture();
    let same = fixture["same"].as_array().unwrap();
    assert_eq!(same.len(), 9);
    for each in same {
        let closed: Vec<ClosedFamilyEnd> = each["closed"]
            .as_array()
            .unwrap()
            .iter()
            .map(|at| ClosedFamilyEnd { open: end_of(&at["open"]), end: end_of(&at["end"]) })
            .collect();
        let as_closed = |end: &Value| family_end_as_closed(&end_of(end), closed.clone());
        assert_eq!(
            Value::Bool(as_closed(&each["a"]) == as_closed(&each["b"])),
            each["same"],
            "{}",
            s(each, "name")
        );
    }
}

#[test]
fn a_list_edited_by_the_web_and_the_phones_comes_out_the_same_here() {
    let fixture = fixture();
    let chain = head(&fixture);
    let area = s(&fixture, "area");
    let me = person(1);
    let sequences = fixture["sequences"].as_array().unwrap();
    assert_eq!(sequences.len(), 4);
    for sequence in sequences {
        let mut current: Option<VerifiedFamilyShares> = None;
        for (at, step) in sequence["steps"].as_array().unwrap().iter().enumerate() {
            let ends = ends_of(&step["ends"]);
            let add = step["add"].is_object().then(|| entry_of(&step["add"]));
            let read: Vec<FamilyListEntry> = current
                .iter()
                .flat_map(|current| &current.list.entries)
                .map(|at| FamilyListEntry {
                    digest: at.digest.clone(),
                    node_id: at.node_id.clone(),
                    grantee: at.grantee.clone(),
                    added_at: at.added_at,
                })
                .collect();
            let mut next: Vec<FamilyListEntry> = read
                .iter()
                .filter(|at| {
                    add.as_ref().is_none_or(|add| add.digest != at.digest)
                        && !ends.iter().any(|end| ends_family_entry(end, at))
                })
                .cloned()
                .collect();
            if add.is_some() || next.len() < read.len() {
                next.extend(add);
                let (_, verified) =
                    write_family_shares(&chain, &area, current.as_ref(), &next, &me.user_id, &me.keys)
                        .unwrap();
                current = Some(verified);
            }
            let list = current.as_ref().unwrap();
            let after = serde_json::json!({
                "listVersion": list.list.list_version,
                "digest": list.digest,
                "entries": list.list.entries.iter().map(|at| (&at.digest, at.added_at)).collect::<Vec<_>>(),
            });
            assert_eq!(after, step["expected"], "{}, step {}", s(sequence, "name"), at + 1);
        }
    }
}
