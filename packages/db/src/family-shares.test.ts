import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { rosterDigest, rosterStatement } from '@hushos/crypto/groups';
import type { RosterPolicy } from '@hushos/crypto/policies';
import { granteeKeysDigest, shareRecordStatement } from '@hushos/crypto/family-shares';
import { signIdentity } from '@hushos/crypto/identity-signatures';
import { encodeLink } from '@hushos/crypto/identity-v3';
import { signHybrid } from '@hushos/crypto/signatures';
import { upgrade } from '../../crypto/src/groups/family-v3-testkit';
import { person, type Person } from '../../crypto/src/groups/group-testkit';
import {
    addLinkInput,
    behindRow,
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    deleteTestAccount,
    heldByAddLink,
    holdOwnWorkspace,
    lockObserver,
    onVersion3,
    replacedVersion3,
    resetDatabase,
    sentFileInput,
} from '../test/helpers';
import * as signed from '../test/signed';
import { deletesAccount } from '../test/accounts';
import {
    createAddLink,
    listAddLinks,
    listAddLinksByMaker,
    stopAddLink,
    updateAddLink,
    type CreateAddLink,
} from './add-links';
import * as auth from './auth';
import { db } from './client';
import * as drive from './drive';
import { listFamilyShares, listRekeysDue } from './family-shares';
import * as groups from './groups';
import { scopedId } from './ids';
import { recordLinkNotices } from './link-notices';
import * as rotations from './rotations';
import { beginSentFile, finishReceiving, startReceiving } from './sent-files';
import { deleteWaitingFile, listWaitingFiles } from './take-in';
import {
    driveAddLinks,
    driveFormerSealers,
    driveLinks,
    driveNodes,
    driveSentFiles,
    driveShares,
    groupHolds,
    notificationEvents,
    users,
    workspaceKeys,
    workspaces,
    type GroupRole,
} from './schema';
import { listUndo, undoLink } from './undo-link';

/*
 * Sharing from family folders on the server (docs/family-sharing-design.md):
 * the family's sharing policy, read from its latest stored member list,
 * decides who may share there; the record each share carries is checked
 * before it is stored; and a member list that narrows the policy ends what it
 * no longer allows in its own transaction. Rosters here are real format 3
 * statements (the repository parses them), unsigned: signatures are the
 * crypto core's to check, before anything reaches the repository.
 */

beforeEach(resetDatabase);
afterAll(closeDatabase);

const ORGANIZER: GroupRole[] = ['billing', 'guardian', 'members'];
const seed = () => randomBytes(16).toString('base64url');
const signatures = () => ({
    ed25519Signature: randomBytes(64),
    mlDsaSignature: randomBytes(3309),
    signerSignature: randomBytes(3373),
});
const selfGrant = () => ({
    keyVersion: 1,
    workspaceKeyVersion: 1,
    wrappingSalt: randomBytes(32),
    wrappingNonce: randomBytes(24),
    encryptedKey: randomBytes(48),
});

let keysOf: (n: number, userId: string) => Promise<Person>;
beforeAll(() => {
    keysOf = (n, userId) => person(n, 1, { userId });
});

type Family = Awaited<ReturnType<typeof familyOf>>;

/*
 * A family made by a manager (person 1), with a plain member (person 2)
 * admitted at roster 2 under `sharing`, a folder with a root in it, and an
 * outsider to share with. `next` writes the next roster with these policies.
 */
async function familyOf(sharing: string, { plainUpgraded = false } = {}) {
    const [creator, member, outsider] = [
        await createTestAccount(),
        await createTestAccount(),
        await createTestAccount(),
    ];
    for (const account of [creator, member, outsider]) await createTestIdentity(account.userId);
    const manager = await keysOf(1, creator.userId);
    const before = await keysOf(2, member.userId);
    const plain = plainUpgraded ? (await upgrade(before)).next : before;
    const idSeed = seed();
    const groupId = scopedId('group', creator.userId, idSeed)!;
    const areaSeed = seed();
    const areaId = scopedId('workspace', groupId, areaSeed)!;
    const statements: Buffer[] = [];
    const statementAt = async (
        version: number,
        entries: ReturnType<Person['entry']>[],
        policies: RosterPolicy[],
    ) => {
        const previous = statements.at(-1);
        const bytes = Buffer.from(
            rosterStatement({
                groupId,
                kind: 'family',
                rosterVersion: version,
                previousRosterDigest: previous ? await rosterDigest(previous) : '',
                groupKeyVersion: 1,
                signerUserId: creator.userId,
                members: entries.sort((a, b) => (a.userId < b.userId ? -1 : 1)),
                areas: [],
                format: 3,
                policies,
            }),
        );
        statements.push(bytes);
        return bytes;
    };
    const first = await statementAt(1, [manager.entry(ORGANIZER)], []);
    const parsed = (statement: Buffer, version: number, changes: groups.EntryChange[]) =>
        ({
            statement,
            ...signatures(),
            version,
            previousDigest: version === 1 ? null : groups.statementDigest(statements.at(-2)!),
            groupKeyVersion: 1,
            signerUserId: creator.userId,
            signerMlDsaPublicKey: randomBytes(1952),
            changes,
            dropsHolder: false,
        }) as groups.ParsedRoster;
    const created = await groups.createGroup({
        id: groupId,
        idSeed,
        kind: 'family',
        name: 'Family',
        creatorUserId: creator.userId,
        firstEd25519PublicKey: randomBytes(32),
        firstMlDsaPublicKey: randomBytes(1952),
        roster: parsed(first, 1, [{ userId: creator.userId, status: 'active', roles: ORGANIZER }]),
        keySeal: {
            groupKeyVersion: 1,
            holderUserId: creator.userId,
            holderKeyVersion: 1,
            sealerUserId: creator.userId,
            rosterVersion: 1,
            rosterDigest: groups.statementDigest(first),
            envelope: randomBytes(4597),
        },
        area: {
            workspaceId: areaId,
            idSeed: areaSeed,
            quotaBytes: 1n << 30n,
            selfGrant: selfGrant(),
        },
        grants: [
            {
                workspaceId: areaId,
                workspaceKeyVersion: 1,
                granteeUserId: creator.userId,
                granteeKeyVersion: 1,
                granterUserId: creator.userId,
                rosterVersion: 1,
                rosterDigest: groups.statementDigest(first),
                envelope: randomBytes(4565),
            },
        ],
        cache: { through: 1 },
    });
    if (created.status !== 'created') throw new Error(created.status);
    let head = created.head;
    // The member: invited, accepted, admitted at roster 2 with the policy asked for.
    const token = randomBytes(32);
    await groups.createInvitation({
        groupId,
        email: member.email,
        normalizedEmail: member.email,
        tokenHash: token,
        roles: [],
        invitedBy: creator.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
    });
    await groups.acceptInvitation({ tokenHash: token, userId: member.userId });
    let plainEntry = plain.entry([], 2);
    const entries = () => [manager.entry(ORGANIZER), plainEntry];
    const admitted = await statementAt(2, entries(), [{ name: 'sharing', value: sharing }]);
    const nextHead = (statement: Buffer, version: number): groups.Head => ({
        ...head,
        rosterVersion: version,
        rosterDigest: groups.statementDigest(statement),
    });
    const ok = (result: groups.ChainResult) => {
        if (result.status !== 'ok') throw new Error(JSON.stringify(result));
        head = result;
        return result;
    };
    ok(
        await groups.appendChain({
            groupId,
            uploaderUserId: creator.userId,
            expectedRevision: head.revision,
            route: { kind: 'admit', userId: member.userId, seatLimitDefault: 6 },
            roster: parsed(admitted, 2, [{ userId: member.userId, status: 'active', roles: [] }]),
            grants: [
                {
                    workspaceId: areaId,
                    workspaceKeyVersion: 1,
                    granteeUserId: member.userId,
                    granteeKeyVersion: 1,
                    granterUserId: creator.userId,
                    rosterVersion: 2,
                    rosterDigest: nextHead(admitted, 2).rosterDigest,
                    envelope: randomBytes(4565),
                },
            ],
            seals: [],
            cache: { through: 2 },
        }),
    );
    // The member holds the folder's key, as their grant gives it on a device.
    await db
        .insert(workspaceKeys)
        .values({ ...selfGrant(), workspaceId: areaId, userId: member.userId });
    const range = await drive.allocateKeyEpochs(areaId, 1);
    const root = await signed.createRoot({
        workspaceId: areaId,
        userId: creator.userId,
        id: randomUUID(),
        envelopes: {
            keyEpoch: range!.from,
            parentKeyEpoch: 1,
            keyEnvelope: randomBytes(72),
            metadataEnvelope: randomBytes(100),
        },
    });
    if (root.status !== 'created') throw new Error(root.status);
    /*
     * The next roster: these policies, the same members; `expectedRevision` to force a stale one,
     * `left` to mark the plain member as gone, which the first one after they went has to.
     */
    const next = async (
        policies: RosterPolicy[],
        options: { expectedRevision?: number; left?: boolean } = {},
    ) => {
        const version = head.rosterVersion + 1;
        if (options.left) plainEntry = plain.entry([], version, 'left');
        const statement = await statementAt(version, entries(), policies);
        const result = await groups.appendChain({
            groupId,
            uploaderUserId: creator.userId,
            expectedRevision: options.expectedRevision ?? head.revision,
            route: { kind: 'roster' },
            roster: parsed(
                statement,
                version,
                options.left ? [{ userId: member.userId, status: 'left', roles: [] }] : [],
            ),
            cache: {},
        });
        if (result.status === 'ok') head = result;
        else statements.pop();
        return result;
    };
    const outsiderKeys = await keysOf(3, outsider.userId);
    /* A record `who` signs for a share or link of the root, naming roster `version`. */
    const record = async (
        who: Person,
        version: number,
        over: { grantee?: string; role?: 'viewer' | 'editor'; nodeId?: string } = {},
    ) => {
        const grantee = over.grantee ?? outsider.userId;
        const statement = shareRecordStatement({
            groupId,
            workspaceId: areaId,
            nodeId: over.nodeId ?? root.root.id,
            grantee,
            granteeKeyDigest: grantee.startsWith('link:')
                ? ''
                : await granteeKeysDigest({
                      encryptionPublicKey: Buffer.from(
                          outsiderKeys.served.encryptionPublicKey,
                          'base64url',
                      ),
                      kemPublicKey: outsiderKeys.kemPublicKey,
                  }),
            role: over.role ?? 'viewer',
            granterUserId: who.userId,
            granterKeyVersion: who.keyVersion,
            rosterVersion: version,
        });
        return {
            statement: Buffer.from(statement),
            signature: Buffer.from(await signIdentity(statement, who.signer)),
            mlDsaKey: Buffer.from(who.mlDsaPublicKey),
        };
    };
    const share = (
        who: Person,
        rec: Awaited<ReturnType<typeof record>> | null,
        over: {
            grantee?: string;
            role?: 'viewer' | 'editor';
            node?: Node;
            expectedVersionId?: string;
        } = {},
    ) =>
        drive.createShare({
            workspaceId: areaId,
            nodeId: (over.node ?? root.root).id,
            granterUserId: who.userId,
            granteeUserId: over.grantee ?? outsider.userId,
            role: over.role ?? 'viewer',
            keyEpoch: (over.node ?? root.root).keyEpoch,
            shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
            record: rec,
            expectedVersionId: over.expectedVersionId ?? null,
        });
    /* A file in the family's folder, uploaded by the manager. */
    const file = async () => {
        const range = await drive.allocateKeyEpochs(areaId, 1);
        const size = 1n << 20n;
        const objectId = randomUUID();
        const begun = await signed.beginUpload({
            workspaceId: areaId,
            userId: creator.userId,
            node: {
                existing: false,
                id: randomUUID(),
                parentId: root.root.id,
                envelopes: {
                    keyEpoch: range!.from,
                    parentKeyEpoch: root.root.keyEpoch,
                    keyEnvelope: randomBytes(72),
                    metadataEnvelope: randomBytes(100),
                },
            },
            version: { id: randomUUID(), contentKeyEnvelope: randomBytes(72) },
            object: {
                id: objectId,
                objectKey: `ws/${areaId}/${objectId}`,
                contentSuite: 2,
                chunkSize: 1 << 23,
                chunkCount: 1,
                contentNonce: randomBytes(16),
                ciphertextSize: size + 16n,
            },
            multipartId: `mp-${objectId}`,
            expiresAt: new Date(Date.now() + 3600_000),
        });
        if (begun.status !== 'ok') throw new Error(begun.status);
        const started = await drive.startCompleting(areaId, begun.uploadId);
        if (started.status !== 'ok') throw new Error(started.status);
        const done = await drive.finishCompleting(areaId, begun.uploadId, size + 16n);
        if (done.status !== 'published') throw new Error(done.status);
        return done.node;
    };
    /* A folder in the family's folder, under its root, made by the manager. */
    const folder = async () => {
        const range = await drive.allocateKeyEpochs(areaId, 1);
        const created = await signed.createFolders({
            workspaceId: areaId,
            userId: creator.userId,
            folders: [
                {
                    id: randomUUID(),
                    parentId: root.root.id,
                    envelopes: {
                        keyEpoch: range!.from,
                        parentKeyEpoch: root.root.keyEpoch,
                        keyEnvelope: randomBytes(72),
                        metadataEnvelope: randomBytes(100),
                    },
                },
            ],
        });
        if (created.status !== 'created') throw new Error(created.status);
        return created.nodes[0]!;
    };
    /* The latest stored member list's statement as it would read with these policies, unstored. */
    const restated = async (policies: RosterPolicy[]) =>
        Buffer.from(
            rosterStatement({
                groupId,
                kind: 'family',
                rosterVersion: head.rosterVersion,
                previousRosterDigest: await rosterDigest(statements.at(-2)!),
                groupKeyVersion: 1,
                signerUserId: creator.userId,
                members: entries().sort((a, b) => (a.userId < b.userId ? -1 : 1)),
                areas: [],
                format: 3,
                policies,
            }),
        );
    const link = (
        who: Person,
        id: string,
        rec: Awaited<ReturnType<typeof record>> | null,
        over: { node?: Node; expectedVersionId?: string } = {},
    ) =>
        drive.createLink({
            id,
            workspaceId: areaId,
            nodeId: (over.node ?? root.root).id,
            granterUserId: who.userId,
            tokenHash: randomBytes(32),
            keyEpoch: (over.node ?? root.root).keyEpoch,
            expectedVersionId: over.expectedVersionId ?? null,
            linkEnvelope: randomBytes(72),
            linkSalt: randomBytes(16),
            secretEnvelope: randomBytes(104),
            hasPassword: false,
            expiresAt: null,
            record: rec,
        });
    return {
        groupId,
        areaId,
        root: root.root,
        creator,
        member,
        outsider,
        manager,
        plain,
        next,
        record,
        share,
        link,
        file,
        folder,
        restated,
        head: () => head,
    };
}
type Node = { id: string; keyEpoch: number };

