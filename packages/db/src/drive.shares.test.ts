import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    behindRow,
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    resetDatabase,
} from '../test/helpers';
import * as signed from '../test/signed';
import { db } from './client';
import * as drive from './drive';
import {
    accountIdentities,
    driveLinks,
    driveNodes,
    driveShares,
    users,
    workspaceKeys,
} from './schema';

/*
 * Authorization is the walk. A member owns everything; a grantee holds the
 * role of the nearest live share above the node; a stranger and a revoked
 * grantee get nothing, which is the same answer as a node that does not exist.
 */

const MiB = 1024n * 1024n;
const keyEnvelope = () => randomBytes(72);
const metadataEnvelope = () => randomBytes(100);

let owner: Awaited<ReturnType<typeof createTestAccount>>;
let guest: Awaited<ReturnType<typeof createTestAccount>>;
let stranger: Awaited<ReturnType<typeof createTestAccount>>;
let rootId: string;
let rootEpoch: number;

async function epoch() {
    const range = await drive.allocateKeyEpochs(owner.workspaceId, 1);
    return range!.from;
}
async function folder(parentId: string, parentKeyEpoch: number) {
    const id = randomUUID();
    const created = await signed.createFolders({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        folders: [
            {
                id,
                parentId,
                envelopes: {
                    keyEpoch: await epoch(),
                    parentKeyEpoch,
                    keyEnvelope: keyEnvelope(),
                    metadataEnvelope: metadataEnvelope(),
                },
            },
        ],
    });
    if (created.status !== 'created') throw new Error(created.status);
    return created.nodes[0]!;
}
async function file(
    parentId: string,
    parentKeyEpoch: number,
    over?: { nodeId: string; keyEpoch: number; expectedVersionId: string | null },
) {
    const plaintext = 1n * MiB;
    const objectId = randomUUID();
    const begun = await signed.beginUpload({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        node: over
            ? { existing: true, ...over, id: over.nodeId }
            : {
                  existing: false,
                  id: randomUUID(),
                  parentId,
                  envelopes: {
                      keyEpoch: await epoch(),
                      parentKeyEpoch,
                      keyEnvelope: keyEnvelope(),
                      metadataEnvelope: metadataEnvelope(),
                  },
              },
        version: { id: randomUUID(), contentKeyEnvelope: keyEnvelope() },
        object: {
            id: objectId,
            objectKey: `ws/${owner.workspaceId}/${objectId}`,
            contentSuite: 2,
            chunkSize: Number(8n * MiB),
            chunkCount: 1,
            contentNonce: randomBytes(16),
            ciphertextSize: plaintext + 16n,
        },
        multipartId: `mp-${objectId}`,
        expiresAt: new Date(Date.now() + 3600_000),
    });
    if (begun.status !== 'ok') throw new Error(begun.status);
    const started = await drive.startCompleting(owner.workspaceId, begun.uploadId);
    if (started.status !== 'ok') throw new Error(started.status);
    const done = await drive.finishCompleting(owner.workspaceId, begun.uploadId, plaintext + 16n);
    if (done.status !== 'published') throw new Error(done.status);
    return { node: done.node, uploadId: begun.uploadId };
}
async function share(
    node: { id: string; keyEpoch: number },
    granteeUserId: string,
    role: 'viewer' | 'editor' = 'viewer',
    overrides: Partial<drive.CreateShare> = {},
) {
    return drive.createShare({
        workspaceId: owner.workspaceId,
        nodeId: node.id,
        granterUserId: owner.userId,
        granteeUserId,
        role,
        keyEpoch: node.keyEpoch,
        shareEnvelope: randomBytes(4565),
        ...overrides,
    });
}
async function identityFor(userId: string) {
    await createTestIdentity(userId);
}

beforeEach(async () => {
    await resetDatabase();
    owner = await createTestAccount();
    guest = await createTestAccount();
    stranger = await createTestAccount();
    // The owner is a member of their workspace; the others are not.
    await db.insert(workspaceKeys).values({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        keyVersion: 1,
        wrappingSalt: randomBytes(32),
        wrappingNonce: randomBytes(24),
        encryptedKey: randomBytes(48),
    });
    // Every account has an identity; the owner's listing joins the grantee's.
    for (const person of [owner, guest, stranger]) await identityFor(person.userId);
    const created = await signed.createRoot({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        id: randomUUID(),
        envelopes: {
            keyEpoch: await epoch(),
            parentKeyEpoch: 1,
            keyEnvelope: keyEnvelope(),
            metadataEnvelope: metadataEnvelope(),
        },
    });
    if (created.status !== 'created') throw new Error(created.status);
    rootId = created.root.id;
    rootEpoch = created.root.keyEpoch;
});
afterAll(closeDatabase);

