//! A contact's pin along the links to the keys they have now
//! (`trust::contact_follow`), with real identities. Every case is one a server
//! could try, or a thing a person would notice: a checked contact who loses
//! their check, a pin moved to keys nobody signed for, a record blamed on the
//! wrong identity. The web's twins are in packages/crypto's `pins.test.ts` and
//! `first-seen.test.ts`, packages/drive's `trust.test.ts` and the web app's
//! `contacts.upgrade.test.ts`.

use hushos_core::*;
use serde_json::{json, Value};

#[path = "common/identity_v3.rs"]
mod identity_v3;
use identity_v3::link_json;

const USER: &str = "11111111-1111-4111-8111-111111111111";
const OTHER: &str = "33333333-3333-4333-8333-333333333333";

/* One person: K1, replaced by K2, upgraded to K3, replaced by K4; and someone else's upgrade. */
struct Maya {
    served: [PublicIdentity; 4],
    links: [IdentityLink; 3],
}

fn upgrade_of(link: &IdentityLink) -> UpgradeLink {
    match link {
        IdentityLink::Upgrade(link) => link.clone(),
        _ => panic!("not an upgrade"),
    }
}

fn maya() -> Maya {
    let root = random_bytes(32).unwrap();
    let first = identity_create(USER.into(), root.clone(), 1).unwrap();
    let second = identity_succeed(USER.into(), root.clone(), first.clone()).unwrap();
    let third = identity_upgrade_v3(USER.into(), root.clone(), second.identity.clone()).unwrap();
    let fourth = identity_replace_v3(USER.into(), root, third.identity.clone()).unwrap();
    let served = [
        public_identity(first).unwrap(),
        public_identity(second.identity).unwrap(),
        public_identity_v3(third.identity).unwrap(),
        public_identity_v3(fourth.identity).unwrap(),
    ];
    let (old, new) = (&served[0], &served[1]);
    let succession = SuccessionLink {
        old_key_version: old.key_version,
        new_key_version: new.key_version,
        old_encryption_public_key: old.encryption_public_key.clone(),
        old_signing_public_key: old.signing_public_key.clone(),
        old_ml_dsa_public_key: old.ml_dsa_public_key.clone(),
        new_encryption_public_key: new.encryption_public_key.clone(),
        new_signing_public_key: new.signing_public_key.clone(),
        new_ml_dsa_public_key: new.ml_dsa_public_key.clone(),
        new_kem_public_key: new.kem_public_key.clone(),
        signature: second.signature,
        consent: None,
    };
    let links = [
        IdentityLink::Succession(succession),
        IdentityLink::Upgrade(third.link),
        IdentityLink::Replacement(fourth.link),
    ];
    Maya { served, links }
}

fn keys(of: &PublicIdentity) -> ServedKeys {
    ServedKeys {
        key_version: of.key_version,
        encryption_public_key: of.encryption_public_key.clone(),
        signing_public_key: of.signing_public_key.clone(),
        ml_dsa_public_key: of.ml_dsa_public_key.clone(),
        kem_public_key: of.kem_public_key.clone(),
    }
}
fn digest(of: &PublicIdentity) -> String {
    key_digest(base64url_decode(of.ml_dsa_public_key.clone()).unwrap())
}
fn had(of: &PublicIdentity) -> ReplacedKeys {
    ReplacedKeys {
        key_version: of.key_version,
        signing_public_key: of.signing_public_key.clone(),
        ml_dsa_public_key_hash: digest(of),
    }
}
fn pin(of: &PublicIdentity, verified: bool) -> PinKeys {
    pin_of_served(keys(of), verified).unwrap()
}
fn follow(from: PinKeys, to: &PublicIdentity, links: &[IdentityLink]) -> Option<FollowedContact> {
    contact_follow(USER.into(), from, vec![], vec![], keys(to), links.to_vec())
}

