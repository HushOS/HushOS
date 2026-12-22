//! ML-DSA-65 (FIPS 204, the pure form, not HashML-DSA), the lattice half of a
//! person's hybrid signature, as `packages/crypto/src/primitives/pq.ts` makes it with
//! `@noble/post-quantum`. A key pair is expanded from the 32-byte key
//! generation seed ξ, which the identity keeps wrapped under the account root
//! beside the Ed25519 seed. Signing is hedged (FIPS 204 Algorithm 2 with fresh
//! randomness), so two signatures over one message differ and both verify.
//!
//! The `ml-dsa` crate is pinned at exactly 0.1.2; the FIPS 204 ACVP vectors in
//! `fixtures/ml-dsa-65-acvp.json` and `ml-dsa-87-acvp.json` are checked below and
//! by the web's `ml-dsa-acvp.test.ts`, and must pass again before it moves.

use crate::primitives::error::{input, CoreResult};
use crate::primitives::sizes::ML_DSA_65;
use ml_dsa::{
    EncodedSignature, EncodedVerifyingKey, ExpandedSigningKey, MlDsa65, MlDsaParams, Seed, Signature,
    VerifyingKey,
};
use zeroize::Zeroize as _;

pub(crate) const ML_DSA_SEED_BYTES: usize = ML_DSA_65.seed;
pub(crate) const ML_DSA_PUBLIC_KEY_BYTES: usize = ML_DSA_65.public_key;
pub(crate) const ML_DSA_SIGNATURE_BYTES: usize = ML_DSA_65.signature;

/*
 * One body for both parameter sets: ML-DSA-65 below, and ML-DSA-87 for a
 * version 3 identity (pq_v3.rs). Every length is the parameter set's own.
 */
fn signing_key<P: MlDsaParams>(seed: &[u8]) -> CoreResult<ExpandedSigningKey<P>> {
    let mut xi = Seed::try_from(seed).map_err(|_| input("Invalid key seed."))?;
    let key = ExpandedSigningKey::<P>::from_seed(&xi);
    xi.as_mut_slice().zeroize();
    Ok(key)
}

/* ML-DSA.KeyGen_internal(ξ): the encoded public key. */
pub(crate) fn public_key_of<P: MlDsaParams>(seed: &[u8]) -> CoreResult<Vec<u8>> {
    Ok(signing_key::<P>(seed)?.verifying_key().encode().to_vec())
}

/*
 * ML-DSA.Sign (FIPS 204 Algorithm 2), pure: Sign_internal over
 * M' = 0 || |ctx| || ctx || M with the 32 bytes of `rnd`. Production passes
 * fresh randomness; only the ACVP vectors pass fixed bytes.
 */
fn sign_with<P: MlDsaParams>(
    key: &ExpandedSigningKey<P>,
    message: &[u8],
    context: &[u8],
    rnd: &[u8; 32],
) -> CoreResult<Vec<u8>> {
    let length = u8::try_from(context.len()).map_err(|_| input("Invalid signature context."))?;
    let mut rnd = ml_dsa::B32::from(*rnd);
    let signature = key.sign_internal(&[&[0, length], context, message], &rnd);
    rnd.as_mut_slice().zeroize();
    Ok(signature.encode().to_vec())
}

/* A hedged signature by the key `seed` expands to, under `context`. */
pub(crate) fn sign_as<P: MlDsaParams>(seed: &[u8], message: &[u8], context: &[u8]) -> CoreResult<Vec<u8>> {
    let key = signing_key::<P>(seed)?;
    let mut rnd: [u8; 32] = crate::primitives::bytes::random(32).try_into().expect("32 bytes");
    let signature = sign_with(&key, message, context, &rnd);
    rnd.zeroize();
    signature
}

