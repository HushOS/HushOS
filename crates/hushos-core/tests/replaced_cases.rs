//! What a manager's device makes of what a key change's batch replaced in a
//! family folder, on the cases both twins are held to
//! (`fixtures/replaced-cases.md`); `packages/crypto/src/drive/replaced.test.ts`
//! holds the web to the same file. An answer the twins give differently would
//! have one device confirm what another still has to put back.

#[path = "common/replaced.rs"]
mod replaced;

use hushos_core::{
    replaced_page_of, settle_replaced, ReplacedAnswer, ReplacedAnswers, ReplacedFile, ReplacedNameAnswer,
    ReplacedWait,
};
use replaced::{ask_written, cases, judged, keys_written, verdict_written};
use serde_json::Value;

fn answers(of: &Value) -> ReplacedAnswers {
    let name = of["name"].as_object().map(|name| ReplacedNameAnswer {
        attested: name["attested"].as_bool().expect("a yes or no"),
        holds: name["holds"].as_bool().expect("a yes or no"),
        unsure: name.get("unsure").and_then(Value::as_bool).unwrap_or_default(),
    });
    let versions = of["versions"].as_object().expect("answers").iter().map(|(id, answer)| {
        let answer = match answer.as_str().expect("an answer") {
            "present" => ReplacedFile::Present,
            "kept" => ReplacedFile::Kept,
            "neither" => ReplacedFile::Neither,
            "unreachable" => ReplacedFile::Unreachable,
            "signed" => ReplacedFile::Signed,
            other => panic!("{other} is no answer"),
        };
        (id.clone(), answer)
    });
    ReplacedAnswers { name, versions: versions.collect() }
}

#[test]
fn every_case_has_the_verdicts_the_questions_and_the_keys_stated_for_it() {
    let cases = cases();
    assert!(cases.len() >= 42, "the cases are the web's, all of them");
    let mut settled = 0;
    for case in &cases {
        let what = case["name"].as_str().expect("a name");
        let judge = |page: &str| {
            judged(case, page).expect("a case").unwrap_or_else(|error| panic!("{what}: {error}"))
        };
        let judged = judge(&case["page"].to_string());
        let expected = case["expected"].as_array().expect("one for each item");
        let of = |field: &str| -> Vec<&Value> {
            expected.iter().filter(|each| !each[field].is_null()).map(|each| &each[field]).collect()
        };
        let verdicts: Vec<Value> = judged.verdicts.iter().map(verdict_written).collect();
        assert_eq!(verdicts.iter().collect::<Vec<_>>(), of("verdict"), "{what}");
        let asks: Vec<Value> = judged.asks.iter().map(ask_written).collect();
        assert_eq!(asks.iter().collect::<Vec<_>>(), of("ask"), "{what}");
        // Each by itself, out of the same page: what was said of it with the others, if anything was.
        for item in case["page"]["items"].as_array().expect("items") {
            let id = item["node"]["id"].as_str().expect("an id");
            let own =
                judge(&replaced_page_of(case["page"].to_string(), vec![id.to_owned()]).expect("a page"));
            assert_eq!(own.verdicts.len() + own.asks.len(), 1, "{what}: {id}");
            for verdict in judged.verdicts.iter().filter(|verdict| verdict.id == id) {
                if verdict.answer != (ReplacedAnswer::Wait { reason: ReplacedWait::Alone }) {
                    assert_eq!(own.verdicts.first(), Some(verdict), "{what}: {id}");
                }
            }
            // The key of a folder lost with it is that folder's own on these pages, where the server sends it
            // as a step too: without it the item waits, and is never taken for right.
            let inside = |item: &Value| {
                let rows = case["page"]["items"].as_array().expect("items");
                rows.iter().any(|folder| folder["node"]["id"] == item["node"]["parentId"])
            };
            for ask in judged.asks.iter().filter(|ask| ask.id == id) {
                if inside(item) {
                    let waits = ReplacedAnswer::Wait { reason: ReplacedWait::Folder };
                    assert_eq!(
                        own.verdicts.first().map(|verdict| &verdict.answer),
                        Some(&waits),
                        "{what}: {id}"
                    );
                } else {
                    assert_eq!(own.asks.first(), Some(ask), "{what}: {id}");
                }
            }
        }
        for (ask, each) in judged.asks.iter().zip(expected.iter().filter(|each| !each["ask"].is_null())) {
            assert_eq!(keys_written(&judged, &ask.id), each["keys"], "{what}");
            for step in each["settles"].as_array().expect("answers") {
                let verdict = settle_replaced(ask, &answers(&step["answers"]));
                assert_eq!(verdict_written(&verdict), step["verdict"], "{what}: {}", step["answers"]);
                settled += 1;
            }
        }
    }
    assert!(settled >= 30, "{settled} answers");
}

