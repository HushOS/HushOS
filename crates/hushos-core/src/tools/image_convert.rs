//! Image conversion's rules for the phones (docs/file-tools-design.md, feature (e)): how much of an
//! image a phone converts, the size each result comes out at and its name. The phones decode and
//! encode with their own codecs (ImageIO on iOS, ImageDecoder and Bitmap on Android, section 6);
//! what must agree with the web is here, held with the web's twin (apps/web/src/lib/images/limits.ts)
//! to e2e/fixtures/images/convert/convert.json.

use std::borrow::Cow;
use std::collections::HashMap;

use crate::tools::images_pdf::images_pdf_max_pixels;

const MIB: u64 = 1024 * 1024;

/// Past this an image gets the large-file card first.
pub const IMAGE_CONVERT_CARD_PIXELS: u64 = 24_000_000;
/// The most pixels an image may have anywhere (editing's limit), and the most bytes and images.
pub const IMAGE_CONVERT_MAX_PIXELS: u64 = 100_000_000;
pub const IMAGE_CONVERT_MAX_BYTES: u64 = 64 * MIB;
pub const IMAGE_CONVERT_MAX_IMAGES: u32 = 200;
/// A longest side asked for: at least this, at most what a JPEG holds.
pub const IMAGE_CONVERT_LONGEST_MIN: u32 = 16;
pub const IMAGE_CONVERT_LONGEST_MAX: u32 = 65_500;

/// The formats a conversion writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum ImageFormat {
    Jpeg,
    Png,
    Webp,
}

impl ImageFormat {
    fn extension(self) -> &'static str {
        match self {
            ImageFormat::Jpeg => "jpg",
            ImageFormat::Png => "png",
            ImageFormat::Webp => "webp",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ImageConvertLimits {
    pub card_pixels: u64,
    pub max_pixels: u64,
    pub max_bytes: u64,
    pub max_images: u32,
}

/// The limits on a device with `device_memory_bytes`: an image is decoded whole at four bytes a
/// pixel, so a sixty-fourth of the memory, 16 to 100 megapixels (as One PDF decodes), and the card
/// no later than that.
///
/// ```
/// let phone = hushos_core::image_convert_limits(4 << 30);
/// assert_eq!(phone.max_pixels, 67_108_864);
/// assert_eq!(phone.card_pixels, 24_000_000);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_convert_limits(device_memory_bytes: u64) -> ImageConvertLimits {
    let max_pixels = images_pdf_max_pixels(device_memory_bytes).min(IMAGE_CONVERT_MAX_PIXELS);
    ImageConvertLimits {
        card_pixels: IMAGE_CONVERT_CARD_PIXELS.min(max_pixels),
        max_pixels,
        max_bytes: IMAGE_CONVERT_MAX_BYTES,
        max_images: IMAGE_CONVERT_MAX_IMAGES,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct ConvertedSize {
    pub width: u32,
    pub height: u32,
    /// Made smaller; false when the image was already within the longest side asked for.
    pub resized: bool,
}

/// The size an upright image comes out at: its longest side brought down to `longest`, the other
/// in proportion, rounded to the nearest pixel (a half up) and at least 1. Never enlarged.
///
/// ```
/// let size = hushos_core::image_convert_size(4032, 3024, Some(2048));
/// assert_eq!((size.width, size.height, size.resized), (2048, 1536, true));
/// assert!(!hushos_core::image_convert_size(240, 160, Some(1024)).resized);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_convert_size(width: u32, height: u32, longest: Option<u32>) -> ConvertedSize {
    let side = width.max(height);
    let Some(longest) = longest.filter(|&longest| side > longest) else {
        return ConvertedSize { width, height, resized: false };
    };
    // Whole numbers throughout: (short * longest + side / 2) / side is the nearest, a half up.
    let short = |other: u32| {
        ((u64::from(other) * u64::from(longest) * 2 + u64::from(side)) / (2 * u64::from(side))).max(1) as u32
    };
    if width >= height {
        ConvertedSize { width: longest, height: short(height), resized: true }
    } else {
        ConvertedSize { width: short(width), height: longest, resized: true }
    }
}

/// "IMG_0001.HEIC" as JPEG is "IMG_0001.jpg", resized "IMG_0001 (resized).jpg"; the save path
/// takes the next free one in the folder.
///
/// ```
/// use hushos_core::{image_converted_name, ImageFormat};
/// assert_eq!(image_converted_name("IMG_0001.HEIC".into(), ImageFormat::Jpeg, true), "IMG_0001 (resized).jpg");
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_converted_name(source: String, format: ImageFormat, resized: bool) -> String {
    let base = match source.rfind('.') {
        Some(dot) if dot > 0 => &source[..dot],
        _ => source.as_str(),
    };
    // Trimmed of whitespace as JavaScript's trim() does (Unicode's White_Space, not only ASCII).
    let base = base.trim();
    let base = if base.is_empty() { "Image" } else { base };
    format!("{base}{}.{}", if resized { " (resized)" } else { "" }, format.extension())
}

// ---------------------------------------------------------------------------
// WebP for iOS
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Error))]
pub enum ImageConvertError {
    /* A code the app puts into words: `damaged`, `too-many-pixels`, `too-large`. */
    #[error("{code}")]
    Refused { code: String },
}

