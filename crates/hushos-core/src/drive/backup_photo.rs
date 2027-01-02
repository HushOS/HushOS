//! Whether a photo on the phone still has to go up (docs/photos-design.md 3.5
//! and 3.6): never twice, and never left out for a copy that isn't there.
//! Whatever goes up is a file of its own: backup never writes over, moves or
//! deletes anything that is in HushOS.
//!
//! Pure. The phone reads its library, its own list of what it sent, and the
//! server's word on a copy; both phones get the same answer here. Only a
//! fingerprint this account sealed itself may be passed as a match: anyone who
//! can edit a file can write any into its details.

use std::collections::HashSet;

use super::content_reading::content_suite_known;
use super::drive::result_estimate;

/// What this phone's list says of a photo it sent, or found in HushOS already.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoSent {
    /// The library's change mark from before its bytes were read, or a change during the reading would
    /// never be seen; none where it gives none. When the library starts over, its marks begin again and
    /// an old one could come up a second time: the phone takes all of them off its list at once.
    pub mark: Option<String>,
    /// Of the bytes as the phone last read them of this very photo; none if the file changed on its way up, so nobody
    /// knows what is there. It is read at the next look then, and goes up once more.
    pub fingerprint: Option<String>,
    /// The phone hid the photo's place in that reading. Shown again, it is read once more and the row takes the bytes with
    /// the place, or the next favourite would look like an edit. What HushOS has stays without it.
    pub blanked: bool,
    /// It has changed since it was sent, and how can't be told while the phone hides places (`PhotoStep::Hidden`).
    pub hidden: bool,
    /// What was sent isn't backed up any more, as the last question found.
    pub lost: Option<PhotoLoss>,
    /// What was lost of this photo before it was edited again: the row speaks of the edit now, and the loss isn't
    /// forgotten until HushOS has the same bytes again, sent for this photo or found there by the phone.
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
    /// Deleted for good by the person, where nobody else can change anything: HushOS has it no more. Not sent
    /// again, and nothing went wrong, but it isn't backed up.
    Deleted,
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
    /// file changed under it: nothing is decided and it waits for the next look.
    Read,
    /// The photo that was sent.
    Same,
    /// Other bytes than were sent: they go up as a photo of their own beside it.
    Edited,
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
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoCompared {
    pub step: PhotoStep,
    /// What the phone's list says of the photo from now on, also after `Read`. For `Edited`, `Ask` and `Send`
    /// only once it is in HushOS (or was deleted there), and as `photo_landed` gives it then.
    pub list: Option<PhotoSent>,
    /// It is the photo that was sent, and only its place became visible since: for `photo_landed`, which can't tell.
    pub place_only: bool,
}

/// Its bytes read. `matched`: a file of this account's has them, by a fingerprint it sealed itself or by reading that
/// file; no longer once `photo_answered` said `Send` of those files.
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
/// };
/// // HushOS has these bytes, so the server is asked whether they are still there.
/// let compared = photo_compare(Some(sent.clone()), read.clone(), true);
/// assert_eq!(compared.step, PhotoStep::Ask);
/// // They are: the list takes them, and nothing is read at the next look.
/// let there = CopySaid { state: "there".into(), placed: true };
/// assert_eq!(photo_answered(1, vec![there]), PhotoAnswer::Kept { copy: 0 });
/// let list = photo_landed(compared.list.unwrap(), compared.place_only, Some(sent.clone()));
/// assert_eq!(photo_look(Some(list), mark, true, false), PhotoStep::Leave);
/// // They aren't: it goes up as the edit it is, beside what was sent.
/// let gone = CopySaid { state: "gone".into(), placed: false };
/// assert_eq!(photo_answered(1, vec![gone]), PhotoAnswer::Send);
/// assert_eq!(photo_compare(Some(sent), read, false).step, PhotoStep::Edited);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_compare(listed: Option<PhotoSent>, read: PhotoRead, matched: bool) -> PhotoCompared {
    let PhotoRead { before, after, exact, fingerprint, whole } = read;
    let answer = |step, list| PhotoCompared { step, list, place_only: false };
    // Perhaps half of the old bytes and half of the new ones. Without its mark it is read again, also when
    // the library comes back to the mark it had.
    if before != after {
        return answer(PhotoStep::Read, listed.map(|sent| PhotoSent { mark: None, ..sent }));
    }
    let goes = |step, now| answer(if matched { PhotoStep::Ask } else { step }, Some(now));
    let mut now = PhotoSent {
        mark: before.clone(),
        fingerprint: Some(fingerprint),
        blanked: !whole,
        hidden: false,
        lost: None,
        owed: vec![],
    };
    let Some(sent) = listed else { return goes(PhotoStep::Send, now) };
    let same = sent.fingerprint == now.fingerprint;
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
    let place_only = unedited && whole && sent.blanked;
    if same || place_only {
        // Its place alone sends nothing: what is in HushOS stays as it was sent.
        let compared = if missing {
            goes(PhotoStep::Send, now)
        } else {
            answer(PhotoStep::Same, Some(PhotoSent { lost: sent.lost, ..now }))
        };
        return PhotoCompared { place_only, ..compared };
    }
    // The row will speak of these bytes from now on. Another phone of the same library may have sent them, or the edit was
    // undone and this is the original again: then HushOS has them. One whose place is shown only now and whose mark moved
    // may be an edit or not; it goes up, at worst once too many.
    owe(&mut now.owed, &sent);
    goes(PhotoStep::Edited, now)
}

