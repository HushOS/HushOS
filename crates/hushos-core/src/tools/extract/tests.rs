//! Extraction against the fixtures in e2e/fixtures/archives and their extract.json, the table the
//! web is held to (apps/web/src/lib/extract/fixtures.test.ts): the same folders and files made, the
//! same bytes by SHA-256, the same entries left out, or the same refusal. The committed fixtures
//! are read from disk; the large ones are written here, as make.ts writes them.

use super::super::archive::tests::{deflated_text, deflated_zeros, large, stored, write_zip, Spec};
use super::super::archive::{EntrySink, LocalSource, RangeRead, ZipArchiveSession};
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
        // make.ts's: 300 MiB of one 4 KiB pattern, past what is held, and a small file beside it.
        "extract-stream.zip" => {
            let (packed, crc) = deflated_blocks(&pattern(), 300);
            write_zip(
                &[
                    Spec {
                        name: "big/stream.bin".into(),
                        method: 8,
                        packed,
                        size: 300 * MIB,
                        crc,
                        zip64: false,
                        comment: vec![],
                    },
                    deflated_text(
                        "small.txt",
                        "Beside a file too large to hold.\nHUSHOS-CANARY-ZIP-5b1e9c\n",
                    ),
                ],
                false,
            )
        }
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

/*
 * What extracting `bytes` makes, or the code it stops with: the phones' steps, in their order. A
 * file is held whole up to `hold`, and streamed past it a piece at a time, as the phones do.
 */
fn extract(bytes: &[u8], password: Option<&[u8]>) -> Result<Made, String> {
    extract_holding(bytes, password, EXTRACT_HOLD_BYTES, EXTRACT_PIECE_BYTES)
}

fn extract_holding(bytes: &[u8], password: Option<&[u8]>, hold: u64, piece: usize) -> Result<Made, String> {
    let source: Vec<u8> = bytes.to_vec();
    let zip = Zip::open(&source).map_err(code)?;
    let plan = zip.extraction_plan().map_err(code)?;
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
        let used = held.as_deref().map(Vec::as_slice);
        if file.size <= hold {
            let out = zip.extract(&source, file.index, hold, used).map_err(code)?;
            files.push((path, out.len() as u64, hex(&Sha256::digest(&out))));
            continue;
        }
        let mut digest = Sha256::new();
        let mut size = 0u64;
        zip.extract_to(&source, file.index, used, piece, &mut |bytes| {
            size += bytes.len() as u64;
            digest.update(&bytes);
            Ok(())
        })
        .map_err(code)?;
        files.push((path, size, hex(&digest.finalize())));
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
            let plan = zip.extraction_plan().unwrap();
            assert!(plan.total > 2 * GIB && plan.total <= 4 * GIB, "{name}");
            continue;
        }
        // Streamed (in seven-byte pieces) the same as held: the same files, the same refusal. Only
        // where little is declared: the streamed fixture's 300 MiB would be 45 million pieces.
        let declared =
            Zip::open(&bytes).ok().and_then(|zip| zip.extraction_plan().ok()).map(|plan| plan.total);
        if declared.is_none_or(|total| total <= 16 * MIB) {
            assert_eq!(
                extract_holding(&bytes, password, 0, 7).map(|made| made.files),
                extract(&bytes, password).map(|made| made.files),
                "{name}: streamed"
            );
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

fn refusal(entries: &[PlanEntry]) -> String {
    match plan_extraction(entries) {
        Ok(_) => "planned".into(),
        Err(error) => code(error),
    }
}

#[test]
fn the_caps_hold_at_their_boundaries() {
    let many = |count: u32| (0..count).map(|i| entry(i, &format!("f{i}"))).collect::<Vec<_>>();
    assert_eq!(refusal(&many(10_000)), "planned");
    assert_eq!(refusal(&many(10_001)), "too-many-entries");
    // No cap on one entry: past what is held, it streams. Only the total holds it.
    let sized = |size: u64| vec![PlanEntry { size, packed: size, ..entry(0, "a") }];
    assert_eq!(refusal(&sized(256 * MIB + 1)), "planned");
    assert_eq!(refusal(&sized(4 * GIB)), "planned");
    assert_eq!(refusal(&sized(4 * GIB + 1)), "too-large");
    let sixteen = |extra: bool| {
        let mut all: Vec<PlanEntry> = (0..16)
            .map(|i| PlanEntry { size: 256 * MIB, packed: 256 * MIB, ..entry(i, &format!("f{i}")) })
            .collect();
        if extra {
            all.push(PlanEntry { size: 1, packed: 1, ..entry(16, "one-more") });
        }
        all
    };
    assert_eq!(refusal(&sixteen(false)), "planned");
    assert_eq!(refusal(&sixteen(true)), "too-large");
    let ratio = |size: u64| vec![PlanEntry { size, packed: 10_000, ..entry(0, "a") }];
    assert_eq!(refusal(&ratio(2_000_000)), "planned");
    assert_eq!(refusal(&ratio(2_000_001)), "ratio");
    let deep =
        |count: u32| (0..count).map(|i| entry(i, &format!("{i}/{}f", "d/".repeat(9)))).collect::<Vec<_>>();
    assert_eq!(refusal(&deep(1_000)), "planned");
    let mut over = deep(1_000);
    over.push(entry(1_000, "one/more"));
    assert_eq!(refusal(&over), "too-many-folders");
}

#[test]
fn names_in_a_folder_follow_the_web() {
    let paths = |entries: &[PlanEntry]| plan_paths(&plan_extraction(entries).unwrap());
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
    let plan = plan_extraction(&entries).unwrap();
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
    let plan = plan_extraction(&entries).unwrap();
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
        ExtractLimits { hold_bytes: 128 * MIB, card_bytes: 512 * MIB, ..extract_limits(8 * gib) }
    );
    assert_eq!(extract_limits(8 * gib).hold_bytes, 256 * MIB);
    assert_eq!(extract_limits(8 * gib).card_bytes, gib);
    assert_eq!(extract_limits(512 * MIB).hold_bytes, 64 * MIB);
}

