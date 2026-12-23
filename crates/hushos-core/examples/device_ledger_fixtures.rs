//! What this core keeps of the family of `fixtures/device-ledger-cases.json`,
//! for the web to open (`packages/crypto/src/groups/device-ledger-cases.test.ts`):
//! its member list record and folder keys, once with one member on identity
//! version 3 and once with all of them. Writes
//! `packages/crypto/src/__fixtures__/core-device-ledger.json`. Regenerate both
//! with `bun run fixtures:device-ledger` at the root.

#[path = "../tests/common/mod.rs"]
mod common;
#[path = "../tests/common/device_ledger.rs"]
mod device_ledger;

use device_ledger::*;
use serde_json::{json, Value};
use std::path::PathBuf;

fn main() {
    let shared = cases();
    let kept: Vec<Value> = [3, 4]
        .into_iter()
        .map(|list| {
            let guard = format!("list {list}");
            let pin = &shared["guards"][&guard];
            let (session, record) = accepted(&shared, list);
            let areas: Vec<Value> = keep_all(&session, &shared, &guard_of(pin))
                .unwrap()
                .into_iter()
                .map(|at| {
                    json!({ "workspaceId": at.workspace_id, "keyVersion": at.key_version, "envelope": at.envelope })
                })
                .collect();
            json!({ "guard": guard, "pin": pin, "record": record, "areas": areas })
        })
        .collect();
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/crypto/src/__fixtures__/core-device-ledger.json");
    std::fs::write(&path, format!("{}\n", serde_json::to_string_pretty(&json!({ "kept": kept })).unwrap()))
        .unwrap();
    println!("Wrote packages/crypto/src/__fixtures__/core-device-ledger.json");
}