#[test]
fn an_upgrade_carries_a_check_over_and_is_told_to_nobody() {
    let m = maya();
    let (old, new) = (&m.served[1], &m.served[2]);
    for (verified, trust) in [(true, PinTrust::Verified), (false, PinTrust::Seen)] {
        let followed = follow(pin(old, verified), new, &m.links[1..2]).unwrap();
        assert_eq!(pin_trust(followed.pin.clone()), trust);
        assert_eq!(followed.pin, pin(new, verified), "the words are over the larger keys");
        assert!(!followed.replaced);
        // The Ed25519 key is the one they keep, so nothing they signed is an earlier key's.
        assert_eq!(followed.previous_signing_keys, Vec::<String>::new());
        assert_eq!(followed.replaced_keys, [had(old)]);
    }
}

#[test]
fn a_replacement_on_the_way_is_told_and_every_identity_passed_is_noted() {
    let m = maya();
    let whole = follow(pin(&m.served[0], true), &m.served[3], &m.links).unwrap();
    assert!(whole.replaced);
    assert_eq!(whole.replaced_keys, [had(&m.served[0]), had(&m.served[1]), had(&m.served[2])]);
    assert_eq!(
        whole.previous_signing_keys,
        [m.served[0].signing_public_key.clone(), m.served[1].signing_public_key.clone()]
    );
    // From a pin in the middle, the links before it add nothing: they were never checked from it.
    let later = follow(pin(&m.served[2], true), &m.served[3], &m.links).unwrap();
    assert!(later.replaced);
    assert_eq!(later.replaced_keys, [had(&m.served[2])]);
    // What the pin noted before stays in front, and once.
    let kept = contact_follow(
        USER.into(),
        pin(&m.served[2], true),
        vec!["earlier".into()],
        vec![had(&m.served[1]), had(&m.served[2])],
        keys(&m.served[3]),
        m.links.to_vec(),
    )
    .unwrap();
    assert_eq!(kept.replaced_keys, [had(&m.served[1]), had(&m.served[2])]);
    assert_eq!(kept.previous_signing_keys, ["earlier".to_string(), m.served[2].signing_public_key.clone()]);
}

#[test]
fn nothing_moves_a_pin_but_its_own_persons_links_to_exactly_the_keys_served() {
    let (m, planted) = (maya(), maya());
    let from = || pin(&m.served[1], true);
    let new = &m.served[2];
    assert_eq!(follow(from(), new, &[]), None);
    assert_eq!(follow(from(), new, &m.links[..1]), None, "links that end before the keys served");
    assert_eq!(follow(from(), &planted.served[2], &m.links[1..2]), None);
    assert_eq!(follow(from(), &planted.served[2], &planted.links[1..2]), None, "someone else's true link");
    for swapped in [
        PublicIdentity { kem_public_key: planted.served[2].kem_public_key.clone(), ..new.clone() },
        PublicIdentity { ml_dsa_public_key: planted.served[2].ml_dsa_public_key.clone(), ..new.clone() },
        PublicIdentity {
            encryption_public_key: planted.served[2].encryption_public_key.clone(),
            ..new.clone()
        },
    ] {
        assert_eq!(follow(from(), &swapped, &m.links[1..2]), None);
    }
    let for_another = contact_follow(OTHER.into(), from(), vec![], vec![], keys(new), m.links[1..2].to_vec());
    assert_eq!(for_another, None);
    // Back to the smaller keys once the larger ones are held.
    assert_eq!(follow(pin(new, true), &m.served[1], &m.links), None);
    let later = PublicIdentity { key_version: 9, ..m.served[1].clone() };
    assert_eq!(follow(pin(new, true), &later, &m.links), None);
    // A pin that vouches for nothing passes nothing on.
    let unproved = PinKeys { fingerprint: "not a fingerprint".into(), ..from() };
    assert_eq!(follow(unproved, new, &m.links[1..2]), None);
}