/// What was sent and is lost stays said when the row goes on to other bytes. Not what the person deleted: the photo as
/// it is now is all they have of it.
fn owe(owed: &mut Vec<PhotoOwed>, sent: &PhotoSent) {
    let lost = sent.lost.filter(|&loss| loss != PhotoLoss::Deleted);
    if let (Some(loss), Some(lost)) = (lost, &sent.fingerprint) {
        owed.retain(|owed| owed.fingerprint != *lost);
        owed.push(PhotoOwed { fingerprint: lost.clone(), loss });
    }
}

/// The list once the photo is in HushOS, sent or found there, with the very bytes it was compared by.
/// `place_only`: as it was compared; that the marks are equal says nothing here, for a picked folder's stays through an edit.
/// `listed`: the row as it is now, and it alone says what is owed: since the photo was compared, what was sent
/// before may have been found lost, or be back.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_landed(list: PhotoSent, place_only: bool, listed: Option<PhotoSent>) -> PhotoSent {
    let mut owed = list.owed;
    if let Some(was) = listed {
        owed = was.owed.clone();
        // The photo itself is there now, where only its copy without the place was.
        if !place_only {
            owe(&mut owed, &was);
        }
    }
    owed.retain(|owed| Some(&owed.fingerprint) != list.fingerprint.as_ref());
    PhotoSent { owed, ..list }
}

/// How long a file is that doesn't open on this phone, as the server says it, and how it is sealed.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ShutFile {
    pub suite: u32,
    /// Its stored length, with its thumbnail; none where the server doesn't say it.
    pub sealed: Option<u64>,
}

/// Which of these photos could be one of the files that don't open on this phone, by its length: then nobody can say
/// that HushOS doesn't have the photo yet. `photos`: how long each is. All at once, for there may be thousands.
///
/// ```
/// use hushos_core::{content_layout, photos_may_be, ShutFile};
///
/// let photo = 3_000_000;
/// let file = |bytes, thumbnail| ShutFile { suite: 3, sealed: Some(content_layout(3, bytes, thumbnail).unwrap().ciphertext_size) };
/// let photos = || vec![photo * 2, photo, photo / 2];
/// assert_eq!(photos_may_be(photos(), vec![]), [false, false, false]);
/// for thumbnail in [0, 65_536] {
///     assert_eq!(photos_may_be(photos(), vec![file(photo, thumbnail)]), [false, true, false]);
/// }
/// // Any of the files is enough.
/// assert_eq!(photos_may_be(photos(), vec![file(photo, 0), file(photo * 2, 0)]), [true, true, false]);
/// // Nobody said how long it is, or it is sealed in a way only a later version knows.
/// for any in [ShutFile { suite: 3, sealed: None }, ShutFile { suite: 99, sealed: Some(10) }] {
///     assert_eq!(photos_may_be(photos(), vec![any]), [true, true, true]);
/// }
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photos_may_be(photos: Vec<u64>, shut: Vec<ShutFile>) -> Vec<bool> {
    let may_be = |bytes: u64| {
        let longest = result_estimate(bytes, true).ok();
        shut.iter().any(|file| match (file.sealed, longest) {
            (Some(sealed), Some(longest)) if content_suite_known(file.suite) => {
                (bytes..=longest).contains(&sealed)
            }
            _ => true,
        })
    };
    photos.into_iter().map(may_be).collect()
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
    /// None of them counts. `photo_compare` once more, no longer `matched`, says how it goes up and what the list takes.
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

/// Where the phone's own tree has a file that was sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoStands {
    /// It is still in the folder it was sent to.
    pub in_folder: bool,
    /// At the version that was asked about: nobody can say from it whose a later one is.
    pub same_version: bool,
    /// This account made the version that is there; after a key change that is who first wrote it, not who
    /// sealed it again.
    pub own_version: bool,
}

