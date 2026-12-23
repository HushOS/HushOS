import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { db } from '../../db/src/client';
import { MAX_LINKS_PER_NODE, MAX_SHARES_PER_NODE } from '../../db/src/drive';
import { workspaceKeys } from '../../db/src/schema';
import {
    closeDatabase,
    createTestAccount,
    createTestFamily,
    createTestIdentity,
    insertLegacyLink,
    insertLegacyShare,
    onVersion3,
    replacedVersion3,
    resetDatabase,
} from '../../db/test/helpers';
import * as signed from '../../db/test/signed';
import {
    epoch,
    folder,
    keyEnvelope,
    member,
    metadataEnvelope,
    minted,
    root,
    share,
    type Account,
} from '../test/fixtures';
import { MAX_TOP_LINKS, MAX_TOP_SHARES } from './protocol';
import * as server from './server';

/*
 * Share envelopes at the domain: suite 4 (4565 bytes), and suite 5 where one of
 * the two is on version 3 keys, are the only ones taken or served. An envelope of a retired suite (1, 2, or 3 with Ed25519 alone) is
 * an outdated client, told to update; any other length is no envelope at all.
 * An older envelope a rotation left behind as the previous one is never handed
 * to the grantee.
 */

const b64 = (bytes: Buffer) => bytes.toString('base64url');

let owner: Account;
let guest: Account;
let top: Awaited<ReturnType<typeof root>>;
let project: Awaited<ReturnType<typeof folder>>;

beforeEach(async () => {
    await resetDatabase();
    owner = await member();
    guest = await createTestAccount();
    await createTestIdentity(guest.userId);
    top = await root(owner);
    project = await folder(owner, top);
});
afterAll(closeDatabase);

async function refusal(promise: Promise<unknown>) {
    const error = await promise.then(
        () => null,
        (caught: unknown) => caught,
    );
    if (!(error instanceof server.DriveError)) throw new Error('expected a DriveError');
    return { status: error.status, code: error.code };
}

describe('creating and re-sealing', () => {
    const shareWith = (length: number) =>
        server.shareNode(owner.userId, owner.workspaceId, project.id, {
            granteeUserId: guest.userId,
            role: 'viewer',
            keyEpoch: project.keyEpoch,
            shareEnvelope: b64(randomBytes(length)),
        });

    test('a retired suite is told to update, any other length is invalid, and nothing is stored', async () => {
        for (const length of [72, 1160, 1256])
            expect(await refusal(shareWith(length))).toEqual({ status: 409, code: 'unsupported' });
        for (const length of [100, 4564, 4566])
            expect(await refusal(shareWith(length))).toEqual({ status: 400, code: 'invalid' });
        expect(await server.listNodeShares(owner.userId, owner.workspaceId, project.id)).toEqual({
            shares: [],
        });
        const made = await shareWith(4565);
        expect(made.share.suite).toBe(4);
    });

    /*
     * The number the request names reaches the transaction that checks it. Lost on the way, the check
     * is skipped without a word and an item renamed or replaced since is shared as what was seen.
     */
    test('a share and a link naming a change number the item no longer has are refused, 409 stale', async () => {
        const { userId, workspaceId } = owner;
        const changeSeq = project.changeSeq! - 1;
        const sharing = server.shareNode(userId, workspaceId, project.id, {
            granteeUserId: guest.userId,
            role: 'viewer',
            keyEpoch: project.keyEpoch,
            changeSeq,
            shareEnvelope: b64(randomBytes(4565)),
        });
        expect(await refusal(sharing)).toEqual({ status: 409, code: 'stale' });
        const link = minted('link', workspaceId);
        const linking = server.createLink(userId, workspaceId, project.id, {
            linkId: link.id,
            linkIdSeed: link.seed,
            token: b64(randomBytes(32)),
            keyEpoch: project.keyEpoch,
            changeSeq,
            linkEnvelope: b64(randomBytes(72)),
            linkSalt: b64(randomBytes(16)),
            secretEnvelope: b64(randomBytes(136)),
            hasPassword: false,
            expiresAt: null,
        });
        expect(await refusal(linking)).toEqual({ status: 409, code: 'stale' });
    });

    test('with version 3 keys on either side it takes theirs, and answers one of the earlier form as stale', async () => {
        await onVersion3(guest.userId);
        expect(await refusal(shareWith(4565))).toEqual({ status: 409, code: 'stale' });
        // Of no pair of people at all: malformed, not out of date.
        for (const length of [5044, 6362, 6364])
            expect(await refusal(shareWith(length))).toEqual({ status: 400, code: 'invalid' });
        expect((await shareWith(5045)).share.suite).toBe(5);
        await onVersion3(owner.userId);
        expect((await shareWith(6363)).share.suite).toBe(5);
        const [row] = (await server.listSharedWithMe(guest.userId)).shares;
        expect(Buffer.from(row!.shareEnvelope, 'base64url')).toHaveLength(6363);
    });

    test('a re-seal takes suite 4 only and leaves the stored envelope alone otherwise', async () => {
        const shareId = await share(owner, project, guest, 'viewer');
        const before = (await server.listSharedWithMe(guest.userId)).shares[0]!.shareEnvelope;
        const reseal = (length: number) =>
            server.resealShare(owner.userId, owner.workspaceId, shareId, {
                keyEpoch: project.keyEpoch,
                shareEnvelope: b64(randomBytes(length)),
            });
        expect(await refusal(reseal(1160))).toEqual({ status: 409, code: 'unsupported' });
        expect(await refusal(reseal(1256))).toEqual({ status: 409, code: 'unsupported' });
        expect(await refusal(reseal(1000))).toEqual({ status: 400, code: 'invalid' });
        expect((await server.listSharedWithMe(guest.userId)).shares[0]!.shareEnvelope).toBe(before);
        const fresh = randomBytes(4565);
        await server.resealShare(owner.userId, owner.workspaceId, shareId, {
            keyEpoch: project.keyEpoch,
            shareEnvelope: b64(fresh),
        });
        expect((await server.listSharedWithMe(guest.userId)).shares[0]!.shareEnvelope).toBe(
            b64(fresh),
        );
    });
});

