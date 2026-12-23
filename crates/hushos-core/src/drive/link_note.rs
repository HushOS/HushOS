//! What the person who made a link wrote about it for themselves, sealed: the twin of
//! `packages/crypto/src/drive/link-note.ts`, byte for byte (docs/editable-links-design.md
//! 4 and 17). Only they can read it, so its key comes from their settings key (HKDF-SHA-256,
//! salt 32 zero bytes, info `hushos/drive/link-note/v1`) and not from the item's, which
//! everyone the link opens for holds. It names no key epoch: a key change leaves it alone.
//!
//! Envelope: `[24-byte nonce][XChaCha20-Poly1305 of the note, padded to one length for all
//! (short_text.rs)]`, bound to
//! `["hushos/drive/link-note",1,userId,workspaceId,nodeId,linkId]`.

use crate::drive::short_text::{
    pack_short_text, showable_short_text, tidy_short_text, unpack_short_text, ShortTextRefusal,
    LINK_TEXT_MAX_CHARACTERS,
};
use crate::primitives::canonical::{encode_statement, uuid};
use crate::primitives::envelope::{open, seal};
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::primitives::sizes::LINK_NOTE;
use crate::trust::contacts::hkdf;
use serde_json::json;
use zeroize::Zeroizing;

const INFO: &[u8] = b"hushos/drive/link-note/v1";
const DOMAIN: &str = "hushos/drive/link-note";
/// The most characters a note may have.
pub const LINK_NOTE_MAX_CHARACTERS: usize = LINK_TEXT_MAX_CHARACTERS;

/// What binds a note to its maker's account and to one link.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct LinkNoteContext {
    pub user_id: String,
    pub workspace_id: String,
    pub node_id: String,
    pub link_id: String,
}

fn context(ctx: &LinkNoteContext) -> CoreResult<Vec<u8>> {
    let mut parts = vec![json!(DOMAIN), json!(1)];
    for (id, what) in [
        (&ctx.user_id, "user id"),
        (&ctx.workspace_id, "workspace id"),
        (&ctx.node_id, "node id"),
        (&ctx.link_id, "link id"),
    ] {
        let lower = id.to_lowercase();
        uuid(&lower, what)?;
        parts.push(json!(lower));
    }
    encode_statement(&parts)
}

fn sealing_key(settings_key: &[u8]) -> CoreResult<Zeroizing<[u8; 32]>> {
    if settings_key.len() != 32 {
        return Err(input("Invalid settings key."));
    }
    hkdf(settings_key, INFO)
}

/// The note as it is kept, NFC with its ends trimmed; "" is no note. Refused if it can't be one.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn link_note_clean(typed: String) -> CoreResult<String> {
    tidy_short_text(&typed, LINK_NOTE_MAX_CHARACTERS).map(|note| note.to_string()).map_err(
        |wrong| match wrong {
            ShortTextRefusal::Characters => input("This note has characters that can’t be saved."),
            ShortTextRefusal::Length => {
                input(format!("A note can have at most {LINK_NOTE_MAX_CHARACTERS} characters."))
            }
        },
    )
}

/// A note sealed for its maker alone, under their settings key.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn link_note_seal(settings_key: Vec<u8>, ctx: LinkNoteContext, typed: String) -> CoreResult<Vec<u8>> {
    let settings_key = Zeroizing::new(settings_key);
    let note = Zeroizing::new(link_note_clean(typed)?);
    if note.is_empty() {
        return Err(input("This note is empty."));
    }
    seal(sealing_key(&settings_key)?.as_slice(), &pack_short_text(&note), &context(&ctx)?)
}

