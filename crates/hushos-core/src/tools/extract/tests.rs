//! Extraction against the fixtures in e2e/fixtures/archives and their extract.json, the table the
//! web is held to (apps/web/src/lib/extract/fixtures.test.ts): the same folders and files made, the
//! same bytes by SHA-256, the same entries left out, or the same refusal. The committed fixtures
//! are read from disk; the large ones are written here, as make.ts writes them.

use super::super::archive::tests::{deflated_zeros, large, stored, write_zip, Spec};
use super::super::archive::{RangeRead, ZipArchiveSession};
use super::*;
use crate::tools::tools::RunControl;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Arc;

const PASSWORD: &[u8] = b"correct horse battery";

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../e2e/fixtures/archives")
}

fn table() -> serde_json::Value {
    serde_json::from_slice(&std::fs::read(fixture_dir().join("extract.json")).unwrap()).unwrap()
}

/* make.ts's xorshift, for bytes that are fixed and look like nothing. */
fn fixed(seed: u32, length: usize) -> Vec<u8> {
    let mut x = if seed == 0 { 1 } else { seed };
    (0..length)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            x as u8
        })
        .collect()
}

fn bytes_of(name: &str) -> Vec<u8> {
    match name {
        "extract-entries.zip" => {
            write_zip(&(0..10_001).map(|i| stored(&format!("e/{i:05}"))).collect::<Vec<_>>(), false)
        }
        "extract-total.zip" => {
            let (packed, crc) = deflated_zeros(256);
            write_zip(
                &(0..17)
                    .map(|i| Spec {
                        name: format!("z/{i:02}.bin"),
                        method: 8,
                        packed: packed.clone(),
                        size: 256 * MIB,
                        crc,
                        zip64: false,
                        comment: vec![],
                    })
                    .collect::<Vec<_>>(),
                false,
            )
        }
        "extract-roomy.zip" => write_zip(
            &(0..9)
                .map(|i| Spec {
                    name: format!("big/{i}.bin"),
                    method: 8,
                    packed: fixed(900 + i, 1_400_000),
                    size: 250 * MIB,
                    crc: 0,
                    zip64: false,
                    comment: vec![],
                })
                .collect::<Vec<_>>(),
            false,
        ),
        "zeros-1g.zip" | "zip64-5g.zip" | "entries-100001.zip" => large(name),
        _ => std::fs::read(fixture_dir().join(name)).unwrap(),
    }
}

fn code(error: ArchiveError) -> String {
    match error {
        ArchiveError::Refused { code } => code,
        ArchiveError::Failed { reason } => panic!("failed underneath: {reason}"),
    }
}

struct Made {
    plan: ExtractPlan,
    files: Vec<(String, u64, String)>,
}

