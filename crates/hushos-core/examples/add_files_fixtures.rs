//! A link that lets people add files as this core makes it, with three files sent
//! through it, for the web to open
//! (`packages/crypto/src/drive/add-files-fixtures.test.ts`). The mirror of
//! `packages/crypto/scripts/add-files-fixtures.ts`; writes
//! `packages/crypto/src/__fixtures__/core-add-files.json`. Regenerate both with
//! `bun run fixtures:add-files` at the root. Every key is new each time.

use hushos_core::*;
use serde_json::{json, Value};
use std::path::PathBuf;

const USER: &str = "C0A80101-7F3E-4D2C-9B1A-0123456789AB";
const WORKSPACE: &str = "5D1E0000-0000-4000-8000-00000000000A";
const NODE: &str = "5D1E0000-0000-4000-8000-00000000000B";
const LINK: &str = "5D1E0000-0000-4000-8000-00000000000C";

fn text(bytes: &[u8]) -> String {
    base64url_encode(bytes.to_vec())
}

fn sent(
    seed: &[u8],
    public_keys: &[u8],
    at: u32,
    suite: u32,
    size: u64,
    thumbnail_bytes: u32,
    details: DropDetails,
) -> Value {
    let (drop_id, object_id) = (
        format!("5D1E0000-0000-4000-8000-0000000001{at:02}"),
        format!("5D1E0000-0000-4000-8000-0000000002{at:02}"),
    );
    let ctx = DropContext {
        workspace_id: WORKSPACE.into(),
        link_id: LINK.into(),
        drop_id: drop_id.clone(),
        object_id: object_id.clone(),
    };
    let key = random_bytes(32).unwrap();
    let signed = (suite == 4).then(|| (random_bytes(32).unwrap(), random_bytes(32).unwrap()));
    let content_key = key.clone().into();
    let file = match &signed {
        None => DropFile::Padded(ContentKey { key: content_key, plaintext_size: size, thumbnail_bytes }),
        Some((hash, root)) => DropFile::Signed {
            record: SignedVersionRecord {
                key: content_key,
                plaintext_size: size,
                thumbnail_bytes,
                thumbnail_hash: Some(hash.clone()),
            },
            root: root.clone(),
        },
    };
    let link = AddFilesContext { workspace_id: WORKSPACE.into(), link_id: LINK.into() };
    let [node, version] = sent_file_ids(seed, &link, &object_id).unwrap();
    let id = |made: &NewId| json!({ "id": made.id, "seed": made.seed });
    let sealed = drop_seal(ctx, public_keys.to_vec(), file, details.clone()).unwrap();
    json!({
        "context": { "workspaceId": WORKSPACE, "linkId": LINK, "dropId": drop_id, "objectId": object_id },
        "contentKey": text(&key),
        "plaintextSize": size,
        "thumbnailBytes": thumbnail_bytes,
        "contentSuite": suite,
        "thumbnailHash": signed.as_ref().map(|(hash, _)| text(hash)),
        "root": signed.as_ref().map(|(_, root)| text(root)),
        "details": {
            "name": details.name, "mime": details.mime, "modified": details.modified, "from": details.from,
        },
        "node": id(&node),
        "version": id(&version),
        "keyEnvelope": text(&sealed.key_envelope),
        "bodyEnvelope": text(&sealed.body_envelope),
    })
}

fn main() {
    let random = |length: u32| random_bytes(length).unwrap();
    let (settings_key, seed, blind, token, salt) =
        (random(32), random(32), random(32), random(32), random(16));
    let ctx = AddFilesContext { workspace_id: WORKSPACE.into(), link_id: LINK.into() };
    let maker = MakerContext {
        user_id: USER.into(),
        workspace_id: WORKSPACE.into(),
        node_id: NODE.into(),
        link_id: LINK.into(),
        generation: 3,
    };
    let public_keys = add_files_keys(seed.clone(), LINK.into()).unwrap().public_keys;
    let family = FamilyKey {
        group_id: "5D1E0000-0000-4000-8000-00000000000D".into(),
        group_key_version: 7,
        group_key_digest: text(&random(32)),
    };
    let pin = add_files_pin(LINK.into(), Some(family.clone())).unwrap();
    let secret = add_files_secret(ctx.clone(), blind.clone(), pin.clone(), public_keys.clone()).unwrap();
    let password = "Steuer für Jose\u{301}";
    let from_password = link_password_key(Some(password.into()), salt.clone()).unwrap();
    let link_key = link_key(&secret, &from_password).unwrap().to_vec();
    let title = "Papers for 2026 📁";
    let seal_title = |title: &str| link_title_seal(ctx.clone(), link_key.clone(), title.into()).unwrap();
    let record = MakerRecord {
        seed: seed.clone().into(),
        blind: blind.clone().into(),
        token: token.clone().into(),
        from_password: from_password.clone().into(),
        pin: pin.clone(),
    };
    let said = |name: &str| Some(name.to_string());
    let fixture = json!({
        "maker": { "userId": USER, "workspaceId": WORKSPACE, "nodeId": NODE, "linkId": LINK, "generation": 3 },
        "family": {
            "groupId": family.group_id,
            "groupKeyVersion": family.group_key_version,
            "groupKeyDigest": family.group_key_digest,
        },
        "pin": text(&pin),
        "settingsKey": text(&settings_key),
        "seed": text(&seed),
        "blind": text(&blind),
        "token": text(&token),
        "password": password,
        "salt": text(&salt),
        "fromPassword": text(&from_password),
        "publicKeys": text(&public_keys),
        "secret": text(&secret),
        "linkKey": text(&link_key),
        "pass": text(&add_files_pass(link_key.clone(), LINK.into()).unwrap()),
        "box": text(&add_files_box_seal(ctx.clone(), link_key.clone(), blind.clone(), pin.clone(), public_keys.clone()).unwrap()),
        "title": title,
        "titleEnvelope": text(&seal_title(title)),
        "noTitleEnvelope": text(&seal_title("")),
        "makerRecord": text(&maker_record_seal(maker, settings_key.clone(), record).unwrap()),
        "drops": [
            sent(&seed, &public_keys, 1, 3, 5_000_000_000, 1234, DropDetails {
                name: said("Quittung “März” 📁.pdf"),
                mime: said("application/pdf"),
                modified: said("2026-12-01T09:00:00.000Z"),
                from: said("José"),
            }),
            sent(&seed, &public_keys, 2, 3, 0, 0, DropDetails {
                name: Some("a".repeat(255)), mime: None, modified: None, from: None,
            }),
            sent(&seed, &public_keys, 3, 4, 9_000_000, 500, DropDetails {
                name: said("beach.jpg"), mime: said("image/jpeg"), modified: None, from: said("Erik"),
            }),
        ],
    });
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/crypto/src/__fixtures__/core-add-files.json");
    std::fs::write(&path, format!("{}\n", serde_json::to_string_pretty(&fixture).unwrap())).unwrap();
    println!("Wrote packages/crypto/src/__fixtures__/core-add-files.json");
}
