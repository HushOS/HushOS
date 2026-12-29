//! Take-overs the web built (`fixtures/web-takeovers.json`, written by
//! `packages/crypto/scripts/takeover-fixtures.ts`) and this core's own, read
//! as any other member's device takes them (`tests/common/takeovers.rs`).

mod common;

use common::takeovers::{check, fixture};

#[test]
fn a_take_over_the_web_built_is_taken_here_and_its_key_reaches_everybody_who_manages() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/web-takeovers.json");
    check(&serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap());
}

#[test]
fn so_is_one_this_core_builds() {
    check(&fixture());
}
