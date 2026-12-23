import { decryptKey, encryptKey } from '../primitives/aead';
import { encodeStatement, uuid } from '../primitives/canonical';
import { CryptoError, UnopenedError } from '../primitives/errors';
import { SIZES } from '../primitives/sizes';
import { hkdf } from '../trust/contacts';
import {
    LINK_TEXT_MAX_CHARACTERS,
    packShortText,
    showableShortText,
    tidyShortText,
    unpackShortText,
} from './short-text';

/*
 * What the person who made a link wrote about it for themselves: whom or what it is for
 * (docs/editable-links-design.md 4 and 17). Only they can read it, so it is sealed under a key from
 * their settings key (HKDF-SHA-256, salt 32 zero bytes, info "hushos/drive/link-note/v1") and not
 * under the item's, which everyone the link opens for holds. It names no key epoch: a key change
 * leaves it alone. The associated data ["hushos/drive/link-note",1,userId,workspaceId,nodeId,linkId]
 * binds it to one link.
 *
 * Envelope: a 24-byte nonce, then XChaCha20-Poly1305 of the note, padded to one length for all
 * (short-text.ts). The Rust core seals the same (drive/link_note.rs), held to
 * crates/hushos-core/fixtures/link-notes.json.
 */

const INFO = 'hushos/drive/link-note/v1';
const DOMAIN = 'hushos/drive/link-note';
export const LINK_NOTE_MAX_CHARACTERS = LINK_TEXT_MAX_CHARACTERS;
const UNREADABLE = 'This note could not be opened.';

export type LinkNoteContext = {
    userId: string;
    workspaceId: string;
    nodeId: string;
    linkId: string;
};

function context(ctx: LinkNoteContext) {
    const id = (value: string, what: string) => uuid(value.toLowerCase(), what);
    return encodeStatement([
        DOMAIN,
        1,
        id(ctx.userId, 'user id'),
        id(ctx.workspaceId, 'workspace id'),
        id(ctx.nodeId, 'node id'),
        id(ctx.linkId, 'link id'),
    ]);
}

function sealingKey(settingsKey: Uint8Array<ArrayBuffer>) {
    if (settingsKey.length !== 32) throw new CryptoError('Invalid settings key.');
    return hkdf(settingsKey, INFO);
}

/* The note as it is kept, NFC with its ends trimmed; '' is no note. Refused if it can't be one. */
export function cleanLinkNote(typed: string) {
    const { text, wrong } = tidyShortText(typed, LINK_NOTE_MAX_CHARACTERS);
    if (wrong === 'characters')
        throw new CryptoError('This note has characters that can’t be saved.');
    if (wrong)
        throw new CryptoError(`A note can have at most ${LINK_NOTE_MAX_CHARACTERS} characters.`);
    return text;
}

export async function sealLinkNote(
    typed: string,
    settingsKey: Uint8Array<ArrayBuffer>,
    ctx: LinkNoteContext,
) {
    const note = cleanLinkNote(typed);
    if (!note) throw new CryptoError('This note is empty.');
    const plaintext = packShortText(note);
    const key = await sealingKey(settingsKey);
    try {
        const nonce = crypto.getRandomValues(new Uint8Array(24));
        const envelope = new Uint8Array(SIZES.linkNote);
        envelope.set(nonce);
        envelope.set(await encryptKey(plaintext, key, nonce, context(ctx)), 24);
        return envelope;
    } finally {
        key.fill(0);
        plaintext.fill(0);
    }
}

/*
 * The note, or UnopenedError: sealed for another link or account, changed, or not a note's text. An id
 * that is none is a wrong call, not a note that doesn't open.
 */
export async function openLinkNote(
    envelope: Uint8Array,
    settingsKey: Uint8Array<ArrayBuffer>,
    ctx: LinkNoteContext,
) {
    const refused = () => new UnopenedError(UNREADABLE);
    if (envelope.length !== SIZES.linkNote) throw refused();
    const about = context(ctx);
    const key = await sealingKey(settingsKey);
    let plaintext: Uint8Array | undefined;
    try {
        plaintext = await decryptKey(envelope.subarray(24), key, envelope.subarray(0, 24), about);
        const note = unpackShortText(plaintext);
        if (!note || !showableShortText(note, LINK_NOTE_MAX_CHARACTERS)) throw refused();
        return note;
    } catch {
        throw refused();
    } finally {
        key.fill(0);
        plaintext?.fill(0);
    }
}
