//! Never twice, and never left out for a copy that isn't there. Each case here
//! going wrong either fills somebody's space with copies or, worse, leaves a
//! photo without a backup while the phone says it has one.

use hushos_core::*;
use std::collections::{BTreeSet, HashSet};

fn sent(mark: Option<&str>, fingerprint: Option<&str>, blanked: bool) -> Option<PhotoSent> {
    Some(PhotoSent {
        mark: mark.map(Into::into),
        fingerprint: fingerprint.map(Into::into),
        blanked,
        hidden: false,
    })
}
fn read(mark: &str, fingerprint: &str, whole: bool) -> PhotoRead {
    let mark = Some(mark.to_owned());
    PhotoRead { before: mark.clone(), after: mark, exact: true, fingerprint: fingerprint.into(), whole }
}
fn step(listed: Option<PhotoSent>, read: PhotoRead, matched: bool) -> PhotoStep {
    photo_compare(listed, read, matched).step
}
fn said(copies: &[(&str, bool)]) -> Vec<CopySaid> {
    copies.iter().map(|&(state, placed)| CopySaid { state: state.into(), placed }).collect()
}

/// Between two looks at a photo.
#[derive(Debug, Clone, Copy)]
enum Between {
    Nothing,
    Favourite,
    Edit,
    Undo,
    /// The library is made anew: its marks begin again, so an old one comes up a second time.
    StartsOver,
}
/// While the phone reads the photo, or sends it.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Meanwhile {
    Nothing,
    FavouriteAfter,
    /// After the mark was taken and before the first byte.
    EditBefore,
    /// Half of the old bytes and half of the new ones.
    EditInside,
    EditAfter,
    /// Read in peace, and other bytes by the time it goes up.
    EditSending,
}
#[derive(Debug, Clone, Copy, PartialEq)]
enum Marks {
    Exact,
    /// A picked folder's size and date, kept by every edit.
    Kept,
    None,
}

/// What a file in HushOS holds: which picture, whether it is the original of that with all its bytes,
/// and whether its fingerprint is sealed with it.
type File = (u8, bool, bool);

/// One photo on the phone and what became of it in HushOS.
#[derive(Debug, Clone)]
struct World {
    marks: Marks,
    has_place: bool,
    picture: u8,
    mark: u32,
    listed: Option<PhotoSent>,
    /// The file the list speaks of.
    at: Option<File>,
    files: BTreeSet<File>,
}

impl World {
    fn new(marks: Marks, has_place: bool) -> Self {
        World { marks, has_place, picture: 0, mark: 7, listed: None, at: None, files: BTreeSet::new() }
    }
    fn mark(&self) -> Option<String> {
        match self.marks {
            Marks::Exact => Some(self.mark.to_string()),
            Marks::Kept => Some("4 MB, Tuesday".into()),
            Marks::None => None,
        }
    }
    /// As a reading with places shown or hidden gives them; one without a place reads the same.
    fn bytes(&self, whole: bool) -> String {
        format!("{}{}", self.picture, if whole || !self.has_place { "" } else { " blanked" })
    }
    fn favourite(&mut self) {
        self.mark += 1;
    }
    fn edit(&mut self) {
        self.picture = (self.picture + 1) % 3;
        self.mark += 1;
    }
    fn between(&mut self, what: Between) {
        match what {
            Between::Nothing => {}
            Between::Favourite => self.favourite(),
            Between::Edit => self.edit(),
            Between::Undo => (self.picture, self.mark) = (0, self.mark + 1),
            // A picked folder has no marks that could.
            Between::StartsOver if self.marks != Marks::Exact => {}
            Between::StartsOver => {
                self.mark = 7;
                if let Some(sent) = &mut self.listed {
                    sent.mark = None;
                }
            }
        }
    }
    fn has(&self, picture: u8) -> bool {
        self.files.iter().any(|file| file.0 == picture)
    }
    fn put(&mut self, file: File, list: Option<PhotoSent>) {
        self.files.insert(file);
        (self.at, self.listed) = (Some(file), list);
    }

