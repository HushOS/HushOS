import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { mlDsa87Keypair } from '../primitives/pq-v3';
import { signBatch, type Writer } from '../primitives/signature-batch';
import {
    metadataResealedStatement,
    metadataSavedStatement,
    metadataStatement,
    signStatement,
    versionStatement,
} from '../primitives/signatures';
import { sealSignedVersion, signedVersionContext } from './content-v4';
import {
    metadataContext,
    originOpeningKey,
    rekeyEnvelope,
    sealMetadata,
    wrapOriginKey,
} from './drive';
import {
    keptOriginBound,
    keptOriginIntegrity,
    recordIntegrity,
    recordStatement,
    wholeIntegrity,
    type KeptOrigin,
    type SignedAs,
    type SignedRecord,
    type TrustedWriter,
    type WriterKeys,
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
const samBefore: Writer = { ...sam, keyVersion: 2 };
const maya: Writer = { kind: 'account', userId: id(6), keyVersion: 1 };
const link: Writer = { kind: 'link', linkId: id(5), generation: 3 };

type Keys = WriterKeys & { signingKey: Uint8Array; mlDsaSecretKey: Uint8Array };
let keys: { sam: Keys; samBefore: Keys; maya: Keys; link: Keys };
beforeAll(async () => {
    await sodium.ready;
    const pair = (writer: Writer, seed: number): Keys => {
        const ed25519 = sodium.crypto_sign_seed_keypair(new Uint8Array(32).fill(seed));
        const mlDsa = mlDsa87Keypair(new Uint8Array(32).fill(seed));
        return {
            writer,
            signingPublicKey: ed25519.publicKey,
            signingKey: ed25519.privateKey,
            mlDsaPublicKey: mlDsa.publicKey,
            mlDsaSecretKey: mlDsa.secretKey,
        };
    };
    keys = {
        sam: pair(sam, 1),
        samBefore: pair(samBefore, 2),
        maya: pair(maya, 3),
        // The very keys Sam has.
        link: pair(link, 1),
    };
});
const trust = (current: Keys, retired: Keys[] = [], seen = false): TrustedWriter => ({
    current,
    retired,
    seen,
});
const written = (writer: Writer): SignedAs => ({ form: 'written', writer });
async function sign(signed: SignedRecord, as: SignedAs, by: Keys) {
    const message = await recordStatement(signed, as);
    const batch = await signBatch([message], as.writer, by.mlDsaSecretKey);
    return {
        signature: await signStatement(message, by.signingKey),
        proof: { ...batch.places[0]!, signature: batch.signature },
    };
}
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

describe('a record as it is read', () => {
    it('is its writer’s with both halves, and by the form they signed', async () => {
        for (const [form, listed] of [
            ['written', 'verified'],
            ['saved', 'saved-from-link'],
            ['resealed', 'resealed'],
        ] as const) {
            const as: SignedAs = { form, writer: sam };
            const { signature, proof } = await sign(version, as, keys.sam);
            const found = await recordIntegrity(version, as, signature, trust(keys.sam));
            expect(found).toBe(listed);
            expect(await wholeIntegrity(version, as, found, proof, trust(keys.sam))).toBe(listed);
        }
    });

    it('reads as seen under keys nobody compared, and as retired under replaced ones', async () => {
        const { signature, proof } = await sign(name, written(sam), keys.sam);
        expect(
            await recordIntegrity(name, written(sam), signature, trust(keys.sam, [], true)),
        ).toBe('seen');
        const old = written(samBefore);
        const before = await sign(name, old, keys.samBefore);
        const both = trust(keys.sam, [keys.samBefore]);
        const listed = await recordIntegrity(name, old, before.signature, both);
        expect(listed).toBe('retired-key');
        expect(await wholeIntegrity(name, old, listed, before.proof, both)).toBe('retired-key');
        // The lattice half of the keys he has now is none of the pair he had.
        expect(await wholeIntegrity(name, old, listed, proof, both)).toBe('bad-signature');
    });

    it('never tries a half under another key version than the one signed', async () => {
        const as = written(samBefore);
        const { signature } = await sign(name, as, keys.sam);
        expect(await recordIntegrity(name, as, signature, trust(keys.sam, [keys.samBefore]))).toBe(
            'bad-signature',
        );
        // A version the reader holds no keys for is somebody it can't name, not a forgery by Sam.
        expect(await recordIntegrity(name, as, signature, trust(keys.sam))).toBe('unknown-signer');
        expect(await recordIntegrity(name, as, signature, null)).toBe('unknown-signer');
    });

    it('is no person’s when a link signed it, with the very same keys', async () => {
        const { signature, proof } = await sign(name, written(link), keys.link);
        expect(await recordIntegrity(name, written(link), signature, trust(keys.link))).toBe(
            'verified',
        );
        expect(await recordIntegrity(name, written(link), signature, trust(keys.sam))).toBe(
            'unknown-signer',
        );
        const asSam = await recordIntegrity(name, written(sam), signature, trust(keys.sam));
        expect(asSam).toBe('bad-signature');
        expect(await wholeIntegrity(name, written(sam), 'verified', proof, trust(keys.sam))).toBe(
            'bad-signature',
        );
    });

    it('is never good on one half', async () => {
        const as = written(sam);
        const good = await sign(name, as, keys.sam);
        const other = await sign(version, as, keys.sam);
        const by = trust(keys.sam);
        expect(await recordIntegrity(name, as, null, by)).toBe('unsigned');
        expect(await recordIntegrity(name, as, other.signature, by)).toBe('bad-signature');
        expect(await wholeIntegrity(name, as, 'verified', null, by)).toBe('unchecked');
        expect(await wholeIntegrity(name, as, 'verified', other.proof, by)).toBe('bad-signature');
        for (const listed of ['unsigned', 'unknown-signer', 'bad-signature'] as const)
            expect(await wholeIntegrity(name, as, listed, null, by)).toBe(listed);
        // A good lattice half never lifts what the Ed25519 half said.
        for (const listed of ['unsigned', 'unknown-signer', 'bad-signature', 'unchecked'] as const)
            expect(await wholeIntegrity(name, as, listed, good.proof, by)).toBe(listed);
        const moved = { ...name, envelope: envelope.subarray(1) };
        expect(await recordIntegrity(moved, as, good.signature, by)).toBe('bad-signature');
        expect(await wholeIntegrity(moved, as, 'verified', good.proof, by)).toBe('bad-signature');
    });
});

describe('a record a key change kept', () => {
    const oldKey = new Uint8Array(32).fill(11);
    const nodeKey = new Uint8Array(32).fill(12);
    const place = { workspaceId, nodeId, versionId: id(3), objectId: id(4) };
    const plan = { name: 'Plan.pdf', mime: null, size: 5, modified: null };

    async function change(record: 'metadata' | 'version') {
        const [wrote, aad] =
            record === 'metadata'
                ? ([
                      await sealMetadata(plan, oldKey, {
                          workspaceId,
                          nodeId,
                          metadataVersion: 4,
                      }),
                      metadataContext({ workspaceId, nodeId, metadataVersion: 4 }),
                  ] as const)
                : ([
                      await sealSignedVersion(
                          {
                              contentKey: new Uint8Array(32).fill(13),
                              plaintextSize: 5,
                              thumbnailBytes: 0,
                              thumbnailHash: null,
                          },
                          oldKey,
                          place,
                      ),
                      signedVersionContext(place),
                  ] as const);
        const base = record === 'metadata' ? name : version;
        const kept = { ...base, envelope: wrote };
        const present = { ...base, envelope: await rekeyEnvelope(wrote, oldKey, nodeKey, aad) };
        const { signature } = await sign(kept, written(sam), keys.sam);
        const position =
            record === 'metadata'
                ? { kind: 'metadata' as const, metadataVersion: 4 }
                : { kind: 'version' as const, versionId: id(3) };
        const at = { workspaceId, nodeId, keyEpoch: 7, record: position, originEnvelope: wrote };
        const origin: KeptOrigin = {
            writer: sam,
            envelope: wrote,
            signature,
            keyEpoch: 7,
            keyEnvelope: await wrapOriginKey(originOpeningKey(wrote, oldKey), nodeKey, at),
            held: true,
        };
        return { present, kept, origin };
    }

    it.each(['metadata', 'version'] as const)(
        'is the same %s as the present one, and its writer’s',
        async (record) => {
            const { present, origin } = await change(record);
            expect(await keptOriginBound(present, origin, nodeKey, true)).toBe(true);
            expect(await keptOriginIntegrity(present, origin, 'written', trust(keys.sam))).toBe(
                'verified',
            );
        },
    );

    it('is told apart when it holds something else, and never blamed on who changed the key otherwise', async () => {
        const { present, origin } = await change('version');
        const other = await sealSignedVersion(
            {
                contentKey: new Uint8Array(32).fill(14),
                plaintextSize: 5,
                thumbnailBytes: 0,
                thumbnailHash: null,
            },
            nodeKey,
            place,
        );
        expect(await keptOriginBound({ ...present, envelope: other }, origin, nodeKey, true)).toBe(
            false,
        );
        const garbled = { ...origin, keyEnvelope: new Uint8Array(72) };
        expect(await keptOriginBound(present, garbled, nodeKey, true)).toBe(false);
        expect(await keptOriginBound(present, garbled, nodeKey, false)).toBeNull();
        // The reader's own key doesn't open the present record: nothing can be said of the origin.
        expect(await keptOriginBound(present, origin, oldKey, true)).toBeNull();
        expect(
            await keptOriginBound(
                { ...present, envelope: present.envelope.subarray(1) },
                origin,
                nodeKey,
                true,
            ),
        ).toBeNull();
    });

    it('is its writer’s only where the change names the same writer', async () => {
        const { present, origin } = await change('metadata');
        const by = trust(keys.sam);
        const claimed = { ...origin, writer: maya };
        expect(await keptOriginIntegrity(present, claimed, 'written', by)).toBe('unknown-signer');
        const both = trust({ ...keys.sam, writer: maya });
        expect(await keptOriginIntegrity(present, claimed, 'written', both)).toBe('bad-signature');
        expect(
            await keptOriginIntegrity(
                present,
                { ...origin, envelope: present.envelope },
                'written',
                by,
            ),
        ).toBe('bad-signature');
    });

    it('may still carry a version 1 signature, by the pair of keys the change names', async () => {
        const { present, kept, origin } = await change('metadata');
        if (kept.record !== 'metadata') throw new Error('a name');
        const by = trust(keys.sam, [keys.samBefore]);
        const verdict = async (message: Uint8Array, writer: Writer, pair: Keys, trusted = by) =>
            keptOriginIntegrity(
                present,
                { ...origin, writer, signature: await signStatement(message, pair.signingKey) },
                null,
                trusted,
            );
        const at = [kept.statement, kept.envelope] as const;
        const ordinary = await metadataStatement(...at);
        expect(await verdict(ordinary, sam, keys.sam)).toBe('verified');
        expect(await verdict(ordinary, sam, keys.sam, trust(keys.sam, [], true))).toBe('seen');
        expect(await verdict(await metadataSavedStatement(...at), sam, keys.sam)).toBe(
            'saved-from-link',
        );
        expect(await verdict(await metadataResealedStatement(...at), sam, keys.sam)).toBe(
            'resealed',
        );
        expect(await verdict(ordinary, samBefore, keys.samBefore)).toBe('retired-key');
        expect(await verdict(ordinary, sam, keys.samBefore)).toBe('bad-signature');
        expect(await verdict(ordinary, maya, keys.maya)).toBe('unknown-signer');
        // A version 2 record isn't taken as a version 1 one because the server says so.
        expect(await keptOriginIntegrity(present, origin, null, by)).toBe('bad-signature');
    });

    it('has no version 1 signature for a file whose bytes are signed', async () => {
        const { present, kept, origin } = await change('version');
        if (kept.record !== 'version') throw new Error('a version');
        for (const [contentSuite, verdict] of [
            [3, 'verified'],
            [4, 'bad-signature'],
        ] as const) {
            const statement = { ...kept.statement, contentSuite };
            const message = await versionStatement(statement, kept.envelope);
            const signature = await signStatement(message, keys.sam.signingKey);
            const record: SignedRecord = {
                ...present,
                record: 'version',
                statement,
                bytes: { root },
            };
            const old = { ...origin, signature };
            expect(await keptOriginIntegrity(record, old, null, trust(keys.sam))).toBe(verdict);
        }
    });
});
