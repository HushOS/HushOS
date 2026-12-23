//! What a member of a group signs, whichever identity version they are on
//! (docs/identity-v3-design.md 3, "Member lists"), as
//! `packages/crypto/src/primitives/identity-signatures.ts` does it. The
//! statement doesn't say which parameter set it is signed with, and needn't:
//! the member list names the ML-DSA key by digest, and the key's length says
//! the rest. So a caller holds the key to the entry's digest first, and only
//! then asks here. For version 2 it is `sign_hybrid` and `verify_hybrid`, byte
//! for byte.

use crate::account::identity::{identity_verify_keys, IdentityKeys, PublicIdentity};
use crate::account::identity_v3::identity_verify_keys_v3;
use crate::primitives::bytes::decode;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::pq::{ml_dsa_public_key, ML_DSA_SEED_BYTES};
use crate::primitives::pq_v3::ml_dsa_87_public_key;
use crate::primitives::signatures::{sign_hybrid, verify_hybrid, HybridPublicKey};
use crate::primitives::signatures_v3::{sign_hybrid_v3, verify_hybrid_v3};
use crate::primitives::sizes::{ML_DSA_65, ML_DSA_87, ML_KEM_1024, ML_KEM_768};

/* The signature of an open identity, of either version; one from before ML-DSA has to upgrade first. */
pub(crate) fn sign_identity(signer: &IdentityKeys, message: &[u8]) -> CoreResult<Vec<u8>> {
    if signer.ml_dsa_seed.len() != ML_DSA_SEED_BYTES {
        return Err(input("Your keys need upgrading first. Unlock again and retry."));
    }
    let sign = if signer.identity_version == 3 { sign_hybrid_v3 } else { sign_hybrid };
    sign(&signer.signing_seed, &signer.ml_dsa_seed, message)
}

/* Whether both halves hold under `keys`: the signature of the other version, or any other length, is false. */
pub(crate) fn verify_identity(keys: &HybridPublicKey, message: &[u8], signature: &[u8]) -> bool {
    if keys.ml_dsa_public_key.len() == ML_DSA_87.public_key {
        verify_hybrid_v3(keys, message, signature)
    } else {
        verify_hybrid(keys, message, signature)
    }
}

pub(crate) fn is_ml_dsa_public_key(key: &[u8]) -> bool {
    key.len() == ML_DSA_65.public_key || key.len() == ML_DSA_87.public_key
}

pub(crate) fn is_kem_public_key(key: &[u8]) -> bool {
    key.len() == ML_KEM_768.public_key || key.len() == ML_KEM_1024.public_key
}

/* The two lattice keys of one identity version (docs/identity-v3-design.md 1), never one of each. */
pub(crate) fn is_lattice_pair(ml_dsa_public_key: &[u8], kem_public_key: &[u8]) -> bool {
    is_ml_dsa_public_key(ml_dsa_public_key)
        && is_kem_public_key(kem_public_key)
        && (ml_dsa_public_key.len() == ML_DSA_87.public_key)
            == (kem_public_key.len() == ML_KEM_1024.public_key)
}

/* An identity's ML-DSA public key, of either version. */
pub(crate) fn decode_ml_dsa_public_key(value: &str) -> CoreResult<Vec<u8>> {
    let key = decode("mlDsaPublicKey", value, None)?;
    is_ml_dsa_public_key(&key).then_some(key).ok_or_else(|| input("mlDsaPublicKey"))
}

/* An identity's ML-KEM public key, of either version. */
pub(crate) fn decode_kem_public_key(value: &str) -> CoreResult<Vec<u8>> {
    let key = decode("kemPublicKey", value, None)?;
    is_kem_public_key(&key).then_some(key).ok_or_else(|| input("kemPublicKey"))
}

/* The public key of an open identity's ML-DSA seed. */
pub(crate) fn identity_ml_dsa_public_key(signer: &IdentityKeys) -> CoreResult<Vec<u8>> {
    let public = if signer.identity_version == 3 { ml_dsa_87_public_key } else { ml_dsa_public_key };
    public(&signer.ml_dsa_seed)
}

/* Whether a served identity's keys belong together, by the statement of the version its ML-DSA key has. */
pub(crate) fn verify_served_identity(user_id: &str, identity: &PublicIdentity) -> bool {
    let larger = decode("mlDsaPublicKey", &identity.ml_dsa_public_key, Some(ML_DSA_87.public_key)).is_ok();
    let verify = if larger { identity_verify_keys_v3 } else { identity_verify_keys };
    verify(user_id.to_string(), identity.clone())
}
