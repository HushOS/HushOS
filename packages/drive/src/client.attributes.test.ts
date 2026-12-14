import { ITEM_CHANGED, KEY_CHANGE_PENDING } from '@hushos/crypto/protocol';
import { describe, expect, test } from 'vitest';
import { DriveApiError, type DriveApi, type NodeView, type VersionView } from './api';
import { createDriveClient, ItemChangedError, type Rpc } from './client';
import { createMemoryMirror } from './mirror';

/*
 * A node's attributes (a folder's colour, and keys a newer client added that
 * this one does not know) ride along whenever this client seals its record
 * again: a rename, a copy of a file, a copy of a folder and everything in it.
 * The worker here opens every record to metadata with attributes and records
 * what it is asked to seal, so a path that rebuilds the record from its known
 * fields alone shows up as attributes missing from what was sealed.
 */

const WS = '11111111-1111-4111-8111-111111111111';
const ROOT = 'root';
const FOLDER = 'folder';
const INNER = 'inner';
const FILE = 'file';
const DEST = 'dest';

const ATTRIBUTES: Record<string, Record<string, string>> = {
    [FOLDER]: { colour: 'blue', 'zz-unknown': 'from a newer client' },
    [INNER]: { colour: 'red' },
    [FILE]: { 'zz-unknown': 'kept' },
};

function version(id: string): VersionView {
    return {
        id: `${id}-v`,
        objectId: `${id}-o`,
        contentKeyEnvelope: 'ck',
        status: 'ready',
        objectStatus: 'ready',
        contentSuite: 3,
        chunkSize: 1,
        chunkCount: 1,
        contentNonce: 'n',
        plaintextSize: null,
        ciphertextSize: '1',
        readyAt: null,
        signer: null,
        signature: null,
    };
}

function node(id: string, parentId: string | null, kind: 'file' | 'folder' = 'folder'): NodeView {
    return {
        id,
        workspaceId: WS,
        parentId,
        kind,
        keyEpoch: 2,
        parentKeyEpoch: 1,
        keyEnvelope: 'ke',
        prevKeyEnvelope: null,
        prevKeyEpoch: null,
        prevParentKeyEpoch: null,
        metadataVersion: 1,
        metadataEnvelope: `me-${id}`,
        currentVersion: kind === 'file' ? version(id) : null,
        trashedAt: null,
        changeSeq: 1,
        createdAt: '2026-10-28T00:00:00.000Z',
        updatedAt: '2026-10-28T00:00:00.000Z',
        envelopeSuite: 1,
        metadataSigner: null,
        metadataSignature: null,
    };
}

const tree: Record<string, NodeView[]> = {
    [ROOT]: [node(FOLDER, ROOT), node(DEST, ROOT)],
    [FOLDER]: [node(INNER, FOLDER), node(FILE, FOLDER, 'file')],
    [INNER]: [],
    [DEST]: [],
};

