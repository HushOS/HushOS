//! Share suite 5 as the web sealed it (`fixtures/web-seals-v3.json`) and as
//! this core did, opened here for each pair of identity versions. The web opens
//! both as well (`packages/crypto/src/drive/seals-v3-fixtures.test.ts`). The
//! web's report is opened in `src/drive/reports_v3.rs`.

#[path = "common/identity_v3.rs"]
mod identity_v3;
#[path = "common/seals_v3.rs"]
mod seals_v3;

use hushos_core::*;
use identity_v3::{envelope_of, text};
use seals_v3::{SealPerson, PAIRS};
use serde_json::Value;

#[test]
fn both_languages_shares_open_here_for_each_pair_of_versions() {
    for (made_by, fixture) in [
        ("web", include_str!("../fixtures/web-seals-v3.json")),
        ("core", include_str!("../../../packages/crypto/src/__fixtures__/core-seals-v3.json")),
    ] {
        let fixture: Value = serde_json::from_str(fixture).unwrap();
        let bytes = |value: &Value, key: &str| base64url_decode(text(value, key)).unwrap();
        let person = |name: &str| {
            let person = &fixture["people"][name];
            SealPerson {
                user_id: text(person, "userId"),
                account_key: bytes(person, "accountKey"),
                v2: envelope_of(&person["v2"]),
                v3: envelope_of(&person["v3"]),
            }
        };
        let (jamie, maya) = (person("jamie"), person("maya"));
        let shares = fixture["shares"].as_array().unwrap();
        assert_eq!(shares.len(), PAIRS.len());
        for ((from, to), share) in PAIRS.into_iter().zip(shares) {
            assert_eq!((share["from"].as_u64(), share["to"].as_u64()), (Some(from.into()), Some(to.into())));
            let (granter, ctx) = (jamie.open(from), &share["context"]);
            let number = |key: &str| ctx[key].as_u64().unwrap();
            let pinned = HybridPublicKey {
                signing_public_key: base64url_decode(granter.signing_public_key).unwrap(),
                ml_dsa_public_key: base64url_decode(granter.ml_dsa_public_key.unwrap()).unwrap(),
            };
            let granter_key_version = number("granterKeyVersion");
            let ctx = ShareContextV5 {
                workspace_id: text(ctx, "workspaceId"),
                node_id: text(ctx, "nodeId"),
                key_epoch: number("keyEpoch"),
                grantee_user_id: text(ctx, "granteeUserId"),
                grantee_key_version: number("granteeKeyVersion"),
                granter_user_id: text(ctx, "granterUserId"),
            };
            let opened =
                share_open_v5(bytes(share, "envelope"), pinned, granter_key_version, maya.open(to), ctx);
            assert_eq!(opened.unwrap(), bytes(&fixture, "nodeKey"), "{made_by}, {from} to {to}");
        }
    }
}
