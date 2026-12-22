//! Share suite 5 and report suite 3 as this core seals them, for the web to open
//! (`packages/crypto/src/drive/seals-v3-fixtures.test.ts`): Jamie's shares with
//! Maya for each pair of identity versions, and one report to Maya. The mirror
//! of `packages/crypto/scripts/seals-v3-fixtures.ts`; writes
//! `packages/crypto/src/__fixtures__/core-seals-v3.json`. Regenerate both with
//! `bun run fixtures:seals-v3` at the root. Every key is new each time.

#[path = "../tests/common/identity_v3.rs"]
mod identity_v3;
#[path = "../tests/common/seals_v3.rs"]
mod seals_v3;

use hushos_core::*;
use identity_v3::envelope_json;
use seals_v3::{context_json, SealPerson, PAIRS};
use serde_json::{json, Value};
use std::path::PathBuf;

fn person(user_id: &str) -> SealPerson {
    let account_key = random_bytes(32).unwrap();
    let v2 = identity_create(user_id.into(), account_key.clone(), 1).unwrap();
    let v3 = identity_upgrade_v3(user_id.into(), account_key.clone(), v2.clone()).unwrap().identity;
    SealPerson { user_id: user_id.into(), account_key, v2, v3 }
}

fn person_json(person: &SealPerson) -> Value {
    json!({
        "userId": person.user_id,
        "accountKey": base64url_encode(person.account_key.clone()),
        "v2": envelope_json(&person.v2),
        "v3": envelope_json(&person.v3),
    })
}

fn main() {
    let jamie = person("C0A80101-7F3E-4D2C-9B1A-0123456789AB");
    let maya = person("C0A80101-7F3E-4D2C-9B1A-BA9876543210");
    let (workspace, node) = ("5D1E0000-0000-4000-8000-00000000000A", "5D1E0000-0000-4000-8000-00000000000B");
    let node_key = random_bytes(32).unwrap();
    let shares: Vec<Value> = PAIRS
        .iter()
        .map(|&(from, to)| {
            let (granter, grantee) = (jamie.open(from), maya.open(to));
            let ctx = ShareContextV5 {
                workspace_id: workspace.into(),
                node_id: node.into(),
                key_epoch: 3,
                grantee_user_id: maya.user_id.clone(),
                grantee_key_version: grantee.key_version,
                granter_user_id: jamie.user_id.clone(),
            };
            let granter_key_version = granter.key_version;
            let key = |value: String| base64url_decode(value).unwrap();
            let envelope = share_seal_v5(
                ctx.clone(),
                node_key.clone(),
                granter,
                key(grantee.encryption_public_key.clone()),
                key(grantee.kem_public_key.clone().unwrap()),
            )
            .unwrap();
            json!({ "from": from, "to": to, "context": context_json(&ctx, granter_key_version), "envelope": base64url_encode(envelope) })
        })
        .collect();
    let report = "5D1E0000-0000-4000-8000-00000000000C";
    let ctx = ReportContextV3 {
        workspace_id: workspace.into(),
        node_id: node.into(),
        key_epoch: 3,
        report_id: report.into(),
        operator_user_id: maya.user_id.clone(),
    };
    let operator = public_identity_v3(maya.v3.clone()).unwrap();
    let operator_key_version = operator.key_version;
    let sealed = report_seal_key_v3(ctx, node_key.clone(), operator).unwrap();
    let fixture = json!({
        "nodeKey": base64url_encode(node_key),
        "people": { "jamie": person_json(&jamie), "maya": person_json(&maya) },
        "shares": shares,
        "report": {
            "context": {
                "workspaceId": workspace, "nodeId": node, "keyEpoch": 3, "reportId": report,
                "operatorUserId": maya.user_id, "operatorKeyVersion": operator_key_version,
            },
            "envelope": base64url_encode(sealed),
        },
    });
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/crypto/src/__fixtures__/core-seals-v3.json");
    std::fs::write(&path, format!("{}\n", serde_json::to_string_pretty(&fixture).unwrap())).unwrap();
    println!("Wrote packages/crypto/src/__fixtures__/core-seals-v3.json");
}