function harness() {
    const sealed: { operation: string; id: string; metadata: unknown }[] = [];
    const renamed: { nodeId: string; metadataVersion: number }[] = [];
    const parentOf = new Map<string, string | null>([[ROOT, null]]);
    for (const [parent, children] of Object.entries(tree))
        for (const child of children) parentOf.set(child.id, parent);
    let made = 0;
    /* The ids each createFolders request sent, in order. */
    const created: string[][] = [];
    const api = {
        workspace: async () => ({
            workspaceId: WS,
            grant: { workspaceKeyVersion: 1 },
            root: node(ROOT, null),
            changeSeq: 0,
        }),
        children: async (_ws: string, folderId: string) => ({
            folder: node(folderId, parentOf.get(folderId) ?? null),
            ancestors: folderId === ROOT ? [] : [node(ROOT, null)],
            children: tree[folderId] ?? [],
            nextCursor: null,
        }),
        allocateEpochs: async (_ws: string, count: number) => ({ from: 10, to: 10 + count - 1 }),
        createFolders: async (_ws: string, specs: { id: string; parentId: string }[]) => {
            created.push(specs.map((spec) => spec.id));
            return { nodes: specs.map((spec) => node(spec.id, spec.parentId)) };
        },
        copy: async (_ws: string, _source: string, input: { node: { id: string } }) => ({
            node: node(input.node.id, DEST, 'file'),
        }),
        rename: async (_ws: string, nodeId: string, input: { metadataVersion: number }) => {
            renamed.push({ nodeId, metadataVersion: input.metadataVersion });
            return { node: node(nodeId, ROOT) };
        },
    } as unknown as DriveApi;
    const rpc = (async (operation: string, input: Record<string, unknown>) => {
        switch (operation) {
            case 'driveOpenWorkspace':
                return { workspaceId: WS, workspaceKeyVersion: 1 };
            case 'driveOpenNodes':
                return {
                    nodes: (input.nodes as { id: string }[]).map((n) => ({
                        id: n.id,
                        metadata: {
                            name: n.id,
                            mime: null,
                            size: 3,
                            modified: '2026-10-01T00:00:00.000Z',
                            ...(ATTRIBUTES[n.id] ? { attributes: ATTRIBUTES[n.id] } : {}),
                        },
                    })),
                };
            case 'driveVerify':
                return {
                    nodes: (input.nodes as { id: string; versions: { id: string }[] }[]).map(
                        (n) => ({
                            id: n.id,
                            metadata: 'verified',
                            versions: n.versions.map((v) => ({ id: v.id, integrity: 'verified' })),
                        }),
                    ),
                };
            case 'driveSealMetadata':
                sealed.push({
                    operation,
                    id: input.nodeId as string,
                    metadata: input.metadata,
                });
                return { metadataEnvelope: 'renamed', metadataSignature: 'sig' };
            case 'driveCreateNodes': {
                const nodes = input.nodes as { id: string; metadata: unknown }[];
                for (const n of nodes) sealed.push({ operation, id: n.id, metadata: n.metadata });
                return {
                    nodes: nodes.map(() => ({
                        keyEnvelope: `k${made++}`,
                        metadataEnvelope: 'm',
                        metadataSignature: 's',
                    })),
                };
            }
            case 'driveCopyFile': {
                const n = input.node as { id: string; metadata: unknown };
                sealed.push({ operation, id: n.id, metadata: n.metadata });
                return {
                    keyEnvelope: 'k',
                    metadataEnvelope: 'm',
                    metadataSignature: 's',
                    contentKeyEnvelope: 'c',
                    versionSignature: 'v',
                };
            }
            default:
                throw new Error(`unexpected ${operation}`);
        }
    }) as unknown as Rpc;
    return { api, rpc, sealed, renamed, created };
}

async function opened() {
    const h = harness();
    const client = createDriveClient(h.rpc, h.api, { signers: async () => ({}) });
    await client.open('owner');
    const top = await client.listFolder(ROOT);
    const byId = (id: string) => top.children.find((child) => child.id === id)!;
    return { ...h, client, folder: byId(FOLDER), dest: byId(DEST) };
}

describe('attributes when a record is sealed again', () => {
    test('a rename keeps every attribute, and only the name changes', async () => {
        const { client, folder, sealed } = await opened();
        await client.rename(folder, 'Plans');
        expect(sealed).toEqual([
            {
                operation: 'driveSealMetadata',
                id: FOLDER,
                metadata: {
                    name: 'Plans',
                    mime: null,
                    size: 3,
                    modified: '2026-10-01T00:00:00.000Z',
                    attributes: ATTRIBUTES[FOLDER],
                },
            },
        ]);
    });

    test('a copy of a file keeps its attributes under the new name', async () => {
        const { client, dest, sealed } = await opened();
        const file = (await client.listFolder(FOLDER)).children.find((c) => c.id === FILE)!;
        await client.copyFile(file, dest, 'copy.txt');
        expect(sealed).toHaveLength(1);
        expect(sealed[0]).toMatchObject({
            operation: 'driveCopyFile',
            metadata: { name: 'copy.txt', attributes: ATTRIBUTES[FILE] },
        });
    });

    test('a copy of a folder gives every folder and file made its own source’s attributes', async () => {
        const { client, folder, dest, sealed } = await opened();
        await client.copyTree(folder, dest, 'Plans copy');
        const attributesOf = (name: string) =>
            (
                sealed.find((s) => (s.metadata as { name: string }).name === name)?.metadata as {
                    attributes?: unknown;
                }
            )?.attributes;
        expect(sealed.map((s) => (s.metadata as { name: string }).name).sort()).toEqual(
            ['Plans copy', FILE, INNER].sort(),
        );
        expect(attributesOf('Plans copy')).toEqual(ATTRIBUTES[FOLDER]);
        expect(attributesOf(INNER)).toEqual(ATTRIBUTES[INNER]);
        expect(attributesOf(FILE)).toEqual(ATTRIBUTES[FILE]);
    });

    test('a path of new folders puts attributes on the folder it names, and only there', async () => {
        const { client, dest, sealed } = await opened();
        await client.createFolderPath(dest, ['one', 'two'], { attributes: { colour: 'green' } });
        expect(sealed.map((s) => s.metadata)).toEqual([
            { name: 'one', mime: null, size: null, modified: null },
            {
                name: 'two',
                mime: null,
                size: null,
                modified: null,
                attributes: { colour: 'green' },
            },
        ]);
    });
});

