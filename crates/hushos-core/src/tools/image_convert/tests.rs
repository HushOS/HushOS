//! The rules against e2e/fixtures/images/convert/convert.json, the table make.py works out on its
//! own and the web's twin (apps/web/src/lib/images/limits.ts) is held to as well.

use std::path::PathBuf;

use serde_json::Value;

use super::*;

fn table() -> Value {
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../e2e/fixtures/images/convert/convert.json");
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn format(name: &str) -> ImageFormat {
    match name {
        "jpeg" => ImageFormat::Jpeg,
        "png" => ImageFormat::Png,
        "webp" => ImageFormat::Webp,
        other => panic!("no format {other}"),
    }
}

#[test]
fn sizes_match_the_shared_table() {
    let table = table();
    let rows = table["sizes"].as_array().unwrap();
    assert!(rows.len() >= 10);
    for row in rows {
        let longest = row["longest"].as_u64().map(|value| value as u32);
        let size = image_convert_size(
            row["width"].as_u64().unwrap() as u32,
            row["height"].as_u64().unwrap() as u32,
            longest,
        );
        let out = &row["out"];
        assert_eq!(
            (u64::from(size.width), u64::from(size.height), size.resized),
            (
                out["width"].as_u64().unwrap(),
                out["height"].as_u64().unwrap(),
                out["resized"].as_bool().unwrap()
            ),
            "{row}"
        );
    }
}

#[test]
fn names_match_the_shared_table() {
    let table = table();
    for row in table["names"].as_array().unwrap() {
        let name = image_converted_name(
            row["source"].as_str().unwrap().into(),
            format(row["format"].as_str().unwrap()),
            row["resized"].as_bool().unwrap(),
        );
        assert_eq!(name, row["out"].as_str().unwrap(), "{row}");
    }
}

#[test]
fn never_enlarges_and_reaches_the_longest_side() {
    for (width, height) in [(5, 7), (4032, 3024), (1, 65_000), (u32::MAX, 3)] {
        for longest in [1, 2, 3, 100, 4096, 70_000] {
            let size = image_convert_size(width, height, Some(longest));
            assert!(size.width <= width && size.height <= height);
            assert_eq!(size.width.max(size.height), longest.min(width.max(height)));
            assert!(size.width.min(size.height) >= 1);
        }
    }
}

#[test]
fn limits_follow_the_device_memory() {
    // A 3 GB phone decodes at most 50 megapixels (a 48 MP photo fits), an 8 GB one the full 100.
    assert_eq!(image_convert_limits(3 << 30).max_pixels, 50_331_648);
    assert_eq!(image_convert_limits(8 << 30).max_pixels, IMAGE_CONVERT_MAX_PIXELS);
    // Little memory: the floor, and the card no later than the cap.
    let small = image_convert_limits(512 << 20);
    assert_eq!(small.max_pixels, 16_000_000);
    assert_eq!(small.card_pixels, 16_000_000);
    let big = image_convert_limits(64 << 30);
    assert_eq!((big.card_pixels, big.max_bytes, big.max_images), (24_000_000, 64 << 20, 200));
}

#[cfg(any(target_os = "ios", target_os = "macos"))]
mod webp {
    use super::*;

    /// Four quadrants of 16 x 16, the top-left one see-through when `alpha`.
    fn quadrants(alpha: bool) -> Vec<u8> {
        let mut rgba = Vec::new();
        for y in 0..16 {
            for x in 0..16 {
                let colour: [u8; 4] = match (x < 8, y < 8) {
                    (true, true) => [230, 20, 20, if alpha { 0 } else { 255 }],
                    (false, true) => [20, 200, 20, 255],
                    (true, false) => [20, 20, 230, 255],
                    (false, false) => [240, 240, 20, 255],
                };
                rgba.extend_from_slice(&colour);
            }
        }
        rgba
    }

    fn decode(webp: &[u8]) -> (u32, u32, Vec<u8>) {
        hushos_webp::decode_rgba(webp).expect("libwebp could not read it back")
    }

    fn chunks(webp: &[u8]) -> Vec<(String, Vec<u8>)> {
        let mut out = Vec::new();
        let mut at = 12;
        while at + 8 <= webp.len() {
            let size = u32::from_le_bytes(webp[at + 4..at + 8].try_into().unwrap()) as usize;
            out.push((
                String::from_utf8_lossy(&webp[at..at + 4]).into_owned(),
                webp[at + 8..at + 8 + size].to_vec(),
            ));
            at += 8 + size + (size & 1);
        }
        assert_eq!(at, webp.len(), "the chunks fill the file exactly");
        assert_eq!(u32::from_le_bytes(webp[4..8].try_into().unwrap()) as usize, webp.len() - 8);
        out
    }

    fn pixel(pixels: &[u8], x: usize, y: usize) -> [u8; 4] {
        let at = (y * 16 + x) * 4;
        pixels[at..at + 4].try_into().unwrap()
    }

    #[test]
    fn lossless_round_trips_every_pixel() {
        let source = quadrants(true);
        let webp = image_webp_encode(source.clone(), 16, 16, true, 92.0, None, None).unwrap();
        let (width, height, pixels) = decode(&webp);
        assert_eq!((width, height), (16, 16));
        // Every visible pixel exactly; a see-through one stays see-through (its colour is no one's to see).
        for (out, source) in pixels.chunks(4).zip(source.chunks(4)) {
            if source[3] == 0 {
                assert_eq!(out[3], 0);
            } else {
                assert_eq!(out, source);
            }
        }
    }

    #[test]
    fn lossy_keeps_the_colours_and_the_transparency() {
        let webp = image_webp_encode(quadrants(true), 16, 16, false, 92.0, None, None).unwrap();
        let (_, _, pixels) = decode(&webp);
        assert_eq!(pixel(&pixels, 2, 2)[3], 0);
        let blue = pixel(&pixels, 2, 13);
        assert!(blue[2] > 200 && blue[0] < 50 && blue[3] == 255, "{blue:?}");
    }

    #[test]
    fn profile_and_exif_go_in_an_extended_file_in_order() {
        let icc = b"a colour profile of odd length".to_vec();
        let exif = b"MM\0*\0\0\0\x08 the camera's details".to_vec();
        let webp =
            image_webp_encode(quadrants(true), 16, 16, false, 92.0, Some(icc.clone()), Some(exif.clone()))
                .unwrap();
        let chunks = chunks(&webp);
        let kinds: Vec<&str> = chunks.iter().map(|(kind, _)| kind.as_str()).collect();
        assert_eq!(kinds, ["VP8X", "ICCP", "ALPH", "VP8 ", "EXIF"]);
        let vp8x = &chunks[0].1;
        // ICC, alpha and EXIF flags; the canvas 16 x 16 (each stored less one).
        assert_eq!(vp8x[0], 0x20 | 0x10 | 0x08);
        assert_eq!(&vp8x[4..10], &[15, 0, 0, 15, 0, 0]);
        assert_eq!(chunks[1].1, icc);
        assert_eq!(chunks[4].1, exif);
        // Still a picture libwebp reads, upright and the same size.
        let (width, height, pixels) = decode(&webp);
        assert_eq!((width, height), (16, 16));
        assert_eq!(pixel(&pixels, 2, 2)[3], 0);

        // Lossless and opaque: no alpha flag, the VP8L bitstream kept as it was.
        let opaque = image_webp_encode(quadrants(false), 16, 16, true, 92.0, Some(icc), None).unwrap();
        let chunks = super::webp::chunks_of(&opaque);
        assert_eq!(
            chunks.iter().map(|(kind, _)| kind.as_str()).collect::<Vec<_>>(),
            ["VP8X", "ICCP", "VP8L"]
        );
        assert_eq!(chunks[0].1[0], 0x20);
        assert_eq!(decode(&opaque).2, quadrants(false));
    }

    fn chunks_of(webp: &[u8]) -> Vec<(String, Vec<u8>)> {
        chunks(webp)
    }

    #[test]
    fn refuses_pixels_that_are_not_all_there_and_sides_webp_cannot_hold() {
        let short = image_webp_encode(vec![0; 16 * 16 * 4 - 1], 16, 16, false, 92.0, None, None);
        assert_eq!(short, Err(ImageConvertError::Refused { code: "damaged".into() }));
        let wide = image_webp_encode(vec![0; 16_384 * 4], 16_384, 1, false, 92.0, None, None);
        assert_eq!(wide, Err(ImageConvertError::Refused { code: "too-large".into() }));
        // EXIF that isn't a TIFF structure (a JPEG's "Exif\0\0" prefix left on) is left out, not written broken.
        let prefixed =
            image_webp_encode(quadrants(false), 16, 16, false, 92.0, None, Some(b"Exif\0\0II*\0".to_vec()))
                .unwrap();
        assert!(!prefixed.windows(4).any(|window| window == b"EXIF"));
    }
}

mod exif {
    use super::*;

    fn fixture(name: &str) -> Vec<u8> {
        std::fs::read(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../e2e/fixtures/images/convert").join(name),
        )
        .unwrap()
    }

    fn contains(haystack: &[u8], needle: &[u8]) -> bool {
        haystack.windows(needle.len()).any(|window| window == needle)
    }

    /// IFD0's orientation, read independently of the code under test (a plain walk of the entries).
    fn orientation(tiff: &[u8]) -> Option<u16> {
        let little = tiff.starts_with(b"II");
        let u16_at = |at: usize| {
            if little {
                u16::from_le_bytes([tiff[at], tiff[at + 1]])
            } else {
                u16::from_be_bytes([tiff[at], tiff[at + 1]])
            }
        };
        let u32_at = |at: usize| {
            let b = [tiff[at], tiff[at + 1], tiff[at + 2], tiff[at + 3]];
            if little {
                u32::from_le_bytes(b)
            } else {
                u32::from_be_bytes(b)
            }
        };
        let ifd = u32_at(4) as usize;
        (0..usize::from(u16_at(ifd)))
            .map(|entry| ifd + 2 + entry * 12)
            .find(|&at| u16_at(at) == 0x0112)
            .map(|at| u16_at(at + 8))
    }

    #[test]
    fn a_jpeg_and_a_heic_give_their_exif_turned_upright() {
        for name in ["quadrants.jpg", "quadrants.heic"] {
            let tiff = image_exif(fixture(name)).unwrap_or_else(|| panic!("{name} has EXIF"));
            assert!(tiff.starts_with(b"II*\0") || tiff.starts_with(b"MM\0*"), "{name}");
            assert!(contains(&tiff, b"HushCanaryCam"), "{name}: the camera's make is kept");
            assert_eq!(orientation(&tiff), Some(1), "{name}");
        }
        // The source said 6 (a quarter turn): only the copy was changed.
        let source = fixture("quadrants.jpg");
        let at = source.windows(6).position(|window| window == b"Exif\0\0").unwrap() + 6;
        assert_eq!(orientation(&source[at..]), Some(6));
    }

    #[test]
    fn no_exif_where_there_is_none_or_it_is_broken() {
        assert_eq!(image_exif(fixture("wide.png")), None);
        assert_eq!(image_exif(fixture("quadrants-420.jpg")), None);
        // Every cut of the HEIC: never a panic, never bytes from past the cut.
        let heic = fixture("quadrants.heic");
        for length in (0..heic.len()).step_by(5) {
            if let Some(tiff) = image_exif(heic[..length].to_vec()) {
                assert!(contains(&heic[..length], &tiff[8..tiff.len().min(40)]));
            }
        }
    }

    #[test]
    fn exif_goes_where_each_format_keeps_it_and_reads_back() {
        let tiff = image_exif(fixture("quadrants.jpg")).unwrap();
        // A JPEG: after JFIF's APP0, before everything else.
        let jpeg = image_add_exif(fixture("quadrants-420.jpg"), tiff.clone()).unwrap();
        assert_eq!(&jpeg[..2], &[0xFF, 0xD8]);
        assert_eq!(image_exif(jpeg.clone()).as_deref(), Some(tiff.as_slice()));
        assert_eq!(jpeg.len(), fixture("quadrants-420.jpg").len() + tiff.len() + 10);
        // A PNG: an eXIf chunk with its CRC, before the image data.
        let png = image_add_exif(fixture("wide.png"), tiff.clone()).unwrap();
        assert_eq!(image_exif(png.clone()).as_deref(), Some(tiff.as_slice()));
        let exif_at = png.windows(4).position(|w| w == b"eXIf").unwrap();
        assert!(exif_at < png.windows(4).position(|w| w == b"IDAT").unwrap());
        let length = u32::from_be_bytes(png[exif_at - 4..exif_at].try_into().unwrap()) as usize;
        let mut crc = crc32fast::Hasher::new();
        crc.update(&png[exif_at..exif_at + 4 + length]);
        assert_eq!(&png[exif_at + 4 + length..exif_at + 8 + length], &crc.finalize().to_be_bytes());
        // Not a TIFF structure: refused, never written in.
        assert!(image_add_exif(fixture("wide.png"), b"Exif\0\0II*\0".to_vec()).is_err());
    }

    #[cfg(any(target_os = "ios", target_os = "macos"))]
    #[test]
    fn a_webp_gains_an_exif_chunk_and_keeps_its_profile() {
        let tiff = image_exif(fixture("quadrants.jpg")).unwrap();
        let mut rgba = Vec::new();
        for _ in 0..64 {
            rgba.extend_from_slice(&[20, 20, 230, 255]);
        }
        let with_profile =
            image_webp_encode(rgba, 8, 8, false, 90.0, Some(b"profile".to_vec()), None).unwrap();
        let webp = image_add_exif(with_profile, tiff.clone()).unwrap();
        assert_eq!(image_exif(webp.clone()).as_deref(), Some(tiff.as_slice()));
        assert!(contains(&webp, b"ICCP") && contains(&webp, b"profile"));
        assert_eq!(webp[12..16], *b"VP8X");
        assert_eq!(webp[20] & 0x28, 0x28);
        assert!(hushos_webp::decode_rgba(&webp).is_some());
    }
}
