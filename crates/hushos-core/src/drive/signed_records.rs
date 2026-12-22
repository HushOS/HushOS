//! Version 2 of what a writer signs over a file's or a folder's record (`docs/identity-v3-design.md`, section 4,
//! "What is signed"), twin of the web's `signed-records.ts`, one form for all of them:
//!
//! ```text
//! [domain, 2, form, writer, workspaceId, nodeId, ...the record's own fields, ...the origin's]
//!
//! metadata  "hushos/drive/sig/metadata"  kind, metadataVersion, sha256(metadataEnvelope)
//! version   "hushos/drive/sig/version"   versionId, objectId, contentSuite, sha256(contentKeyEnvelope), bytes
//! origin    only with "rekeyed": writer, sha256(envelope), sha256(signature), keyEpoch, sha256(wrappedKey), held
//! ```
//!
//! Version 2 says hybrid: Ed25519 over the statement, and ML-DSA-87 over the batch it is in (`signature_batch.rs`).
//! Neither half alone is a signature. Version 1 (`signatures.rs`) is Ed25519 alone.

use crate::drive::content_v4::{signed_version_context, SIGNED_CONTENT_SUITE};
use crate::drive::drive::{
    metadata_context, version_context, version_envelope_len, MetadataContext, OriginKeyContext, OriginRecord,
    VersionContext, METADATA_ENVELOPE_MAX_BYTES,
};
use crate::primitives::bytes::{decode, expect_len};
use crate::primitives::envelope::context;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signature_batch::{batch_verify, BatchProof, RecordWriter};
use crate::primitives::signatures::{
    digest, id, metadata_messages, safe_positive, sign, verify, version_messages, Integrity,
    MetadataStatement, Sealed, ServedOrigin, Unbound, VersionStatement, SIGNATURE_BYTES,
};
use crate::primitives::sizes::VERSION_ENVELOPE_4;
use serde_json::{json, Value};
use zeroize::Zeroizing;

/// What a version says of its stored bytes: their root (`content_root.rs`), or that they were stored before roots were.
#[derive(Debug, Clone)]
pub enum StoredBytes {
    Root { root: String },
    Unread,
}

/// A record a writer signs, with its envelope.
#[derive(Debug, Clone)]
pub enum SignedRecord {
    Metadata { statement: MetadataStatement, envelope: Vec<u8> },
    Version { statement: VersionStatement, envelope: Vec<u8>, bytes: StoredBytes },
}

/// The writer's record a key change kept, as the device that made the change names it.
#[derive(Debug, Clone)]
pub struct KeptOrigin {
    pub writer: RecordWriter,
    pub envelope: Vec<u8>,
    pub signature: Vec<u8>,
    /// The node key's epoch after the change, under which the origin's opening key is wrapped.
    pub key_epoch: u64,
    pub key_envelope: Vec<u8>,
    /// Whether that device found the writer's signature good, by its own pins or the member list.
    pub held: bool,
}

/// How a record is signed.
#[derive(Debug, Clone)]
pub enum RecordForm {
    /// It is mine.
    Written,
    /// I took it in from a link.
    Saved,
    /// I locked it again and don't vouch for who wrote it.
    Resealed,
    /// I locked it again, and here is who did.
    Rekeyed { origin: KeptOrigin },
}

impl RecordForm {
    fn name(&self) -> &'static str {
        match self {
            RecordForm::Written => "written",
            RecordForm::Saved => "saved",
            RecordForm::Resealed => "resealed",
            RecordForm::Rekeyed { .. } => "rekeyed",
        }
    }
}

impl SignedRecord {
    fn envelope(&self) -> &[u8] {
        match self {
            SignedRecord::Metadata { envelope, .. } | SignedRecord::Version { envelope, .. } => envelope,
        }
    }

    fn with_envelope(&self, envelope: &[u8]) -> SignedRecord {
        let mut kept = self.clone();
        match &mut kept {
            SignedRecord::Metadata { envelope: at, .. } | SignedRecord::Version { envelope: at, .. } => {
                *at = envelope.to_vec()
            }
        }
        kept
    }
}