describe('authorization', () => {
    test('a member owns everything; a grantee holds the nearest share’s role; a stranger has nothing', async () => {
        const project = await folder(rootId, rootEpoch);
        const inner = await folder(project.id, project.keyEpoch);
        const deep = await folder(inner.id, inner.keyEpoch);
        const sibling = await folder(rootId, rootEpoch);

        expect(await drive.authorize(owner.userId, owner.workspaceId, deep.id)).toMatchObject({
            role: 'owner',
            shareId: null,
        });
        expect(await drive.authorize(guest.userId, owner.workspaceId, deep.id)).toBeNull();

        const outer = await share(project, guest.userId, 'viewer');
        if (outer.status !== 'ok') throw new Error(outer.status);
        const nearer = await share(inner, guest.userId, 'editor');
        if (nearer.status !== 'ok') throw new Error(nearer.status);

        expect(await drive.authorize(guest.userId, owner.workspaceId, project.id)).toMatchObject({
            role: 'viewer',
            shareId: outer.share.id,
            shareRootId: project.id,
        });
        // The nearer share wins on the subtree it covers, whatever the outer one says.
        expect(await drive.authorize(guest.userId, owner.workspaceId, deep.id)).toMatchObject({
            role: 'editor',
            shareId: nearer.share.id,
            shareRootId: inner.id,
        });
        expect(await drive.authorize(guest.userId, owner.workspaceId, sibling.id)).toBeNull();
        expect(await drive.authorize(guest.userId, owner.workspaceId, rootId)).toBeNull();
        expect(await drive.authorize(stranger.userId, owner.workspaceId, deep.id)).toBeNull();
        // The workspace named must be the node's: a share does not leak across.
        expect(await drive.authorize(guest.userId, guest.workspaceId, deep.id)).toBeNull();
        expect(drive.atLeast('editor', 'viewer')).toBe(true);
        expect(drive.atLeast('viewer', 'editor')).toBe(false);
    });

    test('revocation takes effect on the next check, and versions are filtered by access', async () => {
        const project = await folder(rootId, rootEpoch);
        const shared = await file(project.id, project.keyEpoch);
        const outside = await file(rootId, rootEpoch);
        const granted = await share(project, guest.userId);
        if (granted.status !== 'ok') throw new Error(granted.status);
        const versionIds = [
            shared.node.currentVersionId!,
            outside.node.currentVersionId!,
            randomUUID(),
        ];
        expect(await drive.authorizeVersions(guest.userId, owner.workspaceId, versionIds)).toEqual(
            new Set([shared.node.currentVersionId]),
        );
        expect(await drive.authorizeVersions(owner.userId, owner.workspaceId, versionIds)).toEqual(
            new Set([shared.node.currentVersionId, outside.node.currentVersionId]),
        );
        expect(
            (
                await drive.authorizeVersion(
                    guest.userId,
                    owner.workspaceId,
                    shared.node.currentVersionId!,
                )
            )?.role,
        ).toBe('viewer');
        expect(
            (await drive.authorizeUpload(guest.userId, owner.workspaceId, shared.uploadId))?.role,
        ).toBe('viewer');

        expect(
            await drive.revokeShare(owner.workspaceId, granted.share.id, owner.userId),
        ).toMatchObject({
            nodeId: project.id,
        });
        expect(await drive.authorize(guest.userId, owner.workspaceId, shared.node.id)).toBeNull();
        expect(await drive.authorizeVersions(guest.userId, owner.workspaceId, versionIds)).toEqual(
            new Set(),
        );
        // Revoking twice is not a second revocation, and says so: an unknown one answers otherwise.
        expect(await drive.revokeShare(owner.workspaceId, granted.share.id, owner.userId)).toBe(
            'ended',
        );
        expect(await drive.revokeShare(owner.workspaceId, randomUUID(), owner.userId)).toBeNull();
        // Shared with them again since: the old one's end is not the new one's, which stays.
        const again = await drive.createShare({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            granterUserId: owner.userId,
            granteeUserId: guest.userId,
            role: 'viewer',
            keyEpoch: project.keyEpoch,
            shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
        });
        if (again.status !== 'ok') throw new Error(again.status);
        expect(await drive.revokeShare(owner.workspaceId, granted.share.id, owner.userId)).toBe(
            'shared-again',
        );
        expect((await drive.listSharesForGrantee(guest.userId)).map((share) => share.id)).toEqual([
            again.share.id,
        ]);
        await drive.revokeShare(owner.workspaceId, again.share.id, owner.userId);
        expect(await drive.listSharesForGrantee(guest.userId)).toEqual([]);
    });
});