fn refused(code: &str) -> ImageConvertError {
    ImageConvertError::Refused { code: code.into() }
}

/// A WebP of unpremultiplied 8-bit RGBA, `width` by `height`, as the web's libvips writes one:
/// lossy at `quality` (0 to 100), or lossless; with the colour profile (`ICCP`) and the EXIF
/// (`EXIF`, the TIFF structure: "II" or "MM" first, as JPEG's APP1 holds after "Exif\0\0") in
/// an extended file when either is given. iOS's ImageIO reads WebP but can't write it.
#[cfg(any(target_os = "ios", target_os = "macos"))]
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_webp_encode(
    rgba: Vec<u8>,
    width: u32,
    height: u32,
    lossless: bool,
    quality: f32,
    icc: Option<Vec<u8>>,
    exif: Option<Vec<u8>>,
) -> Result<Vec<u8>, ImageConvertError> {
    let rgba = zeroize::Zeroizing::new(rgba);
    // WebP's own limit is 16,383 a side; the pixels must be all there.
    if width == 0 || height == 0 || width > 16_383 || height > 16_383 {
        return Err(refused("too-large"));
    }
    if rgba.len() as u64 != u64::from(width) * u64::from(height) * 4 {
        return Err(refused("damaged"));
    }
    let simple = hushos_webp::encode_rgba(&rgba, width, height, lossless, quality)
        .ok_or_else(|| refused("damaged"))?;
    let icc = icc.filter(|icc| !icc.is_empty());
    let exif = exif.filter(|exif| exif.starts_with(b"II") || exif.starts_with(b"MM"));
    if icc.is_none() && exif.is_none() {
        return Ok(simple);
    }
    webp_extended(&simple, width, height, icc.as_deref(), exif.as_deref()).ok_or_else(|| refused("damaged"))
}

