//! The kept EXIF against e2e/fixtures/images/edit/details/details.json, which make_details.py works
//! out from the tags it wrote and the web's twin (apps/web/src/lib/images/details.ts) is held to too.

use std::path::{Path, PathBuf};

use serde_json::Value as Json;
use sha2::{Digest, Sha256};

use super::*;
use crate::tools::image_convert::image_add_exif;

fn folder() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../e2e/fixtures/images/edit")
}

fn table() -> Json {
    serde_json::from_slice(&std::fs::read(folder().join("details/details.json")).unwrap()).unwrap()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len()).step_by(2).map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap()).collect()
}

/// A block in the smallest file its reader takes it from.
fn wrapped(tiff: &[u8], png: bool) -> Vec<u8> {
    let mut out;
    if png {
        out = b"\x89PNG\r\n\x1a\n".to_vec();
        out.extend_from_slice(&(tiff.len() as u32).to_be_bytes());
        out.extend_from_slice(b"eXIf");
        out.extend_from_slice(tiff);
        out.extend_from_slice(&[0; 4]);
    } else {
        out = vec![0xFF, 0xD8, 0xFF, 0xE1];
        out.extend_from_slice(&u16::try_from(tiff.len() + 8).unwrap().to_be_bytes());
        out.extend_from_slice(b"Exif\0\0");
        out.extend_from_slice(tiff);
        out.extend_from_slice(&[0xFF, 0xD9]);
    }
    out
}

#[test]
fn keeps_exactly_the_listed_tags_of_each_photo() {
    for row in table()["files"].as_array().unwrap() {
        let name = row["file"].as_str().unwrap();
        let source = std::fs::read(folder().join(name)).unwrap();
        let side = |key: &str| u32::try_from(row[key].as_u64().unwrap()).unwrap();
        let kept = image_edit_exif(source, side("width"), side("height"));
        assert_eq!(kept.as_deref().map(hex).as_deref(), row["exif"].as_str(), "{name}");
    }
}

#[test]
fn rebuilds_or_drops_every_block_of_the_table() {
    for row in table()["blocks"].as_array().unwrap() {
        let mut tiff = unhex(row["tiff"].as_str().unwrap());
        tiff.resize(tiff.len() + row["repeat"].as_u64().unwrap_or(0) as usize, 0);
        let source = wrapped(&tiff, row["png"].as_bool().unwrap_or(false));
        let kept = image_edit_exif(source, 40, 30);
        assert_eq!(kept.as_deref().map(hex).as_deref(), row["exif"].as_str(), "{}", row["name"]);
    }
}

/// What every list entry can take at most fits a JPEG's segment, so a kept block is never refused
/// by `image_add_exif`, and no tag is listed out of order (a directory must be sorted).
#[test]
fn the_longest_kept_block_fits_a_jpeg() {
    let size = |list: &[Kept]| -> u32 {
        assert!(list.windows(2).all(|pair| pair[0].tag < pair[1].tag));
        list.iter().map(|kept| 12 + kept.size * if kept.kind == Kind::Ratio { 8 } else { 4 } + 1).sum()
    };
    assert!(size(&IMAGE) + size(&CAMERA) + size(&PLACE) < 65_527);
}

/// A block larger than any read (a PNG's or a WebP's may be) is never copied out of the photo, only
/// looked at where it lies and left. (A HEIF's extents are refused before they are gathered:
/// image_convert/tests.rs.)
#[test]
fn a_block_past_the_limit_is_never_copied() {
    let tiff = [b"MM\0*".as_slice(), &vec![0; SOURCE_MAX + 1]].concat();
    let mut webp = b"RIFF\0\0\0\0WEBPEXIF".to_vec();
    webp.extend_from_slice(&(tiff.len() as u32).to_le_bytes());
    webp.extend_from_slice(&tiff);
    for photo in [wrapped(&tiff, true), webp] {
        let block = exif_block(&photo).unwrap();
        assert!(matches!(block, std::borrow::Cow::Borrowed(_)), "copied before its size was looked at");
        assert!(photo.as_ptr_range().contains(&block.as_ptr()));
        assert_eq!(image_edit_exif(photo.clone(), 4, 3), None);
    }
    let jpeg = wrapped(&tiff[..1000], false);
    assert!(matches!(exif_block(&jpeg), Some(std::borrow::Cow::Borrowed(_))));
}

#[test]
fn puts_a_block_into_each_format_as_the_web_does() {
    for row in table()["added"].as_array().unwrap() {
        let name = row["file"].as_str().unwrap();
        let encoded = std::fs::read(folder().join(name)).unwrap();
        let made = image_add_exif(encoded, unhex(row["exif"].as_str().unwrap())).unwrap();
        assert_eq!(hex(&Sha256::digest(&made)), row["sha256"].as_str().unwrap(), "{name}");
    }
}