/* Suite 4 always names its root, and no older suite has one. */
fn bytes_parts(suite: u32, bytes: &StoredBytes) -> CoreResult<Value> {
    match (suite, bytes) {
        (0, _) => Err(input("Invalid content suite.")),
        (SIGNED_CONTENT_SUITE, StoredBytes::Root { root }) => {
            decode("content root", root, Some(32))?;
            Ok(json!(["sha256", root]))
        }
        (1..SIGNED_CONTENT_SUITE, StoredBytes::Unread) => Ok(json!(["unread"])),
        (0..=SIGNED_CONTENT_SUITE, _) => Err(input("Invalid file record.")),
        _ => Err(input("This file was stored in a way this app does not support.")),
    }
}

fn origin_parts(origin: &KeptOrigin) -> CoreResult<[Value; 6]> {
    expect_len("signature", &origin.signature, SIGNATURE_BYTES)?;
    Ok([
        origin.writer.parts()?,
        json!(digest(&origin.envelope)),
        json!(digest(&origin.signature)),
        json!(safe_positive(origin.key_epoch, "key epoch")?),
        json!(digest(&origin.key_envelope)),
        json!(origin.held),
    ])
}

/// What both halves are over: Ed25519 signs these bytes, and they are a leaf of the writer's batch.
pub fn record_statement(record: SignedRecord, form: RecordForm, writer: RecordWriter) -> CoreResult<Vec<u8>> {
    message(&record, &form, &writer)
}

fn message(record: &SignedRecord, form: &RecordForm, writer: &RecordWriter) -> CoreResult<Vec<u8>> {
    let sealed = json!(digest(record.envelope()));
    let (domain, workspace_id, node_id, fields) = match record {
        SignedRecord::Metadata { statement, .. } => (
            "hushos/drive/sig/metadata",
            &statement.workspace_id,
            &statement.node_id,
            vec![
                json!(statement.kind.as_str()),
                json!(safe_positive(statement.metadata_version, "metadata version")?),
                sealed,
            ],
        ),
        SignedRecord::Version { statement, bytes, .. } => (
            "hushos/drive/sig/version",
            &statement.workspace_id,
            &statement.node_id,
            vec![
                json!(id(&statement.version_id, "version id")?),
                json!(id(&statement.object_id, "object id")?),
                json!(statement.content_suite),
                sealed,
                bytes_parts(statement.content_suite, bytes)?,
            ],
        ),
    };
    let mut parts = vec![
        json!(domain),
        json!(2),
        json!(form.name()),
        writer.parts()?,
        json!(id(workspace_id, "workspace id")?),
        json!(id(node_id, "node id")?),
    ];
    parts.extend(fields);
    if let RecordForm::Rekeyed { origin } = form {
        parts.extend(origin_parts(origin)?);
    }
    Ok(context(&parts))
}

/// The Ed25519 half over a record's statement, by the writer's 32-byte seed.
pub fn record_sign(
    signing_seed: Vec<u8>,
    record: SignedRecord,
    form: RecordForm,
    writer: RecordWriter,
) -> CoreResult<Vec<u8>> {
    sign(&Zeroizing::new(signing_seed), &message(&record, &form, &writer)?)
}

/// One pair of a writer's public keys, under the key version (or the generation) it was made for.
#[derive(Debug, Clone)]
pub struct WriterKeys {
    pub writer: RecordWriter,
    pub signing_public_key: Vec<u8>,
    pub ml_dsa_public_key: Vec<u8>,
}

/// The keys a reader trusts for one writer: the present ones and those they replaced. `seen`: nobody compared words,
/// as for [`crate::TrustedKeys`].
#[derive(Debug, Clone)]
pub struct TrustedWriter {
    pub current: WriterKeys,
    pub retired: Vec<WriterKeys>,
    pub seen: bool,
}

/*
 * The one pair that may have signed as `writer`, and whether it was replaced. The statement names the version, so no
 * other pair is ever tried.
 */
fn keys_of<'a>(writer: &RecordWriter, trusted: Option<&'a TrustedWriter>) -> Option<(&'a WriterKeys, bool)> {
    let trusted = trusted?;
    if trusted.current.writer.same(writer) {
        return Some((&trusted.current, false));
    }
    trusted.retired.iter().find(|keys| keys.writer.same(writer)).map(|keys| (keys, true))
}

/// What the Ed25519 half says, which is what a row shows as it is listed: the words of [`Integrity`], for a statement
/// of version 2. A writer whose keys at that version the reader doesn't hold is an unknown signer.
pub fn record_integrity(
    record: SignedRecord,
    form: RecordForm,
    writer: RecordWriter,
    signature: Option<Vec<u8>>,
    trusted: Option<TrustedWriter>,
) -> Integrity {
    listed(&record, &form, &writer, signature.as_deref(), trusted.as_ref())
}

