import { randomBytes, randomUUID } from 'node:crypto';
import { SIZES } from '@hushos/crypto/sizes';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { deletesAccount } from '../test/accounts';
import {
    behindRow,
    closeDatabase,
    createTestFamily,
    deleteTestAccount,
    insertLegacyShare,
    lockObserver,
    onVersion3,
    replacedVersion2,
    resetDatabase,
    signerFor,
    unchecked,
} from '../test/helpers';
import { account, driveOf, holdKey, rowOf, type Account, type Item } from '../test/kept-device';
import * as signed from '../test/signed';
import * as auth from './auth';
import { db } from './client';
import * as drive from './drive';
import { cleanupHalves } from './halves';
import * as rotations from './rotations';
import {
    accountIdentities,
    driveFormerSealers,
    driveHistoryKeys,
    driveNodes,
    fileVersions,
} from './schema';
import { metadataStatement, verifySignature, versionStatement } from './signatures';

/*
 * Who wrote a file or folder, once their account is deleted: a family's folder keeps the account's id, any other
 * drive forgets it, whichever way the account goes and whatever is being written as it does. Maya manages the family
 * and has a drive of her own; Ben, who leaves, writes in both; Cleo is in the family too.
 */

let maya: Account;
let ben: Account;
let cleo: Account;
type Drive = ReturnType<typeof driveOf>;
let shared: Drive;
let own: Drive;
let tops: Map<Drive, Item>;
const both = [
    ['a family’s folder', () => shared, true],
    ['somebody’s own drive', () => own, false],
] as const;

beforeEach(async () => {
    await resetDatabase();
    [maya, ben, cleo] = [await account(), await account(), await account()];
    const family = await createTestFamily({
        organizerId: maya.userId,
        members: [{ userId: ben.userId }, { userId: cleo.userId }],
    });
    for (const { userId } of [maya, ben, cleo]) await holdKey(family.areaIds[0]!, userId);
    await holdKey(maya.workspaceId, maya.userId);
    shared = driveOf(family.areaIds[0]!, maya.userId);
    own = driveOf(maya.workspaceId, maya.userId);
    tops = new Map([
        [shared, await shared.root()],
        [own, await own.root()],
    ]);
    // In Maya's own drive Ben is an editor.
    await shareWith(own, tops.get(own)!, ben, 'editor');
});
afterAll(closeDatabase);

const write = (where: Drive, by: Account) => where.file(tops.get(where)!, 'file', by.userId);
const saveOver = async (where: Drive, item: Item, by: Account) =>
    (await where.upload({ onto: item }, by.userId)).finish();
const versionsOf = (item: Item) =>
    db
        .select()
        .from(fileVersions)
        .where(eq(fileVersions.nodeId, item.id))
        .orderBy(fileVersions.createdAt);
/* Everybody an item's own columns name as its writer. */
async function named(item: Item) {
    const versions = await versionsOf(item);
    return {
        name: (await rowOf(item.id)).metadataSignerId,
        signer: versions.map((version) => version.signerId),
        writer: versions.map((version) => version.writtenBy),
    };
}
const all = (id: string | null, versions = 1) => ({
    name: id,
    signer: Array.from({ length: versions }, () => id),
    writer: Array.from({ length: versions }, () => id),
});
/* Written directly: a family's needs its member list's leave and a signed record, which aren't what is tested here. */
const shareWith = (where: Drive, item: Item, guest: Account, role: 'viewer' | 'editor') =>
    insertLegacyShare({
        workspaceId: where.workspaceId,
        nodeId: item.id,
        granterUserId: maya.userId,
        granteeUserId: guest.userId,
        role,
        keyEpoch: item.epoch,
        shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
    });
/* A past key of the file, whose list `by` signed. */
const closedKey = (where: Drive, item: Item, by: Account) =>
    db.insert(driveHistoryKeys).values({
        workspaceId: where.workspaceId,
        nodeId: item.id,
        keyId: randomBytes(16),
        keyEpoch: item.epoch,
        keyEnvelope: randomBytes(SIZES.historyEntry),
        listed: randomBytes(32),
        signerId: by.userId,
        signerKeyVersion: 1,
        signature: unchecked(signerFor(by.userId).sign(randomBytes(8))),
    });
