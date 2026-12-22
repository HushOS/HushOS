import { randomBytes } from 'node:crypto';
import {
    createCryptoSession,
    type CryptoRequests,
    type CryptoResults,
    type FamilySharesMark,
} from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import { createIdentity, publicIdentity } from '@hushos/crypto/identity';
import { generateKey, openNodeKey, sealMetadata, wrapNodeKey } from '../../crypto/src/drive/drive';
import { openAreaSelfGrant } from '../../crypto/src/drive/workspace';
import { digest } from '../../crypto/src/primitives/signatures';
import { driveRepository } from '@hushos/db';
import { groupRosters } from '@hushos/db/schema';
import { db } from '../../db/src/client';
import { holdKey, rowOf } from '../../db/test/kept-device';
import { metadataStatement } from '../../db/src/signatures';
import {
    createTestAccount,
    createTestFamily,
    createTestIdentity,
    signerFor,
} from '../../db/test/helpers';
import * as signed from '../../db/test/signed';
import type { DriveApi, NodeView, RotationView } from '../src/api';
import { DriveApiError } from '../src/api';
import { createDriveClient, type FamilySharing, type Rpc } from '../src/client';
import * as server from '../src/server';
import { minted } from './fixtures';

/*
 * A family folder with real keys, as small as a key change in it needs: its manager's crypto worker
 * (which made the family), any number of devices of theirs, and a member who may edit and sends what
 * she likes. The rows are written directly; every key, envelope, worker and Drive function is real.
 */

export type Call = <K extends keyof CryptoRequests>(
    operation: K,
    input: CryptoRequests[K],
) => Promise<CryptoResults[K]>;
type Placed = { id: string; keyEpoch: number };
const CHECKED = '2026-12-01T00:00:00.000Z';
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const raw = (text: string) => Buffer.from(text, 'base64url');
export const garbage = (length = 72) => randomBytes(length);
/* A name's envelope that opens for nobody, as long as every app pads one. */
const garbageName = () => garbage(24 + 256 + 16);

