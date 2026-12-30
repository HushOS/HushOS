//! Who wrote the records of a drive that is no family's, many in one call, and what a record's verdict lets a person
//! do with it, there and in a family folder ([`crate::AreaLedger::record_verdicts`]). The web's twins are
//! `driveVerify` and `personalJudge` in packages/crypto's `session.ts` and `formToSignAgain` in packages/drive's
//! `trust.ts`.

use crate::account::identity_v3::IdentityLink;
use crate::drive::row_verdict::{version_two_integrity, RowVerdict};
use crate::drive::signature_halves::{is_longer, signatures_of, word_on, SignatureHalves};
use crate::groups::group_trust::{GroupIntegrity, GroupVerdict};
use crate::groups::group_verdicts::{copy_prior, RecordReader, RecordStatement, RecordVerdict, ServedRecord};
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signatures::{metadata_integrity, version_integrity, Integrity, TrustedKeys};
use crate::trust::only_version2::{only_version2_keys, only_version2_noted};
use crate::trust::writer_keys::{pairs_of, PersonKeys, SignerPin};
use std::collections::HashMap;
use std::sync::Arc;

/// Somebody a record in a drive that is no family's names, as this account
/// knows them: the keys it trusts for them, their pin, and what the server
/// says of them (`POST /drive/workspaces/:id/writers`), which counts only as
/// far as the pin bears it out. Somebody without a pin is left out, and is an
/// unknown signer.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct DrivePerson {
    pub user_id: String,
    pub keys: TrustedKeys,
    pub pin: SignerPin,
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub ml_dsa_public_key: Option<String>,
    #[cfg_attr(feature = "uniffi", uniffi(default = []))]
    pub links: Vec<IdentityLink>,
}

/* Everybody this account knows here, itself among them, by their id. */
pub(crate) struct Known {
    people: HashMap<String, (TrustedKeys, Option<PersonKeys>)>,
    halves: Option<Arc<SignatureHalves>>,
}

impl Known {
    pub(crate) fn new(
        reader: RecordReader,
        people: Vec<DrivePerson>,
        halves: Option<Arc<SignatureHalves>>,
    ) -> Known {
        let noted = |mut trusted: TrustedKeys, never: Vec<Vec<String>>| {
            trusted.only_version2.extend(only_version2_noted(never));
            trusted
        };
        let mut known: HashMap<_, _> = people
            .into_iter()
            .map(|person| {
                let id = person.user_id.to_lowercase();
                let served = person.ml_dsa_public_key.as_deref();
                let pairs = pairs_of(&id, &person.pin, served, &person.links);
                // Of every pair that is told, whether or not the present one is.
                let never = vec![pairs.only_version2(), person.pin.keys.only_version2.clone()];
                (id, (noted(person.keys, never), PersonKeys::of_pin(&person.pin, pairs)))
            })
            .collect();
        // Over whatever is said of this account.
        let own = PersonKeys::own(&reader.identities);
        let never = only_version2_keys(&reader.identities);
        known.insert(reader.user_id.to_lowercase(), (noted(reader.keys, vec![never]), own));
        Known { people: known, halves }
    }

    /* A record's own signature, in whichever version it is. A change of keys beside it is not read here. */
    pub(crate) fn verdict(
        &self,
        statement: &RecordStatement,
        envelope: &[u8],
        signer: Option<&str>,
        signature: Option<&[u8]>,
    ) -> RowVerdict {
        let id = signer.map(str::to_lowercase);
        let known = id.as_ref().and_then(|id| self.people.get(id));
        if let Some(signature) = signature.filter(|signature| is_longer(signature)) {
            let proof = self.halves.as_ref().and_then(|halves| halves.proof(signature));
            let pairs = known.map(|(trusted, keys)| keys.as_ref()?.writer(id.as_deref()?, trusted.seen));
            let pairs = pairs.as_ref().map(Option::as_ref);
            return version_two_integrity(statement, envelope, id.as_deref(), signature, proof, pairs);
        }
        let (trusted, envelope) = (known.map(|(trusted, _)| trusted.clone()), envelope.to_vec());
        let signature = signature.map(<[u8]>::to_vec);
        RowVerdict::Of(match statement {
            RecordStatement::Metadata { statement } => {
                metadata_integrity(trusted, statement.clone(), envelope, signature)
            }
            RecordStatement::Version { statement } => {
                version_integrity(trusted, statement.clone(), envelope, signature)
            }
        })
    }
}

