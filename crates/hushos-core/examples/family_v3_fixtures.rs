//! The family half on identity version 3 of `fixtures/web-family-v3.json`,
//! signed and sealed by this core for the web to accept and open
//! (`packages/crypto/src/groups/family-v3-fixtures.test.ts`): the same people
//! and lists, each statement built again here, never copied. Writes
//! `packages/crypto/src/__fixtures__/core-family-v3.json`. Regenerate both with
//! `bun run fixtures:family-v3` at the root.

#[path = "../tests/common/mod.rs"]
mod common;
#[path = "../tests/common/family_v3.rs"]
mod family_v3;

use common::groups::*;
use family_v3::*;
use hushos_core::*;
use serde_json::{json, Value};
use std::path::PathBuf;

fn main() {
    let web = web_fixture();
    let statements = |name: &str| -> Vec<Vec<u8>> {
        web[name].as_array().unwrap().iter().map(|at| b(at, "statement")).collect()
    };
    let signers = ["maya", "maya", "maya3", "sam"].map(|name| person_named(&web, name).keys);
    let rosters: Vec<SignedGroupStatement> = statements("rosters")
        .into_iter()
        .zip(signers)
        .map(|(statement, signer)| {
            let roster = roster_parse(statement).unwrap();
            if roster.group_key_version == 1 {
                roster_sign(roster, group_seed(1), signer).unwrap()
            } else {
                roster_sign_87(roster, group_seed(2), signer).unwrap()
            }
        })
        .collect();
    let successions: Vec<SignedGroupStatement> = statements("successions")
        .into_iter()
        .map(|statement| {
            let succession = group_succession_parse(statement).unwrap();
            group_succession_sign(succession, group_seed(1), person_named(&web, "maya3").keys).unwrap()
        })
        .collect();
    let seals: Vec<Value> = web["seals"]
        .as_array()
        .unwrap()
        .iter()
        .map(|seal| {
            let (kind, list) = (s(seal, "kind"), n(seal, "list") as usize);
            let (from, to) = (person_named(&web, &s(seal, "from")), person_named(&web, &s(seal, "to")));
            let chain = accepted(&rosters, &successions, list, &web);
            let payload = payload(&kind, list);
            let envelope = if kind == "key" {
                let ctx = key_context(&chain, &from, &to);
                group_key_seal(payload, ctx, chain, to.kem(), from.keys.clone())
            } else {
                let ctx = grant_context(&chain, &from, &to);
                area_grant_seal(payload, ctx, chain, AREA_SEED.into(), to.kem(), from.keys.clone())
            };
            json!({
                "kind": kind,
                "list": list,
                "from": s(seal, "from"),
                "to": s(seal, "to"),
                "envelope": e(&envelope.unwrap()),
            })
        })
        .collect();
    let signed = |all: &[SignedGroupStatement]| all.iter().map(signed_json).collect::<Vec<_>>();
    let fixture = json!({ "rosters": signed(&rosters), "successions": signed(&successions), "seals": seals });
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/crypto/src/__fixtures__/core-family-v3.json");
    std::fs::write(&path, format!("{}\n", serde_json::to_string_pretty(&fixture).unwrap())).unwrap();
    println!("Wrote packages/crypto/src/__fixtures__/core-family-v3.json");
}
