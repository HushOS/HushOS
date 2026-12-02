//! Photo details in Info against e2e/fixtures/images/info/info.json, which make_info.py writes by hand
//! from the tags it puts into each photo and the web's twin (apps/web/src/lib/images/photo-info.ts) is
//! held to too.

use std::cell::RefCell;
use std::path::{Path, PathBuf};

use serde_json::{json, Value as Json};

use super::*;

fn folder() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../e2e/fixtures/images")
}

fn table(key: &str) -> Vec<Json> {
    let all: Json = serde_json::from_slice(&std::fs::read(folder().join("info/info.json")).unwrap()).unwrap();
    all[key].as_array().unwrap().clone()
}

fn unhex(text: &Json) -> Vec<u8> {
    let text = text.as_str().unwrap();
    (0..text.len()).step_by(2).map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap()).collect()
}

/// As the table has it: what the photo doesn't say left out.
fn written(info: PhotoInfo) -> Json {
    let place = match info.place {
        PhotoPlace::None => Json::Null,
        PhotoPlace::Unread => json!("unread"),
        PhotoPlace::At { latitude_e6, longitude_e6 } => {
            json!({ "latitudeE6": latitude_e6, "longitudeE6": longitude_e6 })
        }
    };
    let mut all = json!({
        "taken": info.taken, "takenOffset": info.taken_offset, "camera": info.camera, "lens": info.lens,
        "exposure": info.exposure, "width": info.width, "height": info.height, "software": info.software,
        "author": info.author, "copyright": info.copyright, "caption": info.caption, "place": place,
        "offMap": info.off_map.then_some(true), "destination": info.destination.map(|to| json!({ "latitudeE6": to.latitude_e6, "longitudeE6": to.longitude_e6 })),
    });
    all.as_object_mut().unwrap().retain(|_, value| !value.is_null());
    all
}

#[test]
fn says_what_each_photo_says() {
    for row in table("files") {
        let bytes = std::fs::read(folder().join(row["file"].as_str().unwrap())).unwrap();
        assert_eq!(written(info_of(&bytes)), row["info"], "{}", row["file"]);
    }
}

#[test]
fn reads_or_refuses_every_block_of_the_table() {
    for row in table("blocks") {
        let tiff = unhex(&row["tiff"]);
        let length = u16::try_from(tiff.len() + 8).unwrap().to_be_bytes();
        let jpeg = [&[0xFF, 0xD8, 0xFF, 0xE1], length.as_slice(), b"Exif\0\0", &tiff, &[0xFF, 0xD9]].concat();
        assert_eq!(written(info_of(&jpeg)), row["info"], "{}", row["name"]);
    }
}

#[test]
fn names_no_place_only_where_every_part_is_known() {
    for row in table("walks") {
        assert_eq!(written(info_of(&unhex(&row["file"]))), row["info"], "{}", row["name"]);
    }
}

#[test]
fn reads_a_large_photo_only_where_it_says_something() {
    for row in table("plans") {
        let name = &row["name"];
        let mut bytes = vec![0; row["size"].as_u64().unwrap() as usize];
        for piece in row["pieces"].as_array().unwrap() {
            let (at, piece) = (piece[0].as_u64().unwrap() as usize, unhex(&piece[1]));
            bytes[at..at + piece.len()].copy_from_slice(&piece);
        }
        let reads = RefCell::new(Vec::new());
        let read = |offset: u64, length: u64| {
            reads.borrow_mut().push((offset, length));
            Ok(bytes[offset as usize..(offset + length) as usize].to_vec())
        };
        let found = look(&read, bytes.len() as u64, false).unwrap();
        assert_eq!(written(described(found)), row["info"], "{name}");
        let reads = reads.into_inner();
        if row["reads"].is_null() {
            assert!(reads.iter().map(|read| read.1).sum::<u64>() <= READ_MAX, "{name}");
        } else {
            assert_eq!(json!(reads), row["reads"], "{name}");
        }
    }
}

#[test]
fn opens_a_map_only_on_the_earth() {
    for row in table("addresses") {
        let at = |key: &str| i32::try_from(row[key].as_i64().unwrap()).unwrap();
        let (latitude, longitude) = (at("latitudeE6"), at("longitudeE6"));
        assert_eq!(json!(photo_map_address(latitude, longitude)), row["geo"], "{row}");
        if let Some(text) = row["text"].as_str() {
            assert_eq!(photo_coordinates(latitude, longitude), text);
        }
    }
    assert_eq!(photo_map_address(i32::MIN, 0), None);
}

struct Kept(Vec<u8>);

impl LocalSource for Kept {
    fn size(&self) -> u64 {
        self.0.len() as u64
    }
    fn read_at(&self, offset: u64, length: u64) -> Result<Vec<u8>, crate::tools::tools::FetchError> {
        Ok(self.0[offset as usize..(offset + length) as usize].to_vec())
    }
}

#[test]
fn says_nothing_once_its_run_has_ended() {
    let photo = std::fs::read(folder().join("edit/details/camera.jpg")).unwrap();
    let control = RunControl::new(60_000, None);
    let info = photo_info_local(Arc::new(Kept(photo.clone())), control.clone()).unwrap();
    assert_eq!(info.camera.as_deref(), Some("HushCanaryCam HushCanaryModel"));
    control.cancel();
    assert!(photo_info_local(Arc::new(Kept(photo)), control).is_err());
}