describe('shares', () => {
    test('create needs the current epoch and a live node; re-sharing replaces; the grantee sees the node', async () => {
        const project = await folder(rootId, rootEpoch);
        expect(
            (await share({ id: project.id, keyEpoch: project.keyEpoch + 1 }, guest.userId)).status,
        ).toBe('stale');
        expect((await share(project, owner.userId)).status).toBe('self');
        expect((await share({ id: randomUUID(), keyEpoch: 1 }, guest.userId)).status).toBe(
            'not-found',
        );

        const first = await share(project, guest.userId, 'viewer');
        if (first.status !== 'ok') throw new Error(first.status);
        const again = await share(project, guest.userId, 'editor');
        if (again.status !== 'ok') throw new Error(again.status);
        expect(again.replaced).toBe(true);
        expect(again.share.id).toBe(first.share.id);
        const listed = await drive.listNodeShares(owner.workspaceId, project.id);
        expect(listed.map((row) => [row.grantee.id, row.role])).toEqual([[guest.userId, 'editor']]);

        const mine = await drive.listSharesForGrantee(guest.userId);
        expect(mine).toHaveLength(1);
        expect(mine[0]!.node.id).toBe(project.id);
        expect(mine[0]!.workspaceId).toBe(owner.workspaceId);
        expect(mine[0]!.granter.id).toBe(owner.userId);
        expect(mine[0]!.granter.encryptionPublicKey).toHaveLength(32);
        expect(mine[0]!.shareEnvelope).toHaveLength(4565);
        // Where the share's feed starts, sealed: no sequence number of the owner's.
        expect(mine[0]!.feedCursor).toMatch(/^[A-Za-z0-9_-]{48}$/);
        expect(mine[0]).not.toHaveProperty('changeSeq');

        // A trashed node cannot be shared, and an existing share on it is not listed.
        await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: project.id });
        expect((await share(project, stranger.userId)).status).toBe('trashed');
        expect(await drive.listSharesForGrantee(guest.userId)).toEqual([]);
        await drive.restoreNode({ workspaceId: owner.workspaceId, nodeId: project.id });
        expect(await drive.listSharesForGrantee(guest.userId)).toHaveLength(1);
    });

    test('a grantee’s listing stops at the share root', async () => {
        const project = await folder(rootId, rootEpoch);
        const inner = await folder(project.id, project.keyEpoch);
        await folder(inner.id, inner.keyEpoch);
        const listing = await drive.listChildren({
            workspaceId: owner.workspaceId,
            parentId: inner.id,
            boundary: project.id,
        });
        if (listing.status !== 'ok') throw new Error(listing.status);
        expect(listing.ancestors.map((row) => row.id)).toEqual([project.id]);
        const top = await drive.listChildren({
            workspaceId: owner.workspaceId,
            parentId: project.id,
            boundary: project.id,
        });
        if (top.status !== 'ok') throw new Error(top.status);
        expect(top.ancestors).toEqual([]);
        const owners = await drive.listChildren({
            workspaceId: owner.workspaceId,
            parentId: inner.id,
        });
        if (owners.status !== 'ok') throw new Error(owners.status);
        expect(owners.ancestors.map((row) => row.id)).toEqual([rootId, project.id]);
    });
});

describe('a share for one version (a cleaned photo)', () => {
    test('goes ahead only while that version is current, and makes nothing otherwise', async () => {
        const { node } = await file(rootId, rootEpoch);
        const current = node.currentVersionId!;
        // Another version is current now (someone saved over the cleaned one): nothing is granted.
        const refused = await share(node, guest.userId, 'viewer', {
            expectedVersionId: randomUUID(),
        });
        expect(refused).toEqual({ status: 'version-moved', currentVersionId: current });
        expect(await drive.listNodeShares(owner.workspaceId, node.id)).toEqual([]);
        expect(await drive.listSharesForGrantee(guest.userId)).toEqual([]);
        const granted = await share(node, guest.userId, 'viewer', { expectedVersionId: current });
        expect(granted.status).toBe('ok');
    });

    test('is refused while another readable version is in the history, even once the cleaned one is current again', async () => {
        // The cleaned version is saved, another device saves over it (the location back in it),
        // then the cleaned one is restored: current again, the other kept in the history, which
        // a grantee can open.
        const { node } = await file(rootId, rootEpoch);
        const cleaned = node.currentVersionId!;
        const { node: over } = await file(rootId, rootEpoch, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: cleaned,
        });
        expect(over.currentVersionId).not.toBe(cleaned);
        const restored = await drive.restoreVersion(owner.workspaceId, cleaned);
        if (restored.status !== 'ok') throw new Error(restored.status);
        expect(restored.node.currentVersionId).toBe(cleaned);
        const refused = await share(node, guest.userId, 'viewer', { expectedVersionId: cleaned });
        expect(refused).toEqual({ status: 'version-moved', currentVersionId: cleaned });
        expect(await drive.listNodeShares(owner.workspaceId, node.id)).toEqual([]);
        expect(await drive.listSharesForGrantee(guest.userId)).toEqual([]);
        // An ordinary share, naming no version, is not held to this.
        expect((await share(node, guest.userId)).status).toBe('ok');
    });
});

