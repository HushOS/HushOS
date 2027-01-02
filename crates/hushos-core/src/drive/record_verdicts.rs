//! Who wrote the records of a drive that is no family's, many in one call, and what a record's verdict lets a person
//! do with it, there and in a family folder ([`crate::AreaLedger::record_verdicts`]). The web's twins are
//! `driveVerify` and `personalJudge` in packages/crypto's `session.ts` and `formToSignAgain` in packages/drive's
//! `trust.ts`.

use crate::account::identity_v3::IdentityLink;
use crate::drive::row_verdict::{is_key_change, named_version, version_two_integrity, RowVerdict};
use crate::drive::signature_halves::{is_longer, is_unasked, signatures_of, word_on, SignatureHalves};
use crate::drive::signed_records::{Asked, TrustedWriter};
use crate::groups::group_trust::{GroupIntegrity, GroupVerdict};
use crate::groups::group_verdicts::{
    copy_prior, JudgedRecord, RecordReader, RecordStatement, RecordVerdict, ServedRecord,
};
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signature_batch::RecordWriter;
use crate::primitives::signatures::{metadata_integrity, version_integrity, Integrity, TrustedKeys};
use crate::trust::only_version2::only_version2_noted;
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

struct KnownPerson {
    trusted: TrustedKeys,
    keys: Option<PersonKeys>,
    /* Whether what the server says of their keys was given, or they are this account's own. */
    is_told: bool,
}

/* Everybody this account knows here, itself among them, by their id. */
pub(crate) struct Known {
    people: HashMap<String, KnownPerson>,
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
                let trusted = noted(person.keys, never);
                let is_told = served.is_some() || !person.links.is_empty();
                (id, KnownPerson { trusted, keys: PersonKeys::of_pin(&person.pin, pairs), is_told })
            })
            .collect();
        // Over whatever is said of this account.
        let own = PersonKeys::own(&reader.identities);
        let own = KnownPerson { trusted: reader.trusted(), keys: own, is_told: true };
        known.insert(reader.user_id.to_lowercase(), own);
        Known { people: known, halves }
    }

    fn record(&self, record: &ServedRecord) -> RecordVerdict {
        let [signature, _] = word_on(record, false).signatures();
        let found = self.verdict(&record.statement, &record.envelope, record.signer.as_deref(), signature);
        RecordVerdict::Signed { verdict: GroupIntegrity { verdict: found.into(), via: None } }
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
            return self.in_version_two(statement, envelope, id.as_deref(), signature);
        }
        let (trusted, envelope) = (known.map(|who| who.trusted.clone()), envelope.to_vec());
        let signature = signature.map(<[u8]>::to_vec);
        RowVerdict::Of(match statement {
            RecordStatement::Metadata { statement } => {
                metadata_integrity(trusted, statement.clone(), envelope, signature)
            }
            RecordStatement::Version { statement, .. } => {
                version_integrity(trusted, statement.clone(), envelope, signature)
            }
        })
    }

    /*
     * One that lacks nothing but its half, where nobody asked for that, is `Unasked`. Somebody whose keys weren't asked
     * for either, as in a list, is then checked by the Ed25519 key their pin has for the version it names: what fails
     * there is wrong whatever comes, and a version the pin hasn't heard of may come yet. The twin of `readFor`.
     */
    fn in_version_two(
        &self,
        statement: &RecordStatement,
        envelope: &[u8],
        user_id: Option<&str>,
        signature: &[u8],
    ) -> RowVerdict {
        let known = user_id.and_then(|id| Some((id, self.people.get(id)?)));
        let pair = known.and_then(|(id, who)| who.keys.as_ref()?.writer(id, who.trusted.seen));
        let read = |asked: Asked<'_>, by: Option<&TrustedWriter>| {
            version_two_integrity(statement, envelope, user_id, signature, asked, known.map(|_| by))
        };
        let proof = self.halves.as_ref().and_then(|halves| halves.proof(signature));
        let found = read(Asked::Proof(proof.as_ref()), pair.as_ref());
        // A key change speaks of itself, not of who wrote it, whatever comes.
        let is_open = found == RowVerdict::Of(Integrity::Unchecked) && !is_key_change(signature);
        let Some((id, who)) = known.filter(|_| is_open && is_unasked(self.halves.as_deref(), &[signature]))
        else {
            return found;
        };
        let by = if who.is_told {
            pair
        } else {
            let named = named_version(signature)
                .map(|key_version| RecordWriter::Account { user_id: id.to_string(), key_version });
            let keys = who.keys.as_ref().zip(named);
            let Some(pair) = keys.and_then(|(keys, by)| keys.version_one(&by, who.trusted.seen, vec![]))
            else {
                return RowVerdict::Unasked;
            };
            Some(pair)
        };
        match read(Asked::Not, by.as_ref()) {
            RowVerdict::Of(Integrity::BadSignature) => RowVerdict::Of(Integrity::BadSignature),
            RowVerdict::Of(Integrity::Unchecked) => found,
            _ => RowVerdict::Unasked,
        }
    }
}

