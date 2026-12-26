import { expect, test } from 'vitest';
import type { DriveApi, NodeView } from './api';
import { createDriveClient, type Rpc, type TrustedGranter } from './client';
import { createMemoryMirror } from './mirror';

/*
 * A folder Maya shares, after she changed its key (she stopped sharing it with someone else). Its
 * top opens here only by the share's own envelope, sealed again to this account, since nothing above
 * it is this account's to open it with. The fake worker keeps keys as the real one does: what a
 * share opened, at its epoch, and what opens under a key it holds.
 */

const MINE = 'mine';
const MAYAS = 'mayas';

const node = (
    id: string,
    parentId: string | null,
    keyEpoch: number,
    parentKeyEpoch: number,
    workspaceId = MAYAS,
) =>
    ({
        id,
        workspaceId,
        parentId,
        kind: 'folder',
        keyEpoch,
        parentKeyEpoch,
        keyEnvelope: 'ke',
        prevKeyEnvelope: null,
        prevKeyEpoch: null,
        prevParentKeyEpoch: null,
        metadataVersion: 1,
        metadataEnvelope: 'me',
        currentVersion: null,
        trashedAt: null,
        changeSeq: null,
        createdAt: '',
        updatedAt: '',
        envelopeSuite: 1,
        metadataSigner: null,
        metadataSignature: null,
    }) as NodeView;

test('someone else’s folder opens again after its owner changed the key', async () => {
    let epoch = 1;
    const held = new Map<string, number>([[MINE, 1]]);
    let mounts = 0;
    const top = () => node('top', 'above', epoch, 1);
    const api = {
        workspace: async () => ({
            workspaceId: MINE,
            grant: { workspaceKeyVersion: 1 },
            root: node('root', null, 1, 1, MINE),
            changeSeq: 0,
        }),
        sharedWithMe: async () => {
            mounts++;
            return {
                shares: [
                    {
                        id: 'share',
                        workspaceId: MAYAS,
                        role: 'editor',
                        keyEpoch: epoch,
                        shareEnvelope: 'env',
                        prevShareEnvelope: null,
                        prevKeyEpoch: null,
                        createdAt: '',
                        cursor: '',
                        granter: { id: 'maya', name: 'Maya', email: 'maya@example.com' },
                        node: top(),
                        family: null,
                    },
                ],
            };
        },
        children: async () => ({
            folder: top(),
            ancestors: [],
            children: [node('inner', 'top', 1, epoch)],
            nextCursor: null,
        }),
    } as unknown as DriveApi;
    const rpc = (async (operation: string, input: Record<string, unknown>) => {
        switch (operation) {
            case 'driveOpenWorkspace':
                return {};
            case 'driveOpenShare':
                held.set(input.nodeId as string, input.keyEpoch as number);
                return { opened: true };
            case 'driveOpenNodes':
                return {
                    nodes: (input.nodes as ReturnType<typeof node>[]).map((each) => {
                        const open =
                            held.get(each.id) === each.keyEpoch ||
                            held.get(each.parentId!) === each.parentKeyEpoch;
                        if (!open)
                            return { id: each.id, error: 'Open the containing folder first.' };
                        held.set(each.id, each.keyEpoch);
                        return { id: each.id, metadata: { name: each.id } };
                    }),
                };
            case 'driveVerify':
                return { nodes: [] };
            default:
                throw new Error(`unexpected ${operation}`);
        }
    }) as unknown as Rpc;
    const client = createDriveClient(rpc, api, {
        trustGranters: async (asked) =>
            asked.map(() => ({
                keys: { keyVersion: 1, signingPublicKey: 'ed', mlDsaPublicKey: 'ml' },
            })),
        signers: async () => ({}),
    });
    await client.open('sam');
    await client.mountShares();
    const names = async () => {
        const { folder, children } = await client.listFolder('top');
        return [folder, ...children].map(({ name, openError }) => [name, openError]);
    };
    const opened = [
        ['top', null],
        ['inner', null],
    ];
    expect(await names()).toEqual(opened);
    // Listed again with nothing changed: the shares are not asked for each time.
    await names();
    expect(mounts).toBe(1);
    epoch = 2;
    expect(await names()).toEqual(opened);
});

