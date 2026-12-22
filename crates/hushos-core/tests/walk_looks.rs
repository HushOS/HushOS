//! What a walk makes of its looks, on pages of the shared cases
//! (`fixtures/look-cases.md`). A mistake here sets aside an item that isn't the
//! change's, gives a dead key a second time, or asks for the same look for ever.

#[path = "common/look.rs"]
mod look;

use hushos_core::{AgainAt, Integrity, ItemAt, LastTry, LookStep, LookedName, SetAsideResult, WalkLooks};
use look::{cases, family, page, workspace_keys};
use serde_json::{json, Value};
use std::sync::Arc;

struct Walk {
    looks: Arc<WalkLooks>,
    case: Value,
    page: Value,
    id: String,
    seq: u64,
}

/* A walk of `root` (the case's first item, unless told) that met that item and couldn't re-key it. */
fn walk(name: &str, root: Option<&str>, target_epoch: u64) -> Walk {
    let case = cases().into_iter().find(|case| case["name"] == name).unwrap_or_else(|| panic!("{name}"));
    let page: Value = serde_json::from_str(&page(&case)).expect("JSON");
    let node = &page["items"][0]["node"];
    let id = node["id"].as_str().expect("an id").to_owned();
    let seq = node["changeSeq"].as_u64().expect("a change number");
    let workspace = case["workspaceId"].as_str().expect("an id").to_owned();
    let looks = WalkLooks::new(workspace, root.unwrap_or(&id).to_owned(), target_epoch);
    assert!(looks.failed(id.clone(), Some(seq)), "a look at it is to come");
    Walk { looks, case, page, id, seq }
}

impl Walk {
    fn answer(&self) -> LookStep {
        self.looks
            .answered_as(&workspace_keys(&self.case), family(&self.case).as_ref(), &self.page.to_string())
            .expect("a page that is whole")
    }

    fn asked(&self) -> Vec<String> {
        self.looks.ask().map(|ask| ask.items).unwrap_or_default()
    }

    fn done(&self, change_seq: u64) -> Vec<ItemAt> {
        let result = SetAsideResult { id: self.id.clone(), done: true, change_seq: Some(change_seq) };
        self.looks.set_aside(vec![result])
    }
}

const NOBODYS: &str = "a key that opens for nobody";

#[test]
fn an_item_nothing_opens_is_set_aside_and_not_looked_at_again_until_it_changes() {
    let walk = walk(NOBODYS, None, 9);
    assert_eq!(walk.asked(), std::slice::from_ref(&walk.id));
    let step = walk.answer();
    assert_eq!(step.freeze, [ItemAt { id: walk.id.clone(), change_seq: walk.seq }]);
    assert_eq!(walk.done(walk.seq + 1), [ItemAt { id: walk.id.clone(), change_seq: walk.seq + 1 }]);
    assert!(walk.asked().is_empty());
    assert!(walk.looks.settle(), "the change closes around it");
    assert!(!walk.looks.settle(), "said once");
    assert!(!walk.looks.failed(walk.id.clone(), Some(walk.seq)));
    assert!(walk.looks.failed(walk.id.clone(), Some(walk.seq + 1)), "it changed");
}

/* Deleting forever is offered for these: never for one that a kept key left out of the page may open. */
#[test]
fn only_what_nothing_opens_for_certain_is_said_to_open_nowhere() {
    let walk = walk("too much above it, and its key doesn’t", None, 9);
    assert_eq!(walk.asked().len(), 1);
    assert_eq!(walk.answer().freeze.len(), 1);
    assert!(walk.done(walk.seq + 1).is_empty());
    assert!(walk.looks.settle(), "set aside all the same");
}

/* The change isn't that item's: setting it aside from here would take it out of its own folder's reach. */
#[test]
fn an_item_outside_the_change_is_never_set_aside() {
    let walk = walk(NOBODYS, Some("99999999-9999-4999-8999-999999999999"), 9);
    walk.asked();
    assert_eq!(walk.answer(), LookStep::default());
    assert!(walk.looks.take_shut_above(), "the change's own item can't have new keys under it");
    assert!(!walk.looks.take_shut_above(), "said once");
}

