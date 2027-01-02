# hushos-core

The client side of the HushOS protocol in Rust. Every app that is not the web uses it.

- It covers OPAQUE, the account key and its device memory, workspace grants, Drive node, metadata and version envelopes, content chunks and thumbnails, identities, shares, links, reports and families.
- `packages/crypto` is the TypeScript twin the web runs. The two must seal and open each other's records byte for byte.
- The repository's root `AGENTS.md` applies here too.

## Rules

- `#![forbid(unsafe_code)]`.
- Swift and Kotlin come from UniFFI (`#[uniffi::export]`, `derive(uniffi::Record)`) behind the `uniffi` feature.
    - The feature is on by default and off for a WebAssembly build.
    - A UniFFI upgrade must look at `crates/uniffi-core-patched` (`PATCH.md` there says how): UniFFI's own crate, changed so that a `Vec<u8>` crosses in one copy. Every `uniffi` is pinned to the release it is made from, and with the `uniffi` feature neither this crate nor `crates/hushos-client` compiles without it.
    - The apps load this crate inside `crates/hushos-native`, with `hushos-client`. Each crate keeps its own `uniffi.toml`.
- No I/O. The crate seals and opens; the apps fetch and store.
    - Keep it that way, so the same crate serves the iOS app, the File Provider extension, the Android app and the DocumentsProvider without a runtime.
- The HushOS OPAQUE profile (server identifier, argon2id parameters) is built in. Do not add parameters for another profile.
- Every context string is the compact JSON array the web builds with `JSON.stringify`.
    - When the web changes a context, this crate changes with it.
    - The fixtures catch the drift.
- Doc comments carry a runnable example for anything an app calls.
- Unit tests sit in the same file.
- A test must fail on a real defect (a flipped byte, a wrong context, a wrong length). Never assert what the code trivially does.
- No exported parameter may be named after a C keyword (`signed`, `char`, `default`…).
    - The Swift bindings go through a C header, and `ios:build` fails on it.