fn listed(
    record: &SignedRecord,
    form: &RecordForm,
    writer: &RecordWriter,
    signature: Option<&[u8]>,
    trusted: Option<&TrustedWriter>,
) -> Integrity {
    let Some(signature) = signature else {
        return Integrity::Unsigned;
    };
    let Some((keys, retired)) = keys_of(writer, trusted) else {
        return Integrity::UnknownSigner;
    };
    match message(record, form, writer) {
        Ok(message) if verify(&keys.signing_public_key, &message, signature) => {}
        _ => return Integrity::BadSignature,
    }
    match form {
        _ if retired => Integrity::RetiredKey,
        RecordForm::Saved => Integrity::SavedFromLink,
        RecordForm::Resealed => Integrity::Resealed,
        RecordForm::Written | RecordForm::Rekeyed { .. } => good(trusted),
    }
}

fn good(trusted: Option<&TrustedWriter>) -> Integrity {
    match trusted {
        Some(trusted) if !trusted.seen => Integrity::Verified,
        _ => Integrity::Seen,
    }
}

/// The verdict once the lattice half was asked for, for a row on screen and before a file is opened. `proof` `None`:
/// the server gave none, which can't be told from it having withheld one, so the record is unchecked. It never makes
/// a verdict better than the Ed25519 half's (`listed`).
pub fn whole_integrity(
    record: SignedRecord,
    form: RecordForm,
    writer: RecordWriter,
    listed: Integrity,
    proof: Option<BatchProof>,
    trusted: Option<TrustedWriter>,
) -> Integrity {
    if matches!(listed, Integrity::Unsigned | Integrity::UnknownSigner | Integrity::BadSignature) {
        return listed;
    }
    let Some(proof) = proof else {
        return Integrity::Unchecked;
    };
    let Some((keys, _)) = keys_of(&writer, trusted.as_ref()) else {
        return Integrity::UnknownSigner;
    };
    match message(&record, &form, &writer) {
        Ok(message) if batch_verify(&writer, &keys.ml_dsa_public_key, &message, &proof) => listed,
        _ => Integrity::BadSignature,
    }
}

/// How a kept record's writer signed it. `VersionOne` says no more than what `signatures.rs` makes of it.
#[derive(Debug, Clone)]
pub enum KeptForm {
    VersionOne,
    Written,
    Saved,
    Resealed,
}

/// Whether the kept record holds the same bytes as the present one, read with the node's key: `None` where that
/// couldn't be found out. `attested`: the device that made the change signed for it, and that holds.
pub fn kept_origin_bound(
    record: SignedRecord,
    origin: KeptOrigin,
    node_key: Vec<u8>,
    attested: bool,
) -> Option<bool> {
    let node_key = Zeroizing::new(node_key);
    let kept = ServedOrigin {
        envelope: origin.envelope,
        signer_id: None,
        signature: None,
        key_envelope: origin.key_envelope,
    };
    let key_ctx = |workspace_id: &str, node_id: &str, record| OriginKeyContext {
        workspace_id: workspace_id.into(),
        node_id: node_id.into(),
        key_epoch: origin.key_epoch,
        record,
        origin_envelope: kept.envelope.clone(),
    };
    let (aad, key_ctx, envelope_fits, origin_fits) = match &record {
        SignedRecord::Metadata { statement: s, envelope } => {
            let fits = |envelope: &[u8]| envelope.len() <= METADATA_ENVELOPE_MAX_BYTES;
            let aad = metadata_context(&MetadataContext {
                workspace_id: s.workspace_id.clone(),
                node_id: s.node_id.clone(),
                metadata_version: s.metadata_version,
            });
            let at = OriginRecord::Metadata { metadata_version: s.metadata_version };
            (aad, key_ctx(&s.workspace_id, &s.node_id, at), fits(envelope), fits(&kept.envelope))
        }
        SignedRecord::Version { statement: s, envelope, .. } => {
            let ctx = VersionContext {
                workspace_id: s.workspace_id.clone(),
                node_id: s.node_id.clone(),
                version_id: s.version_id.clone(),
                object_id: s.object_id.clone(),
            };
            let (aad, length) = if s.content_suite == SIGNED_CONTENT_SUITE {
                (signed_version_context(&ctx), Some(VERSION_ENVELOPE_4))
            } else {
                (version_context(&ctx, s.content_suite), version_envelope_len(s.content_suite).ok())
            };
            let fits = |envelope: &[u8]| length == Some(envelope.len());
            let at = OriginRecord::Version { version_id: s.version_id.clone() };
            (aad, key_ctx(&s.workspace_id, &s.node_id, at), fits(envelope), fits(&kept.envelope))
        }
    };
    let sealed =
        Sealed { aad, key_ctx, envelope: record.envelope(), envelope_fits, origin: &kept, origin_fits };
    match sealed.open(&node_key) {
        Ok(_) => Some(true),
        Err(Unbound::Differ) => Some(false),
        Err(Unbound::Origin) if attested => Some(false),
        Err(_) => None,
    }
}

