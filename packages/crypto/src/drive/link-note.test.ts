import { describe, expect, test } from 'vitest';
import { cleanLinkNote, openLinkNote, sealLinkNote } from './link-note';
import { UnopenedError } from '../primitives/errors';
import { decode } from '../primitives/keys';
import shared from '../../../../crates/hushos-core/fixtures/link-notes.json';

/*
 * A link's private note opens for the account that wrote it and on the link it was written on, and
 * its length tells the server nothing. What passes for a note is the same on the web and in the
 * core, or a note saved on one would be unreadable on the other.
 */

const key = decode(shared.settingsKey) as Uint8Array<ArrayBuffer>;
const { ctx } = shared;
const OTHER = '0d4f2a1b-9c8e-4f7a-b6d5-e4c3b2a1f0e9';

function cleaned(typed: string) {
    try {
        return cleanLinkNote(typed);
    } catch {
        return null;
    }
}

describe('a link’s private note', () => {
    test.each(shared.typed)('takes or refuses, as the core does: $name', ({ typed, note }) => {
        expect(cleaned(typed)).toBe(note);
    });

    test('opens what the core sealed, and what the web did', async () => {
        for (const { note, envelope } of [shared.core, shared.web])
            expect(await openLinkNote(decode(envelope), key, ctx)).toBe(note);
    });

    test.each(shared.refused)('refuses a body that is no note: $name', async ({ envelope }) => {
        await expect(openLinkNote(decode(envelope), key, ctx)).rejects.toThrow(UnopenedError);
    });

    test.each(shared.badIds)('says a wrong call is one: $name', async ({ ctx: wrong }) => {
        const opened = openLinkNote(decode(shared.web.envelope), key, { ...ctx, ...wrong });
        const error = await opened.catch((caught: unknown) => caught);
        expect(error).toMatchObject({ message: expect.stringMatching(/^Invalid .* id\.$/) });
        expect(error).not.toBeInstanceOf(UnopenedError);
    });

    test('opens for its maker and its link only', async () => {
        const sealed = await sealLinkNote(' Erik ', key, ctx);
        expect(await openLinkNote(sealed, key, ctx)).toBe('Erik');
        for (const moved of [
            { userId: OTHER },
            { workspaceId: OTHER },
            { nodeId: OTHER },
            { linkId: OTHER },
        ])
            await expect(openLinkNote(sealed, key, { ...ctx, ...moved })).rejects.toThrow();
        await expect(openLinkNote(sealed, new Uint8Array(32).fill(8), ctx)).rejects.toThrow();
        const changed = sealed.slice();
        changed[60]! ^= 1;
        await expect(openLinkNote(changed, key, ctx)).rejects.toThrow();
    });

    test('is one length whatever it says, and never sealed empty', async () => {
        const [short, long] = await Promise.all(
            ['E', '😀'.repeat(100)].map((note) => sealLinkNote(note, key, ctx)),
        );
        expect(short!.length).toBe(long!.length);
        await expect(sealLinkNote('  ', key, ctx)).rejects.toThrow('empty');
    });
});
