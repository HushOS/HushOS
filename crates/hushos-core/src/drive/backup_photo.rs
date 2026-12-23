//! Whether a photo on the phone still has to go up (docs/photos-design.md 3.5
//! and 3.6): never twice, and never left out for a copy that isn't there.
//!
//! Pure. The phone reads its library, its own list of what it sent, and the
//! server's word on a copy; both phones get the same answer here. Only a
//! fingerprint this account sealed itself may be passed as a match: anyone who
//! can edit a file can write any into its details.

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
    /// Other bytes than were sent, and HushOS never had them: they go up beside the original, never over it.
    Edited,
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
    /// What the phone's list says of the photo from now on, also after `Read`. For `Edited`, `Original`, `Ask` and `Send`
    /// only once it is in HushOS (or was deleted there), and without the fingerprint if the file changed on its way.
    pub list: Option<PhotoSent>,
}

/// Its bytes read. `matched`: a file of this account's has the same fingerprint, sealed by itself; not so
/// any more once `photo_answered` said `Send` of it. `shared_itself`: the file on the list has a share or a
/// link of its own, asked of the server just now; none where it didn't say. The people on it were given a
/// photo without its place.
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
/// let compared = photo_compare(Some(sent.clone()), read.clone(), true, Some(false));
/// assert_eq!(compared.step, PhotoStep::Ask);
/// // They are: the list takes them, and nothing is read at the next look.
/// let there = CopySaid { state: "there".into(), placed: true };
/// assert_eq!(photo_answered(1, vec![there]), PhotoAnswer::Kept { copy: 0 });
/// assert_eq!(photo_look(compared.list, mark, true, false), PhotoStep::Leave);
/// // They aren't: it is compared as if nothing had matched, and goes up as the edit it is, beside the original.
/// let gone = CopySaid { state: "gone".into(), placed: false };
/// assert_eq!(photo_answered(1, vec![gone]), PhotoAnswer::Send);
/// assert_eq!(photo_compare(Some(sent), read, false, Some(false)).step, PhotoStep::Edited);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_compare(
    listed: Option<PhotoSent>,
    read: PhotoRead,
    matched: bool,
    shared_itself: Option<bool>,
) -> PhotoCompared {
    let PhotoRead { before, after, exact, fingerprint, whole } = read;
    let answer = |step, list| PhotoCompared { step, list };
    // Perhaps half of the old bytes and half of the new ones. Without its mark it is read again, also when
    // the library comes back to the mark it had.
    if before != after {
        return answer(PhotoStep::Read, listed.map(|sent| PhotoSent { mark: None, ..sent }));
    }
    let now = PhotoSent {
        mark: before.clone(),
        fingerprint: Some(fingerprint.clone()),
        blanked: !whole,
        hidden: false,
        ours: true,
    };
    if let Some(sent) = &listed {
        let same = sent.fingerprint.as_ref() == Some(&fingerprint);
        // The photo is surely the one that was sent, and only the phone's hiding of places changed.
        let unedited =
            exact && !sent.hidden && sent.fingerprint.is_some() && before.is_some() && sent.mark == before;
        if !whole && !sent.blanked {
            // It was read with its place then and without it now, so the bytes say nothing: they differ though
            // nothing happened, and they are the same though it had no place then and has one now.
            return if unedited {
                answer(PhotoStep::Same, listed)
            } else {
                let list = PhotoSent { mark: before, hidden: true, ..sent.clone() };
                answer(PhotoStep::Hidden, Some(list))
            };
        }
        if same {
            // Read whole, so what went up is the original though places were hidden then: it had none.
            return answer(PhotoStep::Same, Some(PhotoSent { ours: sent.ours, ..now }));
        }
        // Or an edit would replace the unedited picture, which is deleted after 30 days. Not asked about,
        // though a match may be there: two equal photos show as one, a blanked one beside its original doesn't.
        if whole && sent.blanked && sent.ours && unedited {
            match shared_itself {
                Some(false) => return answer(PhotoStep::Original, Some(now)),
                None => return answer(PhotoStep::Read, listed),
                // Its people would see the place: the original gets a file of its own.
                Some(true) => {}
            }
        }
    }
    let step = match listed {
        // An edit too: another phone of the same library may have sent it, or it was undone and is the original again.
        _ if matched => PhotoStep::Ask,
        Some(_) => PhotoStep::Edited,
        None => PhotoStep::Send,
    };
    answer(step, Some(PhotoSent { ours: !matched, ..now }))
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
    /// None of them counts. `photo_compare` once more, with `matched` false, says how it goes up and what
    /// the list takes.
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoCheck {
    /// Nothing to do: it is there, or what became of it was the person's own doing.
    Fine,
    /// Its stored file is lost: sent again while the phone still has the photo.
    SendAgain,
    /// Shown as not backed up, and not sent again by itself: nothing opens it and nothing can be added
    /// there, or its file is lost and it isn't in the folder it was sent to any more.
    NotBackedUp,
    /// Gone from where others can change things, or no longer the photo that was sent: somebody deleted
    /// it, took it away or put other bytes over it. Shown, and not sent again by itself.
    LostThere,
}

/// What a photo on the list needs, asked about once a month: `state` is the server's word on it
/// (`copies/check`), the rest is what the phone's own tree says. Without an answer nothing is asked here
/// and nothing changes. A folder that is closed to this person has no answer per file: each photo in it is
/// `gone`, and `shared`, once the phone's own shares and families say too that it is closed.
///
/// `in_folder`: it is still in the folder it was sent to. `shared`: others can change what is there, or
/// could since it was last asked about: its folder is open to them, or the file itself is shared with
/// somebody to edit. `own_version`: this account made the version that is there now; after a key change
/// that is who first wrote it, not who sealed it again.
///
/// ```
/// use hushos_core::*;
///
/// // Somebody emptied the Trash of a folder others can open, or closed the folder to this person.
/// assert_eq!(photo_checked("gone".into(), false, true, false), PhotoCheck::LostThere);
/// // Where nobody else can change anything it was the person.
/// assert_eq!(photo_checked("gone".into(), false, false, false), PhotoCheck::Fine);
/// // Its stored file is lost.
/// assert_eq!(photo_checked("missing".into(), true, false, true), PhotoCheck::SendAgain);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_checked(state: String, in_folder: bool, shared: bool, own_version: bool) -> PhotoCheck {
    match state.as_str() {
        // Moved out by somebody: not put back.
        "missing" if in_folder => PhotoCheck::SendAgain,
        "missing" | "set-aside" => PhotoCheck::NotBackedUp,
        // Gone: the Trash was emptied since, it was moved out of a folder shared with this person, or that was closed to them.
        "trashed" | "gone" if shared => PhotoCheck::LostThere,
        // The version before is deleted after 30 days, so what was sent is as good as gone.
        "replaced" if !own_version => PhotoCheck::LostThere,
        // `there` also where it was moved: the server says so only to somebody who can still open it.
        _ => PhotoCheck::Fine,
    }
}
