//! Identities and links as JSON, for the version 3 fixtures of both languages,
//! and the cases that say what a set of links is worth
//! (`fixtures/identity-v3-follow-cases.json`). The web's twin is
//! `packages/crypto/src/account/identity-v3-testkit.ts`.
#![allow(dead_code)]

use hushos_core::*;
use serde_json::{json, Value};

pub fn text(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or_else(|| panic!("{key} is a string")).to_string()
}

fn number(value: &Value, key: &str) -> u64 {
    value[key].as_u64().unwrap_or_else(|| panic!("{key} is a number"))
}

pub fn envelope_json(envelope: &IdentityEnvelope) -> Value {
    let seed = |public_key: &str, nonce: &str, encrypted: &str| json!({ "publicKey": public_key, "seedNonce": nonce, "encryptedSeed": encrypted });
    json!({
        "version": envelope.version,
        "keyVersion": envelope.key_version,
        "wrappingSalt": envelope.wrapping_salt,
        "encryptionPublicKey": envelope.encryption_public_key,
        "encryptionPrivateKeyNonce": envelope.encryption_private_key_nonce,
        "encryptedEncryptionPrivateKey": envelope.encrypted_encryption_private_key,
        "signingPublicKey": envelope.signing_public_key,
        "signingSeedNonce": envelope.signing_seed_nonce,
        "encryptedSigningSeed": envelope.encrypted_signing_seed,
        "kem": envelope.kem.as_ref().map(|k| seed(&k.public_key, &k.seed_nonce, &k.encrypted_seed)),
        "mlDsa": envelope.ml_dsa.as_ref().map(|k| seed(&k.public_key, &k.seed_nonce, &k.encrypted_seed)),
        "keysSignature": envelope.keys_signature,
    })
}

pub fn envelope_of(value: &Value) -> IdentityEnvelope {
    let half = |name: &str| value[name].is_object().then(|| &value[name]);
    IdentityEnvelope {
        version: number(value, "version") as u32,
        key_version: number(value, "keyVersion"),
        wrapping_salt: text(value, "wrappingSalt"),
        encryption_public_key: text(value, "encryptionPublicKey"),
        encryption_private_key_nonce: text(value, "encryptionPrivateKeyNonce"),
        encrypted_encryption_private_key: text(value, "encryptedEncryptionPrivateKey"),
        signing_public_key: text(value, "signingPublicKey"),
        signing_seed_nonce: text(value, "signingSeedNonce"),
        encrypted_signing_seed: text(value, "encryptedSigningSeed"),
        kem: half("kem").map(|kem| IdentityKem {
            public_key: text(kem, "publicKey"),
            seed_nonce: text(kem, "seedNonce"),
            encrypted_seed: text(kem, "encryptedSeed"),
            signature: None,
        }),
        ml_dsa: half("mlDsa").map(|ml_dsa| IdentityMlDsa {
            public_key: text(ml_dsa, "publicKey"),
            seed_nonce: text(ml_dsa, "seedNonce"),
            encrypted_seed: text(ml_dsa, "encryptedSeed"),
        }),
        keys_signature: value["keysSignature"].as_str().map(Into::into),
    }
}

pub fn public_json(identity: &PublicIdentity) -> Value {
    json!({
        "keyVersion": identity.key_version,
        "encryptionPublicKey": identity.encryption_public_key,
        "signingPublicKey": identity.signing_public_key,
        "mlDsaPublicKey": identity.ml_dsa_public_key,
        "kemPublicKey": identity.kem_public_key,
        "keysSignature": identity.keys_signature,
    })
}

pub fn link_json(link: &IdentityLink) -> Value {
    match link {
        IdentityLink::Succession(l) => json!({
            "kind": "succession",
            "oldKeyVersion": l.old_key_version, "newKeyVersion": l.new_key_version,
            "oldEncryptionPublicKey": l.old_encryption_public_key, "oldSigningPublicKey": l.old_signing_public_key,
            "oldMlDsaPublicKey": l.old_ml_dsa_public_key,
            "newEncryptionPublicKey": l.new_encryption_public_key, "newSigningPublicKey": l.new_signing_public_key,
            "newMlDsaPublicKey": l.new_ml_dsa_public_key, "newKemPublicKey": l.new_kem_public_key,
            "signature": l.signature, "consent": l.consent,
        }),
        IdentityLink::Upgrade(l) => json!({
            "kind": "upgrade",
            "oldKeyVersion": l.old_key_version, "newKeyVersion": l.new_key_version,
            "signingPublicKey": l.signing_public_key,
            "oldEncryptionPublicKey": l.old_encryption_public_key, "oldMlDsaPublicKey": l.old_ml_dsa_public_key,
            "newEncryptionPublicKey": l.new_encryption_public_key, "newMlDsaPublicKey": l.new_ml_dsa_public_key,
            "newKemPublicKey": l.new_kem_public_key, "signature": l.signature,
        }),
        IdentityLink::Replacement(l) => json!({
            "kind": "replacement",
            "oldKeyVersion": l.old_key_version, "newKeyVersion": l.new_key_version,
            "oldEncryptionPublicKey": l.old_encryption_public_key, "oldSigningPublicKey": l.old_signing_public_key,
            "oldMlDsaPublicKey": l.old_ml_dsa_public_key,
            "newEncryptionPublicKey": l.new_encryption_public_key, "newSigningPublicKey": l.new_signing_public_key,
            "newMlDsaPublicKey": l.new_ml_dsa_public_key, "newKemPublicKey": l.new_kem_public_key,
            "signature": l.signature,
        }),
    }
}

