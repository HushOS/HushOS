//! The keys of a link that lets people edit as this core makes them, what its maker signed and what came through it,
//! for the web to check and open (`packages/crypto/src/drive/link-writer-fixtures.test.ts`). The mirror of
//! `packages/crypto/scripts/link-writer-fixtures.ts`; writes `packages/crypto/src/__fixtures__/core-link-writer.json`.
//! Regenerate both with `bun run fixtures:link-writer` at the root. Every key is new each time.

use hushos_core::*;
use serde_json::json;
use std::path::PathBuf;

const USER: &str = "C0A80101-7F3E-4D2C-9B1A-0123456789AB";
const WORKSPACE: &str = "5D1E0000-0000-4000-8000-00000000000A";
const NODE: &str = "5D1E0000-0000-4000-8000-00000000000B";
const LINK: &str = "5D1E0000-0000-4000-8000-00000000000C";
const VERSION: &str = "5D1E0000-0000-4000-8000-00000000000D";
const FAMILY: &str = "5D1E0000-0000-4000-8000-00000000000F";
const OBJECT: &str = "5D1E0000-0000-4000-8000-00000000000E";

fn main() {
    let text = |bytes: &[u8]| base64url_encode(bytes.to_vec());
    let random = |length: u32| random_bytes(length).unwrap();
    let at = LinkGeneration { workspace_id: WORKSPACE.into(), link_id: LINK.into(), generation: 3 };
    let (secret, token, from_password) = (random(32), random(32), random(32));
    let link_key = link_key(&secret, &from_password).unwrap().to_vec();
    let keys = link_writing_keys(link_key.clone(), token.clone(), at.clone()).unwrap();
    let public = keys.public_keys.clone();

    let root = random(32);
    let identity = identity_create_v3(USER.to_lowercase(), root.clone(), 5).unwrap();
    let maker = identity_open_v3(USER.to_lowercase(), root, identity).unwrap();
    let word = LinkWord {
        at: at.clone(),
        node_id: NODE.into(),
        key_epoch: 12,
        granter_user_id: USER.into(),
        granter_key_version: 5,
    };

    let (settings_key, challenge, content_key, envelope) = (random(32), random(32), random(32), random(300));
    let record = LinkWriterRecord {
        secret: secret.clone().into(),
        token: token.clone().into(),
        from_password: from_password.clone().into(),
    };
    let place = LinkWriterRecordContext { at: at.clone(), user_id: USER.into(), node_id: NODE.into() };

    // The same link in a family folder: what somebody signed of it, and the family's record.
    let area_key = random(32);
    let signed = json!({
        "groupId": FAMILY.to_lowercase(),
        "workspaceId": WORKSPACE.to_lowercase(),
        "nodeId": NODE.to_lowercase(),
        "grantee": link_grantee(LINK.to_lowercase()).unwrap(),
        "granteeKeyDigest": link_keys_digest(public.clone(), at.clone()).unwrap(),
        "role": "editor",
        "granterUserId": USER.to_lowercase(),
        "granterKeyVersion": 5,
        "rosterVersion": 8,
    });
    let field = |key: &str| signed[key].clone();
    let statement = json!([
        "hushos/group/share",
        1,
        field("groupId"),
        field("workspaceId"),
        field("nodeId"),
        field("grantee"),
        field("granteeKeyDigest"),
        field("role"),
        field("granterUserId"),
        5,
        8,
    ]);
    let area = FamilyLinkRecordContext {
        at: at.clone(),
        group_id: FAMILY.into(),
        area_key_version: 6,
        node_id: NODE.into(),
    };
    let family = json!({
        "groupId": FAMILY,
        "areaKeyVersion": 6,
        "areaKey": text(&area_key),
        "signedDigest": share_record_digest(SignedShareRecord {
            statement: text(statement.to_string().as_bytes()),
            signature: String::new(),
            granter_ml_dsa_public_key: String::new(),
        })
        .unwrap(),
        "signed": signed,
        "record": text(&family_link_record_seal(area, area_key.clone(), record.clone()).unwrap()),
    });

    let metadata = SignedRecord::Metadata {
        statement: MetadataStatement {
            workspace_id: WORKSPACE.to_lowercase(),
            node_id: NODE.to_lowercase(),
            kind: NodeKind::File,
            metadata_version: 7,
        },
        envelope: envelope.clone(),
    };
    let seeds = [keys.signing_seed.to_vec(), keys.ml_dsa_seed.to_vec()];
    let statement = record_statement(metadata.clone(), RecordForm::Written, keys.writer.clone()).unwrap();
    let batch = batch_sign(keys.writer.clone(), seeds[1].clone(), vec![statement]).unwrap();
    let signature =
        record_sign(seeds[0].clone(), metadata, RecordForm::Written, keys.writer.clone()).unwrap();

    let saved = WriterNameContext {
        at: at.clone(),
        node_id: NODE.into(),
        version_id: VERSION.into(),
        object_id: OBJECT.into(),
    };
    let name = "José 📁";
    let named =
        |typed: &str| text(&writer_name_seal(saved.clone(), content_key.clone(), typed.into()).unwrap());
    let fixture = json!({
        "at": { "userId": USER, "workspaceId": WORKSPACE, "nodeId": NODE, "linkId": LINK, "generation": 3 },
        "linkKey": text(&link_key),
        "signingPublicKey": text(&public.signing_public_key),
        "mlDsaPublicKey": text(&public.ml_dsa_public_key),
        "keysDigest": link_keys_digest(public.clone(), at.clone()).unwrap(),
        "word": {
            "keyEpoch": 12,
            "granterUserId": USER,
            "granterKeyVersion": 5,
            "signature": text(&link_word_sign(word, public, maker.clone()).unwrap()),
            "signingPublicKey": maker.signing_public_key,
            "mlDsaPublicKey": maker.ml_dsa_public_key,
        },
        "settingsKey": text(&settings_key),
        "record": { "secret": text(&secret), "token": text(&token), "fromPassword": text(&from_password) },
        "makerRecord": text(&link_writer_record_seal(place, settings_key.clone(), record).unwrap()),
        "family": family,
        "challenge": text(&challenge),
        "ticket": text(&link_ticket_sign(keys, at, challenge.clone()).unwrap()),
        "metadata": {
            "metadataVersion": 7,
            "envelope": text(&envelope),
            "signature": text(&signature),
            "latticeSignature": text(&batch.signature),
        },
        "version": { "versionId": VERSION, "objectId": OBJECT },
        "contentKey": text(&content_key),
        "name": name,
        "nameEnvelope": named(name),
        "noNameEnvelope": named(""),
    });
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/crypto/src/__fixtures__/core-link-writer.json");
    std::fs::write(&path, format!("{}\n", serde_json::to_string_pretty(&fixture).unwrap())).unwrap();
    println!("Wrote packages/crypto/src/__fixtures__/core-link-writer.json");
}
