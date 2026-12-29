//! Sharing from family folders as the web decides it
//! (`packages/crypto/scripts/family-sharing-fixtures.ts`), decided here the
//! same way: the policy registry, format 3 chains and the policies at their
//! heads, rosters a reader refuses, the next roster a role change signs over
//! a policy this core does not know, share records and lists with their
//! verdicts, and what a key change carries. The other direction is
//! `packages/crypto/src/groups/family-sharing-fixtures.test.ts`, reading what
//! `examples/family_sharing_fixtures.rs` writes. Regenerate both with
//! `bun run fixtures:groups`.

mod common;

use common::groups::*;
use hushos_core::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../fixtures/web-family-sharing.json"))
        .expect("fixtures/web-family-sharing.json is JSON")
}

/* Person n of the fixture, derived here from the testkit's seeds and checked against what the web served. */
fn people(fixture: &Value) -> HashMap<u64, Person> {
    let mut out = HashMap::new();
    for n in 1..=4u8 {
        let made = person(n);
        let theirs = &fixture["people"][n.to_string()];
        assert_eq!(made.user_id, s(theirs, "userId"));
        let served = &theirs["served"];
        assert_eq!(made.served.encryption_public_key, s(served, "encryptionPublicKey"));
        assert_eq!(made.served.signing_public_key, s(served, "signingPublicKey"));
        assert_eq!(made.served.ml_dsa_public_key, s(served, "mlDsaPublicKey"));
        assert_eq!(made.served.kem_public_key, s(served, "kemPublicKey"));
        out.insert(n as u64, made);
    }
    out
}

/* The chain `name` accepted up to `head` (every roster when none), as a newcomer outside the family reads it. */
fn chain_with(
    fixture: &Value,
    name: &str,
    head: Option<u64>,
    rosters: Vec<SignedGroupStatement>,
) -> Result<RosterChain, CoreError> {
    let chain = &fixture["chains"][name];
    let rosters = match head {
        Some(head) => rosters[..head as usize].to_vec(),
        None => rosters,
    };
    let keys: HashMap<String, String> = chain["mlDsaKeys"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(digest, key)| (digest.clone(), key.as_str().unwrap().to_string()))
        .collect();
    accept_rosters(
        s(chain, "groupId"),
        GroupPublicKey {
            ed25519_public_key: s(&chain["firstKeys"], "ed25519PublicKey"),
            ml_dsa_public_key: s(&chain["firstKeys"], "mlDsaPublicKey"),
        },
        Some(GroupAnchor::Created),
        vec![],
        rosters,
        chain["successions"].as_array().unwrap().iter().map(signed_of).collect(),
        keys,
        reader(),
        None,
    )
}

fn rosters_of(fixture: &Value, name: &str) -> Vec<SignedGroupStatement> {
    fixture["chains"][name]["rosters"].as_array().unwrap().iter().map(signed_of).collect()
}

fn accepted(fixture: &Value, name: &str, head: Option<u64>) -> Arc<AcceptedRosters> {
    match chain_with(fixture, name, head, rosters_of(fixture, name)) {
        Ok(RosterChain::Accepted { chain }) => chain,
        other => panic!("the web's {name} chain is accepted here: {other:?}"),
    }
}

/* Every roster statement the web served of the chain, base64url, as the apps pass them on. */
fn served(fixture: &Value, name: &str) -> Vec<String> {
    fixture["chains"][name]["rosters"].as_array().unwrap().iter().map(|r| s(r, "statement")).collect()
}

fn signed_record(value: &Value) -> SignedShareRecord {
    SignedShareRecord {
        statement: s(value, "statement"),
        signature: s(value, "signature"),
        granter_ml_dsa_public_key: s(value, "granterMlDsaPublicKey"),
    }
}

