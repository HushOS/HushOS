//! Compress against compress.json (the table the web is held to: apps/web/src/lib/compress/format.test.ts),
//! and round trips through the core's own extraction and through Python's zipfile.

use super::super::archive::{EntrySink, ZipArchiveSession};
use super::super::extract::plan_paths;
use super::*;
use crate::tools::tools::{LocalSource, RunControl};
use base64::Engine;
use sha2::{Digest, Sha256};
use std::path::PathBuf;

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../e2e/fixtures/archives")
}

fn table() -> serde_json::Value {
    serde_json::from_slice(&std::fs::read(fixture_dir().join("compress.json")).unwrap()).unwrap()
}

fn items_of(value: &serde_json::Value) -> Vec<CompressItem> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|item| CompressItem {
            parent: item["parent"].as_u64().map(|parent| parent as u32),
            name: item["name"].as_str().unwrap().into(),
            folder: item["folder"].as_bool().unwrap(),
            size: item["size"].as_u64().unwrap(),
            modified_millis: item["modifiedMillis"].as_i64(),
            offset_seconds: item["offsetSeconds"].as_i64().unwrap() as i32,
        })
        .collect()
}

fn code(error: ArchiveError) -> String {
    match error {
        ArchiveError::Refused { code } => code,
        ArchiveError::Failed { reason } => format!("failed: {reason}"),
    }
}

/* Every piece the sink was handed, in order. */
#[derive(Default)]
struct Collect(Mutex<Vec<Vec<u8>>>);
impl EntrySink for Collect {
    fn write(&self, chunk: Vec<u8>) -> std::result::Result<(), FetchError> {
        lock(&self.0).push(chunk);
        Ok(())
    }
}
impl Collect {
    fn bytes(&self) -> Vec<u8> {
        lock(&self.0).concat()
    }
    fn largest(&self) -> usize {
        lock(&self.0).iter().map(Vec::len).max().unwrap_or(0)
    }
}

fn file_reader(bytes: &[u8]) -> impl FnMut(u64, usize) -> Result<Vec<u8>> + '_ {
    move |offset, length| Ok(bytes[offset as usize..offset as usize + length].to_vec())
}

/* The whole zip for `items`, each file's bytes from `contents` (by item), through both passes. */
fn compose(
    items: Vec<CompressItem>,
    contents: &[Option<Vec<u8>>],
    keep: u64,
) -> (Vec<u8>, Arc<ZipComposer>, Vec<usize>) {
    let plan = compress_plan(items).unwrap();
    let composer = ZipComposer::of(plan.clone(), keep);
    let control = RunControl::new(30_000, None);
    for (index, entry) in plan.entries.iter().enumerate() {
        if entry.folder {
            continue;
        }
        let bytes = contents[entry.item as usize].clone().unwrap();
        composer.measure_with(index as u32, bytes.len() as u64, &mut file_reader(&bytes), &control).unwrap();
    }
    let length = composer.length().unwrap();
    let sink = Collect::default();
    let mut read_again = Vec::new();
    for (index, entry) in plan.entries.iter().enumerate() {
        let bytes = if entry.folder { Vec::new() } else { contents[entry.item as usize].clone().unwrap() };
        let mut read = file_reader(&bytes);
        if composer.needs_reading(index as u32) {
            read_again.push(index);
        }
        let reader = composer
            .needs_reading(index as u32)
            .then_some(&mut read as &mut dyn FnMut(u64, usize) -> Result<Vec<u8>>);
        composer.write_with(index as u32, reader, &sink, &control).unwrap();
    }
    composer.finish_with(&sink, &control).unwrap();
    let zip = sink.bytes();
    assert_eq!(zip.len() as u64, length, "the length the upload was begun at is the zip's");
    assert!(sink.largest() <= PIECE, "never more than a piece at a time");
    (zip, composer, read_again)
}

struct Local(Vec<u8>);
impl LocalSource for Local {
    fn size(&self) -> u64 {
        self.0.len() as u64
    }
    fn read_at(&self, offset: u64, length: u64) -> std::result::Result<Vec<u8>, FetchError> {
        let start = (offset as usize).min(self.0.len());
        let end = (start + length as usize).min(self.0.len());
        Ok(self.0[start..end].to_vec())
    }
}

