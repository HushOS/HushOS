//! What a row keeps of a record signed in version 2 (`docs/identity-v3-design.md`, section 4, "What a row keeps"), twin
//! of the web's `record-signature.ts`: the Ed25519 half, and in front of it all of the statement that the row's own
//! columns don't say.
//!
//! ```text
//! 2 || form || writer's kind || held || u32be(version) || u32be(origin's version) || link's id || Ed25519 signature
//! ```
//!
//! A version is an account's key version or a link's generation. The origin is the record a key change kept: a rekeyed
//! statement names its writer's version, which an origin signed in version 1 doesn't say. 0 for every other form.
//! An account's id stays in the row's own column, which is emptied when the account is deleted. A link's is here, 16
//! bytes, for no column has one: only a link's signature has that part. A version 1 signature is the 64 bytes alone, and
//! the length tells them apart.

use crate::primitives::canonical::uuid;
use crate::primitives::error::{CoreResult, input};
use crate::primitives::signatures::SIGNATURE_BYTES;
use crate::primitives::sizes::{LINK_RECORD_SIGNATURE_2, RECORD_SIGNATURE_2};

const HEAD: usize = RECORD_SIGNATURE_2 - SIGNATURE_BYTES;

/// The form a version 2 signature is in: [`crate::RecordForm`] without what a rekeyed one names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignatureForm {
    Written = 1,
    Saved = 2,
    Resealed = 3,
    Rekeyed = 4,
}

/// Whose key version it is: an account's, or a link's generation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriterKind {
    Account = 1,
    Link = 2,
}

/// What a row keeps of a version 2 signature. `held` belongs to a rekeyed record alone, and is false for any other.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordSignature {
    pub form: SignatureForm,
    pub writer: WriterKind,
    pub version: u32,
    /// Of the link that signed; `None` for an account, whose id the row's column has.
    pub link_id: Option<String>,
    /// Of the kept record's writer, in a rekeyed one alone.
    pub origin_version: Option<u32>,
    pub held: bool,
    pub signature: Vec<u8>,
}

/// A row's signature as it is served.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServedSignature {
    V1 {
        signature: Vec<u8>,
    },
    V2 {
        signed: RecordSignature,
    },
    /// A version, a form or a kind of writer that came after this app. Nobody is blamed: HushOS has to be updated to
    /// say who wrote the record.
    Newer,
}

/* Only a rekeyed record names another's version, and only it says whether that one's signature was good. */
fn stands(form: SignatureForm, version: u32, origin: u32, held: bool) -> bool {
    let rekeyed = form == SignatureForm::Rekeyed;
    version > 0 && (origin > 0) == rekeyed && (rekeyed || !held)
}

fn refused() -> crate::CoreError {
    input("Invalid signature.")
}

/// ```
/// use hushos_core::*;
/// let signed = RecordSignature {
///     form: SignatureForm::Written, writer: WriterKind::Account, version: 3, link_id: None, origin_version: None,
///     held: false, signature: vec![7; 64],
/// };
/// let row = record_signature_pack(signed.clone())?;
/// assert_eq!(record_signature_read(row)?, ServedSignature::V2 { signed });
/// # Ok::<(), CoreError>(())
/// ```
pub fn record_signature_pack(signed: RecordSignature) -> CoreResult<Vec<u8>> {
    let RecordSignature { form, writer, version, link_id, origin_version, held, signature } = signed;
    if signature.len() != SIGNATURE_BYTES
        || link_id.is_some() != (writer == WriterKind::Link)
        || !stands(form, version, origin_version.unwrap_or(0), held)
        || origin_version == Some(0)
    {
        return Err(refused());
    }
    let mut row = Vec::with_capacity(LINK_RECORD_SIGNATURE_2);
    row.extend([2, form as u8, writer as u8, held.into()]);
    row.extend(version.to_be_bytes());
    row.extend(origin_version.unwrap_or(0).to_be_bytes());
    if let Some(link_id) = link_id {
        let digits = uuid(&link_id, "link id")?.replace('-', "");
        let byte = |at: usize| u8::from_str_radix(&digits[at..at + 2], 16).map_err(|_| refused());
        for at in (0..digits.len()).step_by(2) {
            row.push(byte(at)?);
        }
    }
    row.extend(signature);
    Ok(row)
}

pub fn record_signature_read(served: Vec<u8>) -> CoreResult<ServedSignature> {
    if served.len() == SIGNATURE_BYTES {
        return Ok(ServedSignature::V1 { signature: served });
    }
    // Whatever comes later has a head as well, and no signature is shorter than Ed25519's.
    if served.len() < RECORD_SIGNATURE_2 || served[0] < 2 || served[1] < 1 || served[2] < 1 {
        return Err(refused());
    }
    if served[0] > 2 {
        return Ok(ServedSignature::Newer);
    }
    let form = match served[1] {
        1 => SignatureForm::Written,
        2 => SignatureForm::Saved,
        3 => SignatureForm::Resealed,
        4 => SignatureForm::Rekeyed,
        _ => return Ok(ServedSignature::Newer),
    };
    let (writer, length) = match served[2] {
        1 => (WriterKind::Account, RECORD_SIGNATURE_2),
        2 => (WriterKind::Link, LINK_RECORD_SIGNATURE_2),
        _ => return Ok(ServedSignature::Newer),
    };
    let at = |from: usize| {
        u32::from_be_bytes([served[from], served[from + 1], served[from + 2], served[from + 3]])
    };
    let (version, origin, held) = (at(4), at(8), served[3] == 1);
    if served.len() != length || served[3] > 1 || !stands(form, version, origin, held) {
        return Err(refused());
    }
    let link_id = (writer == WriterKind::Link).then(|| {
        let hex: Vec<String> = served[HEAD..HEAD + 16].iter().map(|byte| format!("{byte:02x}")).collect();
        [&hex[..4], &hex[4..6], &hex[6..8], &hex[8..10], &hex[10..]].map(|part| part.concat()).join("-")
    });
    let signature = served[length - SIGNATURE_BYTES..].to_vec();
    Ok(ServedSignature::V2 {
        signed: RecordSignature {
            form,
            writer,
            version,
            link_id,
            origin_version: (origin > 0).then_some(origin),
            held,
            signature,
        },
    })
}
