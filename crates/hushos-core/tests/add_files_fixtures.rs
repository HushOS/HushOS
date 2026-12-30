//! A link that lets people add files, with what was sent through it, as the web
//! made it (`fixtures/web-add-files.json`) and as this core did, opened here.
//! The web opens both as well
//! (`packages/crypto/src/drive/add-files-fixtures.test.ts`).

use hushos_core::*;
use serde_json::Value;

/* A phone's link that a browser can't open, or a file sent from a browser that a phone can't, is a lost file. */
#[test]
fn both_languages_links_and_what_was_sent_open_here() {
    for (made_by, fixture) in [
        ("web", include_str!("../fixtures/web-add-files.json")),
        ("core", include_str!("../../../packages/crypto/src/__fixtures__/core-add-files.json")),
    ] {
        let link: Value = serde_json::from_str(fixture).unwrap();
        let text = |value: &Value, key: &str| value[key].as_str().unwrap().to_string();
        let bytes = |value: &Value, key: &str| base64url_decode(text(value, key)).unwrap();
        let held = |key: &str| bytes(&link, key);
        let maker = &link["maker"];
        let (workspace, id) = (text(maker, "workspaceId"), text(maker, "linkId"));
        let ctx = AddFilesContext { workspace_id: workspace.clone(), link_id: id.clone() };

        // What the seed, the blind and the password make.
        let keys = add_files_keys(held("seed"), id.clone()).unwrap();
        assert_eq!(keys.public_keys, held("publicKeys"), "{made_by}");
        let family = FamilyKey {
            group_id: text(&link["family"], "groupId"),
            group_key_version: link["family"]["groupKeyVersion"].as_u64().unwrap(),
            group_key_digest: text(&link["family"], "groupKeyDigest"),
        };
        let pin = add_files_pin(id.clone(), Some(family)).unwrap();
        assert_eq!(pin, held("pin"), "{made_by}");
        let secret =
            add_files_secret(ctx.clone(), held("blind"), pin.clone(), keys.public_keys.clone()).unwrap();
        assert_eq!(secret, held("secret"), "{made_by}");
        let from_password = link_password_key(Some(text(&link, "password")), held("salt")).unwrap();
        assert_eq!(from_password, held("fromPassword"), "{made_by}");
        let key = link_key(&secret, &from_password).unwrap().to_vec();
        assert_eq!(key, held("linkKey"), "{made_by}");
        assert_eq!(add_files_pass(key.clone(), id.clone()).unwrap(), held("pass"), "{made_by}");

        // What a visitor opens.
        let opened = add_files_box_open(ctx.clone(), key.clone(), secret, held("box")).unwrap();
        assert_eq!(opened, keys.public_keys, "{made_by}");
        let title = |envelope| link_title_open(ctx.clone(), key.clone(), held(envelope)).unwrap();
        assert_eq!(title("titleEnvelope"), text(&link, "title"), "{made_by}");
        assert_eq!(title("noTitleEnvelope"), "", "{made_by}");

        // What the maker opens.
        let maker = MakerContext {
            user_id: text(maker, "userId"),
            workspace_id: workspace.clone(),
            node_id: text(maker, "nodeId"),
            link_id: id.clone(),
            generation: maker["generation"].as_u64().unwrap(),
        };
        let record = maker_record_open(maker, held("settingsKey"), held("makerRecord")).unwrap();
        assert!(record.seed == held("seed") && record.blind == held("blind"), "{made_by}");
        assert!(record.token == held("token") && record.from_password == held("fromPassword"), "{made_by}");
        assert_eq!(record.pin, pin, "{made_by}");
        let drops = link["drops"].as_array().unwrap();
        assert_eq!(drops.len(), 3);
        for drop in drops {
            let at = DropContext {
                workspace_id: workspace.clone(),
                link_id: id.clone(),
                drop_id: text(&drop["context"], "dropId"),
                object_id: text(&drop["context"], "objectId"),
            };
            let sealed = SealedDrop {
                key_envelope: bytes(drop, "keyEnvelope"),
                body_envelope: bytes(drop, "bodyEnvelope"),
            };
            let suite = drop["contentSuite"].as_u64().unwrap() as u32;
            let opened = drop_open(at, keys.clone(), sealed, suite).unwrap();
            let (key, size, thumbnail) = match opened.file {
                DropFile::Padded(content) => (content.key, content.plaintext_size, content.thumbnail_bytes),
                DropFile::Signed { content, root } => {
                    assert_eq!((suite, root), (4, bytes(drop, "root")), "{made_by}");
                    assert_eq!(content.thumbnail_hash, Some(bytes(drop, "thumbnailHash")), "{made_by}");
                    (content.key, content.plaintext_size, content.thumbnail_bytes)
                }
            };
            assert_eq!(key, bytes(drop, "contentKey"), "{made_by}");
            assert_eq!(Some(size), drop["plaintextSize"].as_u64(), "{made_by}");
            assert_eq!(Some(thumbnail.into()), drop["thumbnailBytes"].as_u64(), "{made_by}");
            let said = |key: &str| drop["details"][key].as_str().map(str::to_string);
            let details = DropDetails {
                name: said("name"),
                mime: said("mime"),
                modified: said("modified"),
                from: said("from"),
            };
            assert!(opened.details == details, "{made_by}");
            let ids = sent_file_ids(&record.seed, &ctx, &text(&drop["context"], "objectId")).unwrap();
            let said = ["node", "version"]
                .map(|which| NewId { id: text(&drop[which], "id"), seed: text(&drop[which], "seed") });
            assert_eq!(ids, said, "{made_by}");
        }
    }
}

/* A record from before addresses had a pin, as each language sealed it then. What was sent then is in a box nothing reads any more. */
#[test]
fn a_record_from_before_gives_its_seed_and_nothing_else() {
    let links: Value = serde_json::from_str(include_str!("../fixtures/add-files-before.json")).unwrap();
    for link in links.as_array().unwrap() {
        let text = |value: &Value, key: &str| value[key].as_str().unwrap().to_string();
        let held = |key: &str| base64url_decode(text(link, key)).unwrap();
        let maker = MakerContext {
            user_id: text(&link["maker"], "userId"),
            workspace_id: text(&link["maker"], "workspaceId"),
            node_id: text(&link["maker"], "nodeId"),
            link_id: text(&link["maker"], "linkId"),
            generation: link["maker"]["generation"].as_u64().unwrap(),
        };
        let opened = records_seed(maker.clone(), held("settingsKey"), held("makerRecord")).unwrap();
        assert!(
            opened.seed == held("seed") && opened.blind == held("blind") && opened.token == held("token")
        );
        assert_eq!(opened.pin, vec![0; 32]);
        let drop = &link["drops"][0];
        let at = DropContext {
            workspace_id: maker.workspace_id.clone(),
            link_id: maker.link_id.clone(),
            drop_id: text(&drop["context"], "dropId"),
            object_id: text(&drop["context"], "objectId"),
        };
        let sealed = SealedDrop {
            key_envelope: base64url_decode(text(drop, "keyEnvelope")).unwrap(),
            body_envelope: base64url_decode(text(drop, "bodyEnvelope")).unwrap(),
        };
        let keys = add_files_keys(opened.seed.to_vec(), maker.link_id.clone()).unwrap();
        assert!(matches!(drop_open(at, keys, sealed, 3), Err(CoreError::Sealed(_))));
        assert!(maker_record_open(maker, held("settingsKey"), held("makerRecord")).is_err());
    }
}
