import { randomBytes, randomUUID } from 'node:crypto';
import { granteeKeysDigest, shareRecordStatement } from '@hushos/crypto/family-shares';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    holdOwnWorkspace,
    onVersion3,
    replacedVersion2,
    replacedVersion3,
    resetDatabase,
} from '../test/helpers';
import * as signed from '../test/signed';
import { db } from './client';
import * as drive from './drive';
import * as rotations from './rotations';
import { accountIdentities, driveNodes, driveShares } from './schema';

/*
 * A share between two people of whom one or both are on version 3 keys
 * (docs/identity-v3-design.md 3). It has one length for each pair of versions,
 * and one made just before either of them upgraded is made again, never stored
 * and never taken for a share the sharer meant to end.
 */
let owner: Awaited<ReturnType<typeof createTestAccount>>;
let guest: Awaited<ReturnType<typeof createTestAccount>>;
let root: { id: string; keyEpoch: number };

const LENGTHS = { '2-2': 4565, '2-3': 5045, '3-2': 5883, '3-3': 6363 } as const;
type Pair = keyof typeof LENGTHS;
const PAIRS = Object.keys(LENGTHS) as Pair[];

async function epoch() {
    return (await drive.allocateKeyEpochs(owner.workspaceId, 1))!.from;
}
async function folder(parent: { id: string; keyEpoch: number }) {
    const created = await signed.createFolders({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        folders: [
            {
                id: randomUUID(),
                parentId: parent.id,
                envelopes: {
                    keyEpoch: await epoch(),
                    parentKeyEpoch: parent.keyEpoch,
                    keyEnvelope: randomBytes(72),
                    metadataEnvelope: randomBytes(100),
                },
            },
        ],
    });
    if (created.status !== 'created') throw new Error(created.status);
    return created.nodes[0]!;
}
/* The owner's version and the guest's, as the pair says. What the owner writes comes before it: signed.ts signs in version 1. */
async function on(pair: Pair) {
    if (pair[0] === '3') await onVersion3(owner.userId);
    if (pair[2] === '3') await onVersion3(guest.userId);
}
const share = (node: { id: string; keyEpoch: number }, shareEnvelope: Buffer) =>
    drive.createShare({
        workspaceId: owner.workspaceId,
        nodeId: node.id,
        granterUserId: owner.userId,
        granteeUserId: guest.userId,
        role: 'viewer',
        keyEpoch: node.keyEpoch,
        shareEnvelope,
    });
async function shared(node: { id: string; keyEpoch: number }, length: number) {
    const made = await share(node, randomBytes(length));
    if (made.status !== 'ok') throw new Error(made.status);
    return made.share;
}
const received = () => drive.listSharesForGrantee(guest.userId);
const stored = async (id: string) =>
    (await db.select().from(driveShares).where(eq(driveShares.id, id)))[0]!;

beforeEach(async () => {
    await resetDatabase();
    owner = await createTestAccount();
    guest = await createTestAccount();
    await holdOwnWorkspace(owner);
    for (const { userId } of [owner, guest]) await createTestIdentity(userId);
    const created = await signed.createRoot({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        id: randomUUID(),
        envelopes: {
            keyEpoch: await epoch(),
            parentKeyEpoch: 1,
            keyEnvelope: randomBytes(72),
            metadataEnvelope: randomBytes(100),
        },
    });
    if (created.status !== 'created') throw new Error(created.status);
    root = created.root;
});
afterAll(closeDatabase);

describe('the form of a share', () => {
    test.each(PAIRS)('%s: made and sealed again in its own length only', async (pair) => {
        const node = await folder(root);
        await on(pair);
        const others = PAIRS.filter((other) => other !== pair);
        for (const other of others)
            expect(await share(node, randomBytes(LENGTHS[other]))).toEqual({ status: 'stale' });
        expect(await received()).toEqual([]);

        const made = await shared(node, LENGTHS[pair]);
        const reseal = (shareEnvelope: Buffer) =>
            drive.resealShare({
                workspaceId: owner.workspaceId,
                shareId: made.id,
                granterUserId: owner.userId,
                keyEpoch: node.keyEpoch,
                shareEnvelope,
            });
        for (const other of others)
            expect(await reseal(randomBytes(LENGTHS[other]))).toEqual({ status: 'stale' });
        expect((await stored(made.id)).shareEnvelope).toEqual(made.shareEnvelope);
        const fresh = randomBytes(LENGTHS[pair]);
        expect((await reseal(fresh)).status).toBe('ok');

        const [row] = await received();
        expect(row).toMatchObject({ id: made.id, shareEnvelope: fresh });
        const suite = pair === '2-2' ? 4 : 5;
        expect((await drive.listNodeShares(owner.workspaceId, node.id))[0]?.suite).toBe(suite);
        expect((await drive.listSharesByGranter(owner.userId))[0]?.suite).toBe(suite);
        // What changes inside reaches them as well, not only the list.
        const feed = await drive.listShareChanges({
            shareId: made.id,
            granteeUserId: guest.userId,
        });
        expect(feed.status).toBe('ok');
    });

    test('one made before they upgraded goes on being served, and is sealed again to their new keys', async () => {
        const node = await folder(root);
        const made = await shared(node, LENGTHS['2-2']);
        await on('3-3');
        expect(await received()).toMatchObject([
            { shareEnvelope: made.shareEnvelope, granter: { identityVersion: 3 } },
        ]);
    });
});

