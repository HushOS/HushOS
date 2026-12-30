//! The record half of a walk in a family folder (docs/integrity-design.md,
//! "Re-keyed records"), the twin of `rekeyRecord` and `rekeyNode` in
//! `packages/crypto/src/groups/rotation-records.ts`, which the web worker runs.
//! [`crate::AreaLedger::rotate_node`] calls it between making a node's fresh
//! key and marking it pending, so a node whose records do not re-key leaves
//! nothing behind.
//!
//! Every record is sealed again raw under the fresh key, nothing parsed, and
//! signed so that it never claims anyone's authorship:
//!
//! - a record that already carries an origin carries it on, after the same
//!   bound check a reader makes (`*_origin_carry`), or drops it
//!   (`drop_origin`) and is re-sealed when it does not bind, its writer is
//!   gone, or it names a writer with no signature;
//! - a signed record with a named writer becomes its own origin;
//! - anything else is re-sealed as the walker's (decision D6): readers show it
//!   "Re-locked by" the walker, never as written by them. A server and a
//!   removed member can plant unsigned content a walk re-seals so
//!   (docs/integrity-design.md, "What the check does not stop").
//!
//! A family folder's rotation writes no legacy signature beside a re-keyed
//! record (decision D3). The web's personal path (`legacyRecord`, and the
//! legacy signature beside a re-key that `judge` gives) is not here: personal
//! rotations stay with the apps' own re-sealing until the re-keyed form
//! reaches personal folders (W1 in docs/groups-mobile-plan.md).

use crate::account::identity::IdentityKeys;
use crate::drive::drive::{
    metadata_put_back, metadata_read, metadata_rekey_with, origin_key_wrap_with, origin_opening_key_with,
    version_context, version_envelope_len, version_rekey_with, MetadataContext, MetadataRead,
    OriginKeyContext, OriginRecord, VersionContext,
};
use crate::drive::kept::KeptKeys;
use crate::drive::links::{link_seal, link_secret_open, link_secret_seal, LinkContext, LINK_KDF_VERSION};
use crate::drive::ring::{FileAt, FileHistory, FileKeys, PastKeyRing, RingSigner, Secret};
use crate::drive::share_form::{share_seal_to, SealTo};
use crate::drive::shares::ShareContext;
use crate::groups::area_ledger::SHARED_IN_FAMILY;
use crate::groups::family_shares::{link_grantee, CarryItem, GranteeKeys, SignedShareRecord};
use crate::groups::group_verdicts::Closers;
use crate::groups::replaced_look::{DueName, DueRecord, PutBack};
use crate::primitives::envelope::open;
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::signatures::{
    metadata_origin_carry_with, metadata_rekey_sign_with, metadata_reseal_sign_with,
    metadata_resealed_sign_with, version_origin_carry_with, version_rekey_sign_with,
    version_resealed_sign_with, Integrity, MetadataStatement, NodeKind, RecordOrigin, RekeyedMetadata,
    RekeyedVersion, ServedOrigin, VersionStatement,
};
use zeroize::Zeroizing;

/// A re-keyed record's origin as the server serves it (`RekeyView`): the
/// envelope its writer signed, that writer (`None` once their account is
/// gone) and their signature, the key that opens it alone wrapped under the
/// node key at the node's epoch, and the re-keyer's signature.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ServedRekey {
    pub origin: ServedOrigin,
    pub signature: Vec<u8>,
}

/// One version of a node as the rotation work serves it: its envelope, who
/// signed it and how, and any origin an earlier rotation kept.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RotatingVersion {
    pub version_id: String,
    pub object_id: String,
    pub content_suite: u32,
    pub envelope: Vec<u8>,
    pub signer: Option<String>,
    pub signature: Option<Vec<u8>>,
    pub rekey: Option<ServedRekey>,
    /// An earlier key change carried it as it was, as this one does: no key is tried on it.
    #[cfg_attr(feature = "uniffi", uniffi(default = false))]
    pub unopened: bool,
}

/// The name record a member's batch replaced in this key change, as it was
/// (the web's `RotateNodeInput.nameBefore`).
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ReplacedName {
    pub metadata_version: u64,
    pub envelope: Vec<u8>,
    pub signer: Option<String>,
    pub signature: Option<Vec<u8>>,
    pub rekey: Option<ServedRekey>,
}

/// A kept name that goes back in its name's place, signed by what its record
/// verified as (`prior`, as [`crate::metadata_reseal_sign`] has it: refused
/// while that couldn't be checked).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PutBackName {
    pub metadata_version: u64,
    pub envelope: Vec<u8>,
    pub prior: Integrity,
}

/// What a look said of an item whose key opens ([`crate::WalkLooks::parts`]):
/// which name goes in its name's place, if that doesn't open, and what may go
/// along as it is. Without one, a part that doesn't open refuses the item.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct CarriedParts {
    pub put_back: Option<PutBackName>,
    /// Nothing opens its name: it goes along.
    pub name: bool,
    /// The versions that go along.
    pub versions: Vec<String>,
    /// Something may have been left out of the look: what is kept for the item stays.
    pub hold: bool,
}

/// One share of a node as the rotation work serves it (the web's
/// `RotateNodeInput.shares`): its grantee, the keys it would be sealed to
/// again, and in a family folder the record its granter signed
/// (docs/family-sharing-design.md 2), as served beside it.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RotatingShare {
    pub id: String,
    pub grantee_user_id: String,
    /// X25519, 32 bytes.
    pub grantee_public_key: Vec<u8>,
    /// ML-KEM-768 (1184 bytes) or ML-KEM-1024 (1568); none for a grantee without one (never carried in a family folder).
    pub grantee_kem_public_key: Option<Vec<u8>>,
    /// The version of their keys, which a share names once one of the two is on identity version 3.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub grantee_key_version: Option<u64>,
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub record: Option<SignedShareRecord>,
}