struct Local(Vec<u8>);
impl LocalSource for Local {
    fn size(&self) -> u64 {
        self.0.len() as u64
    }
    fn read_at(&self, offset: u64, length: u64) -> std::result::Result<Vec<u8>, crate::FetchError> {
        Ok(self.0.read_at(offset, length).unwrap())
    }
}

fn session_of(bytes: Vec<u8>) -> (Arc<ZipArchiveSession>, Arc<RunControl>) {
    let control = RunControl::new(30_000, None);
    (ZipArchiveSession::open_local(Arc::new(Local(bytes)), control.clone()).unwrap(), control)
}

#[test]
fn a_session_extracts_a_planned_file_and_refuses_to_hold_one_past_its_cap() {
    let bytes = std::fs::read(fixture_dir().join("extract-tree.zip")).unwrap();
    let (session, control) = session_of(bytes);
    let plan = session.extraction_plan().unwrap();
    let first = &plan.files[0];
    let out = session.extract_file(first.index, EXTRACT_HOLD_BYTES, control.clone()).unwrap();
    assert_eq!(out.len() as u64, first.size);
    // A cap below the entry's size refuses to hold it before a byte is read: it streams instead.
    let refused = session.extract_file(first.index, first.size - 1, control.clone());
    assert_eq!(refused.err().map(code).as_deref(), Some("entry-too-large"));
    // A cancelled run reads nothing more.
    control.cancel();
    assert!(session.extract_file(first.index, EXTRACT_HOLD_BYTES, control).is_err());
}

/* What a streamed entry handed the app: every piece, in order. */
#[derive(Default)]
struct Pieces(std::sync::Mutex<Vec<Vec<u8>>>);
impl EntrySink for Pieces {
    fn write(&self, chunk: Vec<u8>) -> std::result::Result<(), crate::FetchError> {
        self.0.lock().unwrap().push(chunk);
        Ok(())
    }
}
impl Pieces {
    fn bytes(&self) -> u64 {
        self.0.lock().unwrap().iter().map(|piece| piece.len() as u64).sum()
    }
}

/* `block` repeated `mib` times, deflated a MiB at a time (as deflated_zeros does), with its CRC. */
fn deflated_blocks(block: &[u8], mib: u64) -> (Vec<u8>, u32) {
    assert_eq!(block.len() as u64, MIB);
    let mut compressor = flate2::Compress::new(flate2::Compression::best(), false);
    let mut one = Vec::with_capacity(block.len());
    compressor.compress_vec(block, &mut one, flate2::FlushCompress::Full).unwrap();
    let mut out = Vec::with_capacity(one.len() * mib as usize + 2);
    for _ in 0..mib {
        out.extend_from_slice(&one);
    }
    out.extend_from_slice(&[0x03, 0x00]);
    let mut unit = crc32fast::Hasher::new();
    unit.update(block);
    let mut total = crc32fast::Hasher::new();
    for _ in 0..mib {
        total.combine(&unit);
    }
    (out, total.finalize())
}

/*
 * make.ts's streamed MiB, deflating about 70:1: 4 KiB that look like nothing, over and over (under the
 * plan's 200:1), the fixtures' canary at its head.
 */