/*
 * One listing with shares from several people. Judging who made them happens under a lock the whole
 * account waits for, so it is asked for everybody at once and over before any share is opened.
 */
test('the people of a listing are judged at once, before any share is opened, each on their own', async () => {
    const steps: string[] = [];
    const share = (id: string, granter: string, sharedBy: string | null) => ({
        id,
        workspaceId: MAYAS,
        role: 'viewer',
        keyEpoch: 1,
        shareEnvelope: 'env',
        prevShareEnvelope: null,
        prevKeyEpoch: null,
        createdAt: '',
        cursor: '',
        granter: { id: granter, name: granter, email: `${granter}@example.com` },
        node: node(id, 'above', 1, 1),
        family: sharedBy && {
            name: 'Home',
            record: {},
            sharedBy: { id: sharedBy, name: sharedBy },
        },
    });
    const api = {
        workspace: async () => ({
            workspaceId: MINE,
            grant: { workspaceKeyVersion: 1 },
            root: node('root', null, 1, 1, MINE),
            changeSeq: 0,
        }),
        sharedWithMe: async () => ({
            shares: [
                share('refused', 'changed', 'maker-of-refused'),
                share('plain', 'maya', null),
                share('family', 'jonas', 'maker'),
            ],
        }),
    } as unknown as DriveApi;
    const rpc = (async (operation: string, input: Record<string, unknown>) => {
        switch (operation) {
            case 'driveOpenShare':
                steps.push(
                    `open ${input.nodeId as string} under ${input.granterSigningPublicKey as string} ${input.granterKeyVersion as number} and ${input.granterUpgrade as string}`,
                );
                return { opened: true };
            case 'driveOpenNodes':
                return {
                    nodes: (input.nodes as { id: string }[]).map(({ id }) => ({
                        id,
                        metadata: { name: id },
                    })),
                };
            case 'familyShareRecordCheck': {
                const { signingPublicKey, upgrade } = input.sharer as Record<string, string>;
                steps.push(`check the record under ${signingPublicKey} and ${upgrade}`);
                return { verified: true };
            }
            case 'driveVerify':
                return { nodes: [] };
            default:
                return {};
        }
    }) as unknown as Rpc;
    const client = createDriveClient(rpc, api, {
        trustGranters: async (asked) => {
            const names = asked.map(({ granter }) => granter.id);
            steps.push(`judge ${names.join(', ')}`);
            await new Promise((resolve) => setTimeout(resolve));
            steps.push('judged');
            return names.map((name) =>
                name === 'changed'
                    ? { error: new Error('Their keys changed.') }
                    : {
                          keys: {
                              keyVersion: 3,
                              signingPublicKey: `${name}’s key`,
                              mlDsaPublicKey: 'ml',
                              upgrade: `${name}’s link` as unknown as TrustedGranter['upgrade'],
                          },
                      },
            );
        },
        signers: async () => ({}),
    });
    await client.open('sam');
    const mounts = await client.mountShares();
    expect(mounts.map(({ id, error }) => [id, error])).toEqual([
        ['refused', 'Their keys changed.'],
        ['plain', null],
        ['family', null],
    ]);
    expect(mounts.map(({ fromFamily }) => fromFamily?.verified ?? null)).toEqual([
        false,
        null,
        true,
    ]);
    // Looking at who made a family's share may add them: never for one that did not open.
    expect(steps).toEqual([
        'judge changed, maya, jonas',
        'judged',
        'open plain under maya’s key 3 and maya’s link',
        'open family under jonas’s key 3 and jonas’s link',
        'judge maker',
        'judged',
        'check the record under maker’s key and maker’s link',
    ]);
});

/*
 * What this person shares out: `tops` in the root, one shared item in each, and the server's answers
 * counted. The device's copy holds the whole tree when `kept`.
 */