describe('a key change', () => {
    async function started(node: { id: string }) {
        const run = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: node.id,
            startedBy: null,
        });
        if (run.status !== 'ok') throw new Error(run.status);
        const ws = {
            workspaceId: owner.workspaceId,
            rootId: node.id,
            targetEpoch: run.rotation.targetEpoch,
            userId: owner.userId,
        };
        const send = async (
            shares: { id: string; shareEnvelope: Buffer; prevShareEnvelope?: Buffer }[],
        ) => {
            const [now] = await db.select().from(driveNodes).where(eq(driveNodes.id, node.id));
            const [result] = await signed.rotateNodes({
                ...ws,
                nodes: [
                    {
                        id: node.id,
                        changeSeq: now!.changeSeq!,
                        parentKeyEpoch: root.keyEpoch,
                        keyEnvelope: randomBytes(72),
                        rotated: {
                            metadataEnvelope: randomBytes(100),
                            versions: [],
                            shares,
                            links: [],
                            unsealableLinks: [],
                        },
                    },
                ],
            });
            return result!.status;
        };
        return { ws, send };
    }

    test('sealed to keys the person has replaced meanwhile, the item is read again and the share stays', async () => {
        const node = await folder(root);
        const made = await shared(node, LENGTHS['2-2']);
        const { ws, send } = await started(node);
        const before = await rotations.listRotationWork(ws);
        expect(before.nodes[0]?.shares[0]?.granteeIdentityVersion).toBe(2);
        await on('2-3');
        // Taken as a share left unsealed, it would end here, and nobody asked for that.
        expect(await send([{ id: made.id, shareEnvelope: randomBytes(LENGTHS['2-2']) }])).toBe(
            'stale',
        );
        expect(await stored(made.id)).toMatchObject({
            revokedAt: null,
            keyEpoch: node.keyEpoch,
            shareEnvelope: made.shareEnvelope,
        });
        const again = await rotations.listRotationWork(ws);
        expect(again.nodes[0]?.shares[0]).toMatchObject({ granteeIdentityVersion: 3 });
        const fresh = randomBytes(LENGTHS['2-3']);
        // The same of the key before it, which the walker may seal again beside this one.
        const older = randomBytes(LENGTHS['2-2']);
        expect(await send([{ id: made.id, shareEnvelope: fresh, prevShareEnvelope: older }])).toBe(
            'stale',
        );
        expect(await send([{ id: made.id, shareEnvelope: fresh }])).toBe('ok');
        // Both open until it finishes: the one in the older form with their earlier key.
        expect(await received()).toMatchObject([
            {
                keyEpoch: ws.targetEpoch,
                shareEnvelope: fresh,
                prevShareEnvelope: made.shareEnvelope,
                prevKeyEpoch: node.keyEpoch,
            },
        ]);
    });

    /* A family's share: a record beside it that names the guest's keys as they are now. */
    async function recorded(made: { id: string }, node: { id: string }) {
        const [keys] = await db
            .select()
            .from(accountIdentities)
            .where(eq(accountIdentities.userId, guest.userId));
        const record = shareRecordStatement({
            groupId: randomUUID(),
            workspaceId: owner.workspaceId,
            nodeId: node.id,
            grantee: guest.userId,
            granteeKeyDigest: await granteeKeysDigest({
                encryptionPublicKey: new Uint8Array(keys!.encryptionPublicKey),
                kemPublicKey: new Uint8Array(keys!.kemPublicKey!),
            }),
            role: 'viewer',
            granterUserId: owner.userId,
            granterKeyVersion: 1,
            rosterVersion: 1,
        });
        await db
            .update(driveShares)
            .set({
                record: Buffer.from(record),
                recordSignature: randomBytes(3373),
                recordMlDsaKey: randomBytes(1952),
            })
            .where(eq(driveShares.id, made.id));
        return keys!;
    }

    test.each([
        ['2-2', '2-3', '2-3'],
        ['3-2', '3-3', '3-3'],
    ] as const)(
        'of a family, a %s share stays sealed to the keys its record names once they upgrade',
        async (form, now, larger) => {
            const node = await folder(root);
            if (form === '3-2') await on('3-2');
            const made = await shared(node, LENGTHS[form]);
            const keys = await recorded(made, node);
            const { ws, send } = await started(node);
            await on(form === '3-2' ? '2-3' : now);
            const work = await rotations.listRotationWork(ws);
            expect(work.nodes[0]?.shares[0]).toMatchObject({
                granteeIdentityVersion: 2,
                granteeKeyVersion: keys.keyVersion,
                granteePublicKey: keys.encryptionPublicKey,
                granteeKemPublicKey: keys.kemPublicKey,
                granteeSigningPublicKey: keys.signingPublicKey,
            });
            expect(await send([{ id: made.id, shareEnvelope: randomBytes(LENGTHS[larger]) }])).toBe(
                'stale',
            );
            const fresh = randomBytes(LENGTHS[form]);
            expect(await send([{ id: made.id, shareEnvelope: fresh }])).toBe('ok');
            expect(await received()).toMatchObject([{ id: made.id, shareEnvelope: fresh }]);
        },
    );

    test.each([
        ['after an upgrade', { granteeIdentityVersion: 3, granteeKeyVersion: 3 }],
        ['before one', { granteeIdentityVersion: 2, granteeKeyVersion: 2 }],
    ])(
        'of a family, names the present keys of somebody who replaced theirs %s',
        async (when, present) => {
            const node = await folder(root);
            const made = await shared(node, LENGTHS['2-2']);
            await recorded(made, node);
            const { ws } = await started(node);
            if (present.granteeIdentityVersion === 3) {
                await on('2-3');
                await replacedVersion3(guest.userId);
            } else await replacedVersion2(guest.userId);
            const work = await rotations.listRotationWork(ws);
            // No app finds these in the record, so the share ends, as it always did after a replacement.
            expect(work.nodes[0]?.shares[0], when).toMatchObject(present);
        },
    );

    test('of a family, a share made after the upgrade is sealed to the new keys', async () => {
        await on('2-3');
        const node = await folder(root);
        const made = await shared(node, LENGTHS['2-3']);
        const keys = await recorded(made, node);
        const { ws, send } = await started(node);
        const work = await rotations.listRotationWork(ws);
        expect(work.nodes[0]?.shares[0]).toMatchObject({
            granteeIdentityVersion: 3,
            granteeKeyVersion: 2,
            granteePublicKey: keys.encryptionPublicKey,
        });
        expect(await send([{ id: made.id, shareEnvelope: randomBytes(LENGTHS['2-3']) }])).toBe(
            'ok',
        );
    });

    test('keeps the envelope it replaced open in the larger form too', async () => {
        const node = await folder(root);
        await on('3-3');
        const made = await shared(node, LENGTHS['3-3']);
        const { ws, send } = await started(node);
        expect(await send([{ id: made.id, shareEnvelope: randomBytes(LENGTHS['3-3']) }])).toBe(
            'ok',
        );
        expect(await received()).toMatchObject([
            { prevShareEnvelope: made.shareEnvelope, prevKeyEpoch: node.keyEpoch },
        ]);
        expect(await rotations.finishRotation(ws)).toBe(true);
        expect(await received()).toMatchObject([
            { keyEpoch: ws.targetEpoch, prevShareEnvelope: null },
        ]);
    });

    test('a share ended since the page was read holds nothing up, whatever it was sealed to', async () => {
        const node = await folder(root);
        const made = await shared(node, LENGTHS['2-2']);
        const { send } = await started(node);
        await drive.revokeShare(owner.workspaceId, made.id, owner.userId);
        await on('2-3');
        expect(await send([{ id: made.id, shareEnvelope: randomBytes(LENGTHS['2-2']) }])).toBe(
            'ok',
        );
        // Cleared as it ended, and nothing sealed goes into it again.
        expect((await stored(made.id)).shareEnvelope).toHaveLength(0);
    });
});