    /// One look, as a phone makes it, held to the plain rules.
    fn look(&mut self, whole: bool, meanwhile: Meanwhile) -> PhotoStep {
        let before = self.mark();
        let look = photo_look(self.listed.clone(), before.clone(), whole, self.marks != Marks::Exact);
        match look {
            PhotoStep::Leave => {
                assert!(self.has(self.picture), "said to be backed up, and isn't: {self:?}");
                return look;
            }
            PhotoStep::Hidden => {
                assert!(!whole, "waits though places are shown: {self:?}");
                return look;
            }
            PhotoStep::Read => {}
            other => panic!("nothing was read yet, and it says {other:?}"),
        }
        if meanwhile == Meanwhile::EditBefore {
            self.edit();
        }
        let (picture, mut fingerprint) = (self.picture, self.bytes(whole));
        match meanwhile {
            Meanwhile::FavouriteAfter => self.favourite(),
            Meanwhile::EditInside => {
                self.edit();
                // Never the same twice.
                fingerprint = format!("torn {}", self.mark);
            }
            Meanwhile::EditAfter => self.edit(),
            _ => {}
        }
        let sent_whole = |sent: &PhotoSent| !sent.blanked && sent.fingerprint.is_some();
        let hides = !whole && self.listed.as_ref().is_some_and(sent_whole);
        // A sealed fingerprint is of all the bytes that file has.
        let same = |file: &&File| {
            let bytes = World { picture: file.0, ..self.clone() }.bytes(file.1);
            file.2 && bytes == fingerprint
        };
        let matched = self.files.iter().find(same).copied();
        let read = PhotoRead {
            before,
            after: self.mark(),
            exact: self.marks == Marks::Exact,
            fingerprint: fingerprint.clone(),
            whole,
        };
        let moved = read.before != read.after;
        let PhotoCompared { step, list } = photo_compare(self.listed.clone(), read, matched.is_some());
        let sends = matches!(step, PhotoStep::Send | PhotoStep::Edited | PhotoStep::Original);
        // Seen by the marks. Without them a torn reading goes up as it was read, and is found at the next one.
        assert!(!(sends && moved), "decided on a reading the photo changed under: {self:?}");
        assert!(!(sends && hides), "a blanked copy of what was sent whole: {self:?}");
        let original = whole || !self.has_place;
        if meanwhile == Meanwhile::EditSending && sends {
            self.edit();
            if step != PhotoStep::Original {
                let unknown = list.map(|list| PhotoSent { fingerprint: None, ..list });
                self.put((self.picture, original, false), unknown);
            }
            return step;
        }
        match step {
            PhotoStep::Same => {
                assert!(self.has(picture), "called the same, and isn't in HushOS: {self:?}");
                self.listed = list;
            }
            PhotoStep::Original => {
                let over = self.at.unwrap();
                assert!(!over.1 && over.0 == picture, "replaces another picture: {self:?}");
                self.files.remove(&over);
                self.put((picture, true, true), list);
            }
            PhotoStep::Send | PhotoStep::Edited if fingerprint.starts_with("torn") => {
                self.put((9, original, true), list)
            }
            PhotoStep::Send | PhotoStep::Edited => self.put((picture, original, true), list),
            PhotoStep::Ask => self.put(matched.unwrap(), list),
            PhotoStep::Hidden => {
                assert!(!whole, "waits though places are shown: {self:?}");
                self.listed = list;
            }
            PhotoStep::Read => {
                assert!(moved, "never decided: {self:?}");
                self.listed = list;
            }
            PhotoStep::Leave => panic!("read, and nothing is said of it: {self:?}"),
        }
        step
    }
}

