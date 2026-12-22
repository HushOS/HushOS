//! A family half on identity version 3 as the web signed and sealed it
//! (`fixtures/web-family-v3.json`) and as this core did: the member lists hold
//! here and every seal opens. The web checks both as well
//! (`packages/crypto/src/groups/family-v3-fixtures.test.ts`).

mod common;
#[path = "common/family_v3.rs"]
mod family_v3;

use common::groups::*;
use family_v3::*;
use hushos_core::*;
use serde_json::Value;

#[test]
fn both_languages_lists_hold_here_and_every_seal_opens() {
    let web = web_fixture();
    let core: Value =
        serde_json::from_str(include_str!("../../../packages/crypto/src/__fixtures__/core-family-v3.json"))
            .unwrap();
    for (made_by, fixture) in [("web", &web), ("core", &core)] {
        let signed =
            |name: &str| -> Vec<_> { fixture[name].as_array().unwrap().iter().map(signed_of).collect() };
        let (rosters, successions) = (signed("rosters"), signed("successions"));
        let seals = fixture["seals"].as_array().unwrap();
        assert_eq!((rosters.len(), successions.len(), seals.len()), (4, 1, 6));
        for seal in seals {
            let (kind, list) = (s(seal, "kind"), n(seal, "list") as usize);
            let (from, to) = (person_named(&web, &s(seal, "from")), person_named(&web, &s(seal, "to")));
            let chain = accepted(&rosters, &successions, list, &web);
            let envelope = b(seal, "envelope");
            let (reader, version) = (to.user_id.clone(), to.served.key_version);
            let opened = if kind == "key" {
                let ctx = key_context(&chain, &from, &to);
                group_key_open(envelope, ctx, chain, from.ml_dsa(), None, reader, version, to.keys.clone())
                    .unwrap()
                    .to_vec()
            } else {
                let ctx = grant_context(&chain, &from, &to);
                let (ml_dsa, keys) = (from.ml_dsa(), to.keys.clone());
                area_grant_open(envelope, ctx, chain, AREA_SEED.into(), ml_dsa, None, reader, version, keys)
                    .unwrap()
            };
            assert_eq!(opened, payload(&kind, list), "{made_by}: {kind} on list {list}");
        }
    }
}