export async function family() {
    const manager = await createTestAccount();
    const root = crypto.getRandomValues(new Uint8Array(32));
    const identity = await createIdentity(root, manager.userId);
    await createTestIdentity(manager.userId, { signingPublicKey: raw(identity.signingPublicKey) });
    const member = await createTestAccount();
    await createTestIdentity(member.userId);

    async function unlocked(): Promise<Call> {
        const deviceKey = await createDeviceKey();
        const bundle = await rememberAccountKey(root, deviceKey, {
            userId: manager.userId,
            keyVersion: 1,
            credentialVersion: 1,
            deviceKeyId: crypto.randomUUID(),
        });
        const session = createCryptoSession();
        let id = 0;
        const call = ((operation: string, input: unknown) =>
            session.handle({ id: ++id, operation, input } as Parameters<
                typeof session.handle
            >[0])) as unknown as Call;
        await call('restore', { deviceKey, bundle });
        await call('identityOpen', { userId: manager.userId, identity, history: [] });
        return call;
    }
    const mine = await unlocked();
    const { userId } = manager;
    const { settingsKey } = await mine('settingsKeyCreate', { userId });
    const settings = async (groups: object) =>
        (
            await mine('settingsSeal', {
                userId,
                settingsVersion: Object.keys(groups).length + 1,
                settings: { version: 2, contacts: {}, groups } as never,
            })
        ).envelope;
    let account = await settings({});
    await mine('settingsOpen', { userId, envelope: account });
    const { body, outboxId, stagedEnvelope } = await mine('groupCreate', {
        userId,
        name: 'Lindqvist',
        identities: { identity, history: [] },
    });
    await mine('groupDrop', { outboxId });
    const { id: groupId, area } = body;
    const ws = area.workspaceId;
    const { mlDsaPublicKey } = publicIdentity(identity);
    /* The member lists the server has, the newest last. */
    const rosters = [body.roster];
    /* The family's sync on a device: its member list accepted, and the folder's key opened. */
    async function synced(call: Call, creating: { stagedEnvelope: string } | null) {
        const accepted = await call('groupAccept', {
            userId,
            groupId,
            served: {
                rosters,
                successions: [],
                firstKeys: body.groupKey,
                signerKeys: { [await digest(raw(mlDsaPublicKey))]: mlDsaPublicKey },
            },
            record,
            checkedAt: CHECKED,
            ...(creating ? { creating } : {}),
        });
        if (accepted.status !== 'accepted') throw new Error(accepted.status);
        await call('groupOpenArea', {
            groupId,
            workspaceId: ws,
            idSeed: area.idSeed,
            servedVersion: 1,
            grant: null,
            selfGrant: area.selfGrant,
        });
        return accepted;
    }
    let record: string | null = null;
    const first = await synced(mine, { stagedEnvelope });
    record = first.record!;
    account = await settings({ [groupId]: first.pin! });
    /* A device of the manager's that never saw any of it. */
    async function device() {
        const call = await unlocked();
        await call('settingsKeyOpen', { userId, settingsKey });
        await call('settingsOpen', { userId, envelope: account });
        await synced(call, null);
        return call;
    }

    await createTestFamily({
        organizerId: userId,
        members: [{ userId: member.userId }],
        made: { groupId, idSeed: body.idSeed, area: { id: ws, idSeed: area.idSeed } },
    });
    for (const person of [manager, member]) await holdKey(ws, person.userId);
    await driveRepository.allocateKeyEpochs(ws, area.root.keyEpoch);
    const made = await driveRepository.createRoot({
        workspaceId: ws,
        userId,
        id: area.root.id,
        envelopes: {
            keyEpoch: area.root.keyEpoch,
            parentKeyEpoch: area.root.parentKeyEpoch,
            keyEnvelope: raw(area.root.keyEnvelope),
            metadataEnvelope: raw(area.root.metadataEnvelope),
            metadataSignature: raw(area.root.metadataSignature),
        },
    });
    if (made.status !== 'created') throw new Error(made.status);
    const top = server.nodeView(made.root);
    await mine('driveOpenNodes', { workspaceId: ws, nodes: [{ ...top, parentId: ws }] });

    /* The family's managers let everyone share from the folder with people outside the family. */
    async function letsShare() {
        await mine('groupOpenSeal', {
            groupId,
            seal: {
                groupKeyVersion: 1,
                holderKeyVersion: 1,
                sealerUserId: userId,
                rosterVersion: 1,
                rosterDigest: await digest(raw(body.roster.statement)),
                envelope: body.keySeal.envelope,
            },
            sealerMlDsaPublicKey: mlDsaPublicKey,
        });
        const staged = await mine('groupStage', {
            groupId,
            expectedRevision: 1,
            op: { kind: 'policies', policies: { sharing: 'everyone' } },
            kems: {},
        });
        if (staged.outboxId === null) throw new Error('Nothing was changed.');
        await mine('groupDrop', { outboxId: staged.outboxId });
        rosters.push(staged.body.roster);
        const digests = await Promise.all(rosters.map((at) => digest(raw(at.statement))));
        await db.insert(groupRosters).values(
            rosters.map((roster, at) => ({
                groupId,
                version: at + 1,
                digest: raw(digests[at]!),
                previousDigest: at ? raw(digests[at - 1]!) : null,
                groupKeyVersion: 1,
                signerUserId: userId,
                signerMlDsaPublicKey: raw(mlDsaPublicKey),
                statement: raw(roster.statement),
                ed25519Signature: raw(roster.signature.ed25519),
                mlDsaSignature: raw(roster.signature.mlDsa),
                signerSignature: raw(roster.signerSignature),
            })),
        );
        await synced(mine, null);
    }
    /* A folder of the manager's that opens. */
    async function folder(parent: Placed, name: string) {
        const { id, seed } = minted('node', ws);
        const at = { id, parentId: parent.id, parentKeyEpoch: parent.keyEpoch, keyEpoch: 1 };
        const { nodes } = await mine('driveCreateNodes', {
            workspaceId: ws,
            nodes: [
                {
                    ...at,
                    kind: 'folder',
                    metadata: { name, mime: null, size: null, modified: null },
                },
            ],
        });
        const { keyEnvelope, metadataEnvelope, metadataSignature } = nodes[0]!;
        const created = await server.createFolders(userId, ws, [
            { ...at, idSeed: seed, keyEnvelope, metadataEnvelope, metadataSignature },
        ]);
        return created.nodes[0] as NodeView;
    }

    /*
     * The manager's browser: the real client over the server's functions. `shares`: with the folder's
     * list of what is shared outside the family, as the web gives it.
     */
    async function browser(call: Call = mine, { shares = false }: { shares?: boolean } = {}) {
        const requests: { what: string; ids: string[] }[] = [];
        /* Asked as each batch goes out: throw to stop the walk there. */
        const hooks = {
            beforeBatch: (_ids: string[]): void | Promise<void> => {},
            /* Asked before the work is, and before items are set aside. */
            beforeWork: async () => {},
            beforeLook: async () => {},
            beforeFreeze: async (_ids: string[]) => {},
            /* What the worker answered, as the client is to see it. */
            answered: (_operation: keyof CryptoRequests, answer: unknown): unknown => answer,
            /* False for one who may walk a key change and be shown nothing kept, as a member is. */
            holder: true,
        };
        const asked = <T>(what: string, ids: string[], answer: Promise<unknown>) => {
            requests.push({ what, ids });
            return answer.catch((error: unknown) => {
                if (error instanceof server.DriveError)
                    throw new DriveApiError(error.message, error.code, error.status);
                throw error;
            }) as Promise<T>;
        };
        const by = userId;
        const api = {
            children: (_ws: string, id: string, after?: string) =>
                asked('children', [id], server.listChildren(by, ws, id, after)),
            startRotation: (_ws: string, id: string, options?: { frozen?: boolean }) =>
                asked('start', [id], server.startRotation(by, ws, id, options?.frozen === true)),
            rotationWork: async (_ws: string, id: string, after?: string | null) => {
                await hooks.beforeWork();
                return asked('work', [id], server.rotationWork(by, ws, id, after));
            },
            confirmKept: (_ws: string, items: Parameters<typeof server.confirmKept>[2]) =>
                asked('confirm', [], server.confirmKept(by, ws, items)),
            move: (_ws: string, id: string, input: Parameters<typeof server.moveNode>[3]) =>
                asked('move', [id], server.moveNode(by, ws, id, input)),
            rename: (_ws: string, id: string, input: Parameters<typeof server.renameNode>[3]) =>
                asked('rename', [id], server.renameNode(by, ws, id, input)),
            trashListing: () => asked('trash', [], server.listTrash(by, ws)),
            kept: (_ws: string, ask: { after?: string; item?: string }) =>
                asked('kept', [], server.kept(by, ws, ask)),
            lookAt: async (_ws: string, ask: { items: string[]; had: server.HadPathWire[] }) => {
                await hooks.beforeLook();
                if (!hooks.holder) throw new DriveApiError('Not yours.', 'forbidden', 403);
                return asked('look', ask.items, server.lookAt(by, ws, ask));
            },
            freezeNodes: async (
                _ws: string,
                id: string,
                nodes: { id: string; changeSeq: number }[],
            ) => {
                const ids = nodes.map((node) => node.id);
                await hooks.beforeFreeze(ids);
                return asked('freeze', ids, server.freezeNodes(by, ws, id, nodes));
            },
            rotationItems: (_ws: string, id: string, items: string[]) =>
                asked('items', items, server.rotationItems(by, ws, id, items)),
            allocateEpochs: (_ws: string, count: number) =>
                asked('epochs', [], server.allocateEpochs(by, ws, count)),
            createLink: (_ws: string, id: string, input: Parameters<typeof server.createLink>[3]) =>
                asked('link', [id], server.createLink(by, ws, id, input)),
            nodeLinks: (_ws: string, id: string) =>
                asked('links', [id], server.listNodeLinks(by, ws, id)),
            document: (_ws: string, kind: string) =>
                asked('document', [], server.workspaceDocument(by, ws, kind)),
            putDocument: (
                _ws: string,
                kind: string,
                input: Parameters<typeof server.putWorkspaceDocument>[3],
            ) => asked('put', [], server.putWorkspaceDocument(by, ws, kind, input)),
            rotateNodes: async (_ws: string, id: string, nodes: server.RotatedNodeWire[]) => {
                const ids = nodes.map((node) => node.id);
                await hooks.beforeBatch(ids);
                return asked('rotate', ids, server.rotateNodes(by, ws, id, nodes));
            },
        } as unknown as DriveApi;
        /* What the worker answered for each item it could not re-key, in order. */
        const failed: { id: string; error: string; unopened?: string }[] = [];
        const rpc = (async (operation: string, input: never) => {
            const answer = await hooks.answered(
                operation as keyof CryptoRequests,
                await call(operation as keyof CryptoRequests, input),
            );
            if (operation === 'driveRotateNodes')
                for (const node of (answer as CryptoResults['driveRotateNodes']).nodes)
                    if (node.error !== undefined) failed.push(node);
            return answer;
        }) as Rpc;
        let mark: FamilySharesMark | null = null;
        const familyShares: FamilySharing = {
            rosters: async () => rosters.map(({ statement }) => statement),
            readMark: () => mark,
            writeMark: (_ws, next) => void (mark = next),
        };
        const client = createDriveClient(rpc, api, {
            ...(shares ? { familyShares } : {}),
            signers: async () => ({}),
            rotationTrust: async () => ({ groupId, staged: null, writers: [] }),
            view: async () => ({
                workspaceId: ws,
                changeSeq: 0,
                grant: null,
                root: (await server.listChildren(userId, ws, top.id)).folder as NodeView,
                rotation: await running(),
            }),
        });
        await client.open(by);
        return { client, requests, failed, hooks, api };
    }
    /* The key change that runs in the folder, if any. */
    async function running(): Promise<RotationView | null> {
        const rotation = await driveRepository.activeRotation(db, ws);
        return rotation && { nodeId: rotation.nodeId, targetEpoch: rotation.targetEpoch };
    }

    /*
     * The member, who has the folder's key and every key it leads to, and can send whatever the server
     * takes: a key, or noise in its place.
     */
    const areaKey = await openAreaSelfGrant(root.slice(), userId, groupId, area.selfGrant);
    async function keyOf(nodeId: string): Promise<Uint8Array> {
        const row = await rowOf(nodeId);
        const parentKey = row.parentId ? await keyOf(row.parentId) : areaKey;
        return openNodeKey(row.keyEnvelope!, parentKey, {
            workspaceId: ws,
            nodeId,
            parentId: row.parentId ?? ws,
            parentKeyEpoch: row.parentKeyEpoch,
            keyEpoch: row.keyEpoch,
        });
    }
    const wrapped = async (
        key: Uint8Array,
        nodeId: string,
        keyEpoch: number,
        parent: Placed,
        parentKey: Uint8Array,
    ) =>
        Buffer.from(
            await wrapNodeKey(key, parentKey, {
                workspaceId: ws,
                nodeId,
                parentId: parent.id,
                parentKeyEpoch: parent.keyEpoch,
                keyEpoch,
            }),
        );
    const theirs = {
        /*
         * One item in a batch of hers for the running change: `key` and its folder's key as she has
         * them, or noise for either. Its name goes under the key, or is noise with it.
         */
        async rotates(
            nodeId: string,
            {
                key,
                under,
                shares = [],
                links = [],
            }: {
                key?: Uint8Array;
                under?: Uint8Array;
                shares?: { id: string; shareEnvelope: Buffer; prevShareEnvelope?: Buffer }[];
                links?: { id: string; linkEnvelope: Buffer; secretEnvelope: Buffer }[];
            } = {},
        ) {
            const rotation = (await driveRepository.activeRotation(db, ws))!;
            const row = await rowOf(nodeId);
            const parent = await rowOf(row.parentId!);
            const { targetEpoch } = rotation;
            const [result] = await signed.rotateNodes({
                workspaceId: ws,
                rootId: rotation.nodeId,
                targetEpoch,
                userId: member.userId,
                nodes: [
                    {
                        id: nodeId,
                        changeSeq: row.changeSeq!,
                        parentKeyEpoch: parent.keyEpoch,
                        keyEnvelope:
                            key && under
                                ? await wrapped(key, nodeId, targetEpoch, parent, under)
                                : garbage(),
                        rotated: {
                            metadataEnvelope: key
                                ? await sealName(nodeId, 'Hers', row.metadataVersion, key)
                                : garbageName(),
                            versions: [],
                            shares,
                            links,
                            unsealableLinks: [],
                        },
                    },
                ],
            });
            if (result!.status !== 'ok') throw new Error(result!.status);
        },
        /* A folder she makes in another, wrapped under a key of hers, or noise. */
        async makes(parentId: string, under?: Uint8Array, keyEpoch = 1) {
            const parent = await rowOf(parentId);
            const { id, seed } = minted('node', ws);
            const key = generateKey();
            const metadataEnvelope = await sealName(id, 'Made by her', 1, key);
            const { nodes } = await server.createFolders(member.userId, ws, [
                {
                    id,
                    idSeed: seed,
                    parentId,
                    keyEpoch,
                    parentKeyEpoch: parent.keyEpoch,
                    keyEnvelope: b64(
                        under ? await wrapped(key, id, keyEpoch, parent, under) : garbage(),
                    ),
                    metadataEnvelope: b64(metadataEnvelope),
                    metadataSignature: b64(
                        signerFor(member.userId).sign(
                            metadataStatement({
                                workspaceId: ws,
                                nodeId: id,
                                kind: 'folder',
                                metadataVersion: 1,
                                metadataEnvelope,
                            }),
                        ),
                    ),
                },
            ]);
            return nodes[0] as NodeView;
        },
        /* An item moved into a folder, its key (or `key` for it) wrapped again under a key of hers, or noise. */
        async moves(nodeId: string, parentId: string, under?: Uint8Array, key?: Uint8Array) {
            const parent = await rowOf(parentId);
            const { keyEpoch } = await rowOf(nodeId);
            await server.moveNode(member.userId, ws, nodeId, {
                parentId,
                parentKeyEpoch: parent.keyEpoch,
                keyEpoch,
                keyEnvelope: b64(
                    under
                        ? await wrapped(
                              key ?? (await keyOf(nodeId)),
                              nodeId,
                              keyEpoch,
                              parent,
                              under,
                          )
                        : garbage(),
                ),
            });
        },
    };
    async function sealName(
        nodeId: string,
        name: string,
        metadataVersion: number,
        key: Uint8Array,
    ) {
        const at = { workspaceId: ws, nodeId, metadataVersion };
        return Buffer.from(
            await sealMetadata({ name, mime: null, size: null, modified: null }, key, at),
        );
    }

    /* What a device that never saw any of it reads there: the name, or null for one that doesn't open. */
    async function reads(...nodes: Placed[]) {
        const { client } = await browser(await device());
        const names: (string | null)[] = [];
        for (const { id } of nodes) {
            const { parentId } = await rowOf(id);
            const { children } = await client.listFolder(parentId!);
            const row = children.find((child) => child.id === id)!;
            names.push(row.openError ? null : row.name);
        }
        return names;
    }
    return {
        ws,
        groupId,
        manager,
        member,
        top,
        folder,
        browser,
        device,
        letsShare,
        running,
        theirs,
        reads,
        keyOf,
    };
}
export type Family = Awaited<ReturnType<typeof family>>;
