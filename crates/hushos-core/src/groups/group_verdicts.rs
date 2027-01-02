//! A record's verdict in a family folder, and how a copy out of one signs it
//! (docs/groups-design.md 2.8): the twin of `recordVerdicts` and `judgeWith`
//! in `packages/crypto/src/groups/group-verdicts.ts`, which the web worker's group
//! session runs. [`crate::AreaLedger::record_verdict`] and
//! [`crate::AreaLedger::copy_form`] call it with the ledger's committed chain,
//! the areas the family opened and the node key at a re-keyed record's epoch.
//!
//! - This account's own records are judged by its own keys, as without groups.
//! - Everyone else's are judged as the roster says ([`crate::group_writer_trust`]),
//!   with their personal keys where the roster does not speak.
//! - A re-keyed record's origin is judged as its writer's trust says and the
//!   re-keyer as theirs does ([`crate::group_metadata_rekeyed_integrity`]), so
//!   a removed member's file reads `FormerMember`, named after them, whoever
//!   walked it.
//! - A record signed in version 2 (docs/identity-v3-design.md 4) is judged by
//!   both halves of its signature, the ML-DSA one as [`SignatureHalves`] has
//!   it, under the pair of keys its key version had. `kept_records.rs` has the
//!   re-keyed ones.

use crate::account::identity::ServedKeys;
use crate::account::identity_v3::IdentityLink;
use crate::drive::content_reading::JudgedRoot;
use crate::drive::history::ListSigner;
use crate::drive::signature_halves::{is_longer, word_on, RecordWord, SignatureHalves};
use crate::drive::signed_records::Asked;
use crate::groups::group_trust::{
    group_metadata_integrity, group_metadata_rekeyed_integrity, group_version_integrity,
    group_version_rekeyed_integrity, group_version_two_integrity, writer_word, AcceptedRosters,
    GroupIntegrity, GroupReading, GroupRekeyedTrust, GroupRekeyedVerdict, GroupVerdict, GroupWriterTrust,
    NamedPerson, ServedWriter, SuccessionCache, WriterPin, WriterWord,
};
use crate::groups::groups::MemberStatus;
use crate::groups::kept_records::{group_kept_integrity, is_kept_in_version2, KeptRow, Named};
use crate::groups::rotation_records::ServedRekey;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signatures::{
    metadata_integrity, version_integrity, Integrity, MetadataStatement, RekeyedMetadata, RekeyedVersion,
    TrustedKeys, VersionStatement,
};
use crate::trust::only_version2::{only_version2_keys, only_version2_noted, SigningIdentity};
use crate::trust::writer_keys::{pairs_of, PersonKeys, SignerPin};
use std::collections::HashMap;
use std::sync::Arc;
use zeroize::Zeroizing;

/// A writer as a family verdict takes them: the reader's pin of them (with
/// its origin), their identity and links as served (`None` when they did not
/// load), and the personal keys the reader trusts for them, used where the
/// roster does not speak. `gone` when their account was deleted: `served` and
/// `links` are then what the server kept, or `None` ([`group_writer_trust`]),
/// and `kept` says which of the two that is.
///
/// For what is signed in version 2: `keys_signature`, the statement `served`
/// came with, proves which key version it is, and `pin`, the reader's pin of
/// them, is what their keys are known by where the roster does not speak.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct GroupWriter {
    pub user_id: String,
    pub pinned: Option<WriterPin>,
    pub served: Option<ServedKeys>,
    pub links: Option<Vec<IdentityLink>>,
    pub personal: Option<TrustedKeys>,
    #[cfg_attr(feature = "uniffi", uniffi(default = false))]
    /* Left out of what a device keeps (device_people.rs): only the server's latest answer says it. */
    #[serde(skip)]
    pub gone: bool,
    /* As `gone` is: silence kept on a device would read as an answer. */
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    #[serde(skip)]
    pub kept: Option<NoKeptKeys>,
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys_signature: Option<String>,
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin: Option<SignerPin>,
}