pub fn link_of(value: &Value) -> IdentityLink {
    let (old_key_version, new_key_version) = (number(value, "oldKeyVersion"), number(value, "newKeyVersion"));
    let t = |key: &str| text(value, key);
    match value["kind"].as_str().unwrap() {
        "upgrade" => IdentityLink::Upgrade(UpgradeLink {
            old_key_version,
            new_key_version,
            signing_public_key: t("signingPublicKey"),
            old_encryption_public_key: t("oldEncryptionPublicKey"),
            old_ml_dsa_public_key: t("oldMlDsaPublicKey"),
            new_encryption_public_key: t("newEncryptionPublicKey"),
            new_ml_dsa_public_key: t("newMlDsaPublicKey"),
            new_kem_public_key: t("newKemPublicKey"),
            signature: t("signature"),
        }),
        "replacement" => IdentityLink::Replacement(ReplacementLink {
            old_key_version,
            new_key_version,
            old_encryption_public_key: t("oldEncryptionPublicKey"),
            old_signing_public_key: t("oldSigningPublicKey"),
            old_ml_dsa_public_key: t("oldMlDsaPublicKey"),
            new_encryption_public_key: t("newEncryptionPublicKey"),
            new_signing_public_key: t("newSigningPublicKey"),
            new_ml_dsa_public_key: t("newMlDsaPublicKey"),
            new_kem_public_key: t("newKemPublicKey"),
            signature: t("signature"),
        }),
        "succession" => IdentityLink::Succession(SuccessionLink {
            old_key_version,
            new_key_version,
            old_encryption_public_key: t("oldEncryptionPublicKey"),
            old_signing_public_key: t("oldSigningPublicKey"),
            old_ml_dsa_public_key: t("oldMlDsaPublicKey"),
            new_encryption_public_key: t("newEncryptionPublicKey"),
            new_signing_public_key: t("newSigningPublicKey"),
            new_ml_dsa_public_key: t("newMlDsaPublicKey"),
            new_kem_public_key: t("newKemPublicKey"),
            signature: t("signature"),
            consent: value["consent"].as_str().map(Into::into),
        }),
        other => panic!("no such link: {other}"),
    }
}

/* What a case's path names. It must be there: a case that changed nothing would prove nothing. */
fn at<'a>(tree: &'a mut Value, path: &str) -> &'a mut Value {
    path.split('.').fold(tree, |node, name| {
        let found = match name.parse::<usize>() {
            Ok(index) => node.get_mut(index),
            Err(_) => node.get_mut(name),
        };
        found.unwrap_or_else(|| panic!("no {path} in this case"))
    })
}

/// Runs one case over a fixture: `silent`, `replaced`, or null when the links don't hold.
pub fn follow_case(fixture: &Value, case: &Value) -> Value {
    let pinned = &fixture["identities"][case["pin"].as_str().unwrap()];
    let ml_dsa = base64url_decode(text(pinned, "mlDsaPublicKey")).unwrap();
    let links = case["links"].as_array().unwrap().iter();
    let mut tree = json!({
        "pin": {
            "keyVersion": pinned["keyVersion"],
            "encryptionPublicKey": pinned["encryptionPublicKey"],
            "signingPublicKey": pinned["signingPublicKey"],
            "mlDsaPublicKeyHash": key_digest(ml_dsa),
        },
        "served": fixture["identities"][case["served"].as_str().unwrap()],
        "links": links.map(|name| fixture["links"][name.as_str().unwrap()].clone()).collect::<Vec<_>>(),
    });
    for change in case["set"].as_array().into_iter().flatten() {
        *at(&mut tree, change[0].as_str().unwrap()) = change[1].clone();
    }
    for change in case["copy"].as_array().into_iter().flatten() {
        let from = at(&mut fixture.clone(), change[1].as_str().unwrap()).clone();
        *at(&mut tree, change[0].as_str().unwrap()) = from;
    }
    if let Some(flip) = case["flip"].as_array() {
        let value = at(&mut tree, flip[0].as_str().unwrap());
        let mut bytes = base64url_decode(value.as_str().unwrap().into()).unwrap();
        bytes[flip[1].as_u64().unwrap() as usize] ^= 1;
        *value = json!(base64url_encode(bytes));
    }
    let (pin, served) = (&tree["pin"], &tree["served"]);
    let followed = follow_identity_links(
        case["userId"].as_str().map_or_else(|| text(fixture, "userId"), Into::into),
        PinnedKeys {
            key_version: pin["keyVersion"].as_u64(),
            encryption_public_key: text(pin, "encryptionPublicKey"),
            signing_public_key: text(pin, "signingPublicKey"),
            ml_dsa_public_key_hash: text(pin, "mlDsaPublicKeyHash"),
        },
        ServedKeys {
            key_version: number(served, "keyVersion"),
            encryption_public_key: text(served, "encryptionPublicKey"),
            signing_public_key: text(served, "signingPublicKey"),
            ml_dsa_public_key: text(served, "mlDsaPublicKey"),
            kem_public_key: text(served, "kemPublicKey"),
        },
        tree["links"].as_array().unwrap().iter().map(link_of).collect(),
    );
    match followed {
        None => Value::Null,
        Some(FollowedLinks { replaced }) => json!(if replaced { "replaced" } else { "silent" }),
    }
}
