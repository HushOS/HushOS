import { describe, expect, test, vi } from 'vitest';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import { createIdentity } from '@hushos/crypto/identity';
import { createWorkspaceGrant } from '../../crypto/src/drive/workspace';
import { kemKeypair } from '../../crypto/src/primitives/pq';
import type { DriveApi, NodeView, RotateNodeWire, RotationWorkNode, UploadNodeInput } from './api';
import { DriveApiError } from './api';
import {
    createDriveClient,
    RotationRefusedError,
    type DriveClientOptions,
    type DriveNode,
    type Rpc,
} from './client';
import { KEY_CHANGE_PENDING } from '@hushos/crypto/protocol';
import {
    createWriteGate,
    DRIVE_CLOSED,
    KEY_CHANGE_GIVE_UP_MS,
    STILL_CATCHING_UP,
    isUnsent,
} from './write-gate';
import { createMemoryMirror } from './mirror';
import { createTransferManager } from './transfers';
import { createReach } from './reach';

/*
 * Two devices of one account walk the same rotation, and the server judges
 * every node of a batch on its own (packages/db rotateNodeIn). The other
 * device re-keys folder P in the moment between this device's batch reaching
 * the server and P's turn in it: this device's P comes back stale and its
 * fresh key is dropped. Had P's child C gone in the same batch, wrapped under
 * that fresh key, the server would have taken it (P is at the target epoch,
 * and both devices aim at the same one) and C would be lost to everyone. So
 * no batch holds a node beside its parent, and C is wrapped under the key the
 * server holds for P. Real crypto sessions on both devices, and a fresh third
 * one that reads the tree afterwards; the server is in memory.
 */