/* Whether `signature` is `public_key`'s over `message` under `context`. Anything malformed, a wrong length included, is simply not valid. */
pub(crate) fn verify_as<P: MlDsaParams>(
    public_key: &[u8],
    message: &[u8],
    signature: &[u8],
    context: &[u8],
) -> bool {
    let (Ok(key), Ok(encoded)) =
        (EncodedVerifyingKey::<P>::try_from(public_key), EncodedSignature::<P>::try_from(signature))
    else {
        return false;
    };
    // sigDecode refuses a malformed hint or an out-of-range z before anything is computed.
    let Some(signature) = Signature::<P>::decode(&encoded) else {
        return false;
    };
    VerifyingKey::<P>::decode(&key).verify_with_context(message, context, &signature)
}

/* The ML-DSA-65 public key of a seed. */
pub(crate) fn ml_dsa_public_key(seed: &[u8]) -> CoreResult<Vec<u8>> {
    public_key_of::<MlDsa65>(seed)
}

/* A hedged ML-DSA-65 signature by the key `seed` expands to, under `context`. */
pub(crate) fn ml_dsa_sign(seed: &[u8], message: &[u8], context: &[u8]) -> CoreResult<Vec<u8>> {
    sign_as::<MlDsa65>(seed, message, context)
}

/* Whether `signature` is `public_key`'s ML-DSA-65 signature over `message` under `context`. */
pub(crate) fn ml_dsa_verify(public_key: &[u8], message: &[u8], signature: &[u8], context: &[u8]) -> bool {
    verify_as::<MlDsa65>(public_key, message, signature, context)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::primitives::bytes::random;
    use ml_dsa::MlDsa87;
    use serde_json::Value;

    const CONTEXT: &[u8] = b"hushos/identity/v1";

    fn hex(value: &Value, key: &str) -> Vec<u8> {
        let text = value[key].as_str().unwrap_or_else(|| panic!("{key} is a string"));
        assert!(text.len().is_multiple_of(2), "{key} has whole bytes");
        (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap()).collect()
    }

    /* NIST's vectors: ML-DSA-65's, then ML-DSA-87's. */
    fn acvp() -> [Value; 2] {
        [
            include_str!("../../fixtures/ml-dsa-65-acvp.json"),
            include_str!("../../fixtures/ml-dsa-87-acvp.json"),
        ]
        .map(|text| serde_json::from_str(text).expect("the ACVP fixture is JSON"))
    }

    fn cases<'a>(set: &'a Value, name: &str) -> &'a Vec<Value> {
        set[name].as_array().unwrap()
    }

    fn published_keys<P: MlDsaParams>(set: &Value) {
        assert!(cases(set, "keyGen").len() >= 5);
        for case in cases(set, "keyGen") {
            let seed = hex(case, "seed");
            assert_eq!(public_key_of::<P>(&seed).unwrap(), hex(case, "pk"), "tcId {}", case["tcId"]);
            #[allow(deprecated)]
            let expanded = signing_key::<P>(&seed).unwrap().to_expanded();
            assert_eq!(expanded.to_vec(), hex(case, "sk"), "tcId {}", case["tcId"]);
        }
    }

    #[test]
    fn acvp_key_generation_from_xi_gives_the_published_keys() {
        let [small, large] = acvp();
        published_keys::<MlDsa65>(&small);
        published_keys::<MlDsa87>(&large);
    }

    fn published_signatures<P: MlDsaParams>(set: &Value) {
        let hedged = |case: &&Value| case["deterministic"] == false;
        assert!(cases(set, "sigGen").iter().filter(hedged).count() >= 2);
        assert!(cases(set, "sigGen").iter().filter(|case| !hedged(case)).count() >= 4);
        for case in cases(set, "sigGen") {
            let sk = hex(case, "sk");
            #[allow(deprecated)]
            let key = ExpandedSigningKey::<P>::from_expanded(&sk.as_slice().try_into().unwrap());
            let rnd: [u8; 32] = if hedged(&case) { hex(case, "rnd").try_into().unwrap() } else { [0; 32] };
            let (message, context) = (hex(case, "message"), hex(case, "context"));
            let signature = sign_with(&key, &message, &context, &rnd).unwrap();
            assert_eq!(signature, hex(case, "signature"), "tcId {}", case["tcId"]);
            assert!(
                verify_as::<P>(&hex(case, "pk"), &message, &signature, &context),
                "tcId {}",
                case["tcId"]
            );
        }
    }

    #[test]
    fn acvp_signing_with_a_context_gives_the_published_signatures() {
        let [small, large] = acvp();
        published_signatures::<MlDsa65>(&small);
        published_signatures::<MlDsa87>(&large);
    }

    fn published_verdicts<P: MlDsaParams>(set: &Value) {
        let reasons: Vec<&str> =
            cases(set, "sigVer").iter().map(|case| case["reason"].as_str().unwrap()).collect();
        for reason in ["hint", "commitment", "signature - z", "modified message", "valid"] {
            assert!(reasons.iter().any(|r| r.contains(reason)), "{reason} is covered");
        }
        assert!(cases(set, "sigVer").iter().any(|case| case["testPassed"] == true));
        for case in cases(set, "sigVer") {
            assert_eq!(
                verify_as::<P>(
                    &hex(case, "pk"),
                    &hex(case, "message"),
                    &hex(case, "signature"),
                    &hex(case, "context")
                ),
                case["testPassed"].as_bool().unwrap(),
                "tcId {}: {}",
                case["tcId"],
                case["reason"]
            );
        }
    }

    #[test]
    fn acvp_verification_accepts_the_valid_and_refuses_each_modification_including_malformed_hints() {
        let [small, large] = acvp();
        published_verdicts::<MlDsa65>(&small);
        published_verdicts::<MlDsa87>(&large);
    }

    #[test]
    fn hedged_signing_frames_the_context_as_fips_204_does_and_differs_each_time() {
        let seed = random(32);
        let public = ml_dsa_public_key(&seed).unwrap();
        assert_eq!(public.len(), ML_DSA_PUBLIC_KEY_BYTES);
        let one = ml_dsa_sign(&seed, b"statement", CONTEXT).unwrap();
        let two = ml_dsa_sign(&seed, b"statement", CONTEXT).unwrap();
        assert_eq!(one.len(), ML_DSA_SIGNATURE_BYTES);
        assert_ne!(one, two, "fresh randomness each time");
        assert!(ml_dsa_verify(&public, b"statement", &one, CONTEXT));
        assert!(ml_dsa_verify(&public, b"statement", &two, CONTEXT));
        // The framing with zero randomness is the crate's own deterministic ML-DSA.Sign.
        let key = signing_key::<MlDsa65>(&seed).unwrap();
        assert_eq!(
            sign_with(&key, b"statement", CONTEXT, &[0; 32]).unwrap(),
            key.sign_deterministic(b"statement", CONTEXT).unwrap().encode().to_vec()
        );
    }

    #[test]
    fn a_signature_under_another_context_key_or_message_does_not_verify() {
        let seed = random(32);
        let public = ml_dsa_public_key(&seed).unwrap();
        let signature = ml_dsa_sign(&seed, b"statement", CONTEXT).unwrap();
        // The group key's context, and no context at all: neither stands in for the identity's.
        assert!(!ml_dsa_verify(&public, b"statement", &signature, b"hushos/group/v1"));
        assert!(!ml_dsa_verify(&public, b"statement", &signature, b""));
        let grouped = ml_dsa_sign(&seed, b"statement", b"hushos/group/v1").unwrap();
        assert!(!ml_dsa_verify(&public, b"statement", &grouped, CONTEXT));
        assert!(!ml_dsa_verify(&ml_dsa_public_key(&random(32)).unwrap(), b"statement", &signature, CONTEXT));
        assert!(!ml_dsa_verify(&public, b"statemenu", &signature, CONTEXT));
        assert!(!ml_dsa_verify(&public, b"statement", &signature[1..], CONTEXT));
        assert!(!ml_dsa_verify(&public[1..], b"statement", &signature, CONTEXT));
        assert!(ml_dsa_sign(&seed[1..], b"statement", CONTEXT).is_err());
        assert!(ml_dsa_sign(&seed, b"statement", &[0; 256]).is_err(), "a context is at most 255 bytes");
    }
}