/* A device of `by` giving the item new keys, with every version it has. */
async function newKeys(where: Drive, item: Item, by: Account) {
    const started = await rotations.startRotation({
        workspaceId: where.workspaceId,
        nodeId: item.id,
        startedBy: by.userId,
    });
    if (started.status !== 'ok') throw new Error(started.status);
    const row = await rowOf(item.id);
    const run = {
        workspaceId: where.workspaceId,
        rootId: item.id,
        targetEpoch: started.rotation.targetEpoch,
        userId: by.userId,
    };
    const [done] = await signed.rotateNodes({
        ...run,
        nodes: [
            {
                id: item.id,
                changeSeq: row.changeSeq!,
                parentKeyEpoch: row.parentKeyEpoch,
                keyEnvelope: randomBytes(72),
                rotated: {
                    metadataEnvelope: randomBytes(100),
                    versions: (await versionsOf(item)).map(({ id }) => ({
                        id,
                        contentKeyEnvelope: randomBytes(84),
                    })),
                    shares: [],
                    links: [],
                    unsealableLinks: [],
                },
            },
        ],
    });
    if (done?.status !== 'ok') throw new Error(done?.status);
    if (!(await rotations.finishRotation(run))) throw new Error('not finished');
}
const goes = async (who: Account) => expect(await deletesAccount(who.userId)).toBe(true);

describe('who wrote it', () => {
    test.each(both)(
        'in %s: every version, under one who saved over it too',
        async (_, at, stays) => {
            const where = at();
            const doc = await write(where, ben);
            await saveOver(where, doc, ben);
            const hers = await write(where, maya);
            await goes(ben);
            expect(await named(doc)).toEqual(all(stays ? ben.userId : null, 2));
            // The signatures are of the file and stay either way.
            expect((await rowOf(doc.id)).metadataSignature).not.toBeNull();
            expect(await named(hers)).toEqual(all(maya.userId));
        },
    );

    test.each(both)(
        'in %s, where somebody else has locked the version again since',
        async (_, at, stays) => {
            const where = at();
            const doc = await write(where, ben);
            await newKeys(where, doc, maya);
            await goes(ben);
            expect(await named(doc)).toEqual({
                ...all(maya.userId),
                writer: [stays ? ben.userId : null],
            });
        },
    );

    test('a family’s key change after they left keeps them as who wrote it, and what they signed still holds under the key they had', async () => {
        const doc = await write(shared, ben);
        const { publicKey } = signerFor(ben.userId);
        const before = await rowOf(doc.id);
        const [version] = await versionsOf(doc);
        await goes(ben);
        await newKeys(shared, doc, maya);
        const row = await rowOf(doc.id);
        const [after] = await versionsOf(doc);
        expect([row.metadataSignerId, after!.signerId]).toEqual([maya.userId, maya.userId]);
        expect([row.metadataOriginSignerId, after!.originSignerId, after!.writtenBy]).toEqual([
            ben.userId,
            ben.userId,
            ben.userId,
        ]);
        const at = { workspaceId: shared.workspaceId, nodeId: doc.id };
        const name = metadataStatement({
            ...at,
            kind: 'file',
            metadataVersion: before.metadataVersion,
            metadataEnvelope: row.metadataOriginEnvelope!,
        });
        const content = versionStatement({
            ...at,
            versionId: version!.id,
            objectId: version!.objectId!,
            contentSuite: 2,
            contentKeyEnvelope: after!.originEnvelope!,
        });
        expect(verifySignature(publicKey, name, row.metadataOriginSignature!)).toBe(true);
        expect(verifySignature(publicKey, content, after!.originSignature!)).toBe(true);
    });

    test.each(both)(
        'in %s, of an account deleted by a server from before this, which deletes the row and nothing else',
        async (_, at, stays) => {
            const doc = await write(at(), ben);
            await deleteTestAccount(ben.userId);
            expect(await named(doc)).toEqual(all(stays ? ben.userId : null));
        },
    );
});

