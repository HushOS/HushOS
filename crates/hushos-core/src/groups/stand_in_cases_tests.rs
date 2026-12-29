//! What a family's list may say of its stand-in (docs/groups-design.md 3.7), from the cases both
//! languages are held to. `packages/crypto/scripts/stand-in-cases.ts` writes them, with every answer
//! stated by hand, and `packages/crypto/src/groups/stand-in-cases.test.ts` reads the same file.

use super::group_trust::{
    accept_kept, accept_rosters, group_succession_check_next, group_takeover_check_next, pair_code_at,
    pin_after, roster_after, AcceptedRosters, ForkOf, GroupAnchor, GroupChainCache, GroupPin, RosterChain,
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

/* Everything served in `case`, by name: what is served beside its chain first. */
fn served(case: &Value, list: &str) -> Vec<String> {
    let also = case["also"][list].as_array().into_iter().flatten();
    also.chain(case[list].as_array().unwrap()).map(s).collect()
}

/* What a device takes of those lists and keys: with a pin the person's own mark, else as a newcomer. */
fn read(
    cases: &Value,
    rosters: &[String],
    successions: &[String],
    pins: Vec<GroupPin>,
    cache: Option<GroupChainCache>,
) -> CoreResult<RosterChain> {
    let named = |of: &str, names: &[String]| -> Vec<SignedGroupStatement> {
        names.iter().map(|name| signed(&cases[of][name])).collect()
    };
    let first = &cases["firstKeys"];
    accept_rosters(
        GROUP.into(),
        GroupPublicKey {
            ed25519_public_key: s(&first["ed25519PublicKey"]),
            ml_dsa_public_key: s(&first["mlDsaPublicKey"]),
        },
        if pins.is_empty() { Some(GroupAnchor::Created) } else { None },
        pins,
        named("rosters", rosters),
        named("successions", successions),
        texts(&cases["mlDsaKeys"]),
        reader(),
        cache,
    )
}

fn pins(case: &Value) -> Vec<GroupPin> {
    case.get("pin").map(pin).into_iter().collect()
}

/* What it comes to, in a value that can be compared: the same for the same family, key and warning. */
fn comes_to(read: CoreResult<RosterChain>) -> Value {
    match read {
        Err(error) => json!({ "refused": error.to_string() }),
        Ok(RosterChain::Accepted { chain }) => {
            json!({ "list": chain.roster_digest, "key": chain.group_key_digest, "at": chain.group_key_version })
        }
        Ok(RosterChain::Fork { of, version, sides, .. }) => {
            let keys: Vec<_> = sides.into_iter().map(|side| side.digest).collect();
            json!({ "fork": { "of": format!("{of:?}"), "version": version, "keys": keys } })
        }
    }
}

/* Every other order of up to three; of more, each one first, forwards and backwards. */
fn orders(list: &[String]) -> Vec<Vec<String>> {
    let turned = (0..list.len()).map(|at| [&list[at..], &list[..at]].concat());
    if list.len() < 3 {
        return turned.skip(1).collect();
    }
    turned.flat_map(|one| [one.clone(), one.into_iter().rev().collect()]).skip(1).collect()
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
        let (rosters, successions) = (served(case, "rosters"), served(case, "successions"));
        let chain = read(&cases, &rosters, &successions, pins(case), None);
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
        if let Some(pin) = pins(case).first() {
            assert_eq!(chain.group_key_digest, pin.group_key_digest, "{name}");
        }
        assert_eq!(json!(chain.policies().stand_in), case["standIn"], "{name}");
        for (area, keys) in case["folders"].as_object().into_iter().flatten() {
            assert_eq!(json!(chain.cache.area_keys[area].len()), *keys, "{name}");
        }
        // Read again from what this device kept of it.
        let pin = pin_after(vec![], Arc::clone(&chain), "2026-12-01T00:00:00.000Z".into()).unwrap();
        let kept = accept_kept(GROUP, chain.cache.clone(), vec![pin]).unwrap();
        assert_eq!(kept.group_key_digest, chain.group_key_digest, "{name}");
    }
}

#[test]
fn a_take_over_comes_to_the_same_in_whatever_order_it_is_served() {
    let cases = cases();
    for case in each(&cases, "takeovers") {
        let (rosters, successions) = (served(case, "rosters"), served(case, "successions"));
        let of = |rosters: &[String], successions: &[String]| {
            comes_to(read(&cases, rosters, successions, pins(case), None))
        };
        let expected = of(&rosters, &successions);
        for order in orders(&rosters) {
            assert_eq!(of(&order, &successions), expected, "{}: {order:?}", case["name"]);
        }
        for order in orders(&successions) {
            assert_eq!(of(&rosters, &order), expected, "{}: {order:?}", case["name"]);
        }
    }
}

