import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sealVersion } from '@hushos/crypto/drive';
import { checkedHistoryListV2, openHistoryEntry } from '@hushos/crypto/history';
import { packRecordSignature, readRecordSignature } from '@hushos/crypto/record-signature';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { deletesAccount } from '../test/accounts';
import {
    closeDatabase,
    createTestFamily,
    deleteTestAccount,
    holdOwnWorkspace,
    insertLegacyShare,
    replacedVersion2,
    resetDatabase,
    setTestAdmin,
    unchecked,
} from '../test/helpers';
import {
    batchOf,
    change,
    entriesOf,
    linesOf,
    older,
    pastOf,
    signs,
    versionsOf,
    type Batch,
} from '../test/history-device';
import {
    account,
    driveOf,
    garbage,
    holdKey,
    partsOf,
    rowOf,
    type Account,
    type Item,
} from '../test/kept-device';
import {
    bothHalves,
    halvesOver,
    keysOf,
    onSigningVersion3,
    penV2,
    ROOT,
    signRecord,
    wholeSignatures,
    writtenInVersion2,
} from '../test/writing';
import { cleanupExpired } from './auth';
import { db } from './client';
import { SHARE_ENVELOPE_BYTES } from './drive';
import { formerWriters } from './former-writers';
import { cleanupHalves } from './halves';
import { pastPage, type RingInput } from './history';
import { checkedList, RequestHalves, signingAccount } from './record-signatures';
import { createReport } from './reports';
import * as rotations from './rotations';
import {
    driveFormerSealers,
    driveNodes,
    driveOriginDrops,
    driveReportItems,
    driveSignatureBatches,
    driveSignatureHalves,
    fileVersions,
} from './schema';
import { digest, historyListStatement } from './signatures';

/*
 * A key change by accounts on version 3 keys, and by those on version 2 over records signed in version 2
 * (docs/identity-v3-design.md 4): who wrote a record stays with it whoever locks it again, and with every signature
 * of version 2 goes its half, wherever the change puts it. Every signature here is a real one.
 */
let manager: Account;
let carol: Account;
let dan: Account;
let family: ReturnType<typeof driveOf>;
let top: Item;
let area: Item;

beforeEach(async () => {
    await resetDatabase();
    manager = await account();
    carol = await account();
    dan = await account();
    const made = await createTestFamily({
        organizerId: manager.userId,
        members: [{ userId: carol.userId }, { userId: dan.userId }],
    });
    for (const person of [manager, carol, dan]) await holdKey(made.areaIds[0]!, person.userId);
    family = driveOf(made.areaIds[0]!, manager.userId);
    top = await family.root();
    area = { id: family.workspaceId, key: family.top, epoch: 1 };
});
afterAll(closeDatabase);

type Drive = ReturnType<typeof driveOf>;
/* My files of somebody, with a folder and a file in it. */
async function personal() {
    const owner = await account();
    await holdOwnWorkspace(owner);
    const own = driveOf(owner.workspaceId, owner.userId);
    const root = await own.root();
    const folder = await own.folder(root);
    return { owner, own, root, folder, file: await own.file(folder) };
}
const versionOf = async (item: Item) =>
    (await versionsOf(item.id)).find((version) => !version.supersededAt)!;
/* An item's two records alike: whoever locked it, their signature, and the writer's beside it. */
async function recordsOf(item: Item) {
    const name = await rowOf(item.id);
    const file = name.kind === 'file' ? await versionOf(item) : null;
    return [
        {
            signer: name.metadataSignerId,
            alone: name.metadataSignature,
            over: name.metadataRekeySignature,
            writer: name.metadataOriginSignerId,
            written: name.metadataOriginSignature,
        },
        ...(file
            ? [
                  {
                      signer: file.signerId,
                      alone: file.signature,
                      over: file.rekeySignature,
                      writer: file.originSignerId,
                      written: file.originSignature,
                  },
              ]
            : []),
    ];
}
const saysOf = (signature: Buffer | null) => {
    const read = signature && readRecordSignature(signature);
    return read && read.is === 'v2' ? [read.form, read.version, read.originVersion] : read?.is;
};
/* Every signature of version 2 the database has comes with its half. */
async function allWhole() {
    const { held, bare } = await wholeSignatures();
    expect(bare).toBe(0);
    return held;
}
/* Also after the weekly clean-up, a while later. */
async function stillWholeLater() {
    const old = sql`now() - interval '8 days'`;
    await db.update(driveSignatureHalves).set({ storedAt: old });
    await db.update(driveSignatureBatches).set({ storedAt: old });
    await cleanupHalves();
    return allWhole();
}
/* One change of `from` and what is in it, by one person. */
async function through(drive: Drive, from: Item, parent: Item, inside: Item[], by: string) {
    const run = await change(drive, from, by);
    const first = await run.send(from, parent);
    const sent = [];
    for (const item of inside) sent.push(await run.send(item, first.now));
    expect([first, ...sent].map(({ status }) => status)).toEqual(
        Array.from({ length: inside.length + 1 }, () => 'ok'),
    );
    expect(await run.finish()).toBe(true);
    return { from: first.now, inside: sent.map(({ now }) => now) };
}