async function sharingOut({ tops, kept }: { tops: string[]; kept: boolean }) {
    const at = (id: string, parentId: string | null, changeSeq = 1) => ({
        ...node(id, parentId, 1, 1, MINE),
        changeSeq,
    });
    const rows = new Map(
        [at('root', null), ...tops.flatMap((top) => [at(top, 'root'), at(`in ${top}`, top)])].map(
            (row) => [row.id, row],
        ),
    );
    const names = new Map<string, string>();
    const asked: string[] = [];
    const opened: string[] = [];
    const held = new Set<string>();
    let out = 0;
    let most = 0;
    let shared = tops.map((top) => rows.get(`in ${top}`)!);
    const api = {
        workspace: async () => ({
            workspaceId: MINE,
            grant: { workspaceKeyVersion: 1 },
            root: rows.get('root'),
            changeSeq: 1,
        }),
        changes: async () => ({
            changes: [...rows.values()].map((row) => ({ kind: 'node', changeSeq: 1, node: row })),
            nextCursor: 1,
            hasMore: false,
            resync: false,
            head: 1,
            droppedThrough: 0,
        }),
        document: async () => ({ document: null }),
        sharedByMe: async () => ({
            shares: shared.map((row) => ({ id: `share of ${row.id}`, node: row })),
            links: shared.map((row) => ({ id: `link of ${row.id}`, node: row })),
        }),
        sharedWithMe: async () => {
            asked.push('sharedWithMe');
            return { shares: [] };
        },
        children: async (_ws: string, id: string) => {
            asked.push(id);
            most = Math.max(most, ++out);
            await new Promise((resolve) => setTimeout(resolve, 5));
            out--;
            return {
                folder: rows.get(id),
                ancestors: [rows.get('root')],
                children: [...rows.values()].filter((row) => row.parentId === id),
                nextCursor: null,
            };
        },
    } as unknown as DriveApi;
    const rpc = (async (operation: string, input: Record<string, unknown>) => {
        if (operation === 'driveVerify')
            return {
                nodes: (input.nodes as { id: string }[]).map(({ id }) => ({
                    id,
                    metadata: 'verified',
                    versions: [],
                })),
            };
        if (operation !== 'driveOpenNodes') return {};
        return {
            nodes: (input.nodes as { id: string; parentId: string }[]).map(({ id, parentId }) => {
                opened.push(id);
                if (parentId !== MINE && !held.has(parentId))
                    return { id, error: 'Open the containing folder first.' };
                held.add(id);
                return { id, metadata: { name: names.get(id) ?? id } };
            }),
        };
    }) as unknown as Rpc;
    const client = createDriveClient(rpc, api, {
        mirror: createMemoryMirror(),
        signers: async () => ({}),
    });
    await client.open('sam');
    if (kept) await client.buildCatalogue(MINE);
    opened.length = 0;
    asked.length = 0;
    return {
        client,
        asked,
        opened,
        most: () => most,
        rename: (id: string, name: string) => {
            names.set(id, name);
            const row = { ...rows.get(id)!, metadataVersion: 2, changeSeq: 2 };
            rows.set(id, row);
            shared = shared.map((each) => (each.id === id ? row : each));
        },
        alsoShares: (row: NodeView) => (shared = [row as (typeof shared)[number], ...shared]),
    };
}

/*
 * Shares sealed to keys this account got on another device since it was opened here: they open with
 * those, asked for once however many there are, and what opens with neither stays shut.
 */