const live = async (f: Family) => ({
    shares: (
        await db
            .select({ id: driveShares.id })
            .from(driveShares)
            .where(and(eq(driveShares.workspaceId, f.areaId), isNull(driveShares.revokedAt)))
    ).map((row) => row.id),
    links: (
        await db
            .select({ id: driveLinks.id })
            .from(driveLinks)
            .where(and(eq(driveLinks.workspaceId, f.areaId), isNull(driveLinks.revokedAt)))
    ).map((row) => row.id),
});

describe('who may share from a family folder', () => {
    test('nobody while the family’s setting is off', async () => {
        const f = await familyOf('off');
        expect(await f.share(f.manager, await f.record(f.manager, 2))).toEqual({
            status: 'family-sharing',
        });
        expect(await f.link(f.manager, randomUUID(), null)).toEqual({ status: 'family-sharing' });
        expect(await live(f)).toEqual({ shares: [], links: [] });
    });

    test('only managers under “Managers”', async () => {
        const f = await familyOf('managers');
        expect(await f.share(f.plain, await f.record(f.plain, 2))).toEqual({
            status: 'family-sharing',
        });
        expect((await f.share(f.manager, await f.record(f.manager, 2))).status).toBe('ok');
    });

    test('someone on version 3 keys shares with a record under them, and never one of another size', async () => {
        const f = await familyOf('everyone', { plainUpgraded: true });
        const theirs = await f.record(f.plain, 2);
        expect(theirs.signature).toHaveLength(4691);
        const older = await keysOf(9, f.member.userId);
        const statement = new Uint8Array(theirs.statement);
        for (const over of [
            { signature: Buffer.from(await signHybrid(statement, older.signer)) },
            { mlDsaKey: Buffer.from(older.mlDsaPublicKey) },
        ])
            expect(await f.share(f.plain, { ...theirs, ...over })).toEqual({ status: 'invalid' });
        const made = await f.share(f.plain, theirs);
        if (made.status !== 'ok') throw new Error(made.status);
        // The table holds the two to one version by itself.
        for (const over of [
            { recordSignature: randomBytes(3373) },
            { recordMlDsaKey: randomBytes(1952) },
        ])
            await expect(
                db.update(driveShares).set(over).where(eq(driveShares.id, made.share.id)),
            ).rejects.toThrow();
        expect(
            (await db.select().from(driveShares).where(eq(driveShares.id, made.share.id)))[0],
        ).toMatchObject({ recordSignature: theirs.signature, recordMlDsaKey: theirs.mlDsaKey });
    });

    test('anyone under “Everyone”, but only with a record that is theirs, for this item and grantee', async () => {
        const f = await familyOf('everyone');
        // No record, a record by someone else, for another item, or with the wrong role.
        expect(await f.share(f.plain, null)).toEqual({ status: 'invalid' });
        expect(await f.share(f.plain, await f.record(f.manager, 2))).toEqual({ status: 'invalid' });
        expect(
            await f.share(f.plain, await f.record(f.plain, 2, { nodeId: randomUUID() })),
        ).toEqual({ status: 'invalid' });
        expect(await f.share(f.plain, await f.record(f.plain, 2, { role: 'editor' }))).toEqual({
            status: 'invalid',
        });
        // Signed under another member's keys, or naming roster 1, where sharing was off.
        const theirs = await f.record(f.plain, 2);
        expect(
            await f.share(f.plain, {
                ...theirs,
                signature: Buffer.from(
                    await signHybrid(new Uint8Array(theirs.statement), f.manager.signer),
                ),
            }),
        ).toEqual({ status: 'invalid' });
        expect(await f.share(f.plain, await f.record(f.plain, 1))).toEqual({ status: 'invalid' });
        const made = await f.share(f.plain, theirs);
        if (made.status !== 'ok') throw new Error(made.status);
        expect(made.share).toMatchObject({
            sharedBy: f.member.userId,
            record: theirs.statement,
        });
        const linkId = randomUUID();
        expect(
            await f.link(
                f.plain,
                linkId,
                await f.record(f.plain, 2, { grantee: `link:${randomUUID()}` }),
            ),
        ).toEqual({ status: 'invalid' });
        expect(
            (
                await f.link(
                    f.plain,
                    linkId,
                    await f.record(f.plain, 2, { grantee: `link:${linkId}` }),
                )
            ).status,
        ).toBe('ok');
        // A record in a personal workspace is refused: nothing there would ever read it.
        expect(
            (
                await drive.createShare({
                    workspaceId: f.member.workspaceId,
                    nodeId: randomUUID(),
                    granterUserId: f.member.userId,
                    granteeUserId: f.outsider.userId,
                    role: 'viewer',
                    keyEpoch: 1,
                    shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
                    record: theirs,
                })
            ).status,
        ).toBe('invalid');
    });
});

/*
 * A photo shared without its location and camera details goes to a route of its own, bound to the
 * cleaned version. Every rule a family's shares have must hold there too, or that route would be a
 * way round the family's setting.
 */