/*
 * A write that names an account and the account's deletion at the same moment, each going first once: the other waits
 * for it, and what is left is the same either way. The write is a rename: it changes who signed the name.
 */
describe('a write as the account goes', () => {
    const renames = (where: Drive, doc: Item) => where.rename(doc, ben.userId, 'renamed');

    test.each(both)('in %s, the write first', async (_, at, stays) => {
        const where = at();
        const doc = await write(where, maya);
        const row = await rowOf(doc.id);
        const writing = lockObserver();
        try {
            await writing.query('begin');
            await writing.query('update drive_nodes set metadata_signer = $1 where id = $2', [
                ben.userId,
                doc.id,
            ]);
            const removal = deletesAccount(ben.userId);
            const waits = lockObserver();
            try {
                await expect.poll(() => waits.waitingOn('users'), { timeout: 5000 }).toBe(true);
            } finally {
                await waits.end();
            }
            await writing.query('commit');
            expect(await removal).toBe(true);
        } finally {
            await writing.end();
        }
        const after = await rowOf(doc.id);
        expect(after.metadataSignerId).toBe(stays ? ben.userId : null);
        expect(after.metadataSignature).toEqual(row.metadataSignature);
    });

    test.each(both)('in %s, the deletion first', async (_, at, stays) => {
        const where = at();
        const doc = await write(where, maya);
        const done = await behindRow(
            { text: 'select 1 from users where id = $1 for update', values: [ben.userId] },
            () => renames(where, doc),
            (held) => held.query('delete from users where id = $1', [ben.userId]),
        );
        expect(done.status).toBe('ok');
        const after = await rowOf(doc.id);
        expect(after.metadataVersion).toBe(2);
        expect(after.metadataSignerId).toBe(stays ? ben.userId : null);
    });

    test.each(both)('in %s, a version sent as its writer goes', async (_, at, stays) => {
        const where = at();
        const doc = await write(where, maya);
        const [version] = await versionsOf(doc);
        await behindRow(
            { text: 'select 1 from users where id = $1 for update', values: [ben.userId] },
            () =>
                db
                    .update(fileVersions)
                    .set({ signerId: ben.userId, writtenBy: ben.userId })
                    .where(eq(fileVersions.id, version!.id)),
            (held) => held.query('delete from users where id = $1', [ben.userId]),
        );
        expect(await named(doc)).toEqual({
            ...all(stays ? ben.userId : null),
            name: maya.userId,
        });
    });

    test('a change that leaves the writer as they were waits for nobody’s account', async () => {
        const doc = await write(shared, ben);
        const held = lockObserver();
        try {
            await held.query('begin');
            await held.query('select 1 from users where id = $1 for update', [ben.userId]);
            await db.transaction(async (tx) => {
                await tx.execute(sql`set local lock_timeout = '1s'`);
                await tx
                    .update(driveNodes)
                    .set({ metadataSignerId: ben.userId, metadataEnvelope: randomBytes(100) })
                    .where(eq(driveNodes.id, doc.id));
                await tx
                    .update(fileVersions)
                    .set({ signerId: ben.userId, writtenBy: ben.userId })
                    .where(eq(fileVersions.nodeId, doc.id));
            });
        } finally {
            await held.end();
        }
        expect(await named(doc)).toEqual(all(ben.userId));
    });
});

