//! Take-overs as each twin builds them (docs/groups-design.md 3.7), for the
//! other to read: the twin of `packages/crypto/src/groups/takeover-testkit.ts`.
//! The family: person 1 made it and manages it, person 3 manages it too, person
//! 4 doesn't, and person 2 is the stand-in who takes over. What must come of
//! each is said here.
#![allow(dead_code)]

use super::device_records::root;
use super::groups::{
    accepted_of, pin_of, s, served_keys, served_ml_dsa, signed_json, signed_of, History, Person, CHECKED,
};
use hushos_core::*;
use serde_json::{json, Value};
use std::collections::HashMap;

/* Each call: its name, who has left though the list names them, and whom the new key must reach. */
const CALLS: [(&str, &[u8], &[u8]); 2] =
    [("everybody who manages", &[], &[1, 2, 3]), ("one of them has left", &[3], &[1, 2])];

fn people() -> Vec<Person> {
    (1..=4).map(super::groups::person).collect()
}

pub fn fixture() -> Value {
    let p = people();
    let all: Vec<&Person> = p.iter().collect();
    let mut h = History { format: 3, ..History::new() };
    let active = |n: usize, roles: &[GroupRole]| p[n - 1].entry(roles, 1, MemberStatus::Active);
    let list = vec![
        active(1, &[GroupRole::Billing, GroupRole::Members]),
        active(2, &[]),
        active(3, &[GroupRole::Members]),
        active(4, &[]),
    ];
    h.roster(&p[0], list.clone(), None);
    h.policies = vec![RosterPolicy { name: "standIn".into(), value: p[1].user_id.clone() }];
    h.roster(&p[0], list, None);
    let me = OwnIdentities { user_id: p[1].user_id.clone(), identities: vec![served_keys(&p[1])] };
    let ledger = AreaLedger::new();
    let signing = base64url_decode(p[1].served.signing_public_key.clone()).unwrap();
    ledger.open_account(me.user_id.clone(), signing, root()).unwrap();
    let pins = [(h.group_id.clone(), pin_of(&h, 2, &all))].into();
    ledger.use_settings(me.user_id.clone(), Some(pins), HashMap::new()).unwrap();
    let served = ServedChain {
        after: 0,
        first_keys: h.key(1),
        rosters: h.rosters.clone(),
        successions: vec![],
        signer_keys: served_ml_dsa(&all),
    };
    let taken = ledger.accept_served(
        me.clone(),
        h.group_id.clone(),
        None,
        served,
        FamilyGuard::Absent,
        CHECKED.into(),
    );
    assert!(matches!(taken, Ok(ServedAcceptance::Accepted { .. })), "{taken:?}");
    assert_eq!(accepted_of(&h, &all).policies().stand_in, Some(me.user_id.clone()));
    let kems: HashMap<String, String> =
        [&p[0], &p[2]].iter().map(|at| (at.user_id.clone(), at.served.kem_public_key.clone())).collect();
    let calls = CALLS.map(|(name, left, _)| {
        let made = ledger
            .takeover_body(
                me.clone(),
                identity_wrap(me.user_id.clone(), root(), &p[1].keys).unwrap(),
                h.group_id.clone(),
                2,
                kems.clone(),
                left.iter().map(|n| p[*n as usize - 1].user_id.clone()).collect(),
                vec![],
                vec![],
            )
            .unwrap();
        let RosterCall::Staged { call } = made else { panic!("{name}: {made:?}") };
        json!({ "name": name, "body": serde_json::from_str::<Value>(&call.body).unwrap() })
    });
    let first = h.key(1);
    json!({
        "family": {
            "groupId": h.group_id,
            "firstKeys": {
                "ed25519PublicKey": first.ed25519_public_key,
                "mlDsaPublicKey": first.ml_dsa_public_key,
            },
            "rosters": h.rosters.iter().map(signed_json).collect::<Vec<_>>(),
            "signerKeys": served_ml_dsa(&all),
        },
        "calls": calls,
    })
}

/* Each as any other member takes it, and the new key opened by everybody it has to reach. */
pub fn check(doc: &Value) {
    let p = people();
    let family = &doc["family"];
    let group_id = s(family, "groupId");
    let calls = doc["calls"].as_array().unwrap();
    assert_eq!(calls.len(), CALLS.len());
    for ((name, _, holders), call) in CALLS.iter().zip(calls) {
        assert_eq!(call["name"], json!(name));
        let body = &call["body"];
        let mut rosters: Vec<_> = family["rosters"].as_array().unwrap().iter().map(signed_of).collect();
        rosters.push(signed_of(&body["roster"]));
        let accepted = accept_rosters(
            group_id.clone(),
            GroupPublicKey {
                ed25519_public_key: s(&family["firstKeys"], "ed25519PublicKey"),
                ml_dsa_public_key: s(&family["firstKeys"], "mlDsaPublicKey"),
            },
            Some(GroupAnchor::Created),
            vec![],
            rosters,
            vec![signed_of(&body["takeover"])],
            serde_json::from_value(family["signerKeys"].clone()).unwrap(),
            super::groups::reader(),
            None,
        );
        let after = match accepted {
            Ok(RosterChain::Accepted { chain }) => chain,
            other => panic!("{name}: {other:?}"),
        };
        let roster = after.roster();
        assert_eq!((roster.roster_version, after.group_key_version()), (3, 2), "{name}");
        let managers = roster.members.iter().filter(|at| at.roles.contains(&GroupRole::Members)).count();
        assert_eq!(managers, 3, "{name}");
        let mut reached = vec![];
        for seal in body["seals"].as_array().unwrap() {
            let holder = p.iter().find(|at| seal["holderUserId"] == json!(at.user_id)).unwrap();
            let ctx = GroupKeySealContext {
                group_id: group_id.clone(),
                group_key_version: seal["groupKeyVersion"].as_u64().unwrap(),
                holder_user_id: holder.user_id.clone(),
                holder_key_version: seal["holderKeyVersion"].as_u64().unwrap(),
                sealer_user_id: p[1].user_id.clone(),
                roster_version: seal["rosterVersion"].as_u64().unwrap(),
                roster_digest: s(seal, "rosterDigest"),
            };
            let seed = group_key_open(
                base64url_decode(s(seal, "envelope")).unwrap(),
                ctx,
                after.clone(),
                p[1].ml_dsa(),
                None,
                holder.user_id.clone(),
                1,
                holder.keys.clone(),
            )
            .unwrap_or_else(|error| panic!("{name}: {error}"));
            assert_eq!(group_public_key(seed.to_vec()).unwrap(), after.group_key(), "{name}");
            reached.push(holder.n);
        }
        assert_eq!(&reached, holders, "{name}");
    }
}
