//! What a device makes of the keys and names kept when someone else's move or
//! rename replaced them, on the cases both twins are held to
//! (`fixtures/kept-cases.md`); `packages/crypto/src/drive/kept.test.ts` holds
//! the web to the same file. An answer the twins give differently would have
//! one device confirm what another still needs.

#[path = "common/kept.rs"]
mod kept;

use hushos_core::kept_item_page;
use kept::{cases, judged, outcome};
use serde_json::{json, Value};

#[test]
fn every_case_has_the_verdict_and_the_keys_stated_for_it() {
    let cases = cases();
    assert!(cases.len() >= 42, "the cases are the web's, all of them");
    for case in &cases {
        let by_id = |list: &serde_json::Value| {
            let mut list = list.as_array().expect("a list").clone();
            list.sort_by_key(|verdict| verdict["id"].as_str().map(str::to_owned));
            list
        };
        // Null for a page that is refused whole.
        if case["expected"].is_null() {
            assert!(outcome(case).is_none(), "{}", case["name"]);
            continue;
        }
        let got = outcome(case).unwrap_or_else(|| panic!("{} was refused", case["name"]));
        assert_eq!(by_id(&got), by_id(&case["expected"]), "{}", case["name"]);
    }
}

/*
 * A page this device's tries ran out on is taken an item at a time from the page in hand: each must come
 * out as it does beside the others. Fails if the item's page leaves out a folder or a step that decides it.
 */
#[test]
fn an_item_s_own_page_says_of_it_what_the_whole_page_says() {
    let mut looked_at = 0;
    for mut case in cases() {
        let Some(Value::Array(whole)) = outcome(&case) else { continue };
        let page = case["page"].to_string();
        // With the case's own limit on the tries, only what it left for later is to be compared.
        let limited = !case["tries"].is_null();
        for verdict in whole {
            let id = verdict["id"].as_str().expect("an id").to_owned();
            let Some(alone) = kept_item_page(page.clone(), id) else {
                assert_eq!(case["page"]["cut"], json!(true), "{}", case["name"]);
                continue;
            };
            case["tries"] = Value::Null;
            case["page"] = serde_json::from_str(&alone).expect("JSON");
            let alone = outcome(&case).expect("a page that is whole");
            if verdict["for"] == "alone" {
                assert_ne!(alone[0]["for"], "alone", "{}", case["name"]);
            } else if !limited {
                assert_eq!(alone, json!([verdict]), "{}", case["name"]);
            }
            looked_at += 1;
        }
    }
    assert!(looked_at > 60, "{looked_at} items");
    assert!(kept_item_page("{}".into(), "x".into()).is_none());
}
