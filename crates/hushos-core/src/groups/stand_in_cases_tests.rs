//! What a family's list may say of its stand-in (docs/groups-design.md 3.7), from the cases both
//! languages are held to. `packages/crypto/scripts/stand-in-cases.ts` writes them, with every answer
//! stated by hand, and `packages/crypto/src/groups/stand-in-cases.test.ts` reads the same file.

use super::group_trust::{
    accept_kept, accept_rosters, group_takeover_check_next, pin_after, roster_after, AcceptedRosters, ForkOf,
    GroupAnchor, GroupChainCache, GroupPin, RosterChain,
};
use super::groups::tests::{reader, GROUP};
use super::groups::{
    parse_roster, parse_succession, parse_succession_or_takeover, parse_takeover, succession_bytes,
    takeover_bytes, GroupKind, GroupPublicKey, GroupRole, GroupSignature, MemberStatus, SignedGroupStatement,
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

/* `case`'s chain as a device takes it: with its pin the person's own mark, else as a newcomer. */
fn taken(cases: &Value, case: &Value, lists: usize, keys: usize) -> CoreResult<RosterChain> {
    let named = |list: &str, of: &str, upto: usize| -> Vec<SignedGroupStatement> {
        let names = &case[list].as_array().unwrap()[..upto];
        let also = case["also"][list].as_array().into_iter().flatten();
        also.chain(names).map(|name| signed(&cases[of][name.as_str().unwrap()])).collect()
    };
    let first = &cases["firstKeys"];
    let pins: Vec<_> = case.get("pin").map(pin).into_iter().collect();
    accept_rosters(
        GROUP.into(),
        GroupPublicKey {
            ed25519_public_key: s(&first["ed25519PublicKey"]),
            ml_dsa_public_key: s(&first["mlDsaPublicKey"]),
        },
        if pins.is_empty() { Some(GroupAnchor::Created) } else { None },
        pins,
        named("rosters", "rosters", lists),
        named("successions", "successions", keys),
        texts(&cases["mlDsaKeys"]),
        reader(),
        None,
    )
}

fn pin(of: &Value) -> GroupPin {
    assert_eq!(of["areas"], json!({}));
    GroupPin {
        first_ed25519_public_key: s(&of["firstEd25519PublicKey"]),
        first_ml_dsa_public_key_digest: s(&of["firstMlDsaPublicKeyDigest"]),
        checked_at: s(&of["checkedAt"]),
        key_version: of["keyVersion"].as_u64().unwrap(),
        group_key_digest: s(&of["groupKeyDigest"]),
        roster_version: of["rosterVersion"].as_u64().unwrap(),
        roster_digest: s(&of["rosterDigest"]),
        areas: HashMap::new(),
    }
}

fn holding(chain: &AcceptedRosters, role: GroupRole) -> Value {
    let who = chain.roster.members.iter().filter(|entry| entry.active_with(Some(role)));
    json!(who.map(|entry| entry.user_id.clone()).collect::<Vec<_>>())
}

fn count(case: &Value, list: &str) -> usize {
    case[list].as_array().unwrap().len()
}

#[test]
fn a_take_over_holds_only_as_the_cases_say() {
    let cases = cases();
    for case in each(&cases, "takeovers") {
        let name = &case["name"];
        let chain = taken(&cases, case, count(case, "rosters"), count(case, "successions"));
        if let Some(refused) = case["refused"].as_str() {
            assert_eq!(chain.unwrap_err().to_string(), refused, "{name}");
            continue;
        }
        let chain = match chain.unwrap_or_else(|error| panic!("{name}: {error}")) {
            RosterChain::Accepted { chain } => chain,
            RosterChain::Fork { of, version, .. } => {
                let of = if of == ForkOf::Roster { "roster" } else { "group-key" };
                assert_eq!(json!({ "of": of, "version": version }), case["fork"], "{name}");
                continue;
            }
        };
        assert!(case.get("fork").is_none(), "{name}");
        assert_eq!(holding(&chain, GroupRole::Members), case["managers"], "{name}");
        assert_eq!(holding(&chain, GroupRole::Billing), case["organizers"], "{name}");
        assert_eq!(json!(chain.group_key_version), case["keyVersion"], "{name}");
        assert_eq!(json!(chain.policies().stand_in), case["standIn"], "{name}");
        // Read again from what this device kept of it.
        let pin = pin_after(vec![], Arc::clone(&chain), "2026-12-01T00:00:00.000Z".into()).unwrap();
        let kept = accept_kept(GROUP, chain.cache.clone(), vec![pin]).unwrap();
        assert_eq!(kept.group_key_digest, chain.group_key_digest, "{name}");
    }
}

/* A device's check of the two before it sends them says what acceptance says of the whole chain. */
#[test]
fn the_check_of_the_next_take_over_is_acceptance_itself() {
    let cases = cases();
    let mut held = 0;
    for case in each(&cases, "takeovers") {
        let (lists, keys) = (count(case, "rosters"), count(case, "successions"));
        // Only the cases that end with a take-over and the list it comes with.
        if case.get("fork").is_some() || lists < 2 || keys == 0 || case["standIn"].is_string() {
            continue;
        }
        let of =
            |of: &str, list: &str| signed(&cases[of][case[list][count(case, list) - 1].as_str().unwrap()]);
        let (takeover, roster) = (of("successions", "successions"), of("rosters", "rosters"));
        if parse_takeover(&takeover.statement).is_err() {
            continue;
        }
        // Without what is served beside them, which may be of the last list already.
        let mut alone = case.clone();
        alone.as_object_mut().unwrap().remove("also");
        let before = match taken(&cases, &alone, lists - 1, keys - 1).unwrap() {
            RosterChain::Accepted { chain } => chain,
            fork => panic!("{fork:?}"),
        };
        let checked = group_takeover_check_next(before, takeover, roster, texts(&cases["mlDsaKeys"]), None);
        assert_eq!(checked.is_err(), case["refused"].is_string(), "{}: {checked:?}", case["name"]);
        held += u32::from(checked.is_ok());
    }
    assert!(held >= 9, "{held}");
}

#[test]
fn the_check_of_the_next_take_over_takes_nothing_else() {
    let cases = cases();
    for case in each(&cases, "checks") {
        let of = |list: &str, name: &str| signed(&cases[list][case[name].as_str().unwrap()]);
        let checked = group_takeover_check_next(
            accepted(&cases, case["after"].as_array().unwrap()).unwrap(),
            of("successions", "takeover"),
            of("rosters", "roster"),
            texts(&cases["mlDsaKeys"]),
            None,
        );
        assert_eq!(checked.unwrap_err().to_string(), s(&case["refused"]), "{}", case["name"]);
    }
}

#[test]
fn a_take_over_and_a_succession_never_pass_for_each_other() {
    let cases = cases();
    for case in each(&cases, "statements") {
        let statement = b(&case["bytes"]);
        let (name, kind) = (&case["name"], case["as"].as_str());
        assert_eq!(parse_takeover(&statement).is_ok(), kind == Some("takeover"), "{name}");
        assert_eq!(parse_succession(&statement).is_ok(), kind == Some("succession"), "{name}");
        let read = parse_succession_or_takeover(&statement);
        assert_eq!(read.is_ok(), kind.is_some(), "{name}");
        if let Ok((parsed, takeover)) = read {
            assert_eq!(takeover, kind == Some("takeover"), "{name}");
            let encoded = if takeover { takeover_bytes(&parsed) } else { succession_bytes(&parsed) };
            assert_eq!(encoded.unwrap(), statement, "{name}");
        }
    }
}
