//! The ML-DSA halves of version 2 signatures (docs/identity-v3-design.md 4), which no row brings: an app asks for them
//! apart (`POST /drive/workspaces/:id/signature-halves`), by [`signature_half_ids`] of the records in hand, and gives
//! the answer to [`SignatureHalves`], which every call that judges a record takes.

use crate::drive::record_signature::{record_signature_read, ServedSignature};
use crate::groups::group_verdicts::ServedRecord;
use crate::groups::rotation_records::ServedRekey;
use crate::primitives::bytes::decode;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signature_batch::{BatchPlace, BatchProof};
use crate::primitives::signatures::{digest, SIGNATURE_BYTES};
use crate::primitives::sizes::ML_DSA_87;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

/* More than version 1's, which is Ed25519 alone. One cut short is no longer than that, and is read as version 1. */
pub(crate) fn is_longer(signature: &[u8]) -> bool {
    signature.len() > SIGNATURE_BYTES
}

/* The SHA-256 of a signature's Ed25519 half, as the server has it; none for one in version 1, which has no other. */
fn half_id(signature: &[u8]) -> Option<String> {
    is_longer(signature).then(|| digest(&signature[signature.len() - SIGNATURE_BYTES..]))
}

/* A record's signatures: its own, a key change's over it, and the one its writer gave it before that. */
pub(crate) fn signatures_of(record: &ServedRecord) -> [Option<&[u8]>; 3] {
    let rekey = record.rekey.as_ref();
    [
        record.signature.as_deref(),
        rekey.map(|rekey| rekey.signature.as_slice()),
        rekey.and_then(|rekey| rekey.origin.signature.as_deref()),
    ]
}

/* What says who wrote a record, and so what its verdict needs the halves of. */
pub(crate) enum RecordWord<'a> {
    /* Its own signature. */
    Own(Option<&'a [u8]>),
    /* A key change's, over the record its writer signed. */
    Rekeyed(&'a ServedRekey),
}

/*
 * `is_family`: the record is in a family folder. A key change there keeps its writer's word, and the record's own
 * signature is then for older apps. In any other drive it signs each record again, and `rekey` says nothing.
 */
pub(crate) fn word_on(record: &ServedRecord, is_family: bool) -> RecordWord<'_> {
    match &record.rekey {
        Some(rekey) if is_family => RecordWord::Rekeyed(rekey),
        _ => RecordWord::Own(record.signature.as_deref()),
    }
}

impl<'a> RecordWord<'a> {
    pub(crate) fn signatures(self) -> [Option<&'a [u8]>; 2] {
        match self {
            RecordWord::Own(signature) => [signature, None],
            RecordWord::Rekeyed(rekey) => [Some(&rekey.signature), rekey.origin.signature.as_deref()],
        }
    }
}

/* Whether it is a signature of version 2, by its form: of nothing else is a half kept. */
pub(crate) fn has_half(signature: &[u8]) -> bool {
    matches!(record_signature_read(signature.to_vec()), Ok(ServedSignature::V2 { .. }))
}

/*
 * Whether what these signatures lack is only that nobody asked for their halves: one at least wasn't, and none was left
 * out of an answer. `halves` none: nothing was asked for.
 */
pub(crate) fn is_unasked(halves: Option<&SignatureHalves>, signatures: &[&[u8]]) -> bool {
    let ids = signatures.iter().copied().filter(|one| has_half(one)).filter_map(half_id).collect();
    let none = SignatureHalves::default();
    let states = halves.unwrap_or(&none).states(ids);
    states.contains(&HalfState::NotAsked) && !states.contains(&HalfState::LeftOut)
}

fn once(ids: impl Iterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    ids.filter(|id| seen.insert(id.clone())).collect()
}

/// What the halves of these records' signatures are asked for by, each once and
/// at most [`EvidenceLimits::halves_asked`] to a request. None for records in version 1, which have none.
///
/// It goes by the records and nothing else. Ask for all of them before anything
/// is said of any, whoever wrote it.
///
/// ```
/// use hushos_core::*;
/// let statement = MetadataStatement {
///     workspace_id: "80558a81-8dfc-8914-8447-0417b55e2ec5".into(),
///     node_id: "0e0e0e0e-0000-4000-8000-000000000002".into(), kind: NodeKind::File, metadata_version: 1,
/// };
/// let record = ServedRecord {
///     statement: RecordStatement::Metadata { statement }, key_epoch: Some(1), envelope: vec![1; 80],
///     signer: None, signature: Some(vec![7; 64]), rekey: None,
/// };
/// assert!(signature_half_ids(vec![record]).is_empty());
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn signature_half_ids(records: Vec<ServedRecord>) -> Vec<String> {
    once(records.iter().flat_map(signatures_of).flatten().filter_map(half_id))
}

/// How an app asks for what version 2 records are judged with, the same on
/// every client (`packages/drive`'s `evidence.ts`, `record-writers.ts` and
/// `act-wait.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct EvidenceLimits {
    /// The most halves one request asks for.
    pub halves_asked: u32,
    /// The most records one request for people's keys names.
    pub records_asked: u32,
    /// The most items an act over many asks about together.
    pub items_together: u32,
    /// How long an act waits for the answers about those, all of them.
    pub longest_wait_ms: u32,
    /// How often a request that fails is sent in all, and how long after the
    /// first time.
    pub tries: u32,
    pub once_more_after_ms: u32,
}

/// ```
/// assert_eq!(hushos_core::evidence_limits().halves_asked, 64);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn evidence_limits() -> EvidenceLimits {
    EvidenceLimits {
        halves_asked: 64,
        records_asked: 64,
        items_together: 128,
        longest_wait_ms: 10_000,
        tries: 2,
        once_more_after_ms: 1000,
    }
}