/* A folder that opens for nobody holds up all that is in it: found through any one of them. */
#[test]
fn a_folder_above_that_doesn_t_open_is_looked_at_next() {
    let walk = walk("in a folder that opens for nobody itself", None, 9);
    walk.asked();
    assert_eq!(walk.answer(), LookStep::default());
    let folder = walk.page["items"][0]["node"]["parentId"].as_str().expect("an id").to_owned();
    assert_eq!(walk.asked(), [folder]);
    assert!(!walk.looks.settle(), "nothing was found yet");
    assert!(!walk.looks.failed(walk.id.clone(), Some(walk.seq)));
}

#[test]
fn an_item_left_undecided_is_looked_at_again_once_something_moved() {
    let walk = walk("in a folder that opens for nobody itself", None, 9);
    walk.asked();
    walk.answer();
    assert!(!walk.looks.failed(walk.id.clone(), Some(walk.seq)), "as it was, nothing new is to be learnt");
    walk.done(walk.seq);
    assert!(walk.looks.settle());
    assert!(walk.looks.failed(walk.id.clone(), Some(walk.seq)), "its folder may have a key by now");
}

#[test]
fn a_kept_name_goes_back_with_its_words_and_as_what_it_verified() {
    let walk = walk("noise for a name, the one before kept", None, 9);
    walk.asked();
    let step = walk.answer();
    assert_eq!(step.names, [LookedName { id: walk.id.clone(), version: 1 }]);
    let parts = walk.looks.parts(walk.id.clone(), walk.seq).expect("decided").parts;
    let back = parts.put_back.expect("a name");
    assert_eq!(
        hushos_core::base64url_encode(back.envelope),
        walk.page["items"][0]["names"][0]["metadataEnvelope"].as_str().unwrap()
    );
    assert_eq!(back.prior, Integrity::Unchecked, "nothing is vouched for before the app checked it");
    walk.looks.checked(walk.id.clone(), Integrity::Verified);
    let parts = walk.looks.parts(walk.id.clone(), walk.seq).expect("decided").parts;
    assert_eq!(parts.put_back.expect("a name").prior, Integrity::Verified);
    assert!(walk.looks.parts(walk.id.clone(), walk.seq + 1).is_none(), "it changed since");
}

#[test]
fn a_dead_key_is_given_again_at_a_fresh_epoch_from_the_one_before_it() {
    let walk = walk("the same, with what its writers sealed kept beside it", None, 1);
    walk.asked();
    let step = walk.answer();
    assert_eq!(step.again, std::slice::from_ref(&walk.id));
    walk.looks.given_again(step.again, 41);
    assert_eq!(walk.looks.again(walk.id.clone()), Some(AgainAt { epoch: 41, before: true }));
    walk.looks.landed(vec![walk.id.clone()]);
    assert_eq!(walk.looks.again(walk.id.clone()), None);
}

/* At the target, a family's walk carries no key only a kept one leads to: below it, the change gives it one anyway. */
#[test]
fn an_item_at_the_target_that_only_a_kept_key_opens_is_given_another() {
    let name = "an older one moved into it with noise";
    let at = walk(name, None, 1);
    let epoch = at.page["items"][0]["node"]["keyEpoch"].as_u64().unwrap();
    at.asked();
    let step = at.answer();
    assert_eq!(step.again, std::slice::from_ref(&at.id));
    at.looks.given_again(step.again, 41);
    assert_eq!(at.looks.again(at.id.clone()), Some(AgainAt { epoch: 41, before: false }));
    let below = walk(name, None, epoch + 1);
    below.asked();
    assert!(below.answer().again.is_empty());
}

/*
 * Such an item is no work, so nothing else in the change comes back to it: left at that, what is in it stays under
 * a key nobody has. Looked at for ever as it was, the change would never end.
 */