describe('a share or link for one version of a family folder’s file', () => {
    test('is refused while the family’s setting is off, and for who it leaves out', async () => {
        for (const [sharing, who] of [
            ['off', 'manager'],
            ['managers', 'plain'],
        ] as const) {
            const f = await familyOf(sharing);
            const photo = await f.file();
            const bound = { node: photo, expectedVersionId: photo.currentVersionId! };
            const id = randomUUID();
            expect(
                await f.share(f[who], await f.record(f[who], 2, { nodeId: photo.id }), bound),
            ).toEqual({ status: 'family-sharing' });
            expect(
                await f.link(
                    f[who],
                    id,
                    await f.record(f[who], 2, { nodeId: photo.id, grantee: `link:${id}` }),
                    bound,
                ),
            ).toEqual({ status: 'family-sharing' });
            expect(await live(f)).toEqual({ shares: [], links: [] });
        }
    });

    test('needs its maker’s own record, refuses a member, a paused maker and the 1,001st, and is made once all of it holds', async () => {
        const f = await familyOf('everyone');
        const photo = await f.file();
        const bound = { node: photo, expectedVersionId: photo.currentVersionId! };
        const rec = (over: Parameters<typeof f.record>[2] = {}) =>
            f.record(f.plain, 2, { nodeId: photo.id, ...over });
        const id = randomUUID();
        // No record, and one for another item.
        expect(await f.share(f.plain, null, bound)).toEqual({ status: 'invalid' });
        expect(await f.share(f.plain, await f.record(f.plain, 2), bound)).toEqual({
            status: 'invalid',
        });
        expect(await f.link(f.plain, id, null, bound)).toEqual({ status: 'invalid' });
        expect(await f.link(f.plain, id, await rec(), bound)).toEqual({ status: 'invalid' });
        expect(
            await f.share(f.plain, await rec({ grantee: f.creator.userId }), {
                ...bound,
                grantee: f.creator.userId,
            }),
        ).toEqual({ status: 'member' });
        // A manager paused the maker.
        await db.insert(groupHolds).values({
            groupId: f.groupId,
            userId: f.member.userId,
            heldBy: f.creator.userId,
            expiresAt: new Date(Date.now() + 60_000),
        });
        await expect(f.share(f.plain, await rec(), bound)).rejects.toThrow(drive.AccessEndedError);
        await expect(
            f.link(f.plain, id, await rec({ grantee: `link:${id}` }), bound),
        ).rejects.toThrow(drive.AccessEndedError);
        await db.delete(groupHolds).where(eq(groupHolds.groupId, f.groupId));
        // As many links as the item can carry.
        const filler = await db
            .insert(driveLinks)
            .values(
                Array.from({ length: drive.MAX_LINKS_PER_NODE }, () => ({
                    id: randomUUID(),
                    workspaceId: f.areaId,
                    nodeId: photo.id,
                    granterUserId: f.creator.userId,
                    tokenHash: randomBytes(32),
                    keyEpoch: photo.keyEpoch,
                    linkEnvelope: randomBytes(72),
                    linkSalt: randomBytes(16),
                    secretEnvelope: randomBytes(104),
                    hasPassword: false,
                })),
            )
            .returning({ id: driveLinks.id });
        const linked = async () => f.link(f.plain, id, await rec({ grantee: `link:${id}` }), bound);
        expect(await linked()).toEqual({ status: 'too-many-links' });
        await db.delete(driveLinks).where(eq(driveLinks.id, filler[0]!.id));
        expect((await linked()).status).toBe('ok');
        // Another version is current now: family rules met, and still nothing for this one.
        expect(
            await f.share(f.plain, await rec(), { ...bound, expectedVersionId: randomUUID() }),
        ).toEqual({ status: 'version-moved', currentVersionId: photo.currentVersionId });
        const made = await f.share(f.plain, await rec(), bound);
        if (made.status !== 'ok') throw new Error(made.status);
        expect(made.share).toMatchObject({ sharedBy: f.member.userId });
        expect(made.share.record).not.toBeNull();
    });
});

describe('a cleaned copy in a family folder that wasn’t shared after all', () => {
    test('a paused member removes nothing, and a share another member made of it keeps it', async () => {
        const f = await familyOf('everyone');
        const photo = await f.file();
        const remove = (writer: string) =>
            drive.removeUnsharedCopy({
                workspaceId: f.areaId,
                nodeId: photo.id,
                versionId: photo.currentVersionId!,
                parentId: photo.parentId!,
                metadataVersion: 1,
                writer,
            });
        await db.insert(groupHolds).values({
            groupId: f.groupId,
            userId: f.member.userId,
            heldBy: f.creator.userId,
            expiresAt: new Date(Date.now() + 60_000),
        });
        await expect(remove(f.member.userId)).rejects.toThrow(drive.AccessEndedError);
        await db.delete(groupHolds).where(eq(groupHolds.groupId, f.groupId));
        const made = await f.share(f.manager, await f.record(f.manager, 2, { nodeId: photo.id }), {
            node: photo,
        });
        if (made.status !== 'ok') throw new Error(made.status);
        expect(await remove(f.member.userId)).toEqual({ status: 'changed' });
        await drive.revokeShare(f.areaId, made.share.id, f.creator.userId);
        // Somebody else's, so it goes to the Trash.
        expect(await remove(f.member.userId)).toEqual({ status: 'trashed' });
    });
});

describe('a member list that narrows the setting', () => {
    async function shared() {
        const f = await familyOf('everyone');
        const byMember = await f.share(f.plain, await f.record(f.plain, 2));
        const linkId = randomUUID();
        const byManager = await f.link(
            f.manager,
            linkId,
            await f.record(f.manager, 2, { grantee: `link:${linkId}` }),
        );
        if (byMember.status !== 'ok' || byManager.status !== 'ok') throw new Error('not shared');
        return { f, share: byMember.share.id, link: byManager.link.id };
    }

    test('to Managers ends only the members’ shares and links, in the roster’s transaction', async () => {
        const { f, share, link } = await shared();
        expect(await live(f)).toEqual({ shares: [share], links: [link] });
        expect((await f.next([{ name: 'sharing', value: 'managers' }])).status).toBe('ok');
        expect(await live(f)).toEqual({ shares: [], links: [link] });
        // And the member may share no more.
        expect(await f.share(f.plain, await f.record(f.plain, 3))).toEqual({
            status: 'family-sharing',
        });
    });

    test('off ends every share and link, and a roster that is refused ends nothing', async () => {
        const { f, share, link } = await shared();
        // A stale call: the roster is not stored, and so nothing it would end is ended.
        const stale = await f.next([{ name: 'sharing', value: 'off' }], {
            expectedRevision: f.head().revision - 1,
        });
        expect(stale.status).not.toBe('ok');
        expect(await live(f)).toEqual({ shares: [share], links: [link] });
        expect((await f.next([{ name: 'sharing', value: 'off' }])).status).toBe('ok');
        expect(await live(f)).toEqual({ shares: [], links: [] });
    });

    test('a roster that keeps the setting ends nothing', async () => {
        const { f, share, link } = await shared();
        expect((await f.next([{ name: 'sharing', value: 'everyone' }])).status).toBe('ok');
        expect(await live(f)).toEqual({ shares: [share], links: [link] });
    });
});

/* Who made what the family's top folder is shared by, as its own lists tell the family: shares, then links. */
const makersListed = async (f: { areaId: string; root: { id: string } }) =>
    [
        ...(await drive.listNodeShares(f.areaId, f.root.id)),
        ...(await drive.listNodeLinks(f.areaId, f.root.id)),
    ].map((made) => made.sharedById);

describe('ending and seeing a family’s shares', () => {
    test('one made before records is listed with who shared it, who may end it like any other', async () => {
        const f = await familyOf('everyone');
        const made = {
            workspaceId: f.areaId,
            nodeId: f.root.id,
            granterUserId: f.member.userId,
            keyEpoch: f.root.keyEpoch,
        };
        const [share] = await db
            .insert(driveShares)
            .values({
                ...made,
                granteeUserId: f.outsider.userId,
                role: 'viewer',
                shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
            })
            .returning();
        const [link] = await db
            .insert(driveLinks)
            .values({
                ...made,
                id: randomUUID(),
                tokenHash: randomBytes(32),
                linkEnvelope: randomBytes(72),
                linkSalt: randomBytes(16),
            })
            .returning();
        expect(await makersListed(f)).toEqual([f.member.userId, f.member.userId]);
        const [mine] = await drive.listSharesByGranter(f.member.userId);
        expect(mine).toMatchObject({ id: share!.id, sharedById: f.member.userId });
        await drive.revokeShare(f.areaId, share!.id, f.member.userId);
        await drive.revokeLink(f.areaId, link!.id, f.member.userId);
        expect(await live(f)).toEqual({ shares: [], links: [] });
    });

    test('its maker or a manager ends one; another member cannot', async () => {
        const f = await familyOf('everyone');
        const linkId = randomUUID();
        const byManager = await f.link(
            f.manager,
            linkId,
            await f.record(f.manager, 2, { grantee: `link:${linkId}` }),
        );
        const byMember = await f.share(f.plain, await f.record(f.plain, 2));
        if (byManager.status !== 'ok' || byMember.status !== 'ok') throw new Error('not shared');
        expect(await drive.revokeLink(f.areaId, byManager.link.id, f.member.userId)).toBe(
            'forbidden',
        );
        expect(
            await drive.updateLink({
                userId: f.member.userId,
                workspaceId: f.areaId,
                linkId: byManager.link.id,
                keyEpoch: f.root.keyEpoch,
                expiresAt: new Date(Date.now() + 86_400_000),
            }),
        ).toEqual({ status: 'forbidden' });
        expect(
            await drive.revokeShare(f.areaId, byMember.share.id, f.creator.userId),
        ).toMatchObject({
            id: byMember.share.id,
        });
        expect(await drive.revokeLink(f.areaId, byManager.link.id, f.creator.userId)).toMatchObject(
            {
                id: byManager.link.id,
            },
        );
        expect(await live(f)).toEqual({ shares: [], links: [] });
        // Already ended is said to who may end it, never to another member.
        expect(await drive.revokeLink(f.areaId, byManager.link.id, f.creator.userId)).toBe('ended');
        expect(await drive.revokeLink(f.areaId, byManager.link.id, f.member.userId)).toBe(
            'forbidden',
        );
    });

    test('managers list every share made from the family’s folders; members get nothing', async () => {
        const f = await familyOf('everyone');
        const made = await f.share(f.plain, await f.record(f.plain, 2));
        if (made.status !== 'ok') throw new Error(made.status);
        expect(await listFamilyShares(f.groupId, f.member.userId)).toBeNull();
        const listed = await listFamilyShares(f.groupId, f.creator.userId);
        expect(listed?.shares).toEqual([
            expect.objectContaining({
                id: made.share.id,
                nodeId: f.root.id,
                sharedBy: expect.objectContaining({ id: f.member.userId }),
                grantee: expect.objectContaining({ id: f.outsider.userId }),
            }),
        ]);
        expect(listed?.links).toEqual([]);
    });
});