const USER = '11111111-1111-4111-8111-111111111111';
const WS = '22222222-2222-4222-8222-222222222222';
const uuid = (c: string) =>
    `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
// ROOT ─ S (rotated) ─ P ─ C ─ D, and S ─ Q beside P; ROOT ─ M beside S, made since the
// rotation began (its key epoch above the target), which a move takes into P.
const [ROOT, S, P, Q, C, D, M, N] = ['a', 'b', 'c', 'd', 'e', 'f', '9', '8'].map(uuid) as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
];
const NAMES: Record<string, string> = {
    [ROOT]: 'Files',
    [S]: 'S',
    [P]: 'P',
    [Q]: 'Q',
    [C]: 'C',
    [D]: 'D',
    [M]: 'M',
    [N]: 'N',
};
const TREE: [id: string, parent: string | null, epoch: number][] = [
    [ROOT, null, 1],
    [S, ROOT, 2],
    [P, S, 3],
    [Q, S, 4],
    [C, P, 5],
    [D, C, 6],
    [M, ROOT, 50],
    [N, ROOT, 51],
];
const TARGET = 10;

type Call = <K extends keyof CryptoRequests>(
    operation: K,
    input: CryptoRequests[K],
) => Promise<CryptoResults[K]>;

async function device(root: Uint8Array<ArrayBuffer>, deviceKeyId: string): Promise<Call> {
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId: USER,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId,
    });
    const session = createCryptoSession();
    let id = 0;
    const call = ((operation: string, input: unknown) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0])) as unknown as Call;
    await call('restore', { deviceKey, bundle });
    return call;
}

/* What the worker opens a row from: its current envelope, and the previous one mid-rotation. */
const envelopesOf = (row: NodeView) => ({
    id: row.id,
    parentId: row.parentId ?? WS,
    parentKeyEpoch: row.parentKeyEpoch,
    keyEpoch: row.keyEpoch,
    keyEnvelope: row.keyEnvelope,
    metadataVersion: row.metadataVersion,
    metadataEnvelope: row.metadataEnvelope,
    prevKeyEnvelope: row.prevKeyEnvelope,
    prevKeyEpoch: row.prevKeyEpoch,
    prevParentKeyEpoch: row.prevParentKeyEpoch,
    version: null,
});

async function setup(
    options: { rotationPartBytes?: number; signers?: DriveClientOptions['signers'] } = {},
) {
    const root = crypto.getRandomValues(new Uint8Array(32));
    const grant = await createWorkspaceGrant(root, USER, WS, 1);
    const identity = await createIdentity(root, USER);
    const open = async (deviceKeyId: string) => {
        const call = await device(root, deviceKeyId);
        await call('identityOpen', { userId: USER, identity });
        await call('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        return call;
    };
    const mine = await open('this-device');
    const other = await open('other-device');

    // The tree as the server holds it, made by this device before the rotation.
    const { nodes: made } = await mine('driveCreateNodes', {
        workspaceId: WS,
        nodes: TREE.map(([id, parent, epoch]) => ({
            id,
            kind: 'folder' as const,
            parentId: parent ?? WS,
            parentKeyEpoch: parent ? TREE.find(([p]) => p === parent)![2] : 1,
            keyEpoch: epoch,
            metadata: { name: NAMES[id]!, mime: null, size: null, modified: null },
        })),
    });
    let seq = 1;
    const rows = new Map<string, NodeView>();
    for (const [index, [id, parent, epoch]] of TREE.entries()) {
        const sealed = made[index]!;
        rows.set(id, {
            id,
            workspaceId: WS,
            parentId: parent,
            kind: 'folder',
            keyEpoch: epoch,
            parentKeyEpoch: parent ? TREE.find(([p]) => p === parent)![2] : 1,
            keyEnvelope: sealed.keyEnvelope,
            prevKeyEnvelope: null,
            prevKeyEpoch: null,
            prevParentKeyEpoch: null,
            metadataVersion: 1,
            metadataEnvelope: sealed.metadataEnvelope,
            currentVersion: null,
            trashedAt: null,
            changeSeq: seq++,
            createdAt: '2026-11-02T00:00:00.000Z',
            updatedAt: '2026-11-02T00:00:00.000Z',
            envelopeSuite: 1,
            metadataSigner: { id: USER },
            metadataSignature: sealed.metadataSignature,
        });
    }
    const row = (id: string) => rows.get(id)!;
    const ancestors = (id: string) => {
        const out: NodeView[] = [];
        for (let at = row(id).parentId; at; at = row(at).parentId) out.unshift(row(at));
        return out;
    };
    const subtree = (id: string): NodeView[] => {
        // Breadth first, by depth then id, as listRotationWork orders it.
        const out: NodeView[] = [];
        let level = [row(id)];
        while (level.length) {
            out.push(...level);
            level = level
                .flatMap((n) => [...rows.values()].filter((r) => r.parentId === n.id))
                .sort((a, b) => a.id.localeCompare(b.id));
        }
        return out;
    };
    /* A re-key the server applies, keeping the envelope before it until the rotation finishes. */
    const apply = (
        id: string,
        sent: { keyEnvelope: string; parentKeyEpoch: number },
        rotated: { metadataEnvelope: string; metadataSignature?: string | null } | null,
    ) => {
        const before = row(id);
        rows.set(id, {
            ...before,
            ...(rotated
                ? {
                      keyEpoch: TARGET,
                      metadataEnvelope: rotated.metadataEnvelope,
                      metadataSignature: rotated.metadataSignature ?? null,
                      prevKeyEnvelope: before.prevKeyEnvelope ?? before.keyEnvelope,
                      prevKeyEpoch: before.prevKeyEpoch ?? before.keyEpoch,
                      prevParentKeyEpoch: before.prevParentKeyEpoch ?? before.parentKeyEpoch,
                  }
                : {}),
            keyEnvelope: sent.keyEnvelope,
            parentKeyEpoch: sent.parentKeyEpoch,
            changeSeq: seq++,
        });
    };

    /* The other device's walk re-keys `id` first, with a key of its own, under its parent's key at the target. */
    const rekeyedElsewhere = async (id: string) => {
        const node = row(id);
        await other('driveOpenNodes', {
            workspaceId: WS,
            nodes: [...ancestors(id), node].map(envelopesOf),
        });
        const { nodes } = await other('driveRotateNodes', {
            workspaceId: WS,
            targetEpoch: TARGET,
            granterUserId: USER,
            signers: {},
            nodes: [
                {
                    id,
                    kind: 'folder',
                    parentId: node.parentId!,
                    parentKeyEpoch: TARGET,
                    keyEpoch: node.keyEpoch,
                    wrappedParentKeyEpoch: node.parentKeyEpoch,
                    keyEnvelope: node.keyEnvelope,
                    metadataVersion: node.metadataVersion,
                    metadataEnvelope: node.metadataEnvelope,
                    metadataSigner: USER,
                    metadataSignature: node.metadataSignature ?? null,
                    versions: [],
                    shares: [],
                    links: [],
                },
            ],
        });
        const result = nodes[0]!;
        if (result.error !== undefined) throw new Error(result.error);
        apply(
            id,
            { keyEnvelope: result.keyEnvelope, parentKeyEpoch: TARGET },
            {
                metadataEnvelope: result.metadataEnvelope,
                metadataSignature: result.metadataSignature,
            },
        );
        await other('driveRotateCommit', { workspaceId: WS, nodeIds: [id] });
    };

    /*
     * This tab's worker as the Drive client and the transfer engine share it: the real session,
     * but for the store's PUTs, which land at once. Every operation is noted as it is asked.
     */
    const asked: string[] = [];
    /* Whom each batch was judged by. */
    const judgedBy: unknown[] = [];
    let askedNext: ((operation: string) => void) | null = null;
    /* What this tab's walk committed and dropped after each batch, as it told the worker. */
    const settled = { committed: [] as string[][], dropped: [] as string[][] };
    const tab = (async (operation: string, input: unknown) => {
        asked.push(operation);
        if (operation === 'driveRotateNodes')
            judgedBy.push((input as { signers: unknown }).signers);
        if (operation === 'driveRotateCommit' || operation === 'driveRotateDrop')
            settled[operation === 'driveRotateCommit' ? 'committed' : 'dropped'].push(
                (input as { nodeIds: string[] }).nodeIds,
            );
        askedNext?.(operation);
        if (operation === 'driveUploadSend')
            return { ok: true, etag: `etag-${(input as { index: number }).index}`, bytes: 0 };
        return (mine as (operation: string, input: unknown) => Promise<unknown>)(operation, input);
    }) as Rpc;
    /* Resolves true once the tab asks the worker for `operation`, false if it has not after `ms`. */
    const asks = (operation: string, ms: number) =>
        new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => {
                askedNext = null;
                resolve(false);
            }, ms);
            askedNext = (asked) => {
                if (asked !== operation) return;
                clearTimeout(timer);
                askedNext = null;
                resolve(true);
            };
        });

    /* The parent a write names must be at the epoch the write was wrapped under, as the server checks. */
    const judgeParent = (parentId: string, parentKeyEpoch: number) => {
        if (row(parentId).keyEpoch !== parentKeyEpoch)
            throw new DriveApiError('This folder changed.', 'stale', 409);
    };
    let epochs = 100;
    const uploads = new Map<
        string,
        { node: UploadNodeInput; version: NodeView['currentVersion'] }
    >();
    const batches: string[][] = [];
    /* Runs as each node of a batch comes up, before the server judges it: another device's transaction landing first. */
    let beforeNode: (id: string) => Promise<void> = async () => {};
    const api = {
        workspace: async () => ({
            workspaceId: WS,
            changeSeq: 0,
            grant,
            root: row(ROOT),
            rotation: null,
        }),
        children: async (_ws: string, folderId: string) => ({
            folder: row(folderId),
            ancestors: ancestors(folderId),
            children: [...rows.values()].filter((r) => r.parentId === folderId),
            nextCursor: null,
        }),
        startRotation: async (_ws: string, nodeId: string) => ({
            rotation: { nodeId, targetEpoch: TARGET },
        }),
        rotationWork: async (_ws: string, rootId: string) => {
            const due = subtree(rootId).filter(
                (n) => n.keyEpoch < TARGET || (n.id !== rootId && n.parentKeyEpoch < TARGET),
            );
            // Finished: the previous envelopes go, as finishRotation clears them.
            if (!due.length)
                for (const [id, r] of rows)
                    rows.set(id, {
                        ...r,
                        prevKeyEnvelope: null,
                        prevKeyEpoch: null,
                        prevParentKeyEpoch: null,
                    });
            return {
                rotation: { nodeId: rootId, targetEpoch: TARGET },
                nodes: due.map((n): RotationWorkNode => ({
                    ...n,
                    depth: ancestors(n.id).length - ancestors(rootId).length,
                    versions: [],
                    shares: [],
                    links: [],
                })),
                nextCursor: null,
                done: !due.length,
            };
        },
        // Each node on its own, as rotateNodeIn judges it.
        rotateNodes: async (_ws: string, rootId: string, batch: RotateNodeWire[]) => {
            batches.push(batch.map((n) => n.id));
            const results = [];
            for (const item of batch) {
                await beforeNode(item.id);
                const node = row(item.id);
                const parent = node.parentId ? row(node.parentId) : null;
                let status: 'ok' | 'stale' | 'parent-not-ready' | 'already' = 'ok';
                if (node.changeSeq !== item.changeSeq) status = 'stale';
                else if (item.id !== rootId && parent!.keyEpoch < TARGET)
                    status = 'parent-not-ready';
                else if (parent && parent.keyEpoch !== item.parentKeyEpoch) status = 'stale';
                else if (node.keyEpoch >= TARGET !== (item.rotated === null)) status = 'stale';
                else if (node.keyEpoch >= TARGET && node.parentKeyEpoch >= TARGET)
                    status = 'already';
                if (status === 'ok') apply(item.id, item, item.rotated as never);
                results.push({ id: item.id, status });
            }
            return { results };
        },
        allocateEpochs: async (_ws: string, count: number) => {
            const from = epochs;
            epochs += count;
            return { from, to: from + count - 1 };
        },
        move: async (
            _ws: string,
            nodeId: string,
            input: {
                parentId: string;
                parentKeyEpoch: number;
                keyEnvelope: string;
                keyEpoch?: number;
            },
        ) => {
            judgeParent(input.parentId, input.parentKeyEpoch);
            // As moveNode: an envelope of a key the node no longer has is refused.
            if (input.keyEpoch !== undefined && input.keyEpoch !== row(nodeId).keyEpoch)
                throw new DriveApiError('This item changed.', 'stale', 409);
            rows.set(nodeId, {
                ...row(nodeId),
                parentId: input.parentId,
                parentKeyEpoch: input.parentKeyEpoch,
                keyEnvelope: input.keyEnvelope,
                changeSeq: seq++,
            });
            return { node: row(nodeId) };
        },
        // A new file's node is taken at begin, judged against its folder as it is then.
        beginUpload: async (_ws: string, input: Parameters<DriveApi['beginUpload']>[1]) => {
            const node = input.node;
            if (node.existing) throw new Error('only new files here');
            judgeParent(node.parentId, node.parentKeyEpoch);
            const id = `upload-${uploads.size + 1}`;
            uploads.set(id, {
                node,
                version: {
                    id: input.versionId,
                    objectId: input.objectId,
                    contentKeyEnvelope: input.contentKeyEnvelope,
                    contentSuite: input.contentSuite,
                } as NodeView['currentVersion'],
            });
            const expiresAt = '2099-01-01T00:00:00.000Z';
            return {
                upload: {
                    id,
                    nodeId: node.id,
                    versionId: input.versionId,
                    objectId: input.objectId,
                    status: 'open' as const,
                    chunkCount: input.chunkCount,
                    ciphertextSize: input.ciphertextSize,
                    expiresAt,
                },
                parts: Array.from({ length: input.chunkCount }, (_, i) => ({
                    partNumber: i + 1,
                    length: 0,
                    url: `https://store.test/${id}/${i + 1}`,
                })),
                urlExpiresAt: expiresAt,
            };
        },
        // Completed where begin put it.
        completeUpload: async (_ws: string, uploadId: string) => {
            const { node, version } = uploads.get(uploadId)!;
            if (node.existing) throw new Error('only new files here');
            rows.set(node.id, {
                ...row(ROOT),
                id: node.id,
                parentId: node.parentId,
                kind: 'file',
                keyEpoch: node.keyEpoch,
                parentKeyEpoch: node.parentKeyEpoch,
                keyEnvelope: node.keyEnvelope,
                metadataEnvelope: node.metadataEnvelope,
                metadataSignature: node.metadataSignature ?? null,
                currentVersion: version,
                changeSeq: seq++,
            });
            return { status: 'completed' as const, node: row(node.id) };
        },
        abortUpload: async () => ({ aborted: true }),
    } as unknown as DriveApi;

    const client = createDriveClient(tab, api, {
        signers: async () => ({}),
        ...options,
    });
    await client.open(USER);
    const finished = new Map<string, (outcome: string) => void>();
    const transfers = createTransferManager({
        rpc: tab,
        reach: createReach({ ask: async () => true }),
        api,
        onEvent: ({ type, item }) => {
            if (type === 'done' || type === 'failed')
                finished.get(item.id)?.(type === 'done' ? type : `failed: ${item.error}`);
        },
    });
    /* Uploads `bytes` as `name` into `parent`; resolves once it is done (or failed). */
    const upload = (parent: DriveNode, name: string, bytes: Uint8Array) => {
        const [id] = transfers.enqueue([
            {
                parent,
                file: {
                    kind: 'memory',
                    name,
                    size: bytes.byteLength,
                    type: 'application/octet-stream',
                    lastModified: 1_000,
                    parts: [bytes.slice()],
                },
            },
        ]);
        return new Promise<string>((resolve) => finished.set(id!, resolve));
    };
    return {
        client,
        upload,
        asks,
        asked,
        judgedBy,
        rows,
        batches,
        settled,
        row,
        rekeyedElsewhere,
        open,
        api,
        /* Another device changes an item, its key left as it is. */
        touch: (id: string) => void rows.set(id, { ...row(id), changeSeq: seq++ }),
        setBeforeNode: (hook: typeof beforeNode) => {
            beforeNode = hook;
        },
    };
}