/*
 * A rename or a new version under the same key passes the check of the key epoch: the change number a
 * share or link names is what says it is of the item its maker looked at. Without it, someone in the
 * drive could swap what is behind a name while its owner reads the share sheet, and the owner's share
 * would hand out the swapped one.
 */
describe.each(['share', 'link'] as const)('a %s of the item as its maker saw it', (kind) => {
    const grant = (
        node: { id: string; keyEpoch: number },
        changeSeq?: number,
    ): Promise<{ status: string }> =>
        kind === 'share'
            ? share(node, guest.userId, 'viewer', { changeSeq })
            : drive.createLink({
                  id: randomUUID(),
                  workspaceId: owner.workspaceId,
                  nodeId: node.id,
                  granterUserId: owner.userId,
                  tokenHash: randomBytes(32),
                  keyEpoch: node.keyEpoch,
                  linkEnvelope: randomBytes(72),
                  linkSalt: randomBytes(16),
                  secretEnvelope: randomBytes(104),
                  hasPassword: false,
                  expiresAt: null,
                  changeSeq,
              });
    const granted = async (nodeId: string) =>
        (await db.$count(driveShares, eq(driveShares.nodeId, nodeId))) +
        (await db.$count(driveLinks, eq(driveLinks.nodeId, nodeId)));
    const numberOf = async (nodeId: string) => {
        const [row] = await db.select().from(driveNodes).where(eq(driveNodes.id, nodeId));
        return row!.changeSeq!;
    };

    test('is refused once it was renamed under the same key, and made when it names it as it is', async () => {
        const seen = await folder(rootId, rootEpoch);
        const renamed = await signed.renameNode({
            workspaceId: owner.workspaceId,
            userId: owner.userId,
            nodeId: seen.id,
            metadataVersion: seen.metadataVersion,
            keyEpoch: seen.keyEpoch,
            metadataEnvelope: randomBytes(100),
        });
        if (renamed.status !== 'ok') throw new Error(renamed.status);
        expect(await grant(seen, seen.changeSeq!)).toEqual({ status: 'stale' });
        expect(await granted(seen.id)).toBe(0);
        const made = await grant(seen, renamed.node.changeSeq!);
        // The grant moved the number itself (a key change that read the item before it is refused),
        // and answers with it: what the next from the same sheet names.
        const moved = await numberOf(seen.id);
        expect(moved).toBeGreaterThan(renamed.node.changeSeq!);
        expect(made).toMatchObject({ status: 'ok', changeSeq: moved });
        expect((await grant(seen, moved)).status).toBe('ok');
        // A phone app from before this names none, and is still answered.
        expect((await grant(seen)).status).toBe('ok');
    });

    test('sees a change that lands while it waits', async () => {
        const seen = await folder(rootId, rootEpoch);
        const refused = await behindRow(
            {
                text: 'select 1 from workspaces where id = $1 for update',
                values: [owner.workspaceId],
            },
            () => grant(seen, seen.changeSeq!),
            (held) =>
                held.query(
                    'update drive_nodes set change_seq = change_seq + 1, metadata_version = metadata_version + 1 where id = $1',
                    [seen.id],
                ),
        );
        expect(refused).toEqual({ status: 'stale' });
        expect(await granted(seen.id)).toBe(0);
    });
});