/* The owner's family, its folder (which they hold a key to) and the folder's root. */
async function familyRoot() {
    const { areaIds } = await createTestFamily({ organizerId: owner.userId });
    const areaId = areaIds[0]!;
    await db.insert(workspaceKeys).values({
        workspaceId: areaId,
        userId: owner.userId,
        keyVersion: 1,
        wrappingSalt: randomBytes(32),
        wrappingNonce: randomBytes(24),
        encryptedKey: randomBytes(48),
    });
    const created = await signed.createRoot({
        workspaceId: areaId,
        userId: owner.userId,
        id: randomUUID(),
        envelopes: {
            keyEpoch: await epoch(areaId),
            parentKeyEpoch: 1,
            keyEnvelope: keyEnvelope(),
            metadataEnvelope: metadataEnvelope(),
        },
    });
    if (created.status !== 'created') throw new Error(created.status);
    return { areaId, node: created.root };
}

describe('in a family folder', () => {
    test('no share or link is made, sealed again or given a new expiry, and stopping one left from before still works', async () => {
        const { areaId, node } = await familyRoot();
        const refused = { status: 409, code: 'family-sharing' };
        expect(
            await refusal(
                server.shareNode(owner.userId, areaId, node.id, {
                    granteeUserId: guest.userId,
                    role: 'viewer',
                    keyEpoch: node.keyEpoch,
                    shareEnvelope: b64(randomBytes(4565)),
                }),
            ),
        ).toEqual(refused);
        const { id: linkId, seed: linkIdSeed } = minted('link', areaId);
        expect(
            await refusal(
                server.createLink(owner.userId, areaId, node.id, {
                    linkId,
                    linkIdSeed,
                    token: randomBytes(32).toString('base64url'),
                    keyEpoch: node.keyEpoch,
                    linkEnvelope: b64(randomBytes(72)),
                    linkSalt: b64(randomBytes(16)),
                    secretEnvelope: b64(randomBytes(136)),
                    hasPassword: false,
                    expiresAt: null,
                }),
            ),
        ).toEqual(refused);
        expect(await server.listNodeShares(owner.userId, areaId, node.id)).toEqual({ shares: [] });
        expect(await server.listNodeLinks(owner.userId, areaId, node.id)).toEqual({ links: [] });
        // Rows a server before the refusal could have stored: refused alike, left as they were.
        const legacyShare = await insertLegacyShare({
            workspaceId: areaId,
            nodeId: node.id,
            granterUserId: owner.userId,
            granteeUserId: guest.userId,
            role: 'viewer',
            keyEpoch: node.keyEpoch,
            shareEnvelope: randomBytes(4565),
        });
        const legacyLink = await insertLegacyLink({
            id: randomUUID(),
            workspaceId: areaId,
            nodeId: node.id,
            granterUserId: owner.userId,
            tokenHash: randomBytes(32),
            keyEpoch: node.keyEpoch,
            linkEnvelope: randomBytes(72),
            linkSalt: randomBytes(16),
            secretEnvelope: randomBytes(136),
            hasPassword: false,
            expiresAt: null,
        });
        // As the grantee is served it, leaving out the feed cursor, which is sealed afresh each time.
        const served = async () =>
            (await server.listSharedWithMe(guest.userId)).shares.map(
                ({ cursor: _cursor, ...row }) => row,
            );
        const shareBefore = await served();
        const linksBefore = await server.listNodeLinks(owner.userId, areaId, node.id);
        expect(shareBefore.map((row) => row.shareEnvelope)).toEqual([
            b64(legacyShare.shareEnvelope),
        ]);
        expect(
            await refusal(
                server.resealShare(owner.userId, areaId, legacyShare.id, {
                    keyEpoch: node.keyEpoch,
                    shareEnvelope: b64(randomBytes(4565)),
                }),
            ),
        ).toEqual(refused);
        expect(
            await refusal(
                server.updateLink(owner.userId, areaId, legacyLink.id, {
                    keyEpoch: node.keyEpoch,
                    expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
                }),
            ),
        ).toEqual(refused);
        expect(
            await refusal(
                server.updateLink(owner.userId, areaId, legacyLink.id, {
                    keyEpoch: node.keyEpoch,
                    seal: {
                        linkEnvelope: b64(randomBytes(72)),
                        linkSalt: b64(randomBytes(16)),
                        hasPassword: true,
                    },
                }),
            ),
        ).toEqual(refused);
        expect(await served()).toEqual(shareBefore);
        expect(await server.listNodeLinks(owner.userId, areaId, node.id)).toEqual(linksBefore);
        expect(await server.revokeShare(owner.userId, areaId, legacyShare.id)).toEqual({
            revoked: true,
        });
        expect(await server.revokeLink(owner.userId, areaId, legacyLink.id)).toEqual({
            revoked: true,
        });
        // A second end is told so by its own code; someone who can't open the folder, and an id
        // that never was, get the answer that says nothing.
        for (const again of [
            () => server.revokeShare(owner.userId, areaId, legacyShare.id),
            () => server.revokeLink(owner.userId, areaId, legacyLink.id),
        ])
            await expect(again()).rejects.toMatchObject({ code: 'ended', status: 404 });
        for (const nothing of [
            () => server.revokeShare(guest.userId, areaId, legacyShare.id),
            () => server.revokeLink(guest.userId, areaId, legacyLink.id),
            () => server.revokeShare(owner.userId, areaId, randomUUID()),
            () => server.revokeLink(owner.userId, areaId, randomUUID()),
        ])
            await expect(nothing()).rejects.toMatchObject({ code: 'not-found', status: 404 });
        // The same calls in the owner's own Drive go through.
        expect(
            (
                await server.shareNode(owner.userId, owner.workspaceId, project.id, {
                    granteeUserId: guest.userId,
                    role: 'viewer',
                    keyEpoch: project.keyEpoch,
                    shareEnvelope: b64(randomBytes(4565)),
                })
            ).share.suite,
        ).toBe(4);
    });
});