describe('two devices walking one rotation', () => {
    test('a folder the other device re-keys first never leaves its child under a key nobody kept', async () => {
        const h = await setup();
        let theirs: string | null = null;
        h.setBeforeNode(async (id) => {
            // The other device's batch reaches P first, once S (P's parent) is at the target.
            if (id === P && theirs === null && h.row(S).keyEpoch === TARGET) {
                await h.rekeyedElsewhere(P);
                theirs = h.row(P).keyEnvelope;
            }
        });

        await h.client.rotate(h.row(S) as never);

        // The other device won P, and its key is the one the server kept.
        expect(theirs).not.toBeNull();
        expect(h.row(P).keyEnvelope).toBe(theirs);
        // Everything below S is at the target, and a device that never saw any of it reads the
        // whole tree from what the server holds, previous envelopes gone: C is wrapped under the
        // other device's key for P, not the one this device dropped.
        for (const id of [S, P, Q, C, D]) expect(h.row(id).keyEpoch).toBe(TARGET);
        const fresh = await h.open('fresh-device');
        const { nodes } = await fresh('driveOpenNodes', {
            workspaceId: WS,
            nodes: [ROOT, S, P, Q, C, D].map((id) => envelopesOf(h.row(id))),
        });
        expect(nodes.map((n) => n.error ?? n.metadata?.name)).toEqual([
            'Files',
            'S',
            'P',
            'Q',
            'C',
            'D',
        ]);
        // No batch held a node beside its parent; siblings still went together.
        for (const batch of h.batches)
            for (const id of batch) expect(batch).not.toContain(h.row(id).parentId);
        expect(h.batches.map((batch) => [...batch].sort())).toEqual([[S], [P, Q].sort(), [C], [D]]);
    });
});

describe('a key change the server won’t start', () => {
    test('is refused for good only by its own answer about the item', async () => {
        const h = await setup();
        const answer = async (error: Error) => {
            h.api.startRotation = async () => {
                throw error;
            };
            return h.client.rotate(h.row(S) as never).catch((reason: unknown) => reason);
        };
        for (const gone of [
            new DriveApiError('This item no longer exists.', 'not-found', 404),
            new DriveApiError('You can’t change this.', 'forbidden', 403),
        ])
            expect(await answer(gone)).toBeInstanceOf(RotationRefusedError);
        // Signed out for now, a proxy's own 404, a busy drive, out of reach: worth asking again.
        for (const passing of [
            new DriveApiError('Sign in again.', 'forbidden', 401),
            new DriveApiError('Please try again.', 'unavailable', 404),
            new DriveApiError('Another key change is running.', 'rotating', 409),
            new TypeError('Failed to fetch'),
        ])
            expect(await answer(passing)).toBe(passing);
    });
});

describe('someone removed while a key change walks', () => {
    test('vouches for nothing sealed after it: each batch is judged by whom this person trusts then', async () => {
        const sams = await createIdentity(crypto.getRandomValues(new Uint8Array(32)), 'sam');
        const sam = { sam: { current: sams.signingPublicKey, retired: [] } };
        let trusted: Record<string, unknown> = sam;
        const h = await setup({ signers: async () => trusted as never });
        // The second batch comes up: what it verified is signed already; what follows isn't.
        h.setBeforeNode(async (id) => {
            if (id === P) trusted = {};
        });
        await h.client.rotate(h.row(S) as never);
        expect(h.judgedBy).toEqual([sam, sam, {}, {}]);
    });
});

describe('a batch sent in parts', () => {
    /*
     * P and Q go in one batch, here one part each. The first part lands; the second is lost on
     * the way. What the server applied must be committed in the worker and the rest dropped, so
     * the worker never holds a key the server refused nor drops one it kept; the retry finishes
     * from there and a device that never saw any of it reads the whole tree.
     */
    test('a part that landed stays applied when a later part is lost', async () => {
        const h = await setup({ rotationPartBytes: 1 });
        h.setBeforeNode(async () => {
            if (h.batches.length === 3) throw new Error('The connection dropped.');
        });

        // Broken off, but the server holds it: the caller leaves it to the next opening to resume.
        const started = vi.fn();
        await expect(h.client.rotate(h.row(S) as never, undefined, started)).rejects.toThrow(
            'The connection dropped.',
        );
        expect(started).toHaveBeenCalledTimes(1);

        // S alone, then P and Q one part each.
        expect(h.batches.map((batch) => batch.length)).toEqual([1, 1, 1]);
        const [landed, lost] = [h.batches[1]![0]!, h.batches[2]![0]!];
        expect([landed, lost].sort()).toEqual([P, Q].sort());
        expect(h.row(landed).keyEpoch).toBe(TARGET);
        expect(h.row(lost).keyEpoch).toBeLessThan(TARGET);
        // The batch that failed settles what the server holds: the landed part kept, the lost one dropped.
        expect(h.settled.committed.at(-1)).toEqual([landed]);
        expect(h.settled.dropped.at(-1)).toContain(lost);
        expect(h.settled.dropped.at(-1)).not.toContain(landed);

        await h.client.rotate(h.row(S) as never);
        for (const id of [S, P, Q, C, D]) expect(h.row(id).keyEpoch).toBe(TARGET);
        const fresh = await h.open('fresh-device');
        const { nodes } = await fresh('driveOpenNodes', {
            workspaceId: WS,
            nodes: [ROOT, S, P, Q, C, D].map((id) => envelopesOf(h.row(id))),
        });
        expect(nodes.map((n) => n.error ?? n.metadata?.name)).toEqual([
            'Files',
            'S',
            'P',
            'Q',
            'C',
            'D',
        ]);
    });
});

/*
 * The same race, met by a write in this tab rather than by the walk's own
 * child. While this tab's batch holding P is on its way, the other device
 * re-keys P first; this tab lists P (the other device's key, at the target)
 * and writes into it. The worker holds this walk's fresh key for P pending at
 * that same epoch, and would wrap the write under it; the server takes the
 * write (P is at the target), refuses this walk's P as stale, and the key is
 * dropped: the write would open for nobody. So a write waits out the batch
 * holding its folder and is wrapped under the key the server kept.
 */
