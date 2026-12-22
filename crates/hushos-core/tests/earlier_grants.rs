//! A person's own grants of a family folder's earlier keys, on the cases both
//! twins are held to (`fixtures/earlier-grant-cases.json`, written by
//! `packages/crypto/scripts/earlier-grant-cases.ts`);
//! `packages/crypto/src/groups/earlier-grants.test.ts` holds the web to the
//! same file. A key taken here that the member list doesn't name would open
//! whatever the server made up under it.

mod common;

use common::groups::*;
use hushos_core::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../fixtures/earlier-grant-cases.json")).expect("the cases are JSON")
}

fn chain_of(value: &Value) -> Arc<AcceptedRosters> {
    let served: HashMap<String, String> = serde_json::from_value(value["mlDsaKeys"].clone()).unwrap();
    let accepted = accept_rosters(
        GROUP.into(),
        group_public_key(group_seed(1)).unwrap(),
        Some(GroupAnchor::Created),
        vec![],
        value["rosters"].as_array().unwrap().iter().map(signed_of).collect(),
        vec![],
        served,
        reader(),
        None,
    );
    match accepted.expect("the list verifies here") {
        RosterChain::Accepted { chain } => chain,
        fork => panic!("the list forked: {fork:?}"),
    }
}

#[test]
fn every_case_opens_to_the_key_or_is_refused_in_the_words_stated_for_it() {
    let fixture = fixture();
    let chains: HashMap<String, Arc<AcceptedRosters>> = fixture["chains"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(name, value)| (name.clone(), chain_of(value)))
        .collect();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() >= 33, "the cases are the web's, all of them");
    for case in cases {
        let name = s(case, "name");
        let who = person_at(n(&case["reader"], "n") as u8, n(&case["reader"], "keyVersion") as u8);
        let opened = area_grant_open_earlier(
            b(case, "envelope"),
            grant_ctx_of(&case["ctx"]),
            chains[&s(case, "chain")].clone(),
            s(case, "areaIdSeed"),
            s(&case["claim"], "userId"),
            n(&case["claim"], "keyVersion"),
            &who.keys,
        );
        let answer = match opened {
            Ok(key) => json!({ "key": e(&key) }),
            // It doesn't decrypt, which each twin says in words of its own.
            Err(CoreError::Sealed(_)) => json!("unopened"),
            Err(error) => json!({ "refused": error.to_string() }),
        };
        assert_eq!(answer, case["expected"], "{name}");
    }
}
