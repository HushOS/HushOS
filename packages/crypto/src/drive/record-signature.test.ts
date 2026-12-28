import { describe, expect, test } from 'vitest';
import fixture from '../../../../crates/hushos-core/fixtures/record-signature-cases.json';
import {
    halfId,
    packRecordSignature,
    readRecordSignature,
    rowWriter,
    type RecordSignature,
} from './record-signature';

/*
 * What a row keeps of a writer's signature, read as the core and the server read it. The cases are written by
 * hand (crates/hushos-core/fixtures/record-signature-cases.json): a row one of the three reads otherwise would
 * name another writer or another key.
 */
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const signature = bytes(fixture.signature);
const LINK = '0a1b2c3d-4e5f-4678-89ab-cdef01234567';

describe('a row’s signature', () => {
    test.each(fixture.cases)('$name', ({ served, read }) => {
        if (!read) return expect(() => readRecordSignature(bytes(served))).toThrow();
        const { is, ...rest } = read;
        const got = readRecordSignature(bytes(served));
        if (is === 'newer') return expect(got).toEqual({ is });
        expect(got).toEqual({ is, signature, ...rest });
        if (is === 'v2')
            expect(packRecordSignature({ ...rest, signature } as RecordSignature)).toEqual(
                bytes(served),
            );
    });

    test('is not packed where nobody could read it back', () => {
        const good: RecordSignature = {
            form: 'resealed',
            writer: 'account',
            version: 1,
            linkId: null,
            originVersion: null,
            held: false,
            signature,
        };
        expect(packRecordSignature(good)).toHaveLength(76);
        for (const bad of [
            { version: 0 },
            { linkId: LINK },
            { writer: 'link' as const },
            { writer: 'link' as const, linkId: LINK.toUpperCase() },
            { writer: 'link' as const, linkId: `${LINK}0` },
            { originVersion: 1 },
            { form: 'rekeyed' as const },
            { form: 'rekeyed' as const, originVersion: 0 },
            { version: 1.5 },
            { version: 2 ** 32 },
            { held: true },
            { signature: signature.slice(1) },
            { form: 'other' as 'written' },
        ])
            expect(() => packRecordSignature({ ...good, ...bad }), JSON.stringify(bad)).toThrow();
    });

    test('is read out of the middle of a larger buffer', () => {
        const row = bytes(fixture.cases.find(({ name }) => name === 'saved')!.served);
        const whole = new Uint8Array(200).fill(9);
        whole.set(row, 50);
        expect(readRecordSignature(whole.subarray(50, 126))).toMatchObject({
            version: 256,
            signature,
        });
    });

    test('names its writer with the row’s id, and its lattice half by its Ed25519 half', async () => {
        const kept = {
            form: 'written',
            version: 3,
            originVersion: null,
            held: false,
            signature,
        } as const;
        const account = { ...kept, writer: 'account', linkId: null } as const;
        expect(rowWriter(account, 'a')).toEqual({ kind: 'account', userId: 'a', keyVersion: 3 });
        // Its account was deleted, and the column with it. Never the link's word instead.
        expect(rowWriter(account, null)).toBeNull();
        // A link is named by what it signed with, whoever the row's column names.
        expect(rowWriter({ ...kept, writer: 'link', linkId: LINK }, 'a')).toEqual({
            kind: 'link',
            linkId: LINK,
            generation: 3,
        });
        expect(Buffer.from(await halfId(signature)).toString('hex')).toBe(fixture.half);
    });
});