/* What the core's own extraction makes of a zip: folders, and each file's path and bytes. */
fn extracted(zip: Vec<u8>) -> (Vec<String>, Vec<(String, Vec<u8>)>) {
    let control = RunControl::new(30_000, None);
    let session = ZipArchiveSession::open_local(Arc::new(Local(zip)), control.clone()).unwrap();
    let plan = session.extraction_plan().unwrap();
    assert!(plan.left.is_empty(), "nothing left out: {:?}", plan.left);
    let (folders, files) = plan_paths(&plan);
    let bytes = plan
        .files
        .iter()
        .zip(files)
        .map(|(file, path)| (path, session.extract_file(file.index, 256 * MIB, control.clone()).unwrap()))
        .collect();
    (folders, bytes)
}

/* Each central directory entry's name and method, read from the bytes. */
fn methods(zip: &[u8]) -> Vec<(String, u16)> {
    let end = zip.len() - 22;
    let count = u16::from_le_bytes([zip[end + 10], zip[end + 11]]) as usize;
    let mut at = u32::from_le_bytes(zip[end + 16..end + 20].try_into().unwrap()) as usize;
    let mut out = Vec::new();
    for _ in 0..count {
        assert_eq!(&zip[at..at + 4], &[0x50, 0x4b, 0x01, 0x02]);
        let method = u16::from_le_bytes([zip[at + 10], zip[at + 11]]);
        let name = u16::from_le_bytes([zip[at + 28], zip[at + 29]]) as usize;
        let extra = u16::from_le_bytes([zip[at + 30], zip[at + 31]]) as usize;
        out.push((String::from_utf8(zip[at + 46..at + 46 + name].to_vec()).unwrap(), method));
        at += 46 + name + extra;
    }
    out
}

/* Python's zipfile: testzip, then every file's SHA-256 and every name. None when python3 isn't here. */
fn python_reads(zip: &[u8]) -> Option<serde_json::Value> {
    let dir = std::env::temp_dir().join(format!("hushos-compress-{}", std::process::id()));
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join(format!("{:x}.zip", Sha256::digest(zip)));
    std::fs::write(&path, zip).ok()?;
    let script = "import hashlib,json,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps({i.filename:[i.compress_type,hashlib.sha256(z.read(i)).hexdigest()] for i in z.infolist()}))";
    let output = std::process::Command::new("python3").args(["-I", "-c", script]).arg(&path).output().ok()?;
    let _ = std::fs::remove_file(&path);
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    serde_json::from_slice(&output.stdout).ok()
}

fn hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[test]
fn every_shared_plan_makes_the_entries_the_table_says() {
    for case in table()["plans"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let result = compress_plan(items_of(&case["items"]));
        let outcome = case["outcome"].as_str().unwrap();
        if outcome != "ok" {
            assert_eq!(result.err().map(code).as_deref(), Some(outcome), "{name}");
            continue;
        }
        let plan = result.unwrap();
        let expected = case["entries"].as_array().unwrap();
        assert_eq!(plan.entries.len(), expected.len(), "{name}");
        for (entry, want) in plan.entries.iter().zip(expected) {
            assert_eq!(entry.path, want["path"].as_str().unwrap(), "{name}");
            assert_eq!(entry.folder, want["folder"].as_bool().unwrap(), "{name}: {}", entry.path);
            assert_eq!(entry.size, want["size"].as_u64().unwrap(), "{name}: {}", entry.path);
            assert_eq!(entry.stored, want["stored"].as_bool().unwrap(), "{name}: {}", entry.path);
            assert_eq!(entry.dos as u64, want["dos"].as_u64().unwrap(), "{name}: {}", entry.path);
            assert_eq!(entry.mtime.map(u64::from), want["mtime"].as_u64(), "{name}: {}", entry.path);
        }
        assert_eq!(plan.files as u64, case["files"].as_u64().unwrap(), "{name}");
        assert_eq!(plan.folders as u64, case["folders"].as_u64().unwrap(), "{name}");
        assert_eq!(plan.total, case["total"].as_u64().unwrap(), "{name}");
        assert_eq!(plan.most, case["most"].as_u64().unwrap(), "{name}");
    }
}

#[test]
fn a_zip_of_stored_entries_is_the_tables_byte_for_byte() {
    for case in table()["zips"].as_array().unwrap() {
        let contents: Vec<Option<Vec<u8>>> = case["contents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|content| {
                content.as_str().map(|text| base64::engine::general_purpose::STANDARD.decode(text).unwrap())
            })
            .collect();
        let (zip, _, _) = compose(items_of(&case["items"]), &contents, COMPRESS_KEEP_BYTES);
        let want =
            base64::engine::general_purpose::STANDARD.decode(case["base64"].as_str().unwrap()).unwrap();
        assert_eq!(zip.len() as u64, case["length"].as_u64().unwrap());
        assert_eq!(hex(&zip), case["sha256"].as_str().unwrap());
        assert_eq!(zip, want);
    }
}