describe('a share outlives the person who made it', () => {
    test('leaving the family ends what they shared before records, never what carries one', async () => {
        const f = await familyOf('everyone');
        const recorded = await f.share(f.plain, await f.record(f.plain, 2));
        if (recorded.status !== 'ok') throw new Error(recorded.status);
        const legacyId = randomUUID();
        await db.insert(driveLinks).values({
            id: legacyId,
            workspaceId: f.areaId,
            nodeId: f.root.id,
            granterUserId: f.member.userId,
            tokenHash: randomBytes(32),
            keyEpoch: f.root.keyEpoch,
            linkEnvelope: randomBytes(72),
            linkSalt: randomBytes(16),
        });
        expect((await groups.leaveGroup(f.groupId, f.member.userId)).status).toBe('left');
        expect(await live(f)).toEqual({ shares: [recorded.share.id], links: [] });
    });
});

describe('a share outlives the account of whoever made or last sealed it', () => {
    /* A share and a link of the family's folder by the plain member, with a note of theirs on the link. */
    async function shared(options: Parameters<typeof familyOf>[1] = {}) {
        const f = await familyOf('everyone', options);
        const made = await f.share(f.plain, await f.record(f.plain, 2));
        if (made.status !== 'ok') throw new Error(made.status);
        const linkId = randomUUID();
        const linked = await f.link(
            f.plain,
            linkId,
            await f.record(f.plain, 2, { grantee: `link:${linkId}` }),
        );
        if (linked.status !== 'ok') throw new Error(linked.status);
        await db
            .update(driveLinks)
            .set({ noteEnvelope: randomBytes(442) })
            .where(eq(driveLinks.id, linkId));
        const share = async () =>
            (await db.select().from(driveShares).where(eq(driveShares.id, made.share.id)))[0];
        const link = async () =>
            (await db.select().from(driveLinks).where(eq(driveLinks.id, linkId)))[0];
        return { ...f, shareId: made.share.id, linkId, shareRow: share, linkRow: link };
    }
    /* The manager's device seals the share again, as its key change leaves the row. */
    const sealedBy = (f: { shareId: string }, userId: string) =>
        db.update(driveShares).set({ granterUserId: userId }).where(eq(driveShares.id, f.shareId));
    const kept = () => db.select().from(driveFormerSealers);

    test('both stay for who has them, the keys to open the share with it, and no note of theirs', async () => {
        const f = await shared();
        const [before] = await drive.listSharesForGrantee(f.outsider.userId);
        const { tokenHash } = (await f.linkRow())!;
        expect(await deletesAccount(f.member.userId)).toBe(true);
        expect(await live(f)).toEqual({ shares: [f.shareId], links: [f.linkId] });
        const [after] = await drive.listSharesForGrantee(f.outsider.userId);
        expect(after).toMatchObject({
            shareEnvelope: before!.shareEnvelope,
            granter: { ...before!.granter, name: 'Someone', email: '' },
        });
        expect((await drive.resolveLink(tokenHash!))?.link.id).toBe(f.linkId);
        // Only they could open it.
        expect((await f.linkRow())!.noteEnvelope).toBeNull();
    });

    test('what they shared from My files goes with it', async () => {
        const f = await shared();
        const own = await ownShares(f.member, f.outsider.userId);
        expect(await deletesAccount(f.member.userId)).toBe(true);
        expect(
            (await drive.listSharesForGrantee(f.outsider.userId)).map((share) => share.id),
        ).toEqual([f.shareId]);
        expect(await drive.resolveLink(own.tokenHash)).toBeNull();
        expect(await db.$count(driveShares, eq(driveShares.id, own.shareId))).toBe(0);
    });

    test('an ended one keeps nothing of them, and nobody’s keys are kept for it', async () => {
        const f = await shared();
        await drive.revokeShare(f.areaId, f.shareId, f.creator.userId);
        expect(await deletesAccount(f.member.userId)).toBe(true);
        expect(await kept()).toEqual([]);
        expect(await f.shareRow()).toMatchObject({ granterUserId: null, formerSealerId: null });
    });

    test('the keys are kept until the family ends the share, or its next key change seals it anew', async () => {
        for (const over of [
            (f: Awaited<ReturnType<typeof shared>>) =>
                drive.revokeShare(f.areaId, f.shareId, f.creator.userId),
            // By a server from before the column too, which leaves it as it is.
            (f: Awaited<ReturnType<typeof shared>>) => sealedBy(f, f.creator.userId),
        ]) {
            const f = await shared();
            expect(await deletesAccount(f.member.userId)).toBe(true);
            await auth.cleanupExpired();
            expect(await kept()).toHaveLength(1);
            await over(f);
            await auth.cleanupExpired();
            expect(await kept()).toEqual([]);
        }
    });

    test('sealed anew by a server from before the column, it names them no more after the cleanup', async () => {
        const f = await shared();
        expect(await deletesAccount(f.member.userId)).toBe(true);
        await sealedBy(f, f.creator.userId);
        expect((await f.shareRow())!.formerSealerId).toBe(f.member.userId);
        await auth.cleanupExpired();
        expect(await f.shareRow()).toMatchObject({
            granterUserId: f.creator.userId,
            formerSealerId: null,
            revokedAt: null,
        });
    });

    test('deleted by a server from before, their note on a link goes with the cleanup, and nobody else’s', async () => {
        const [gone, there] = [await shared(), await shared()];
        await deleteTestAccount(gone.member.userId);
        expect((await gone.linkRow())!.noteEnvelope).not.toBeNull();
        const { noteEnvelope } = (await there.linkRow())!;
        await auth.cleanupExpired();
        expect(await gone.linkRow()).toMatchObject({ noteEnvelope: null, revokedAt: null });
        expect((await there.linkRow())!.noteEnvelope).toEqual(noteEnvelope);
    });

    test('its links to the keys they had before are for who has the share, and nobody else', async () => {
        const f = await shared();
        await onVersion3(f.member.userId);
        await replacedVersion3(f.member.userId);
        const chain = (await auth.successionChain(f.member.userId, 1))!;
        expect(chain).toHaveLength(2);
        expect(await deletesAccount(f.member.userId)).toBe(true);
        const asked = (who: { userId: string }, from: number) =>
            auth.formerSealerLinks(f.member.userId, { granteeUserId: who.userId, from });
        expect(await asked(f.outsider, 1)).toEqual(chain.flatMap(encodeLink));
        expect(await asked(f.outsider, 2)).toEqual(chain.slice(1).flatMap(encodeLink));
        expect(await asked(f.creator, 1)).toBeNull();
        await drive.revokeShare(f.areaId, f.shareId, f.creator.userId);
        expect(await asked(f.outsider, 1)).toBeNull();
    });

    test('its maker sharing it again needs the kept keys no more', async () => {
        const f = await shared();
        const { userId: other } = await createTestAccount();
        await createTestIdentity(other);
        const made = await f.share(f.manager, await f.record(f.manager, 2, { grantee: other }), {
            grantee: other,
        });
        if (made.status !== 'ok') throw new Error(made.status);
        // The member's device sealed it last.
        await sealedBy({ shareId: made.share.id }, f.member.userId);
        expect(await deletesAccount(f.member.userId)).toBe(true);
        const again = await f.share(f.manager, await f.record(f.manager, 2, { grantee: other }), {
            grantee: other,
        });
        expect(again).toMatchObject({
            status: 'ok',
            replaced: true,
            share: { id: made.share.id, granterUserId: f.creator.userId, formerSealerId: null },
        });
    });

    test('a manager ends both; nobody takes them over', async () => {
        const f = await shared();
        await sealedBy(f, f.creator.userId);
        expect(await deletesAccount(f.member.userId)).toBe(true);
        // The manager sealed it last: that doesn't make it theirs.
        expect(await drive.listSharesByGranter(f.creator.userId)).toEqual([]);
        expect((await f.share(f.manager, await f.record(f.manager, 2))).status).toBe(
            'shared-by-other',
        );
        const listed = await listFamilyShares(f.groupId, f.creator.userId);
        expect(listed!.shares.map((share) => share.sharedBy)).toEqual([null]);
        expect(listed!.links.map((link) => link.sharedBy)).toEqual([null]);
        expect(await makersListed(f)).toEqual([null, null]);
        expect(
            await drive.updateLink({
                workspaceId: f.areaId,
                linkId: f.linkId,
                keyEpoch: f.root.keyEpoch,
                noteEnvelope: randomBytes(442),
                userId: f.creator.userId,
            }),
        ).toEqual({ status: 'forbidden' });
        expect(await drive.revokeShare(f.areaId, f.shareId, f.outsider.userId)).toBe('forbidden');
        expect(await drive.revokeLink(f.areaId, f.linkId, f.outsider.userId)).toBe('forbidden');
        await drive.revokeShare(f.areaId, f.shareId, f.creator.userId);
        await drive.revokeLink(f.areaId, f.linkId, f.creator.userId);
        expect(await live(f)).toEqual({ shares: [], links: [] });
    });

    for (const sealer of ['the maker', 'a manager'])
        test(`the family’s setting goes on deciding it by who made it, sealed last by ${sealer}`, async () => {
            const f = await shared();
            if (sealer === 'a manager') await sealedBy(f, f.creator.userId);
            expect(await deletesAccount(f.member.userId)).toBe(true);
            // Every member may share: the member list that says they left ends nothing.
            const everyone: RosterPolicy[] = [{ name: 'sharing', value: 'everyone' }];
            expect((await f.next(everyone, { left: true })).status).toBe('ok');
            expect(await live(f)).toEqual({ shares: [f.shareId], links: [f.linkId] });
            // Only managers may, which its maker wasn't.
            expect((await f.next([{ name: 'sharing', value: 'managers' }])).status).toBe('ok');
            expect(await live(f)).toEqual({ shares: [], links: [] });
        });

    test('narrowing the setting ends it also while its maker, gone from the family, deletes their account', async () => {
        const f = await shared();
        await groups.leaveGroup(f.groupId, f.member.userId);
        const left = await f.next([{ name: 'sharing', value: 'everyone' }], { left: true });
        expect(left.status).toBe('ok');
        const narrowed = await behindRow(
            { text: 'select from drive_shares where id = $1 for update', values: [f.shareId] },
            () => f.next([{ name: 'sharing', value: 'managers' }]),
            (held) => held.query('delete from users where id = $1', [f.member.userId]),
        );
        expect(narrowed.status).toBe('ok');
        expect(await live(f)).toEqual({ shares: [], links: [] });
    });
});

