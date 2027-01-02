import { randomBytes, randomUUID } from 'node:crypto';
import { granteeKeysDigest, shareRecordStatement } from '@hushos/crypto/family-shares';
import { rosterDigest, rosterStatement } from '@hushos/crypto/groups';
import { signIdentity } from '@hushos/crypto/identity-signatures';
import type { RosterPolicy } from '@hushos/crypto/policies';
import { upgrade } from '../../crypto/src/groups/family-v3-testkit';
import { person, type Person } from '../../crypto/src/groups/group-testkit';
import { db } from '../src/client';
import * as drive from '../src/drive';
import type { AddLinkAnswers } from '../src/family-shares';
import * as groups from '../src/groups';
import { scopedId } from '../src/ids';
import { workspaceKeys, type GroupRole } from '../src/schema';
import type { WaitingTold } from '../src/waiting';
import { createTestAccount, createTestIdentity } from './helpers';
import * as signed from './signed';

/*
 * A family whose rosters are real format 3 statements (the repository parses them), unsigned: signatures
 * are the crypto core's to check, before anything reaches the repository. What a member signs over a
 * share or a link is real.
 */

const ORGANIZER: GroupRole[] = ['billing', 'guardian', 'members'];
export const seed = () => randomBytes(16).toString('base64url');
const signatures = () => ({
    ed25519Signature: randomBytes(64),
    mlDsaSignature: randomBytes(3309),
    signerSignature: randomBytes(3373),
});
export const selfGrant = () => ({
    keyVersion: 1,
    workspaceKeyVersion: 1,
    wrappingSalt: randomBytes(32),
    wrappingNonce: randomBytes(24),
    encryptedKey: randomBytes(48),
});

export const keysOf = (n: number, userId: string) => person(n, 1, { userId });

export type Family = Awaited<ReturnType<typeof familyOf>>;

/*
 * A family made by a manager (person 1), with a plain member (person 2)
 * admitted at roster 2 under `sharing`, a folder with a root in it, and an
 * outsider to share with. `next` writes the next roster with these policies. `people`: these three, who
 * have a test identity already.
 */
type Account = Awaited<ReturnType<typeof createTestAccount>>;
export async function familyOf(
    sharing: string,
    { plainUpgraded = false, people }: { plainUpgraded?: boolean; people?: Account[] } = {},
) {
    const [creator, member, outsider] = (people ?? [
        await createTestAccount(),
        await createTestAccount(),
        await createTestAccount(),
    ]) as [Account, Account, Account];
    if (!people)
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
     * `left` to mark the plain member as gone, which the first one after they went has to, or 'removed'
     * to remove them, with what the manager said of their links for adding files. `alsoLeft`: others who
     * went since, which it has to say too. `retire`: it deletes this folder, `waiting` what the manager was
     * told waits there.
     */
    const next = async (
        policies: RosterPolicy[],
        options: {
            expectedRevision?: number;
            left?: true | 'removed';
            addLinks?: AddLinkAnswers;
            alsoLeft?: string[];
            retire?: { workspaceId: string; waiting?: WaitingTold[] };
        } = {},
    ) => {
        const version = head.rosterVersion + 1;
        if (options.left) plainEntry = plain.entry([], version, 'left');
        const statement = await statementAt(version, entries(), policies);
        const appending = groups.appendChain({
            groupId,
            uploaderUserId: creator.userId,
            expectedRevision: options.expectedRevision ?? head.revision,
            route:
                options.left === 'removed'
                    ? { kind: 'remove', userId: member.userId, addLinks: options.addLinks }
                    : options.retire
                      ? { kind: 'retire', ...options.retire }
                      : { kind: 'roster' },
            roster: parsed(
                statement,
                version,
                [...(options.left ? [member.userId] : []), ...(options.alsoLeft ?? [])].map(
                    (userId) => ({ userId, status: 'left' as const, roles: [] }),
                ),
            ),
            cache: {},
        });
        // Refused, by an answer or by an error: that list isn't theirs.
        const result = await appending.catch((error) => {
            statements.pop();
            throw error;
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
        over: {
            grantee?: string;
            role?: 'viewer' | 'editor';
            nodeId?: string;
            /* Of a link's own keys (linkKeysDigest), for one that lets people edit. */
            keysDigest?: string;
        } = {},
    ) => {
        const grantee = over.grantee ?? outsider.userId;
        const statement = shareRecordStatement({
            groupId,
            workspaceId: areaId,
            nodeId: over.nodeId ?? root.root.id,
            grantee,
            granteeKeyDigest: grantee.startsWith('link:')
                ? (over.keysDigest ?? '')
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
            version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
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
export type Node = { id: string; keyEpoch: number };
