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
    // It changed while it was sent, so nobody knows what went up.
    assert_eq!(look(sent(Some("7"), None, false), Some("7")), PhotoStep::Read);
    // The library was made anew: its marks say nothing.
    assert_eq!(photo_look(sent(Some("7"), Some("a"), false), Some("7".into()), true, true), PhotoStep::Read);
}

fn compare(
    listed: Option<PhotoSent>,
    mark: &str,
    fingerprint: &str,
    whole: bool,
    matched: bool,
) -> PhotoStep {
    photo_compare(listed, Some(mark.into()), fingerprint.into(), whole, matched)
}

#[test]
fn an_edit_goes_up_beside_the_original_and_a_favourite_does_not() {
    let listed = || sent(Some("7"), Some("a"), false);
    assert_eq!(compare(listed(), "8", "a", true, true), PhotoStep::Same);
    assert_eq!(compare(listed(), "8", "b", true, false), PhotoStep::Edited);
    // A picked folder's size and date can stay the same: found by the month's reading.
    assert_eq!(compare(listed(), "7", "b", true, false), PhotoStep::Edited);
    // It changed while it was sent, so nobody knows what went up.
    assert_eq!(compare(sent(Some("7"), None, false), "7", "a", true, false), PhotoStep::Edited);
    assert_eq!(compare(sent(Some("7"), None, false), "7", "a", false, false), PhotoStep::Edited);
}

/// Two phones on one library each find the same edit, and an edit undone is the original again.
#[test]
fn an_edit_hushos_has_already_is_asked_about() {
    assert_eq!(compare(sent(Some("7"), Some("a"), false), "8", "b", true, true), PhotoStep::Ask);
    assert_eq!(compare(sent(Some("7"), None, false), "7", "b", true, true), PhotoStep::Ask);
}

/// Android hid the place when it was sent, and shows it now; nothing in its library says so.
#[test]
fn a_blanked_photo_is_read_again_once_its_place_is_shown() {
    let listed = || sent(Some("7"), Some("a"), true);
    assert_eq!(photo_look(listed(), Some("7".into()), false, false), PhotoStep::Leave);
    assert_eq!(photo_look(listed(), Some("7".into()), true, false), PhotoStep::Read);
    for matched in [false, true] {
        assert_eq!(compare(listed(), "7", "b", true, matched), PhotoStep::Original);
    }
    // Still hidden: other bytes are an edit.
    assert_eq!(compare(listed(), "8", "b", false, false), PhotoStep::Edited);
}

/// Edited before the place was allowed: as a new version of what was sent it would push the unedited
/// picture out, which is deleted after 30 days.
#[test]
fn an_edit_never_replaces_a_blanked_original() {
    let listed = || sent(Some("7"), Some("a"), true);
    assert_eq!(compare(listed(), "8", "b", true, false), PhotoStep::Edited);
    assert_eq!(compare(listed(), "8", "b", true, true), PhotoStep::Ask);
    // The library was made anew, or gives no mark: it can't be told, so nothing is replaced.
    assert_eq!(photo_compare(listed(), None, "b".into(), true, false), PhotoStep::Edited);
    assert_eq!(photo_compare(sent(None, Some("a"), true), None, "b".into(), true, false), PhotoStep::Edited);
}

/// Sent with its place, and hidden since: every such photo reads as other bytes now, the whole library
/// at once where all are compared again.
#[test]
fn hiding_places_later_sends_no_blanked_copies() {
    let listed = || sent(Some("7"), Some("a"), false);
    assert_eq!(compare(listed(), "7", "blanked", false, false), PhotoStep::Same);
    for matched in [false, true] {
        // An edit or a favourite: neither sent, nor passed for backed up.
        assert_eq!(compare(listed(), "8", "blanked", false, matched), PhotoStep::Hidden);
        assert_eq!(photo_compare(listed(), None, "blanked".into(), false, matched), PhotoStep::Hidden);
    }
    // One without a place reads the same either way.
    assert_eq!(compare(listed(), "8", "a", false, false), PhotoStep::Same);
}

#[test]
fn a_match_is_asked_about_and_never_believed() {
    assert_eq!(compare(None, "7", "a", true, true), PhotoStep::Ask);
    assert_eq!(compare(None, "7", "a", true, false), PhotoStep::Send);
}

#[test]
fn only_a_whole_copy_in_the_right_place_stands_for_a_photo() {
    assert_eq!(photo_answered(2, said(&[("gone", false), ("there", true)])), PhotoAnswer::Kept { copy: 1 });
    // Beside one that was lost, too: the photo is there.
    assert_eq!(photo_answered(2, said(&[("missing", true), ("there", true)])), PhotoAnswer::Kept { copy: 1 });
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
    // Only the second copy was, and HushOS has lost the one she kept.
    for lost in ["missing", "set-aside"] {
        assert_eq!(photo_answered(2, said(&[("trashed", true), (lost, true)])), PhotoAnswer::Send, "{lost}");
        // One lost elsewhere says nothing of this folder.
        assert_eq!(
            photo_answered(2, said(&[(lost, false), ("trashed", true)])),
            PhotoAnswer::Deleted { copy: 1 }
        );
    }
}

#[test]
fn a_months_look_sends_again_only_what_was_lost() {
    let check =
        |state: &str, shared| photo_checked(CopySaid { state: state.into(), placed: true }, shared, false);
    for shared in [false, true] {
        assert_eq!(check("missing", shared), PhotoCheck::SendAgain);
        assert_eq!(check("set-aside", shared), PhotoCheck::NotBackedUp);
        assert_eq!(check("there", shared), PhotoCheck::Fine);
        assert_eq!(check("a later server's word", shared), PhotoCheck::Fine);
        // Moved out of the folder, and lost there: not put back into it, nor called backed up.
        let moved = CopySaid { state: "missing".into(), placed: false };
        assert_eq!(photo_checked(moved, shared, false), PhotoCheck::NotBackedUp);
    }
}

/// Or the phone goes on saying a photo is backed up that somebody else took away.
#[test]
fn what_others_took_away_is_no_longer_called_backed_up() {
    let check = |state: &str, shared, own_version| {
        photo_checked(CopySaid { state: state.into(), placed: false }, shared, own_version)
    };
    for state in ["trashed", "gone", "replaced"] {
        assert_eq!(check(state, true, false), PhotoCheck::LostThere, "{state}");
        // In a folder only she can open it was her own doing.
        assert_eq!(check(state, false, false), PhotoCheck::Fine, "{state}");
    }
    // Her own edit, on another device; what is deleted or gone names nobody.
    assert_eq!(check("replaced", true, true), PhotoCheck::Fine);
    assert_eq!(check("gone", true, true), PhotoCheck::LostThere);
}