describe('a folder’s colour', () => {
    test('a colour change keeps the name and every other attribute, and stores lower case', async () => {
        const { client, folder, sealed, renamed } = await opened();
        await client.recolour(folder, ' #7C5CBF ');
        expect(sealed).toEqual([
            {
                operation: 'driveSealMetadata',
                id: FOLDER,
                metadata: {
                    name: FOLDER,
                    mime: null,
                    size: 3,
                    modified: '2026-10-01T00:00:00.000Z',
                    attributes: { colour: '#7c5cbf', 'zz-unknown': 'from a newer client' },
                },
            },
        ]);
        // Saved against the version it was read at, so a change made meanwhile is refused.
        expect(renamed).toEqual([{ nodeId: FOLDER, metadataVersion: 1 }]);
    });

    test('back to the plain colour drops the colour and keeps every other attribute', async () => {
        const { client, folder, sealed } = await opened();
        await client.recolour(folder, null);
        expect(sealed.map((s) => s.metadata)).toEqual([
            {
                name: FOLDER,
                mime: null,
                size: 3,
                modified: '2026-10-01T00:00:00.000Z',
                attributes: { 'zz-unknown': 'from a newer client' },
            },
        ]);
    });

    test('back to the plain colour with nothing else set leaves no attributes', async () => {
        const { client, sealed } = await opened();
        const inner = (await client.listFolder(FOLDER)).children.find((c) => c.id === INNER)!;
        await client.recolour(inner, null);
        expect(sealed.map((s) => s.metadata)).toEqual([
            { name: INNER, mime: null, size: 3, modified: '2026-10-01T00:00:00.000Z' },
        ]);
    });

    test.each(['#fff', 'purple', 'oklch(0.7 0.1 250)', ''])(
        'a colour that is not one (%j) is refused before anything is sealed',
        async (colour) => {
            const { client, folder, sealed, renamed } = await opened();
            await expect(client.recolour(folder, colour)).rejects.toThrow('Choose a colour.');
            expect(sealed).toEqual([]);
            expect(renamed).toEqual([]);
        },
    );

    test('a file has no colour', async () => {
        const { client, sealed } = await opened();
        const file = (await client.listFolder(FOLDER)).children.find((c) => c.id === FILE)!;
        await expect(client.recolour(file, '#123456')).rejects.toThrow();
        expect(sealed).toEqual([]);
    });

    test('a folder whose record did not open is not given a colour, which would lose its name', async () => {
        const { client, folder, sealed } = await opened();
        await expect(client.recolour({ ...folder, metadata: null }, '#123456')).rejects.toThrow();
        expect(sealed).toEqual([]);
    });

    test('a rename still repairs a folder whose record did not open', async () => {
        const { client, folder, sealed } = await opened();
        await client.rename({ ...folder, metadata: null }, 'Recovered');
        expect(sealed.map((s) => s.metadata)).toEqual([
            { name: 'Recovered', mime: null, size: null, modified: null },
        ]);
    });
});

describe('a folder this client created', () => {
    /* Fails if any of the reply's own place, key epoch or envelopes is taken over what was sent. */
    test('is built from what was sent, never from the reply, and a reply naming another is no answer', async () => {
        const { client, dest, api } = await opened();
        api.createFolders = (async (_ws: string, specs: { id: string }[]) => ({
            nodes: [
                {
                    ...node(specs[0]!.id, 'someone-elses-folder'),
                    keyEpoch: 99,
                    parentKeyEpoch: 42,
                    keyEnvelope: 'theirs',
                    changeSeq: 7,
                },
            ],
        })) as unknown as DriveApi['createFolders'];
        const [made] = await client.createFolderPath(dest, ['Out']);
        expect(made!.parentId).toBe(dest.id);
        expect(made!.keyEpoch).toBe(10);
        expect(made!.parentKeyEpoch).toBe(dest.keyEpoch);
        api.createFolders = (async () => ({
            nodes: [node('another-folder', dest.id)],
        })) as unknown as DriveApi['createFolders'];
        await expect(client.createFolderPath(dest, ['Again'])).rejects.toThrow(
            /different item than the one written/,
        );
    });
});

