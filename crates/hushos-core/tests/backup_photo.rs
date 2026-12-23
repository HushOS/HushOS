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
        ours: true,
        original: true,
        edited: false,
        lost: None,
        owed: vec![],
    })
}
/// As an edit's landing leaves it, the original beside it.
fn edit(mark: &str, fingerprint: &str) -> Option<PhotoSent> {
    with(sent(Some(mark), Some(fingerprint), false), |sent| (sent.original, sent.edited) = (false, true))
}
fn with(listed: Option<PhotoSent>, change: impl FnOnce(&mut PhotoSent)) -> Option<PhotoSent> {
    listed.map(|mut sent| {
        change(&mut sent);
        sent
    })
}
fn read(mark: &str, fingerprint: &str, whole: bool) -> PhotoRead {
    let mark = Some(mark.to_owned());
    PhotoRead {
        before: mark.clone(),
        after: mark,
        exact: true,
        fingerprint: fingerprint.into(),
        whole,
        untouched: false,
    }
}
/// Of a file that may be replaced.
fn compare(listed: Option<PhotoSent>, read: PhotoRead, matched: bool) -> PhotoCompared {
    let matched = if matched { PhotoMatch::Found } else { PhotoMatch::None };
    photo_compare(listed, read, matched, PhotoOver::Free)
}
fn step(listed: Option<PhotoSent>, read: PhotoRead, matched: bool) -> PhotoStep {
    compare(listed, read, matched).step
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
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct File {
    picture: u8,
    /// The place it says, or 0.
    place: u8,
    /// Its fingerprint is sealed with it.
    sealed: bool,
    /// Uploaded by the person, not by the backup.
    by_hand: bool,
    /// Sent while the phone showed places.
    whole: bool,
    /// The photo as the library had it first, place and all.
    first: bool,
    link: bool,
}

/// One photo on the phone and what became of it in HushOS.
#[derive(Debug, Clone)]
struct World {
    marks: Marks,
    picture: u8,
    place: u8,
    /// Its place when the library had it first.
    born: u8,
    mark: i32,
    /// The mark a reading began with that ended with another.
    torn: Option<i32>,
    /// The library says when every change was undone; otherwise only that there was none.
    knows_undone: bool,
    touched: bool,
    all_again: bool,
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
fn goes_up(step: PhotoStep) -> bool {
    matches!(step, PhotoStep::Send | PhotoStep::Edited | PhotoStep::Original)
}

impl World {
    fn new(marks: Marks, knows_undone: bool, place: u8, by_hand: Option<u8>) -> Self {
        let by_hand = by_hand.map(|place| File {
            picture: 0,
            place,
            sealed: true,
            by_hand: true,
            whole: false,
            first: false,
            link: false,
        });
        World {
            marks,
            picture: 0,
            place,
            born: place,
            mark: 7,
            torn: None,
            knows_undone,
            touched: false,
            all_again: false,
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
    /// Surely as it was taken, as far as the library says so.
    fn untouched(&self) -> bool {
        let as_taken =
            if self.knows_undone { (self.picture, self.place) == (0, self.born) } else { !self.touched };
        self.marks == Marks::Exact && as_taken
    }
    /// Two that go on alike whatever happens: marks are only ever compared, so how far they are apart is enough.
    fn alike(&self) -> impl std::hash::Hash + Eq + use<> {
        let list = self.listed.clone().map(|sent| {
            let apart = sent.mark.map(|mark| mark.parse::<i32>().map_or(0, |mark| mark - self.mark));
            (apart, sent.fingerprint, sent.blanked, sent.hidden, sent.ours, sent.original, sent.edited)
        });
        let torn = self.torn.map(|torn| torn - self.mark);
        // Which file came first changes nothing, nor a second one like it.
        let mut others: Vec<_> =
            self.files.iter().enumerate().filter(|(at, _)| Some(*at) != self.at).collect();
        others.sort_by_key(|(_, file)| {
            (file.picture, file.place, file.sealed, file.by_hand, file.whole, file.first, file.link)
        });
        let mut others: Vec<File> = others.into_iter().map(|(_, file)| file.clone()).collect();
        others.dedup();
        let at = self.at.map(|at| self.files[at].clone());
        let touched = self.touched && self.marks == Marks::Exact && !self.knows_undone;
        let photo = (self.picture, self.place, self.born, self.knows_undone, touched);
        (photo, torn, self.all_again, list, at, others)
    }
    fn edit(&mut self) {
        self.picture = (self.picture + 1) % 3;
        self.mark += 1;
        self.touched = true;
    }
    fn between(&mut self, what: Between) {
        let exact = self.marks == Marks::Exact;
        // To Android a favourite is a change like any other.
        self.touched |= matches!(what, Between::Favourite | Between::Undo | Between::Place);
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
    /// What the phone says is backed up has to be there: this picture, and its place unless the phone says it is hidden.
    fn is_there(&self, picture: u8, place: u8) {
        let (file, sent) = (&self.files[self.at.unwrap()], self.listed.as_ref().unwrap());
        let there = file.picture == picture && (sent.blanked || file.place == place);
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
        let untouched = self.untouched();
        match meanwhile {
            Meanwhile::FavouriteAfter => self.mark += 1,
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
        let read = PhotoRead { before, after, exact, fingerprint: fingerprint.clone(), whole, untouched };
        // A sealed fingerprint is of all the bytes that file has.
        let same = |file: &File| file.sealed && bytes(file.picture, file.place) == fingerprint;
        let linked = self.at.is_some_and(|at| self.files[at].link);
        let mut matched = if self.files.iter().any(same) { PhotoMatch::Found } else { PhotoMatch::None };
        let mut target = PhotoOver::NotAsked;
        let compared = loop {
            let compared = photo_compare(self.listed.clone(), read.clone(), matched, target);
            assert!(
                compared.step != PhotoStep::Ask || !moved,
                "asks about a reading the photo changed under: {self:?}"
            );
            match compared.step {
                PhotoStep::Target if target == PhotoOver::NotAsked => {
                    target = if linked { PhotoOver::Taken } else { PhotoOver::Free };
                }
                PhotoStep::Ask if matched == PhotoMatch::Found => {
                    // The folder is the person's own, so a copy with a link doesn't count.
                    if let Some(copy) = self.files.iter().position(|file| same(file) && !file.link) {
                        (self.at, self.listed) = (
                            Some(copy),
                            compared.list.map(|list| photo_landed(list, true, self.listed.clone())),
                        );
                        self.is_there(picture, if whole { self.place } else { place });
                        return PhotoStep::Ask;
                    }
                    matched = PhotoMatch::NoneCounts;
                }
                _ => break compared,
            }
        };
        let PhotoCompared { step, over, list } = compared;
        if !goes_up(step) {
            self.listed = list;
            match step {
                PhotoStep::Same => self.is_there(picture, self.place),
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
        let first = whole && (picture, place) == (0, self.born);
        let mut file = File { picture, place, sealed: true, by_hand: false, whole, first, link: false };
        let mut list = list.unwrap();
        if meanwhile == Meanwhile::EditInside {
            // Neither picture.
            (file.picture, file.first) = (9, false);
        }
        assert!(over || step != PhotoStep::Original, "a new version of nothing: {self:?}");
        if over {
            let over = &self.files[self.at.unwrap()];
            if step == PhotoStep::Original {
                assert!(
                    over.picture == picture && over.place == 0,
                    "replaces an edit or a whole one: {self:?}"
                );
            }
            assert!(!over.first, "replaces the photo as it was taken: {self:?}");
            assert!(!over.by_hand, "replaces the person's own file: {self:?}");
            assert!(!over.link, "changes what the people on a link were given: {self:?}");
        }
        if meanwhile == Meanwhile::EditSending {
            self.edit();
            if step == PhotoStep::Original {
                return step;
            }
            file.first = whole && (self.picture, self.place) == (0, self.born);
            (file.picture, file.sealed) = (self.picture, false);
        }
        list = photo_landed(list, meanwhile != Meanwhile::EditSending, self.listed.take());
        self.uploads += 1;
        if over {
            self.files[self.at.unwrap()] = file;
        } else {
            self.at = Some(self.files.len());
            self.files.push(file);
        }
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
            if whole {
                let there = |file: &File| (file.picture, file.place) == (end.picture, end.place);
                assert!(end.files.iter().any(there), "the original isn't there, from {self:?}");
                end.look(false, Meanwhile::Nothing);
                end.look(true, Meanwhile::Nothing);
            }
            assert_eq!(end.uploads, uploads, "sent again though nothing changed, from {self:?}");
        }
    }
}

/// Every history of a photo over four looks, held to three rules: only the same picture's blanked copy or an
/// edit is replaced, never the photo as it was taken, and only what this backup sent and nobody was given;
/// nothing is called backed up that isn't;
/// nothing goes up blanked after it was sent whole. And once nothing changes any more, nothing is sent
/// again, and the original is in HushOS as soon as places are shown.
#[test]
fn whatever_happens_to_a_photo_it_is_neither_lost_nor_sent_for_ever() {
    // At once, since together they are more than a million.
    std::thread::scope(|threads| {
        for (marks, knows_undone) in
            [(Marks::Exact, true), (Marks::Exact, false), (Marks::Kept, false), (Marks::None, false)]
        {
            threads.spawn(move || every_history(marks, knows_undone));
        }
    });
}

fn every_history(marks: Marks, knows_undone: bool) {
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
    let mut now: Vec<World> =
        starts.map(|(place, by_hand)| World::new(marks, knows_undone, place, by_hand)).into();
    let mut replaced = false;
    let mut seen = HashSet::new();
    for _ in 0..4 {
        let mut next = vec![];
        for world in &now {
            for &between in &betweens {
                for whole in [false, true] {
                    for meanwhile in meanwhiles {
                        let mut world = world.clone();
                        world.between(between);
                        let (files, uploads) = (world.files.len(), world.uploads);
                        let step = world.look(whole, meanwhile);
                        replaced |= step == PhotoStep::Edited
                            && (files, uploads + 1) == (world.files.len(), world.uploads);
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
    // Or this would say nothing of what an edit goes over.
    assert_eq!(replaced, marks == Marks::Exact, "{marks:?}");
}

/// What the histories can't show, since each of these is only a photo that is there once more, or not asked about.
#[test]
fn a_favourite_sends_nothing_and_an_edit_goes_up_once() {
    let listed = || sent(Some("7"), Some("a"), false);
    assert_eq!(photo_look(listed(), Some("7".into()), true, false), PhotoStep::Leave);
    assert_eq!(photo_look(listed(), Some("8".into()), true, false), PhotoStep::Read);
    let same = compare(listed(), read("8", "a", true), true);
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
    // The server doesn't say whether it is shared: nothing is sent until it does.
    let unknown = photo_compare(listed(), read("7", "a", true), PhotoMatch::None, PhotoOver::Unknown);
    assert_eq!((unknown.step, unknown.list), (PhotoStep::Read, listed()));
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
    let same = compare(listed(), read("7", "a blanked", false), false);
    assert_eq!((same.step, same.list), (PhotoStep::Same, listed()));
    // Edited since it was sent, and known to wait: the list holds the mark of the edit, not of what was sent.
    let waits = || Some(PhotoSent { hidden: true, ..sent(Some("8"), Some("a"), false).unwrap() });
    let still = compare(waits(), read("8", "b blanked", false), false);
    assert_eq!((still.step, still.list), (PhotoStep::Hidden, waits()));
}

/// The mark is the one it was sent with, and that is no proof: the photo changed on its way, so nobody knows which
/// bytes went up. Or its bytes are others under the same mark. Neither is waved through or put over what is there.
#[test]
fn an_unmoved_mark_alone_does_not_make_it_the_photo_that_was_sent() {
    let hidden_now = compare(sent(Some("7"), None, false), read("7", "a blanked", false), false);
    assert_eq!((hidden_now.step, hidden_now.list.unwrap().hidden), (PhotoStep::Hidden, true));
    assert_eq!(step(sent(Some("7"), None, true), read("7", "a", true), false), PhotoStep::Edited);
    assert_eq!(step(sent(Some("7"), Some("a"), false), read("7", "b", true), false), PhotoStep::Edited);
}

/// An edit made while places are hidden waits, and the library starts over meanwhile: the mark the
/// photo was sent with comes up again. Fails if the edit is then taken for what was sent.
#[test]
fn what_waits_for_its_place_is_read_whole_whatever_its_mark_says() {
    let listed = sent(None, Some("a"), false);
    let compared = compare(listed, read("7", "b blanked", false), false);
    assert_eq!(compared.step, PhotoStep::Hidden);
    // It goes on waiting without being read each time, and is read as soon as places are shown.
    assert_eq!(photo_look(compared.list.clone(), Some("7".into()), false, false), PhotoStep::Hidden);
    assert_eq!(photo_look(compared.list.clone(), Some("7".into()), true, false), PhotoStep::Read);
    let edit = compare(compared.list, read("7", "b", true), false);
    assert_eq!((edit.step, edit.list), (PhotoStep::Edited, self::edit("7", "b")));
}

/// Found in HushOS and not sent by this backup: the person may have uploaded it. What becomes of the list
/// depends on the server's answer, so the two phones must not each work it out.
#[test]
fn only_what_this_backup_sent_is_its_own() {
    let ours = |compared: PhotoCompared| compared.list.unwrap().ours;
    assert!(!ours(compare(None, read("7", "a blanked", false), true)));
    // The copy it matched isn't there any more, so this one is sent.
    let again = compare(None, read("7", "a blanked", false), false);
    assert_eq!(again.step, PhotoStep::Send);
    assert!(ours(again));
    // A look at the same bytes changes nothing about who sent them.
    let theirs = || Some(PhotoSent { ours: false, ..sent(Some("7"), Some("a blanked"), true).unwrap() });
    assert!(!ours(compare(theirs(), read("8", "a blanked", false), true)));
    assert_eq!(step(theirs(), read("7", "a", true), false), PhotoStep::Edited);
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

fn lost(
    listed: Option<PhotoSent>,
    state: &str,
    in_folder: bool,
    shared: bool,
    own_version: bool,
    overtaken: bool,
) -> Option<PhotoLoss> {
    photo_checked(listed.unwrap(), state.into(), in_folder, shared, own_version, overtaken).lost
}

#[test]
fn a_months_look_sends_again_only_what_was_lost() {
    for shared in [false, true] {
        for own_version in [false, true] {
            let check = |state: &str, in_folder| {
                lost(sent(Some("7"), Some("a"), false), state, in_folder, shared, own_version, false)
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

/// Another photo's edit went over the file that was this one's backup, too: the bytes are an earlier version now, which
/// goes after 30 days. Fails if it is taken for the person's own edit.
#[test]
fn what_another_photo_replaced_goes_up_again() {
    let check = |own_version, overtaken| {
        lost(sent(Some("7"), Some("a"), false), "replaced", true, false, own_version, overtaken)
    };
    assert_eq!(check(true, true), Some(PhotoLoss::Missing));
    assert_eq!(check(true, false), None);
    assert_eq!(check(false, true), Some(PhotoLoss::LostThere));
}

/// Or the phone goes on saying a photo is backed up that somebody else took away.
#[test]
fn what_others_took_away_is_no_longer_called_backed_up() {
    for in_folder in [false, true] {
        let check = |state: &str, shared, own_version| {
            lost(sent(Some("7"), Some("a"), false), state, in_folder, shared, own_version, false)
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
    let again = compare(missing(), read("7", "a", true), false);
    assert_eq!(
        (again.step, again.over, again.list),
        (PhotoStep::Send, false, sent(Some("7"), Some("a"), false))
    );
    assert_eq!(step(missing(), read("7", "a", true), true), PhotoStep::Ask);
    // Only "there" says that it is back; the person may throw it away.
    for state in ["gone", "replaced", "a later server's word"] {
        assert_eq!(lost(missing(), state, true, false, true, false), Some(PhotoLoss::Missing), "{state}");
    }
    for state in ["there", "trashed"] {
        assert_eq!(lost(missing(), state, true, false, true, false), None, "{state}");
    }
    // Places are hidden now: it waits for its own, and isn't read each time.
    let hidden = compare(missing(), read("7", "a blanked", false), false);
    assert_eq!(hidden.step, PhotoStep::Hidden);
    assert_eq!(photo_look(hidden.list.clone(), Some("7".into()), false, false), PhotoStep::Hidden);
    assert_eq!(step(hidden.list, read("7", "a", true), false), PhotoStep::Send);
    // Edited before it went up again: the row is the edit's, and the original is owed.
    for loss in [PhotoLoss::Missing, PhotoLoss::NotBackedUp, PhotoLoss::LostThere] {
        let owed = vec![PhotoOwed { fingerprint: "a".into(), loss }];
        let gone = with(missing(), |sent| sent.lost = Some(loss));
        let edit = compare(gone, read("8", "b", true), false);
        assert_eq!((edit.step, &edit.list.as_ref().unwrap().owed), (PhotoStep::Edited, &owed));
        // An edit that was lost is none: the next would have replaced it.
        let edited = with(self::edit("7", "a"), |sent| sent.lost = Some(loss));
        assert_eq!(compare(edited, read("8", "b", true), false).list.unwrap().owed, vec![]);
        let landed = Some(photo_landed(edit.list.unwrap(), true, None));
        assert_eq!(compare(landed.clone(), read("9", "b", true), false).list.unwrap().owed, owed);
        // The edit undone: the original goes up as a file of its own, which no edit replaces.
        let undone = compare(landed, read("9", "a", true), false);
        assert_eq!((undone.step, undone.over), (PhotoStep::Edited, false));
        let list = undone.list.unwrap();
        assert!(!list.edited);
        assert_eq!(photo_landed(list.clone(), true, None).owed, vec![]);
        // Unless the photo changed on its way: nobody knows what is there.
        assert_eq!(photo_landed(list, false, None).owed, owed);
    }
    let unknown = photo_landed(edit("8", "b").unwrap(), false, None);
    assert_eq!((unknown.fingerprint, unknown.original, unknown.edited), (None, false, false));
}

/// What others took away isn't put back by itself, neither as it is nor because its place is shown again.
#[test]
fn what_others_took_away_is_not_argued_with() {
    for (blanked, fingerprint) in [(false, "a"), (true, "a's")] {
        let taken = with(sent(Some("7"), Some("a"), blanked), |sent| sent.lost = Some(PhotoLoss::LostThere));
        let same = compare(taken, read("7", fingerprint, true), false);
        assert_eq!((same.step, same.list.unwrap().lost), (PhotoStep::Same, Some(PhotoLoss::LostThere)));
    }
}

/// A new version replaces what is there, for good after 30 days. It is given to an edit only over an edit this phone
/// sent of this photo, with bytes it knows, and only once the phone has found out that nothing else needs that file.
#[test]
fn only_an_edit_is_replaced_by_the_next() {
    let edit = || edit("8", "b");
    let next = |listed, target| {
        let compared = photo_compare(listed, read("9", "c", true), PhotoMatch::None, target);
        (compared.step, compared.over)
    };
    assert_eq!(next(edit(), PhotoOver::NotAsked), (PhotoStep::Target, false));
    assert_eq!(next(edit(), PhotoOver::Unknown), (PhotoStep::Read, false));
    assert_eq!(next(edit(), PhotoOver::Taken), (PhotoStep::Edited, false));
    assert_eq!(next(edit(), PhotoOver::Free), (PhotoStep::Edited, true));
    let never: [fn(&mut PhotoSent); 5] = [
        |sent| sent.edited = false,
        |sent| sent.ours = false,
        |sent| sent.blanked = true,
        |sent| sent.fingerprint = None,
        |sent| sent.lost = Some(PhotoLoss::LostThere),
    ];
    for (at, change) in never.into_iter().enumerate() {
        assert_eq!(next(with(edit(), change), PhotoOver::Free), (PhotoStep::Edited, false), "{at}");
    }
    // HushOS had these bytes, perhaps as the original: they may be the only ones left.
    let undone = photo_compare(edit(), read("9", "a", true), PhotoMatch::NoneCounts, PhotoOver::Free);
    assert_eq!((undone.step, undone.over, undone.list.unwrap().edited), (PhotoStep::Edited, false, false));
    // The library says that every change was undone.
    let undone = PhotoRead { untouched: true, ..read("9", "a", true) };
    let undone = compare(edit(), undone, false);
    assert_eq!((undone.step, undone.over), (PhotoStep::Edited, false));
    let undone = undone.list.unwrap();
    assert_eq!((undone.original, undone.edited), (true, false));
}

/// It was edited before backup first saw it, and undone since: the original goes up second. From here that looks the same
/// as an edit, so nothing replaces it, unless the library said of the first that it was the photo as taken.
#[test]
fn only_after_the_original_is_an_edit_an_edit() {
    let after = |untouched| {
        let first = compare(None, PhotoRead { untouched, ..read("7", "a", true) }, false);
        let second = compare(first.list, read("8", "b", true), false);
        assert_eq!((second.step, second.over), (PhotoStep::Edited, false));
        // A favourite tells nothing new.
        let same = compare(second.list, read("9", "b", true), false);
        compare(same.list, read("10", "c", true), false).over
    };
    assert_eq!([after(false), after(true)], [false, true]);
}

/// The blanked copy was given to somebody, so the original goes up beside it. Fails if the next edit may then
/// replace that original, and leaves only the blanked one.
#[test]
fn an_original_beside_its_blanked_copy_stays() {
    let blanked = || sent(Some("7"), Some("a blanked"), true);
    let beside = photo_compare(blanked(), read("7", "a", true), PhotoMatch::None, PhotoOver::Taken);
    assert_eq!((beside.step, beside.over), (PhotoStep::Edited, false));
    // Or its mark had moved, so nobody knows whether it was edited too.
    let unsure = photo_compare(blanked(), read("8", "a", true), PhotoMatch::None, PhotoOver::Free);
    assert_eq!((unsure.step, unsure.over), (PhotoStep::Edited, false));
    for went in [beside, unsure] {
        let landed = photo_landed(went.list.unwrap(), true, None);
        let edit = photo_compare(Some(landed), read("9", "b", true), PhotoMatch::None, PhotoOver::Free);
        assert_eq!((edit.step, edit.over), (PhotoStep::Edited, false));
    }
    // It went up before, and the phone stopped before its list had it: the match is asked about, never forgotten.
    let found = photo_compare(blanked(), read("7", "a", true), PhotoMatch::Found, PhotoOver::Taken);
    assert_eq!(found.step, PhotoStep::Ask);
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
    let edit = compare(was.clone(), read("8", "b", true), false).list.unwrap();
    let missing = with(was, |sent| sent.lost = Some(PhotoLoss::Missing));
    let owed = vec![PhotoOwed { fingerprint: "a".into(), loss: PhotoLoss::Missing }];
    for as_read in [false, true] {
        assert_eq!(photo_landed(edit.clone(), as_read, missing.clone()).owed, owed);
    }
    let blanked = with(sent(Some("7"), Some("a blanked"), true), |sent| sent.lost = Some(PhotoLoss::Missing));
    let whole = compare(blanked.clone(), read("7", "a", true), false);
    assert_eq!((whole.step, whole.over), (PhotoStep::Send, false));
    assert_eq!(photo_landed(whole.list.unwrap(), true, blanked).owed, vec![]);
}
