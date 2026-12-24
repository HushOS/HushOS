//! What became of a photo's upload in a batch (docs/photos-design.md 3.3, 3.8 and 3.9): one reading of the server's
//! answers for both phones, since a wrong one either sends a long video again and again or leaves a photo out.

/// Why a photo isn't in HushOS yet, and what has to happen first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum BackupStop {
    /// Others can open the folder than the upload named: the backup record is read again, and the person asked if need be.
    Audience,
    /// The folder is in the Trash.
    Trash,
    /// The folder is gone, or nothing may be added to it any more.
    FolderGone,
    /// A family manager paused this person.
    Paused,
    /// Something in the folder was set aside, and until that is put right nothing can be added.
    SetAside,
    /// The folder's keys are changing, or this phone's copy of it is behind.
    Keys,
    /// The upload is whole, under a key its folder has no more: it needs a new one, and no byte again.
    NewKeys,
    /// No room.
    Full,
    /// The file is larger than this server takes.
    TooLarge,
    /// This app is too old to add anything.
    App,
    /// The server doesn't know these requests yet.
    Server,
    /// Nothing is left of the upload: the photo goes from its beginning.
    Again,
    /// No answer that says more. The same is asked again later.
    Later,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct BackupRefused {
    pub why: BackupStop,
    /// The upload waits at the server with every byte, so it is finished later and never let go of.
    pub kept: bool,
}

/// What the server said of one file as it was to begin. Nothing is there yet, whatever the reason.
///
/// ```
/// use hushos_core::{backup_not_begun, BackupStop};
///
/// assert_eq!(backup_not_begun("audience-changed"), BackupStop::Audience);
/// assert_eq!(backup_not_begun("parent-trashed"), BackupStop::Trash);
/// assert_eq!(backup_not_begun("forbidden"), BackupStop::FolderGone);
/// assert_eq!(backup_not_begun("stale"), BackupStop::Keys);
/// assert_eq!(backup_not_begun("over-quota"), BackupStop::Full);
/// // One a later server says is no reason to give up on the photo.
/// assert_eq!(backup_not_begun("something-new"), BackupStop::Later);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn backup_not_begun(code: &str) -> BackupStop {
    match code {
        "audience-changed" => BackupStop::Audience,
        "trashed" | "parent-trashed" => BackupStop::Trash,
        "not-found" | "forbidden" | "policy" | "too-deep" => BackupStop::FolderGone,
        "held" => BackupStop::Paused,
        "frozen" => BackupStop::SetAside,
        "rotating" | "stale" | "key-changed" => BackupStop::Keys,
        "over-quota" => BackupStop::Full,
        "too-large" => BackupStop::TooLarge,
        "unsupported" => BackupStop::App,
        "expired" | "conflict" => BackupStop::Again,
        _ => BackupStop::Later,
    }
}

/// What the server said of one whose bytes are all there, as it was to be published. `conflicted`: the server said that it
/// holds the upload for new keys.
///
/// A folder that is gone and an upload that is answer alike (`not-found`), and neither leaves anything: the photo is begun
/// again, and that says which it was.
///
/// ```
/// use hushos_core::{backup_not_landed, BackupRefused, BackupStop};
///
/// let kept = |why| BackupRefused { why, kept: true };
/// assert_eq!(backup_not_landed("audience-changed", false), kept(BackupStop::Audience));
/// assert_eq!(backup_not_landed("parent-trashed", false), kept(BackupStop::Trash));
/// assert_eq!(backup_not_landed("held", false), kept(BackupStop::Paused));
/// assert_eq!(backup_not_landed("conflict", true), kept(BackupStop::NewKeys));
/// // Without that word a conflict is an upload somebody cancelled.
/// assert_eq!(backup_not_landed("conflict", false), BackupRefused { why: BackupStop::Again, kept: false });
/// assert_eq!(backup_not_landed("not-found", false), BackupRefused { why: BackupStop::Again, kept: false });
/// assert_eq!(backup_not_landed("frozen", false), BackupRefused { why: BackupStop::SetAside, kept: false });
/// // It didn't come whole, so the same request would never do.
/// assert_eq!(backup_not_landed("invalid", false), BackupRefused { why: BackupStop::Again, kept: false });
/// // The server failed, or says something this app doesn't know: no byte is given up for that.
/// assert_eq!(backup_not_landed("unavailable", false), kept(BackupStop::Later));
/// assert_eq!(backup_not_landed("something-new", false), kept(BackupStop::Later));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn backup_not_landed(code: &str, conflicted: bool) -> BackupRefused {
    let (why, kept) = match code {
        "conflict" if conflicted => (BackupStop::NewKeys, true),
        "audience-changed" => (BackupStop::Audience, true),
        "trashed" | "parent-trashed" => (BackupStop::Trash, true),
        "held" => (BackupStop::Paused, true),
        "unsupported" => (BackupStop::App, true),
        "frozen" => (BackupStop::SetAside, false),
        "forbidden" => (BackupStop::FolderGone, false),
        "conflict" | "not-found" | "expired" | "invalid" | "stale" => (BackupStop::Again, false),
        _ => (BackupStop::Later, true),
    };
    BackupRefused { why, kept }
}

