//! The records of one request signed in version 2 (`docs/identity-v3-design.md`, section 4): an Ed25519 signature for
//! each, and one ML-DSA-87 signature over all of them, as the request's `halves` carry it.

use crate::drive::record_signature::{record_signature_pack, RecordSignature, SignatureForm, WriterKind};
use crate::drive::signed_records::{record_sign, record_statement, RecordForm, SignedRecord};
use crate::drive::upload_sealing::UploadRecord;
use crate::primitives::bytes::encode;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signature_batch::{batch_sign, BatchPlace, RecordWriter};
use crate::primitives::signatures::MetadataStatement;
use sha2::{Digest as _, Sha256};
use std::sync::Arc;
use zeroize::Zeroizing;

/// A record this device writes, in the form it is written in.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum RecordToSign {
    /// An item's name record, as it is stored at the statement's version.
    Name { statement: MetadataStatement, envelope: Vec<u8>, form: RecordForm },
    /// A file's version in content suite 4. Only [`crate::UploadSealer::record_to_publish`] makes one.
    Upload { record: Arc<UploadRecord>, form: RecordForm },
}

impl RecordToSign {
    fn parts(self) -> (SignedRecord, RecordForm) {
        match self {
            RecordToSign::Name { statement, envelope, form } => {
                (SignedRecord::Metadata { statement, envelope }, form)
            }
            RecordToSign::Upload { record, form } => (record.record.clone(), form),
        }
    }
}

/// One of `halves.batches`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct HalvesBatch {
    pub count: u32,
    /// Base64url.
    pub signature: String,
}

/// One of `halves.records`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct HalvesRecord {
    /// The SHA-256 of the record's Ed25519 signature alone, Base64url.
    pub id: String,
    /// Which of `halves.batches` it is in.
    pub batch: u32,
    pub index: u32,
    /// Base64url, and empty for a record alone in its batch.
    pub path: String,
}

/// What a request with signed records carries.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SignedRecords {
    /// `metadataSignature` or `versionSignature` of each record, in the order they were given: as a row keeps it
    /// (`record_signature_pack`), for its head is what tells it from one in version 1. Base64url.
    pub signatures: Vec<String>,
    /// `halves`, whole: a request has one, over every record in it.
    pub batches: Vec<HalvesBatch>,
    pub records: Vec<HalvesRecord>,
}

/// Signs all the records of one request together, at most 256. `signing_seed` and `ml_dsa_seed` are the 32-byte seeds of
/// `writer`'s keys, at the key version it names.
///
/// ```
/// use hushos_core::*;
/// let name = |envelope: Vec<u8>| RecordToSign::Name {
///     statement: MetadataStatement {
///         workspace_id: "11111111-1111-4111-8111-111111111111".into(),
///         node_id: "22222222-2222-4222-8222-222222222222".into(),
///         kind: NodeKind::File, metadata_version: 1,
///     },
///     envelope, form: RecordForm::Written,
/// };
/// let writer = RecordWriter::Account { user_id: "33333333-3333-4333-8333-333333333333".into(), key_version: 1 };
/// let signed = sign_records(random_bytes(32)?, random_bytes(32)?, writer, vec![name(vec![1]), name(vec![2])])?;
/// assert_eq!((signed.signatures.len(), signed.batches.len(), signed.batches[0].count), (2, 1, 2));
/// assert_eq!((signed.records[1].batch, signed.records[1].index), (0, 1));
/// # Ok::<(), CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn sign_records(
    signing_seed: Vec<u8>,
    ml_dsa_seed: Vec<u8>,
    writer: RecordWriter,
    records: Vec<RecordToSign>,
) -> CoreResult<SignedRecords> {
    let (signing_seed, ml_dsa_seed) = (Zeroizing::new(signing_seed), Zeroizing::new(ml_dsa_seed));
    let (mut statements, mut signatures, mut ids) = (Vec::new(), Vec::new(), Vec::new());
    for (record, form) in records.into_iter().map(RecordToSign::parts) {
        statements.push(record_statement(record.clone(), form.clone(), writer.clone())?);
        let signature = record_sign(signing_seed.to_vec(), record, form.clone(), writer.clone())?;
        ids.push(encode(&Sha256::digest(&signature)));
        signatures.push(encode(&as_stored(signature, &form, &writer)?));
    }
    let batch = batch_sign(writer, ml_dsa_seed.to_vec(), statements)?;
    let at = |(id, BatchPlace { index, path, .. })| HalvesRecord { id, batch: 0, index, path: encode(&path) };
    let count = signatures.len() as u32;
    Ok(SignedRecords {
        batches: vec![HalvesBatch { count, signature: encode(&batch.signature) }],
        records: ids.into_iter().zip(batch.places).map(at).collect(),
        signatures,
    })
}