async function writeDuringBatch(
    h: Awaited<ReturnType<typeof setup>>,
    operation: 'driveCreateNodes' | 'driveRewrapNode',
    write: (listed: DriveNode) => Promise<unknown>,
) {
    let theirs: string | null = null;
    let wrote: Promise<{ value?: unknown; error?: unknown }> | null = null;
    // Whether the write had its key made while the batch holding P was still on its way.
    let madeDuringBatch: boolean | null = null;
    h.setBeforeNode(async (id) => {
        if (id === P && theirs === null && h.row(S).keyEpoch === TARGET) {
            await h.rekeyedElsewhere(P);
            theirs = h.row(P).keyEnvelope;
            const { folder } = await h.client.listFolder(P);
            expect(folder.keyEpoch).toBe(TARGET);
            const asked = h.asks(operation, 500);
            wrote = write(folder).then(
                (value) => ({ value }),
                (error: unknown) => ({ error }),
            );
            madeDuringBatch = await asked;
        }
    });
    await h.client.rotate(h.row(S) as never);
    expect(wrote).not.toBeNull();
    const outcome = await wrote!;
    // The other device won P, and its key is the one the server kept.
    expect(theirs).not.toBeNull();
    expect(h.row(P).keyEnvelope).toBe(theirs);
    for (const id of [S, P, Q, C, D]) expect(h.row(id).keyEpoch).toBe(TARGET);
    return { outcome, madeDuringBatch };
}

describe('a write in this tab while its walk holds a folder', () => {
    test('an upload into a folder the other device re-keyed first opens for a device that never saw it', async () => {
        const h = await setup();
        const bytes = new TextEncoder().encode('kept under the key the server kept');
        const { outcome, madeDuringBatch } = await writeDuringBatch(
            h,
            'driveCreateNodes',
            (folder) => h.upload(folder, 'notes.txt', bytes),
        );
        expect(outcome).toEqual({ value: 'done' });
        const file = [...h.rows.values()].find((r) => r.kind === 'file')!;
        // Taken by the server under P at the walk's target: the epoch this walk's key had too.
        expect(file.parentId).toBe(P);
        expect(file.parentKeyEpoch).toBe(TARGET);

        const fresh = await h.open('fresh-device');
        const { nodes } = await fresh('driveOpenNodes', {
            workspaceId: WS,
            nodes: [...[ROOT, S, P].map((id) => h.row(id)), file].map(envelopesOf),
        });
        expect(nodes.map((n) => n.error ?? n.metadata?.name)).toEqual([
            'Files',
            'S',
            'P',
            'notes.txt',
        ]);
        const version = file.currentVersion!;
        const { versions } = await fresh('driveOpenVersions', {
            workspaceId: WS,
            nodeId: file.id,
            versions: [
                {
                    id: version.id,
                    objectId: version.objectId,
                    contentKeyEnvelope: version.contentKeyEnvelope,
                    contentSuite: version.contentSuite,
                    plaintextSize: null,
                },
            ],
        });
        expect(versions).toEqual([
            expect.objectContaining({ id: version.id, plaintextSize: bytes.byteLength }),
        ]);
        // It waited for the batch rather than taking the key the batch held.
        expect(madeDuringBatch).toBe(false);
    });

    test('a move into a folder the other device re-keyed first opens for a device that never saw it', async () => {
        const h = await setup();
        const { children } = await h.client.listFolder(ROOT);
        const moving = children.find((n) => n.id === M)!;
        const { outcome, madeDuringBatch } = await writeDuringBatch(
            h,
            'driveRewrapNode',
            (folder) => h.client.move(moving, folder),
        );
        expect(outcome.error).toBeUndefined();
        expect(h.row(M).parentId).toBe(P);
        expect(h.row(M).parentKeyEpoch).toBe(TARGET);

        const fresh = await h.open('fresh-device');
        const { nodes } = await fresh('driveOpenNodes', {
            workspaceId: WS,
            nodes: [ROOT, S, P, M].map((id) => envelopesOf(h.row(id))),
        });
        expect(nodes.map((n) => n.error ?? n.metadata?.name)).toEqual(['Files', 'S', 'P', 'M']);
        expect(madeDuringBatch).toBe(false);
    });

    test('an upload into the folder at its earlier epoch goes at once and is re-keyed with the rest', async () => {
        const h = await setup();
        // P as this tab listed it before the walk: at its own epoch, not the target.
        const { folder: before } = await h.client.listFolder(P);
        expect(before.keyEpoch).toBe(3);
        const bytes = new TextEncoder().encode('made under the key the walk replaces');
        let outcome: Promise<string> | null = null;
        let tookBeforeBatch: boolean | null = null;
        h.setBeforeNode(async (id) => {
            if (id === P && outcome === null && h.row(S).keyEpoch === TARGET) {
                outcome = h.upload(before, 'early.txt', bytes);
                // Never wrapped under the pending key, so nothing holds it: the server takes it
                // while P is still at its own epoch. Held back, it would come after the batch
                // re-keyed P and be refused as stale.
                tookBeforeBatch = await Promise.race([
                    outcome.then((o) => o === 'done'),
                    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3_000)),
                ]);
            }
        });
        await h.client.rotate(h.row(S) as never);
        expect(outcome).not.toBeNull();
        expect(await outcome!).toBe('done');
        expect(tookBeforeBatch).toBe(true);
        const file = [...h.rows.values()].find((r) => r.kind === 'file')!;
        // Re-keyed by the walk like everything else beneath S.
        expect(file.parentKeyEpoch).toBe(TARGET);
        const fresh = await h.open('fresh-device');
        const { nodes } = await fresh('driveOpenNodes', {
            workspaceId: WS,
            nodes: [...[ROOT, S, P].map((id) => h.row(id)), file].map(envelopesOf),
        });
        expect(nodes.map((n) => n.error ?? n.metadata?.name)).toEqual([
            'Files',
            'S',
            'P',
            'early.txt',
        ]);
    });
});

/*
 * A reload after a folder was re-keyed (docs/fast-open-design.md): the device's copy of the tree
 * still has the keys from before, and the catalogue opens it from there while the server's
 * listing of the folder opens the keys as they are now. The worker holds one key per node, so a
 * row from the device's copy opened between the listing's folders and its children would put
 * back the key the rotation replaced, and every child, wrapped under the new one, would read as
 * unreadable. Real crypto sessions; the server is in memory.
 */
describe('a reload after a folder was re-keyed', () => {
    test('the device’s older copy never displaces the keys the server’s listing opened', async () => {
        const h = await setup();
        const before = [...h.rows.values()].map((row) => ({ ...row }));
        await h.client.rotate(h.row(S) as never);
        for (const id of [S, P, Q]) expect(h.row(id).keyEpoch).toBe(TARGET);

        // The device's copy, as it was before the rotation.
        const mirror = createMemoryMirror();
        await mirror.apply(
            WS,
            0,
            before.map((node) => ({ kind: 'node' as const, changeSeq: node.changeSeq!, node })),
            Math.max(...before.map((node) => node.changeSeq!)),
        );

        // The listing's children wait until the catalogue's first batch has gone through.
        const call = await h.open('reload-device');
        let heldChildren: (() => void) | null = null;
        let releaseChildren: Promise<void> | null = null;
        const rpc = (async (
            operation: string,
            input: { nodes?: { id: string; keyEpoch: number }[] },
        ) => {
            const childrenCall =
                operation === 'driveOpenNodes' &&
                input.nodes!.some((node) => node.id === P && node.keyEpoch === TARGET);
            if (childrenCall && !releaseChildren) {
                releaseChildren = new Promise((resolve) => (heldChildren = resolve));
                await releaseChildren;
            }
            const result = await (call as (operation: string, input: unknown) => Promise<unknown>)(
                operation,
                input,
            );
            if (operation === 'driveOpenNodes' && !childrenCall) heldChildren?.();
            return result;
        }) as Rpc;
        const client = createDriveClient(
            rpc,
            {
                ...h.api,
                changes: async (_ws: string, since: number) => ({
                    changes: [],
                    nextCursor: since,
                    hasMore: false,
                }),
            } as never,
            { mirror, signers: async () => ({}), writeGraceMs: 0 },
        );
        await client.open(USER);
        client.want({ folder: S });
        const listing = client.listFolder(S);
        await expect.poll(() => heldChildren).not.toBeNull();
        const building = client.buildCatalogue(WS);

        const { children } = await listing;
        expect(
            children
                .map((node) => [node.name, node.openError])
                .sort(([a], [b]) => (a! < b! ? -1 : 1)),
        ).toEqual([
            ['P', null],
            ['Q', null],
        ]);
        await building;
    });
});