test('shares sealed to this account’s newer keys open once it has them', async () => {
    const share = (id: string) => ({
        id,
        workspaceId: MAYAS,
        role: 'viewer',
        keyEpoch: 1,
        shareEnvelope: id,
        prevShareEnvelope: null,
        prevKeyEpoch: null,
        createdAt: '',
        cursor: '',
        granter: { id: 'maya', name: 'Maya', email: 'maya@example.com' },
        node: node(id, 'above', 1, 1),
        family: null,
    });
    const api = {
        workspace: async () => ({
            workspaceId: MINE,
            grant: { workspaceKeyVersion: 1 },
            root: node('root', null, 1, 1, MINE),
            changeSeq: 0,
        }),
        sharedWithMe: async () => ({ shares: ['old', 'new', 'damaged', 'newer'].map(share) }),
    } as unknown as DriveApi;
    const opens = new Set(['old']);
    const rpc = (async (operation: string, input: Record<string, unknown>) => {
        if (operation === 'driveOpenShare' && !opens.has(input.shareEnvelope as string)) {
            if (elsewhere) {
                inUse = 'second';
                opens.add('new');
            }
            throw new Error('This share could not be opened.');
        }
        if (operation === 'driveOpenNodes')
            return {
                nodes: (input.nodes as { id: string }[]).map(({ id }) => ({
                    id,
                    metadata: { name: id },
                })),
            };
        return operation === 'driveVerify' ? { nodes: [] } : {};
    }) as unknown as Rpc;
    let asked = 0;
    let answers = false;
    let elsewhere = false;
    let inUse = 'first';
    const client = createDriveClient(rpc, api, {
        trustGranters: async (each) =>
            each.map(() => ({
                keys: { keyVersion: 1, signingPublicKey: 'ed', mlDsaPublicKey: 'ml' },
            })),
        signers: async () => ({}),
        renewIdentity: async () => {
            asked++;
            if (!answers) throw new TypeError('Failed to fetch');
            if (elsewhere) return false;
            opens.add('new').add('newer');
            return true;
        },
        identityInUse: () => inUse,
    });
    await client.open('sam');
    const shut = async () =>
        (await client.mountShares(true)).flatMap(({ id, error }) => (error ? [id] : []));
    // No answer shuts only what doesn't open, and the next listing asks again.
    expect(await shut()).toEqual(['new', 'damaged', 'newer']);
    expect(asked).toBe(1);
    answers = true;
    expect(await shut()).toEqual(['damaged']);
    expect(asked).toBe(2);
    // Something else here opened the newer keys while one didn't open: there is no news to ask for.
    opens.delete('new');
    elsewhere = true;
    expect(await shut()).toEqual(['damaged']);
});

test('what I share is named from the device, and only a row changed since is opened again', async () => {
    const { client, asked, opened, rename } = await sharingOut({
        tops: ['Trips', 'Home'],
        kept: true,
    });
    const names = async () => (await client.mySharing()).shares.map(({ node }) => node.name);
    expect(await names()).toEqual(['in Trips', 'in Home']);
    expect(asked).toEqual([]);
    expect(opened).toEqual([]);
    rename('in Home', 'Keys');
    expect(await names()).toEqual(['in Trips', 'Keys']);
    expect(opened).toEqual(['in Home']);
});

test('folders the device has not opened are asked for side by side, each once', async () => {
    const tops = ['a', 'b', 'c', 'd', 'e', 'f'];
    const { client, asked, most, alsoShares } = await sharingOut({ tops, kept: false });
    alsoShares(node('second in a', 'a', 1, 1, MINE));
    const { shares, links } = await client.mySharing();
    expect(shares.map(({ node }) => node.openError)).toEqual(Array(7).fill(null));
    expect(links.map(({ node }) => node.name)).toEqual(shares.map(({ node }) => node.name));
    expect([...asked].sort()).toEqual(tops);
    expect(most()).toBe(4);
});

test('an item of a family folder is left to that folder’s client: nothing is asked for it here', async () => {
    const { client, asked, alsoShares } = await sharingOut({ tops: ['a'], kept: true });
    alsoShares(node('photo', 'album', 1, 1, 'family-ws'));
    const { shares } = await client.mySharing();
    expect(shares.map(({ node }) => [node.name, node.openError === null])).toEqual([
        ['Shared folder', false],
        ['in a', true],
    ]);
    expect(asked).toEqual([]);
});