/// One link of a node as the rotation work serves it (the web's
/// `RotateNodeInput.links`): whether it has a password, the owner's sealed
/// copy of its secret (none when the server holds none) and the derivation
/// it was made under, and in a family folder its maker's record.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RotatingLink {
    pub id: String,
    pub has_password: bool,
    pub secret_envelope: Option<Vec<u8>>,
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub kdf_version: Option<u32>,
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub record: Option<SignedShareRecord>,
}

/// A node as the rotation work serves it (the web's `RotateNodeInput`): its
/// key envelope as [`crate::RotatingNodeKey`] has it, its metadata and
/// versions with who signed them and any origins kept, and its shares and
/// links: by id alone (`share_ids`, `link_ids`), which refuses the node in a
/// family folder, or whole (`shares`, `links`), which a walk that carries
/// them judges ([`crate::AreaLedger::rotate_node_carrying`]).
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RotatingNode {
    pub node_id: String,
    pub parent_id: String,
    /// The parent's key epoch the fresh key is wrapped under: the walk's target for a rotated parent.
    pub parent_key_epoch: u64,
    /// The node's key epoch now, and the parent epoch its envelope was wrapped under.
    pub key_epoch: u64,
    pub wrapped_parent_key_epoch: u64,
    pub key_envelope: Vec<u8>,
    pub kind: NodeKind,
    pub metadata_version: u64,
    pub metadata_envelope: Vec<u8>,
    pub metadata_signer: Option<String>,
    pub metadata_signature: Option<Vec<u8>>,
    pub metadata_rekey: Option<ServedRekey>,
    pub versions: Vec<RotatingVersion>,
    pub share_ids: Vec<String>,
    pub link_ids: Vec<String>,
    #[cfg_attr(feature = "uniffi", uniffi(default = []))]
    pub shares: Vec<RotatingShare>,
    #[cfg_attr(feature = "uniffi", uniffi(default = []))]
    pub links: Vec<RotatingLink>,
    /// An earlier key change carried the name as it was, as this one does: no key is tried on it.
    #[cfg_attr(feature = "uniffi", uniffi(default = false))]
    pub metadata_unopened: bool,
    /// The epoch its new key takes, where that isn't the walk's target: the item has the target's
    /// already, or a later one, with an envelope that opens for nobody. It is given here by its
    /// previous envelope, or, where a look found its key in a kept one, as it is.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub again_at: Option<u64>,
    /// With `again_at`: the name record the batch that gave the dead key replaced.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub name_before: Option<ReplacedName>,
    /// What a look said of it, as it is now.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub parts: Option<CarriedParts>,
    /// Its change number, by which what a look found to be put back is this row's
    /// ([`crate::AreaLedger::judge_replaced`]). None puts nothing back.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub change_seq: Option<u64>,
    /// A file's past keys, in a change that carries them: its `versions` are then those this change
    /// seals again, and the answer has its `ring` ([`crate::AreaLedger::use_past_signers`] comes
    /// first). None for a folder, and in any other change.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub history: Option<FileHistory>,
}

impl RotatingNode {
    /* Whether the node has any share or link, by id or whole. */
    pub(crate) fn has_grants(&self) -> bool {
        !self.share_ids.is_empty()
            || !self.link_ids.is_empty()
            || !self.shares.is_empty()
            || !self.links.is_empty()
    }
}

/// A re-keyed record's part of a rotation: the origin's opening key under the
/// fresh node key (`originKeyEnvelope`), and the rekeyed statement's signature.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RekeyOut {
    pub origin_key_envelope: Vec<u8>,
    pub signature: Vec<u8>,
}

/// One record a rotation sealed again, and how it is signed: re-keyed
/// (`rekey`, no legacy `signature` in a family folder), or re-sealed with the
/// re-keyer's re-sealed signature alone, `drop_origin` when it dropped an
/// origin that did not bind or names nobody.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RotatedRecord {
    pub envelope: Vec<u8>,
    pub signature: Option<Vec<u8>>,
    pub rekey: Option<RekeyOut>,
    pub drop_origin: bool,
    /// No key opens it: `envelope` is the one it had, nothing is signed, and it is sent as none.
    #[cfg_attr(feature = "uniffi", uniffi(default = false))]
    pub carried: bool,
}

/// A version a rotation sealed again.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RotatedVersion {
    pub version_id: String,
    pub record: RotatedRecord,
    /// From the record a member's batch replaced, in place of the one it has.
    #[cfg_attr(feature = "uniffi", uniffi(default = false))]
    pub from_replaced: bool,
}

/// A share sealed again under a node's fresh key, to the keys its record
/// names; in a family folder also `prev_share_envelope`, the node's current key
/// sealed again by the walker at its current epoch (the walker becomes the
/// share's granter, so the previous envelope another member sealed no longer
/// opens for the grantee). The rotation batch sends it as `prevShareEnvelope`;
/// the server keeps it only where the walker is not already the granter.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RotatedShare {
    pub id: String,
    pub share_envelope: Vec<u8>,
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub prev_share_envelope: Option<Vec<u8>>,
}

/// A link sealed again under a node's fresh key: its link envelope and the
/// owner's copy of its secret, the URL unchanged.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RotatedLink {
    pub id: String,
    pub link_envelope: Vec<u8>,
    pub secret_envelope: Vec<u8>,
}

