//! A family manager's look at what a key change's batch replaced: the
//! comparison of `drive/replaced.rs` with the folder's keys, who signed what is
//! there and what is kept, and the stored file where that decides. The twin of
//! `packages/crypto/src/groups/replaced-session.ts`.
//!
//! What is to go back stays in the ledger, its keys with it, for the key change
//! that puts it back ([`crate::AreaLedger::rotate_node_with_kept`] and the
//! other walks): the app learns only what was decided. It goes with a lock, the
//! folder, and the next look at the item.
//!
//! The app reads the store: for each file [`crate::AreaLedger::replaced_file`]
//! says which bytes, takes them, and says the next, until it is settled. An
//! item whose files are through is settled by
//! [`crate::AreaLedger::settle_replaced`]; a file that couldn't be read is left
//! out, and the item waits.

use crate::account::identity::IdentityKeys;
use crate::drive::drive::{version_open, VersionContext};
use crate::drive::kept::{KeptFamily, KeptWorkspaceKey};
use crate::drive::past::PastTrust;
use crate::drive::record_verdicts::is_untold;
use crate::drive::replaced::{
    judge_replaced_in, settle_replaced, ReplacedAnswer, ReplacedAnswers, ReplacedAsk, ReplacedFile,
    ReplacedHeld, ReplacedNameAnswer, ReplacedVerdict, ReplacedWait,
};
use crate::drive::ring::PastRepair;
use crate::drive::signature_halves::{has_half, is_longer, SignatureHalves};
use crate::drive::stored_file::{FileProof, FileStep, StoredFile};
use crate::groups::area_ledger::AreaLedger;
use crate::groups::group_trust::{AcceptedRosters, GroupVerdict, SuccessionCache};
use crate::groups::group_verdicts::{is_active, GroupWriter, Judge, RecordReader, RecordStatement};
use crate::groups::groups::{area_grant_open_earlier, AreaGrantContext};
use crate::groups::rotation_records::{CarriedParts, RotatingNode, RotatingVersion, ServedRekey};
use crate::primitives::bytes::{decode, SecretBytes};
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signatures::{
    digest, Integrity, MetadataStatement, NodeKind, ServedOrigin, VersionStatement,
};
use serde::{Deserialize, Deserializer};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use zeroize::Zeroizing;

type Secret = Zeroizing<Vec<u8>>;

/* ------------------------------------------------------------------ */
/* The page's signed half, as the server sends it (ReplacedPage in packages/drive/src/api.ts) */
/* ------------------------------------------------------------------ */

