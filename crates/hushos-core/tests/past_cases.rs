//! What becomes of a file's past keys, on the cases both twins are held to (`fixtures/past-cases.md`);
//! `packages/crypto/src/drive/past-cases.test.ts` holds the web to the same file. A key change that the twins
//! would make differently leaves versions one of them can't open or confirm, and a comparison that they would
//! answer differently has one device put back what the other just made.

use hushos_core::{judged_case, ring_case, version_case};
use serde_json::{json, Value};

/* Each case of a section, by what it is called. */
fn hold(section: &str, at_least: usize, answer: impl Fn(&Value) -> Option<Value>) {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/past-cases.json");
    let fixture: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("fixture")).expect("JSON");
    let cases = fixture[section].as_array().expect("cases");
    assert!(cases.len() >= at_least, "the cases are the web's, all of them");
    let wrong: Vec<String> = cases
        .iter()
        .filter_map(|case| {
            let answer =
                answer(case).unwrap_or_else(|| panic!("{}: not in the shape of a case", case["name"]));
            (answer != case["expected"])
                .then(|| format!("{}\n  is       {answer}\n  has to be {}", case["name"], case["expected"]))
        })
        .collect();
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn a_key_change_carries_past_keys_as_every_case_states() {
    hold("rings", 40, |case| Some(ring_case(case)?.unwrap_or_else(|_| json!({ "refused": true }))));
}

#[test]
fn a_comparison_puts_right_what_every_case_states() {
    hold("judged", 50, |case| Some(judged_case(case)?.expect("no case is refused")));
}

#[test]
fn a_reader_finds_a_version_under_what_every_case_states() {
    hold("versions", 18, |case| Some(version_case(case)?.expect("no case is refused")));
}
