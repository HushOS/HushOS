//! Version 3 identities the web made (`fixtures/web-identity-v3.json`), opened
//! and followed here, and the shared cases of what a set of links is worth
//! (`fixtures/identity-v3-follow-cases.json`) over the web's identities and
//! this core's own. The web runs both the other way round
//! (`packages/crypto/src/account/identity-v3.test.ts`).

#[path = "common/identity_v3.rs"]
mod identity_v3;

use hushos_core::*;
use identity_v3::{envelope_of, follow_case, link_of, text};
use serde_json::Value;

fn fixtures() -> [(&'static str, Value); 2] {
    [
        ("web", include_str!("../fixtures/web-identity-v3.json")),
        ("core", include_str!("../../../packages/crypto/src/__fixtures__/core-identity-v3.json")),
    ]
    .map(|(name, json)| (name, serde_json::from_str(json).unwrap()))
}

#[test]
fn both_languages_identities_open_here_and_their_seeds_make_the_same_keys_again() {
    for (made_by, fixture) in fixtures() {
        let user = || text(&fixture, "userId");
        let root = || base64url_decode(text(&fixture, "accountKey")).unwrap();
        let envelope = |name: &str| envelope_of(&fixture["envelopes"][name]);
        assert_eq!(
            identity_open_v3(user(), root(), envelope("third")).unwrap().identity_version,
            3,
            "{made_by}"
        );
        assert_eq!(identity_open_v3(user(), root(), envelope("fourth")).unwrap().key_version, 4, "{made_by}");
        let mine = identity_upgrade_v3(user(), root(), envelope("second")).unwrap();
        let IdentityLink::Upgrade(theirs) = link_of(&fixture["links"]["upgrade"]) else {
            panic!("an upgrade")
        };
        assert!(same_upgrade(&mine.link, &theirs), "{made_by}");
        let version_one = fixture["versionOne"].as_array().unwrap();
        assert_eq!(version_one.len(), 2);
        for one in version_one {
            let mine = identity_complete(user(), root(), envelope_of(&one["envelope"])).unwrap();
            let theirs = envelope_of(&one["completed"]);
            assert_eq!(
                mine.ml_dsa.unwrap().public_key,
                theirs.ml_dsa.as_ref().unwrap().public_key,
                "{made_by}"
            );
            assert_eq!(mine.kem.unwrap().public_key, theirs.kem.as_ref().unwrap().public_key, "{made_by}");
            identity_open(user(), root(), theirs).unwrap();
        }
    }
}

#[test]
fn a_set_of_links_is_worth_here_what_the_shared_cases_say() {
    let cases: Value =
        serde_json::from_str(include_str!("../fixtures/identity-v3-follow-cases.json")).unwrap();
    for (made_by, fixture) in fixtures() {
        for case in cases.as_array().unwrap() {
            assert_eq!(follow_case(&fixture, case), case["expect"], "{made_by}: {}", case["name"]);
        }
    }
}