#[test]
fn names_and_methods_by_name_are_the_tables() {
    let table = table();
    for case in table["names"].as_array().unwrap() {
        let items =
            case["items"].as_array().unwrap().iter().map(|name| name.as_str().unwrap().to_string()).collect();
        let folder = case["folder"].as_str().map(String::from);
        assert_eq!(compress_zip_name(items, folder), case["zip"].as_str().unwrap());
    }
    for (name, stored) in table["stores"].as_object().unwrap() {
        assert_eq!(compress_stores(name.clone()), stored.as_bool().unwrap(), "{name}");
    }
}

#[test]
fn the_caps_hold_at_their_boundaries() {
    let files = |count: u32| {
        (0..count).map(|i| CompressItem {
            parent: None,
            name: format!("{i}.txt"),
            folder: false,
            size: 0,
            modified_millis: None,
            offset_seconds: 0,
        })
    };
    assert!(compress_plan(files(10_000).collect()).is_ok());
    assert_eq!(compress_plan(files(10_001).collect()).err().map(code).as_deref(), Some("too-many-files"));
    let folders = |count: u32| {
        (0..count).map(|i| CompressItem {
            parent: None,
            name: format!("{i}"),
            folder: true,
            size: 0,
            modified_millis: None,
            offset_seconds: 0,
        })
    };
    assert!(compress_plan(folders(10_000).collect()).is_ok());
    assert_eq!(compress_plan(folders(10_001).collect()).err().map(code).as_deref(), Some("too-many-folders"));
}

/* make.ts's xorshift: bytes that look like nothing and don't deflate. */
fn noise(seed: u32, length: usize) -> Vec<u8> {
    let mut x = seed.max(1);
    (0..length)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            x as u8
        })
        .collect()
}

fn file(parent: Option<u32>, name: &str, size: usize) -> CompressItem {
    CompressItem {
        parent,
        name: name.into(),
        folder: false,
        size: size as u64,
        modified_millis: Some(1_717_236_000_000),
        offset_seconds: 0,
    }
}

fn folder(parent: Option<u32>, name: &str) -> CompressItem {
    CompressItem {
        parent,
        name: name.into(),
        folder: true,
        size: 0,
        modified_millis: None,
        offset_seconds: 0,
    }
}

#[test]
fn a_folder_of_mixed_files_round_trips_through_our_extract_and_pythons_zipfile() {
    let text = "HUSHOS-CANARY-ZIP-5b1e9c the same line again and again\n".repeat(4_000).into_bytes();
    // A JPEG by its name, though its bytes would deflate well: stored all the same.
    let photo = vec![b'a'; 50_000];
    let random = noise(7, 70_000);
    let items = vec![
        folder(None, "Mixed"),
        file(Some(0), "notes.txt", text.len()),
        file(Some(0), "photo.jpg", photo.len()),
        folder(Some(0), "empty"),
        folder(Some(0), "Ünïcode ✓"),
        file(Some(4), "noise.txt", random.len()),
        file(Some(4), "zero.md", 0),
    ];
    let contents =
        vec![None, Some(text.clone()), Some(photo.clone()), None, None, Some(random.clone()), Some(vec![])];
    let (zip, _, _) = compose(items, &contents, COMPRESS_KEEP_BYTES);
    assert!(zip.len() < text.len() + photo.len() + random.len(), "the text was deflated");
    let methods = methods(&zip);
    assert_eq!(
        methods,
        vec![
            ("Mixed/".into(), 0),
            ("Mixed/notes.txt".into(), 8),
            ("Mixed/photo.jpg".into(), 0),
            ("Mixed/empty/".into(), 0),
            ("Mixed/Ünïcode ✓/".into(), 0),
            // Deflating made it no smaller: stored after all.
            ("Mixed/Ünïcode ✓/noise.txt".into(), 0),
            ("Mixed/Ünïcode ✓/zero.md".into(), 0),
        ]
    );
    let (folders, files) = extracted(zip.clone());
    assert_eq!(folders, vec!["Mixed", "Mixed/empty", "Mixed/Ünïcode ✓"]);
    assert_eq!(
        files,
        vec![
            ("Mixed/notes.txt".to_string(), text.clone()),
            ("Mixed/photo.jpg".to_string(), photo.clone()),
            ("Mixed/Ünïcode ✓/noise.txt".to_string(), random.clone()),
            ("Mixed/Ünïcode ✓/zero.md".to_string(), vec![]),
        ]
    );
    if let Some(read) = python_reads(&zip) {
        assert_eq!(read["Mixed/notes.txt"], serde_json::json!([8, hex(&text)]));
        assert_eq!(read["Mixed/photo.jpg"], serde_json::json!([0, hex(&photo)]));
        assert_eq!(read["Mixed/Ünïcode ✓/noise.txt"], serde_json::json!([0, hex(&random)]));
        assert_eq!(read["Mixed/empty/"], serde_json::json!([0, hex(&[])]));
    }
}

