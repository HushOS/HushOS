//! What a save run's clean-up says it made (`fixtures/made-cases.json`), as this
//! core gives it; `packages/crypto/src/drive/made.test.ts` holds the web and the
//! server to the same file. A digest the twins give differently would have the
//! server keep in the Trash everything a phone asks it to delete.

use hushos_core::*;
use serde_json::Value;

#[test]
fn every_case_is_what_the_server_makes_of_it() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/made-cases.json");
    let fixture: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("fixture")).expect("JSON");
    let cases = fixture["cases"].as_array().expect("cases");
    assert!(cases.len() >= 10);
    for case in cases {
        let key = case["made"]["key"].as_str().expect("key").to_owned();
        let mut made = Made { key, ..nothing_made().expect("nothing") };
        for item in case["items"].as_array().expect("items") {
            let text = |key: &str| item[key].as_str().map(str::to_owned);
            let item = MadeItem {
                id: text("id").expect("id"),
                parent_id: text("parentId").expect("parentId"),
                metadata_version: item["metadataVersion"].as_u64().expect("version") as u32,
                version_id: text("versionId"),
            };
            made = made_with(made, item).expect("made");
        }
        assert_eq!(u64::from(made.count), case["made"]["count"], "{}", case["name"]);
        assert_eq!(made.digest, case["made"]["digest"], "{}", case["name"]);
    }
}

#[test]
fn a_record_that_cannot_be_read_is_refused_rather_than_added_to() {
    let item = MadeItem { id: "a".into(), parent_id: "b".into(), metadata_version: 1, version_id: None };
    for broken in [String::new(), "0".repeat(63), "g".repeat(64), "é".repeat(32)] {
        let nothing = nothing_made().expect("nothing");
        assert!(made_with(Made { digest: broken.clone(), ..nothing.clone() }, item.clone()).is_err());
        assert!(made_with(Made { key: broken, ..nothing }, item.clone()).is_err());
    }
}