#[test]
fn one_the_server_didn_t_take_is_looked_at_again_and_given_another_only_once_it_changed() {
    let mut walk = walk("the same, with what its writers sealed kept beside it", None, 1);
    walk.asked();
    walk.looks.given_again(walk.answer().again, 41);
    assert!(walk.looks.settle());
    walk.looks.not_given(vec![walk.id.clone()]);
    assert_eq!(walk.looks.again(walk.id.clone()), None);
    assert!(walk.looks.parts(walk.id.clone(), walk.seq).is_none());
    assert_eq!(walk.asked(), std::slice::from_ref(&walk.id));
    assert_eq!(walk.answer(), LookStep::default(), "as it was, it would be refused again");
    assert!(!walk.looks.settle(), "and the walk goes on past it");
    assert!(!walk.looks.failed(walk.id.clone(), Some(walk.seq)));

    walk.page["items"][0]["node"]["changeSeq"] = json!(walk.seq + 1);
    assert!(walk.looks.failed(walk.id.clone(), Some(walk.seq + 1)));
    walk.asked();
    let step = walk.answer();
    assert_eq!(step.again, std::slice::from_ref(&walk.id));
    walk.looks.given_again(step.again, 42);
    assert_eq!(walk.looks.again(walk.id.clone()), Some(AgainAt { epoch: 42, before: true }));
}

/* Its row was asked for after the look, and may be newer: a look that sees that change hasn't been had. */
#[test]
fn one_that_changed_between_the_look_and_the_batch_is_given_another() {
    let mut walk = walk("the same, with what its writers sealed kept beside it", None, 1);
    walk.asked();
    walk.looks.given_again(walk.answer().again, 41);
    assert!(walk.looks.settle());
    // Its row has a newer number than the look: nothing decided fits it, so it isn't sent.
    assert!(walk.looks.parts(walk.id.clone(), walk.seq + 1).is_none());
    walk.looks.not_given(vec![walk.id.clone()]);
    walk.page["items"][0]["node"]["changeSeq"] = json!(walk.seq + 1);
    walk.asked();
    assert_eq!(walk.answer().again, std::slice::from_ref(&walk.id));
}

const DEAD: &str = "the same, with what its writers sealed kept beside it";

/* The look that is waited for says it is to have another key, and the server takes none. */
fn refused(walk: &Walk, epoch: u64) {
    assert_eq!(walk.asked(), std::slice::from_ref(&walk.id));
    let step = walk.answer();
    assert_eq!(step.again, std::slice::from_ref(&walk.id));
    walk.looks.given_again(step.again, epoch);
    walk.looks.not_given(vec![walk.id.clone()]);
    walk.asked();
    assert_eq!(walk.answer(), LookStep::default());
}

/*
 * It is no work, so nothing else holds the change open for it: ended then, the folder would lose the key it had
 * before. Set aside, it keeps that, and as it was last seen: one that changed since may open.
 */
#[test]
fn one_that_gets_no_other_key_is_tried_once_more_and_then_set_aside_as_it_was_last_seen() {
    let mut walk = walk(DEAD, None, 1);
    assert_eq!(walk.looks.from_the_top(), None);
    refused(&walk, 41);
    assert!(walk.looks.from_the_top().is_some());

    let look = LastTry { look: true, freeze: vec![] };
    assert_eq!(walk.looks.last_try(), look);
    refused(&walk, 42);
    let aside = |seq| LastTry { look: false, freeze: vec![ItemAt { id: walk.id.clone(), change_seq: seq }] };
    let (first, second) = (aside(walk.seq), aside(walk.seq + 1));
    assert_eq!(walk.looks.last_try(), first);

    // Changed since: looked at once more, and set aside as that look had it, or not at all.
    let id = vec![walk.id.clone()];
    assert!(walk.looks.set_aside_last(first.freeze, vec![], id.clone()));
    walk.page["items"][0]["node"]["changeSeq"] = json!(walk.seq + 1);
    refused(&walk, 43);
    assert_eq!(walk.looks.last_try(), second);
    assert!(!walk.looks.set_aside_last(second.freeze.clone(), vec![], id.clone()), "not without end");
    assert!(walk.looks.from_the_top().is_some());
    assert!(walk.looks.set_aside_last(second.freeze, id, vec![]));
    assert_eq!(walk.looks.from_the_top(), None);
}