- Do not move the ML-DSA library (`ml-dsa`) or its TypeScript twin without the ACVP vectors (see [Identity](#identity-identityrs-pqrs)).

## Commands

Run these from the repository root.

| Command                                                                        | What it does                                                                                                                                 |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run core:check`                                                           | fmt, clippy with warnings denied, tests. Also lints the `fuzzing` feature and formats and lints `fuzz/`. Run before declaring a change done. |
| `bun run fixtures`                                                             | Regenerates `fixtures/web.json` and `packages/crypto/src/__fixtures__/core.json`.                                                            |
| `bun run fixtures:groups`                                                      | Rebuilds the group fixtures and the area-ledger fixtures.                                                                                    |
| `cargo test -p hushos-core`                                                    | The crate's tests, fixtures from the web included.                                                                                           |
| `bun run --cwd packages/crypto test src/core-fixtures.test.ts`                 | The web opening what the core sealed.                                                                                                        |
| `bun run core:apple`                                                           | Builds device, simulator and Mac slices, generates Swift, and assembles `apps/ios/Packages/HushOSCore`.                                      |
| `bun run core:android`                                                         | Builds arm64-v8a and x86_64 with cargo-ndk and generates Kotlin into `apps/android/core`.                                                    |
| `bun run fuzz:diff`                                                            | Holds the Rust and TypeScript fuzz verdicts to each other through `fuzz/examples/verdicts.rs`.                                               |
| `cargo test --manifest-path crates/hushos-core/fuzz/Cargo.toml --lib --locked` | The fuzz crate's lib tests. CI's Rust core job runs this on stable, from the root.                                                           |

- The xcframework and the generated Swift source are not committed.
- On this Mac, cargo's index fetch stalls unless `CARGO_HTTP_MULTIPLEXING=false CARGO_HTTP_SSL_VERSION=tlsv1.2` are set. The scripts set them.
- Fuzzing is run and triaged as CONTRIBUTING.md (Fuzzing) says.

## Fixtures

Every module with a TypeScript twin is held to it by fixtures in both directions.

- The web seals a `fixtures/web*.json`, and a Rust test opens it.
- An `examples/*.rs` seals a `packages/crypto/src/__fixtures__/core*.json`, and a TypeScript test opens it.
- Hand-written scenario files in `fixtures/` carry stated outcomes. Both twins run them through a shared testkit.
- Each twin must reproduce the other's full verdict, not only pass or fail.

| Area                | Web to core                                                                                                                                                                                                                                          | Core to web                                                                                                                                                                         | Shared                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Base                | `fixtures/web.json`, sealed by `packages/crypto/scripts/core-fixtures.ts`, opened by `tests/web_fixtures.rs`                                                                                                                                         | `packages/crypto/src/__fixtures__/core.json`, sealed by `examples/fixtures.rs`, opened by `packages/crypto/src/core-fixtures.test.ts`                                               | `tests/common/rekeyed.rs`, `packages/crypto/src/groups/rekeyed-testkit.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Groups              | `fixtures/web-groups.json`, from `packages/crypto/scripts/group-fixtures.ts`, read by `tests/web_group_fixtures.rs`                                                                                                                                  | `packages/crypto/src/__fixtures__/core-groups.json`, from `examples/group_fixtures.rs`, read by `packages/crypto/src/groups/group-fixtures.test.ts`                                 | `tests/common/groups.rs`, `group-testkit.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Area ledger         | `fixtures/web-area-ledger.json`, from `packages/crypto/scripts/area-ledger-fixtures.ts`, read by `tests/area_ledger_fixtures.rs`                                                                                                                     | `packages/crypto/src/__fixtures__/core-area-ledger.json`, from `examples/area_ledger_fixtures.rs`, read by `packages/crypto/src/groups/area-ledger-fixtures.test.ts`                | `fixtures/area-ledger-scenarios.json`, `fixtures/merge-pin-cases.json`, `tests/common/area_ledger.rs`, `packages/crypto/src/groups/area-ledger-testkit.ts`, `tests/common/rotations.rs`, `packages/crypto/src/groups/rotation-testkit.ts`, `tests/common/device_records.rs`, `packages/crypto/src/account/device-record-testkit.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Joining             | `fixtures/web-join.json`, from `packages/crypto/scripts/join-fixtures.ts`, read by `tests/join_fixtures.rs`                                                                                                                                          | `packages/crypto/src/__fixtures__/core-join.json`, from `examples/join_fixtures.rs`, read by `join-fixtures.test.ts` and (for consent) `packages/db/src/auth.consent.test.ts`       | `fixtures/join-check-cases.json`, `fixtures/join-session-scenarios.json`, `tests/common/join.rs`, `join-testkit.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Roster calls        | `fixtures/web-roster-calls.json`, from `packages/crypto/scripts/roster-call-fixtures.ts`, read by `tests/roster_call_fixtures.rs`                                                                                                                    | `packages/crypto/src/__fixtures__/core-roster-calls.json`, from `examples/roster_call_fixtures.rs`, read by `roster-call-fixtures.test.ts` and `packages/groups/src/server.test.ts` | `fixtures/outbox-steps.json`, `fixtures/roster-call-sessions.json`, `fixtures/settings-area-cases.json`, `tests/common/roster_calls.rs`, `roster-calls-testkit.ts`, `tests/common/removal_calls.rs`, `removal-calls-testkit.ts`, `tests/common/settings_areas.rs`, `packages/crypto/src/trust/settings-areas-testkit.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Family shares       | `fixtures/web-family-sharing.json`, from `packages/crypto/scripts/family-sharing-fixtures.ts`, read by `tests/family_sharing_fixtures.rs`                                                                                                            | `packages/crypto/src/__fixtures__/core-family-sharing.json`, from `examples/family_sharing_fixtures.rs`, read by `packages/crypto/src/groups/family-sharing-fixtures.test.ts`       | `fixtures/group-policies.json` (the policy registry, checked by both twins); `fixtures/family-share-repair.json` (a list written out of turn and its repair: written by `packages/crypto/scripts/family-share-repair-fixtures.ts`, run by `tests/family_share_repair.rs` and `family-share-repair.test.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Pins                | `fixtures/pin-cases.json` (hand-stated outcomes, written by `packages/crypto/scripts/pin-cases.ts`)                                                                                                                                                  | Read by `tests/pin_cases.rs` and `packages/drive/src/pin-cases.test.ts`                                                                                                             | Chain cases are unit tests in each twin: `trust/first_seen/tests.rs`, `packages/crypto/src/trust/first-seen.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Save path           | `fixtures/save-estimate-cases.json` (the room a save run's results take, written from `packages/drive/src/save-runs.ts`)                                                                                                                             | Read by `tests/save_estimate.rs` and `packages/drive/src/save-runs.test.ts`                                                                                                         | The weakest-source rule is a unit test in each twin: `signatures.rs`, `packages/drive/src/save-runs.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| What was made       | `fixtures/made-cases.json` (what a save run's clean-up says it made; digests from Python's `hmac`)                                                                                                                                                   | Read by `tests/made_cases.rs` and `packages/crypto/src/drive/made.test.ts`                                                                                                          |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Photo value         | `fixtures/photo-cases.json` (the sealed `photo` value by a third implementation, `fixtures/make_photo_cases.py`)                                                                                                                                     | Read by `drive/photo.rs`'s tests and `packages/crypto/src/drive/photo.test.ts`                                                                                                      |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Photo index         | `fixtures/photo-index-cases.json` (by a third implementation, `fixtures/make_photo_index_cases.py`; hand-stated outcomes, format and rules in `fixtures/photo-index-cases.md`)                                                                       | Read by `drive/photo_index/tests.rs`, `packages/crypto/src/drive/photo-index.test.ts` and `apps/web/src/lib/photos/timeline.test.ts`                                                |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Names of copies     | `fixtures/free-name-cases.json` (hand-stated outcomes)                                                                                                                                                                                               | Read by `drive/free_name.rs`'s tests and `apps/web/src/lib/drive/free-name.test.ts`                                                                                                 |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Backup record       | `fixtures/backup-record-cases.json` (the sealed `backup` record; hand-stated outcomes, format and rules in `fixtures/backup-record-cases.md`)                                                                                                        | Written by `packages/crypto/scripts/backup-record-cases.ts`, read by `packages/crypto/src/drive/backup-record.test.ts` and `tests/backup_record_cases.rs`                           |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Kept keys           | `fixtures/kept-cases.json` (what a device makes of the keys and names a move or rename replaced; hand-stated outcomes, format and rules in `fixtures/kept-cases.md`)                                                                                 | Written by `packages/crypto/scripts/kept-cases.ts`, read by `packages/crypto/src/drive/kept.test.ts` and `tests/kept_cases.rs`                                                      |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Replaced keys       | `fixtures/replaced-cases.json` (what a manager's device makes of what a key change's batch replaced; hand-stated outcomes, format and rules in `fixtures/replaced-cases.md`)                                                                         | Written by `packages/crypto/scripts/replaced-cases.ts`, read by `packages/crypto/src/drive/replaced.test.ts` and `tests/replaced_cases.rs`                                          |
| Past keys           | `fixtures/past-cases.json` (what becomes of a file's past keys in its key change, in a manager's comparison and for a reader of an earlier version; hand-stated outcomes, format and rules in `fixtures/past-cases.md`)                              | Written by `packages/crypto/scripts/past-cases.ts`, read by `packages/crypto/src/drive/past-cases.test.ts` and `tests/past_cases.rs`                                                |
| Past grants         | `fixtures/earlier-grant-cases.json` (a person's own grants of a family folder's earlier keys, opened without asking who gave them; hand-stated outcomes)                                                                                             | Written by `packages/crypto/scripts/earlier-grant-cases.ts`, read by `packages/crypto/src/groups/earlier-grants.test.ts` and `tests/earlier_grants.rs`                              |
| Identity version 3  | `fixtures/web-identity-v3.json`, from `packages/crypto/scripts/identity-v3-fixtures.ts`, read by `tests/identity_v3_fixtures.rs`                                                                                                                     | `packages/crypto/src/__fixtures__/core-identity-v3.json`, from `examples/identity_v3_fixtures.rs`, read by `packages/crypto/src/account/identity-v3.test.ts`                        | `fixtures/identity-v3-seeds.json` (made seeds, from Python), `fixtures/identity-v3-follow-cases.json` (what a set of links is worth), `tests/common/identity_v3.rs`, `packages/crypto/src/account/identity-v3-testkit.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Seals, version 3    | `fixtures/web-seals-v3.json`, from `packages/crypto/scripts/seals-v3-fixtures.ts`, read by `tests/seals_v3_fixtures.rs` and `drive/reports_v3.rs`                                                                                                    | `packages/crypto/src/__fixtures__/core-seals-v3.json`, from `examples/seals_v3_fixtures.rs`, read by `packages/crypto/src/drive/seals-v3-fixtures.test.ts`                          | `tests/common/seals_v3.rs`, `packages/crypto/src/drive/seals-v3-testkit.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Links taking files  | `fixtures/web-add-files.json`, from `packages/crypto/scripts/add-files-fixtures.ts`, read by `tests/add_files_fixtures.rs`                                                                                                                           | `packages/crypto/src/__fixtures__/core-add-files.json`, from `examples/add_files_fixtures.rs`, read by `packages/crypto/src/drive/add-files-fixtures.test.ts`                       | `fixtures/add-files-cases.json` (typed titles and names, and what a changed page may have sealed; hand-stated outcomes), read by `drive/add_files.rs` and `packages/crypto/src/drive/add-files.test.ts`; `fixtures/add-links-document-cases.json` (what a family's folder keeps of its links; hand-stated outcomes), and `fixtures/add-links-tidy-cases.json` (what is left of it once links are over and others are put back), read by `drive/add_links_document.rs` and `packages/crypto/src/drive/add-links-document.test.ts`; `fixtures/sent-box-cases.json`, from `fixtures/make_sent_box_cases.py` (a sent file's box byte by byte, and what becomes of one that can't be used), read by the same two; `fixtures/add-files-before.json` (makers' records from before the pin; no script makes them any more) |
| Links that edit     | `fixtures/web-link-writer.json`, from `packages/crypto/scripts/link-writer-fixtures.ts`, read by `tests/link_writer_fixtures.rs`                                                                                                                     | `packages/crypto/src/__fixtures__/core-link-writer.json`, from `examples/link_writer_fixtures.rs`, read by `packages/crypto/src/drive/link-writer-fixtures.test.ts`                 | `fixtures/link-writer-cases.json` (which of a link's signatures count; hand-stated outcomes), read by `drive/link_writer.rs` and `packages/crypto/src/drive/link-writer.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Family, version 3   | `fixtures/web-family-v3.json`, from `packages/crypto/scripts/family-v3-fixtures.ts`, read by `tests/family_v3_fixtures.rs`                                                                                                                           | `packages/crypto/src/__fixtures__/core-family-v3.json`, from `examples/family_v3_fixtures.rs`, read by `family-v3-fixtures.test.ts`                                                 |
| Family cases, v3    | `fixtures/family-v3-cases.json` (links, invitations, admissions and refused statements around an upgrade; hand-stated outcomes)                                                                                                                      | Written by `packages/crypto/scripts/family-v3-cases.ts`, read by `groups/family_v3_cases_tests.rs` and `packages/crypto/src/groups/family-v3-cases.test.ts`                         |
| Stand-in cases      | `fixtures/stand-in-cases.json` (what a family's list may say of its stand-in, what the next list does with the name, the chains a device kept, and which take-overs hold; hand-stated outcomes)                                                      | Written by `packages/crypto/scripts/stand-in-cases.ts`, read by `groups/stand_in_cases_tests.rs` and `packages/crypto/src/groups/stand-in-cases.test.ts`                            |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Take-overs          | `fixtures/web-takeovers.json`, from `packages/crypto/scripts/takeover-fixtures.ts`, read by `tests/takeover_fixtures.rs`                                                                                                                             | `packages/crypto/src/__fixtures__/core-takeovers.json`, from `examples/takeover_fixtures.rs`, read by `groups/takeover-fixtures.test.ts`                                            |
| Files, suite 4      | `fixtures/web-files-v4.json`, from `packages/crypto/scripts/files-v4-fixtures.ts`, read by `tests/files_v4_fixtures.rs`                                                                                                                              | `packages/crypto/src/__fixtures__/core-files-v4.json`, from `examples/files_v4_fixtures.rs`, read by `files-v4-fixtures.test.ts`                                                    |
| Uploads, suite 4    |                                                                                                                                                                                                                                                      | `packages/crypto/src/__fixtures__/core-upload-v4.json`, from `examples/upload_v4_fixtures.rs`; `files-v4-fixtures.test.ts` seals the same file again                                |
| Version 2 rows      | `fixtures/version-two-cases.json` (a contact's pairs of keys by a pin and the served links, and who wrote a row signed in version 2; hand-stated outcomes, by `packages/crypto/scripts/version-two-cases.ts`)                                        | Read by `tests/version_two_cases.rs` and `packages/crypto/src/drive/version-two-cases.test.ts`                                                                                      |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Version 2, families | `fixtures/version-two-family-cases.json` (who wrote a record signed in version 2 in a family folder, moved or locked again since, by members and by people who left; hand-stated outcomes, by `packages/crypto/scripts/version-two-family-cases.ts`) | Read by `src/groups/version_two_family_cases_tests.rs` and `packages/crypto/src/groups/version-two-family-cases.test.ts`                                                            |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Files cases, v4     | `fixtures/files-v4-cases.json` (records, writers, a chunk, and records of one version kept under the other as a reader judges them; hand-stated outcomes)                                                                                            | Written by `packages/crypto/scripts/files-v4-cases.ts`, read by `tests/files_v4_cases.rs` and `packages/crypto/src/drive/files-v4-cases.test.ts`                                    |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Stored pieces       | `fixtures/stored-pieces-cases.json` (by a third implementation, `fixtures/make_stored_pieces_cases.py`)                                                                                                                                              | Read by `drive/stored_pieces.rs` and `packages/crypto/src/drive/stored-pieces.test.ts`                                                                                              |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Kept signatures     | `fixtures/record-signature-cases.json` (what a row keeps of a record signed in version 2; hand-stated bytes and refusals)                                                                                                                            | Read by `tests/record_signature_cases.rs` and `packages/crypto/src/drive/record-signature.test.ts`                                                                                  |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Past keys' lists    | `fixtures/history-cases.json` (a version's bytes on the list of a past key, and the lists themselves, in versions 1 and 2; fixed vectors, and hand-stated refusals)                                                                                  | Written by `packages/crypto/scripts/history-cases.ts`, read by `tests/history_cases.rs`, `packages/crypto/src/drive/history.test.ts` and `packages/db/src/signatures.test.ts`       |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ML-DSA              | `fixtures/ml-dsa-65-acvp.json` and `ml-dsa-87-acvp.json`, a subset of NIST's ACVP-Server vectors (commit and file hashes inside)                                                                                                                     | Passed by `pq.rs`'s tests and `packages/crypto/src/primitives/ml-dsa-acvp.test.ts`                                                                                                  |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ML-KEM              | `fixtures/ml-kem-acvp.json`, a subset of NIST's ACVP-Server vectors for 768 and 1024 (commit and file hashes inside)                                                                                                                                 | Passed by `primitives/kem_acvp.rs` and `packages/crypto/src/primitives/ml-kem-acvp.test.ts`                                                                                         |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Old apps            | `fixtures/v0.10.0/planted-join.json`, made by the core at the tag `v0.10.0` with `fixtures/v0.10.0/planted_join.rs` (how to run it is in its header)                                                                                                 | Read by `tests/planted_join.rs` and `packages/crypto/src/groups/planted-join.test.ts`                                                                                               |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Device ledger       | `fixtures/device-ledger-cases.json` (what a device kept of a family with members on identity versions 2 and 3; hand-stated outcomes), from `packages/crypto/scripts/device-ledger-cases.ts`, read by `tests/device_ledger_cases.rs`                  | `packages/crypto/src/__fixtures__/core-device-ledger.json`, from `examples/device_ledger_fixtures.rs`; `packages/crypto/src/groups/device-ledger-cases.test.ts` reads both          |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

- The base files cover the sealed box, argon2id, BIP-39, settings, shares, rewraps, `ids`, `rekeyed`, `node.attributed`, the area self-grant, the device session proof and the recovery phrase's answer to a second step (`twoStepPhrase`).
- `bun run fixtures:groups` rebuilds the group and area-ledger files.
- The case lists for each area are under that area below.

## Module map

- `src/` groups the modules by feature: `primitives/`, `account/`, `trust/`, `groups/`, `drive/` and `tools/`. Each group is a file (`src/account.rs`) declaring its modules, so a module's path is `crate::<group>::<module>` (`crate::account::account`, `crate::drive::drive`).
- `lib.rs` re-exports the public items at the crate root, so apps and tests name them as `hushos_core::Item`. A new module goes in its group's file, and its `pub use` in `lib.rs`.

| Module                           | Twin in TypeScript                                                                                                             | Holds                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `primitives/bytes.rs`            |                                                                                                                                | `SecretBytes`, encoding helpers                                                                                                                           |
| `primitives/envelope.rs`         |                                                                                                                                | Contexts, seals, the re-keying primitives                                                                                                                 |
| `primitives/ids.rs`              |                                                                                                                                | Scoped ids                                                                                                                                                |
| `drive/drive.rs`                 | `packages/crypto/src/drive/drive.ts`                                                                                           | Node, metadata and version envelopes, content suites, node keys, origin keys                                                                              |
| `drive/kept.rs`                  | `packages/crypto/src/drive/kept.ts`                                                                                            | `judge_kept`: what to do with the keys and names a move or rename replaced, and `KeptKeys`, which wraps and opens with them                               |
| `drive/replaced.rs`              | `packages/crypto/src/drive/replaced.ts`, `packages/drive/src/replaced.ts`                                                      | `judge_replaced`, `settle_replaced`: what to do with what a key change's batch replaced; `replaced_targets`: which items get the key change               |
| `drive/ring.rs`                  | `packages/crypto/src/drive/ring.ts`                                                                                            | `rotate_past_keys`: a file's past keys in its key change, for a drive of one's own; `AreaLedger::rotate_node` has them for a family folder                |
| `drive/past.rs`                  | `packages/crypto/src/drive/replaced-history.ts`, `past-versions.ts`                                                            | What a manager's device puts right of a file's past keys; `version_read`, `version_restore`: an earlier version, read and made the newest                 |
| `drive/past_cases.rs`            | `packages/crypto/src/drive/past-testkit.ts`                                                                                    | The shared cases of both, for the tests and the fuzz targets alone (`fixtures`)                                                                           |
| `groups/replaced_look.rs`        | `packages/crypto/src/groups/replaced-session.ts`                                                                               | `AreaLedger::judge_replaced` and the questions after it: the same with the folder's keys, signatures and stored files; what goes back stays in the ledger |
| `drive/look.rs`                  | `packages/crypto/src/drive/look.ts`                                                                                            | `judge_look`: what is to become of an item a key change couldn't open                                                                                     |
| `drive/walk_looks.rs`            | `packages/drive/src/client.ts` (the walk's looks)                                                                              | `WalkLooks`: what one walk of a key change asks to have looked at, and what follows                                                                       |
| `drive/free_name.rs`             | `apps/web/src/lib/drive/free-name.ts`                                                                                          | What a copy, or a second item of one name, is called                                                                                                      |
| `drive/batch.rs`                 |                                                                                                                                | `open_batch`: many rows opened across cores, as the per-row functions do                                                                                  |
| `drive/photo.rs`                 | `packages/crypto/src/drive/photo.ts` (the format, its key and why)                                                             | The sealed `photo` value: seal, open, refill, and whether it is one's own                                                                                 |
| `drive/photo_index.rs`           | `packages/crypto/src/drive/photo-index.ts`, `apps/web/src/lib/photos/timeline.ts` (`halfOf`)                                   | A space's photos, kept sealed on the phone and in step with the tree; which are shown, and what goes along with one                                       |
| `drive/photo_timeline.rs`        | `timelineOf` in `packages/crypto/src/drive/photo-index.ts`                                                                     | The photos of several indexes in order, their months, and those to draw                                                                                   |
| `drive/backup_record.rs`         | `packages/crypto/src/drive/backup-record.ts`                                                                                   | The sealed `backup` record: who may see what a phone backs up, and changing it; `upload_audience_digest`                                                  |
| `account/identity.rs`            |                                                                                                                                | Identity envelopes, upgrades, successions                                                                                                                 |
| `primitives/pq.rs`               |                                                                                                                                | ML-DSA-65                                                                                                                                                 |
| `primitives/sealing_v3.rs`       | `packages/crypto/src/primitives/sealing-v3.ts`                                                                                 | `seal_v3`/`open_v3`: suite 4's construction for the other three pairs of identity versions                                                                |
| `primitives/signature_batch.rs`  | `packages/crypto/src/primitives/signature-batch.ts`                                                                            | One ML-DSA-87 signature over up to 256 records, and the kinds of writer                                                                                   |
| `primitives/signatures.rs`       | `packages/db/src/signatures.ts` (statement bytes)                                                                              | Hybrid signatures, record statements and integrity verdicts                                                                                               |
| `drive/share_form.rs`            | `packages/crypto/src/drive/share-form.ts`                                                                                      | Which of the two suites a share takes between two people, and opening one with whichever identities and keys fit                                          |
| `drive/shares.rs`                |                                                                                                                                | Share suite 4, `seal_hybrid`/`open_hybrid`                                                                                                                |
| `drive/shares_v3.rs`             | `packages/crypto/src/drive/shares-v3.ts`                                                                                       | Share suite 5, for every pair with at least one of the two on identity version 3                                                                          |
| `drive/links.rs`                 |                                                                                                                                | Link keys                                                                                                                                                 |
| `drive/add_files.rs`             | `packages/crypto/src/drive/add-files.ts`                                                                                       | Links that take files: their keys, box, title, maker's record, pass and drops                                                                             |
| `drive/add_links.rs`             | `apps/web/src/lib/drive/sent-by.ts` (`canRun`)                                                                                 | What the apps call of the same: making, changing and opening such a link, and which names can run                                                         |
| `drive/add_links_document.rs`    | `packages/crypto/src/drive/add-links-document.ts`                                                                              | What a family's folder keeps of its links, so that any member's device opens what they brought                                                            |
| `drive/link_writer.rs`           | `packages/crypto/src/drive/link-writer.ts`                                                                                     | Links that let people edit: their writing keys, who vouches for them, which signatures count, ticket, maker's and family's record, typed name             |
| `drive/short_text.rs`            | `packages/crypto/src/drive/short-text.ts`                                                                                      | A title or a sender's name: what is refused, and its one sealed length                                                                                    |
| `drive/reports.rs`               | `packages/crypto/src/drive/reports.ts`                                                                                         | Report seals, `pair_key`                                                                                                                                  |
| `drive/reports_v3.rs`            | `packages/crypto/src/drive/reports-v3.ts`                                                                                      | Report suite 3, to an operator on version 3                                                                                                               |
| `drive/content_root.rs`          | `packages/crypto/src/drive/content-root.ts`                                                                                    | One hash for each stored chunk, and the root the version's signature covers                                                                               |
| `drive/content_v4.rs`            | `packages/crypto/src/drive/content-v4.ts`                                                                                      | Content suite 4: the version envelope, chunks and thumbnail of a file whose stored bytes are signed                                                       |
| `drive/upload_sealing.rs`        |                                                                                                                                | `upload_suite`, `UploadSealer`: a file sealed in content suite 4 for upload, a hash for each part, and its version signed over them                       |
| `drive/upload_steps.rs`          |                                                                                                                                | `UploadProgress`: what an upload in suite 4 does next, after every answer of the server                                                                   |
| `drive/record_signing.rs`        |                                                                                                                                | `sign_records`: the names and versions of one request, signed in version 2, with the one second signature over them                                       |
| `drive/upload_times.rs`          |                                                                                                                                | `part_times`: how long this device takes to seal a part, to measure on a phone                                                                            |
| `drive/content_reading.rs`       | None yet                                                                                                                       | Reading a file in content suite 4: its list of hashes held to the signed root, before any chunk opens                                                     |
| `drive/hash_reader.rs`           | None yet                                                                                                                       | The list of a file's hashes, made from the file where the server has none                                                                                 |
| `drive/stored_pieces.rs`         | `packages/crypto/src/drive/stored-pieces.ts`                                                                                   | Where a chunk, a thumbnail or a range of the plain file is when a file is stored in several pieces                                                        |
| `drive/signed_records.rs`        | `packages/crypto/src/drive/signed-records.ts`                                                                                  | Version 2 of what a writer signs over a name or a version, and what a reader makes of it                                                                  |
| `drive/record_signature.rs`      | `packages/crypto/src/drive/record-signature.ts`                                                                                | What a row keeps of such a signature: its form, who signed and at which version, and the Ed25519 half                                                     |
| `drive/row_verdict.rs`           | `packages/crypto/src/drive/row-verdict.ts`                                                                                     | Who wrote one row signed in version 2, by both halves                                                                                                     |
| `drive/signature_halves.rs`      | `packages/crypto/src/drive/half-id.ts`, `proofsIn`                                                                             | The ML-DSA halves an app asks for apart, and what there is of each                                                                                        |
| `drive/record_verdicts.rs`       | `driveVerify` in `packages/crypto/src/session.ts`, `formToSignAgain` in `packages/drive/src/trust.ts`                          | Who wrote the records of a drive that is no family's, many in one call, and how one is signed again                                                       |
| `account/recovery.rs`            |                                                                                                                                | Recovery phrases                                                                                                                                          |
| `account/two_step.rs`            | `packages/crypto/src/account/two-step.ts`, `packages/auth/src/login-reply.ts`                                                  | The phrase's answer to a second step, reading a sign-in's reply, passkeys                                                                                 |
| `account/typed_password.rs`      | `packages/auth/src/typed-password.ts` (held to `fixtures/cut-passwords.json`)                                                  | A long password as the web's old boxes cut it                                                                                                             |
| `account/device_approval.rs`     | `packages/crypto/src/account/device-approval.ts`, `packages/auth/src/device-step.ts`                                           | Approving on another device: the commitment, the code, the statement                                                                                      |
| `trust/contacts.rs`              | `packages/crypto/src/trust/contacts.ts`                                                                                        | Fingerprints, key digests, pins, the settings document                                                                                                    |
| `trust/contact_follow.rs`        | `packages/drive/src/trust.ts` (`pinAfterSuccession`), `packages/crypto/src/trust/pins.ts` (`keysAt`)                           | A contact's pin moved on to the keys they have now                                                                                                        |
| `trust/first_seen.rs`            | `packages/drive` (`comparePin`), `packages/crypto/src/trust/first-seen.test.ts`                                                | First-seen pins and the guard's rule                                                                                                                      |
| `trust/only_version2.rs`         | `packages/crypto/src/trust/pins.ts`                                                                                            | Which of a contact's keys never signed version 1                                                                                                          |
| `trust/writer_keys.rs`           | `packages/crypto/src/trust/writer-keys.ts`                                                                                     | The pairs of keys a contact signs version 2 with                                                                                                          |
| `primitives/canonical.rs`        |                                                                                                                                | The group statement grammar                                                                                                                               |
| `groups/groups.rs`               |                                                                                                                                | Group keys, rosters, area rows, group seals                                                                                                               |
| `groups/group_trust.rs`          |                                                                                                                                | Accepting a roster chain, writer trust, group verdicts                                                                                                    |
| `groups/succession_path.rs`      | `packages/crypto/src/groups/succession-path.ts`                                                                                | The group core's walk along a member's links (crate-private)                                                                                              |
| `groups/outbox_upgrade.rs`       | `packages/crypto/src/groups/outbox-upgrade.ts`                                                                                 | A kept admission whose person upgrades before it is sent                                                                                                  |
| `groups/area_ledger.rs`          | `packages/crypto/src/groups/area-ledger.ts` (the worker's Drive key store and family write rules)                              | `AreaLedger`, one per unlocked session                                                                                                                    |
| `groups/area_batch.rs`           | `groupReadDevice` and `driveOpenNodes`, one row at a time                                                                      | A family folder's rows opened across cores, by the area ledger's rules                                                                                    |
| `groups/policies.rs`             | `packages/crypto/src/groups/policies.ts`                                                                                       | The group policy registry, roster format 3's policy rules                                                                                                 |
| `groups/family_shares.rs`        | `packages/crypto/src/groups/family-shares.ts`                                                                                  | Share records, the `family-shares` list, the device mark, the key change rule                                                                             |
| `groups/rotation_records.rs`     | `rekeyRecord`/`rekeyNode` in `packages/crypto/src/groups/rotation-records.ts`                                                  | Re-keyed walks                                                                                                                                            |
| `groups/group_verdicts.rs`       | `recordVerdicts`/`judgeWith` in `packages/crypto/src/groups/group-verdicts.ts`                                                 | Record verdicts in family folders                                                                                                                         |
| `groups/kept_records.rs`         | `packages/crypto/src/groups/kept-records.ts`                                                                                   | A family's record that a key change locked again, signed in version 2                                                                                     |
| `account/device_record.rs`       | The worker's device store and `accept` (`session-groups.ts`), `record-acceptance.ts`, `packages/crypto/src/trust/pins.ts`      | The chain record, the floor, the guard                                                                                                                    |
| `groups/device_ledger.rs`        | `groupKeepArea`, `groupOpenDevice`, `groupReadDevice` (`session-groups.ts`), `packages/crypto/src/groups/device-ledgers.ts`    | A family read from what the device kept                                                                                                                   |
| `groups/stored_family.rs`        | `apps/web/src/lib/groups/kept-state.ts`, `keepState` in `sync.ts`                                                              | Where the account stands with a family, kept for the next launch                                                                                          |
| `groups/device_people.rs`        | none, on purpose: the web shows no mark until its check has answered                                                           | Who a family's members are, kept to say who wrote a row before the check. One in version 2 waits for the check                                            |
| `groups/join.rs`                 | The worker's join (`session-groups.ts`), `packages/crypto/src/groups/join-session.ts`                                          | Joining a family, pair codes, first use                                                                                                                   |
| `account/consent.rs`             | `consent-due.ts`, the worker's `identityConsent`                                                                               | Successor consent                                                                                                                                         |
| `groups/roster_calls.rs`         | The worker's `groupStage`, `groupOpenSeal`, `groupGrants`, `groupJoinCode`; `packages/crypto/src/groups/outbox.ts`             | Staged roster calls and the outbox                                                                                                                        |
| `groups/roster_calls/removal.rs` | `groupStage` kinds `remove`, `markLeft`, `rotate`, `retire`, `area`; `groupRestage`; `groupPreviousRoot`                       | Calls that rotate, retire or make folders                                                                                                                 |
| `groups/ledger_settings.rs`      | `settingsOpenFor` in `packages/crypto/src/trust/settings-marks.ts`                                                             | Settings and family checks in the ledger                                                                                                                  |
| `groups/area_open.rs`            | The worker's `groupOpenArea`, `grantAreaKey`/`openAreaSelfGrant`, `rewrapAreaSelfGrant`                                        | Opening a family folder, self-grants                                                                                                                      |
| `tools/images_pdf.rs`            | `apps/web/src/lib/images-pdf/jpeg.ts`, `geometry.ts` (held to `e2e/fixtures/images`)                                           | The JPEG segment cutter, page geometry, `ImagesPdfWriter` for the phones                                                                                  |
| `account/drafts.rs`              | `packages/crypto/src/account/drafts.ts` (held to `fixtures/drafts.json`, from `packages/crypto/scripts/draft-fixtures.ts`)     | The editor's sealed drafts: key, slot, record, restore decision, caps                                                                                     |
| `drive/device_copies.rs`         | None: the web keeps no files                                                                                                   | A phone's kept files, sealed: the kept key, the cards, sealing on the phone, the comparison before a readable copy goes                                   |
| `tools/tar.rs`                   | `apps/web/src/lib/archives/tar-format.ts`, `tar-archive.ts` (held to `e2e/fixtures/archives/tar/tar.json`, from `make-tar.ts`) | Tar and tar.gz listing, the gzip stream, its ratio and caps                                                                                               |

- `tools/tar.rs` and its web twin give one verdict on the same bytes: every path, kind, size and refusal in `tar.json`, the same name for bytes that are not UTF-8 (each byte as its ISO-8859-1 character, in both), and the same refusal code where a stream breaks and is a bomb at once (both feed it in 16 KiB pieces at fixed places, each charged before the decoder has it; both read the stream to its end before refusing the tar inside). A change to one is made in the other in the same PR, with a case in `make-tar.ts` both tests read. `tar` (below) compares them on fuzzed bytes.

## Primitives

### Secrets in memory

- `SecretBytes` (`bytes.rs`) wipes itself on drop and crosses UniFFI as bytes.
- These hold their secrets in it: `IdentityKeys`, `ContentKey`, `Content`, `CreatedSettingsKey`, `LinkSecret`, `DeviceMemory`, `LoginStart`/`LoginFinish`/`RegistrationStart`/`RegistrationFinish`.
- Records cannot implement `Drop`, because UniFFI moves fields out. So the field type does the wiping.

### Re-keying primitives (`envelope.rs`)

- `rekey`: a raw re-seal, never parsed.
- `opening_key`: HChaCha20 of the key and the nonce's first 16 bytes.
    - It comes from `chacha20` 0.9's `hchacha`. This is the only use of that crate.
- `open_with_opening_key`: ChaCha20-Poly1305 IETF with `0⁴ ‖ nonce[16..24]`.

### Scoped ids (`ids.rs`)

- `derive_id(kind: IdKind, scope_id, seed) -> String`.
- `new_id(kind, scope_id) -> NewId { id, seed }`.
- The seed is base64url (16 bytes) both ways, as the API carries it: `idSeed`, `versionIdSeed`, `objectIdSeed`, `linkIdSeed`, `reportIdSeed`.
- The scope is the workspace the item is created in. For a report, it is the reported item's.
- `IdKind::Group` is scoped to the creating account.
- `IdKind::Workspace` is an area, scoped to its group.
- `check_id` checks an id against its scope and seed.
- Known answers in the unit tests come from a third implementation.
- `ids` in both fixture files pins the twins to each other.

## Drive records (`drive.rs`)

### Content suite 3

- `content_layout`, `chunk_range` and `thumbnail_range` take the suite.
- `chunk_encrypt` takes the file's bytes for the index and pads.
- `chunk_decrypt` returns the file's bytes only.
- `padded_length` is Padmé.
- `version_seal` writes suite 3 (`content_suite()`).

### Contexts

- `metadata_context`, `version_context` and `origin_key_context` validate as `drive.ts` does, and return `CoreResult`.
    - Lowercase UUIDs.
    - Epochs and versions 1..2^53−1.
    - A readable suite.
- `metadata_seal`/`open` and `version_*` refuse such fields with `Input`.

### Node keys

- `node_wrap`/`node_open` keep their unchecked context for the shipped apps.
- `node_wrap_checked` and `node_open_checked` are the crate-private checked node-key context.
    - Lowercase UUIDs and epochs 1..2^53−1, as the web refuses them.
- `previous_root_key_wrap`/`previous_root_key_open`: option A's `hushos/drive/previous-root-key`, for the root only.
- `workspace_grant_rewrap` rewraps a workspace grant for a master-key rotation. It refuses a family self-grant (see [Self-grants in a master-key rotation](docs/families.md#self-grants-in-a-master-key-rotation)).
- In a family folder, apps never use `node_wrap`, `node_open` or `previous_root_key_open` for writes. See [The area ledger](docs/families.md#the-area-ledger-area_ledgerrs).

### Batches (`batch.rs`)

- `open_batch` opens a batch of rows on up to `parallelism` threads (0: every core), each after the row it is under (`BatchParent::Row`), siblings at once, through `node_open`, `metadata_open` and `version_open` themselves. The per-row functions stay.
- The app names each row's parent (the workspace, an earlier row, or keys it holds) and how it keeps a key from before a key change (`PreviousKeys::Rotation` for the iPhone and the Mac, `Kept` for Android); the answers are what opening and filing the rows one at a time in the batch's order gives. `a_batch_opens_exactly_what_the_rows_open_one_at_a_time` holds it to a sequential model of the apps' path over a generated drive.
- Threads are scoped to the call and started on the caller's thread, so they take its priority (iOS QoS, Android's nice). No thread pool, no rayon.

### Kept keys (`kept.rs`)

- `judge_kept` takes the server's page as it came, and every version of the personal drive's key. `AreaLedger::judge_kept` does the same for a family folder, with the ledger's own keys.
- The keys found stay in `KeptKeys`. An app puts one back (`put_back`, or the ledger's `put_back_kept`) and opens with them in a key change; none is handed out.
- `AreaLedger::rotate_node_with_kept` is for a node the ordinary walk refused: each record is opened with whichever key the item has had that opens it.
    - **A kept key reads, and vouches for nothing.** An item already at the target that only a kept key of its folder opens is not carried (`NOT_CARRIED`): a removed member, with the server's help, could have planted it.
- `kept_item_page` takes one item's page out of a page this device's own tries ran out on, so an app needn't ask for each.
- `metadata_read` tells a name a later app wrote (there, and never written over) from bytes that are no name. `metadata_open` refuses both alike.
- `metadata_words_open` and `metadata_words_seal` are for a key change: the name's bytes as they were sealed, for everything the judge calls opened, a later app's name included. A stricter reader would stop the change at a name the judge had said opens, for good.
- `RotatedNode.unopened_links` names the links no key tried so far opened the secret of. They are among `unsealable_links` too, which the server ends for good. An app reads what is kept of the item, and tries again with it, before it sends such a node.
- `AreaLedger::holds_key_of` says whether the key held is the one a row wraps. A swapped key has the epoch of the one it replaced, so the epoch doesn't.
- The rules are `fixtures/kept-cases.md`, for both twins. Change neither alone.
- It walks, never recurses: a page decides how deep it is.
- A page that names an item twice is refused whole. So is one that doesn't say what stands above, or whether it is whole.
- After a change to either twin, hold them to each other over 40,000 edited pages (half a minute): `FUZZ_DIFF_RUNS=40000 bun run fuzz:diff -t kept`. CI takes 300 for each target, and 2,000 in its weekly run.

### What a key change's batch replaced (`replaced.rs`, `replaced_look.rs`)

- The rules are `fixtures/replaced-cases.md`, for both twins. Change neither alone. `tests/replaced_cases.rs` runs the shared cases. After a change, hold them to each other as `judge_kept`: `FUZZ_DIFF_RUNS=40000 bun run fuzz:diff -t replaced`.
- `AreaLedger::judge_replaced` takes the page as it came and gives, for each item, a verdict or the files to ask. `replaced_file` says which bytes of a file to read next, and `settle_replaced` closes the item. The app reads, and decides nothing.
- **Which of two records is a file's is the stored file's to say,** never a signature's. A file that couldn't be read decides nothing, and the item waits.
- What goes back stays in the ledger, at the change number it was compared at, and is sealed by the key change's own functions. It opens before any key the item has now. A lock, the folder's going or the next look at the item drops it.
- The person's grants of the folder's earlier keys come with the page (`area_grant_open_earlier`): each opened with the secrets of the account's own keys at that grant's version. One that doesn't open is passed over for the next of the same key. None is kept as the folder's.
- `replaced_reach` is a word for what this device can open and check of the folder. While it stays the same, a look at an item that hasn't changed would find the same.
- `WalkLooks` asks to have an item compared before it is looked at (`ask_compared`), so nothing is set aside that a kept record opens. What the server didn't take back is given to `back_refused` with the change number it was sent at. From then on `puts_back` is false of it, so its row goes without a change number and has its look instead.

### A file's past keys (`ring.rs`, `past.rs`)

- The rules are `fixtures/past-cases.md`, for both twins. Change neither alone. `tests/past_cases.rs` runs the shared cases. After a change, hold them to each other as `judge_kept`, with `-t ring` and `-t past`, and with `-t replaced`, which carries past keys too.
- An app hands over an item's `history` as the change's work has it and sends the `ring` it gets back. In a drive of one's own that is `rotate_past_keys`, one call for a file; a ring that isn't whole (`past_keys_whole`) is worth one more call with the file's kept keys. In a family folder it is part of `AreaLedger::rotate_node`.
- `AreaLedger::use_past_signers` says who may close a file's key before a walk that carries past keys. Without it a node with a `history` is refused, and so is a folder with one. It goes with the folder and with the account's signing key: said for other keys, it doesn't count.
- What a comparison puts right of the past keys stays in the ledger, as the rest of it does; `RotatedNode::past_from_replaced` says that it is in the ring. An earlier version goes back first and the lists with the next look, since a list names the record that is there.
- `replaced_reach_by` is `replaced_reach` with what is known of the people who may close a key.
- `version_read` opens and checks an earlier version, and says how a new one made of it is signed; `version_restore` makes it. A version that isn't on the list of its key is never better than "couldn't be checked".
- What comes with a file is bounded as on the server (1,000 past keys, 1,000 versions named at once) and counted before anything is opened or signed; a page's file with more waits. And nothing is allocated from a length somebody else wrote.

### Items that don't open in a key change (`look.rs`, `walk_looks.rs`)

- The rules are `fixtures/look-cases.md`, for both twins. Change neither alone. `tests/look_cases.rs` runs the shared cases. After a change, hold them to each other as `judge_kept`: `FUZZ_DIFF_RUNS=40000 bun run fuzz:diff -t look`.
- `sure` is for certain: an app offers Delete forever by it. Anything not understood, not served or cut short is not sure, or waits.
- `WalkLooks` decides and the apps ask and send. One walk holds one, and no answer from an earlier walk counts in the next.
- A node re-keyed with parts that go along (`CarriedParts`) sends those without a new envelope, and never a name or version that opened.
- Still decided in both phones' personal walks, one copy each: docs/drive-design.md, “Still to do: one walk for both phones”.
- An item given a dead key goes to a fresh epoch, from the key it had before, only in a family folder and only by its manager.

### Files kept on a phone (`device_copies.rs`)

- Design: docs/phone-lock-design.md, section 3. No app calls it yet. It reads and writes no file: the apps do, whole and in the order the design gives.
- The **kept key** (`KeptFileKey`) is one random key per account and phone, sealed under the account's settings key. Not under the account key: one changed on another device would lose every kept file. It has nothing to do with the server's kept keys (`kept.rs`), which is why the names say `KeptFileKey`. The labels in the seals still say `copies`; they stay.
    - **Its file is never replaced while any card exists, whatever opening it answered**, an error included, and a new key is made only where there is neither a file nor a card. `kept_file_key_renew`'s file may be written: it holds the same key.
    - `kept_file_key_open` has four answers. `NeedsSettingsKey` (the account key changed) asks the server for the envelope and goes to `kept_file_key_renew`. `DoesNotOpen` is a kept key that isn't under the settings key beside it: damaged, or sealed under a first settings key the server didn't keep, and nobody can tell which. `Newer` is a later app's file.
    - It stays in the core.
- The card of a file in content suite 4 is of version 2: an app that doesn't read the suite answers `Newer` and leaves it, and a card whose version isn't its suite's is refused. It has the file's root, and the thumbnail's hash in its content. The list of hashes lies beside the object as the server gave it, and is held to that root each time.
- A **card** opens only for its account, drive, item and version. `seal_card` refuses what could not open its object, since the readable copy goes afterwards.
- The **list** (`seal_list`, `open_list`) is the app's own bytes, sealed for the account. An error or `Newer` is "can't tell what is kept", never "nothing is": nothing is deleted for it and nothing written over it. An older list put back is not noticed, and no claim may say that it is.
- `content_new` is for one file, sealed once. Never seal a local copy with the content its version came with: one changed byte would put two contents under one key and nonce.
- `VersionReader::over_file` (and `ZipArchiveSession::open_sealed`, `open_sealed_tar`) reads the object from its file. It has no fetch limit and leaves the padding alone; a file of another length is refused at once. A read that comes back short is a `CoreError::Input`, not `Sealed`: an app replacing the file must not take its own for damaged. Every byte that holds the file is checked as it is read, so a changed byte in the padding is not noticed.
- `copy_matches` is what lets a readable copy go. It opens an empty file too, and the thumbnail when there is one.
- The formats are held to known answers another library made. A change to a label or a layout needs a new version byte, and the old one still opened.

### Re-keyed records

- Design: docs/integrity-design.md, "Re-keyed records".
- `metadata_rekey` and `version_rekey` re-key a record raw.
- `origin_opening_key` gives the origin's opening key.
- `origin_key_wrap`/`origin_key_open` work under `["hushos/drive/origin-key", 1, ws, node, "metadata"|"version", metadataVersion|versionId, keyEpoch, sha256(origin)]`.
    - Types: `OriginKeyContext`, `OriginRecord`.
- The statements and verdicts are in [Signatures](#signatures-and-integrity-signaturesrs).

### Node attributes

- `NodeMetadata.attributes: HashMap<String, String>`.
    - `[String: String]` in Swift, `Map<String, String>` in Kotlin.
    - No default: every construction says what it carries.
- Keys match `^[a-z][a-z0-9_-]{0,31}$`. At most 32 keys.
- The whole plaintext stays within 4096 bytes.
- A record over the limit only because of its `photo` value is sealed without it (`drive/photo.rs`).
- `metadata_seal` refuses a bad record (`Input`). `metadata_open` refuses one (`Sealed`). Neither trims.
- Empty is written as no field (`skip_serializing_if`).
- Keys are sorted (`sorted_attributes`), so the plaintext is the web's byte for byte.
- `Debug` prints the keys only.
- A client re-sealing a record builds it from the opened one.
- `metadata_rekey` keeps the attributes untouched.
- Fixtures: `node.attributed` in both files. Its `plaintext` is compared with what the other twin writes.

## Identity (`identity.rs`, `pq.rs`)

Design: docs/identity-pq-design.md.

### ML-DSA-65 (`pq.rs`)

- From `ml-dsa` (an exact pin in Cargo.toml, 0.1.2 now; it moves only with the ACVP vectors passing again): pure FIPS 204.
- Keys come from the 32-byte ξ.
- Signing is hedged, through `sign_internal` over `0 || len(ctx) || ctx || M`.
- `fixtures/ml-dsa-65-acvp.json` and `ml-dsa-87-acvp.json` are a subset of NIST's ACVP-Server vectors (commit and file hashes inside).
    - `pq.rs`'s tests and `packages/crypto/src/primitives/ml-dsa-acvp.test.ts` both pass them.
    - Do not move either library without them.

### Identity envelopes

- Envelopes are version 2 (`ml_dsa`, `keys_signature`).
- `IdentityKem.signature` is version 1 only.
- `identity_create` writes version 2.
- `identity_upgrade` keeps a version 1 identity's keys and key version, and adds ML-DSA (and ML-KEM if missing).
- `identity_open` refuses a version 2 identity whose keys statement does not hold.
- `identity_rewrap` rewraps the identity for a master-key rotation. It keeps the identity's key version.
- `PinnedKeys` carries `ml_dsa_public_key_hash`.

### Version 3 identities (`identity_v3.rs`, `pq_v3.rs`, `signatures_v3.rs`)

- Built ahead of their use (`docs/identity-v3-design.md`): the apps open one and follow a contact to one (`trust/contact_follow.rs`).
- They use version 2's records with `version` 3. Each version's functions refuse the other's envelope.
- `identity_upgrade_v3` makes the new seeds from the four old ones, so every device makes the same keys. Compare upgrades with `same_upgrade`, never by signature.
- `identity_complete` is `identity_upgrade` with made seeds instead of random ones. The apps get only this one.
- `account_create(.., identity_v3)` begins on version 3 keys where asked. Both apps pass `false` until they can ask the server.
- `fixtures/own-identity-cases.json` is written by hand: which identity an app ends with, whatever the server answers, and which refused writes say that the account has newer keys. Read by the web's `own-identity.test.ts` and `signed-writes.test.ts`, and by both phones' tests once they upgrade.
- What a family's member signs, of either version, goes through `primitives/identity_signatures.rs` (`identity-signatures.ts`). The key's length says which version; hold the key to the member list's digest first.
- `follow_identity_links` is `succession_chain_verify` for links of all three kinds. It also says whether the person replaced their keys on the way.
- `fixtures/identity-v3-seeds.json` comes from Python (`make_identity_v3_seeds.py`): when a twin disagrees with it, the twin is wrong.

### Successions

- `identity_succeed` needs version 2 and signs hybrid.
    - It also co-signs the successor consent and returns it as `IdentitySuccession.consent`.
- `succession_verify(user, link, signer)` verifies under the keys the reader trusts, never the link's.
- `succession_chain_verify` (`identity::succession_chain_verify`) checks continuity by keys, not version numbers.
    - It is the shipped strict verifier. Personal pins, Drive, iOS and Android rely on its contiguous-in-served-order chain.
    - Never route group logic through it or change it for groups. Groups use `succession_path` (see [Succession paths](docs/families.md#succession-paths-succession_pathrs)).
- `succession_verify` and `succession_chain_verify` ignore `consent` and never read the walk's cache.

### Successor consent

- `SuccessionLink.consent` is optional (uniffi default `None`).
- It is two hybrid signatures:
    - The old identity's over `["hushos/identity/succession-consent",1,"old",…]`.
    - Then the new one's over the same with `"new"`.
    - Built by `signatures::succession_consent_statement(user_id, link, ConsentRole)`.
- `SUCCESSION_CONSENT_BYTES` = 6746.
- `succession_consent_verify` checks each half under the keys the link names, in its role.
- The server and apps do not store or upload `consent` yet. That comes with groups 1c, with a backfill of earlier links. Until then only pre-entry history is affected.
- Signing consent for an app is `AreaLedger::succession_consent_sign` (see [Successor consent signing](docs/families.md#successor-consent-signing-consentrs)).

## Signatures and integrity (`signatures.rs`)

### Hybrid signatures

- `hybrid_sign`/`hybrid_verify`: Ed25519 (64 bytes) || ML-DSA-65 (3309 bytes).
- Context `hushos/identity/v1`.
- Both halves are required. A signature is never chosen by length.
- `keys_statement` and `succession_statement` (version 2).
- Identity key versions are bounded to 1..2^53−1.
- `check_envelope` mirrors the web: key version 1..2^53−1, non-empty keys signature.

### Record statements

- Metadata and version statements are signed with `IdentityKeys::signing_seed`.
- The statement bytes are pinned against the server's builder in `packages/db/src/signatures.ts`.
- Record statements refuse empty ids and metadata versions above 2^53−1.
- There are four forms:

| Form      | Sign and verify                                                  | Domain                                                          | Used for                                                      |
| --------- | ---------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------- |
| Ordinary  | `*_sign`, `*_verify`, `*_integrity`                              |                                                                 | A record its writer sealed                                    |
| Re-sealed | `metadata_resealed_sign/verify`, `version_resealed_sign/verify`  | `hushos/drive/sig/{metadata,version}-resealed`                  | Renames, copies and rotations of a record that did not verify |
| Saved     | `metadata_saved_sign/verify`, `version_saved_sign/verify`        | `hushos/drive/sig/{metadata,version}-saved`, ending in `"link"` | A copy saved from a link                                      |
| Re-keyed  | `metadata_rekeyed_statement`, `*_rekey_sign`, `*_rekeyed_verify` |                                                                 | A record re-keyed in a walk, carrying its origin              |

### Integrity verdicts

- `*_integrity` return `Integrity`.
- They take `Option<TrustedKeys>`.
    - `current` verifies.
    - `retired` only ever gives `RetiredKey`.
    - `TrustedKeys { seen: true }` (default false over UniFFI) gives `Seen` when the signature holds.
- The order of checks: ordinary, then saved (`Integrity::SavedFromLink`), then re-sealed.
- Variants beyond `Verified`:
    - `Resealed`.
    - `SavedFromLink`.
    - `RetiredKey`.
    - `Seen`.
    - `Unchecked`: never returned by the ordinary checks; apps use it when a check cannot run.
- `group_integrity` returns `Unsigned` before consulting any trust.
- Both apps handle `Seen` themselves, as unmarked (Android `Integrity.kt`, iOS `Integrity.swift`).

### Signing a changed record

- `metadata_reseal_sign`/`version_reseal_sign` (rotation, rename):
    - Sign ordinary only when the prior verdict is `Verified` (or `Seen`, treated as `Verified`).
    - Keep `SavedFromLink` as saved.
    - Re-seal anything else that did not verify.
    - Refuse `Unchecked`. Of a version in content suite 4 it is re-sealed instead: there a version 1 verdict is never anything else, so a refusal would stop every key change at the file.
    - `*_reseal_sign` is still used for renames, copies, and rotations until the apps move.
- `metadata_copy_sign`/`version_copy_sign(seed, prior, from_link, …)` sign a copy by its source:
    - `from_link`: saved, whatever `prior`.
    - Otherwise as a reseal.
- `*_compat_sign(seed, prior, own_record, …)` is the honest legacy form. It never refuses.

### Re-keyed verdicts

- `metadata_rekeyed_integrity`/`version_rekeyed_integrity(node_key, trust, record) -> RekeyedVerdict { origin, rekeyer, bound: Option<bool> }`.
- `RecordOrigin` carries the wrapped key. The statement covers its digest.
- A `None` node key or trust is `Unchecked`: the core does return it here.
- `bound`:
    - `Some(false)` only for bytes that differ, or a wrap or origin that fails under a verified re-key signature.
    - `None` for whatever a server alone could cause.
    - A missing or bad re-key signature never sets it.
- A `Seen` re-keyer attests.
- `*_origin_carry(old_key, new_key, target_epoch, record) -> CoreResult<Option<Vec<u8>>>` is the next rotation's bound check before re-wrapping.
    - `None` means: drop the origin and sign legacy re-sealed.
    - An error stops the rotation. It comes from a malformed new key or epoch, refused served ids, or a current envelope that `old_key` does not open.
- Fixtures: `rekeyed` in both base files.
    - `tests/common/rekeyed.rs` and `packages/crypto/src/groups/rekeyed-testkit.ts` read the same JSON.
    - They build the same 50 cases, each with whether the next rotation carries its origin, with the same declared verdicts.
    - Each generator checks its own verdicts before writing.

## Shares, links, reports and recovery

### Shares (`share_form.rs`, `shares.rs`)

- The apps seal with `share_seal_to` and open with `share_open_with_any`, never with the seal of one suite. The keys' lengths choose the form.
- `share_granter_keys` gives the pinned keys, and the ones the person's own upgrade replaced when its link proves them. Nothing else counts as an earlier key.
- `shares.rs` is suite 4 (4565 bytes). Suite 3 is refused.
- `seal_hybrid`/`open_hybrid` are the suite 4 construction, with the payload, `info`, associated data and statement as parameters.
    - Shares and the group seals all go through them. Do not fork it.
    - `open_hybrid` takes a slice of signers.

### Seals with version 3 identities (`sealing_v3.rs`, `shares_v3.rs`, `reports_v3.rs`)

- Reached through `share_form.rs` and `report_seal_key`, with no UniFFI export of their own.
- The envelope's length says which of the two is on version 3. Two people on version 2 have suite 4, and these refuse them.
- A version 3 identity's seeds are as long as version 2's. What tells them apart is `IdentityKeys::identity_version`, so every seal and open checks it.
- A share's granter version comes with the granter's keys and not from its context, so the two can't disagree.
- `report_seal_key_v3` checks the operator's keys statement. An operator on version 2 has suite 2.

### Files signed whole (`signed_records.rs`, `record_signature.rs`, `signature_batch.rs`, `content_v4.rs`, `content_root.rs`, `row_verdict.rs`, `signature_halves.rs`, `record_verdicts.rs`)

- Writing them is built ahead of its use (`docs/identity-v3-design.md`, sections 4 to 6): nothing calls it, and what seals has no UniFFI export. Reading a row signed in version 2 has one.
- Version 2 of a record's statement has two halves: Ed25519 over the statement, and ML-DSA-87 over the batch it is in. `record_integrity` reads the first, `whole_integrity` both. A missing lattice half is `Unchecked`, never good.
- The statement names its writer and the version of their keys. No other pair of keys is tried.
- A row brings its Ed25519 half alone. The app asks for the others by `signature_half_ids`, which goes by the records and nothing else: never leave one out by who wrote it or what is known of them. One `SignatureHalves` belongs to one act and is dropped with it.
- How many to ask for at once, and how long to wait, is `evidence_limits`. The waiting and the network are the app's.
- What a person does with a record (a rename, a copy, an earlier version put back) goes by `record_prior`, in a family folder by `AreaLedger::record_prior` and, for a copy, `copy_form`. They refuse one in version 2 that can't be told now, and one whose other half isn't here, whoever wrote it. Opening and downloading never ask them.
- A key change goes by `key_change_priors`, in a family by `AreaLedger::key_change_prior` for a name that goes back. No record stops it.
- Each of these takes the record and judges it. Never export one that takes a verdict: an app holds the ones made for its screens too.
- `metadata_integrity`, `version_integrity` and `version_read` take no other half, so one in version 2 is `Unchecked` in the first two whoever signed it, and the third gives no `restore_as`. Never let them say it is bad.
- What can't be told is `Unchecked` and accuses nobody: a half that isn't here, a key version this device hasn't heard of, a pair the server didn't bring. A half the server left out (`LeftOut`) is not a record without one.
- A half nobody asked for (`NotAsked`) is another matter: where nothing else is missing the verdict is `Unasked`, and a list, which asks for none, shows nothing for it. What its Ed25519 half shows to be wrong is wrong there too. The core can't tell it from a request without an answer, so an app remembers that it asked and says "Not checked". The web says `unchecked` with `waits` for it. Like the others it names nobody, and nothing is signed again by it.
- Suite 4 is read by the functions the other suites are read by, and no file is saved in it: `content_suite` stays 3, and whatever seals a file's bytes refuses it. A key change seals its record again as any other's, with a version 1 signature, so what it leaves is `Unchecked` until version 2 signatures are wired. A restore, a copy and a save from a link are refused with `CoreError::UpgradeFirst`.
- `chunk_hash` uses `sha2` 0.11, which finds the processor's SHA-256 by itself. Everything else stays on 0.10.

### Reading content suite 4 (`content_reading.rs`, `hash_reader.rs`, `stored_pieces.rs`)

- A chunk opens only by the checked list in `Content::hashes`. A new reader takes it from `list_of`, which refuses a file without one: there is no other way to the bytes, `unlisted_chunk_open` being for `FileProof` alone, which only tells two records apart.
- `content_checked` and `HashReader::finish` take a `JudgedRoot`: the root out of the statement the version's record was judged by. Only that judging makes one, and a kept file's card, which holds it for its own version. Never export another way to one.
- A `JudgedRoot` comes with every verdict, a bad one too: it doesn't say that the root is good, and opening is never refused for want of a good verdict. A row in suite 4 without its root reads `NewerApp` in version 2, and gives none.
- No list from the server: `HashReader` reads the whole file and opens nothing. The file is then read again, and each chunk held to the list that was made.
- The thumbnail opens by the hash in the version record, without the list.
- `CoreError::Changed` is bytes other than the writer's, `CoreError::UnknownSuite` a file nothing is known of. Neither is "no whole copy here". Where an error becomes words on the way (the tools, archives, PDFs), `RunControl::file_trouble` still has the kind; past versions say `unknown_suite`, and a kept card is `Newer`.
- A key change refuses a version in a suite this release doesn't know, before it judges any key by what it opens.
- A version 1 signature doesn't cover a file in suite 4: its record is `Unchecked`, whoever signed it.
- What a key change makes of an item with such a file waits (`judged_suite` in `look.rs`) until the web reads suite 4: every client gives one answer to one key change.
- `StoredPieces` takes any cut of the file that has every byte once and no chunk in two pieces. Its places are the whole file's, so an app that asks for new addresses makes a new one and goes on.

### Sealing an upload in suite 4 (`upload_sealing.rs`)

- No app calls it yet.
- **Two contents never meet under one key and nonce.** `UploadSealer` makes both itself and seals each part once, whichever way it is asked and whatever became of it. Only an upload that knows the hash of every part beforehand (`part_hashes`) may seal one again, and holds the bytes to that hash first. Nothing takes a part's claim back.
- After the app ended an upload goes on from what the app saved: `keep`, once, before it is begun (the key, the nonce, the thumbnail as stored, and the list of hashes if there is one), and `keep_hashes`, up to 64 parts at a time, before their addresses are asked for. Each piece is bound to its account, drive, version, upload and number, so none can stand in another's place; `resume` reads as far as they hold. Nothing is written twice.
- Resumed, an upload with the list seals what it has no hash of again. One that seals each part once **seals nothing more**: with a part in `unhashed`, the file begins anew.
- `begun_version` takes the envelope an upload was begun with, for that is the one the server holds the signature to.
- A part has a hash only once it was opened again and compared, and the hash is of the bytes that are sent. Written in pieces, the file is read back and has to be what the writer gave out.
- `record_to_publish` is an upload's last call: whatever can still say no comes before it. The root is over what this sealer sealed, never one a server names.
- `sign_records` (`record_signing.rs`) signs all the records of a request together, the file's name and its version, or those of up to 50 files: a request takes 8 batches at most. An older version signed again is no `RecordToSign` yet, for its root has to be proven first.
- A photo that waits keeps its name record beside the upload (`waiting_name_seal`): given new keys, it is made of that and of `resume`, and no content key leaves the core.
- `upload_suite` has no way back from suite 4 to suite 3 for an account with version 3 keys.

### What an upload does next (`upload_steps.rs`)

- Both phones go by `UploadProgress` for an upload in suite 4: `next` from what is known, `answered` for each answer of the server and for none. No app reads a refusal's code for itself where the table has a step for it.
- One hash is kept back until the app says `next(true)`. The request that brings the last one brings the signature, and from then on the server's worker can publish the file without the app.
- So an upload that is given up or refused is over only once its cancel was answered, and no completion goes out for it unless the server said that it is finishing already. A file that is there after all is said to be there.
- An upload that was signed is never begun again because of an answer that could also mean that it became a file (`LookForFile`). Nor where no file is found then: it may have been deleted for good since, so the person is asked.
- A limit: where somebody loses access while the server is finishing their upload, and gets it back before that is done, the file can appear after `LookForFile` found none. Sent again meanwhile, it is there twice.
- `conflicted` in a state doesn't say why the server kept it: only its completion, asked for again, does.
- The random test's `Server` answers as `upload-parts.ts`, `server.ts`, `finish-uploads.ts` and `abortRefusal` do. What changes there is changed in it first.
- Ten answers in a row that bring it no further are `Later`: nothing is lost, and it goes on from its state.

### Links (`links.rs`)

- argon2id + BLAKE2b link keys.
- The owner's sealed copy.
- `link_url`/`link_parse`.

### Links that take files (`add_files.rs`, `add_links.rs`, `short_text.rs`)

- The formats are section 17 of `docs/editable-links-design.md`. `add_links.rs` is what the apps call over `add_files.rs`: making a link, its address and its title, sealing it again, and opening what was sent.
- `name_can_run` decides which sent files are asked about before they leave. The web has its own list; `fixtures/can-run-cases.json` holds both to the same names.
- `add_files_box_open` gives the public keys only if the secret in the address names them. Never seal a file to keys that came any other way.
- A family's links are in the folder's `add-links` document (section 19 there). Only `AreaLedger` opens and writes it, always under the folder's present key; `seal_document` and `open_document` refuse the kind, so no app reads a seed. Its calls hand back the next row to store and the highest version seen, which the app keeps.
- `AreaLedger::read_back` holds a taken-in file's row against what was sent, opened by its folder's key alone. An earlier version goes in with its past key, as a listed one does. `Unknown` is anything this device can't judge (a later suite, a key it doesn't have, other ids), and says nothing of the file: never turn it into `Shut`. Signatures aren't judged there, so a later form of them changes no answer.
- What a sent file will be called in the drive (`node`, `version`) comes from `sent_file_ids`. An app stores those and never draws its own, or two devices would add the file twice. The file's key comes from `unheld_node_key`: under that id another device may have been first, and its key stays the ledger's. The ledger gets this one from the row the server published.
- `drop_open` takes the content suite the server has on the stored object. `UnknownSuite` says that only a later version knows how the file is stored, and nothing of the file: never turn it into `Damaged`. Suite 4 opens there, and `sent_files_open` still answers `UnknownSuite` for it.
- Anybody with the link can send bytes that are no drop. `drop_open` answers `Sealed` for those, and leaves out a name against the rules while the file still opens.

### Links that let people edit (`link_writer.rs`)

- The formats are section 18 of `docs/editable-links-design.md`. No app calls them yet, and none has a binding.
- `link_vouched_by_maker` takes the maker as the reader trusts them, and `link_vouched_by_family` a record `verify_share_record` took. Never judge a record by public keys that came any other way: the server serves them.
- `link_writing_keys` takes the token beside the link key, so the signed digest stands for the whole address.
- `family_link_record_open` takes the link's share record as `verify_share_record` gave it and the folder's verified list, and opens only for the keys they name. That is the check that counts: the folder's key says only that a member, or a former one, sealed it. An error means paused, never ended: don't put such a link among the unsealable ones.
- `link_trust` says whether a signature still counts. It asks which key of the linked item the record's item hangs from (`held_by_epoch`): take that from the drive's own copy, never from the item's own epoch. Pass what it gives to `record_integrity` or `whole_integrity`. For a record a key change locked again, `kept_integrity` takes the keys whether or not they still count.
- `SignedVerdict::ByLink` is never a person's word. What asks whether somebody the reader knows wrote a record must not take it.
- Run `bun run fixtures:link-writer` after a change to a format, and the `link_writer` fuzz target against the web's (`bun run fuzz:diff -t link_writer`).

### Reports (`reports.rs`)

- Suite 1 is a libsodium sealed box over XSalsa20-Poly1305. The core never makes one; the web's operator page still opens old ones, and only the tests in `reports.rs` open one here.
- Suite 2: hybrid.
- `pair_key` lives here, its only user.
- `OperatorKeys` carries `ml_dsa_public_key`, `kem_public_key`, `keys_signature`.
- `report_seal_key`:
    - Checks a version 2 operator's keys statement.
    - Seals a version 1 operator to the served KEM key unchecked. Nobody pins operator keys.
    - Refuses only an operator with no KEM key.

### Recovery (`recovery.rs`)

- The BIP-39 English list is embedded from `bip39-english.txt`.
- `recovery_create/open/phrase`.

### Two-step sign-in (`two_step.rs`)

`docs/two-step-design.md` 3 to 6 and 12. Codes are checked on the server; nothing here makes or checks one, and a passkey's ceremony is the platform's: this crate only moves its fields.

- `two_step_phrase_statement(user_id, token_digest)` is `["hushos/two-step/phrase",1,userId,sha256(stepToken)]`, the id lowercased, the digest base64url (`step_token_digest`).
- `two_step_phrase_sign(phrase, wrapping_salt, user_id, step_token)` derives the recovery signing key (`recovery_signing_seed`, the same HKDF a phrase reset uses) and signs. It compares nothing with an envelope: the server's check says whether the phrase is the account's.
- `sign_in_reply_read(status, body) -> StepReply` decides what `login/finish` or `login/two-step` answered, from the reply alone:
    - `Done` only for a whole session (the account, its envelope, its device);
    - `Step` for `twoStep` with a token, a list and an end, and no `user` beside it;
    - `Refused { refusal, message }` for a refusal in the server's words, by its `code` (`step-unavailable` is `Unavailable`; a 429 without a code is `Busy`, the address's own limit);
    - `Lost` for anything else, a 5xx without `step-unavailable` included. Never a sign-in, never a refusal.
- `step_challenge_reply_read` and `step_change_reply_read` read `two-step/challenge` and the changes that carry a step.
- A challenge's `methods` are in the server's order (the account's usual way first). A method this build does not know is left out; so is the phrase without what it signs with, and a key without its challenge and a key to ask. `default_unavailable` is true when the server said so, or when what it listed first was left out here; `withheld` is the server's word that it left out a kind this build did not name.
- `step_answer_json(token, proof)` writes the body both phones send. A key's proof is its assertion, cut down to what the server checks.
- Passkeys and security keys:
    - `key_request_json(StepKeyRequest)` and `key_creation_json(KeyCreation)` are what a platform's sheet is asked (WebAuthn's JSON option forms; Android's Credential Manager takes them as they are, iOS reads the same fields). No attestation, resident key or user verification is ever asked, whatever a reply said.
    - `key_assertion_read` and `key_registration_read` take the JSON a platform hands back and keep only what the server checks.
    - `key_options_reply_read`, `key_registration_json` and `key_added_reply_read` are the two routes that add a key. Only the server's own answer says a key was added.
    - `step_methods_named(passkeys)` is what the app sends as `twoStepMethods`; `step_methods_shown()` is what it asks settings to list; `step_methods_advertised(body)` reads `login/start`'s word that the server takes the field, and `step_methods_refused(status)` says when to ask once more without it (422, or this server's 400).
    - `fixtures/two-step-keys.json` is hand-stated and read by `tests/two_step_keys.rs` and by the web (`apps/web/src/lib/api/two-step-keys-fixture.test.ts`), which sends its replies through the server's response schemas and its requests through the routes' body schemas: a phone and a browser ask a key the same thing and send the same answer.
- `backup_code_normalize` reads a typed code as the server does.
- Approving on another device (`device_approval.rs`, `docs/two-step-design.md` 12):
    - `device_step_commitment`, `device_step_code` and `device_step_statement` build the three values exactly as section 12 writes them; `device_step_sign` signs the statement with the device key's seed.
    - `approval_code_expected` is what an approving phone calls: it gives the code only when what was revealed is the commitment the phone saw first, and errors otherwise (the app then ends the request as `mismatch`).
    - `approval_qr` and `approval_qr_read` are the QR text; `approval_code_normalize` and `approval_words` read a typed code and complete its word; `approval_prompts_allowed` is the phone's own five-a-day limit per class.
    - The replies of the approval routes are read in `two_step.rs` (`approval_start_reply_read`, `approval_status_reply_read`, `approvals_reply_read`, `approval_ack_reply_read`, `device_enrolment_reply_read`, `device_confirmed_reply_read`), as every other step reply is, and `approval_asks` words the prompt.
    - Fixtures of their own, in both directions, every value derived from a label so a run changes nothing unless the construction did: `fixtures/web-device-approval.json` (made by `packages/crypto/scripts/device-approval-fixtures.ts`, read by `tests/device_approval_fixtures.rs`) and `packages/crypto/src/__fixtures__/core-device-approval.json` (made by `examples/device_approval_fixtures.rs`, read by `packages/crypto/src/account/device-approval.test.ts`). The server's copy (`packages/db/src/signatures.ts`) is held to both. Regenerate with `bun run fixtures:device-approval`.
- Fixtures: `twoStepPhrase` in both base files (the web's statement and signature made here byte for byte, and this crate's verified by the web's `verifyTwoStepPhrase`).

## Contacts, pins and settings (`contacts.rs`, `first_seen.rs`)

### Fingerprints and digests

- Fingerprint version 3 covers X25519, Ed25519 and the SHA-256 of the ML-DSA and ML-KEM keys.
- `identity_fingerprint` takes the digests. `identity_fingerprint_of_keys` takes the keys.
- `key_digest` gives a key digest.
- `digest_hex`, `digest_base64url` and `same_key_digest` convert key digests between contact pins (hex) and group statements (base64url).

### Pins

- `pin_verified` checks a words-checked pin. A first-seen pin never passes it, on any client.
- `PinKeys`, `pin_trust`: `Verified` / `Seen` / `Legacy` / `Invalid`.
    - `Seen` is `fingerprint` exactly `""` with every key field canonical.
- `key_commitment` is the version 3 fingerprint over the four keys, verified or not.
- Keys are compared by `key_commitment`, never by a pin's `fingerprint`: every first-seen pin holds `""`.
- Design: docs/optional-verification.md.

### First-seen pins (`first_seen.rs`)

- `compare_pin`: twin of packages/drive's `comparePin`.
    - A first-seen pin is held like a verified one, so `Succession` is allowed from it.
- `pin_of_served`: a verified or first-seen pin.
- `pin_first_seen_of_legacy` (design 2.5): the pin's classical keys are the served ones, or the ones their `upgrade` link leaves, and the keys statement holds.
- Following a contact to new keys (`contact_follow.rs`, docs/identity-v3-design.md 2):
    - `contact_follow` moves a pin along links of any kind to the served keys. It says whether they were replaced on the way, and which identities it passed.
    - `contact_keys_at` answers whose keys a person signed with under one key version. None is "not known", never "never had".
    - `replaced_keys_with` notes the identity a pin leaves with no chain (Continue).
    - `identity_links_read` reads the server's links for both phones. A kind it doesn't know refuses them all.
    - `served_identity_verify` checks the keys statement of a version 2 or 3 identity. One the server calls version 1 never holds, whatever keys come with it.
- The guard's rule (design 2.8):
    - `GuardEntry`, `GuardState`. `Absent` is first use; `Unreadable` never is.
    - `guard_agrees` checks the chain from the guard's own keys with `follow_identity_links`, never from the pin's or a link's.
    - `guard_entry_next`.
    - The guard's store is the app's.
- Fixtures: `fixtures/pin-cases.json` covers trust and commitment, comparisons, pins of served keys, guards without a chain, which links can be read, which served identities hold, kept admissions, and the 0.10.0 apps' pin readers by their JSON shapes. No fuzz kind yet.

### Settings document

- Settings key: `settings_key_create/open/rewrap`.
- Settings envelope version 2: `settings_seal(user_id, settings_key, …)`.
- Version 1 documents were sealed under HKDF of the identity's X25519 private key.
- `settings_open(user_id, settings_key, envelope) -> Option<String>`: `None` for a version 1 envelope.
- Settings documents read as 1 or 2 and are always sealed as 2.
- The ledger reads settings itself: see [Settings in the ledger](docs/families.md#settings-in-the-ledger-ledger_settingsrs).

## Families

**Read [docs/families.md](docs/families.md) before changing** `src/groups/`, `src/primitives/canonical.rs`, `src/account/device_record.rs`, `src/account/consent.rs` or their fixtures. What the clients build on it is in [docs/families-clients.md](../../docs/families-clients.md).

It covers the statement grammar, group keys and seals, the roster formats and policies, accepting a chain, succession paths, writer trust, the area ledger, walks, record verdicts, the device record, floor and guard, joining, roster calls and removal, settings in the ledger, and opening a family folder.

Rules that hold wherever you are:

- Apps write family folders only through `AreaLedger`, and no folder key leaves it.
- A chain is verified in full before any mark is compared (one exception, a rival group key a list holds under: families.md, Marks), and commits only through `accept_served` and the join and creation paths.
- Marks, floors, guards and the roster format never go down.
- Guardian seals (docs/groups-design.md 2.9) were removed for milestone 1. Do not reintroduce them without the design's review.

## Fuzzing

- `fuzz/` is a cargo-fuzz crate with its own workspace and `Cargo.lock`.
- It is built with the nightly in `fuzz/rust-toolchain.toml`.
- Targets: `canonical`, `roster`, `group_succession`, `group_takeover`, `roster_build`, `statements`, `identity`, `succession`, `share_open`, `key_seal_open`, `area_grant_open`, `key_seal_context`, `pins`, `accept`, `record_integrity`, `origin_open`, `area_ledger`, `kept`, `recovery_phrase`, `photo`, `photo_index`, `add_links_document`, `drop_details`, `sent_box`, `signed_v2`, `stored_v4`, `stored_pieces`, and the web readers' `archive`, `tar` and `heif_exif`.

| File                                   | Holds                                            |
| -------------------------------------- | ------------------------------------------------ |
| `fuzz/src/targets.rs`                  | The verdicts (oracles)                           |
| `fuzz/src/shape.rs`                    | The JSON shapes                                  |
| `fuzz/src/structured.rs`               | Structured inputs (`arbitrary`)                  |
| `fuzz/examples/verdicts.rs`            | The Rust side of `bun run fuzz:diff`             |
| `packages/crypto/fuzz/verdicts.ts`     | The twin: same names, same inputs, same verdicts |
| `packages/crypto/fuzz/oracles.test.ts` | Holds the TypeScript oracles to the fixtures     |

- A new parser or verifier gets a target in both twins, or a kind in `statements`/`pins`.
- The `fuzzing` feature exposes `hushos_core::fuzzing::{parse_statement, encode_statement}` for the fuzz crate only. Nothing else may use it.
    - The `fuzzing` module also has raw openers and the writer-form statement builders for `record_integrity` and `origin_open`.
- CI runs the fuzz crate's lib tests: the oracles in `fuzz/src/targets.rs` held to the fixtures. So an oracle that misjudges a known chain fails there, not only in `fuzz:diff`.

### What the targets cover

- `statements` covers the drive record statements in all four forms.
- `roster` and `roster_build` read and build all three roster formats, format 3's policies among them.
- `accept` carries the root probe and mutates the anchor.
- `kept` judges a page of kept keys and names in the cases' shape, and gives every verdict, every key each item had, and what a repair would write with. A confirmed item has one key, on a whole page.
- `pins` kind `entry_upgrade` takes a member's entry, a contact's pin and the links as route 6 serves them, and gives what is said of the replaced keys and both verdicts of the entry (`entry_before_upgrade`, `entry_after_upgrade`). Its shared cases are `fixtures/entry-upgrade-cases.json`.
- `photo` seals any bytes as a value's body (cut or filled to 131) and reads them back; bytes that start with a printable one are read as the value's text.
- `chunk` seals a small file's chunk in pieces and in one go, changes, cuts or lengthens it, and opens it both ways.
- `photo_index` reads any bytes as a photo index's before they are sealed, filled up to its whole step or as they are, and gives every photo read.
- `add_links_document` reads any text as what a family folder keeps of its links and gives it as it is written again. Its seeds are `fixtures/add-links-document-cases.json`.
- `drop_details` reads any bytes as what a sender's device says of a file. Its seeds are `fixtures/add-files-cases.json`.
- `sent_box` seals any bytes as a sent file's box, under any suite the server may say, and opens it as the link's maker does: every field, or whether it is damaged or a later version's. Its seeds are `fixtures/sent-box-cases.json`.
- `area_ledger`: see [Area ledger fixtures](docs/families.md#area-ledger-fixtures).
- `recovery_phrase` reads any text as a recovery phrase and opens the fixtures' account with it.
    - The core's side holds the reader to it: each word's place is a whole piece of the text, in order, and what the reader calls valid is exactly what opening takes.
    - Only plain words are compared with the web, which refuses the accents, commas and numbers the phones forgive.
- `archive` reads any bytes as a zip the way a phone does (`ZipArchiveSession::open_local`): the listing and its folders, a preview of each entry (at most 32, each within 1 MiB), the shared fixtures' password, and the locked entries again under it. It is not in `TARGETS`: its twin is the web's archive reader, not `packages/crypto`, compared by `bun apps/web/src/lib/archives/differential.ts --time <s>` against the `verdicts` example. Both sides name every preview's, download's and unlocked entry's bytes by SHA-256 and list every field the apps read (with the recorded method and CRC); `--invert` inverts what the web hands back and must fail. An entry's refusal is compared by its words: the integrity codes (`damaged`, `size`, `short`, `crc`, `auth`) share one sentence on every client because the decoders notice damage at different points on the same bytes, which can't be aligned. `bun run fuzz rust archive` fuzzes it (seeded from `e2e/fixtures/archives/*.zip`) and `bun run fuzz js archive` runs the differential for the same time; the fuzz workflow runs both. `the_archive_verdict_holds_to_every_fixture` holds the verdict to the table.
- `tar` is `archive` for tar and tar.gz (`ZipArchiveSession::open_local_tar`): the listing, folders, previews and downloads, without what a tar does not have (a recorded method and CRC, a password). Its twin is the web's `TarArchive`, by the same runner: `bun apps/web/src/lib/archives/differential.ts --target tar`. Seeded from `e2e/fixtures/archives/tar`, it edits octal fields as well as bytes. A listing refusal is compared by its code, so a bomb the web calls a bomb is one in the core. One race is left: where a stream passes 200:1 and breaks inside the same 16 KiB piece, a browser's DecompressionStream may drop what it decoded before the break (a stream that errors discards its queue), and the web says `damaged` where the core says `gzip-ratio`. Both refuse, and the runner lets that pair pass in that direction only. Without a raw inflater the web's fallback checks the last gzip member by framing with fflate, which is laxer than the core. `bun run fuzz rust tar` and `bun run fuzz js tar` run it, `the_tar_verdict_holds_to_every_fixture` holds it to `tar.json`.
- `heif_exif` reads any bytes as a HEIF the way `image_exif` does (the `Exif` item a `cdsc` reference ties to the `pitm` item, its extents from `iloc`, bounded), handing back the TIFF before its orientation is set upright. Its twin is the web's `heifExtras` (`apps/web/src/lib/images/heif.ts`), compared by `bun apps/web/src/lib/images/differential.ts --time <s>`, seeded with the phone photo's HEIC and built collections (`heif.testkit.ts`); the web's "Exif\0\0" is taken off before comparing, and only a TIFF either app carries counts (8 bytes to one APP1 segment, starting as TIFF does). `--invert` must fail. The first run found the core taking a 4-byte TIFF the web refused; both now need its 8-byte header. `bun run fuzz rust heif_exif` and `bun run fuzz js heif_exif` as for `archive`; `the_heif_verdict_reads_the_fixtures_exif` holds the verdict to the fixture.
- `image_location` reads any bytes as an image whose metadata may name a place, as `image_has_location` does (EXIF GPS, an XMP place anywhere in the file, IPTC location datasets, PNG metadata it can't read, or anything `photo_info` doesn't know to name none). Its twin is the web's `hasLocation` (`apps/web/src/lib/images/photo-info.ts`), compared by `bun apps/web/src/lib/images/differential.ts --target location --time <s>`, seeded with the image editor's fixtures (`e2e/fixtures/images/edit` and its `location/` folder); `--invert` must fail. `bun run fuzz rust image_location` and `bun run fuzz js image_location` as for `heif_exif`; `the_location_verdict_holds_to_the_table` holds it to `edit.json`'s `locations`.
- `image_details` reads any bytes as a photo whose details an edit keeps (`image_edit_exif`, `tools/image_details.rs`: the EXIF block rebuilt from a list of tags for a 40 by 30 result), and asserts that the block fits a JPEG's segment and holds only what it would keep again; and as a photo Info describes (`photo_info`, `tools/photo_info.rs`: read by range, its texts and its place), asserting that no text can turn what follows it and no place is off the earth. Its twins are the web's `editExif` (`apps/web/src/lib/images/details.ts`) and `readPhotoInfo` (`photo-info.ts`), compared by `bun apps/web/src/lib/images/differential.ts --target details --time <s>`, seeded with the photos and blocks of `e2e/fixtures/images/edit/details` (written by `make_details.py`) and `e2e/fixtures/images/info` (`make_info.py`); `--invert` must fail. `bun run fuzz rust image_details` and `bun run fuzz js image_details` as for `heif_exif`. A tag added to the list is added in both twins and in `make_details.py`.
- `jpeg_cut` reads any bytes as a JPEG going into One PDF (`cut_jpeg`, `tools/images_pdf.rs`): the refusal, or the JPEG kept, its size, orientation and Adobe mark, and its colour profile. It asserts that no more comes out than went in, that cutting it again changes nothing, and that the profile is as long as it declares. Its twin is the web's `cutJpeg` (`apps/web/src/lib/images-pdf/jpeg.ts`), compared by `bun apps/web/src/lib/images/differential.ts --target jpeg --time <s>`, seeded with the JPEGs of `e2e/fixtures/images` (written by `make.py`) and a few small ones with every part; `--invert` must fail. `bun run fuzz rust jpeg_cut` and `bun run fuzz js jpeg_cut` as for `heif_exif`; `the_cut_verdict_holds_to_the_table` holds it to `expected.json`.
- `video_info` reads any bytes as a phone's video, as its record says of it (`photo_read`, `tools/video_info.rs`: how long it plays, when and where it was made), and asserts that a value holds all of it, that no length is 0 and no video is said to have no place, and that at most 8 MB are read. Seeded with the videos of `e2e/fixtures/media`. It has no twin: the web reads videos with mediabunny, so `bun run fuzz js video_info` does nothing.
- `signed_v2` has ops `list`, `stored`, `line`, `mixed` and `row`: a list of version 2, which version a list's stored signature is over, a version's place on a list, a version 2 record locked again in version 1, and a row in version 2 judged by a contact's pin, the links served with their keys and the server's answer about its half. A document is a shared case (`history-cases.json`, `files-v4-cases.json`, `version-two-cases.json`) with its `op`. A list holds only as a fixture signed it, and a record that isn't bound names no writer.
- `stored_v4` takes a file of content suite 4: a version record that holds any 80 bytes, or a small file sealed, changed as `chunk` changes one, and read with its list, without it, and with one made from what is there. The same file goes through `UploadSealer`, whole and in pieces, and has to come out as the same bytes.
- `stored_pieces` takes how a server says it cut a file, and asks where chunks and ranges are. Its seeds are `fixtures/stored-pieces-cases.json`.
- `succession` has kinds `consent_due` and `consent_sign`.
- `pins` has kinds `device_record`, `outbox_entry`, `member_join_code`, `roster_call`, `roster_call_session`, `removal_call`, `previous_root`, `settings`, `area_open`, `join_check`, `join_preview` (with `words` and `join`), `join_draws`, `join_session`, `pair_code` and `joins_record`.

### `pins` kinds for joining and first use

Seeded from the fixtures, both twins.

- `join_draws`: draws to positions across the twins.
- `join_session`: an arbitrary op list through both interpreters.
    - It takes every shared scenario but the one checking a showing from elsewhere.
    - Ops `first-use` and `guard`, a `guard` per sync, first use and accept, every scenario's settings. No `restore` is `false`.
    - Session rules: held positions never move until a match, a restore only holds more, the calm try and the alarm, a showing from before a lock refused, kept exactly while held, no join without a match, and one per unlock.
    - An unreadable guard never accepts.
    - A first use needs settings that hold and, over a `before` check record, another mark.
    - A guard handed back covers the held one it was given.
    - A step's `stored: false` is a failed guard write.
    - A `forget` (which passes the held guard) must hand back a guard reaching the chain committed when the held one is behind it.
- Nothing is accepted past a mark it was given: the settings pin, the guard handed, the chain committed, a first use's record.
    - "Past" means: the same first keys, the roster statements through it, and the succession statements into every key up to the one its roster is under.
    - `k` = 1 + the successions tied at or below it in the mark's own history. Later ones are allowed.
    - Never the signatures, which ML-DSA makes at random.
    - Every guard handed back is under that `k` at its roster.
    - `session_holds_mark` / `sessionHoldsMark`, held to the fixtures by a test in `fuzz/src/targets.rs` and `packages/crypto/fuzz/oracles.test.ts`.
- `settings` probes `familyChecks` per group id.
    - Probes are canonical lowercase UUIDs.
    - Both twins read `groups` and `familyChecks` only from an object.
    - `checks`: none, a mark, a pair mark, refused.
- `pair_code` works out:
    - The bare code: equal ids refused, the same with the ids swapped.
    - The chain's code as a roster-call member holding their own or another's keys: no code over keys the device does not hold, the same code when the other member works it out.
- `joins_record` seals any JSON as person 2's joins record through `device_store_seal_value` and reads it back by an acceptance joining.
    - Only version 3 or 4 of this family joins.
    - A first use only over its pin's first keys and roster, never reported checked.
    - A join mark always is.
