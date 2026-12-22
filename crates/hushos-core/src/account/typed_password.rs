//! A password as someone typed it, for an account made two ways: until December 2026 the web's
//! boxes held 128 characters and cut a longer paste there without a word, and the phones took the
//! whole. The twin of `packages/auth/src/typed-password.ts`, held to `fixtures/cut-passwords.json`.

/// What the web's boxes held, in UTF-16 units. Never the limit for a new password, which may move.
const BOX_LENGTH: usize = 128;

/// `typed` as the web's box would have cut it, or `None` when the box held all of it: there is
/// then nothing else to try.
///
/// By UTF-16 units, as a browser's `maxLength` counts, and a character of two units that doesn't
/// fit is left out whole. Cut before NFC, as the browser did. Try it only once the password as
/// typed is wrong (`opaque_finish_login` answered `None`), and use the one that opened the account
/// for everything after it in the same step.
///
/// ```
/// use hushos_core::password_as_box_held;
/// assert_eq!(password_as_box_held("b".repeat(128)), None);
/// assert_eq!(password_as_box_held("b".repeat(140)), Some("b".repeat(128)));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn password_as_box_held(typed: String) -> Option<String> {
    let mut units = 0;
    for (at, character) in typed.char_indices() {
        units += character.len_utf16();
        if units > BOX_LENGTH {
            return Some(typed[..at].to_owned());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Case {
        name: String,
        of: String,
        repeat: usize,
        then: String,
        keeps: usize,
        utf8: usize,
    }

    #[derive(Deserialize)]
    struct Cases {
        cases: Vec<Case>,
    }

    #[test]
    fn a_long_password_is_cut_as_the_browser_cut_it() {
        let read: Cases = serde_json::from_str(include_str!("../../fixtures/cut-passwords.json"))
            .expect("the shared cases");
        assert!(read.cases.len() >= 8, "the web's cases are all here");
        for case in read.cases {
            let typed = case.of.repeat(case.repeat) + &case.then;
            let whole = typed.encode_utf16().count() <= 128;
            let held = password_as_box_held(typed.clone());
            assert_eq!(held.is_none(), whole, "{}", case.name);
            let held = held.unwrap_or_else(|| typed.clone());
            assert_eq!(held.encode_utf16().count(), case.keeps, "{}", case.name);
            assert_eq!(held.len(), case.utf8, "{}", case.name);
            assert!(typed.starts_with(&held), "{}", case.name);
        }
    }
}