/// What came when the server was asked for the keys it keeps of somebody whose
/// account is gone, where it brought none.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum NoKeptKeys {
    /// It has none, and none will come: only a complete answer without them
    /// says so, and only of a family folder's.
    Nothing,
    /// It didn't answer, or not for them. They may come yet, so nothing is
    /// held against anybody meanwhile.
    NoAnswer,
}

/// The account reading: its user id and its own signing keys (the current
/// one, and its earlier ones as retired), as its open identity proves them.
/// `identities`: the same keys, the present ones first, each identity's under
/// its key version, for what it signed in version 2. Without them that is
/// unchecked.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RecordReader {
    pub user_id: String,
    pub keys: TrustedKeys,
    #[cfg_attr(feature = "uniffi", uniffi(default = []))]
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub identities: Vec<SigningIdentity>,
}

impl RecordReader {
    /*
     * This account's keys as everything of its own is judged by, a list of past keys included: with every one noted
     * that its identities show never signed version 1. `keys` alone may not say it.
     */
    pub(crate) fn trusted(&self) -> TrustedKeys {
        let mut keys = self.keys.clone();
        keys.only_version2.extend(only_version2_noted(vec![only_version2_keys(&self.identities)]));
        keys
    }
}

/// Which record of a node: its metadata or one version, as its signature names it.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum RecordStatement {
    Metadata {
        statement: MetadataStatement,
    },
    /// `content_root` as the version's row brings it, for a file in content suite 4: a signature in version 2 covers
    /// it, and without it such a record reads [`GroupVerdict::NewerApp`]. It counts for no other suite.
    Version {
        statement: VersionStatement,
        #[cfg_attr(feature = "uniffi", uniffi(default = None))]
        content_root: Option<String>,
    },
}

/// One record as a listing serves it: its envelope, who signed it and how,
/// any origin a rotation kept (`rekey`, the signer then being the re-keyer),
/// and the node's key epoch (`None` when not served: a re-keyed record then
/// reads unchecked).
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ServedRecord {
    pub statement: RecordStatement,
    pub key_epoch: Option<u64>,
    pub envelope: Vec<u8>,
    pub signer: Option<String>,
    pub signature: Option<Vec<u8>>,
    pub rekey: Option<ServedRekey>,
}

/// What a reader shows for one record in a family folder: a signed record's
/// verdict, or a re-keyed record's (its origin's, the re-keyer's, and whether
/// the origin binds).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum RecordVerdict {
    Signed { verdict: GroupIntegrity },
    Rekeyed { verdict: GroupRekeyedVerdict },
}

/// A record's verdict, and what its file is opened by.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct JudgedRecord {
    pub verdict: RecordVerdict,
    /// Of a version of a file in content suite 4, whatever the verdict: opening one is never refused for want of a good
    /// one. None for every other record, and where its row brought no root.
    pub root: Option<Arc<JudgedRoot>>,
}

impl JudgedRecord {
    /* `verdict` is what `record`, this very one, was judged as. */
    pub(crate) fn of(record: &ServedRecord, verdict: RecordVerdict) -> JudgedRecord {
        JudgedRecord { verdict, root: JudgedRoot::of(&record.statement) }
    }
}

/* What a verdict is judged against: the family's reading and areas, the reader, the writers. */
pub(crate) struct Judge {
    pub group_id: String,
    pub workspace_id: String,
    pub reading: GroupReading,
    pub areas: HashMap<String, u64>,
    me: String,
    writers: HashMap<String, GroupWriter>,
    trusted: HashMap<String, TrustedKeys>,
    /* The reader's identities, for its own version 2 records. */
    own: Option<PersonKeys>,
    cache: Option<Arc<SuccessionCache>>,
    halves: Option<Arc<SignatureHalves>>,
    signs: bool,
    /* By the person and how they were asked about (`word_of`). */
    words: std::cell::RefCell<HashMap<(String, bool, bool), WriterWord>>,
    /* What the reader's own pin says of somebody, where that counts. */
    pinned: std::cell::RefCell<HashMap<String, Option<PersonKeys>>>,
}

