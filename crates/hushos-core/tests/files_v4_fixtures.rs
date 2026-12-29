//! Records signed in version 2 and a file in content suite 4, as the web made them (`fixtures/web-files-v4.json`)
//! and as this core did: the statements are the same to the byte, both halves of every signature hold, and the file
//! opens. The web checks both as well (`packages/crypto/src/drive/files-v4-fixtures.test.ts`).

mod common;
#[path = "common/files_v4.rs"]
mod files_v4;

use common::groups::{b, n, s};
use files_v4::*;
use hushos_core::*;
use serde_json::Value;

fn made() -> [(&'static str, Value); 2] {
    let core = include_str!("../../../packages/crypto/src/__fixtures__/core-files-v4.json");
    [("web", web_fixture()), ("core", serde_json::from_str(core).unwrap())]
}

#[test]
fn the_statements_are_the_webs_to_the_byte() {
    let web = web_fixture();
    for at in web["cases"].as_array().unwrap() {
        let (record, form, writer) = case(&web, at);
        let statement = record_statement(record, form, writer).unwrap();
        assert_eq!(String::from_utf8(statement).unwrap(), s(at, "statement"));
    }
    let root = &web["root"];
    assert_eq!(
        content_root(object(root, n(root, "objectBytes")), b(root, "hashes")).unwrap(),
        s(root, "root")
    );
}

#[test]
fn both_halves_of_both_languages_signatures_hold() {
    let web = web_fixture();
    for (made_by, made) in made() {
        for (at, signed) in
            web["cases"].as_array().unwrap().iter().zip(made["signatures"].as_array().unwrap())
        {
            let (record, form, writer) = case(&web, at);
            let link = matches!(writer, RecordWriter::Link { .. });
            let by = s(at, "by");
            let trusted = Some(TrustedWriter {
                current: keys(&web, &by),
                retired: vec![],
                seen: false,
                only_version2: vec![],
            });
            let signature = Some(b(signed, "signature"));
            let listed = record_integrity(
                record.clone(),
                form.clone(),
                writer.clone(),
                signature.clone(),
                trusted.clone(),
            );
            let expected = match form {
                RecordForm::Written if link => SignedVerdict::ByLink,
                RecordForm::Written => SignedVerdict::Of(Integrity::Verified),
                RecordForm::Saved => SignedVerdict::Of(Integrity::SavedFromLink),
                RecordForm::Resealed => SignedVerdict::Of(Integrity::Resealed),
                RecordForm::Rekeyed { .. } => SignedVerdict::Rekeyed,
            };
            assert_eq!(listed, expected, "{made_by}: {}", s(at, "statement"));
            let proof = BatchProof {
                signature: b(&made["batches"], &by),
                place: BatchPlace {
                    count: n(signed, "count") as u32,
                    index: n(signed, "index") as u32,
                    path: b(signed, "path"),
                },
            };
            assert_eq!(whole_integrity(record, form, writer, signature, Some(proof), trusted), expected);
        }
    }
}

#[test]
fn both_languages_file_opens_held_to_its_root() {
    let web = web_fixture();
    let input = &web["input"];
    for (_, made) in made() {
        let file = &made["file"];
        let version = signed_version_open(place(), b(input, "nodeKey"), b(file, "envelope")).unwrap();
        assert_eq!(version.key.to_vec(), b(input, "contentKey"));
        let part = b(file, "part");
        let list =
            CheckedHashes::new(object(input, part.len() as u64), b(file, "hash"), s(file, "root")).unwrap();
        let content = content(input, version.plaintext_size, version.thumbnail_bytes);
        assert_eq!(
            signed_chunk_decrypt(content.clone(), &list, 0, part.clone()).unwrap(),
            b(input, "plaintext")
        );
        assert_eq!(
            signed_thumbnail_decrypt(content, version.thumbnail_hash.unwrap(), part).unwrap(),
            b(input, "thumbnail")
        );
    }
}