/// The chunks of a simple WebP (`VP8 `, `VP8L`, or `VP8X` + `ALPH` + `VP8 ` for lossy with
/// alpha) rewritten as an extended one: `VP8X` with its flags, `ICCP`, the image's own chunks,
/// then `EXIF`, each padded to an even length, as the container specification orders them.
pub(crate) fn webp_extended(
    simple: &[u8],
    width: u32,
    height: u32,
    icc: Option<&[u8]>,
    exif: Option<&[u8]>,
) -> Option<Vec<u8>> {
    if simple.len() < 12 || &simple[..4] != b"RIFF" || &simple[8..12] != b"WEBP" {
        return None;
    }
    let mut image = Vec::new();
    let mut xmp: Option<&[u8]> = None;
    let mut alpha = false;
    let mut at = 12;
    while at + 8 <= simple.len() {
        let kind = &simple[at..at + 4];
        let size = u32::from_le_bytes(simple[at + 4..at + 8].try_into().ok()?) as usize;
        let end = at.checked_add(8)?.checked_add(size)?;
        if end > simple.len() {
            return None;
        }
        match kind {
            // The extended header is made again below; a profile or EXIF already there is replaced,
            // never written twice (a reader may take either), and XMP keeps its place at the end.
            b"VP8X" => {}
            b"ICCP" if icc.is_some() => {}
            b"EXIF" if exif.is_some() => {}
            b"XMP " => xmp = Some(&simple[at + 8..end]),
            b"ALPH" => {
                alpha = true;
                chunk(&mut image, kind, &simple[at + 8..end]);
            }
            b"VP8L" => {
                // Bit 28 of the header after its signature byte: the image uses alpha.
                alpha |= size >= 5 && simple[at + 8 + 4] & 0x10 != 0;
                chunk(&mut image, kind, &simple[at + 8..end]);
            }
            _ => chunk(&mut image, kind, &simple[at + 8..end]),
        }
        at = end + (size & 1);
    }
    let mut flags = 0u8;
    if icc.is_some() {
        flags |= 0x20;
    }
    if alpha {
        flags |= 0x10;
    }
    if exif.is_some() {
        flags |= 0x08;
    }
    if xmp.is_some() {
        flags |= 0x04;
    }
    let mut vp8x = vec![flags, 0, 0, 0];
    vp8x.extend_from_slice(&(width - 1).to_le_bytes()[..3]);
    vp8x.extend_from_slice(&(height - 1).to_le_bytes()[..3]);
    let mut body = b"WEBP".to_vec();
    chunk(&mut body, b"VP8X", &vp8x);
    if let Some(icc) = icc {
        chunk(&mut body, b"ICCP", icc);
    }
    body.extend_from_slice(&image);
    if let Some(exif) = exif {
        chunk(&mut body, b"EXIF", exif);
    }
    if let Some(xmp) = xmp {
        chunk(&mut body, b"XMP ", xmp);
    }
    let mut out = b"RIFF".to_vec();
    out.extend_from_slice(&u32::try_from(body.len()).ok()?.to_le_bytes());
    out.extend_from_slice(&body);
    Some(out)
}

fn chunk(out: &mut Vec<u8>, kind: &[u8], body: &[u8]) {
    out.extend_from_slice(kind);
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(body);
    if body.len() % 2 == 1 {
        out.push(0);
    }
}

// ---------------------------------------------------------------------------
// EXIF for Android
// ---------------------------------------------------------------------------
//
// Android's Bitmap.compress writes no metadata, and its ExifInterface writes only to a file (which
// would put the photo on disk in plaintext). So the phone reads the source's EXIF here, turns its
// orientation upright (the pixels are), and puts it into what Bitmap.compress made: an APP1 in a
// JPEG, an eXIf chunk in a PNG, an EXIF chunk in a WebP. Every read is bounded by the file.

/// The most EXIF carried over: what one JPEG APP1 segment holds.
const EXIF_MAX: usize = 65_533 - 6;

/// The source's EXIF as a TIFF structure ("II" or "MM" first), its orientation set to upright;
/// None when it has none (or none HushOS can read). JPEG (APP1), PNG (eXIf), WebP (EXIF) and HEIF
/// (the `Exif` item).
///
/// ```
/// assert_eq!(hushos_core::image_exif(b"not an image".to_vec()), None);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_exif(bytes: Vec<u8>) -> Option<Vec<u8>> {
    let bytes = zeroize::Zeroizing::new(bytes);
    let mut tiff = exif_block(&bytes).filter(|tiff| exif_fits(tiff))?.into_owned();
    upright(&mut tiff);
    Some(tiff)
}

/// The image's EXIF block as it is stored, whatever its size: JPEG's first APP1 "Exif\0\0" before
/// the scan, PNG's eXIf, WebP's EXIF (its "Exif\0\0" taken off) or HEIF's primary `Exif` item. A PNG
/// or WebP block may be larger than one JPEG segment; the image editor's location check reads it
/// all (`image_edit::location_in`), where carrying it on (`image_exif`) takes only what fits. A slice
/// of the file, so a reader that takes no block that large never copies one; only a HEIF's, gathered
/// from its extents and at most 1 MiB, is a copy.
pub(crate) fn exif_block(bytes: &[u8]) -> Option<Cow<'_, [u8]>> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        jpeg_exif(bytes).map(Cow::Borrowed)
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        png_chunks(bytes).into_iter().find(|(kind, _)| kind == b"eXIf").map(|(_, body)| Cow::Borrowed(body))
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        riff_chunks(bytes)
            .into_iter()
            .find(|(kind, _)| kind == b"EXIF")
            .map(|(_, body)| Cow::Borrowed(body.strip_prefix(b"Exif\0\0").unwrap_or(body)))
    } else if bytes.len() >= 8 && &bytes[4..8] == b"ftyp" {
        heif_exif(bytes).map(Cow::Owned)
    } else {
        None
    }
}

