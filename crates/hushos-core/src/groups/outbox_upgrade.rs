//! Letting somebody in who upgrades meanwhile (docs/identity-v3-design.md 3,
//! "What was there before the upgrade"), as
//! `packages/crypto/src/groups/outbox-upgrade.ts` does it. An admission is held
//! back once the admin's pin of the person has other keys than it was made with
//! (`roster_calls.rs`, the outbox's reading). A pin that moved by an upgrade
//! link alone is no reason: the person is the same, and their old keys open what
//! the admission grants. Nothing calls this yet.

use crate::account::identity::SuccessionSigner;
use crate::account::identity_v3::{upgrade_verify, UpgradeLink};
use crate::groups::groups::parse_roster;
use crate::groups::roster_calls::admitted_keys;
use crate::primitives::bytes::decode;
use crate::primitives::signatures::digest;
use crate::trust::contacts::{digest_hex, key_commitment, key_digest, PinKeys};
use serde_json::Value;

/*
 * The key commitment to pass the outbox's reading as the pin's: the one the
 * admission was staged over, if the member list in its body lets in exactly the
 * keys `link` replaced, and the link leads to exactly the keys the pin holds
 * now. None for anything else, and the pin's own commitment then decides.
 */
#[cfg_attr(not(test), expect(dead_code, reason = "the apps' upgrade calls it"))]
pub(crate) fn commitment_before_upgrade(
    entry: &Value,
    user_id: &str,
    pin: PinKeys,
    link: &UpgradeLink,
) -> Option<String> {
    let staged = admitted_keys(entry.get("admits")?.as_object()?)?;
    let body = match entry.get("body")? {
        Value::String(text) => serde_json::from_str(text).ok()?,
        body => body.clone(),
    };
    let statement = decode("statement", body.get("roster")?.get("statement")?.as_str()?, None).ok()?;
    let roster = parse_roster(&statement).ok()?;
    let admitted = roster.entry(user_id)?;
    let commitment = key_commitment(PinKeys {
        key_version: None,
        encryption_public_key: admitted.encryption_public_key.clone(),
        signing_public_key: admitted.signing_public_key.clone(),
        ml_dsa_public_key_hash: digest_hex(admitted.ml_dsa_public_key_digest.clone()).ok(),
        kem_public_key_hash: digest_hex(admitted.kem_public_key_digest.clone()).ok(),
        fingerprint: String::new(),
        only_version2: vec![],
    });
    let old_ml_dsa = decode("mlDsaPublicKey", &link.old_ml_dsa_public_key, None).ok()?;
    if commitment.as_deref() != Some(staged)
        || admitted.encryption_public_key != link.old_encryption_public_key
        || admitted.signing_public_key != link.signing_public_key
        || admitted.ml_dsa_public_key_digest != digest(&old_ml_dsa)
    {
        return None;
    }
    let hash = |key: &str| decode("key", key, None).ok().map(key_digest);
    let upgraded = key_commitment(PinKeys {
        key_version: None,
        encryption_public_key: link.new_encryption_public_key.clone(),
        signing_public_key: link.signing_public_key.clone(),
        ml_dsa_public_key_hash: hash(&link.new_ml_dsa_public_key),
        kem_public_key_hash: hash(&link.new_kem_public_key),
        fingerprint: String::new(),
        only_version2: vec![],
    })?;
    let old = SuccessionSigner {
        signing_public_key: link.signing_public_key.clone(),
        ml_dsa_public_key: link.old_ml_dsa_public_key.clone(),
    };
    let holds = key_commitment(pin)? == upgraded && upgrade_verify(user_id.to_string(), link.clone(), old);
    holds.then(|| staged.to_string())
}