/* A device that read the first lists before the others were there, and goes on from what it kept. */
#[test]
fn a_take_over_comes_to_the_same_from_any_list_this_device_kept() {
    let cases = cases();
    let list = |name: &String| parse_roster(&b(&cases["rosters"][name]["statement"])).unwrap();
    let replaced = |name: &String| {
        parse_succession_or_takeover(&b(&cases["successions"][name]["statement"])).unwrap().0.old_version
    };
    for case in each(&cases, "takeovers") {
        let name = &case["name"];
        let (rosters, successions) = (served(case, "rosters"), served(case, "successions"));
        let expected = comes_to(read(&cases, &rosters, &successions, pins(case), None));
        let mut went = 0;
        for last in case["rosters"].as_array().unwrap() {
            let last = list(&s(last));
            let upto = |name: &&String| list(name).roster_version <= last.roster_version;
            let first: Vec<_> = rosters.iter().filter(upto).cloned().collect();
            let later: Vec<_> = rosters
                .iter()
                .filter(|name| list(name).roster_version > last.roster_version)
                .cloned()
                .collect();
            // With the family's keys as they were then, and with every key there is by now.
            let then: Vec<_> =
                successions.iter().filter(|name| replaced(name) < last.group_key_version).cloned().collect();
            let sets = if then == successions { vec![then] } else { vec![then, successions.clone()] };
            for known in sets {
                // Read as a newcomer: a pin of a later list would not take the first ones alone.
                let before = match read(&cases, &first, &known, vec![], None) {
                    Ok(RosterChain::Accepted { chain }) => chain,
                    // What the first lists alone are refused for, the whole is too, unless a mark chooses.
                    _ => {
                        assert!(case.get("pin").is_some() || expected["refused"].is_string(), "{name}");
                        continue;
                    }
                };
                let onward =
                    comes_to(read(&cases, &later, &successions, pins(case), Some(before.cache.clone())));
                went += 1;
                // A device that kept another family key than the person's mark names has the warning.
                if pins(case).first().is_some_and(|pin| {
                    pin.key_version == before.group_key_version
                        && pin.group_key_digest != before.group_key_digest
                }) {
                    assert_eq!(onward["fork"]["of"], "GroupKey", "{name}: {onward}");
                    continue;
                }
                // Why it is refused may differ: the lists before are no longer there to look at.
                if expected["refused"].is_string() {
                    assert!(onward["refused"].is_string(), "{name}: {onward}");
                } else {
                    assert_eq!(onward, expected, "{name}");
                }
                // The words of two people over this list are of the key it is under, then and later.
                if let Ok(RosterChain::Accepted { chain }) =
                    read(&cases, &rosters, &successions, pins(case), None)
                {
                    let words = |chain: &AcceptedRosters| {
                        let who = &before.roster.members;
                        pair_code_at(chain, last.roster_version, &who[0].user_id, &who[1].user_id).unwrap()
                    };
                    assert_eq!(words(&chain), words(&before), "{name}");
                }
            }
        }
        assert!(went > 0, "{name}");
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
        // Nor where another list came after the one it brought its key for.
        let previous = signed(&cases["rosters"][s(&case["rosters"][lists - 2])]);
        let under = |list: &SignedGroupStatement| parse_roster(&list.statement).unwrap().group_key_version;
        if parse_takeover(&takeover.statement).is_err() || under(&roster) <= under(&previous) {
            continue;
        }
        // Without what is served beside them, which may be of the last list already.
        let but_last = |list: &str, count: usize| -> Vec<String> {
            case[list].as_array().unwrap()[..count - 1].iter().map(s).collect()
        };
        let (rosters, successions) = (but_last("rosters", lists), but_last("successions", keys));
        let before = match read(&cases, &rosters, &successions, vec![], None).unwrap() {
            RosterChain::Accepted { chain } => chain,
            fork => panic!("{fork:?}"),
        };
        let checked = group_takeover_check_next(before, takeover, roster, texts(&cases["mlDsaKeys"]), None);
        // The check is given these two alone, never what is served beside them (`alone`).
        let refused = case["refused"].is_string() && case.get("alone").is_none();
        assert_eq!(checked.is_err(), refused, "{}: {checked:?}", case["name"]);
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
fn a_manager_s_next_new_key_is_tied_to_the_take_over_s_list_or_a_later_one() {
    let cases = cases();
    let first = &cases["takeovers"][0];
    let chain =
        match read(&cases, &served(first, "rosters"), &served(first, "successions"), vec![], None).unwrap() {
            RosterChain::Accepted { chain } => chain,
            fork => panic!("{fork:?}"),
        };
    for case in each(&cases, "nextKeys") {
        let key = signed(&cases["successions"][s(&case["succession"])]);
        let checked = group_succession_check_next(Arc::clone(&chain), key, texts(&cases["mlDsaKeys"]));
        assert_eq!(
            checked.err().map(|e| json!(e.to_string())),
            case.get("refused").cloned(),
            "{}",
            case["name"]
        );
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
