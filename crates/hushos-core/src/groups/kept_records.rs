//! A record a key change kept in a family folder, where its writer or whoever made the change signed in version 2
//! (docs/identity-v3-design.md 4): twin of the web's `kept-records.ts`. Who wrote it, who locked it again and whether
//! both hold the same are joined in `drive/signed_records.rs` alone. Here the row is read into what those take, and
//! each answer goes through what the family says of the person (`group_rekeyed` is the same for version 1).

use crate::drive::record_signature::{
    record_signature_read, RecordSignature, ServedSignature, SignatureForm, WriterKind,
};
use crate::drive::row_verdict::{named_version, row_writer, signed_record, RowVerdict};
use crate::drive::signature_halves::{is_longer, SignatureHalves};
use crate::drive::signed_records::{
    kept_integrity, mixed_integrity, Asked, KeptForm, KeptOrigin, KeptProofs, KeptTrust, MixedRow,
    MixedTrust, OriginVerdicts, RekeyedRow, SignedVerdict, TrustedWriter,
};
use crate::groups::group_trust::{
    GroupIntegrity, GroupRekeyedVerdict, GroupVerdict, GroupWriterTrust, NamedPerson,
};
use crate::groups::group_verdicts::RecordStatement;
use crate::groups::rotation_records::ServedRekey;
use crate::primitives::signature_batch::{BatchProof, RecordWriter};
use crate::primitives::signatures::Integrity;
use std::cell::OnceCell;
use zeroize::Zeroizing;

/* A re-keyed record of a row, with the key epoch it is under. */
pub(crate) struct KeptRow<'a> {
    pub(crate) statement: &'a RecordStatement,
    pub(crate) key_epoch: u64,
    pub(crate) envelope: &'a [u8],
    pub(crate) rekey: &'a ServedRekey,
    pub(crate) rekeyer_id: Option<&'a str>,
}

/* The two people such a record names. */
pub(crate) struct Named {
    pub(crate) origin: NamedPerson,
    pub(crate) rekeyer: NamedPerson,
}

pub(crate) fn is_kept_in_version2(rekey: &ServedRekey) -> bool {
    is_longer(&rekey.signature) || rekey.origin.signature.as_deref().is_some_and(is_longer)
}

pub(crate) fn group_kept_integrity(
    row: KeptRow<'_>,
    node_key: Option<Zeroizing<Vec<u8>>>,
    Named { origin, rekeyer }: Named,
    halves: Option<&SignatureHalves>,
) -> GroupRekeyedVerdict {
    let people = Named { origin, rekeyer: rekeyer.into_rekeyer() };
    let proof = |signature: &[u8]| halves.and_then(|halves| halves.proof(signature));
    let change = row.rekey.signature.as_slice();
    // Whether the record holds what was written may hang on the change's half, so its writer's verdict does too.
    let both: Vec<&[u8]> =
        [Some(change), row.rekey.origin.signature.as_deref()].into_iter().flatten().collect();
    // What the Ed25519 halves say by themselves, once, where that is asked for.
    let (again, alone) = (node_key.clone(), OnceCell::new());
    let alone = || alone.get_or_init(|| verdicts(&people, joined(&row, again.clone(), &people, None)));
    let found = verdicts(&people, joined(&row, node_key, &people, Some(&proof)));
    GroupRekeyedVerdict {
        origin: found.origin.or_unasked(halves, &both, || alone().origin.verdict),
        rekeyer: found.rekeyer.or_unasked(halves, &[change], || alone().rekeyer.verdict),
        bound: found.bound,
    }
}

fn verdicts(people: &Named, found: OriginVerdicts) -> GroupRekeyedVerdict {
    GroupRekeyedVerdict {
        // What isn't bound to the present record says nothing of its writer, whoever they are.
        origin: match found.bound {
            Some(true) => said(&people.origin, found.origin),
            _ => GroupIntegrity { verdict: RowVerdict::from(found.origin).into(), via: None },
        },
        rekeyer: said(&people.rekeyer, found.rekeyer),
        bound: found.bound,
    }
}