/*
 * The same reload, with this device's own work on the folder: the device's copy opens while a
 * rotation commits, and an operation that needs a folder's key as the server holds it now finds
 * only the older one from the device's copy in the worker. Real crypto sessions.
 */
describe('the device’s copy beside a rotation', () => {
    type Harness = Awaited<ReturnType<typeof setup>>;
    /* The rows as the server holds them now, kept as the device's copy. */
    const copyOf = (h: Harness) => [...h.rows.values()].map((row) => ({ ...row }));
    async function mirrorOf(rows: NodeView[]) {
        const mirror = createMemoryMirror();
        await mirror.apply(
            WS,
            0,
            rows.map((node) => ({ kind: 'node' as const, changeSeq: node.changeSeq!, node })),
            Math.max(...rows.map((node) => node.changeSeq!)),
        );
        return mirror;
    }
    /* A reloaded tab of this account: its own session, the device's copy, a feed with nothing new. */
    async function reload(
        h: Harness,
        mirror: Awaited<ReturnType<typeof mirrorOf>>,
        wrap: (call: Rpc) => Rpc = (call) => call,
        // The server's feed as it is: every row changed since, at its latest change.
        changes: (since: number) => Promise<unknown> = async (since) => {
            const changed = [...h.rows.values()].filter((row) => row.changeSeq! > since);
            return {
                changes: changed.map((node) => ({
                    kind: 'node',
                    changeSeq: node.changeSeq!,
                    node,
                })),
                nextCursor: Math.max(since, ...changed.map((row) => row.changeSeq!)),
                hasMore: false,
            };
        },
        more: {
            gate?: boolean;
            rotationPartBytes?: number;
            onWait?: (why: string) => () => void;
        } = {},
    ) {
        const call = (await h.open('reload-device')) as unknown as Rpc;
        const api = { ...h.api, changes: async (_ws: string, since: number) => changes(since) };
        // Through a write gate when asked, as the app's requests go (write-gate.ts).
        const gate = more.gate ? createWriteGate() : null;
        const client = createDriveClient(
            wrap(call),
            (gate ? gate.wrap(api as never) : api) as never,
            {
                mirror,
                signers: async () => ({}),
                writeGraceMs: gate ? 15_000 : 0,
                onWait: more.onWait,
                ...(gate ? { writeGate: gate } : {}),
                ...(more.rotationPartBytes ? { rotationPartBytes: more.rotationPartBytes } : {}),
            },
        );
        await client.open(USER);
        return client;
    }
    /* Every folder of the tree, as a device that never saw any of it opens it from the server. */
    async function readable(h: Harness) {
        const fresh = await h.open('fresh-device');
        const { nodes } = await fresh('driveOpenNodes', {
            workspaceId: WS,
            nodes: [ROOT, S, P, Q, C, D].map((id) => envelopesOf(h.row(id))),
        });
        return nodes.map((n) => n.error ?? n.metadata?.name);
    }

    test('a rotation asked while the device’s copy is drawn is refused before anything is re-keyed, and goes once the feed is in', async () => {
        const h = await setup();
        const mirror = await mirrorOf(copyOf(h));
        // The device's copy is read only when let: until then the build's pull can't be filed.
        let readCopy!: () => void;
        const copyRead = new Promise<void>((resolve) => (readCopy = resolve));
        const client = await reload(h, {
            ...mirror,
            snapshot: async (ws) => (await copyRead, mirror.snapshot(ws)),
        });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.writeRefusal(WS, null)).toBe(STILL_CATCHING_UP);

        // Rule 9: a rotation wraps keys under what the worker holds, which may be the device's.
        await expect(client.rotate(h.row(S) as never)).rejects.toThrow(STILL_CATCHING_UP);
        for (const id of [S, P, Q, C, D]) expect(h.row(id).keyEpoch).not.toBe(TARGET);
        readCopy();
        await building;
        await client.rotate(h.row(S) as never);
        for (const id of [S, P, Q, C, D]) expect(h.row(id).keyEpoch).toBe(TARGET);
        expect(await readable(h)).toEqual(['Files', 'S', 'P', 'Q', 'C', 'D']);
    });

    test('a rotation batch in flight holds every other write until its keys settle', async () => {
        const h = await setup();
        const mirror = await mirrorOf(copyOf(h));
        // The server's answer to the batch is held: the worker still has S's old key current.
        let answer!: () => void;
        const answered = new Promise<void>((resolve) => (answer = resolve));
        let sent = false;
        const rotateNodes = h.api.rotateNodes.bind(h.api);
        h.api.rotateNodes = (async (...args: Parameters<typeof rotateNodes>) => {
            sent = true;
            await answered;
            return rotateNodes(...args);
        }) as typeof rotateNodes;
        // With the app's wait for a feed behind: none of it is spent on a key change.
        const client = await reload(h, mirror, undefined, undefined, { gate: true });
        await client.buildCatalogue(WS);
        expect(client.writeRefusal(WS, null)).toBeNull();
        const rotating = client.rotate(h.row(S) as never);
        await expect.poll(() => sent).toBe(true);
        // Said as the key change it is, never as a feed out of reach, and refused at once: queued work
        // waits for the keys instead, for as long as the batch takes.
        expect(client.writeRefusal(WS, null)).toBe(KEY_CHANGE_PENDING);
        let refused: string | null = null;
        void client.admitWrite(WS).catch((error: Error) => (refused = error.message));
        let settled = false;
        const waiting = client.keysSettled(WS).then(() => (settled = true));
        const queued = client.admitQueued(WS);
        // What someone presses waits it out where it is sent, and isn't turned away for it before.
        await expect(client.awaitFeed(WS)).resolves.toBe(true);
        expect(client.changedSince(WS, [h.row(S) as never]).size).toBe(0);
        await new Promise((resolve) => setImmediate(resolve));
        expect(refused).toBe(KEY_CHANGE_PENDING);
        expect(settled).toBe(false);
        answer();
        await rotating;
        await waiting;
        await queued;
        expect(client.writeRefusal(WS, null)).toBeNull();
    });

    test.each(['the batch fails', 'Drive locks'])(
        'a key change that ends without finishing lets what waited for its keys go on (%s)',
        async (how) => {
            const h = await setup();
            let end!: () => void;
            const ended = new Promise<void>((resolve) => (end = resolve));
            let sent = false;
            h.api.rotateNodes = (async () => {
                sent = true;
                await ended;
                throw new Error('Failed to fetch');
            }) as typeof h.api.rotateNodes;
            const client = await reload(h, await mirrorOf(copyOf(h)));
            await client.buildCatalogue(WS);
            const rotating = client.rotate(h.row(S) as never).catch(() => {});
            await expect.poll(() => sent).toBe(true);
            let settled = false;
            const waiting = client.keysSettled(WS).then(() => (settled = true));
            await new Promise((resolve) => setImmediate(resolve));
            expect(settled).toBe(false);
            if (how === 'Drive locks') client.close();
            else end();
            await waiting;
            end();
            await rotating;
        },
    );

    /* A key change whose batch, once begun, is sent and not answered until `answer`. */
    async function heldBatch(
        routes: (h: Harness) => Record<string, unknown> = () => ({}),
        wrap?: (call: Rpc) => Rpc,
    ) {
        const h = await setup();
        Object.assign(h.api, routes(h));
        let answer!: () => void;
        const answered = new Promise<void>((resolve) => (answer = resolve));
        let sent = false;
        const rotateNodes = h.api.rotateNodes.bind(h.api);
        h.api.rotateNodes = (async (...args: Parameters<typeof rotateNodes>) => {
            sent = true;
            await answered;
            return rotateNodes(...args);
        }) as typeof rotateNodes;
        // What the person is told a write waits for, now and so far.
        const told = { now: [] as string[], ever: [] as string[] };
        const onWait = (why: string) => {
            told.ever.push(why);
            told.now.push(why);
            return () => void told.now.splice(told.now.indexOf(why), 1);
        };
        const client = await reload(h, await mirrorOf(copyOf(h)), wrap, undefined, {
            gate: true,
            onWait,
        });
        await client.buildCatalogue(WS);
        async function begin() {
            const rotating = client.rotate(h.row(S) as never).catch(() => {});
            await expect.poll(() => sent).toBe(true);
            return { rotating };
        }
        return { h, client, answer, told, onWait, begin };
    }
    /* The same, with the batch on its way. */
    async function midBatch(routes: Record<string, unknown> = {}) {
        const held = await heldBatch(() => routes);
        return { ...held, ...(await held.begin()) };
    }

    test('queued work gives a stalled key change as long as an upload does, saying what it waits for, then is refused', async () => {
        const { client, answer, rotating, told, onWait } = await midBatch();
        vi.useFakeTimers();
        try {
            const ended: string[] = [];
            const waiting = client
                .admitQueued(WS, onWait)
                .catch((error: Error) => ended.push(error.message));
            await vi.advanceTimersByTimeAsync(1_000);
            // A moment is nothing to say.
            expect(told.ever).toEqual([]);
            await vi.advanceTimersByTimeAsync(KEY_CHANGE_GIVE_UP_MS - 2_000);
            expect(told.now).toEqual([KEY_CHANGE_PENDING]);
            expect(ended).toEqual([]);
            await vi.advanceTimersByTimeAsync(1_000);
            await waiting;
            expect(ended).toEqual([KEY_CHANGE_PENDING]);
            expect(told).toEqual({ now: [], ever: [KEY_CHANGE_PENDING] });
        } finally {
            vi.useRealTimers();
            answer();
            await rotating;
        }
    });

    test('a lock ends queued work’s wait for the keys: refused as this place’s, never let through', async () => {
        const { client, answer, rotating } = await midBatch();
        const waiting = client.admitQueued(WS).then(
            () => 'went on',
            (error: Error) => error.message,
        );
        client.close();
        expect(await waiting).toBe(DRIVE_CLOSED);
        answer();
        await rotating;
    });

    /* What a person presses that waits out this tab's own key change, and the requests that went. */
    async function pressed() {
        const sent: string[] = [];
        const route = (name: string, answer: unknown) => async () => {
            sent.push(name);
            return answer;
        };
        const held = await midBatch({
            trashBatch: route('trash', { results: [] }),
            restoreBatch: route('restore', { results: [] }),
            purge: route('purge', { ok: true }),
            revokeLink: route('stop', { ok: true }),
            updateLink: route('date', { link: {} }),
            discardVersion: route('discard', { ok: true }),
            discardHistory: route('discard history', { discarded: 2 }),
            removeUnsharedCopy: route('copy', { ok: true }),
            emptyTrash: route('empty', { purged: 1, remaining: 0 }),
            discardSupersededVersions: route('discard all', { discarded: 1, remaining: 0 }),
        });
        const { client, h } = held;
        const { children } = await client.listFolder(ROOT);
        const [item, into] = [M, N].map((id) => children.find((child) => child.id === id)!);
        const link = { id: 'link-1', keyEpoch: 1 } as never;
        const press = {
            move: () => client.move(item!, into!),
            trash: () => client.trashMany(WS, [M]),
            restore: () => client.restoreMany(WS, [M]),
            purge: () => client.purge(item!),
            stop: () => client.revokeLink(item!, link),
            date: () => client.updateLink(item!, link, { expiresAt: null }),
            discard: () => client.discardVersion(item!, 'version-1'),
        };
        const went = () => (h.row(M).parentId === N ? [...sent, 'move'] : sent);
        return { ...held, item: item!, press, went };
    }
    const PRESSED = ['move', 'trash', 'restore', 'purge', 'stop', 'date', 'discard'] as const;

    test.each(PRESSED)(
        'pressed while a batch of this tab’s own key change is on its way: %s waits for it, then goes',
        async (what) => {
            const { press, went, answer, rotating } = await pressed();
            const writing = press[what]();
            await new Promise((resolve) => setImmediate(resolve));
            expect(went()).toEqual([]);
            answer();
            await rotating;
            await writing;
            expect(went()).toEqual([what]);
        },
    );

    test.each(['one version', 'every version'] as const)(
        'not wanted any more once its wait is over (the sheet closed, a sign-out): %s stays, nothing is sent',
        async (what) => {
            const { client, item, went, answer, rotating } = await pressed();
            let wanted = true;
            const check = () => {
                if (!wanted) throw new Error('Not wanted.');
            };
            const writing =
                what === 'one version'
                    ? client.discardVersion(item, 'version-1', undefined, check)
                    : client.discardHistory(item, 'version-2', { versionChanges: 1 }, check);
            const refused = expect(writing).rejects.toThrow('Not wanted.');
            await new Promise((resolve) => setImmediate(resolve));
            wanted = false;
            answer();
            await rotating;
            await refused;
            expect(went()).toEqual([]);
        },
    );

    test.each(PRESSED)(
        'a batch that hangs: %s says what it waits for, and is refused in half a minute, unsent',
        async (what) => {
            const { press, went, told, answer, rotating } = await pressed();
            vi.useFakeTimers();
            try {
                let refused: unknown;
                const writing = press[what]().catch((error: unknown) => (refused = error));
                await vi.advanceTimersByTimeAsync(3_000);
                expect(told.now).toEqual([KEY_CHANGE_PENDING]);
                expect(refused).toBeUndefined();
                await vi.advanceTimersByTimeAsync(28_000);
                await writing;
                expect((refused as Error).message).toBe(KEY_CHANGE_PENDING);
                expect(isUnsent(refused)).toBe(true);
                expect(told.now).toEqual([]);
            } finally {
                vi.useRealTimers();
                answer();
                await rotating;
            }
            expect(went()).toEqual([]);
        },
    );

    test.each(PRESSED)('Drive locked while it waits: %s is never sent', async (what) => {
        const { press, went, client, answer, rotating } = await pressed();
        const writing = press[what]().then(
            () => 'sent',
            (error: Error) => error.message,
        );
        await new Promise((resolve) => setImmediate(resolve));
        client.close();
        expect(await writing).toBe(DRIVE_CLOSED);
        answer();
        await rotating;
        expect(went()).toEqual([]);
    });

    test('Drive locked while a copy’s removal waits: the copy is said to be left, and nothing is sent', async () => {
        const { client, item, went, answer, rotating } = await pressed();
        const removing = client.removeUnsharedCopy(item, 'version-1', ROOT);
        await new Promise((resolve) => setImmediate(resolve));
        client.close();
        expect(await removing).toBe('left');
        answer();
        await rotating;
        expect(went()).toEqual([]);
    });

    test('emptying the Trash, or every earlier version, never waits: what came there meanwhile would go unseen', async () => {
        const { client, went, answer, rotating } = await pressed();
        const ended = Promise.all(
            [client.emptyTrash(), client.discardSupersededVersions()].map((asked) =>
                asked.then(
                    () => 'sent',
                    (error: Error) => error.message,
                ),
            ),
        );
        // Refused with the batch still out, not once it is answered.
        expect(await ended).toEqual([KEY_CHANGE_PENDING, KEY_CHANGE_PENDING]);
        answer();
        await rotating;
        expect(went()).toEqual([]);
    });

    type Granted = { keyEpoch: number; changeSeq?: number } & Record<string, unknown>;
    /*
     * The share and link routes as the server judges them (packages/db assertNodeEpoch): refused
     * unless they name the item's key and number as they are, and a grant gives it a new number.
     */
    function grantRoutes() {
        const taken: { what: 'share' | 'link'; input: Granted }[] = [];
        let asked = 0;
        const routes = (h: Harness) => {
            const judge = (what: 'share' | 'link', id: string, input: Granted) => {
                asked++;
                const at = h.row(id);
                if (input.keyEpoch !== at.keyEpoch || input.changeSeq !== at.changeSeq)
                    throw new DriveApiError('This item changed.', 'stale', 409);
                taken.push({ what, input });
                h.touch(id);
                return { changeSeq: h.row(id).changeSeq };
            };
            return {
                share: async (_ws: string, id: string, input: Granted) => ({
                    share: { id: 'share-1' },
                    ...judge('share', id, input),
                }),
                createLink: async (_ws: string, id: string, input: Granted) => ({
                    link: { id: input.linkId },
                    ...judge('link', id, input),
                }),
            };
        };
        return { taken, routes, asked: () => asked };
    }
    const shown = async (client: Awaited<ReturnType<typeof reload>>) =>
        (await client.listFolder(ROOT)).children.find((child) => child.id === S)!;
    const OPEN_LINK = { password: null, expiresAt: null };
    async function sam() {
        const theirs = await createIdentity(crypto.getRandomValues(new Uint8Array(32)), uuid('7'));
        return {
            userId: uuid('7'),
            keyVersion: theirs.keyVersion,
            encryptionPublicKey: theirs.encryptionPublicKey,
            kemPublicKey: Buffer.from(
                kemKeypair(crypto.getRandomValues(new Uint8Array(64))).publicKey,
            ).toString('base64url'),
        };
    }

    test('a share and a link of the folder being re-keyed, made while its batch is on its way, go under its new key', async () => {
        const { taken, routes, asked } = grantRoutes();
        const { h, client, answer, begin } = await heldBatch(routes);
        // The row as the sheet was opened on it, from before the new key.
        const seen = await shown(client);
        const { rotating } = await begin();
        const sharing = client.share(seen, await sam(), 'viewer');
        const linking = client.createLink(seen, OPEN_LINK);
        await new Promise((resolve) => setImmediate(resolve));
        expect(asked()).toBe(0);
        answer();
        const [, made] = await Promise.all([sharing, linking]);
        await rotating;
        expect(taken.map(({ what }) => what).sort()).toEqual(['link', 'share']);
        for (const { input } of taken) expect(input.keyEpoch).toBe(TARGET);
        expect(seen.keyEpoch).not.toBe(TARGET);

        // Someone with the link and no other key opens the folder, and what is in it.
        const { input } = taken.find(({ what }) => what === 'link')!;
        const visitor = createCryptoSession();
        let id = 0;
        const ask = ((operation: string, asked: unknown) =>
            visitor.handle({ id: ++id, operation, input: asked } as Parameters<
                typeof visitor.handle
            >[0])) as unknown as Call;
        await ask('driveOpenLink', {
            workspaceId: WS,
            nodeId: S,
            keyEpoch: input.keyEpoch,
            linkId: input.linkId as string,
            secret: made.secret,
            password: null,
            salt: input.linkSalt as string,
            linkEnvelope: input.linkEnvelope as string,
        });
        const { nodes } = await ask('driveOpenNodes', {
            workspaceId: WS,
            nodes: [S, P].map((each) => envelopesOf(h.row(each))),
        });
        expect(nodes.map((node) => node.error ?? node.metadata?.name)).toEqual(['S', 'P']);
    });

    test.each(['share', 'link'] as const)(
        'a %s whose key change leaves between its seal and its send waits, and goes',
        async (what) => {
            const { taken, routes } = grantRoutes();
            let begun: Promise<{ rotating: Promise<unknown> }> | null = null;
            let begin: (() => Promise<{ rotating: Promise<unknown> }>) | null = null;
            const held = await heldBatch(
                routes,
                (call) =>
                    (async (operation: string, input: never) => {
                        const sealed = await (call as (o: string, i: never) => Promise<unknown>)(
                            operation,
                            input,
                        );
                        if (begin && /^driveSeal(Share|Link)$/.test(operation) && !begun) {
                            begun = begin();
                            await begun;
                        }
                        return sealed;
                    }) as unknown as Rpc,
            );
            // Another item's keys change, so M reads the same after the wait as before it.
            begin = held.begin;
            const item = (await held.client.listFolder(ROOT)).children.find(
                (child) => child.id === M,
            )!;
            const granting =
                what === 'share'
                    ? held.client.share(item, await sam(), 'viewer')
                    : held.client.createLink(item, OPEN_LINK);
            await expect.poll(() => begun).not.toBeNull();
            const { rotating } = await begun!;
            await new Promise((resolve) => setImmediate(resolve));
            expect(taken).toEqual([]);
            held.answer();
            await granting;
            await rotating;
            expect(taken.map((each) => each.what)).toEqual([what]);
        },
    );

    test('a folder another device renamed while the share waited for its keys is not shared', async () => {
        const { taken, routes } = grantRoutes();
        const { h, client, answer, begin } = await heldBatch(routes);
        const seen = await shown(client);
        const { rotating } = await begin();
        const sharing = client.share(seen, await sam(), 'viewer').then(
            () => 'shared',
            () => 'refused',
        );
        const linking = client.createLink(seen, OPEN_LINK).then(
            () => 'shared',
            () => 'refused',
        );
        const elsewhere = await h.open('renaming-device');
        await elsewhere('driveOpenNodes', {
            workspaceId: WS,
            nodes: [ROOT, S].map((id) => envelopesOf(h.row(id))),
        });
        const { metadataEnvelope, metadataSignature } = await elsewhere('driveSealMetadata', {
            workspaceId: WS,
            nodeId: S,
            kind: 'folder',
            keyEpoch: h.row(S).keyEpoch,
            metadataVersion: h.row(S).metadataVersion + 1,
            metadata: { name: 'Divorce', mime: null, size: null, modified: null },
        });
        h.rows.set(S, {
            ...h.row(S),
            metadataEnvelope,
            metadataSignature,
            metadataVersion: h.row(S).metadataVersion + 1,
        });
        h.touch(S);
        answer();
        expect(await Promise.all([sharing, linking])).toEqual(['refused', 'refused']);
        await rotating;
        expect(taken).toEqual([]);
    });

    test('Drive locked while a share and a link wait for the keys: neither is sent', async () => {
        const { routes, asked } = grantRoutes();
        const { client, answer, begin } = await heldBatch(routes);
        const seen = await shown(client);
        const { rotating } = await begin();
        const ended = [
            client.share(seen, await sam(), 'viewer'),
            client.createLink(seen, OPEN_LINK),
        ].map((granting) =>
            (granting as Promise<unknown>).then(
                () => 'sent',
                (error: Error) => error.message,
            ),
        );
        await new Promise((resolve) => setImmediate(resolve));
        client.close();
        expect(await Promise.all(ended)).toEqual([DRIVE_CLOSED, DRIVE_CLOSED]);
        answer();
        await rotating;
        expect(asked()).toBe(0);
    });

    test('a move into the folder being re-keyed, dropped while its batch is on its way, lands under the new key', async () => {
        const { h, client, answer, rotating } = await midBatch();
        // The rows as they were on screen when the person let go, from before the new keys.
        const { children } = await client.listFolder(ROOT);
        const [item, into] = [M, S].map((id) => children.find((child) => child.id === id)!);
        const before = into!.keyEpoch;
        const moving = client.move(item!, into!);
        answer();
        await rotating;
        await moving;
        expect(h.row(S).keyEpoch).not.toBe(before);
        expect(h.row(M)).toMatchObject({ parentId: S, parentKeyEpoch: h.row(S).keyEpoch });
        // A device that never saw the old keys opens it where it landed.
        const fresh = await h.open('fresh-device');
        const { nodes } = await fresh('driveOpenNodes', {
            workspaceId: WS,
            nodes: [ROOT, S, M].map((id) => envelopesOf(h.row(id))),
        });
        expect(nodes.map((node) => node.error)).toEqual([undefined, undefined, undefined]);
    });

    test('a rotation sent in several parts through the write gate holds others back, never its own later parts', async () => {
        const h = await setup();
        const mirror = await mirrorOf(copyOf(h));
        const parts: number[] = [];
        const rotateNodes = h.api.rotateNodes.bind(h.api);
        h.api.rotateNodes = (async (...args: Parameters<typeof rotateNodes>) => {
            parts.push(args[2].length);
            return rotateNodes(...args);
        }) as typeof rotateNodes;
        const client = await reload(h, mirror, undefined, undefined, {
            gate: true,
            rotationPartBytes: 1,
        });
        await client.buildCatalogue(WS);
        await client.rotate(h.row(S) as never);
        expect(parts.length).toBeGreaterThan(1);
        for (const id of [S, P, Q, C, D]) expect(h.row(id).keyEpoch).toBe(TARGET);
    });

    /* A rotation of S whose pulls wait once `news` was heard, until `file` lets them. */
    async function walked(
        h: Harness,
        wrap: (call: Rpc, news: () => Promise<void>, file: () => void) => Rpc,
    ) {
        let file = () => {};
        const pulls = { filed: Promise.resolve() };
        const since = (from: number) => {
            const changed = [...h.rows.values()].filter((row) => row.changeSeq! > from);
            return {
                changes: changed.map((node) => ({
                    kind: 'node',
                    changeSeq: node.changeSeq!,
                    node,
                })),
                nextCursor: Math.max(from, ...changed.map((row) => row.changeSeq!)),
                hasMore: false,
            };
        };
        let polling = false;
        // Another device changes something outside the folder, and a poll hears of it.
        const news = async () => {
            h.touch(M);
            pulls.filed = new Promise((resolve) => (file = resolve));
            polling = true;
            const heard = client.changesSince(WS, 0);
            polling = false;
            await heard;
            expect(client.writeRefusal(WS, null)).not.toBeNull();
        };
        const client: Awaited<ReturnType<typeof reload>> = await reload(
            h,
            await mirrorOf(copyOf(h)),
            (call) => wrap(call, news, () => file()),
            async (from) => {
                if (!polling) await pulls.filed;
                return since(from);
            },
            { gate: true, rotationPartBytes: 1 },
        );
        await client.buildCatalogue(WS);
        return { client, news, file: () => file() };
    }

    test('another device’s news while a batch is made makes it again, never stops the key change', async () => {
        const h = await setup();
        let heard = false;
        const { client } = await walked(
            h,
            (call, news, file) =>
                (async (operation: string, input: never, options: never) => {
                    const result = await (call as (...args: unknown[]) => Promise<unknown>)(
                        operation,
                        input,
                        options,
                    );
                    if (operation === 'driveRotateNodes' && !heard) {
                        heard = true;
                        await news();
                    }
                    // Nothing of that batch was sent: its keys go, and only then is the news filed.
                    if (operation === 'driveRotateDrop') file();
                    return result;
                }) as unknown as Rpc,
        );
        await client.rotate(h.row(S) as never);
        expect(heard).toBe(true);
        for (const id of [S, P, Q, C, D]) expect(h.row(id).keyEpoch).toBe(TARGET);
        expect(await readable(h)).toContain('D');
    });

    test('another device’s news between two batches is waited for, and the walk goes on', async () => {
        const h = await setup();
        const { client, news, file } = await walked(h, (call) => call);
        const heard: Promise<unknown>[] = [];
        await client.rotate(h.row(S) as never, () => {
            if (!heard.length) heard.push(news().then(() => setImmediate(file)));
        });
        expect(heard).toHaveLength(1);
        await Promise.all(heard);
        for (const id of [S, P, Q, C, D]) expect(h.row(id).keyEpoch).toBe(TARGET);
    });

    test('another device’s news between two parts of a batch doesn’t keep the second back', async () => {
        const h = await setup();
        let device!: Awaited<ReturnType<typeof walked>>;
        // The batch of P and Q goes in two parts; the news is filed only once both were sent.
        const batches: string[][] = [];
        const rotateNodes = h.api.rotateNodes.bind(h.api);
        h.api.rotateNodes = (async (...args: Parameters<typeof rotateNodes>) => {
            const ids = args[2].map((node) => node.id);
            batches.push(ids);
            if (batches.length === 2) await device.news();
            if (batches.length === 3) device.file();
            return rotateNodes(...args);
        }) as typeof rotateNodes;
        device = await walked(h, (call) => call);
        await device.client.rotate(h.row(S) as never);
        expect(batches[1]!.concat(batches[2]!).sort()).toEqual([P, Q].sort());
        for (const id of [S, P, Q, C, D]) expect(h.row(id).keyEpoch).toBe(TARGET);
    });

    test('a rotation that stopped partway resumes past the older key the device’s copy opened', async () => {
        const h = await setup();
        const mirror = await mirrorOf(copyOf(h));
        // A rotation of S, from this account's other tab, that stopped before D: C, below what
        // the walk lists itself (S and its children), is D's parent.
        h.setBeforeNode(async (id) => {
            if (id === D) throw new Error('Failed to fetch');
        });
        await expect(h.client.rotate(h.row(S) as never)).rejects.toThrow();
        h.setBeforeNode(async () => {});
        for (const id of [S, P, Q, C]) expect(h.row(id).keyEpoch).toBe(TARGET);
        expect(h.row(D).keyEpoch).not.toBe(TARGET);
        const client = await reload(h, mirror);
        await client.buildCatalogue(WS);

        await client.rotate(h.row(S) as never);
        for (const id of [S, P, Q, C, D]) expect(h.row(id).keyEpoch).toBe(TARGET);
        expect(await readable(h)).toEqual(['Files', 'S', 'P', 'Q', 'C', 'D']);
    });

    test('an item shared out opens under its folder’s key as it is now, not the device’s older one', async () => {
        const h = await setup();
        const mirror = await mirrorOf(copyOf(h));
        await h.client.rotate(h.row(S) as never);
        const client = await reload(h, mirror);
        await client.buildCatalogue(WS);

        const opened = await client.openShared(h.row(C));
        expect([opened.name, opened.openError]).toEqual(['C', null]);
    });

    test('a move of a folder as the device’s copy has it, before the feed lands, is refused, its key untouched', async () => {
        const h = await setup();
        const mirror = await mirrorOf(copyOf(h));
        // While this device was away, another re-keyed S and everything below it.
        await h.client.rotate(h.row(S) as never);
        // The feed, as the server serves it, held until the move is under way.
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const client = await reload(h, mirror, undefined, async (since) => {
            await held;
            const changes = [...h.rows.values()]
                .filter((row) => row.changeSeq! > since)
                .map((node) => ({ kind: 'node', changeSeq: node.changeSeq!, node }));
            return {
                changes,
                nextCursor: Math.max(since, ...changes.map((change) => change.changeSeq)),
                hasMore: false,
            };
        });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.localListing(S)).not.toBeNull();
        // P as the device's copy has it (its key from before), dragged into M beside S.
        const dragged = client.localListing(S)!.children.find((node) => node.id === P)!;
        const into = client.localListing(ROOT)!.children.find((node) => node.id === M)!;
        expect(dragged.keyEpoch).toBe(3);
        // Not at the head: refused before anything is sealed or sent (docs/fast-open-design.md, rule 9).
        await expect(client.move(dragged, into)).rejects.toThrow(STILL_CATCHING_UP);
        release();
        await building;
        // Asked again with the same row once the feed is in: the worker now holds P's key as it
        // is, and won't wrap the one from before the rotation.
        await expect(client.move(dragged, into)).rejects.toThrow('This item changed since');

        expect(h.row(P).parentId).toBe(S);
        // A device that never saw any of it still opens P, and what is below it.
        expect(await readable(h)).toEqual(['Files', 'S', 'P', 'Q', 'C', 'D']);
    });
});