/// What the server said of one that was given new keys, as it was to be published. Read as [`backup_not_landed`] does, but for
/// what only this request meets: the folder's keys changed once more, or the change isn't through, and nothing of the upload
/// is lost for that. `finishing`: the server is still at the completion asked for before, and nobody cancelled anything.
///
/// ```
/// use hushos_core::{backup_not_rekeyed, BackupRefused, BackupStop};
///
/// let kept = |why| BackupRefused { why, kept: true };
/// assert_eq!(backup_not_rekeyed("stale", false, false), kept(BackupStop::Keys));
/// assert_eq!(backup_not_rekeyed("rotating", false, false), kept(BackupStop::Keys));
/// assert_eq!(backup_not_rekeyed("audience-changed", false, false), kept(BackupStop::Audience));
/// assert_eq!(backup_not_rekeyed("conflict", false, true), kept(BackupStop::Later));
/// assert_eq!(backup_not_rekeyed("conflict", true, false), kept(BackupStop::NewKeys));
/// // Without either word somebody cancelled it.
/// assert_eq!(backup_not_rekeyed("conflict", false, false), BackupRefused { why: BackupStop::Again, kept: false });
/// // Moved too deep since it was begun: nothing may be added there.
/// assert_eq!(backup_not_rekeyed("policy", false, false), BackupRefused { why: BackupStop::FolderGone, kept: false });
/// assert_eq!(backup_not_rekeyed("not-found", false, false), BackupRefused { why: BackupStop::Again, kept: false });
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn backup_not_rekeyed(code: &str, conflicted: bool, finishing: bool) -> BackupRefused {
    match code {
        "conflict" if finishing => BackupRefused { why: BackupStop::Later, kept: true },
        "stale" | "rotating" | "key-changed" => BackupRefused { why: BackupStop::Keys, kept: true },
        "policy" | "too-deep" => BackupRefused { why: BackupStop::FolderGone, kept: false },
        _ => backup_not_landed(code, conflicted),
    }
}

/// `MAX_UPLOAD_BATCH` and `MAX_BATCH_PARTS` in packages/drive/src/protocol.ts.
const FILES_AT_ONCE: usize = 50;
const PARTS_AT_ONCE: u64 = 10_000;

/// Whether a file of so many parts can go up at all: more than the store takes of one, and the request it was named in
/// would be refused with every other photo in it.
///
/// ```
/// use hushos_core::backup_takes;
///
/// assert!(backup_takes(10_000));
/// assert!(!backup_takes(10_001));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn backup_takes(parts: u64) -> bool {
    parts <= PARTS_AT_ONCE
}

/// How many of these go in one request, by the parts of each, from the first on. The first always does.
///
/// ```
/// use hushos_core::backup_batch;
///
/// assert_eq!(backup_batch(vec![]), 0);
/// assert_eq!(backup_batch(vec![1; 200]), 50);
/// assert_eq!(backup_batch(vec![9_000, 1_000, 1]), 2);
/// assert_eq!(backup_batch(vec![10_000, 1]), 1);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn backup_batch(parts: Vec<u64>) -> u32 {
    let mut all = 0u64;
    let fit = parts.iter().take(FILES_AT_ONCE).take_while(|&&one| {
        all = all.saturating_add(one);
        all <= PARTS_AT_ONCE
    });
    let fit = fit.count();
    if parts.is_empty() {
        0
    } else {
        fit.max(1) as u32
    }
}
