//! Fuzz targets for hushos-core, and the verdicts the TypeScript twin is held
//! to. `fuzz_targets/` are the cargo-fuzz binaries (nightly, sanitizers);
//! `examples/verdicts.rs` serves the same verdicts over stdin for the
//! differential test in `packages/crypto/fuzz`. See CONTRIBUTING.md (Fuzzing).

pub mod fixtures;
pub mod shape;
pub mod structured;
pub mod targets;

/// Re-keyed records as the shared fixtures write them, read and judged as the fixture tests do.
#[allow(dead_code, clippy::all)]
#[path = "../../tests/common/rekeyed.rs"]
pub mod rekeyed;

/// People, group keys and the shared cases' JSON shapes, as the fixture tests use them.
#[allow(dead_code, unused_imports, clippy::all)]
#[path = "../../tests/common/groups.rs"]
pub mod groups;

/// The family write rules as steps, run as the fixture tests run them.
#[allow(dead_code, clippy::all)]
#[path = "../../tests/common/area_ledger.rs"]
pub mod area_ledger;

/// Device records and the settings pin, run as the fixture tests run them.
#[allow(dead_code, clippy::all)]
#[path = "../../tests/common/device_records.rs"]
pub mod device_records;

/// The shared kept-key cases, judged as the case test does.
#[allow(dead_code, clippy::all)]
#[path = "../../tests/common/kept.rs"]
pub mod kept;

/// The shared cases of a key change's look, judged as the case test does.
#[allow(dead_code, clippy::all)]
#[path = "../../tests/common/look.rs"]
pub mod look;

/// The shared cases of what a key change's batch replaced, judged as the case test does.
#[allow(dead_code, clippy::all)]
#[path = "../../tests/common/replaced.rs"]
pub mod replaced;

/// Join previews, typed-words checks and consent, run as the fixture tests run them.
#[allow(dead_code, clippy::all)]
#[path = "../../tests/common/join.rs"]
pub mod join;

/// Removals, key replacements, folder deletions and previous roots (Core 5b), run as the fixture tests run them.
#[allow(dead_code, clippy::all)]
#[path = "../../tests/common/removal_calls.rs"]
pub mod removal_calls;

/// Roster calls, the admin's join code and outbox entries, run as the fixture tests run them.
#[allow(dead_code, clippy::all)]
#[path = "../../tests/common/roster_calls.rs"]
pub mod roster_calls;

/// The settings document and family folders opened from route 25, run as the fixture tests run them.
#[allow(dead_code, clippy::all)]
#[path = "../../tests/common/settings_areas.rs"]
pub mod settings_areas;

/// Runs `target` on `data` with every invariant asserted: what a fuzz target calls.
pub fn check(target: &str, data: &[u8]) {
    targets::verdict(target, data).expect("a known target");
}
