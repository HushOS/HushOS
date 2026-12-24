//! Which form a share takes between two people (docs/identity-v3-design.md 3),
//! as `packages/crypto/src/drive/share-form.ts` decides it: suite 4 while both
//! are on identity version 2, suite 5 once one of them isn't. Their keys say
//! which, by length, and an envelope's length says which it is.

use crate::account::identity::{IdentityKeys, SuccessionSigner};
use crate::account::identity_v3::{upgrade_verify, UpgradeLink};
use crate::drive::shares::{share_open, share_seal, ShareContext};
use crate::drive::shares_v3::{share_open_v5, share_seal_v5, ShareContextV5};
use crate::primitives::bytes::decode;
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::identity_signatures::is_ml_dsa_public_key;
use crate::primitives::signatures::HybridPublicKey;
use crate::primitives::sizes::{
    ED25519, ML_DSA_65, ML_DSA_87, ML_KEM_768, SHARE_4, SHARE_5_65_1024, SHARE_5_87_1024, SHARE_5_87_768,
};

/// Whom a share is sealed to: their keys as the pin vouches for them, and the
/// version those keys are.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SealTo {
    pub key_version: u64,
    /// X25519, 32 bytes.
    pub encryption_public_key: Vec<u8>,
    /// ML-KEM-768 (1184 bytes), or ML-KEM-1024 (1568) of somebody on version 3.
    pub kem_public_key: Vec<u8>,
}

/// The keys somebody signed shares with under one version of their identity.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct GranterKeys {
    pub key_version: u64,
    pub keys: HybridPublicKey,
}

fn v5(ctx: ShareContext, grantee_key_version: u64) -> ShareContextV5 {
    ShareContextV5 {
        workspace_id: ctx.workspace_id,
        node_id: ctx.node_id,
        key_epoch: ctx.key_epoch,
        grantee_user_id: ctx.grantee_user_id,
        grantee_key_version,
        granter_user_id: ctx.granter_user_id,
    }
}

/// Seals a node key to a grantee under the granter's hybrid signature, in the
/// one form the server takes between two people of their versions. Both of the
/// grantee's keys must be the pinned ones: sealing to an unchecked key is
/// sealing to a stranger.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn share_seal_to(
    ctx: ShareContext,
    node_key: Vec<u8>,
    granter: IdentityKeys,
    grantee: SealTo,
) -> CoreResult<Vec<u8>> {
    let SealTo { key_version, encryption_public_key, kem_public_key } = grantee;
    if granter.identity_version != 3 && kem_public_key.len() == ML_KEM_768.public_key {
        return share_seal(ctx, node_key, granter, encryption_public_key, kem_public_key);
    }
    share_seal_v5(v5(ctx, key_version), node_key, granter, encryption_public_key, kem_public_key)
}

/// The keys a granter's shares may be signed with: the present ones, as the
/// reader's pin vouches for them, and the ones their own upgrade replaced.
/// Those are in no pin. They count because the link names them and both of the
/// keys that are pinned signed it, so they stop counting once the person
/// replaces their keys: the link doesn't lead to the present ones then.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn share_granter_keys(
    user_id: String,
    key_version: u64,
    signing_public_key: String,
    ml_dsa_public_key: String,
    upgrade: Option<UpgradeLink>,
) -> CoreResult<Vec<GranterKeys>> {
    let signing = decode("signingPublicKey", &signing_public_key, Some(ED25519.public_key))?;
    let ml_dsa = decode("mlDsaPublicKey", &ml_dsa_public_key, None)?;
    if !is_ml_dsa_public_key(&ml_dsa) {
        return Err(input("Invalid ML-DSA key."));
    }
    let mut all = vec![GranterKeys {
        key_version,
        keys: HybridPublicKey { signing_public_key: signing.clone(), ml_dsa_public_key: ml_dsa },
    }];
    let Some(link) = upgrade.filter(|link| link.new_ml_dsa_public_key == ml_dsa_public_key) else {
        return Ok(all);
    };
    let signer =
        SuccessionSigner { signing_public_key, ml_dsa_public_key: link.old_ml_dsa_public_key.clone() };
    if upgrade_verify(user_id, link.clone(), signer) {
        all.push(GranterKeys {
            key_version: link.old_key_version,
            keys: HybridPublicKey {
                signing_public_key: signing,
                ml_dsa_public_key: decode(
                    "oldMlDsaPublicKey",
                    &link.old_ml_dsa_public_key,
                    Some(ML_DSA_65.public_key),
                )?,
            },
        });
    }
    Ok(all)
}