/* A folder in the person's own files, shared with `granteeUserId` and by a link. */
async function ownShares(who: { userId: string; workspaceId: string }, granteeUserId: string) {
    await holdOwnWorkspace(who);
    const range = await drive.allocateKeyEpochs(who.workspaceId, 1);
    const root = await signed.createRoot({
        workspaceId: who.workspaceId,
        userId: who.userId,
        id: randomUUID(),
        envelopes: {
            keyEpoch: range!.from,
            parentKeyEpoch: 1,
            keyEnvelope: randomBytes(72),
            metadataEnvelope: randomBytes(100),
        },
    });
    if (root.status !== 'created') throw new Error(root.status);
    const on = {
        workspaceId: who.workspaceId,
        nodeId: root.root.id,
        granterUserId: who.userId,
        keyEpoch: root.root.keyEpoch,
    };
    const [share] = await db
        .insert(driveShares)
        .values({
            ...on,
            granteeUserId,
            role: 'viewer',
            shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
        })
        .returning();
    const tokenHash = randomBytes(32);
    await db
        .insert(driveLinks)
        .values({ ...on, tokenHash, linkEnvelope: randomBytes(72), linkSalt: randomBytes(16) });
    return { shareId: share!.id, tokenHash };
}

describe('new keys after a family share ends', () => {
    test('ending one makes its item due, and only then may a plain member start its key change', async () => {
        const f = await familyOf('everyone');
        const made = await f.share(f.plain, await f.record(f.plain, 2));
        if (made.status !== 'ok') throw new Error(made.status);
        // Nothing is due, so a plain member starts no key change in the family's folder.
        expect(await listRekeysDue(f.areaId)).toEqual([]);
        expect(await drive.mayStartRotation(f.member.userId, f.areaId, f.root.id)).toBe(false);
        await drive.revokeShare(f.areaId, made.share.id, f.member.userId);
        expect(await listRekeysDue(f.areaId)).toEqual([{ nodeId: f.root.id }]);
        expect(await drive.mayStartRotation(f.member.userId, f.areaId, f.root.id)).toBe(true);
        // Only that item: the folder's other items stay a manager's to re-key.
        expect(await drive.mayStartRotation(f.member.userId, f.areaId, randomUUID())).toBe(false);
        expect(await drive.mayStartRotation(f.member.userId, f.areaId)).toBe(false);
    });

    test('a setting that ends shares makes every item they opened due, in the same transaction', async () => {
        const f = await familyOf('everyone');
        const linkId = randomUUID();
        const made = await f.link(
            f.plain,
            linkId,
            await f.record(f.plain, 2, { grantee: `link:${linkId}` }),
        );
        if (made.status !== 'ok') throw new Error(made.status);
        expect((await f.next([{ name: 'sharing', value: 'managers' }])).status).toBe('ok');
        expect(await listRekeysDue(f.areaId)).toEqual([{ nodeId: f.root.id }]);
    });

    test('a share made before records, stopped, is not due: the folder is due for its key change instead', async () => {
        const f = await familyOf('everyone');
        const [legacy] = await db
            .insert(driveShares)
            .values({
                workspaceId: f.areaId,
                nodeId: f.root.id,
                granterUserId: f.member.userId,
                granteeUserId: f.outsider.userId,
                role: 'viewer',
                keyEpoch: f.root.keyEpoch,
                shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
            })
            .returning();
        await drive.revokeShare(f.areaId, legacy!.id, f.member.userId);
        expect(await listRekeysDue(f.areaId)).toEqual([]);
    });
});

describe('a share racing a member list that turns sharing off', () => {
    /*
     * The other session holds the group's row as a roster write does (groups.ts lockGroup) and
     * stores the setting "Off" under it. A share or link started meanwhile must wait for that
     * roster and then be refused: one that read the old setting and committed after the roster's
     * own scan would outlive it, ended by nothing.
     */
    for (const kind of ['share', 'link'] as const)
        test(`a ${kind} waits for the roster and is refused`, async () => {
            const f = await familyOf('everyone');
            const off = await f.restated([{ name: 'sharing', value: 'off' }]);
            const linkId = randomUUID();
            const rec = await f.record(
                f.plain,
                2,
                kind === 'link' ? { grantee: `link:${linkId}` } : {},
            );
            const other = lockObserver();
            try {
                await other.query('begin');
                await other.query('select 1 from groups where id = $1 for update', [f.groupId]);
                await other.query(
                    'update group_rosters set statement = $1 where group_id = $2 and version = $3',
                    [off, f.groupId, f.head().rosterVersion],
                );
                const made =
                    kind === 'share' ? f.share(f.plain, rec) : f.link(f.plain, linkId, rec);
                await expect.poll(() => other.waitingOn('groups'), { timeout: 10_000 }).toBe(true);
                await other.query('commit');
                expect(await made).toEqual({ status: 'family-sharing' });
            } finally {
                await other.end();
            }
            expect(await live(f)).toEqual({ shares: [], links: [] });
        });
});

describe('a share someone else in the family made', () => {
    test('only its maker changes it; a manager or another member is refused, and it stays theirs', async () => {
        const f = await familyOf('everyone');
        const made = await f.share(f.plain, await f.record(f.plain, 2));
        if (made.status !== 'ok') throw new Error(made.status);
        // A manager sharing the same item with the same person again, as an editor.
        expect(
            await f.share(f.manager, await f.record(f.manager, 2, { role: 'editor' }), {
                role: 'editor',
            }),
        ).toEqual({ status: 'shared-by-other' });
        const [kept] = await db.select().from(driveShares).where(eq(driveShares.id, made.share.id));
        expect(kept).toMatchObject({ sharedBy: f.member.userId, role: 'viewer', revokedAt: null });
        // Its maker may: the same share, a new role, still theirs to end.
        const changed = await f.share(f.plain, await f.record(f.plain, 2, { role: 'editor' }), {
            role: 'editor',
        });
        if (changed.status !== 'ok') throw new Error(changed.status);
        expect(changed).toMatchObject({ replaced: true });
        expect(changed.share).toMatchObject({
            id: made.share.id,
            sharedBy: f.member.userId,
            role: 'editor',
        });
        expect(await live(f)).toEqual({ shares: [made.share.id], links: [] });
    });
});