/* With all of its statement in front that the row's own columns don't say. */
fn as_stored(signature: Vec<u8>, form: &RecordForm, writer: &RecordWriter) -> CoreResult<Vec<u8>> {
    let of = |writer: &RecordWriter| {
        let (kind, version, link_id) = match writer {
            RecordWriter::Account { key_version, .. } => (WriterKind::Account, *key_version, None),
            RecordWriter::Link { link_id, generation } => {
                (WriterKind::Link, *generation, Some(link_id.clone()))
            }
        };
        let version = u32::try_from(version).map_err(|_| input("Invalid key version."))?;
        Ok((kind, version, link_id))
    };
    let (form, origin_version, held) = match form {
        RecordForm::Written => (SignatureForm::Written, None, false),
        RecordForm::Saved => (SignatureForm::Saved, None, false),
        RecordForm::Resealed => (SignatureForm::Resealed, None, false),
        RecordForm::Rekeyed { origin } => (SignatureForm::Rekeyed, Some(of(&origin.writer)?.1), origin.held),
    };
    let (writer, version, link_id) = of(writer)?;
    record_signature_pack(RecordSignature { form, writer, version, link_id, origin_version, held, signature })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::record_signature::{record_signature_read, ServedSignature};
    use crate::drive::upload_sealing::tests::hashed_upload;
    use crate::primitives::bytes::decode;
    use crate::primitives::pq_v3::ml_dsa_87_public_key;
    use crate::*;

    /* Two uploads begun in one request: four records, each of which has to hold by itself, and in no other's place. */
    #[test]
    fn each_record_of_a_request_holds_as_its_own_and_as_no_other() {
        let (seed, ml_dsa_seed) = (vec![1; 32], vec![2; 32]);
        let writer =
            RecordWriter::Account { user_id: "00000001-abcd-4abc-8abc-abcdefabcdef".into(), key_version: 3 };
        let drive = "11111111-1111-4111-8111-111111111111";
        let file = |node: &str| {
            let upload = hashed_upload(2);
            let at = VersionContext {
                workspace_id: drive.into(),
                node_id: node.into(),
                version_id: "33333333-3333-4333-8333-333333333333".into(),
                object_id: "44444444-4444-4444-8444-444444444444".into(),
            };
            let record = upload.record_to_publish(&upload.version(at, vec![4; 32]).unwrap()).unwrap();
            let statement = MetadataStatement {
                workspace_id: drive.into(),
                node_id: node.into(),
                kind: NodeKind::File,
                metadata_version: 1,
            };
            let name = RecordToSign::Name { statement, envelope: vec![7; 40], form: RecordForm::Written };
            [name, RecordToSign::Upload { record, form: RecordForm::Saved }]
        };
        let files = ["22222222-2222-4222-8222-222222222222", "55555555-5555-4555-8555-555555555555"];
        let records: Vec<_> = files.into_iter().flat_map(file).collect();
        let signed =
            sign_records(seed.clone(), ml_dsa_seed.clone(), writer.clone(), records.clone()).unwrap();

        let current = WriterKeys {
            writer: writer.clone(),
            signing_public_key: signing_public_key(seed).unwrap(),
            ml_dsa_public_key: ml_dsa_87_public_key(&ml_dsa_seed).unwrap(),
        };
        let trusted = TrustedWriter { current, retired: vec![], seen: false, only_version2: vec![] };
        let bytes = |text: &str| decode("signed", text, None).unwrap();
        // As the server and every reader take it: one without its head is a record in version 1, which these keys don't sign.
        let own = |of: usize| match record_signature_read(bytes(&signed.signatures[of])).unwrap() {
            ServedSignature::V2 { signed: RecordSignature { form, writer, version, signature, .. } } => {
                let form_then = [SignatureForm::Written, SignatureForm::Saved][of % 2];
                assert_eq!((form, writer, version), (form_then, WriterKind::Account, 3));
                signature
            }
            other => panic!("{other:?}"),
        };
        // The record `of`, with the signature of one and the other half of one.
        let verdict = |of: usize, signature: usize, half: usize| {
            let (record, form) = records[of].clone().parts();
            let HalvesRecord { batch, index, path, .. } = &signed.records[half];
            let HalvesBatch { count, signature: over } = &signed.batches[*batch as usize];
            let place = BatchPlace { count: *count, index: *index, path: bytes(path) };
            let proof = BatchProof { signature: bytes(over), place };
            let (own, trusted) = (Some(own(signature)), Some(trusted.clone()));
            whole_integrity(record, form, writer.clone(), own, Some(proof), trusted)
        };
        for of in 0..records.len() {
            let good = [Integrity::Verified, Integrity::SavedFromLink][of % 2];
            for with in 0..records.len() {
                let right = if of == with { good } else { Integrity::BadSignature };
                assert_eq!(verdict(of, with, of), SignedVerdict::Of(right), "{of} signed as {with}");
                assert_eq!(verdict(of, of, with), SignedVerdict::Of(right), "{of} in the place of {with}");
            }
            assert_eq!(signed.records[of].id, encode(&Sha256::digest(own(of))));
        }
    }
}
