//! What a version 3 identity signs (docs/identity-v3-design.md 1 and 2), as
//! `packages/crypto/src/primitives/signatures-v3.ts` builds it, and its hybrid
//! signature: Ed25519, then ML-DSA-87 over the same bytes under a context of
//! its own. A signature by one identity version is none by another.

use crate::account::identity::ServedKeys;
use crate::account::identity_v3::{ReplacementLink, UpgradeLink};
use crate::primitives::bytes::decode;
use crate::primitives::envelope::context;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::pq::{ml_dsa_sign, ml_dsa_verify};
use crate::primitives::pq_v3::{ml_dsa_87_sign, ml_dsa_87_verify};
use crate::primitives::signatures::{
    digest, identifier, key_version, public_key, sign, verify, HybridPublicKey, IDENTITY_SIGNATURE_CONTEXT,
    SIGNATURE_BYTES,
};
use crate::primitives::sizes::{IDENTITY_3_SIGNATURE, IDENTITY_3_UPGRADE, ML_DSA_65, ML_DSA_87, ML_KEM_1024};
use serde_json::{json, Value};

pub(crate) const IDENTITY_V3_SIGNATURE_CONTEXT: &[u8] = b"hushos/identity/v3";

/* Ed25519 || ML-DSA-87 over the same statement, from the two 32-byte seeds. */
pub(crate) fn sign_hybrid_v3(signing_seed: &[u8], ml_dsa_seed: &[u8], message: &[u8]) -> CoreResult<Vec<u8>> {
    let mut signature = sign(signing_seed, message)?;
    signature.extend(ml_dsa_87_sign(ml_dsa_seed, message, IDENTITY_V3_SIGNATURE_CONTEXT)?);
    Ok(signature)
}

/* Whether `signature` is both halves over `message`, never one of them alone. */
pub(crate) fn verify_hybrid_v3(keys: &HybridPublicKey, message: &[u8], signature: &[u8]) -> bool {
    if signature.len() != IDENTITY_3_SIGNATURE {
        return false;
    }
    let (classical, lattice) = signature.split_at(SIGNATURE_BYTES);
    verify(&keys.signing_public_key, message, classical)
        && ml_dsa_87_verify(&keys.ml_dsa_public_key, message, lattice, IDENTITY_V3_SIGNATURE_CONTEXT)
}

/* The ML-KEM-1024 key as a statement names it: the digest of its bytes. */
fn kem_digest(value: &str) -> CoreResult<Value> {
    Ok(json!(digest(&decode("kemPublicKey", value, Some(ML_KEM_1024.public_key))?)))
}

/// `["hushos/identity/keys",2,"ml-dsa-87","ml-kem-1024",userId,keyVersion,x25519,ed25519,mlDsa87,sha256(mlKem1024)]`:
/// what binds a version 3 identity's four public keys to the account, as
/// version 1 of the statement does for version 2. It names the parameter sets.
pub fn keys_statement_v3(user_id: String, keys: ServedKeys) -> CoreResult<Vec<u8>> {
    Ok(context(&[
        json!("hushos/identity/keys"),
        json!(2),
        json!("ml-dsa-87"),
        json!("ml-kem-1024"),
        json!(identifier(&user_id, "user id")?),
        json!(key_version(keys.key_version)?),
        public_key(&keys.encryption_public_key, 32, "encryptionPublicKey")?,
        public_key(&keys.signing_public_key, 32, "signingPublicKey")?,
        public_key(&keys.ml_dsa_public_key, ML_DSA_87.public_key, "mlDsaPublicKey")?,
        kem_digest(&keys.kem_public_key)?,
    ]))
}

/* One above the old one, always: nothing raises a key version but a new identity. */
fn next_version(old: u64, new: u64) -> CoreResult<[Value; 2]> {
    if key_version(new)? != key_version(old)? + 1 {
        return Err(input("Invalid key version."));
    }
    Ok([json!(old), json!(new)])
}

