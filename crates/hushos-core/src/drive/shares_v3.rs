//! Share suite 5 (docs/identity-v3-design.md 3), as
//! `packages/crypto/src/drive/shares-v3.ts` seals it: one node's key between two
//! people of whom at least one is on identity version 3. 6363 bytes when both
//! are, 5883 to somebody on version 2, 5045 by somebody on version 2. Both
//! people's key versions are named, so a seal says which of somebody's
//! identities opens it and which one made it. Nothing calls this yet, and it
//! has no UniFFI export.

use crate::account::identity::IdentityKeys;
use crate::primitives::bytes::{expect_len, KEY_BYTES};
use crate::primitives::error::{input, CoreResult};
use crate::primitives::sealing_v3::{open_v3, seal_v3, SealKindV3};
use crate::primitives::signatures::{identifier, key_version, HybridPublicKey, MAX_SAFE_INTEGER};
use serde_json::{json, Value};

/// What binds a share to its node, epoch and the two people, each at the
/// version of their keys it was sealed with. The granter's version comes with
/// the keys that sign or check it: told apart from them, a wrong one would make
/// a share that opens for nobody.
#[derive(Debug, Clone)]
pub struct ShareContextV5 {
    pub workspace_id: String,
    pub node_id: String,
    pub key_epoch: u64,
    pub grantee_user_id: String,
    pub grantee_key_version: u64,
    pub granter_user_id: String,
}

/* 1 to 2^53 - 1, as the web counts epochs. */
pub(crate) fn key_epoch(value: u64) -> CoreResult<Value> {
    if !(1..=MAX_SAFE_INTEGER).contains(&value) {
        return Err(input("Invalid key epoch."));
    }
    Ok(json!(value))
}

/*
 * ["hushos/drive/share",5,signer,kem,workspaceId,nodeId,keyEpoch,
 *  granteeUserId,granteeKeyVersion,granterUserId,granterKeyVersion]
 */
fn share_kind(ctx: &ShareContextV5, granter_key_version: u64) -> CoreResult<SealKindV3<'static>> {
    Ok(SealKindV3 {
        info: b"hushos/drive/share-key/v5",
        domain: "hushos/drive/share",
        version: 5,
        context: vec![
            json!(identifier(&ctx.workspace_id, "workspace id")?),
            json!(identifier(&ctx.node_id, "node id")?),
            key_epoch(ctx.key_epoch)?,
            json!(identifier(&ctx.grantee_user_id, "user id")?),
            json!(key_version(ctx.grantee_key_version)?),
            json!(identifier(&ctx.granter_user_id, "user id")?),
            json!(key_version(granter_key_version)?),
        ],
        invalid: "Invalid share envelope.",
        unsigned: "This share is not signed by the person who shared it.",
    })
}

/// Seals a node key to a grantee under the granter's hybrid signature, for
/// every pair with at least one of the two on version 3. Two people on version
/// 2 are refused: they have suite 4 ([`crate::share_seal`]). Both of the
/// grantee's keys must be the pinned ones: sealing to an unchecked key is
/// sealing to a stranger.
///
/// ```
/// use hushos_core::*;
/// let open = |user: &str| -> CoreResult<IdentityKeys> {
///     let root = random_bytes(32)?;
///     identity_open_v3(user.into(), root.clone(), identity_create_v3(user.into(), root, 1)?)
/// };
/// let (granter, grantee) = (open("a")?, open("b")?);
/// let ctx = ShareContextV5 {
///     workspace_id: "w".into(), node_id: "n".into(), key_epoch: 1,
///     grantee_user_id: "b".into(), grantee_key_version: 1,
///     granter_user_id: "a".into(),
/// };
/// let node_key = random_bytes(32)?;
/// let envelope = share_seal_v5(ctx.clone(), node_key.clone(), granter.clone(),
///     base64url_decode(grantee.encryption_public_key.clone())?, base64url_decode(grantee.kem_public_key.clone().unwrap())?)?;
/// assert_eq!(envelope.len(), 6363);
/// let pinned = HybridPublicKey {
///     signing_public_key: base64url_decode(granter.signing_public_key.clone())?,
///     ml_dsa_public_key: base64url_decode(granter.ml_dsa_public_key.clone().unwrap())?,
/// };
/// assert_eq!(share_open_v5(envelope, pinned, granter.key_version, grantee, ctx)?, node_key);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
pub fn share_seal_v5(
    ctx: ShareContextV5,
    node_key: Vec<u8>,
    granter: IdentityKeys,
    grantee_public_key: Vec<u8>,
    grantee_kem_public_key: Vec<u8>,
) -> CoreResult<Vec<u8>> {
    expect_len("node key", &node_key, KEY_BYTES)?;
    let kind = share_kind(&ctx, granter.key_version)?;
    seal_v3(&node_key, &grantee_public_key, &grantee_kem_public_key, &granter, &kind)
}