/// A TIFF structure HushOS carries: within one APP1 segment, starting as TIFF does, with room for
/// its header's first-directory offset (the web reads no shorter one).
fn exif_fits(tiff: &[u8]) -> bool {
    tiff.len() <= EXIF_MAX && is_tiff(tiff)
}

/// A block that starts as TIFF does, with its first directory's offset.
pub(crate) fn is_tiff(block: &[u8]) -> bool {
    block.len() >= 8 && (block.starts_with(b"II*\0") || block.starts_with(b"MM\0*"))
}

/// HEIF's Exif TIFF as `image_exif` reads it, before its orientation is set upright: the fuzz
/// crate's side of the web's `heifExtras` (apps/web/src/lib/images/differential.ts).
#[cfg(feature = "fuzzing")]
pub(crate) fn heif_tiff(bytes: &[u8]) -> Option<Vec<u8>> {
    heif_exif(bytes).filter(|tiff| exif_fits(tiff))
}

/// `encoded` (a JPEG, PNG or WebP Bitmap.compress made) with `exif` (a TIFF structure) put in.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_add_exif(encoded: Vec<u8>, exif: Vec<u8>) -> Result<Vec<u8>, ImageConvertError> {
    if exif.len() > EXIF_MAX || !(exif.starts_with(b"II*\0") || exif.starts_with(b"MM\0*")) {
        return Err(refused("damaged"));
    }
    if encoded.starts_with(&[0xFF, 0xD8]) {
        // After SOI and a JFIF APP0, where readers look for it.
        let mut at = 2;
        if encoded.len() >= 6 && encoded[2..4] == [0xFF, 0xE0] {
            at = 4 + usize::from(u16::from_be_bytes([encoded[4], encoded[5]]));
        }
        if at > encoded.len() {
            return Err(refused("damaged"));
        }
        let length = u16::try_from(exif.len() + 8).map_err(|_| refused("damaged"))?;
        let mut out = Vec::with_capacity(encoded.len() + exif.len() + 10);
        out.extend_from_slice(&encoded[..at]);
        out.extend_from_slice(&[0xFF, 0xE1]);
        out.extend_from_slice(&length.to_be_bytes());
        out.extend_from_slice(b"Exif\0\0");
        out.extend_from_slice(&exif);
        out.extend_from_slice(&encoded[at..]);
        return Ok(out);
    }
    if encoded.starts_with(b"\x89PNG\r\n\x1a\n") {
        // Before the image data, as the PNG extension says eXIf must be.
        let idat = png_idat(&encoded).ok_or_else(|| refused("damaged"))?;
        let mut chunk = Vec::with_capacity(exif.len() + 12);
        chunk.extend_from_slice(&(exif.len() as u32).to_be_bytes());
        chunk.extend_from_slice(b"eXIf");
        chunk.extend_from_slice(&exif);
        let mut crc = crc32fast::Hasher::new();
        crc.update(b"eXIf");
        crc.update(&exif);
        chunk.extend_from_slice(&crc.finalize().to_be_bytes());
        let mut out = encoded[..idat].to_vec();
        out.extend_from_slice(&chunk);
        out.extend_from_slice(&encoded[idat..]);
        return Ok(out);
    }
    if encoded.len() >= 30 && &encoded[..4] == b"RIFF" && &encoded[8..12] == b"WEBP" {
        let (width, height) = webp_canvas(&encoded).ok_or_else(|| refused("damaged"))?;
        let icc = riff_chunks(&encoded)
            .into_iter()
            .find(|(kind, _)| kind == b"ICCP")
            .map(|(_, body)| body.to_vec());
        return webp_extended(&encoded, width, height, icc.as_deref(), Some(&exif))
            .ok_or_else(|| refused("damaged"));
    }
    Err(refused("damaged"))
}

/// Where a PNG's first IDAT chunk starts (its length field), walking the chunks by their lengths:
/// the bytes "IDAT" inside another chunk (a profile, a CRC) are never taken for it.
fn png_idat(bytes: &[u8]) -> Option<usize> {
    let mut at = 8;
    while at + 12 <= bytes.len() {
        let length = u32::from_be_bytes(bytes[at..at + 4].try_into().ok()?) as usize;
        if &bytes[at + 4..at + 8] == b"IDAT" {
            return Some(at);
        }
        at = at.checked_add(12)?.checked_add(length)?;
    }
    None
}