/// One node of a walk, as the rotation call sends it: the key envelope under
/// the parent's key at the target, and the node's records sealed again under
/// the fresh key; or, for a node already at the target (`rewrap`), only its
/// key wrapped again under its re-keyed parent, its records untouched. A walk
/// that carries shares and links seals the carried ones again too
/// (`shares`, `links`); a link that can't be is in `unsealable_links`, to end.
/// Those of them no key at hand opened are in `unopened_links` too: ended for
/// good once sent, so what is kept of the item is tried first
/// ([`crate::AreaLedger::rotate_node_with_kept`]).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RotatedNode {
    pub node_id: String,
    pub key_envelope: Vec<u8>,
    pub rewrap: bool,
    pub metadata: Option<RotatedRecord>,
    pub versions: Vec<RotatedVersion>,
    #[cfg_attr(feature = "uniffi", uniffi(default = []))]
    pub shares: Vec<RotatedShare>,
    #[cfg_attr(feature = "uniffi", uniffi(default = []))]
    pub links: Vec<RotatedLink>,
    #[cfg_attr(feature = "uniffi", uniffi(default = []))]
    pub unsealable_links: Vec<String>,
    #[cfg_attr(feature = "uniffi", uniffi(default = []))]
    pub unopened_links: Vec<String>,
    /// The kept name that went in its name's place, by its metadata version.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub metadata_from_kept: Option<u64>,
    /// The name a member's batch replaced, that did, by its metadata version.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub metadata_from_replaced: Option<u64>,
    /// What is kept for it stays ([`CarriedParts::hold`]).
    #[cfg_attr(feature = "uniffi", uniffi(default = false))]
    pub hold: bool,
    /// Its key wrapped as it should have been before, to be kept as its previous envelope: a device
    /// that resumes the walk opens what is still under that key with it.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub prev_key_envelope: Option<Vec<u8>>,
    /// A file's past keys, where the change carries them ([`RotatingNode::history`]).
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub ring: Option<PastKeyRing>,
    /// Something of them was put right of what a member's batch replaced.
    #[cfg_attr(feature = "uniffi", uniffi(default = false))]
    pub past_from_replaced: bool,
}

/*
 * A node's shares and links as a key change judges them (the web's carryNode):
 * a share against the grantee keys the walk would seal to, which its record
 * must name; a link by its id. Refused (SHARED_IN_FAMILY) when the node names
 * a share or link by id alone, which nothing here can judge.
 */
pub(crate) fn carry_items(node: &RotatingNode) -> CoreResult<Vec<CarryItem>> {
    let described: std::collections::HashSet<&str> = node
        .shares
        .iter()
        .map(|share| share.id.as_str())
        .chain(node.links.iter().map(|link| link.id.as_str()))
        .collect();
    if node.share_ids.iter().chain(&node.link_ids).any(|id| !described.contains(id.as_str())) {
        return Err(input(SHARED_IN_FAMILY));
    }
    let mut items = Vec::with_capacity(node.shares.len() + node.links.len());
    for share in &node.shares {
        items.push(CarryItem {
            id: share.id.clone(),
            node_id: node.node_id.clone(),
            grantee: share.grantee_user_id.clone(),
            // A share without a KEM key has no keys its record could name.
            grantee_keys: share.grantee_kem_public_key.as_ref().map(|kem| GranteeKeys {
                encryption_public_key: share.grantee_public_key.clone(),
                kem_public_key: kem.clone(),
            }),
            link_keys: None,
            record: share.record.clone(),
        });
    }
    for link in &node.links {
        items.push(CarryItem {
            id: link.id.clone(),
            node_id: node.node_id.clone(),
            grantee: link_grantee(link.id.clone())?,
            grantee_keys: None,
            link_keys: None,
            record: link.record.clone(),
        });
    }
    Ok(items)
}

/* The node with only the shares and links in `carried`, and none named by id alone. */
pub(crate) fn carried_only(node: &RotatingNode, carried: &[String]) -> RotatingNode {
    let carried: std::collections::HashSet<&str> = carried.iter().map(String::as_str).collect();
    RotatingNode {
        shares: node.shares.iter().filter(|share| carried.contains(share.id.as_str())).cloned().collect(),
        links: node.links.iter().filter(|link| carried.contains(link.id.as_str())).cloned().collect(),
        share_ids: vec![],
        link_ids: vec![],
        ..node.clone()
    }
}

/* A node's carried shares and links, sealed again under its fresh key. */
#[derive(Default)]
pub(crate) struct ResealedGrants {
    pub(crate) shares: Vec<RotatedShare>,
    pub(crate) links: Vec<RotatedLink>,
    pub(crate) unsealable_links: Vec<String>,
    pub(crate) unopened_links: Vec<String>,
}

/*
 * The shares and links `node` carries, sealed again from `old` to `fresh` at
 * `target_epoch` (rekeyNode's shares and links): each share to the keys it is
 * served with (a carried one's record named them), signed by `granter` as the
 * share's granter now; each link from the owner's sealed copy of its secret,
 * or unsealable when there is none, it was made under another derivation, it
 * no longer opens, or it has a password the copy does not keep (the link is
 * ended, as the phones always did). The caller passes only what it carries.
 */