describe('shares and the trash', () => {
    test('the granter’s listing hides what is in the trash, by itself or by an ancestor, until restored', async () => {
        const outer = await folder(rootId, rootEpoch);
        const project = await folder(outer.id, outer.keyEpoch);
        const shared = await share(project, guest.userId);
        if (shared.status !== 'ok') throw new Error(shared.status);
        const mine = async () =>
            (await drive.listSharesByGranter(owner.userId)).map((row) => row.node.id);
        expect(await mine()).toEqual([project.id]);
        await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: project.id });
        expect(await mine()).toEqual([]);
        await drive.restoreNode({ workspaceId: owner.workspaceId, nodeId: project.id });
        expect(await mine()).toEqual([project.id]);
        // An ancestor in the trash cuts the share off the same way, on both sides.
        await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: outer.id });
        expect(await mine()).toEqual([]);
        expect(await drive.listSharesForGrantee(guest.userId)).toEqual([]);
        await drive.restoreNode({ workspaceId: owner.workspaceId, nodeId: outer.id });
        expect(await mine()).toEqual([project.id]);
        expect((await drive.listSharesForGrantee(guest.userId)).map((row) => row.node.id)).toEqual([
            project.id,
        ]);
    });

    test('delete forever revokes the shares on the node and, through the fan-out, beneath it', async () => {
        const top = await folder(rootId, rootEpoch);
        const inner = await folder(top.id, top.keyEpoch);
        const keep = await folder(rootId, rootEpoch);
        for (const node of [top, inner, keep]) {
            const shared = await share(node, guest.userId);
            if (shared.status !== 'ok') throw new Error(shared.status);
        }
        await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: top.id });
        expect(
            (await drive.purgeNode({ workspaceId: owner.workspaceId, nodeId: top.id })).status,
        ).toBe('ok');
        expect(await drive.listNodeShares(owner.workspaceId, top.id)).toEqual([]);
        // The share beneath lives until the fan-out reaches its node.
        expect(await drive.listNodeShares(owner.workspaceId, inner.id)).toHaveLength(1);
        await drive.purgeDescendants(1000);
        expect(await drive.listNodeShares(owner.workspaceId, inner.id)).toEqual([]);
        expect((await drive.listSharesByGranter(owner.userId)).map((row) => row.node.id)).toEqual([
            keep.id,
        ]);
        expect((await drive.listSharesForGrantee(guest.userId)).map((row) => row.node.id)).toEqual([
            keep.id,
        ]);
    });
});