#[test]
fn files_past_what_is_kept_are_read_again_and_come_out_the_same() {
    let a = "first file, deflated\n".repeat(30_000).into_bytes();
    let b = "second file, deflated too\n".repeat(30_000).into_bytes();
    let items = vec![file(None, "a.txt", a.len()), file(None, "b.txt", b.len())];
    let contents = vec![Some(a.clone()), Some(b.clone())];
    // Room to keep the first only: the second is read again by `write`.
    let (zip, _, read_again) = compose(items.clone(), &contents, a.len() as u64);
    assert_eq!(read_again, vec![1], "the second file was read again");
    let (kept, _, none) = compose(items, &contents, COMPRESS_KEEP_BYTES);
    assert!(none.is_empty());
    assert_eq!(zip, kept, "read again or kept, the same zip");
    let (_, files) = extracted(zip);
    assert_eq!(files, vec![("a.txt".to_string(), a), ("b.txt".to_string(), b)]);
}

#[test]
fn what_is_kept_is_bounded_and_needs_no_second_read() {
    let small = vec![1u8; 1000];
    let large = vec![2u8; 5000];
    let plan = compress_plan(vec![file(None, "small.txt", 1000), file(None, "large.txt", 5000)]).unwrap();
    let composer = ZipComposer::of(plan, 4000);
    let control = RunControl::new(30_000, None);
    composer.measure_with(0, 1000, &mut file_reader(&small), &control).unwrap();
    composer.measure_with(1, 5000, &mut file_reader(&large), &control).unwrap();
    assert!(!composer.needs_reading(0), "the small file was kept");
    assert!(composer.needs_reading(1), "the large one would pass what may be kept");
    assert_eq!(composer.state.lock().unwrap().kept_bytes, 1000);
    composer.close_composer();
    assert!(composer.state.lock().unwrap().kept.iter().all(Option::is_none), "closing lets go of it");
    assert!(composer.length().is_err());
}

#[test]
fn a_file_that_comes_out_different_the_second_time_fails_before_the_zip_is_whole() {
    let first = "the bytes measured\n".repeat(5_000).into_bytes();
    let mut second = first.clone();
    second[40_000] ^= 1;
    let plan = compress_plan(vec![file(None, "a.txt", first.len())]).unwrap();
    let composer = ZipComposer::of(plan, 0);
    let control = RunControl::new(30_000, None);
    composer.measure_with(0, first.len() as u64, &mut file_reader(&first), &control).unwrap();
    let length = composer.length().unwrap();
    let sink = Collect::default();
    let error = composer.write_with(0, Some(&mut file_reader(&second)), &sink, &control).unwrap_err();
    assert_eq!(code(error), "changed");
    assert!((sink.bytes().len() as u64) < length, "the upload never gets the zip's length");
    // Nor can the directory be written after it.
    assert!(composer.finish_with(&sink, &control).is_err());

    // A stored file one byte longer the second time: refused at the byte past what was measured.
    let plan = compress_plan(vec![file(None, "a.jpg", 10)]).unwrap();
    let composer = ZipComposer::of(plan, 0);
    composer.measure_with(0, 10, &mut file_reader(&[7u8; 10]), &control).unwrap();
    assert_eq!(
        composer.measure_with(0, 10, &mut file_reader(&[7u8; 10]), &control).err().map(code).as_deref(),
        Some("damaged")
    );
    composer.length().unwrap();
    let longer = [8u8; 11];
    let sink = Collect::default();
    let mut read =
        |offset: u64, length: usize| Ok(longer[offset as usize..offset as usize + length + 1].to_vec());
    assert_eq!(
        composer.write_with(0, Some(&mut read), &sink, &control).err().map(code).as_deref(),
        Some("changed")
    );
}

