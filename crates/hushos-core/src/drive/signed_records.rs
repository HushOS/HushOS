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
use crate::drive::record_signature::{record_signature_read, ServedSignature, SignatureForm};
use crate::primitives::bytes::{decode, expect_len};
use crate::primitives::envelope::context;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signature_batch::{batch_verify, BatchProof, RecordWriter};
use crate::primitives::signatures::{
    digest, id, metadata_messages, metadata_rekeyed_message, rekeyer_verdict, safe_positive, sign, verify,
    version_messages, version_rekeyed_message, Integrity, MetadataStatement, RecordOrigin, Sealed,
    ServedOrigin, TrustedKeys, Unbound, VersionStatement, SIGNATURE_BYTES,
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
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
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
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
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
pub(crate) fn bytes_parts(suite: u32, bytes: &StoredBytes) -> CoreResult<Value> {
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
    // Taking something in and locking it again are what a person's device does.
    if is_link(writer) && !matches!(form, RecordForm::Written) {
        return Err(input("Invalid signature form."));
    }
    // A link came after suite 4, so what it stores is always covered. A person's older files are not.
    if is_link(writer) && matches!(record, SignedRecord::Version { bytes: StoredBytes::Unread, .. }) {
        return Err(input("Invalid file record."));
    }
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

fn is_link(writer: &RecordWriter) -> bool {
    matches!(writer, RecordWriter::Link { .. })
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
/// as for [`crate::TrustedKeys`]. `only_version2`: those of the Ed25519 keys that never signed version 1, under which a
/// kept version 1 signature isn't valid. The pins read here don't note them yet, so whoever reads by one gives none.
#[derive(Debug, Clone)]
pub struct TrustedWriter {
    pub current: WriterKeys,
    pub retired: Vec<WriterKeys>,
    pub seen: bool,
    pub only_version2: Vec<Vec<u8>>,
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

/// What a record of version 2 reads as: the words of [`Integrity`], and three more.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignedVerdict {
    Of(Integrity),
    /// It came through a link, whose signature holds. Whoever had the link wrote it, its maker maybe, and it says no
    /// more than that. `trusted` has the link's keys only where its signature still counts:
    /// [`link_trust`](crate::link_trust).
    ByLink,
    /// Whoever locked the record again signed that, with keys the reader knows. It says nothing of who wrote it:
    /// [`kept_integrity`] does.
    Rekeyed,
    /// It is in a form that came after this app. Nobody is blamed, and HushOS has to be updated. The word for a writer
    /// of an unknown kind too ([`crate::ServedSignature::Newer`]).
    NewerApp,
}

/* A file in a suite that came after this app: it can't build the statement, so it can't say that a signature is wrong. */
fn is_newer(record: &SignedRecord) -> bool {
    matches!(record, SignedRecord::Version { statement, .. } if statement.content_suite > SIGNED_CONTENT_SUITE)
}

/// The lattice half, asked for or not. `Proof(None)`: the server gave none, which can't be told from it having withheld
/// one.
#[derive(Debug, Clone, Copy)]
pub enum Asked<'a> {
    Not,
    Proof(Option<&'a BatchProof>),
}

/* Whose word the statement is, and in which form, as far as it was asked. It never says `Rekeyed`. */
fn signer_verdict(
    record: &SignedRecord,
    form: &RecordForm,
    writer: &RecordWriter,
    signature: Option<&[u8]>,
    asked: Asked,
    trusted: Option<&TrustedWriter>,
) -> SignedVerdict {
    if is_newer(record) {
        return SignedVerdict::NewerApp;
    }
    let of = SignedVerdict::Of;
    let Some(signature) = signature else {
        return of(Integrity::Unsigned);
    };
    let Some((keys, retired)) = keys_of(writer, trusted) else {
        return of(Integrity::UnknownSigner);
    };
    let message = match message(record, form, writer) {
        Ok(message) if verify(&keys.signing_public_key, &message, signature) => message,
        _ => return of(Integrity::BadSignature),
    };
    match asked {
        Asked::Not => {}
        Asked::Proof(None) => return of(Integrity::Unchecked),
        Asked::Proof(Some(proof)) if batch_verify(writer, &keys.ml_dsa_public_key, &message, proof) => {}
        Asked::Proof(Some(_)) => return of(Integrity::BadSignature),
    }
    if is_link(writer) {
        return SignedVerdict::ByLink;
    }
    of(match form {
        _ if retired => Integrity::RetiredKey,
        RecordForm::Saved => Integrity::SavedFromLink,
        RecordForm::Resealed => Integrity::Resealed,
        RecordForm::Written | RecordForm::Rekeyed { .. } => good(trusted),
    })
}

fn good(trusted: Option<&TrustedWriter>) -> Integrity {
    match trusted {
        Some(trusted) if !trusted.seen => Integrity::Verified,
        _ => Integrity::Seen,
    }
}

/* A good signature on a record locked again is its signer's word for the locking alone. */
fn of_record(form: &RecordForm, verdict: SignedVerdict) -> SignedVerdict {
    match (form, verdict) {
        (
            RecordForm::Rekeyed { .. },
            SignedVerdict::Of(Integrity::Verified | Integrity::Seen | Integrity::RetiredKey),
        ) => SignedVerdict::Rekeyed,
        _ => verdict,
    }
}

/// What the Ed25519 half says, which is what a row shows as it is listed. A writer whose keys at that version the
/// reader doesn't hold, or who can't be named, is an unknown signer.
pub fn record_integrity(
    record: SignedRecord,
    form: RecordForm,
    writer: RecordWriter,
    signature: Option<Vec<u8>>,
    trusted: Option<TrustedWriter>,
) -> SignedVerdict {
    let signature = signature.as_deref();
    of_record(&form, signer_verdict(&record, &form, &writer, signature, Asked::Not, trusted.as_ref()))
}

/// What both halves say, for a row on screen and before a file is opened. Each is checked here, so nothing said about
/// the record before counts. `proof` `None`: the server gave none, and the record is unchecked.
pub fn whole_integrity(
    record: SignedRecord,
    form: RecordForm,
    writer: RecordWriter,
    signature: Option<Vec<u8>>,
    proof: Option<BatchProof>,
    trusted: Option<TrustedWriter>,
) -> SignedVerdict {
    let (signature, asked) = (signature.as_deref(), Asked::Proof(proof.as_ref()));
    of_record(&form, signer_verdict(&record, &form, &writer, signature, asked, trusted.as_ref()))
}

/// How a kept record's writer signed it. `VersionOne` says no more than what `signatures.rs` makes of it.
#[derive(Debug, Clone)]
pub enum KeptForm {
    VersionOne,
    Written,
    Saved,
    Resealed,
}

/// The lattice halves of a record a key change locked again, `None` where the server gave none. A version 1 signature
/// has none to give.
#[derive(Debug, Clone)]
pub struct KeptProofs {
    pub rekeyer: Option<BatchProof>,
    pub origin: Option<BatchProof>,
}

/// A record a key change locked again, as it is served: the present record and what its signer said, with the writer's
/// kept beside it.
#[derive(Debug, Clone)]
pub struct RekeyedRow {
    pub record: SignedRecord,
    pub writer: RecordWriter,
    pub signature: Option<Vec<u8>>,
    pub origin: KeptOrigin,
    pub form: KeptForm,
    /// For a row on screen and before a file is opened. `None` for a row that is only listed: they weren't asked for.
    pub proofs: Option<KeptProofs>,
}

/// Whose keys a reader goes by for the two people of a record locked again.
#[derive(Debug, Clone)]
pub struct KeptTrust {
    pub rekeyer: Option<TrustedWriter>,
    pub origin: Option<TrustedWriter>,
}

/// What a reader shows for a record a key change locked again, in the three answers of [`crate::RekeyedVerdict`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OriginVerdicts {
    /// Who wrote it. The kept record's own verdict if it holds the same bytes as the present one, `BadSignature` if it
    /// holds others, and `Unchecked` if that couldn't be found out.
    pub origin: SignedVerdict,
    /// Whoever locked it again, for the details alone.
    pub rekeyer: SignedVerdict,
    /// Whether both hold the same bytes, read with the node's key.
    pub bound: Option<bool>,
}

/// The three answers, joined here and nowhere else. `node_key` `None`: the reader doesn't hold it. `trust` `None`: what
/// the reader trusts did not load. Either missing is `Unchecked`.
///
/// A link's record was good when the keys changed, or never: its generation may have ended since, and only whoever made
/// the change looked before that (`of_link`). So `trust.origin` has its keys whether or not it still goes on.
pub fn kept_integrity(
    row: RekeyedRow,
    node_key: Option<Vec<u8>>,
    trust: Option<KeptTrust>,
) -> OriginVerdicts {
    let node_key = node_key.map(Zeroizing::new);
    let neither = |verdict| OriginVerdicts { origin: verdict, rekeyer: verdict, bound: None };
    let RekeyedRow { record, writer, signature, origin, form, proofs } = row;
    if is_newer(&record) {
        return neither(SignedVerdict::NewerApp);
    }
    let of = SignedVerdict::Of;
    let (Some(node_key), Some(trust)) = (node_key, trust) else {
        return neither(of(Integrity::Unchecked));
    };
    let (by_rekeyer, by_origin) = match &proofs {
        None => (Asked::Not, Asked::Not),
        Some(proofs) => (Asked::Proof(proofs.rekeyer.as_ref()), Asked::Proof(proofs.origin.as_ref())),
    };
    let change = RecordForm::Rekeyed { origin: origin.clone() };
    let rekeyer =
        signer_verdict(&record, &change, &writer, signature.as_deref(), by_rekeyer, trust.rekeyer.as_ref());
    // Only a present key's word blames somebody for a kept record that doesn't open.
    let attested = matches!(rekeyer, SignedVerdict::Of(Integrity::Verified | Integrity::Seen));
    let bound =
        origin_bound(&record, &origin.envelope, &origin.key_envelope, origin.key_epoch, &node_key, attested);
    let trusted = trust.origin.as_ref();
    let held = origin.held;
    let kept = record.with_envelope(&origin.envelope);
    let own =
        |form| signer_verdict(&kept, &form, &origin.writer, Some(&origin.signature), by_origin, trusted);
    let origin = match (bound, form) {
        (None, _) => of(Integrity::Unchecked),
        (Some(false), _) => of(Integrity::BadSignature),
        (_, KeptForm::Written) => own(RecordForm::Written),
        (_, KeptForm::Saved) => own(RecordForm::Saved),
        (_, KeptForm::Resealed) => own(RecordForm::Resealed),
        (_, KeptForm::VersionOne) => of(version_one(&kept, &origin, trusted)),
    };
    let origin = if origin == SignedVerdict::ByLink { of_link(held, rekeyer) } else { origin };
    OriginVerdicts { origin, rekeyer, bound }
}

/// A record signed in version 2 that a member still on version 2 keys has locked again, as it is served: their version 1
/// statement ([`crate::metadata_rekeyed_statement`]) over the origin's signature as it is stored, head included.
#[derive(Debug, Clone)]
pub struct MixedRow {
    pub record: SignedRecord,
    /// The epoch of the node key it is under.
    pub key_epoch: u64,
    pub signature: Option<Vec<u8>>,
    pub origin_envelope: Vec<u8>,
    /// None for a link's, and once the account is gone and nobody keeps its id.
    pub origin_signer_id: Option<String>,
    /// As it is stored (`record_signature.rs`).
    pub origin_signature: Vec<u8>,
    pub origin_key_envelope: Vec<u8>,
}

/// Whose keys a reader goes by for the two people of such a record.
#[derive(Debug, Clone)]
pub struct MixedTrust {
    pub rekeyer: Option<TrustedKeys>,
    pub origin: Option<TrustedWriter>,
}

/// [`kept_integrity`] for such a record (`docs/identity-v3-design.md` 4, "A version 1 statement over a version 2
/// record"). The three answers are found each by itself. `rekeyer` rests on Ed25519 alone, so whoever shows the record
/// never says "both halves" of it. And version 1 has no `held`: nobody says that a link's signature still counted when
/// the keys changed, so a link's record is `Unchecked`. An origin in version 1 belongs to
/// [`crate::metadata_rekeyed_integrity`], and is `Unchecked` here. `asked` is about the origin: the change has no
/// lattice half.
pub fn mixed_integrity(
    row: MixedRow,
    asked: Asked,
    node_key: Option<Vec<u8>>,
    trust: Option<MixedTrust>,
) -> OriginVerdicts {
    let node_key = node_key.map(Zeroizing::new);
    let neither = |verdict| OriginVerdicts { origin: verdict, rekeyer: verdict, bound: None };
    if is_newer(&row.record) {
        return neither(SignedVerdict::NewerApp);
    }
    let of = SignedVerdict::Of;
    let (Some(node_key), Some(trust)) = (node_key, trust) else {
        return neither(of(Integrity::Unchecked));
    };
    let message = row.origin_signer_id.clone().map(|signer_id| {
        let origin = RecordOrigin {
            envelope: row.origin_envelope.clone(),
            signer_id,
            signature: row.origin_signature.clone(),
            key_envelope: row.origin_key_envelope.clone(),
        };
        match &row.record {
            SignedRecord::Metadata { statement, envelope } => {
                metadata_rekeyed_message(statement, row.key_epoch, envelope, &origin)
            }
            SignedRecord::Version { statement, envelope, .. } => {
                version_rekeyed_message(statement, row.key_epoch, envelope, &origin)
            }
        }
    });
    let rekeyer = rekeyer_verdict(row.signature.as_deref(), trust.rekeyer.as_ref(), message.as_ref());
    let attested = matches!(rekeyer, Integrity::Verified | Integrity::Seen);
    let (envelope, key_envelope) = (&row.origin_envelope, &row.origin_key_envelope);
    let bound = origin_bound(&row.record, envelope, key_envelope, row.key_epoch, &node_key, attested);
    let origin = match bound {
        None => of(Integrity::Unchecked),
        Some(false) => of(Integrity::BadSignature),
        Some(true) => mixed_origin(&row, asked, trust.origin.as_ref()),
    };
    OriginVerdicts { origin, rekeyer: of(rekeyer), bound }
}

fn mixed_origin(row: &MixedRow, asked: Asked, trusted: Option<&TrustedWriter>) -> SignedVerdict {
    let of = SignedVerdict::Of;
    let by = match record_signature_read(row.origin_signature.clone()) {
        Ok(ServedSignature::V2 { signed }) => signed,
        Ok(ServedSignature::Newer) => return SignedVerdict::NewerApp,
        Ok(ServedSignature::V1 { .. }) => return of(Integrity::Unchecked),
        Err(_) => return of(Integrity::BadSignature),
    };
    let form = match by.form {
        SignatureForm::Written => RecordForm::Written,
        SignatureForm::Saved => RecordForm::Saved,
        SignatureForm::Resealed => RecordForm::Resealed,
        // An origin is what its writer signed, and never a change of keys.
        SignatureForm::Rekeyed => return of(Integrity::BadSignature),
    };
    let writer = match (by.link_id, &row.origin_signer_id) {
        (Some(link_id), _) => RecordWriter::Link { link_id, generation: by.version.into() },
        (None, Some(user_id)) => {
            RecordWriter::Account { user_id: user_id.clone(), key_version: by.version.into() }
        }
        (None, None) => return of(Integrity::UnknownSigner),
    };
    let kept = row.record.with_envelope(&row.origin_envelope);
    match signer_verdict(&kept, &form, &writer, Some(&by.signature), asked, trusted) {
        SignedVerdict::ByLink => of(Integrity::Unchecked),
        verdict => verdict,
    }
}

/* A link's good signature on a kept record, by the word of whoever made the key change that they looked at it. */
fn of_link(held: bool, rekeyer: SignedVerdict) -> SignedVerdict {
    match rekeyer {
        SignedVerdict::Of(Integrity::Verified | Integrity::Seen) if held => SignedVerdict::ByLink,
        SignedVerdict::Of(Integrity::RetiredKey) if held => rekeyer,
        _ => SignedVerdict::Of(Integrity::Unchecked),
    }
}

/*
 * Whether the kept record holds the same bytes as the present one, read with the node's key: `None` where that
 * couldn't be found out. `attested`: the device that made the change signed for it, and that holds.
 */
fn origin_bound(
    record: &SignedRecord,
    envelope: &[u8],
    key_envelope: &[u8],
    key_epoch: u64,
    node_key: &[u8],
    attested: bool,
) -> Option<bool> {
    let kept = ServedOrigin {
        envelope: envelope.to_vec(),
        signer_id: None,
        signature: None,
        key_envelope: key_envelope.to_vec(),
    };
    let key_ctx = |workspace_id: &str, node_id: &str, record| OriginKeyContext {
        workspace_id: workspace_id.into(),
        node_id: node_id.into(),
        key_epoch,
        record,
        origin_envelope: kept.envelope.clone(),
    };
    let (aad, key_ctx, envelope_fits, origin_fits) = match record {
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
    match sealed.open(node_key) {
        Ok(_) => Some(true),
        Err(Unbound::Differ) => Some(false),
        Err(Unbound::Origin) if attested => Some(false),
        Err(_) => None,
    }
}

/*
 * The kept record's verdict by a version 1 signature, tried as each of its three forms under the one pair of keys the
 * statement of the key change names. It says nothing of a file's bytes, so it is none for a file in suite 4, and no
 * link ever signed in it, nor anybody under a key that came after it.
 */
fn version_one(kept: &SignedRecord, origin: &KeptOrigin, trusted: Option<&TrustedWriter>) -> Integrity {
    let Some((keys, retired)) = keys_of(&origin.writer, trusted) else {
        return Integrity::UnknownSigner;
    };
    let after = |never: &Vec<u8>| *never == keys.signing_public_key;
    if is_link(&origin.writer) || trusted.is_some_and(|by| by.only_version2.iter().any(after)) {
        return Integrity::BadSignature;
    }
    let messages = match kept {
        SignedRecord::Metadata { statement, envelope } => metadata_messages(statement, envelope),
        SignedRecord::Version { statement, .. } if statement.content_suite == SIGNED_CONTENT_SUITE => {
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

/* What a reader makes of a record is in `tests/files_v4_cases.rs`, for both languages. */
#[cfg(test)]
mod tests {
    use super::*;

    fn id(digit: char) -> String {
        "11111111-1111-4111-8111-111111111111".replace('1', &digit.to_string())
    }
    fn root() -> StoredBytes {
        StoredBytes::Root { root: digest(b"root") }
    }

    #[test]
    fn a_file_in_suite_4_always_names_its_bytes_and_no_older_one_does() {
        let account = RecordWriter::Account { user_id: id('5'), key_version: 3 };
        let link = RecordWriter::Link { link_id: id('5'), generation: 3 };
        let builds_as = |writer: &RecordWriter, content_suite, bytes| {
            let statement = VersionStatement {
                workspace_id: id('1'),
                node_id: id('2'),
                version_id: id('3'),
                object_id: id('6'),
                content_suite,
            };
            let record = SignedRecord::Version { statement, envelope: vec![1; 100], bytes };
            record_statement(record, RecordForm::Written, writer.clone()).is_ok()
        };
        let builds = |content_suite, bytes| builds_as(&account, content_suite, bytes);
        assert!(builds(4, root()) && builds(3, StoredBytes::Unread) && builds(1, StoredBytes::Unread));
        assert!(!builds(4, StoredBytes::Unread));
        assert!(!builds(3, root()));
        assert!(!builds(0, StoredBytes::Unread) && !builds(5, root()) && !builds(5, StoredBytes::Unread));
        assert!(!builds(4, StoredBytes::Root { root: "AAAA".into() }));
        // A link signs none that names no bytes.
        assert!(builds_as(&link, 4, root()));
        assert!((1..=4).all(|suite| !builds_as(&link, suite, StoredBytes::Unread)));
    }
}