/// Who wrote each of `records` in a drive that is no family's, in their order.
/// `reader` is this account, whatever `people` says of it, and `halves` what
/// the app was given of [`crate::signature_half_ids`]: a record in version 2
/// whose half the server left out is `Unchecked`, and one whose half nobody
/// asked for `Unasked`. Each is read by its own signature: a
/// key change here signs it again as the owner's device found it, so `rekey`
/// isn't looked at. With each comes what a file in content suite 4 is opened by
/// ([`crate::content_checked`]). In a family folder,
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
/// let found = drive_record_verdicts(reader.clone(), vec![], vec![record.clone()], None);
/// let verified = GroupIntegrity { verdict: GroupVerdict::Verified, via: None };
/// assert_eq!(found, [JudgedRecord { verdict: RecordVerdict::Signed { verdict: verified }, root: None }]);
/// // What signs it again judges it itself.
/// assert_eq!(record_prior(reader.clone(), vec![], record.clone(), None)?, Integrity::Verified);
/// assert_eq!(key_change_priors(reader, vec![], vec![record], None), [Integrity::Verified]);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn drive_record_verdicts(
    reader: RecordReader,
    people: Vec<DrivePerson>,
    records: Vec<ServedRecord>,
    halves: Option<Arc<SignatureHalves>>,
) -> Vec<JudgedRecord> {
    let known = Known::new(reader, people, halves);
    records.iter().map(|record| JudgedRecord::of(record, known.record(record))).collect()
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
    use GroupVerdict::{NewerApp, Unasked, Unchecked, Untold};
    matches!(verdict, Unchecked | Unasked | NewerApp | Untold)
}

/* Whether what this verdict on it goes by is signed in version 2, or after it. */
fn is_in_version2(record: &ServedRecord, verdict: &RecordVerdict) -> bool {
    let is_family = matches!(verdict, RecordVerdict::Rekeyed { .. });
    word_on(record, is_family).signatures().into_iter().flatten().any(is_longer)
}

/*
 * The acts. Each takes the record and what it is judged with, never a verdict: one made for a screen may rest on keys
 * that nothing is signed by (`Judge::signing`), and an app holds both.
 */

/// How something a person asks for (a rename, an earlier version put back)
/// signs a record of a drive that is no family's again: the prior for a
/// `*_reseal_sign` or `*_copy_sign` call. It is judged here, with what
/// [`drive_record_verdicts`] takes. A record nobody can be vouched for is
/// `Resealed`.
///
/// Refused ([`RECORD_UNSURE`]) where the record is signed in version 2, or
/// after it, and can't be told now, or a half it goes by isn't here, whoever
/// wrote it: re-sealed, it would keep the mark for good.
/// Opening and downloading never ask this. Nothing in a record says that its
/// folder is a family's, so there it is the caller who has to ask
/// [`crate::AreaLedger::record_prior`]; in a key change, [`key_change_priors`].
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn record_prior(
    reader: RecordReader,
    people: Vec<DrivePerson>,
    record: ServedRecord,
    halves: Option<Arc<SignatureHalves>>,
) -> CoreResult<Integrity> {
    let known = Known::new(reader, people, halves);
    asked_prior(&record, &known.record(&record), known.halves.as_deref())
}

/// How a key change of a drive that is no family's signs each of `records`
/// again, in their order. It ends somebody's access, so no record holds it up:
/// one that can't be told is `Resealed`, as where nobody can be vouched for.
/// So have whom to trust, and ask for the halves, before this.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn key_change_priors(
    reader: RecordReader,
    people: Vec<DrivePerson>,
    records: Vec<ServedRecord>,
    halves: Option<Arc<SignatureHalves>>,
) -> Vec<Integrity> {
    let known = Known::new(reader, people, halves);
    let halves = known.halves.as_deref();
    records.iter().map(|record| key_change_prior(record, &known.record(record), halves)).collect()
}

/*
 * Whether a half this verdict on it goes by isn't here, and so could still change what is said of its writer. Nothing a
 * person asks for signs the record again by it until then, whoever wrote it: a stranger's would read as one that was
 * looked at. A key change goes on as nobody's, and so does a version that isn't on its key's list (`VersionToRead::read`).
 */
pub(crate) fn lacks_half(
    record: &ServedRecord,
    verdict: &RecordVerdict,
    halves: Option<&SignatureHalves>,
) -> bool {
    let is_family = matches!(verdict, RecordVerdict::Rekeyed { .. });
    let none = SignatureHalves::default();
    !halves.unwrap_or(&none).missing(vec![record.clone()], is_family).is_empty()
}

/* What a person asks for, by a verdict that something may be signed by. */
pub(crate) fn asked_prior(
    record: &ServedRecord,
    verdict: &RecordVerdict,
    halves: Option<&SignatureHalves>,
) -> CoreResult<Integrity> {
    let is_unsure = is_in_version2(record, verdict) && is_untold(verdict.writer());
    if is_unsure || lacks_half(record, verdict, halves) {
        return Err(input(RECORD_UNSURE));
    }
    Ok(key_change_prior(record, verdict, halves))
}

/*
 * The same in a key change, which nothing holds up. While a half is missing nobody is vouched for, also where the
 * writer's own signature is good: the missing one is then that of whoever locked their record again, and could change
 * what is said of it.
 */
pub(crate) fn key_change_prior(
    record: &ServedRecord,
    verdict: &RecordVerdict,
    halves: Option<&SignatureHalves>,
) -> Integrity {
    if lacks_half(record, verdict, halves) {
        return Integrity::Resealed;
    }
    copy_prior(verdict.writer()).unwrap_or(Integrity::Resealed)
}

/*
 * How a copy out of a family folder signs it. Bytes that do not bind to the writer's record are re-sealed, never
 * vouched for. But one kept in version 2 that couldn't be told is refused, and so is one a half is missing of.
 */
pub(crate) fn family_copy_prior(
    record: &ServedRecord,
    verdict: &RecordVerdict,
    halves: Option<&SignatureHalves>,
) -> CoreResult<Integrity> {
    if lacks_half(record, verdict, halves) {
        return Err(input(RECORD_UNSURE));
    }
    let (said, in_version2) = (verdict.writer(), is_in_version2(record, verdict));
    if let RecordVerdict::Rekeyed { verdict } = verdict {
        if verdict.bound != Some(true) && !(in_version2 && is_untold(said)) {
            return Ok(Integrity::Resealed);
        }
    }
    copy_prior(said)
}