/// The TIFF of the first APP1 "Exif\0\0" before the first scan.
fn jpeg_exif(bytes: &[u8]) -> Option<&[u8]> {
    let mut at = 2;
    while at + 4 <= bytes.len() {
        if bytes[at] != 0xFF {
            return None;
        }
        let marker = bytes[at + 1];
        if marker == 0xFF {
            at += 1;
            continue;
        }
        if marker == 0xDA || marker == 0xD9 {
            return None;
        }
        let length = usize::from(u16::from_be_bytes([bytes[at + 2], bytes[at + 3]]));
        if length < 2 || at + 2 + length > bytes.len() {
            return None;
        }
        let body = &bytes[at + 4..at + 2 + length];
        if marker == 0xE1 && body.starts_with(b"Exif\0\0") {
            return Some(&body[6..]);
        }
        at += 2 + length;
    }
    None
}

pub(crate) fn png_chunks(bytes: &[u8]) -> Vec<(&[u8], &[u8])> {
    let mut out = Vec::new();
    let mut at = 8;
    while at + 12 <= bytes.len() && out.len() < 4096 {
        let length = u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap_or_default()) as usize;
        let Some(end) = (at + 8).checked_add(length).filter(|&end| end + 4 <= bytes.len()) else { break };
        out.push((&bytes[at + 4..at + 8], &bytes[at + 8..end]));
        at = end + 4;
    }
    out
}

fn riff_chunks(bytes: &[u8]) -> Vec<(&[u8], &[u8])> {
    let mut out = Vec::new();
    let mut at = 12;
    while at + 8 <= bytes.len() && out.len() < 4096 {
        let length = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap_or_default()) as usize;
        let Some(end) = (at + 8).checked_add(length).filter(|&end| end <= bytes.len()) else { break };
        out.push((&bytes[at..at + 4], &bytes[at + 8..end]));
        at = end + (length & 1);
    }
    out
}