#[test]
fn a_page_no_honest_server_sends_is_refused_whole() {
    let case = &cases()[0];
    assert!(judged(case, &case["page"].to_string()).expect("a case").is_ok());
    type Edit = fn(&mut Value);
    let edits: [(&str, Edit); 8] = [
        ("two records for one version", |item| again(&mut item["replaced"]["parts"], 1)),
        ("two for one name", |item| again(&mut item["replaced"]["parts"], 0)),
        ("a name's before the first", |item| item["replaced"]["parts"][0]["metadataVersion"] = 0.into()),
        ("a name's after the item's", |item| {
            let now = item["node"]["metadataVersion"].as_u64().expect("a number");
            item["replaced"]["parts"][0]["metadataVersion"] = (now + 1).into();
        }),
        ("of a name and a version", |item| {
            item["replaced"]["parts"][0]["versionId"] = item["replaced"]["parts"][1]["versionId"].clone();
        }),
        ("of neither", |item| item["replaced"]["parts"][0]["metadataVersion"] = Value::Null),
        ("an id in capitals", |item| {
            let id = item["replaced"]["parts"][1]["versionId"].as_str().expect("an id").to_uppercase();
            item["replaced"]["parts"][1]["versionId"] = id.into();
        }),
        ("one version twice", |item| again(&mut item["versions"], 0)),
    ];
    for (what, edit) in edits {
        let mut page = case["page"].clone();
        edit(&mut page["items"][0]);
        assert!(judged(case, &page.to_string()).expect("a case").is_err(), "{what}");
    }
}

/* The one item of a case that waits for nothing but a past key's entry, and what is asked of it. */
fn with_a_past() -> Value {
    let name = "a past key’s entry that names no list, and all else as it was";
    cases().into_iter().find(|case| case["name"] == name).expect("the case")
}

#[test]
fn a_file_with_more_past_keys_or_versions_than_a_key_change_takes_waits() {
    let case = with_a_past();
    let judge = |page: &Value| judged(&case, &page.to_string()).expect("a case").expect("a page");
    let before = judge(&case["page"]).asks;
    assert_eq!(before.len(), 1);
    let text = |bytes: Vec<u8>| hushos_core::base64url_encode(bytes);
    for field in ["entries", "kept", "versions"] {
        let row = |n: usize| {
            let mut id = vec![0; 16];
            id[..8].copy_from_slice(&n.to_be_bytes());
            let mut row = case["page"]["items"][0]["past"]["entries"][0].clone();
            row["keyId"] = text(id).into();
            row["keyEnvelope"] = if field == "kept" { text(vec![7; 168]).into() } else { Value::Null };
            row["waits"] = false.into();
            if field == "versions" {
                row =
                    serde_json::json!({ "id": case["page"]["items"][0]["versions"][0]["id"], "keyId": null });
            }
            row
        };
        let mut page = case["page"].clone();
        let rows = |page: &mut Value, many: usize| {
            let rows = page["items"][0]["past"][field].as_array_mut().expect("rows");
            (rows.len()..many).for_each(|n| rows.push(row(n)));
        };
        rows(&mut page, 1000);
        assert_eq!(judge(&page).asks, before, "{field}");
        rows(&mut page, 1001);
        let over = judge(&page);
        assert!(over.asks.is_empty(), "{field}");
        let waits = ReplacedAnswer::Wait { reason: ReplacedWait::Unnamed };
        assert_eq!(over.verdicts[0].answer, waits, "{field}");
    }
}

#[test]
fn an_earlier_version_s_record_is_the_item_s_whatever_the_page_has_beside_its_name() {
    let case = cases().into_iter().find(|case| {
        let versions = case["page"]["items"][0]["past"]["versions"].as_array();
        versions.is_some_and(|versions| !versions.is_empty())
    });
    let case = case.expect("a case with a version");
    let judge = |page: &Value| {
        let judged = judged(&case, &page.to_string()).expect("a case").expect("a page");
        (judged.verdicts.clone(), judged.asks.clone())
    };
    let before = judge(&case["page"]);
    let mut page = case["page"].clone();
    let item = &mut page["items"][0];
    let own = item["versions"][0].clone();
    for version in item["past"]["versions"].as_array_mut().expect("versions") {
        for field in ["objectId", "contentSuite", "signer", "signature"] {
            version[field] = own[field].clone();
        }
        version["contentKeyEnvelope"] = hushos_core::base64url_encode(vec![7; 84]).into();
    }
    assert_eq!(judge(&page), before);
}

fn again(rows: &mut Value, at: usize) {
    let row = rows[at].clone();
    rows.as_array_mut().expect("rows").push(row);
}
