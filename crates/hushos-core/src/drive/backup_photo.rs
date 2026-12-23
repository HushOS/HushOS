//! Whether a photo on the phone still has to go up (docs/photos-design.md 3.5
//! and 3.6): never twice, and never left out for a copy that isn't there.
//!
//! Pure. The phone reads its library, its own list of what it sent, and the
//! server's word on a copy; both phones get the same answer here. Only a
//! fingerprint this account sealed itself may be passed as a match: anyone who
//! can edit a file can write any into its details.

use std::collections::HashSet;

/// What this phone's list says of a photo it sent, or found in HushOS already.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoSent {
    /// The library's change mark from before its bytes were read, or a change during the reading would
    /// never be seen; none where it gives none. When the library starts over, its marks begin again and
    /// an old one could come up a second time: the phone takes all of them off its list at once.
    pub mark: Option<String>,
    /// Of the bytes that went up; none if the file changed on its way, so nobody knows them. It is
    /// read at the next look then, and goes up once more.
    pub fingerprint: Option<String>,
    /// The phone hid the photo's place, so what went up may not be the original.
    pub blanked: bool,
    /// It has changed since it was sent, and how can't be told while the phone hides places (`PhotoStep::Hidden`).
    pub hidden: bool,
    /// This backup sent it. Not so for a file it only found there, which the person may have uploaded by hand.
    pub ours: bool,
    /// What was sent is surely the photo as it was taken.
    pub original: bool,
    /// What was sent is surely an edit, and the original went up before it as a file of its own: only then may the
    /// next edit be a new version of it. Not so where it can't be told: a photo that was edited before
    /// backup first saw it, and then undone, looks the same from here as one that was edited since.
    pub edited: bool,
    /// What was sent isn't backed up any more, as the last question found.
    pub lost: Option<PhotoLoss>,
    /// Originals of this photo that were lost before it was edited: the row speaks of the edit now, and they
    /// aren't forgotten until HushOS has the same bytes again.
    pub owed: Vec<PhotoOwed>,
}