/// The list's row after the month's question: `state` is the server's word on what was sent
/// (`copies/check`), the rest is what the phone's own tree and list say. Without an answer nothing is asked here
/// and nothing changes. A folder that is closed to this person has no answer per file: each photo in it is
/// `gone`, and `shared`, once the phone's own shares and families say too that it is closed.
///
/// None: only the tree says what became of it, and `file` doesn't. The phone gives `file` from a tree that is
/// whole and was brought up to date after the answer, or None, and asks again another day if that wasn't enough.
///
/// `shared`: others can change what is there, or could since it was last asked about: its folder is open to
/// them, or the file itself is shared with somebody to edit.
///
/// ```
/// use hushos_core::*;
///
/// let sent = PhotoSent {
///     mark: Some("7".into()),
///     fingerprint: Some("a".into()),
///     blanked: false,
///     hidden: false,
///     lost: None,
///     owed: vec![],
/// };
/// let lost = |state: &str, file, shared| {
///     photo_checked(sent.clone(), state.into(), file, shared).map(|sent| sent.lost)
/// };
/// // Somebody emptied the Trash of a folder others can open, or closed the folder to this person.
/// assert_eq!(lost("gone", None, true), Some(Some(PhotoLoss::LostThere)));
/// // Where nobody else can change anything it was the person. In the Trash it is still there.
/// assert_eq!(lost("gone", None, false), Some(Some(PhotoLoss::Deleted)));
/// assert_eq!(lost("trashed", None, false), Some(None));
/// // Its stored file is lost: sent again only to the folder it is still in, and nobody knows that yet.
/// assert_eq!(lost("missing", None, false), None);
/// let there = PhotoStands { in_folder: true, same_version: true, own_version: true };
/// assert_eq!(lost("missing", Some(there), false), Some(Some(PhotoLoss::Missing)));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_checked(
    sent: PhotoSent,
    state: String,
    file: Option<PhotoStands>,
    shared: bool,
) -> Option<PhotoSent> {
    let lost = match state.as_str() {
        "missing" => match file? {
            // The word is of what was sent, and something else is there since: the next answer is of that.
            PhotoStands { same_version: false, .. } => return None,
            PhotoStands { in_folder: true, .. } => Some(PhotoLoss::Missing),
            // Moved out by somebody: not put back.
            _ => Some(PhotoLoss::NotBackedUp),
        },
        "set-aside" => Some(PhotoLoss::NotBackedUp),
        // Gone: the Trash was emptied since, it was moved out of a folder shared with this person, or that was closed to them.
        "trashed" | "gone" if shared => Some(PhotoLoss::LostThere),
        // One that HushOS lost first goes up again all the same.
        "gone" => still_lost(&sent).or(Some(PhotoLoss::Deleted)),
        "replaced" => match file? {
            PhotoStands { same_version: true, .. } => return None,
            // The version before is deleted after 30 days, so what was sent is as good as gone.
            PhotoStands { own_version: false, .. } => Some(PhotoLoss::LostThere),
            // Backup replaces nothing, so it was the person.
            _ => still_lost(&sent),
        },
        // `there` also where it was moved: the server says so only to somebody who can still open it. In the Trash it
        // was the person who threw it away.
        "there" | "trashed" => None,
        _ => still_lost(&sent),
    };
    Some(PhotoSent { lost, ..sent })
}

/// It was found lost or deleted, and nothing says that it is back: one that is missing goes up again all the same.
fn still_lost(sent: &PhotoSent) -> Option<PhotoLoss> {
    sent.lost.filter(|loss| matches!(loss, PhotoLoss::Missing | PhotoLoss::Deleted))
}