describe('an account on version 3 keys', () => {
    test('keeps the writer’s own signature under its own, in My files too, through every later change', async () => {
        const { owner, own, root, folder, file } = await personal();
        const before = await recordsOf(file);
        await onSigningVersion3(owner.userId);
        const once = await through(own, folder, root, [file], owner.userId);
        const twice = await through(own, once.from, root, once.inside, owner.userId);
        for (const [at, record] of (await recordsOf(file)).entries()) {
            expect(record).toMatchObject({
                signer: owner.userId,
                alone: null,
                writer: owner.userId,
                written: before[at]!.alone,
            });
            // Which key version the writer's was made with, which version 1 of a signature doesn't say.
            expect(saysOf(record.over)).toEqual(['rekeyed', 2, 1]);
        }
        expect(twice.inside).toHaveLength(1);
        expect(await stillWholeLater()).toBe(3);
    });

    test('keeps a member’s and a link’s in a family, both halves of each', async () => {
        const [hers, theirs] = [await family.file(top), await family.file(top)];
        const link = randomUUID();
        await writtenInVersion2(hers.id, { userId: carol.userId });
        await writtenInVersion2(theirs.id, { link, holder: carol.userId });
        await onSigningVersion3(manager.userId);
        await through(family, top, area, [hers, theirs], manager.userId);
        for (const record of await recordsOf(hers)) {
            expect(record).toMatchObject({ signer: manager.userId, alone: null });
            expect(record.writer).toBe(carol.userId);
            expect([saysOf(record.over), saysOf(record.written)]).toEqual([
                ['rekeyed', 2, 2],
                ['written', 2, null],
            ]);
        }
        for (const record of await recordsOf(theirs)) {
            expect(record).toMatchObject({ signer: manager.userId, alone: null, writer: null });
            expect(readRecordSignature(record.written!)).toMatchObject({ linkId: link });
        }
        // Of the folder one, of each file's two records two.
        expect(await stillWholeLater()).toBe(9);
    });

    /* What a batch says otherwise than the app does; each answers as it says, and leaves nothing. */
    type Bent = (batch: Batch, at: { owner: string }) => Promise<void> | void;
    const rotatedOf = (batch: Batch) => batch.nodes[0]!.rotated!;
    /* The name signed alone, in this form, with its half and those of nothing else. */
    type Alone = 'written' | 'saved' | 'resealed';
    /* The records signed alone, the name in this form, the version too if one is said, and the halves of both. */
    const alone =
        (
            form: Alone,
            {
                metadataVersion = 1,
                version,
            }: Partial<{ metadataVersion: number; version: Alone }> = {},
        ): Bent =>
        async (batch, { owner }) => {
            const rotated = rotatedOf(batch);
            const at = { workspaceId: batch.workspaceId, nodeId: batch.nodes[0]!.id };
            const pens = [penV2(owner, { form }), penV2(owner, { form: version })] as const;
            rotated.metadataRekey = null;
            rotated.metadataSignature = await pens[0].name(
                { ...at, kind: 'file', metadataVersion },
                rotated.metadataEnvelope!,
            );
            const [own] = version ? rotated.versions : [];
            if (own) {
                const { objectId } = (await versionsOf(at.nodeId)).find(({ id }) => id === own.id)!;
                const object = { objectId: objectId!, contentSuite: 2 };
                own.rekey = null;
                own.signature = await pens[1].version(
                    { ...at, versionId: own.id, ...object },
                    own.contentKeyEnvelope!,
                );
            }
            const signed = pens.flatMap((pen) => pen.signed);
            const writer = { kind: 'account' as const, userId: owner, keyVersion: 2 };
            batch.halves = await halvesOver(owner, writer, signed);
        };
    /* The head of the name's signature says something else than was signed. */
    const headed =
        (head: Partial<Parameters<typeof packRecordSignature>[0]>): Bent =>
        (batch) => {
            const { metadataRekey } = rotatedOf(batch);
            const read = readRecordSignature(metadataRekey!.signature);
            if (read.is !== 'v2') throw new Error('Not signed in version 2.');
            metadataRekey!.signature = Buffer.from(packRecordSignature({ ...read, ...head }));
        };
    const REFUSED: [string, string, Bent][] = [
        ['as its own writing', 'unsupported', alone('written')],
        ['as taken in from a link', 'unsupported', alone('saved')],
        ['as sealed again, with the writer’s left out', 'unsupported', alone('resealed')],
        [
            'with another signature beside it',
            'unsupported',
            async (batch, at) => {
                const { metadataRekey } = rotatedOf(batch);
                await alone('resealed')(batch, at);
                rotatedOf(batch).metadataRekey = metadataRekey;
            },
        ],
        ['without the halves', 'bad-signature', (batch) => void (batch.halves = undefined)],
        [
            'with none of a batch',
            'bad-signature',
            (batch) => void (batch.halves = new RequestHalves()),
        ],
        ['by keys from before', 'bad-signature', headed({ version: 1 })],
        ['of a writer at another key version', 'bad-signature', headed({ originVersion: 2 })],
        ['that says another thing of the writer’s', 'bad-signature', headed({ held: false })],
        [
            'over another key for the writer’s record',
            'bad-signature',
            (batch) => void (rotatedOf(batch).metadataRekey!.originKeyEnvelope = randomBytes(72)),
        ],
        [
            'of a version by another’s half',
            'bad-signature',
            (batch) => {
                const { versions, metadataRekey } = rotatedOf(batch);
                versions[0]!.rekey!.signature = metadataRekey!.signature;
            },
        ],
    ];
    test.each(REFUSED)(
        'has a file refused %s, and nothing of it stored',
        async (_, status, bent) => {
            const { owner, own, root, folder, file } = await personal();
            await onSigningVersion3(owner.userId);
            const run = await change(own, folder);
            const above = await run.send(folder, root);
            const now = async () => [
                await rowOf(file.id),
                await versionsOf(file.id),
                await wholeSignatures(),
            ];
            const before = await now();
            const sent = await run.send(file, above.now, {
                sent: (batch) => bent(batch, { owner: owner.userId }),
            });
            expect(sent.status).toBe(status);
            expect(await now()).toEqual(before);
            // The same file goes as the app sends it.
            expect((await run.send(file, above.now)).status).toBe('ok');
            expect(await run.finish()).toBe(true);
        },
    );

    test('may not say it wrote what is nobody’s, and locks it again as it is', async () => {
        const nobodys = await family.file(top, 'Will', carol.userId);
        await deleteTestAccount(carol.userId);
        // As a deletion left a family's records before they kept who had written them.
        await db
            .update(driveNodes)
            .set({ metadataSignerId: null })
            .where(eq(driveNodes.id, nobodys.id));
        await db
            .update(fileVersions)
            .set({ signerId: null })
            .where(eq(fileVersions.nodeId, nobodys.id));
        // Since her account is gone, another member's batch went wrong, and the item has another name.
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        const wrong = await run.send(nobodys, above.now, {
            by: dan.userId,
            over: () => unreadable(nobodys),
        });
        expect([wrong.status, await run.finish()]).toEqual(['ok', true]);
        const taken = { name: 'resealed' } as const;
        const named = await family.rename(wrong.now, manager.userId, 'Another', undefined, taken);
        expect(named.status).toBe('ok');
        await onSigningVersion3(manager.userId);

        const next = await change(family, above.now, manager.userId);
        const above2 = await next.send(above.now, area);
        const { metadataVersion } = await rowOf(nobodys.id);
        const back = {
            over: async (key: Uint8Array) => ({
                metadataEnvelope: await family.named(nobodys.id, key, metadataVersion + 1, 'Will'),
                metadataFromReplaced: 1,
                ...(await versionBack(nobodys, key)),
            }),
        };
        const before = await rowOf(nobodys.id);
        for (const [name, version] of [
            ['written', 'resealed'],
            ['resealed', 'written'],
        ] as const) {
            const claims = alone(name, { metadataVersion: metadataVersion + 1, version });
            const claimed = await next.send(wrong.now, above2.now, {
                ...back,
                sent: (batch) => claims(batch, { owner: manager.userId }),
            });
            expect(claimed.status).toBe('unsupported');
            expect(await rowOf(nobodys.id)).toEqual(before);
        }
        const done = await next.send(wrong.now, above2.now, back);
        expect([done.status, await next.finish()]).toEqual(['ok', true]);
        const [name, version] = await recordsOf(nobodys);
        for (const record of [name!, version!]) {
            expect(record).toMatchObject({ signer: manager.userId, over: null, writer: null });
            expect(saysOf(record.alone)).toEqual(['resealed', 2, null]);
        }
        expect(await family.version(nobodys.id, done.now.key)).toBe(1000);
        await allWhole();
    });

    test('nor a name that somebody took in from a link', async () => {
        const start = await family.file(top, 'Will', carol.userId);
        const saved = { name: 'saved' } as const;
        await family.rename(start, carol.userId, 'Will', undefined, saved);
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        const wrong = await run.send(start, above.now, {
            by: dan.userId,
            over: async () => ({ metadataEnvelope: garbage(296) }),
        });
        expect([wrong.status, await run.finish()]).toEqual(['ok', true]);
        const resealed = { name: 'resealed' } as const;
        await family.rename(wrong.now, manager.userId, 'Another', undefined, resealed);
        await onSigningVersion3(manager.userId);

        const next = await change(family, above.now, manager.userId);
        const above2 = await next.send(above.now, area);
        const { metadataVersion } = await rowOf(start.id);
        expect(metadataVersion).toBe(3);
        const back = {
            over: async (key: Uint8Array) => ({
                metadataEnvelope: await family.named(start.id, key, metadataVersion + 1, 'Will'),
                metadataFromReplaced: 2,
            }),
        };
        const claims = alone('written', { metadataVersion: metadataVersion + 1 });
        const claimed = await next.send(wrong.now, above2.now, {
            ...back,
            sent: (batch) => claims(batch, { owner: manager.userId }),
        });
        expect(claimed.status).toBe('unsupported');
        expect((await rowOf(start.id)).metadataVersion).toBe(3);
        const done = await next.send(wrong.now, above2.now, back);
        expect([done.status, await next.finish()]).toEqual(['ok', true]);
        const [name] = await recordsOf(start);
        expect(saysOf(name!.alone)).toEqual(['resealed', 2, null]);
    });

    /* What becomes of Carol's keys before her account goes. */
    const inPlaceOf: [string, () => Promise<unknown> | void][] = [
        ['the key she had last', () => onSigningVersion3(carol.userId)],
        ['a key she had replaced', () => replacedVersion2(carol.userId)],
        ['a key nobody kept', () => {}],
    ];
    test.each([
        ['locked again', ...inPlaceOf[0]!, 'resealed', 'unsupported'],
        ['locked again', ...inPlaceOf[1]!, 'resealed', 'unsupported'],
        // Nobody can tell any more.
        ['locked again', ...inPlaceOf[2]!, 'resealed', 'ok'],
        ['wrote', ...inPlaceOf[0]!, 'ordinary', 'ok'],
        ['wrote', ...inPlaceOf[1]!, 'ordinary', 'ok'],
    ] as const)(
        'nor a name that somebody whose account is gone %s, by %s',
        async (_, __, replaced, name, status) => {
            const start = await family.file(top, 'Will', carol.userId);
            await family.rename(start, carol.userId, 'Will', undefined, { name });
            await replaced();
            expect(await deletesAccount(carol.userId)).toBe(true);
            const run = await change(family, top, manager.userId);
            const above = await run.send(top, area);
            const wrong = await run.send(start, above.now, {
                by: dan.userId,
                over: async () => ({ metadataEnvelope: garbage(296) }),
            });
            expect([wrong.status, await run.finish()]).toEqual(['ok', true]);
            const another = { name: 'resealed' } as const;
            await family.rename(wrong.now, manager.userId, 'Another', undefined, another);
            await onSigningVersion3(manager.userId);

            const next = await change(family, above.now, manager.userId);
            const above2 = await next.send(above.now, area);
            const { metadataVersion } = await rowOf(start.id);
            const claims = alone('written', { metadataVersion: metadataVersion + 1 });
            const claimed = await next.send(wrong.now, above2.now, {
                over: async (key: Uint8Array) => ({
                    metadataEnvelope: await family.named(
                        start.id,
                        key,
                        metadataVersion + 1,
                        'Will',
                    ),
                    metadataFromReplaced: 2,
                }),
                sent: async (batch) => {
                    const ofVersion = batch.halves!;
                    await claims(batch, { owner: manager.userId });
                    batch.halves = bothHalves(ofVersion, batch.halves!);
                },
            });
            expect(claimed.status).toBe(status);
            const [now] = await recordsOf(start);
            if (status === 'ok') expect(saysOf(now!.alone)).toEqual(['written', 2, null]);
            else expect((await rowOf(start.id)).metadataVersion).toBe(metadataVersion);
        },
    );

    test('has what it signed before the upgrade refused one by one, and what had landed answered so', async () => {
        const { owner, own, root, folder, file } = await personal();
        const run = await change(own, folder);
        let first!: Batch;
        const above = await run.send(folder, root, { sent: (batch) => void (first = batch) });
        const late = await run.send(file, above.now, {
            sent: () => onSigningVersion3(owner.userId),
        });
        expect(late).toMatchObject({ status: 'bad-signature', upgraded: true });
        // The answer to the first was lost.
        const again = await rotations.rotateNodes({
            ...first,
            nodes: [...first.nodes, ...(await batchOf(run, file, above.now)).nodes],
        });
        expect(again[0]).toEqual({ id: folder.id, status: 'stale' });
        expect((await run.send(file, above.now)).status).toBe('ok');
        expect(await run.finish()).toBe(true);
    });

    test('has the same batch answered that it landed when it comes twice, its halves kept once', async () => {
        const { owner, own, root, folder, file } = await personal();
        await onSigningVersion3(owner.userId);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        let batch!: Batch;
        await run.send(file, above.now, { sent: (sent) => void (batch = sent) });
        const { halves } = await wholeSignatures();
        const [twice] = await rotations.rotateNodes(batch);
        expect(twice!.status).toBe('stale');
        expect((await wholeSignatures()).halves).toBe(halves);
    });
});

