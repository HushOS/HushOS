//! The lattice halves of a version 3 identity (docs/identity-v3-design.md 1):
//! ML-KEM-1024 (FIPS 203) and ML-DSA-87 (FIPS 204, the pure form, hedged), as
//! `packages/crypto/src/primitives/pq-v3.ts` makes them with
//! `@noble/post-quantum`. ML-DSA-87 runs through the same code as ML-DSA-65
//! (`pq.rs`), with the other parameter set.

use crate::primitives::bytes::expect_len;
use crate::primitives::error::{input, CoreResult};
use crate::primitives::pq::{public_key_of, sign_as, verify_as};
use crate::primitives::sizes::ML_KEM_1024;
use ml_dsa::MlDsa87;
use ml_kem::array::Array;
use ml_kem::{ml_kem_1024, Decapsulate, KeyExport, Seed};
use zeroize::{Zeroize as _, Zeroizing};

pub(crate) fn ml_dsa_87_public_key(seed: &[u8]) -> CoreResult<Vec<u8>> {
    public_key_of::<MlDsa87>(seed)
}

pub(crate) fn ml_dsa_87_sign(seed: &[u8], message: &[u8], context: &[u8]) -> CoreResult<Vec<u8>> {
    sign_as::<MlDsa87>(seed, message, context)
}

pub(crate) fn ml_dsa_87_verify(public_key: &[u8], message: &[u8], signature: &[u8], context: &[u8]) -> bool {
    verify_as::<MlDsa87>(public_key, message, signature, context)
}

fn decapsulation_key(seed: &[u8]) -> CoreResult<ml_kem_1024::DecapsulationKey> {
    expect_len("kem seed", seed, ML_KEM_1024.seed)?;
    let seed: Seed = Array::try_from(seed).map_err(|_| input("kem seed"))?;
    Ok(ml_kem_1024::DecapsulationKey::from_seed(seed))
}

pub(crate) fn kem_1024_public_key(seed: &[u8]) -> CoreResult<Vec<u8>> {
    Ok(decapsulation_key(seed)?.encapsulation_key().to_bytes().to_vec())
}

/*
 * A fresh shared secret for the holder of `public_key`, and the ciphertext that
 * carries it. A key whose coefficients aren't reduced (FIPS 203 7.2) is refused.
 */
#[cfg_attr(not(test), expect(dead_code, reason = "share suite 5 is the first to seal with it"))]
pub(crate) fn kem_1024_encapsulate(public_key: &[u8]) -> CoreResult<(Vec<u8>, Zeroizing<[u8; 32]>)> {
    let invalid = || input("Invalid identity key.");
    let key = ml_kem_1024::EncapsulationKey::new(&Array::try_from(public_key).map_err(|_| invalid())?)
        .map_err(|_| invalid())?;
    // The encapsulation randomness decides the shared secret, so it is wiped like one.
    let random = Zeroizing::new(crate::primitives::bytes::random(32));
    let mut m: ml_kem::B32 = Array::try_from(random.as_slice()).expect("32 bytes");
    let (ciphertext, mut shared) = key.encapsulate_deterministic(&m);
    m.as_mut_slice().zeroize();
    let secret = Zeroizing::new(shared.into());
    shared.as_mut_slice().zeroize();
    Ok((ciphertext.to_vec(), secret))
}