/// Who wrote each of `records` in a drive that is no family's, in their order.
/// `reader` is this account, whatever `people` says of it, and `halves` what
/// the app was given of [`crate::signature_half_ids`]: a record in version 2
/// whose half isn't there is unchecked. Each is read by its own signature: a
/// key change here signs it again as the owner's device found it, so `rekey`
/// isn't looked at. In a family folder,
/// [`crate::AreaLedger::record_verdicts`].
///
/// ```
/// use hushos_core::*;
/// let (seed, me) = (random_bytes(32)?, "00000001-abcd-4abc-8abc-abcdefabcdef".to_string());
/// let statement = MetadataStatement {
///     workspace_id: "80558a81-8dfc-8914-8447-0417b55e2ec5".into(),
///     node_id: "0e0e0e0e-0000-4000-8000-000000000002".into(), kind: NodeKind::File, metadata_version: 1,
/// };
/// let record = ServedRecord {
///     statement: RecordStatement::Metadata { statement: statement.clone() },
///     key_epoch: Some(1), envelope: b"sealed".to_vec(), signer: Some(me.clone()),
///     signature: Some(metadata_sign(seed.clone(), statement, b"sealed".to_vec())?), rekey: None,
/// };
/// let keys = TrustedKeys { current: signing_public_key(seed)?, retired: vec![], seen: false, only_version2: vec![] };
/// let reader = RecordReader { user_id: me, keys, identities: vec![] };
/// let found = drive_record_verdicts(reader, vec![], vec![record.clone()], None);
/// let verified = GroupIntegrity { verdict: GroupVerdict::Verified, via: None };
/// assert_eq!(found, [RecordVerdict::Signed { verdict: verified }]);
/// assert_eq!(record_prior(record, found[0].clone())?, Integrity::Verified);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn drive_record_verdicts(
    reader: RecordReader,
    people: Vec<DrivePerson>,
    records: Vec<ServedRecord>,
    halves: Option<Arc<SignatureHalves>>,
) -> Vec<RecordVerdict> {
    let known = Known::new(reader, people, halves);
    let verdict = |record: &ServedRecord| {
        let [signature, _] = word_on(record, false).signatures();
        let found = known.verdict(&record.statement, &record.envelope, record.signer.as_deref(), signature);
        RecordVerdict::Signed { verdict: GroupIntegrity { verdict: found.into(), via: None } }
    };
    records.iter().map(verdict).collect()
}

/// Whom each of `records` names in version 2, in their order, whose keys the
/// app asks the server for (`POST /drive/workspaces/:id/writers`): who signed
/// it, and who wrote it before a key change. Empty for a record in version 1.
/// As [`crate::signature_half_ids`] it goes by the records alone. Leave out
/// this account, and nobody else.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn version_two_people(records: Vec<ServedRecord>) -> Vec<Vec<String>> {
    let people = |record: &ServedRecord| {
        if !signatures_of(record).into_iter().flatten().any(is_longer) {
            return vec![];
        }
        let writer = record.rekey.as_ref().and_then(|rekey| rekey.origin.signer_id.as_ref());
        let mut named: Vec<String> = record.signer.iter().chain(writer).map(|id| id.to_lowercase()).collect();
        named.dedup();
        named
    };
    records.iter().map(people).collect()
}

/// Why a record that can't be told isn't signed again ([`record_prior`]).
pub const RECORD_UNSURE: &str = "HushOS couldn’t check who wrote this. Try again later.";

impl RecordVerdict {
    /* Who wrote it, whoever locked it again. */
    pub(crate) fn writer(&self) -> GroupVerdict {
        match self {
            RecordVerdict::Signed { verdict } => verdict.verdict,
            RecordVerdict::Rekeyed { verdict } => verdict.origin.verdict,
        }
    }
}

/* Whether a verdict is no word on the record at all. It may be had later. */
pub(crate) fn is_untold(verdict: GroupVerdict) -> bool {
    matches!(verdict, GroupVerdict::Unchecked | GroupVerdict::NewerApp | GroupVerdict::Untold)
}

/* Whether what this verdict on it goes by is signed in version 2, or after it. */
fn is_in_version2(record: &ServedRecord, verdict: &RecordVerdict) -> bool {
    let is_family = matches!(verdict, RecordVerdict::Rekeyed { .. });
    word_on(record, is_family).signatures().into_iter().flatten().any(is_longer)
}

/// How something a person asks for (a rename, a copy, an earlier version put
/// back) signs a record again that read as `verdict`: the prior for a
/// `*_copy_sign` or `*_reseal_sign` call. A record nobody can be vouched for
/// is `Resealed`.
///
/// Refused ([`RECORD_UNSURE`]) where the record is signed in version 2, or
/// after it, and can't be told now: re-sealed, it would keep the mark for good.
/// Opening and downloading never ask this. A copy out of a family folder is
/// [`crate::AreaLedger::copy_form`]'s to say, and a key change
/// [`key_change_prior`]'s.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn record_prior(record: ServedRecord, verdict: RecordVerdict) -> CoreResult<Integrity> {
    let said = verdict.writer();
    if is_in_version2(&record, &verdict) && is_untold(said) {
        return Err(input(RECORD_UNSURE));
    }
    Ok(match said {
        GroupVerdict::Verified => Integrity::Verified,
        GroupVerdict::Seen => Integrity::Seen,
        GroupVerdict::SavedFromLink => Integrity::SavedFromLink,
        _ => Integrity::Resealed,
    })
}

/// The same in a key change. One in version 2 that can't be told is `Resealed`
/// there, as where nobody can be vouched for. One in version 1 is as in a copy.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn key_change_prior(record: ServedRecord, verdict: RecordVerdict) -> CoreResult<Integrity> {
    let said = verdict.writer();
    if is_in_version2(&record, &verdict) && is_untold(said) {
        return Ok(Integrity::Resealed);
    }
    copy_prior(said)
}

/*
 * How a copy out of a family folder signs it. Bytes that do not bind to the writer's record are re-sealed, never
 * vouched for. But one kept in version 2 that couldn't be told is refused: that may be for want of a half.
 */
pub(crate) fn family_copy_prior(record: &ServedRecord, verdict: &RecordVerdict) -> CoreResult<Integrity> {
    let (said, in_version2) = (verdict.writer(), is_in_version2(record, verdict));
    if let RecordVerdict::Rekeyed { verdict } = verdict {
        if verdict.bound != Some(true) && !(in_version2 && is_untold(said)) {
            return Ok(Integrity::Resealed);
        }
    }
    copy_prior(said)
}