fn said(person: &NamedPerson, verdict: SignedVerdict) -> GroupIntegrity {
    let just = |verdict| GroupIntegrity { verdict, via: None };
    match verdict {
        SignedVerdict::ByLink => return just(GroupVerdict::Unchecked),
        SignedVerdict::NewerApp => return just(GroupVerdict::NewerApp),
        _ if matches!(person.trust, GroupWriterTrust::Untold) => return just(GroupVerdict::Untold),
        _ => {}
    }
    // Somebody the reader has keys for is no stranger: the pair the row names isn't here.
    let missing = match verdict {
        SignedVerdict::Of(Integrity::UnknownSigner) => person.known().is_some(),
        SignedVerdict::Of(Integrity::BadSignature) => person.is_inconclusive(),
        _ => false,
    };
    person.version_two(|_| if missing { RowVerdict::Of(Integrity::Unchecked) } else { verdict.into() })
}

fn nothing(verdict: SignedVerdict) -> OriginVerdicts {
    OriginVerdicts { origin: verdict, rekeyer: verdict, bound: None }
}
const UNCHECKED: SignedVerdict = SignedVerdict::Of(Integrity::Unchecked);
const WRONG: SignedVerdict = SignedVerdict::Of(Integrity::BadSignature);

/* The pairs of somebody the reader knows, for a signature of version 2. */
fn pairs_of(user_id: Option<&str>, person: &NamedPerson) -> Option<TrustedWriter> {
    let (signer, keys) = person.known()?;
    keys?.writer(user_id?, signer.seen)
}

/*
 * The verdicts with one taken back: a signature that fails under a key version only the list gives says nothing of
 * whoever it names.
 */
fn held(
    found: OriginVerdicts,
    people: &Named,
    origin_version: Option<u64>,
    rekeyer_version: Option<u64>,
) -> OriginVerdicts {
    let told = |verdict, person: &NamedPerson, version| {
        let claimed = person.known().and_then(|(_, keys)| keys).is_some_and(|keys| keys.is_claimed(version));
        if verdict == WRONG && claimed {
            UNCHECKED
        } else {
            verdict
        }
    };
    OriginVerdicts {
        bound: found.bound,
        // What was swapped is wrong whoever wrote it.
        origin: match found.bound {
            Some(true) => told(found.origin, &people.origin, origin_version),
            _ => found.origin,
        },
        rekeyer: told(found.rekeyer, &people.rekeyer, rekeyer_version),
    }
}

type ProofOf<'a> = &'a dyn Fn(&[u8]) -> Option<BatchProof>;

