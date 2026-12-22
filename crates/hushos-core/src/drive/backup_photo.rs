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
    /// The library's change mark when its bytes were read; none where it gives none.
    pub mark: Option<String>,
    /// Of the bytes that went up; none if the file changed on its way.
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
    /// The bytes that were sent: only its mark moved (a new favourite). The list takes the new mark.
    Same,
    /// Other bytes than were sent, and HushOS never had them: they go up beside the original, never over it.
    Edited,
    /// The original of a photo sent without its place: a new version of what was sent.
    Original,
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
        Some(sent) if !compare_all && mark.is_some() && sent.mark == mark && !(sent.blanked && whole) => {
            PhotoStep::Leave
        }
        _ => PhotoStep::Read,
    }
}

/// Its bytes read: `fingerprint` is theirs. `matched`: a file of this account's
/// has the same one, sealed by itself.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_compare(
    listed: Option<PhotoSent>,
    fingerprint: String,
    whole: bool,
    matched: bool,
) -> PhotoStep {
    match listed {
        Some(sent) if sent.fingerprint.as_ref() == Some(&fingerprint) => PhotoStep::Same,
        // Not asked about, though a match may be there: two equal photos show as one, a blanked one beside its original doesn't.
        Some(sent) if sent.blanked && whole => PhotoStep::Original,
        // An edit too: another phone of the same library may have sent it, or it was undone and is the original again.
        _ if matched => PhotoStep::Ask,
        Some(_) => PhotoStep::Edited,
        None => PhotoStep::Send,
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
    Kept {
        copy: u32,
    },
    /// Deleted in HushOS: not sent again.
    Deleted {
        copy: u32,
    },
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
    // One that is there counts before one that was deleted: she may have thrown away only the second.
    match (at("there"), at("trashed")) {
        (Some(copy), _) => PhotoAnswer::Kept { copy },
        (None, Some(copy)) => PhotoAnswer::Deleted { copy },
        // A state only a later server has is one too: at worst the photo is there twice.
        (None, None) => PhotoAnswer::Send,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PhotoCheck {
    /// Nothing to do: it is there, or what became of it was the person's own doing.
    Fine,
    /// Its stored file is lost: sent again while the phone still has the photo.
    SendAgain,
    /// Nothing opens it, and nothing can be added there. Shown as not backed up.
    SetAside,
    /// Deleted from a folder others can open. Shown, and not sent again by itself.
    DeletedThere,
}

/// What a photo on the list needs, asked about once a month. `shared`: its folder can be opened by others.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_checked(said: CopySaid, shared: bool) -> PhotoCheck {
    match said.state.as_str() {
        "missing" => PhotoCheck::SendAgain,
        "set-aside" => PhotoCheck::SetAside,
        "trashed" if shared => PhotoCheck::DeletedThere,
        _ => PhotoCheck::Fine,
    }
}
