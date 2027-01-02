//! The cases both languages are held to about keys that moved to identity
//! version 3 (docs/identity-v3-design.md 3). `packages/crypto/scripts/family-v3-cases.ts`
//! writes them, with every answer stated by hand, and
//! `packages/crypto/src/groups/family-v3-cases.test.ts` reads the same file. An
//! answer that differs between the two would leave a family open on one device
//! and shut on another.

use super::group_trust::{accept_rosters, GroupAnchor, RosterChain};
use super::groups::tests::{reader, GROUP};
use super::groups::{parse_roster, parse_succession, GroupPublicKey, GroupSignature, SignedGroupStatement};
use super::invitation::{invited_roles_on, AdmitInvitation};
use super::outbox_upgrade::commitment_before_upgrade;
use super::succession_path::{succession_path, SuccessionPath, VerifiedLinks};
use crate::account::identity::{PinnedKeys, PublicIdentity, ServedKeys, SuccessionLink};
use crate::account::identity_v3::{IdentityLink, ReplacementLink, UpgradeLink};
use crate::primitives::bytes::decode;
use crate::primitives::identity_signatures::verify_served_identity;
use crate::primitives::signatures::digest;
use crate::trust::contacts::{digest_hex, PinKeys};
use serde_json::{json, Value};
use std::collections::HashMap;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../fixtures/family-v3-cases.json")).unwrap()
}

fn s(of: &Value, field: &str) -> String {
    of[field].as_str().unwrap_or_else(|| panic!("{field}")).to_string()
}

fn n(of: &Value, field: &str) -> u64 {
    of[field].as_u64().unwrap_or_else(|| panic!("{field}"))
}

fn b(of: &Value, field: &str) -> Vec<u8> {
    decode("field", &s(of, field), None).unwrap()
}

fn each<'a>(cases: &'a Value, list: &str) -> &'a [Value] {
    let list = cases[list].as_array().unwrap();
    assert!(!list.is_empty());
    list
}

fn served(of: &Value) -> PublicIdentity {
    PublicIdentity {
        key_version: n(of, "keyVersion"),
        encryption_public_key: s(of, "encryptionPublicKey"),
        signing_public_key: s(of, "signingPublicKey"),
        ml_dsa_public_key: s(of, "mlDsaPublicKey"),
        kem_public_key: s(of, "kemPublicKey"),
        keys_signature: s(of, "keysSignature"),
    }
}

fn upgrade(cases: &Value, name: &str) -> UpgradeLink {
    match link(&cases["links"][name]) {
        IdentityLink::Upgrade(link) => link,
        _ => panic!("{name} is no upgrade"),
    }
}

fn link(of: &Value) -> IdentityLink {
    match of["kind"].as_str().unwrap() {
        "upgrade" => IdentityLink::Upgrade(UpgradeLink {
            old_key_version: n(of, "oldKeyVersion"),
            new_key_version: n(of, "newKeyVersion"),
            signing_public_key: s(of, "signingPublicKey"),
            old_encryption_public_key: s(of, "oldEncryptionPublicKey"),
            old_ml_dsa_public_key: s(of, "oldMlDsaPublicKey"),
            new_encryption_public_key: s(of, "newEncryptionPublicKey"),
            new_ml_dsa_public_key: s(of, "newMlDsaPublicKey"),
            new_kem_public_key: s(of, "newKemPublicKey"),
            signature: s(of, "signature"),
        }),
        "replacement" => IdentityLink::Replacement(ReplacementLink {
            old_key_version: n(of, "oldKeyVersion"),
            new_key_version: n(of, "newKeyVersion"),
            old_encryption_public_key: s(of, "oldEncryptionPublicKey"),
            old_signing_public_key: s(of, "oldSigningPublicKey"),
            old_ml_dsa_public_key: s(of, "oldMlDsaPublicKey"),
            new_encryption_public_key: s(of, "newEncryptionPublicKey"),
            new_signing_public_key: s(of, "newSigningPublicKey"),
            new_ml_dsa_public_key: s(of, "newMlDsaPublicKey"),
            new_kem_public_key: s(of, "newKemPublicKey"),
            signature: s(of, "signature"),
        }),
        _ => IdentityLink::Succession(SuccessionLink {
            old_key_version: n(of, "oldKeyVersion"),
            new_key_version: n(of, "newKeyVersion"),
            old_encryption_public_key: s(of, "oldEncryptionPublicKey"),
            old_signing_public_key: s(of, "oldSigningPublicKey"),
            old_ml_dsa_public_key: s(of, "oldMlDsaPublicKey"),
            new_encryption_public_key: s(of, "newEncryptionPublicKey"),
            new_signing_public_key: s(of, "newSigningPublicKey"),
            new_ml_dsa_public_key: s(of, "newMlDsaPublicKey"),
            new_kem_public_key: s(of, "newKemPublicKey"),
            signature: s(of, "signature"),
            consent: of["consent"].as_str().map(str::to_string),
        }),
    }
}

fn pinned(cases: &Value, name: &str, key_version: Option<u64>) -> PinnedKeys {
    let keys = served(&cases["people"][name]["served"]);
    let ml_dsa = decode("mlDsaPublicKey", &keys.ml_dsa_public_key, None).unwrap();
    PinnedKeys {
        key_version,
        encryption_public_key: keys.encryption_public_key,
        signing_public_key: keys.signing_public_key,
        ml_dsa_public_key_hash: digest_hex(digest(&ml_dsa)).unwrap(),
    }
}