/// What there is of one half.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum HalfState {
    Here,
    /// The server answered, and the half was not in it, or was garbled on its
    /// way. That isn't the same as a record without one: it may come yet.
    LeftOut,
    /// Not asked for, or no answer came.
    NotAsked,
}

/// The ML-DSA halves one act asked for, for the calls that judge its records.
/// Each is held under the signature it goes with, and is checked over the
/// record's own statement wherever it is used, so one given in for a record is
/// never another's. An act makes one, asks for all it needs, gives each answer
/// in and drops it at its end: nothing is kept for the next.
///
/// ```
/// use hushos_core::*;
/// let halves = SignatureHalves::new();
/// let id = base64url_encode(vec![1; 32]);
/// assert_eq!(halves.states(vec![id.clone()]), [HalfState::NotAsked]);
/// halves.add(vec![id.clone()], r#"{"batches":[],"records":[]}"#.into())?;
/// assert_eq!(halves.states(vec![id]), [HalfState::LeftOut]);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[derive(Debug, Default)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct SignatureHalves {
    /* None: asked for, and left out. */
    held: Mutex<HashMap<String, Option<Half>>>,
}

#[derive(Debug, Clone)]
struct Half {
    /* The batch's, shared by all of its records. */
    signature: Arc<Vec<u8>>,
    place: BatchPlace,
}

/* Each entry is read by itself, so that one garbled on its way takes no other with it. */
#[derive(serde::Deserialize)]
struct Answer {
    batches: Vec<Value>,
    records: Vec<Value>,
}
#[derive(serde::Deserialize)]
struct Batch {
    count: u64,
    signature: String,
}
#[derive(serde::Deserialize)]
struct Record {
    id: String,
    batch: u64,
    index: u64,
    path: String,
}

/* How many records a batch is over, and its signature. */
type Over = (u32, Arc<Vec<u8>>);

fn over_of(batch: Value) -> Option<Over> {
    let Batch { count, signature } = serde_json::from_value(batch).ok()?;
    let signature = decode("signature", &signature, Some(ML_DSA_87.signature)).ok()?;
    Some((u32::try_from(count).ok()?, Arc::new(signature)))
}

/* The half of a record by its id, if what is served can be one by its form: whether it holds is for the check to say. */
fn half_of(record: Value, batches: &[Option<Over>]) -> Option<(String, Half)> {
    let Record { id, batch, index, path } = serde_json::from_value(record).ok()?;
    let (count, signature) = batches.get(usize::try_from(batch).ok()?)?.clone()?;
    let index = u32::try_from(index).ok()?;
    // One alone in its batch has no path.
    let path = if path.is_empty() { vec![] } else { decode("path", &path, None).ok()? };
    let place = BatchPlace { count, index, path };
    place.is_one().then_some((id, Half { signature, place }))
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl SignatureHalves {
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new() -> Arc<SignatureHalves> {
        Arc::new(SignatureHalves::default())
    }

    /// Takes in the server's answer, as it came, to a request for `asked`. What
    /// it has beside that is left, and one that is garbled counts as left out,
    /// alone. Refused when the answer can't be read, and then nothing is
    /// changed: those are still not asked.
    pub fn add(&self, asked: Vec<String>, answer: String) -> CoreResult<()> {
        let answer: Answer = serde_json::from_str(&answer).map_err(|_| input("Invalid signature halves."))?;
        let batches: Vec<_> = answer.batches.into_iter().map(over_of).collect();
        let mut came: HashMap<String, Half> =
            answer.records.into_iter().filter_map(|record| half_of(record, &batches)).collect();
        let mut held = self.held();
        for id in once(asked.into_iter()) {
            let half = came.remove(id.as_str());
            // One that is here stays, whatever another answer says of it.
            let at = held.entry(id).or_default();
            *at = at.take().or(half);
        }
        Ok(())
    }

    /// What there is of each of these ([`signature_half_ids`]).
    pub fn states(&self, ids: Vec<String>) -> Vec<HalfState> {
        let held = self.held();
        let state = |id: &String| match held.get(id) {
            Some(Some(_)) => HalfState::Here,
            Some(None) => HalfState::LeftOut,
            None => HalfState::NotAsked,
        };
        ids.iter().map(state).collect()
    }

    /// The halves the verdicts on these records need and don't have. While
    /// there are any, whatever a person does with several of them ends before a
    /// verdict says anything, whoever wrote them. `is_family`: they are in a
    /// family folder, where a key change keeps the word of a record's writer
    /// and its own signature is for older apps.
    pub fn missing(&self, records: Vec<ServedRecord>, is_family: bool) -> Vec<String> {
        let needed = records.iter().flat_map(|record| {
            word_on(record, is_family).signatures().into_iter().flatten().filter(|one| has_half(one))
        });
        let ids = once(needed.filter_map(half_id));
        let states = self.states(ids.clone());
        ids.into_iter().zip(states).filter(|(_, at)| *at != HalfState::Here).map(|(id, _)| id).collect()
    }
}

impl SignatureHalves {
    fn held(&self) -> MutexGuard<'_, HashMap<String, Option<Half>>> {
        self.held.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /* The half that goes with a signature of a row, whole or its Ed25519 half alone. */
    pub(crate) fn proof(&self, signature: &[u8]) -> Option<BatchProof> {
        let from = signature.len().checked_sub(SIGNATURE_BYTES)?;
        let half = self.held().get(&digest(&signature[from..]))?.clone()?;
        Some(BatchProof { signature: half.signature.to_vec(), place: half.place })
    }
}