/* Records of the right lengths that nothing opens, as from a device that went wrong. */
async function unreadable(item: Item) {
    const { id, contentKeyEnvelope } = await versionOf(item);
    return {
        metadataEnvelope: garbage(296),
        versions: [{ id, contentKeyEnvelope: garbage(contentKeyEnvelope!.length) }],
    };
}
/* The item's version sealed again from what is kept of it. */
async function versionBack(item: Item, key: Uint8Array) {
    const { replaced } = (await family.replaced([item.id])).items[0]!;
    const part = replaced.parts.find((each) => each.version_id !== null)!;
    const { contentKey, plaintextSize, thumbnailBytes, context } = (await family.openPart(
        item.id,
        part,
    ))!.record!;
    const record = { contentKey, plaintextSize: plaintextSize!, thumbnailBytes };
    const contentKeyEnvelope = Buffer.from(await sealVersion(record, key, context));
    return { versions: [{ id: context.versionId, contentKeyEnvelope, fromReplaced: true }] };
}

describe('a record signed in version 2', () => {
    async function writtenBy(who: 'a member' | 'a link') {
        const file = await family.file(top);
        const link = { link: randomUUID(), holder: carol.userId };
        await writtenInVersion2(file.id, who === 'a link' ? link : { userId: carol.userId });
        return file;
    }
    /* Three files, two of them written in version 2, the second through a link. */
    const three = async () => ({
        hers: await writtenBy('a member'),
        theirs: await writtenBy('a link'),
        older: await family.file(top),
    });

    test('stays with its writer when a member on version 2 keys locks it again', async () => {
        const { hers } = await three();
        const before = await recordsOf(hers);
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        expect((await run.send(hers, above.now)).status).toBe('ok');
        for (const [at, record] of (await recordsOf(hers)).entries()) {
            expect(record).toMatchObject({
                signer: manager.userId,
                writer: carol.userId,
                written: before[at]!.alone,
            });
            expect(saysOf(record.over)).toBe('v1');
        }
        expect(await stillWholeLater()).toBe(4);
    });

    test('by a link waits for anybody on version 3 keys, and nothing else in the batch does', async () => {
        const { hers, theirs, older: third } = await three();
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        const before = [await rowOf(theirs.id), await versionsOf(theirs.id)];
        const linked = await batchOf(run, theirs, above.now);
        const mixed = await run.send(hers, above.now, {
            sent: (batch) => void batch.nodes.unshift(linked.nodes[0]!),
        });
        expect(mixed.status).toBe('unsupported');
        // Nor with its record kept beside, for which version 1 has no words.
        const kept = await run.send(theirs, above.now, {
            sent: (batch) => {
                const rotated = batch.nodes[0]!.rotated!;
                const rekey = { originKeyEnvelope: randomBytes(72), signature: randomBytes(64) };
                Object.assign(rotated, { metadataSignature: null, metadataRekey: rekey });
            },
        });
        expect(kept.status).toBe('unsupported');
        expect((await rowOf(hers.id)).keyEpoch).toBe(run.targetEpoch);
        expect((await run.send(third, above.now)).status).toBe('ok');
        // As it was, still asked for, and neither set aside nor held to open with nothing.
        expect([await rowOf(theirs.id), await versionsOf(theirs.id)]).toEqual(before);
        expect(await run.finish()).toBe(false);
        expect((await rotations.listRotationWork(run)).nodes.map(({ id }) => id)).toEqual([
            theirs.id,
        ]);
        // Somebody who neither manages the family nor made the link.
        await onSigningVersion3(carol.userId);
        const done = await run.send(theirs, above.now, { by: carol.userId });
        expect([done.status, await run.finish()]).toEqual(['ok', true]);
        expect(await family.version(theirs.id, done.now.key)).toBe(1000);
        await allWhole();
    });

    test('is kept in My files too, by an account whose keys are of version 2 again', async () => {
        const { owner, own, root, folder, file } = await personal();
        await writtenInVersion2(file.id, { userId: owner.userId });
        const before = await recordsOf(file);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        // Signed as the app does there: over again, as its own writing.
        expect((await run.send(file, above.now)).status).toBe('unsupported');
        expect(await recordsOf(file)).toEqual(before);
        await onSigningVersion3(owner.userId, 3);
        expect((await run.send(file, above.now)).status).toBe('ok');
        const after = await recordsOf(file);
        expect(after.map(({ written }) => written)).toEqual(before.map(({ alone }) => alone));
        expect(after.map(({ over }) => saysOf(over))).toEqual([
            ['rekeyed', 3, 2],
            ['rekeyed', 3, 2],
        ]);
    });

    test('is whole where a file set aside gets its name back', async () => {
        const { hers } = await three();
        const before = await recordsOf(hers);
        await onSigningVersion3(dan.userId);
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        // A member's batch, which keeps beside it what it replaced.
        expect((await run.send(hers, above.now, { by: dan.userId })).status).toBe('ok');
        expect(await recordsOf(hers)).not.toEqual(before);
        const { workspaceId, rootId, targetEpoch } = run;
        const nodes = [{ id: hers.id, changeSeq: (await rowOf(hers.id)).changeSeq! }];
        const [aside] = await rotations.freezeNodes({
            workspaceId,
            rootId,
            targetEpoch,
            userId: manager.userId,
            nodes,
        });
        expect(aside!.status).toBe('ok');
        const [name, version] = await recordsOf(hers);
        expect([name, version!.written]).toEqual([before[0], before[1]!.alone]);
        await stillWholeLater();
    });

    test('is whole in what a member’s batch replaced, and when it is put back from there', async () => {
        const hers = await writtenBy('a member');
        for (const person of [dan, manager]) await onSigningVersion3(person.userId);
        const first = await through(family, top, area, [hers], manager.userId);
        const before = await recordsOf(hers);
        const run = await change(family, first.from, manager.userId);
        const above = await run.send(first.from, area);
        const wrong = await run.send(first.inside[0]!, above.now, {
            by: dan.userId,
            over: () => unreadable(hers),
        });
        expect([wrong.status, await run.finish()]).toEqual(['ok', true]);
        const parts = await partsOf(hers.id);
        expect(parts).toHaveLength(2);
        expect(parts.every((part) => saysOf(part.originSignature)?.[0] === 'written')).toBe(true);
        await stillWholeLater();

        const next = await change(family, above.now, manager.userId);
        const above2 = await next.send(above.now, area);
        const back = await next.send(wrong.now, above2.now, {
            over: async (key) => ({
                metadataEnvelope: await family.named(hers.id, key, 1, 'file'),
                metadataFromReplaced: 1,
                ...(await versionBack(hers, key)),
            }),
        });
        expect(back.status).toBe('ok');
        const after = await recordsOf(hers);
        expect(after.map(({ writer, written }) => [writer, written])).toEqual(
            before.map(({ writer, written }) => [writer, written]),
        );
        expect(await family.version(hers.id, back.now.key)).toBe(1000);
        await stillWholeLater();
    });

    test('is whole in a report, whoever locked it again since, also once the item is gone', async () => {
        const hers = await writtenBy('a member');
        await onSigningVersion3(manager.userId);
        await through(family, top, area, [hers], manager.userId);
        const operator = await account();
        await setTestAdmin(operator.userId);
        const filed = await createReport({
            id: randomUUID(),
            workspaceId: family.workspaceId,
            nodeId: hers.id,
            keyEpoch: (await rowOf(hers.id)).keyEpoch,
            linkId: null,
            shareId: null,
            category: 'other',
            reason: 'Looks wrong.',
            reporterUserId: null,
            reporterEmail: null,
            reporterAddressHash: randomBytes(32),
            keys: [{ operatorUserId: operator.userId, keyEnvelope: randomBytes(1224) }],
        });
        expect(filed.status).toBe('ok');
        await db.delete(driveNodes).where(eq(driveNodes.id, hers.id));
        const [item] = await db.select().from(driveReportItems);
        expect([item!.metadataRekeySignature, item!.versionRekeySignature].map(saysOf)).toEqual([
            ['rekeyed', 2, 2],
            ['rekeyed', 2, 2],
        ]);
        expect([item!.metadataOriginSignature, item!.versionOriginSignature].map(saysOf)).toEqual([
            ['written', 2, null],
            ['written', 2, null],
        ]);
        // The four of the report, and the folder's.
        expect(await stillWholeLater()).toBe(5);
    });

    test.each(['a member', 'a link'] as const)(
        'by %s that is dropped stays whole as evidence',
        async (who) => {
            const file = await writtenBy(who);
            await onSigningVersion3(manager.userId);
            const first = await through(family, top, area, [file], manager.userId);
            const before = await recordsOf(file);
            const run = await change(family, first.from, manager.userId);
            const above = await run.send(first.from, area);
            const sent = await run.send(first.inside[0]!, above.now, {
                over: async (key) => ({
                    metadataDropOrigin: true,
                    versions: (await family.resealed(first.inside[0]!, key)).map((version) => ({
                        ...version,
                        dropOrigin: true,
                    })),
                }),
            });
            expect(sent.status).toBe('ok');
            for (const record of await recordsOf(file))
                expect([saysOf(record.alone), record.written]).toEqual([
                    ['resealed', 2, null],
                    null,
                ]);
            const drops = await db.select().from(driveOriginDrops);
            expect(drops).toHaveLength(2);
            const evidence = (rows: (Buffer | null)[][]) =>
                rows
                    .map((row) => row.map((each) => each!.toString('hex')).join())
                    .sort((a, b) => a.localeCompare(b));
            expect(
                evidence(drops.map((drop) => [drop.originSignature, drop.previousRekeySignature])),
            ).toEqual(evidence(before.map(({ written, over }) => [written, over])));
            // The first drop of a record is the one that counts, also where a link's left no account to name.
            await run.finish();
            await onSigningVersion3(carol.userId);
            const next = await through(family, above.now, area, [sent.now], manager.userId);
            const last = await change(family, next.from, carol.userId);
            const above2 = await last.send(next.from, area);
            const again = await last.send(next.inside[0]!, above2.now, {
                over: async (key) => ({
                    metadataDropOrigin: true,
                    versions: (await family.resealed(next.inside[0]!, key)).map((version) => ({
                        ...version,
                        dropOrigin: true,
                    })),
                }),
            });
            expect(again.status).toBe('ok');
            expect((await rowOf(file.id)).metadataOriginDroppedBy).toBe(manager.userId);
            expect((await versionOf(file)).originDroppedBy).toBe(manager.userId);
            await stillWholeLater();
        },
    );
});

