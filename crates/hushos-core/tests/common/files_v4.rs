//! Records signed in version 2 and a file in content suite 4 (`fixtures/web-files-v4.json`), as
//! `packages/crypto/src/drive/files-v4-fixture.ts` describes them.
#![allow(dead_code)]

use super::common::groups::{b, n, s};
use hushos_core::*;
use serde_json::Value;

pub const WORKSPACE: &str = "11111111-1111-4111-8111-111111111111";
pub const NODE: &str = "22222222-2222-4222-8222-222222222222";
pub const VERSION: &str = "33333333-3333-4333-8333-333333333333";
pub const OBJECT: &str = "44444444-4444-4444-8444-444444444444";
pub const WRITERS: [&str; 3] = ["sam", "maya", "link"];

pub fn web_fixture() -> Value {
    serde_json::from_str(include_str!("../../fixtures/web-files-v4.json")).unwrap()
}

pub fn writer(web: &Value, name: &str) -> RecordWriter {
    let of = &web["writers"][name]["writer"];
    let (by, version) = (of[1].as_str().unwrap().into(), of[2].as_u64().unwrap());
    match of[0].as_str().unwrap() {
        "account" => RecordWriter::Account { user_id: by, key_version: version },
        "link" => RecordWriter::Link { link_id: by, generation: version },
        kind => panic!("{kind}"),
    }
}

pub fn keys(web: &Value, name: &str) -> WriterKeys {
    WriterKeys {
        writer: writer(web, name),
        signing_public_key: b(&web["writers"][name], "signingPublicKey"),
        ml_dsa_public_key: b(&web["writers"][name], "mlDsaPublicKey"),
    }
}

/// A case of the fixture as the functions of `signed_records.rs` take it.
pub fn case(web: &Value, at: &Value) -> (SignedRecord, RecordForm, RecordWriter) {
    let envelope = b(at, "envelope");
    let record = if at["metadata"].is_object() {
        let metadata = &at["metadata"];
        SignedRecord::Metadata {
            statement: MetadataStatement {
                workspace_id: WORKSPACE.into(),
                node_id: NODE.into(),
                kind: if s(metadata, "kind") == "folder" { NodeKind::Folder } else { NodeKind::File },
                metadata_version: n(metadata, "metadataVersion"),
            },
            envelope,
        }
    } else {
        SignedRecord::Version {
            statement: VersionStatement {
                workspace_id: WORKSPACE.into(),
                node_id: NODE.into(),
                version_id: VERSION.into(),
                object_id: OBJECT.into(),
                content_suite: n(&at["version"], "contentSuite") as u32,
            },
            envelope,
            bytes: match at["version"]["root"].as_str() {
                Some(root) => StoredBytes::Root { root: root.into() },
                None => StoredBytes::Unread,
            },
        }
    };
    let form = match s(at, "form").as_str() {
        "written" => RecordForm::Written,
        "saved" => RecordForm::Saved,
        "resealed" => RecordForm::Resealed,
        _ => {
            let origin = &at["origin"];
            RecordForm::Rekeyed {
                origin: KeptOrigin {
                    writer: writer(web, &s(origin, "by")),
                    envelope: b(origin, "envelope"),
                    signature: b(origin, "signature"),
                    key_epoch: n(origin, "keyEpoch"),
                    key_envelope: b(origin, "keyEnvelope"),
                    held: origin["held"].as_bool().unwrap(),
                },
            }
        }
    };
    (record, form, writer(web, &s(at, "by")))
}

pub fn place() -> VersionContext {
    VersionContext {
        workspace_id: WORKSPACE.into(),
        node_id: NODE.into(),
        version_id: VERSION.into(),
        object_id: OBJECT.into(),
    }
}

pub fn content(input: &Value, plaintext_size: u64, thumbnail_bytes: u32) -> Content {
    Content {
        workspace_id: WORKSPACE.into(),
        object_id: OBJECT.into(),
        suite: 4,
        key: b(input, "contentKey").into(),
        nonce: b(input, "contentNonce"),
        plaintext_size,
        thumbnail_bytes,
        thumbnail_hash: None,
        hashes: None,
    }
}

pub fn object(input: &Value, object_bytes: u64) -> StoredObject {
    StoredObject { object_id: OBJECT.into(), content_nonce: b(input, "contentNonce"), object_bytes }
}