describe('what a family’s top folders may hold', () => {
    test('is what its member list’s request has room for', () => {
        // The request's size is worked out from one pair of numbers, and sharing refused at the
        // other (@hushos/db cannot import this package): apart, a removal could be too large.
        expect([MAX_TOP_SHARES, MAX_TOP_LINKS]).toEqual([MAX_SHARES_PER_NODE, MAX_LINKS_PER_NODE]);
    });
});

describe('the lists that name everybody once', () => {
    test('hold what the older two do, each person beside the rows, with the link to the keys they have now', async () => {
        const second = await folder(owner, top);
        const other = await createTestAccount();
        await createTestIdentity(other.userId);
        await share(owner, project, guest, 'viewer');
        await share(owner, project, other, 'editor');
        await share(owner, second, guest, 'viewer');
        await onVersion3(owner.userId);
        await onVersion3(other.userId);

        const old = await server.listSharedWithMe(guest.userId);
        const received = await server.listSharedWithMeByPerson(guest.userId);
        const { granter } = old.shares[0]!;
        expect(received.shares).toHaveLength(2);
        expect(received.people).toHaveLength(1);
        const [sharer] = received.people;
        expect(sharer).toMatchObject({ ...granter, identityVersion: 3 });
        const upgrade = sharer && 'upgrade' in sharer ? sharer.upgrade : null;
        expect(upgrade).toMatchObject({
            kind: 'upgrade',
            oldKeyVersion: 1,
            newKeyVersion: 2,
            newKemPublicKey: granter.kemPublicKey,
        });
        expect(
            received.shares.map(({ granterId, ...row }) => ({ ...row, granterId, cursor: '' })),
        ).toEqual(
            old.shares.map(({ granter: { id }, ...row }) => ({
                ...row,
                granterId: id,
                cursor: '',
            })),
        );

        const mine = await server.listSharedByMe(owner.userId);
        const given = await server.listSharedByMeByPerson(owner.userId);
        expect(given.shares.map((row) => [row.id, row.granteeId])).toEqual(
            mine.shares.map((row) => [row.id, row.grantee.id]),
        );
        const listed = new Map(given.people.map((person) => [person.id, person]));
        expect([...listed.keys()].sort()).toEqual([guest.userId, other.userId].sort());
        for (const row of mine.shares)
            expect(listed.get(row.grantee.id)).toMatchObject({
                ...row.grantee,
                ...row.granteeIdentity,
            });
        // Somebody on version 2 has none, and says so by leaving it out.
        expect(listed.get(guest.userId)).not.toHaveProperty('upgrade');
        expect(listed.get(other.userId)).toMatchObject({ upgrade: { newKeyVersion: 2 } });

        // Replaced since: the upgrade's link leads to keys they no longer have, and the one to
        // these is no upgrade.
        await replacedVersion3(other.userId);
        const after = await server.listSharedByMeByPerson(owner.userId);
        expect(after.people.find((person) => person.id === other.userId)).not.toHaveProperty(
            'upgrade',
        );
    });

    test('name whoever made a family’s share beside whoever sealed it last', async () => {
        const maker = await createTestAccount();
        await createTestIdentity(maker.userId);
        const { areaId, node } = await familyRoot();
        const made = await insertLegacyShare({
            workspaceId: areaId,
            nodeId: node.id,
            granterUserId: owner.userId,
            granteeUserId: guest.userId,
            role: 'viewer',
            keyEpoch: node.keyEpoch,
            shareEnvelope: randomBytes(4565),
        });
        await db.$client.query(
            'update drive_shares set shared_by = $1, record = $2, record_signature = $3, record_ml_dsa_key = $4 where id = $5',
            [maker.userId, randomBytes(300), randomBytes(3373), randomBytes(1952), made.id],
        );
        const { shares, people } = await server.listSharedWithMeByPerson(guest.userId);
        expect(shares).toMatchObject([
            { granterId: owner.userId, family: { sharedById: maker.userId } },
        ]);
        expect(people.map((person) => person.id).sort()).toEqual(
            [owner.userId, maker.userId].sort(),
        );
    });
});

