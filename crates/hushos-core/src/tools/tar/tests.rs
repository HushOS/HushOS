//! tar and tar.gz against the fixtures in e2e/fixtures/archives/tar and their tar.json, the table
//! the web is held to (apps/web/src/lib/archives/tar-archive.test.ts, lib/extract/tar.test.ts):
//! the same list, the same bytes by SHA-256, the same entries left out, the same refusals. The
//! committed fixtures are read from disk; the large ones are written here (the Rust job in CI has
//! no Bun), each checked for what it claims before it is used.

use super::super::archive::{ArchiveError, EntrySink, LocalSource, Zip, ZipArchiveSession};
use super::super::extract::{plan_paths, EXTRACT_HOLD_BYTES, EXTRACT_PIECE_BYTES};
use super::super::tools::{FetchError, RunControl};
use super::*;
use sha2::{Digest, Sha256};
use std::io::Write as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

const CANARY: &str = "HUSHOS-CANARY-TAR-7c2d41";

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../e2e/fixtures/archives/tar")
}

fn table() -> serde_json::Value {
    serde_json::from_slice(&std::fs::read(fixture_dir().join("tar.json")).unwrap()).unwrap()
}

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(fixture_dir().join(name)).unwrap()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn code<T>(result: Result<T>) -> String {
    match result {
        Err(ArchiveError::Refused { code }) => code,
        Err(error) => panic!("failed underneath: {error:?}"),
        Ok(_) => panic!("not refused"),
    }
}

/* Bytes by range, counting what is read. */
struct Counted {
    bytes: Vec<u8>,
    read: AtomicU64,
}

impl Counted {
    fn new(bytes: Vec<u8>) -> Self {
        Counted { bytes, read: AtomicU64::new(0) }
    }
}

impl RangeRead for Counted {
    fn size(&self) -> u64 {
        self.bytes.len() as u64
    }
    fn read_at(&self, offset: u64, length: u64) -> Result<Vec<u8>> {
        let out = self.bytes.read_at(offset, length)?;
        self.read.fetch_add(out.len() as u64, Ordering::SeqCst);
        Ok(out)
    }
}

// ---------------------------------------------------------------------------
// A minimal writer for the large fixtures (the same layout make-tar.ts writes)
// ---------------------------------------------------------------------------