fn pattern() -> Vec<u8> {
    let mut block = fixed(77, 4096).repeat(256);
    let canary = b"HUSHOS-CANARY-ZIP-5b1e9c";
    block[..canary.len()].copy_from_slice(canary);
    block
}

fn deflated_entry(name: &str, packed: Vec<u8>, size: u64, crc: u32) -> Vec<u8> {
    write_zip(
        &[Spec { name: name.into(), method: 8, packed, size, crc, zip64: false, comment: vec![] }],
        false,
    )
}

#[test]
fn an_entry_past_the_old_cap_streams_byte_exact_a_mib_at_a_time() {
    let block = pattern();
    let mib = 300;
    let (packed, crc) = deflated_blocks(&block, mib);
    let size = mib * MIB;
    assert!(size > EXTRACT_HOLD_BYTES && size <= 200 * packed.len() as u64);
    let (session, control) = session_of(deflated_entry("big.bin", packed, size, crc));
    // Planned, never refused for its size.
    let plan = session.extraction_plan().unwrap();
    assert_eq!(plan.files.len(), 1);
    assert_eq!(plan.files[0].size, size);
    // Held, it is refused; streamed, it comes whole, each byte where the archive has it.
    let held = session.extract_file(plan.files[0].index, EXTRACT_HOLD_BYTES, control.clone());
    assert_eq!(held.err().map(code).as_deref(), Some("entry-too-large"));
    struct Checked {
        block: Vec<u8>,
        at: std::sync::Mutex<(u64, usize)>,
    }
    impl EntrySink for Checked {
        fn write(&self, chunk: Vec<u8>) -> std::result::Result<(), crate::FetchError> {
            let mut at = self.at.lock().unwrap();
            let start = (at.0 % MIB) as usize;
            // A piece is never longer than a MiB, so it spans at most the end of one block and the start of the next.
            let first = (self.block.len() - start).min(chunk.len());
            assert_eq!(&chunk[..first], &self.block[start..start + first], "at {}", at.0);
            assert_eq!(&chunk[first..], &self.block[..chunk.len() - first], "at {}", at.0);
            at.0 += chunk.len() as u64;
            at.1 += 1;
            assert!(chunk.len() as u64 == MIB || at.0 == 300 * MIB, "a short piece before the end");
            Ok(())
        }
    }
    let sink = Arc::new(Checked { block, at: std::sync::Mutex::new((0, 0)) });
    session.extract_file_to(plan.files[0].index, sink.clone(), control).unwrap();
    assert_eq!(*sink.at.lock().unwrap(), (size, 300));
}

#[test]
fn a_streamed_entry_that_lies_about_its_size_or_crc_never_hands_over_its_bytes_whole() {
    // Three MiB and a half: three whole pieces and a last one.
    let data = fixed(5, 3 * MIB as usize + MIB as usize / 2);
    let mut encoder = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
    std::io::Write::write_all(&mut encoder, &data).unwrap();
    let packed = encoder.finish().unwrap();
    let crc = crc32fast::hash(&data);
    let real = data.len() as u64;
    let cases: [(&str, u64, u32, &str); 4] = [
        // As it is: streamed whole.
        ("true.bin", real, crc, "ok"),
        // Declaring fewer bytes than the stream holds: refused at the byte past them.
        ("long.bin", 3 * MIB, crc, "size"),
        // Declaring more than it holds: the stream ends short.
        ("short.bin", real + 1, crc, "short"),
        // The right size, the wrong CRC: found at the end, after every byte came.
        ("crc.bin", real, crc ^ 1, "crc"),
    ];
    for (name, declared, crc, outcome) in cases {
        let (session, control) = session_of(deflated_entry(name, packed.clone(), declared, crc));
        let plan = session.extraction_plan().unwrap();
        let sink = Arc::new(Pieces::default());
        let result = session.extract_file_to(plan.files[0].index, sink.clone(), control);
        if outcome == "ok" {
            result.unwrap();
            assert_eq!(sink.0.lock().unwrap().concat(), data, "{name}");
            continue;
        }
        assert_eq!(result.err().map(code).as_deref(), Some(outcome), "{name}");
        // Never the declared bytes in full: an upload of it can't complete.
        assert!(sink.bytes() < declared, "{name}: {} of {declared} handed over", sink.bytes());
        // What it did hand over is the entry's own, in order: nothing past the declared size.
        let handed = sink.0.lock().unwrap().concat();
        assert_eq!(&handed[..], &data[..handed.len()], "{name}");
    }
}