/* The shared secret behind a ciphertext. A tampered one gives another secret, never an error. */
#[cfg_attr(not(test), expect(dead_code, reason = "share suite 5 is the first to open with it"))]
pub(crate) fn kem_1024_decapsulate(seed: &[u8], ciphertext: &[u8]) -> CoreResult<Zeroizing<[u8; 32]>> {
    let ciphertext: ml_kem_1024::Ciphertext =
        Array::try_from(ciphertext).map_err(|_| input("kem ciphertext"))?;
    let mut shared = decapsulation_key(seed)?.decapsulate(&ciphertext);
    let secret = Zeroizing::new(shared.into());
    shared.as_mut_slice().zeroize();
    Ok(secret)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::primitives::bytes::random;
    use crate::primitives::sizes::ML_DSA_87;

    const V3: &[u8] = b"hushos/identity/v3";

    fn flipped(bytes: &[u8], at: usize) -> Vec<u8> {
        let mut copy = bytes.to_vec();
        copy[at] ^= 1;
        copy
    }

    #[test]
    fn both_sides_get_one_secret_and_a_changed_ciphertext_gives_another() {
        let seed = random(64);
        let public = kem_1024_public_key(&seed).unwrap();
        assert_eq!(public.len(), ML_KEM_1024.public_key);
        let (ciphertext, secret) = kem_1024_encapsulate(&public).unwrap();
        assert_eq!(ciphertext.len(), ML_KEM_1024.ciphertext);
        assert_eq!(*kem_1024_decapsulate(&seed, &ciphertext).unwrap(), *secret);
        assert_ne!(*kem_1024_decapsulate(&seed, &flipped(&ciphertext, 0)).unwrap(), *secret);
        assert_ne!(*kem_1024_encapsulate(&public).unwrap().1, *secret, "fresh randomness each time");
        // ML-KEM-768's sizes are none of ML-KEM-1024's.
        assert!(kem_1024_encapsulate(&public[..1184]).is_err());
        assert!(kem_1024_decapsulate(&seed, &ciphertext[..1088]).is_err());
        assert!(kem_1024_public_key(&seed[..32]).is_err());
    }

    #[test]
    fn a_public_key_whose_coefficients_are_not_reduced_is_refused() {
        let mut key = kem_1024_public_key(&random(64)).unwrap();
        // The first coefficient, twelve bits little endian, at the modulus itself: 3329 = 0xd01.
        key[0] = 0x01;
        key[1] = (key[1] & 0xf0) | 0x0d;
        assert!(kem_1024_encapsulate(&key).is_err());
        // One below it is a key like any other.
        key[0] = 0x00;
        assert!(kem_1024_encapsulate(&key).is_ok());
    }

    #[test]
    fn a_signature_holds_under_its_own_key_context_and_message_alone() {
        let seed = random(32);
        let public = ml_dsa_87_public_key(&seed).unwrap();
        let signature = ml_dsa_87_sign(&seed, b"statement", V3).unwrap();
        assert_eq!((public.len(), signature.len()), (ML_DSA_87.public_key, ML_DSA_87.signature));
        assert!(ml_dsa_87_verify(&public, b"statement", &signature, V3));
        assert!(!ml_dsa_87_verify(&public, b"statement", &signature, b"hushos/identity/v1"));
        assert!(!ml_dsa_87_verify(&public, b"statemenu", &signature, V3));
        assert!(!ml_dsa_87_verify(&ml_dsa_87_public_key(&random(32)).unwrap(), b"statement", &signature, V3));
        for at in [0, 64, 4626] {
            assert!(!ml_dsa_87_verify(&public, b"statement", &flipped(&signature, at), V3));
        }
        assert!(!ml_dsa_87_verify(&public, b"statement", &signature[1..], V3));
        assert!(!ml_dsa_87_verify(&public[1..], b"statement", &signature, V3));
        assert_ne!(ml_dsa_87_sign(&seed, b"statement", V3).unwrap(), signature, "fresh randomness each time");
    }

    #[test]
    fn one_seed_makes_unrelated_keys_for_the_two_parameter_sets() {
        let seed = random(32);
        let small = crate::primitives::pq::ml_dsa_public_key(&seed).unwrap();
        // The first 32 bytes of a public key are the matrix's seed.
        assert_ne!(small[..32], ml_dsa_87_public_key(&seed).unwrap()[..32]);
        let small = crate::primitives::pq::ml_dsa_sign(&seed, b"statement", V3).unwrap();
        assert!(!ml_dsa_87_verify(&ml_dsa_87_public_key(&seed).unwrap(), b"statement", &small, V3));
    }
}