fn header(name: &str, kind: u8, size: u64, base256: bool) -> Vec<u8> {
    let mut out = vec![0u8; 512];
    out[..name.len()].copy_from_slice(name.as_bytes());
    let octal = |value: u64, width: usize| format!("{value:0w$o}\0", w = width - 1).into_bytes();
    out[100..108].copy_from_slice(&octal(0o644, 8));
    out[108..116].copy_from_slice(&octal(1000, 8));
    out[116..124].copy_from_slice(&octal(1000, 8));
    if base256 {
        out[124] = 0x80;
        let mut value = size;
        for i in (125..136).rev() {
            out[i] = value as u8;
            value >>= 8;
        }
    } else {
        out[124..136].copy_from_slice(&octal(size, 12));
    }
    out[136..148].copy_from_slice(&octal(1_793_716_200, 12));
    out[156] = kind;
    out[257..265].copy_from_slice(b"ustar\x0000");
    out[148..156].fill(b' ');
    let sum: u32 = out.iter().map(|&byte| byte as u32).sum();
    out[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    out
}

fn pad(out: &mut Vec<u8>) {
    out.resize(round_up(out.len() as u64) as usize, 0);
}

fn tar_file(out: &mut Vec<u8>, name: &str, data: &[u8]) {
    out.extend_from_slice(&header(name, b'0', data.len() as u64, false));
    out.extend_from_slice(data);
    pad(out);
}

fn end(out: &mut Vec<u8>) {
    out.extend_from_slice(&[0u8; 1024]);
}

fn gzip(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
    encoder.write_all(bytes).unwrap();
    encoder.finish().unwrap()
}

/* make-tar.ts's xorshift. */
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

const STREAMED_MIB: u64 = 300;

/* make-tar.ts's streamedBlock: MiB `n`, numbered at the head of each 4 KiB. */
fn streamed_block(n: u32) -> Vec<u8> {
    let seed = fixed(77, 4096);
    let mut block = vec![0u8; MIB as usize];
    for at in (0..MIB as usize).step_by(4096) {
        block[at..at + 4096].copy_from_slice(&seed);
        let mut x = n.wrapping_mul(256).wrapping_add((at / 4096) as u32).wrapping_add(1);
        for k in 0..16 {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            block[at + 4 * k..at + 4 * k + 4].copy_from_slice(&x.to_be_bytes());
        }
    }
    block[..CANARY.len()].copy_from_slice(CANARY.as_bytes());
    block[CANARY.len()..CANARY.len() + 4].copy_from_slice(&n.to_be_bytes());
    block
}

/* stream.tar: a 300 MiB file past what is held, and a small one; and the big one's SHA-256. */
fn stream_tar() -> (Vec<u8>, String) {
    let mut out = header("big/", b'5', 0, false);
    out.extend_from_slice(&header("big/stream.bin", b'0', STREAMED_MIB * MIB, false));
    let mut digest = Sha256::new();
    for n in 0..STREAMED_MIB as u32 {
        let block = streamed_block(n);
        digest.update(&block);
        out.extend_from_slice(&block);
    }
    tar_file(&mut out, "small.txt", format!("Beside a file too large to hold.\n{CANARY}\n").as_bytes());
    end(&mut out);
    (out, hex(&digest.finalize()))
}

/* One gzip member around a raw deflate stream. */
fn member(raw: &[u8], crc: u32, length: u64) -> Vec<u8> {
    let mut out = vec![0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 2, 3];
    out.extend_from_slice(raw);
    out.extend_from_slice(&crc.to_le_bytes());
    out.extend_from_slice(&(length as u32).to_le_bytes());
    out
}

/* make-tar.ts's bomb: a header declaring 40 GiB, then 1 GiB of zeros as one member, forty times. */
fn bomb_40g() -> Vec<u8> {
    let (raw, crc) = super::super::archive::tests::deflated_zeros(1024);
    let zeros = member(&raw, crc, 1024 * MIB);
    let mut out = gzip(&header("zeros.bin", b'0', 40 * 1024 * MIB, true));
    for _ in 0..40 {
        out.extend_from_slice(&zeros);
    }
    out.extend_from_slice(&gzip(&[0u8; 1024]));
    out
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

#[test]
fn every_fixture_lists_as_tar_json_says() {
    let table = table();
    for (name, expected) in table["fixtures"].as_object().unwrap() {
        let source = fixture(name);
        let opened = Zip::open_tar(&source);
        let Some(list) = expected["list"].as_array() else {
            assert_eq!(code(opened), expected["list"]["refused"].as_str().unwrap(), "{name}");
            continue;
        };
        let zip = opened.unwrap_or_else(|error| panic!("{name}: {error:?}"));
        let listing = zip.listing().unwrap();
        // The list keeps the paths (list_entries moves them out of the records).
        let mut listed = listing.listed.clone();
        listed.sort_by_key(|item| item.index);
        assert_eq!(listed.len(), listing.entries.len(), "{name}");
        let kinds: Vec<(String, &str)> = listed
            .iter()
            .map(|item| (item.path.clone(), kind_of(&listing.entries[item.index as usize]).code()))
            .collect();
        let wanted: Vec<(String, &str)> = list
            .iter()
            .map(|item| (item["path"].as_str().unwrap().to_owned(), item["kind"].as_str().unwrap()))
            .collect();
        assert_eq!(kinds, wanted, "{name}");
        assert_eq!(zip.hidden() as u64, expected["hidden"].as_u64().unwrap(), "{name}: hidden");
        let gzipped = name.ends_with(".gz");
        for (index, item) in list.iter().enumerate() {
            let entry = &listing.entries[index];
            let listed = &listed[index];
            let path = &listed.path;
            if let Some(size) = item["size"].as_u64() {
                assert_eq!(entry.size, size, "{name}: {path}");
            }
            // An entry of a tar.gz has no range: never stored, and the whole archive is what it reads.
            if gzipped {
                assert!(!listed.stored && listed.packed == source.len() as u64, "{name}: {path}");
            } else if item["kind"] == "file" {
                assert!(listed.stored, "{name}: {path}");
            }
            match item["kind"].as_str().unwrap() {
                "link" => assert_eq!(code(zip.preview(&source, index as u32, u64::MAX, None)), "link"),
                "unsupported" => {
                    assert_eq!(code(zip.download(&source, index as u32, None, &mut |_| Ok(()))), "method")
                }
                "file" => {
                    let Some(sha) = item["sha256"].as_str() else { continue };
                    let mut digest = Sha256::new();
                    zip.download(&source, index as u32, None, &mut |piece| {
                        digest.update(piece);
                        Ok(())
                    })
                    .unwrap();
                    assert_eq!(hex(&digest.finalize()), sha, "{name}: {path}");
                    if !listed.nested {
                        let bytes = zip.preview(&source, index as u32, u64::MAX, None).unwrap();
                        assert_eq!(hex(&Sha256::digest(&bytes)), sha, "{name}: {path}");
                    }
                }
                _ => {}
            }
        }
    }
}

/* What extracting `bytes` makes, as the phones do it: held up to `hold`, streamed past it. */
fn extract(bytes: &[u8], hold: u64, piece: usize) -> std::result::Result<Made, String> {
    let source = bytes.to_vec();
    let zip = Zip::open_tar(&source).map_err(|error| code::<()>(Err(error)))?;
    let plan = zip.extraction_plan().map_err(|error| code::<()>(Err(error)))?;
    let (folders, paths) = plan_paths(&plan);
    let mut files = Vec::new();
    for (file, path) in plan.files.iter().zip(paths) {
        if file.size <= hold {
            let out = zip.extract(&source, file.index, hold, None).map_err(|error| code::<()>(Err(error)))?;
            files.push((path, out.len() as u64, hex(&Sha256::digest(&out))));
            continue;
        }
        let mut digest = Sha256::new();
        let mut size = 0u64;
        zip.extract_to(&source, file.index, None, piece, &mut |bytes| {
            size += bytes.len() as u64;
            digest.update(&bytes);
            Ok(())
        })
        .map_err(|error| code::<()>(Err(error)))?;
        files.push((path, size, hex(&digest.finalize())));
    }
    let left = plan.left.iter().map(|item| (item.path.clone(), item.reason.clone())).collect();
    Ok((files, ExtractPlanFacts { folders, left, mac: plan.mac, depth: plan.depth }))
}

/* The files made (path, size, SHA-256) and the plan's facts. */
type Made = (Vec<(String, u64, String)>, ExtractPlanFacts);

#[derive(Debug, PartialEq)]
struct ExtractPlanFacts {
    folders: Vec<String>,
    left: Vec<(String, String)>,
    mac: u32,
    depth: u32,
}

#[test]
fn every_fixture_extracts_as_tar_json_says() {
    let table = table();
    for (name, expected) in table["fixtures"].as_object().unwrap() {
        let expected = &expected["extract"];
        let outcome = expected["outcome"].as_str().unwrap();
        let bytes = fixture(name);
        let made = extract(&bytes, EXTRACT_HOLD_BYTES, EXTRACT_PIECE_BYTES);
        // Streamed in seven-byte pieces: the same files, the same refusal.
        assert_eq!(
            extract(&bytes, 0, 7).map(|made| made.0),
            made.as_ref().map(|made| made.0.clone()).map_err(Clone::clone),
            "{name}: streamed"
        );
        let (mut files, facts) = match made {
            Err(code) => {
                assert_eq!(code, outcome, "{name}");
                continue;
            }
            Ok(made) => made,
        };
        assert_eq!(outcome, "ok", "{name}");
        let strings = |key: &str| -> Vec<String> {
            expected[key].as_array().unwrap().iter().map(|value| value.as_str().unwrap().to_owned()).collect()
        };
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
        files.sort();
        wanted.sort();
        assert_eq!(files, wanted, "{name}: files");
        let left = expected["left"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                (item["path"].as_str().unwrap().to_owned(), item["reason"].as_str().unwrap().to_owned())
            })
            .collect();
        assert_eq!(
            facts,
            ExtractPlanFacts {
                folders: strings("folders"),
                left,
                mac: expected["mac"].as_u64().unwrap() as u32,
                depth: expected["depth"].as_u64().unwrap() as u32,
            },
            "{name}"
        );
    }
}

// ---------------------------------------------------------------------------
// gzip
// ---------------------------------------------------------------------------

#[test]
fn every_member_of_a_tar_gz_is_read_and_checked() {
    let tar = std::fs::read(fixture_dir().join("basic.tar")).unwrap();
    // Three members, cut inside a header and inside a file: every entry.
    let three = [gzip(&tar[..700]), gzip(&tar[700..3000]), gzip(&tar[3000..])].concat();
    let whole = Zip::open_tar(&tar).unwrap().listing().unwrap().entries.len();
    assert_eq!(Zip::open_tar(&three).unwrap().listing().unwrap().entries.len(), whole);
    // A bad CRC in the first of two members.
    let mut first = gzip(&tar[..2048]);
    let at = first.len() - 6;
    first[at] ^= 1;
    assert_eq!(code(Zip::open_tar(&[first, gzip(&tar[2048..])].concat())), "damaged");
    // Anything after the last member: a byte, zeros, text.
    let good = fixture("headers.tar.gz");
    assert!(Zip::open_tar(&good).is_ok());
    for extra in [&[0x1f][..], &[0, 0, 0], b"junk"] {
        assert_eq!(code(Zip::open_tar(&[good.clone(), extra.to_vec()].concat())), "damaged", "{extra:?}");
    }
}

#[test]
fn refuses_records_past_a_mib_and_takes_one_of_a_mib() {
    for kind in *b"xL" {
        let record = |size: usize| {
            let mut out = header("././@LongLink", kind, size as u64, false);
            let mut data = vec![b'a'; size];
            if kind == b'x' {
                // One pax record of exactly `size` bytes: its length, a space, `comment=`, the value, a newline.
                let digits = size.to_string().len();
                let value = size - digits - " comment=\n".len();
                data = format!("{size} comment={}\n", "a".repeat(value)).into_bytes();
                assert_eq!(data.len(), size);
            }
            out.extend_from_slice(&data);
            pad(&mut out);
            tar_file(&mut out, "after.txt", b"after");
            end(&mut out);
            out
        };
        let listed = Zip::open_tar(&record(MIB as usize)).unwrap();
        assert_eq!(listed.listing().unwrap().entries.len(), 1);
        assert_eq!(code(Zip::open_tar(&record(MIB as usize + 1))), "damaged");
    }
}

#[test]
fn refuses_compressed_input_that_brings_nothing_out() {
    let mut bytes = vec![0x1f, 0x8b, 8, 0x08, 0, 0, 0, 0, 0, 3];
    bytes.extend(std::iter::repeat_n(b'n', 2 * MIB as usize));
    bytes.push(0);
    bytes.extend_from_slice(&[0x03, 0x00]);
    bytes.extend_from_slice(&[0; 8]);
    let source = Counted::new(bytes);
    assert_eq!(code(Zip::open_tar(&source)), "damaged");
    assert!(source.read.load(Ordering::SeqCst) < 2 * MIB);
}

#[test]
fn stops_40_gib_of_zeros_at_the_ratio_having_read_almost_nothing() {
    let source = Counted::new(bomb_40g());
    assert_eq!(code(Zip::open_tar(&source)), "gzip-ratio");
    assert!(source.read.load(Ordering::SeqCst) < 4 * MIB);
}

// ---------------------------------------------------------------------------
// A large entry
// ---------------------------------------------------------------------------

#[test]
fn a_large_entry_streams_byte_for_byte_never_whole() {
    let (tar, sha) = stream_tar();
    let gzipped = gzip(&tar);
    // The gzip is under 200:1, past what is held, under the cap; and refused under a smaller cap.
    assert!((tar.len() / gzipped.len()) < 200);
    assert_eq!(code(open_tar_capped(&gzipped, 50_000, 64 * MIB).map(|_| ())), "directory-too-large");
    for bytes in [tar, gzipped] {
        let zip = Zip::open_tar(&bytes).unwrap();
        let listing = zip.listing().unwrap();
        let index = listing.listed.iter().find(|item| item.path == "big/stream.bin").unwrap().index;
        assert_eq!(code(zip.preview(&bytes, index, 64 * MIB, None)), "too-large");
        let mut digest = Sha256::new();
        let mut largest = 0;
        zip.download(&bytes, index, None, &mut |piece| {
            largest = largest.max(piece.len());
            digest.update(piece);
            Ok(())
        })
        .unwrap();
        assert_eq!(hex(&digest.finalize()), sha);
        assert!(largest as u64 <= MIB);
        // As extraction streams it: pieces of an upload chunk, the last after the rest.
        let mut pieces = Vec::new();
        let mut digest = Sha256::new();
        zip.extract_to(&bytes, index, None, EXTRACT_PIECE_BYTES, &mut |piece| {
            pieces.push(piece.len());
            digest.update(&piece);
            Ok(())
        })
        .unwrap();
        assert_eq!(hex(&digest.finalize()), sha);
        assert!(pieces[..pieces.len() - 1].iter().all(|&size| size == EXTRACT_PIECE_BYTES));
        assert_eq!(code(zip.extract(&bytes, index, EXTRACT_HOLD_BYTES, None)), "entry-too-large");
        // Closed part-way: the read stops at its next piece.
        let mut seen = 0usize;
        let stopped = zip.download(&bytes, index, None, &mut |piece| {
            seen += piece.len();
            if seen > 8 * MIB as usize {
                zip.close();
            }
            Ok(())
        });
        assert!(stopped.is_err());
        assert!(seen < 16 * MIB as usize);
    }
}

#[test]
fn a_tar_gz_is_decompressed_once_to_extract_it_not_once_a_file() {
    let source = Counted::new(fixture("basic.tar.gz"));
    let zip = Zip::open_tar(&source).unwrap();
    let listed = source.read.swap(0, Ordering::SeqCst);
    let plan = zip.extraction_plan().unwrap();
    assert!(plan.files.len() > 5);
    for file in &plan.files {
        zip.extract(&source, file.index, EXTRACT_HOLD_BYTES, None).unwrap();
    }
    assert!(source.read.load(Ordering::SeqCst) <= listed);
}

// ---------------------------------------------------------------------------
// The session the apps hold
// ---------------------------------------------------------------------------

struct Local(Vec<u8>);

impl LocalSource for Local {
    fn size(&self) -> u64 {
        self.0.len() as u64
    }
    fn read_at(&self, offset: u64, length: u64) -> std::result::Result<Vec<u8>, FetchError> {
        Ok(self.0.read_at(offset, length).unwrap())
    }
}

struct Gathered(Mutex<Vec<u8>>);

impl EntrySink for Gathered {
    fn write(&self, chunk: Vec<u8>) -> std::result::Result<(), FetchError> {
        self.0.lock().unwrap().extend_from_slice(&chunk);
        Ok(())
    }
}

#[test]
fn the_apps_session_opens_a_tar_gz_lists_previews_and_extracts() {
    let control = RunControl::new(30_000, None);
    let session =
        ZipArchiveSession::open_local_tar(Arc::new(Local(fixture("multi.tar.gz"))), control.clone()).unwrap();
    let entries = session.entries();
    let readme = entries.iter().find(|entry| entry.path == "docs/readme.txt").unwrap();
    let text = session.preview(readme.index, MIB, control.clone()).unwrap();
    assert!(String::from_utf8(text).unwrap().contains(CANARY));
    let plan = session.extraction_plan().unwrap();
    let sink = Arc::new(Gathered(Mutex::new(Vec::new())));
    let todo = plan.files.iter().find(|file| file.name == "todo.md").unwrap();
    session.extract_file_to(todo.index, sink.clone(), control.clone()).unwrap();
    assert_eq!(sink.0.lock().unwrap().len() as u64, todo.size);
    // A zip opened as a tar, and a tar as a zip: refused, never read as the other.
    let zip = std::fs::read(fixture_dir().join("../basic.zip")).unwrap();
    assert!(ZipArchiveSession::open_local_tar(Arc::new(Local(zip)), control.clone()).is_err());
    assert!(ZipArchiveSession::open_local(Arc::new(Local(fixture("basic.tar"))), control).is_err());
}

// ---------------------------------------------------------------------------
// Bounds on the parser's own work
// ---------------------------------------------------------------------------

/* One pax record of `key=value`, its header and padding. */
fn pax_entry(records: &[(&str, &str)]) -> Vec<u8> {
    let mut data = Vec::new();
    for (key, value) in records {
        let body = format!(" {key}={value}\n");
        let mut length = body.len() + 1;
        while length.to_string().len() + body.len() != length {
            length = length.to_string().len() + body.len();
        }
        data.extend_from_slice(format!("{length}{body}").as_bytes());
    }
    let mut out = header("PaxHeader", b'x', data.len() as u64, false);
    out.extend_from_slice(&data);
    pad(&mut out);
    out
}

#[test]
fn holds_no_more_than_32_mib_of_names_and_records_in_all() {
    let path = |n: usize| format!("{n}/{}", "p".repeat(MIB as usize - 64));
    let many = |count: usize| {
        let mut out = Vec::new();
        for n in 0..count {
            out.extend_from_slice(&pax_entry(&[("path", &path(n))]));
            out.extend_from_slice(&header(&format!("f{n}"), b'0', 0, false));
        }
        end(&mut out);
        out
    };
    assert_eq!(Zip::open_tar(&many(30)).unwrap().listing().unwrap().entries.len(), 30);
    assert_eq!(code(Zip::open_tar(&many(34))), "directory-too-large");
    // Records waiting for their entry count too.
    let mut pending = Vec::new();
    for n in 0..34 {
        pending.extend_from_slice(&pax_entry(&[(&format!("key{n}"), &path(n))]));
    }
    pending.extend_from_slice(&header("last.txt", b'0', 0, false));
    end(&mut pending);
    assert_eq!(code(Zip::open_tar(&pending)), "directory-too-large");
}

#[test]
fn reads_a_pax_record_of_many_keys_in_linear_time() {
    // About 60,000 distinct keys in one record within the 1 MiB cap: a scan of every earlier key
    // for each one is billions of comparisons.
    let keys: Vec<String> = (0..60_000).map(|n| format!("k{n:06}")).collect();
    let records: Vec<(&str, &str)> = keys.iter().map(|key| (key.as_str(), "v")).collect();
    let mut tar = pax_entry(&records);
    assert!(tar.len() < MIB as usize + 1024);
    tar.extend_from_slice(&header("after.txt", b'0', 0, false));
    end(&mut tar);
    let started = std::time::Instant::now();
    assert_eq!(Zip::open_tar(&tar).unwrap().listing().unwrap().entries.len(), 1);
    assert!(started.elapsed() < std::time::Duration::from_secs(5), "{:?}", started.elapsed());
}

/* Bytes by range, counting what the parser says of its progress. */
struct Progressing {
    bytes: Vec<u8>,
    progress: AtomicU64,
}

impl RangeRead for Progressing {
    fn size(&self) -> u64 {
        self.bytes.len() as u64
    }
    fn read_at(&self, offset: u64, length: u64) -> Result<Vec<u8>> {
        self.bytes.read_at(offset, length)
    }
    fn progress(&self) -> Result<()> {
        self.progress.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

#[test]
fn a_plain_tar_listed_window_by_window_tells_the_watchdog_it_is_working() {
    // 200 files of 64 KiB: every header in a window of its own.
    let mut tar = Vec::new();
    for n in 0..200 {
        tar_file(&mut tar, &format!("f{n}"), &vec![b'x'; 64 * 1024]);
    }
    end(&mut tar);
    let source = Progressing { bytes: tar, progress: AtomicU64::new(0) };
    assert_eq!(Zip::open_tar(&source).unwrap().listing().unwrap().entries.len(), 200);
    assert!(source.progress.load(Ordering::SeqCst) >= 200);
}

/*
 * 3.6 MiB of zeros from under 4 KB, then a deflate block of a type there isn't, then 16 KiB the
 * decoder never reaches. Counted by the web's pieces (16 KiB at fixed places, each charged whole
 * before the decoder has it) it is past 200:1 before it breaks; counted to 16 KiB past wherever
 * the decoder is, it is not, and was called damaged where the web's decoder said bomb.
 */
#[test]
fn counts_the_ratio_by_the_same_16_kib_pieces_as_the_web() {
    let mut data = header("zeros.bin", b'0', 3_774_873, false);
    data.resize(512 + 3_774_873, 0);
    pad(&mut data);
    end(&mut data);
    let mut deflate = flate2::Compress::new(flate2::Compression::new(9), false);
    let mut raw = Vec::with_capacity(64 * 1024);
    deflate.compress_vec(&data, &mut raw, flate2::FlushCompress::Sync).unwrap();
    assert!(raw.len() < 8 * 1024 && deflate.total_in() == data.len() as u64, "{} bytes", raw.len());
    let mut file = vec![0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 2, 3];
    file.extend_from_slice(&raw);
    // A final block of type 3 (reserved).
    file.push(0x07);
    file.resize(file.len() + 16 * 1024, 0);
    assert_eq!(code(Zip::open_tar(&file)), "gzip-ratio");
}

/*
 * A close while a tar.gz read hands over its last piece: the read must not put its stream back
 * into the closed archive's cursor (the inflater and what it decoded, kept until the session goes).
 */
#[test]
fn a_read_finishing_as_the_archive_closes_keeps_no_stream() {
    let bytes = fixture("basic.tar.gz");
    let listing = Zip::open_tar(&bytes).unwrap().listing().unwrap();
    let entry = listing.entries.iter().find(|entry| !entry.directory && entry.size > 0).unwrap().clone();
    let cursor = Cursor::default();
    let closed = std::sync::atomic::AtomicBool::new(false);
    let mut left = entry.size;
    read_entry(&bytes, TarFormat::Gzip, &cursor, &entry, &|| closed.load(Ordering::SeqCst), &mut |piece| {
        left -= piece.len() as u64;
        // The close lands during the last write: `closed`, then the cursor cleared, as Zip::close does.
        if left == 0 {
            closed.store(true, Ordering::SeqCst);
            cursor.lock().unwrap().take();
        }
        Ok(())
    })
    .unwrap();
    assert!(cursor.lock().unwrap().is_none());
    // An archive left open keeps its stream for the next read further in.
    read_entry(&bytes, TarFormat::Gzip, &cursor, &entry, &|| false, &mut |_| Ok(())).unwrap();
    assert!(cursor.lock().unwrap().is_some());
}