describe('the keys they had', () => {
    const kept = async () =>
        (await db.select().from(driveFormerSealers)).map(({ userId }) => userId);
    /* The clean-ups that take them, a day after the account went. */
    async function weeklyJob() {
        await db.update(driveFormerSealers).set({ createdAt: sql`now() - interval '25 hours'` });
        await cleanupHalves();
        await auth.cleanupExpired();
        return kept();
    }
    const change = (who: Account) => replacedVersion2(who.userId);

    test('stay while a record in a family’s folder names somebody who had replaced theirs, and go with the last', async () => {
        const [doc, other] = [await write(shared, ben), await write(shared, ben)];
        await change(ben);
        await goes(ben);
        expect(await kept()).toEqual([ben.userId]);
        expect(await weeklyJob()).toEqual([ben.userId]);
        await newKeys(shared, doc, maya);
        await db.delete(driveNodes).where(eq(driveNodes.id, other.id));
        // The present signer is Maya; Ben is who wrote it.
        expect((await rowOf(doc.id)).metadataSignerId).toBe(maya.userId);
        expect(await weeklyJob()).toEqual([ben.userId]);
        await db.delete(driveNodes).where(eq(driveNodes.id, doc.id));
        expect(await weeklyJob()).toEqual([]);
    });

    test('go with the weekly job where only another’s own drive had anything of theirs', async () => {
        const doc = await write(own, ben);
        // It keeps its signer's id, as such a list always did.
        await closedKey(own, doc, ben);
        await change(ben);
        await goes(ben);
        expect(await kept()).toEqual([ben.userId]);
        expect(await weeklyJob()).toEqual([]);
    });

    test('stay for the first day whatever names them, since a write under way may still', async () => {
        await change(ben);
        await goes(ben);
        await cleanupHalves();
        await auth.cleanupExpired();
        expect(await kept()).toEqual([ben.userId]);
        expect(await weeklyJob()).toEqual([]);
    });

    test('stay of somebody outside the family who was shared something of its', async () => {
        const guest = await account();
        const doc = await write(shared, maya);
        await shareWith(shared, doc, guest, 'editor');
        await saveOver(shared, doc, guest);
        await change(guest);
        await goes(guest);
        expect(await weeklyJob()).toEqual([guest.userId]);
    });

    test('aren’t kept of somebody in no family, nor of one who never replaced theirs', async () => {
        const alone = await account();
        await shareWith(own, tops.get(own)!, alone, 'editor');
        await write(own, alone);
        await change(alone);
        await goes(alone);
        await write(shared, ben);
        await goes(ben);
        expect(await kept()).toEqual([]);
    });
});