/// Why a photo isn't backed up any more.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoLoss {
    /// HushOS has it no more, or only as an earlier version that goes: sent again while the phone has the photo.
    Missing,
    /// Not sent again by itself: nothing opens it and nothing can be added there, or it is lost and isn't in
    /// the folder it was sent to any more.
    NotBackedUp,
    /// Gone from where others can change things, or no longer the photo that was sent: somebody deleted
    /// it, took it away or put other bytes over it. Not sent again by itself.
    LostThere,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoOwed {
    pub fingerprint: String,
    pub loss: PhotoLoss,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoStep {
    /// Sent, and unchanged since: nothing to do.
    Leave,
    /// Its bytes have to be read before anything can be said (`photo_compare`). After a reading: the
    /// file changed under it, or the server didn't say whether what was sent is shared: nothing is decided
    /// and it waits for the next look.
    Read,
    /// The photo that was sent.
    Same,
    /// Other bytes than were sent: they go up beside the original, never over it. As a new version of the edit
    /// sent before only where `PhotoCompared::over` says so.
    Edited,
    /// What was sent may perhaps be replaced: the phone finds out (`PhotoOver`) and compares once more, its
    /// matches unchanged.
    Target,
    /// The original of a photo this backup sent without its place: a new version over the very version that was sent.
    /// Only with the bytes that were read: if they change on the way, nothing is sent, and the next look decides.
    Original,
    /// It changed while the phone hides the places of photos, and it was sent with them shown: whether that
    /// is an edit can't be told, a new place included. Not sent, and shown as not backed up until places are
    /// shown again.
    Hidden,
    /// HushOS had these bytes once: the server has to say whether the copy is still there (`photo_answered`).
    Ask,
    Send,
}

/// Before anything is read. `listed`: none for a photo this phone never sent.
/// `mark`: the library's now. `whole`: the phone shows photos with their place.
/// `compare_all`: read again though the marks are the same (the month's reading
/// of a picked folder, or the library's change history has expired).
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_look(
    listed: Option<PhotoSent>,
    mark: Option<String>,
    whole: bool,
    compare_all: bool,
) -> PhotoStep {
    let Some(sent) = listed else { return PhotoStep::Read };
    let unmoved = !compare_all && mark.is_some() && sent.mark == mark;
    if !unmoved || sent.fingerprint.is_none() || whole && (sent.blanked || sent.hidden) {
        PhotoStep::Read
    } else if sent.hidden {
        PhotoStep::Hidden
    } else if sent.lost == Some(PhotoLoss::Missing) {
        PhotoStep::Read
    } else {
        PhotoStep::Leave
    }
}

/// One reading of a photo's bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoRead {
    /// The library's change mark from before the reading, and from after it.
    pub before: Option<String>,
    pub after: Option<String>,
    /// Every change moves the mark, as the library's own does. Not so in a picked folder, whose size and
    /// date an edit can keep.
    pub exact: bool,
    pub fingerprint: String,
    /// The phone shows photos with their place.
    pub whole: bool,
    /// The library says that nobody changed it since it was taken, or that every change was undone. Not where it doesn't say.
    pub untouched: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoCompared {
    pub step: PhotoStep,
    /// It goes over the version that was sent; without it, as a file of its own. Only with the bytes that were read.
    pub over: bool,
    /// What the phone's list says of the photo from now on, also after `Read`. For `Edited`, `Original`, `Ask` and `Send`
    /// only once it is in HushOS (or was deleted there), and as `photo_landed` gives it then.
    pub list: Option<PhotoSent>,
}

/// Whether a file of this account's has the photo's fingerprint, sealed by itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoMatch {
    None,
    Found,
    /// There were some, and `photo_answered` said `Send` of them: HushOS had these bytes once.
    NoneCounts,
}

/// Whether the file on the list may get a new version, for that replaces the one there: it is gone after 30 days.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoOver {
    NotAsked,
    /// The server didn't say.
    Unknown,
    /// The version that was sent is still the one there, by the phone's own tree and by the server, and where a
    /// copy counts; no other photo on the list stands at that file; and it has no share or link of its own,
    /// asked of the server just now: its people were given what is there.
    Free,
    /// Any of these isn't so.
    Taken,
}

