//! libwebp's simple encoder (and decoder, for tests) behind a safe interface: the one place the
//! image conversion's WebP path (docs/file-tools-design.md, feature (e), iOS) touches C. The core
//! (`#![forbid(unsafe_code)]`) builds the container around what this returns.

/// Unpremultiplied 8-bit RGBA, `width` by `height`, as a simple WebP file: lossy at `quality`
/// (0 to 100) or lossless. None when the pixels don't fill the sides, a side is past WebP's 16,383,
/// or libwebp refuses.
pub fn encode_rgba(rgba: &[u8], width: u32, height: u32, lossless: bool, quality: f32) -> Option<Vec<u8>> {
    if width == 0 || height == 0 || width > 16_383 || height > 16_383 {
        return None;
    }
    if rgba.len() as u64 != u64::from(width) * u64::from(height) * 4 {
        return None;
    }
    let stride = width as i32 * 4;
    let mut out: *mut u8 = std::ptr::null_mut();
    // SAFETY: `rgba` holds `height` rows of `stride` bytes (checked above); libwebp writes the
    // address of a buffer it allocated to `out` and returns its length, or 0 with none allocated.
    let length = unsafe {
        if lossless {
            libwebp_sys::WebPEncodeLosslessRGBA(rgba.as_ptr(), width as i32, height as i32, stride, &mut out)
        } else {
            libwebp_sys::WebPEncodeRGBA(
                rgba.as_ptr(),
                width as i32,
                height as i32,
                stride,
                quality.clamp(0.0, 100.0),
                &mut out,
            )
        }
    };
    take(out, length)
}

/// A WebP file decoded to RGBA (its width, height and pixels), or None.
pub fn decode_rgba(webp: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let (mut width, mut height) = (0i32, 0i32);
    // SAFETY: libwebp reads `webp.len()` bytes and returns a buffer of width * height * 4 bytes
    // it allocated, or null.
    let out = unsafe { libwebp_sys::WebPDecodeRGBA(webp.as_ptr(), webp.len(), &mut width, &mut height) };
    if width <= 0 || height <= 0 {
        if !out.is_null() {
            // SAFETY: allocated by libwebp above.
            unsafe { libwebp_sys::WebPFree(out.cast()) };
        }
        return None;
    }
    let pixels = take(out, width as usize * height as usize * 4)?;
    Some((width as u32, height as u32, pixels))
}

/// Copies `length` bytes libwebp allocated at `out`, then frees them.
fn take(out: *mut u8, length: usize) -> Option<Vec<u8>> {
    if out.is_null() || length == 0 {
        return None;
    }
    // SAFETY: libwebp returned `length` bytes at `out`; they are copied before WebPFree.
    unsafe {
        let bytes = std::slice::from_raw_parts(out, length).to_vec();
        libwebp_sys::WebPFree(out.cast());
        Some(bytes)
    }
}
