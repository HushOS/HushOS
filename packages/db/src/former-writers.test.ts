import { randomBytes, randomUUID } from 'node:crypto';
import { encodeLink } from '@hushos/crypto/identity-v3';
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
import { formerWriters, recordWriters } from './former-writers';
import { cleanupHalves } from './halves';
import { listKept, listReplaced } from './kept-repair';
import * as rotations from './rotations';
import {
    accountIdentities,
    accountIdentityHistory,
    driveFormerSealers,
    driveHistoryKeys,
    driveNodes,
    driveShares,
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
/* A past key of the file, whose list `by` signed; `under`: the version that is under it. */
async function closedKey(where: Drive, item: Item, by: Account, under?: string) {
    const keyId = randomBytes(16);
    await db.insert(driveHistoryKeys).values({
        workspaceId: where.workspaceId,
        nodeId: item.id,
        keyId,
        keyEpoch: item.epoch,
        keyEnvelope: randomBytes(SIZES.historyEntry),
        listed: randomBytes(32),
        signerId: by.userId,
        signerKeyVersion: 1,
        signature: unchecked(signerFor(by.userId).sign(randomBytes(8))),
    });
    if (under)
        await db
            .update(fileVersions)
            .set({ keyId, keyEpoch: item.epoch })
            .where(eq(fileVersions.id, under));
    return keyId;
}
/* A device of `by` giving the item new keys, with every version it has; `finish`: and ending the change. */
async function newKeys(where: Drive, item: Item, by: Account, finish = true) {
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
    if (finish && !(await rotations.finishRotation(run))) throw new Error('not finished');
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

    test('stay of a guest whose folder was deleted for good, for the file somebody had moved out of it', async () => {
        const guest = await account();
        const lent = await shared.folder(tops.get(shared)!);
        await shareWith(shared, lent, guest, 'editor');
        const doc = await shared.file(lent, 'file', guest.userId);
        expect((await shared.move(doc, tops.get(shared)!, maya.userId)).status).toBe('ok');
        const at = { workspaceId: shared.workspaceId, nodeId: lent.id };
        await drive.trashNode(at);
        await drive.purgeNode(at);
        await db
            .update(driveNodes)
            .set({ purgedAt: sql`now() - interval '91 days'` })
            .where(eq(driveNodes.id, lent.id));
        expect(await drive.deleteExpiredTombstones(90)).toBe(1);
        // Nothing says any more that they could ever write here, but the file.
        expect(await db.$count(driveShares, eq(driveShares.granteeUserId, guest.userId))).toBe(0);
        await change(guest);
        await goes(guest);
        expect(await weeklyJob()).toEqual([guest.userId]);
    });

    test('are the same whichever release deletes the account, links as the server hands them out', async () => {
        await change(ben);
        await db
            .update(accountIdentityHistory)
            .set({ successionConsent: randomBytes(SIZES.identity[2].successionConsent) });
        await change(ben);
        const [identity] = await db
            .select()
            .from(accountIdentities)
            .where(eq(accountIdentities.userId, ben.userId));
        const history = await db
            .select()
            .from(accountIdentityHistory)
            .orderBy(accountIdentityHistory.keyVersion);
        // The row and nothing else, as a server from before this leaves it to the database.
        await deleteTestAccount(ben.userId);
        const [row] = await db.select().from(driveFormerSealers);
        expect(row).toEqual({
            userId: ben.userId,
            version: 2,
            keyVersion: 3,
            encryptionPublicKey: identity!.encryptionPublicKey,
            signingPublicKey: identity!.signingPublicKey,
            mlDsaPublicKey: identity!.mlDsaPublicKey,
            kemPublicKey: identity!.kemPublicKey,
            keysSignature: identity!.keysSignature,
            links: history.flatMap((link) =>
                encodeLink({
                    oldKeyVersion: link.keyVersion,
                    newKeyVersion: link.replacedByKeyVersion,
                    oldEncryptionPublicKey: link.encryptionPublicKey,
                    oldSigningPublicKey: link.signingPublicKey,
                    oldMlDsaPublicKey: link.mlDsaPublicKey,
                    newEncryptionPublicKey: link.newEncryptionPublicKey,
                    newSigningPublicKey: link.newSigningPublicKey,
                    newMlDsaPublicKey: link.newMlDsaPublicKey,
                    newKemPublicKey: link.newKemPublicKey,
                    signature: link.successionSignature,
                    consent: link.successionConsent,
                }),
            ),
            signed: true,
            createdAt: expect.any(Date),
        });
        expect(row!.links).toHaveLength(2);
    });

    test('aren’t kept of somebody who never replaced theirs', async () => {
        await write(shared, ben);
        await goes(ben);
        expect(await kept()).toEqual([]);
    });

    /* The clean-ups of the release before this, as that one sends them: its job counts records in version 2 alone. */
    async function previousReleasesJob() {
        await db.update(driveFormerSealers).set({ createdAt: sql`now() - interval '25 hours'` });
        const named = [
            ['drive_nodes', 'metadata_origin_signature', 'metadata_origin_signer'],
            ['drive_nodes', 'prev_metadata_signature', 'prev_metadata_signer'],
            ['drive_nodes', 'prev_metadata_rekey_signature', 'prev_metadata_signer'],
            ['drive_nodes', 'prev_metadata_origin_signature', 'prev_metadata_origin_signer'],
            ['file_versions', 'origin_signature', 'origin_signer'],
            ['drive_history_keys', 'signature', 'signer'],
            ['drive_history_keys', 'prev_signature', 'prev_signer'],
            ['drive_origin_drops', 'origin_signature', 'origin_signer'],
            ['drive_origin_drops', 'previous_rekey_signature', 'previous_rekeyer'],
            ['drive_kept_names', 'metadata_signature', 'metadata_signer'],
            ['drive_kept_names', 'metadata_rekey_signature', 'metadata_signer'],
            ['drive_kept_names', 'metadata_origin_signature', 'metadata_origin_signer'],
            ['drive_replaced_parts', 'signature', 'signer'],
            ['drive_replaced_parts', 'rekey_signature', 'signer'],
            ['drive_replaced_parts', 'origin_signature', 'origin_signer'],
            ['drive_report_items', 'metadata_signature', 'metadata_signer'],
            ['drive_report_items', 'version_signature', 'version_signer'],
        ]
            .map(
                ([table, signature, signer]) =>
                    `select "${table}"."${signer}" as id from "${table}" where octet_length("${table}"."${signature}") >= 76 and ("${table}"."${signer}" is not null)`,
            )
            .join(' union all ');
        await db.execute(
            sql.raw(
                `update "drive_former_sealers" set "signed" = false where (("drive_former_sealers"."signed" = true) and (not exists (select 1 from (${named}) as named where named.id = "drive_former_sealers"."user_id")))`,
            ),
        );
        await db.execute(
            sql.raw(
                `delete from "drive_former_sealers" where "drive_former_sealers"."user_id" in (select "drive_former_sealers"."user_id" from "drive_former_sealers" where not "drive_former_sealers"."signed" and not exists (select 1 from "drive_shares" where ("drive_shares"."former_sealer_id" = "drive_former_sealers"."user_id" and "drive_shares"."granter_user_id" is null and "drive_shares"."revoked_at" is null)) limit 500)`,
            ),
        );
        return kept();
    }

    test('aren’t let go by the release before this, whose worker runs beside it or again after it', async () => {
        await write(shared, ben);
        await change(ben);
        await goes(ben);
        expect(await previousReleasesJob()).toEqual([ben.userId]);
        // Nor where nothing needs them: that one can't tell. The next job of this one does.
        await db.delete(driveNodes).where(eq(driveNodes.metadataSignerId, ben.userId));
        expect(await previousReleasesJob()).toEqual([ben.userId]);
        expect(await weeklyJob()).toEqual([]);
    });
});

