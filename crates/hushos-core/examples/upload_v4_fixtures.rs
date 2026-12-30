//! A file of three parts sealed for upload in content suite 4 (`upload_sealing.rs`), for the web to make again:
//! `packages/crypto/src/drive/files-v4-fixtures.test.ts` opens its envelope, seals the same bytes under the key it finds
//! there and has to come to the same hashes and root. The parts themselves would be 17 MB. Writes
//! `packages/crypto/src/__fixtures__/core-upload-v4.json`; `bun run fixtures:files-v4` at the root.

#[path = "../tests/common/mod.rs"]
mod common;
#[path = "../tests/common/files_v4.rs"]
mod files_v4;

use common::groups::{b, e};
use files_v4::*;
use hushos_core::*;
use serde_json::json;
use std::path::PathBuf;

const CHUNK: usize = 8 << 20;

fn main() {
    let input = &web_fixture()["input"];
    // Every byte by its place: a part that is another's, or moved by one, has another hash.
    let plain: Vec<u8> = (0..2 * CHUNK + 5000).map(|at| (at % 251) as u8).collect();
    let thumbnail = b(input, "thumbnail");
    let file = UploadFile {
        workspace_id: WORKSPACE.into(),
        object_id: OBJECT.into(),
        plaintext_size: plain.len() as u64,
        thumbnail: Some(thumbnail),
        part_hashes: None,
    };
    let upload = UploadSealer::new(file).unwrap();
    for (index, part) in (0..).zip(plain.chunks(CHUNK)) {
        upload.part(index, part.to_vec()).unwrap();
    }
    let version = upload.version(place(), b(input, "nodeKey")).unwrap();
    let me = RecordWriter::Account { user_id: NODE.into(), key_version: 1 };
    let record = upload.record_to_publish(&version).unwrap();
    let statement = String::from_utf8(record.statement(RecordForm::Written, me).unwrap()).unwrap();
    let asks = upload.asks(vec![0, 1, 2]).unwrap();
    let parts: Vec<_> = asks.iter().map(|ask| json!({ "sha256": ask.sha256, "md5": ask.md5 })).collect();
    let fixture = json!({
        "size": plain.len(),
        "envelope": e(&version.envelope()),
        "contentNonce": e(&upload.content_nonce()),
        "parts": parts,
        "statement": statement,
    });
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/crypto/src/__fixtures__/core-upload-v4.json");
    std::fs::write(&path, format!("{}\n", serde_json::to_string_pretty(&fixture).unwrap())).unwrap();
    println!("Wrote packages/crypto/src/__fixtures__/core-upload-v4.json");
}