/// `["hushos/identity/upgrade",1,userId,oldKeyVersion,newKeyVersion,ed25519,oldX25519,oldMlDsa65,newX25519,newMlDsa87,sha256(newMlKem1024)]`:
/// an identity going from version 2 to 3. The Ed25519 key is named once,
/// because it stays. The link's `signature` is not part of it.
pub fn upgrade_statement(user_id: String, link: UpgradeLink) -> CoreResult<Vec<u8>> {
    let user_id = identifier(&user_id, "user id")?;
    let [old, new] = next_version(link.old_key_version, link.new_key_version)?;
    Ok(context(&[
        json!("hushos/identity/upgrade"),
        json!(1),
        json!(user_id),
        old,
        new,
        public_key(&link.signing_public_key, 32, "signingPublicKey")?,
        public_key(&link.old_encryption_public_key, 32, "oldEncryptionPublicKey")?,
        public_key(&link.old_ml_dsa_public_key, ML_DSA_65.public_key, "oldMlDsaPublicKey")?,
        public_key(&link.new_encryption_public_key, 32, "newEncryptionPublicKey")?,
        public_key(&link.new_ml_dsa_public_key, ML_DSA_87.public_key, "newMlDsaPublicKey")?,
        kem_digest(&link.new_kem_public_key)?,
    ]))
}

/* Ed25519 || ML-DSA-65 by the old key || ML-DSA-87 by the new one, all over the same statement. */
pub(crate) fn sign_upgrade(
    signing_seed: &[u8],
    old_ml_dsa_seed: &[u8],
    new_ml_dsa_seed: &[u8],
    message: &[u8],
) -> CoreResult<Vec<u8>> {
    let mut signature = sign(signing_seed, message)?;
    signature.extend(ml_dsa_sign(old_ml_dsa_seed, message, IDENTITY_SIGNATURE_CONTEXT)?);
    signature.extend(ml_dsa_87_sign(new_ml_dsa_seed, message, IDENTITY_V3_SIGNATURE_CONTEXT)?);
    Ok(signature)
}

/* Whether all three hold: `old` is the identity's keys before, `new_ml_dsa` the key the upgrade names. */
pub(crate) fn verify_upgrade(
    old: &HybridPublicKey,
    new_ml_dsa: &[u8],
    message: &[u8],
    signature: &[u8],
) -> bool {
    if signature.len() != IDENTITY_3_UPGRADE {
        return false;
    }
    let (classical, lattice) = signature.split_at(SIGNATURE_BYTES);
    let (before, after) = lattice.split_at(ML_DSA_65.signature);
    verify(&old.signing_public_key, message, classical)
        && ml_dsa_verify(&old.ml_dsa_public_key, message, before, IDENTITY_SIGNATURE_CONTEXT)
        && ml_dsa_87_verify(new_ml_dsa, message, after, IDENTITY_V3_SIGNATURE_CONTEXT)
}

/// `["hushos/identity/replacement",1,userId,oldKeyVersion,newKeyVersion,oldX25519,oldEd25519,oldMlDsa87,newX25519,newEd25519,newMlDsa87,sha256(newMlKem1024)]`:
/// a version 3 identity replaced by another ("Replace your keys"). Both sign
/// it, the old one first, so one statement does what version 2's succession
/// and its consent did apart. A domain of its own: version 3 of the succession
/// is spoken for (docs/groups-design.md, a link for a restart).
pub fn replacement_statement(user_id: String, link: ReplacementLink) -> CoreResult<Vec<u8>> {
    let user_id = identifier(&user_id, "user id")?;
    let [old, new] = next_version(link.old_key_version, link.new_key_version)?;
    Ok(context(&[
        json!("hushos/identity/replacement"),
        json!(1),
        json!(user_id),
        old,
        new,
        public_key(&link.old_encryption_public_key, 32, "oldEncryptionPublicKey")?,
        public_key(&link.old_signing_public_key, 32, "oldSigningPublicKey")?,
        public_key(&link.old_ml_dsa_public_key, ML_DSA_87.public_key, "oldMlDsaPublicKey")?,
        public_key(&link.new_encryption_public_key, 32, "newEncryptionPublicKey")?,
        public_key(&link.new_signing_public_key, 32, "newSigningPublicKey")?,
        public_key(&link.new_ml_dsa_public_key, ML_DSA_87.public_key, "newMlDsaPublicKey")?,
        kem_digest(&link.new_kem_public_key)?,
    ]))
}