describe('asking for the keys of those who are gone', () => {
    const ask = (
        who: Account,
        records: { nodeIds?: string[]; versionIds?: string[] },
        where = shared,
        pastKeys = true,
    ) =>
        formerWriters({
            userId: who.userId,
            workspaceId: where.workspaceId,
            nodeIds: records.nodeIds ?? [],
            versionIds: records.versionIds ?? [],
            pastKeys,
        });
    const people = async (...asked: Parameters<typeof ask>) =>
        (await ask(...asked)).map(({ id }) => id);
    /* Two who are in no family. */
    let dora: Account;
    let editor: Account;
    beforeEach(async () => {
        [dora, editor] = [await account(), await account()];
    });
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
        await closedKey(shared, doc, ben, first!.id);
        const guest = await account();
        await shareWith(shared, doc, guest, 'viewer');
        await leaves(ben);
        const [past, file] = [{ versionIds: [first!.id] }, { nodeIds: [doc.id] }];
        expect([await people(guest, past), await people(guest, file)]).toEqual([[], []]);
        // Without past keys the list of versions is served whole to them as well.
        expect(await people(guest, past, shared, false)).toEqual([ben.userId]);
        expect(await people(guest, file, shared, false)).toEqual([ben.userId]);
        expect([await people(cleo, past), await people(cleo, file)]).toEqual([
            [ben.userId],
            [ben.userId],
        ]);
    });

    test.each([
        ['the family', () => cleo],
        ['an editor from outside', () => editor],
    ] as const)(
        'names who signed the lists of a file’s past keys to %s as far as it is served them',
        async (_, who) => {
            const doc = await write(shared, maya);
            const [version] = await versionsOf(doc);
            await saveOver(shared, doc, maya);
            await shareWith(shared, doc, editor, 'editor');
            await closedKey(shared, doc, ben, version!.id);
            // No version is under this one any more.
            await closedKey(shared, doc, dora);
            for (const each of [ben, dora]) await leaves(each);
            const history = await drive.listHistory({
                workspaceId: shared.workspaceId,
                nodeId: doc.id,
                userId: who().userId,
                after: null,
                pastKeys: true,
            });
            expect(history!.pastKeys.map(({ signerId }) => signerId)).toEqual([ben.userId]);
            expect(await people(who(), { nodeIds: [doc.id] })).toEqual([ben.userId]);
        },
    );

    test('answers for a file with more past keys than a statement takes values', async () => {
        const doc = await write(shared, maya);
        await newKeys(shared, doc, maya, false);
        // The work of the change has each list twice, as it is and as it was: past 65,535 between them.
        await db.execute(sql`
            insert into drive_history_keys
                (workspace_id, node_id, key_id, key_epoch, listed, signer, signer_key_version, signature)
            select ${shared.workspaceId}::uuid, ${doc.id}::uuid, decode(lpad(to_hex(n), 32, '0'), 'hex'), ${doc.epoch}::int,
                   decode(repeat('00', 32), 'hex'), ${ben.userId}::uuid, 1, decode(repeat('00', 64), 'hex')
            from generate_series(1, 33000) n`);
        await leaves(ben);
        expect(await people(cleo, { nodeIds: [doc.id] })).toEqual([ben.userId]);
    });

    /* The item's present records without who wrote them before the key change: what stands beside them says it alone. */
    async function withoutOrigins(item: Item, by: Account) {
        const signature = () => unchecked(signerFor(by.userId).sign(randomBytes(8)));
        await db
            .update(driveNodes)
            .set({
                metadataSignature: signature(),
                metadataOriginEnvelope: null,
                metadataOriginKeyEnvelope: null,
                metadataOriginSignerId: null,
                metadataOriginSignature: null,
                metadataRekeySignature: null,
            })
            .where(eq(driveNodes.id, item.id));
        await db
            .update(fileVersions)
            .set({
                signature: signature(),
                originEnvelope: null,
                originKeyEnvelope: null,
                originSignerId: null,
                originSignature: null,
                rekeySignature: null,
            })
            .where(eq(fileVersions.nodeId, item.id));
    }

    test('names who signed what a key change replaced: to a member while it runs, to who manages the family until it is compared', async () => {
        const doc = await write(shared, ben);
        await newKeys(shared, doc, cleo, false);
        await shareWith(shared, doc, editor, 'editor');
        await withoutOrigins(doc, cleo);
        await leaves(ben);
        const asked = { nodeIds: [doc.id] };
        expect(await drive.authorize(editor.userId, shared.workspaceId, doc.id)).toMatchObject({
            role: 'editor',
        });
        const each = async () => [
            await people(maya, asked),
            await people(cleo, asked),
            await people(editor, asked),
        ];
        expect(await each()).toEqual([[ben.userId], [ben.userId], []]);
        const run = (await rotations.getRotation(shared.workspaceId, doc.id))!;
        expect(
            await rotations.finishRotation({
                workspaceId: shared.workspaceId,
                rootId: doc.id,
                targetEpoch: run.targetEpoch,
            }),
        ).toBe(true);
        expect(await each()).toEqual([[ben.userId], [], []]);
        const page = { workspaceId: shared.workspaceId, userId: maya.userId };
        const replaced = await listReplaced(page);
        if (replaced.status !== 'ok') throw new Error(replaced.status);
        expect(
            replaced.items.flatMap((item) => item.replaced.parts.map((part) => part.signer)),
        ).toEqual([ben.userId, ben.userId]);
    });

    test('names who wrote a name somebody replaced since, to who manages the family alone', async () => {
        const doc = await write(shared, maya);
        expect((await shared.rename(doc, ben.userId, 'his')).status).toBe('ok');
        expect((await shared.rename(doc, cleo.userId, 'hers')).status).toBe('ok');
        await leaves(ben);
        const asked = { nodeIds: [doc.id] };
        expect([await people(maya, asked), await people(cleo, asked)]).toEqual([[ben.userId], []]);
        const page = await listKept({ workspaceId: shared.workspaceId, userId: maya.userId });
        if (page.status !== 'ok') throw new Error(page.status);
        expect(
            page.items.flatMap((item) => item.names.map((name) => name.metadata_signer)),
        ).toContain(ben.userId);
    });

    test('says nothing of a file whose upload never ended', async () => {
        const begun = await shared.upload({ into: tops.get(shared)! }, ben.userId);
        await leaves(ben);
        expect((await rowOf(begun.item.id)).metadataSignerId).toBe(ben.userId);
        expect(await people(cleo, { nodeIds: [begun.item.id] })).toEqual([]);
    });
});

