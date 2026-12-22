//! Report suite 3 (docs/identity-v3-design.md 3), as
//! `packages/crypto/src/drive/reports-v3.ts` seals it: the node key to an
//! operator on version 3, 1704 bytes, unsigned like suite 2, because a
//! reporter needs no account. An operator still on version 2 gets suite 2 as
//! before: sealed with ML-KEM-768, suite 3 would have suite 2's length, and the
//! length is what tells them apart. Only the web's operator page opens a
//! report, so opening is here for the tests alone.

use crate::account::identity::PublicIdentity;
use crate::account::identity_v3::identity_verify_keys_v3;
use crate::drive::shares_v3::key_epoch;
use crate::primitives::bytes::{decode, expect_len, KEY_BYTES};
use crate::primitives::envelope::context;
use crate::primitives::error::{CoreError, CoreResult};
use crate::primitives::sealing_v3::{seal_anonymous_v3, AnonymousKind};
use crate::primitives::signatures::{identifier, key_version};
use crate::primitives::sizes::ML_KEM_1024;
use serde_json::json;

const INFO: &[u8] = b"hushos/drive/report-key/v3";

/// What binds a sealed report key to one report and one operator, at the
/// version of their keys it was sealed to.
#[derive(Debug, Clone)]
pub struct ReportContextV3 {
    pub workspace_id: String,
    pub node_id: String,
    pub key_epoch: u64,
    pub report_id: String,
    pub operator_user_id: String,
}

/* ["hushos/drive/report",3,"ml-kem-1024",workspaceId,nodeId,keyEpoch,reportId,operatorUserId,operatorKeyVersion] */
fn report_fields(ctx: &ReportContextV3, operator_key_version: u64) -> CoreResult<Vec<u8>> {
    Ok(context(&[
        json!("hushos/drive/report"),
        json!(3),
        json!("ml-kem-1024"),
        json!(identifier(&ctx.workspace_id, "workspace id")?),
        json!(identifier(&ctx.node_id, "node id")?),
        key_epoch(ctx.key_epoch)?,
        json!(identifier(&ctx.report_id, "report id")?),
        json!(identifier(&ctx.operator_user_id, "user id")?),
        json!(key_version(operator_key_version)?),
    ]))
}

/// Seals the node key to one operator on version 3 for a report. The operator's
/// keys come from the server and nobody pins them; they are used only once
/// their keys statement holds, both halves.
///
/// ```
/// use hushos_core::*;
/// let operator = identity_create_v3("op".into(), random_bytes(32)?, 1)?;
/// let ctx = ReportContextV3 { workspace_id: "w".into(), node_id: "n".into(), key_epoch: 1, report_id: "r".into(), operator_user_id: "op".into() };
/// assert_eq!(report_seal_key_v3(ctx, random_bytes(32)?, public_identity_v3(operator)?)?.len(), 1704);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
pub fn report_seal_key_v3(
    ctx: ReportContextV3,
    node_key: Vec<u8>,
    operator: PublicIdentity,
) -> CoreResult<Vec<u8>> {
    expect_len("node key", &node_key, KEY_BYTES)?;
    if !identity_verify_keys_v3(ctx.operator_user_id.clone(), operator.clone()) {
        return Err(CoreError::Sealed("An operator's key does not match their identity.".into()));
    }
    let operator_public = decode("operator encryptionPublicKey", &operator.encryption_public_key, Some(32))?;
    let kem_public = decode("operator kemPublicKey", &operator.kem_public_key, Some(ML_KEM_1024.public_key))?;
    seal_anonymous_v3(&node_key, &operator_public, &kem_public, &report_kind(&ctx, operator.key_version)?)
}

