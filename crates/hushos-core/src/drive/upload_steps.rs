//! What an upload in content suite 4 does next: which parts are sent, when the signature goes along, and what each answer
//! of the server means. Both phones go by this one table; the calls, the clock and the words on the screen are theirs.
//!
//! The server knows the hash of a part before it gives the address, and takes a part only with that hash. The request
//! that brings the last hash brings the version's signature too, and **from then on the file can be published without the
//! app**. So [`UploadProgress::next`] keeps one hash back until the app says that nothing speaks against it any more, and
//! an upload that is given up is over only once the server said so.
//!
//! One request at a time for each upload, and the parts beside it. Every answer goes through [`UploadProgress::answered`],
//! also one that came too late to matter, and so does none at all.

use crate::drive::content_root::hash;
use crate::drive::signed_records::RecordForm;
use crate::drive::upload_sealing::{UploadRecord, UploadSealer};
use crate::primitives::bytes::{decode, encode};
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signature_batch::{batch_sign, RecordWriter};
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, MutexGuard};

/// The most parts one request names (`MAX_PART_URLS_PER_REQUEST`).
pub const PARTS_AT_ONCE: usize = 64;
/* As many answers in a row that bring an upload no further: then it has failed for now. */
const MOST_TRIES: u32 = 10;
/* The longest wait between two of them, in seconds, where the server names none. */
const LONGEST_WAIT: u32 = 300;

/// A header that the PUT of a part has to carry, exactly as it is here.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PartHeader {
    pub name: String,
    pub value: String,
}

/// An address for a part, as the server answers it and, checked, as the part is sent to it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct AddressedPart {
    /// From 1, as a file store counts: the part's index and one.
    pub part_number: u64,
    /// The bytes the PUT has, no more and no fewer.
    pub length: u64,
    pub url: String,
    /// When the address stops working, as the server says it (`urlExpiresAt`).
    pub expires_at: String,
    /// All of them, and none besides. None at all is right too, for a server whose store checks nothing.
    pub headers: Vec<PartHeader>,
}

/// Hashes the server has, of parts that follow one another.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct HashRun {
    /// The first part's number, from 1.
    pub from: u64,
    /// Base64url, 32 bytes for each part.
    pub hashes: String,
}

/// Which request was answered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum UploadRequest {
    Begin,
    Addresses,
    State,
    Complete,
    Cancel,
}