describe('asking for the keys of whoever wrote something', () => {
    const ask = (
        who: Account,
        items: Item[],
        find: typeof recordWriters = recordWriters,
        { workspaceId } = shared,
    ) =>
        find({
            userId: who.userId,
            workspaceId,
            nodeIds: items.map(({ id }) => id),
            versionIds: [],
            pastKeys: true,
        });
    const ids = (people: { id: string }[]) => people.map(({ id }) => id);
    /* Two who are in no family. */
    let dora: Account;
    let eve: Account;
    beforeEach(async () => {
        [dora, eve] = [await account(), await account()];
    });
    const sorted = (...people: Account[]) =>
        ids(people.map(({ userId }) => ({ id: userId }))).sort();

    test('gives everybody’s present keys with every link to them, in order, once each, and not the asker’s', async () => {
        const [doc, other] = [await write(shared, ben), await write(shared, ben)];
        const hers = await write(shared, maya);
        await replacedVersion2(ben.userId);
        await onVersion3(ben.userId);
        const found = await ask(maya, [doc, other, hers]);
        expect(ids(found)).toEqual([ben.userId]);
        const [identity] = await db
            .select()
            .from(accountIdentities)
            .where(eq(accountIdentities.userId, ben.userId));
        expect(found[0]).toMatchObject({
            keyVersion: 3,
            identityVersion: 3,
            signingPublicKey: identity!.signingPublicKey,
            mlDsaPublicKey: identity!.mlDsaPublicKey,
            links: [
                { oldKeyVersion: 1, newKeyVersion: 2 },
                { oldKeyVersion: 2, newKeyVersion: 3, kind: 'upgrade' },
            ],
        });
        expect(ids(await ask(cleo, [doc, other, hers]))).toEqual(sorted(maya, ben));
    });

    test('names the same people of a file whether they have an account or not', async () => {
        const doc = await write(shared, ben);
        // A guest whose share has ended since.
        await shareWith(shared, doc, eve, 'editor');
        const [guest] = await db
            .select({ id: driveShares.id })
            .from(driveShares)
            .where(eq(driveShares.granteeUserId, eve.userId));
        expect((await shared.rename(doc, eve.userId, 'renamed')).status).toBe('ok');
        await db.delete(driveShares).where(eq(driveShares.id, guest!.id));
        await newKeys(shared, doc, cleo);
        await closedKey(shared, doc, dora, (await versionsOf(doc))[0]!.id);
        const everybody = sorted(ben, cleo, dora, eve);
        const there = await ask(maya, [doc]);
        expect(ids(there)).toEqual(everybody);
        expect(await ask(maya, [doc], formerWriters)).toEqual([]);
        for (const who of [ben, dora]) await onVersion3(who.userId);
        const before = await ask(maya, [doc]);
        for (const who of [ben, dora]) await goes(who);
        // The very same keys and links, kept.
        expect(await ask(maya, [doc])).toEqual(before);
        expect(ids(await ask(maya, [doc], formerWriters))).toEqual(sorted(ben, dora));
    });

    test('says nothing of an item the asker can’t open, nor of one in another drive', async () => {
        const [hidden, seen, elsewhere] = [
            await write(shared, ben),
            await write(shared, cleo),
            await write(own, ben),
        ];
        await shareWith(shared, seen, dora, 'viewer');
        expect(ids(await ask(dora, [hidden, seen]))).toEqual([cleo.userId]);
        expect(await ask(maya, [elsewhere])).toEqual([]);
        expect(ids(await ask(maya, [elsewhere], recordWriters, own))).toEqual([ben.userId]);
    });

    test('leaves out who has no keys to check with: gone with none kept, or on version 1 still', async () => {
        const doc = await write(shared, ben);
        const other = await write(shared, cleo);
        await db
            .update(accountIdentities)
            .set({
                version: 1,
                kemPublicKey: null,
                kemSeedNonce: null,
                encryptedKemSeed: null,
                mlDsaPublicKey: null,
                mlDsaSeedNonce: null,
                encryptedMlDsaSeed: null,
                keysSignature: null,
            })
            .where(eq(accountIdentities.userId, cleo.userId));
        await goes(ben);
        expect(await ask(maya, [doc, other])).toEqual([]);
    });

    test('answers once for somebody whose account goes meanwhile', async () => {
        const doc = await write(shared, ben);
        await replacedVersion2(ben.userId);
        // It waits for the kept keys, having read whom there is an account of.
        const found = await behindRow(
            { text: 'lock table drive_former_sealers in access exclusive mode', values: [] },
            () => ask(maya, [doc]),
            (held) => held.query('delete from users where id = $1', [ben.userId]),
        );
        expect(ids(found)).toEqual([ben.userId]);
        expect(ids(await ask(maya, [doc]))).toEqual([ben.userId]);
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
