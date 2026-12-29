//! What a family's list may say of its stand-in (docs/groups-design.md 3.7), from the cases both
//! languages are held to. `packages/crypto/scripts/stand-in-cases.ts` writes them, with every answer
//! stated by hand, and `packages/crypto/src/groups/stand-in-cases.test.ts` reads the same file.

use super::group_trust::{
    accept_kept, accept_rosters, roster_after, AcceptedRosters, GroupAnchor, GroupChainCache, RosterChain,
};
use super::groups::tests::{reader, GROUP};
use super::groups::{
    parse_roster, GroupKind, GroupPublicKey, GroupRole, GroupSignature, MemberStatus, SignedGroupStatement,
};
use super::policies::{policy_parts, RosterPolicy};
use crate::account::device_record::cache_of;
use crate::primitives::bytes::decode;
use crate::primitives::error::CoreResult;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../fixtures/stand-in-cases.json")).unwrap()
}

fn each<'a>(cases: &'a Value, list: &str) -> &'a [Value] {
    let list = cases[list].as_array().unwrap();
    assert!(!list.is_empty());
    list
}

fn s(of: &Value) -> String {
    of.as_str().unwrap_or_else(|| panic!("{of} is no text")).to_string()
}

fn b(of: &Value) -> Vec<u8> {
    decode("field", &s(of), None).unwrap()
}

fn texts(of: &Value) -> HashMap<String, String> {
    of.as_object().unwrap().iter().map(|(name, value)| (name.clone(), s(value))).collect()
}

fn signed(of: &Value) -> SignedGroupStatement {
    SignedGroupStatement {
        statement: b(&of["statement"]),
        signature: GroupSignature {
            ed25519: b(&of["signature"]["ed25519"]),
            ml_dsa: b(&of["signature"]["mlDsa"]),
        },
        signer_signature: b(&of["signerSignature"]),
    }
}

fn accepted(cases: &Value, names: &[Value]) -> CoreResult<Arc<AcceptedRosters>> {
    accepted_over(cases, names, None)
}

fn accepted_over(
    cases: &Value,
    names: &[Value],
    cache: Option<GroupChainCache>,
) -> CoreResult<Arc<AcceptedRosters>> {
    let first = &cases["firstKeys"];
    let accepted = accept_rosters(
        GROUP.into(),
        GroupPublicKey {
            ed25519_public_key: s(&first["ed25519PublicKey"]),
            ml_dsa_public_key: s(&first["mlDsaPublicKey"]),
        },
        Some(GroupAnchor::Created),
        vec![],
        names.iter().map(|name| signed(&cases["rosters"][name.as_str().unwrap()])).collect(),
        vec![],
        texts(&cases["mlDsaKeys"]),
        reader(),
        cache,
    );
    match accepted? {
        RosterChain::Accepted { chain } => Ok(chain),
        fork => panic!("{fork:?}"),
    }
}

#[test]
fn the_policy_names_nobody_or_one_account_and_only_in_a_family() {
    let cases = cases();
    for case in each(&cases, "values") {
        let kind = if case["kind"] == json!("org") { GroupKind::Org } else { GroupKind::Family };
        let policy = RosterPolicy { name: "standIn".into(), value: s(&case["value"]) };
        assert_eq!(json!(policy_parts(&[policy], kind).is_ok()), case["holds"], "{}", case["name"]);
    }
}

#[test]
fn a_list_names_as_its_stand_in_only_an_active_member_who_does_not_manage_it() {
    let cases = cases();
    for case in each(&cases, "lists") {
        let names = case["rosters"].as_array().unwrap();
        let chain = accepted(&cases, names);
        if let Some(refused) = case["refused"].as_str() {
            // The list before the last one holds: it is the last one that is refused.
            let (last, before) = names.split_last().unwrap();
            if !before.is_empty() {
                accepted(&cases, before).unwrap();
            }
            parse_roster(&b(&cases["rosters"][last.as_str().unwrap()]["statement"])).unwrap();
            assert_eq!(chain.err().map(|e| e.to_string()).as_deref(), Some(refused), "{}", case["name"]);
        } else {
            assert_eq!(json!(chain.unwrap().policies().stand_in), case["standIn"], "{}", case["name"]);
        }
    }
}

#[test]
fn a_kept_chain_whose_last_list_breaks_the_rule_is_read_again_from_version_1() {
    let cases = cases();
    for case in each(&cases, "caches") {
        let cache = || cache_of(&case["cache"]).unwrap();
        let opened = [
            accept_kept(GROUP, cache(), vec![]).map(Arc::new),
            // The same as the server's lists go on from it.
            accepted_over(&cases, &[], Some(cache())),
        ];
        let whole = accepted(&cases, case["rosters"].as_array().unwrap());
        for chain in opened {
            match case["refused"].as_str() {
                Some(refused) => assert_eq!(chain.unwrap_err().to_string(), refused, "{}", case["name"]),
                None => assert_eq!(json!(chain.unwrap().policies().stand_in), case["standIn"]),
            }
        }
        // Never the warning (`accepted` panics at a fork): the whole chain says what is wrong with it.
        match case["whole"].as_str() {
            Some(refused) => assert_eq!(whole.unwrap_err().to_string(), refused, "{}", case["name"]),
            None => assert_eq!(json!(whole.unwrap().policies().stand_in), case["standIn"]),
        }
    }
}

#[test]
fn the_next_list_keeps_the_name_or_clears_it_by_itself() {
    let cases = cases();
    for case in each(&cases, "next") {
        let chain = accepted(&cases, case["after"].as_array().unwrap()).unwrap();
        let mut members = chain.roster.members.clone();
        if let Some(change) = case.get("entry") {
            let entry = members.iter_mut().find(|entry| json!(entry.user_id) == change["userId"]).unwrap();
            if change["status"] == json!("left") {
                entry.status = MemberStatus::Left;
            }
            if let Some(roles) = change["roles"].as_array() {
                entry.roles = roles
                    .iter()
                    .map(|role| match role.as_str() {
                        Some("members") => GroupRole::Members,
                        Some("guardian") => GroupRole::Guardian,
                        _ => panic!("{role}"),
                    })
                    .collect();
            }
        }
        let asks = case.get("asks").map(texts);
        let drop = case.get("drop").is_some();
        let built = roster_after(&chain, members, s(&cases["signer"]), None, None, None, asks, drop);
        match case["refused"].as_str() {
            Some(refused) => assert_eq!(built.unwrap_err().to_string(), refused, "{}", case["name"]),
            None => {
                let policies = built.unwrap().policies;
                let policies: Vec<_> =
                    policies.iter().map(|p| json!({ "name": p.name, "value": p.value })).collect();
                assert_eq!(json!(policies), case["policies"], "{}", case["name"]);
            }
        }
    }
}
