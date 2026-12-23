import { CryptoError } from '../primitives/errors';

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

/*
 * What shows as nothing on a screen: spaces, and the characters Unicode lets a font leave out
 * (joiners, fillers, variation selectors, tags). Written out, so that it is the core's list whatever
 * version of Unicode either is built with.
 */
const VISIBLE =
    // oxlint-disable-next-line no-misleading-character-class -- each of these alone is meant
    /[^\p{White_Space}\u{00AD}\u{034F}\u{061C}\u{115F}\u{1160}\u{17B4}\u{17B5}\u{180B}-\u{180F}\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}-\u{206F}\u{2800}\u{3164}\u{FE00}-\u{FE0F}\u{FEFF}\u{FFA0}\u{FFF0}-\u{FFFB}\u{1BCA0}-\u{1BCA3}\u{1D159}\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}]/u;

/* Whether there is anything to see: joiners inside a name or an emoji are fine, a name of nothing else isn't. */
export function showsSomething(text: string) {
    return VISIBLE.test(text);
}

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

/* A link's title as it is kept; '' is none. Refused if it can't be one. */
export function cleanLinkTitle(typed: string) {
    const { text, wrong } = tidyShortText(typed, LINK_TEXT_MAX_CHARACTERS);
    if (wrong === 'characters')
        throw new CryptoError('This title has characters that can’t be saved.');
    if (wrong)
        throw new CryptoError(`A title can have at most ${LINK_TEXT_MAX_CHARACTERS} characters.`);
    return text;
}

/* The name a sender typed as it is sent; null for none. Refused if it can't be one, for the page to say so. */
export function cleanSenderName(typed: string) {
    const { text, wrong } = tidyShortText(typed, SENDER_NAME_MAX_CHARACTERS);
    if (wrong === 'characters' || (text && !showsSomething(text)))
        throw new CryptoError('This name has characters that can’t be sent.');
    if (wrong)
        throw new CryptoError(`A name can have at most ${SENDER_NAME_MAX_CHARACTERS} characters.`);
    return text || null;
}