/// The kept record's own Ed25519 verdict, under its writer's keys at the version the statement of the key change
/// names. A version 1 signature is tried as each of its three forms, under that one pair. It says nothing of a
/// file's bytes, so it is none for a file in suite 4.
pub fn kept_origin_integrity(
    record: SignedRecord,
    origin: KeptOrigin,
    form: KeptForm,
    trusted: Option<TrustedWriter>,
) -> Integrity {
    let kept = record.with_envelope(&origin.envelope);
    let trusted = trusted.as_ref();
    let form = match form {
        KeptForm::Written => RecordForm::Written,
        KeptForm::Saved => RecordForm::Saved,
        KeptForm::Resealed => RecordForm::Resealed,
        KeptForm::VersionOne => return version_one(&kept, &origin, trusted),
    };
    listed(&kept, &form, &origin.writer, Some(&origin.signature), trusted)
}

fn version_one(kept: &SignedRecord, origin: &KeptOrigin, trusted: Option<&TrustedWriter>) -> Integrity {
    let Some((keys, retired)) = keys_of(&origin.writer, trusted) else {
        return Integrity::UnknownSigner;
    };
    let messages = match kept {
        SignedRecord::Metadata { statement, envelope } => metadata_messages(statement, envelope),
        SignedRecord::Version { statement, .. } if statement.content_suite >= SIGNED_CONTENT_SUITE => {
            return Integrity::BadSignature
        }
        SignedRecord::Version { statement, envelope, .. } => version_messages(statement, envelope),
    };
    let Ok(messages) = messages else {
        return Integrity::BadSignature;
    };
    let by = |message: &[u8]| verify(&keys.signing_public_key, message, &origin.signature);
    let found = if by(&messages.ordinary) {
        good(trusted)
    } else if by(&messages.saved) {
        Integrity::SavedFromLink
    } else if by(&messages.resealed) {
        Integrity::Resealed
    } else {
        return Integrity::BadSignature;
    };
    if retired {
        Integrity::RetiredKey
    } else {
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::content_v4::{signed_version_seal, SignedVersionRecord};
    use crate::drive::drive::{
        metadata_rekey, metadata_seal, origin_key_wrap, origin_opening_key, NodeMetadata,
    };
    use crate::primitives::envelope::rekey;
    use crate::primitives::pq_v3::ml_dsa_87_public_key;
    use crate::primitives::signature_batch::batch_sign;
    use crate::primitives::signatures::{
        metadata_resealed_sign, metadata_saved_sign, metadata_sign, signing_public_key, version_sign,
        NodeKind,
    };

    const WORKSPACE: &str = "11111111-1111-4111-8111-111111111111";
    const NODE: &str = "22222222-2222-4222-8222-222222222222";
    const VERSION: &str = "33333333-3333-4333-8333-333333333333";
    const OBJECT: &str = "44444444-4444-4444-8444-444444444444";
    const SAM: &str = "55555555-5555-4555-8555-555555555555";

    fn root() -> StoredBytes {
        StoredBytes::Root { root: digest(b"root") }
    }
    fn name(envelope: Vec<u8>) -> SignedRecord {
        SignedRecord::Metadata { statement: name_statement(), envelope }
    }
    fn name_statement() -> MetadataStatement {
        MetadataStatement {
            workspace_id: WORKSPACE.into(),
            node_id: NODE.into(),
            kind: NodeKind::File,
            metadata_version: 4,
        }
    }
    fn version_of(content_suite: u32, bytes: StoredBytes, envelope: Vec<u8>) -> SignedRecord {
        SignedRecord::Version {
            statement: VersionStatement {
                workspace_id: WORKSPACE.into(),
                node_id: NODE.into(),
                version_id: VERSION.into(),
                object_id: OBJECT.into(),
                content_suite,
            },
            envelope,
            bytes,
        }
    }
    fn sam(key_version: u64) -> RecordWriter {
        RecordWriter::Account { user_id: SAM.into(), key_version }
    }
    fn link() -> RecordWriter {
        RecordWriter::Link { link_id: SAM.into(), generation: 3 }
    }
    /* The pair made from one byte. */
    fn keys(writer: RecordWriter, seed: u8) -> WriterKeys {
        WriterKeys {
            writer,
            signing_public_key: signing_public_key(vec![seed; 32]).unwrap(),
            ml_dsa_public_key: ml_dsa_87_public_key(&[seed; 32]).unwrap(),
        }
    }
    /* Sam, whose version 3 is made from 1 and whose version 2 was made from 2. */
    fn trusted(seen: bool) -> Option<TrustedWriter> {
        Some(TrustedWriter { current: keys(sam(3), 1), retired: vec![keys(sam(2), 2)], seen })
    }
    fn signed(
        record: &SignedRecord,
        form: &RecordForm,
        writer: &RecordWriter,
        seed: u8,
    ) -> (Vec<u8>, BatchProof) {
        let statement = record_statement(record.clone(), form.clone(), writer.clone()).unwrap();
        let batch = batch_sign(writer.clone(), vec![seed; 32], vec![statement]).unwrap();
        let signature = record_sign(vec![seed; 32], record.clone(), form.clone(), writer.clone()).unwrap();
        (signature, BatchProof { signature: batch.signature, place: batch.places[0].clone() })
    }

    #[test]
    fn a_record_is_its_writers_with_both_halves_and_by_the_form_they_signed() {
        let record = version_of(4, root(), vec![1; 100]);
        for (form, expected) in [
            (RecordForm::Written, Integrity::Verified),
            (RecordForm::Saved, Integrity::SavedFromLink),
            (RecordForm::Resealed, Integrity::Resealed),
        ] {
            let (signature, proof) = signed(&record, &form, &sam(3), 1);
            let listed =
                record_integrity(record.clone(), form.clone(), sam(3), Some(signature), trusted(false));
            assert_eq!(listed, expected);
            let whole = whole_integrity(record.clone(), form, sam(3), listed, Some(proof), trusted(false));
            assert_eq!(whole, expected);
        }
        let (signature, _) = signed(&record, &RecordForm::Written, &sam(3), 1);
        let seen = record_integrity(record, RecordForm::Written, sam(3), Some(signature), trusted(true));
        assert_eq!(seen, Integrity::Seen);
    }

    #[test]
    fn a_half_is_never_tried_under_another_version_of_the_keys_than_the_one_signed() {
        let (record, form) = (name(vec![1; 100]), RecordForm::Written);
        let listed = |signature: &[u8], writer: RecordWriter, by: Option<TrustedWriter>| {
            record_integrity(record.clone(), form.clone(), writer, Some(signature.to_vec()), by)
        };
        let (old, old_proof) = signed(&record, &form, &sam(2), 2);
        assert_eq!(listed(&old, sam(2), trusted(false)), Integrity::RetiredKey);
        let whole = |proof| {
            whole_integrity(
                record.clone(),
                form.clone(),
                sam(2),
                Integrity::RetiredKey,
                Some(proof),
                trusted(false),
            )
        };
        assert_eq!(whole(old_proof), Integrity::RetiredKey);
        // Signed as version 2, by the keys of version 3.
        let (mixed, mixed_proof) = signed(&record, &form, &sam(2), 1);
        assert_eq!(listed(&mixed, sam(2), trusted(false)), Integrity::BadSignature);
        assert_eq!(whole(mixed_proof), Integrity::BadSignature);
        assert_eq!(listed(&mixed, sam(9), trusted(false)), Integrity::UnknownSigner);
        assert_eq!(listed(&mixed, sam(2), None), Integrity::UnknownSigner);
    }

    #[test]
    fn a_links_signature_is_no_persons_with_the_very_same_keys() {
        let (record, form) = (name(vec![1; 100]), RecordForm::Written);
        let (signature, proof) = signed(&record, &form, &link(), 1);
        let listed =
            |writer, by| record_integrity(record.clone(), form.clone(), writer, Some(signature.clone()), by);
        let links = Some(TrustedWriter { current: keys(link(), 1), retired: vec![], seen: false });
        assert_eq!(listed(link(), links), Integrity::Verified);
        assert_eq!(listed(link(), trusted(false)), Integrity::UnknownSigner);
        assert_eq!(listed(sam(3), trusted(false)), Integrity::BadSignature);
        let as_sam = whole_integrity(
            record.clone(),
            form.clone(),
            sam(3),
            Integrity::Verified,
            Some(proof),
            trusted(false),
        );
        assert_eq!(as_sam, Integrity::BadSignature);
    }

    #[test]
    fn a_record_is_never_good_on_one_half() {
        let (record, form) = (name(vec![1; 100]), RecordForm::Written);
        let other = version_of(4, root(), vec![1; 100]);
        let (_, good) = signed(&record, &form, &sam(3), 1);
        let (others, others_proof) = signed(&other, &form, &sam(3), 1);
        let listed =
            |signature| record_integrity(record.clone(), form.clone(), sam(3), signature, trusted(false));
        assert_eq!(listed(None), Integrity::Unsigned);
        assert_eq!(listed(Some(others)), Integrity::BadSignature);
        let whole = |listed, proof| {
            whole_integrity(record.clone(), form.clone(), sam(3), listed, proof, trusted(false))
        };
        assert_eq!(whole(Integrity::Verified, None), Integrity::Unchecked);
        assert_eq!(whole(Integrity::Verified, Some(others_proof)), Integrity::BadSignature);
        // A good lattice half never lifts what the Ed25519 half said.
        for listed in
            [Integrity::Unsigned, Integrity::UnknownSigner, Integrity::BadSignature, Integrity::Unchecked]
        {
            assert_eq!(whole(listed, Some(good.clone())), listed);
            assert_eq!(whole(listed, None), listed);
        }
    }

    #[test]
    fn a_file_in_suite_4_always_names_its_bytes_and_no_older_one_does() {
        let builds = |suite, bytes| {
            record_statement(version_of(suite, bytes, vec![1; 100]), RecordForm::Written, sam(3)).is_ok()
        };
        assert!(builds(4, root()) && builds(3, StoredBytes::Unread) && builds(1, StoredBytes::Unread));
        assert!(!builds(4, StoredBytes::Unread));
        assert!(!builds(3, root()));
        assert!(!builds(0, StoredBytes::Unread) && !builds(5, root()) && !builds(5, StoredBytes::Unread));
        assert!(!builds(4, StoredBytes::Root { root: "AAAA".into() }));
    }

    const OLD: [u8; 32] = [11; 32];
    const NOW: [u8; 32] = [12; 32];

    /* A record sealed under the old key and again under the present one, and the writer's as a key change keeps it. */
    fn change(of_version: bool) -> (SignedRecord, KeptOrigin) {
        let ctx =
            MetadataContext { workspace_id: WORKSPACE.into(), node_id: NODE.into(), metadata_version: 4 };
        let (kept, present, at) = if of_version {
            let place = place();
            let wrote = seal_version(&place, &OLD, 13);
            let aad = signed_version_context(&place).unwrap();
            let present = rekey(&OLD, &NOW, &wrote, &aad).unwrap();
            let at = OriginRecord::Version { version_id: VERSION.into() };
            (version_of(4, root(), wrote), version_of(4, root(), present), at)
        } else {
            let words = NodeMetadata {
                name: "Plan.pdf".into(),
                mime: None,
                size: None,
                modified: None,
                attributes: Default::default(),
            };
            let wrote = metadata_seal(ctx.clone(), OLD.to_vec(), words).unwrap();
            let present = metadata_rekey(ctx, OLD.to_vec(), NOW.to_vec(), wrote.clone()).unwrap();
            (name(wrote), name(present), OriginRecord::Metadata { metadata_version: 4 })
        };
        let wrote = kept.envelope().to_vec();
        let key_ctx = OriginKeyContext {
            workspace_id: WORKSPACE.into(),
            node_id: NODE.into(),
            key_epoch: 7,
            record: at,
            origin_envelope: wrote.clone(),
        };
        let opening = origin_opening_key(wrote.clone(), OLD.to_vec()).unwrap();
        let origin = KeptOrigin {
            writer: sam(3),
            envelope: wrote,
            signature: record_sign(vec![1; 32], kept, RecordForm::Written, sam(3)).unwrap(),
            key_epoch: 7,
            key_envelope: origin_key_wrap(key_ctx, NOW.to_vec(), opening).unwrap(),
            held: true,
        };
        (present, origin)
    }
    fn place() -> VersionContext {
        VersionContext {
            workspace_id: WORKSPACE.into(),
            node_id: NODE.into(),
            version_id: VERSION.into(),
            object_id: OBJECT.into(),
        }
    }
    fn seal_version(place: &VersionContext, node_key: &[u8], content_key: u8) -> Vec<u8> {
        let record = SignedVersionRecord {
            key: vec![content_key; 32].into(),
            plaintext_size: 5,
            thumbnail_bytes: 0,
            thumbnail_hash: None,
        };
        signed_version_seal(place.clone(), node_key.to_vec(), record).unwrap()
    }

    #[test]
    fn a_kept_record_is_the_same_as_the_present_one_and_its_writers() {
        for of_version in [false, true] {
            let (present, origin) = change(of_version);
            let bound = |present: &SignedRecord, origin: &KeptOrigin, key: [u8; 32], attested| {
                kept_origin_bound(present.clone(), origin.clone(), key.to_vec(), attested)
            };
            assert_eq!(bound(&present, &origin, NOW, false), Some(true));
            assert_eq!(
                kept_origin_integrity(present.clone(), origin.clone(), KeptForm::Written, trusted(false)),
                Integrity::Verified
            );
            // Its wrapped key garbled: whoever changed the key is to blame only where they signed for it.
            let garbled = KeptOrigin { key_envelope: vec![0; 72], ..origin.clone() };
            assert_eq!(bound(&present, &garbled, NOW, true), Some(false));
            assert_eq!(bound(&present, &garbled, NOW, false), None);
            // The reader's own key doesn't open the present record: nothing can be said of the origin.
            assert_eq!(bound(&present, &origin, OLD, true), None);
        }
        let (present, origin) = change(true);
        let other = present.with_envelope(&seal_version(&place(), &NOW, 14));
        assert_eq!(kept_origin_bound(other, origin, NOW.to_vec(), false), Some(false));
    }

    #[test]
    fn a_kept_record_may_carry_a_version_1_signature_by_the_pair_the_change_names() {
        let (present, origin) = change(false);
        let verdict = |signature: Vec<u8>, writer: RecordWriter, form: KeptForm, seen| {
            let origin = KeptOrigin { writer, signature, ..origin.clone() };
            kept_origin_integrity(present.clone(), origin, form, trusted(seen))
        };
        let written =
            |seed: u8| metadata_sign(vec![seed; 32], name_statement(), origin.envelope.clone()).unwrap();
        let one = || KeptForm::VersionOne;
        assert_eq!(verdict(written(1), sam(3), one(), false), Integrity::Verified);
        assert_eq!(verdict(written(1), sam(3), one(), true), Integrity::Seen);
        let saved = metadata_saved_sign(vec![1; 32], name_statement(), origin.envelope.clone()).unwrap();
        assert_eq!(verdict(saved, sam(3), one(), false), Integrity::SavedFromLink);
        let resealed =
            metadata_resealed_sign(vec![1; 32], name_statement(), origin.envelope.clone()).unwrap();
        assert_eq!(verdict(resealed, sam(3), one(), false), Integrity::Resealed);
        assert_eq!(verdict(written(2), sam(2), one(), false), Integrity::RetiredKey);
        assert_eq!(verdict(written(2), sam(3), one(), false), Integrity::BadSignature);
        assert_eq!(verdict(written(1), sam(9), one(), false), Integrity::UnknownSigner);
        // Neither version is taken for the other because the server says so.
        assert_eq!(verdict(written(1), sam(3), KeptForm::Written, false), Integrity::BadSignature);
        assert_eq!(verdict(origin.signature.clone(), sam(3), one(), false), Integrity::BadSignature);
    }

    #[test]
    fn a_file_whose_bytes_are_signed_has_no_version_1_signature() {
        let (_, origin) = change(true);
        for (suite, verdict) in [(3, Integrity::Verified), (4, Integrity::BadSignature)] {
            let record = version_of(suite, root(), origin.envelope.clone());
            let SignedRecord::Version { statement, envelope, .. } = record.clone() else { unreachable!() };
            let signature = version_sign(vec![1; 32], statement, envelope).unwrap();
            let old = KeptOrigin { signature, ..origin.clone() };
            assert_eq!(kept_origin_integrity(record, old, KeptForm::VersionOne, trusted(false)), verdict);
        }
    }
}
