//! A photo album, a folder that says it is one: the twin of `packages/drive/src/album.ts`, which says what
//! the two attributes are and what becomes of a cover that is no longer in the album. Both are held to
//! `fixtures/album-cases.json`.

use std::collections::HashMap;

use crate::primitives::error::{CoreError, CoreResult};

const ALBUM_ATTRIBUTE: &str = "album";
const COVER_ATTRIBUTE: &str = "cover";
const ALBUM: &str = "1";

/// Whether a folder is an album, by its attributes.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn is_album(attributes: HashMap<String, String>) -> bool {
    attributes.get(ALBUM_ATTRIBUTE).is_some_and(|value| value == ALBUM)
}

fn is_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// The photo somebody chose for an album's front; `None` for none, or for what is no id. Whether it is in
/// the album is [`album_cover`]'s.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn chosen_cover(attributes: HashMap<String, String>) -> Option<String> {
    attributes.get(COVER_ATTRIBUTE).filter(|id| is_id(id)).cloned()
}

/// The photo on an album's front, of those in it (`photos`, the newest first); `None` for an album without
/// any.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn album_cover(attributes: HashMap<String, String>, photos: Vec<String>) -> Option<String> {
    chosen_cover(attributes).filter(|chosen| photos.contains(chosen)).or_else(|| photos.into_iter().next())
}

/// A folder's attributes as an album's; every other one is kept as it is.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn with_album(attributes: HashMap<String, String>) -> HashMap<String, String> {
    let mut next = attributes;
    next.insert(ALBUM_ATTRIBUTE.to_owned(), ALBUM.to_owned());
    next
}

/// An album's attributes with this photo on its front, or with `None` whichever is the newest; every other
/// one is kept as it is. What is no id is refused.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn with_cover(
    attributes: HashMap<String, String>,
    photo: Option<String>,
) -> CoreResult<HashMap<String, String>> {
    let mut next = attributes;
    let Some(photo) = photo else {
        next.remove(COVER_ATTRIBUTE);
        return Ok(next);
    };
    let id = photo.to_ascii_lowercase();
    if !is_id(&id) {
        return Err(CoreError::Input("Choose a photo.".into()));
    }
    next.insert(COVER_ATTRIBUTE.to_owned(), id);
    Ok(next)
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    fn cases() -> Value {
        serde_json::from_str(include_str!("../../fixtures/album-cases.json")).unwrap()
    }
    fn attributes(value: &Value) -> HashMap<String, String> {
        serde_json::from_value(value.clone()).unwrap()
    }

    #[test]
    fn an_album_and_its_cover_are_read_as_the_cases_say() {
        for case in cases()["read"].as_array().unwrap() {
            let given = attributes(&case["attributes"]);
            assert_eq!(is_album(given.clone()), case["album"].as_bool().unwrap(), "{}", case["name"]);
            let photos = serde_json::from_value(case["photos"].clone()).unwrap();
            assert_eq!(album_cover(given, photos).as_deref(), case["cover"].as_str(), "{}", case["name"]);
        }
    }

    #[test]
    fn making_an_album_and_choosing_its_cover_keep_everything_else() {
        for case in cases()["written"].as_array().unwrap() {
            let given = attributes(&case["attributes"]);
            let made = match case["write"].as_str().unwrap() {
                "album" => Ok(with_album(given)),
                _ => with_cover(given, case["photo"].as_str().map(str::to_owned)),
            };
            match case.get("becomes") {
                Some(becomes) => assert_eq!(made.unwrap(), attributes(becomes), "{}", case["name"]),
                None => assert!(made.is_err(), "{}", case["name"]),
            }
        }
    }
}
