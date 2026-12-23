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
    /// never be seen; none where it gives none.
    pub mark: Option<String>,
    /// Of the bytes that went up; none if the file changed on its way, so nobody knows them. It is
    /// read at the next look then, and goes up once more.
    pub fingerprint: Option<String>,
    /// The phone hid the photo's place, so what went up isn't the original.
    pub blanked: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoStep {
    /// Sent, and unchanged since: nothing to do.
    Leave,
    /// Its bytes have to be read before anything can be said (`photo_compare`).
    Read,
    /// The photo that was sent. If its mark moved (a new favourite), the list takes the new one and
    /// changes nothing else.
    Same,
    /// Other bytes than were sent, and HushOS never had them: they go up beside the original, never over it.
    Edited,
    /// The original of a photo sent without its place: a new version of what was sent.
    Original,
    /// It changed while the phone hides the places of photos, and what was sent has its place: whether
    /// that is an edit can't be told. Not sent, and shown as not backed up until places are shown again.
    Hidden,
    /// HushOS had these bytes once: the server has to say whether the copy is still there (`photo_answered`).
    Ask,
    Send,
}

/// Before anything is read. `listed`: none for a photo this phone never sent.
/// `mark`: the library's now. `whole`: the phone shows photos with their place.
/// `compare_all`: the marks can't be trusted (the library was made anew, its
/// history has expired, or the month's reading of a folder without marks).
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_look(
    listed: Option<PhotoSent>,
    mark: Option<String>,
    whole: bool,
    compare_all: bool,
) -> PhotoStep {
    match listed {
        Some(sent)
            if !compare_all
                && mark.is_some()
                && sent.mark == mark
                && sent.fingerprint.is_some()
                && !(sent.blanked && whole) =>
        {
            PhotoStep::Leave
        }
        _ => PhotoStep::Read,
    }
}

/// Its bytes read: `fingerprint` is theirs, `mark` the library's from before that; none where the
/// marks can't be trusted. `matched`: a file of this account's has the same one, sealed by itself.
///
/// An edit of a photo that is on the list, which another phone may have sent already:
///
/// ```
/// use hushos_core::*;
///
/// let sent = || {
///     Some(PhotoSent { mark: Some("7".into()), fingerprint: Some("the original's".into()), blanked: false })
/// };
/// let mark = || Some("8".to_owned());
/// assert_eq!(photo_look(sent(), mark(), true, false), PhotoStep::Read);
/// // HushOS has these bytes, so the server is asked whether they are still there.
/// assert_eq!(photo_compare(sent(), mark(), "the edit's".into(), true, true), PhotoStep::Ask);
/// let there = CopySaid { state: "there".into(), placed: true };
/// assert_eq!(photo_answered(1, vec![there]), PhotoAnswer::Kept { copy: 0 });
/// // They aren't: it goes up as the edit it is, beside the original.
/// let gone = CopySaid { state: "gone".into(), placed: false };
/// assert_eq!(photo_answered(1, vec![gone]), PhotoAnswer::Send);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_compare(
    listed: Option<PhotoSent>,
    mark: Option<String>,
    fingerprint: String,
    whole: bool,
    matched: bool,
) -> PhotoStep {
    let other = if matched { PhotoStep::Ask } else { PhotoStep::Edited };
    let Some(sent) = listed else { return if matched { PhotoStep::Ask } else { PhotoStep::Send } };
    let Some(was) = sent.fingerprint else { return other };
    let unmoved = mark.is_some() && sent.mark == mark;
    match (sent.blanked, whole) {
        _ if was == fingerprint => PhotoStep::Same,
        // Only the permission changed, or the original would be replaced by an edit of it, and deleted
        // after 30 days. Not asked about, though a match may be there: two equal photos show as one, a
        // blanked one beside its original doesn't.
        (true, true) if unmoved => PhotoStep::Original,
        // Sent whole and read blanked now, so it differs whatever happened to it. The one that is there is the better one.
        (false, false) if unmoved => PhotoStep::Same,
        (false, false) => PhotoStep::Hidden,
        _ => other,
    }
}

/// The server's word on one copy (`copies/check`), as it spells it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct CopySaid {
    pub state: String,
    /// It is where a copy counts: in the folder that was named, or where nobody else can open it.
    pub placed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoAnswer {
    /// This copy, by its place in the list, is the photo's: it goes on the phone's list and isn't sent.
    Kept { copy: u32 },
    /// Deleted in HushOS: not sent again.
    Deleted { copy: u32 },
    /// A photo on the phone's list goes up as the edit it is, beside the original.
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
    /// No longer in a folder others can open, or no longer the photo that was sent: somebody deleted
    /// it, moved it out or put other bytes over it. Shown, and not sent again by itself.
    LostThere,
}

/// What a photo on the list needs, asked about once a month. `shared`: others can open its folder, or
/// could since it was last asked about. `own_version`: this account made the version that is there now;
/// after a key change that is who first wrote it, not who sealed it again.
///
/// ```
/// use hushos_core::*;
///
/// // Somebody emptied the Trash of a folder others can open, or closed the folder to this person.
/// let gone = CopySaid { state: "gone".into(), placed: false };
/// assert_eq!(photo_checked(gone.clone(), true, false), PhotoCheck::LostThere);
/// // In a folder nobody else can open it was the person.
/// assert_eq!(photo_checked(gone, false, false), PhotoCheck::Fine);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_checked(said: CopySaid, shared: bool, own_version: bool) -> PhotoCheck {
    match said.state.as_str() {
        "missing" if said.placed => PhotoCheck::SendAgain,
        "missing" | "set-aside" => PhotoCheck::NotBackedUp,
        // Gone: the Trash was emptied since, it was moved out of a folder shared with this person, or that was closed to them.
        "trashed" | "gone" if shared => PhotoCheck::LostThere,
        // The version before is deleted after 30 days, so what was sent is as good as gone.
        "replaced" if shared && !own_version => PhotoCheck::LostThere,
        _ => PhotoCheck::Fine,
    }
}
