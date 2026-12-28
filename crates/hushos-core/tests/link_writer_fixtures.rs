//! One generation of a link that lets people edit, as the web made it (`fixtures/web-link-writer.json`) and as this core
//! did, checked and opened here. The web takes both as well
//! (`packages/crypto/src/drive/link-writer-fixtures.test.ts`).

use hushos_core::*;
use serde_json::Value;

/* What a browser wrote through a link and a phone doesn't take, or the other way round, is work nobody can trust. */
#[test]
fn both_languages_links_are_vouched_for_and_what_they_wrote_is_taken() {
    for (made_by, fixture) in [
        ("web", include_str!("../fixtures/web-link-writer.json")),
        ("core", include_str!("../../../packages/crypto/src/__fixtures__/core-link-writer.json")),
    ] {
        let link: Value = serde_json::from_str(fixture).unwrap();
        let text = |of: &Value, key: &str| of[key].as_str().unwrap().to_string();
        let number = |of: &Value, key: &str| of[key].as_u64().unwrap();
        let bytes = |of: &Value, key: &str| base64url_decode(text(of, key)).unwrap();
        let ids = &link["at"];
        let at = LinkGeneration {
            workspace_id: text(ids, "workspaceId"),
            link_id: text(ids, "linkId"),
            generation: number(ids, "generation"),
        };

        // What the link key makes.
        let keys = link_writing_keys(bytes(&link, "linkKey"), at.clone()).unwrap().public_keys;
        assert_eq!(keys.signing_public_key, bytes(&link, "signingPublicKey"), "{made_by}");
        assert_eq!(keys.ml_dsa_public_key, bytes(&link, "mlDsaPublicKey"), "{made_by}");
        assert_eq!(
            link_keys_digest(keys.clone(), at.clone()).unwrap(),
            text(&link, "keysDigest"),
            "{made_by}"
        );

        // The maker's word, and a name written under it.
        let said = &link["word"];
        let key_epoch = number(said, "keyEpoch");
        let word = LinkWord {
            at: at.clone(),
            node_id: text(ids, "nodeId"),
            key_epoch,
            granter_user_id: text(said, "granterUserId"),
            granter_key_version: number(said, "granterKeyVersion"),
        };
        let maker = TrustedWriter {
            current: WriterKeys {
                writer: RecordWriter::Account {
                    user_id: text(ids, "userId").to_lowercase(),
                    key_version: number(said, "granterKeyVersion"),
                },
                signing_public_key: bytes(said, "signingPublicKey"),
                ml_dsa_public_key: bytes(said, "mlDsaPublicKey"),
            },
            retired: vec![],
            seen: false,
        };
        let vouched = link_vouched_by_maker(word, keys.clone(), bytes(said, "signature"), Some(maker));
        let place =
            LinkRecordPlace::Present { linked: Some(LinkedItem { key_epoch, held_by_epoch: key_epoch }) };
        let metadata = &link["metadata"];
        let written = whole_integrity(
            SignedRecord::Metadata {
                statement: MetadataStatement {
                    workspace_id: at.workspace_id.to_lowercase(),
                    node_id: text(ids, "nodeId").to_lowercase(),
                    kind: NodeKind::File,
                    metadata_version: number(metadata, "metadataVersion"),
                },
                envelope: bytes(metadata, "envelope"),
            },
            RecordForm::Written,
            RecordWriter::Link { link_id: at.link_id.to_lowercase(), generation: at.generation },
            Some(bytes(metadata, "signature")),
            Some(BatchProof {
                signature: bytes(metadata, "latticeSignature"),
                place: BatchPlace { count: 1, index: 0, path: vec![] },
            }),
            link_trust(vouched, place),
        );
        assert_eq!(written, SignedVerdict::ByLink, "{made_by}");

        let ticket = bytes(&link, "ticket");
        assert!(
            link_ticket_verify(keys, at.clone(), bytes(&link, "challenge"), ticket).unwrap(),
            "{made_by}"
        );

        // What the maker opens, and what a reader of the version does.
        let place = LinkWriterRecordContext {
            at: at.clone(),
            user_id: text(ids, "userId"),
            node_id: text(ids, "nodeId"),
        };
        let record =
            link_writer_record_open(place, bytes(&link, "settingsKey"), bytes(&link, "makerRecord")).unwrap();
        let sealed = &link["record"];
        assert_eq!(record.secret, bytes(sealed, "secret"), "{made_by}");
        assert_eq!(record.token, bytes(sealed, "token"), "{made_by}");
        assert_eq!(record.from_password, bytes(sealed, "fromPassword"), "{made_by}");
        let version = &link["version"];
        let name = |envelope: &str| {
            let saved = WriterNameContext {
                at: at.clone(),
                node_id: text(ids, "nodeId"),
                version_id: text(version, "versionId"),
                object_id: text(version, "objectId"),
            };
            writer_name_open(saved, bytes(&link, "contentKey"), bytes(&link, envelope)).unwrap()
        };
        assert_eq!(name("nameEnvelope"), Some(text(&link, "name")), "{made_by}");
        assert_eq!(name("noNameEnvelope"), None, "{made_by}");
    }
}