pub(crate) fn reseal_grants(
    workspace_id: &str,
    node: &RotatingNode,
    old: &OldKeys,
    fresh: &[u8],
    target_epoch: u64,
    granter_user_id: &str,
    granter: &IdentityKeys,
) -> CoreResult<ResealedGrants> {
    let mut out = ResealedGrants::default();
    for share in &node.shares {
        let kem = share.grantee_kem_public_key.clone().ok_or_else(|| input("Invalid grantee keys."))?;
        let seal_at = |key: &[u8], key_epoch: u64| {
            share_seal_to(
                ShareContext {
                    workspace_id: workspace_id.to_string(),
                    node_id: node.node_id.clone(),
                    key_epoch,
                    grantee_user_id: share.grantee_user_id.clone(),
                    granter_user_id: granter_user_id.to_string(),
                },
                key.to_vec(),
                granter.clone(),
                SealTo {
                    // None is refused where the form names it, and only there.
                    key_version: share.grantee_key_version.unwrap_or(0),
                    encryption_public_key: share.grantee_public_key.clone(),
                    kem_public_key: kem.clone(),
                },
            )
        };
        let share_envelope = seal_at(fresh, target_epoch)?;
        // The walker becomes the share's granter: the node's current key sealed again by them, at
        // its current epoch, keeps what is still under it open to the grantee until the walk
        // finishes (the web's rekeyNode does the same in a family folder).
        let prev_share_envelope = old.present.map(|old| seal_at(old, node.key_epoch)).transpose()?;
        out.shares.push(RotatedShare { id: share.id.clone(), share_envelope, prev_share_envelope });
    }
    for link in &node.links {
        let context = |key_epoch| LinkContext {
            workspace_id: workspace_id.to_string(),
            node_id: node.node_id.clone(),
            key_epoch,
            link_id: link.id.clone(),
        };
        // No sealed secret, or one made under another derivation: the link is ended.
        let Some(envelope) =
            link.secret_envelope.clone().filter(|_| link.kdf_version.is_none_or(|v| v == LINK_KDF_VERSION))
        else {
            out.unsealable_links.push(link.id.clone());
            continue;
        };
        // A secret that no longer opens is a link to end, not a rotation to fail on every retry.
        let Ok(opened) =
            old.first(|old| link_secret_open(context(node.key_epoch), old.to_vec(), envelope.clone()))
        else {
            out.unopened_links.push(link.id.clone());
            out.unsealable_links.push(link.id.clone());
            continue;
        };
        // A password link sealed before the password key was kept cannot be sealed again without it.
        if link.has_password && opened.from_password.is_none() {
            out.unsealable_links.push(link.id.clone());
            continue;
        }
        let stretched =
            Zeroizing::new(opened.from_password.as_ref().map_or_else(|| vec![0u8; 32], |key| key.to_vec()));
        let link_envelope =
            link_seal(context(target_epoch), fresh.to_vec(), opened.secret.to_vec(), stretched.to_vec())?;
        let secret_envelope = link_secret_seal(
            context(target_epoch),
            fresh.to_vec(),
            opened.secret.to_vec(),
            opened.token.clone(),
            stretched.to_vec(),
        )?;
        out.links.push(RotatedLink { id: link.id.clone(), link_envelope, secret_envelope });
    }
    Ok(out)
}

/*
 * The keys a node's records may be under at its present epoch: the present one, none when it opens
 * for nobody, then each one kept (kept.rs). Outside a walk that fell back to those there is the
 * present one alone.
 */
pub(crate) struct OldKeys<'a> {
    pub(crate) present: Option<&'a [u8]>,
    pub(crate) former: Vec<&'a [u8]>,
}

impl<'a> OldKeys<'a> {
    pub(crate) fn only(present: &'a [u8]) -> Self {
        OldKeys { present: Some(present), former: vec![] }
    }

