//! When photo backup may use the network, and how much it reads from HushOS at
//! a time (docs/photos-design.md 3.5 and 3.8). One rule for what goes up and for
//! what is read to compare it, on both phones.

/// The phone as it is right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct BackupNow {
    pub online: bool,
    /// Mobile data, a hotspot, or a network the person told the phone to spare.
    pub costly: bool,
    /// The battery is low, or the phone saves it.
    pub low: bool,
    /// The person pressed Back up now. That says nothing of mobile data, which costs money.
    pub asked: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum BackupHold {
    Offline,
    /// Waiting for Wi-Fi.
    Costly,
    Battery,
}

/// Why nothing is sent to HushOS, nor read from there to compare photos, for now. None: it may be.
/// Asked again before each piece, for a phone leaves its Wi-Fi in the middle of a file.
///
/// ```
/// use hushos_core::{backup_held, BackupHold, BackupNow};
///
/// let wifi = BackupNow { online: true, costly: false, low: false, asked: false };
/// assert_eq!(backup_held(wifi, false), None);
/// let mobile = BackupNow { costly: true, ..wifi };
/// assert_eq!(backup_held(mobile, false), Some(BackupHold::Costly));
/// assert_eq!(backup_held(mobile, true), None);
/// let low = BackupNow { low: true, ..wifi };
/// assert_eq!(backup_held(low, true), Some(BackupHold::Battery));
/// // Back up now goes on with a low battery, and never over mobile data that wasn't allowed.
/// assert_eq!(backup_held(BackupNow { asked: true, ..low }, false), None);
/// assert_eq!(backup_held(BackupNow { asked: true, ..mobile }, false), Some(BackupHold::Costly));
/// // No network at all is a wait for Wi-Fi only where mobile data wouldn't do.
/// let none = BackupNow { online: false, ..wifi };
/// assert_eq!(backup_held(none, true), Some(BackupHold::Offline));
/// assert_eq!(backup_held(none, false), Some(BackupHold::Costly));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn backup_held(now: BackupNow, mobile_data: bool) -> Option<BackupHold> {
    if !mobile_data && (now.costly || !now.online) {
        Some(BackupHold::Costly)
    } else if !now.online {
        Some(BackupHold::Offline)
    } else if now.low && !now.asked {
        Some(BackupHold::Battery)
    } else {
        None
    }
}

const READ_AT_ONCE: u64 = 64 << 20;

/// Whether one more file of `size` bytes is read from HushOS in the same look, to compare it, after `already` bytes. A look
/// that reads thousands would hold up the photos taken meanwhile. The first is always read, or a long video never would be.
///
/// ```
/// use hushos_core::photo_read_fits;
///
/// let mib = 1 << 20;
/// assert!(photo_read_fits(0, 4_000 * mib));
/// assert!(photo_read_fits(60 * mib, 4 * mib));
/// assert!(!photo_read_fits(60 * mib, 5 * mib));
/// assert!(!photo_read_fits(1, u64::MAX));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_read_fits(already: u64, size: u64) -> bool {
    already == 0 || already.saturating_add(size) <= READ_AT_ONCE
}
