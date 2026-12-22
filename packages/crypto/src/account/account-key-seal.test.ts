import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
    deriveAccountKeySealKey,
    openSealedAccountKey,
    sealWrappedAccountKey,
} from './account-key-seal-server';

const wrapped = new Uint8Array(randomBytes(48));
const userId = randomUUID();
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');

describe('the server seal over a stored account key', () => {
    /*
     * Fixed values, worked out apart from this code (in Python, from the RFCs): a change to
     * the label, the derivation, the layout or the associated data would leave every stored
     * account key unreadable, and a round trip would not notice.
     */
    test('derives the same key and opens a row sealed by an earlier build', async () => {
        const own = await deriveAccountKeySealKey(new Uint8Array(128).fill(7));
        expect(hex(own.key)).toBe(
            '8c068dfc81f9e676d6886505ffb3c27f965e3e5d932f9ad17426c7c9d0491c56',
        );
        expect(hex(own.id)).toBe('9d5b739f40f4b425');
        expect(
            await openSealedAccountKey({
                stored: new Uint8Array(
                    Buffer.from(
                        '019d5b739f40f4b425000102030405060708090a0b0c0d0e0f10111213141516179c1745048f2e2dd2c8c3a2bb811f3238fd75d7edf0f656dbdc5061f8fa429b5f248079caf81f5313626064b3714b7107cee324c089002ac9c3107b5c3b10cf9f',
                        'hex',
                    ),
                ),
                userId: '0b0e7a52-7c55-4a0c-9d7e-1f2a3b4c5d6e',
                credentialVersion: 3,
                with: own,
            }),
        ).toEqual({ wrapped: new Uint8Array(48).fill(9) });
    });

    test('opens only for its account and credential version, under its key, unchanged', async () => {
        const own = await deriveAccountKeySealKey(new Uint8Array(randomBytes(128)));
        const other = await deriveAccountKeySealKey(new Uint8Array(randomBytes(128)));
        const row = { userId, credentialVersion: 2 };
        const stored = await sealWrappedAccountKey({ wrapped, ...row, with: own });
        const open = (input: Partial<Parameters<typeof openSealedAccountKey>[0]>) =>
            openSealedAccountKey({ stored, ...row, with: own, ...input });
        // The client's bytes are nowhere in what is stored.
        expect(hex(stored)).not.toContain(hex(wrapped.slice(0, 8)));
        // However the id is written: Postgres and callers may differ in case.
        expect(await open({ userId: userId.toUpperCase() })).toEqual({ wrapped });

        expect(await open({ userId: randomUUID() })).toEqual({ refused: 'damaged' });
        expect(await open({ credentialVersion: 3 })).toEqual({ refused: 'damaged' });
        expect(await open({ with: other })).toEqual({ refused: 'other-key' });
        for (const at of [0, 9, 33, 96]) {
            const changed = new Uint8Array(stored);
            changed[at]! ^= 1;
            expect(await open({ stored: changed }), `${at}`).toEqual({ refused: 'damaged' });
        }
    });
});
