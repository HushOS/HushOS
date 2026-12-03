/*
 * A colour profile as its own header declares it (ICC.1, 7.2: its length first, "acsp" at 36), without
 * whatever a file holds after it: an image's metadata can be kept there, where every reader passes it
 * by and a writer that copies the profile whole carries it on. Null when the bytes aren't one, or its
 * tags aren't whole between its directory and its end.
 */
export function declaredProfile(bytes: Uint8Array): Uint8Array | null {
    // The header and the count of its tags.
    if (bytes.length < 132) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const length = view.getUint32(0);
    const named = String.fromCharCode(...bytes.subarray(36, 40)) === 'acsp';
    if (!named || length > bytes.length) return null;
    // Its table of tags and, after it, every tag, whole inside that length: a length that cuts one is damaged.
    const table = 132 + 12 * view.getUint32(128);
    if (table > length) return null;
    for (let at = 132; at < table; at += 12) {
        const start = view.getUint32(at + 4);
        if (start < table || start + view.getUint32(at + 8) > length) return null;
    }
    return bytes.subarray(0, length);
}