fn report_kind(ctx: &ReportContextV3, operator_key_version: u64) -> CoreResult<AnonymousKind<'static>> {
    Ok(AnonymousKind {
        info: INFO,
        fields: report_fields(ctx, operator_key_version)?,
        invalid: "Invalid report envelope.",
        other: "This report envelope belongs to a different report.",
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::identity::{public_identity, IdentityKeys};
    use crate::account::identity_v3::{identity_create_v3, identity_open_v3, public_identity_v3};
    use crate::drive::shares::{agree, hybrid_seal_key};
    use crate::primitives::bytes::random;
    use crate::primitives::envelope::{open_with_nonce, seal_with_nonce};
    use crate::primitives::pq_v3::{kem_1024_decapsulate, kem_1024_encapsulate};
    use crate::primitives::sealing_v3::open_anonymous_v3;
    use hkdf::Hkdf;
    use sha2::{Digest as _, Sha256};
    use x25519_dalek::{PublicKey, StaticSecret};

    fn ctx() -> ReportContextV3 {
        ReportContextV3 {
            workspace_id: "WS".into(),
            node_id: "Node".into(),
            key_epoch: 2,
            report_id: "Report".into(),
            operator_user_id: "Op".into(),
        }
    }

    fn operator() -> (IdentityKeys, PublicIdentity) {
        let root = random(32);
        let envelope = identity_create_v3("op".into(), root.clone(), 3).unwrap();
        (
            identity_open_v3("op".into(), root, envelope.clone()).unwrap(),
            public_identity_v3(envelope).unwrap(),
        )
    }

    /* The operator's side worked out from the note alone, as their web page opens it: the key and the report's digest. */
    fn opened(envelope: &[u8], operator: &IdentityKeys, fields: &str) -> CoreResult<Vec<u8>> {
        let (ephemeral, rest) = envelope.split_at(32);
        let (ciphertext, rest) = rest.split_at(1568);
        let secret = kem_1024_decapsulate(&operator.kem_seed, ciphertext)?;
        let dh = agree(&operator.encryption_private_key, ephemeral)?;
        let mine = decode("k", &operator.encryption_public_key, Some(32))?;
        let salt = Sha256::digest([ciphertext, ephemeral, &mine].concat());
        let mut key = [0u8; 32];
        Hkdf::<Sha256>::new(Some(&salt), &[dh.as_slice(), secret.as_slice()].concat())
            .expand(b"hushos/drive/report-key/v3", &mut key)
            .unwrap();
        open_with_nonce(&key, &rest[..24], &rest[24..], fields.as_bytes())
    }

    #[test]
    fn it_opens_for_the_operator_and_holds_its_own_reports_digest() {
        let ((keys, public), node_key) = (operator(), random(32));
        let envelope = report_seal_key_v3(ctx(), node_key.clone(), public).unwrap();
        assert_eq!(envelope.len(), 1704);
        let fields = r#"["hushos/drive/report",3,"ml-kem-1024","ws","node",2,"report","op",3]"#;
        let payload = opened(&envelope, &keys, fields).unwrap();
        assert_eq!(payload, [node_key.as_slice(), &Sha256::digest(fields)].concat());
        // The core's own way in gives the same, for the operator's keys and this report alone.
        let open = |private: &[u8], seed: &[u8], sealed: &[u8], ctx: &ReportContextV3| {
            open_anonymous_v3(sealed, private, seed, &report_kind(ctx, 3).unwrap())
        };
        let (private, seed) = (&keys.encryption_private_key[..], &keys.kem_seed[..]);
        assert_eq!(*open(private, seed, &envelope, &ctx()).unwrap(), node_key);
        let (stranger, _) = operator();
        assert!(open(&stranger.encryption_private_key, seed, &envelope, &ctx()).is_err());
        assert!(open(private, &stranger.kem_seed, &envelope, &ctx()).is_err());
        for length in [0, envelope.len() - 1] {
            let refused = open(private, seed, &envelope[..length], &ctx());
            assert!(
                matches!(refused, Err(CoreError::Input(message)) if message == "Invalid report envelope.")
            );
        }
        assert!(open(private, seed, &envelope, &ReportContextV3 { key_epoch: 3, ..ctx() }).is_err());
        // A point that agrees on zeros is the sealer's fault, never the operator's.
        let zeros = [&[0; 32], &envelope[32..]].concat();
        let refused = open(private, seed, &zeros, &ctx());
        assert!(matches!(refused, Err(CoreError::Input(message)) if message == "Invalid report envelope."));
        // Each half of the agreement is in the key, and every field in the seal.
        let (other, _) = operator();
        let x25519 =
            IdentityKeys { encryption_private_key: other.encryption_private_key.clone(), ..keys.clone() };
        let lattice = IdentityKeys { kem_seed: other.kem_seed.clone(), ..keys.clone() };
        assert!(opened(&envelope, &x25519, fields).is_err());
        assert!(opened(&envelope, &lattice, fields).is_err());
        assert!(opened(&envelope, &keys, &fields.replace("node", "other")).is_err());
    }

    /* A seal whose fields are right and whose content was made for another report. */
    #[test]
    fn a_payload_with_another_reports_digest_is_refused() {
        let (keys, public) = operator();
        let kind = report_kind(&ctx(), 3).unwrap();
        let mine = decode("k", &keys.encryption_public_key, Some(32)).unwrap();
        let kem = decode("k", &public.kem_public_key, None).unwrap();
        let (ciphertext, secret) = kem_1024_encapsulate(&kem).unwrap();
        let ephemeral = random(32);
        let ephemeral_public =
            PublicKey::from(&StaticSecret::from(<[u8; 32]>::try_from(&ephemeral[..]).unwrap())).to_bytes();
        let dh = agree(&ephemeral, &mine).unwrap();
        let key = hybrid_seal_key(&dh[..], &secret[..], &ciphertext, &ephemeral_public, &mine, INFO).unwrap();
        let sealed = |digest: &[u8]| {
            let nonce = random(24);
            let body = seal_with_nonce(&key[..], &nonce, &[&[7; 32], digest].concat(), &kind.fields).unwrap();
            [ephemeral_public.as_slice(), &ciphertext, &nonce, &body].concat()
        };
        let open = |envelope: &[u8]| {
            open_anonymous_v3(envelope, &keys.encryption_private_key, &keys.kem_seed, &kind)
        };
        assert_eq!(*open(&sealed(&Sha256::digest(&kind.fields))).unwrap(), [7; 32]);
        let refused = open(&sealed(&Sha256::digest(b"another")));
        assert!(matches!(refused, Err(CoreError::Sealed(message)) if message.contains("different report")));
    }

    /* A server that serves an operator keys of its own making can sign them, but can't mix two identities' keys. */
    #[test]
    fn an_operator_whose_keys_dont_belong_together_gets_nothing() {
        let ((_, public), (_, other)) = (operator(), operator());
        let refused = |operator, ctx| matches!(report_seal_key_v3(ctx, random(32), operator), Err(CoreError::Sealed(message)) if message.contains("does not match"));
        assert!(refused(PublicIdentity { kem_public_key: other.kem_public_key, ..public.clone() }, ctx()));
        assert!(refused(PublicIdentity { key_version: 4, ..public.clone() }, ctx()));
        assert!(refused(public.clone(), ReportContextV3 { operator_user_id: "somebody".into(), ..ctx() }));
        // An operator still on version 2 has suite 2.
        let old = crate::account::identity::identity_create("op".into(), random(32), 3).unwrap();
        assert!(refused(public_identity(old).unwrap(), ctx()));
        assert!(report_seal_key_v3(ctx(), random(31), public.clone()).is_err());
        assert!(report_seal_key_v3(ReportContextV3 { key_epoch: 0, ..ctx() }, random(32), public).is_err());
    }

    /* What the web sealed for its own operator (`fixtures/web-seals-v3.json`), opened by the same way in. */
    #[test]
    fn the_webs_report_is_this_ones() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/web-seals-v3.json")).unwrap();
        let report = &fixture["report"];
        let bytes = |value: &serde_json::Value| decode("k", value.as_str().unwrap(), None).unwrap();
        let text = |key: &str| report["context"][key].as_str().unwrap().to_string();
        let ctx = ReportContextV3 {
            workspace_id: text("workspaceId"),
            node_id: text("nodeId"),
            key_epoch: report["context"]["keyEpoch"].as_u64().unwrap(),
            report_id: text("reportId"),
            operator_user_id: text("operatorUserId"),
        };
        let fields = report_fields(&ctx, report["context"]["operatorKeyVersion"].as_u64().unwrap()).unwrap();
        let operator_keys = IdentityKeys {
            encryption_public_key: report["operator"]["encryptionPublicKey"].as_str().unwrap().into(),
            encryption_private_key: bytes(&report["operator"]["encryptionPrivateKey"]).into(),
            kem_seed: bytes(&report["operator"]["kemSeed"]).into(),
            ..operator().0
        };
        let sealed = bytes(&report["envelope"]);
        let payload = opened(&sealed, &operator_keys, std::str::from_utf8(&fields).unwrap()).unwrap();
        assert_eq!(payload[..32], bytes(&fixture["nodeKey"]));
        assert_eq!(payload[32..], Sha256::digest(&fields)[..]);
    }
}