impl Judge {
    pub(crate) fn new(
        group_id: String,
        workspace_id: String,
        reading: GroupReading,
        areas: HashMap<String, u64>,
        reader: RecordReader,
        writers: Vec<GroupWriter>,
        cache: Option<Arc<SuccessionCache>>,
    ) -> Judge {
        let me = reader.user_id.to_lowercase();
        let mut trusted = HashMap::new();
        for writer in &writers {
            if let Some(personal) = &writer.personal {
                let mut personal = personal.clone();
                let noted = writer.pin.iter().map(|pin| pin.keys.only_version2.clone());
                personal.only_version2.extend(only_version2_noted(noted.collect()));
                trusted.insert(writer.user_id.to_lowercase(), personal);
            }
        }
        // This account's own keys, whatever a writer entry says for it.
        let own = PersonKeys::own(&reader.identities);
        trusted.insert(me.clone(), reader.trusted());
        let writers = writers.into_iter().map(|writer| (writer.user_id.to_lowercase(), writer)).collect();
        Judge {
            group_id,
            workspace_id,
            reading,
            areas,
            me,
            writers,
            trusted,
            own,
            cache,
            halves: None,
            signs: false,
            words: Default::default(),
            pinned: Default::default(),
        }
    }

    /* With the ML-DSA halves at hand. Without, nobody can be told of a record in version 2: `Unasked`. */
    pub(crate) fn with_halves(mut self, halves: Option<Arc<SignatureHalves>>) -> Judge {
        self.halves = halves;
        self
    }

    /*
     * Whether something is missing of what these signatures of one record are checked with: a half, or an answer about
     * one of these people. It says nothing of whom the reader knows.
     */
    pub(crate) fn lacks(&self, signatures: &[&[u8]], people: [Option<&str>; 2]) -> bool {
        let is_silent = |id: &str| {
            self.writers.get(&id.to_lowercase()).is_some_and(|w| w.kept == Some(NoKeptKeys::NoAnswer))
        };
        let has_half = |one: &&[u8]| self.halves.as_ref().is_some_and(|halves| halves.proof(one).is_some());
        !signatures.iter().all(has_half) || people.into_iter().flatten().any(is_silent)
    }

    /*
     * The same for what is signed by the answer: a record in version 1 is signed again as it was before the keys of
     * people who are gone were kept, whatever is said of it on screen since. The twin of `signs` in recordVerdicts.
     */
    pub(crate) fn signing(mut self) -> Judge {
        self.signs = true;
        self
    }

    /* Whether the family's list names them, as a member or as somebody who left. */
    pub(crate) fn names(&self, user_id: Option<&str>) -> bool {
        let Some(id) = user_id.map(str::to_lowercase) else { return false };
        let chain = match &self.reading {
            GroupReading::Accepted { chain } => Some(chain),
            _ => None,
        };
        chain.is_some_and(|chain| chain.roster.entry(&id).is_some())
    }

    /*
     * Whose signature closes a past key of a file here (docs/version-history-design.md 4): anybody who is or was a
     * member, since any member's device may finish a key change, judged by the list this device verified and never by
     * what the server says of them. With all the keys they have had along their verified chain: nobody signs a list
     * again because its signer has new keys or has left, and the file's entry names the very list. The twin of
     * `listSigner` and `pastKeySigner`.
     */
    pub(crate) fn list_signer(&self, user_id: &str) -> ListSigner {
        let id = user_id.to_lowercase();
        if let Some(own) = self.trusted.get(&id).filter(|_| id == self.me) {
            return ListSigner::of(own, true);
        }
        if !matches!(self.reading, GroupReading::Accepted { .. }) {
            return ListSigner::Unchecked;
        }
        if !self.names(Some(&id)) {
            return ListSigner::Nobody;
        }
        match self.word_of(&id, false, false).trust {
            GroupWriterTrust::Roster { signer, links_loaded, .. }
            | GroupWriterTrust::FormerMember { signer, links_loaded, .. } => {
                ListSigner::of(&signer, links_loaded)
            }
            GroupWriterTrust::Outside
            | GroupWriterTrust::Unchecked
            | GroupWriterTrust::KeyConflict
            | GroupWriterTrust::Untold => ListSigner::Unchecked,
        }
    }