/// Its bytes read. A new version replaces the one before, so it is given only where nothing can be lost by it;
/// whatever isn't sure gets a file of its own, at worst one too many.
///
/// An edit of a photo that is on the list, which another phone may have sent already:
///
/// ```
/// use hushos_core::*;
///
/// let sent = PhotoSent {
///     mark: Some("7".into()),
///     fingerprint: Some("the original's".into()),
///     blanked: false,
///     hidden: false,
///     ours: true,
///     original: true,
///     edited: false,
///     lost: None,
///     owed: vec![],
/// };
/// let mark = Some("8".to_owned());
/// assert_eq!(photo_look(Some(sent.clone()), mark.clone(), true, false), PhotoStep::Read);
/// let read = PhotoRead {
///     before: mark.clone(),
///     after: mark.clone(),
///     exact: true,
///     fingerprint: "the edit's".into(),
///     whole: true,
///     untouched: false,
/// };
/// // HushOS has these bytes, so the server is asked whether they are still there.
/// let compared = photo_compare(Some(sent.clone()), read.clone(), PhotoMatch::Found, PhotoOver::NotAsked);
/// assert_eq!(compared.step, PhotoStep::Ask);
/// // They are: the list takes them, and nothing is read at the next look.
/// let there = CopySaid { state: "there".into(), placed: true };
/// assert_eq!(photo_answered(1, vec![there]), PhotoAnswer::Kept { copy: 0 });
/// let list = photo_landed(compared.list.unwrap(), true, Some(sent.clone()));
/// assert_eq!(photo_look(Some(list), mark, true, false), PhotoStep::Leave);
/// // They aren't: it goes up as the edit it is, beside the original.
/// let gone = CopySaid { state: "gone".into(), placed: false };
/// assert_eq!(photo_answered(1, vec![gone]), PhotoAnswer::Send);
/// let again = photo_compare(Some(sent), read, PhotoMatch::NoneCounts, PhotoOver::NotAsked);
/// assert_eq!((again.step, again.over), (PhotoStep::Edited, false));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_compare(
    listed: Option<PhotoSent>,
    read: PhotoRead,
    matched: PhotoMatch,
    target: PhotoOver,
) -> PhotoCompared {
    let PhotoRead { before, after, exact, fingerprint, whole, untouched } = read;
    let answer = |step, list| PhotoCompared { step, over: false, list };
    let over = |step, list| PhotoCompared { step, over: true, list: Some(list) };
    // Perhaps half of the old bytes and half of the new ones. Without its mark it is read again, also when
    // the library comes back to the mark it had.
    if before != after {
        return answer(PhotoStep::Read, listed.map(|sent| PhotoSent { mark: None, ..sent }));
    }
    let mut now = PhotoSent {
        mark: before.clone(),
        fingerprint: Some(fingerprint.clone()),
        blanked: !whole,
        hidden: false,
        ours: true,
        // Not without its place: that is still missing then, whatever the library says.
        original: untouched && whole,
        edited: false,
        lost: None,
        owed: vec![],
    };
    let found = |now| answer(PhotoStep::Ask, Some(PhotoSent { ours: false, edited: false, ..now }));
    let Some(sent) = listed else {
        return if matched == PhotoMatch::Found { found(now) } else { answer(PhotoStep::Send, Some(now)) };
    };
    let same = sent.fingerprint.as_ref() == Some(&fingerprint);
    let missing = sent.lost == Some(PhotoLoss::Missing);
    // The photo is surely the one that was sent, and only the phone's hiding of places changed.
    let unedited =
        exact && !sent.hidden && sent.fingerprint.is_some() && before.is_some() && sent.mark == before;
    if !whole && !sent.blanked {
        // It was read with its place then and without it now, so the bytes say nothing: they differ though
        // nothing happened, and they are the same though it had no place then and has one now. One that has to go
        // up again waits too, or it would go without its place.
        return if unedited && !missing {
            answer(PhotoStep::Same, Some(sent))
        } else {
            answer(PhotoStep::Hidden, Some(PhotoSent { mark: before, hidden: true, ..sent }))
        };
    }
    now.owed = sent.owed.clone();
    // Its place is shown again, so what went up before says nothing of these bytes.
    let shown_again = whole && sent.blanked;
    if same || shown_again && unedited {
        // What was sent, or its original: the one if the other was.
        now.original |= sent.original;
        now.edited = sent.edited && !now.original;
        if !missing && (same || sent.lost.is_some()) {
            // Read whole, so what went up is the original though places were hidden then: it had none. What others took
            // away isn't put back for its place either.
            return answer(PhotoStep::Same, Some(PhotoSent { ours: sent.ours, lost: sent.lost, ..now }));
        }
        // Or an edit would replace the unedited picture. Whether or not a match is there: two equal photos show as
        // one, a blanked one beside its original doesn't.
        if !same && sent.ours && !missing {
            match target {
                PhotoOver::Free => return over(PhotoStep::Original, now),
                PhotoOver::NotAsked => return answer(PhotoStep::Target, Some(sent)),
                PhotoOver::Unknown => return answer(PhotoStep::Read, Some(sent)),
                PhotoOver::Taken => {}
            }
        }
        return match matched {
            PhotoMatch::Found => found(now),
            _ if missing => answer(PhotoStep::Send, Some(now)),
            _ => answer(PhotoStep::Edited, Some(now)),
        };
    }
    // The row will speak of these bytes from now on.
    owe(&mut now.owed, &sent);
    // Another phone of the same library may have sent this edit, or it was undone and is the original again.
    if matched == PhotoMatch::Found {
        return found(now);
    }
    // Surely an edit, only after the original itself went up, and where these bytes were never in HushOS: undone, it
    // is the original again, and perhaps the only one left.
    let undone =
        matched == PhotoMatch::NoneCounts || now.owed.iter().any(|owed| owed.fingerprint == fingerprint);
    let known = sent.fingerprint.is_some() && (sent.original || sent.edited);
    now.edited = known && !untouched && !undone && !shown_again;
    if now.edited && sent.edited && sent.ours && sent.lost.is_none() {
        match target {
            PhotoOver::Free => return over(PhotoStep::Edited, now),
            PhotoOver::NotAsked => return answer(PhotoStep::Target, Some(sent)),
            PhotoOver::Unknown => return answer(PhotoStep::Read, Some(sent)),
            PhotoOver::Taken => {}
        }
    }
    answer(PhotoStep::Edited, Some(now))
}

