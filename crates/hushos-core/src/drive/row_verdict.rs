//! Who wrote a row signed in version 2 (docs/identity-v3-design.md 4), by both halves of its signature: twin of the
//! web's `row-verdict.ts`. `fixtures/version-two-cases.json` holds the two together.

use crate::drive::content_v4::SIGNED_CONTENT_SUITE;
use crate::drive::record_signature::{
    record_signature_read, RecordSignature, ServedSignature, SignatureForm,
};
use crate::drive::signed_records::{
    record_integrity, whole_integrity, Asked, RecordForm, SignedRecord, SignedVerdict, StoredBytes,
    TrustedWriter,
};
use crate::groups::group_verdicts::RecordStatement;
use crate::primitives::signature_batch::RecordWriter;
use crate::primitives::signatures::Integrity;

/*
 * What a page is told of who wrote a record: the words of version 1, one signed in a way that came after this app, and
 * one that lacks nothing but the half nobody asked for (the web's `waits`).
 */
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RowVerdict {
    Of(Integrity),
    NewerApp,
    Unasked,
}

impl From<SignedVerdict> for RowVerdict {
    /* By a link, or locked again: neither is an answer to who wrote it. */
    fn from(verdict: SignedVerdict) -> RowVerdict {
        match verdict {
            SignedVerdict::Of(integrity) => RowVerdict::Of(integrity),
            SignedVerdict::NewerApp => RowVerdict::NewerApp,
            SignedVerdict::ByLink | SignedVerdict::Rekeyed => RowVerdict::Of(Integrity::Unchecked),
        }
    }
}

impl RecordStatement {
    /* The root its row brings, for a file in suite 4 alone. */
    pub(crate) fn root(&self) -> Option<&str> {
        match self {
            RecordStatement::Version { statement, content_root }
                if statement.content_suite == SIGNED_CONTENT_SUITE =>
            {
                content_root.as_deref()
            }
            _ => None,
        }
    }
}

/*
 * A row's record as version 2 signs it. None for one that says more than the row brings here: a file in suite 4 without
 * its root, or in a later suite.
 */
pub(crate) fn signed_record(of: &RecordStatement, envelope: &[u8]) -> Option<SignedRecord> {
    let envelope = envelope.to_vec();
    Some(match of {
        RecordStatement::Metadata { statement } => {
            SignedRecord::Metadata { statement: statement.clone(), envelope }
        }
        RecordStatement::Version { statement, .. } => {
            let bytes = match of.root() {
                Some(root) => StoredBytes::Root { root: root.to_string() },
                None if statement.content_suite < SIGNED_CONTENT_SUITE => StoredBytes::Unread,
                None => return None,
            };
            SignedRecord::Version { statement: statement.clone(), envelope, bytes }
        }
    })
}

/* Whoever a row's version 2 signature names: the account in the row's own column, or the link it has itself. */
pub(crate) fn row_writer(by: &RecordSignature, signer_id: Option<&str>) -> Option<RecordWriter> {
    match &by.link_id {
        Some(link_id) => Some(RecordWriter::Link { link_id: link_id.clone(), generation: by.version.into() }),
        None => signer_id.map(|user_id| RecordWriter::Account {
            user_id: user_id.to_string(),
            key_version: by.version.into(),
        }),
    }
}

/* The key version a row's signature names; none for one in version 1, which names none, and one that can't be read. */
pub(crate) fn named_version(signature: &[u8]) -> Option<u64> {
    match record_signature_read(signature.to_vec()) {
        Ok(ServedSignature::V2 { signed }) => Some(signed.version.into()),
        _ => None,
    }
}

/* What nobody's keys are asked about: a change of keys is no record a writer made, whoever signed it. */
pub(crate) fn is_key_change(signature: &[u8]) -> bool {
    let read = record_signature_read(signature.to_vec());
    matches!(read, Ok(ServedSignature::V2 { signed }) if signed.form == SignatureForm::Rekeyed)
}

/*
 * `known`: what this person trusts for the account the row names, none for nobody they know, and within it none where
 * they know the account and its pair of keys isn't here.
 *
 * What can't be told is unchecked, and accuses nobody: a half that isn't here, and a pair that isn't, since the account
 * may have changed its keys and this device not heard of it. A record locked again is too: its signer's word is for the
 * locking, and who wrote it is for `kept_integrity` to say.
 *
 * `asked` `Not` is for what the Ed25519 half says alone, which is never who wrote a record: only whether its other half
 * is the one thing missing where this reads `Unchecked`.
 */
pub(crate) fn version_two_integrity(
    statement: &RecordStatement,
    envelope: &[u8],
    signer_id: Option<&str>,
    signature: &[u8],
    asked: Asked,
    known: Option<Option<&TrustedWriter>>,
) -> RowVerdict {
    let of = RowVerdict::Of;
    let by = match record_signature_read(signature.to_vec()) {
        Ok(ServedSignature::V2 { signed }) => signed,
        Ok(ServedSignature::Newer) => return RowVerdict::NewerApp,
        // One in version 1 isn't asked about here.
        Ok(ServedSignature::V1 { .. }) | Err(_) => {
            return of(if known.is_some() { Integrity::BadSignature } else { Integrity::UnknownSigner })
        }
    };
    let Some(record) = signed_record(statement, envelope) else {
        return RowVerdict::NewerApp;
    };
    let form = match by.form {
        SignatureForm::Written => RecordForm::Written,
        SignatureForm::Saved => RecordForm::Saved,
        SignatureForm::Resealed => RecordForm::Resealed,
        SignatureForm::Rekeyed => return of(Integrity::Unchecked),
    };
    // Nobody serves a link's keys, so its word can't be told from anybody else's.
    let (Some(writer @ RecordWriter::Account { .. }), Some(trusted)) = (row_writer(&by, signer_id), known)
    else {
        return of(Integrity::UnknownSigner);
    };
    let has_pair = |by: &&TrustedWriter| {
        std::iter::once(&by.current).chain(&by.retired).any(|keys| writer.same(&keys.writer))
    };
    let Some(trusted) = trusted.filter(has_pair) else {
        return of(Integrity::Unchecked);
    };
    let (writer, signature, trusted) = (writer.clone(), Some(by.signature), Some(trusted.clone()));
    match asked {
        Asked::Not => record_integrity(record, form, writer, signature, trusted),
        Asked::Proof(proof) => whole_integrity(record, form, writer, signature, proof.cloned(), trusted),
    }
    .into()
}