#[test]
fn both_languages_follow_the_same_links_to_the_same_answer() {
    let cases = cases();
    for case in each(&cases, "paths") {
        let name = s(case, "name");
        let start = pinned(&cases, &s(case, "start"), case["startVersion"].as_u64());
        let who = &cases["people"][s(case, "served")];
        let now = served(&who["served"]);
        let now = ServedKeys {
            key_version: now.key_version,
            encryption_public_key: now.encryption_public_key,
            signing_public_key: now.signing_public_key,
            ml_dsa_public_key: now.ml_dsa_public_key,
            kem_public_key: now.kem_public_key,
        };
        let called = |names: &Value| -> Vec<IdentityLink> {
            let names = names.as_array().unwrap().iter();
            names.map(|name| link(&cases["links"][name.as_str().unwrap()])).collect()
        };
        let until = case["consentUntil"].as_str().map(|until| pinned(&cases, until, None));
        let found = succession_path(
            &s(who, "userId"),
            &start,
            &now,
            &called(&case["links"]),
            &VerifiedLinks::new(),
            until.as_ref(),
            &[],
        );
        match (case["expected"]["status"].as_str().unwrap(), found) {
            ("path", SuccessionPath::Path(links)) => {
                assert_eq!(links, called(&case["expected"]["along"]), "{name}")
            }
            ("fork", SuccessionPath::Fork)
            | ("stale", SuccessionPath::Stale)
            | ("too-many", SuccessionPath::TooMany)
            | ("none", SuccessionPath::None) => {}
            (expected, found) => panic!("{name}: {expected} expected, {found:?} found"),
        }
    }
}

#[test]
fn both_languages_take_a_list_only_by_the_key_its_signer_s_entry_names() {
    let cases = cases();
    let first = &cases["firstKeys"];
    let first = GroupPublicKey {
        ed25519_public_key: s(first, "ed25519PublicKey"),
        ml_dsa_public_key: s(first, "mlDsaPublicKey"),
    };
    let people = cases["people"].as_object().unwrap().values();
    let ml_dsa: HashMap<String, String> = people
        .map(|who| s(&who["served"], "mlDsaPublicKey"))
        .map(|key| (digest(&decode("key", &key, None).unwrap()), key))
        .collect();
    for case in each(&cases, "lists") {
        let name = s(case, "name");
        let rosters = case["rosters"].as_array().unwrap().iter().map(|name| {
            let signed = &cases["rosters"][name.as_str().unwrap()];
            SignedGroupStatement {
                statement: b(signed, "statement"),
                signature: GroupSignature {
                    ed25519: b(&signed["signature"], "ed25519"),
                    ml_dsa: b(&signed["signature"], "mlDsa"),
                },
                signer_signature: b(signed, "signerSignature"),
            }
        });
        let accepted = accept_rosters(
            GROUP.into(),
            first.clone(),
            Some(GroupAnchor::Created),
            vec![],
            rosters.collect(),
            vec![],
            ml_dsa.clone(),
            reader(),
            None,
        );
        if case["holds"] == json!(true) {
            assert!(matches!(accepted, Ok(RosterChain::Accepted { .. })), "{name}");
        } else {
            let refused = accepted.expect_err(&name).to_string();
            assert!(refused.contains("not signed by the member it names"), "{name}: {refused}");
        }
    }
}

#[test]
fn both_languages_take_the_same_invitations_around_an_upgrade() {
    let cases = cases();
    let expected = &cases["invitationExpected"];
    for case in each(&cases, "invitations") {
        let given = AdmitInvitation {
            invitation_id: s(expected, "invitationId"),
            statement: s(case, "statement"),
            signature: s(case, "signature"),
            inviter_ml_dsa_public_key: s(case, "inviterMlDsaPublicKey"),
            email: s(expected, "email"),
            now: n(expected, "now"),
        };
        let link = case["upgrade"].as_str().map(|name| upgrade(&cases, name));
        let roles = invited_roles_on(&parse_roster(&b(case, "roster")).unwrap(), &given, link.as_ref());
        let roles = roles.map(|roles| roles.iter().map(|role| role.as_str()).collect::<Vec<_>>());
        assert_eq!(json!(roles), case["roles"], "{}", s(case, "name"));
    }
}

#[test]
fn both_languages_send_the_same_admissions_after_an_upgrade() {
    let cases = cases();
    for case in each(&cases, "admissions") {
        let pin = &case["pin"];
        let pin = PinKeys {
            key_version: pin["keyVersion"].as_u64(),
            encryption_public_key: s(pin, "encryptionPublicKey"),
            signing_public_key: s(pin, "signingPublicKey"),
            ml_dsa_public_key_hash: Some(s(pin, "mlDsaPublicKeyHash")),
            kem_public_key_hash: Some(s(pin, "kemPublicKeyHash")),
            fingerprint: String::new(),
            only_version2: vec![],
        };
        let link = upgrade(&cases, &s(case, "upgrade"));
        let commitment = commitment_before_upgrade(case, &s(case, "userId"), pin, &link);
        let expected = (case["goes"] == json!(true)).then(|| s(&case["admits"], "keys"));
        assert_eq!(commitment, expected, "{}", s(case, "name"));
    }
}

#[test]
fn both_languages_hold_an_identity_to_the_statement_of_its_own_version() {
    let cases = cases();
    for case in each(&cases, "identities") {
        let holds = verify_served_identity(&s(case, "userId"), &served(&case["served"]));
        assert_eq!(json!(holds), case["holds"], "{}", s(case, "name"));
    }
}

#[test]
fn both_languages_refuse_the_same_statements_for_a_new_family_key() {
    let cases = cases();
    for case in each(&cases, "successions") {
        let holds = parse_succession(&b(case, "statement")).is_ok();
        assert_eq!(json!(holds), case["holds"], "{}", s(case, "name"));
    }
}
