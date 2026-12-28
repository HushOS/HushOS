import { describe, expect, it } from 'vitest';
import { type Writer } from '../primitives/signature-batch';
import {
    recordStatement,
    type KeptOrigin,
    type SignedAs,
    type SignedRecord,
} from './signed-records';

const id = (digit: number) =>
    `${`${digit}`.repeat(8)}-${`${digit}`.repeat(4)}-4${`${digit}`.repeat(3)}-8${`${digit}`.repeat(3)}-${`${digit}`.repeat(12)}`;
const workspaceId = id(1);
const nodeId = id(2);
const root = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const envelope = new Uint8Array(100).fill(1);

const name: SignedRecord = {
    record: 'metadata',
    statement: { workspaceId, nodeId, kind: 'file', metadataVersion: 4 },
    envelope,
};
const version: SignedRecord = {
    record: 'version',
    statement: { workspaceId, nodeId, versionId: id(3), objectId: id(4), contentSuite: 4 },
    envelope,
    bytes: { root },
};
const sam: Writer = { kind: 'account', userId: id(5), keyVersion: 3 };
const maya: Writer = { kind: 'account', userId: id(6), keyVersion: 1 };
const link: Writer = { kind: 'link', linkId: id(5), generation: 3 };

const written = (writer: Writer): SignedAs => ({ form: 'written', writer });
const text = async (signed: SignedRecord, as: SignedAs) =>
    JSON.parse(new TextDecoder().decode(await recordStatement(signed, as)));

describe('the statement', () => {
    const sealed = 'zQDhyybhnYkZW_VnTl8_FeJ3ZQ9dTLxOeZ0XWy9nIyg';
    const origin: KeptOrigin = {
        writer: link,
        envelope: new Uint8Array([1]),
        signature: new Uint8Array(64).fill(2),
        keyEpoch: 7,
        keyEnvelope: new Uint8Array([3]),
        held: true,
    };

    it('is the array the design writes down', async () => {
        const digest = (await text(name, written(sam)))[8];
        expect(digest).toHaveLength(sealed.length);
        expect(await text(name, written(sam))).toEqual([
            'hushos/drive/sig/metadata',
            2,
            'written',
            ['account', id(5), 3],
            workspaceId,
            nodeId,
            'file',
            4,
            digest,
        ]);
        const all = await text(version, { form: 'rekeyed', writer: maya, origin });
        expect(all.slice(0, 11)).toEqual([
            'hushos/drive/sig/version',
            2,
            'rekeyed',
            ['account', id(6), 1],
            workspaceId,
            nodeId,
            id(3),
            id(4),
            4,
            digest,
            ['sha256', root],
        ]);
        expect(all[11]).toEqual(['link', id(5), 3]);
        expect(all.slice(14)).toMatchObject([7, expect.any(String), true]);
        expect(new Set([digest, all[12], all[13], all[15]]).size).toBe(4);
        expect(all).toHaveLength(17);
    });

    it('names the bytes of every file in suite 4, and of no older one', async () => {
        const older = { ...version.statement, contentSuite: 3 } as typeof version.statement;
        expect(
            (
                await text(
                    { ...version, statement: older, bytes: 'unread' } as SignedRecord,
                    written(sam),
                )
            ).at(-1),
        ).toEqual(['unread']);
        for (const wrong of [
            { ...version, bytes: 'unread' },
            { ...version, statement: older },
            { ...version, bytes: { root: root.slice(1) } },
            { ...version, statement: { ...older, contentSuite: 5 } },
        ])
            await expect(
                recordStatement(wrong as SignedRecord, written(sam)),
                JSON.stringify(wrong.bytes),
            ).rejects.toThrow();
        // A link signs none that names no bytes.
        expect((await text(version, written(link))).at(-1)).toEqual(['sha256', root]);
        for (const contentSuite of [1, 2, 3, 4])
            await expect(
                recordStatement(
                    {
                        ...version,
                        statement: { ...older, contentSuite },
                        bytes: 'unread',
                    } as SignedRecord,
                    written(link),
                ),
                `suite ${contentSuite}`,
            ).rejects.toThrow('Invalid file record.');
    });

    it('is another for another value of any field', async () => {
        const as: SignedAs = { form: 'rekeyed', writer: maya, origin };
        const change = (signed: SignedRecord, changed: SignedAs) =>
            recordStatement(signed, changed);
        const statement = version.statement as Record<string, unknown>;
        const variants = [
            await change(version, as),
            ...(await Promise.all(
                ['workspaceId', 'nodeId', 'versionId', 'objectId'].map((field) =>
                    change(
                        { ...version, statement: { ...statement, [field]: id(9) } } as SignedRecord,
                        as,
                    ),
                ),
            )),
            await change({ ...version, envelope: envelope.subarray(1) }, as),
            await change(
                { ...version, bytes: { root: root.replace('A', 'B') } } as SignedRecord,
                as,
            ),
            ...(await Promise.all(
                [
                    { writer: sam },
                    { envelope: new Uint8Array([9]) },
                    { signature: new Uint8Array(64) },
                    { keyEpoch: 8 },
                    { keyEnvelope: new Uint8Array([9]) },
                    { held: false },
                ].map((changed) =>
                    change(version, { ...as, origin: { ...origin, ...changed } } as SignedAs),
                ),
            )),
            await change(version, { ...as, writer: sam } as SignedAs),
            ...(await Promise.all(
                (['written', 'saved', 'resealed'] as const).map((form) =>
                    change(version, { form, writer: maya }),
                ),
            )),
        ];
        expect(new Set(variants.map((bytes) => new TextDecoder().decode(bytes))).size).toBe(17);
    });

    it('isn’t made of an origin that isn’t signed, or of a form nobody knows', async () => {
        const unsigned = { ...origin, signature: new Uint8Array(0) };
        await expect(
            recordStatement(name, { form: 'rekeyed', writer: maya, origin: unsigned }),
        ).rejects.toThrow('Invalid signature.');
        await expect(
            recordStatement(name, { form: 'made-up', writer: sam } as unknown as SignedAs),
        ).rejects.toThrow('Invalid signature form.');
        const link = { ...name, statement: { ...name.statement, kind: 'link' } };
        await expect(recordStatement(link as SignedRecord, written(sam))).rejects.toThrow(
            'Invalid node kind.',
        );
        const later = { ...version, statement: { ...version.statement, contentSuite: 5 } };
        for (const bytes of [{ root }, 'unread'])
            await expect(
                recordStatement({ ...later, bytes } as SignedRecord, written(sam)),
            ).rejects.toThrow('does not support');
    });
});