/* `proof`: the half that goes with a signature; none for what the Ed25519 halves say by themselves. */
fn joined(
    row: &KeptRow<'_>,
    node_key: Option<Zeroizing<Vec<u8>>>,
    people: &Named,
    proof: Option<ProofOf<'_>>,
) -> OriginVerdicts {
    let Some(record) = signed_record(row.statement, row.envelope) else {
        return nothing(SignedVerdict::NewerApp);
    };
    let ServedRekey { origin, signature: rekey_signature } = row.rekey;
    // Moved, not copied: whoever takes it wipes it.
    let given = |key: Option<Zeroizing<Vec<u8>>>| key.map(|mut key| std::mem::take(&mut *key));
    let Some(signature) = origin.signature.clone() else { return nothing(UNCHECKED) };
    let signer_id = origin.signer_id.as_deref();
    if !is_longer(rekey_signature) {
        // Nobody's keys are asked about for a change of keys: it is no record a writer made, whoever signed it.
        let own = record_signature_read(signature.clone());
        let is_key_change = matches!(
            own,
            Ok(ServedSignature::V2 { signed: RecordSignature { form: SignatureForm::Rekeyed, .. } })
        );
        let version = if is_key_change { None } else { named_version(&signature) };
        let half = proof.and_then(|proof| proof(&signature));
        let asked = if proof.is_some() { Asked::Proof(half.as_ref()) } else { Asked::Not };
        let found = mixed_integrity(
            MixedRow {
                record,
                key_epoch: row.key_epoch,
                signature: Some(rekey_signature.clone()),
                origin_envelope: origin.envelope.clone(),
                origin_signer_id: origin.signer_id.clone(),
                origin_signature: signature,
                origin_key_envelope: origin.key_envelope.clone(),
            },
            asked,
            given(node_key),
            Some(MixedTrust {
                rekeyer: people.rekeyer.known().map(|(signer, _)| signer.clone()),
                origin: pairs_of(signer_id, &people.origin),
            }),
        );
        return held(found, people, version, None);
    }
    let wrong_change = OriginVerdicts { rekeyer: WRONG, ..nothing(UNCHECKED) };
    let read = |signature: &Vec<u8>| record_signature_read(signature.clone());
    let (Ok(by), Ok(own)) = (read(rekey_signature), read(&signature)) else { return wrong_change };
    if by == ServedSignature::Newer || own == ServedSignature::Newer {
        return nothing(SignedVerdict::NewerApp);
    }
    // It names the kept record's writer by their key version, which has to be the one that record says.
    let ServedSignature::V2 { signed: by } = by else { return wrong_change };
    let own = match own {
        ServedSignature::V2 { signed } => Some(signed),
        _ => None,
    };
    let Some(version) = by.origin_version.filter(|at| own.as_ref().is_none_or(|own| own.version == *at))
    else {
        return wrong_change;
    };
    let by_link = own.as_ref().is_some_and(|own| own.writer == WriterKind::Link);
    // Whose record it is, is nowhere any more, and the change names them: neither can be checked.
    if signer_id.is_none() && !by_link {
        return OriginVerdicts { origin: SignedVerdict::Of(Integrity::UnknownSigner), ..nothing(UNCHECKED) };
    }
    let writer = match &own {
        Some(own) => row_writer(own, signer_id),
        None => signer_id.map(|user_id| RecordWriter::Account {
            user_id: user_id.to_string(),
            key_version: version.into(),
        }),
    };
    let form = match own.as_ref().map(|own| own.form) {
        None => Some(KeptForm::VersionOne),
        Some(SignatureForm::Written) => Some(KeptForm::Written),
        Some(SignatureForm::Saved) => Some(KeptForm::Saved),
        Some(SignatureForm::Resealed) => Some(KeptForm::Resealed),
        Some(SignatureForm::Rekeyed) => None,
    };
    // Nor who locked it; or a change of keys is said to be somebody's work.
    let (Some(rekeyer), Some(writer), Some(form)) = (row_writer(&by, row.rekeyer_id), writer, form) else {
        return nothing(UNCHECKED);
    };
    let origin_trust = match &own {
        Some(_) => pairs_of(signer_id, &people.origin),
        None => people
            .origin
            .known()
            .and_then(|(signer, keys)| keys?.version_one(&writer, signer.seen, signer.only_version2.clone())),
    };
    let kept = RekeyedRow {
        record,
        writer: rekeyer,
        origin: KeptOrigin {
            writer,
            envelope: origin.envelope.clone(),
            signature: own.as_ref().map_or(signature, |own| own.signature.clone()),
            key_epoch: row.key_epoch,
            key_envelope: origin.key_envelope.clone(),
            held: by.held,
        },
        form,
        proofs: proof.map(|proof| KeptProofs {
            rekeyer: proof(&by.signature),
            origin: own.as_ref().and_then(|own| proof(&own.signature)),
        }),
        signature: Some(by.signature),
    };
    let trust = KeptTrust { rekeyer: pairs_of(row.rekeyer_id, &people.rekeyer), origin: origin_trust };
    held(
        kept_integrity(kept, given(node_key), Some(trust)),
        people,
        Some(version.into()),
        Some(by.version.into()),
    )
}
