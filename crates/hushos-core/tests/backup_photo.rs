//! Never twice, and never left out for a copy that isn't there. Each case here
//! going wrong either fills somebody's space with copies or, worse, leaves a
//! photo without a backup while the phone says it has one.

use hushos_core::*;
use std::collections::HashSet;

fn sent(mark: Option<&str>, fingerprint: Option<&str>, blanked: bool) -> Option<PhotoSent> {
    Some(PhotoSent {
        mark: mark.map(Into::into),
        fingerprint: fingerprint.map(Into::into),
        blanked,
        hidden: false,
        lost: None,
        owed: vec![],
    })
}
fn with(listed: Option<PhotoSent>, change: impl FnOnce(&mut PhotoSent)) -> Option<PhotoSent> {
    listed.map(|mut sent| {
        change(&mut sent);
        sent
    })
}
fn read(mark: &str, fingerprint: &str, whole: bool) -> PhotoRead {
    let mark = Some(mark.to_owned());
    PhotoRead { before: mark.clone(), after: mark, exact: true, fingerprint: fingerprint.into(), whole }
}
fn step(listed: Option<PhotoSent>, read: PhotoRead, matched: bool) -> PhotoStep {
    photo_compare(listed, read, matched).step
}
/// What was compared is in HushOS.
fn landed(compared: PhotoCompared, as_read: bool, listed: Option<PhotoSent>) -> PhotoSent {
    photo_landed(compared.list.unwrap(), compared.place_only, as_read, listed)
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
    /// It gets a place, or loses it; the picture stays.
    Place,
    /// The library is made anew: its marks begin again, so an old one comes up a second time.
    StartsOver,
    /// The library no longer knows what changed, so everything is read again.
    AllAgain,
    /// Its mark had moved during the reading, and is what it was before that again.
    MarkBack,
    /// The file the list speaks of gets a link of its own.
    Link,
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

/// A file in HushOS.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
struct File {
    picture: u8,
    /// The place it says, or 0.
    place: u8,
    /// Its fingerprint is sealed with it.
    sealed: bool,
    /// Sent by the backup while the phone showed places.
    whole: bool,
    link: bool,
}

/// One photo on the phone and what became of it in HushOS.
#[derive(Debug, Clone)]
struct World {
    marks: Marks,
    picture: u8,
    place: u8,
    mark: i32,
    /// The mark a reading began with that ended with another.
    torn: Option<i32>,
    all_again: bool,
    /// Nothing happened to it since the phone last said that HushOS has it.
    still: bool,
    listed: Option<PhotoSent>,
    /// The file the list speaks of.
    at: Option<usize>,
    files: Vec<File>,
    uploads: u32,
}

/// As a reading with places shown or hidden gives them; one without a place reads the same.
fn bytes(picture: u8, place: u8) -> String {
    format!("picture {picture}, place {place}")
}
impl World {
    fn new(marks: Marks, place: u8, by_hand: Option<u8>) -> Self {
        let by_hand =
            by_hand.map(|place| File { picture: 0, place, sealed: true, whole: false, link: false });
        World {
            marks,
            picture: 0,
            place,
            mark: 7,
            torn: None,
            all_again: false,
            still: false,
            listed: None,
            at: None,
            files: by_hand.into_iter().collect(),
            uploads: 0,
        }
    }
    fn mark(&self) -> Option<String> {
        match self.marks {
            Marks::Exact => Some(self.mark.to_string()),
            Marks::Kept => Some("4 MB, Tuesday".into()),
            Marks::None => None,
        }
    }
    /// Two that go on alike whatever happens: marks are only ever compared, so how far they are apart is enough.
    fn alike(&self) -> impl std::hash::Hash + Eq + use<> {
        let list = self.listed.clone().map(|sent| {
            let apart = sent.mark.map(|mark| mark.parse::<i32>().map_or(0, |mark| mark - self.mark));
            (apart, sent.fingerprint, sent.blanked, sent.hidden)
        });
        let torn = self.torn.map(|torn| torn - self.mark);
        // Which file came first changes nothing, nor a second one like it.
        let others = self.files.iter().enumerate().filter(|(at, _)| Some(*at) != self.at);
        let mut others: Vec<File> = others.map(|(_, file)| file.clone()).collect();
        others.sort();
        others.dedup();
        let at = self.at.map(|at| self.files[at].clone());
        ((self.picture, self.place, self.still), torn, self.all_again, list, at, others)
    }
    fn edit(&mut self) {
        self.picture = (self.picture + 1) % 3;
        self.mark += 1;
        self.still = false;
    }
    fn between(&mut self, what: Between) {
        let exact = self.marks == Marks::Exact;
        self.still &= matches!(what, Between::Nothing | Between::Link | Between::AllAgain);
        match what {
            Between::Nothing => {}
            Between::Favourite => self.mark += 1,
            Between::Edit => self.edit(),
            Between::Undo => (self.picture, self.mark) = (0, self.mark + 1),
            Between::Place => (self.place, self.mark) = (1 - self.place, self.mark + 1),
            Between::Link => {
                if let Some(at) = self.at {
                    self.files[at].link = true;
                }
            }
            // A picked folder has no marks that could, and is read again at every look here.
            _ if !exact => {}
            Between::AllAgain => self.all_again = true,
            Between::MarkBack => self.mark = self.torn.unwrap_or(self.mark),
            Between::StartsOver => {
                (self.mark, self.torn) = (7, None);
                if let Some(sent) = &mut self.listed {
                    sent.mark = None;
                }
            }
        }
    }
    /// What the phone says is backed up has to be there: this picture, and its place unless the phone hid that when it was sent.
    fn is_there(&self, picture: u8, place: u8) {
        let file = &self.files[self.at.unwrap()];
        let there = file.picture == picture && (file.place == place || !file.whole && file.place == 0);
        assert!(there, "said to be backed up, and isn't: {self:?}");
    }

    /// One look, as a phone makes it, held to the plain rules.
    fn look(&mut self, whole: bool, meanwhile: Meanwhile) -> PhotoStep {
        let before = self.mark();
        let again = self.marks != Marks::Exact || std::mem::take(&mut self.all_again);
        let look = photo_look(self.listed.clone(), before.clone(), whole, again);
        match look {
            PhotoStep::Leave => {
                self.is_there(self.picture, self.place);
                return look;
            }
            PhotoStep::Hidden => {
                assert!(!whole, "waits though places are shown: {self:?}");
                return look;
            }
            PhotoStep::Read => {}
            other => panic!("nothing was read yet, and it says {other:?}"),
        }
        let began = self.mark;
        if meanwhile == Meanwhile::EditBefore {
            self.edit();
        }
        // What was read.
        let (picture, place) = (self.picture, if whole { self.place } else { 0 });
        let mut fingerprint = bytes(picture, place);
        match meanwhile {
            Meanwhile::FavouriteAfter => (self.mark, self.still) = (self.mark + 1, false),
            Meanwhile::EditInside => {
                self.edit();
                // Never the same twice.
                fingerprint = format!("torn {}", self.uploads);
            }
            Meanwhile::EditAfter => self.edit(),
            _ => {}
        }
        let after = self.mark();
        let moved = before != after;
        self.torn = moved.then_some(began);
        let exact = self.marks == Marks::Exact;
        let read = PhotoRead { before, after, exact, fingerprint: fingerprint.clone(), whole };
        // A sealed fingerprint is of all the bytes that file has.
        let same = |file: &File| file.sealed && bytes(file.picture, file.place) == fingerprint;
        let mut compared = photo_compare(self.listed.clone(), read.clone(), self.files.iter().any(same));
        if compared.step == PhotoStep::Ask {
            assert!(!moved, "asks about a reading the photo changed under: {self:?}");
            // The folder is the person's own, so a copy with a link doesn't count.
            if let Some(copy) = self.files.iter().position(|file| same(file) && !file.link) {
                let list = landed(compared, true, self.listed.take());
                (self.at, self.listed, self.still) = (Some(copy), Some(list), true);
                self.is_there(picture, if whole { self.place } else { place });
                return PhotoStep::Ask;
            }
            compared = photo_compare(self.listed.clone(), read, false);
        }
        let step = compared.step;
        if !matches!(step, PhotoStep::Send | PhotoStep::Edited) {
            self.listed = compared.list;
            match step {
                PhotoStep::Same => {
                    self.is_there(picture, self.place);
                    self.still = true;
                }
                PhotoStep::Hidden => assert!(!whole, "waits though places are shown: {self:?}"),
                PhotoStep::Read => assert!(moved, "never decided: {self:?}"),
                _ => panic!("read, and it says {step:?}: {self:?}"),
            }
            return step;
        }
        // Seen by the marks. Without them a torn reading goes up as it was read, and is found at the next one.
        assert!(!moved, "decided on a reading the photo changed under: {self:?}");
        let had_whole = self.files.iter().any(|file| file.whole);
        assert!(whole || !had_whole, "a blanked copy of what was sent whole: {self:?}");
        assert!(!self.files.iter().any(|file| same(file) && !file.link), "the same bytes twice: {self:?}");
        assert!(!exact || !self.still, "sent again though nothing happened: {self:?}");
        let mut file = File { picture, place, sealed: true, whole, link: false };
        if meanwhile == Meanwhile::EditInside {
            // Neither picture.
            file.picture = 9;
        }
        let as_read = meanwhile != Meanwhile::EditSending;
        if !as_read {
            self.edit();
            (file.picture, file.sealed) = (self.picture, false);
        }
        self.still = as_read;
        let list = landed(compared, as_read, self.listed.take());
        self.uploads += 1;
        // Beside whatever is there: nothing else becomes of a file.
        self.at = Some(self.files.len());
        self.files.push(file);
        self.listed = Some(list);
        step
    }

    /// Nothing changes any more: after one look nothing is sent again, whatever the phone shows.
    fn settles(&self) {
        for whole in [false, true] {
            let mut end = self.clone();
            end.look(whole, Meanwhile::Nothing);
            let uploads = end.uploads;
            let step = end.look(whole, Meanwhile::Nothing);
            let read_again = if self.marks == Marks::Exact { PhotoStep::Leave } else { PhotoStep::Same };
            let waits = !whole && step == PhotoStep::Hidden;
            assert!(step == read_again || waits, "{step:?} at the second look, from {self:?}");
            // Nor because its place is shown now. Without marks nobody knows whether that is all.
            if !waits && (whole || self.marks == Marks::Exact) {
                end.look(false, Meanwhile::Nothing);
                end.look(true, Meanwhile::Nothing);
            }
            assert_eq!(end.uploads, uploads, "sent again though nothing changed, from {self:?}");
        }
    }
}

/// Every history of a photo over four looks, held to three rules: nothing is called backed up that isn't;
/// the same bytes never go up twice, and nothing goes up only because its place is shown now;
/// nothing goes up blanked after it was sent whole. And once nothing changes any more, nothing is sent again.
#[test]
fn whatever_happens_to_a_photo_it_is_neither_lost_nor_sent_for_ever() {
    // At once, since together they are many.
    std::thread::scope(|threads| {
        for marks in [Marks::Exact, Marks::Kept, Marks::None] {
            threads.spawn(move || every_history(marks));
        }
    });
}

fn every_history(marks: Marks) {
    use Between as B;
    use Meanwhile as M;
    let mut betweens = vec![B::Nothing, B::Favourite, B::Edit, B::Undo, B::Place, B::Link];
    // A picked folder has no marks to lose (`between`).
    if marks == Marks::Exact {
        betweens.extend([B::StartsOver, B::AllAgain, B::MarkBack]);
    }
    let meanwhiles =
        [M::Nothing, M::FavouriteAfter, M::EditBefore, M::EditInside, M::EditAfter, M::EditSending];
    // Without a place and with one; nothing in HushOS yet, or the same file, or one without its place.
    let starts = [(0, None), (0, Some(0)), (1, None), (1, Some(1)), (1, Some(0))];
    let mut now: Vec<World> = starts.map(|(place, by_hand)| World::new(marks, place, by_hand)).into();
    let mut seen = HashSet::new();
    for _ in 0..4 {
        let mut next = vec![];
        for world in &now {
            for &between in &betweens {
                for whole in [false, true] {
                    for meanwhile in meanwhiles {
                        let mut world = world.clone();
                        world.between(between);
                        world.look(whole, meanwhile);
                        if seen.insert(world.alike()) {
                            world.settles();
                            next.push(world);
                        }
                    }
                }
            }
        }
        now = next;
    }
    println!("{marks:?}: {} histories", seen.len());
    assert!(seen.len() > 1000, "{marks:?}: only {} histories", seen.len());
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

/// Android hid the place when it was sent, and shows it now. That alone sends nothing: the row takes the bytes as they
/// are read now, so that the next favourite is still no edit, and an edit is still one.
#[test]
fn a_photo_is_not_sent_again_for_its_place() {
    let listed = || sent(Some("7"), Some("a blanked"), true);
    assert_eq!(photo_look(listed(), Some("7".into()), false, false), PhotoStep::Leave);
    assert_eq!(photo_look(listed(), Some("7".into()), true, false), PhotoStep::Read);
    // HushOS having these bytes too changes nothing.
    for matched in [false, true] {
        let shown = photo_compare(listed(), read("7", "a", true), matched);
        assert_eq!((shown.step, &shown.list), (PhotoStep::Same, &sent(Some("7"), Some("a"), false)));
        assert_eq!(photo_look(shown.list.clone(), Some("7".into()), true, false), PhotoStep::Leave);
        assert_eq!(step(shown.list.clone(), read("8", "a", true), false), PhotoStep::Same);
        assert_eq!(step(shown.list, read("8", "b", true), false), PhotoStep::Edited);
    }
    // Its mark had moved too: perhaps edited, so it isn't passed over.
    assert_eq!(step(listed(), read("8", "a", true), false), PhotoStep::Edited);
    assert_eq!(step(listed(), read("8", "a", true), true), PhotoStep::Ask);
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
    // A library that gives this photo no mark: it may be an edit, so it isn't passed over for its place.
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

/// The mark is the one it was sent with, and that is no proof: the photo changed on its way, so nobody knows which
/// bytes went up. Or its bytes are others under the same mark. Neither is waved through.
#[test]
fn an_unmoved_mark_alone_does_not_make_it_the_photo_that_was_sent() {
    let hidden_now = photo_compare(sent(Some("7"), None, false), read("7", "a blanked", false), false);
    assert_eq!((hidden_now.step, hidden_now.list.unwrap().hidden), (PhotoStep::Hidden, true));
    assert_eq!(step(sent(Some("7"), None, true), read("7", "a", true), false), PhotoStep::Edited);
    assert_eq!(step(sent(Some("7"), Some("a"), false), read("7", "b", true), false), PhotoStep::Edited);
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

/// By a tree that is whole and up to date: a version that was replaced isn't in it any more.
fn lost(
    listed: Option<PhotoSent>,
    state: &str,
    in_folder: bool,
    shared: bool,
    own_version: bool,
) -> Option<PhotoLoss> {
    let file = PhotoStands { in_folder, same_version: state != "replaced", own_version };
    photo_checked(listed.unwrap(), state.into(), Some(file), shared).unwrap().lost
}

#[test]
fn a_months_look_sends_again_only_what_was_lost() {
    for shared in [false, true] {
        for own_version in [false, true] {
            let check = |state: &str, in_folder| {
                lost(sent(Some("7"), Some("a"), false), state, in_folder, shared, own_version)
            };
            assert_eq!(check("missing", true), Some(PhotoLoss::Missing));
            // Moved out, and lost there: not put back, nor called backed up.
            assert_eq!(check("missing", false), Some(PhotoLoss::NotBackedUp));
            for in_folder in [false, true] {
                assert_eq!(check("set-aside", in_folder), Some(PhotoLoss::NotBackedUp));
                // Moved and still there: whoever is told so can open it.
                assert_eq!(check("there", in_folder), None);
                assert_eq!(check("a later server's word", in_folder), None);
            }
        }
    }
}

/// The phone's tree is of yesterday, or not whole: where a lost file is and whose a new version is can't be told. Fails if
/// it is put back into a folder it was moved out of, or her own edit is taken for somebody else's.
#[test]
fn only_a_tree_of_today_says_where_a_file_is() {
    let check = |state: &str, file| {
        photo_checked(sent(Some("7"), Some("a"), false).unwrap(), state.into(), file, true)
            .map(|sent| sent.lost)
    };
    assert_eq!([check("missing", None), check("replaced", None)], [None, None]);
    let old = PhotoStands { in_folder: true, same_version: true, own_version: false };
    assert_eq!(check("replaced", Some(old)), None);
    // The word on what was sent is older than the tree: somebody has put other bytes there since, and the photo
    // would go up beside them by itself.
    let other = PhotoStands { in_folder: true, same_version: false, own_version: false };
    assert_eq!(check("missing", Some(other)), None);
    // The others need no tree, or a phone without one would never hear of a loss.
    for (state, loss) in [("there", None), ("gone", Some(PhotoLoss::LostThere))] {
        assert_eq!(check(state, None), Some(loss), "{state}");
    }
    assert_eq!(check("set-aside", None), Some(Some(PhotoLoss::NotBackedUp)));
}

/// Or the phone goes on saying a photo is backed up that somebody else took away.
#[test]
fn what_others_took_away_is_no_longer_called_backed_up() {
    for in_folder in [false, true] {
        let check = |state: &str, shared, own_version| {
            lost(sent(Some("7"), Some("a"), false), state, in_folder, shared, own_version)
        };
        for state in ["trashed", "gone"] {
            for own_version in [false, true] {
                assert_eq!(check(state, true, own_version), Some(PhotoLoss::LostThere), "{state}");
                // Where nobody else can change anything it was her own doing.
                assert_eq!(check(state, false, own_version), None, "{state}");
            }
        }
        // Somebody the file alone was shared with, too; not her own edit on another device.
        for shared in [false, true] {
            assert_eq!(check("replaced", shared, false), Some(PhotoLoss::LostThere));
            assert_eq!(check("replaced", shared, true), None);
        }
    }
}

/// Found lost, it goes up again, and until HushOS has these bytes the loss stays said: whatever becomes of the
/// file there or of the photo here. Fails if an edit, or a later answer, makes the phone forget it.
#[test]
fn a_loss_is_said_until_the_same_bytes_are_back() {
    let missing = || with(sent(Some("7"), Some("a"), false), |sent| sent.lost = Some(PhotoLoss::Missing));
    // Read though its mark is the same, and sent; found elsewhere meanwhile, it is asked about first.
    assert_eq!(photo_look(missing(), Some("7".into()), true, false), PhotoStep::Read);
    let again = photo_compare(missing(), read("7", "a", true), false);
    assert_eq!((again.step, again.list), (PhotoStep::Send, sent(Some("7"), Some("a"), false)));
    assert_eq!(step(missing(), read("7", "a", true), true), PhotoStep::Ask);
    // Only "there" says that it is back; the person may throw it away.
    for state in ["gone", "replaced", "a later server's word"] {
        assert_eq!(lost(missing(), state, true, false, true), Some(PhotoLoss::Missing), "{state}");
    }
    for state in ["there", "trashed"] {
        assert_eq!(lost(missing(), state, true, false, true), None, "{state}");
    }
    // Places are hidden now: it waits for its own, and isn't read each time.
    let hidden = photo_compare(missing(), read("7", "a blanked", false), false);
    assert_eq!(hidden.step, PhotoStep::Hidden);
    assert_eq!(photo_look(hidden.list.clone(), Some("7".into()), false, false), PhotoStep::Hidden);
    assert_eq!(step(hidden.list, read("7", "a", true), false), PhotoStep::Send);
    // Edited before it went up again: the row is the edit's, and the original is owed.
    for loss in [PhotoLoss::Missing, PhotoLoss::NotBackedUp, PhotoLoss::LostThere] {
        let owed = vec![PhotoOwed { fingerprint: "a".into(), loss }];
        let gone = with(missing(), |sent| sent.lost = Some(loss));
        let edit = photo_compare(gone, read("8", "b", true), false);
        assert_eq!((edit.step, &edit.list.as_ref().unwrap().owed), (PhotoStep::Edited, &owed));
        // What is lost of the edit is said as well, whatever comes after it.
        let edited = with(edit.list.clone(), |sent| sent.lost = Some(loss));
        let next = photo_compare(edited, read("9", "c", true), false).list.unwrap().owed;
        assert_eq!(next.iter().map(|owed| &owed.fingerprint[..]).collect::<Vec<_>>(), ["a", "b"]);
        let there = Some(landed(edit, true, None));
        assert_eq!(photo_compare(there.clone(), read("9", "b", true), false).list.unwrap().owed, owed);
        // The edit undone: the original goes up once more, and is back with that.
        let undone = photo_compare(there, read("9", "a", true), false);
        assert_eq!(undone.step, PhotoStep::Edited);
        assert_eq!(landed(undone.clone(), true, None).owed, vec![]);
        // Unless the photo changed on its way: nobody knows what is there.
        assert_eq!(landed(undone, false, None).owed, owed);
    }
    assert_eq!(
        photo_landed(sent(Some("8"), Some("b"), false).unwrap(), false, false, None).fingerprint,
        None
    );
}

/// What others took away isn't put back by itself, neither as it is nor because its place is shown again.
#[test]
fn what_others_took_away_is_not_argued_with() {
    for (blanked, fingerprint) in [(false, "a"), (true, "a's")] {
        let taken = with(sent(Some("7"), Some("a"), blanked), |sent| sent.lost = Some(PhotoLoss::LostThere));
        let same = photo_compare(taken, read("7", fingerprint, true), false);
        assert_eq!((same.step, same.list.unwrap().lost), (PhotoStep::Same, Some(PhotoLoss::LostThere)));
    }
}

/// The server refuses a question that names a file twice, or more than 200 of them, and answers none of it then.
#[test]
fn a_question_never_names_a_file_twice() {
    let files: Vec<String> = (0..450).map(|file| format!("F{}", file % 225)).chain(["f3".into()]).collect();
    let questions = photo_questions(files.clone());
    let mut asked: Vec<u32> = questions.iter().flatten().copied().collect();
    for question in &questions {
        let names: HashSet<String> = question.iter().map(|&at| files[at as usize].to_lowercase()).collect();
        assert!(question.len() <= 200 && names.len() == question.len());
    }
    asked.sort();
    assert_eq!(
        asked,
        (0..451).collect::<Vec<u32>>(),
        "every file is asked about, once for each time it is named"
    );
    assert_eq!(questions.len(), 3);
    // Side by side too, however they are spelled.
    assert_eq!(photo_questions(vec!["F1".into(), "f1".into(), "f2".into()]), [vec![0, 2], vec![1]]);
    assert!(photo_questions(vec![]).is_empty());
}

/// The month's question found the original lost while its edit was on the way up. Fails if the edit's landing makes the
/// phone forget it; a favourite that went up whole after its place was hidden owes nothing.
#[test]
fn a_loss_found_while_an_edit_goes_up_is_kept() {
    let was = sent(Some("7"), Some("a"), false);
    let edit = photo_compare(was.clone(), read("8", "b", true), false);
    let missing = with(was, |sent| sent.lost = Some(PhotoLoss::Missing));
    let owed = vec![PhotoOwed { fingerprint: "a".into(), loss: PhotoLoss::Missing }];
    for as_read in [false, true] {
        assert_eq!(landed(edit.clone(), as_read, missing.clone()).owed, owed);
    }
    let blanked = with(sent(Some("7"), Some("a blanked"), true), |sent| sent.lost = Some(PhotoLoss::Missing));
    let whole = photo_compare(blanked.clone(), read("7", "a", true), false);
    assert_eq!(whole.step, PhotoStep::Send);
    assert_eq!(landed(whole, true, blanked).owed, vec![]);
}

/// A lost original goes up again, and the photo is edited on the way: nobody knows what went. Or a picked folder's file is
/// edited, which keeps its mark, and the original is found lost meanwhile. Fails if the phone then says nothing is missing.
#[test]
fn an_equal_mark_does_not_bring_a_lost_one_back() {
    let owed = vec![PhotoOwed { fingerprint: "a".into(), loss: PhotoLoss::Missing }];
    let missing = || with(sent(Some("7"), Some("a"), false), |sent| sent.lost = Some(PhotoLoss::Missing));
    let repair = photo_compare(missing(), read("7", "a", true), false);
    assert_eq!(repair.step, PhotoStep::Send);
    let there = landed(repair, false, missing());
    assert_eq!((&there.fingerprint, &there.owed), (&None, &owed));
    // The edit that went is found out at the next look, and the original is still owed.
    let next = photo_compare(Some(there), read("7", "b", true), false).list.unwrap();
    assert_eq!(next.owed, owed);
    let edit = photo_compare(sent(Some("7"), Some("a"), false), read("7", "b", true), false);
    assert_eq!(landed(edit, true, missing()).owed, owed);
    // Its blanked copy was the one that was lost, and nobody knows what went in its place.
    let blanked = || with(sent(Some("7"), Some("a's"), true), |sent| sent.lost = Some(PhotoLoss::Missing));
    let whole = photo_compare(blanked(), read("7", "a", true), false);
    assert_eq!(landed(whole, false, blanked()).owed.len(), 1);
    // Or it is a picked folder's, and other bytes under the same size and date may be another picture.
    let edit = photo_compare(blanked(), PhotoRead { exact: false, ..read("7", "b", true) }, false);
    assert_eq!(edit.step, PhotoStep::Edited);
    assert_eq!(landed(edit, true, blanked()).owed.len(), 1);
}

/// The month's question found the original again while the edit that owed it was on its way. Fails if the landing writes down
/// what the phone knew before.
#[test]
fn what_is_back_by_the_time_an_edit_lands_is_owed_no_more() {
    let missing = with(sent(Some("7"), Some("a"), false), |sent| sent.lost = Some(PhotoLoss::Missing));
    let edit = photo_compare(missing, read("8", "b", true), false);
    assert_eq!(edit.list.as_ref().unwrap().owed.len(), 1);
    assert_eq!(landed(edit, true, sent(Some("7"), Some("a"), false)).owed, vec![]);
}
