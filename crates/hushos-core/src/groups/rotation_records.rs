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
    metadata_rekey_with, origin_key_wrap_with, origin_opening_key_with, version_rekey_with, MetadataContext,
    OriginKeyContext, OriginRecord, VersionContext,
};
use crate::drive::links::{link_seal, link_secret_open, link_secret_seal, LinkContext, LINK_KDF_VERSION};
use crate::drive::shares::{share_seal, ShareContext};
use crate::groups::area_ledger::SHARED_IN_FAMILY;
use crate::groups::family_shares::{link_grantee, CarryItem, GranteeKeys, SignedShareRecord};
use crate::primitives::error::{input, CoreResult};
use crate::primitives::signatures::{
    metadata_origin_carry_with, metadata_rekey_sign_with, metadata_resealed_sign_with,
    version_origin_carry_with, version_rekey_sign_with, version_resealed_sign_with, MetadataStatement,
    NodeKind, RecordOrigin, RekeyedMetadata, RekeyedVersion, ServedOrigin, VersionStatement,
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
    /// ML-KEM-768, 1184 bytes; none for a grantee without one (never carried in a family folder).
    pub grantee_kem_public_key: Option<Vec<u8>>,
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
}

/// A version a rotation sealed again.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RotatedVersion {
    pub version_id: String,
    pub record: RotatedRecord,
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
            record: share.record.clone(),
        });
    }
    for link in &node.links {
        items.push(CarryItem {
            id: link.id.clone(),
            node_id: node.node_id.clone(),
            grantee: link_grantee(link.id.clone())?,
            grantee_keys: None,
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
            share_seal(
                ShareContext {
                    workspace_id: workspace_id.to_string(),
                    node_id: node.node_id.clone(),
                    key_epoch,
                    grantee_user_id: share.grantee_user_id.clone(),
                    granter_user_id: granter_user_id.to_string(),
                },
                key.to_vec(),
                granter.clone(),
                share.grantee_public_key.clone(),
                kem.clone(),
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
        Ok(RotatedRecord { envelope: next.clone(), signature: Some(signature), rekey: None, drop_origin })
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
    })
}

/*
 * A node's metadata and versions re-keyed from `old` to `fresh` at
 * `target_epoch` in a family folder (rekeyNode's records, the family judge).
 * Nothing is held; the caller owns both keys.
 */
pub(crate) fn rekey_node_records(
    workspace_id: &str,
    node: &RotatingNode,
    old: &OldKeys,
    fresh: &[u8],
    target_epoch: u64,
    signing_seed: &[u8],
) -> CoreResult<(RotatedRecord, Vec<RotatedVersion>)> {
    let metadata_statement = MetadataStatement {
        workspace_id: workspace_id.to_string(),
        node_id: node.node_id.clone(),
        kind: node.kind,
        metadata_version: node.metadata_version,
    };
    let rekey =
        |served: Served| old.first(|old| rekey_record(&served, old, fresh, target_epoch, signing_seed));
    let metadata = rekey(Served {
        statement: Statement::Metadata(&metadata_statement),
        envelope: &node.metadata_envelope,
        signer: node.metadata_signer.as_deref(),
        signature: node.metadata_signature.as_deref(),
        rekey: node.metadata_rekey.as_ref(),
        key_epoch: node.key_epoch,
    })?;
    let mut versions = Vec::with_capacity(node.versions.len());
    for version in &node.versions {
        let statement = VersionStatement {
            workspace_id: workspace_id.to_string(),
            node_id: node.node_id.clone(),
            version_id: version.version_id.clone(),
            object_id: version.object_id.clone(),
            content_suite: version.content_suite,
        };
        let record = rekey(Served {
            statement: Statement::Version(&statement),
            envelope: &version.envelope,
            signer: version.signer.as_deref(),
            signature: version.signature.as_deref(),
            rekey: version.rekey.as_ref(),
            key_epoch: node.key_epoch,
        })?;
        versions.push(RotatedVersion { version_id: version.version_id.clone(), record });
    }
    Ok((metadata, versions))
}