/// Every history of a photo over four looks: never replaced unless it is surely the same picture, never
/// called backed up when it isn't, never sent blanked after it was sent whole. And once nothing changes
/// any more and places are shown, the original is in HushOS and nothing is sent again.
#[test]
fn whatever_happens_to_a_photo_it_is_neither_lost_nor_sent_for_ever() {
    use Between as B;
    use Meanwhile as M;
    let meanwhiles =
        [M::Nothing, M::FavouriteAfter, M::EditBefore, M::EditInside, M::EditAfter, M::EditSending];
    for marks in [Marks::Exact, Marks::Kept, Marks::None] {
        let mut now: Vec<World> = [false, true].map(|has_place| World::new(marks, has_place)).into();
        let mut seen = HashSet::new();
        for _ in 0..4 {
            let mut next = vec![];
            for world in &now {
                for between in [B::Nothing, B::Favourite, B::Edit, B::Undo, B::StartsOver] {
                    for whole in [false, true] {
                        for meanwhile in meanwhiles {
                            let mut world = world.clone();
                            world.between(between);
                            world.look(whole, meanwhile);
                            if seen.insert(format!("{world:?}")) {
                                next.push(world);
                            }
                        }
                    }
                }
            }
            for world in &next {
                for whole in [false, true] {
                    let mut end = world.clone();
                    end.look(whole, M::Nothing);
                    let files = end.files.clone();
                    let step = end.look(whole, M::Nothing);
                    assert_eq!(end.files, files, "sent again though nothing changed, from {world:?}");
                    if whole {
                        let done = if marks == Marks::Exact { PhotoStep::Leave } else { PhotoStep::Same };
                        assert_eq!(step, done, "from {world:?}");
                        assert!(end.files.iter().any(|file| (file.0, file.1) == (end.picture, true)));
                    }
                }
            }
            now = next;
        }
        assert!(seen.len() > 500, "{marks:?}: only {} histories", seen.len());
    }
}

/// What the histories can't show, since each of these is only a photo that is there once more, or not asked about.
#[test]
fn a_favourite_sends_nothing_and_an_edit_goes_up_once() {
    let listed = || sent(Some("7"), Some("a"), false);
    assert_eq!(photo_look(listed(), Some("7".into()), true, false), PhotoStep::Leave);
    assert_eq!(photo_look(listed(), Some("8".into()), true, false), PhotoStep::Read);
    let same = photo_compare(listed(), read("8", "a", true), true);
    assert_eq!((same.step, same.list), (PhotoStep::Same, sent(Some("8"), Some("a"), false)));
    assert_eq!(step(listed(), read("8", "b", true), false), PhotoStep::Edited);
    // Two phones on one library each find the same edit, and an edit undone is the original again.
    assert_eq!(step(listed(), read("8", "b", true), true), PhotoStep::Ask);
    // Never on the list: a match is asked about and never believed.
    assert_eq!(step(None, read("7", "a", true), true), PhotoStep::Ask);
    assert_eq!(step(None, read("7", "a", true), false), PhotoStep::Send);
}

/// Android hid the place when it was sent, and shows it now; nothing in its library says so.
#[test]
fn a_blanked_photo_gets_its_original_once_places_are_shown() {
    let listed = || sent(Some("7"), Some("a blanked"), true);
    assert_eq!(photo_look(listed(), Some("7".into()), false, false), PhotoStep::Leave);
    assert_eq!(photo_look(listed(), Some("7".into()), true, false), PhotoStep::Read);
    for matched in [false, true] {
        assert_eq!(step(listed(), read("7", "a", true), matched), PhotoStep::Original);
    }
    // Still hidden: other bytes are an edit.
    assert_eq!(step(listed(), read("8", "b blanked", false), false), PhotoStep::Edited);
}

/// No mark, or no knowledge of what went up: a look between two of the month's readings reads the photo, or
/// an edit would never be found. Fails if "no mark, twice" counts as "the same mark".
#[test]
fn what_the_library_or_the_list_does_not_know_is_read() {
    let nameless = || sent(None, Some("a"), false);
    assert_eq!(photo_look(nameless(), None, true, false), PhotoStep::Read);
    // The file changed while it was sent, and its size and date are the same as before.
    assert_eq!(photo_look(sent(Some("7"), None, false), Some("7".into()), true, false), PhotoStep::Read);
    // A library that gives this photo no mark: it may be an edit, so it never goes over the blanked copy.
    let read = PhotoRead { before: None, after: None, ..read("", "b", true) };
    assert_eq!(step(sent(None, Some("a blanked"), true), read, false), PhotoStep::Edited);
}