describe('suite 4 only', () => {
    test('a share takes a 4565-byte envelope and nothing else, not even an older suite', async () => {
        const project = await folder(rootId, rootEpoch);
        // Suite 3 (Ed25519 alone) is an older suite now too, as is anything one byte off.
        for (const length of [72, 1160, 1256, 4564, 4566])
            expect(
                (
                    await share(project, guest.userId, 'viewer', {
                        shareEnvelope: randomBytes(length),
                    })
                ).status,
            ).toBe('unsupported');
        expect(await drive.listNodeShares(owner.workspaceId, project.id)).toEqual([]);
        const signedShare = randomBytes(4565);
        expect(
            (await share(project, guest.userId, 'editor', { shareEnvelope: signedShare })).status,
        ).toBe('ok');
        expect(
            (await drive.listNodeShares(owner.workspaceId, project.id)).map((row) => row.suite),
        ).toEqual([4]);
        // The grantee gets the envelope and the granter's current identity to check its signature.
        const received = await drive.listSharesForGrantee(guest.userId);
        expect(received[0]?.shareEnvelope.equals(signedShare)).toBe(true);
        const [ownerIdentity] = await db
            .select()
            .from(accountIdentities)
            .where(eq(accountIdentities.userId, owner.userId));
        expect(received[0]?.granter.signingPublicKey.equals(ownerIdentity!.signingPublicKey)).toBe(
            true,
        );
        expect(received[0]?.granter.keyVersion).toBe(ownerIdentity!.keyVersion);
        // And the rest of the granter's public identity, for the pin to check both halves against.
        expect(received[0]?.granter.identityVersion).toBe(ownerIdentity!.version);
        expect(received[0]?.granter.mlDsaPublicKey).toEqual(ownerIdentity!.mlDsaPublicKey);
    });

    test('a suite 1, 2 or 3 row left from before grants nothing and is served to nobody but its granter', async () => {
        const project = await folder(rootId, rootEpoch);
        const child = await folder(project.id, project.keyEpoch);
        const legacy = async (granteeUserId: string, length: number, role: 'viewer' | 'editor') => {
            const [row] = await db
                .insert(driveShares)
                .values({
                    workspaceId: owner.workspaceId,
                    nodeId: project.id,
                    granterUserId: owner.userId,
                    granteeUserId,
                    role,
                    keyEpoch: project.keyEpoch,
                    shareEnvelope: randomBytes(length),
                })
                .returning({ id: driveShares.id });
            return row!.id;
        };
        const third = await createTestAccount();
        await identityFor(third.userId);
        const old = await legacy(guest.userId, 72, 'editor');
        await legacy(stranger.userId, 1160, 'viewer');
        await legacy(third.userId, 1256, 'viewer');
        for (const person of [guest, stranger, third]) {
            expect(await drive.listSharesForGrantee(person.userId)).toEqual([]);
            expect(await drive.authorize(person.userId, owner.workspaceId, project.id)).toBeNull();
            expect(await drive.authorize(person.userId, owner.workspaceId, child.id)).toBeNull();
        }
        expect(await drive.hasEditorShare(guest.userId, owner.workspaceId)).toBe(false);
        expect(
            (await drive.listShareChanges({ shareId: old, granteeUserId: guest.userId })).status,
        ).toBe('not-found');
        // The granter still sees all three, by suite, to re-seal or revoke them.
        expect(
            (await drive.listNodeShares(owner.workspaceId, project.id))
                .map((row) => row.suite)
                .sort((a, b) => a - b),
        ).toEqual([1, 2, 3]);
        // Re-sealed in suite 4, the share works again.
        expect(
            (
                await drive.resealShare({
                    workspaceId: owner.workspaceId,
                    shareId: old,
                    granterUserId: owner.userId,
                    keyEpoch: project.keyEpoch,
                    shareEnvelope: randomBytes(4565),
                })
            ).status,
        ).toBe('ok');
        expect((await drive.listSharesForGrantee(guest.userId)).map((row) => row.id)).toEqual([
            old,
        ]);
        expect((await drive.authorize(guest.userId, owner.workspaceId, child.id))?.role).toBe(
            'editor',
        );
    });

    test('the granter re-seals a live share under the current epoch only, in suite 4 only', async () => {
        const project = await folder(rootId, rootEpoch);
        const made = await share(project, guest.userId);
        if (made.status !== 'ok') throw new Error(made.status);
        const reseal = (overrides: Partial<Parameters<typeof drive.resealShare>[0]> = {}) =>
            drive.resealShare({
                workspaceId: owner.workspaceId,
                shareId: made.share.id,
                granterUserId: owner.userId,
                keyEpoch: project.keyEpoch,
                shareEnvelope: randomBytes(4565),
                ...overrides,
            });
        expect((await reseal({ granterUserId: guest.userId })).status).toBe('not-found');
        expect((await reseal({ keyEpoch: project.keyEpoch + 1 })).status).toBe('stale');
        const before = (await drive.listSharesForGrantee(guest.userId))[0]!.shareEnvelope;
        expect((await reseal({ shareEnvelope: randomBytes(1160) })).status).toBe('unsupported');
        expect((await reseal({ shareEnvelope: randomBytes(1256) })).status).toBe('unsupported');
        expect((await drive.listSharesForGrantee(guest.userId))[0]?.shareEnvelope).toEqual(before);
        const fresh = randomBytes(4565);
        expect((await reseal({ shareEnvelope: fresh })).status).toBe('ok');
        const listed = await drive.listSharesForGrantee(guest.userId);
        expect(listed[0]?.shareEnvelope.equals(fresh)).toBe(true);
        // The owner's listing carries the grantee's served identity for the pin check.
        const mine = await drive.listSharesByGranter(owner.userId);
        expect(mine[0]?.granteeIdentity.encryptionPublicKey).toHaveLength(32);
        expect(mine[0]?.granteeIdentity.identityVersion).toBe(2);
        expect(mine[0]?.granteeIdentity.mlDsaPublicKey).toHaveLength(1952);
        expect(mine[0]?.granteeIdentity.kemPublicKey).toHaveLength(1184);
        await drive.revokeShare(owner.workspaceId, made.share.id, owner.userId);
        expect((await reseal()).status).toBe('not-found');
    });
});