/// The node key inside a suite 5 share. `granter` is the granter's keys at
/// `granter_key_version`, as a pin vouches for them, and `grantee` this
/// account's identity at the version it was sealed to.
pub fn share_open_v5(
    envelope: Vec<u8>,
    granter: HybridPublicKey,
    granter_key_version: u64,
    grantee: IdentityKeys,
    ctx: ShareContextV5,
) -> CoreResult<Vec<u8>> {
    open_v3(&envelope, KEY_BYTES, &[granter], &grantee, &share_kind(&ctx, granter_key_version)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::identity::{identity_create, identity_open, kem_decapsulate, IdentityKeys};
    use crate::account::identity_v3::{identity_create_v3, identity_open_v3};
    use crate::drive::shares::{agree, share_open, share_seal, ShareContext};
    use crate::primitives::bytes::{decode, random};
    use crate::primitives::envelope::open_with_nonce;
    use crate::primitives::error::CoreError;
    use crate::primitives::pq_v3::kem_1024_decapsulate;
    use crate::primitives::signatures::{digest, sign_hybrid};
    use crate::primitives::signatures_v3::sign_hybrid_v3;
    use hkdf::Hkdf;
    use sha2::{Digest as _, Sha256};

    fn ctx() -> ShareContextV5 {
        ShareContextV5 {
            workspace_id: "WS".into(),
            node_id: "Node".into(),
            key_epoch: 2,
            grantee_user_id: "Maya".into(),
            grantee_key_version: 4,
            granter_user_id: "Jamie".into(),
        }
    }

    /* At key version 7, whoever they are. */
    fn person(version: u32) -> IdentityKeys {
        let (user, root) = ("someone".to_string(), random(32));
        if version == 3 {
            let envelope = identity_create_v3(user.clone(), root.clone(), 7).unwrap();
            identity_open_v3(user, root, envelope).unwrap()
        } else {
            identity_open(user.clone(), root.clone(), identity_create(user, root, 7).unwrap()).unwrap()
        }
    }

    fn encryption(keys: &IdentityKeys) -> Vec<u8> {
        decode("k", &keys.encryption_public_key, Some(32)).unwrap()
    }

    fn kem(keys: &IdentityKeys) -> Vec<u8> {
        decode("k", keys.kem_public_key.as_ref().unwrap(), None).unwrap()
    }

    fn pinned(keys: &IdentityKeys) -> HybridPublicKey {
        HybridPublicKey {
            signing_public_key: decode("k", &keys.signing_public_key, Some(32)).unwrap(),
            ml_dsa_public_key: decode("k", keys.ml_dsa_public_key.as_ref().unwrap(), None).unwrap(),
        }
    }

    fn unsigned<T>(result: CoreResult<T>) -> bool {
        matches!(result, Err(CoreError::Sealed(message)) if message == "This share is not signed by the person who shared it.")
    }

    /* The three pairs: who seals, to whom, the envelope's length, the ciphertext's and the signature's. */
    const PAIRS: [(u32, u32, usize, usize, usize); 3] =
        [(3, 3, 6363, 1568, 4691), (3, 2, 5883, 1088, 4691), (2, 3, 5045, 1568, 3373)];

    fn seal(jamie: &IdentityKeys, maya: &IdentityKeys, node_key: &[u8], ctx: ShareContextV5) -> Vec<u8> {
        share_seal_v5(ctx, node_key.to_vec(), jamie.clone(), encryption(maya), kem(maya)).unwrap()
    }

    #[test]
    fn a_share_opens_for_its_grantee_and_with_nothing_changed() {
        for (from, to, length, ciphertext, signature) in PAIRS {
            let (jamie, maya, node_key) = (person(from), person(to), random(32));
            let envelope = seal(&jamie, &maya, &node_key, ctx());
            assert_eq!(envelope.len(), length);
            let open = |envelope: Vec<u8>, ctx| share_open_v5(envelope, pinned(&jamie), 7, maya.clone(), ctx);
            assert!(unsigned(share_open_v5(envelope.clone(), pinned(&jamie), 6, maya.clone(), ctx())));
            assert_eq!(open(envelope.clone(), ctx()).unwrap(), node_key, "{from} to {to}");
            // Any byte, and before anything is decapsulated.
            for at in [0, 32, 32 + ciphertext, 56 + ciphertext, length - signature, length - 1] {
                let mut changed = envelope.clone();
                changed[at] ^= 1;
                assert!(unsigned(open(changed, ctx())), "{from} to {to}, byte {at}");
            }
            let elsewhere = [
                ShareContextV5 { workspace_id: "other".into(), ..ctx() },
                ShareContextV5 { node_id: "other".into(), ..ctx() },
                ShareContextV5 { key_epoch: 3, ..ctx() },
                ShareContextV5 { grantee_user_id: "other".into(), ..ctx() },
                ShareContextV5 { grantee_key_version: 5, ..ctx() },
                ShareContextV5 { granter_user_id: "other".into(), ..ctx() },
            ];
            for ctx in elsewhere {
                assert!(unsigned(open(envelope.clone(), ctx.clone())), "{from} to {to}, {ctx:?}");
            }
        }
    }

    #[test]
    fn it_needs_both_halves_of_the_granters_signature_and_both_of_the_grantees_keys() {
        for (from, to, ..) in PAIRS {
            let (jamie, maya, other) = (person(from), person(to), (person(from), person(to)));
            let envelope = seal(&jamie, &maya, &random(32), ctx());
            for granter in [
                HybridPublicKey { signing_public_key: pinned(&other.0).signing_public_key, ..pinned(&jamie) },
                HybridPublicKey { ml_dsa_public_key: pinned(&other.0).ml_dsa_public_key, ..pinned(&jamie) },
            ] {
                assert!(unsigned(share_open_v5(envelope.clone(), granter, 7, maya.clone(), ctx())));
            }
            let x25519 = IdentityKeys {
                encryption_private_key: other.1.encryption_private_key.clone(),
                encryption_public_key: other.1.encryption_public_key.clone(),
                ..maya.clone()
            };
            let lattice = IdentityKeys { kem_seed: other.1.kem_seed.clone(), ..maya.clone() };
            for grantee in [x25519, lattice] {
                assert!(share_open_v5(envelope.clone(), pinned(&jamie), 7, grantee, ctx()).is_err());
            }
        }
    }

    /* The granter's own hand signs the same sealed bytes for another node: the signature holds, the body doesn't open. */
    #[test]
    fn its_fields_are_bound_to_the_sealed_key_as_well_as_to_the_signature() {
        for (from, to, length, _, signature) in PAIRS {
            let (jamie, maya) = (person(from), person(to));
            let mut envelope = seal(&jamie, &maya, &random(32), ctx());
            envelope.truncate(length - signature);
            let message = format!(
                r#"["hushos/drive/share",5,"{}","{}","ws","other",2,"maya",4,"jamie",7,"{}"]"#,
                if from == 3 { "ml-dsa-87" } else { "ml-dsa-65" },
                if to == 3 { "ml-kem-1024" } else { "ml-kem-768" },
                digest(&envelope),
            );
            let sign = if from == 3 { sign_hybrid_v3 } else { sign_hybrid };
            envelope.extend(sign(&jamie.signing_seed, &jamie.ml_dsa_seed, message.as_bytes()).unwrap());
            let elsewhere = ShareContextV5 { node_id: "other".into(), ..ctx() };
            let opened = share_open_v5(envelope, pinned(&jamie), 7, maya, elsewhere);
            assert!(opened.is_err() && !unsigned(opened));
        }
    }

    /* The body key worked out from the note alone: X25519 and ML-KEM each have to be in it. */
    #[test]
    fn its_key_comes_from_both_agreements_as_the_note_says() {
        for (from, to, _, ciphertext, _) in PAIRS {
            let (jamie, maya, node_key) = (person(from), person(to), random(32));
            let envelope = seal(&jamie, &maya, &node_key, ctx());
            let (ephemeral, rest) = envelope.split_at(32);
            let (ciphertext, rest) = rest.split_at(ciphertext);
            let decapsulate = if to == 3 { kem_1024_decapsulate } else { kem_decapsulate };
            let secret = decapsulate(&maya.kem_seed, ciphertext).unwrap();
            let dh = agree(&maya.encryption_private_key, ephemeral).unwrap();
            let salt = Sha256::digest([ciphertext, ephemeral, &encryption(&maya)].concat());
            let mut key = [0u8; 32];
            Hkdf::<Sha256>::new(Some(&salt), &[dh.as_slice(), secret.as_slice()].concat())
                .expand(b"hushos/drive/share-key/v5", &mut key)
                .unwrap();
            let fields = format!(
                r#"["hushos/drive/share",5,"{}","{}","ws","node",2,"maya",4,"jamie",7]"#,
                if from == 3 { "ml-dsa-87" } else { "ml-dsa-65" },
                if to == 3 { "ml-kem-1024" } else { "ml-kem-768" },
            );
            assert_eq!(
                open_with_nonce(&key, &rest[..24], &rest[24..72], fields.as_bytes()).unwrap(),
                node_key
            );
        }
    }

    /* The two versions' seeds are as long, so nothing but the version tells one identity's from the other's. */
    #[test]
    fn it_never_uses_the_keys_of_one_version_as_the_other_s() {
        let (jamie, maya, old) = (person(3), person(3), person(2));
        let envelope = seal(&jamie, &maya, &random(32), ctx());
        let wrong = share_open_v5(envelope, pinned(&jamie), 7, old.clone(), ctx());
        assert!(matches!(wrong, Err(CoreError::Input(message)) if message == "Invalid identity key."));
        // Suite 4 sealed by somebody on version 3 would be signed by a key nobody has.
        let four = ShareContext {
            workspace_id: "ws".into(),
            node_id: "node".into(),
            key_epoch: 2,
            grantee_user_id: "maya".into(),
            granter_user_id: "jamie".into(),
        };
        let seal_four =
            |by: &IdentityKeys| share_seal(four.clone(), random(32), by.clone(), encryption(&old), kem(&old));
        assert!(seal_four(&jamie).is_err());
        assert!(seal_four(&old).is_ok());
    }

    #[test]
    fn it_is_nothing_to_suite_4_and_leaves_two_people_on_version_2_to_it() {
        let (jamie, old_jamie, old_maya) = (person(3), person(2), person(2));
        let four = ShareContext {
            workspace_id: "ws".into(),
            node_id: "node".into(),
            key_epoch: 2,
            grantee_user_id: "maya".into(),
            granter_user_id: "jamie".into(),
        };
        let five = seal(&jamie, &old_maya, &random(32), ctx());
        assert!(share_open(five, pinned(&old_jamie), old_maya.clone(), four.clone()).is_err());
        let sealed =
            share_seal(four, random(32), old_jamie.clone(), encryption(&old_maya), kem(&old_maya)).unwrap();
        let opened = share_open_v5(sealed, pinned(&old_jamie), 7, old_maya.clone(), ctx());
        assert!(matches!(opened, Err(CoreError::Input(message)) if message == "Invalid share envelope."));
        let both = share_seal_v5(ctx(), random(32), old_jamie, encryption(&old_maya), kem(&old_maya));
        assert!(matches!(both, Err(CoreError::Input(message)) if message == "Invalid identity key."));
    }

    #[test]
    fn it_seals_nothing_to_a_key_that_is_none_and_names_no_version_or_epoch_the_web_refuses() {
        let (jamie, maya) = (person(3), person(3));
        let seal =
            |ctx, node_key, x25519, kem| share_seal_v5(ctx, node_key, jamie.clone(), x25519, kem).is_err();
        assert!(seal(ctx(), random(32), encryption(&maya), vec![]));
        assert!(seal(ctx(), random(32), encryption(&maya), kem(&maya)[1..].to_vec()));
        // An all-zero X25519 key agrees on zeros with everybody.
        assert!(seal(ctx(), random(32), vec![0; 32], kem(&maya)));
        assert!(seal(ctx(), random(31), encryption(&maya), kem(&maya)));
        for value in [0, MAX_SAFE_INTEGER + 1] {
            for ctx in [
                ShareContextV5 { key_epoch: value, ..ctx() },
                ShareContextV5 { grantee_key_version: value, ..ctx() },
            ] {
                assert!(seal(ctx, random(32), encryption(&maya), kem(&maya)));
            }
        }
    }
}
