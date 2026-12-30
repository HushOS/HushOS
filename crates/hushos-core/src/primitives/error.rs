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
    /// The file is stored in a way only a later version of the app knows, or this caller doesn't ask for its check.
    /// **Nothing was found out about the file**: never written down as a file that is damaged, missing or not whole.
    #[error("{0}")]
    UnknownSuite(String),
}

pub type CoreResult<T> = Result<T, CoreError>;

pub(crate) fn unknown_suite() -> CoreError {
    CoreError::UnknownSuite("Update HushOS to open this file.".into())
}

pub(crate) fn input(message: impl Into<String>) -> CoreError {
    CoreError::Input(message.into())
}