describe('how many shares and links an item may have', () => {
    /*
     * As many as its key change can seal again in one node of a batch (MAX_SHARES_PER_NODE,
     * MAX_LINKS_PER_NODE): the last place is taken, one more is refused, and ending one frees it.
     * The rows before the last are written directly; only live ones count.
     */
    test('shares: the last place is taken, one more is refused, and ending one frees a place', async () => {
        const node = await folder(rootId, rootEpoch);
        const others = await db
            .insert(users)
            .values(
                Array.from({ length: drive.MAX_SHARES_PER_NODE - 1 }, (_, index) => ({
                    name: `Person ${index}`,
                    email: `cap-${index}@example.com`,
                    normalizedEmail: `cap-${index}@example.com`,
                    emailVerifiedAt: new Date(),
                })),
            )
            .returning({ id: users.id });
        const values = (granteeUserId: string) => ({
            workspaceId: owner.workspaceId,
            nodeId: node.id,
            granterUserId: owner.userId,
            granteeUserId,
            role: 'viewer' as const,
            keyEpoch: node.keyEpoch,
            shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
        });
        const rows = await db
            .insert(driveShares)
            .values(others.map((other) => values(other.id)))
            .returning({ id: driveShares.id });
        // One revoked share takes no place.
        await db.insert(driveShares).values({ ...values(guest.userId), revokedAt: new Date() });
        const share = (who: string) => drive.createShare(values(who));
        expect((await share(guest.userId)).status).toBe('ok');
        expect(await share(stranger.userId)).toEqual({ status: 'too-many-shares' });
        // Someone already there may still be given a new role.
        expect((await drive.createShare({ ...values(guest.userId), role: 'editor' })).status).toBe(
            'ok',
        );
        await drive.revokeShare(owner.workspaceId, rows[0]!.id, owner.userId);
        expect((await share(stranger.userId)).status).toBe('ok');
    });

    test('links: the last place is taken, one more is refused, and ending one frees a place', async () => {
        const node = await folder(rootId, rootEpoch);
        const values = () => ({
            id: randomUUID(),
            workspaceId: owner.workspaceId,
            nodeId: node.id,
            granterUserId: owner.userId,
            tokenHash: randomBytes(32),
            keyEpoch: node.keyEpoch,
            linkEnvelope: keyEnvelope(),
            linkSalt: randomBytes(16),
            secretEnvelope: randomBytes(104),
            hasPassword: false,
            expiresAt: null,
        });
        const rows = await db
            .insert(driveLinks)
            .values(Array.from({ length: drive.MAX_LINKS_PER_NODE - 1 }, values))
            .returning({ id: driveLinks.id });
        // A stopped link takes no place.
        await db.insert(driveLinks).values({ ...values(), revokedAt: new Date() });
        expect((await drive.createLink(values())).status).toBe('ok');
        expect(await drive.createLink(values())).toEqual({ status: 'too-many-links' });
        // One past its end date still does: the key change carries it like any other.
        await db
            .update(driveLinks)
            .set({ expiresAt: new Date(Date.now() - 60_000) })
            .where(eq(driveLinks.id, rows[0]!.id));
        expect(await drive.createLink(values())).toEqual({ status: 'too-many-links' });
        await drive.revokeLink(owner.workspaceId, rows[0]!.id, owner.userId);
        expect((await drive.createLink(values())).status).toBe('ok');
    });
});

/*
 * A cleaned copy is in sight from the moment it is saved, so by the time its share is refused someone
 * may have saved over it, be uploading onto it, have moved or renamed it, or have shared it: removing
 * it then would take their work, for good. Only a copy that is still nothing but what its maker saved goes.
 */