describe('a new folder’s id', () => {
    /* A save run records a folder before its creation goes out; fails if the hook runs after the send, or a throw still sends. */
    test('is heard before its creation is sent, and a throw from the hearer sends nothing', async () => {
        const { client, dest, created } = await opened();
        const heard: { ids: string[]; sentBefore: number }[] = [];
        const [made] = await client.createFolderPath(dest, ['Out'], {
            onMinted: (ids) => void heard.push({ ids, sentBefore: created.length }),
        });
        expect(heard).toEqual([{ ids: [made!.id], sentBefore: 0 }]);
        expect(created).toEqual([[made!.id]]);
        await expect(
            client.createFolderPath(dest, ['Refused'], {
                onMinted: () => {
                    throw new Error('not recorded');
                },
            }),
        ).rejects.toThrow('not recorded');
        expect(created).toHaveLength(1);
    });
});

/*
 * The server's row names one key epoch and the worker may hold another: an older listing that
 * landed last, or a key change since. The worker here holds whatever it opened last, like the real
 * one, and refuses a seal that names another.
 */
describe('a rename when the worker holds another key for the item', () => {
    async function rekeyed() {
        const h = harness();
        const served = new Map(tree[ROOT]!.map((each) => [each.id, { ...each }]));
        const held = new Map<string, number>();
        const seals: number[] = [];
        h.api.children = async (_ws, folderId) => ({
            folder: served.get(folderId) ?? node(folderId, null),
            ancestors: folderId === ROOT ? [] : [node(ROOT, null)],
            children: folderId === ROOT ? [...served.values()] : [],
            nextCursor: null,
        });
        const sent: unknown[] = [];
        h.api.rename = async (_ws, nodeId, input) => {
            // As the server: the write names the version and the key epoch it is over.
            const at = served.get(nodeId)!;
            if (at.keyEpoch !== input.keyEpoch || at.metadataVersion !== input.metadataVersion)
                throw new DriveApiError('This item changed since you opened it.', 'stale', 409);
            sent.push({ keyEpoch: input.keyEpoch, metadataVersion: input.metadataVersion });
            return { node: { ...served.get(nodeId)!, metadataVersion: input.metadataVersion + 1 } };
        };
        /* Items the worker can't open, and those it reached only through a replaced key, until listed again. */
        const shut = new Set<string>();
        const pending = new Set<string>();
        const rpc = (async (operation: string, input: never) => {
            if (operation === 'driveOpenNodes') {
                const { nodes } = input as { nodes: NodeView[] };
                for (const each of nodes) {
                    pending.delete(each.id);
                    // One that doesn't open leaves the key held before.
                    if (!shut.has(each.id)) held.set(each.id, each.keyEpoch);
                }
                const opened = (await (h.rpc as (o: string, i: never) => unknown)(
                    operation,
                    input,
                )) as { nodes: { id: string }[] };
                return {
                    nodes: opened.nodes.map((each) =>
                        shut.has(each.id) ? { id: each.id, error: 'Couldn’t be opened.' } : each,
                    ),
                };
            }
            if (operation === 'driveSealMetadata') {
                const { nodeId, keyEpoch } = input as { nodeId: string; keyEpoch: number };
                if (pending.has(nodeId)) throw new Error(KEY_CHANGE_PENDING);
                if (held.get(nodeId) !== keyEpoch) throw new Error(ITEM_CHANGED);
                seals.push(keyEpoch);
            }
            return (h.rpc as (o: string, i: never) => unknown)(operation, input);
        }) as unknown as Rpc;
        const client = createDriveClient(rpc, h.api, { signers: async () => ({}) });
        await client.open('owner');
        const row = (await client.listFolder(ROOT)).children.find((each) => each.id === FOLDER)!;
        return { client, row, served: served.get(FOLDER)!, held, shut, pending, seals, sent };
    }

    test('the item is looked up again and renamed under the key it has now', async () => {
        const { client, row, served, held, seals, sent } = await rekeyed();
        // Re-keyed on another device, and this worker has the new key; the row on screen is older.
        served.keyEpoch = 7;
        held.set(FOLDER, 7);
        await client.rename(row, 'Plans');
        expect(seals).toEqual([7]);
        expect(sent).toEqual([{ keyEpoch: 7, metadataVersion: 1 }]);
    });

    test('the server’s refusal of a replaced key, and a replaced key held here, take the same second look', async () => {
        const behind = await rekeyed();
        // Re-keyed on another device, and neither this list nor this worker has heard.
        behind.served.keyEpoch = 7;
        await behind.client.recolour(behind.row, '#123456');
        expect(behind.seals).toEqual([2, 7]);
        expect(behind.sent).toEqual([{ keyEpoch: 7, metadataVersion: 1 }]);
        // A family folder’s item a delayed listing opened through its folder’s previous key.
        const late = await rekeyed();
        late.pending.add(FOLDER);
        await late.client.rename(late.row, 'Plans');
        expect(late.sent).toEqual([{ keyEpoch: 2, metadataVersion: 1 }]);
        // Looked at once only: a key change still on its way is said.
        const waiting = await rekeyed();
        waiting.pending.add(FOLDER);
        waiting.pending.delete = () => false;
        await expect(waiting.client.rename(waiting.row, 'Plans')).rejects.toThrow(
            KEY_CHANGE_PENDING,
        );
        expect(waiting.sent).toEqual([]);
    });

    test('a record that can’t be read on the second look is never written over by its name alone', async () => {
        const { client, row, served, held, shut, seals, sent } = await rekeyed();
        served.keyEpoch = 7;
        held.set(FOLDER, 7);
        // Its sharer was removed from Contacts, say: the worker still holds the key, the record won't open.
        shut.add(FOLDER);
        await expect(client.rename(row, 'Plans')).rejects.toThrow(ITEM_CHANGED);
        expect(seals).toEqual([]);
        expect(sent).toEqual([]);
        // One that wasn't readable when the rename began is still repaired by it.
        await client.rename({ ...row, metadata: null }, 'Recovered');
        expect(sent).toEqual([{ keyEpoch: 7, metadataVersion: 1 }]);
    });

    test('a record someone else wrote meanwhile is not written over', async () => {
        const { client, row, served, held, sent } = await rekeyed();
        served.keyEpoch = 7;
        served.metadataVersion = 2;
        held.set(FOLDER, 7);
        await expect(client.recolour(row, '#123456')).rejects.toThrow(ITEM_CHANGED);
        expect(sent).toEqual([]);
    });

    test('a second mismatch is said, and nothing is sent', async () => {
        const { client, row, held, sent } = await rekeyed();
        const set = held.set.bind(held);
        // Every listing is beaten by an older one that opens after it.
        held.set = (id) => set(id, 1);
        held.set(FOLDER, 1);
        await expect(client.rename(row, 'Plans')).rejects.toThrow(ITEM_CHANGED);
        expect(sent).toEqual([]);
    });
});