#[test]
fn one_the_server_doesn_t_set_aside_for_another_reason_stops_the_walk() {
    let walk = walk(DEAD, None, 1);
    refused(&walk, 41);
    walk.looks.last_try();
    refused(&walk, 42);
    assert!(!walk.looks.set_aside_last(walk.looks.last_try().freeze, vec![], vec![]));
    assert!(walk.looks.from_the_top().is_some());
}

#[test]
fn one_that_got_its_key_or_is_gone_is_owed_nothing() {
    let mut walk = walk(DEAD, None, 1);
    walk.asked();
    walk.looks.given_again(walk.answer().again, 41);
    assert!(walk.looks.from_the_top().is_some());
    walk.looks.landed(vec![walk.id.clone()]);
    assert_eq!(walk.looks.from_the_top(), None);

    assert!(walk.looks.failed(walk.id.clone(), Some(walk.seq + 1)));
    walk.page["items"][0]["node"]["changeSeq"] = json!(walk.seq + 1);
    walk.asked();
    walk.answer();
    assert!(walk.looks.from_the_top().is_some());
    walk.looks.last_try();
    walk.asked();
    walk.page["items"] = json!([]);
    walk.answer();
    assert_eq!(walk.looks.from_the_top(), None);
}

/* Someone else's to finish: a member's phone is served no look, and may set nothing aside. */
#[test]
fn a_walk_that_isn_t_served_looks_leaves_the_change_open_for_a_folder_it_couldn_t_open() {
    let walk = walk(NOBODYS, None, 9);
    walk.looks.refuse();
    assert_eq!(walk.looks.from_the_top(), None);
    walk.looks.shut("88888888-8888-4888-8888-888888888888".into());
    assert!(walk.looks.from_the_top().is_some());
    assert_eq!(walk.looks.last_try(), LastTry::default());
}

/* A look that couldn't say isn't a reason to set it aside: it may open. */
#[test]
fn one_a_look_can_t_judge_is_never_set_aside() {
    let walk = walk("the same, on a page that is cut", None, 1);
    for _ in 0..2 {
        walk.asked();
        assert!(walk.answer().freeze.is_empty());
        assert!(walk.looks.from_the_top().is_some());
        walk.looks.last_try();
    }
    assert_eq!(walk.looks.last_try(), LastTry::default());
}

/* All in a folder set aside keeps its keys: asked for by itself the server would refuse it, and the change never end. */
#[test]
fn what_is_in_a_folder_set_aside_goes_with_it() {
    let walk = walk(DEAD, None, 1);
    walk.asked();
    walk.answer();
    let parent = walk.page["items"][0]["node"]["parentId"].as_str().expect("an id").to_owned();
    walk.looks.shut(parent.clone());
    walk.looks.set_aside(vec![SetAsideResult { id: parent, done: true, change_seq: Some(walk.seq + 9) }]);
    assert_eq!(walk.looks.from_the_top(), None);
}

#[test]
fn what_the_server_left_out_is_asked_for_again_and_a_lost_answer_too() {
    let mut walk = walk(NOBODYS, None, 9);
    assert_eq!(walk.asked(), walk.asked(), "until it is answered");
    let left = "88888888-8888-4888-8888-888888888888";
    walk.page["left"] = json!([left]);
    walk.answer();
    assert_eq!(walk.asked(), [left]);
    // Not in the drive any more: not asked for a second time.
    walk.page["left"] = json!([]);
    walk.answer();
    assert!(!walk.looks.failed(left.into(), None));
}

#[test]
fn a_walk_that_isn_t_served_looks_asks_for_no_more() {
    let walk = walk(NOBODYS, None, 9);
    walk.asked();
    walk.looks.refuse();
    assert!(walk.looks.ask().is_none());
    assert!(!walk.looks.failed("another".into(), Some(1)));
    assert!(walk.looks.parts(walk.id.clone(), walk.seq).is_none());
}