fn keys_of(people: &HashMap<u64, Person>, n: &Value) -> Option<GranteeKeys> {
    n.as_u64().map(|n| GranteeKeys {
        encryption_public_key: base64url_decode(people[&n].served.encryption_public_key.clone()).unwrap(),
        kem_public_key: people[&n].kem(),
    })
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

#[test]
fn the_registry_is_the_shared_one_on_both_twins() {
    let fixture = fixture();
    let shared: Value = serde_json::from_str(include_str!("../fixtures/group-policies.json")).unwrap();
    assert_eq!(fixture["registry"], shared, "the web wrote the shared registry");
    let ours: Value = serde_json::from_str(&group_policies_registry()).unwrap();
    assert_eq!(ours, shared);
}

#[test]
fn every_format_3_chain_is_accepted_with_the_policies_its_head_sets() {
    let fixture = fixture();
    people(&fixture);
    let policies = |chain: &AcceptedRosters| {
        chain.roster().policies.iter().map(|p| (p.name.clone(), p.value.clone())).collect::<Vec<_>>()
    };
    let pair = |name: &str, value: &str| (name.to_string(), value.to_string());
    let open = accepted(&fixture, "open", None);
    assert_eq!(open.roster().format, 3);
    assert_eq!(policies(&open), [pair("sharing", "everyone")]);
    assert_eq!(
        open.policies(),
        GroupPolicies { sharing: SharingPolicy::Everyone, unknown_policies: false, stand_in: None }
    );
    let narrowing = accepted(&fixture, "narrowing", None);
    assert_eq!(narrowing.policies().sharing, SharingPolicy::Managers);
    // Version 1 lists nothing: off, as a format 1 or 2 roster reads.
    assert_eq!(accepted(&fixture, "narrowing", Some(1)).policies().sharing, SharingPolicy::Off);
    assert_eq!(accepted(&fixture, "narrowing", Some(2)).policies().sharing, SharingPolicy::Everyone);
    let newer = accepted(&fixture, "newer", None);
    assert_eq!(policies(&newer), [pair("publicLinks", "never"), pair("sharing", "everyone")]);
    assert_eq!(
        newer.policies(),
        GroupPolicies { sharing: SharingPolicy::Everyone, unknown_policies: true, stand_in: None }
    );
    // Who may share now: everyone in the open family, only managers in the narrowed one.
    let member = s(&fixture["people"]["2"], "userId");
    let manager = s(&fixture["people"]["1"], "userId");
    assert!(open.may_share(member.clone()));
    assert!(!narrowing.may_share(member));
    assert!(narrowing.may_share(manager));
}

#[test]
fn a_roster_whose_setting_the_server_widened_is_refused() {
    let fixture = fixture();
    let widened = &fixture["widened"];
    let name = s(widened, "chain");
    let version = n(widened, "version") as usize;
    let mut rosters = rosters_of(&fixture, &name);
    rosters.truncate(version);
    rosters[version - 1].statement = b(widened, "statement");
    let refused = chain_with(&fixture, &name, None, rosters);
    assert!(refused.is_err(), "a widened roster is refused, not a fork or accepted: {refused:?}");
}

#[test]
fn every_roster_statement_is_refused_or_read_as_the_web_decided() {
    let fixture = fixture();
    for case in fixture["statementCases"].as_array().unwrap() {
        let refused = roster_parse(b(case, "statement")).is_err();
        assert_eq!(refused, case["refused"].as_bool().unwrap(), "{}", s(case, "name"));
    }
}

#[test]
fn the_next_roster_carries_an_unknown_policy_byte_for_byte_and_changes_none_while_it_is_there() {
    let fixture = fixture();
    let chain = accepted(&fixture, "newer", Some(1));
    for case in fixture["nextRosterCases"].as_array().unwrap() {
        let members = case["members"].as_array().unwrap().iter().map(member_of).collect();
        let policies: Option<HashMap<String, String>> = case["policies"].as_object().map(|asked| {
            asked.iter().map(|(name, value)| (name.clone(), value.as_str().unwrap().to_string())).collect()
        });
        let next =
            roster_next(Arc::clone(&chain), members, s(case, "signerUserId"), None, None, None, policies);
        let expected = &case["expected"];
        match expected.get("statement") {
            Some(statement) => {
                let roster = next.unwrap_or_else(|error| panic!("{}: {error}", s(case, "name")));
                assert_eq!(
                    roster_statement(roster).unwrap(),
                    base64url_decode(statement.as_str().unwrap().into()).unwrap(),
                    "{}",
                    s(case, "name")
                );
            }
            None => assert_eq!(next.unwrap_err().to_string(), s(expected, "refused"), "{}", s(case, "name")),
        }
    }
}

#[test]
fn every_record_gets_the_web_s_verdict() {
    let fixture = fixture();
    let people = people(&fixture);
    for case in fixture["recordCases"].as_array().unwrap() {
        let name = s(case, "chain");
        let chain = accepted(&fixture, &name, Some(n(case, "head")));
        let rosters = rosters_on_chain(&chain, &served(&fixture, &name));
        let expect = &case["expect"];
        let keys = keys_of(&people, &expect["granteeKeysOf"]);
        let verdict = verify_share_record(
            &chain,
            &rosters,
            &signed_record(&case["signed"]),
            &ShareExpect {
                workspace_id: &s(expect, "workspaceId"),
                node_id: &s(expect, "nodeId"),
                grantee: &s(expect, "grantee"),
                grantee_keys: keys.as_ref(),
                link_keys: expect["linkKeys"].as_str(),
            },
        );
        let said = match verdict {
            Ok((_, digest)) => json!({ "ok": true, "digest": digest }),
            Err(reason) => json!({ "ok": false, "reason": reason.name() }),
        };
        assert_eq!(said, case["expected"], "{}", s(case, "name"));
    }
}

#[test]
fn every_list_is_read_or_refused_as_the_web_decided() {
    let fixture = fixture();
    for case in fixture["listCases"].as_array().unwrap() {
        let name = s(case, "chain");
        let chain = accepted(&fixture, &name, Some(n(case, "head")));
        let rosters = rosters_on_chain(&chain, &served(&fixture, &name));
        let outcome =
            match verify_family_shares(&chain, &rosters, &s(case, "workspaceId"), &case["document"], None) {
                Ok(verified) => {
                    json!({ "listVersion": verified.list.list_version, "digest": verified.digest })
                }
                Err(error) => json!({ "refused": error.to_string() }),
            };
        assert_eq!(outcome, case["expected"], "{}", s(case, "name"));
    }
}

#[test]
fn every_key_change_carries_and_ends_what_the_web_s_does() {
    let fixture = fixture();
    let people = people(&fixture);
    for case in fixture["carryCases"].as_array().unwrap() {
        let name = s(case, "chain");
        let chain = accepted(&fixture, &name, Some(n(case, "head")));
        let all = served(&fixture, &name);
        // The roster versions the case serves, when not all of them.
        let served: Vec<String> = match case["served"].as_array() {
            Some(versions) => {
                versions.iter().map(|v| all[v.as_u64().unwrap() as usize - 1].clone()).collect()
            }
            None => all,
        };
        let rosters = rosters_on_chain(&chain, &served);
        let area = s(&fixture, "area");
        let items: Vec<CarryItem> = case["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| CarryItem {
                id: s(item, "id"),
                node_id: s(item, "nodeId"),
                grantee: s(item, "grantee"),
                grantee_keys: keys_of(&people, &item["granteeKeysOf"]),
                link_keys: item["linkKeys"].as_str().map(Into::into),
                record: item["record"].as_object().map(|_| signed_record(&item["record"])),
            })
            .collect();
        let outcome = (|| -> CoreResult<Value> {
            let text = match &case["document"] {
                Value::Null => None,
                document => Some(document.to_string()),
            };
            let list = read_family_shares(&chain, &rosters, &area, text.as_deref(), None);
            let report = carry_read(&chain, &rosters, &area, &list, mark_of(&case["mark"]).as_ref(), &items)?;
            let mut carried = report.carried.clone();
            carried.sort();
            Ok(json!({
                "carried": carried,
                "ended": report.ended.iter().map(|end| json!({ "id": end.id, "reason": end.reason.name() })).collect::<Vec<_>>(),
                "fromRemoved": report.from_removed,
            }))
        })()
        .unwrap_or_else(|error| json!({ "refused": error.to_string() }));
        assert_eq!(outcome, case["expected"], "{}", s(case, "name"));
    }
}

