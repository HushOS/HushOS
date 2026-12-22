//! Never twice, and never left out for a copy that isn't there. Each case here
//! going wrong either fills somebody's space with copies or, worse, leaves a
//! photo without a backup while the phone says it has one.

use hushos_core::*;

fn sent(mark: Option<&str>, fingerprint: Option<&str>, blanked: bool) -> Option<PhotoSent> {
    Some(PhotoSent { mark: mark.map(Into::into), fingerprint: fingerprint.map(Into::into), blanked })
}
fn look(listed: Option<PhotoSent>, mark: Option<&str>) -> PhotoStep {
    photo_look(listed, mark.map(Into::into), true, false)
}
fn said(copies: &[(&str, bool)]) -> Vec<CopySaid> {
    copies.iter().map(|&(state, placed)| CopySaid { state: state.into(), placed }).collect()
}

#[test]
fn only_an_unchanged_mark_leaves_a_photo_unread() {
    assert_eq!(look(sent(Some("7"), Some("a"), false), Some("7")), PhotoStep::Leave);
    assert_eq!(look(None, Some("7")), PhotoStep::Read);
    assert_eq!(look(sent(Some("7"), Some("a"), false), Some("8")), PhotoStep::Read);
    // A folder that gives no date: two nothings are not the same date.
    assert_eq!(look(sent(None, Some("a"), false), None), PhotoStep::Read);
    // The library was made anew: its marks say nothing.
    assert_eq!(photo_look(sent(Some("7"), Some("a"), false), Some("7".into()), true, true), PhotoStep::Read);
}

#[test]
fn an_edit_goes_up_beside_the_original_and_a_favourite_does_not() {
    let listed = || sent(Some("7"), Some("a"), false);
    assert_eq!(photo_compare(listed(), "a".into(), true, true), PhotoStep::Same);
    assert_eq!(photo_compare(listed(), "b".into(), true, false), PhotoStep::Edited);
    // It changed while it was sent, so nobody knows what went up.
    assert_eq!(photo_compare(sent(Some("7"), None, false), "a".into(), true, false), PhotoStep::Edited);
}

/// Two phones on one library each find the same edit, and an edit undone is the original again.
#[test]
fn an_edit_hushos_has_already_is_asked_about() {
    assert_eq!(photo_compare(sent(Some("7"), Some("a"), false), "b".into(), true, true), PhotoStep::Ask);
    assert_eq!(photo_compare(sent(Some("7"), None, false), "b".into(), true, true), PhotoStep::Ask);
}

/// Android hid the place when it was sent, and shows it now; nothing in its library says so.
#[test]
fn a_blanked_photo_is_read_again_once_its_place_is_shown() {
    let listed = || sent(Some("7"), Some("a"), true);
    assert_eq!(photo_look(listed(), Some("7".into()), false, false), PhotoStep::Leave);
    assert_eq!(photo_look(listed(), Some("7".into()), true, false), PhotoStep::Read);
    for matched in [false, true] {
        assert_eq!(photo_compare(listed(), "b".into(), true, matched), PhotoStep::Original);
    }
    // Still hidden: other bytes are an edit.
    assert_eq!(photo_compare(listed(), "b".into(), false, false), PhotoStep::Edited);
}

#[test]
fn a_match_is_asked_about_and_never_believed() {
    assert_eq!(photo_compare(None, "a".into(), true, true), PhotoStep::Ask);
    assert_eq!(photo_compare(None, "a".into(), true, false), PhotoStep::Send);
}

#[test]
fn only_a_whole_copy_in_the_right_place_stands_for_a_photo() {
    assert_eq!(photo_answered(2, said(&[("gone", false), ("there", true)])), PhotoAnswer::Kept { copy: 1 });
    // In a family's folder, or in another than the one asked about: others may delete it.
    assert_eq!(photo_answered(1, said(&[("there", false)])), PhotoAnswer::Send);
    for state in ["missing", "set-aside", "replaced", "gone", "a later server's word"] {
        assert_eq!(photo_answered(1, said(&[(state, true)])), PhotoAnswer::Send, "{state}");
    }
    // No answer, or not for all: not sent either, or two phones send it while the server is slow.
    assert_eq!(photo_answered(1, vec![]), PhotoAnswer::Wait);
    assert_eq!(photo_answered(2, said(&[("gone", false)])), PhotoAnswer::Wait);
}

#[test]
fn a_photo_thrown_away_in_hushos_does_not_come_back() {
    assert_eq!(photo_answered(1, said(&[("trashed", true)])), PhotoAnswer::Deleted { copy: 0 });
    // Thrown away elsewhere than where this one goes.
    assert_eq!(photo_answered(1, said(&[("trashed", false)])), PhotoAnswer::Send);
    // Only the second copy was.
    assert_eq!(photo_answered(2, said(&[("trashed", true), ("there", true)])), PhotoAnswer::Kept { copy: 1 });
}

#[test]
fn a_months_look_sends_again_only_what_was_lost() {
    let check = |state: &str, shared| photo_checked(CopySaid { state: state.into(), placed: true }, shared);
    assert_eq!(check("missing", false), PhotoCheck::SendAgain);
    assert_eq!(check("set-aside", false), PhotoCheck::SetAside);
    assert_eq!(
        (check("trashed", false), check("trashed", true)),
        (PhotoCheck::Fine, PhotoCheck::DeletedThere)
    );
    for state in ["there", "replaced", "gone", "a later server's word"] {
        assert_eq!(check(state, true), PhotoCheck::Fine, "{state}");
    }
}