/// The library no longer knows what changed since the last look, so everything is read again, and places are
/// hidden: what was sent whole differs from what is read, edited or not. Only the marks tell the two apart.
#[test]
fn a_new_reading_while_places_are_hidden_says_no_more_than_before() {
    let listed = || sent(Some("7"), Some("a"), false);
    assert_eq!(photo_look(listed(), Some("7".into()), false, true), PhotoStep::Read);
    let same = photo_compare(listed(), read("7", "a blanked", false), false);
    assert_eq!((same.step, same.list), (PhotoStep::Same, listed()));
    // Edited since it was sent, and known to wait: the list holds the mark of the edit, not of what was sent.
    let waits = || Some(PhotoSent { hidden: true, ..sent(Some("8"), Some("a"), false).unwrap() });
    let still = photo_compare(waits(), read("8", "b blanked", false), false);
    assert_eq!((still.step, still.list), (PhotoStep::Hidden, waits()));
}

/// An edit made while places are hidden waits, and the library starts over meanwhile: the mark the
/// photo was sent with comes up again. Fails if the edit is then taken for what was sent.
#[test]
fn what_waits_for_its_place_is_read_whole_whatever_its_mark_says() {
    let listed = sent(None, Some("a"), false);
    let compared = photo_compare(listed, read("7", "b blanked", false), false);
    assert_eq!(compared.step, PhotoStep::Hidden);
    // It goes on waiting without being read each time, and is read as soon as places are shown.
    assert_eq!(photo_look(compared.list.clone(), Some("7".into()), false, false), PhotoStep::Hidden);
    assert_eq!(photo_look(compared.list.clone(), Some("7".into()), true, false), PhotoStep::Read);
    let edit = photo_compare(compared.list, read("7", "b", true), false);
    assert_eq!((edit.step, edit.list), (PhotoStep::Edited, sent(Some("7"), Some("b"), false)));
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
    for shared in [false, true] {
        for own_version in [false, true] {
            let check = |state: &str, in_folder| photo_checked(state.into(), in_folder, shared, own_version);
            assert_eq!(check("missing", true), PhotoCheck::SendAgain);
            // Moved out, and lost there: not put back, nor called backed up.
            assert_eq!(check("missing", false), PhotoCheck::NotBackedUp);
            for in_folder in [false, true] {
                assert_eq!(check("set-aside", in_folder), PhotoCheck::NotBackedUp);
                // Moved and still there: whoever is told so can open it.
                assert_eq!(check("there", in_folder), PhotoCheck::Fine);
                assert_eq!(check("a later server's word", in_folder), PhotoCheck::Fine);
            }
        }
    }
}

/// Or the phone goes on saying a photo is backed up that somebody else took away.
#[test]
fn what_others_took_away_is_no_longer_called_backed_up() {
    for in_folder in [false, true] {
        let check =
            |state: &str, shared, own_version| photo_checked(state.into(), in_folder, shared, own_version);
        for state in ["trashed", "gone"] {
            for own_version in [false, true] {
                assert_eq!(check(state, true, own_version), PhotoCheck::LostThere, "{state}");
                // Where nobody else can change anything it was her own doing.
                assert_eq!(check(state, false, own_version), PhotoCheck::Fine, "{state}");
            }
        }
        // Somebody the file alone was shared with, too; not her own edit on another device.
        for shared in [false, true] {
            assert_eq!(check("replaced", shared, false), PhotoCheck::LostThere);
            assert_eq!(check("replaced", shared, true), PhotoCheck::Fine);
        }
    }
}