#[test]
fn a_stored_file_of_the_same_size_with_one_byte_changed_fails_by_its_crc() {
    let first = vec![7u8; 40_000];
    let mut second = first.clone();
    second[20_000] = 8;
    let plan = compress_plan(vec![file(None, "a.jpg", first.len())]).unwrap();
    let composer = ZipComposer::of(plan, 0);
    let control = RunControl::new(30_000, None);
    composer.measure_with(0, first.len() as u64, &mut file_reader(&first), &control).unwrap();
    let length = composer.length().unwrap();
    let sink = Collect::default();
    let error = composer.write_with(0, Some(&mut file_reader(&second)), &sink, &control).unwrap_err();
    assert_eq!(code(error), "changed");
    assert!((sink.bytes().len() as u64) < length);
}

#[test]
fn a_reader_of_another_size_is_refused() {
    let plan = compress_plan(vec![file(None, "a.txt", 10)]).unwrap();
    let composer = ZipComposer::of(plan, COMPRESS_KEEP_BYTES);
    let control = RunControl::new(30_000, None);
    let bytes = [1u8; 11];
    assert_eq!(
        composer.measure_with(0, 11, &mut file_reader(&bytes), &control).err().map(code).as_deref(),
        Some("changed")
    );
}

#[test]
fn entries_go_in_order_and_the_directory_only_after_the_last() {
    let plan = compress_plan(vec![file(None, "a.txt", 3), file(None, "b.txt", 3)]).unwrap();
    let composer = ZipComposer::of(plan, COMPRESS_KEEP_BYTES);
    let control = RunControl::new(30_000, None);
    let sink = Collect::default();
    composer.measure_with(0, 3, &mut file_reader(b"abc"), &control).unwrap();
    assert!(composer.length().is_err(), "not every file is measured");
    composer.measure_with(1, 3, &mut file_reader(b"def"), &control).unwrap();
    composer.length().unwrap();
    assert!(composer.write_with(1, None, &sink, &control).is_err(), "out of order");
    composer.write_with(0, None, &sink, &control).unwrap();
    assert!(composer.finish_with(&sink, &control).is_err(), "before the last entry");
}

#[test]
fn a_cancel_ends_the_write_at_its_next_piece() {
    let big = noise(3, 3 * PIECE);
    let plan = compress_plan(vec![file(None, "big.mp4", big.len())]).unwrap();
    let composer = ZipComposer::of(plan, 0);
    let control = RunControl::new(30_000, None);
    composer.measure_with(0, big.len() as u64, &mut file_reader(&big), &control).unwrap();
    let length = composer.length().unwrap();
    struct Cancelling(Arc<RunControl>, Mutex<usize>);
    impl EntrySink for Cancelling {
        fn write(&self, _: Vec<u8>) -> std::result::Result<(), FetchError> {
            let mut pieces = lock(&self.1);
            *pieces += 1;
            if *pieces == 1 {
                self.0.cancel();
            }
            Ok(())
        }
    }
    let sink = Cancelling(control.clone(), Mutex::new(0));
    assert!(composer.write_with(0, Some(&mut file_reader(&big)), &sink, &control).is_err());
    assert_eq!(*lock(&sink.1), 1, "nothing after the cancel");
    assert!((PIECE as u64) < length);
}

#[test]
fn a_file_past_what_is_kept_streams_a_piece_at_a_time_byte_exact() {
    // 80 MiB, past the 64 MiB kept: stored by its name, read twice, handed over a MiB at a time.
    let mib = 80usize;
    let mut big = Vec::with_capacity(mib * PIECE);
    for n in 0..mib {
        let mut block = noise(11, 4096).repeat(256);
        block[..4].copy_from_slice(&(n as u32).to_be_bytes());
        big.extend_from_slice(&block);
    }
    let items = vec![folder(None, "Big"), file(Some(0), "film.mov", big.len()), file(Some(0), "note.txt", 5)];
    let contents = vec![None, Some(big.clone()), Some(b"hello".to_vec())];
    let (zip, composer, read_again) = compose(items, &contents, COMPRESS_KEEP_BYTES);
    assert_eq!(read_again, vec![1], "the film was read again, not kept");
    assert_eq!(composer.state.lock().unwrap().kept_bytes, 5, "only the small file was kept");
    let (_, files) = extracted(zip);
    assert_eq!(hex(&files[0].1), hex(&big));
    assert_eq!(files[1].1, b"hello");
}