describe('ending a share that was made again since', () => {
    test('is refused in words, and the new one stands', async () => {
        const first = await share(owner, project, guest, 'viewer');
        await server.revokeShare(owner.userId, owner.workspaceId, first);
        const second = await share(owner, project, guest, 'viewer');
        await expect(
            server.revokeShare(owner.userId, owner.workspaceId, first),
        ).rejects.toMatchObject({ code: 'conflict', status: 409 });
        expect((await server.listSharedWithMe(guest.userId)).shares.map((row) => row.id)).toEqual([
            second,
        ]);
    });
});

describe('the previous envelope', () => {
    test('is served while a rotation runs only when it is suite 4', async () => {
        const shareId = await share(owner, project, guest, 'viewer');
        const previous = async (envelope: Buffer) => {
            await db.$client.query(
                'update drive_shares set prev_share_envelope = $1, prev_key_epoch = $2 where id = $3',
                [envelope, project.keyEpoch - 1, shareId],
            );
            const [row] = (await server.listSharedWithMe(guest.userId)).shares;
            return { envelope: row!.prevShareEnvelope, epoch: row!.prevKeyEpoch };
        };
        // An older row re-sealed by a rotation keeps its old envelope as the previous one.
        expect(await previous(randomBytes(72))).toEqual({ envelope: null, epoch: null });
        expect(await previous(randomBytes(1160))).toEqual({ envelope: null, epoch: null });
        expect(await previous(randomBytes(1256))).toEqual({ envelope: null, epoch: null });
        const suite4 = randomBytes(4565);
        expect(await previous(suite4)).toEqual({
            envelope: b64(suite4),
            epoch: project.keyEpoch - 1,
        });
    });
});