    /* What `open` makes of the first key it takes, or its refusal of the first one tried. */
    fn first<T>(&self, mut open: impl FnMut(&'a [u8]) -> CoreResult<T>) -> CoreResult<T> {
        let mut refusal = None;
        for key in self.present.into_iter().chain(self.former.iter().copied()) {
            match open(key) {
                Ok(opened) => return Ok(opened),
                Err(refused) => refusal = refusal.or(Some(refused)),
            }
        }
        Err(refusal.unwrap_or_else(|| input("This item could not be opened. It may be damaged.")))
    }
}

/* Which record of the node: its metadata, or one version. */
#[derive(Clone, Copy)]
enum Statement<'a> {
    Metadata(&'a MetadataStatement),
    Version(&'a VersionStatement),
}

/* One record as served, with the node key epoch it is under now. */
struct Served<'a> {
    statement: Statement<'a>,
    envelope: &'a [u8],
    signer: Option<&'a str>,
    signature: Option<&'a [u8]>,
    rekey: Option<&'a ServedRekey>,
    key_epoch: u64,
}

/*
 * One record re-sealed raw under `fresh` and signed (module docs): the twin of
 * rekeyRecord with a family folder's judge, which writes no legacy signature
 * beside a re-key.
 */
fn rekey_record(
    served: &Served,
    old: &[u8],
    fresh: &[u8],
    target_epoch: u64,
    signing_seed: &[u8],
) -> CoreResult<RotatedRecord> {
    let next = match served.statement {
        Statement::Metadata(s) => metadata_rekey_with(
            &MetadataContext {
                workspace_id: s.workspace_id.clone(),
                node_id: s.node_id.clone(),
                metadata_version: s.metadata_version,
            },
            old,
            fresh,
            served.envelope,
        )?,
        Statement::Version(s) => version_rekey_with(
            &VersionContext {
                workspace_id: s.workspace_id.clone(),
                node_id: s.node_id.clone(),
                version_id: s.version_id.clone(),
                object_id: s.object_id.clone(),
            },
            s.content_suite,
            old,
            fresh,
            served.envelope,
        )?,
    };
    let resealed = |drop_origin: bool| -> CoreResult<RotatedRecord> {
        let signature = match served.statement {
            Statement::Metadata(s) => metadata_resealed_sign_with(signing_seed, s, &next)?,
            Statement::Version(s) => version_resealed_sign_with(signing_seed, s, &next)?,
        };
        Ok(RotatedRecord {
            envelope: next.clone(),
            signature: Some(signature),
            rekey: None,
            drop_origin,
            carried: false,
        })
    };
    let origin = if let Some(rekey) = served.rekey {
        // The rekeyed statement names the writer: an origin whose writer is gone, or that names a
        // writer with no signature (no state an honest server serves), is dropped.
        let (Some(signer_id), Some(signature)) = (
            rekey.origin.signer_id.clone().filter(|id| !id.is_empty()),
            rekey.origin.signature.clone().filter(|signature| !signature.is_empty()),
        ) else {
            return resealed(true);
        };
        let carried = match served.statement {
            Statement::Metadata(s) => metadata_origin_carry_with(
                old,
                fresh,
                target_epoch,
                &RekeyedMetadata {
                    statement: s.clone(),
                    key_epoch: served.key_epoch,
                    envelope: served.envelope.to_vec(),
                    origin: rekey.origin.clone(),
                    rekey_signature: Some(rekey.signature.clone()),
                },
            )?,
            Statement::Version(s) => version_origin_carry_with(
                old,
                fresh,
                target_epoch,
                &RekeyedVersion {
                    statement: s.clone(),
                    key_epoch: served.key_epoch,
                    envelope: served.envelope.to_vec(),
                    origin: rekey.origin.clone(),
                    rekey_signature: Some(rekey.signature.clone()),
                },
            )?,
        };
        // Not bound: an honest rotation never signs its name under someone else's mismatch.
        let Some(key_envelope) = carried else {
            return resealed(true);
        };
        RecordOrigin { envelope: rekey.origin.envelope.clone(), signer_id, signature, key_envelope }
    } else if let (Some(signer_id), Some(signature)) = (
        served.signer.filter(|id| !id.is_empty()),
        served.signature.filter(|signature| !signature.is_empty()),
    ) {
        // The writer's own record becomes the origin: its opening key, wrapped under the fresh key.
        let (workspace_id, node_id, record) = match served.statement {
            Statement::Metadata(s) => {
                (&s.workspace_id, &s.node_id, OriginRecord::Metadata { metadata_version: s.metadata_version })
            }
            Statement::Version(s) => {
                (&s.workspace_id, &s.node_id, OriginRecord::Version { version_id: s.version_id.clone() })
            }
        };
        let opening = origin_opening_key_with(served.envelope, old)?;
        let key_envelope = origin_key_wrap_with(
            &OriginKeyContext {
                workspace_id: workspace_id.clone(),
                node_id: node_id.clone(),
                key_epoch: target_epoch,
                record,
                origin_envelope: served.envelope.to_vec(),
            },
            fresh,
            &opening[..],
        )?;
        RecordOrigin {
            envelope: served.envelope.to_vec(),
            signer_id: signer_id.to_string(),
            signature: signature.to_vec(),
            key_envelope,
        }
    } else {
        return resealed(false);
    };
    let signature = match served.statement {
        Statement::Metadata(s) => metadata_rekey_sign_with(signing_seed, s, target_epoch, &next, &origin)?,
        Statement::Version(s) => version_rekey_sign_with(signing_seed, s, target_epoch, &next, &origin)?,
    };
    Ok(RotatedRecord {
        envelope: next,
        signature: None,
        rekey: Some(RekeyOut { origin_key_envelope: origin.key_envelope, signature }),
        drop_origin: false,
        carried: false,
    })
}

/* The first of the keys that opens an envelope as `open` tries it. */
fn opening_with<'a>(old: &OldKeys<'a>, mut opens: impl FnMut(&[u8]) -> bool) -> Option<&'a [u8]> {
    old.present.into_iter().chain(old.former.iter().copied()).find(|key| opens(key))
}

/* A record nothing opens, as it goes along. */
fn carried_record(envelope: &[u8]) -> RotatedRecord {
    RotatedRecord {
        envelope: envelope.to_vec(),
        signature: None,
        rekey: None,
        drop_origin: false,
        carried: true,
    }
}

fn damaged() -> CoreError {
    CoreError::Sealed("This item could not be opened. It may be damaged.".into())
}

/*
 * Whether `key` opens the node's name and every version of it: what a key found under its folder's
 * present one has to do to count (opensWhole). A part marked as one nothing opens never does.
 */
pub(crate) fn opens_whole(workspace_id: &str, node: &RotatingNode, key: &[u8]) -> bool {
    let name = MetadataContext {
        workspace_id: workspace_id.to_string(),
        node_id: node.node_id.clone(),
        metadata_version: node.metadata_version,
    };
    !node.metadata_unopened
        && !matches!(metadata_read(&name, key, &node.metadata_envelope), MetadataRead::Unopened)
        && node.versions.iter().all(|version| {
            let context = VersionContext {
                workspace_id: workspace_id.to_string(),
                node_id: node.node_id.clone(),
                version_id: version.version_id.clone(),
                object_id: version.object_id.clone(),
            };
            let opens = || {
                let length = version_envelope_len(version.content_suite).ok()?;
                let context = version_context(&context, version.content_suite).ok()?;
                let sealed = Some(&version.envelope).filter(|envelope| envelope.len() == length)?;
                open(key, sealed, &context).map(Zeroizing::new).ok()
            };
            !version.unopened && opens().is_some()
        })
}