describe('asking for the keys of those who are gone', () => {
    const ask = (
        who: Account,
        records: { nodeIds?: string[]; versionIds?: string[] },
        where = shared,
        pastKeys = true,
    ) =>
        drive.formerWriters({
            userId: who.userId,
            workspaceId: where.workspaceId,
            nodeIds: records.nodeIds ?? [],
            versionIds: records.versionIds ?? [],
            pastKeys,
        });
    const people = async (...asked: Parameters<typeof ask>) =>
        (await ask(...asked)).map(({ id }) => id);
    /* Whoever leaves with the keys that are kept: replaced once by hand, or grown to version 3's. */
    async function leaves(who: Account, how = replacedVersion2) {
        await how(who.userId);
        await goes(who);
    }

    test('gives a member the keys and links of who wrote a name or a version, each person once', async () => {
        const doc = await write(shared, ben);
        const [first] = await db
            .select()
            .from(accountIdentities)
            .where(eq(accountIdentities.userId, ben.userId));
        const [version] = await versionsOf(doc);
        await replacedVersion2(ben.userId);
        const [identity] = await db
            .select()
            .from(accountIdentities)
            .where(eq(accountIdentities.userId, ben.userId));
        await goes(ben);
        const records = { nodeIds: [doc.id], versionIds: [version!.id] };
        const found = await ask(cleo, records);
        expect(found).toEqual([
            {
                id: ben.userId,
                keyVersion: 2,
                identityVersion: 2,
                encryptionPublicKey: identity!.encryptionPublicKey,
                signingPublicKey: identity!.signingPublicKey,
                mlDsaPublicKey: identity!.mlDsaPublicKey,
                kemPublicKey: identity!.kemPublicKey,
                keysSignature: identity!.keysSignature,
                links: [
                    expect.objectContaining({
                        oldSigningPublicKey: first!.signingPublicKey.toString('base64url'),
                    }),
                ],
            },
        ]);
        expect(await people(cleo, { versionIds: [version!.id] })).toEqual([ben.userId]);
    });

    test('answers for both people a record names, who wrote it and who has locked it again', async () => {
        const doc = await write(shared, ben);
        await newKeys(shared, doc, cleo);
        const [version] = await versionsOf(doc);
        await leaves(ben);
        await leaves(cleo, onVersion3);
        const two = [ben.userId, cleo.userId].sort();
        expect(await people(maya, { nodeIds: [doc.id] })).toEqual(two);
        expect(await people(maya, { versionIds: [version!.id] })).toEqual(two);
    });

    test('says nothing alike of an item the asker can’t open, of one in another drive and of one whose writer is still there', async () => {
        const hidden = await write(shared, ben);
        const seen = await write(shared, cleo);
        const guest = await account();
        await shareWith(shared, seen, guest, 'viewer');
        const elsewhere = await write(own, ben);
        await leaves(ben, onVersion3);
        const ids = async (item: Item) => ({
            nodeIds: [item.id],
            versionIds: (await versionsOf(item)).map(({ id }) => id),
        });
        expect(await people(maya, await ids(hidden))).toEqual([ben.userId]);
        expect(await ask(guest, await ids(hidden))).toEqual([]);
        expect(await ask(guest, await ids(seen))).toEqual([]);
        expect(await ask(maya, await ids(hidden), own)).toEqual([]);
        expect(await ask(maya, await ids(elsewhere), own)).toEqual([]);
        expect(await ask(maya, { nodeIds: [randomUUID()], versionIds: [randomUUID()] })).toEqual(
            [],
        );
        // Nobody else in the one asked for is told of beside them.
        expect(await people(maya, { nodeIds: [hidden.id, seen.id] })).toEqual([ben.userId]);
        await goes(cleo);
        expect(await people(maya, await ids(seen))).toEqual([]);
    });

    test('tells who may only view a file nothing of its earlier versions, nor of its past keys', async () => {
        const doc = await write(shared, ben);
        const [first] = await versionsOf(doc);
        await saveOver(shared, doc, maya);
        await db
            .update(driveNodes)
            .set({ metadataSignerId: maya.userId })
            .where(eq(driveNodes.id, doc.id));
        await closedKey(shared, doc, ben);
        const guest = await account();
        await shareWith(shared, doc, guest, 'viewer');
        await leaves(ben);
        const [past, file] = [{ versionIds: [first!.id] }, { nodeIds: [doc.id] }];
        expect([await people(guest, past), await people(guest, file)]).toEqual([[], []]);
        // Without past keys the list of versions is served whole to them as well.
        expect(await people(guest, past, shared, false)).toEqual([ben.userId]);
        expect([await people(cleo, past), await people(cleo, file)]).toEqual([
            [ben.userId],
            [ben.userId],
        ]);
    });
});

describe('deleting a version whose writer is gone', () => {
    test.each(both)(
        'in %s: who holds the drive may, another editor may not',
        async (_, at, stays) => {
            const where = at();
            const doc = await write(where, maya);
            // Cleo is in the family; in Maya's own drive the file is shared with her.
            if (!stays) await shareWith(where, doc, cleo, 'editor');
            await saveOver(where, doc, ben);
            await saveOver(where, doc, cleo);
            await goes(ben);
            const [version] = await db
                .select()
                .from(fileVersions)
                .where(
                    and(
                        eq(fileVersions.nodeId, doc.id),
                        eq(fileVersions.status, 'ready'),
                        isNotNull(fileVersions.supersededAt),
                    ),
                );
            expect(version!.writtenBy).toBe(stays ? ben.userId : null);
            const discard = (by: Account) =>
                drive.discardVersion(where.workspaceId, version!.id, by.userId);
            const offered = async (by: Account) =>
                (await drive.listVersions(where.workspaceId, doc.id, by.userId))!.versions.find(
                    ({ id }) => id === version!.id,
                )!.mayDelete;
            expect([await offered(cleo), await offered(maya)]).toEqual([false, true]);
            expect((await discard(cleo)).status).toBe('forbidden');
            const file = { workspaceId: where.workspaceId, nodeId: doc.id };
            await drive.trashNode(file);
            const purged = await drive.purgeNode({ ...file, writer: cleo.userId });
            expect(purged.status).toBe('forbidden');
            await drive.restoreNode(file);
            expect((await discard(maya)).status).toBe('ok');
        },
    );
});
