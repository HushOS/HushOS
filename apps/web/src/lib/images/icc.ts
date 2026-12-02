/*
 * A colour profile as its own header declares it (ICC.1, 7.2: its length first, "acsp" at 36), without
 * whatever a file holds after it: an image's metadata can be kept there, where every reader passes it
 * by and a writer that copies the profile whole carries it on. Null when the bytes aren't one, or end
 * before it does.
 */
export function declaredProfile(bytes: Uint8Array): Uint8Array | null {
    // The header and the count of its tags.
    if (bytes.length < 132) return null;
    const length = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
    const named = String.fromCharCode(...bytes.subarray(36, 40)) === 'acsp';
    return named && length >= 132 && length <= bytes.length ? bytes.subarray(0, length) : null;
}