/* A node's records sealed again, and the kept name that went in its name's place. */
pub(crate) struct RekeyedRecords {
    pub(crate) metadata: RotatedRecord,
    pub(crate) from_kept: Option<u64>,
    /* Or the name a member's batch replaced, by its version. */
    pub(crate) from_replaced: Option<u64>,
    pub(crate) versions: Vec<RotatedVersion>,
}

/*
 * A node's metadata and versions re-keyed from `old` to `fresh` at
 * `target_epoch` in a family folder (rekeyNode's records, the family judge).
 * Nothing is held; the caller owns both keys.
 *
 * Beside the dead key a batch gave the item (`again_at`), what its writers sealed under the one
 * before it: the record is made of that again, as if that batch had never been.
 *
 * `due`: what goes back of what a member's batch replaced, tried before anything the item has now. Each
 * is sealed again from the kept record, under the key and at the epoch that one had.
 */
pub(crate) fn rekey_node_records(
    workspace_id: &str,
    node: &RotatingNode,
    old: &OldKeys,
    fresh: &[u8],
    target_epoch: u64,
    signing_seed: &[u8],
    due: Option<&PutBack>,
) -> CoreResult<RekeyedRecords> {
    let before = |rekey: &Option<ServedRekey>| {
        let origin = &rekey.as_ref().filter(|_| node.again_at.is_some())?.origin;
        let said = |text: &Option<String>| text.as_ref().is_some_and(|text| !text.is_empty());
        (said(&origin.signer_id) && origin.signature.as_ref().is_some_and(|bytes| !bytes.is_empty()))
            .then(|| origin.clone())
    };
    let due_name = due.and_then(|due| due.name.as_ref());
    let (metadata, from_kept) = match due_name {
        Some(name) => (replaced_name(workspace_id, node, name, fresh, target_epoch, signing_seed)?, None),
        None => {
            let origin = before(&node.metadata_rekey);
            rekey_name(workspace_id, node, old, fresh, target_epoch, signing_seed, origin)?
        }
    };
    let mut versions = Vec::with_capacity(node.versions.len());
    for version in &node.versions {
        let statement = VersionStatement {
            workspace_id: workspace_id.to_string(),
            node_id: node.node_id.clone(),
            version_id: version.version_id.clone(),
            object_id: version.object_id.clone(),
            content_suite: version.content_suite,
        };
        let context = version_context(
            &VersionContext {
                workspace_id: workspace_id.to_string(),
                node_id: node.node_id.clone(),
                version_id: version.version_id.clone(),
                object_id: version.object_id.clone(),
            },
            version.content_suite,
        )?;
        let length = version_envelope_len(version.content_suite)?;
        let under = |envelope: &[u8]| {
            (envelope.len() == length)
                .then(|| opening_with(old, |key| open(key, envelope, &context).map(Zeroizing::new).is_ok()))
                .flatten()
        };
        let served = Served {
            statement: Statement::Version(&statement),
            envelope: &version.envelope,
            signer: version.signer.as_deref(),
            signature: version.signature.as_deref(),
            rekey: version.rekey.as_ref(),
            key_epoch: node.key_epoch,
        };
        let origin = before(&version.rekey);
        let back = due.and_then(|due| due.versions.get(&version.version_id));
        let record = if let Some(back) = back {
            rekey_record(&back.served(served.statement), &back.key, fresh, target_epoch, signing_seed)?
        } else if version.unopened {
            carried_record(&version.envelope)
        } else if let Some(key) = under(&version.envelope) {
            rekey_record(&served, key, fresh, target_epoch, signing_seed)?
        } else if let Some((origin, key)) =
            origin.as_ref().and_then(|origin| Some((origin, under(&origin.envelope)?)))
        {
            let served = Served {
                envelope: &origin.envelope,
                signer: origin.signer_id.as_deref(),
                signature: origin.signature.as_deref(),
                rekey: None,
                ..served
            };
            rekey_record(&served, key, fresh, target_epoch, signing_seed)?
        } else if node.parts.as_ref().is_some_and(|parts| parts.versions.contains(&version.version_id)) {
            carried_record(&version.envelope)
        } else {
            return Err(damaged());
        };
        let from_replaced = back.is_some();
        versions.push(RotatedVersion { version_id: version.version_id.clone(), record, from_replaced });
    }
    let from_replaced = due_name.map(|name| name.metadata_version);
    Ok(RekeyedRecords { metadata, from_kept, from_replaced, versions })
}

/*
 * The past keys of a file in its key change, where the change carries them. The key that ends is the one
 * its records are read with first: the one going back, else the one a look called right, else its present one.
 */