    /* list_signer of everybody a walk was told of, and of this account. */
    pub(crate) fn list_signers(&self) -> HashMap<String, ListSigner> {
        let people = self.writers.keys().chain([&self.me]);
        people.map(|user_id| (user_id.clone(), self.list_signer(user_id))).collect()
    }

    /*
     * What `restore_as` says of a record's verdict (VersionRead): copy_form's, none while that can't be told.
     */
    pub(crate) fn prior_of(verdict: &RecordVerdict) -> Option<Integrity> {
        // An origin that doesn't bind reads as a bad signature, so nobody is vouched for by it.
        copy_prior(verdict.writer()).ok()
    }

    /*
     * The roster's word of a writer, once per writer per judge. `larger`: of a record signed in version 2, which
     * `signing` leaves as it is. `rekeyer`: they are asked about as whoever changed its keys.
     */
    fn word_of(&self, user_id: &str, larger: bool, rekeyer: bool) -> WriterWord {
        let writer = self.writers.get(user_id);
        let is_gone = writer.is_some_and(|w| w.gone);
        let without = self.signs && !larger && is_gone;
        // Their keys may still come. That can't be said of a change of keys, whose mark would go by it (as_rekeyer).
        let may_come = writer.is_some_and(|w| w.kept == Some(NoKeptKeys::NoAnswer));
        let gone = is_gone && (without || rekeyer || !may_come);
        let at = (user_id.to_string(), without, gone);
        if let Some(held) = self.words.borrow().get(&at) {
            return held.clone();
        }
        let came = writer.filter(|_| !without);
        let served = ServedWriter {
            pinned: writer.and_then(|w| w.pinned.clone()),
            served: came.and_then(|w| w.served.clone()),
            links: came.and_then(|w| w.links.clone()),
            keys_signature: came.and_then(|w| w.keys_signature.clone()),
            only_version2: self
                .trusted
                .get(user_id)
                .map(|keys| keys.only_version2.clone())
                .unwrap_or_default(),
            gone,
        };
        let (family, reading, cache) = (&self.group_id, self.reading.clone(), self.cache.as_deref());
        let word = writer_word(family, &self.areas, reading, &self.workspace_id, user_id, served, cache);
        self.words.borrow_mut().insert(at, word.clone());
        word
    }

    /* Whose keys a re-keyed record's signer is judged under: their roster trust, or this account's own. */
    fn rekeyed_trust_of(
        &self,
        user_id: Option<&str>,
        rekeyer: bool,
    ) -> (GroupWriterTrust, Option<TrustedKeys>) {
        let Some(id) = user_id.map(str::to_lowercase).filter(|id| !id.is_empty()) else {
            return (GroupWriterTrust::Outside, None);
        };
        if id == self.me {
            return (GroupWriterTrust::Outside, self.trusted.get(&id).cloned());
        }
        (self.word_of(&id, false, rekeyer).trust, self.trusted.get(&id).cloned())
    }

    /*
     * Whoever a version 2 signature names, as the family has them, or, outside its word, as this person does: this
     * account as itself, anybody else by the reader's own pin of them.
     */
    fn named(&self, user_id: Option<&str>, rekeyer: bool) -> NamedPerson {
        let nobody = NamedPerson { trust: GroupWriterTrust::Outside, personal: None, keys: None, kept: None };
        let Some(id) = user_id.map(str::to_lowercase).filter(|id| !id.is_empty()) else { return nobody };
        let personal = self.trusted.get(&id).cloned();
        if id == self.me {
            return NamedPerson { personal, keys: self.own.clone(), ..nobody };
        }
        let WriterWord { trust, keys } = self.word_of(&id, true, rekeyer);
        if !matches!(trust, GroupWriterTrust::Outside) {
            return NamedPerson { trust, keys, ..nobody };
        }
        let writer = self.writers.get(&id);
        let mut pinned = self.pinned.borrow_mut();
        let keys = pinned.entry(id.clone()).or_insert_with(|| {
            let writer = writer.filter(|_| personal.is_some())?;
            let served = writer.served.as_ref().map(|served| served.ml_dsa_public_key.as_str());
            let (pin, links) = (writer.pin.as_ref()?, writer.links.as_deref().unwrap_or_default());
            PersonKeys::of_pin(pin, pairs_of(&id, pin, served, links))
        });
        NamedPerson { personal, keys: keys.clone(), kept: writer.and_then(|writer| writer.kept), ..nobody }
    }

