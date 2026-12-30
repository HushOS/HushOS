import { ITEM_CHANGED, KEY_CHANGE_PENDING } from '@hushos/crypto/protocol';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DriveApiError, type DriveApi, type NodeView, type VersionView } from './api';
import { createDriveClient, type Rpc } from './client';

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
const NEXT_FILE = 'fild';
const DEST = 'dest';

const ATTRIBUTES: Record<string, Record<string, string>> = {
    [FOLDER]: { colour: 'blue', 'zz-unknown': 'from a newer client' },
    [INNER]: { colour: 'red' },
    [FILE]: { 'zz-unknown': 'kept' },
};

/* What a version that replaces another says of itself. */
const NEW = { size: 9, modified: '2026-12-23T16:57:00.000Z' };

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
                        // A folder made here says what it was sealed with.
                        metadata: {
                            name: n.id,
                            mime: null,
                            size: 3,
                            modified: '2026-10-01T00:00:00.000Z',
                            ...(sealed.find(({ id }) => id === n.id)?.metadata as object),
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

async function opened(onSealed: (operation: string) => void = () => {}) {
    const h = harness();
    const rpc = (async (operation, ...of) => {
        const answer = await h.rpc(operation, ...of);
        onSealed(operation);
        return answer;
    }) as typeof h.rpc;
    const client = createDriveClient(rpc, h.api, { signers: async () => ({}) });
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

    /* A file as this client opened it, `size` bytes now, with something in every part of its details. */
    async function detailed(size: number) {
        const h = await opened();
        const file = (await h.client.listFolder(FOLDER)).children.find((c) => c.id === FILE)!;
        const metadata = {
            ...file.metadata!,
            mime: 'image/jpeg',
            attributes: { ...ATTRIBUTES[FILE], photo: 'of the old bytes' },
        };
        const content = { plaintextSize: size, thumbnailBytes: 0 };
        return { ...h, file: { ...file, metadata, content }, metadata };
    }

    test('a rename of a file whose details are another version’s keeps when it changed, not when it was renamed, and all else it says', async () => {
        const { client, sealed, renamed, file, metadata } = await detailed(5);
        await client.rename(file, 'Edited');
        await client.rename({ ...file, content: { plaintextSize: 3, thumbnailBytes: 0 } }, 'Same');
        expect(sealed.map((each) => each.metadata)).toEqual([
            { ...metadata, name: 'Edited', size: 5, modified: file.updatedAt },
            { ...metadata, name: 'Same' },
        ]);
        // Over the details it read, for the server to refuse once others are there.
        expect(renamed).toEqual([
            { nodeId: FILE, metadataVersion: 1 },
            { nodeId: FILE, metadataVersion: 1 },
        ]);
    });

    test('a new version’s photo value, size and date go in beside everything else, and never where the name is unread', async () => {
        const { client, sealed, file, metadata } = await detailed(3);
        const record = await client.sealPhotoRecord(file, 'of the new bytes', NEW);
        expect(record).toMatchObject({ metadataVersion: 1, keyEpoch: file.keyEpoch });
        expect(sealed.map((each) => each.metadata)).toEqual([
            {
                ...metadata,
                ...NEW,
                attributes: { ...ATTRIBUTES[FILE], photo: 'of the new bytes' },
            },
        ]);
        // Its name, colour and tags would be written over with nothing.
        expect(await client.sealPhotoRecord({ ...file, metadata: null }, 'x', NEW)).toBeUndefined();
        expect(sealed).toHaveLength(1);
    });

    test('in someone else’s drive, a new version names the file again only for whoever sealed its name', async () => {
        const { client, sealed } = await opened();
        const file = (await client.listFolder(FOLDER)).children.find((c) => c.id === FILE)!;
        const sealedBy = (id: string | null) => ({
            ...file,
            workspaceId: 'someone-elses',
            metadataSigner: id === null ? null : ({ id } as NodeView['metadataSigner']),
        });
        // `opened` is the account “owner”; the server would keep each name of someone else's.
        for (const someone of ['another', null])
            expect(await client.sealPhotoRecord(sealedBy(someone), 'x', NEW)).toBeUndefined();
        expect(sealed).toEqual([]);
        expect(await client.sealPhotoRecord(sealedBy('owner'), 'x', NEW)).toMatchObject({
            metadataVersion: 1,
        });
    });

    test('in a family folder only someone who manages the family names the file again, as of now', async () => {
        const h = harness();
        let manages = false;
        const view = async () => ({
            workspaceId: WS,
            changeSeq: 0,
            grant: null,
            root: node(ROOT, null),
            rotation: null,
        });
        const family = async (options: { manages?: () => boolean }) => {
            const client = createDriveClient(h.rpc, h.api, {
                signers: async () => ({}),
                view,
                ...options,
            });
            await client.open('member');
            const { children } = await client.listFolder(FOLDER);
            return { client, file: children.find((c) => c.id === FILE)! };
        };
        const { client, file } = await family({ manages: () => manages });
        expect(await client.sealPhotoRecord(file, 'x', NEW)).toBeUndefined();
        manages = true;
        expect(await client.sealPhotoRecord(file, 'x', NEW)).toMatchObject({ metadataVersion: 1 });
        manages = false;
        expect(await client.sealPhotoRecord(file, 'x', NEW)).toBeUndefined();
        const unsaid = await family({});
        expect(await unsaid.client.sealPhotoRecord(unsaid.file, 'x', NEW)).toBeUndefined();
        expect(h.sealed).toHaveLength(1);
        // Nor later, as a rename: the server keeps a hundred replaced names, then takes no more.
        const owed = { workspaceId: WS, nodeId: FILE, parentId: FOLDER, photo: 'x' };
        const late = { ...owed, versionId: `${FILE}-v` };
        expect(await client.payPhoto(late)).toBe('refused');
        expect(h.renamed).toEqual([]);
        manages = true;
        expect(await client.payPhoto(late)).toBe('paid');
        expect(h.renamed).toHaveLength(1);
    });

    describe('a photo’s value in the record', () => {
        const place = { state: 'at', latitudeE6: 38_711_900, longitudeE6: -9_130_400 } as const;
        const taken = { state: 'local-no-offset', at: 1_718_390_520_000 } as const;
        const nothing = { place: { state: 'none' }, taken: { state: 'none' } } as const;
        const picture = { kind: 'picture', place, taken } as const;
        async function photo(opens: unknown) {
            const h = await opened();
            const rpc = vi.fn(async () => ({ photos: [opens] }));
            const client = createDriveClient(rpc as unknown as Rpc, h.api, {
                signers: async () => ({}),
            });
            const row = (await h.client.listFolder(FOLDER)).children.find((c) => c.id === FILE)!;
            const file = {
                ...row,
                metadata: { ...row.metadata!, attributes: { photo: 'of the old bytes' } },
            };
            return { client, file };
        }

        test('is taken out by bytes that no longer say its time or its place, whoever sealed it', async () => {
            const { client, file } = await photo({ state: 'open', own: false, details: picture });
            expect(await client.takesOut(file, picture)).toBe(false);
            for (const less of [
                { ...picture, place: nothing.place },
                { ...picture, taken: nothing.taken },
                { ...picture, place: { ...place, longitudeE6: -9_130_401 } },
            ])
                expect(await client.takesOut(file, less)).toBe(true);
            // A file with no value names nothing.
            const { metadata } = file;
            const none = { ...file, metadata: { ...metadata, attributes: {} } };
            expect(await client.takesOut(none, { ...picture, ...nothing })).toBe(false);
        });

        test('that doesn’t open may name a place: taken out by any picture that says neither', async () => {
            const { client, file } = await photo({ state: 'unopened' });
            expect(await client.takesOut(file, { kind: 'picture', ...nothing })).toBe(true);
            expect(await client.takesOut(file, picture)).toBe(false);
            expect(await client.takesOut(file, { kind: 'other', ...nothing })).toBe(false);
        });
    });

    test('a record still owed is sealed over the file as it is now, for that version alone, once', async () => {
        const { client, sealed, renamed, api } = await opened();
        const children = api.children.bind(api);
        const owed = { workspaceId: WS, nodeId: FILE, parentId: FOLDER, photo: 'of its bytes' };
        expect(await client.payPhoto({ ...owed, versionId: 'replaced-since' })).toBe('other');
        // Moved or deleted, or its folder gone with it: not something to look for again and again.
        expect(await client.payPhoto({ ...owed, nodeId: 'moved', versionId: 'v' })).toBe('other');
        api.children = () => Promise.reject(new DriveApiError('Not found.', 'not-found', 404));
        api.sharedWithMe = async () => ({ shares: [] });
        expect(await client.payPhoto({ ...owed, versionId: `${FILE}-v` })).toBe('other');
        // No answer says nothing of it.
        api.children = () => Promise.reject(new TypeError('Failed to fetch'));
        await expect(client.payPhoto({ ...owed, versionId: `${FILE}-v` })).rejects.toThrow();
        api.children = children;
        expect(renamed).toEqual([]);
        expect(await client.payPhoto({ ...owed, versionId: `${FILE}-v` })).toBe('paid');
        expect(sealed).toMatchObject([
            { id: FILE, metadata: { name: FILE, size: 3, attributes: { photo: 'of its bytes' } } },
        ]);
        expect(sealed[0]!.metadata).toMatchObject({ attributes: ATTRIBUTES[FILE] });
        const before = ATTRIBUTES[FILE]!;
        ATTRIBUTES[FILE] = { ...before, photo: 'of its bytes' };
        try {
            expect(await client.payPhoto({ ...owed, versionId: `${FILE}-v` })).toBe('paid');
        } finally {
            ATTRIBUTES[FILE] = before;
        }
        expect(renamed).toHaveLength(1);
    });

    test('a photo’s record is never signed over while its writer can’t be checked, and owed until it can', async () => {
        const h = harness();
        let reachable = true;
        const client = createDriveClient(h.rpc, h.api, {
            signers: async () => {
                if (!reachable) throw new Error('No connection.');
                return {};
            },
        });
        await client.open('owner');
        const file = (await client.listFolder(FOLDER)).children.find((c) => c.id === FILE)!;
        const owed = { workspaceId: WS, nodeId: FILE, parentId: FOLDER, photo: 'of its bytes' };
        reachable = false;
        // Signed for a check that never ran, it would say for good that nobody vouches for it.
        await expect(client.sealPhotoRecord(file, 'x', NEW)).rejects.toThrow(
            'couldn’t check who wrote',
        );
        await expect(client.payPhoto({ ...owed, versionId: `${FILE}-v` })).rejects.toThrow();
        expect([h.sealed, h.renamed]).toEqual([[], []]);
        reachable = true;
        expect(await client.payPhoto({ ...owed, versionId: `${FILE}-v` })).toBe('paid');
        expect(h.renamed).toHaveLength(1);
    });

    test.each([
        [
            'settings the server won’t give',
            new Error('Try again.'),
            'HushOS couldn’t check who wrote',
        ],
        ['a lock, said as one', new Error('Your vault is locked.'), 'Your vault is locked.'],
    ])(
        'a rename and a folder’s colour wait for %s: never signed as nobody’s for it',
        async (_why, failure, words) => {
            const h = harness();
            let reachable = true;
            const forms: unknown[] = [];
            const client = createDriveClient(
                (async (operation: string, input: { signAs?: unknown }) => {
                    if (operation === 'driveSealMetadata') forms.push(input.signAs);
                    return (h.rpc as (o: string, i: unknown) => Promise<unknown>)(operation, input);
                }) as unknown as Rpc,
                h.api,
                {
                    signers: async () => {
                        if (!reachable) throw failure;
                        return {};
                    },
                },
            );
            await client.open('owner');
            const folder = (await client.listFolder(ROOT)).children.find((c) => c.id === FOLDER)!;
            reachable = false;
            await expect(client.rename(folder, 'Plans')).rejects.toThrow(words);
            await expect(client.recolour(folder, '#3366ff')).rejects.toThrow(words);
            expect([forms, h.renamed]).toEqual([[], []]);
            reachable = true;
            await client.rename(folder, 'Plans');
            expect(forms).toEqual(['ordinary']);
            expect(h.renamed).toHaveLength(1);
        },
    );

    test.each(['unsigned', 'retired-key', 'unknown-signer', 'bad-signature', 'unchecked'])(
        'a record that verifies as %s can still be renamed, signed as re-sealed',
        async (verdict) => {
            const h = harness();
            const forms: unknown[] = [];
            const client = createDriveClient(
                (async (operation: string, input: Record<string, unknown>) => {
                    if (operation === 'driveVerify')
                        return {
                            nodes: (input.nodes as { id: string }[]).map(({ id }) => ({
                                id,
                                metadata: verdict,
                                versions: [],
                            })),
                        };
                    if (operation === 'driveSealMetadata') forms.push(input.signAs);
                    return (h.rpc as (o: string, i: unknown) => Promise<unknown>)(operation, input);
                }) as unknown as Rpc,
                h.api,
                { signers: async () => ({}) },
            );
            await client.open('owner');
            const folder = (await client.listFolder(ROOT)).children.find((c) => c.id === FOLDER)!;
            await client.rename(folder, 'Plans');
            expect(forms).toEqual(['resealed']);
        },
    );

    test.each([
        ['unchecked', 70, true],
        ['newer-app', 70, true],
        ['unchecked', 64, false],
        ['bad-signature', 70, false],
    ] as const)(
        'a record that reads as %s, of %i bytes: whether its rename and its copy are refused is %s',
        async (verdict, length, refused) => {
            const h = harness();
            // It has nothing of whoever is named, which is an answer.
            Object.assign(h.api, { writers: async () => ({ people: [] }) });
            const forms: unknown[] = [];
            const client = createDriveClient(
                (async (operation: string, input: Record<string, unknown>) => {
                    if (operation === 'driveVerify')
                        return {
                            nodes: (input.nodes as { id: string }[]).map(({ id }) => ({
                                id,
                                metadata: verdict,
                                versions: [],
                            })),
                        };
                    if (operation === 'driveSealMetadata') forms.push(input.signAs);
                    if (operation === 'driveCreateNodes')
                        for (const each of input.nodes as { signAs?: unknown }[])
                            forms.push(each.signAs);
                    return (h.rpc as (o: string, i: unknown) => Promise<unknown>)(operation, input);
                }) as unknown as Rpc,
                h.api,
                { signers: async () => ({}) },
            );
            await client.open('owner');
            const { children } = await client.listFolder(ROOT);
            const signed = {
                metadataSigner: { id: 'sam', name: 'Sam', email: 'sam@example.com' },
                metadataSignature: Buffer.alloc(length, 1).toString('base64url'),
            };
            const folder = { ...children.find(({ id }) => id === FOLDER)!, ...signed };
            const dest = children.find(({ id }) => id === DEST)!;
            const said = 'couldn’t check who wrote this';
            const asks = [
                () => client.rename(folder, 'Plans'),
                () => client.copyTree(folder, dest, 'Plans copy'),
            ];
            for (const ask of asks) {
                forms.length = 0;
                if (refused) await expect(ask()).rejects.toThrow(said);
                else await ask();
                expect(forms[0]).toBe(refused ? undefined : 'resealed');
            }
        },
    );

    test('a photo’s record the check itself can’t settle is signed as re-sealed; in a family, only once the member list is loaded', async () => {
        const h = harness();
        const forms: unknown[] = [];
        let loaded = false;
        const client = createDriveClient(
            (async (operation: string, input: { signAs?: unknown }) => {
                if (operation === 'driveSealMetadata') forms.push(input.signAs);
                return (h.rpc as (o: string, i: unknown) => Promise<unknown>)(operation, input);
            }) as unknown as Rpc,
            h.api,
            {
                signers: async () => ({}),
                view: async () => ({
                    workspaceId: WS,
                    changeSeq: 0,
                    grant: null,
                    root: node(ROOT, null),
                    rotation: null,
                }),
                manages: () => true,
                // As the family's check answers: unchecked for a record of its own, loaded or not.
                verify: async (_ws, nodes, sure) => {
                    if (sure && !loaded) throw new Error('No member list.');
                    return nodes.map((n) => ({
                        id: n.id,
                        metadata: 'unchecked' as const,
                        via: null,
                        versions: (n.versions ?? []).map(({ id }) => ({
                            id,
                            integrity: 'unchecked' as const,
                            via: null,
                        })),
                    }));
                },
            },
        );
        await client.open('member');
        const file = (await client.listFolder(FOLDER)).children.find((c) => c.id === FILE)!;
        await expect(client.sealPhotoRecord(file, 'x', NEW)).rejects.toThrow(
            'couldn’t check who wrote',
        );
        expect(forms).toEqual([]);
        loaded = true;
        expect(await client.sealPhotoRecord(file, 'x', NEW)).toMatchObject({ metadataVersion: 1 });
        expect(forms).toEqual(['resealed']);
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

    test('a copy is judged by whom this person trusts as it is sealed, not as it was asked for', async () => {
        const h = harness();
        let trusted: Record<string, unknown> = { sam: { current: 'sams-key', retired: [] } };
        let hold!: () => void;
        let waiting = false;
        const judgedBy: unknown[] = [];
        const named: unknown[] = [];
        const client = createDriveClient(
            (async (operation: string, input: { signers?: unknown }) => {
                if (operation === 'driveCopyFile') judgedBy.push(input.signers);
                return (h.rpc as (o: string, i: unknown) => Promise<unknown>)(operation, input);
            }) as unknown as Rpc,
            h.api,
            {
                signers: async () => trusted as never,
                rotationTrust: async (_judging, records) => {
                    named.push(records?.map(({ kind, id }) => [kind, id]));
                    waiting = true;
                    await new Promise<void>((resolve) => (hold = resolve));
                    return { groupId: 'family', staged: null, writers: [] };
                },
            },
        );
        await client.open('owner');
        const top = await client.listFolder(ROOT);
        const file = (await client.listFolder(FOLDER)).children.find((c) => c.id === FILE)!;
        const copying = client.copyFile(
            file,
            top.children.find((c) => c.id === DEST)!,
            'copy',
        );
        await vi.waitFor(() => expect(waiting).toBe(true));
        // Sam is removed while the copy still waits; what he wrote must not be signed as one's own.
        trusted = {};
        hold();
        await copying;
        expect(judgedBy).toEqual([{}]);
        // By both of the file's records, for whose writers' keys to ask.
        expect(named).toEqual([
            [
                ['node', FILE],
                ['version', `${FILE}-v`],
            ],
        ]);
    });

    test('a folder isn’t copied while who named it can’t be checked: nothing is made', async () => {
        const h = harness();
        let reachable = true;
        const made: unknown[] = [];
        const client = createDriveClient(
            (async (operation: string, input: { nodes: { signAs: unknown }[] }) => {
                if (operation === 'driveCreateNodes') made.push(input.nodes[0]!.signAs);
                return (h.rpc as (o: string, i: unknown) => Promise<unknown>)(operation, input);
            }) as unknown as Rpc,
            h.api,
            {
                signers: async () => {
                    if (!reachable) throw new Error('Try again.');
                    return {};
                },
            },
        );
        await client.open('owner');
        const top = await client.listFolder(ROOT);
        const at = (id: string) => top.children.find((c) => c.id === id)!;
        reachable = false;
        await expect(client.copyTree(at(FOLDER), at(DEST), 'Plans copy')).rejects.toThrow(
            'couldn’t check who wrote',
        );
        expect(made).toEqual([]);
        reachable = true;
        await client.copyTree(at(FOLDER), at(DEST), 'Plans copy');
        expect(made).toEqual(['ordinary', 'ordinary']);
    });

    test('a copied folder’s names are signed by who is trusted as each is made, not by the verdict it was listed with', async () => {
        const h = harness();
        let verdict = 'verified';
        const signed: [string, unknown][] = [];
        const client = createDriveClient(
            (async (operation: string, input: Record<string, unknown>) => {
                if (operation === 'driveVerify')
                    return {
                        nodes: (input.nodes as { id: string; versions: { id: string }[] }[]).map(
                            (n) => ({ id: n.id, metadata: verdict, versions: [] }),
                        ),
                    };
                if (operation === 'driveCreateNodes') {
                    const [made] = input.nodes as { metadata: { name: string }; signAs: unknown }[];
                    signed.push([made!.metadata.name, made!.signAs]);
                }
                return (h.rpc as (o: string, i: unknown) => Promise<unknown>)(operation, input);
            }) as unknown as Rpc,
            h.api,
            { signers: async () => ({}) },
        );
        await client.open('owner');
        const top = await client.listFolder(ROOT);
        const at = (id: string) => top.children.find((c) => c.id === id)!;
        // Who named these is removed after they were listed, as the first copy's number is asked for.
        const allocate = h.api.allocateEpochs.bind(h.api);
        h.api.allocateEpochs = async (ws, count) => {
            verdict = 'unknown-signer';
            return allocate(ws, count);
        };
        await client.copyTree(at(FOLDER), at(DEST), 'Plans copy');
        expect(signed).toEqual([
            ['Plans copy', 'resealed'],
            [INNER, 'resealed'],
        ]);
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

describe('an album’s cover', () => {
    const PHOTO = 'a0000000-0000-4000-8000-000000000001';
    const attributesOf = (sealed: { metadata: unknown }[]) =>
        sealed.map(({ metadata }) => (metadata as { attributes: unknown }).attributes);
    const before = ATTRIBUTES[FOLDER]!;
    afterEach(() => void (ATTRIBUTES[FOLDER] = before));

    test('is chosen without the album rising in Recent, and keeps all else it says', async () => {
        const { client, folder, sealed, api } = await opened();
        const rename = vi.spyOn(api, 'rename');
        await client.chooseCover(folder, PHOTO);
        expect(sealed).toMatchObject([{ id: FOLDER, metadata: { name: FOLDER, size: 3 } }]);
        expect(attributesOf(sealed)).toEqual([
            { colour: 'blue', cover: PHOTO, 'zz-unknown': 'from a newer client' },
        ]);
        expect(rename.mock.calls.map(([, , input]) => input.quiet)).toEqual([true]);
    });

    /* Fails if the first choice wins, or if what the other did is written over with what was read before. */
    test('goes over an album somebody changed meanwhile, their colour kept', async () => {
        const { client, folder, sealed, api } = await opened();
        const before = { ...api };
        api.rename = async () => {
            Object.assign(api, before);
            ATTRIBUTES[FOLDER] = { colour: 'red', cover: PHOTO.replace(/1$/, '9') };
            throw new DriveApiError('Changed.', 'stale', 409);
        };
        await client.chooseCover(folder, PHOTO);
        expect(attributesOf(sealed).at(-1)).toEqual({ colour: 'red', cover: PHOTO });
    });

    /* Fails if the cover an album's copy starts with goes over what somebody chose for the copy meanwhile. */
    test('that nobody chose never goes over one somebody did', async () => {
        const { client, folder, sealed, api } = await opened();
        const theirs = PHOTO.replace(/1$/, '9');
        const before = { ...api };
        api.rename = async () => {
            Object.assign(api, before);
            ATTRIBUTES[FOLDER] = { colour: 'red', cover: theirs };
            throw new DriveApiError('Changed.', 'stale', 409);
        };
        const rename = vi.spyOn(before, 'rename');
        const now = await client.chooseCover(folder, PHOTO, { unlessChosen: true });
        expect(now.metadata!.attributes).toEqual({ colour: 'red', cover: theirs });
        expect(rename).not.toHaveBeenCalled();
        expect(sealed).toHaveLength(1);
        // With none there it is chosen, over a name or colour that changed.
        ATTRIBUTES[FOLDER] = { colour: 'red' };
        await client.chooseCover(folder, PHOTO, { unlessChosen: true });
        expect(rename).toHaveBeenCalledTimes(1);
    });

    test('is refused where the album didn’t open, whose name would be lost', async () => {
        const { client, folder, sealed } = await opened();
        await expect(client.chooseCover({ ...folder, metadata: null }, PHOTO)).rejects.toThrow(
            'could not be opened',
        );
        expect(sealed).toEqual([]);
    });

    /* Fails if the copy keeps the id of the first album's photo, which isn't in it. */
    test('is the same photo’s in a copy of the album', async () => {
        const { client, dest, sealed } = await opened();
        const file = tree[FOLDER]![1]!;
        file.id = PHOTO;
        ATTRIBUTES[FOLDER] = { album: '1', cover: PHOTO };
        try {
            const { folder } = await client.listFolder(FOLDER);
            await client.copyTree(folder, dest, 'Lake again');
        } finally {
            file.id = FILE;
        }
        const copied = sealed.find(({ operation }) => operation === 'driveCopyFile')!.id;
        const album = sealed.find(({ operation }) => operation === 'driveCreateNodes')!;
        expect(album.metadata).toMatchObject({ attributes: { album: '1' } });
        expect(attributesOf([album])[0]).not.toHaveProperty('cover');
        const chosen = sealed.at(-1)!;
        expect(chosen).toMatchObject({ operation: 'driveSealMetadata', id: album.id });
        expect(copied).not.toBe(PHOTO);
        expect(attributesOf([chosen])).toEqual([{ album: '1', cover: copied }]);
    });
});

/* Whoever can open the folder: the copy points at the file that is stored already, and sharing never makes another. */
test('a copy into a folder that others can open makes no new object, and no bytes are asked for', async () => {
    const h = harness();
    const asked: string[] = [];
    const copies: object[] = [];
    const shares = [{ id: 'share', grantee: { id: 'outside' } }];
    const api = new Proxy(h.api, {
        get(target, name: keyof DriveApi) {
            const real = { ...target, nodeShares: async () => ({ shares }) }[name] as unknown;
            if (typeof real !== 'function') return undefined;
            return (...input: unknown[]) => {
                asked.push(name);
                if (name === 'copy') copies.push(input[2] as object);
                return (real as (...input: unknown[]) => unknown)(...input);
            };
        },
    });
    const client = createDriveClient(h.rpc, api, { signers: async () => ({}) });
    await client.open('owner');
    const dest = (await client.listFolder(ROOT)).children.find((child) => child.id === DEST)!;
    const file = (await client.listFolder(FOLDER)).children.find((child) => child.id === FILE)!;
    ATTRIBUTES[DEST] = { album: '1' };
    asked.length = 0;
    try {
        await client.copyTree(file, dest, 'Again.jpg');
    } finally {
        delete ATTRIBUTES[DEST];
    }
    expect(asked.filter((name) => name !== 'workspace')).toEqual(['allocateEpochs', 'copy']);
    // The version it copies says which object: the request names none, and brings its own key's envelope.
    expect(copies).toMatchObject([{ sourceVersionId: `${FILE}-v`, contentKeyEnvelope: 'c' }]);
    expect(JSON.stringify(copies)).not.toMatch(/object/i);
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
            /different item\. Refresh to see what was saved/,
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

test('a folder’s copy that waits for room ends at Cancel, and sends nothing after it', async () => {
    const h = await opened();
    let asked = 0;
    h.api.copy = async () => {
        // A second, then a quarter of an hour.
        const retryInSeconds = ++asked === 1 ? 1 : 900;
        throw new DriveApiError('Making room.', 'unavailable', 503, { retryInSeconds });
    };
    const [said, cancelled] = [[] as boolean[], new AbortController()];
    const wait = { making: (now: boolean) => void said.push(now), signal: cancelled.signal };
    const ended = h.client
        .copyTree(h.folder, h.dest, 'Plans copy', undefined, undefined, wait)
        .then(
            () => 'copied',
            (error: Error) => error.name,
        );
    // Asked again after its second, so it does wait.
    await vi.waitFor(() => expect(asked).toBe(2), 5_000);
    cancelled.abort();
    expect(await ended).toBe('RoomWaitEnded');
    expect(said).toEqual([true, false]);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(asked).toBe(2);
});

test('a folder that Cancel is pressed for while it is sealed is not made, nor is more looked through', async () => {
    const cancelled = new AbortController();
    // The last thing it does with a folder before it is sent.
    const h = await opened((operation) => operation === 'driveCreateNodes' && cancelled.abort());
    const wait = { making: () => {}, signal: cancelled.signal };
    const made: string[] = [];
    const create = h.api.createFolders.bind(h.api);
    h.api.createFolders = async (...of) => {
        made.push(...of[1].map(({ id }) => id));
        return create(...of);
    };
    await expect(
        h.client.copyTree(h.folder, h.dest, 'Plans copy', undefined, undefined, wait),
    ).rejects.toThrow('Cancelled.');
    expect(made).toEqual([]);

    const listed: string[] = [];
    const children = h.api.children.bind(h.api);
    h.api.children = async (...of) => (listed.push(of[1]), children(...of));
    await expect(
        h.client.checkAhead([h.folder], undefined, () => cancelled.signal.throwIfAborted()),
    ).rejects.toThrow();
    expect(listed).toEqual([]);
});

test('Cancel pressed while a file is let in keeps the next one out', async () => {
    const h = await opened();
    const { api } = h;
    const [listed, copy] = [api.children.bind(api), api.copy.bind(api)];
    h.api.children = async (...of) => {
        const listing = await listed(...of);
        const files = [node(FILE, FOLDER, 'file'), node(NEXT_FILE, FOLDER, 'file')];
        return of[1] === FOLDER ? { ...listing, children: files } : listing;
    };
    const cancelled = new AbortController();
    const asked: string[] = [];
    h.api.copy = async (...of) => {
        if (asked.push(of[1]) === 1)
            throw new DriveApiError('Making room.', 'unavailable', 503, { retryInSeconds: 1 });
        cancelled.abort();
        return copy(...of);
    };
    const wait = { making: () => {}, signal: cancelled.signal };
    const went: number[] = [];
    await expect(
        h.client.copyTree(
            h.folder,
            h.dest,
            'Plans copy',
            (done) => went.push(done),
            undefined,
            wait,
        ),
    ).rejects.toThrow('Cancelled.');
    expect(asked).toEqual([FILE, FILE]);
    expect(went).toEqual([1, 2]);
});

test('what may no longer go after a wait is not sent again', async () => {
    const h = await opened();
    let asked = 0;
    h.api.copy = async () => {
        asked++;
        throw new DriveApiError('Making room.', 'unavailable', 503, { retryInSeconds: 1 });
    };
    let looks = 0;
    const wait = {
        making: () => {},
        signal: new AbortController().signal,
        // Somebody was let into the album while it waited for the second time.
        still: async () => {
            if (++looks === 2) throw new Error('Who can see them has changed.');
        },
    };
    await expect(
        h.client.copyTree(h.folder, h.dest, 'Plans copy', undefined, undefined, wait),
    ).rejects.toThrow('Who can see them has changed.');
    expect([asked, looks]).toEqual([2, 2]);
});

test('Cancel ends a wait whose look at whether it may go on gets no answer', async () => {
    const h = await opened();
    h.api.copy = async () => {
        throw new DriveApiError('Making room.', 'unavailable', 503, { retryInSeconds: 1 });
    };
    const cancelled = new AbortController();
    const { promise, reject: failsLate } = Promise.withResolvers<void>();
    const wait = {
        making: () => {},
        signal: cancelled.signal,
        still: () => {
            setTimeout(() => cancelled.abort());
            return promise;
        },
    };
    await expect(
        h.client.copyTree(h.folder, h.dest, 'Plans copy', undefined, undefined, wait),
    ).rejects.toThrow('Cancelled.');
    failsLate(new Error('No connection.'));
});
