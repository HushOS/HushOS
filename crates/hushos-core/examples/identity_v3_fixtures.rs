//! A person's way from version 2 of their identity to version 3 and on, as this
//! core makes it, for the web to open and follow
//! (`packages/crypto/src/account/identity-v3.test.ts`). The mirror of
//! `packages/crypto/scripts/identity-v3-fixtures.ts`; writes
//! `packages/crypto/src/__fixtures__/core-identity-v3.json`. Regenerate both
//! with `bun run fixtures:identity-v3` at the root. Every key is new each time.

#[path = "../tests/common/identity_v3.rs"]
mod identity_v3;

use hushos_core::*;
use identity_v3::{envelope_json, link_json, public_json};
use serde_json::{json, Value};
use std::path::PathBuf;

fn main() {
    let user = || "C0A80101-7F3E-4D2C-9B1A-0123456789AB".to_string();
    let root = random_bytes(32).unwrap();
    let succeed = |current: &IdentityEnvelope| {
        let next = identity_succeed(user(), root.clone(), current.clone()).unwrap();
        let (was, is) =
            (public_identity(current.clone()).unwrap(), public_identity(next.identity.clone()).unwrap());
        let link = IdentityLink::Succession(SuccessionLink {
            old_key_version: was.key_version,
            new_key_version: is.key_version,
            old_encryption_public_key: was.encryption_public_key,
            old_signing_public_key: was.signing_public_key,
            old_ml_dsa_public_key: was.ml_dsa_public_key,
            new_encryption_public_key: is.encryption_public_key,
            new_signing_public_key: is.signing_public_key,
            new_ml_dsa_public_key: is.ml_dsa_public_key,
            new_kem_public_key: is.kem_public_key,
            signature: next.signature,
            consent: Some(next.consent),
        });
        (next.identity, link)
    };
    let upgrade = |old: &IdentityEnvelope| identity_upgrade_v3(user(), root.clone(), old.clone()).unwrap();

    let first = identity_create(user(), root.clone(), 1).unwrap();
    let (second, succession) = succeed(&first);
    let (one, again) = (upgrade(&second), upgrade(&second));
    let replacement = identity_replace_v3(user(), root.clone(), one.identity.clone()).unwrap();
    let stranger = upgrade(&succeed(&first).0);
    // The version 1 form of the same keys, with its ML-KEM key or, as the oldest, without.
    let version_one: Vec<Value> = [true, false]
        .map(|with_kem| {
            let envelope = IdentityEnvelope {
                version: 1,
                kem: first.kem.clone().filter(|_| with_kem),
                ml_dsa: None,
                keys_signature: None,
                ..first.clone()
            };
            let completed = identity_complete(user(), root.clone(), envelope.clone()).unwrap();
            json!({ "envelope": envelope_json(&envelope), "completed": envelope_json(&completed) })
        })
        .to_vec();
    let v2 = |identity: &IdentityEnvelope| public_json(&public_identity(identity.clone()).unwrap());
    let v3 = |identity: &IdentityEnvelope| public_json(&public_identity_v3(identity.clone()).unwrap());

    let fixture = json!({
        "userId": user(),
        "accountKey": base64url_encode(root.clone()),
        "envelopes": {
            "first": envelope_json(&first),
            "second": envelope_json(&second),
            "third": envelope_json(&one.identity),
            "fourth": envelope_json(&replacement.identity),
        },
        "identities": {
            "first": v2(&first),
            "second": v2(&second),
            "third": v3(&one.identity),
            "fourth": v3(&replacement.identity),
            "stranger": v3(&stranger.identity),
        },
        "links": {
            "succession": link_json(&succession),
            "upgrade": link_json(&IdentityLink::Upgrade(one.link)),
            "upgradeAgain": link_json(&IdentityLink::Upgrade(again.link)),
            "strangerUpgrade": link_json(&IdentityLink::Upgrade(stranger.link)),
            "replacement": link_json(&IdentityLink::Replacement(replacement.link)),
        },
        "versionOne": version_one,
    });
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/crypto/src/__fixtures__/core-identity-v3.json");
    std::fs::write(&path, format!("{}\n", serde_json::to_string_pretty(&fixture).unwrap())).unwrap();
    println!("Wrote packages/crypto/src/__fixtures__/core-identity-v3.json");
}