/// A share opened with the first of this account's identities it was sealed to.
/// The granter's signature is checked before anything is decapsulated. In suite
/// 5 it names the version of the grantee's keys, so it holds for the identity
/// the share was sealed to and for no other; in suite 4 it holds for all alike.
/// `granters` are [`share_granter_keys`]'; what is said when none of them opens
/// it is what the first identity met.
///
/// ```
/// use hushos_core::*;
/// let (jamies, mayas) = (random_bytes(32)?, random_bytes(32)?);
/// let jamie = identity_open("a".into(), jamies.clone(), identity_create("a".into(), jamies, 1)?)?;
/// let old = identity_create("b".into(), mayas.clone(), 1)?;
/// let upgraded = identity_upgrade_v3("b".into(), mayas.clone(), old.clone())?;
/// let maya = identity_open_v3("b".into(), mayas.clone(), upgraded.identity)?;
/// let ctx = ShareContext {
///     workspace_id: "w".into(), node_id: "n".into(), key_epoch: 1,
///     grantee_user_id: "b".into(), granter_user_id: "a".into(),
/// };
/// let node_key = random_bytes(32)?;
/// let envelope = share_seal_to(ctx.clone(), node_key.clone(), jamie.clone(), SealTo {
///     key_version: maya.key_version,
///     encryption_public_key: base64url_decode(maya.encryption_public_key.clone())?,
///     kem_public_key: base64url_decode(maya.kem_public_key.clone().unwrap())?,
/// })?;
/// // Between somebody on version 2 and somebody on version 3.
/// assert_eq!(envelope.len(), 5045);
/// let granters = share_granter_keys("a".into(), jamie.key_version, jamie.signing_public_key.clone(),
///     jamie.ml_dsa_public_key.clone().unwrap(), None)?;
/// let mine = vec![maya, identity_open("b".into(), mayas, old)?];
/// assert_eq!(share_open_with_any(envelope, granters, mine, ctx)?, node_key);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn share_open_with_any(
    envelope: Vec<u8>,
    granters: Vec<GranterKeys>,
    identities: Vec<IdentityKeys>,
    ctx: ShareContext,
) -> CoreResult<Vec<u8>> {
    let signed_with = match envelope.len() {
        SHARE_4 | SHARE_5_65_1024 => ML_DSA_65.public_key,
        SHARE_5_87_768 | SHARE_5_87_1024 => ML_DSA_87.public_key,
        _ => return Err(input("Invalid share envelope.")),
    };
    let Some(granter) = granters.into_iter().find(|by| by.keys.ml_dsa_public_key.len() == signed_with) else {
        return Err(CoreError::Sealed("This share is not signed by the person who shared it.".into()));
    };
    let mut failure = None;
    for identity in identities {
        let opened = if envelope.len() == SHARE_4 {
            share_open(envelope.clone(), granter.keys.clone(), identity, ctx.clone())
        } else {
            let to = v5(ctx.clone(), identity.key_version);
            share_open_v5(envelope.clone(), granter.keys.clone(), granter.key_version, identity, to)
        };
        match opened {
            Ok(key) => return Ok(key),
            Err(error) => failure = failure.or(Some(error)),
        }
    }
    Err(failure.unwrap_or_else(|| CoreError::Sealed("This share could not be opened.".into())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::identity::{identity_create, identity_open, IdentityEnvelope};
    use crate::account::identity_v3::{identity_open_v3, identity_replace_v3, identity_upgrade_v3};
    use crate::primitives::bytes::random;

    /* An account before its upgrade, after it, and once more after replacing its keys. */
    struct Person {
        two: IdentityKeys,
        three: IdentityKeys,
        later: IdentityKeys,
        link: UpgradeLink,
    }

    fn person(user_id: &str) -> Person {
        let (user, root) = (user_id.to_string(), random(32));
        let old = identity_create(user.clone(), root.clone(), 1).unwrap();
        let next = identity_upgrade_v3(user.clone(), root.clone(), old.clone()).unwrap();
        let later = identity_replace_v3(user.clone(), root.clone(), next.identity.clone()).unwrap();
        let open =
            |envelope: IdentityEnvelope| identity_open_v3(user.clone(), root.clone(), envelope).unwrap();
        Person {
            two: identity_open(user.clone(), root.clone(), old).unwrap(),
            three: open(next.identity),
            later: open(later.identity),
            link: next.link,
        }
    }

    fn ctx() -> ShareContext {
        ShareContext {
            workspace_id: "ws".into(),
            node_id: "node".into(),
            key_epoch: 2,
            grantee_user_id: "maya".into(),
            granter_user_id: "jamie".into(),
        }
    }

    fn seal(node_key: &[u8], to: &IdentityKeys, by: &IdentityKeys) -> Vec<u8> {
        let grantee = SealTo {
            key_version: to.key_version,
            encryption_public_key: decode("k", &to.encryption_public_key, None).unwrap(),
            kem_public_key: decode("k", to.kem_public_key.as_ref().unwrap(), None).unwrap(),
        };
        share_seal_to(ctx(), node_key.to_vec(), by.clone(), grantee).unwrap()
    }

    /* Opened as from Jamie, whose keys now are `granter`'s. */
    fn open(
        envelope: &[u8],
        granter: &IdentityKeys,
        link: Option<&UpgradeLink>,
        with: &[&IdentityKeys],
    ) -> CoreResult<Vec<u8>> {
        let granters = share_granter_keys(
            "jamie".into(),
            granter.key_version,
            granter.signing_public_key.clone(),
            granter.ml_dsa_public_key.clone().unwrap(),
            link.cloned(),
        )?;
        share_open_with_any(envelope.to_vec(), granters, with.iter().map(|&one| one.clone()).collect(), ctx())
    }

    fn unsigned(result: CoreResult<Vec<u8>>) -> bool {
        matches!(result, Err(CoreError::Sealed(message)) if message == "This share is not signed by the person who shared it.")
    }

    /* The lengths are the server's: it refuses any other between two people of these versions. */
    #[test]
    fn a_share_has_the_one_form_the_server_takes_and_opens_before_and_after_an_upgrade() {
        let (jamie, maya) = (person("jamie"), person("maya"));
        for (by, to, length) in [
            (&jamie.two, &maya.two, 4565),
            (&jamie.two, &maya.three, 5045),
            (&jamie.three, &maya.two, 5883),
            (&jamie.three, &maya.three, 6363),
        ] {
            let node_key = random(32);
            let envelope = seal(&node_key, to, by);
            assert_eq!(envelope.len(), length);
            assert_eq!(open(&envelope, by, None, &[to]).unwrap(), node_key, "{length} at once");
            // Once either has upgraded: the reader's present identity first, then the one it was sealed to.
            let both = [&maya.three, &maya.two];
            assert_eq!(
                open(&envelope, &jamie.three, Some(&jamie.link), &both).unwrap(),
                node_key,
                "{length}"
            );
            assert!(
                open(&envelope, by, None, &[&maya.later]).is_err(),
                "{length} for keys it wasn't sealed to"
            );
            let mut broken = envelope.clone();
            *broken.last_mut().unwrap() ^= 1;
            assert!(unsigned(open(&broken, by, None, &[to])), "{length} with its signature changed");
        }
    }

    #[test]
    fn what_was_signed_before_an_upgrade_needs_the_link_that_leads_to_the_present_keys() {
        let (jamie, maya) = (person("jamie"), person("maya"));
        for to in [&maya.two, &maya.three] {
            let envelope = seal(&random(32), to, &jamie.two);
            let refused = |granter: &IdentityKeys, link: Option<&UpgradeLink>| {
                unsigned(open(&envelope, granter, link, &[to]))
            };
            assert!(refused(&jamie.three, None));
            let link = &jamie.link;
            for (what, changed) in [
                (
                    "old key",
                    UpgradeLink {
                        old_ml_dsa_public_key: maya.link.old_ml_dsa_public_key.clone(),
                        ..link.clone()
                    },
                ),
                ("old version", UpgradeLink { old_key_version: 7, ..link.clone() }),
                ("signature", UpgradeLink { signature: maya.link.signature.clone(), ..link.clone() }),
                ("person", maya.link.clone()),
            ] {
                assert!(refused(&jamie.three, Some(&changed)), "{what}");
            }
            // Replaced since: the link leads to keys that aren't theirs any more.
            assert!(refused(&jamie.later, Some(link)));
            // And to neither present key does a link of the other lead.
            let mixed = IdentityKeys {
                signing_public_key: jamie.later.signing_public_key.clone(),
                ..jamie.three.clone()
            };
            assert!(refused(&mixed, Some(link)));
            let mixed = IdentityKeys {
                ml_dsa_public_key: jamie.later.ml_dsa_public_key.clone(),
                ..jamie.three.clone()
            };
            assert!(refused(&mixed, Some(link)));
        }
    }

    #[test]
    fn a_length_no_share_has_is_refused() {
        let (jamie, maya) = (person("jamie"), person("maya"));
        for length in [0, 1256, 4564, 6364] {
            let opened = open(&vec![0; length], &jamie.two, None, &[&maya.two]);
            assert!(matches!(opened, Err(CoreError::Input(_))), "{length}");
        }
    }
}