    /*
     * A signed record's verdict: unsigned before any trust is looked up (a
     * lookup that reads unchecked must not hide a stripped signature), this
     * account's own and an unnamed signer's under personal keys, anyone
     * else's as the roster says.
     */
    pub(crate) fn signed(
        &self,
        statement: &RecordStatement,
        envelope: &[u8],
        signer: Option<&str>,
        signature: Option<&[u8]>,
    ) -> GroupIntegrity {
        let Some(signature) = signature.filter(|signature| !signature.is_empty()) else {
            return GroupIntegrity { verdict: GroupVerdict::Unsigned, via: None };
        };
        let id = signer.map(str::to_lowercase).filter(|id| !id.is_empty());
        if is_longer(signature) {
            let proof = self.halves.as_ref().and_then(|halves| halves.proof(signature));
            let person = self.named(id.as_deref(), false);
            let said = |asked| {
                group_version_two_integrity(statement, envelope, id.as_deref(), signature, asked, &person)
            };
            let found = said(Asked::Proof(proof.as_ref()));
            return found.or_unasked(self.halves.as_deref(), &[signature], || said(Asked::Not).verdict);
        }
        let personal = id.as_ref().and_then(|id| self.trusted.get(id).cloned());
        let signature = Some(signature.to_vec());
        match id {
            Some(id) if id != self.me => {
                let trust = self.word_of(&id, false, false).trust;
                match statement {
                    RecordStatement::Metadata { statement } => group_metadata_integrity(
                        trust,
                        personal,
                        statement.clone(),
                        envelope.to_vec(),
                        signature,
                    ),
                    RecordStatement::Version { statement, .. } => group_version_integrity(
                        trust,
                        personal,
                        statement.clone(),
                        envelope.to_vec(),
                        signature,
                    ),
                }
            }
            _ => {
                let integrity = match statement {
                    RecordStatement::Metadata { statement } => {
                        metadata_integrity(personal, statement.clone(), envelope.to_vec(), signature)
                    }
                    RecordStatement::Version { statement, .. } => {
                        version_integrity(personal, statement.clone(), envelope.to_vec(), signature)
                    }
                };
                GroupIntegrity { verdict: integrity.into(), via: None }
            }
        }
    }

    /* One record's verdict; `node_key` is its item's at `key_epoch`, where that is held. */
    pub(crate) fn record(
        &self,
        record: &ServedRecord,
        node_key: Option<Zeroizing<Vec<u8>>>,
    ) -> RecordVerdict {
        match word_on(record, true) {
            RecordWord::Rekeyed(rekey) => RecordVerdict::Rekeyed {
                verdict: self.rekeyed(
                    &record.statement,
                    record.key_epoch.unwrap_or(0),
                    &record.envelope,
                    rekey,
                    record.signer.as_deref(),
                    node_key,
                ),
            },
            RecordWord::Own(signature) => RecordVerdict::Signed {
                verdict: self.signed(
                    &record.statement,
                    &record.envelope,
                    record.signer.as_deref(),
                    signature,
                ),
            },
        }
    }

