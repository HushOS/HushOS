//! Take-overs as this core builds them, for the web to read
//! (`packages/crypto/src/groups/takeover-fixtures.test.ts`). Writes
//! `packages/crypto/src/__fixtures__/core-takeovers.json`. Regenerate with
//! `bun run fixtures:takeover` at the root.

#[path = "../tests/common/device_records.rs"]
mod device_records;
#[path = "../tests/common/groups.rs"]
mod groups;
#[path = "../tests/common/takeovers.rs"]
mod takeovers;

use std::path::PathBuf;

fn main() {
    let mut document = takeovers::fixture();
    document["generatedBy"] = "crates/hushos-core/examples/takeover_fixtures.rs".into();
    let out = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/crypto/src/__fixtures__/core-takeovers.json");
    std::fs::write(&out, serde_json::to_string_pretty(&document).unwrap() + "\n").expect("written");
    println!("wrote packages/crypto/src/__fixtures__/core-takeovers.json");
}
