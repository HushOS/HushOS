/*
 * A line somebody types beside a link: its title, a sender's name (docs/editable-links-design.md
 * 17). The Rust core takes and refuses the same (drive/short_text.rs), held to
 * crates/hushos-core/fixtures/add-files-cases.json.
 */

/* The most characters a title or a note may have, and a sender's name. */
export const LINK_TEXT_MAX_CHARACTERS = 100;
export const SENDER_NAME_MAX_CHARACTERS = 60;
/* A sealed text's one length: two bytes of its own length, and four for every character it may have. */
export const SHORT_TEXT_BYTES = 2 + 4 * LINK_TEXT_MAX_CHARACTERS;
/* Written out, since the engines and the core differ in what their own trim takes. */
const OUTER_SPACE = /^[\p{White_Space}\uFEFF]+|[\p{White_Space}\uFEFF]+$/gu;
/* Control characters, line breaks, what sets the direction of text, and half of a surrogate pair. */
const REFUSED = /[\p{Cc}\p{Cs}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

/* As it is kept: NFC with its ends trimmed. What is wrong with it, if anything, is for the caller to say. */
export function tidyShortText(typed: string, most: number) {
    const text = typed.normalize('NFC').replace(OUTER_SPACE, '');
    const wrong = REFUSED.test(text)
        ? 'characters'
        : Array.from(text).length > most
          ? 'length'
          : null;
    return { text, wrong } as const;
}

/* Whether a text somebody else sealed may be shown: not its normal form or ends, which versions of Unicode differ on. */
export function showableShortText(text: string, most: number) {
    return !REFUSED.test(text) && Array.from(text).length <= most;
}

/* Its length in UTF-8 (2 bytes, high byte first), the text, and zeros up to one length for all. */
export function packShortText(text: string) {
    const bytes = new TextEncoder().encode(text);
    const packed = new Uint8Array(SHORT_TEXT_BYTES);
    new DataView(packed.buffer).setUint16(0, bytes.length);
    packed.set(bytes, 2);
    bytes.fill(0);
    return packed;
}

/* The text, or null if the bytes aren't one: another length, anything after it, not UTF-8. */
export function unpackShortText(packed: Uint8Array) {
    if (packed.length !== SHORT_TEXT_BYTES) return null;
    const length = (packed[0]! << 8) | packed[1]!;
    if (length > SHORT_TEXT_BYTES - 2 || packed.subarray(2 + length).some((byte) => byte))
        return null;
    try {
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            packed.subarray(2, 2 + length),
        );
    } catch {
        return null;
    }
}