    /*
     * A re-keyed record's verdicts: its origin's as its writer's trust says,
     * the re-keyer's (the record's signer) as theirs does; `node_key` the
     * node's key at `key_epoch`, none when not held (unchecked).
     */
    pub(crate) fn rekeyed(
        &self,
        statement: &RecordStatement,
        key_epoch: u64,
        envelope: &[u8],
        rekey: &ServedRekey,
        rekeyer: Option<&str>,
        node_key: Option<Zeroizing<Vec<u8>>>,
    ) -> GroupRekeyedVerdict {
        if is_kept_in_version2(rekey) {
            let rekeyer_id = rekeyer.map(str::to_lowercase).filter(|id| !id.is_empty());
            let row = KeptRow { statement, key_epoch, envelope, rekey, rekeyer_id: rekeyer_id.as_deref() };
            let named = Named {
                origin: self.named(rekey.origin.signer_id.as_deref(), false),
                rekeyer: self.named(rekeyer, true),
            };
            return group_kept_integrity(row, node_key, named, self.halves.as_deref());
        }
        let (origin, origin_personal) = self.rekeyed_trust_of(rekey.origin.signer_id.as_deref(), false);
        let (by, rekeyer_personal) = self.rekeyed_trust_of(rekeyer, true);
        let trust = GroupRekeyedTrust { origin, origin_personal, rekeyer: by, rekeyer_personal };
        // Moved, not copied: whoever takes it wipes it.
        let node_key = node_key.map(|mut key| std::mem::take(&mut *key));
        match statement {
            RecordStatement::Metadata { statement } => group_metadata_rekeyed_integrity(
                node_key,
                trust,
                RekeyedMetadata {
                    statement: statement.clone(),
                    key_epoch,
                    envelope: envelope.to_vec(),
                    origin: rekey.origin.clone(),
                    rekey_signature: Some(rekey.signature.clone()),
                },
            ),
            RecordStatement::Version { statement, .. } => group_version_rekeyed_integrity(
                node_key,
                trust,
                RekeyedVersion {
                    statement: statement.clone(),
                    key_epoch,
                    envelope: envelope.to_vec(),
                    origin: rekey.origin.clone(),
                    rekey_signature: Some(rekey.signature.clone()),
                },
            ),
        }
    }
}

pub(crate) fn is_active(chain: &AcceptedRosters, user_id: &str) -> bool {
    chain.roster.entry(&user_id.to_lowercase()).is_some_and(|entry| entry.status == MemberStatus::Active)
}

/*
 * Who may close a past key of a file in a family folder, as a walk's start found it (AreaLedger::use_past_signers),
 * and the version of this account's keys, which sign the lists of the keys that end in it: `signing_public_key`, and
 * with another one nothing said here counts any more.
 */
#[derive(Debug)]
pub(crate) struct PastSigners {
    pub(crate) key_version: u64,
    pub(crate) signing_public_key: Vec<u8>,
    pub(crate) signers: HashMap<String, ListSigner>,
}

/* PastSigners in one node's key change: of those who are on the member list now. */
pub(crate) struct Closers {
    pub(crate) past: Arc<PastSigners>,
    pub(crate) chain: Arc<AcceptedRosters>,
    /* The account whose walk it is. */
    pub(crate) user_id: String,
}

impl Closers {
    pub(crate) fn signer(&self, user_id: &str) -> ListSigner {
        if !is_active(&self.chain, user_id) {
            return ListSigner::Nobody;
        }
        self.past.signers.get(&user_id.to_lowercase()).cloned().unwrap_or(ListSigner::Unchecked)
    }
}

/// How a copy signs, from the verdict of what it copies, as the prior a
/// `*_copy_sign` call takes with `from_link` false: `Verified` (ordinary) and
/// `SavedFromLink` (saved) stay so; a former member's record, a key
/// conflict's, a re-keyed record whose origin does not bind, and anything
/// else are `Resealed`; one that can't be told is refused.
pub(crate) fn copy_prior(verdict: GroupVerdict) -> CoreResult<Integrity> {
    match verdict {
        GroupVerdict::Verified => Ok(Integrity::Verified),
        // A first-seen writer's record is copied as the copier's own (docs/optional-verification.md 2.6).
        GroupVerdict::Seen => Ok(Integrity::Seen),
        GroupVerdict::SavedFromLink => Ok(Integrity::SavedFromLink),
        GroupVerdict::Unchecked | GroupVerdict::Unasked | GroupVerdict::NewerApp | GroupVerdict::Untold => {
            Err(input("HushOS couldn't check who wrote this, so it was not locked again."))
        }
        _ => Ok(Integrity::Resealed),
    }
}