#[derive(Deserialize)]
struct Person {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Origin {
    envelope: String,
    signer: Option<Person>,
    signature: Option<String>,
    key_envelope: String,
}

#[derive(Deserialize)]
struct Rekey {
    origin: Origin,
    signature: String,
}

impl Rekey {
    fn served(&self) -> CoreResult<ServedRekey> {
        let bytes = |envelope: &str| decode("origin", envelope, None);
        Ok(ServedRekey {
            origin: ServedOrigin {
                envelope: bytes(&self.origin.envelope)?,
                signer_id: self.origin.signer.as_ref().map(|person| person.id.clone()),
                signature: self.origin.signature.as_deref().map(bytes).transpose()?,
                key_envelope: bytes(&self.origin.key_envelope)?,
            },
            signature: bytes(&self.signature)?,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Node {
    id: String,
    kind: String,
    key_epoch: u64,
    metadata_envelope: String,
    metadata_signer: Option<Person>,
    metadata_signature: Option<String>,
    metadata_rekey: Option<Rekey>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Version {
    id: String,
    object_id: String,
    content_suite: u32,
    /* Of a file in suite 4, as the row brings it: what a signature in version 2 is over. */
    content_root: Option<String>,
    content_key_envelope: String,
    #[serde(default, deserialize_with = "number")]
    plaintext_size: Option<u64>,
    content_nonce: String,
    /* Not the file's present one: with who signed it, for a file with past keys. */
    #[serde(default)]
    earlier: bool,
    signer: Option<Person>,
    signature: Option<String>,
    rekey: Option<Rekey>,
}

/* A size as the server sends it, in words, as a file's may pass what a number holds. */
fn number<'de, D: Deserializer<'de>>(value: D) -> Result<Option<u64>, D::Error> {
    let Some(said) = Option::<serde_json::Value>::deserialize(value)? else { return Ok(None) };
    said.as_u64()
        .or_else(|| said.as_str()?.parse().ok())
        .map(Some)
        .ok_or_else(|| serde::de::Error::custom("not a size"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Part {
    metadata_version: Option<u64>,
    version_id: Option<String>,
    key_epoch: u64,
    envelope: String,
    signer: Option<Person>,
    signature: Option<String>,
    rekey: Option<Rekey>,
}

#[derive(Deserialize)]
struct Replaced {
    parts: Vec<Part>,
}

#[derive(Deserialize)]
struct Item {
    node: Node,
    keys: Vec<serde::de::IgnoredAny>,
    names: Vec<serde::de::IgnoredAny>,
    versions: Vec<Version>,
    replaced: Replaced,
}

/* This account's own grant of a key the folder had before. */
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grant {
    workspace_key_version: u64,
    grantee_key_version: u64,
    granter_user_id: String,
    roster_version: u64,
    roster_digest: String,
    envelope: String,
}

#[derive(Deserialize)]
struct Page {
    items: Vec<Item>,
    grants: Vec<Grant>,
}

/* ------------------------------------------------------------------ */
/* What is asked, and what goes back                                   */
/* ------------------------------------------------------------------ */

/// What a look said of one item: settled, or the files to ask first
/// ([`crate::AreaLedger::replaced_file`]).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum ReplacedLook {
    Settled { verdict: ReplacedVerdict },
    Files { id: String, change_seq: u64, files: Vec<AskedFile> },
}

/// A version whose stored file decides, with its size: what reading some of it
/// costs at the most.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct AskedFile {
    pub version_id: String,
    pub size: u64,
}

/// What the store said of a file.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum FileSaid {
    /// Nothing yet: which bytes to read first.
    Begin,
    /// The bytes asked for, or none where the store has none there (404, 416).
    Bytes { bytes: Option<Vec<u8>> },
    /// The server has no such file.
    Gone,
}

/* Who signed a record, beside its envelope. */
struct SignedBy {
    signer: Option<String>,
    signature: Option<Vec<u8>>,
    rekey: Option<ServedRekey>,
}

/* A record a member's batch replaced, sealed again from in the change that puts it back. */
pub(crate) struct DueRecord {
    pub(crate) envelope: Vec<u8>,
    pub(crate) key_epoch: u64,
    pub(crate) signer: Option<String>,
    pub(crate) signature: Option<Vec<u8>>,
    pub(crate) rekey: Option<ServedRekey>,
    pub(crate) key: Secret,
}

pub(crate) struct DueName {
    /* The item's own, or an earlier one, which goes back as a new name signed by `prior`. */
    pub(crate) metadata_version: u64,
    pub(crate) prior: Integrity,
    pub(crate) record: DueRecord,
}

/* What goes back of an item in the key change of it, at the change number it was compared at. */
pub(crate) struct PutBack {
    pub(crate) change_seq: u64,
    /* The key it had, where the one it has opens for nobody. */
    pub(crate) key: Option<Secret>,
    pub(crate) name: Option<DueName>,
    pub(crate) versions: HashMap<String, DueRecord>,
    /* Those of them that are earlier ones, as they are now: a file with past keys seals them under its new key again. */
    pub(crate) earlier: Vec<RotatingVersion>,
    /* And of its past keys, in a change that carries them (drive/past.rs). */
    pub(crate) past: Option<PastRepair>,
    /* Something of it is kept that couldn't be opened here. */
    pub(crate) unsettled: bool,
}

pub(crate) struct Asking {
    workspace_id: String,
    ask: ReplacedAsk,
    held: ReplacedHeld,
    item: Item,
    answers: ReplacedAnswers,
    prior: Integrity,
    proofs: HashMap<String, FileProof>,
}

/* One item's, in the ledger: asked of the store, or due in its key change. Wiped when it is let go of. */
pub(crate) enum Waiting {
    Asking(Box<Asking>),
    Due(Arc<PutBack>),
}

/* ------------------------------------------------------------------ */
/* Who signed it                                                       */
/* ------------------------------------------------------------------ */

fn holds(verdict: GroupVerdict) -> bool {
    matches!(verdict, GroupVerdict::Verified | GroupVerdict::Seen | GroupVerdict::SavedFromLink)
}

/*
 * Whose record it is, and whether their signature holds on it: the writer's own, which is the origin's
 * on a record a key change sealed again, and only while that is what the record says. The last: it is signed in
 * version 2, or after it, and that can't be checked now, for want of a half (whoever wrote it) or of whose it is. In
 * version 1 what can't be checked is settled as a signature that doesn't hold.
 */
fn writer_of(
    judge: &Judge,
    statement: &RecordStatement,
    key_epoch: u64,
    envelope: &[u8],
    by: &SignedBy,
    key: &[u8],
) -> (Option<String>, GroupVerdict, bool) {
    let writer = by.rekey.as_ref().map_or(by.signer.clone(), |rekey| rekey.origin.signer_id.clone());
    let signatures = match &by.rekey {
        Some(rekey) => vec![Some(rekey.signature.as_slice()), rekey.origin.signature.as_deref()],
        None => vec![by.signature.as_deref()],
    };
    let longer: Vec<&[u8]> = signatures.into_iter().flatten().filter(|one| is_longer(one)).collect();
    let is_in_version2 = !longer.is_empty();
    // What isn't signed so by its form has no half anywhere, and what it is can be told as it is.
    let halved: Vec<&[u8]> = longer.into_iter().filter(|one| has_half(one)).collect();
    if !halved.is_empty() && judge.lacks(&halved, [by.signer.as_deref(), writer.as_deref()]) {
        return (writer, GroupVerdict::Unchecked, true);
    }
    let signer = by.signer.as_deref();
    let Some(rekey) = &by.rekey else {
        let said = judge.signed(statement, envelope, signer, by.signature.as_deref());
        return (writer, said.verdict, is_in_version2 && is_untold(said.verdict));
    };
    let said =
        judge.rekeyed(statement, key_epoch, envelope, rekey, signer, Some(Zeroizing::new(key.to_vec())));
    let verdict = if said.bound == Some(true) { said.origin.verdict } else { GroupVerdict::BadSignature };
    (writer, verdict, is_in_version2 && is_untold(said.origin.verdict))
}

fn signed_by(
    signer: &Option<Person>,
    signature: &Option<String>,
    rekey: &Option<Rekey>,
) -> CoreResult<SignedBy> {
    Ok(SignedBy {
        signer: signer.as_ref().map(|person| person.id.clone()),
        signature: signature.as_deref().map(|bytes| decode("signature", bytes, None)).transpose()?,
        rekey: rekey.as_ref().map(Rekey::served).transpose()?,
    })
}

impl Version {
    fn rotating(&self) -> CoreResult<RotatingVersion> {
        let SignedBy { signer, signature, rekey } = signed_by(&self.signer, &self.signature, &self.rekey)?;
        Ok(RotatingVersion {
            version_id: self.id.clone(),
            object_id: self.object_id.clone(),
            content_suite: self.content_suite,
            envelope: decode("envelope", &self.content_key_envelope, None)?,
            signer,
            signature,
            rekey,
            unopened: false,
        })
    }
}

fn same_person(one: &Option<String>, other: &Option<String>) -> bool {
    match (one, other) {
        (Some(one), Some(other)) => one.eq_ignore_ascii_case(other),
        (None, None) => true,
        _ => false,
    }
}

impl Item {
    fn kind(&self) -> CoreResult<NodeKind> {
        match self.node.kind.as_str() {
            "folder" => Ok(NodeKind::Folder),
            "file" => Ok(NodeKind::File),
            _ => Err(input("Unsupported item.")),
        }
    }

    fn version(&self, id: &str) -> CoreResult<&Version> {
        self.versions.iter().find(|version| version.id == id).ok_or_else(|| input("Unsupported item."))
    }

    fn part(&self, is: impl Fn(&Part) -> bool) -> CoreResult<&Part> {
        self.replaced.parts.iter().find(|part| is(part)).ok_or_else(|| input("Unsupported item."))
    }

    fn name_part(&self, version: u64) -> CoreResult<&Part> {
        self.part(|part| part.metadata_version == Some(version))
    }

    fn version_part(&self, id: &str) -> CoreResult<&Part> {
        self.part(|part| part.version_id.as_deref() == Some(id))
    }
}

/* What the signatures say of an item that is asked about, and how an earlier name that goes back is signed. */
fn answers_to(
    judge: &Judge,
    chain: &AcceptedRosters,
    workspace_id: &str,
    ask: &ReplacedAsk,
    held: &ReplacedHeld,
    item: &Item,
) -> CoreResult<(ReplacedAnswers, Integrity)> {
    let node = &item.node;
    let mut answers = ReplacedAnswers::default();
    let mut prior = Integrity::Resealed;
    if let (Some(asked), Some(key)) = (&ask.name, &held.name) {
        let part = item.name_part(asked.version)?;
        let statement = RecordStatement::Metadata {
            statement: MetadataStatement {
                workspace_id: workspace_id.to_owned(),
                node_id: node.id.clone(),
                kind: item.kind()?,
                metadata_version: asked.version,
            },
        };
        let by = signed_by(&part.signer, &part.signature, &part.rekey)?;
        let envelope = decode("envelope", &part.envelope, None)?;
        let (writer, kept, untold) = writer_of(judge, &statement, part.key_epoch, &envelope, &by, key);
        if kept == GroupVerdict::SavedFromLink {
            prior = Integrity::SavedFromLink;
        } else if holds(kept) {
            prior = Integrity::Verified;
        }
        let mut attested = false;
        // The kept one goes back as it is but where an earlier name does, which is signed anew.
        let mut unsure = untold && (asked.part.opens || !asked.current);
        if asked.part.opens {
            let by = signed_by(&node.metadata_signer, &node.metadata_signature, &node.metadata_rekey)?;
            let envelope = decode("envelope", &node.metadata_envelope, None)?;
            for key in &held.present {
                let (present, own, untold) =
                    writer_of(judge, &statement, node.key_epoch, &envelope, &by, key);
                // Somebody who has left wrote it all the same. Without its writer's own record beside
                // it, only the writer of the kept one can have signed it.
                attested |= (holds(own) || own == GroupVerdict::FormerMember)
                    && (by.rekey.is_some() || same_person(&present, &writer));
                unsure |= untold;
            }
        }
        answers.name = Some(ReplacedNameAnswer { attested, holds: holds(kept), unsure: unsure && !attested });
    }
    for asked in ask.versions.iter().filter(|asked| asked.part.shut) {
        let (part, version) = (item.version_part(&asked.id)?, item.version(&asked.id)?);
        let Some((key, _)) = held.versions.get(&asked.id) else { continue };
        let statement = RecordStatement::Version {
            statement: VersionStatement {
                workspace_id: workspace_id.to_owned(),
                node_id: node.id.clone(),
                version_id: version.id.clone(),
                object_id: version.object_id.clone(),
                content_suite: version.content_suite,
            },
            content_root: version.content_root.clone(),
        };
        let by = signed_by(&part.signer, &part.signature, &part.rekey)?;
        let envelope = decode("envelope", &part.envelope, None)?;
        let (writer, verdict, _) = writer_of(judge, &statement, part.key_epoch, &envelope, &by, key);
        if verdict == GroupVerdict::Verified && writer.is_some_and(|writer| is_active(chain, &writer)) {
            answers.versions.insert(asked.id.clone(), ReplacedFile::Signed);
        }
    }
    Ok((answers, prior))
}

impl PutBack {
    /*
     * What the rest of the item does in the change that puts this back: whatever else of it doesn't
     * open was looked at with it, and goes along as it is.
     */
    pub(crate) fn parts(&self, node: &RotatingNode) -> CarriedParts {
        let looks = node.parts.clone().unwrap_or_default();
        CarriedParts {
            name: looks.put_back.is_none(),
            put_back: looks.put_back,
            versions: node.versions.iter().map(|version| version.version_id.clone()).collect(),
            hold: looks.hold || self.unsettled,
        }
    }
}

impl Asking {
    pub(crate) fn is_at(&self, change_seq: u64) -> bool {
        self.ask.change_seq == change_seq
    }

    fn record(
        &self,
        version_id: &str,
        key: &[u8],
        kept: bool,
    ) -> CoreResult<crate::drive::drive::ContentKey> {
        let version = self.item.version(version_id)?;
        let envelope =
            if kept { &self.item.version_part(version_id)?.envelope } else { &version.content_key_envelope };
        let context = VersionContext {
            workspace_id: self.workspace_id.clone(),
            node_id: self.item.node.id.clone(),
            version_id: version.id.clone(),
            object_id: version.object_id.clone(),
        };
        let envelope = decode("envelope", envelope, None)?;
        version_open(context, version.content_suite, key.to_vec(), envelope, version.plaintext_size)
    }

    fn kept_key(&self, version_id: &str) -> CoreResult<&Secret> {
        let held = self.held.versions.get(version_id).ok_or_else(|| input("Unsupported item."))?;
        Ok(&held.0)
    }

    /* The files to ask: every version a signature didn't settle. */
    fn files(&self) -> CoreResult<Vec<AskedFile>> {
        self.ask
            .versions
            .iter()
            .filter(|version| !self.answers.versions.contains_key(&version.id))
            .map(|version| {
                let record = self.record(&version.id, self.kept_key(&version.id)?, true)?;
                Ok(AskedFile { version_id: version.id.clone(), size: record.plaintext_size })
            })
            .collect()
    }

    fn file(&mut self, version_id: &str, said: FileSaid) -> CoreResult<FileStep> {
        let Some((_, own)) = self.held.versions.get(version_id) else {
            return Ok(FileStep::Settled { file: ReplacedFile::Unreachable });
        };
        let step = match said {
            FileSaid::Gone => FileStep::Settled { file: ReplacedFile::Neither },
            FileSaid::Begin => {
                let version = self.item.version(version_id)?;
                let file = StoredFile {
                    workspace_id: self.workspace_id.clone(),
                    object_id: version.object_id.clone(),
                    suite: version.content_suite,
                    nonce: decode("contentNonce", &version.content_nonce, Some(16))?,
                };
                let kept = self.record(version_id, self.kept_key(version_id)?, true)?;
                let present = own.as_ref().and_then(|key| self.record(version_id, key, false).ok());
                let proof = FileProof::new(&file, present, kept);
                let step = proof.step();
                self.proofs.insert(version_id.to_owned(), proof);
                step
            }
            FileSaid::Bytes { bytes } => match self.proofs.get_mut(version_id) {
                Some(proof) => proof.answered(bytes),
                None => FileStep::Settled { file: ReplacedFile::Unreachable },
            },
        };
        if let FileStep::Settled { file } = &step {
            self.proofs.remove(version_id);
            self.answers.versions.insert(version_id.to_owned(), *file);
        }
        Ok(step)
    }

    /* The verdict, and what goes back in the item's key change. */
    fn settle(mut self) -> CoreResult<(ReplacedVerdict, Option<PutBack>)> {
        let verdict = settle_replaced(&self.ask, &self.answers);
        let ReplacedAnswer::PutBack { key, name, versions, .. } = &verdict.answer else {
            return Ok((verdict, None));
        };
        let record = |part: &Part, key: Secret| -> CoreResult<DueRecord> {
            let SignedBy { signer, signature, rekey } =
                signed_by(&part.signer, &part.signature, &part.rekey)?;
            let envelope = decode("envelope", &part.envelope, None)?;
            Ok(DueRecord { envelope, key_epoch: part.key_epoch, signer, signature, rekey, key })
        };
        // An earlier version of a file with past keys goes back in a change of its own, before what is wrong of
        // those: which versions are under a key, a list signed again says.
        let earlier = self
            .item
            .versions
            .iter()
            .filter(|version| version.earlier && versions.contains(&version.id))
            .map(Version::rotating)
            .collect::<CoreResult<Vec<_>>>()?;
        let past = self.held.past.take().filter(|_| earlier.is_empty());
        let due = PutBack {
            change_seq: verdict.change_seq,
            key: self.held.key.take().filter(|_| *key),
            name: match (name, self.held.name.take()) {
                (Some(version), Some(key)) => Some(DueName {
                    metadata_version: *version,
                    prior: self.prior,
                    record: record(self.item.name_part(*version)?, key)?,
                }),
                _ => None,
            },
            versions: versions
                .iter()
                .map(|id| {
                    let key = self.kept_key(id)?.clone();
                    Ok((id.clone(), record(self.item.version_part(id)?, key)?))
                })
                .collect::<CoreResult<_>>()?,
            earlier,
            past,
            unsettled: self.ask.unsettled.is_some()
                || self.answers.name.is_some_and(|name| name.unsure)
                || versions.len() < self.ask.versions.len()
                // What a move left of it is that look's to settle (drive/kept.rs).
                || !self.item.keys.is_empty()
                || !self.item.names.is_empty(),
        };
        Ok((verdict, Some(due)))
    }
}

/* ------------------------------------------------------------------ */
/* The look                                                            */
/* ------------------------------------------------------------------ */

/* The ledger's part of a look, taken under its lock (area_ledger.rs, replaced_ground). */
pub(crate) struct Ground {
    pub(crate) generation: u64,
    pub(crate) user_id: String,
    pub(crate) chain: Arc<AcceptedRosters>,
    pub(crate) id_seed: String,
    pub(crate) keys: Vec<KeptWorkspaceKey>,
    pub(crate) family: KeptFamily,
    pub(crate) judge: Judge,
}

/*
 * The keys the folder had before its present one, from this account's own grants of them, for this look
 * alone (area_grant_open_earlier). Each is opened with the keys the account had when it was granted. One
 * that doesn't open is left out, and the next grant of the same key tried.
 */
fn earlier_keys(
    ground: &Ground,
    workspace_id: &str,
    grants: &[Grant],
    grantees: &[IdentityKeys],
) -> Vec<KeptWorkspaceKey> {
    let mut here: HashSet<u64> = ground.keys.iter().map(|key| key.version).collect();
    let mut keys = vec![];
    for grant in grants {
        if here.contains(&grant.workspace_key_version) {
            continue;
        }
        let Some(grantee) = grantees.iter().find(|keys| keys.key_version == grant.grantee_key_version) else {
            continue;
        };
        let Ok(envelope) = decode("envelope", &grant.envelope, None) else { continue };
        let context = AreaGrantContext {
            group_id: ground.chain.group_id(),
            workspace_id: workspace_id.to_owned(),
            workspace_key_version: grant.workspace_key_version,
            grantee_user_id: ground.user_id.clone(),
            grantee_key_version: grant.grantee_key_version,
            granter_user_id: grant.granter_user_id.clone(),
            roster_version: grant.roster_version,
            roster_digest: grant.roster_digest.clone(),
        };
        let opened = area_grant_open_earlier(
            envelope,
            context,
            Arc::clone(&ground.chain),
            ground.id_seed.clone(),
            ground.user_id.clone(),
            grant.grantee_key_version,
            grantee,
        );
        if let Ok(key) = opened {
            here.insert(grant.workspace_key_version);
            keys.push(KeptWorkspaceKey {
                version: grant.workspace_key_version,
                key: SecretBytes::new(key.to_vec()),
            });
        }
    }
    keys
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl AreaLedger {
    /// What this family manager's device makes of a page of what members'
    /// batches replaced in the folder: each item settled, or the files to ask
    /// first. `page` is the server's answer as it came. `reader` and `writers`
    /// are as [`AreaLedger::record_verdict`] has them, `writers` for everybody
    /// the page names; `grantees`, the identity keys this account has or had,
    /// by which its own grants of the folder's earlier keys open. `changing`:
    /// asked by a walk of the key change that is under way.
    ///
    /// Refused unless the folder can be written now, as
    /// [`AreaLedger::judge_kept`] is, and for a page nothing may be decided
    /// from.
    #[allow(clippy::too_many_arguments)]
    pub fn judge_replaced(
        &self,
        group_id: String,
        workspace_id: String,
        reader: RecordReader,
        writers: Vec<GroupWriter>,
        grantees: Vec<IdentityKeys>,
        page: String,
        changing: bool,
        cache: Option<Arc<SuccessionCache>>,
        halves: Option<Arc<SignatureHalves>>,
    ) -> CoreResult<Vec<ReplacedLook>> {
        let signed: Page = serde_json::from_str(&page).map_err(|_| input(crate::drive::kept::UNREADABLE))?;
        let mut ground = self.replaced_ground(&group_id, &workspace_id, reader, writers, halves, cache)?;
        // Outside the lock: a page can take seconds.
        let earlier = earlier_keys(&ground, &workspace_id, &signed.grants, &grantees);
        ground.keys.extend(earlier);
        let judge = &ground.judge;
        let trust =
            PastTrust { signer: &|id| judge.list_signer(id), here: &|id| is_active(&ground.chain, id) };
        let mut judged = judge_replaced_in(
            &workspace_id,
            &ground.keys,
            Some(&ground.family),
            &page,
            changing,
            None,
            Some(&trust),
        )?;
        let mut items: HashMap<String, Item> =
            signed.items.into_iter().map(|item| (item.node.id.clone(), item)).collect();
        let mut out = vec![];
        let mut waiting = vec![];
        for verdict in judged.verdicts {
            waiting.push((verdict.id.clone(), None));
            out.push(ReplacedLook::Settled { verdict });
        }
        for ask in judged.asks {
            let (Some(item), Some(held)) = (items.remove(&ask.id), judged.held.remove(&ask.id)) else {
                return Err(input(crate::drive::kept::UNREADABLE));
            };
            let (answers, prior) =
                answers_to(&ground.judge, &ground.chain, &workspace_id, &ask, &held, &item)?;
            let (id, change_seq) = (ask.id.clone(), ask.change_seq);
            let asking = Asking {
                workspace_id: workspace_id.clone(),
                ask,
                held,
                item,
                answers,
                prior,
                proofs: HashMap::new(),
            };
            let files = asking.files()?;
            if files.is_empty() {
                let (verdict, due) = asking.settle()?;
                waiting.push((id, due.map(|due| Waiting::Due(Arc::new(due)))));
                out.push(ReplacedLook::Settled { verdict });
            } else {
                waiting.push((id.clone(), Some(Waiting::Asking(Box::new(asking)))));
                out.push(ReplacedLook::Files { id, change_seq, files });
            }
        }
        self.keep_waiting(ground.generation, &workspace_id, waiting)?;
        Ok(out)
    }

    /// One step of asking a file [`AreaLedger::judge_replaced`] named: which
    /// bytes to read next, or what it settled. Begun with [`FileSaid::Begin`],
    /// then given what the store has there. Where the store can't be reached,
    /// nothing is said: the item then waits.
    pub fn replaced_file(
        &self,
        workspace_id: String,
        node_id: String,
        change_seq: u64,
        version_id: String,
        said: FileSaid,
    ) -> CoreResult<FileStep> {
        let gone = FileStep::Settled { file: ReplacedFile::Unreachable };
        // Out of the ledger while it works: a chunk of 8 MiB is opened without holding its lock.
        let Some((generation, mut asking)) = self.take_asking(&workspace_id, &node_id, change_seq) else {
            return Ok(gone);
        };
        let step = asking.file(&version_id, said)?;
        self.keep_waiting(generation, &workspace_id, vec![(node_id, Some(Waiting::Asking(asking)))])?;
        Ok(step)
    }

    /// The verdict on an item whose files were asked. One that is to be put
    /// back is ready for the key change of it, or of the folder named.
    pub fn settle_replaced(
        &self,
        workspace_id: String,
        node_id: String,
        change_seq: u64,
    ) -> CoreResult<ReplacedVerdict> {
        let Some((generation, asking)) = self.take_asking(&workspace_id, &node_id, change_seq) else {
            let answer = ReplacedAnswer::Wait { reason: ReplacedWait::Fetch };
            return Ok(ReplacedVerdict { id: node_id, change_seq, answer, past: false });
        };
        let (verdict, due) = asking.settle()?;
        let due = due.map(|due| Waiting::Due(Arc::new(due)));
        self.keep_waiting(generation, &workspace_id, vec![(node_id, due)])?;
        Ok(verdict)
    }

    /// What this device can open and check of a family folder, as a word that
    /// changes when that does: what an earlier look couldn't be sure of may be
    /// settled then. `key_version` is the account's own.
    pub fn replaced_reach(&self, workspace_id: String, key_version: u64) -> CoreResult<String> {
        let chain = self.chain_of_folder(&workspace_id)?;
        Ok(format!("{}.{key_version}", chain.roster.roster_version))
    }

    /// [`AreaLedger::replaced_reach`] where files have past keys: what is known
    /// here of `writers`, whom [`AreaLedger::judge_replaced`] judges the folder
    /// by, says who may have closed one.
    pub fn replaced_reach_by(
        &self,
        workspace_id: String,
        key_version: u64,
        mut writers: Vec<GroupWriter>,
    ) -> CoreResult<String> {
        writers.sort_by(|one, other| one.user_id.cmp(&other.user_id));
        // Every writer by themselves, with what a device doesn't keep of them.
        let mut said = vec![];
        for writer in &writers {
            let known = serde_json::to_vec(writer).map_err(|_| input("Unsupported item."))?;
            said.extend((known.len() as u64).to_be_bytes());
            said.extend(known);
            said.extend([writer.gone.into(), writer.kept.map_or(0, |kept| kept as u8 + 1)]);
        }
        Ok(format!("{}.{}", self.replaced_reach(workspace_id, key_version)?, digest(&said)))
    }
}
