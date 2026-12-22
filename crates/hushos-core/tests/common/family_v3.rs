//! The family half on identity version 3 of both languages
//! (`fixtures/web-family-v3.json` and the web's `core-family-v3.json`). The
//! web's twin is `packages/crypto/src/groups/family-v3-fixture-testkit.ts`.
#![allow(dead_code)]

use super::common::groups::*;
use hushos_core::*;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

pub fn web_fixture() -> Value {
    serde_json::from_str(include_str!("../../fixtures/web-family-v3.json")).unwrap()
}

/// The person called `name` in the web's fixture, their keys taken from the
/// seeds and public keys written there.
pub fn person_named(fixture: &Value, name: &str) -> Person {
    let who = &fixture["people"][name];
    let (seeds, served) = (&who["seeds"], &who["served"]);
    let served = PublicIdentity {
        key_version: n(served, "keyVersion"),
        encryption_public_key: s(served, "encryptionPublicKey"),
        signing_public_key: s(served, "signingPublicKey"),
        ml_dsa_public_key: s(served, "mlDsaPublicKey"),
        kem_public_key: s(served, "kemPublicKey"),
        keys_signature: s(served, "keysSignature"),
    };
    let keys = IdentityKeys {
        identity_version: if name.ends_with('3') { 3 } else { 2 },
        key_version: served.key_version,
        encryption_public_key: served.encryption_public_key.clone(),
        encryption_private_key: b(seeds, "x25519").into(),
        signing_public_key: served.signing_public_key.clone(),
        signing_seed: b(seeds, "ed25519").into(),
        kem_seed: b(seeds, "kem").into(),
        kem_public_key: Some(served.kem_public_key.clone()),
        ml_dsa_seed: b(seeds, "mlDsa").into(),
        ml_dsa_public_key: Some(served.ml_dsa_public_key.clone()),
    };
    Person { n: 0, user_id: s(who, "userId"), keys, served }
}

/// The first `list` rosters accepted, with the succession tied before the last of them.
pub fn accepted(
    rosters: &[SignedGroupStatement],
    successions: &[SignedGroupStatement],
    list: usize,
    fixture: &Value,
) -> Arc<AcceptedRosters> {
    let people = ["maya", "sam", "maya3", "sam3"].map(|name| person_named(fixture, name));
    let ml_dsa: HashMap<String, String> =
        people.iter().map(|who| (e(&sha256(&who.ml_dsa())), who.served.ml_dsa_public_key.clone())).collect();
    let chain = accept_rosters(
        GROUP.into(),
        group_public_key(group_seed(1)).unwrap(),
        Some(GroupAnchor::Created),
        vec![],
        rosters[..list].to_vec(),
        if list > 3 { successions.to_vec() } else { vec![] },
        ml_dsa,
        reader(),
        None,
    );
    match chain {
        Ok(RosterChain::Accepted { chain }) => chain,
        other => panic!("the history holds here: {other:?}"),
    }
}

pub fn key_context(chain: &AcceptedRosters, from: &Person, to: &Person) -> GroupKeySealContext {
    GroupKeySealContext {
        group_id: GROUP.into(),
        group_key_version: chain.roster().group_key_version,
        holder_user_id: to.user_id.clone(),
        holder_key_version: to.served.key_version,
        sealer_user_id: from.user_id.clone(),
        roster_version: chain.roster().roster_version,
        roster_digest: chain.roster_digest(),
    }
}

pub fn grant_context(chain: &AcceptedRosters, from: &Person, to: &Person) -> AreaGrantContext {
    AreaGrantContext {
        group_id: GROUP.into(),
        workspace_id: AREA.into(),
        workspace_key_version: 1,
        grantee_user_id: to.user_id.clone(),
        grantee_key_version: to.served.key_version,
        granter_user_id: from.user_id.clone(),
        roster_version: chain.roster().roster_version,
        roster_digest: chain.roster_digest(),
    }
}

/// What a seal holds: the family key's seed at the list's key version, or the folder's key.
pub fn payload(kind: &str, list: usize) -> Vec<u8> {
    match kind {
        "grant" => pattern(32, 77),
        _ => group_seed(if list == 4 { 2 } else { 1 }),
    }
}