/* What extracting `bytes` makes, or the code it stops with: the phones' steps, in their order. */
fn extract(bytes: &[u8], password: Option<&[u8]>) -> Result<Made, String> {
    let source: Vec<u8> = bytes.to_vec();
    let zip = Zip::open(&source).map_err(code)?;
    let plan = zip.extraction_plan(EXTRACT_MAX_ENTRY_BYTES).map_err(code)?;
    if plan.locked {
        let Some(password) = password else { return Err("password".into()) };
        if !zip.unlock(&source, password, plan.locked_index).map_err(code)? {
            return Err("wrong-password".into());
        }
    }
    let held = zip.password();
    let (_, paths) = plan_paths(&plan);
    let mut files = Vec::new();
    for (file, path) in plan.files.iter().zip(paths) {
        let out = zip
            .extract(&source, file.index, EXTRACT_MAX_ENTRY_BYTES, held.as_deref().map(Vec::as_slice))
            .map_err(code)?;
        files.push((path, out.len() as u64, hex(&Sha256::digest(&out))));
    }
    Ok(Made { plan, files })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[test]
fn every_fixture_extracts_as_extract_json_says() {
    let table = table();
    for (name, expected) in table["fixtures"].as_object().unwrap() {
        let outcome = expected["outcome"].as_str().unwrap();
        let bytes = bytes_of(name);
        let password = expected["password"].as_bool().unwrap_or(false).then_some(PASSWORD);
        if outcome == "ok-but-no-room" {
            let zip = Zip::open(&bytes).unwrap();
            let plan = zip.extraction_plan(EXTRACT_MAX_ENTRY_BYTES).unwrap();
            assert!(plan.total > 2 * GIB && plan.total <= 4 * GIB, "{name}");
            continue;
        }
        let made = extract(&bytes, password);
        let Ok(made) = made else {
            assert_eq!(made.err().unwrap(), outcome, "{name}");
            continue;
        };
        assert_eq!(outcome, "ok", "{name}");
        let (folders, _) = plan_paths(&made.plan);
        let wanted: Vec<String> =
            expected["folders"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect();
        assert_eq!(folders, wanted, "{name}: folders");
        let mut files = made.files.clone();
        files.sort();
        let mut wanted: Vec<(String, u64, String)> = expected["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| {
                (
                    file["path"].as_str().unwrap().to_owned(),
                    file["size"].as_u64().unwrap(),
                    file["sha256"].as_str().unwrap().to_owned(),
                )
            })
            .collect();
        wanted.sort();
        assert_eq!(files, wanted, "{name}: files");
        let left: Vec<(String, String)> =
            made.plan.left.iter().map(|item| (item.path.clone(), item.reason.clone())).collect();
        let wanted: Vec<(String, String)> = expected["left"]
            .as_array()
            .unwrap()
            .iter()
            .map(|pair| (pair[0].as_str().unwrap().to_owned(), pair[1].as_str().unwrap().to_owned()))
            .collect();
        assert_eq!(left, wanted, "{name}: left");
        assert_eq!(made.plan.mac as u64, expected["mac"].as_u64().unwrap(), "{name}: mac");
        assert_eq!(made.plan.depth as u64, expected["depth"].as_u64().unwrap(), "{name}: depth");
        if let Some(without) = expected["withoutPassword"].as_str() {
            assert_eq!(extract(&bytes, None).err().as_deref(), Some(without), "{name}: no password");
        }
        if let Some(wrong) = expected["wrongPassword"].as_str() {
            assert_eq!(
                extract(&bytes, Some(b"not the password")).err().as_deref(),
                Some(wrong),
                "{name}: wrong password"
            );
        }
    }
}

#[test]
fn the_path_function_refuses_never_resolves() {
    for path in ["a/../b", "../x", "x/..", "/x", "\\x", "C:x", "c:", "\\\\s\\h\\x", "//s/h/x", "a\\..\\b"] {
        assert_eq!(entry_path(path), Err("unsafe-path"), "{path}");
    }
    assert_eq!(entry_path("notes/C:x.txt").unwrap(), ["notes", "C_x.txt"]);
    assert_eq!(entry_path("a\\b//./c").unwrap(), ["a", "b", "c"]);
    assert_eq!(entry_path(".../x").unwrap(), ["...", "x"]);
    // Leading dots stay (owner, 2026-11-29); trailing dots and spaces still go.
    assert_eq!(entry_path(".git/config").unwrap(), [".git", "config"]);
    assert_eq!(entry_path("..hidden").unwrap(), ["..hidden"]);
    assert_eq!(entry_path(".env. ").unwrap(), [".env"]);
    assert_eq!(entry_path(".con").unwrap(), ["._con"]);
    assert_eq!(entry_path(&format!("{}z", "a/".repeat(31))).unwrap().len(), 32);
    assert_eq!(entry_path(&format!("{}z", "a/".repeat(32))), Err("too-deep"));
    assert!(entry_path("./").unwrap().is_empty());
}

#[test]
fn numbering_keeps_a_name_within_255_bytes() {
    assert_eq!(numbered("a.txt", 2), "a (2).txt");
    assert_eq!(numbered("README", 3), "README (3)");
    assert_eq!(numbered(".x", 2), ".x (2)");
    let long = format!("{}.txt", "é".repeat(125));
    let out = numbered(&long, 12);
    assert!(out.len() <= 255 && out.ends_with(" (12).txt") && out.starts_with('é'));
}

fn entry(index: u32, path: &str) -> PlanEntry {
    PlanEntry {
        index,
        path: path.into(),
        directory: path.ends_with('/'),
        link: false,
        special: false,
        hidden: false,
        size: 10,
        packed: 10,
        offset: index as u64 * 100,
        support: "ok",
        locked: false,
        dos: 0,
        mtime: None,
    }
}

fn refusal(entries: &[PlanEntry], entry_max: u64) -> String {
    match plan_extraction(entries, entry_max) {
        Ok(_) => "planned".into(),
        Err(error) => code(error),
    }
}

#[test]
fn the_caps_hold_at_their_boundaries() {
    let many = |count: u32| (0..count).map(|i| entry(i, &format!("f{i}"))).collect::<Vec<_>>();
    assert_eq!(refusal(&many(10_000), EXTRACT_MAX_ENTRY_BYTES), "planned");
    assert_eq!(refusal(&many(10_001), EXTRACT_MAX_ENTRY_BYTES), "too-many-entries");
    let sized = |size: u64| vec![PlanEntry { size, packed: size, ..entry(0, "a") }];
    assert_eq!(refusal(&sized(256 * MIB), EXTRACT_MAX_ENTRY_BYTES), "planned");
    assert_eq!(refusal(&sized(256 * MIB + 1), EXTRACT_MAX_ENTRY_BYTES), "entry-too-large");
    // A phone's own, lower cap.
    assert_eq!(refusal(&sized(65 * MIB), 64 * MIB), "entry-too-large");
    let sixteen = |extra: bool| {
        let mut all: Vec<PlanEntry> = (0..16)
            .map(|i| PlanEntry { size: 256 * MIB, packed: 256 * MIB, ..entry(i, &format!("f{i}")) })
            .collect();
        if extra {
            all.push(PlanEntry { size: 1, packed: 1, ..entry(16, "one-more") });
        }
        all
    };
    assert_eq!(refusal(&sixteen(false), EXTRACT_MAX_ENTRY_BYTES), "planned");
    assert_eq!(refusal(&sixteen(true), EXTRACT_MAX_ENTRY_BYTES), "too-large");
    let ratio = |size: u64| vec![PlanEntry { size, packed: 10_000, ..entry(0, "a") }];
    assert_eq!(refusal(&ratio(2_000_000), EXTRACT_MAX_ENTRY_BYTES), "planned");
    assert_eq!(refusal(&ratio(2_000_001), EXTRACT_MAX_ENTRY_BYTES), "ratio");
    let deep =
        |count: u32| (0..count).map(|i| entry(i, &format!("{i}/{}f", "d/".repeat(9)))).collect::<Vec<_>>();
    assert_eq!(refusal(&deep(1_000), EXTRACT_MAX_ENTRY_BYTES), "planned");
    let mut over = deep(1_000);
    over.push(entry(1_000, "one/more"));
    assert_eq!(refusal(&over, EXTRACT_MAX_ENTRY_BYTES), "too-many-folders");
}

#[test]
fn names_in_a_folder_follow_the_web() {
    let paths =
        |entries: &[PlanEntry]| plan_paths(&plan_extraction(entries, EXTRACT_MAX_ENTRY_BYTES).unwrap());
    let (folders, mut files) = paths(&[entry(0, "same/inner.txt"), entry(1, "same")]);
    files.sort();
    assert_eq!(folders, ["same"]);
    assert_eq!(files, ["same (2)", "same/inner.txt"]);
    let (folders, mut files) =
        paths(&[entry(0, "Docs/a.txt"), entry(1, "docs/b.txt"), entry(2, "A.TXT"), entry(3, "a.txt")]);
    files.sort();
    assert_eq!(folders, ["Docs"]);
    assert_eq!(files, ["A.TXT", "Docs/a.txt", "Docs/b.txt", "a (2).txt"]);
    let (_, mut files) = paths(&[entry(0, "a.txt"), entry(1, "a.txt"), entry(2, "a (2).txt")]);
    files.sort();
    assert_eq!(files, ["a (2) (2).txt", "a (2).txt", "a.txt"]);
}

#[test]
fn ten_thousand_files_of_one_name_are_numbered_once_each() {
    let mut entries = vec![entry(0, "a (3).txt")];
    entries.extend((1..10_000).map(|i| entry(i, "a.txt")));
    let plan = plan_extraction(&entries, EXTRACT_MAX_ENTRY_BYTES).unwrap();
    let names: std::collections::HashSet<String> =
        plan.files.iter().map(|file| file.name.to_lowercase()).collect();
    assert_eq!(names.len(), 10_000);
    // One plain, 9,998 numbered from 2 to 10,000 with 3, taken already, skipped.
    for name in ["a.txt", "a (2).txt", "a (3).txt", "a (4).txt", "a (10000).txt"] {
        assert!(names.contains(name), "{name}");
    }
    assert!(!names.contains("a (10001).txt"));
}

#[test]
fn a_dotfile_is_numbered_after_its_leading_dots_into_a_name_the_path_function_makes() {
    let names =
        ["..hidden", "..hidden", "...", "...", ".gitignore", ".gitignore", ".env.local", ".env.local"];
    let entries: Vec<PlanEntry> = names.iter().enumerate().map(|(i, name)| entry(i as u32, name)).collect();
    let plan = plan_extraction(&entries, EXTRACT_MAX_ENTRY_BYTES).unwrap();
    let mut made: Vec<String> = plan.files.iter().map(|file| file.name.clone()).collect();
    made.sort();
    let mut wanted = vec![
        "..hidden",
        "..hidden (2)",
        "...",
        "...(2)",
        ".env (2).local",
        ".env.local",
        ".gitignore",
        ".gitignore (2)",
    ];
    wanted.sort();
    assert_eq!(made, wanted);
    // What the web's page holds a plan to: every name is one the path function makes from itself.
    for name in &made {
        assert_eq!(entry_path(name).unwrap(), std::slice::from_ref(name), "{name}");
    }
}

#[test]
fn the_phones_limits_follow_memory() {
    let gib = GIB;
    assert_eq!(
        extract_limits(2 * gib),
        ExtractLimits { entry_bytes: 128 * MIB, card_bytes: 512 * MIB, ..extract_limits(8 * gib) }
    );
    assert_eq!(extract_limits(8 * gib).entry_bytes, 256 * MIB);
    assert_eq!(extract_limits(8 * gib).card_bytes, gib);
    assert_eq!(extract_limits(512 * MIB).entry_bytes, 64 * MIB);
}

#[test]
fn a_session_extracts_a_planned_file_and_refuses_one_past_its_cap() {
    let bytes = std::fs::read(fixture_dir().join("extract-tree.zip")).unwrap();
    struct Local(Vec<u8>);
    impl super::super::archive::LocalSource for Local {
        fn size(&self) -> u64 {
            self.0.len() as u64
        }
        fn read_at(&self, offset: u64, length: u64) -> std::result::Result<Vec<u8>, crate::FetchError> {
            Ok(self.0.read_at(offset, length).unwrap())
        }
    }
    let control = RunControl::new(30_000, None);
    let session = ZipArchiveSession::open_local(Arc::new(Local(bytes)), control.clone()).unwrap();
    let plan = session.extraction_plan(EXTRACT_MAX_ENTRY_BYTES).unwrap();
    let first = &plan.files[0];
    let out = session.extract_file(first.index, EXTRACT_MAX_ENTRY_BYTES, control.clone()).unwrap();
    assert_eq!(out.len() as u64, first.size);
    // A cap below the entry's size refuses it before a byte is read.
    let refused = session.extract_file(first.index, first.size - 1, control.clone());
    assert_eq!(refused.err().map(code).as_deref(), Some("entry-too-large"));
    // A cancelled run reads nothing more.
    control.cancel();
    assert!(session.extract_file(first.index, EXTRACT_MAX_ENTRY_BYTES, control).is_err());
}
