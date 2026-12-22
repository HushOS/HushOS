//! The records and the file of `fixtures/web-files-v4.json`, signed and sealed by this core for the web to check and
//! open (`packages/crypto/src/drive/files-v4-fixtures.test.ts`): each statement is built again here, never copied.
//! Writes `packages/crypto/src/__fixtures__/core-files-v4.json`. Regenerate both with `bun run fixtures:files-v4` at
//! the root.

#[path = "../tests/common/mod.rs"]
mod common;
#[path = "../tests/common/files_v4.rs"]
mod files_v4;

use common::groups::{b, e, s};
use files_v4::*;
use hushos_core::*;
use serde_json::{json, Value};
use std::path::PathBuf;

fn main() {
    let web = web_fixture();
    let cases = web["cases"].as_array().unwrap();
    let mut signatures = vec![Value::Null; cases.len()];
    let mut batches = json!({});
    for name in WRITERS {
        let seed = b(&web["writers"][name], "seed");
        let mine: Vec<usize> = (0..cases.len()).filter(|index| s(&cases[*index], "by") == name).collect();
        let statements = mine
            .iter()
            .map(|index| {
                let (record, form, writer) = case(&web, &cases[*index]);
                record_statement(record, form, writer).unwrap()
            })
            .collect();
        let batch = batch_sign(writer(&web, name), seed.clone(), statements).unwrap();
        batches[name] = json!(e(&batch.signature));
        for (index, place) in mine.into_iter().zip(batch.places) {
            let (record, form, writer) = case(&web, &cases[index]);
            signatures[index] = json!({
                "signature": e(&record_sign(seed.clone(), record, form, writer).unwrap()),
                "count": place.count,
                "index": place.index,
                "path": e(&place.path),
            });
        }
    }

    let input = &web["input"];
    let (plaintext, webp) = (b(input, "plaintext"), b(input, "thumbnail"));
    let content = content(input, plaintext.len() as u64, webp.len() as u32);
    let thumbnail = signed_thumbnail_encrypt(content.clone(), webp).unwrap();
    let mut part = signed_chunk_encrypt(content.clone(), 0, plaintext).unwrap();
    part.extend_from_slice(&thumbnail.sealed);
    let hash = chunk_hash(part.clone());
    let record = SignedVersionRecord {
        key: content.key,
        plaintext_size: content.plaintext_size,
        thumbnail_bytes: content.thumbnail_bytes,
        thumbnail_hash: Some(thumbnail.hash),
    };
    let fixture = json!({
        "signatures": signatures,
        "batches": batches,
        "file": {
            "envelope": e(&signed_version_seal(place(), b(input, "nodeKey"), record).unwrap()),
            "part": e(&part),
            "hash": e(&hash),
            "root": content_root(object(input, part.len() as u64), hash).unwrap(),
        },
    });
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/crypto/src/__fixtures__/core-files-v4.json");
    std::fs::write(&path, format!("{}\n", serde_json::to_string_pretty(&fixture).unwrap())).unwrap();
    println!("Wrote packages/crypto/src/__fixtures__/core-files-v4.json");
}
