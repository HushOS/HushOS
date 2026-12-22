//! NIST's FIPS 203 ACVP vectors for ML-KEM-768 and ML-KEM-1024
//! (`fixtures/ml-kem-acvp.json`, a subset; it names the commit and files). The
//! web checks the same file in `ml-kem-acvp.test.ts`: two libraries that agree
//! with each other could still share a mistake.

// NIST gives the decapsulation keys expanded, a form the crate keeps only for reading old ones. The core keeps seeds.
#![allow(deprecated)]

use crate::account::identity::{kem_decapsulate, kem_encapsulate, kem_public_key_from_seed};
use crate::primitives::pq_v3::{kem_1024_decapsulate, kem_1024_encapsulate, kem_1024_public_key};
use ml_kem::array::Array;
use ml_kem::{ml_kem_1024, ml_kem_768, Decapsulate, ExpandedKeyEncoding, Seed};
use serde_json::Value;

fn hex(case: &Value, name: &str) -> Vec<u8> {
    let text = case[name].as_str().unwrap();
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap()).collect()
}

fn cases(set: &str, name: &str) -> Vec<Value> {
    let all: Value = serde_json::from_str(include_str!("../../fixtures/ml-kem-acvp.json")).unwrap();
    all["sets"][set][name].as_array().unwrap().clone()
}

/* The checks for one parameter set: the crate's module, and what the core calls of it. */
macro_rules! acvp {
    ($name:ident, $set:literal, $kem:ident, $public_key:ident, $encapsulate:ident, $decapsulate:ident) => {
        mod $name {
            use super::*;

            #[test]
            fn key_generation_from_d_and_z_gives_the_published_keys() {
                let cases = cases($set, "keyGen");
                assert!(cases.len() >= 3);
                for case in cases {
                    let seed = [hex(&case, "d"), hex(&case, "z")].concat();
                    assert_eq!($public_key(&seed).unwrap(), hex(&case, "ek"), "tcId {}", case["tcId"]);
                    let key = $kem::DecapsulationKey::from_seed(Seed::try_from(seed.as_slice()).unwrap());
                    assert_eq!(key.to_expanded_bytes().to_vec(), hex(&case, "dk"), "tcId {}", case["tcId"]);
                    // What the core opens with is made from the seed each time: it is that very key.
                    let (ciphertext, secret) = $encapsulate(&hex(&case, "ek")).unwrap();
                    assert_eq!(*$decapsulate(&seed, &ciphertext).unwrap(), *secret, "tcId {}", case["tcId"]);
                }
            }

            #[test]
            fn encapsulation_with_the_given_randomness_gives_the_published_ciphertext_and_secret() {
                let cases = cases($set, "encapsulation");
                assert!(cases.len() >= 3);
                for case in cases {
                    let ek = Array::try_from(hex(&case, "ek").as_slice()).unwrap();
                    let m = Array::try_from(hex(&case, "m").as_slice()).unwrap();
                    let (ciphertext, secret) =
                        $kem::EncapsulationKey::new(&ek).unwrap().encapsulate_deterministic(&m);
                    assert_eq!(ciphertext.to_vec(), hex(&case, "c"), "tcId {}", case["tcId"]);
                    assert_eq!(secret.to_vec(), hex(&case, "k"), "tcId {}", case["tcId"]);
                }
            }

            #[test]
            fn decapsulation_gives_the_published_secret_for_a_modified_ciphertext_too() {
                let cases = cases($set, "decapsulation");
                for reason in ["valid decapsulation", "modified ciphertext"] {
                    assert!(cases.iter().any(|case| case["reason"] == reason), "{reason}");
                }
                for case in cases {
                    let dk = Array::try_from(hex(&case, "dk").as_slice()).unwrap();
                    let key = $kem::DecapsulationKey::from_expanded_bytes(&dk).unwrap();
                    let ciphertext: $kem::Ciphertext = Array::try_from(hex(&case, "c").as_slice()).unwrap();
                    assert_eq!(
                        key.decapsulate(&ciphertext).to_vec(),
                        hex(&case, "k"),
                        "tcId {}",
                        case["tcId"]
                    );
                }
            }

            #[test]
            fn a_key_is_used_only_if_it_passes_the_standards_checks() {
                let (public, private) =
                    (cases($set, "encapsulationKeyCheck"), cases($set, "decapsulationKeyCheck"));
                for set in [&public, &private] {
                    for passed in [true, false] {
                        assert!(set.iter().any(|case| case["testPassed"] == passed));
                    }
                }
                for case in public {
                    assert_eq!(
                        $encapsulate(&hex(&case, "ek")).is_ok(),
                        case["testPassed"].as_bool().unwrap(),
                        "tcId {}: {}",
                        case["tcId"],
                        case["reason"]
                    );
                }
                for case in private {
                    let dk = Array::try_from(hex(&case, "dk").as_slice()).unwrap();
                    assert_eq!(
                        $kem::DecapsulationKey::from_expanded_bytes(&dk).is_ok(),
                        case["testPassed"].as_bool().unwrap(),
                        "tcId {}: {}",
                        case["tcId"],
                        case["reason"]
                    );
                }
            }
        }
    };
}

acvp!(kem_768, "768", ml_kem_768, kem_public_key_from_seed, kem_encapsulate, kem_decapsulate);
acvp!(kem_1024, "1024", ml_kem_1024, kem_1024_public_key, kem_1024_encapsulate, kem_1024_decapsulate);