/// The note, or `Sealed`: sealed for another link or account, changed, or not a note's text. An
/// id that is none is `Input`.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn link_note_open(settings_key: Vec<u8>, ctx: LinkNoteContext, envelope: Vec<u8>) -> CoreResult<String> {
    let settings_key = Zeroizing::new(settings_key);
    let unreadable = || CoreError::Sealed("This note could not be opened.".into());
    if envelope.len() != LINK_NOTE {
        return Err(unreadable());
    }
    let about = context(&ctx)?;
    let key = sealing_key(&settings_key)?;
    let body = Zeroizing::new(open(key.as_slice(), &envelope, &about).map_err(|_| unreadable())?);
    unpack_short_text(&body)
        .filter(|note| !note.is_empty() && showable_short_text(note, LINK_NOTE_MAX_CHARACTERS))
        .map(|note| note.to_string())
        .ok_or_else(unreadable)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::primitives::bytes::decode;
    use serde_json::Value;

    fn shared() -> Value {
        serde_json::from_str(include_str!("../../fixtures/link-notes.json")).unwrap()
    }
    fn text(value: &Value) -> String {
        value.as_str().unwrap().into()
    }
    fn bytes(value: &Value) -> Vec<u8> {
        decode("fixture", value.as_str().unwrap(), None).unwrap()
    }
    fn context_of(shared: &Value) -> LinkNoteContext {
        LinkNoteContext {
            user_id: text(&shared["ctx"]["userId"]),
            workspace_id: text(&shared["ctx"]["workspaceId"]),
            node_id: text(&shared["ctx"]["nodeId"]),
            link_id: text(&shared["ctx"]["linkId"]),
        }
    }

    #[test]
    fn takes_and_refuses_what_the_web_does() {
        for case in shared()["typed"].as_array().unwrap() {
            assert_eq!(
                link_note_clean(text(&case["typed"])).ok().as_deref(),
                case["note"].as_str(),
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn opens_the_web_s_and_refuses_a_body_that_is_no_note() {
        let shared = shared();
        let (key, ctx) = (bytes(&shared["settingsKey"]), context_of(&shared));
        for side in ["web", "core"] {
            let opened = link_note_open(key.clone(), ctx.clone(), bytes(&shared[side]["envelope"])).unwrap();
            assert_eq!(opened, text(&shared[side]["note"]), "{side}");
        }
        for case in shared["refused"].as_array().unwrap() {
            let opened = link_note_open(key.clone(), ctx.clone(), bytes(&case["envelope"]));
            assert!(matches!(opened, Err(CoreError::Sealed(_))), "{}", case["name"]);
        }
    }

    #[test]
    fn an_id_that_is_none_is_a_wrong_call_as_on_the_web() {
        let shared = shared();
        let (key, envelope) = (bytes(&shared["settingsKey"]), bytes(&shared["web"]["envelope"]));
        for case in shared["badIds"].as_array().unwrap() {
            let mut with = shared.clone();
            for (field, id) in case["ctx"].as_object().unwrap() {
                with["ctx"][field] = id.clone();
            }
            let opened = link_note_open(key.clone(), context_of(&with), envelope.clone());
            assert!(matches!(opened, Err(CoreError::Input(_))), "{}", case["name"]);
        }
    }

    #[test]
    fn opens_for_its_maker_and_its_link_only() {
        let shared = shared();
        let (key, ctx) = (bytes(&shared["settingsKey"]), context_of(&shared));
        let sealed = link_note_seal(key.clone(), ctx.clone(), " Erik ".into()).unwrap();
        // One length whatever it says, so the server can't tell a long note from a short one.
        let longest = link_note_seal(key.clone(), ctx.clone(), "😀".repeat(100)).unwrap();
        assert_eq!((sealed.len(), longest.len()), (LINK_NOTE, LINK_NOTE));
        assert_eq!(link_note_open(key.clone(), ctx.clone(), sealed.clone()).unwrap(), "Erik");
        let other = "0d4f2a1b-9c8e-4f7a-b6d5-e4c3b2a1f0e9";
        for moved in [
            LinkNoteContext { user_id: other.into(), ..ctx.clone() },
            LinkNoteContext { workspace_id: other.into(), ..ctx.clone() },
            LinkNoteContext { node_id: other.into(), ..ctx.clone() },
            LinkNoteContext { link_id: other.into(), ..ctx.clone() },
        ] {
            assert!(link_note_open(key.clone(), moved, sealed.clone()).is_err());
        }
        assert!(link_note_open(vec![8; 32], ctx.clone(), sealed.clone()).is_err());
        let mut changed = sealed;
        changed[60] ^= 1;
        assert!(link_note_open(key.clone(), ctx.clone(), changed).is_err());
        assert!(link_note_seal(key, ctx, "  ".into()).is_err());
    }
}