/*
 * A write on a row from the device's copy, made before this session's feed has come in, while
 * another device changed the item since that copy was made (docs/fast-open-design.md). The write
 * waits for the feed, and is refused when the item is not the one it was chosen as: never sent
 * over the newer record, nor swapped for the newer item.
 */
describe('a write on a row the device showed before the feed came in', () => {
    async function reloaded(
        changed: (served: Map<string, NodeView>) => void,
        /* The first pull fails in passing (offline), and the feed answers after. */
        offlineFirst = false,
    ) {
        const h = harness();
        const rows = [node(ROOT, null), ...tree[ROOT]!, ...tree[FOLDER]!];
        // The device's copy, made when every row was at change 1.
        const mirror = createMemoryMirror();
        await mirror.apply(
            WS,
            0,
            rows.map((row) => ({ kind: 'node' as const, changeSeq: 1, node: row })),
            1,
        );
        // The server since: the change applied, at change 2.
        const served = new Map(rows.map((row) => [row.id, { ...row }]));
        changed(served);
        const parentOf = (id: string) => served.get(id)?.parentId ?? null;
        h.api.children = async (_ws, folderId) => ({
            folder: served.get(folderId)!,
            ancestors: parentOf(folderId) ? [served.get(parentOf(folderId)!)!] : [],
            children: [...served.values()].filter((row) => row.parentId === folderId),
            nextCursor: null,
        });
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        let pulls = 0;
        h.api.changes = async (_ws: string, since: number) => {
            await held;
            if (offlineFirst && pulls++ === 0) throw new Error('Failed to fetch');
            const changes = [...served.values()]
                .filter((row) => (row.changeSeq ?? 0) > since)
                .map((row) => ({ kind: 'node' as const, changeSeq: row.changeSeq!, node: row }));
            return { changes, nextCursor: 2, hasMore: false } as never;
        };
        const copied: unknown[] = [];
        h.api.copy = async (_ws, _source, input) => {
            copied.push(input);
            return { node: node((input as { node: { id: string } }).node.id, DEST, 'file') };
        };
        const client = createDriveClient(h.rpc, h.api, { signers: async () => ({}), mirror });
        await client.open('owner');
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.localListing(FOLDER)).not.toBeNull();
        const shown = (id: string) =>
            [...client.localListing(ROOT)!.children, ...client.localListing(FOLDER)!.children].find(
                (each) => each.id === id,
            )!;
        return { ...h, client, building, release, shown, copied };
    }

    test('a colour on a folder renamed elsewhere meanwhile is refused, not written over the rename', async () => {
        const r = await reloaded((served) => {
            Object.assign(served.get(FOLDER)!, {
                metadataVersion: 2,
                metadataEnvelope: 'me-folder-renamed',
                changeSeq: 2,
            });
        });
        const folder = r.shown(FOLDER);
        expect(folder.metadataVersion).toBe(1);
        const colouring = r.client.recolour(folder, '#123456');
        r.release();
        await expect(colouring).rejects.toThrow(ItemChangedError);
        await r.building;
        expect(r.sealed).toEqual([]);
        expect(r.renamed).toEqual([]);
    });

    test('a copy of a file with a new version since is refused, not made of the new version', async () => {
        const r = await reloaded((served) => {
            Object.assign(served.get(FILE)!, {
                currentVersion: { ...version(FILE), id: `${FILE}-v2` },
                changeSeq: 2,
            });
        });
        const file = r.shown(FILE);
        expect(file.currentVersion!.id).toBe(`${FILE}-v`);
        const copying = r.client.copyFile(file, r.shown(DEST), 'file copy');
        r.release();
        await expect(copying).rejects.toThrow(ItemChangedError);
        await r.building;
        expect(r.copied).toEqual([]);
        expect(r.sealed).toEqual([]);
    });

    test('a write on a row the feed found unchanged goes through once the feed is in', async () => {
        const r = await reloaded(() => {});
        const renaming = r.client.rename(r.shown(FOLDER), 'Plans');
        r.release();
        await renaming;
        expect(r.renamed).toEqual([{ nodeId: FOLDER, metadataVersion: 1 }]);
    });

    test('a copy of a folder renamed elsewhere meanwhile is refused before anything is made', async () => {
        const r = await reloaded((served) => {
            Object.assign(served.get(FOLDER)!, {
                metadataVersion: 2,
                metadataEnvelope: 'me-folder-renamed',
                changeSeq: 2,
            });
        });
        const copying = r.client.copyTree(r.shown(FOLDER), r.shown(DEST), 'folder copy');
        r.release();
        await expect(copying).rejects.toThrow(ItemChangedError);
        await r.building;
        expect(r.created).toEqual([]);
        expect(r.sealed).toEqual([]);
    });

    test('after a failed pull is caught up, a row the feed found renamed is still refused', async () => {
        const r = await reloaded((served) => {
            Object.assign(served.get(FOLDER)!, {
                metadataVersion: 2,
                metadataEnvelope: 'me-folder-renamed',
                changeSeq: 2,
            });
        }, true);
        const folder = r.shown(FOLDER);
        r.release();
        await r.building;
        expect(r.client.catalogueState.phase).toBe('failed');
        await r.client.catchUp();
        expect(r.client.catalogueState.phase).toBe('ready');
        await expect(r.client.rename(folder, 'Plans')).rejects.toThrow(ItemChangedError);
        expect(r.renamed).toEqual([]);
    });
});