describe('removing a copy that wasn’t shared after all', () => {
    const remove = (
        node: { id: string },
        versionId: string,
        writer = owner.userId,
        parentId = rootId,
    ) =>
        drive.removeUnsharedCopy({
            workspaceId: owner.workspaceId,
            nodeId: node.id,
            versionId,
            // As it was made: in the top folder unless said, at metadata version 1.
            parentId,
            metadataVersion: 1,
            writer,
        });
    const still = async (node: { id: string }) => {
        const found = await drive.authorize(owner.userId, owner.workspaceId, node.id);
        return found !== null && !found.trashed;
    };

    test('it goes for good while its one version is the one its maker saved', async () => {
        const { node } = await file(rootId, rootEpoch);
        expect(await remove(node, node.currentVersionId!)).toEqual({ status: 'deleted' });
        expect(await still(node)).toBe(false);
        expect(await remove(node, node.currentVersionId!)).toEqual({ status: 'not-found' });
    });

    test('it stays, whole, once someone saved over it, restored theirs or not', async () => {
        const { node } = await file(rootId, rootEpoch);
        const cleaned = node.currentVersionId!;
        const { node: over } = await file(rootId, rootEpoch, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: cleaned,
        });
        expect(await remove(node, cleaned)).toEqual({ status: 'changed' });
        // The cleaned one current again, the edit still in its history: still theirs to lose.
        expect((await drive.restoreVersion(owner.workspaceId, cleaned)).status).toBe('ok');
        expect(await remove(node, cleaned)).toEqual({ status: 'changed' });
        expect(await still(node)).toBe(true);
        const history = await drive.listVersions(owner.workspaceId, node.id);
        expect(history!.versions.map((version) => version.id).sort()).toEqual(
            [cleaned, over.currentVersionId!].sort(),
        );
    });

    test('it stays where someone moved it, and goes once it is back where it was made', async () => {
        const { node } = await file(rootId, rootEpoch);
        const version = node.currentVersionId!;
        const album = await folder(rootId, rootEpoch);
        const move = (parentId: string, parentKeyEpoch: number) =>
            drive.moveNode({
                workspaceId: owner.workspaceId,
                nodeId: node.id,
                parentId,
                parentKeyEpoch,
                keyEnvelope: keyEnvelope(),
            });
        expect((await move(album.id, album.keyEpoch)).status).toBe('ok');
        expect(await remove(node, version)).toEqual({ status: 'changed' });
        expect(await still(node)).toBe(true);
        expect((await move(rootId, rootEpoch)).status).toBe('ok');
        expect(await remove(node, version)).toEqual({ status: 'deleted' });
    });

    test('it stays once someone renamed it', async () => {
        const { node } = await file(rootId, rootEpoch);
        const renamed = await signed.renameNode({
            workspaceId: owner.workspaceId,
            userId: owner.userId,
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            metadataVersion: node.metadataVersion,
            metadataEnvelope: metadataEnvelope(),
        });
        expect(renamed.status).toBe('ok');
        expect(await remove(node, node.currentVersionId!)).toEqual({ status: 'changed' });
        expect(await still(node)).toBe(true);
    });

    test('it stays while someone is uploading onto it', async () => {
        const { node } = await file(rootId, rootEpoch);
        const objectId = randomUUID();
        const begun = await signed.beginUpload({
            workspaceId: owner.workspaceId,
            userId: owner.userId,
            node: {
                existing: true,
                id: node.id,
                keyEpoch: node.keyEpoch,
                expectedVersionId: node.currentVersionId,
            },
            version: { id: randomUUID(), contentKeyEnvelope: keyEnvelope() },
            object: {
                id: objectId,
                objectKey: `ws/${owner.workspaceId}/${objectId}`,
                contentSuite: 2,
                chunkSize: Number(8n * MiB),
                chunkCount: 1,
                contentNonce: randomBytes(16),
                ciphertextSize: MiB + 16n,
            },
            multipartId: `mp-${objectId}`,
            expiresAt: new Date(Date.now() + 3600_000),
        });
        expect(begun.status).toBe('ok');
        expect(await remove(node, node.currentVersionId!)).toEqual({ status: 'changed' });
        expect(await still(node)).toBe(true);
    });

    test('it stays once anyone has a share or a link on it, and goes when those have ended', async () => {
        const { node } = await file(rootId, rootEpoch);
        const version = node.currentVersionId!;
        const shared = await share(node, guest.userId);
        if (shared.status !== 'ok') throw new Error(shared.status);
        expect(await remove(node, version)).toEqual({ status: 'changed' });
        await drive.revokeShare(owner.workspaceId, shared.share.id, owner.userId);
        const linkId = randomUUID();
        await db.insert(driveLinks).values({
            id: linkId,
            workspaceId: owner.workspaceId,
            nodeId: node.id,
            granterUserId: owner.userId,
            tokenHash: randomBytes(32),
            keyEpoch: node.keyEpoch,
            linkEnvelope: keyEnvelope(),
            linkSalt: randomBytes(16),
            secretEnvelope: randomBytes(104),
            hasPassword: false,
        });
        expect(await remove(node, version)).toEqual({ status: 'changed' });
        await drive.revokeLink(owner.workspaceId, linkId, owner.userId);
        expect(await remove(node, version)).toEqual({ status: 'deleted' });
    });

    test('an editor of a shared folder puts it in its owner’s Trash; a viewer and a stranger touch nothing', async () => {
        const project = await folder(rootId, rootEpoch);
        const { node } = await file(project.id, project.keyEpoch);
        const version = node.currentVersionId!;
        expect(await remove(node, version, stranger.userId, project.id)).toEqual({
            status: 'not-found',
        });
        expect((await share(project, guest.userId, 'viewer')).status).toBe('ok');
        expect(await remove(node, version, guest.userId, project.id)).toEqual({
            status: 'forbidden',
        });
        expect(await still(node)).toBe(true);
        expect((await share(project, guest.userId, 'editor')).status).toBe('ok');
        expect(await remove(node, version, guest.userId, project.id)).toEqual({
            status: 'trashed',
        });
        expect((await drive.authorize(owner.userId, owner.workspaceId, node.id))?.trashed).toBe(
            true,
        );
    });
});