/// What was sent and is lost stays said when the row goes on to other bytes. An edit doesn't: it would have been replaced.
fn owe(owed: &mut Vec<PhotoOwed>, sent: &PhotoSent) {
    if let (Some(loss), Some(lost), false) = (sent.lost, &sent.fingerprint, sent.edited) {
        owed.retain(|owed| owed.fingerprint != *lost);
        owed.push(PhotoOwed { fingerprint: lost.clone(), loss });
    }
}

/// The list once the photo is in HushOS, sent or found there. `as_read`: with the bytes it was compared by. If
/// it changed on its way nobody knows what is there: the next look reads it again, and no edit goes over it.
/// `listed`: the row as it is now, for what was sent before may have been found lost since the photo was compared.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_landed(list: PhotoSent, as_read: bool, listed: Option<PhotoSent>) -> PhotoSent {
    let mut owed = list.owed;
    // With its mark it is the photo that was sent, whole now.
    if let Some(was) = listed.filter(|was| was.mark.is_none() || was.mark != list.mark) {
        owe(&mut owed, &was);
    }
    if !as_read {
        return PhotoSent { fingerprint: None, original: false, edited: false, owed, ..list };
    }
    owed.retain(|owed| Some(&owed.fingerprint) != list.fingerprint.as_ref());
    PhotoSent { owed, ..list }
}

/// How to ask about these files (`copies/check`), by their places in the list: the server takes 200 at once, and
/// each only once, so one that is asked about at two versions takes two questions. The answers of all of them
/// together go to `photo_answered`.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_questions(files: Vec<String>) -> Vec<Vec<u32>> {
    let mut questions: Vec<(HashSet<String>, Vec<u32>)> = vec![];
    for (at, file) in files.iter().enumerate() {
        let file = file.to_lowercase();
        let open = questions.iter_mut().find(|(asked, _)| asked.len() < 200 && !asked.contains(&file));
        let (asked, places) = match open {
            Some(question) => question,
            None => {
                questions.push(Default::default());
                questions.last_mut().expect("just pushed")
            }
        };
        asked.insert(file);
        places.push(at as u32);
    }
    questions.into_iter().map(|(_, places)| places).collect()
}

/// The server's word on one copy (`copies/check`), as it spells it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct CopySaid {
    pub state: String,
    /// It is where a copy counts: in the folder that was named, or where nobody else can open it. It
    /// doesn't say whether the file was moved.
    pub placed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoAnswer {
    /// This copy, by its place in the list, is the photo's: it goes on the phone's list and isn't sent.
    Kept { copy: u32 },
    /// Deleted in HushOS: not sent again.
    Deleted { copy: u32 },
    /// None of them counts. `photo_compare` once more, with `PhotoMatch::NoneCounts`, says how it goes up and
    /// what the list takes.
    Send,
    /// No answer for all of them: neither sent nor left out.
    Wait,
}