#[allow(clippy::too_many_arguments)]
pub(crate) fn rekey_past(
    workspace_id: &str,
    node: &RotatingNode,
    old: &OldKeys,
    kept: Option<&KeptKeys>,
    fresh: &[u8],
    target_epoch: u64,
    signing_seed: &[u8],
    due: Option<&PutBack>,
    closers: Option<&Closers>,
) -> CoreResult<Option<PastKeyRing>> {
    let Some(history) = &node.history else { return Ok(None) };
    // Asked for with nobody to judge it by: the app says who first (use_past_signers).
    let closers = closers.ok_or_else(|| input("Unsupported item."))?;
    let goes_back = due.is_some_and(|due| due.key.is_some());
    let right = kept.filter(|_| !goes_back).and_then(|kept| kept.called_right(&node.node_id, node.key_epoch));
    let secret = |key: &[u8]| -> Secret { Zeroizing::new(key.to_vec()) };
    let own = right
        .cloned()
        .or_else(|| old.present.or_else(|| old.former.first().copied()).map(secret))
        .ok_or_else(damaged)?;
    let others = old.present.into_iter().chain(old.former.iter().copied());
    let keys = FileKeys {
        others: others.filter(|key| **key != **own).map(secret).collect(),
        earlier: kept.map_or_else(Vec::new, |kept| kept.had_before(&node.node_id, node.key_epoch)),
        own,
    };
    let ring = history.rekeyed(
        FileAt { workspace_id, node_id: &node.node_id },
        node.kind,
        node.key_epoch,
        keys,
        fresh,
        target_epoch,
        due.and_then(|due| due.past.as_ref()),
        due.map_or(&[], |due| &due.earlier),
        goes_back,
        RingSigner { user_id: &closers.user_id, key_version: closers.past.key_version, signing_seed },
        &|user_id| closers.signer(user_id),
    )?;
    Ok(Some(ring))
}

impl DueRecord {
    fn served<'a>(&'a self, statement: Statement<'a>) -> Served<'a> {
        Served {
            statement,
            envelope: &self.envelope,
            signer: self.signer.as_deref(),
            signature: self.signature.as_deref(),
            rekey: self.rekey.as_ref(),
            key_epoch: self.key_epoch,
        }
    }
}

/* As the rename that puts an earlier name back would: the same words, at the version after this one. */
fn as_new_name(
    node: &RotatingNode,
    from: &MetadataContext,
    envelope: &[u8],
    key: &[u8],
    fresh: &[u8],
    signing_seed: &[u8],
    prior: Integrity,
) -> CoreResult<RotatedRecord> {
    let next = MetadataStatement {
        workspace_id: from.workspace_id.clone(),
        node_id: node.node_id.clone(),
        kind: node.kind,
        metadata_version: node.metadata_version + 1,
    };
    let envelope = metadata_put_back(from, next.metadata_version, key, fresh, envelope)?;
    let signature = metadata_reseal_sign_with(signing_seed, prior, &next, &envelope)?;
    Ok(RotatedRecord {
        envelope,
        signature: Some(signature),
        rekey: None,
        drop_origin: false,
        carried: false,
    })
}

/* The name a member's batch replaced: at the item's own version as its record was, else as a new one. */
fn replaced_name(
    workspace_id: &str,
    node: &RotatingNode,
    name: &DueName,
    fresh: &[u8],
    target_epoch: u64,
    signing_seed: &[u8],
) -> CoreResult<RotatedRecord> {
    let DueName { metadata_version, prior, record } = name;
    let (workspace_id, node_id) = (workspace_id.to_string(), node.node_id.clone());
    if *metadata_version != node.metadata_version {
        let from = MetadataContext { workspace_id, node_id, metadata_version: *metadata_version };
        return as_new_name(node, &from, &record.envelope, &record.key, fresh, signing_seed, *prior);
    }
    let statement =
        MetadataStatement { workspace_id, node_id, kind: node.kind, metadata_version: *metadata_version };
    let served = record.served(Statement::Metadata(&statement));
    rekey_record(&served, &record.key, fresh, target_epoch, signing_seed)
}

