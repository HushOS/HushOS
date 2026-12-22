//! What a key change does with items that failed in it, on the cases both twins
//! are held to (`fixtures/look-cases.md`); `packages/crypto/src/drive/look.test.ts`
//! holds the web to the same file. An answer the twins give differently would
//! have a phone set aside, or seal again without its name, what the web can open.

#[path = "common/look.rs"]
mod look;

use hushos_core::{judge_look, LookPaths};
use look::{cases, judged, list, page, workspace_keys, written};
use serde_json::{json, Value};

#[test]
fn every_case_has_the_verdict_stated_for_it() {
    let cases = cases();
    assert!(cases.len() >= 59, "the cases are the web's, all of them");
    for case in &cases {
        let (look, folders) = judged(case)
            .expect("a case's shape")
            .unwrap_or_else(|error| panic!("{} was refused: {error}", case["name"]));
        assert_eq!(written(&look), case["expected"], "{}", case["name"]);
        // What the next look leaves out: only a folder there is a key for, or it would look like one the page
        // has nothing of.
        assert!(folders.iter().all(|(.., keys)| *keys > 0), "{}", case["name"]);
        if let Some(led) = case["folders"].as_array() {
            let folders = folders
                .iter()
                .map(|(id, epoch, whole, _)| json!({ "nodeId": id, "keyEpoch": epoch, "whole": whole }));
            assert_eq!(folders.collect::<Vec<_>>(), *led, "{}", case["name"]);
        }
    }
}

/*
 * The server leaves out of a walk's next look what leads to the folders the walk named as had. The same items
 * must come out the same from the keys the walk kept, and only from those. Fails if a look forgets a folder it
 * says it has: what is in it would wait, or be set aside.
 */
#[test]
fn a_walk_s_next_look_goes_on_from_the_folders_it_has() {
    let mut from_the_walk = 0;
    for case in cases().iter().filter(|case| case["family"].is_null() && case["known"].is_null()) {
        let id = || case["workspaceId"].as_str().expect("an id").to_owned();
        let look =
            |page: &Value, paths| judge_look(id(), workspace_keys(case), page.to_string(), paths, None);
        let whole: Value = serde_json::from_str(&page(case)).expect("JSON");
        let paths = LookPaths::new();
        let first = written(&look(&whole, paths.clone()).expect("a page that is whole"));
        let had = paths.had();
        let mut left_out = whole.clone();
        left_out["steps"] = json!([]);
        for folder in left_out["above"].as_array_mut().expect("folders") {
            folder["keys"] = json!([]);
        }
        let alone = written(&look(&left_out, LookPaths::new()).expect("a page that is whole"));
        if alone == first || had.is_empty() {
            continue;
        }
        // Only where the walk has every folder an item was or is in did the server leave all of that out.
        let has = |folder: &Value, epoch: &Value| {
            had.iter().any(|had| json!(had.node_id) == *folder && json!(had.key_epoch) == *epoch)
        };
        let all = list(&whole["items"]).all(|item| {
            let node = &item["node"];
            has(&node["parentId"], &node["parentKeyEpoch"])
                && (node["prevParentKeyEpoch"].is_null()
                    || has(&node["parentId"], &node["prevParentKeyEpoch"]))
                && list(&item["keys"]).all(|key| has(&key["parentId"], &key["parentKeyEpoch"]))
        });
        if all {
            assert_eq!(written(&look(&left_out, paths).expect("whole")), first, "{}", case["name"]);
            from_the_walk += 1;
        }
    }
    assert!(from_the_walk > 0, "no case was opened by what the walk had");
}

/* A page without an item's versions says nothing of what a key change must seal again: refused whole. */
#[test]
fn a_look_that_leaves_an_item_s_versions_out_is_refused() {
    let case = &cases()[0];
    let mut page: Value = serde_json::from_str(&page(case)).expect("JSON");
    page["items"][0].as_object_mut().expect("an item").remove("versions");
    let id = case["workspaceId"].as_str().expect("an id").to_owned();
    assert!(judge_look(id, workspace_keys(case), page.to_string(), LookPaths::new(), None).is_err());
}