/// A refusal, with what it says beside its code. In a batch each file has its own.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct UploadRefusal {
    pub code: String,
    /// The HTTP status. 409 for a file of a batch, whose own refusal has none.
    pub status: u16,
    pub retry_in_seconds: Option<u32>,
    /// `data.status` or `data.upload` of a conflict: how the upload stands.
    pub upload: Option<String>,
    /// `data.conflicted`.
    pub conflicted: bool,
    /// Whether it came with `data.keptUntil`.
    pub kept: bool,
    /// `data.contentRoot` of a refused signature.
    pub root: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum UploadAnswer {
    /// None came, or one that says nothing: no network, a time-out, a server in trouble without a word of its own.
    Missing,
    /// To a begin or to a request for addresses.
    Addresses {
        parts: Vec<AddressedPart>,
    },
    State {
        /// `upload.status`.
        status: String,
        /// `signed`; false where it is left out.
        is_signed: bool,
        hashes: Vec<HashRun>,
        /// The numbers of the parts the store has.
        stored: Vec<u64>,
    },
    Completed,
    Cancelled,
    Refused {
        refusal: UploadRefusal,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum UploadStep {
    /// Ask [`UploadProgress::next`].
    Go,
    /// Send these parts, each to its address with its headers, and say of each what came of it
    /// ([`UploadProgress::stored`], [`UploadProgress::not_stored`]).
    Put {
        parts: Vec<AddressedPart>,
    },
    /// Seal the first of these parts. As each has its hash, ask again.
    Seal {
        indexes: Vec<u64>,
    },
    /// Ask for the addresses of these, after so many seconds: save their hashes ([`UploadSealer::keep_hashes`]), then send
    /// [`UploadSealer::asks`]. `sign`: the version's signature goes along ([`UploadSealer::record_to_publish`]), and
    /// **before it does, the app's own note that the file may be there from now on.** An upload that isn't begun yet asks
    /// with its begin.
    Ask {
        indexes: Vec<u64>,
        sign: bool,
        after: u32,
    },
    /// All that is left needs the signature: whatever can still say no is asked now, and the keys are needed. Then
    /// `next(true)`.
    ReadyToSign,
    /// Parts are on their way, and there is nothing else to do.
    Wait,
    /// The same request again, word for word, after so many seconds.
    Repeat {
        after: u32,
    },
    /// Ask how the upload stands, after so many seconds.
    AskState {
        after: u32,
    },
    /// Sign with the account's keys as they are now: get those first, then `next(true)`.
    SignAgain,
    /// Finish it, after so many seconds. Also for one that finished: the answer has its file. `name`: whether a name record
    /// may go along; the server didn't take the one it had.
    Complete {
        after: u32,
        name: bool,
    },
    /// It can't go on: let go of it at the server. What that is answered says what becomes of the file. Without an upload
    /// id there is nothing there to let go of: that is as good as [`UploadAnswer::Cancelled`].
    Cancel,
    /// It is over at the server and is no file: anew, with new ids and a new sealer, and at most once by itself.
    StartOver,
    /// It is over, and may have become a file before: look for its version. Where it isn't there, somebody may have deleted
    /// it for good since, and a deleted file never comes back by itself: whether it is sent again is for the person to say.
    /// One that was given up is never sent again, and a file that is found after all is said to be there.
    LookForFile,
    /// The file or its folder changed meanwhile. All of it is at the server: it needs new keys and a new signature, over
    /// the same bytes, and nothing is sent twice.
    Conflicted,
    /// All of it is at the server and waits for what the refusal's code says: for a yes to those who can open the folder
    /// now, for the folder to come back, for a pause to end. Then it is completed.
    Kept,
    Done,
    /// The refusal's own words are for the person. Then `next`, which lets go of what is still there: **a signed upload
    /// that is only forgotten can become a file.** Where it was the begin there is nothing yet, and what its code asks for
    /// may be done (wait for a key change, say who can open the folder) and the same sealer begun with again.
    Refused,
    /// It was given up, and is no file. There is nothing left to do.
    Ended,
    /// It has failed for now, and nothing is lost: the same upload may go on later, with a new [`UploadProgress`] and
    /// from its state. Also where the app has to sign in or be updated first, or changes to the folder are paused.
    Later,
}

/// The version's signature as the last request for addresses, or the begin of a file of one part, carries it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct UploadSignature {
    /// `versionSignature`, Base64url.
    pub signature: String,
    /// The one batch of `halves.batches`, of a single record: its `signature`, Base64url. `count` is 1.
    pub batch: String,
    /// The one of `halves.records`: its `id`, Base64url. `batch` and `index` are 0, and `path` is empty.
    pub id: String,
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl UploadRecord {
    /// Both halves, for this version alone. Many versions signed together take [`UploadRecord::sign`] and
    /// [`UploadRecord::statement`].
    pub fn sign_alone(
        &self,
        signing_seed: Vec<u8>,
        ml_dsa_seed: Vec<u8>,
        form: RecordForm,
        writer: RecordWriter,
    ) -> CoreResult<UploadSignature> {
        let ml_dsa_seed = zeroize::Zeroizing::new(ml_dsa_seed);
        let signature = self.sign(signing_seed, form.clone(), writer.clone())?;
        let statement = self.statement(form, writer.clone())?;
        let batch = batch_sign(writer, ml_dsa_seed.to_vec(), vec![statement])?;
        Ok(UploadSignature {
            id: encode(&hash(&signature)),
            signature: encode(&signature),
            batch: encode(&batch.signature),
        })
    }
}

/// One upload on its way: what the server has of it, as far as its answers say.
///
/// ```
/// use hushos_core::*;
/// let upload = UploadSealer::new(UploadFile {
///     workspace_id: "11111111-1111-4111-8111-111111111111".into(),
///     object_id: "44444444-4444-4444-8444-444444444444".into(),
///     plaintext_size: 5, thumbnail: None, part_hashes: None,
/// })?;
/// let progress = UploadProgress::new(upload.clone(), false, vec![]);
/// assert_eq!(progress.next(false, 64), UploadStep::Seal { indexes: vec![0] });
/// let sealed = upload.part(0, b"hello".to_vec())?;
/// // Its one hash is also its last.
/// assert_eq!(progress.next(false, 64), UploadStep::ReadyToSign);
/// assert_eq!(progress.next(true, 64), UploadStep::Ask { indexes: vec![0], sign: true, after: 0 });
///
/// let address = AddressedPart {
///     part_number: 1, length: sealed.len() as u64, url: "https://store.example/part".into(),
///     expires_at: "2027-01-01T00:00:00.000Z".into(), headers: vec![],
/// };
/// let step = progress.answered(UploadRequest::Begin, UploadAnswer::Addresses { parts: vec![address.clone()] })?;
/// assert_eq!(step, UploadStep::Put { parts: vec![address] });
/// assert_eq!(progress.next(true, 64), UploadStep::Wait);
/// progress.stored(0);
/// assert_eq!(progress.next(true, 64), UploadStep::Complete { after: 0, name: true });
/// assert_eq!(progress.answered(UploadRequest::Complete, UploadAnswer::Completed)?, UploadStep::Done);
/// # Ok::<(), CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct UploadProgress {
    upload: Arc<UploadSealer>,
    state: Mutex<Progress>,
}

#[derive(Default)]
struct Progress {
    /* By index: the parts whose hash the server has, those the store has, and those on their way there. */
    hashed: BTreeSet<u64>,
    stored: BTreeSet<u64>,
    under_way: BTreeSet<u64>,
    /* Those of `stored` that got there since the state was last asked for: its answer may be older than they are. */
    since_asked: BTreeSet<u64>,
    /* Parts whose sealed bytes the device has no more. */
    lost: BTreeSet<u64>,
    signed: bool,
    /* A signature went out, whatever was answered: the file may be there. */
    may_be_there: bool,
    /* No address is given any more. */
    expired: bool,
    /* The server took the upload and not the name record sent with its end. */
    nameless: bool,
    /* Given up, by the person or by a refusal: nothing is sent of it any more, and it never starts over. */
    ending: bool,
    /* And it is over, or never was there. */
    over: bool,
    /* Answers in a row that brought it no further. */
    tries: u32,
    /* The furthest it ever got. A store that loses a part again and again brings it no further. */
    furthest: usize,
}

impl Progress {
    /* As long as the server says, or twice as long as the last time. */
    fn after(&self, said: Option<u32>) -> u32 {
        said.unwrap_or_else(|| (1 << self.tries.min(9)).min(LONGEST_WAIT))
    }

    /* One more answer that brought nothing, or that is enough of them. */
    fn again(&mut self, step: impl FnOnce(&Self) -> UploadStep) -> UploadStep {
        self.tries += 1;
        if self.tries >= MOST_TRIES {
            return UploadStep::Later;
        }
        step(self)
    }

    /* What went wrong before doesn't count against its cancel. */
    fn give_up(&mut self) {
        if !self.ending {
            (self.ending, self.tries) = (true, 0);
        }
    }

    /* Kept at the server, for any of several reasons: its completion, asked for again, says which. */
    fn waits(&mut self) -> UploadStep {
        if self.ending {
            return UploadStep::Cancel;
        }
        self.again(|state| state.complete(0))
    }

    fn complete(&self, after: u32) -> UploadStep {
        UploadStep::Complete { after, name: !self.nameless }
    }

    /* Whether it is further than it ever was. */
    fn moved(&mut self) -> bool {
        let now = self.hashed.len() + self.stored.len() + usize::from(self.signed);
        let further = now > self.furthest;
        if further {
            (self.furthest, self.tries) = (now, 0);
        }
        further
    }

    /* What an answer comes to, once it is known whether the upload is still wanted. */
    fn settled(&mut self, request: UploadRequest, step: UploadStep) -> UploadStep {
        use UploadRequest::*;
        use UploadStep as Step;
        let step = match (request, step) {
            // A begin that wasn't answered yet has no id to ask about or to let go of, and nothing of it was sent.
            (Begin, Step::Cancel | Step::AskState { .. }) => Step::StartOver,
            (_, step) => step,
        };
        if !self.ending {
            if step == Step::Refused {
                self.give_up();
                self.over = matches!(request, Begin | Cancel);
            }
            return step;
        }
        match (request, step) {
            // A completion goes out now only where the server said that it is finishing or has finished already.
            (_, step @ (Step::Done | Step::LookForFile | Step::Complete { .. })) => step,
            (Cancel, step @ (Step::Repeat { .. } | Step::Later)) => step,
            (_, Step::StartOver)
            | (Begin, Step::Refused | Step::Repeat { .. } | Step::Later)
            | (Cancel, Step::Refused) => {
                self.over = true;
                Step::Ended
            }
            _ => Step::Cancel,
        }
    }

    fn refused(
        &mut self,
        upload: &UploadSealer,
        request: UploadRequest,
        refusal: &UploadRefusal,
    ) -> UploadStep {
        use UploadRequest::*;
        let UploadRefusal { code, status, retry_in_seconds, upload: stands, conflicted, kept, root } =
            refusal;
        let own_root = root.as_ref().is_some_and(|root| upload.root().as_ref() == Some(root));
        let ask = |state: &Progress| UploadStep::AskState { after: state.after(None) };
        match code.as_str() {
            // The session's, or the app's own version: of the upload it says nothing.
            _ if matches!(status, 401 | 426) => UploadStep::Later,
            _ if *status >= 500 || *status == 429 || code == "unavailable" => {
                self.again(|state| UploadStep::Repeat { after: state.after(*retry_in_seconds) })
            }
            "conflict" if *conflicted => UploadStep::Conflicted,
            // A family manager's pause: it lifts, and nothing ended.
            "held" if request != Begin && !kept => UploadStep::Later,
            _ if *kept => UploadStep::Kept,
            "conflict" if request != Begin => match stands.as_deref() {
                Some("completed") => self.again(|state| state.complete(0)),
                Some("completing") => self.again(|state| state.complete(state.after(None))),
                Some("conflicted") => self.waits(),
                Some("aborted") => UploadStep::StartOver,
                _ => self.again(ask),
            },
            "start-over" => UploadStep::StartOver,
            "hash-changed" => UploadStep::Cancel,
            "parts-due" | "signature-due" if self.expired => UploadStep::Cancel,
            "parts-due" | "signature-due" => self.again(ask),
            // Over the same parts: the keys changed since. Over others: the state says which.
            "bad-signature" if own_root => self.again(|_| UploadStep::SignAgain),
            "bad-signature" if root.is_some() => self.again(ask),
            // The name record sent with its end, and not the upload, which goes on without it.
            "bad-signature" | "invalid" if request == Complete && !self.nameless && !self.ending => {
                self.nameless = true;
                self.complete(0)
            }
            // Nothing of it was sent: the answer with its addresses never came.
            "expired" if request == Begin => UploadStep::StartOver,
            // The time of a signed one ends nothing but its addresses.
            "expired" if self.may_be_there && !self.expired => {
                self.expired = true;
                self.again(|_| UploadStep::AskState { after: 0 })
            }
            "expired" => UploadStep::Cancel,
            // Gone, or theirs to see no more. One they began can still be let go of, and that answer says which.
            "not-found" if matches!(request, Addresses | State | Complete) => UploadStep::Cancel,
            // Whoever began an open one may let go of it, whatever else they may do. So it was over before this.
            "not-found" | "forbidden" if request == Cancel && self.may_be_there => UploadStep::LookForFile,
            "not-found" if request == Cancel => UploadStep::StartOver,
            _ => UploadStep::Refused,
        }
    }

    fn addressed(&mut self, upload: &UploadSealer, mut parts: Vec<AddressedPart>) -> CoreResult<UploadStep> {
        for part in &parts {
            upload.check_address(part)?;
        }
        let count = upload.layout().chunk_count;
        // One that got there meanwhile, or is on its way, isn't sent beside itself.
        parts.retain(|part| {
            let index = part.part_number - 1;
            self.hashed.insert(index);
            !self.stored.contains(&index) && self.under_way.insert(index)
        });
        // The server takes the last hash with the signature alone.
        self.signed |= self.hashed.len() as u64 == count;
        self.may_be_there |= self.signed;
        if !self.moved() {
            // Addresses again for parts that had some: as often as any answer that brings nothing.
            self.tries += 1;
        }
        Ok(if parts.is_empty() { UploadStep::Go } else { UploadStep::Put { parts } })
    }

    fn stands(
        &mut self,
        upload: &UploadSealer,
        status: &str,
        signed: bool,
        runs: &[HashRun],
        stored: &[u64],
    ) -> CoreResult<UploadStep> {
        match status {
            "open" => {}
            "completed" => return Ok(self.again(|state| state.complete(0))),
            "completing" => return Ok(self.again(|state| state.complete(state.after(None)))),
            "conflicted" => return Ok(self.waits()),
            "aborted" => return Ok(UploadStep::StartOver),
            _ => return Ok(UploadStep::Refused),
        }
        let count = upload.layout().chunk_count;
        let index = |number: u64| {
            number.checked_sub(1).filter(|index| *index < count).ok_or_else(|| input("Invalid part number."))
        };
        let mut hashed = BTreeSet::new();
        for HashRun { from, hashes } in runs {
            let hashes = decode("hashes", hashes, None)?;
            let (hashes, rest) = hashes.as_chunks::<32>();
            if !rest.is_empty() {
                return Err(input("Invalid hashes."));
            }
            for (number, hash) in (*from..).zip(hashes) {
                let index = index(number)?;
                // Another content than this device sealed: it can never be signed.
                if upload.hash_of(index).is_some_and(|own| own != *hash) {
                    return Ok(UploadStep::Cancel);
                }
                hashed.insert(index);
            }
        }
        let mut stored = stored.iter().map(|number| index(*number)).collect::<CoreResult<BTreeSet<_>>>()?;
        stored.extend(&self.since_asked);
        self.under_way.retain(|index| !stored.contains(index));
        // What is missing gets no address any more, but one that is under way may still arrive.
        if self.expired && !(signed && (stored.len() + self.under_way.len()) as u64 == count) {
            return Ok(UploadStep::Cancel);
        }
        self.may_be_there |= signed;
        (self.hashed, self.stored, self.signed) = (hashed, stored, signed);
        self.moved();
        Ok(UploadStep::Go)
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl UploadProgress {
    /// Of an upload that wasn't begun yet, or that goes on after the app ended: then its state is asked for first.
    /// `may_be_there`: whether a signature was ever sent for it, from the app's own note. `under_way`: the indexes of parts
    /// the system goes on sending without the app.
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(upload: Arc<UploadSealer>, may_be_there: bool, under_way: Vec<u64>) -> Arc<Self> {
        let under_way = under_way.into_iter().collect();
        let state = Mutex::new(Progress { may_be_there, under_way, ..Progress::default() });
        Arc::new(UploadProgress { upload, state })
    }

    /// What to do with what is known now. `may_sign`: whether everything that can still say no was asked and said yes, and
    /// the keys are there. Without it the upload goes on as far as it can: every hash but one. `most`: how many parts the
    /// request that would be sent now may name: [`PARTS_AT_ONCE`], and 4 in a batch's begin (`BATCH_PART_URLS`).
    pub fn next(&self, may_sign: bool, most: u32) -> UploadStep {
        let count = self.upload.layout().chunk_count;
        let unhashed = self.upload.unhashed();
        let mut state = self.lock();
        if state.over {
            return UploadStep::Ended;
        }
        if state.tries >= MOST_TRIES {
            return UploadStep::Later;
        }
        if state.ending {
            return UploadStep::Cancel;
        }
        if state.signed && state.stored.len() as u64 == count {
            return state.complete(0);
        }
        // What has to be sealed yet: once it is signed, only for what the store lacks.
        let due: Vec<u64> =
            unhashed.iter().copied().filter(|index| !state.signed || !state.stored.contains(index)).collect();
        let sent = |index: &u64| state.stored.contains(index) || state.under_way.contains(index);
        let lost = !self.upload.seals_again() && !state.lost.iter().all(sent);
        if lost || (!due.is_empty() && !self.upload.seals()) {
            return UploadStep::Cancel;
        }
        let mut ready: Vec<u64> = (0..count)
            .filter(|index| !sent(index) && unhashed.binary_search(index).is_err())
            .take((most as usize).clamp(1, PARTS_AT_ONCE))
            .collect();
        let known = state.hashed.len() + ready.iter().filter(|index| !state.hashed.contains(index)).count();
        let last = !state.signed && known as u64 == count;
        // The server may have a hash that this device lost: until it is sealed again, there is no root to sign.
        let sign = last && unhashed.is_empty();
        if last && !(sign && may_sign) {
            // One hash is kept back. With every hash there already, a request without the signature is refused.
            match ready.iter().rposition(|index| !state.hashed.contains(index)) {
                Some(at) => drop(ready.remove(at)),
                None => ready.clear(),
            }
        } else if sign && ready.is_empty() {
            // A signature comes with a hash: one that is there already does.
            ready.push(count - 1);
        }
        if !ready.is_empty() {
            let after = if state.tries == 0 { 0 } else { state.after(None) };
            state.may_be_there |= sign && may_sign;
            return UploadStep::Ask { indexes: ready, sign: sign && may_sign, after };
        }
        if !due.is_empty() {
            return UploadStep::Seal { indexes: due.into_iter().take(PARTS_AT_ONCE).collect() };
        }
        if sign {
            return UploadStep::ReadyToSign;
        }
        UploadStep::Wait
    }

    /// The store took part `index`.
    pub fn stored(&self, index: u64) {
        if index >= self.upload.layout().chunk_count {
            return;
        }
        let mut state = self.lock();
        state.under_way.remove(&index);
        state.stored.insert(index);
        state.since_asked.insert(index);
        state.moved();
    }

    /// The store didn't take it, or nobody knows: it needs an address again. That is the way for one that ran out (403),
    /// for bytes that arrived damaged (400), and for a line that broke.
    pub fn not_stored(&self, index: u64) {
        self.lock().under_way.remove(&index);
    }

    /// The sealed bytes of part `index` aren't on this device any more. A *recorded* upload seals the part again, to the
    /// same bytes. One that seals each part once can't, and is let go of unless the store has them.
    pub fn bytes_lost(&self, index: u64) {
        self.lock().lost.insert(index);
    }

    /// It is given up: somebody pressed Cancel, or the file to send changed or is gone. Nothing of it is asked for or sent
    /// from here on, and `next` says what is left to do: a step that the app still has in hand isn't taken any more. With a
    /// request out its answer says so instead, a begin's most of all: only that one names the upload. The app keeps its own
    /// note of this until [`UploadStep::Ended`] or [`UploadStep::Done`]: it may have become the file before it could be
    /// stopped.
    pub fn give_up(&self) {
        self.lock().give_up();
    }

    /// What an answer means. An error is for an answer that no server of ours gives to this app, and `next` lets go of the
    /// upload then: [`crate::CoreError::UnknownSuite`] where a part needs a header this app doesn't know.
    pub fn answered(&self, request: UploadRequest, answer: UploadAnswer) -> CoreResult<UploadStep> {
        // One lock from here to the step: whoever gives it up does so before this answer or after it.
        let mut state = self.lock();
        let meant = match answer {
            UploadAnswer::Missing => Ok(state.again(|state| UploadStep::Repeat { after: state.after(None) })),
            UploadAnswer::Addresses { parts } => state.addressed(&self.upload, parts),
            UploadAnswer::State { status, is_signed, hashes, stored } => {
                state.stands(&self.upload, &status, is_signed, &hashes, &stored)
            }
            UploadAnswer::Completed => Ok(UploadStep::Done),
            UploadAnswer::Cancelled => Ok(UploadStep::StartOver),
            UploadAnswer::Refused { refusal } => Ok(state.refused(&self.upload, request, &refusal)),
        };
        if meant.is_err() {
            state.give_up();
        }
        let step = state.settled(request, meant?);
        if matches!(step, UploadStep::AskState { .. }) {
            state.since_asked.clear();
        }
        Ok(step)
    }
}

impl UploadProgress {
    fn lock(&self) -> MutexGuard<'_, Progress> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::upload_sealing::tests::{hashed_upload, resumed_without, seal_as};
    use crate::primitives::error::CoreError;
    use std::collections::BTreeMap;
    use std::hash::{BuildHasher as _, Hasher as _};
    use UploadStep::*;

    fn no(code: &str) -> UploadRefusal {
        UploadRefusal { code: code.into(), status: 409, ..Default::default() }
    }
    fn refused(code: &str) -> UploadAnswer {
        UploadAnswer::Refused { refusal: no(code) }
    }
    fn stands(upload: &str) -> UploadAnswer {
        UploadAnswer::Refused { refusal: UploadRefusal { upload: Some(upload.into()), ..no("conflict") } }
    }
    fn state(is_signed: bool, hashes: Vec<HashRun>, stored: Vec<u64>) -> UploadAnswer {
        UploadAnswer::State { status: "open".into(), is_signed, hashes, stored }
    }
    /* The hashes of all of an upload's parts, in one run. */
    fn every_hash(upload: &UploadSealer) -> Vec<HashRun> {
        let hashes = (0..upload.layout().chunk_count).flat_map(|index| upload.hash_of(index).unwrap());
        vec![HashRun { from: 1, hashes: encode(&hashes.collect::<Vec<_>>()) }]
    }
    fn fresh(upload: &Arc<UploadSealer>) -> Arc<UploadProgress> {
        UploadProgress::new(upload.clone(), false, vec![])
    }
    /* An address as a server gives it for a part of this upload. */
    fn address(upload: &UploadSealer, index: u64) -> AddressedPart {
        let layout = upload.layout();
        let behind = (layout.chunk_count - 1) * ((8 << 20) + 16);
        let length =
            if index + 1 == layout.chunk_count { layout.ciphertext_size - behind } else { (8 << 20) + 16 };
        AddressedPart {
            part_number: index + 1,
            length,
            url: format!("https://store.example/{index}"),
            expires_at: "2027-01-01T00:00:00.000Z".into(),
            headers: vec![],
        }
    }
    fn addresses(upload: &UploadSealer, indexes: &[u64]) -> UploadAnswer {
        UploadAnswer::Addresses { parts: indexes.iter().map(|index| address(upload, *index)).collect() }
    }

    /* What the person may do there. */
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Access {
        Writes,
        /* A family manager paused it. */
        Held,
        Views,
        None,
    }

    /* A request as it goes out. `sign`: with a signature, by the keys of that number. */
    #[derive(Debug, Clone, PartialEq)]
    struct Sent {
        request: UploadRequest,
        indexes: Vec<u64>,
        sign: Option<u32>,
        name: bool,
    }

    /*
     * The server with one upload, answering as ours does: begins and parts as `beginUpload` and `takeParts`, the state as
     * `signedState`, the end as `completeUpload` with `startCompleting` and `settleCompletion`, the cancel as
     * `abortRefusal`, and the worker as `finishUploads` and `expireUploads`.
     */
    struct Server {
        upload: Arc<UploadSealer>,
        count: u64,
        /* Begun in a batch, with who may open the folder. */
        batch: bool,
        /* A new file: an upload of it that is let go of leaves nothing behind, and is not found from then on. */
        new_file: bool,
        begun: bool,
        /* Its id was heard. */
        known: bool,
        status: &'static str,
        hashes: BTreeMap<u64, [u8; 32]>,
        stored: BTreeSet<u64>,
        /* The store knows nothing of it any more. */
        lost: bool,
        signed: bool,
        expired: bool,
        access: Access,
        /* The number of the account's keys. */
        keys: u32,
        /* What came between: new keys for the folder, others who can open it, the folder in the Trash. */
        rekeyed: bool,
        opened: bool,
        trashed: bool,
        /* What it was kept for, each time it was. */
        kept_for: BTreeSet<&'static str>,
        /* It refuses the name record that comes with the end. */
        bad_name: bool,
        /* A new version held to the folder its file is in. */
        pinned: bool,
    }
    impl Server {
        fn whole(&self) -> bool {
            !self.lost && self.stored.len() as u64 == self.count
        }
        fn over(&self) -> bool {
            matches!(self.status, "completed" | "aborted")
        }
        /* `requireUploadAccess`. */
        fn shut(&self) -> Option<UploadAnswer> {
            let gone = !self.begun || (self.status == "aborted" && self.new_file);
            match self.access {
                _ if gone => Some(refused("not-found")),
                Access::None => Some(refused("not-found")),
                Access::Views => Some(refused("forbidden")),
                _ => None,
            }
        }
        fn begin(&mut self, Sent { indexes, sign, .. }: &Sent) -> UploadAnswer {
            if self.batch && indexes.len() > 4 {
                return refused("invalid");
            }
            match self.access {
                Access::Writes => {}
                Access::Held => return refused("held"),
                Access::Views => return refused("forbidden"),
                Access::None => return refused("not-found"),
            }
            if self.begun && self.status == "open" {
                return if self.expired { refused("expired") } else { self.take(indexes, *sign) };
            }
            if self.begun && self.batch {
                return addresses(&self.upload, &[]);
            }
            // Its ids are free again once nothing is left of it. What begins then is another upload, for an app that knows
            // this one too late to matter: no address of it is ever heard.
            if self.begun && (self.known || !(self.status == "aborted" && self.new_file)) {
                return refused("conflict");
            }
            if self.rekeyed {
                return refused("stale");
            }
            if self.trashed {
                return refused(if self.new_file { "parent-trashed" } else { "trashed" });
            }
            if self.batch && self.opened {
                return refused("audience-changed");
            }
            (self.begun, self.status, self.signed, self.expired) = (true, "open", false, false);
            self.hashes.clear();
            self.stored.clear();
            let answer = self.take(indexes, *sign);
            // All of it or nothing: a begin whose signature is refused leaves no upload.
            self.begun = matches!(answer, UploadAnswer::Addresses { .. });
            answer
        }
        fn add(&mut self, Sent { indexes, sign, .. }: &Sent) -> UploadAnswer {
            match self.status {
                _ if self.shut().is_some() => self.shut().unwrap(),
                _ if self.access == Access::Held => refused("held"),
                "open" if self.expired => refused("expired"),
                "open" => self.take(indexes, *sign),
                ended => stands(ended),
            }
        }
        fn take(&mut self, indexes: &[u64], sign: Option<u32>) -> UploadAnswer {
            let mut hashes = self.hashes.clone();
            for index in indexes {
                let own = self.upload.hash_of(*index).unwrap();
                if *hashes.entry(*index).or_insert(own) != own {
                    return refused("hash-changed");
                }
            }
            if (hashes.len() as u64) < self.count {
                if sign.is_some() {
                    return refused("parts-due");
                }
            } else if !self.signed {
                match sign {
                    None => return refused("signature-due"),
                    Some(keys) if keys != self.keys => {
                        let root = self.upload.root();
                        let refusal = UploadRefusal { status: 400, root, ..no("bad-signature") };
                        return UploadAnswer::Refused { refusal };
                    }
                    Some(_) => self.signed = true,
                }
            }
            self.hashes = hashes;
            addresses(&self.upload, indexes)
        }
        fn state(&mut self) -> UploadAnswer {
            if let Some(no) = self.shut() {
                return no;
            }
            if self.status == "open" && self.lost {
                self.status = "aborted";
                return refused("start-over");
            }
            if self.status != "open" {
                let status = self.status.into();
                return UploadAnswer::State { status, is_signed: false, hashes: vec![], stored: vec![] };
            }
            let run = |(index, hash): (&u64, &[u8; 32])| HashRun { from: index + 1, hashes: encode(hash) };
            let stored = self.stored.iter().map(|index| index + 1).collect();
            state(self.signed, self.hashes.iter().map(run).collect(), stored)
        }
        /* `hangs`: the store takes so long that no answer comes, and the end is settled later. */
        fn complete(&mut self, name: bool, hangs: bool) -> UploadAnswer {
            if let Some(no) = self.shut() {
                return no;
            }
            if self.status == "open" && self.lost {
                self.status = "aborted";
                return refused("start-over");
            }
            if self.status == "open" && !self.whole() {
                return refused("parts-due");
            }
            match self.status {
                _ if self.access == Access::Held => return refused("held"),
                "completed" => return UploadAnswer::Completed,
                "aborted" => return refused("conflict"),
                "conflicted" if !self.batch => return conflicted(false),
                "conflicted" if self.expired => return refused("expired"),
                "open" if !self.signed => {
                    return refused(if self.expired { "expired" } else { "signature-due" })
                }
                "open" if name && self.bad_name => {
                    let refusal = UploadRefusal { status: 400, ..no("bad-signature") };
                    return UploadAnswer::Refused { refusal };
                }
                _ => self.status = "completing",
            }
            if hangs {
                UploadAnswer::Missing
            } else {
                self.settle()
            }
        }
        fn settle(&mut self) -> UploadAnswer {
            let mut ends = |status, answer| {
                self.status = status;
                answer
            };
            if !(!self.lost && self.stored.len() as u64 == self.count) {
                return ends("aborted", refused("start-over"));
            }
            let kept = |code: &str| UploadRefusal { kept: true, ..no(code) };
            // Kept, it has a time of its own, from the first time it was.
            self.expired &= !self.kept_for.is_empty();
            let mut keeps = |why, refusal| {
                self.kept_for.insert(why);
                ends("conflicted", UploadAnswer::Refused { refusal })
            };
            match self.access {
                Access::Writes => {}
                Access::Held if self.batch => return keeps("held", kept("held")),
                Access::Held => return ends("aborted", refused("held")),
                Access::Views => return ends("aborted", refused("forbidden")),
                Access::None => return ends("aborted", refused("not-found")),
            }
            if self.trashed && self.batch {
                return keeps("trash", kept("parent-trashed"));
            }
            if self.trashed && self.new_file {
                return ends("aborted", refused("parent-trashed"));
            }
            if self.rekeyed || (self.trashed && self.pinned) {
                return keeps("changed", UploadRefusal { conflicted: true, ..kept("conflict") });
            }
            if self.opened && self.batch {
                return keeps("audience", kept("audience-changed"));
            }
            ends("completed", UploadAnswer::Completed)
        }
        /* Whoever began one may let go of it while there is something to let go of. Of any other they hear as an editor. */
        fn cancel(&mut self) -> UploadAnswer {
            let gone = !self.begun || (self.status == "aborted" && self.new_file);
            match (self.status, self.access) {
                _ if gone => refused("not-found"),
                ("open" | "conflicted", _) => {
                    self.status = "aborted";
                    UploadAnswer::Cancelled
                }
                (_, Access::None) => refused("not-found"),
                (_, Access::Views) => refused("forbidden"),
                ("aborted", _) => UploadAnswer::Cancelled,
                (finishing, _) => stands(finishing),
            }
        }
        /* The jobs, by the hour. */
        fn works(&mut self) {
            match self.status {
                _ if !self.begun => {}
                "open" if self.expired && self.signed && !self.batch => drop(self.settle()),
                "open" | "conflicted" if self.expired => self.status = "aborted",
                // Of a batch, and not whole: it waits for its app, unless that can't end it or it was kept before.
                "completing"
                    if self.batch
                        && !(self.whole() || self.expired || self.access == Access::None)
                        && self.kept_for.is_empty() => {}
                "completing" => drop(self.settle()),
                _ => {}
            }
        }
        fn answers(&mut self, sent: &Sent, hangs: bool) -> UploadAnswer {
            match sent.request {
                UploadRequest::Begin => self.begin(sent),
                UploadRequest::Addresses => self.add(sent),
                UploadRequest::State => self.state(),
                UploadRequest::Complete => self.complete(sent.name, hangs),
                UploadRequest::Cancel => self.cancel(),
            }
        }
    }
    fn conflicted(kept: bool) -> UploadAnswer {
        UploadAnswer::Refused { refusal: UploadRefusal { conflicted: true, kept, ..no("conflict") } }
    }

    /* A part on its way: whether the store took it, once that is known. */
    type Flight = (u64, Option<bool>);

    /* One device with one upload. `luck(n)`: true once in n times, and never when nothing goes wrong. */
    struct Device<'a> {
        server: Server,
        progress: Arc<UploadProgress>,
        /* The app's own notes, which outlive it: the server's id, that it may be there, that it is given up. */
        has_id: bool,
        noted: bool,
        given_up: bool,
        may_sign: bool,
        keys: u32,
        flights: Vec<Flight>,
        /* Sent, and no longer waited for: what may still come in there. */
        late: Vec<Sent>,
        /* The parts this progress was told of, by the store or in a state, that the store still has. */
        told: BTreeSet<u64>,
        /* The parts whose sealed bytes this device lost. */
        gone: BTreeSet<u64>,
        /* The server said that it is finishing or finished. */
        finishing: bool,
        luck: &'a mut dyn FnMut(u64) -> bool,
    }
    impl Device<'_> {
        fn restarts(&mut self) {
            // The system goes on sending for it, or nobody hears any more what becomes of them.
            let under_way: Vec<_> = self.flights.iter().map(|(index, _)| *index).collect();
            let goes_on = (self.luck)(2);
            if !goes_on {
                for (index, _) in std::mem::take(&mut self.flights) {
                    if (self.luck)(2) {
                        self.lands(index);
                    }
                }
            }
            let under_way = if goes_on { under_way } else { vec![] };
            if (self.luck)(6) {
                let index = (0..self.server.count).find(|_| (self.luck)(3)).unwrap_or(0);
                self.gone.extend(Some(index).filter(|index| !under_way.contains(index)));
            }
            self.progress = UploadProgress::new(self.server.upload.clone(), self.noted, under_way);
            self.gone.iter().for_each(|index| self.progress.bytes_lost(*index));
            if self.given_up {
                self.progress.give_up();
            }
            (self.may_sign, self.finishing) = (false, false);
            self.told.clear();
        }
        fn lands(&mut self, index: u64) -> bool {
            let server = &mut self.server;
            let takes = !server.lost && !server.over() && server.begun;
            if takes {
                server.stored.insert(index);
            }
            takes
        }
        /* Whatever goes on beside the requests: parts land and are heard of, and the world changes. */
        fn time_passes(&mut self) {
            for (index, came) in std::mem::take(&mut self.flights) {
                let came = match came {
                    None if (self.luck)(3) => None,
                    None => Some(!(self.luck)(9) && self.lands(index)),
                    heard => heard,
                };
                match came {
                    Some(true) if !(self.luck)(3) => {
                        self.progress.stored(index);
                        self.told.extend(Some(index).filter(|index| self.server.stored.contains(index)));
                    }
                    Some(false) if !(self.luck)(3) => self.progress.not_stored(index),
                    _ => self.flights.push((index, came)),
                }
            }
            if !self.late.is_empty() && (self.luck)(4) {
                let sent = self.late.remove(0);
                let _ = self.server.answers(&sent, false);
            }
            let server = &mut self.server;
            server.expired |= (self.luck)(200);
            server.lost |= !server.over() && (self.luck)(4000);
            server.rekeyed |= (self.luck)(400);
            server.opened |= (self.luck)(400);
            server.trashed = if server.trashed { !(self.luck)(20) } else { (self.luck)(400) };
            server.keys += u32::from((self.luck)(300));
            server.access = match server.access {
                Access::Writes if (self.luck)(400) => Access::Held,
                Access::Writes if (self.luck)(400) => Access::Views,
                Access::Writes if (self.luck)(400) => Access::None,
                Access::Held if (self.luck)(20) => Access::Writes,
                as_it_was => as_it_was,
            };
            if !server.over() && (self.luck)(200) {
                let gone = server.stored.pop_last();
                self.told.retain(|index| Some(*index) != gone);
            }
            if (self.luck)(40) {
                server.works();
            }
        }
        fn gives_up(&mut self) {
            if (self.luck)(120) {
                self.progress.give_up();
                self.given_up = true;
            }
        }

        fn asks(&mut self, sent: &Sent) -> UploadAnswer {
            use UploadRequest::*;
            assert_eq!(sent.request == Begin, !self.has_id, "{sent:?}");
            assert!(!self.given_up || matches!(sent.request, Cancel | Complete), "{sent:?}, though given up");
            assert!(
                sent.request != Complete || !self.given_up || self.finishing,
                "finished, though given up"
            );
            let whole = self.told.len() as u64 == self.server.count && !self.server.lost;
            let wanted =
                !self.given_up && self.server.access == Access::Writes && self.server.status == "open";
            assert!(
                !(sent.request == Cancel && wanted && whole && self.server.signed),
                "let go of, though whole"
            );
            let arrives = !(self.luck)(9);
            let mut answer = UploadAnswer::Missing;
            if arrives {
                let hangs = (self.luck)(9);
                answer = self.server.answers(sent, hangs);
            } else if (self.luck)(2) {
                self.late.push(sent.clone());
            }
            self.time_passes();
            self.gives_up();
            if (self.luck)(9) {
                answer = UploadAnswer::Missing;
            } else if (self.luck)(300) {
                answer = UploadAnswer::Refused { refusal: UploadRefusal { status: 401, ..no("signed-out") } };
            }
            let code = match &answer {
                UploadAnswer::Refused { refusal } => refusal.code.as_str(),
                _ => "",
            };
            assert_ne!(code, "invalid", "a request that no server of ours takes: {sent:?}");
            let asked = matches!(sent.request, Begin | Addresses);
            assert!(
                !(asked && code == "signature-due" && self.late.is_empty()),
                "asked without its signature"
            );
            match &answer {
                UploadAnswer::Addresses { .. } => (self.has_id, self.server.known) = (true, true),
                UploadAnswer::State { status, stored, .. } => {
                    self.finishing |= status.starts_with("complet");
                    let there = stored.iter().map(|number| number - 1);
                    self.told.extend(there.filter(|index| self.server.stored.contains(index)));
                }
                UploadAnswer::Refused { refusal } => {
                    self.finishing |=
                        refusal.upload.as_ref().is_some_and(|status| status.starts_with("complet"));
                }
                _ => {}
            }
            answer
        }

        /* To its end: how that is, and in how many steps. `seal`: seals a part again. */
        fn uploads(&mut self, seal: impl Fn(u64)) -> (UploadStep, usize) {
            let mut step = if self.has_id { AskState { after: 0 } } else { Go };
            let mut last = None;
            for steps in 1.. {
                assert!(steps < 100 * self.server.count as usize + 3000, "it never ends: {step:?}");
                self.time_passes();
                if (self.luck)(200) {
                    self.restarts();
                    step = if self.has_id && !self.given_up { AskState { after: 0 } } else { Go };
                }
                let before = self.given_up;
                self.gives_up();
                if self.given_up && !before {
                    step = Go;
                }
                let most = if self.server.batch && !self.has_id { 4 } else { PARTS_AT_ONCE };
                let mut sent =
                    Sent { request: UploadRequest::Cancel, indexes: vec![], sign: None, name: false };
                match step {
                    Go => {
                        step = self.progress.next(self.may_sign, most as u32);
                        assert!(before || !self.given_up || matches!(step, Cancel | Ended), "{step:?}");
                        assert!(step != Wait || !self.flights.is_empty(), "waits for nothing");
                        continue;
                    }
                    Refused => {
                        self.given_up = true;
                        step = Go;
                        continue;
                    }
                    ReadyToSign | SignAgain => {
                        assert!(step == SignAgain || !self.may_sign);
                        (self.may_sign, self.keys) = (true, self.server.keys);
                        step = Go;
                        continue;
                    }
                    Seal { indexes } => {
                        seal(indexes[0]);
                        step = Go;
                        continue;
                    }
                    Wait => {
                        step = Go;
                        continue;
                    }
                    Put { parts } => {
                        assert!(!self.given_up, "sent, though given up");
                        for part in parts {
                            let index = part.part_number - 1;
                            assert!(self.flights.iter().all(|(other, _)| *other != index), "beside itself");
                            assert!(!self.told.contains(&index), "sent again, though the store has it");
                            let sendable = self.server.upload.seals_again() || !self.gone.contains(&index);
                            assert!(sendable, "its bytes are gone");
                            self.flights.push((index, None));
                        }
                        step = Go;
                        continue;
                    }
                    Cancel if !self.has_id => {
                        step =
                            self.progress.answered(UploadRequest::Cancel, UploadAnswer::Cancelled).unwrap();
                        continue;
                    }
                    Ask { indexes, sign, .. } => {
                        assert!(!sign || self.may_sign, "signed before the app said yes");
                        assert!(!indexes.is_empty() && indexes.len() <= most);
                        self.noted |= sign;
                        sent.request =
                            if self.has_id { UploadRequest::Addresses } else { UploadRequest::Begin };
                        (sent.indexes, sent.sign) = (indexes, sign.then_some(self.keys));
                    }
                    Repeat { .. } => sent = last.take().unwrap(),
                    AskState { .. } => sent.request = UploadRequest::State,
                    Complete { name, .. } => (sent.request, sent.name) = (UploadRequest::Complete, name),
                    Cancel => {}
                    // The next day.
                    Later if (self.luck)(2) => {
                        self.restarts();
                        step = if self.has_id && !self.given_up { AskState { after: 0 } } else { Go };
                        continue;
                    }
                    Done | StartOver | LookForFile | Conflicted | Kept | Ended | Later => {
                        return (step, steps)
                    }
                }
                let answer = self.asks(&sent);
                step = self.progress.answered(sent.request, answer).unwrap();
                last = Some(sent);
            }
            unreachable!()
        }

        /* Whatever is still on its way comes in, and the server's jobs run until nothing is left for them. */
        fn days_later(&mut self) {
            for sent in std::mem::take(&mut self.late) {
                let _ = self.server.answers(&sent, false);
            }
            for (index, came) in std::mem::take(&mut self.flights) {
                if came.is_none() {
                    self.lands(index);
                }
            }
            self.server.expired = true;
            self.server.works();
        }
    }

    fn device<'a>(
        upload: &Arc<UploadSealer>,
        (batch, new_file, bad_name, pinned): (bool, bool, bool, bool),
        luck: &'a mut dyn FnMut(u64) -> bool,
    ) -> Device<'a> {
        let server = Server {
            upload: upload.clone(),
            count: upload.layout().chunk_count,
            batch,
            new_file,
            begun: false,
            known: false,
            status: "open",
            hashes: BTreeMap::new(),
            stored: BTreeSet::new(),
            lost: false,
            signed: false,
            expired: false,
            access: Access::Writes,
            keys: 0,
            rekeyed: false,
            opened: false,
            trashed: false,
            kept_for: BTreeSet::new(),
            bad_name,
            pinned: pinned && !new_file && !batch,
        };
        Device {
            server,
            progress: fresh(upload),
            has_id: false,
            noted: false,
            given_up: false,
            may_sign: false,
            keys: 0,
            flights: vec![],
            late: vec![],
            told: BTreeSet::new(),
            gone: BTreeSet::new(),
            finishing: false,
            luck,
        }
    }
    /* As after the app ended, with two hashes in three at the server, those of `whole`, and some of their parts. */
    fn goes_on(device: &mut Device, whole: &UploadSealer) {
        let server = &mut device.server;
        for index in (0..server.count).filter(|index| index % 3 != 1) {
            server.hashes.insert(index, whole.hash_of(index).unwrap());
        }
        server.stored = server.hashes.keys().copied().filter(|index| index % 2 == 0).collect();
        server.signed = server.hashes.len() as u64 == server.count;
        (server.begun, server.known) = (true, true);
        (device.has_id, device.noted) = (true, server.signed);
        device.progress = UploadProgress::new(server.upload.clone(), device.noted, vec![]);
    }

    #[test]
    fn an_undisturbed_upload_asks_no_more_than_it_has_to() {
        for (least, resumed) in
            [1, 2, 3, 4, 5, 63, 64, 65, 66, 129, 300].into_iter().flat_map(|n| [(n, false), (n, true)])
        {
            for batch in [false, true] {
                let upload = hashed_upload(least);
                let count = upload.layout().chunk_count;
                let mut luck = |_| false;
                let mut device = device(&upload, (batch, true, false, false), &mut luck);
                if resumed {
                    goes_on(&mut device, &upload);
                }
                let (step, steps) = device.uploads(|_| unreachable!());
                let Server { status, signed, .. } = device.server;
                assert_eq!((step, status, signed), (Done, "completed", true), "{count} parts");
                // Two steps and one for the answer for each 64 parts, and a few at the end.
                assert!(steps <= 3 * count.div_ceil(64) as usize + 15, "{steps} steps for {count} parts");
            }
        }
    }

    /* Answers that never come or come late, parts that land whenever they do or get lost, an app that ends, time that
     * runs out, new keys, somebody who presses Cancel at any moment or loses the folder: it comes to an end, and what is
     * said then is so and stays so. */
    #[test]
    fn a_disturbed_upload_ends_and_what_it_says_is_so() {
        let seed = std::collections::hash_map::RandomState::new().build_hasher().finish();
        let uploads: Vec<_> = (1..=9).chain([120]).map(hashed_upload).collect();
        let mut ends = BTreeMap::new();
        for round in 0..20_000 {
            *ends.entry(disturbed(&uploads, seed, round)).or_insert(0) += 1;
        }
        let often = |step: &str, least| ends.get(step).is_some_and(|times| *times > least);
        let all = ["StartOver", "Ended", "LookForFile", "Conflicted", "Kept", "Later"];
        assert!(often("Done", 8_000) && all.iter().all(|step| often(step, 20)), "{ends:?}, {seed}");
    }
    fn disturbed(uploads: &[Arc<UploadSealer>], seed: u64, round: u64) -> String {
        let mut x = seed.wrapping_add(round.wrapping_mul(0x9e37_79b9_7f4a_7c15)) | 1;
        let mut luck = |of: u64| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 20).is_multiple_of(of)
        };
        let kind = (luck(2), luck(2), luck(20), luck(2));
        if round % 10 == 1 {
            // The app lost the hash of a part, and maybe the server has it.
            let (whole, upload) = resumed_without(3 + round % 4, round % 3, luck(2));
            let mut device = device(&upload, kind, &mut luck);
            goes_on(&mut device, &whole);
            let step = device.uploads(|index| seal_as(&whole, &upload, index)).0;
            return so(step, device, seed, round);
        }
        let whole = &uploads[if round.is_multiple_of(50) { 9 } else { round as usize % 9 }];
        let mut device = device(whole, kind, &mut luck);
        if round.is_multiple_of(2) {
            goes_on(&mut device, whole);
        }
        let step = device.uploads(|_| unreachable!()).0;
        so(step, device, seed, round)
    }
    /* Whether what an upload came to is so, now and once everything is settled. */
    fn so(step: UploadStep, mut device: Device, seed: u64, round: u64) -> String {
        let (before, given_up) = (device.server.status, device.given_up);
        let (kept_for, signed) = (device.server.kept_for.clone(), device.server.signed);
        let whole = device.server.whole();
        // Over at the server by then, and not only once its time ran out: until that it holds the person's space. One the
        // app has no id of can't be let go of.
        let over = !device.has_id || before == "aborted";
        device.days_later();
        let there = device.server.status == "completed";
        let so = match step {
            Done => before == "completed" && signed && whole,
            StartOver => !given_up && over && !there,
            Ended => given_up && over && !there,
            // Looked for now, and never there later if it isn't now.
            LookForFile => (before == "completed") == there,
            Conflicted => !given_up && kept_for.contains("changed"),
            Kept => !given_up && kept_for.iter().any(|why| *why != "changed"),
            _ => step == Later,
        };
        assert!(
            so,
            "{step:?}, {before}, then there: {there}, given up: {given_up}: seed {seed}, round {round}"
        );
        format!("{step:?}")
    }

    /* A signature that went out counts from there, whether its answer came or not. */
    #[test]
    fn what_was_signed_is_looked_for_before_it_is_sent_anew() {
        let upload = hashed_upload(1);
        for (may_sign, step) in [(true, LookForFile), (false, StartOver)] {
            let progress = fresh(&upload);
            assert_eq!(matches!(progress.next(may_sign, 64), Ask { sign: true, .. }), may_sign);
            progress.answered(UploadRequest::Addresses, UploadAnswer::Missing).unwrap();
            assert_eq!(progress.answered(UploadRequest::Cancel, refused("not-found")).unwrap(), step);
        }
    }

    #[test]
    fn each_refusal_leads_to_what_mends_it() {
        use UploadRequest::*;
        let with = |refusal| UploadAnswer::Refused { refusal };
        let root = |root: Option<String>| with(UploadRefusal { root, status: 400, ..no("bad-signature") });
        let trouble =
            |status, retry_in_seconds| with(UploadRefusal { status, retry_in_seconds, ..no("unavailable") });
        let conflicted = UploadRefusal { conflicted: true, kept: true, ..no("conflict") };
        let upload = hashed_upload(3);
        let own = upload.root();
        let ask = AskState { after: 2 };
        let complete = |after| UploadStep::Complete { after, name: true };
        for (request, answer, before, since) in [
            // Whether a signature was ever sent: `before` it was not, `since` it was.
            (Addresses, UploadAnswer::Missing, Repeat { after: 2 }, Repeat { after: 2 }),
            (Complete, trouble(503, Some(900)), Repeat { after: 900 }, Repeat { after: 900 }),
            (Addresses, trouble(429, None), Repeat { after: 2 }, Repeat { after: 2 }),
            // A file of a batch: its own refusal has no status.
            (Begin, trouble(409, Some(60)), Repeat { after: 60 }, Repeat { after: 60 }),
            (State, with(UploadRefusal { status: 401, ..no("signed-out") }), Later, Later),
            (Addresses, with(UploadRefusal { status: 426, ..no("unsupported") }), Later, Later),
            (Addresses, refused("held"), Later, Later),
            (Begin, refused("held"), Refused, Refused),
            (Addresses, refused("parts-due"), ask.clone(), ask.clone()),
            (Complete, refused("parts-due"), ask.clone(), ask.clone()),
            (Addresses, refused("signature-due"), ask.clone(), ask.clone()),
            (Addresses, refused("hash-changed"), UploadStep::Cancel, UploadStep::Cancel),
            (Addresses, root(own), SignAgain, SignAgain),
            (Addresses, root(Some("another".into())), ask.clone(), ask.clone()),
            // Over a name record, not the upload, which goes on without it.
            (
                Complete,
                root(None),
                UploadStep::Complete { after: 0, name: false },
                UploadStep::Complete { after: 0, name: false },
            ),
            (Begin, root(None), Refused, Refused),
            (Begin, refused("expired"), StartOver, StartOver),
            // No answer to the begin yet: nothing to ask about or to let go of.
            (Begin, refused("hash-changed"), StartOver, StartOver),
            (Begin, root(Some("another".into())), StartOver, StartOver),
            (Addresses, refused("expired"), UploadStep::Cancel, AskState { after: 0 }),
            (Complete, refused("start-over"), StartOver, StartOver),
            (Complete, with(conflicted), Conflicted, Conflicted),
            (Complete, with(UploadRefusal { kept: true, ..no("audience-changed") }), Kept, Kept),
            (Complete, refused("audience-changed"), Refused, Refused),
            (Complete, refused("conflict"), ask.clone(), ask),
            (Begin, refused("conflict"), Refused, Refused),
            (Addresses, stands("aborted"), StartOver, StartOver),
            (Addresses, stands("completed"), complete(0), complete(0)),
            (Cancel, stands("completing"), complete(2), complete(2)),
            (Cancel, UploadAnswer::Cancelled, StartOver, StartOver),
            (State, refused("not-found"), UploadStep::Cancel, UploadStep::Cancel),
            (Complete, refused("not-found"), UploadStep::Cancel, UploadStep::Cancel),
            (Cancel, refused("not-found"), StartOver, LookForFile),
            (Cancel, refused("forbidden"), Refused, LookForFile),
            // Kept, and only its completion says for what.
            (State, waiting(), complete(0), complete(0)),
            (Addresses, stands("conflicted"), complete(0), complete(0)),
            // Its folder is gone.
            (Begin, refused("not-found"), Refused, Refused),
            (Addresses, refused("forbidden"), Refused, Refused),
            (Addresses, refused("a code of a later server"), Refused, Refused),
        ] {
            for (may_be_there, step) in [(false, before), (true, since)] {
                let progress = UploadProgress::new(upload.clone(), may_be_there, vec![]);
                let got = progress.answered(request, answer.clone()).unwrap();
                assert_eq!(got, step, "{request:?} {answer:?}, may be there: {may_be_there}");
            }
        }
    }

    /* A name record that isn't taken, and an upload that the server keeps for one reason or another. */
    fn root_refused() -> UploadAnswer {
        UploadAnswer::Refused { refusal: UploadRefusal { status: 400, ..no("bad-signature") } }
    }
    fn waiting() -> UploadAnswer {
        UploadAnswer::State { status: "conflicted".into(), is_signed: false, hashes: vec![], stored: vec![] }
    }

    /* What is given up or refused is let go of at the server, whatever still comes in, and doesn't begin anew. */
    #[test]
    fn an_upload_that_is_given_up_sends_nothing_more() {
        use UploadRequest::*;
        let upload = hashed_upload(3);
        for (request, late, step) in [
            (Addresses, addresses(&upload, &[0]), UploadStep::Cancel),
            (Addresses, UploadAnswer::Missing, UploadStep::Cancel),
            (Addresses, refused("forbidden"), UploadStep::Cancel),
            (Addresses, refused("held"), UploadStep::Cancel),
            (State, state(false, vec![], vec![]), UploadStep::Cancel),
            (Begin, addresses(&upload, &[0]), UploadStep::Cancel),
            // Not asked for again: it may not have been there yet.
            (Complete, UploadAnswer::Missing, UploadStep::Cancel),
            (Complete, root_refused(), UploadStep::Cancel),
            (Complete, refused("conflict"), UploadStep::Cancel),
            (State, waiting(), UploadStep::Cancel),
            (Complete, stands("completing"), UploadStep::Complete { after: 2, name: true }),
            (Complete, UploadAnswer::Completed, Done),
            (Cancel, UploadAnswer::Missing, Repeat { after: 2 }),
            (Cancel, stands("completed"), UploadStep::Complete { after: 0, name: true }),
        ] {
            let progress = fresh(&upload);
            progress.give_up();
            assert_eq!(progress.next(true, 64), UploadStep::Cancel);
            assert_eq!(progress.answered(request, late.clone()).unwrap(), step, "{request:?} {late:?}");
            assert!(step == Done || progress.next(true, 64) == UploadStep::Cancel);
        }
        for (request, answer) in [
            (Cancel, UploadAnswer::Cancelled),
            (Cancel, refused("forbidden")),
            (Complete, refused("start-over")),
            (Begin, UploadAnswer::Missing),
            (Begin, refused("over-quota")),
        ] {
            let progress = fresh(&upload);
            progress.give_up();
            assert_eq!(progress.answered(request, answer).unwrap(), Ended);
            assert_eq!(progress.next(true, 64), Ended);
        }
        // Refused on its way, and refused before there was anything.
        for (request, next) in [(Addresses, UploadStep::Cancel), (Begin, Ended)] {
            let progress = fresh(&upload);
            assert_eq!(progress.answered(request, refused("forbidden")).unwrap(), Refused);
            assert_eq!(progress.next(true, 64), next);
        }
    }

    #[test]
    fn what_brings_it_no_further_is_not_repeated_for_ever() {
        use UploadRequest::*;
        let upload = hashed_upload(2);
        for answer in [UploadAnswer::Missing, refused("signature-due"), stands("completing")] {
            let progress = fresh(&upload);
            let mut steps = std::iter::from_fn(|| {
                let step = progress.answered(Addresses, answer.clone()).unwrap();
                Some(step).filter(|step| *step != Later)
            });
            assert_eq!(steps.by_ref().take(100).count(), MOST_TRIES as usize - 1);
            assert_eq!(progress.next(true, 64), Later);
            // What failed before is no reason not to try its cancel.
            progress.give_up();
            assert_eq!(progress.next(true, 64), UploadStep::Cancel);
        }

        // A store that takes a part and has lost it when it is asked; one that takes none; a server without addresses.
        type Round<'a> = &'a dyn Fn(&UploadProgress) -> bool;
        let gives = |progress: &UploadProgress, indexes: &[u64]| {
            progress.answered(Addresses, addresses(&upload, indexes)).unwrap()
        };
        let loses: Round = &|progress| {
            progress.answered(State, state(true, every_hash(&upload), vec![1])).unwrap();
            if progress.next(true, 64) == Later {
                return false;
            }
            gives(progress, &[1]);
            progress.stored(1);
            match progress.next(true, 64) {
                UploadStep::Complete { .. } => {
                    progress.answered(Complete, refused("parts-due")).unwrap() != Later
                }
                step => step != Later,
            }
        };
        let takes_none: Round = &|progress| {
            gives(progress, &[0, 1]);
            (0..2).for_each(|index| progress.not_stored(index));
            progress.next(true, 64) != Later
        };
        let gives_none: Round = &|progress| {
            gives(progress, &[]);
            progress.next(true, 64) != Later
        };
        for round in [loses, takes_none, gives_none] {
            let progress = fresh(&upload);
            let rounds = (0..100).take_while(|_| round(&progress)).count();
            assert!((3..=MOST_TRIES as usize).contains(&rounds), "{rounds}");
        }
    }

    /* A line that breaks fails every part that was under way: that is one try, and the next waits a little longer. */
    #[test]
    fn parts_that_fail_together_are_one_try() {
        let upload = hashed_upload(64);
        let progress = fresh(&upload);
        let all: Vec<_> = (0..64).collect();
        for after in [0, 2, 4] {
            progress.answered(UploadRequest::Addresses, addresses(&upload, &all)).unwrap();
            assert_eq!(progress.next(true, 64), Wait);
            all.iter().for_each(|index| progress.not_stored(*index));
            assert_eq!(progress.next(true, 64), Ask { indexes: all.clone(), sign: false, after });
        }
    }

    /* After the app ended, the system may go on sending: those aren't sent twice, nor given up when the time is over. */
    #[test]
    fn a_part_that_is_still_under_way_is_waited_for() {
        use UploadRequest::*;
        let upload = hashed_upload(3);
        let signed = |stored| state(true, every_hash(&upload), stored);
        let resumed = || {
            let progress = UploadProgress::new(upload.clone(), true, vec![1]);
            assert_eq!(progress.answered(State, signed(vec![1, 3])).unwrap(), Go);
            assert_eq!(progress.next(false, 64), Wait);
            progress
        };
        let progress = resumed();
        assert_eq!(
            progress.answered(Addresses, addresses(&upload, &[0, 1, 2])).unwrap(),
            Go,
            "sent beside itself"
        );
        progress.not_stored(1);
        assert_eq!(progress.next(false, 64), Ask { indexes: vec![1], sign: false, after: 2 });
        assert_eq!(progress.answered(Addresses, refused("expired")).unwrap(), AskState { after: 0 });
        assert_eq!(progress.answered(State, signed(vec![1, 3])).unwrap(), UploadStep::Cancel);

        let progress = resumed();
        assert_eq!(progress.answered(Addresses, refused("expired")).unwrap(), AskState { after: 0 });
        assert_eq!(progress.answered(State, signed(vec![1, 3])).unwrap(), Go);
        assert_eq!(progress.next(false, 64), Wait);
        progress.stored(1);
        assert_eq!(progress.next(false, 64), UploadStep::Complete { after: 0, name: true });
    }

    /* A hash of other bytes can never be signed. */
    #[test]
    fn a_state_is_held_to_what_this_device_sealed() {
        let upload = hashed_upload(3);
        let own = |index| upload.hash_of(index).unwrap();
        let from = |from, hashes: Vec<u8>, stored| {
            state(false, vec![HashRun { from, hashes: encode(&hashes) }], stored)
        };
        let said = |answer| fresh(&upload).answered(UploadRequest::State, answer);
        assert_eq!(said(from(2, [own(1), own(2)].concat(), vec![2])).unwrap(), Go);
        assert_eq!(said(from(1, [own(1), own(2)].concat(), vec![])).unwrap(), Cancel);
        assert_eq!(said(from(2, [own(1), [0; 32]].concat(), vec![])).unwrap(), Cancel);
        for broken in [
            from(0, own(0).to_vec(), vec![]),
            from(3, [own(2), own(2)].concat(), vec![]),
            from(1, own(0)[..31].to_vec(), vec![]),
            from(1, vec![], vec![4]),
            from(1, vec![], vec![0]),
        ] {
            let progress = fresh(&upload);
            assert!(progress.answered(UploadRequest::State, broken).is_err());
            assert_eq!(progress.next(true, 64), Cancel, "there is no going on from it");
        }
    }

    #[test]
    fn an_address_is_taken_for_its_own_part_and_with_headers_that_are_known() {
        use base64::prelude::{Engine as _, BASE64_STANDARD};
        let upload = hashed_upload(3);
        let own = upload.hash_of(2).unwrap();
        let hex = own.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        let md5 = decode("md5", &upload.asks(vec![2]).unwrap()[0].md5, None).unwrap();
        let with = |name: &str, value: String| {
            let headers = vec![PartHeader { name: name.into(), value }];
            AddressedPart { headers, ..address(&upload, 2) }
        };
        let said = |part: AddressedPart| {
            let answer = UploadAnswer::Addresses { parts: vec![part.clone()] };
            let step = fresh(&upload).answered(UploadRequest::Addresses, answer)?;
            assert_eq!(step, Put { parts: vec![part] });
            Ok::<_, CoreError>(())
        };
        for good in [
            address(&upload, 2),
            with("x-amz-checksum-sha256", BASE64_STANDARD.encode(own)),
            with("X-Amz-Content-Sha256", hex.clone()),
            with("content-md5", BASE64_STANDARD.encode(md5)),
        ] {
            said(good).unwrap();
        }
        let first = address(&upload, 0);
        for wrong in [
            with("x-amz-checksum-sha256", hex),
            with("x-amz-content-sha256", "0".repeat(64)),
            with("content-md5", String::new()),
            AddressedPart { part_number: 1, ..address(&upload, 2) },
            AddressedPart { part_number: 0, ..first.clone() },
            AddressedPart { part_number: 4, ..first.clone() },
            AddressedPart { length: first.length - 1, ..first },
        ] {
            assert!(matches!(said(wrong), Err(CoreError::Input(_))));
        }
        assert!(matches!(said(with("authorization", String::new())), Err(CoreError::UnknownSuite(_))));
    }

    /* After the app ended, an upload that seals once has nothing to put in the place of a hash or of bytes that are gone. */
    #[test]
    fn an_upload_that_lacks_a_hash_or_bytes_seals_or_lets_go() {
        for (recorded, unhashed, unsent) in [
            (true, Seal { indexes: vec![1] }, Ask { indexes: vec![1], sign: false, after: 0 }),
            (false, Cancel, Cancel),
        ] {
            let (whole, upload) = resumed_without(3, 1, recorded);
            let after = |upload: &Arc<UploadSealer>, lost: Option<u64>, answer| {
                let progress = UploadProgress::new(upload.clone(), true, vec![]);
                lost.into_iter().for_each(|index| progress.bytes_lost(index));
                assert_eq!(progress.answered(UploadRequest::State, answer).unwrap(), Go);
                progress.next(true, 64)
            };
            let hashes = || every_hash(&whole);
            assert_eq!(after(&upload, None, state(true, hashes(), vec![1, 3])), unhashed);
            assert_eq!(after(&upload, None, state(false, hashes(), vec![1, 2, 3])), unhashed);
            assert_eq!(after(&whole, Some(1), state(true, hashes(), vec![1, 3])), unsent);
            // Signed and whole, nothing of it is needed any more.
            let done = Complete { after: 0, name: true };
            assert_eq!(after(&upload, Some(1), state(true, hashes(), vec![1, 2, 3])), done);
        }
    }

    #[test]
    fn a_version_signed_alone_holds_as_a_batch_of_one() {
        use crate::drive::signed_records::*;
        use crate::*;
        let upload = hashed_upload(2);
        let at = VersionContext {
            workspace_id: "11111111-1111-4111-8111-111111111111".into(),
            node_id: "22222222-2222-4222-8222-222222222222".into(),
            version_id: "33333333-3333-4333-8333-333333333333".into(),
            object_id: "44444444-4444-4444-8444-444444444444".into(),
        };
        let record = upload.record_to_publish(&upload.version(at, vec![4; 32]).unwrap()).unwrap();
        let writer =
            RecordWriter::Account { user_id: "00000001-abcd-4abc-8abc-abcdefabcdef".into(), key_version: 1 };
        let (seed, ml_dsa_seed) = (vec![1; 32], vec![2; 32]);
        let signed = record
            .sign_alone(seed.clone(), ml_dsa_seed.clone(), RecordForm::Written, writer.clone())
            .unwrap();
        let statement = record.statement(RecordForm::Written, writer.clone()).unwrap();
        let place = BatchPlace { count: 1, index: 0, path: vec![] };
        let proof = BatchProof { signature: decode("batch", &signed.batch, None).unwrap(), place };
        let public = crate::primitives::pq_v3::ml_dsa_87_public_key(&ml_dsa_seed).unwrap();
        assert!(crate::primitives::signature_batch::batch_verify(&writer, &public, &statement, &proof));
        let signature = decode("signature", &signed.signature, None).unwrap();
        assert_eq!(signature, record.sign(seed, RecordForm::Written, writer).unwrap());
        assert_eq!(signed.id, encode(&hash(&signature)));
    }
}
