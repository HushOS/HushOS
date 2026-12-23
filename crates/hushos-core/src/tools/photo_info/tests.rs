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
        let found = look(&read, bytes.len() as u64, false, READ_MAX).unwrap();
        assert_eq!(written(described(found)), row["info"], "{name}");
        let reads = reads.into_inner();
        if row["reads"].is_null() {
            assert!(reads.iter().map(|read| read.1).sum::<u64>() <= READ_MAX, "{name}");
        } else {
            assert_eq!(json!(reads), row["reads"], "{name}");
        }
    }
}

/// A PNG whose XMP has one tag with `said` in it, each `count` long, and nothing else that isn't known.
fn one_tag(count: usize, said: fn(usize) -> String) -> Vec<u8> {
    let said: String = (0..count).map(said).collect();
    let packet = format!(
        "XML:com.adobe.xmp\0\0\0\0\0<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\" xml:lang=\"\"{said}/>"
    );
    let chunk = |kind: &[u8; 4], body: &[u8]| {
        [&u32::try_from(body.len()).unwrap().to_be_bytes(), kind.as_slice(), body, &[0; 4]].concat()
    };
    let header = [0, 0, 0, 40, 0, 0, 0, 30, 8, 2, 0, 0, 0];
    let png = [chunk(b"IHDR", &header), chunk(b"iTXt", packet.as_bytes()), chunk(b"IEND", b"")].concat();
    [b"\x89PNG\r\n\x1a\n".as_slice(), &png].concat()
}

/// A declaration, an attribute and an element each cost the reader the same, however a file spends them.
#[test]
fn xmp_is_read_for_so_many_names_and_no_more() {
    let kinds: [fn(usize) -> String; 2] = [|at| format!(" xmlns:n{at}='{at}'"), |_| " xml:lang=''".into()];
    for kind in kinds {
        // The tag, its declaration and its language come first.
        assert_eq!(info_of(&one_tag(XMP_NAMES_MAX - 3, kind)).place, PhotoPlace::None);
        assert_eq!(info_of(&one_tag(XMP_NAMES_MAX - 2, kind)).place, PhotoPlace::Unread);

        // A tag of eight times as many: it stops among them, instead of reading the tag and then counting.
        let said: String = (0..8 * XMP_NAMES_MAX).map(kind).collect();
        let tag = format!("<rdf:RDF{said}/>");
        let mut reader = XmpReader::new(&tag);
        assert!(reader.names().is_none());
        assert_eq!(reader.read, XMP_NAMES_MAX + 1);
        let most: usize = (0..XMP_NAMES_MAX).map(|at| kind(at).len()).sum();
        assert!(tag.len() - reader.rest.len() <= "<rdf:RDF".len() + most + 1);
    }
}

/// The lists both readers go by, held to the one written in make_info.py: neither knows a kind the other doesn't.
#[test]
fn knows_what_the_web_knows_and_nothing_more() {
    let all: Json = serde_json::from_slice(&std::fs::read(folder().join("info/info.json")).unwrap()).unwrap();
    let words = |kinds: &[&[u8; 4]]| {
        json!(kinds.iter().map(|kind| String::from_utf8_lossy(*kind)).collect::<Vec<_>>())
    };
    let xmp: serde_json::Map<_, _> = XMP_KNOWN
        .iter()
        .map(|(space, names)| (space.to_string(), json!(names.split(' ').collect::<Vec<_>>())))
        .collect();
    assert_eq!(xmp.len(), XMP_KNOWN.len());
    assert_eq!(
        json!({
            "xmp": xmp, "pngChunks": words(&PNG_PLAIN), "heifItems": words(&HEIF_PICTURES),
            "pngWords": PNG_WORDS.map(String::from_utf8_lossy), "samsungWords": SAMSUNG_WORDS.map(String::from_utf8_lossy), "heifBoxes": words(&HEIF_PLAIN), "heifProperties": words(&HEIF_PROPERTIES),
        }),
        all["lists"]
    );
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