#[test]
fn a_pin_from_before_ml_dsa_follows_an_upgrade_to_first_seen_only() {
    let (m, planted) = (maya(), maya());
    let (old, new) = (&m.served[1], &m.served[2]);
    let legacy = PinKeys {
        key_version: None,
        ml_dsa_public_key_hash: None,
        kem_public_key_hash: None,
        fingerprint: "0000 0000 0000 0000 0000 0000 0000 0000 0000 0000".into(),
        ..pin(old, false)
    };
    let along = |served: &PublicIdentity, link: Option<&IdentityLink>| {
        pin_first_seen_of_legacy(USER.into(), legacy.clone(), served.clone(), link.map(upgrade_of))
    };
    assert_eq!(along(new, Some(&m.links[1])), Some(pin(new, false)));
    assert_eq!(along(new, None), None);
    assert_eq!(along(&planted.served[2], Some(&planted.links[1])), None, "from keys this pin never held");
    assert_eq!(along(&planted.served[2], Some(&m.links[1])), None);
    let unsigned = PublicIdentity { keys_signature: planted.served[2].keys_signature.clone(), ..new.clone() };
    assert_eq!(along(&unsigned, Some(&m.links[1])), None, "the link holds and the keys statement doesn't");
}

#[test]
fn a_guard_moves_on_along_the_same_links() {
    let m = maya();
    let guard = GuardState::Held { entry: guard_entry_next(None, pin(&m.served[1], true)).unwrap() };
    let verdict = |served: &PublicIdentity, links: &[IdentityLink]| {
        guard_agrees(USER.into(), guard.clone(), Some(pin(served, false)), Some(keys(served)), links.to_vec())
    };
    assert_eq!(verdict(&m.served[2], &m.links[1..2]), GuardVerdict::Follows);
    assert_eq!(verdict(&m.served[3], &m.links), GuardVerdict::Follows);
    assert_eq!(verdict(&m.served[3], &m.links[1..2]), GuardVerdict::Changed);
    assert_eq!(verdict(&m.served[2], &[]), GuardVerdict::Changed);
}

#[test]
fn continue_notes_what_the_pin_left_when_it_can_be_looked_up() {
    let m = maya();
    let left = pin(&m.served[1], true);
    assert_eq!(
        replaced_keys_with(vec![had(&m.served[0])], left.clone()),
        [had(&m.served[0]), had(&m.served[1])]
    );
    assert_eq!(replaced_keys_with(vec![], PinKeys { key_version: None, ..left.clone() }), []);
    assert_eq!(replaced_keys_with(vec![], PinKeys { ml_dsa_public_key_hash: None, ..left }), []);
}

#[test]
fn links_are_read_as_the_server_serves_them_and_all_or_none() {
    let m = maya();
    let mut served: Vec<Value> = m.links.iter().map(link_json).collect();
    assert_eq!(identity_links_read(json!(served).to_string()).unwrap(), m.links);
    served[0].as_object_mut().unwrap().remove("kind");
    assert_eq!(identity_links_read(json!(served).to_string()).unwrap(), m.links, "a succession of before");
    assert_eq!(identity_links_read("[]".into()).unwrap(), []);
    // One of a kind that came later: the others are not followed around it.
    let mut later = served.clone();
    later[1]["kind"] = json!("handover");
    assert!(identity_links_read(json!(later).to_string()).is_err());
    let mut short = served.clone();
    short[2].as_object_mut().unwrap().remove("newKemPublicKey");
    assert!(identity_links_read(json!(short).to_string()).is_err());
    assert!(identity_links_read("{}".into()).is_err());
}

#[test]
fn what_an_upgrade_replaced_is_read_beside_its_link() {
    let m = maya();
    let mut served: Vec<Value> = m.links.iter().map(link_json).collect();
    let read = |served: &[Value]| upgraded_from_read(json!(served).to_string());
    assert_eq!(read(&served), None);
    let at = served.iter().position(|link| link["kind"] == "upgrade").unwrap();
    served[at]["replaced"] = json!({ "kemPublicKey": "k", "keysSignature": "s" });
    let replaced = UpgradedFrom { kem_public_key: "k".into(), keys_signature: "s".into() };
    assert_eq!(read(&served), Some(replaced));
    // The links read as before, and half of it is nothing.
    assert_eq!(identity_links_read(json!(served).to_string()).unwrap(), m.links);
    served[at]["replaced"].as_object_mut().unwrap().remove("keysSignature");
    assert_eq!(read(&served), None);
}