/// A WebP's canvas: VP8X's, VP8L's or VP8's own.
fn webp_canvas(bytes: &[u8]) -> Option<(u32, u32)> {
    let u24 = |b: &[u8]| u32::from(b[0]) | u32::from(b[1]) << 8 | u32::from(b[2]) << 16;
    for (kind, body) in riff_chunks(bytes) {
        match kind {
            b"VP8X" if body.len() >= 10 => return Some((u24(&body[4..7]) + 1, u24(&body[7..10]) + 1)),
            b"VP8L" if body.len() >= 5 => {
                let bits = u32::from_le_bytes(body[1..5].try_into().ok()?);
                return Some(((bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1));
            }
            b"VP8 " if body.len() >= 10 => {
                return Some((
                    u32::from(u16::from_le_bytes([body[6], body[7]]) & 0x3FFF),
                    u32::from(u16::from_le_bytes([body[8], body[9]]) & 0x3FFF),
                ))
            }
            _ => {}
        }
    }
    None
}

/// IFD0's orientation (tag 0x0112, a SHORT) set to 1, where there is one; nothing else changes.
fn upright(tiff: &mut [u8]) {
    let little = tiff.starts_with(b"II");
    let u16_at = |t: &[u8], at: usize| -> Option<u16> {
        let b: [u8; 2] = t.get(at..at + 2)?.try_into().ok()?;
        Some(if little { u16::from_le_bytes(b) } else { u16::from_be_bytes(b) })
    };
    let u32_at = |t: &[u8], at: usize| -> Option<u32> {
        let b: [u8; 4] = t.get(at..at + 4)?.try_into().ok()?;
        Some(if little { u32::from_le_bytes(b) } else { u32::from_be_bytes(b) })
    };
    let Some(ifd) = u32_at(tiff, 4).map(|at| at as usize) else { return };
    let Some(count) = u16_at(tiff, ifd) else { return };
    for entry in 0..usize::from(count) {
        let at = ifd + 2 + entry * 12;
        if u16_at(tiff, at) == Some(0x0112)
            && u16_at(tiff, at + 2) == Some(3)
            && u32_at(tiff, at + 4) == Some(1)
        {
            if let Some(value) = tiff.get_mut(at + 8..at + 10) {
                value.copy_from_slice(&if little { 1u16.to_le_bytes() } else { 1u16.to_be_bytes() });
            }
            return;
        }
    }
}

/// `tiff` (an EXIF block) with its Exif IFD's PixelXDimension and PixelYDimension (0xA002, 0xA003)
/// set to the picture it now describes, where they are there: a block copied from the source, or
/// written by an encoder for another picture, would otherwise give the wrong size.
///
/// ```
/// assert_eq!(hushos_core::image_exif_resize(b"no".to_vec(), 1, 1), b"no".to_vec());
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn image_exif_resize(tiff: Vec<u8>, width: u32, height: u32) -> Vec<u8> {
    let mut tiff = tiff;
    let little = tiff.starts_with(b"II");
    if !(little || tiff.starts_with(b"MM")) {
        return tiff;
    }
    let u16_at = |t: &[u8], at: usize| -> Option<u16> {
        let b: [u8; 2] = t.get(at..at + 2)?.try_into().ok()?;
        Some(if little { u16::from_le_bytes(b) } else { u16::from_be_bytes(b) })
    };
    let u32_at = |t: &[u8], at: usize| -> Option<u32> {
        let b: [u8; 4] = t.get(at..at + 4)?.try_into().ok()?;
        Some(if little { u32::from_le_bytes(b) } else { u32::from_be_bytes(b) })
    };
    let entries = |t: &[u8], ifd: usize| -> Vec<usize> {
        let count = u16_at(t, ifd).map_or(0, usize::from).min(512);
        (0..count).map(|entry| ifd + 2 + entry * 12).filter(|&at| at + 12 <= t.len()).collect()
    };
    let Some(ifd0) = u32_at(&tiff, 4).map(|at| at as usize) else { return tiff };
    let Some(exif_ifd) = entries(&tiff, ifd0)
        .into_iter()
        .find(|&at| u16_at(&tiff, at) == Some(0x8769))
        .and_then(|at| u32_at(&tiff, at + 8))
    else {
        return tiff;
    };
    for at in entries(&tiff, exif_ifd as usize) {
        let value = match u16_at(&tiff, at) {
            Some(0xA002) => width,
            Some(0xA003) => height,
            _ => continue,
        };
        if u32_at(&tiff, at + 4) != Some(1) {
            continue;
        }
        match u16_at(&tiff, at + 2) {
            // SHORT, left-justified in the value field.
            Some(3) if value <= u32::from(u16::MAX) => {
                let bytes = if little { (value as u16).to_le_bytes() } else { (value as u16).to_be_bytes() };
                tiff[at + 8..at + 10].copy_from_slice(&bytes);
            }
            Some(4) => {
                let bytes = if little { value.to_le_bytes() } else { value.to_be_bytes() };
                tiff[at + 8..at + 12].copy_from_slice(&bytes);
            }
            _ => {}
        }
    }
    tiff
}

/// HEIF's `Exif` item for the primary image: the one whose `cdsc` reference in `iref` names the
/// item `pitm` names, so another picture's camera or place in a collection never comes along.
fn heif_exif(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut found = heif_metadata(bytes, 0, bytes.len() as u64)?;
    let extents = found.items.swap_remove(found.exif?).spans?;
    let mut payload = Vec::new();
    for (start, end) in extents {
        payload.extend_from_slice(bytes.get(usize::try_from(start).ok()?..usize::try_from(end).ok()?)?);
    }
    let skip = read_be(&payload, 0, 4, payload.len())? as usize;
    payload.get(4usize.checked_add(skip)?..).map(<[u8]>::to_vec)
}

/// What a HEIF lists: every item, and which one is the primary image's `Exif`.
pub(crate) struct HeifMetadata {
    pub items: Vec<HeifItem>,
    pub exif: Option<usize>,
    /// The list was read to its end, every entry of it.
    pub whole: bool,
}

pub(crate) struct HeifItem {
    pub kind: [u8; 4],
    /// For an `Exif` or a `mime` item, the spans of the file it is in, in order: none when they can't be
    /// worked out, or are past the bound.
    pub spans: Option<Vec<(u64, u64)>>,
    /// A `mime` item that is an XMP packet as it is, not packed.
    pub is_xmp: bool,
}

/// `bytes`: the file, or its `meta` box alone (photo_info.rs reads no more at first), `from` there in the
/// file; `size`: the whole file's, which every span lies within.
pub(crate) fn heif_metadata(bytes: &[u8], from: u64, size: u64) -> Option<HeifMetadata> {
    let top = heif_boxes(bytes, 0, bytes.len())?;
    let meta = top.iter().find(|b| &b.0 == b"meta")?;
    let inner = heif_boxes(bytes, meta.1 + 4, meta.2)?;
    let get = |kind: &[u8; 4]| inner.iter().find(|b| &b.0 == kind).copied();
    let pitm = get(b"pitm")?;
    let primary = read_be(bytes, pitm.1 + 4, if *bytes.get(pitm.1)? == 0 { 2 } else { 4 }, pitm.2)?;
    let iinf = get(b"iinf")?;
    let iloc = get(b"iloc")?;
    let idat = get(b"idat");
    let version = *bytes.get(iinf.1)?;
    let entries_start = iinf.1 + 4 + if version == 0 { 2 } else { 4 };
    if entries_start > iinf.2 {
        return None;
    }
    let entries = heif_boxes(bytes, entries_start, iinf.2);
    let listed = read_be(bytes, iinf.1 + 4, if version == 0 { 2 } else { 4 }, iinf.2);
    let mut whole = entries.as_ref().is_some_and(|all| listed == Some(all.len() as u64));
    let mut ids = Vec::new();
    let mut items = Vec::new();
    for &(name, start, end) in entries.iter().flatten() {
        // A full box: one that doesn't hold its fields names no item.
        let version = read_be(bytes, start, 4, end).map_or(0, |fields| fields >> 24);
        let width = if version == 2 { 2 } else { 4 };
        let item = read_be(bytes, start + 4, width, end);
        let kind = read_be(bytes, start + 4 + width + 2, 4, end).map(|kind| (kind as u32).to_be_bytes());
        let (Some(id), Some(kind), true) = (item, kind, &name == b"infe" && version >= 2) else {
            whole = false;
            continue;
        };
        // Its name, its type and how it is packed, each to its NUL.
        let mut words = bytes[start + 4 + width + 6..end].split(|&byte| byte == 0).skip(1);
        let is_xmp =
            words.next() == Some(b"application/rdf+xml") && words.next().is_none_or(<[u8]>::is_empty);
        ids.push(id);
        items.push(HeifItem { kind, spans: None, is_xmp });
    }
    // Where those two kinds are, all of them in one reading of the table.
    let mut wanted: HashMap<u64, Vec<usize>> = HashMap::new();
    for (index, (&id, item)) in ids.iter().zip(&items).enumerate() {
        if matches!(&item.kind, b"Exif" | b"mime") {
            wanted.entry(id).or_default().push(index);
        }
    }
    heif_spans(bytes, iloc, idat, (from, size), |id, spans| {
        for index in wanted.remove(&id).unwrap_or_default() {
            items[index].spans.clone_from(&spans);
        }
    });
    let exif = get(b"iref").and_then(|iref| {
        // A full box of references, each `from` item to `count` items, ids 16-bit (version 0) or 32.
        let id_width = if *bytes.get(iref.1)? == 0 { 2 } else { 4 };
        heif_boxes(bytes, iref.1 + 4, iref.2)?.into_iter().filter(|r| &r.0 == b"cdsc").find_map(|r| {
            let from = read_be(bytes, r.1, id_width, r.2)?;
            let count = read_be(bytes, r.1 + id_width, 2, r.2)? as usize;
            let describes_primary = (0..count)
                .any(|i| read_be(bytes, r.1 + id_width + 2 + i * id_width, id_width, r.2) == Some(primary));
            let exif = ids.iter().zip(&items).position(|(&id, item)| id == from && &item.kind == b"Exif");
            exif.filter(|_| describes_primary)
        })
    });
    Some(HeifMetadata { items, exif, whole })
}

/// The largest item read, as the web reads (heif.ts): carrying an `Exif` on as it is
/// (`image_exif`) still takes only what fits a JPEG segment.
const HEIF_ITEM_MAX: u64 = 1024 * 1024;

/// The most extents `iloc` may list across all its items: a table of zero-width fields could
/// otherwise make millions of steps out of a few bytes.
const HEIF_EXTENTS_MAX: u64 = 4096;

pub(crate) type HeifBox = ([u8; 4], usize, usize);

pub(crate) fn heif_boxes(bytes: &[u8], start: usize, end: usize) -> Option<Vec<HeifBox>> {
    let mut out = Vec::new();
    let mut at = start;
    while at < end {
        if out.len() >= 1024 || at + 8 > end {
            return None;
        }
        let mut size = read_be(bytes, at, 4, end)? as usize;
        let mut header = 8;
        if size == 1 {
            size = usize::try_from(read_be(bytes, at + 8, 8, end)?).ok()?;
            header = 16;
        } else if size == 0 {
            size = end - at;
        }
        if size < header || at.checked_add(size)? > end {
            return None;
        }
        out.push((bytes[at + 4..at + 8].try_into().ok()?, at + header, at + size));
        at += size;
    }
    Some(out)
}

pub(crate) fn read_be(bytes: &[u8], at: usize, width: usize, end: usize) -> Option<u64> {
    if width == 0 {
        return Some(0);
    }
    if at.checked_add(width)? > end.min(bytes.len()) {
        return None;
    }
    Some(bytes[at..at + width].iter().fold(0u64, |value, &byte| value << 8 | u64::from(byte)))
}

/// Every item `iloc` places, in its order, until the table can't be read further: its id and the spans of the
/// file its data is in, in the file itself or in `idat`; none when they can't be worked out. `from`: where
/// `bytes` is in the file, `size` bytes long.
fn heif_spans(
    bytes: &[u8],
    iloc: HeifBox,
    idat: Option<HeifBox>,
    (from, size): (u64, u64),
    mut each: impl FnMut(u64, Option<Vec<(u64, u64)>>),
) -> Option<()> {
    let version = *bytes.get(iloc.1)?;
    if version > 2 {
        return None;
    }
    let end = iloc.2;
    let mut at = iloc.1 + 4;
    let sizes1 = read_be(bytes, at, 1, end)? as usize;
    let sizes2 = read_be(bytes, at + 1, 1, end)? as usize;
    at += 2;
    let (offset_size, length_size, base_size) = (sizes1 >> 4, sizes1 & 15, sizes2 >> 4);
    let index_size = if version == 0 { 0 } else { sizes2 & 15 };
    if ![offset_size, length_size, base_size, index_size].iter().all(|&size| matches!(size, 0 | 4 | 8)) {
        return None;
    }
    let id_width = if version < 2 { 2 } else { 4 };
    let items = read_be(bytes, at, id_width, end)?;
    at += id_width;
    if items > 4096 {
        return None;
    }
    let mut extents_seen = 0u64;
    for _ in 0..items {
        let item = read_be(bytes, at, id_width, end)?;
        at += id_width;
        let method = if version == 0 {
            0
        } else {
            at += 2;
            read_be(bytes, at - 2, 2, end)? & 15
        };
        let reference = read_be(bytes, at, 2, end)?;
        let base = read_be(bytes, at + 2, base_size, end)?;
        at += 2 + base_size;
        let extents = read_be(bytes, at, 2, end)?;
        at += 2;
        extents_seen += extents;
        if extents_seen > HEIF_EXTENTS_MAX {
            return None;
        }
        let place = match (method, idat) {
            (0, _) if reference == 0 => Some((0, size)),
            (1, Some(idat)) if reference == 0 => Some((from + idat.1 as u64, from + idat.2 as u64)),
            // In another file, or made of another item.
            _ => None,
        };
        let mut spans = place.map(|_| Vec::new());
        let mut total = 0u64;
        for _ in 0..extents {
            at += index_size;
            let offset = read_be(bytes, at, offset_size, end)?;
            let length = read_be(bytes, at + offset_size, length_size, end)?;
            at += offset_size + length_size;
            total = total.saturating_add(length);
            let span = place.and_then(|(origin, limit)| {
                let start = base.checked_add(offset)?.checked_add(origin)?;
                let stop = start.checked_add(length)?;
                (stop <= limit && total <= HEIF_ITEM_MAX).then_some((start, stop))
            });
            match (span, &mut spans) {
                (Some(span), Some(spans)) => spans.push(span),
                _ => spans = None,
            }
        }
        each(item, spans);
    }
    Some(())
}

#[cfg(test)]
mod tests;