/* The name's record, by the first of what may stand for it that a key opens (rekeyNode's rekeyName). */
fn rekey_name(
    workspace_id: &str,
    node: &RotatingNode,
    old: &OldKeys,
    fresh: &[u8],
    target_epoch: u64,
    signing_seed: &[u8],
    origin: Option<ServedOrigin>,
) -> CoreResult<(RotatedRecord, Option<u64>)> {
    let statement = MetadataStatement {
        workspace_id: workspace_id.to_string(),
        node_id: node.node_id.clone(),
        kind: node.kind,
        metadata_version: node.metadata_version,
    };
    let context = |metadata_version| MetadataContext {
        workspace_id: workspace_id.to_string(),
        node_id: node.node_id.clone(),
        metadata_version,
    };
    // Junk sealed under the item's own key is no name.
    let under = |envelope: &[u8], version| {
        opening_with(old, |key| {
            !matches!(metadata_read(&context(version), key, envelope), MetadataRead::Unopened)
        })
    };
    if !node.metadata_unopened {
        let served = Served {
            statement: Statement::Metadata(&statement),
            envelope: &node.metadata_envelope,
            signer: node.metadata_signer.as_deref(),
            signature: node.metadata_signature.as_deref(),
            rekey: node.metadata_rekey.as_ref(),
            key_epoch: node.key_epoch,
        };
        // Or the record that batch replaced, where the origin is older than the key before it.
        let saved = node
            .name_before
            .as_ref()
            .filter(|name| node.again_at.is_some() && name.metadata_version == node.metadata_version);
        let ways = [
            Some(served),
            origin.as_ref().map(|origin| Served {
                statement: Statement::Metadata(&statement),
                envelope: &origin.envelope,
                signer: origin.signer_id.as_deref(),
                signature: origin.signature.as_deref(),
                rekey: None,
                key_epoch: node.key_epoch,
            }),
            saved.map(|name| Served {
                statement: Statement::Metadata(&statement),
                envelope: &name.envelope,
                signer: name.signer.as_deref(),
                signature: name.signature.as_deref(),
                rekey: name.rekey.as_ref(),
                key_epoch: node.key_epoch,
            }),
        ];
        for served in ways.into_iter().flatten() {
            if let Some(key) = under(served.envelope, node.metadata_version) {
                return Ok((rekey_record(&served, key, fresh, target_epoch, signing_seed)?, None));
            }
        }
    }
    let back = node.parts.as_ref().and_then(|parts| parts.put_back.as_ref());
    if let Some((back, key)) =
        back.and_then(|back| Some((back, under(&back.envelope, back.metadata_version)?)))
    {
        let from = context(back.metadata_version);
        let record = as_new_name(node, &from, &back.envelope, key, fresh, signing_seed, back.prior)?;
        return Ok((record, Some(back.metadata_version)));
    }
    // Marked by an earlier change, or a look found that nothing opens it.
    if node.metadata_unopened || node.parts.as_ref().is_some_and(|parts| parts.name) {
        return Ok((carried_record(&node.metadata_envelope), None));
    }
    Err(damaged())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::identity::{identity_create, identity_open, public_identity};
    use crate::account::identity_v3::{identity_open_v3, identity_upgrade_v3};
    use crate::drive::share_form::{share_granter_keys, share_open_with_any};
    use crate::primitives::bytes::{decode, random};

    /* Nothing signed in version 1 says whose it is, and the change goes on all the same, its writer's record kept. */
    #[test]
    fn a_file_in_suite_4_is_locked_again_with_its_writer_s_record() {
        let [old, fresh, seed, key] = [random(32), random(32), random(32), random(32)];
        let id = |n: u8| format!("{n:08x}-1111-4111-8111-111111111111");
        let statement = VersionStatement {
            workspace_id: id(1),
            node_id: id(2),
            version_id: id(3),
            object_id: id(4),
            content_suite: 4,
        };
        let place =
            VersionContext { workspace_id: id(1), node_id: id(2), version_id: id(3), object_id: id(4) };
        let content = crate::ContentKey {
            key: key.clone().into(),
            plaintext_size: 5,
            thumbnail_bytes: 0,
            thumbnail_hash: None,
        };
        let envelope = crate::version_reseal(place.clone(), 4, old.clone(), content).unwrap();
        let [writer, signature] = [id(5), "a".repeat(64)];
        let served = Served {
            statement: Statement::Version(&statement),
            envelope: &envelope,
            signer: Some(&writer),
            signature: Some(signature.as_bytes()),
            rekey: None,
            key_epoch: 1,
        };
        let record = rekey_record(&served, &old, &fresh, 2, &seed).unwrap();
        assert!(record.rekey.is_some() && record.signature.is_none() && !record.carried);
        assert_eq!(crate::version_open(place, 4, fresh, record.envelope, None).unwrap().key, key);
    }

    /*
     * Somebody a folder is shared with moved to version 3 keys: the walk seals to those, in the form
     * the server takes from a walker on version 2, and names the version, without which it seals nothing.
     */
    #[test]
    fn a_share_is_sealed_again_to_a_grantee_on_version_3() {
        let (user, root) = ("maya".to_string(), random(32));
        let old = identity_create(user.clone(), root.clone(), 1).unwrap();
        let next = identity_upgrade_v3(user.clone(), root.clone(), old).unwrap().identity;
        let maya = identity_open_v3(user.clone(), root.clone(), next).unwrap();
        let jamies = identity_create("jamie".into(), root.clone(), 1).unwrap();
        let jamie = identity_open("jamie".into(), root, jamies.clone()).unwrap();
        let signer = public_identity(jamies).unwrap();
        let kem = decode("k", maya.kem_public_key.as_ref().unwrap(), None).unwrap();
        let share = RotatingShare {
            id: "share".into(),
            grantee_user_id: user,
            grantee_public_key: decode("k", &maya.encryption_public_key, None).unwrap(),
            grantee_kem_public_key: Some(kem),
            grantee_key_version: Some(maya.key_version),
            record: None,
        };
        let node = |share: RotatingShare| RotatingNode {
            node_id: "node".into(),
            parent_id: "ws".into(),
            parent_key_epoch: 1,
            key_epoch: 1,
            wrapped_parent_key_epoch: 1,
            key_envelope: vec![],
            kind: NodeKind::Folder,
            metadata_version: 1,
            metadata_envelope: vec![],
            metadata_signer: None,
            metadata_signature: None,
            metadata_rekey: None,
            versions: vec![],
            share_ids: vec![],
            link_ids: vec![],
            shares: vec![share],
            links: vec![],
            metadata_unopened: false,
            again_at: None,
            name_before: None,
            parts: None,
            change_seq: None,
            history: None,
        };
        let (present, fresh) = (random(32), random(32));
        let reseal = |share: RotatingShare| {
            reseal_grants("ws", &node(share), &OldKeys::only(&present), &fresh, 2, "jamie", &jamie)
        };
        let out = reseal(share.clone()).unwrap().shares.remove(0);
        let granters =
            share_granter_keys("jamie".into(), 1, signer.signing_public_key, signer.ml_dsa_public_key, None)
                .unwrap();
        for (envelope, key_epoch, key) in
            [(out.share_envelope, 2, &fresh), (out.prev_share_envelope.unwrap(), 1, &present)]
        {
            assert_eq!(envelope.len(), 5045);
            let ctx = ShareContext {
                workspace_id: "ws".into(),
                node_id: "node".into(),
                key_epoch,
                grantee_user_id: "maya".into(),
                granter_user_id: "jamie".into(),
            };
            assert_eq!(
                &share_open_with_any(envelope, granters.clone(), vec![maya.clone()], ctx).unwrap(),
                key
            );
        }
        assert!(reseal(RotatingShare { grantee_key_version: None, ..share }).is_err());
    }
}