describe('the list that ends a past key', () => {
    /* An entry's list as a reader checks it: both halves, by its signer's keys, and that the entry names it. */
    async function reads(drive: Drive, file: Item, by: string) {
        const [entry] = await entriesOf(file.id);
        const read = readRecordSignature(entry!.signature);
        if (read.is !== 'v2') throw new Error('Not in version 2.');
        const id = createHash('sha256').update(read.signature).digest();
        const [half] = await db
            .select()
            .from(driveSignatureHalves)
            .innerJoin(
                driveSignatureBatches,
                eq(driveSignatureBatches.id, driveSignatureHalves.batchId),
            )
            .where(eq(driveSignatureHalves.id, id));
        const { drive_signature_halves: place, drive_signature_batches: batch } = half!;
        const { index, path } = place;
        const proof = { count: batch.count, index, path, signature: batch.signature };
        const signer = { userId: by, keyVersion: 2 };
        const list = {
            version: 2,
            workspaceId: drive.workspaceId,
            nodeId: file.id,
            closes: { key: entry!.keyId },
            signer,
        };
        const keys = { ...keysOf(by), writer: { kind: 'account' as const, ...signer } };
        const held = await checkedHistoryListV2(list, entry!.listed, read.signature, proof, keys);
        const { keyId, keyEpoch, keyEnvelope } = entry!;
        const at = { workspaceId: drive.workspaceId, nodeId: file.id, keyId, keyEpoch };
        const names = (await openHistoryEntry(at, file.key, keyEnvelope!)).list;
        expect(held).toEqual(names);
        return held;
    }

    test('is one of version 2 from an account on version 3 keys, and reads as one', async () => {
        const { owner, own, root, folder, file } = await personal();
        await older(own, file, owner.userId);
        await onSigningVersion3(owner.userId);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        const sent = await run.send(file, above.now, signs(own, file, owner.userId));
        expect([sent.status, await run.finish()]).toEqual(['ok', true]);
        const [entry] = await entriesOf(file.id);
        expect(entry).toMatchObject({ signerId: owner.userId, signerKeyVersion: 2 });
        expect(entry!.listed).toEqual(await linesOf(file, 2));
        expect(await reads(own, sent.now, owner.userId)).toBeInstanceOf(Uint8Array);
        // One for the folder, two for the file, one for the list.
        expect(await stillWholeLater()).toBe(4);
    });

    test('is asked for in the version the asker’s keys sign', async () => {
        const { owner, own, folder, file } = await personal();
        await older(own, file, owner.userId);
        const run = await change(own, folder);
        const asked = async () => {
            const item = { ...run, pastKeys: 'every' as const, askedBy: owner.userId };
            const [items] = await rotations.rotationItems({ ...item, itemIds: [file.id] });
            const work = (await rotations.listRotationWork(item)).nodes;
            expect(work.find(({ id }) => id === file.id)!.history).toEqual(items!.history);
            const { list, open } = items!.history!;
            return { list, digest: open[0]!.digest };
        };
        expect(await asked()).toEqual({
            list: undefined,
            digest: digest(await linesOf(file, 1)),
        });
        await onSigningVersion3(owner.userId);
        expect(await asked()).toEqual({
            list: 2,
            digest: digest(await linesOf(file, 2)),
        });
        expect(await linesOf(file, 1)).not.toEqual(await linesOf(file, 2));
    });

    test.each([
        ['over lines of version 1', 1, 2],
        ['with a statement of version 1', 2, 1],
        ['of version 1 under a head that says 2', 1, 1],
    ] as const)('is refused %s', async (_, lines, statement) => {
        const { owner, own, root, folder, file } = await personal();
        await older(own, file, owner.userId);
        await onSigningVersion3(owner.userId);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        const wrong = signs(own, file, owner.userId, lines, statement);
        const halves = (await wholeSignatures()).halves;
        const sent = await run.send(file, above.now, wrong);
        expect([sent.status, sent.upgraded]).toEqual(['bad-signature', undefined]);
        expect(await entriesOf(file.id)).toHaveLength(0);
        // The records of the same batch were good, and are of no use without it.
        expect((await wholeSignatures()).halves).toBe(halves);
        const right = signs(own, file, owner.userId);
        expect((await run.send(file, above.now, right)).status).toBe('ok');
    });

    test('is refused without its other half, or without the head that says it has one', async () => {
        const { owner, own, root, folder, file } = await personal();
        await older(own, file, owner.userId);
        await onSigningVersion3(owner.userId);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        // The halves of the file's records alone.
        const { ring } = signs(own, file, owner.userId);
        expect((await run.send(file, above.now, { ring })).status).toBe('bad-signature');
        expect(await entriesOf(file.id)).toHaveLength(0);

        const batch = await batchOf(run, file, above.now, signs(own, file, owner.userId));
        const { keyId, signature } = batch.nodes[0]!.rotated!.ring!.closes[0]!;
        const list = {
            workspaceId: own.workspaceId,
            nodeId: file.id,
            keyId,
            signerId: owner.userId,
            signerKeyVersion: 2,
            listed: await linesOf(file, 2),
        };
        const by = await db.transaction((tx) =>
            signingAccount(tx, owner.userId, [signature], batch.halves),
        );
        const taken = (sent: Buffer) =>
            checkedList(by!, (version) => historyListStatement(version, list), sent);
        expect((await taken(signature))?.checked).toEqual(signature);
        // Stored like that it would be read as one of version 1, which it isn't.
        const read = readRecordSignature(signature);
        const bare = read.is === 'v2' && Buffer.from(read.signature);
        expect(bare).toHaveLength(64);
        expect(await taken(bare as Buffer)).toBeNull();
    });

    test('is never taken in the other version than the account’s keys sign', async () => {
        const { owner, own, root, folder, file } = await personal();
        await older(own, file, owner.userId);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        const early = await run.send(file, above.now, signs(own, file, owner.userId));
        expect(early.status).toBe('bad-signature');
        await onSigningVersion3(owner.userId);
        // The app's own list, in version 1, beside records in version 2.
        const late = await run.send(file, above.now);
        expect(late).toMatchObject({ status: 'bad-signature', upgraded: true });
        expect(await entriesOf(file.id)).toHaveLength(0);
    });

    test('with a version a link wrote waits for version 3 keys, and the file with it', async () => {
        const file = await family.file(top);
        const past = await older(family, file, carol.userId);
        const other = await family.file(top);
        const link = { kind: 'link' as const, linkId: randomUUID(), generation: 1 };
        const [row] = await pastOf(file);
        const by = await signRecord(
            carol.userId,
            {
                record: 'version',
                statement: { ...past.context, contentSuite: 4 },
                envelope: row!.contentKeyEnvelope!,
                bytes: { root: ROOT },
            },
            { form: 'written', writer: link },
        );
        await db
            .update(fileVersions)
            .set({ signerId: null, signature: unchecked(by.signature) })
            .where(eq(fileVersions.id, past.id));
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        const signedOver = (listVersion: 1 | 2) => ({
            ring: (made: RingInput) => ({
                ...made,
                closes: made.closes.length
                    ? made.closes
                    : [{ keyId: row!.keyId!, signature: randomBytes(listVersion === 1 ? 64 : 76) }],
            }),
        });
        // Its device is told of no line, so whatever it signs says too little.
        const work = await run.work(file.id);
        expect(work.history!.open).toMatchObject([{ count: 0 }]);
        const before = [await rowOf(file.id), await versionsOf(file.id)];
        expect((await run.send(file, above.now, signedOver(1))).status).toBe('unsupported');
        expect([await rowOf(file.id), await versionsOf(file.id)]).toEqual(before);
        expect((await run.send(other, above.now)).status).toBe('ok');
        expect(await run.finish()).toBe(false);

        await onSigningVersion3(carol.userId);
        const right = signs(family, file, carol.userId);
        const done = await run.send(file, above.now, { ...right, by: carol.userId });
        expect([done.status, await run.finish()]).toEqual(['ok', true]);
        const [entry] = await entriesOf(file.id);
        expect(entry!.listed).toHaveLength(32);
        // A manager's device compares a member's list with the lines of the version that list is.
        const page = (await db.transaction((tx) => pastPage(tx, [file.id]))).get(file.id)!;
        expect(page.entries).toMatchObject([{ waits: true, rest: entry!.listed }]);
        expect(await reads(family, done.now, carol.userId)).toBeInstanceOf(Uint8Array);
    });

    test('holds after the account that wrote a version on it is gone, and so do later changes', async () => {
        const start = await family.file(top);
        await older(family, start, carol.userId);
        await onSigningVersion3(manager.userId);
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        const once = await run.send(start, above.now, signs(family, start, manager.userId));
        expect([once.status, await run.finish()]).toEqual(['ok', true]);
        const [closed] = await entriesOf(start.id);
        await deleteTestAccount(carol.userId);

        const next = await change(family, above.now, manager.userId);
        const above2 = await next.send(above.now, area);
        const last = await next.send(once.now, above2.now);
        expect([last.status, await next.finish()]).toEqual(['ok', true]);
        const [after] = await entriesOf(start.id);
        expect([after!.listed, after!.signature]).toEqual([closed!.listed, closed!.signature]);
        expect(await reads(family, last.now, manager.userId)).toBeInstanceOf(Uint8Array);
    });

    test('and every record are told of with their signers’ keys once those are gone, and hold', async () => {
        const start = await family.file(top);
        await older(family, start, carol.userId);
        for (const each of [manager, carol, dan]) await onSigningVersion3(each.userId);
        await writtenInVersion2(start.id, { userId: carol.userId });
        const run = await change(family, top, dan.userId);
        const above = await run.send(top, area);
        const once = await run.send(start, above.now, signs(family, start, dan.userId));
        expect([once.status, await run.finish()]).toEqual(['ok', true]);
        const gone = [carol.userId, dan.userId].sort();
        for (const id of gone) expect(await deletesAccount(id)).toBe(true);
        const ask = async (who = manager) => {
            // Past the day in which the weekly job leaves them alone.
            await db.update(driveFormerSealers).set({ createdAt: sql`now() - interval '8 days'` });
            await stillWholeLater();
            await cleanupExpired();
            const people = await formerWriters({
                userId: who.userId,
                workspaceId: family.workspaceId,
                nodeIds: [start.id],
                versionIds: [],
                pastKeys: true,
            });
            return people.map(({ id }) => id);
        };
        for (const record of await recordsOf(start))
            expect(record).toMatchObject({ signer: dan.userId, writer: carol.userId });
        expect(await ask()).toEqual(gone);

        // Locked again by somebody else, only the list still names who did it before.
        const next = await change(family, above.now, manager.userId);
        const above2 = await next.send(above.now, area);
        const last = await next.send(once.now, above2.now);
        expect(last.status).toBe('ok');
        expect(await ask()).toEqual(gone);
        expect(await next.finish()).toBe(true);
        for (const record of await recordsOf(start))
            expect(record).toMatchObject({ signer: manager.userId, writer: carol.userId });
        expect((await entriesOf(start.id))[0]!.signerId).toBe(dan.userId);
        expect(await ask()).toEqual(gone);
        // Somebody from outside is told of the list as well, and not by what is kept for the manager.
        const editor = await account();
        await insertLegacyShare({
            workspaceId: family.workspaceId,
            nodeId: start.id,
            granterUserId: manager.userId,
            granteeUserId: editor.userId,
            role: 'editor',
            keyEpoch: last.now.epoch,
            shareEnvelope: randomBytes(SHARE_ENVELOPE_BYTES),
        });
        expect(await ask(editor)).toEqual(gone);
        expect(await reads(family, last.now, dan.userId)).toBeInstanceOf(Uint8Array);
    });
});