#[test]
fn every_recipient_s_check_of_a_record_is_the_web_s() {
    let fixture = fixture();
    let people = people(&fixture);
    let cases = fixture["granteeCases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let sharer = &people[&n(case, "sharer")];
        let keys = case["keysOf"].as_array().unwrap().iter().map(|n| keys_of(&people, n).unwrap()).collect();
        let checked = share_record_check_as_grantee(
            signed_record(&case["signed"]),
            // The sharer named is always person 2; whose keys it is checked under is the case's.
            people[&2].user_id.clone(),
            HybridPublicKey {
                signing_public_key: base64url_decode(sharer.served.signing_public_key.clone()).unwrap(),
                ml_dsa_public_key: sharer.ml_dsa(),
            },
            s(&fixture, "area"),
            s(case, "nodeId"),
            s(case, "grantee"),
            keys,
        );
        assert_eq!(checked, case["expected"].as_bool().unwrap(), "{}", s(case, "name"));
    }
}

#[test]
fn a_list_written_in_place_of_an_unreadable_one_has_the_web_s_version_and_previous_and_reads_both_ways() {
    let fixture = fixture();
    let people = people(&fixture);
    let cases = fixture["replacements"].as_array().unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let name = s(case, "chain");
        let chain = accepted(&fixture, &name, Some(n(case, "head")));
        let rosters = rosters_on_chain(&chain, &served(&fixture, &name));
        let area = s(&fixture, "area");
        let served_doc = case["served"].as_object().map(|served| {
            (
                served["version"].as_u64().unwrap(),
                base64url_decode(served["envelope"].as_str().unwrap().into()).unwrap(),
            )
        });
        let manager = &people[&1];
        let (document, verified, _) = replace_family_shares(
            &chain,
            &area,
            mark_of(&case["mark"]).as_ref(),
            served_doc.as_ref().map(|(version, envelope)| (*version, envelope.as_slice())),
            &manager.user_id,
            &manager.keys,
        )
        .unwrap();
        let said = json!({ "listVersion": verified.list.list_version, "previousDigest": verified.list.previous_digest });
        assert_eq!(said, case["expected"], "{}", s(case, "name"));
        // Ours reads here, and the web's too, as an empty list at that version.
        for text in [document, case["document"].to_string()] {
            match read_family_shares(&chain, &rosters, &area, Some(&text), None) {
                FamilyListRead::Verified(read) => {
                    assert_eq!(read.list.list_version, verified.list.list_version, "{}", s(case, "name"));
                    assert!(read.list.entries.is_empty());
                }
                other => panic!("{}: {other:?}", s(case, "name")),
            }
        }
    }
}
