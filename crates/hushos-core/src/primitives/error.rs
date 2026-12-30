/// Why an operation refused. The message is written for the person using the
/// app, as the web's `CryptoError` messages are.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Error), uniffi(flat_error))]
pub enum CoreError {
    /// A malformed argument: a wrong length, a bad encoding, an unsupported version.
    #[error("{0}")]
    Input(String),
    /// The OPAQUE protocol refused a message.
    #[error("{0}")]
    Opaque(String),
    /// An envelope did not open: the wrong key, the wrong context, or damaged bytes.
    #[error("{0}")]
    Sealed(String),
    /// A stored file's bytes aren't those its writer signed (content suite 4): found out before any of them were opened.
    /// It says nothing of what the file is worth, only of the bytes that came: fetched again, they may be the right ones.
    #[error("{0}")]
    Changed(String),
    /// The file is stored in a way only a later version of the app knows, or this caller doesn't ask for its check.
    /// **Nothing was found out about the file**: never written down as a file that is damaged, missing or not whole.
    #[error("{0}")]
    UnknownSuite(String),
    /// This account's identity has to be upgraded before it can sign this: the app upgrades it and asks again, once.
    #[error("{0}")]
    UpgradeFirst(String),
}

pub type CoreResult<T> = Result<T, CoreError>;

pub(crate) fn changed() -> CoreError {
    CoreError::Changed("This file is damaged or was changed.".into())
}

pub(crate) fn unknown_suite() -> CoreError {
    CoreError::UnknownSuite("Update HushOS to open this file.".into())
}

pub(crate) fn upgrade_first() -> CoreError {
    CoreError::UpgradeFirst("Your keys need upgrading first. Unlock again and retry.".into())
}

pub(crate) fn input(message: impl Into<String>) -> CoreError {
    CoreError::Input(message.into())
}