/// `asked`: how many copies the server was asked about; `said`: its answers, in that order.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_answered(asked: u32, said: Vec<CopySaid>) -> PhotoAnswer {
    let at =
        |state: &str| said.iter().position(|copy| copy.placed && copy.state == state).map(|at| at as u32);
    if asked == 0 || said.len() != asked as usize {
        return PhotoAnswer::Wait;
    }
    // She may have thrown away only the second of two, so a deleted one counts last: after one that is
    // there, and after one she kept and HushOS lost.
    if let Some(copy) = at("there") {
        return PhotoAnswer::Kept { copy };
    }
    if at("missing").or(at("set-aside")).is_some() {
        return PhotoAnswer::Send;
    }
    match at("trashed") {
        Some(copy) => PhotoAnswer::Deleted { copy },
        // A state only a later server has is one too: at worst the photo is there twice.
        None => PhotoAnswer::Send,
    }
}

/// The list's row after the month's question: `state` is the server's word on what was sent
/// (`copies/check`), the rest is what the phone's own tree and list say. Without an answer nothing is asked here
/// and nothing changes. A folder that is closed to this person has no answer per file: each photo in it is
/// `gone`, and `shared`, once the phone's own shares and families say too that it is closed.
///
/// `in_folder`: it is still in the folder it was sent to. `shared`: others can change what is there, or
/// could since it was last asked about: its folder is open to them, or the file itself is shared with
/// somebody to edit. `own_version`: this account made the version that is there now; after a key change
/// that is who first wrote it, not who sealed it again. Only of a version other than the one that was asked about:
/// if the tree still has that one, it is brought up to date first. `overtaken`: another photo on this phone's list
/// stands at that file with a version of its own.
///
/// ```
/// use hushos_core::*;
///
/// let sent = PhotoSent {
///     mark: Some("7".into()),
///     fingerprint: Some("a".into()),
///     blanked: false,
///     hidden: false,
///     ours: true,
///     original: true,
///     edited: false,
///     lost: None,
///     owed: vec![],
/// };
/// let lost = |state: &str, in_folder, shared, own_version| {
///     photo_checked(sent.clone(), state.into(), in_folder, shared, own_version, false).lost
/// };
/// // Somebody emptied the Trash of a folder others can open, or closed the folder to this person.
/// assert_eq!(lost("gone", false, true, false), Some(PhotoLoss::LostThere));
/// // Where nobody else can change anything it was the person.
/// assert_eq!(lost("gone", false, false, false), None);
/// // Its stored file is lost.
/// assert_eq!(lost("missing", true, false, true), Some(PhotoLoss::Missing));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_checked(
    sent: PhotoSent,
    state: String,
    in_folder: bool,
    shared: bool,
    own_version: bool,
    overtaken: bool,
) -> PhotoSent {
    let lost = match state.as_str() {
        // Moved out by somebody: not put back.
        "missing" if in_folder => Some(PhotoLoss::Missing),
        "missing" | "set-aside" => Some(PhotoLoss::NotBackedUp),
        // Gone: the Trash was emptied since, it was moved out of a folder shared with this person, or that was closed to them.
        "trashed" | "gone" if shared => Some(PhotoLoss::LostThere),
        // The version before is deleted after 30 days, so what was sent is as good as gone.
        "replaced" if !own_version => Some(PhotoLoss::LostThere),
        // This backup put another photo over it.
        "replaced" if overtaken => Some(PhotoLoss::Missing),
        // `there` also where it was moved: the server says so only to somebody who can still open it. In the Trash it
        // was the person who threw it away.
        "there" | "trashed" => None,
        // It was found lost, and nothing says that it is back: it goes up again all the same.
        _ => sent.lost.filter(|&loss| loss == PhotoLoss::Missing),
    };
    PhotoSent { lost, ..sent }
}