describe('a share to someone in the family', () => {
    test('is refused: they open the folder as a member', async () => {
        const f = await familyOf('everyone');
        expect(
            await f.share(f.manager, await f.record(f.manager, 2, { grantee: f.member.userId }), {
                grantee: f.member.userId,
            }),
        ).toEqual({ status: 'member' });
        expect(await live(f)).toEqual({ shares: [], links: [] });
    });

    test('one made before they joined ends at a key change they walk, which goes through', async () => {
        const f = await familyOf('everyone');
        const inner = await f.folder();
        // As it stands for a share made to them while they were outside the family.
        const [old] = await db
            .insert(driveShares)
            .values({
                workspaceId: f.areaId,
                nodeId: inner.id,
                granterUserId: f.creator.userId,
                sharedBy: f.creator.userId,
                granteeUserId: f.member.userId,
                role: 'viewer',
                keyEpoch: inner.keyEpoch,
                shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
                record: randomBytes(200),
                recordSignature: randomBytes(3373),
                recordMlDsaKey: randomBytes(1952),
            })
            .returning();
        const started = await rotations.startRotation({
            workspaceId: f.areaId,
            nodeId: inner.id,
            startedBy: null,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const [now] = await db.select().from(driveNodes).where(eq(driveNodes.id, inner.id));
        // Their device seals it again with the rest, as the walk hands it every listed share.
        expect(
            await signed.rotateNodes({
                workspaceId: f.areaId,
                rootId: inner.id,
                targetEpoch: started.rotation.targetEpoch,
                userId: f.member.userId,
                nodes: [
                    {
                        id: inner.id,
                        changeSeq: now!.changeSeq!,
                        parentKeyEpoch: f.root.keyEpoch,
                        keyEnvelope: randomBytes(72),
                        rotated: {
                            metadataEnvelope: randomBytes(100),
                            versions: [],
                            shares: [
                                {
                                    id: old!.id,
                                    shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
                                },
                            ],
                            links: [],
                            unsealableLinks: [],
                        },
                    },
                ],
            }),
        ).toEqual([{ id: inner.id, status: 'ok' }]);
        const [after] = await db.select().from(driveShares).where(eq(driveShares.id, old!.id));
        expect(after?.revokedAt).not.toBeNull();
        expect(after?.granterUserId).toBe(f.creator.userId);
    });
});

describe('how much of a family’s top folders may be shared', () => {
    test('all of them together take as many as one item may: the call that gives them new keys seals every one again', async () => {
        const f = await familyOf('everyone');
        // The family's second folder.
        const [area] = await db.select().from(workspaces).where(eq(workspaces.id, f.areaId));
        const otherId = randomUUID();
        await db.insert(workspaces).values({ ...area!, id: otherId, idSeed: seed() });
        await db
            .insert(workspaceKeys)
            .values({ ...selfGrant(), workspaceId: otherId, userId: f.creator.userId });
        const range = await drive.allocateKeyEpochs(otherId, 1);
        const top = await signed.createRoot({
            workspaceId: otherId,
            userId: f.creator.userId,
            id: randomUUID(),
            envelopes: {
                keyEpoch: range!.from,
                parentKeyEpoch: 1,
                keyEnvelope: randomBytes(72),
                metadataEnvelope: randomBytes(100),
            },
        });
        if (top.status !== 'created') throw new Error(top.status);
        const people = await db
            .insert(users)
            .values(
                Array.from({ length: drive.MAX_SHARES_PER_NODE }, (_, index) => ({
                    name: `Person ${index}`,
                    email: `top-${index}@example.com`,
                    normalizedEmail: `top-${index}@example.com`,
                    emailVerifiedAt: new Date(),
                })),
            )
            .returning({ id: users.id });
        // Filled on the family's other folder: this one has nothing shared yet.
        const rows = await db
            .insert(driveShares)
            .values(
                people.map((who) => ({
                    workspaceId: otherId,
                    nodeId: top.root.id,
                    granterUserId: f.creator.userId,
                    granteeUserId: who.id,
                    role: 'viewer' as const,
                    keyEpoch: top.root.keyEpoch,
                    shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
                })),
            )
            .returning({ id: driveShares.id });
        expect(await f.share(f.plain, await f.record(f.plain, 2))).toEqual({
            status: 'too-many-shares',
        });
        // A folder further down is re-keyed in requests of its own, and has its own limit.
        const inner = await f.folder();
        expect(
            (
                await f.share(f.plain, await f.record(f.plain, 2, { nodeId: inner.id }), {
                    node: inner,
                })
            ).status,
        ).toBe('ok');
        await db
            .update(driveShares)
            .set({ revokedAt: new Date() })
            .where(eq(driveShares.id, rows[0]!.id));
        expect((await f.share(f.plain, await f.record(f.plain, 2))).status).toBe('ok');
    });
});

describe('a key change walked by someone other than the share’s granter', () => {
    /* A share of a new folder (a member's, or the manager's own), then the manager's walk of it, handing `prev` beside it. */
    async function walked(prev: Buffer | undefined, by: 'member' | 'walker' = 'member') {
        const f = await familyOf('everyone');
        const inner = await f.folder();
        const maker = by === 'member' ? f.plain : f.manager;
        const made = await f.share(maker, await f.record(maker, 2, { nodeId: inner.id }), {
            node: inner,
        });
        if (made.status !== 'ok') throw new Error(made.status);
        const started = await rotations.startRotation({
            workspaceId: f.areaId,
            nodeId: inner.id,
            startedBy: null,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const [now] = await db.select().from(driveNodes).where(eq(driveNodes.id, inner.id));
        expect(
            await signed.rotateNodes({
                workspaceId: f.areaId,
                rootId: inner.id,
                targetEpoch: started.rotation.targetEpoch,
                userId: f.creator.userId,
                nodes: [
                    {
                        id: inner.id,
                        changeSeq: now!.changeSeq!,
                        parentKeyEpoch: f.root.keyEpoch,
                        keyEnvelope: randomBytes(72),
                        rotated: {
                            metadataEnvelope: randomBytes(100),
                            versions: [],
                            shares: [
                                {
                                    id: made.share.id,
                                    shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
                                    ...(prev ? { prevShareEnvelope: prev } : {}),
                                },
                            ],
                            links: [],
                            unsealableLinks: [],
                        },
                    },
                ],
            }),
        ).toEqual([{ id: inner.id, status: 'ok' }]);
        const [row] = await db.select().from(driveShares).where(eq(driveShares.id, made.share.id));
        return { f, inner, made: made.share, row: row!, targetEpoch: started.rotation.targetEpoch };
    }

    test('keeps the walker’s re-seal of the old key at the old epoch for the grantee, until the key change finishes', async () => {
        const prev = randomBytes(drive.SHARE_ENVELOPE_BYTES);
        const { f, inner, row, targetEpoch } = await walked(prev);
        // The walker is the granter now; what is still under the old key stays open to the
        // grantee through the walker's own envelope, never the maker's, which no longer opens.
        expect(row.granterUserId).toBe(f.creator.userId);
        expect(row.prevShareEnvelope).toEqual(prev);
        expect(row.prevKeyEpoch).toBe(inner.keyEpoch);
        expect(row.keyEpoch).toBe(targetEpoch);
        expect(
            await rotations.finishRotation({
                workspaceId: f.areaId,
                rootId: inner.id,
                targetEpoch,
            }),
        ).toBe(true);
        const [cleared] = await db.select().from(driveShares).where(eq(driveShares.id, row.id));
        expect(cleared?.prevShareEnvelope).toBeNull();
        expect(cleared?.prevKeyEpoch).toBeNull();
    });

    test('a walker who is the granter keeps the envelope they shared by, whatever they hand beside it', async () => {
        const { inner, made, row } = await walked(
            randomBytes(drive.SHARE_ENVELOPE_BYTES),
            'walker',
        );
        expect(row.prevShareEnvelope).toEqual(made.shareEnvelope);
        expect(row.prevKeyEpoch).toBe(inner.keyEpoch);
    });

    test('without one, keeps none: the maker’s envelope would not open under the walker', async () => {
        const { row } = await walked(undefined);
        expect(row.prevShareEnvelope).toBeNull();
        expect(row.prevKeyEpoch).toBeNull();
    });
});

/* Links that let people edit (docs/editable-links-design.md 6): any member's device that knows them carries them. */
describe('an edit link in a family’s key change', () => {
    async function withLinks() {
        const f = await familyOf('everyone');
        const inner = await f.folder();
        const make = async (role: 'viewer' | 'editor') => {
            const id = randomUUID();
            const made = await f.link(
                f.plain,
                id,
                await f.record(f.plain, 2, { grantee: `link:${id}`, nodeId: inner.id }),
                { node: inner },
            );
            if (made.status !== 'ok') throw new Error(made.status);
            // Nothing makes an edit link yet.
            await db.update(driveLinks).set({ role }).where(eq(driveLinks.id, id));
            return id;
        };
        const view = await make('viewer');
        const edit = await make('editor');
        const row = async (id: string) => {
            const [link] = await db.select().from(driveLinks).where(eq(driveLinks.id, id));
            return link!;
        };
        /* A whole key change by `who`: what they were handed, and what the server made of what they sent. */
        const change = async (
            who: Person,
            sent: Partial<NonNullable<rotations.RotatedNodeInput['rotated']>>,
        ) => {
            const started = await rotations.startRotation({
                workspaceId: f.areaId,
                nodeId: inner.id,
                startedBy: null,
            });
            if (started.status !== 'ok') throw new Error(started.status);
            const run = {
                workspaceId: f.areaId,
                rootId: inner.id,
                targetEpoch: started.rotation.targetEpoch,
                userId: who.userId,
            };
            const [work] = (await rotations.listRotationWork({ ...run, linkRoles: sent.linkRoles }))
                .nodes;
            expect(
                await signed.rotateNodes({
                    ...run,
                    nodes: [
                        {
                            id: inner.id,
                            changeSeq: work!.changeSeq!,
                            parentKeyEpoch: f.root.keyEpoch,
                            keyEnvelope: randomBytes(72),
                            rotated: {
                                metadataEnvelope: randomBytes(100),
                                versions: [],
                                shares: [],
                                links: [
                                    {
                                        id: view,
                                        linkEnvelope: randomBytes(72),
                                        secretEnvelope: randomBytes(136),
                                    },
                                ],
                                unsealableLinks: [],
                                ...sent,
                            },
                        },
                    ],
                }),
            ).toEqual([{ id: inner.id, status: 'ok' }]);
            expect(await rotations.finishRotation(run)).toBe(true);
            return {
                target: run.targetEpoch,
                handed: {
                    links: work!.links.map((link) => link.id),
                    editLinks: work!.editLinks?.map((link) => link.id),
                },
            };
        };
        return { f, inner, view, edit, row, change };
    }
    const BOTH = { linkRoles: ['viewer', 'editor'] };
    const sealed = (id: string) => ({ id, linkEnvelope: randomBytes(72) });

    test('is work for any member’s device that names the kind, however long it was left out', async () => {
        const { f, inner, view, edit, row, change } = await withLinks();
        const before = await row(edit);
        const asViewLink = [view, edit].map((id) => ({
            ...sealed(id),
            secretEnvelope: randomBytes(136),
        }));
        // Left out, or sent as a view link, it waits under the key it had.
        for (const said of [{}, { links: asViewLink }]) {
            const { target, handed } = await change(f.manager, { ...BOTH, ...said });
            expect(handed).toEqual({ links: [view], editLinks: [edit] });
            expect(await row(edit)).toEqual(before);
            expect(await row(view)).toMatchObject({ keyEpoch: target, revokedAt: null });
        }
        const seal = sealed(edit);
        const { target } = await change(f.manager, { ...BOTH, editLinks: [seal] });
        expect(target).toBeGreaterThan(inner.keyEpoch);
        expect(await row(edit)).toEqual({
            ...before,
            keyEpoch: target,
            linkEnvelope: seal.linkEnvelope,
            // Whatever was there under the folder's key is gone with the old one.
            secretEnvelope: null,
        });
        // Another member's names it as one that ended (carryShares).
        await change(f.plain, { ...BOTH, unsealableLinks: [edit] });
        expect((await row(edit)).revokedAt).not.toBeNull();
    });

    test('a device that doesn’t name the kind leaves it as it is, its maker’s too', async () => {
        const { f, view, edit, row, change } = await withLinks();
        const before = await row(edit);
        for (const who of [f.manager, f.plain]) {
            const { handed } = await change(who, {
                editLinks: [sealed(edit)],
                unsealableLinks: [edit],
            });
            expect(handed).toEqual({ links: [view], editLinks: undefined });
            expect(await row(edit)).toEqual(before);
        }
    });

    test('outlives its maker’s place in the family: a change without it leaves it, a manager’s takes it up', async () => {
        const { f, view, edit, row, change } = await withLinks();
        expect((await groups.leaveGroup(f.groupId, f.member.userId)).status).toBe('left');
        const before = await row(edit);
        const without = await change(f.manager, {});
        expect(await row(edit)).toEqual(before);
        // The family's view link outlives who made it (docs/family-sharing-design.md, decision 3).
        expect(await row(view)).toMatchObject({ keyEpoch: without.target, revokedAt: null });
        const { target, handed } = await change(f.manager, {
            ...BOTH,
            editLinks: [sealed(edit)],
        });
        expect(handed.editLinks).toEqual([edit]);
        expect(await row(edit)).toMatchObject({ keyEpoch: target, revokedAt: null });
    });
});

describe('a key change of a due item that the server refuses', () => {
    test('leaves the item due; one it takes clears it', async () => {
        const f = await familyOf('everyone');
        const inner = await f.folder();
        const made = await f.share(f.plain, await f.record(f.plain, 2, { nodeId: inner.id }), {
            node: inner,
        });
        if (made.status !== 'ok') throw new Error(made.status);
        await drive.revokeShare(f.areaId, made.share.id, f.member.userId);
        expect(await listRekeysDue(f.areaId)).toEqual([{ nodeId: inner.id }]);
        const started = await rotations.startRotation({
            workspaceId: f.areaId,
            nodeId: inner.id,
            startedBy: null,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const batch = async (versions: { id: string; contentKeyEnvelope: Buffer }[]) => {
            const [now] = await db.select().from(driveNodes).where(eq(driveNodes.id, inner.id));
            return signed.rotateNodes({
                workspaceId: f.areaId,
                rootId: inner.id,
                targetEpoch: started.rotation.targetEpoch,
                userId: f.member.userId,
                nodes: [
                    {
                        id: inner.id,
                        changeSeq: now!.changeSeq!,
                        parentKeyEpoch: f.root.keyEpoch,
                        keyEnvelope: randomBytes(72),
                        rotated: {
                            metadataEnvelope: randomBytes(100),
                            versions,
                            shares: [],
                            links: [],
                            unsealableLinks: [],
                        },
                    },
                ],
            });
        };
        // A version the folder does not have: refused as stale, and its transaction commits.
        expect(await batch([{ id: randomUUID(), contentKeyEnvelope: randomBytes(72) }])).toEqual([
            { id: inner.id, status: 'stale' },
        ]);
        expect(await listRekeysDue(f.areaId)).toEqual([{ nodeId: inner.id }]);
        expect(await batch([])).toEqual([{ id: inner.id, status: 'ok' }]);
        expect(await listRekeysDue(f.areaId)).toEqual([]);
    });
});

describe('what a maker who left sees of their family shares', () => {
    test('nothing: the shares and links stay the family’s, out of their Shared by me', async () => {
        const f = await familyOf('everyone');
        const made = await f.share(f.plain, await f.record(f.plain, 2));
        const linkId = randomUUID();
        const linked = await f.link(
            f.plain,
            linkId,
            await f.record(f.plain, 2, { grantee: `link:${linkId}` }),
        );
        if (made.status !== 'ok' || linked.status !== 'ok') throw new Error('not shared');
        expect((await drive.listSharesByGranter(f.member.userId)).map((row) => row.id)).toEqual([
            made.share.id,
        ]);
        expect((await drive.listLinksByGranter(f.member.userId)).map((row) => row.id)).toEqual([
            linkId,
        ]);
        expect((await groups.leaveGroup(f.groupId, f.member.userId)).status).toBe('left');
        // Still live for the family (decision 3), but no longer theirs to see.
        expect(await live(f)).toEqual({ shares: [made.share.id], links: [linkId] });
        expect(await drive.listSharesByGranter(f.member.userId)).toEqual([]);
        expect(await drive.listLinksByGranter(f.member.userId)).toEqual([]);
    });
});

describe('a link’s maker whom a manager paused', () => {
    test('changes neither its expiry nor its password, and may still end it', async () => {
        const f = await familyOf('everyone');
        const linkId = randomUUID();
        const made = await f.link(
            f.plain,
            linkId,
            await f.record(f.plain, 2, { grantee: `link:${linkId}` }),
        );
        if (made.status !== 'ok') throw new Error(made.status);
        await db.insert(groupHolds).values({
            groupId: f.groupId,
            userId: f.member.userId,
            expiresAt: new Date(Date.now() + 86_400_000),
        });
        const update = (over: Partial<Parameters<typeof drive.updateLink>[0]>) =>
            drive.updateLink({
                userId: f.member.userId,
                workspaceId: f.areaId,
                linkId,
                keyEpoch: f.root.keyEpoch,
                ...over,
            });
        await expect(update({ expiresAt: new Date(Date.now() + 3_600_000) })).rejects.toThrow(
            drive.AccessEndedError,
        );
        await expect(
            update({
                seal: {
                    linkEnvelope: randomBytes(72),
                    linkSalt: randomBytes(16),
                    hasPassword: true,
                },
            }),
        ).rejects.toThrow(drive.AccessEndedError);
        const [kept] = await db.select().from(driveLinks).where(eq(driveLinks.id, linkId));
        expect(kept).toMatchObject({ expiresAt: null, hasPassword: false, revokedAt: null });
        expect(await drive.revokeLink(f.areaId, linkId, f.member.userId)).toMatchObject({
            id: linkId,
        });
    });
});

/* Links that let people add files (add-links.ts): a family's setting and its members decide them too. */
describe('a link that lets people add files to a family folder', () => {
    const make = (f: Family, who: { userId: string }, over: Partial<CreateAddLink> = {}) =>
        createAddLink(
            addLinkInput(
                { workspaceId: f.areaId, nodeId: f.root.id, makerUserId: who.userId },
                over,
            ),
        );
    async function made(f: Family, who: { userId: string }, over?: Partial<CreateAddLink>) {
        const result = await make(f, who, over);
        if (result.status !== 'ok') throw new Error(result.status);
        return result.link;
    }
    /* A file sent through one, whole. */
    const send = async (f: Family, link: Awaited<ReturnType<typeof made>>, size?: bigint) => {
        const [row] = await db.select().from(driveAddLinks).where(eq(driveAddLinks.id, link.id));
        const input = sentFileInput(
            { id: link.id, workspaceId: f.areaId, tokenHash: row!.tokenHash! },
            { size },
        );
        expect(await beginSentFile(input)).toEqual({ status: 'ok' });
        const started = await startReceiving(input.visit, input.id);
        if (started.status !== 'ok') throw new Error(started.status);
        const { ciphertextSize } = started.row;
        expect((await finishReceiving(started.row, ciphertextSize)).status).toBe('received');
        return input;
    };
    const liveIds = async (f: Family) =>
        (await listAddLinks(f.areaId, f.root.id, f.creator.userId)).map(({ id }) => id).sort();
    const change = (f: Family, who: { userId: string }, linkId: string) =>
        updateAddLink({
            userId: who.userId,
            workspaceId: f.areaId,
            linkId,
            generation: 1,
            spaceLimit: null,
        });

    test('is made by whom the setting lets share, on the family’s top folder too', async () => {
        const off = await familyOf('off');
        for (const who of [off.creator, off.member])
            expect(await make(off, who)).toEqual({ status: 'family-sharing' });
        const managers = await familyOf('managers');
        expect(await make(managers, managers.member)).toEqual({ status: 'family-sharing' });
        expect((await make(managers, managers.creator)).status).toBe('ok');
        const everyone = await familyOf('everyone');
        expect((await make(everyone, everyone.member)).status).toBe('ok');
        // Someone outside the family, whatever its setting.
        expect(await make(everyone, everyone.outsider)).toEqual({ status: 'family-sharing' });
    });

    test('is seen by every member, and what opens its address by its maker alone', async () => {
        const f = await familyOf('everyone');
        const link = await made(f, f.member);
        const seenBy = async (who: { userId: string }) =>
            (await listAddLinks(f.areaId, f.root.id, who.userId))[0]!;
        expect(await seenBy(f.member)).toMatchObject({
            id: link.id,
            maker: { generation: 1, makerRecord: link.makerRecord, title: link.title },
        });
        // A manager sees that it is there and whose, and is given nothing sealed.
        const managers = await seenBy(f.creator);
        expect(managers).toMatchObject({ makerUserId: f.member.userId, maker: null });
        expect(Object.values(managers).some((value) => Buffer.isBuffer(value))).toBe(false);
        // Among everything each of them shares, it is the maker's alone.
        const mine = async (who: { userId: string }) =>
            (await listAddLinksByMaker(who.userId)).map(({ id }) => id);
        expect(await mine(f.member)).toEqual([link.id]);
        expect(await mine(f.creator)).toEqual([]);
    });

    test('is changed by its maker alone, and stopped by its maker or a manager', async () => {
        const f = await familyOf('everyone');
        const members = await made(f, f.member);
        const managers = await made(f, f.creator);
        expect(await change(f, f.creator, members.id)).toEqual({ status: 'forbidden' });
        expect((await change(f, f.member, members.id)).status).toBe('ok');
        expect(await stopAddLink(f.areaId, managers.id, f.member.userId)).toBe('forbidden');
        expect(await stopAddLink(f.areaId, managers.id, f.outsider.userId)).toBe('forbidden');
        expect(await liveIds(f)).toEqual([members.id, managers.id].sort());
        expect(await stopAddLink(f.areaId, members.id, f.creator.userId)).toBe('ok');
        expect(await stopAddLink(f.areaId, managers.id, f.creator.userId)).toBe('ok');
        for (const { id } of [members, managers]) expect(await heldByAddLink(id)).toEqual([]);
    });

    test('a member a manager paused makes and changes none, and may still stop theirs', async () => {
        const f = await familyOf('everyone');
        const link = await made(f, f.member);
        await db.insert(groupHolds).values({
            groupId: f.groupId,
            userId: f.member.userId,
            expiresAt: new Date(Date.now() + 86_400_000),
        });
        await expect(make(f, f.member)).rejects.toThrow(drive.AccessEndedError);
        await expect(change(f, f.member, link.id)).rejects.toThrow(drive.AccessEndedError);
        expect(await stopAddLink(f.areaId, link.id, f.member.userId)).toBe('ok');
    });

    test('ends as its maker leaves, everyone else’s staying, and the folder needs no new keys for it', async () => {
        const f = await familyOf('everyone');
        const [theirs, kept] = [await made(f, f.member), await made(f, f.creator)];
        expect((await groups.leaveGroup(f.groupId, f.member.userId)).status).toBe('left');
        expect(await liveIds(f)).toEqual([kept.id]);
        expect(await heldByAddLink(theirs.id)).toEqual([]);
        expect(await listRekeysDue(f.areaId)).toEqual([]);
    });

    test('what was sent goes with a maker who leaves, and waits for one the setting stops', async () => {
        const f = await familyOf('everyone');
        const waits = async () => (await db.select().from(driveSentFiles)).map(({ id }) => id);
        const used = async () => (await drive.getStorage(f.areaId))!.used;
        const link = await made(f, f.member);
        const sent = await send(f, link);
        const kept = await send(f, await made(f, f.creator));
        const before = await used();

        expect((await f.next([{ name: 'sharing', value: 'managers' }])).status).toBe('ok');
        // Still a member, who may put files in the folder: only the link is over, and at once.
        expect(await beginSentFile({ ...sent, id: randomUUID() })).toEqual({ status: 'gone' });
        expect((await waits()).sort()).toEqual([sent.id, kept.id].sort());
        expect((await heldByAddLink(link.id)).sort()).toEqual([
            'makerRecord',
            'noticesDue',
            'waiting',
        ]);

        expect((await groups.leaveGroup(f.groupId, f.member.userId)).status).toBe('left');
        expect(await waits()).toEqual([kept.id]);
        expect(await heldByAddLink(link.id)).toEqual([]);
        expect(before - (await used())).toBe(sent.object.ciphertextSize);
    });

    /* What `who`'s device sends to take in what a link brought. */
    const takenIn = async (
        f: Family,
        who: { userId: string },
        sent: Awaited<ReturnType<typeof send>>,
    ) =>
        signed.takeIn({
            workspaceId: f.areaId,
            userId: who.userId,
            linkId: sent.visit.linkId,
            sentId: sent.id,
            objectId: sent.object.id,
            audience: drive.audienceDigest([`family:${f.groupId}`]),
            node: {
                id: randomUUID(),
                parentId: f.root.id,
                envelopes: {
                    keyEpoch: (await drive.allocateKeyEpochs(f.areaId, 1))!.from,
                    parentKeyEpoch: f.root.keyEpoch,
                    keyEnvelope: randomBytes(72),
                    metadataEnvelope: randomBytes(100),
                },
            },
            version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
        });

    test('what was sent is taken in by its maker alone, also once the setting stopped it, and not while they are paused', async () => {
        const f = await familyOf('everyone');
        const sent = await send(f, await made(f, f.member));
        await f.next([{ name: 'sharing', value: 'managers' }]);
        const takenBy = (who: { userId: string }) => takenIn(f, who, sent);
        const deletedBy = (who: { userId: string }) =>
            deleteWaitingFile(who.userId, {
                workspaceId: f.areaId,
                linkId: sent.visit.linkId,
                id: sent.id,
            });
        // The family's manager, who may do anything else in this folder.
        expect((await listWaitingFiles(f.creator.userId)).rows).toEqual([]);
        expect(await takenBy(f.creator)).toEqual({ status: 'gone' });
        expect(await deletedBy(f.creator)).toBe(false);

        await db.insert(groupHolds).values({
            groupId: f.groupId,
            userId: f.member.userId,
            heldBy: f.creator.userId,
            expiresAt: new Date(Date.now() + 60_000),
        });
        await expect(takenBy(f.member)).rejects.toThrow(drive.AccessEndedError);
        await expect(deletedBy(f.member)).rejects.toThrow(drive.AccessEndedError);
        await db.delete(groupHolds).where(eq(groupHolds.groupId, f.groupId));

        expect((await listWaitingFiles(f.member.userId)).rows.map(({ id }) => id)).toEqual([
            sent.id,
        ]);
        expect(await takenBy(f.member)).toMatchObject({
            status: 'ok',
            node: { metadataSigner: { id: f.member.userId } },
        });
        expect((await listWaitingFiles(f.member.userId)).rows).toEqual([]);
        // Theirs now, so it stays when they go.
        expect((await groups.leaveGroup(f.groupId, f.member.userId)).status).toBe('left');
        expect((await drive.getStorage(f.areaId))!.used).toBe(sent.object.ciphertextSize);
    });

    test('its maker hears of files, and of the storage it takes whoever manages the family as well', async () => {
        const f = await familyOf('everyone');
        await send(f, await made(f, f.member, { spaceLimit: null }), 600n << 20n);
        const told: string[] = [];
        await recordLinkNotices(async (some) => told.push(...some.map(({ kind }) => kind)));
        expect(told.sort()).toEqual(['link-files', 'link-half', 'link-half']);
        const events = await db
            .select({ userId: notificationEvents.userId, kind: notificationEvents.kind })
            .from(notificationEvents);
        expect(events).toHaveLength(3);
        expect(events).toEqual(
            expect.arrayContaining([
                { userId: f.member.userId, kind: 'link-files' },
                { userId: f.member.userId, kind: 'link-half' },
                { userId: f.creator.userId, kind: 'link-half' },
            ]),
        );
    });

    test('is told of beside another change that holds the same people, and neither stops the other', async () => {
        // Its maker is told first, and comes after the manager in the order people are held in.
        let f = await familyOf('everyone');
        while (f.member.userId < f.creator.userId) f = await familyOf('everyone');
        const link = await made(f, f.member, { spaceLimit: null });
        await send(f, link);
        await send(f, link, 600n << 20n);
        const told: string[] = [];
        const person = 'select 1 from users where id = $1 for no key update';
        await behindRow(
            { text: person, values: [f.creator.userId] },
            () => recordLinkNotices(async (some) => told.push(...some.map(({ kind }) => kind))),
            (other) => other.query(person, [f.member.userId]),
        );
        expect(told).toEqual(['link-files', 'link-half', 'link-half']);
    });

    test('a manager who stops being one at that moment hears nothing of it any more', async () => {
        const f = await familyOf('everyone');
        await send(f, await made(f, f.member, { spaceLimit: null }), 600n << 20n);
        const family = {
            text: 'select 1 from groups where id = $1 for update',
            values: [f.groupId],
        };
        await behindRow(
            family,
            () => recordLinkNotices(async () => {}),
            (other) =>
                other.query(
                    `update group_memberships set roles = '{}' where group_id = $1 and user_id = $2`,
                    [f.groupId, f.creator.userId],
                ),
        );
        const events = await db
            .select({ userId: notificationEvents.userId })
            .from(notificationEvents);
        expect(events).toEqual([{ userId: f.member.userId }, { userId: f.member.userId }]);
    });

    test('is undone by its maker or a manager, also once its maker left, and not by a paused one', async () => {
        const f = await familyOf('everyone');
        const [members, managers] = [await made(f, f.member), await made(f, f.creator)];
        for (const [who, link] of [
            [f.member, members],
            [f.creator, managers],
        ] as const)
            expect((await takenIn(f, who, await send(f, link))).status).toBe('ok');
        const offered = async (who: { userId: string }) =>
            (await listUndo(f.areaId, f.root.id, who.userId)).map(({ linkId }) => linkId).sort();
        expect(await offered(f.member)).toEqual([members.id]);
        expect(await offered(f.creator)).toEqual([members.id, managers.id].sort());
        expect(await undoLink(f.areaId, managers.id, f.member.userId, null)).toEqual({
            status: 'forbidden',
        });
        await db.insert(groupHolds).values({
            groupId: f.groupId,
            userId: f.member.userId,
            heldBy: f.creator.userId,
            expiresAt: new Date(Date.now() + 60_000),
        });
        await expect(undoLink(f.areaId, members.id, f.member.userId, null)).rejects.toThrow(
            drive.AccessEndedError,
        );
        await db.delete(groupHolds).where(eq(groupHolds.groupId, f.groupId));
        expect(await liveIds(f)).toEqual([members.id, managers.id].sort());

        expect((await groups.leaveGroup(f.groupId, f.member.userId)).status).toBe('left');
        await expect(undoLink(f.areaId, members.id, f.member.userId, null)).rejects.toThrow(
            drive.AccessEndedError,
        );
        expect(await offered(f.creator)).toEqual([members.id, managers.id].sort());
        expect(await undoLink(f.areaId, members.id, f.creator.userId, null)).toMatchObject({
            status: 'ok',
            trashed: 1,
        });
        expect(await offered(f.creator)).toEqual([managers.id]);
    });

    test('ends as the setting no longer allows its maker, in the roster’s transaction', async () => {
        const f = await familyOf('everyone');
        const [members, managers] = [await made(f, f.member), await made(f, f.creator)];
        // A roster that is refused ends none.
        await f.next([{ name: 'sharing', value: 'off' }], {
            expectedRevision: f.head().revision - 1,
        });
        expect(await liveIds(f)).toEqual([members.id, managers.id].sort());
        expect((await f.next([{ name: 'sharing', value: 'managers' }])).status).toBe('ok');
        expect(await liveIds(f)).toEqual([managers.id]);
        expect(await heldByAddLink(members.id)).toEqual([]);
        expect((await f.next([{ name: 'sharing', value: 'off' }])).status).toBe('ok');
        expect(await liveIds(f)).toEqual([]);
        expect(await heldByAddLink(managers.id)).toEqual([]);
        expect(await listRekeysDue(f.areaId)).toEqual([]);
    });

    test('made while a roster turns sharing off, it waits for the roster and is refused', async () => {
        const f = await familyOf('everyone');
        const off = await f.restated([{ name: 'sharing', value: 'off' }]);
        const other = lockObserver();
        try {
            await other.query('begin');
            await other.query('select 1 from groups where id = $1 for update', [f.groupId]);
            await other.query(
                'update group_rosters set statement = $1 where group_id = $2 and version = $3',
                [off, f.groupId, f.head().rosterVersion],
            );
            const making = make(f, f.member);
            await expect.poll(() => other.waitingOn('groups'), { timeout: 10_000 }).toBe(true);
            await other.query('commit');
            expect(await making).toEqual({ status: 'family-sharing' });
        } finally {
            await other.end();
        }
    });
});