#[test]
fn dos_times_at_their_edges() {
    assert_eq!(dos_time(None, 0), (1 << 5 | 1) << 16);
    // 2107-12-31T23:59:59Z, the last MS-DOS time, and a second after it.
    assert_eq!(
        dos_time(Some(4_354_819_199_000), 0),
        (127 << 9 | 12 << 5 | 31) << 16 | (23 << 11 | 59 << 5 | 29)
    );
    assert_eq!(
        dos_time(Some(4_354_819_200_000), 0),
        (127 << 9 | 12 << 5 | 31) << 16 | (23 << 11 | 59 << 5 | 29)
    );
    // 1980-01-01T00:00:00 local, an hour behind UTC.
    assert_eq!(dos_time(Some(315_536_400_000), -3600), (1 << 5 | 1) << 16);
    // A leap day.
    assert_eq!(dos_time(Some(951_782_400_000), 0), ((2000 - 1980) << 9 | 2 << 5 | 29) << 16);
}

#[test]
fn a_file_deflating_past_the_readers_ratio_is_stored_so_our_own_extraction_opens_the_zip() {
    // 2 MiB of one byte deflates by about 1000:1; the readers refuse more than 200:1 past 1 MiB.
    let zeros = vec![0u8; 2 * PIECE];
    let text: Vec<u8> = (0..60_000)
        .flat_map(|i| format!("line {i}, deflating well but not past 200:1\n").into_bytes())
        .collect();
    let items = vec![file(None, "zeros.txt", zeros.len()), file(None, "text.txt", text.len())];
    let (zip, _, _) = compose(items, &[Some(zeros.clone()), Some(text.clone())], COMPRESS_KEEP_BYTES);
    assert_eq!(methods(&zip), vec![("zeros.txt".into(), 0), ("text.txt".into(), 8)]);
    let (_, files) = extracted(zip);
    assert_eq!(files, vec![("zeros.txt".to_string(), zeros), ("text.txt".to_string(), text)]);
}

#[test]
fn a_central_directory_past_what_the_readers_take_is_refused_while_planning() {
    // Twenty folders of 200-character names, then files deep inside: each directory entry is about
    // 4 KB, so 4,200 of them pass the readers' 16 MiB though the files are few and empty.
    let mut items: Vec<CompressItem> = Vec::new();
    for depth in 0..20u32 {
        items.push(folder(depth.checked_sub(1), &format!("{depth:02}{}", "d".repeat(198))));
    }
    let deep = |count: u32| {
        let mut all = items.clone();
        all.extend((0..count).map(|i| CompressItem {
            parent: Some(19),
            name: format!("{i:05}.txt"),
            folder: false,
            size: 0,
            modified_millis: None,
            offset_seconds: 0,
        }));
        all
    };
    assert!(compress_plan(deep(4_000)).is_ok());
    assert_eq!(compress_plan(deep(4_200)).err().map(code).as_deref(), Some("directory-too-large"));
}

#[test]
fn an_edited_name_is_held_to_drives_rules() {
    assert!(compress_name_valid("Trip.zip".into()));
    assert!(compress_name_valid("é".repeat(255)));
    assert!(!compress_name_valid("é".repeat(256)));
    for bad in ["", ".", "..", "a/b.zip", "a\u{0007}.zip", "a\u{0085}.zip"] {
        assert!(!compress_name_valid(bad.into()), "{bad:?}");
    }
}

#[test]
fn ten_thousand_entries_of_files_and_folders_together_open_in_our_extraction_and_no_more_are_planned() {
    // 100 folders of 99 files each: 10,000 entries, every folder one of them.
    let mut items: Vec<CompressItem> = Vec::new();
    for f in 0..100u32 {
        let at = items.len() as u32;
        items.push(folder(None, &format!("d{f}")));
        items.extend((0..99).map(|i| file(Some(at), &format!("{i}.txt"), 0)));
    }
    let contents: Vec<Option<Vec<u8>>> = items.iter().map(|item| (!item.folder).then(Vec::new)).collect();
    let (zip, _, _) = compose(items.clone(), &contents, COMPRESS_KEEP_BYTES);
    let (folders, files) = extracted(zip);
    assert_eq!(folders.len() + files.len(), 10_000);
    // One more file is an entry our extraction would refuse the whole zip for.
    items.push(file(Some(0), "one more.txt", 0));
    assert_eq!(compress_plan(items).err().map(code).as_deref(), Some("too-many-items"));
}
