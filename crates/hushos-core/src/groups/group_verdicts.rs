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

use crate::account::identity::ServedKeys;
use crate::account::identity_v3::IdentityLink;
use crate::drive::history::ListSigner;
use crate::groups::group_trust::{
    group_metadata_integrity, group_metadata_rekeyed_integrity, group_version_integrity,
    group_version_rekeyed_integrity, writer_trust, AcceptedRosters, GroupIntegrity, GroupReading,
    GroupRekeyedTrust, GroupRekeyedVerdict, GroupVerdict, GroupWriterTrust, ServedWriter, SuccessionCache,
    WriterPin,
};
use crate::groups::groups::MemberStatus;
use crate::groups::rotation_records::ServedRekey;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signatures::{
    metadata_integrity, version_integrity, Integrity, MetadataStatement, RekeyedMetadata, RekeyedVersion,
    TrustedKeys, VersionStatement,
};
use crate::trust::only_version2::SigningIdentity;
use std::collections::HashMap;
use std::sync::Arc;
use zeroize::Zeroizing;

/// A writer as a family verdict takes them: the reader's pin of them (with
/// its origin), their identity and links as served (`None` when they did not
/// load), and the personal keys the reader trusts for them, used where the
/// roster does not speak. `gone` when their account was deleted: `served` and
/// `links` are then what the server kept, or `None` ([`group_writer_trust`]).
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

/// Which record of a node: its metadata or one version, as its signature names it.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum RecordStatement {
    Metadata { statement: MetadataStatement },
    Version { statement: VersionStatement },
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

/* What a verdict is judged against: the family's reading and areas, the reader, the writers. */
pub(crate) struct Judge {
    pub group_id: String,
    pub workspace_id: String,
    pub reading: GroupReading,
    pub areas: HashMap<String, u64>,
    me: String,
    writers: HashMap<String, GroupWriter>,
    trusted: HashMap<String, TrustedKeys>,
    cache: Option<Arc<SuccessionCache>>,
    trust: std::cell::RefCell<HashMap<String, GroupWriterTrust>>,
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
                trusted.insert(writer.user_id.to_lowercase(), personal.clone());
            }
        }
        // This account's own keys, whatever a writer entry says for it.
        trusted.insert(me.clone(), reader.keys);
        let writers = writers.into_iter().map(|writer| (writer.user_id.to_lowercase(), writer)).collect();
        Judge {
            group_id,
            workspace_id,
            reading,
            areas,
            me,
            writers,
            trusted,
            cache,
            trust: Default::default(),
        }
    }

    /*
     * The same for what is signed by the answer: a record in version 1 is signed again as it was before the keys of
     * people who are gone were kept, whatever is said of it on screen since. The twin of `signs` in recordVerdicts.
     */
    pub(crate) fn signing(mut self) -> Judge {
        for writer in self.writers.values_mut().filter(|writer| writer.gone) {
            (writer.served, writer.links) = (None, None);
        }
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
        match self.trust_of(&id) {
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
        let said = match verdict {
            RecordVerdict::Signed { verdict } => verdict.verdict,
            // An origin that doesn't bind reads as a bad signature, so nobody is vouched for by it.
            RecordVerdict::Rekeyed { verdict } => verdict.origin.verdict,
        };
        copy_prior(said).ok()
    }

    /* The roster's trust in a writer, once per writer per judge. */
    fn trust_of(&self, user_id: &str) -> GroupWriterTrust {
        if let Some(held) = self.trust.borrow().get(user_id) {
            return held.clone();
        }
        let writer = self.writers.get(user_id);
        let served = ServedWriter {
            pinned: writer.and_then(|w| w.pinned.clone()),
            served: writer.and_then(|w| w.served.clone()),
            links: writer.and_then(|w| w.links.clone()),
            gone: writer.is_some_and(|w| w.gone),
        };
        let (family, reading, cache) = (&self.group_id, self.reading.clone(), self.cache.as_deref());
        let trust = writer_trust(family, &self.areas, reading, &self.workspace_id, user_id, served, cache);
        self.trust.borrow_mut().insert(user_id.to_string(), trust.clone());
        trust
    }

    /* Whose keys a re-keyed record's signer is judged under: their roster trust, or this account's own. */
    fn rekeyed_trust_of(&self, user_id: Option<&str>) -> (GroupWriterTrust, Option<TrustedKeys>) {
        let Some(id) = user_id.map(str::to_lowercase).filter(|id| !id.is_empty()) else {
            return (GroupWriterTrust::Outside, None);
        };
        if id == self.me {
            return (GroupWriterTrust::Outside, self.trusted.get(&id).cloned());
        }
        (self.trust_of(&id), self.trusted.get(&id).cloned())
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
        let personal = id.as_ref().and_then(|id| self.trusted.get(id).cloned());
        let signature = Some(signature.to_vec());
        match id {
            Some(id) if id != self.me => {
                let trust = self.trust_of(&id);
                match statement {
                    RecordStatement::Metadata { statement } => group_metadata_integrity(
                        trust,
                        personal,
                        statement.clone(),
                        envelope.to_vec(),
                        signature,
                    ),
                    RecordStatement::Version { statement } => group_version_integrity(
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
                    RecordStatement::Version { statement } => {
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
        match &record.rekey {
            Some(rekey) => RecordVerdict::Rekeyed {
                verdict: self.rekeyed(
                    &record.statement,
                    record.key_epoch.unwrap_or(0),
                    &record.envelope,
                    rekey,
                    record.signer.as_deref(),
                    node_key.as_ref().map(|key| key.to_vec()),
                ),
            },
            None => RecordVerdict::Signed {
                verdict: self.signed(
                    &record.statement,
                    &record.envelope,
                    record.signer.as_deref(),
                    record.signature.as_deref(),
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
        node_key: Option<Vec<u8>>,
    ) -> GroupRekeyedVerdict {
        let (origin, origin_personal) = self.rekeyed_trust_of(rekey.origin.signer_id.as_deref());
        let (by, rekeyer_personal) = self.rekeyed_trust_of(rekeyer);
        let trust = GroupRekeyedTrust { origin, origin_personal, rekeyer: by, rekeyer_personal };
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
            RecordStatement::Version { statement } => group_version_rekeyed_integrity(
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
/// else are `Resealed`; an unchecked one is refused.
pub(crate) fn copy_prior(verdict: GroupVerdict) -> CoreResult<Integrity> {
    match verdict {
        GroupVerdict::Verified => Ok(Integrity::Verified),
        // A first-seen writer's record is copied as the copier's own (docs/optional-verification.md 2.6).
        GroupVerdict::Seen => Ok(Integrity::Seen),
        GroupVerdict::SavedFromLink => Ok(Integrity::SavedFromLink),
        GroupVerdict::Unchecked | GroupVerdict::NewerApp => {
            Err(input("HushOS couldn't check who wrote this, so it was not locked again."))
        }
        _ => Ok(Integrity::Resealed),
    }
}
