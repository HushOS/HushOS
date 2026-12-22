//! A line somebody types beside a link: its title, a sender's name
//! (docs/editable-links-design.md 17). The twin of
//! `packages/crypto/src/drive/short-text.ts`, held to
//! `fixtures/add-files-cases.json`.

use crate::primitives::sizes::SHORT_TEXT_BODY;
use unicode_normalization::UnicodeNormalization as _;
use zeroize::Zeroizing;

/* The most characters a title or a note may have, and a sender's name. */
pub(crate) const LINK_TEXT_MAX_CHARACTERS: usize = 100;
pub(crate) const SENDER_NAME_MAX_CHARACTERS: usize = 60;

/* What is wrong with a line, for the caller to say in its own words. */
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ShortTextRefusal {
    Characters,
    Length,
}

/* Control characters, line breaks and what sets the direction of text; a `str` has no half surrogates. */
fn refused(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{2028}' | '\u{2029}' | '\u{061C}' | '\u{200E}' | '\u{200F}')
        || ('\u{202A}'..='\u{202E}').contains(&c)
        || ('\u{2066}'..='\u{2069}').contains(&c)
}

/* As it is kept: NFC with its ends trimmed. */
pub(crate) fn tidy_short_text(typed: &str, most: usize) -> Result<Zeroizing<String>, ShortTextRefusal> {
    let normal = Zeroizing::new(typed.nfc().collect::<String>());
    let text = normal.trim_matches(|c: char| c.is_whitespace() || c == '\u{FEFF}');
    if text.chars().any(refused) {
        return Err(ShortTextRefusal::Characters);
    }
    if text.chars().count() > most {
        return Err(ShortTextRefusal::Length);
    }
    Ok(Zeroizing::new(text.into()))
}

/* Whether a text somebody else sealed may be shown: not its normal form or ends, which versions of Unicode differ on. */
pub(crate) fn showable_short_text(text: &str, most: usize) -> bool {
    !text.chars().any(refused) && text.chars().count() <= most
}

/* Its length in UTF-8 (2 bytes, high byte first), the text, and zeros up to one length for all. */
pub(crate) fn pack_short_text(text: &str) -> Zeroizing<Vec<u8>> {
    let mut packed = Zeroizing::new(vec![0u8; SHORT_TEXT_BODY]);
    packed[..2].copy_from_slice(&(text.len() as u16).to_be_bytes());
    packed[2..2 + text.len()].copy_from_slice(text.as_bytes());
    packed
}

/* The text, or none if the bytes aren't one: another length, anything after it, not UTF-8. */
pub(crate) fn unpack_short_text(packed: &[u8]) -> Option<&str> {
    if packed.len() != SHORT_TEXT_BODY {
        return None;
    }
    let length = usize::from(u16::from_be_bytes([packed[0], packed[1]]));
    if length > SHORT_TEXT_BODY - 2 || packed[2 + length..].iter().any(|byte| *byte != 0) {
        return None;
    }
    std::str::from_utf8(&packed[2..2 + length]).ok()
}
