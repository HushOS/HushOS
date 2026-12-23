import 'fake-indexeddb/auto';
import { deleteDB, openDB } from 'idb';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
    DriveApiError,
    type ChangeFeed,
    type DriveApi,
    type NodeChange,
    type NodeView,
    type WorkspaceView,
} from './api';
import { createDriveClient, type DriveNode, type Rpc } from './client';
import { createIndexedDbMirror, createMemoryMirror, type TreeMirror } from './mirror';
import { CHUNK, fakeFile, harness, node as transferNode } from './transfers.harness';
import {
    createWriteGate,
    DRIVE_CLOSED,
    NOT_CAUGHT_UP,
    ROW_UNSETTLED,
    STILL_CATCHING_UP,
    type WriteGate,
} from './write-gate';
import { integrityIssues, PENDING, shownIntegrity } from './trust';

/*
 * Recent, search and tags answer from the catalogue each tab keeps in memory,
 * filled from the change feed through the tree mirror every tab of the device
 * shares. What the feed says is gone must leave every tab's answers: a purged
 * folder with everything that was inside it, before the server's background
 * fan-out tombstones the contents, and a change another tab happened to pull
 * first.
 */

const WS = 'ws';

afterEach(() => {
    opening = null;
});

/* The server's side of the feed: state, not a log, as listChanges serves it. */
function server() {
    let seq = 0;
    /* The newest tombstone the server has since dropped (workspaces.tombstones_dropped_through). */
    let dropped = 0;
    const rows = new Map<string, { node: NodeView; purged: boolean }>();
    const api = {
        changes: async (_ws: string, since: number, limit = 200): Promise<ChangeFeed> => {
            const page = [...rows.values()]
                .filter((row) => row.node.changeSeq! > since)
                .sort((a, b) => a.node.changeSeq! - b.node.changeSeq!);
            const changes: NodeChange[] = page.slice(0, limit).map(({ node, purged }) =>
                purged
                    ? {
                          kind: 'tombstone',
                          changeSeq: node.changeSeq!,
                          nodeId: node.id,
                          parentId: node.parentId,
                      }
                    : { kind: 'node', changeSeq: node.changeSeq!, node },
            );
            return {
                changes,
                // The last page ends at the newest change there ever was, also one no longer there.
                nextCursor: page.length > limit ? changes.at(-1)!.changeSeq : Math.max(since, seq),
                hasMore: page.length > limit,
                resync: since > 0 && since < dropped,
                head: seq,
                droppedThrough: dropped,
            };
        },
    } as unknown as DriveApi;
    function write(id: string, parentId: string | null, patch: Partial<NodeView> = {}) {
        const previous = rows.get(id)?.node;
        const node: NodeView = {
            id,
            workspaceId: WS,
            parentId,
            kind: 'file',
            keyEpoch: 1,
            parentKeyEpoch: 1,
            keyEnvelope: 'ke',
            prevKeyEnvelope: null,
            prevKeyEpoch: null,
            prevParentKeyEpoch: null,
            metadataVersion: 1,
            metadataEnvelope: id,
            currentVersion: null,
            trashedAt: null,
            createdAt: '2026-10-20T00:00:00.000Z',
            updatedAt: `2026-10-20T00:00:${String(seq + 1).padStart(2, '0')}.000Z`,
            envelopeSuite: 1,
            metadataSigner: null,
            metadataSignature: null,
            ...previous,
            ...patch,
            changeSeq: ++seq,
        };
        rows.set(id, { node, purged: false });
    }
    return {
        api,
        rows,
        folder: (id: string, parentId: string | null) => write(id, parentId, { kind: 'folder' }),
        file: (id: string, parentId: string) => write(id, parentId),
        trash: (id: string) => write(id, rows.get(id)!.node.parentId, { trashedAt: 'now' }),
        restore: (id: string) => write(id, rows.get(id)!.node.parentId, { trashedAt: null }),
        move: (id: string, parentId: string) => write(id, parentId, { parentId }),
        rename: (id: string, name: string) =>
            write(id, rows.get(id)!.node.parentId, { metadataEnvelope: name }),
        /* A key change: the node's key moves to a later epoch. */
        rekey: (id: string) =>
            write(id, rows.get(id)!.node.parentId, { keyEpoch: rows.get(id)!.node.keyEpoch + 1 }),
        /* The node's key wrapped again under its folder's key as that now is (after a rekey). */
        rewrap: (id: string) => {
            const parentId = rows.get(id)!.node.parentId!;
            write(id, parentId, { parentKeyEpoch: rows.get(parentId)!.node.keyEpoch });
        },
        /* Delete forever: the node alone, as purgeNode does; its contents wait for the fan-out. */
        purge: (id: string) => {
            write(id, rows.get(id)!.node.parentId);
            rows.get(id)!.purged = true;
        },
        /* The tombstone's window passed: the row goes, and older cursors must start over. */
        expire: (id: string) => {
            dropped = Math.max(dropped, rows.get(id)!.node.changeSeq!);
            rows.delete(id);
        },
    };
}

/* The worker: names are the envelopes, and every writer checks out. `opening` runs first. */
let opening: (() => void) | null = null;
const rpc = (async (operation: string, input: { nodes: { metadataEnvelope: string }[] }) => {
    if (operation !== 'driveOpenNodes') throw new Error(`unexpected ${operation}`);
    opening?.();
    return {
        nodes: input.nodes.map((n) => ({
            metadata: { name: n.metadataEnvelope, mime: null, size: null, modified: null },
        })),
    };
}) as unknown as Rpc;

/*
 * A tab's own worker, as the real one: it opens a node only under a parent it opened before
 * (the workspace key for the root), and `failOnce` names nodes whose first open fails.
 */
function worker(failOnce: string[] = []) {
    const opened = new Set<string>();
    const failing = new Set(failOnce);
    return (async (
        operation: string,
        input: { nodes: { id: string; parentId: string; metadataEnvelope: string }[] },
    ) => {
        if (operation !== 'driveOpenNodes') throw new Error(`unexpected ${operation}`);
        opening?.();
        return {
            nodes: input.nodes.map((n) => {
                if ((n.parentId !== WS && !opened.has(n.parentId)) || failing.delete(n.id))
                    return { id: n.id, error: 'This item could not be opened.' };
                opened.add(n.id);
                return {
                    id: n.id,
                    metadata: { name: n.metadataEnvelope, mime: null, size: null, modified: null },
                };
            }),
        };
    }) as unknown as Rpc;
}

function tab(api: DriveApi, mirror: TreeMirror, worker: Rpc = rpc) {
    return createDriveClient(worker, api, {
        mirror,
        verify: async (_ws, nodes) =>
            nodes.map((n) => ({
                id: n.id,
                metadata: 'verified' as const,
                via: null,
                metadataRekey: null,
                versions: [],
            })),
    });
}

const recentIds = (client: ReturnType<typeof tab>) =>
    client
        .recent(50)
        .map((node) => node.id)
        .sort();

/* My files ─ Taxes (trashed) ─ Receipts ─ scan.pdf; My files ─ Taxes ─ return.pdf; My files ─ notes.md */
function drive() {
    const s = server();
    s.folder('root', null);
    s.folder('taxes', 'root');
    s.folder('receipts', 'taxes');
    s.file('scan.pdf', 'receipts');
    s.file('return.pdf', 'taxes');
    s.file('notes.md', 'root');
    s.trash('taxes');
    return s;
}

describe('deleting a folder forever', () => {
    test('takes everything inside it out of Recent, search and tags at once, and off the disk as the server empties it', async () => {
        const s = drive();
        const { mirror, cleared } = counted(createMemoryMirror());
        const client = tab(s.api, mirror);
        await client.buildCatalogue(WS);
        expect(recentIds(client)).toEqual(['notes.md']);

        s.purge('taxes');
        await client.catchUp();

        expect(recentIds(client)).toEqual(['notes.md']);
        expect(client.search('scan')).toEqual([]);
        expect(client.search('receipts')).toEqual([]);
        expect(client.localListing('receipts')).toBeNull();

        // A load before the fan-out has run: the rows still on disk are neither shown nor taken
        // for a missed page, which would pull the whole tree again.
        const reloaded = tab(s.api, mirror);
        await reloaded.buildCatalogue(WS);
        expect(cleared.count).toBe(0);
        expect(recentIds(reloaded)).toEqual(['notes.md']);
        expect(reloaded.search('scan')).toEqual([]);
        expect(reloaded.localListing('receipts')).toBeNull();

        // The fan-out, a level at a time, with another load between the two.
        s.purge('receipts');
        s.purge('return.pdf');
        await client.catchUp();
        const between = tab(s.api, mirror);
        await between.buildCatalogue(WS);
        expect(cleared.count).toBe(0);
        expect(between.search('scan')).toEqual([]);
        s.purge('scan.pdf');
        await client.catchUp();
        expect((await mirror.rows(WS)).map((row) => row.id).sort()).toEqual(['notes.md', 'root']);
    });
});

describe('what Home redraws from', () => {
    test('hears of a deletion once the catalogue has made it', async () => {
        const s = drive();
        s.trash('notes.md');
        const client = tab(s.api, createMemoryMirror());
        await client.buildCatalogue(WS);
        const heard: string[][] = [];
        client.subscribeCatalogue(() =>
            heard.push(client.search('notes').map((hit) => hit.node.id)),
        );
        s.restore('notes.md');
        await client.catchUp();
        expect(heard.at(-1)).toEqual(['notes.md']);

        // Trashed and deleted forever between two polls: the feed carries the tombstone alone.
        s.trash('notes.md');
        s.purge('notes.md');
        await client.catchUp();
        expect(heard.at(-1)).toEqual([]);
    });
});

describe('two tabs of one person', () => {
    test('a change the other tab pulled first still reaches this tab’s Recent and search', async () => {
        const s = drive();
        const mirror = createMemoryMirror();
        const first = tab(s.api, mirror);
        const second = tab(s.api, mirror);
        await first.buildCatalogue(WS);
        await second.buildCatalogue(WS);

        s.trash('notes.md');
        s.file('budget.xlsx', 'root');
        await first.catchUp();
        await second.catchUp();

        expect(recentIds(first)).toEqual(['budget.xlsx']);
        expect(recentIds(second)).toEqual(['budget.xlsx']);
        expect(second.search('notes')).toEqual([]);
    });
});

describe('checking writers again', () => {
    test('a check still running when an item leaves never brings it back, with or without its mark', async () => {
        const s = drive();
        s.file('lease.pdf', 'root');
        // The next check waits for `release`, then calls every writer unknown.
        let gate: Promise<void> | null = null;
        let release!: () => void;
        const client = createDriveClient(rpc, s.api, {
            mirror: createMemoryMirror(),
            verify: async (_ws, nodes) => {
                const held = gate;
                gate = null;
                if (held) await held;
                return nodes.map((n) => ({
                    id: n.id,
                    metadata: held ? ('unknown-signer' as const) : ('verified' as const),
                    via: null,
                    metadataRekey: null,
                    versions: [],
                }));
            },
        });
        await client.buildCatalogue(WS);
        expect(recentIds(client)).toEqual(['lease.pdf', 'notes.md']);

        gate = new Promise((resolve) => (release = resolve));
        const checking = client.recheckIntegrity();
        // Meanwhile another device trashes one and deletes the other forever.
        s.trash('notes.md');
        s.trash('lease.pdf');
        s.purge('lease.pdf');
        await client.catchUp();
        release();
        await checking;

        expect(recentIds(client)).toEqual([]);
        expect(client.search('notes')).toEqual([]);
        expect(client.search('lease')).toEqual([]);
    });

    test('what the tree and the feed bring is checked while a link to the same drive is open', async () => {
        const s = drive();
        const client = createDriveClient(rpc, s.api, {
            mirror: createMemoryMirror(),
            viaLink: () => 'a-link',
            verify: allVerified,
        });
        await client.buildCatalogue(WS);
        s.file('lease.pdf', 'root');
        await client.catchUp();
        const rows = client.recent(50);
        expect(rows).toHaveLength(2);
        for (const { id, integrity } of rows)
            expect(integrity, id).toMatchObject({ metadata: 'verified' });
    });
});

describe('rows a later launch may draw before its own check (a family folder)', () => {
    function family(s: ReturnType<typeof server>, mirror: TreeMirror, confirms: () => boolean) {
        return createDriveClient(rpc, s.api, { mirror, confirms, verify: async () => [] });
    }
    test('are a pull’s that began with the family checked and still was at the head', async () => {
        const s = drive();
        const mirror = createMemoryMirror();
        let checked = false;
        const client = family(s, mirror, () => checked);
        // Pulled before the family was checked: a later launch waits for its check.
        await client.buildCatalogue(WS);
        expect(await mirror.confirmed(WS)).toBeNull();
        checked = true;
        s.file('lease.pdf', 'root');
        await client.catchUp();
        expect((await mirror.confirmed(WS))!.map((row) => row.id)).toContain('lease.pdf');

        // Refused while the pull was out (removed from the family): what it brought is kept from a launch.
        s.file('secret.pdf', 'root');
        const changes = s.api.changes.bind(s.api);
        s.api.changes = async (...args) => {
            const page = await changes(...args);
            checked = false;
            return page;
        };
        await client.catchUp();
        expect((await mirror.rows(WS)).map((row) => row.id)).toContain('secret.pdf');
        expect(await mirror.confirmed(WS)).toBeNull();
        // Checked again only while the next one is out: that one began unchecked.
        s.api.changes = async (...args) => {
            const page = await changes(...args);
            checked = true;
            return page;
        };
        s.file('later.pdf', 'root');
        await client.catchUp();
        expect(await mirror.confirmed(WS)).toBeNull();
    });
});

describe('a tab that slept past the tombstones', () => {
    test('starts over rather than keep what was deleted while it slept', async () => {
        const s = drive();
        const mirror = createMemoryMirror();
        const client = tab(s.api, mirror);
        await client.buildCatalogue(WS);
        expect(recentIds(client)).toEqual(['notes.md']);

        // Trashed, deleted forever, and the tombstone itself expired: no change names it any more.
        s.trash('notes.md');
        s.purge('notes.md');
        s.expire('notes.md');
        s.file('budget.xlsx', 'root');
        await client.catchUp();

        expect(recentIds(client)).toEqual(['budget.xlsx']);
        expect(client.search('notes')).toEqual([]);
        expect((await mirror.rows(WS)).map((row) => row.id)).not.toContain('notes.md');
    });
});

test('the feed says that something waits for a look, whether a move or a key change left it', async () => {
    const s = drive();
    const changes = s.api.changes.bind(s.api);
    let says: object = {};
    s.api.changes = async (...ask) => ({ ...(await changes(...ask)), head: 9, ...says });
    const told: unknown[] = [];
    const client = createDriveClient(worker(), s.api, {
        mirror: createMemoryMirror(),
        verify: async () => [],
        onKept: (_, said) => told.push(said),
    });
    await client.buildCatalogue(WS);
    told.length = 0;
    for (const said of [
        { kept: false, replaced: false },
        { kept: true },
        { kept: false, replaced: true },
    ]) {
        says = said;
        await client.catchUp();
    }
    expect(told).toEqual([
        { waiting: false, replaced: false, head: 9 },
        { waiting: true, replaced: false, head: 9 },
        { waiting: true, replaced: true, head: 9 },
    ]);
});

/*
 * Signing out, or a family gone from this device, deletes a mirror's database, whichever tab it
 * happens in; a tab that never heard of it still has the answer to its last request on the way.
 */
describe('a page still on its way when the mirror was wiped', () => {
    /*
     * A tab whose first page is held at the server, asked for and not answered. `signedIn`: the
     * sign-out never reached the server, which goes on answering.
     */
    async function asking(name: string, { signedIn = false } = {}) {
        const s = drive();
        const changes = s.api.changes.bind(s.api);
        let answer!: () => void;
        const held = new Promise<void>((resolve) => (answer = resolve));
        let asked!: () => void;
        const onItsWay = new Promise<void>((resolve) => (asked = resolve));
        let first = true;
        s.api.changes = async (ws, since, limit) => {
            // The session ended with the sign-out: only what was asked for before it is answered.
            if (!first && !signedIn) throw new DriveApiError('Sign in again.', 'forbidden', 401);
            first = false;
            const page = await changes(ws, since, limit);
            asked();
            await held;
            return page;
        };
        const building = tab(s.api, createIndexedDbMirror(name)).buildCatalogue(WS);
        await onItsWay;
        return { answer, building };
    }

    test('writes nothing of the account back', async () => {
        const name = `mirror-${Math.random()}`;
        const late = await asking(name);
        await deleteDB(name);
        late.answer();
        await late.building;
        const after = createIndexedDbMirror(name);
        expect(await after.rows(WS)).toEqual([]);
        expect(await after.workspaces()).toEqual([]);
    });

    test('never starts over into the mirror made since, though the server still answers', async () => {
        const name = `mirror-${Math.random()}`;
        const late = await asking(name, { signedIn: true });
        await deleteDB(name);
        late.answer();
        await late.building;
        expect((await indexedDB.databases()).map((db) => db.name)).not.toContain(name);
    });

    test('adds nothing beside the tree of whoever signed in since', async () => {
        const name = `mirror-${Math.random()}`;
        const late = await asking(name);
        await deleteDB(name);
        const next = createIndexedDbMirror(name);
        await next.database();
        const theirs = { id: 'theirs', workspaceId: 'ws-next', parentId: null, kind: 'folder' };
        await next.apply(
            'ws-next',
            0,
            [{ kind: 'node', changeSeq: 1, node: theirs as NodeView }],
            1,
        );
        late.answer();
        await late.building;
        expect(await next.rows(WS)).toEqual([]);
        expect(await next.workspaces()).toEqual(['ws-next']);
        expect((await next.rows('ws-next')).map((row) => row.id)).toEqual(['theirs']);
    });
});

/* Counts how often the device's mirror is started over. */
function counted(mirror: TreeMirror) {
    const cleared = { count: 0 };
    return {
        cleared,
        mirror: {
            ...mirror,
            clear: (workspaceId?: string) => {
                cleared.count++;
                return mirror.clear(workspaceId);
            },
        } satisfies TreeMirror,
    };
}

describe('pulls that overlap', () => {
    test('another tab clearing the mirror while this one pulls leaves nothing missing from it', async () => {
        const s = drive();
        const mirror = createMemoryMirror();
        const client = tab(s.api, mirror);
        await client.buildCatalogue(WS);
        s.file('budget.xlsx', 'root');
        // The other tab starts over (a rebuild) while this tab's page is on its way.
        const changes = s.api.changes.bind(s.api);
        let once = true;
        s.api.changes = async (ws, since, limit) => {
            const page = await changes(ws, since, limit);
            if (once && since > 0) {
                once = false;
                await mirror.clear(WS);
            }
            return page;
        };
        await client.catchUp();

        const live = [...s.rows.keys()].sort();
        expect((await mirror.rows(WS)).map((row) => row.id).sort()).toEqual(live);
        expect(recentIds(client)).toEqual(['budget.xlsx', 'notes.md']);
    });

    test('a first pull of a large workspace is never started over by its own later pages', async () => {
        const s = server();
        s.folder('root', null);
        for (let index = 0; index < 600; index++) s.file(`f${index}`, 'root');
        // A deletion past the first page whose tombstone has since expired.
        s.file('gone', 'root');
        s.trash('gone');
        s.purge('gone');
        s.expire('gone');
        const { mirror, cleared } = counted(createMemoryMirror());
        const client = tab(s.api, mirror);
        await client.buildCatalogue(WS);

        expect(cleared.count).toBe(0);
        expect(await mirror.rows(WS)).toHaveLength(601);
    });
});

describe('the next page, asked for while one is written', () => {
    /* Three pages: 1,101 rows, at most 500 to a page. `asked` is where each was asked from. */
    function threePages() {
        const s = server();
        s.folder('root', null);
        for (let index = 0; index < 1100; index++) s.file(`f${index}`, 'root');
        const asked: number[] = [];
        const changes = s.api.changes.bind(s.api);
        s.api.changes = async (ws, since, limit) => {
            asked.push(since);
            return changes(ws, since, limit);
        };
        return { s, asked };
    }
    /* A device's copy whose write of the page from `from` first waits for `before`. */
    const writing = (mirror: TreeMirror, from: number, before: () => Promise<unknown>) => {
        let once = true;
        return {
            ...mirror,
            apply: async (...args: Parameters<TreeMirror['apply']>) => {
                if (once && args[1] === from) {
                    once = false;
                    await before();
                }
                return mirror.apply(...args);
            },
        } satisfies TreeMirror;
    };
    const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

    test('is one, never two, and moves nothing on until the one before it is written', async () => {
        const { s, asked } = threePages();
        const mirror = createMemoryMirror();
        const gate = gated<void>();
        const client = tab(
            s.api,
            writing(mirror, 0, () => gate.held),
        );
        const building = client.buildCatalogue(WS);
        await expect.poll(() => asked).toEqual([0, 500]);
        await settled();
        expect(asked).toEqual([0, 500]);
        expect(await mirror.cursor(WS)).toBe(0);
        expect(client.catalogueState.pulled).toBe(0);

        gate.release();
        await building;
        expect(asked).toEqual([0, 500, 1000]);
        expect(client.recent(2000)).toHaveLength(1100);
    });

    test('a tab closed with it here leaves the next load to go on from the last page written', async () => {
        const { s, asked } = threePages();
        const mirror = createMemoryMirror();
        void tab(
            s.api,
            writing(mirror, 500, () => new Promise(() => {})),
        ).buildCatalogue(WS);
        await expect.poll(() => asked).toEqual([0, 500, 1000]);
        expect(await mirror.cursor(WS)).toBe(500);

        asked.length = 0;
        const next = tab(s.api, mirror);
        await next.buildCatalogue(WS);
        expect(asked).toEqual([500, 1000]);
        expect(await mirror.rows(WS)).toHaveLength(1101);
        expect(next.recent(2000)).toHaveLength(1100);
    });

    test.each([
        ['here', false],
        ['refused', true],
    ])(
        'a write that fails with it %s takes in neither, and both come again',
        async (_, refused) => {
            const { s, asked } = threePages();
            const mirror = createMemoryMirror();
            const changes = s.api.changes.bind(s.api);
            let refusing = refused;
            s.api.changes = async (ws, since, limit) => {
                const page = await changes(ws, since, limit);
                if (refusing && since === 500)
                    throw new DriveApiError('Try again.', 'unavailable', 503);
                return page;
            };
            const client = tab(
                s.api,
                writing(mirror, 0, async () => {
                    await settled();
                    throw new Error('The disk is full.');
                }),
            );
            await client.buildCatalogue(WS);
            expect(asked).toEqual([0, 500]);
            expect(client.catalogueState).toMatchObject({
                phase: 'failed',
                error: 'The disk is full.',
            });
            expect(await mirror.cursor(WS)).toBe(0);
            expect(await mirror.rows(WS)).toEqual([]);

            refusing = false;
            asked.length = 0;
            await client.buildCatalogue(WS);
            expect(asked).toEqual([0, 500, 1000]);
            expect(client.recent(2000)).toHaveLength(1100);
        },
    );

    test('is let be when another tab cleared the device’s copy: nothing in between is missed', async () => {
        const { s, asked } = threePages();
        const theirs = createMemoryMirror();
        const { mirror, cleared } = counted(theirs);
        const client = tab(
            s.api,
            writing(mirror, 500, () => theirs.clear(WS)),
        );
        await client.buildCatalogue(WS);
        expect(asked).toEqual([0, 500, 1000, 0, 500, 1000]);
        // Filed as if nothing lay between, the tree would have had to be started over.
        expect(cleared.count).toBe(0);
        expect(await mirror.rows(WS)).toHaveLength(1101);
        expect(client.recent(2000)).toHaveLength(1100);
    });

    test.each([
        ['while the page before is being written', 404, 'held'],
        ['before that write fails', 401, 'fails'],
        ['after that write failed', 404, 'failed'],
        ['when another tab cleared the device’s copy', 404, 'cleared'],
    ] as const)('refused %s takes the drive away all the same', async (_, status, write) => {
        const s = shelves();
        const mirror = createMemoryMirror();
        const applying = gated<void>();
        const answering = gated<void>();
        const slow = {
            ...mirror,
            apply: async (...args: Parameters<TreeMirror['apply']>) => {
                if (args[2].length < 500) return mirror.apply(...args);
                await applying.held;
                if (write === 'cleared') await mirror.clear(WS);
                else if (write !== 'held') throw new Error('The disk is full.');
                return mirror.apply(...args);
            },
        } satisfies TreeMirror;
        const client = tab(s.api, slow);
        await client.buildCatalogue(WS);
        expect(childIds(client, 'docs')).not.toBeNull();

        for (let index = 0; index < 600; index++) s.file(`f${index}`, 'root');
        const changes = s.api.changes.bind(s.api);
        const asked: number[] = [];
        s.api.changes = async (ws, since, limit) => {
            const page = await changes(ws, since, limit);
            if (asked.push(since) === 1) return page;
            await answering.held;
            throw new DriveApiError(
                'Not found.',
                status === 401 ? 'forbidden' : 'not-found',
                status,
            );
        };
        const pulling = client.catchUp();
        const heard = expect(pulling).rejects.toThrow(
            write === 'failed' ? 'The disk is full.' : 'Not found.',
        );
        await expect.poll(() => asked).toHaveLength(2);
        if (write === 'failed') {
            applying.release();
            await heard;
            expect(childIds(client, 'docs')).not.toBeNull();
        }
        answering.release();
        // Nothing of it is shown from then on, whatever the write is still doing.
        await expect.poll(() => childIds(client, 'docs')).toBeNull();
        expect(client.catalogueState).toMatchObject({ phase: 'failed', error: 'Not found.' });
        applying.release();
        await heard;
        await expect.poll(() => mirror.rows(WS)).toEqual([]);
        await settled();
        expect(await mirror.cursor(WS)).toBe(0);
        expect(asked).toHaveLength(2);
    });

    test('goes nowhere once Drive locks, and none is asked for after it', async () => {
        const { s, asked } = threePages();
        const mirror = createMemoryMirror();
        const gate = gated<void>();
        const client = tab(
            s.api,
            writing(mirror, 0, () => gate.held),
        );
        void client.buildCatalogue(WS);
        await expect.poll(() => asked).toEqual([0, 500]);
        client.close();
        gate.release();
        await settled();
        expect(asked).toEqual([0, 500]);
        expect(await mirror.cursor(WS)).toBeLessThanOrEqual(500);
        expect(client.recent(2000)).toEqual([]);
    });
});

describe('a tab that slept while another kept the mirror current', () => {
    test('refiles from the mirror without starting it over, and its answers stay whole meanwhile', async () => {
        const s = drive();
        s.file('plan.md', 'root');
        const { mirror, cleared } = counted(createMemoryMirror());
        const awake = tab(s.api, mirror);
        const asleep = tab(s.api, mirror);
        await awake.buildCatalogue(WS);
        await asleep.buildCatalogue(WS);
        s.trash('notes.md');
        s.purge('notes.md');
        s.file('budget.xlsx', 'root');
        await awake.catchUp();
        s.expire('notes.md');
        s.file('lease.pdf', 'root');
        await awake.catchUp();
        expect(cleared.count).toBe(0);

        // What the sleeping tab shows while it opens what it missed.
        const meanwhile: string[][] = [];
        opening = () => meanwhile.push(recentIds(asleep));
        await asleep.catchUp();

        expect(cleared.count).toBe(0);
        expect(recentIds(asleep)).toEqual(['budget.xlsx', 'lease.pdf', 'plan.md']);
        expect(meanwhile.length).toBeGreaterThan(0);
        for (const ids of meanwhile) expect(ids).toContain('plan.md');
    });
});

describe('a device that pulls from nothing while a deleted folder is still being emptied', () => {
    test('shows none of its contents and never starts the pull over', async () => {
        const s = drive();
        // Deleted forever; the server's fan-out has not reached what was inside yet.
        s.purge('taxes');
        const { mirror, cleared } = counted(createMemoryMirror());
        const client = tab(s.api, mirror);
        await client.buildCatalogue(WS);

        expect(cleared.count).toBe(0);
        expect(recentIds(client)).toEqual(['notes.md']);
        expect(client.search('scan')).toEqual([]);
        expect(client.localListing('receipts')).toBeNull();
    });
});

describe('a refile while another tab clears the mirror', () => {
    test('removes nothing on a part of the tree, and pulls again at once to put things right', async () => {
        const s = drive();
        s.file('plan.md', 'root');
        const base = createMemoryMirror();
        const awake = tab(s.api, base);
        await awake.buildCatalogue(WS);
        // The sleeping tab reads its rows the moment another tab has just cleared the mirror.
        let clearFirst = false;
        const mirror: TreeMirror = {
            ...base,
            snapshot: async (ws) => {
                if (clearFirst) {
                    clearFirst = false;
                    await base.clear(ws);
                }
                return base.snapshot(ws);
            },
        };
        const asleep = tab(s.api, mirror);
        await asleep.buildCatalogue(WS);
        s.trash('notes.md');
        s.purge('notes.md');
        await awake.catchUp();
        s.expire('notes.md');
        s.file('lease.pdf', 'root');
        await awake.catchUp();

        clearFirst = true;
        await asleep.catchUp();
        expect(recentIds(asleep)).toEqual(['lease.pdf', 'plan.md']);
        expect(asleep.search('notes')).toEqual([]);
        expect((await base.rows(WS)).map((row) => row.id).sort()).toEqual(
            [...s.rows.keys()].sort(),
        );
    });
});

/* The second page from now on never arrives; the first is applied. */
function breakAfterOnePage(api: DriveApi) {
    const changes = api.changes.bind(api);
    let calls = 0;
    api.changes = async (ws, since, limit) => {
        if (++calls === 2) throw new Error('Failed to fetch');
        return changes(ws, since, limit);
    };
}

describe('a pull that breaks off between a deleted folder and one moved out of it first', () => {
    test('loses nothing of what is inside the one moved out, here or at the next load', async () => {
        const s = drive();
        s.restore('taxes');
        const mirror = createMemoryMirror();
        const client = tab(s.api, mirror);
        await client.buildCatalogue(WS);

        // Receipts leaves Taxes before Taxes goes. Renamed once more after 600 other changes, its
        // row comes a page later than the tombstone; scan.pdf never changed, so it never comes.
        s.move('receipts', 'root');
        s.trash('taxes');
        s.purge('taxes');
        for (let index = 0; index < 600; index++) s.file(`f${index}`, 'root');
        s.rename('receipts', 'Receipts 2025');
        breakAfterOnePage(s.api);
        await expect(client.catchUp()).rejects.toThrow('Failed to fetch');
        await client.catchUp();

        const reloaded = tab(s.api, mirror);
        await reloaded.buildCatalogue(WS);
        for (const [name, each] of Object.entries({ client, reloaded })) {
            expect(
                each.search('scan').map((hit) => hit.node.id),
                name,
            ).toEqual(['scan.pdf']);
            // return.pdf was still in Taxes.
            expect(each.search('return')).toEqual([]);
        }
    });
});

describe('a tab that loads while another tab’s pull is only partway', () => {
    test('finds what is inside a folder moved out of a deleted one, once its own row comes', async () => {
        const s = drive();
        s.restore('taxes');
        const base = createMemoryMirror();
        await tab(s.api, base).buildCatalogue(WS);

        // Just before this tab reads the disk, the deletion and a long backlog happen, and the
        // other tab puts down the first page of them: the folder is gone, and Receipts, moved out
        // of it, comes a page later.
        let late = true;
        const { mirror, cleared } = counted({
            ...base,
            snapshot: async (ws) => {
                if (late) {
                    late = false;
                    const from = await base.cursor(ws);
                    s.move('receipts', 'root');
                    s.trash('taxes');
                    s.purge('taxes');
                    for (let index = 0; index < 600; index++) s.file(`f${index}`, 'root');
                    s.rename('receipts', 'Receipts 2025');
                    const page = await s.api.changes(ws, from, 500);
                    await base.apply(ws, from, page.changes, page.nextCursor);
                }
                return base.snapshot(ws);
            },
        });
        // The device's copy opens first, as the other tab left it; the build's own pull then
        // brings Receipts' row, and what is inside it is found before the build is done.
        const client = tab(s.api, mirror, worker());
        await client.buildCatalogue(WS);
        for (const when of ['built', 'caught up']) {
            expect(
                client.search('scan').map((hit) => hit.node.id),
                when,
            ).toEqual(['scan.pdf']);
            expect(client.search('return'), when).toEqual([]);
            await client.catchUp();
        }
        expect(cleared.count).toBe(0);
    });
});

describe('a browser that lost rows to an older version of the app', () => {
    test('pulls the tree again at its next load, once, and finds them', async () => {
        const s = drive();
        s.restore('taxes');
        const name = `mirror-${Math.random()}`;
        const first = tab(s.api, createIndexedDbMirror(name));
        await first.buildCatalogue(WS);
        // As that version left it: scan.pdf dropped, and a record that names no deleted folders.
        const db = await openDB(name);
        await db.delete('nodes', 'scan.pdf');
        const { cursor } = await db.get('cursors', WS);
        await db.put('cursors', { workspaceId: WS, cursor });
        db.close();

        const asked: number[] = [];
        const changes = s.api.changes.bind(s.api);
        s.api.changes = async (ws, since, limit) => {
            asked.push(since);
            return changes(ws, since, limit);
        };
        const reloaded = tab(s.api, createIndexedDbMirror(name));
        await reloaded.buildCatalogue(WS);
        expect(reloaded.search('scan').map((hit) => hit.node.id)).toEqual(['scan.pdf']);
        await tab(s.api, createIndexedDbMirror(name)).buildCatalogue(WS);
        expect(asked).toEqual([0, cursor]);
    });
});

describe('a tab whose page is refused while the tab that cleared the mirror pulls past it', () => {
    test('still files what changed between where it stood and where the mirror got to', async () => {
        const s = drive();
        const base = createMemoryMirror();
        // This tab's page is on its way when another tab clears the mirror to start over, and
        // that tab's pull lands between this one's refusal and its look at the mirror's cursor.
        let race: 'clear' | 'pull' | null = null;
        const other = tab(s.api, base);
        const mirror: TreeMirror = {
            ...base,
            apply: async (ws, from, changes, next) => {
                const applied = await base.apply(ws, from, changes, next);
                if (!applied && race === 'pull') {
                    race = null;
                    await other.buildCatalogue(WS);
                }
                return applied;
            },
        };
        const client = tab(s.api, mirror);
        await client.buildCatalogue(WS);
        const changes = s.api.changes.bind(s.api);
        s.api.changes = async (ws, since, limit) => {
            const page = await changes(ws, since, limit);
            if (race === 'clear') {
                race = 'pull';
                await base.clear(WS);
            }
            return page;
        };
        s.trash('notes.md');
        s.purge('notes.md');
        s.file('budget.xlsx', 'root');
        race = 'clear';
        await client.catchUp();

        expect(race).toBeNull();
        expect(recentIds(client)).toEqual(['budget.xlsx']);
        expect(client.search('notes')).toEqual([]);
    });
});

const named = (client: ReturnType<typeof tab>) =>
    client
        .recent(50)
        .map((node) => [node.id, node.name])
        .sort(([a], [b]) => (a! < b! ? -1 : 1));

describe('a folder made, filled and renamed while a tab was hidden', () => {
    test('opens in that tab with everything inside it readable', async () => {
        const s = drive();
        const mirror = createMemoryMirror();
        const visible = tab(s.api, mirror, worker());
        const hidden = tab(s.api, mirror, worker());
        await visible.buildCatalogue(WS);
        await hidden.buildCatalogue(WS);

        s.folder('trip', 'root');
        s.file('ticket.pdf', 'trip');
        s.file('hotel.pdf', 'trip');
        await visible.catchUp();
        // The feed now holds the folder after its files.
        s.rename('trip', 'Trip 2026');
        await visible.catchUp();
        await hidden.catchUp();

        // Recent shows the folder for what it holds; its listing names each file.
        const expected = [
            ['notes.md', 'notes.md'],
            ['trip', 'Trip 2026'],
        ];
        const inside = (client: ReturnType<typeof tab>) =>
            client
                .localListing('trip')
                ?.children.map((node) => [node.id, node.name])
                .sort(([a], [b]) => (a! < b! ? -1 : 1));
        for (const client of [visible, hidden]) {
            expect(named(client)).toEqual(expected);
            expect(inside(client)).toEqual([
                ['hotel.pdf', 'hotel.pdf'],
                ['ticket.pdf', 'ticket.pdf'],
            ]);
        }
    });

    test('an item that would not open is opened again when the tab refiles', async () => {
        const s = drive();
        s.file('lease.pdf', 'root');
        const mirror = createMemoryMirror();
        const awake = tab(s.api, mirror, worker());
        const asleep = tab(s.api, mirror, worker(['lease.pdf']));
        await awake.buildCatalogue(WS);
        await asleep.buildCatalogue(WS);
        expect(asleep.search('unreadable').map((hit) => hit.node.id)).toEqual(['lease.pdf']);

        // The sleeping tab slept past an expired tombstone, so it refiles from the mirror.
        s.trash('notes.md');
        s.purge('notes.md');
        await awake.catchUp();
        s.expire('notes.md');
        await asleep.catchUp();

        expect(named(asleep)).toEqual([['lease.pdf', 'lease.pdf']]);
    });
});

describe('a folder changed just before what held it was deleted forever', () => {
    test('goes with it, though both arrive in one pull', async () => {
        const s = drive();
        const client = tab(s.api, createMemoryMirror());
        await client.buildCatalogue(WS);
        s.rename('receipts', 'Receipts 2025');
        s.purge('taxes');
        await client.catchUp();

        expect(client.localListing('receipts')).toBeNull();
        expect(client.localListing('taxes')).toBeNull();
    });
});

describe('a node that changes again between two pages of one pull', () => {
    test('is filed as it last was', async () => {
        const s = drive();
        const client = tab(s.api, createMemoryMirror());
        await client.buildCatalogue(WS);
        // A backlog of two pages; once the first is served, the first file in it is trashed.
        for (let index = 0; index < 600; index++) s.file(`f${index}`, 'root');
        const changes = s.api.changes.bind(s.api);
        let served = 0;
        s.api.changes = async (ws, since, limit) => {
            const page = await changes(ws, since, limit);
            if (++served === 1) s.trash('f0');
            return page;
        };
        await client.catchUp();

        expect(served).toBe(2);
        const recent = client.recent(1000).map((node) => node.id);
        expect(recent).toHaveLength(600);
        expect(recent).not.toContain('f0');
        expect(client.search('f0')).toEqual([]);
    });
});

/*
 * A load on a device that holds the tree (docs/fast-open-design.md, rules 1, 2 and 8): what the
 * screen shows opens from the device's copy first, before the feed is heard and before the rest of
 * the tree, and what the feed then says wins as soon as it lands.
 */
function gated<T>() {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    return { held, release, after: (work: () => Promise<T>) => held.then(work) };
}
/*
 * A worker whose calls after the first wait for `release`; `calls` records what each was asked to
 * open, and `each` runs as each is asked.
 */
function pausedAfterFirst(inner: Rpc, each: () => void = () => {}) {
    const gate = gated<void>();
    const calls: string[][] = [];
    const rpc = (async (operation: string, input: { nodes: { id: string }[] }) => {
        calls.push(input.nodes.map((node) => node.id));
        each();
        if (calls.length > 1) await gate.held;
        return inner(operation as never, input as never);
    }) as unknown as Rpc;
    return { rpc, calls, release: gate.release };
}
/* The server's feed, held until `release`: a reload whose pull is still on its way. */
function slowFeed(api: DriveApi) {
    const gate = gated<ChangeFeed>();
    const changes = api.changes.bind(api);
    return {
        api: {
            ...api,
            changes: (...args: Parameters<DriveApi['changes']>) =>
                gate.after(() => changes(...args)),
        } as DriveApi,
        release: gate.release,
    };
}
const childIds = (client: ReturnType<typeof tab>, folderId: string) =>
    client
        .localListing(folderId)
        ?.children.map((node) => node.id)
        .sort() ?? null;

/* My files ─ Docs ─ a.md, b.md; My files ─ Photos ─ p0…p4; My files ─ notes.md */
function shelves() {
    const s = server();
    s.folder('root', null);
    s.folder('docs', 'root');
    s.file('a.md', 'docs');
    s.file('b.md', 'docs');
    s.folder('photos', 'root');
    for (let index = 0; index < 5; index++) s.file(`p${index}`, 'photos');
    s.file('notes.md', 'root');
    return s;
}

describe('a reload on a device that holds the tree', () => {
    test('lists the folder on screen from the device first, checked, before the feed or the rest of the tree', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);

        const feed = slowFeed(s.api);
        const opener = pausedAfterFirst(worker());
        const client = createDriveClient(opener.rpc, feed.api, {
            mirror,
            // b.md's writer is no one this person trusts.
            verify: async (_ws, nodes) =>
                nodes.map((n) => ({
                    id: n.id,
                    metadata: n.id === 'b.md' ? ('unknown-signer' as const) : ('verified' as const),
                    via: null,
                    metadataRekey: null,
                    versions: [],
                })),
        });
        client.want({ folder: 'docs' });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.catalogueState.opened).toBeGreaterThan(0);

        // Only the folders down to Docs, and Docs' own children, opened.
        expect(opener.calls).toHaveLength(2);
        expect(opener.calls[0]).toEqual(['root', 'docs', 'a.md', 'b.md']);
        expect(client.catalogueState.phase).toBe('opening');
        expect(client.catalogueState.pulled).toBe(0);
        expect(childIds(client, 'docs')).toEqual(['a.md', 'b.md']);
        expect(client.localListing('docs')!.ancestors.map((node) => node.id)).toEqual(['root']);
        // Marked as the catalogue would mark them, once checked: the unknown writer says so.
        await expect
            .poll(() =>
                client
                    .localListing('docs')!
                    .children.map((node) => [node.id, shownIntegrity(node.integrity)?.metadata])
                    .sort(([a], [b]) => (a! < b! ? -1 : 1)),
            )
            .toEqual([
                ['a.md', 'verified'],
                ['b.md', 'unknown-signer'],
            ]);
        // What hasn't opened is not answered from a part of the tree.
        expect(client.localListing('photos')).toBeNull();
        expect(client.localListing('root')).toBeNull();
        expect(client.search('p1')).toEqual([]);

        opener.release();
        feed.release();
        await building;
        expect(client.catalogueState.phase).toBe('ready');
        expect(childIds(client, 'photos')).toEqual(['p0', 'p1', 'p2', 'p3', 'p4']);
    });

    test('drops what the feed deleted or moved away from a folder it answered, as soon as the feed lands', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);
        // While the device was away: b.md deleted forever, a.md moved to Photos, c.md added to Docs.
        s.trash('b.md');
        s.purge('b.md');
        s.move('a.md', 'photos');
        s.file('c.md', 'docs');

        const feed = slowFeed(s.api);
        // What Docs lists as each batch is asked for once the feed has landed.
        let client!: ReturnType<typeof tab>;
        const seen: (string[] | null)[] = [];
        const opener = pausedAfterFirst(worker(), () => {
            if (client.catalogueState.pulled > 0) seen.push(childIds(client, 'docs'));
        });
        client = tab(feed.api, mirror, opener.rpc);
        client.want({ folder: 'docs' });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.catalogueState.opened).toBeGreaterThan(0);
        // The device's copy, as it was.
        expect(childIds(client, 'docs')).toEqual(['a.md', 'b.md']);

        // The feed lands while the rest of the tree is still opening.
        feed.release();
        await expect.poll(() => client.catalogueState.pulled).toBeGreaterThan(0);
        opener.release();
        await building;

        // At the first batch asked for after it landed, neither the deleted nor the moved one is
        // in Docs, and the new one is that batch, opening.
        expect(seen.length).toBeGreaterThan(0);
        expect(seen[0]).toEqual([]);
        expect(opener.calls[2]).toEqual(['c.md']);
        expect(childIds(client, 'docs')).toEqual(['c.md']);
        expect(childIds(client, 'photos')).toEqual(['a.md', 'p0', 'p1', 'p2', 'p3', 'p4']);
        expect(client.search('b.md')).toEqual([]);
    });

    /* A small pseudo-random generator (mulberry32), so a failing tree can be found again. */
    function random(seed: number) {
        let state = seed >>> 0;
        return (below: number) => {
            state = (state + 0x6d2b79f5) >>> 0;
            let mixed = Math.imul(state ^ (state >>> 15), state | 1);
            mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
            return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * below);
        };
    }

    test('answers Recent from the rows it could reach, opened first, as the whole tree would', async () => {
        // How many of the rows Recent showed were files and folders, over every tree.
        const shown = { file: 0, folder: 0 };
        for (let seed = 1; seed <= 40; seed++) {
            const pick = random(seed);
            const s = server();
            s.folder('root', null);
            const folders = ['root'];
            for (let index = 0; index < 120; index++) {
                const parent = folders[pick(folders.length)]!;
                if (pick(4) === 0) {
                    s.folder(`d${index}`, parent);
                    folders.push(`d${index}`);
                } else s.file(`f${index}`, parent);
            }
            for (let index = 0; index < 6; index++) s.trash(folders[1 + pick(folders.length - 1)]!);
            // Few distinct moments, so many rows change at once and only their names order them.
            for (const { node } of s.rows.values())
                node.updatedAt = `2026-10-20T00:00:${String(pick(20)).padStart(2, '0')}.000Z`;
            const mirror = createMemoryMirror();
            const whole = tab(s.api, mirror);
            await whole.buildCatalogue(WS);
            const limit = 1 + pick(12);
            const expected = whole.recent(limit).map((node) => [node.id, node.recentAt]);
            for (const node of whole.recent(limit)) shown[node.kind]++;

            const feed = slowFeed(s.api);
            const opener = pausedAfterFirst(worker());
            const client = tab(feed.api, mirror, opener.rpc);
            client.want({ recent: limit });
            const building = client.buildCatalogue(WS);
            await expect.poll(() => client.catalogueState.opened).toBeGreaterThan(0);

            expect(client.catalogueState.phase, `seed ${seed}`).toBe('opening');
            expect(
                client.recent(limit).map((node) => [node.id, node.recentAt]),
                `seed ${seed}`,
            ).toEqual(expected);
            if (seed === 1) expect(opener.calls[0]!.length).toBeLessThan(s.rows.size / 2);
            opener.release();
            feed.release();
            await building;
        }
        // The trees mix both, so the comparison is over files and folders alike.
        expect(shown.file).toBeGreaterThan(40);
        expect(shown.folder).toBeGreaterThan(10);
    });

    test('Recent waits for the rows it could reach rather than show what happened to open first', async () => {
        const s = shelves();
        // More than a batch beside it, and the newest change below them all, opened last in order.
        s.folder('bulk', 'root');
        for (let index = 0; index < 800; index++) s.file(`bulk${index}`, 'bulk');
        s.folder('deep', 'photos');
        s.file('late.jpg', 'deep');
        s.rows.get('late.jpg')!.node.updatedAt = '2026-10-21T00:00:00.000Z';
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);

        const feed = slowFeed(s.api);
        const opener = pausedAfterFirst(worker());
        const client = tab(feed.api, mirror, opener.rpc);
        // Docs on screen first; then Home, while the next batch in order is already on its way.
        client.want({ folder: 'docs' });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => opener.calls.length).toBe(2);
        // Docs is open and late.jpg isn't: Recent says nothing rather than a.md or b.md, asked
        // before Home has said it wants Recent as much as after.
        expect(client.recent(1)).toEqual([]);
        expect(client.recentNodes(undefined, [], 1)).toEqual([]);
        client.want({ recent: 1 });
        expect(client.recent(1)).toEqual([]);

        opener.release();
        feed.release();
        await building;
        // Recent jumped the queue: the batch after the one on its way was its row (Deep, above
        // it, was in that one).
        expect(opener.calls[1]).toContain('deep');
        expect(opener.calls[2]).toEqual(['late.jpg']);
        expect(client.recent(1).map((node) => node.id)).toEqual(['late.jpg']);
    });

    test('the photos on screen open next, each with the folders above it, before what comes first in order', async () => {
        const s = shelves();
        s.folder('bulk', 'root');
        for (let index = 0; index < 800; index++) s.file(`bulk${index}`, 'bulk');
        s.folder('deep', 'photos');
        for (const name of ['late.jpg', 'later.jpg']) s.file(name, 'deep');
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);

        const feed = slowFeed(s.api);
        const opener = pausedAfterFirst(worker());
        const client = tab(feed.api, mirror, opener.rpc);
        client.want({ items: ['late.jpg', 'p3', 'never-heard-of'] });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.catalogueState.opened).toBeGreaterThan(0);
        expect([...opener.calls[0]!].sort()).toEqual(['deep', 'late.jpg', 'p3', 'photos', 'root']);
        expect(client.catalogued('late.jpg')?.name).toBeDefined();
        expect(client.catalogued('later.jpg')).toBeNull();

        opener.release();
        feed.release();
        await building;
        expect(client.catalogued('later.jpg')?.name).toBeDefined();
    });
});

describe('a reload into a folder in the trash', () => {
    test('never lists it from the device, whether it was trashed before the load or by the feed during it', async () => {
        for (const when of ['before', 'during'] as const) {
            const s = shelves();
            if (when === 'before') s.trash('docs');
            const mirror = createMemoryMirror();
            await tab(s.api, mirror).buildCatalogue(WS);
            if (when === 'during') s.trash('docs');

            const feed = slowFeed(s.api);
            const opener = pausedAfterFirst(worker());
            const client = tab(feed.api, mirror, opener.rpc);
            client.want({ folder: 'docs' });
            const building = client.buildCatalogue(WS);
            await expect.poll(() => client.catalogueState.opened).toBeGreaterThan(0);
            expect(childIds(client, 'docs'), when).toEqual(
                when === 'before' ? null : ['a.md', 'b.md'],
            );

            opener.release();
            feed.release();
            await building;
            expect(client.localListing('docs'), when).toBeNull();
        }
    });
});

describe('a reload whose pull breaks off after a page', () => {
    test('takes in what that page deleted, and catches up once the feed answers again', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);
        // b.md deleted forever, then more than a page of changes after it.
        s.trash('b.md');
        s.purge('b.md');
        for (let index = 0; index < 600; index++) s.file(`f${index}`, 'root');
        breakAfterOnePage(s.api);

        const client = tab(s.api, mirror);
        client.want({ recent: 50 });
        await client.buildCatalogue(WS);
        expect(client.catalogueState.phase).toBe('failed');
        expect(childIds(client, 'docs')).toEqual(['a.md']);
        expect(client.recent(50).map((node) => node.id)).not.toContain('b.md');

        await client.catchUp();
        expect(client.catalogueState.phase).toBe('ready');
        expect(childIds(client, 'root')).toContain('f599');
        expect(client.search('b.md')).toEqual([]);
    });
});

/*
 * A worker that keeps each node's key at the epoch it last opened, as the real one does: a row
 * opens only under its folder's key at the epoch the row was wrapped under.
 */
function keyedWorker() {
    const epochs = new Map<string, number>([[WS, 1]]);
    return (async (
        operation: string,
        input: {
            nodes: {
                id: string;
                parentId: string;
                parentKeyEpoch: number;
                keyEpoch: number;
                metadataEnvelope: string;
            }[];
        },
    ) => {
        if (operation !== 'driveOpenNodes') throw new Error(`unexpected ${operation}`);
        return {
            nodes: input.nodes.map((n) => {
                if (epochs.get(n.parentId) !== n.parentKeyEpoch)
                    return { id: n.id, error: 'This item could not be opened.' };
                epochs.set(n.id, n.keyEpoch);
                return {
                    id: n.id,
                    metadata: { name: n.metadataEnvelope, mime: null, size: null, modified: null },
                };
            }),
        };
    }) as unknown as Rpc;
}

describe('a reload whose pull breaks off between a folder’s files and its new key', () => {
    test('opens the files again once the folder’s key comes, rather than leave them unreadable', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);
        // Docs re-keyed elsewhere, its files wrapped again under the new key, and Docs renamed
        // since: the feed holds the files on the first page and Docs on the second.
        s.rekey('docs');
        for (let index = 0; index < 498; index++) s.file(`f${index}`, 'root');
        s.rewrap('a.md');
        s.rewrap('b.md');
        s.rename('docs', 'Docs');
        breakAfterOnePage(s.api);

        const client = tab(s.api, mirror, keyedWorker());
        await client.buildCatalogue(WS);
        expect(client.catalogueState.phase).toBe('failed');

        await client.catchUp();
        expect(client.catalogueState.phase).toBe('ready');
        const docs = client.localListing('docs')!;
        expect(docs.folder.name).toBe('Docs');
        expect(
            docs.children
                .map((node) => [node.id, node.name, node.openError])
                .sort(([a], [b]) => (a! < b! ? -1 : 1)),
        ).toEqual([
            ['a.md', 'a.md', null],
            ['b.md', 'b.md', null],
        ]);
    });
});

describe('a recovery that finds another tab partway through a newer pull', () => {
    test('pulls on through it, so files waiting on their folder’s new key open', async () => {
        const s = shelves();
        const base = createMemoryMirror();
        const other = tab(s.api, base);
        await other.buildCatalogue(WS);

        // This tab's reload: the device's rows open, then its pull fails.
        let offline = true;
        let partway = false;
        const changes = s.api.changes.bind(s.api);
        const api = {
            ...s.api,
            changes: async (ws: string, since: number, limit?: number) => {
                if (offline) throw new Error('Failed to fetch');
                return changes(ws, since, limit);
            },
        } as DriveApi;
        const mirror: TreeMirror = {
            ...base,
            snapshot: async (ws) => {
                if (partway) {
                    partway = false;
                    // Meanwhile Docs is re-keyed, its files wrapped again and Docs renamed, and the
                    // other tab's pull of that commits the files' page but not Docs'.
                    s.rekey('docs');
                    for (let index = 0; index < 498; index++) s.file(`f${index}`, 'root');
                    s.rewrap('a.md');
                    s.rewrap('b.md');
                    s.rename('docs', 'Docs');
                    breakAfterOnePage(s.api);
                    await other.catchUp().catch(() => {});
                }
                return base.snapshot(ws);
            },
        };
        const client = tab(api, mirror, keyedWorker());
        await client.buildCatalogue(WS);
        expect(client.catalogueState.phase).toBe('failed');

        offline = false;
        partway = true;
        await client.catchUp();
        await client.catchUp();
        expect(client.catalogueState.phase).toBe('ready');
        const docs = client.localListing('docs')!;
        expect(docs.folder.name).toBe('Docs');
        expect(
            docs.children
                .map((node) => [node.id, node.name, node.openError])
                .sort(([a], [b]) => (a! < b! ? -1 : 1)),
        ).toEqual([
            ['a.md', 'a.md', null],
            ['b.md', 'b.md', null],
        ]);
    });
});

describe('a first sync that broke off before a folder’s row came', () => {
    test('resumes where it stopped at the next load rather than pull the tree again', async () => {
        const s = server();
        s.folder('root', null);
        s.folder('trip', 'root');
        s.file('ticket.pdf', 'trip');
        for (let index = 0; index < 600; index++) s.file(`f${index}`, 'root');
        // Renamed since: its row is past the first page, which holds what is inside it.
        s.rename('trip', 'Trip 2026');
        const { mirror, cleared } = counted(createMemoryMirror());
        breakAfterOnePage(s.api);
        await tab(s.api, mirror).buildCatalogue(WS);

        const asked: number[] = [];
        const changes = s.api.changes.bind(s.api);
        s.api.changes = async (ws, since, limit) => {
            asked.push(since);
            return changes(ws, since, limit);
        };
        const client = tab(s.api, mirror, worker());
        await client.buildCatalogue(WS);

        expect(cleared.count).toBe(0);
        expect(asked).not.toContain(0);
        expect(client.catalogueState.phase).toBe('ready');
        expect(childIds(client, 'trip')).toEqual(['ticket.pdf']);
    });
});

/* The server's listing of a folder, as `children` serves it, from the test server's rows. */
function listing(s: ReturnType<typeof server>) {
    const row = (id: string) => s.rows.get(id)!.node;
    return async (_ws: string, folderId: string) => {
        const ancestors: NodeView[] = [];
        for (let at = row(folderId).parentId; at; at = row(at).parentId) ancestors.unshift(row(at));
        return {
            folder: row(folderId),
            ancestors,
            children: [...s.rows.values()]
                .filter(({ node, purged }) => !purged && node.parentId === folderId)
                .map(({ node }) => node),
            nextCursor: null,
        };
    };
}

describe('a feed page that arrives after a listing saw later moves', () => {
    test('files the page as it was, never a folder inside its own child', async () => {
        // My files ─ A ─ B
        const s = server();
        s.folder('root', null);
        s.folder('a', 'root');
        s.folder('b', 'a');
        const api = { ...s.api, children: listing(s) } as DriveApi;
        const client = tab(api, createMemoryMirror(), worker());
        await client.buildCatalogue(WS);

        // A is renamed, and the feed's answer saying so is held on the way.
        s.rename('a', 'A2');
        const changes = s.api.changes.bind(s.api);
        const delivered = gated<void>();
        let asked = false;
        api.changes = async (ws, since, limit) => {
            const page = await changes(ws, since, limit);
            asked = true;
            await delivered.held;
            return page;
        };
        const caughtUp = client.catchUp();
        await expect.poll(() => asked).toBe(true);
        // Meanwhile B goes to the top and A into B, and this tab lists B.
        s.move('b', 'root');
        s.move('a', 'b');
        await client.listFolder('b');
        delivered.release();
        await caughtUp;

        // Every folder reaches the top; Recent answers.
        for (const id of ['a', 'b']) {
            const seen = new Set<string>();
            for (let at: string | null | undefined = id; at; at = client.parentOf(at)) {
                expect(seen.has(at), `${id} is below itself`).toBe(false);
                seen.add(at);
            }
        }
        expect(() => client.recent(50)).not.toThrow();
    });
});

describe('a reload whose feed refuses this account the workspace', () => {
    test('withdraws everything it opened from the device', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);

        // No longer a member: the feed answers that the workspace isn't there.
        const feed = slowFeed({
            ...s.api,
            changes: async () => {
                throw new DriveApiError('Not found.', 'not-found', 404);
            },
        } as DriveApi);
        const opener = pausedAfterFirst(worker());
        const client = tab(feed.api, mirror, opener.rpc);
        client.want({ folder: 'docs' });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.catalogueState.opened).toBeGreaterThan(0);
        expect(childIds(client, 'docs')).toEqual(['a.md', 'b.md']);

        feed.release();
        opener.release();
        await building;
        expect(client.catalogueState.phase).toBe('failed');
        expect(client.localListing('docs')).toBeNull();
        expect(client.localListing('root')).toBeNull();
        expect(client.recent(50)).toEqual([]);
        expect(client.search('a.md')).toEqual([]);
    });
});

describe('a feed page older than a key a listing opened since', () => {
    test('files every row of the page where it says, so no folder ends up inside its own child', async () => {
        // My files ─ A ─ B
        const s = server();
        s.folder('root', null);
        s.folder('a', 'root');
        s.folder('b', 'a');
        const api = { ...s.api, children: listing(s) } as DriveApi;
        const client = tab(api, createMemoryMirror(), worker());
        await client.buildCatalogue(WS);

        // B goes to the top and A into B; the feed's answer saying so is held on the way.
        s.move('b', 'root');
        s.move('a', 'b');
        const changes = s.api.changes.bind(s.api);
        const delivered = gated<void>();
        let asked = false;
        api.changes = async (ws, since, limit) => {
            const page = await changes(ws, since, limit);
            asked = true;
            await delivered.held;
            return page;
        };
        const caughtUp = client.catchUp();
        await expect.poll(() => asked).toBe(true);
        // Then B's key changes, and this tab lists the top folder: B opens at its new epoch.
        s.rekey('b');
        await client.listFolder('root');
        delivered.release();
        await caughtUp;

        for (const id of ['a', 'b']) {
            const seen = new Set<string>();
            for (let at: string | null | undefined = id; at; at = client.parentOf(at)) {
                expect(seen.has(at), `${id} is below itself`).toBe(false);
                seen.add(at);
            }
        }
        expect(client.parentOf('b')).toBe('root');
        expect(client.parentOf('a')).toBe('b');
        expect(() => client.recent(50)).not.toThrow();
        // B's row is older than the key the listing opened: placed, but not shown, neither as
        // unreadable nor under a name from another row. The server lists the top folder.
        expect(client.localListing('root')).toBeNull();
        expect(client.recent(50).map((node) => node.id)).not.toContain('b');
        expect(client.search('b')).toEqual([]);
    });
});

describe('a workspace refused, then asked again while offline', () => {
    test('shows nothing of what it held: the refusal took the device’s copy too', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);

        let answer: 'refuse' | 'offline' = 'refuse';
        const api = {
            ...s.api,
            changes: async () => {
                throw answer === 'refuse'
                    ? new DriveApiError('Not found.', 'not-found', 404)
                    : new Error('Failed to fetch');
            },
        } as DriveApi;
        const client = tab(api, mirror);
        client.want({ folder: 'docs' });
        await client.buildCatalogue(WS);
        expect(client.localListing('docs')).toBeNull();

        answer = 'offline';
        await client.buildCatalogue(WS);
        await expect(client.catchUp()).resolves.toBeUndefined();
        expect(client.localListing('docs')).toBeNull();
        expect(client.recent(50)).toEqual([]);
        // Nor does another tab, or the next load, find it on the device.
        const reloaded = tab(api, mirror);
        await reloaded.buildCatalogue(WS);
        expect(reloaded.localListing('docs')).toBeNull();
        expect(reloaded.recent(50)).toEqual([]);
    });

    test('a proxy’s 403 is no refusal: the device’s copy goes on answering', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);

        // As the web's API client words an answer without the server's code (drive-api.ts, unwrapDrive).
        const api = {
            ...s.api,
            changes: async () => {
                throw new DriveApiError('Please try again.', 'unavailable', 403);
            },
        } as DriveApi;
        const client = tab(api, mirror);
        client.want({ folder: 'docs' });
        await client.buildCatalogue(WS);
        expect(client.localListing('docs')).not.toBeNull();
        // Nor is it gone from the device: the next load draws from it too.
        const reloaded = tab(api, mirror);
        await reloaded.buildCatalogue(WS);
        expect(reloaded.localListing('docs')).not.toBeNull();
    });

    test('a refusal heard by a built catalogue withdraws it too', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        const client = tab(s.api, mirror);
        await client.buildCatalogue(WS);
        expect(childIds(client, 'docs')).toEqual(['a.md', 'b.md']);

        s.file('c.md', 'docs');
        s.api.changes = async () => {
            throw new DriveApiError('Not found.', 'not-found', 404);
        };
        await expect(client.catchUp()).rejects.toThrow('Not found.');
        expect(client.localListing('docs')).toBeNull();
        expect(await mirror.cursor(WS)).toBe(0);
    });
});

describe('a refusal that comes while the device’s rows are opening', () => {
    test('shows nothing of the batch that was opening when it came', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);

        // The worker's first answer waits until the feed has refused.
        let refused!: () => void;
        const refusal = new Promise<void>((resolve) => (refused = resolve));
        const inner = worker();
        const rpc = (async (operation: string, input: never) => {
            await refusal;
            return (inner as (o: string, i: never) => Promise<unknown>)(operation, input);
        }) as unknown as Rpc;
        const api = {
            ...s.api,
            changes: async () => {
                setTimeout(refused, 0);
                throw new DriveApiError('Not found.', 'not-found', 404);
            },
        } as DriveApi;
        const client = tab(api, mirror, rpc);
        client.want({ folder: 'docs' });
        const shown: (string[] | null)[] = [];
        client.subscribeCatalogue(() => shown.push(childIds(client, 'docs')));
        await client.buildCatalogue(WS);

        expect(client.catalogueState.phase).toBe('failed');
        expect(shown.filter((ids) => ids !== null)).toEqual([]);
        expect(client.catalogueState.opened).toBe(0);
    });
});

describe('an ordinary poll of the feed that is refused', () => {
    test('withdraws the catalogue and the device’s copy, even after a build that failed', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);

        // A reload whose pull fails in passing: the device's rows stay, as they should.
        let answer: 'offline' | 'refuse' = 'offline';
        const api = {
            ...s.api,
            changes: async () => {
                throw answer === 'offline'
                    ? new Error('Failed to fetch')
                    : new DriveApiError('Not found.', 'not-found', 404);
            },
        } as DriveApi;
        const client = tab(api, mirror);
        await client.buildCatalogue(WS);
        expect(childIds(client, 'docs')).toEqual(['a.md', 'b.md']);

        // Then the app's poll hears the folder is no longer this account's.
        answer = 'refuse';
        await expect(client.changesSince(WS, 0)).rejects.toThrow('Not found.');
        expect(client.localListing('docs')).toBeNull();
        expect(client.recent(50)).toEqual([]);
        expect(await mirror.cursor(WS)).toBe(0);
    });
});

describe('work under way when access is withdrawn or Drive locks', () => {
    test('a pull answered after a poll was refused writes nothing back and shows nothing', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);
        s.file('c.md', 'docs');

        // The build's pull is answered late, with the change; the app's poll (which names no
        // page size) meanwhile is refused. Every pull of the build itself is answered.
        const changes = s.api.changes.bind(s.api);
        let answer!: () => void;
        const late = new Promise<void>((resolve) => (answer = resolve));
        let calls = 0;
        const api = {
            ...s.api,
            changes: async (ws: string, since: number, limit?: number) => {
                if (limit === undefined) throw new DriveApiError('Not found.', 'not-found', 404);
                const page = await changes(ws, since, limit);
                if (calls++ === 0) await late;
                return page;
            },
        } as DriveApi;
        const client = tab(api, mirror);
        const building = client.buildCatalogue(WS);
        await expect.poll(() => calls).toBe(1);
        const polling = client.changesSince(WS, 0);
        answer();
        await expect(polling).rejects.toThrow('Not found.');
        await building;

        expect(client.catalogueState.phase).toBe('failed');
        expect(client.localListing('docs')).toBeNull();
        expect(client.recent(50)).toEqual([]);
        expect(await mirror.cursor(WS)).toBe(0);
        expect(await mirror.rows(WS)).toEqual([]);
    });
});

describe('a build asked for again while a refusal is withdrawing the copy', () => {
    test('starts from nothing once the copy is gone, never from the refused one', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);

        // The build's pull is held; the app's poll (no page size) is refused meanwhile; the
        // retry that follows (Search's Try again) finds the network gone.
        const changes = s.api.changes.bind(s.api);
        let answer!: () => void;
        const late = new Promise<void>((resolve) => (answer = resolve));
        let offline = false;
        const api = {
            ...s.api,
            changes: async (ws: string, since: number, limit?: number) => {
                if (limit === undefined) throw new DriveApiError('Not found.', 'not-found', 404);
                if (offline) throw new Error('Failed to fetch');
                await late;
                return changes(ws, since, limit);
            },
        } as DriveApi;
        const client = tab(api, mirror);
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.catalogueState.opened).toBeGreaterThan(0);
        const polling = client.changesSince(WS, 0).catch(() => {});
        await expect.poll(() => client.catalogueState.phase).toBe('failed');
        offline = true;
        const retry = client.buildCatalogue(WS);
        answer();
        await Promise.all([polling, building, retry]);

        expect(client.localListing('docs')).toBeNull();
        expect(client.recent(50)).toEqual([]);
        expect(client.search('a.md')).toEqual([]);
        expect(await mirror.rows(WS)).toEqual([]);
    });
});

describe('news a poll brings while the tree opens', () => {
    test('is taken in before the catalogue says it is ready', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);

        const opener = pausedAfterFirst(worker());
        const client = tab(s.api, mirror, opener.rpc);
        client.want({ folder: 'docs' });
        const building = client.buildCatalogue(WS);
        // The build's own pull has found nothing new; then a.md is renamed, and the poll hears it.
        await expect.poll(() => opener.calls.length).toBe(2);
        await expect.poll(() => client.catalogueState.pulled).toBe(0);
        s.rename('a.md', 'a-renamed.md');
        await client.changesSince(WS, 0);
        opener.release();
        await building;

        expect(client.catalogueState.phase).toBe('ready');
        expect(client.search('renamed').map((hit) => hit.node.id)).toEqual(['a.md']);
    });
});

describe('a first build that failed before it held anything', () => {
    test('is built when the feed answers again', async () => {
        const s = shelves();
        let offline = true;
        const changes = s.api.changes.bind(s.api);
        const api = {
            ...s.api,
            changes: async (ws: string, since: number, limit?: number) => {
                if (offline) throw new Error('Failed to fetch');
                return changes(ws, since, limit);
            },
        } as DriveApi;
        const client = tab(api, createMemoryMirror());
        await client.buildCatalogue(WS);
        expect(client.catalogueState.phase).toBe('failed');

        offline = false;
        await client.changesSince(WS, 0);
        await expect.poll(() => client.catalogueState.phase).toBe('ready');
        expect(childIds(client, 'docs')).toEqual(['a.md', 'b.md']);
    });
});

describe('rows the device showed, once the pull is in', () => {
    test('act before the rest of the tree is open, all but one the pull changed, until it opens again', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);
        // While the device was away, a.md was renamed.
        s.rename('a.md', 'a-renamed.md');

        const feed = slowFeed(s.api);
        // The worker's second batch waits for the feed; every one after it waits for `rest`.
        const rest = gated<void>();
        const inner = worker();
        let calls = 0;
        const rpc = (async (operation: string, input: never) => {
            const call = ++calls;
            if (call === 2) await feedHeard.held;
            if (call >= 3) await rest.held;
            return (inner as (o: string, i: never) => Promise<unknown>)(operation, input);
        }) as unknown as Rpc;
        const feedHeard = gated<void>();
        const client = tab(feed.api, mirror, rpc);
        client.want({ folder: 'docs' });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.catalogueState.opened).toBeGreaterThan(0);
        // Shown from the device, the feed not yet heard: nothing settled.
        expect(childIds(client, 'docs')).toEqual(['a.md', 'b.md']);
        expect(client.rowSettled('b.md')).toBe(false);

        feed.release();
        feedHeard.release();
        await expect.poll(() => client.rowSettled('b.md')).toBe(true);
        // The tree is still opening; b.md and its folder act, a.md waits to open again.
        expect(client.catalogueState.phase).toBe('opening');
        expect(client.rowSettled('docs')).toBe(true);
        expect(client.rowSettled('a.md')).toBe(false);

        rest.release();
        await building;
        expect(client.rowSettled('a.md')).toBe(true);
        expect(client.search('renamed').map((hit) => hit.node.id)).toEqual(['a.md']);
    });
});

describe('what readers other than the folder page get before the pull is in', () => {
    test('no listing to move into and no search hit to act on, until the rows are settled', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);

        const feed = slowFeed(s.api);
        const client = tab(feed.api, mirror);
        client.want({ folder: 'docs' });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.localListing('docs')).not.toBeNull();
        // The folder page's own list draws from the device; a move's destination, search and
        // the rest get nothing yet.
        expect(client.settledListing('docs')).toBeNull();
        expect(client.settledListing('root')).toBeNull();
        expect(client.search('a.md')).toEqual([]);

        feed.release();
        await building;
        expect(childIds(client, 'docs')).toEqual(['a.md', 'b.md']);
        expect(
            client
                .settledListing('docs')!
                .children.map((node) => node.id)
                .sort(),
        ).toEqual(['a.md', 'b.md']);
        expect(client.search('a.md').map((hit) => hit.node.id)).toContain('a.md');
    });
});

describe('news a poll heard while the build’s pull was on its way', () => {
    test('keeps the rows unsettled until the pull that brings it is in', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);

        const changes = s.api.changes.bind(s.api);
        const first = gated<void>();
        const second = gated<void>();
        let pulls = 0;
        const api = {
            ...s.api,
            changes: async (ws: string, since: number, limit?: number) => {
                // The app's poll names no page size, and is answered at once.
                if (limit === undefined) return changes(ws, since, limit);
                const pull = ++pulls;
                const page = await changes(ws, since, limit);
                await (pull === 1 ? first : second).held;
                return pull === 1 ? page : changes(ws, since, limit);
            },
        } as DriveApi;
        const client = tab(api, mirror);
        const building = client.buildCatalogue(WS);
        await expect.poll(() => pulls).toBe(1);
        // The build's pull was answered before a.md was renamed; a poll hears of it meanwhile.
        s.rename('a.md', 'a-renamed.md');
        await client.changesSince(WS, 0);
        first.release();
        await expect.poll(() => pulls).toBe(2);
        expect(client.rowSettled('b.md')).toBe(false);
        expect(client.settledListing('docs')).toBeNull();

        second.release();
        await building;
        expect(client.rowSettled('b.md')).toBe(true);
        expect(client.search('renamed').map((hit) => hit.node.id)).toEqual(['a.md']);
    });
});

/*
 * Rows are drawn as they open, before their writers are checked (docs/fast-open-design.md, rule
 * 3): a check still to run shows no mark, and the row takes no action, until its verdict is in. A
 * check that ran and failed still reads Couldn't check (docs/integrity-design.md, round 3).
 */
describe('rows filed before their check', () => {
    function heldVerdicts(answer: () => Promise<'verified' | 'unknown-signer'>) {
        const s = drive();
        let release!: () => void;
        const held = new Promise<void>((done) => (release = done));
        const client = createDriveClient(rpc, s.api, {
            mirror: createMemoryMirror(),
            verify: async (_ws, nodes) => {
                await held;
                const verdict = await answer();
                return nodes.map((n) => ({
                    id: n.id,
                    metadata: n.id === 'notes.md' ? verdict : ('verified' as const),
                    via: null,
                    metadataRekey: null,
                    versions: [],
                }));
            },
        });
        return { client, release };
    }

    test('show no mark and take no action while the check is out, then carry its verdict', async () => {
        const { client, release } = heldVerdicts(async () => 'unknown-signer');
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.localListing('root')?.children.length ?? 0).toBe(1);
        const [notes] = client.localListing('root')!.children;
        expect(notes!.integrity).toBe(PENDING);
        expect(integrityIssues(notes!)).toEqual([]);
        expect(client.rowSettled('notes.md')).toBe(false);
        expect(client.search('notes')).toEqual([]);

        release();
        await building;
        const checked = client.localListing('root')!.children[0]!;
        expect(checked.integrity).toMatchObject({ metadata: 'unknown-signer', version: null });
        expect(integrityIssues(checked).map((issue) => issue.integrity)).toEqual([
            'unknown-signer',
        ]);
        expect(client.rowSettled('notes.md')).toBe(true);
        expect(client.search('notes').map((hit) => hit.node.id)).toEqual(['notes.md']);
    });

    test('a check that ran and failed reads Couldn’t check, never nothing', async () => {
        const { client, release } = heldVerdicts(async () => {
            throw new Error('HushOS couldn’t load the people you trust.');
        });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.localListing('root')?.children.length ?? 0).toBe(1);
        release();
        await building;
        const checked = client.localListing('root')!.children[0]!;
        expect(checked.integrity).toMatchObject({ metadata: 'unchecked', version: null });
        expect(integrityIssues(checked).map((issue) => issue.integrity)).toEqual(['unchecked']);
    });

    test('a verdict checked under an older trust set never lands over a recheck’s', async () => {
        // The first check, under the trust as it was, answers last.
        let asked = 0;
        const { client, release } = heldVerdicts(async () => {
            if (++asked > 1) return 'verified';
            await new Promise((done) => setTimeout(done, 30));
            return 'unknown-signer';
        });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.localListing('root')?.children.length ?? 0).toBe(1);
        // The person checks the writer meanwhile: the recheck is asked after the first check.
        const rechecked = client.recheckIntegrity();
        release();
        await Promise.all([building, rechecked]);
        expect(shownIntegrity(client.localListing('root')!.children[0]!.integrity)?.metadata).toBe(
            'verified',
        );
    });
});

/* A tree of five batches, whose checks wait in the workers. */
describe('a tree’s checks, batch after batch', () => {
    function large(signers?: () => Promise<unknown>) {
        const s = server();
        s.folder('root', null);
        for (let index = 0; index < 1_900; index++) s.file(`f${index}`, 'root');
        let answers = gated<void>();
        const checks: { signers: unknown; rows: number; last: string }[] = [];
        let trusted = 'as it was';
        const client = createDriveClient(
            (async (operation: string, input: { signers?: unknown; nodes: { id: string }[] }) => {
                if (operation !== 'driveVerify') return rpc(operation as never, input as never);
                checks.push({
                    signers: input.signers,
                    rows: input.nodes.length,
                    last: input.nodes.at(-1)!.id,
                });
                await answers.held;
                return {
                    nodes: input.nodes.map(({ id }) => ({
                        id,
                        metadata: 'verified',
                        versions: [],
                    })),
                };
            }) as unknown as Rpc,
            s.api,
            {
                mirror: createMemoryMirror(),
                signers: async () => (signers ? signers() : trusted) as never,
            },
        );
        const count = () => client.localListing('root')?.children.length ?? 0;
        return {
            s,
            client,
            checks,
            count,
            trust: (now: string) => (trusted = now),
            release: () => answers.release(),
            /* Those asked from now on wait again. */
            hold: () => (answers = gated<void>()),
        };
    }

    test('two are with the workers at a time, and the rows open meanwhile; each goes by who is trusted then', async () => {
        const { client, checks, release, count, trust } = large();
        const building = client.buildCatalogue(WS);
        await expect.poll(count).toBe(1_900);
        expect(checks).toHaveLength(2);
        expect(client.rowSettled('f1899')).toBe(false);
        expect(client.catalogueState.phase).toBe('opening');

        // Somebody removed while the rest wait vouches for none of them.
        trust('one less');
        release();
        await building;
        expect(checks.map(({ signers }) => signers)).toEqual([
            'as it was',
            'as it was',
            ...checks.slice(2).map(() => 'one less'),
        ]);
        expect(checks.reduce((sum, { rows }) => sum + rows, 0)).toBe(1_901);
        expect(client.localListing('root')!.children.every(({ id }) => client.rowSettled(id))).toBe(
            true,
        );
    });

    test.each(['checked to the end', 'locked with some still waiting'])(
        'after a tree %s, the next one has two with the workers again, and is checked whole',
        async (ended) => {
            const { client, checks, release, hold, count } = large();
            const first = client.buildCatalogue(WS).catch(() => {});
            await expect.poll(count).toBe(1_900);
            if (ended === 'checked to the end') {
                release();
                await first;
                client.close();
            } else {
                client.close();
                release();
                await new Promise((resolve) => setTimeout(resolve, 20));
            }

            hold();
            const before = checks.length;
            const second = client.buildCatalogue(WS);
            await expect.poll(count).toBe(1_900);
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(checks.length - before).toBe(2);
            release();
            await second;
            expect(
                client.localListing('root')!.children.every(({ id }) => client.rowSettled(id)),
            ).toBe(true);
        },
    );

    test('what a poll hears while they wait is taken in at once, and checked after them', async () => {
        const { s, client, checks, release, count } = large();
        const building = client.buildCatalogue(WS);
        await expect.poll(count).toBe(1_900);
        // Another device's folder, with something in it.
        s.folder('new', 'root');
        s.file('inside', 'new');
        await client.changesSince(WS, await head(s));
        expect(client.writeRefusal(WS)).not.toBeNull();
        // A press waits for the news alone, not for any of the checks.
        await client.awaitFeed(WS);
        await expect
            .poll(() => client.localListing('new')?.children.map(({ id }) => id))
            .toEqual(['inside']);
        expect(client.rowSettled('new')).toBe(false);
        expect(client.catalogueState.phase).toBe('opening');
        expect(checks).toHaveLength(2);
        release();
        await building;
        expect(client.catalogueState.phase).toBe('ready');
        expect(checks.at(-1)!.last).toBe('inside');
        expect(client.rowSettled('inside')).toBe(true);
    });

    test('a write that waits while the last checks do brings the feed in itself', async () => {
        const { s, client, release, count } = large();
        const building = client.buildCatalogue(WS);
        await expect.poll(count).toBe(1_900);
        // A listing told of the change; no poll has.
        s.folder('root', null);
        s.api.children = (async () => ({
            folder: s.rows.get('root')!.node,
            ancestors: [],
            children: [],
        })) as never;
        // Its own check waits like the others.
        void client.listFolder('root');
        await expect.poll(() => client.writeRefusal(WS)).not.toBeNull();
        await client.awaitFeed(WS);
        expect(client.catalogueState.phase).toBe('opening');
        release();
        await building;
    });

    test('a tree opened again after access came back takes writes once it is open, before its checks are in', async () => {
        const { s, client, release, hold, count } = large();
        release();
        await client.buildCatalogue(WS);
        const changes = s.api.changes.bind(s.api);
        s.api.changes = async () => {
            throw new DriveApiError('Not found.', 'not-found', 404);
        };
        await client.catchUp().catch(() => {});
        expect(count()).toBe(0);
        s.api.changes = changes;
        hold();
        void client.buildCatalogue(WS);
        await expect.poll(count).toBe(1_900);
        await client.awaitFeed(WS);
        expect(client.catalogueState.phase).toBe('opening');
        release();
    });

    test('those still asking whom to trust as Drive locks hold up nothing after it, and are never sent', async () => {
        const stuck = gated<void>();
        let asked = 0;
        const { client, checks, release, count } = large(async () => {
            // Each check asks twice: as it comes, and again as it goes. The first two go at once.
            const call = ++asked;
            if (call === 2 || call === 4) await stuck.held;
            return 'as it was';
        });
        void client.buildCatalogue(WS).catch(() => {});
        await expect.poll(count).toBe(1_900);
        expect(checks).toHaveLength(0);
        client.close();
        release();
        await client.buildCatalogue(WS);
        expect(client.rowSettled('f1899')).toBe(true);
        const sent = checks.length;
        stuck.release();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(checks).toHaveLength(sent);
    });

    test('nor does one that comes back only then take the next session’s places', async () => {
        const stuck = gated<void>();
        let asked = 0;
        const { client, checks, release, count } = large(async () => {
            if (++asked === 1) await stuck.held;
            return 'as it was';
        });
        void client.buildCatalogue(WS).catch(() => {});
        await expect.poll(count).toBe(1_900);
        client.close();
        const before = checks.length;
        const second = client.buildCatalogue(WS);
        await expect.poll(count).toBe(1_900);
        stuck.release();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(checks.length - before).toBe(2);
        release();
        await second;
    });

    test('what the rows and their photos say is asked as part of it, so neither waits for the checks', async () => {
        const s = server();
        s.folder('root', null);
        s.file('f', 'root');
        const asked: [string, unknown][] = [];
        const client = createDriveClient(
            (async (operation: string, input: unknown, options?: { build?: boolean }) => {
                asked.push([operation, options?.build]);
                if (operation === 'driveOpenPhotos') return { photos: [null] };
                return rpc(operation as never, input as never);
            }) as unknown as Rpc,
            s.api,
            { mirror: createMemoryMirror(), signers: async () => ({}) as never },
        );
        await client.buildCatalogue(WS);
        const [row] = client.localListing('root')!.children;
        await client.openPhotos([
            {
                ...row!,
                metadata: { name: 'f', attributes: { photo: 'sealed' } } as never,
                currentVersion: { id: 'v' } as never,
            },
        ]);
        for (const operation of ['driveOpenNodes', 'driveVerify', 'driveOpenPhotos'])
            expect(asked.filter(([asks]) => asks === operation).at(-1)).toEqual([operation, true]);
    });

    test('a lock drops those that wait: none goes to the next session', async () => {
        const { client, checks, release, count } = large();
        void client.buildCatalogue(WS).catch(() => {});
        await expect.poll(count).toBe(1_900);
        client.close();
        release();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(checks).toHaveLength(2);
        // Nor do they leave the next one's own without a place.
        await client.buildCatalogue(WS);
        expect(client.rowSettled('f1899')).toBe(true);
    });
});

/*
 * Rule 9's write gate (docs/fast-open-design.md, write-gate.ts): once a client has drawn rows from
 * the device's copy or built its catalogue, every write to its workspace that goes through the
 * gated api is refused while its feed isn't at the server's head, and goes once it is. What is
 * shown never goes back for it.
 */
type Server = ReturnType<typeof server>;
const allVerified = async (_ws: string, nodes: { id: string }[]) =>
    nodes.map((n) => ({
        id: n.id,
        metadata: 'verified' as const,
        via: null,
        metadataRekey: null,
        versions: [],
    }));
/* A tab whose requests go through the write gate, and the writes that reached the server. */
function gatedTab(
    s: Server,
    mirror: TreeMirror,
    options: {
        worker?: Rpc;
        verify?: typeof allVerified;
        graceMs?: number;
        gate?: WriteGate;
    } = {},
) {
    const gate = options.gate ?? createWriteGate();
    const sent: string[] = [];
    const begun = new Map<string, { id: string; parentId: string }>();
    const base = {
        ...s.api,
        // Numbered as the real server numbers (packages/db nextChangeSeq): one for each item a write
        // changes, named in its reply, and none for a write that changes none (an upload begun).
        trash: async (_ws: string, nodeId: string) => {
            sent.push(`trash ${nodeId}`);
            s.trash(nodeId);
            return { node: s.rows.get(nodeId)!.node };
        },
        trashBatch: async (_ws: string, nodeIds: string[]) => {
            sent.push(`trashBatch ${nodeIds.join(' ')}`);
            return {
                results: nodeIds.map((id) => {
                    if (!s.rows.has(id)) return { id, status: 'refused', reason: 'not-found' };
                    s.trash(id);
                    const { changeSeq } = s.rows.get(id)!.node;
                    return { id, status: 'trashed', trashedAt: 'now', changeSeq };
                }),
            };
        },
        purgeBatch: async (_ws: string, nodeIds: string[]) => {
            sent.push(`purgeBatch ${nodeIds.join(' ')}`);
            return {
                results: nodeIds.map((id) => {
                    if (!s.rows.has(id)) return { id, status: 'refused', reason: 'not-found' };
                    s.purge(id);
                    return { id, status: 'purged', changeSeq: s.rows.get(id)!.node.changeSeq };
                }),
            };
        },
        createFolders: async (_ws: string, folders: { id: string; parentId: string }[]) => {
            sent.push(`createFolders ${folders.map((folder) => folder.id).join(' ')}`);
            for (const { id, parentId } of folders) s.folder(id, parentId);
            const nodes = folders.map((folder) => s.rows.get(folder.id)!.node);
            return { nodes, changeSeq: nodes.at(-1)!.changeSeq };
        },
        beginUpload: async (_ws: string, input: { node: { id: string; parentId: string } }) => {
            sent.push(`beginUpload ${input.node.id}`);
            const upload = { id: `upload-${input.node.id}`, nodeId: input.node.id };
            begun.set(upload.id, input.node);
            return { upload, parts: [], urlExpiresAt: '' };
        },
        completeUpload: async (_ws: string, uploadId: string) => {
            sent.push(`completeUpload ${uploadId}`);
            const { id, parentId } = begun.get(uploadId)!;
            s.file(id, parentId);
            return { status: 'completed', published: true, node: s.rows.get(id)!.node };
        },
        abortUpload: async (_ws: string, uploadId: string) => {
            sent.push(`abortUpload ${uploadId}`);
            return { aborted: true };
        },
        attachUpload: async (
            _ws: string,
            uploadId: string,
            input: { mode: string; node?: { id: string; parentId: string } },
        ) => {
            sent.push(`attachUpload ${uploadId}`);
            // A sibling's reply names the node it published; a same-node attach, the file it replaced.
            if (input.node) s.file(input.node.id, input.node.parentId);
            else s.rename('a.md', 'a.md');
            const { node } = s.rows.get(input.node?.id ?? 'a.md')!;
            return { status: 'completed', published: true, node };
        },
    } as unknown as DriveApi;
    const api = gate.wrap(base);
    const client = createDriveClient(options.worker ?? rpc, api, {
        mirror,
        verify: options.verify ?? allVerified,
        writeGate: gate,
        // Refused at once while behind, unless a test lets it wait for the feed.
        writeGraceMs: options.graceMs ?? 0,
    });
    return { client, api, base, sent };
}
/* Where the server's feed stands now: a poll from here is empty. */
async function head(s: Server) {
    return (await s.api.changes(WS, 0, 100_000)).nextCursor;
}
/* The tab's own pulls (the app's polls name no page size), each where it started. */
function recordPulls(base: DriveApi) {
    const sinces: number[] = [];
    const changes = base.changes.bind(base);
    base.changes = async (ws, since, limit) => {
        if (limit !== undefined) sinces.push(since);
        return changes(ws, since, limit);
    };
    return sinces;
}
/* Pulls (not the app's polls) that fail while `failing.on`. */
function failingPulls(base: DriveApi) {
    const failing = { on: false };
    const changes = base.changes.bind(base);
    base.changes = async (ws, since, limit) => {
        if (failing.on && limit !== undefined) throw new Error('Failed to fetch');
        return changes(ws, since, limit);
    };
    return failing;
}
async function builtTab(s: Server, options: Parameters<typeof gatedTab>[2] = {}) {
    const mirror = createMemoryMirror();
    await tab(s.api, mirror).buildCatalogue(WS);
    const gated = gatedTab(s, mirror, options);
    await gated.client.buildCatalogue(WS);
    expect(gated.client.catalogueState.phase).toBe('ready');
    return { ...gated, mirror };
}

describe('the write gate', () => {
    test('a poll that fails closes it, and the next poll, even an empty one, opens it again', async () => {
        const s = shelves();
        const { client, api, base, sent } = await builtTab(s);
        await api.trash(WS, 'a.md');
        expect(sent).toEqual(['trash a.md']);

        const changes = base.changes.bind(base);
        base.changes = async () => {
            throw new Error('Failed to fetch');
        };
        await expect(client.changesSince(WS, 0)).rejects.toThrow('Failed to fetch');
        await expect(api.trash(WS, 'b.md')).rejects.toThrow(NOT_CAUGHT_UP);
        expect(sent).toEqual(['trash a.md']);

        base.changes = changes;
        const page = await client.changesSince(WS, await head(s));
        expect(page.changes).toEqual([]);
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
        await api.trash(WS, 'b.md');
        expect(sent).toEqual(['trash a.md', 'trash b.md']);
    });

    test('that closes while an earlier version’s list is read lets nothing be sealed from it', async () => {
        const s = shelves();
        const asked: string[] = [];
        const inner = worker();
        const version = (id: string) => ({ id, objectId: id, supersededAt: null }) as never;
        const { client, base, sent } = await builtTab(s, {
            worker: (async (operation: string, input: never) => {
                asked.push(operation);
                if (operation === 'driveOpenVersions')
                    return { versions: [{ plaintextSize: 1, thumbnailBytes: 0 }] };
                return inner(operation as never, input);
            }) as unknown as Rpc,
            verify: async (_ws, nodes) =>
                nodes.map((n) => ({
                    id: n.id,
                    metadata: 'verified' as const,
                    via: null,
                    metadataRekey: null,
                    versions: ((n as { versions?: { id: string }[] }).versions ?? []).map(
                        ({ id }) => ({
                            id,
                            integrity: 'verified' as const,
                            via: null,
                            rekey: null,
                        }),
                    ),
                })) as never[],
        });
        s.rows.get('a.md')!.node.currentVersion = version('now');
        base.children = async () =>
            ({
                folder: s.rows.get('docs')!.node,
                ancestors: [],
                children: [s.rows.get('a.md')!.node],
                nextCursor: null,
            }) as never;
        base.history = async () => {
            // The device falls behind meanwhile.
            base.changes = async () => {
                throw new Error('Failed to fetch');
            };
            await client.changesSince(WS, 0).catch(() => {});
            return { versions: [version('before')], pastKeys: [], nextCursor: null } as never;
        };
        const node = (await client.listFolder('docs')).children[0]!;
        await expect(client.restoreVersion(node, 'before')).rejects.toThrow(NOT_CAUGHT_UP);
        expect(asked).toContain('driveOpenVersions');
        expect([asked.includes('driveRestoreVersion'), sent]).toEqual([false, []]);
    });

    test('two of this session’s own writes at once never close it on each other, and are filed later as its own', async () => {
        const s = shelves();
        const { client, api, base, sent } = await builtTab(s);
        const before = await head(s);
        // No pull gets through: only the replies say where the server stands.
        const pulls = gated<ChangeFeed>();
        const changes = base.changes.bind(base);
        base.changes = (ws, since, limit) =>
            limit === undefined ? changes(ws, since, limit) : pulls.after(() => changes(ws, since));
        // Answered in the other order than they landed: between the two, a number nobody explained.
        const first = gated<void>();
        const trash = base.trash.bind(base);
        base.trash = async (ws, id) => {
            const reply = await trash(ws, id);
            if (id === 'a.md') await first.held;
            return reply;
        };
        const slower = api.trash(WS, 'a.md');
        const faster = api.trash(WS, 'b.md');
        await expect.poll(() => client.writeRefusal(WS, null)).toBe(ROW_UNSETTLED);
        first.release();
        await slower;
        // Both are explained: a third goes, with nothing pulled yet.
        expect(client.writeRefusal(WS, null)).toBeNull();
        await api.trash(WS, 'notes.md');
        expect(sent).toEqual(['trash a.md', 'trash b.md', 'trash notes.md']);
        // Nor does the poll that reports all three close it; it files them.
        const page = await client.changesSince(WS, before);
        expect(page.changes).toHaveLength(3);
        expect(client.writeRefusal(WS, null)).toBeNull();
        pulls.release();
        await faster;
        await expect.poll(() => childIds(client, 'docs')).toEqual([]);
    });

    test('another device’s change between two of this session’s own holds writes until it is filed', async () => {
        const s = shelves();
        const { client, api, base } = await builtTab(s);
        const pulls = gated<ChangeFeed>();
        const changes = base.changes.bind(base);
        base.changes = (ws, since, limit) =>
            limit === undefined ? changes(ws, since, limit) : pulls.after(() => changes(ws, since));
        await api.trash(WS, 'a.md');
        // Docs re-keyed elsewhere; this tab's next write lands after it.
        s.rekey('docs');
        const second = api.trash(WS, 'b.md');
        await expect.poll(() => client.writeRefusal(WS, null)).toBe(ROW_UNSETTLED);
        pulls.release();
        // Filed before the write resolves, so the operation's next step goes.
        await second;
        expect(client.writeRefusal(WS, null)).toBeNull();
    });

    test('a folder of many small files goes up over six slots beside other writes, none of them refused', async () => {
        const s = shelves();
        for (let index = 0; index < 400; index++) s.file(`old-${index}.md`, 'photos');
        const gate = createWriteGate();
        const mirror = createMemoryMirror();
        const { client, api, base } = gatedTab(s, mirror, { gate, graceMs: 15_000 });
        await client.buildCatalogue(WS);
        // Replies come back in another order than the server took the writes in.
        const late = async (turns: number) => {
            for (let turn = 0; turn < turns; turn++)
                await new Promise((resolve) => setImmediate(resolve));
        };
        // And a pull takes a while.
        const changes = base.changes.bind(base);
        base.changes = async (ws, since, limit) => {
            const page = await changes(ws, since, limit);
            if (limit !== undefined) await late(5);
            return page;
        };
        let sealing = 0;
        const h = harness({
            gate,
            slots: 6,
            writable: (ws) => client.admitWrite(ws),
            // While each is sealed, another of this session's own writes lands: a drag full of
            // files to the Trash, say. Its news is still to be pulled when the upload begins.
            prepareHold: async () => {
                void api.trash(WS, `old-${sealing++}.md`);
                await late(1);
            },
            openNodes: async () => ({ parent: transferNode('docs', 'root') }),
        });
        let landed = 0;
        h.api.completeUpload = async (_ws, uploadId) => {
            const turn = ++landed;
            s.file(uploadId, 'docs');
            const published = s.rows.get(uploadId)!.node;
            await late((turn * 7) % 5);
            return { status: 'completed', published: true, node: published };
        };
        const ids = h.manager.enqueue(
            Array.from({ length: 60 }, (_, index) => ({
                file: fakeFile(CHUNK, `small-${index}.bin`),
                parent: transferNode('docs', 'root'),
            })),
        );
        const status = () => ids.map((id) => h.item(id!).error ?? h.item(id!).status);
        let renames = 0;
        // Meanwhile another device changes things now and then, and the app polls.
        while (
            status().some((one) => ['queued', 'preparing', 'uploading', 'completing'].includes(one))
        ) {
            // Once for every ten files that land, however long they take to.
            if (landed >= 10 * (renames + 1)) s.rename('notes.md', `notes-${++renames}.md`);
            await client.changesSince(WS, await head(s));
            await late(3);
        }
        expect(status().filter((one) => one !== 'done')).toEqual([]);
        // Only the other device's changes had any sealed again, never this session's own.
        expect(sealing).toBeLessThan(2 * ids.length);
        await client.catchUp();
        expect(childIds(client, 'docs')).toHaveLength(62);
        await api.trash(WS, 'a.md');
    });

    test('a completion answered again, the file changed by someone else since, is no change of this session’s', async () => {
        const s = shelves();
        const { client, api, base } = await builtTab(s);
        // Nothing but the replies is heard.
        base.changes = () => new Promise(() => {});
        s.rename('a.md', 'renamed-elsewhere.md');
        base.completeUpload = async () => ({
            status: 'completed',
            published: false,
            node: s.rows.get('a.md')!.node,
        });
        void api.completeUpload(WS, 'u', []);
        await expect.poll(() => client.writeRefusal(WS, null)).toBe(ROW_UNSETTLED);
    });

    test('a write while news is being filed is refused at once, never held for the feed', async () => {
        const s = shelves();
        const { client, api, base, sent } = await builtTab(s);
        s.rename('a.md', 'a-renamed.md');
        const pulls = gated<ChangeFeed>();
        const changes = base.changes.bind(base);
        base.changes = (ws, since, limit) =>
            limit === undefined ? changes(ws, since, limit) : pulls.after(() => changes(ws, since));
        await client.changesSince(WS, 0);
        // Settles before the catch-up does: it waited for nothing.
        await expect(api.trash(WS, 'b.md')).rejects.toThrow(ROW_UNSETTLED);
        expect(sent).toEqual([]);
        pulls.release();
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
    });

    test('a poll that brings news closes it at once, until a catch-up has filed that news', async () => {
        const s = shelves();
        const { client, api, base, sent } = await builtTab(s);
        s.rename('a.md', 'a-renamed.md');
        const pulls = gated<ChangeFeed>();
        const changes = base.changes.bind(base);
        base.changes = (ws, since, limit) =>
            limit === undefined ? changes(ws, since, limit) : pulls.after(() => changes(ws, since));

        await client.changesSince(WS, 0);
        await expect(api.trash(WS, 'b.md')).rejects.toThrow(ROW_UNSETTLED);
        pulls.release();
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
        expect(client.search('renamed').map((hit) => hit.node.id)).toEqual(['a.md']);
        await api.trash(WS, 'b.md');
        expect(sent).toEqual(['trash b.md']);
    });

    test('a change by another device on a page asked for ahead closes it before the page before is written', async () => {
        const s = shelves();
        for (let index = 0; index < 540; index++) s.file(`old-${index}.md`, 'photos');
        const { client, api, base, mirror } = await builtTab(s);
        for (let index = 0; index < 540; index++) await api.trash(WS, `old-${index}.md`);
        const changes = base.changes.bind(base);
        base.changes = async (ws, since, limit) => {
            const page = await changes(ws, since, limit);
            // Changed once the first page was answered: only the next one says so.
            if (page.hasMore) s.rekey('docs');
            return page;
        };
        const writing = gated<void>();
        const apply = mirror.apply.bind(mirror);
        mirror.apply = async (...args) => {
            await writing.held;
            return apply(...args);
        };
        expect(client.writeRefusal(WS, null)).toBeNull();
        const pulling = client.catchUp();
        await expect.poll(() => client.writeRefusal(WS, null)).toBe(ROW_UNSETTLED);
        writing.release();
        await pulling;
        expect(client.writeRefusal(WS, null)).toBeNull();
    });

    test('an empty page that says resync closes it until a refile, which takes out what was deleted unnamed', async () => {
        const s = shelves();
        const { client, api } = await builtTab(s);
        const before = await head(s);
        // b.md deleted forever, and its tombstone gone from the server since.
        s.purge('b.md');
        s.expire('b.md');

        const page = await client.changesSince(WS, before);
        expect(page).toMatchObject({ changes: [], resync: true });
        await expect(api.trash(WS, 'a.md')).rejects.toThrow(ROW_UNSETTLED);
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
        expect(childIds(client, 'docs')).toEqual(['a.md']);
        expect(client.search('b.md')).toEqual([]);
    });

    test('a catch-up that keeps finding the mirror moved stays behind, filing nothing, until one gets through', async () => {
        const s = shelves();
        const base = createMemoryMirror();
        await tab(s.api, base).buildCatalogue(WS);
        // Another tab keeps pulling past this one: the mirror never stands where its pull ended.
        const moving = { on: false };
        const mirror: TreeMirror = {
            ...base,
            snapshot: async (ws) => {
                const snapshot = await base.snapshot(ws);
                return moving.on ? { ...snapshot, cursor: snapshot.cursor + 1 } : snapshot;
            },
        };
        const { client, api, base: server } = gatedTab(s, mirror);
        await client.buildCatalogue(WS);
        const failing = failingPulls(server);
        s.rename('a.md', 'a-renamed.md');
        // A catch-up that fails: the next one refiles from the mirror.
        failing.on = true;
        await expect(client.catchUp()).rejects.toThrow('Failed to fetch');
        failing.on = false;

        moving.on = true;
        await client.catchUp();
        await expect(api.trash(WS, 'b.md')).rejects.toThrow(NOT_CAUGHT_UP);
        // Nothing of the moving mirror was filed.
        expect(client.search('renamed')).toEqual([]);
        expect(client.search('a.md').map((hit) => hit.node.id)).toEqual(['a.md']);

        moving.on = false;
        await client.changesSince(WS, await head(s));
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
        expect(client.search('renamed').map((hit) => hit.node.id)).toEqual(['a.md']);
    });

    test('a refile that finds another tab ahead pulls on from where the mirror stands, not from the start', async () => {
        const s = shelves();
        const base = createMemoryMirror();
        const other = tab(s.api, base);
        await other.buildCatalogue(WS);
        let partway = false;
        const mirror: TreeMirror = {
            ...base,
            snapshot: async (ws) => {
                if (partway) {
                    partway = false;
                    // Meanwhile the other tab pulls three more changes.
                    s.file('c.md', 'docs');
                    s.file('d.md', 'docs');
                    s.file('e.md', 'docs');
                    await other.catchUp();
                }
                return base.snapshot(ws);
            },
        };
        const { client, base: server } = gatedTab(s, mirror);
        await client.buildCatalogue(WS);
        const failing = failingPulls(server);
        s.rename('a.md', 'a-renamed.md');
        failing.on = true;
        await expect(client.catchUp()).rejects.toThrow('Failed to fetch');
        failing.on = false;

        const from = await head(s);
        const sinces = recordPulls(server);
        partway = true;
        await client.catchUp();
        // Its own pull from where it stood, then on from the other tab's cursor.
        expect(sinces).toEqual([expect.any(Number), await head(s)]);
        expect(sinces[0]).toBeLessThan(from);
        expect(childIds(client, 'docs')).toEqual(['a.md', 'b.md', 'c.md', 'd.md', 'e.md']);
        expect(client.writeRefusal(WS, null)).toBeNull();
    });

    test('a created item another tab changed, filed only from the device’s copy, is exempt no more', async () => {
        const s = shelves();
        const base = createMemoryMirror();
        const other = tab(s.api, base);
        await other.buildCatalogue(WS);
        let partway = false;
        const mirror: TreeMirror = {
            ...base,
            snapshot: async (ws) => {
                if (partway) {
                    partway = false;
                    // The other tab pulls a change of what this session made: this tab's pull
                    // never sees its page, only the copy.
                    s.rename('made', 'renamed');
                    await other.catchUp();
                }
                return base.snapshot(ws);
            },
        };
        const { client, api, base: server } = gatedTab(s, mirror);
        await client.buildCatalogue(WS);
        s.folder('made', 'root');
        await api.createFolders(WS, [{ id: 'made', parentId: 'root' }] as never);
        // A catch-up that fails: the next one refiles from the copy.
        const failing = failingPulls(server);
        s.rename('a.md', 'a-renamed.md');
        failing.on = true;
        await expect(client.catchUp()).rejects.toThrow('Failed to fetch');
        failing.on = false;
        partway = true;
        await client.catchUp();
        // Behind again (the feed out of reach): the changed item is no longer this session's own.
        server.changes = async () => {
            throw new Error('Failed to fetch');
        };
        await expect(client.changesSince(WS, 0)).rejects.toThrow('Failed to fetch');
        expect(client.writeRefusal(WS, { items: ['made'] })).toBe(NOT_CAUGHT_UP);
    });

    test('a build’s refile that finds another tab ahead pulls on through it before filing', async () => {
        const s = shelves();
        const base = createMemoryMirror();
        const other = tab(s.api, base);
        await other.buildCatalogue(WS);
        s.rename('a.md', 'a-renamed.md');
        let snapshots = 0;
        const mirror: TreeMirror = {
            ...base,
            snapshot: async (ws) => {
                // The build's own read, then the refile after its pull: the other tab pulled on.
                if (++snapshots === 2) {
                    s.file('late.md', 'root');
                    await other.catchUp();
                }
                return base.snapshot(ws);
            },
        };
        const { client, base: server } = gatedTab(s, mirror);
        const sinces = recordPulls(server);
        await client.buildCatalogue(WS);

        expect(sinces).toHaveLength(2);
        expect(sinces[1]).toBe(await head(s));
        expect(client.catalogueState.phase).toBe('ready');
        expect(childIds(client, 'root')).toContain('late.md');
        expect(client.writeRefusal(WS, null)).toBeNull();
    });

    test('news while the last checks are awaited is pulled again as often as any, however often the first was', async () => {
        const s = shelves();
        const base = createMemoryMirror();
        const other = tab(s.api, base);
        await other.buildCatalogue(WS);
        s.rename('a.md', 'a-renamed.md');
        let snapshots = 0;
        const mirror: TreeMirror = {
            ...base,
            snapshot: async (ws) => {
                // Another tab pulls on between this one's pull and its read: twice, and once again later.
                if ([2, 3, 5].includes(++snapshots)) {
                    s.file(`late${snapshots}.md`, 'root');
                    await other.catchUp();
                }
                return base.snapshot(ws);
            },
        };
        const checks = gated<void>();
        const { client } = gatedTab(s, mirror, {
            verify: async (ws, nodes) => (await checks.held, allVerified(ws, nodes)),
        });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
        expect(snapshots).toBe(4);
        const before = await head(s);
        s.rename('b.md', 'b-renamed.md');
        // A deletion takes the mirror's rows to say what is left.
        s.purge('notes.md');
        await client.changesSince(WS, before);
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
        expect(snapshots).toBe(6);
        checks.release();
        await building;
        expect(client.search('b-renamed')).toHaveLength(1);
    });

    /* A tab whose tree is open while its last checks are awaited, and which then hears of `change`. */
    async function drainingTab(
        s: Server,
        change: (client: ReturnType<typeof tab>, base: DriveApi) => void | Promise<void>,
        options: { mirror?: TreeMirror; worker?: Rpc } = {},
    ) {
        const checks = gated<void>();
        const { client, base } = gatedTab(s, options.mirror ?? createMemoryMirror(), {
            worker: options.worker ?? worker(),
            verify: async (ws, nodes) => (await checks.held, allVerified(ws, nodes)),
        });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
        const before = await head(s);
        await change(client, base);
        await client.changesSince(WS, before);
        expect(client.writeRefusal(WS, null)).toBe(ROW_UNSETTLED);
        const names = (id: string) =>
            client
                .localListing(id)
                ?.children.map(({ name }) => name)
                .sort();
        return { client, names, finish: () => (checks.release(), building) };
    }

    test('news that names what it changed is taken in by itself while the last checks are awaited', async () => {
        const base = createMemoryMirror();
        let whole = 0;
        const s = shelves();
        const { client, names, finish } = await drainingTab(
            s,
            () => {
                s.rename('b.md', 'b-renamed.md');
                s.move('a.md', 'photos');
                s.trash('p1');
                s.folder('new', 'root');
                s.file('inside', 'new');
                // Named after what is in it now.
                s.rename('new', 'renamed');
            },
            {
                mirror: {
                    ...base,
                    // The whole copy, read again, takes longer than anybody waits.
                    snapshot: (ws) => (++whole === 1 ? base.snapshot(ws) : new Promise(() => {})),
                },
            },
        );
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
        expect(client.catalogueState.phase).toBe('opening');
        expect(names('docs')).toEqual(['b-renamed.md']);
        expect(names('photos')).toEqual(['a.md', 'p0', 'p2', 'p3', 'p4']);
        await expect.poll(() => names('new')).toEqual(['inside']);
        await finish();
        expect(client.catalogueState.phase).toBe('ready');
    });

    test('what the news doesn’t name is taken in from the whole copy, also while the last checks are awaited', async () => {
        const gone = shelves();
        const first = await drainingTab(gone, () => gone.purge('docs'));
        await first.finish();
        expect(first.client.search('a.md')).toHaveLength(0);

        // Out of a folder that is gone for good, with what is in it, which nothing names.
        const back = shelves();
        back.folder('outer', 'root');
        back.move('docs', 'outer');
        back.purge('outer');
        const second = await drainingTab(back, () => back.move('docs', 'photos'));
        await second.finish();
        expect(second.names('docs')).toEqual(['a.md', 'b.md']);

        // Into a folder this device never heard of.
        const missed = shelves();
        const third = await drainingTab(missed, () => {
            missed.folder('missed', 'root');
            missed.rows.get('missed')!.node.changeSeq = 1;
            missed.file('late.md', 'missed');
        });
        await third.finish();
        expect(third.names('missed')).toEqual(['late.md']);
    });

    test('a folder listed before the news of its new key waits to open again, also while the last checks are awaited', async () => {
        const s = shelves();
        const holding = { on: false };
        const reopened = gated<void>();
        const opener = worker() as unknown as (o: string, i: never) => Promise<unknown>;
        const { client, finish } = await drainingTab(
            s,
            async (client, base) => {
                s.folder('new', 'root');
                const listed = s.rows.get('new')!.node;
                (base as { children?: unknown }).children = async () => ({
                    folder: listed,
                    ancestors: [s.rows.get('root')!.node],
                    children: [],
                    nextCursor: null,
                });
                // Its key is with the worker, its own check still out.
                void client.listFolder('root');
                await new Promise((resolve) => setTimeout(resolve, 20));
                s.rekey('new');
                holding.on = true;
            },
            {
                worker: (async (operation: string, input: never) => {
                    if (holding.on) await reopened.held;
                    return opener(operation, input);
                }) as unknown as Rpc,
            },
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(client.writeRefusal(WS, null)).toBe(ROW_UNSETTLED);
        reopened.release();
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
        await finish();
    });

    test('a build whose last catch-up gave up ends behind, and the next poll puts it right', async () => {
        const s = shelves();
        const base = createMemoryMirror();
        await tab(s.api, base).buildCatalogue(WS);
        const moving = { on: false };
        const mirror: TreeMirror = {
            ...base,
            snapshot: async (ws) => {
                const snapshot = await base.snapshot(ws);
                return moving.on ? { ...snapshot, cursor: snapshot.cursor + 1 } : snapshot;
            },
        };
        const checks = gated<void>();
        const { client, api } = gatedTab(s, mirror, {
            verify: async (ws, nodes) => (await checks.held, allVerified(ws, nodes)),
        });
        const building = client.buildCatalogue(WS);
        // The build's pull is in; its rows' checks are still out.
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
        const before = await head(s);
        // Then a deletion goes by unnamed: the build's last catch-up refiles, and the mirror moves.
        s.purge('b.md');
        s.expire('b.md');
        await client.changesSince(WS, before);
        moving.on = true;
        checks.release();
        await building;

        expect(client.catalogueState.phase).toBe('ready');
        await expect(api.trash(WS, 'a.md')).rejects.toThrow(NOT_CAUGHT_UP);
        moving.on = false;
        await client.changesSince(WS, await head(s));
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
        expect(client.search('b.md')).toEqual([]);
    });

    test('a row the device drew that the pull changed holds writes until it has opened again', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);
        s.rename('a.md', 'a-renamed.md');
        // The worker's second batch waits for the feed; every one after it waits for `rest`.
        const feedHeard = gated<void>();
        const rest = gated<void>();
        const inner = worker();
        let calls = 0;
        const opener = (async (operation: string, input: never) => {
            const call = ++calls;
            if (call === 2) await feedHeard.held;
            if (call >= 3) await rest.held;
            return (inner as (o: string, i: never) => Promise<unknown>)(operation, input);
        }) as unknown as Rpc;
        const feed = gated<ChangeFeed>();
        const { client, api, base } = gatedTab(s, mirror, { worker: opener });
        const changes = base.changes.bind(base);
        base.changes = (...args) => feed.after(() => changes(...args));
        client.want({ folder: 'docs' });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => client.catalogueState.opened).toBeGreaterThan(0);
        await expect(api.trash(WS, 'b.md')).rejects.toThrow(STILL_CATCHING_UP);

        feed.release();
        feedHeard.release();
        await expect.poll(() => client.rowSettled('b.md')).toBe(true);
        // The pull is filed, but the worker still holds a.md's key as the device drew it.
        expect(client.rowSettled('a.md')).toBe(false);
        await expect(api.trash(WS, 'b.md')).rejects.toThrow(ROW_UNSETTLED);

        rest.release();
        await building;
        expect(client.writeRefusal(WS, null)).toBeNull();
        await api.trash(WS, 'b.md');
    });

    test('what this session made may still be removed or completed while behind, and nothing else', async () => {
        const s = shelves();
        const { client, api, base, sent } = await builtTab(s);
        await api.createFolders(WS, [{ id: 'made', parentId: 'root' }] as never);
        await api.beginUpload(WS, {
            node: { existing: false, id: 'uploaded', parentId: 'docs' },
        } as never);
        // Made in another place: it exempts nothing here, whatever its id.
        await api.createFolders('elsewhere', [{ id: 'a.md', parentId: 'top' }] as never);

        // Offline for the feed from here: behind, and no catch-up gets through.
        base.changes = async () => {
            throw new Error('Failed to fetch');
        };
        await expect(client.changesSince(WS, 0)).rejects.toThrow('Failed to fetch');
        sent.length = 0;

        // A save run's clean-up of its own outputs, and an upload it began.
        await api.trashBatch(WS, ['made', 'uploaded']);
        await api.completeUpload(WS, 'upload-uploaded', []);
        // Aborting an upload touches nothing the device drew (what a lock's clean-up sends).
        await api.abortUpload(WS, 'upload-other');
        expect(sent).toEqual([
            'trashBatch made uploaded',
            'completeUpload upload-uploaded',
            'abortUpload upload-other',
        ]);
        // The server chose the upload's id: it names an upload to complete, never an item to remove.
        await expect(api.trash(WS, 'upload-uploaded')).rejects.toThrow(NOT_CAUGHT_UP);
        // Nothing new is wrapped under what it made: the feed may have re-keyed it meanwhile.
        await expect(
            api.createFolders(WS, [{ id: 'inner', parentId: 'made' }] as never),
        ).rejects.toThrow(NOT_CAUGHT_UP);
        await expect(api.trashBatch(WS, ['made', 'a.md'])).rejects.toThrow(NOT_CAUGHT_UP);
        await expect(api.trash(WS, 'a.md')).rejects.toThrow(NOT_CAUGHT_UP);
        await expect(
            api.createFolders(WS, [{ id: 'beside', parentId: 'root' }] as never),
        ).rejects.toThrow(NOT_CAUGHT_UP);
        expect(sent).toHaveLength(3);
    });

    test('queued work behind after one failed poll catches the feed up itself, with no other poll (a hidden tab)', async () => {
        const s = shelves();
        const { client, base } = await builtTab(s, { graceMs: 60_000 });
        const changes = base.changes.bind(base);
        base.changes = async () => {
            throw new Error('Failed to fetch');
        };
        await expect(client.changesSince(WS, 0)).rejects.toThrow('Failed to fetch');
        base.changes = changes;
        s.rename('a.md', 'a-renamed.md');
        await client.admitWrite(WS);
        expect(client.writeRefusal(WS, null)).toBeNull();
        expect(client.search('renamed').map((hit) => hit.node.id)).toEqual(['a.md']);
    });

    test('queued work through an outage asks again a few times, then says the connection, never another device', async () => {
        const s = shelves();
        const { client, base } = await builtTab(s, { graceMs: 15_000 });
        vi.useFakeTimers();
        try {
            let asked = 0;
            base.changes = async () => {
                asked++;
                throw new Error('Failed to fetch');
            };
            await expect(client.changesSince(WS, 0)).rejects.toThrow('Failed to fetch');
            asked = 0;
            const waiting = [1, 2, 3, 4, 5, 6].map(() =>
                client.admitWrite(WS).catch((error: Error) => error.message),
            );
            await vi.advanceTimersByTimeAsync(15_000);
            expect(await Promise.all(waiting)).toEqual(waiting.map(() => NOT_CAUGHT_UP));
            // Again after the first, but six uploads waiting don't each hammer the server.
            expect(asked).toBeGreaterThan(2);
            expect(asked).toBeLessThan(15);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a folder this session made may go to the Trash, and be deleted as it made it, while behind', async () => {
        const s = shelves();
        const { client, api } = await builtTab(s);
        s.folder('made', 'root');
        await api.createFolders(WS, [{ id: 'made', parentId: 'root' }] as never);
        s.move('notes.md', 'made');
        await expect(client.changesSince(WS, await head(s))).resolves.toBeDefined();
        expect(client.writeRefusal(WS, { items: ['made'] })).toBeNull();
        await api.trash(WS, 'made');
    });

    test('queued work in a new session asks for the feed at once, though the last one’s wait is still between two tries', async () => {
        const s = shelves();
        const { client, base } = await builtTab(s, { graceMs: 60_000 });
        const changes = base.changes.bind(base);
        const offline = async () => {
            throw new Error('Failed to fetch');
        };
        vi.useFakeTimers();
        try {
            base.changes = offline;
            await expect(client.changesSince(WS, 0)).rejects.toThrow('Failed to fetch');
            const before = client.admitWrite(WS).catch((error: Error) => error.message);
            await vi.advanceTimersByTimeAsync(10);
            // Locked and unlocked again within that pause.
            client.close();
            expect(await before).toBe(DRIVE_CLOSED);
            void client.open('user').catch(() => {});
            base.changes = changes;
            await client.buildCatalogue(WS);
            base.changes = offline;
            await expect(client.changesSince(WS, 0)).rejects.toThrow('Failed to fetch');
            base.changes = changes;
            // No timer moves on: only an ask at once lets it through.
            await client.admitWrite(WS);
            expect(client.writeRefusal(WS)).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    test('a write refused as behind brings the feed in, so trying it again works with no poll between', async () => {
        const s = shelves();
        const { client, api, base } = await builtTab(s);
        s.rename('notes.md', 'renamed.md');
        // A listing shows it, the app's next poll is seconds away.
        (base as { children?: unknown }).children = async () => ({
            folder: s.rows.get('root')!.node,
            ancestors: [],
            children: ['docs', 'photos', 'notes.md'].map((id) => s.rows.get(id)!.node),
            nextCursor: null,
        });
        await client.listFolder('root');
        await expect(api.trash(WS, 'a.md')).rejects.toThrow(ROW_UNSETTLED);
        await expect.poll(() => client.writeRefusal(WS)).toBeNull();
        await api.trash(WS, 'a.md');
    });

    test('another device’s change a rotation’s work lists is news, never taken for this session’s own', async () => {
        const s = shelves();
        const { client, api, base } = await builtTab(s);
        // No pull gets through: only the listing says where the server stands.
        base.changes = () => new Promise(() => {});
        s.rename('a.md', 'renamed-elsewhere.md');
        base.rotationWork = (async () => ({
            rotation: { nodeId: 'docs', targetEpoch: 5 },
            nodes: [s.rows.get('a.md')!.node],
            nextCursor: null,
            done: false,
        })) as never;
        void api.rotationWork(WS, 'docs');
        await expect.poll(() => client.writeRefusal(WS)).toBe(ROW_UNSETTLED);
    });

    test('a made item’s own change the feed names before its answer comes keeps its exemption', async () => {
        const s = shelves();
        const { client, api, base } = await builtTab(s);
        await api.createFolders(WS, [{ id: 'made', parentId: 'root' }] as never);
        const answer = gated<void>();
        const trash = base.trash.bind(base);
        base.trash = async (ws, id) => {
            const reply = await trash(ws, id);
            await answer.held;
            return reply;
        };
        const trashing = api.trash(WS, 'made');
        await client.changesSince(WS, 0);
        await expect.poll(() => client.parentOf('made')).toBe('root');
        answer.release();
        await trashing;
        base.changes = async () => {
            throw new Error('Failed to fetch');
        };
        await expect(client.changesSince(WS, 0)).rejects.toThrow('Failed to fetch');
        expect(client.writeRefusal(WS, { items: ['made'] })).toBeNull();
    });

    test('queued work waiting for the feed when its client closes is refused as that place’s, never let through', async () => {
        const s = shelves();
        const { client, base } = await builtTab(s, { graceMs: 60_000 });
        s.rename('a.md', 'a-renamed.md');
        const pulls = gated<ChangeFeed>();
        const changes = base.changes.bind(base);
        base.changes = (ws, since, limit) =>
            limit === undefined ? changes(ws, since, limit) : pulls.after(() => changes(ws, since));
        await client.changesSince(WS, 0);
        // The transfer manager's `writable`, waiting before it mints or seals anything.
        const waiting = client.admitWrite(WS);

        client.close();
        await expect(waiting).rejects.toThrow(DRIVE_CLOSED);
        pulls.release();
    });

    test('a pull no poll asked for (catchUp, a family folder’s follower) closes it until what it brought is filed', async () => {
        const s = shelves();
        const holding = { on: false, reached: false };
        const reopened = gated<void>();
        const opener = (async (operation: string, input: never) => {
            if (holding.on) {
                holding.reached = true;
                await reopened.held;
            }
            return (rpc as (o: string, i: never) => Promise<unknown>)(operation, input);
        }) as unknown as Rpc;
        const { client, api, sent } = await builtTab(s, { worker: opener });
        s.rekey('docs');
        s.rewrap('a.md');
        holding.on = true;
        const catching = client.catchUp();
        // The worker is opening what the pull changed, under keys it doesn't hold yet.
        await expect.poll(() => holding.reached).toBe(true);
        await expect(api.trash(WS, 'b.md')).rejects.toThrow(ROW_UNSETTLED);
        reopened.release();
        await catching;
        expect(client.writeRefusal(WS, null)).toBeNull();
        await api.trash(WS, 'b.md');
        expect(sent).toEqual(['trash b.md']);
    });

    test('a rebuild from an emptied copy keeps writes back until every row has opened again', async () => {
        const s = shelves();
        const holding = { on: false, reached: false };
        const reopened = gated<void>();
        const opener = (async (operation: string, input: never) => {
            if (holding.on) {
                holding.reached = true;
                await reopened.held;
            }
            return (rpc as (o: string, i: never) => Promise<unknown>)(operation, input);
        }) as unknown as Rpc;
        const { client, base, mirror } = await builtTab(s, { worker: opener });
        // Refused once: what the device held is withdrawn, the copy cleared; the worker still holds
        // the keys it opened.
        const changes = base.changes.bind(base);
        base.changes = async () => {
            throw new DriveApiError('Not found.', 'not-found', 404);
        };
        await expect(client.changesSince(WS, 0)).rejects.toThrow('Not found.');
        expect(await mirror.cursor(WS)).toBe(0);
        base.changes = changes;

        holding.on = true;
        const building = client.buildCatalogue(WS);
        await expect.poll(() => holding.reached).toBe(true);
        // The pull is in, the rows are opening again: not yet.
        expect(client.writeRefusal(WS, null)).toBe(NOT_CAUGHT_UP);
        reopened.release();
        await building;
        expect(client.catalogueState.phase).toBe('ready');
        expect(client.writeRefusal(WS, null)).toBeNull();
    });

    test('a client the page let go of leaves the gate, and comes back when it is opened again', async () => {
        const gate = createWriteGate();
        let registered = 0;
        const client = createDriveClient(rpc, gate.wrap(server().api), {
            mirror: createMemoryMirror(),
            writeGate: {
                ...gate,
                register: (source) => {
                    registered++;
                    const leave = gate.register(source);
                    return () => (registered--, leave());
                },
            },
        });
        expect(registered).toBe(1);
        // A lock, or a family folder forgotten or pruned (which closes its client).
        client.close();
        expect(registered).toBe(0);
        void client.open('user').catch(() => {});
        expect(registered).toBe(1);
    });

    test('a pull closes it at its first page of news, not once its last page is in', async () => {
        const s = shelves();
        const { client, api, base } = await builtTab(s);
        // Docs re-keyed, then more than a page of changes: the pull takes two pages.
        s.rekey('docs');
        for (let index = 0; index < 600; index++) s.file(`f${index}`, 'root');
        const second = gated<ChangeFeed>();
        let pages = 0;
        const changes = base.changes.bind(base);
        base.changes = (ws, since, limit) => {
            if (limit === undefined) return changes(ws, since, limit);
            return ++pages === 2
                ? second.after(() => changes(ws, since, limit))
                : changes(ws, since, limit);
        };
        const catching = client.catchUp();
        await expect.poll(() => pages).toBe(2);
        // The first page is in the mirror, Docs' new key with it; the catalogue still holds the old.
        await expect(api.trash(WS, 'b.md')).rejects.toThrow(ROW_UNSETTLED);
        second.release();
        await catching;
        expect(client.writeRefusal(WS, null)).toBeNull();
    });

    test('a Trash request’s checks run where it leaves: one that fails there sends nothing', async () => {
        const s = shelves();
        const { client, sent } = await builtTab(s);
        // The family turns unanswered before the request leaves: its own check stops it.
        await expect(
            client.purgeMany(WS, ['b.md'], () => {
                throw new Error('This family’s latest check got no answer.');
            }),
        ).rejects.toThrow('got no answer');
        expect(sent).toEqual([]);
    });

    test('a sibling an attach published is this session’s own, a same-node attach makes nothing', async () => {
        const s = shelves();
        const { client, api, base } = await builtTab(s);
        await api.attachUpload(WS, 'u1', {
            mode: 'sibling',
            node: { id: 'sibling', parentId: 'docs' },
        } as never);
        await api.attachUpload(WS, 'u2', { mode: 'same-node' } as never);
        base.changes = async () => {
            throw new Error('Failed to fetch');
        };
        await expect(client.changesSince(WS, 0)).rejects.toThrow('Failed to fetch');
        expect(client.writeRefusal(WS, { items: ['sibling'] })).toBeNull();
        expect(client.writeRefusal(WS, { items: ['u2'] })).toBe(NOT_CAUGHT_UP);
    });

    test('a creation answered after a lock exempts nothing in the next session', async () => {
        const s = shelves();
        const { client, api, base } = await builtTab(s);
        const answer = gated<void>();
        const create = base.createFolders.bind(base);
        base.createFolders = async (ws, folders) => (await answer.held, create(ws, folders));
        const creating = api.createFolders(WS, [{ id: 'late', parentId: 'root' }] as never);
        // Locked, unlocked, built again: then the old session's answer comes.
        client.close();
        void client.open('user').catch(() => {});
        await client.buildCatalogue(WS);
        answer.release();
        await creating;
        base.changes = async () => {
            throw new Error('Failed to fetch');
        };
        await expect(client.changesSince(WS, 0)).rejects.toThrow('Failed to fetch');
        expect(client.writeRefusal(WS, { items: ['late'] })).toBe(NOT_CAUGHT_UP);
    });

    test('a cold build whose copy another tab cleared before it was read takes the tree in again', async () => {
        const s = shelves();
        const base = createMemoryMirror();
        let cleared = false;
        const mirror: TreeMirror = {
            ...base,
            snapshot: async (ws) => {
                // Between this build's pull and its reading of the copy, another tab starts over.
                if (!cleared) {
                    cleared = true;
                    await base.clear(ws);
                }
                return base.snapshot(ws);
            },
        };
        const { client } = gatedTab(s, mirror);
        await client.buildCatalogue(WS);
        expect(client.catalogueState.phase).toBe('ready');
        expect(childIds(client, 'docs')).toEqual(['a.md', 'b.md']);
        expect(childIds(client, 'root')).toContain('notes.md');
        expect(client.writeRefusal(WS, null)).toBeNull();
    });

    test('another tab’s pull past what this one filed holds writes from the moment it is seen', async () => {
        const s = shelves();
        const base = createMemoryMirror();
        const other = tab(s.api, base);
        await other.buildCatalogue(WS);
        const { client, api, base: server } = gatedTab(s, base);
        await client.buildCatalogue(WS);
        // The other tab pulls a re-key this tab hasn't filed; this tab's own pull is still out.
        s.rekey('docs');
        await other.catchUp();
        const held = gated<ChangeFeed>();
        const changes = server.changes.bind(server);
        server.changes = (...args) => held.after(() => changes(...args));
        const catching = client.catchUp();
        await expect.poll(() => client.writeRefusal(WS, null)).toBe(ROW_UNSETTLED);
        await expect(api.trash(WS, 'b.md')).rejects.toThrow(ROW_UNSETTLED);
        held.release();
        await catching;
        expect(client.writeRefusal(WS, null)).toBeNull();
    });

    test('a write’s reply naming a later change holds other writes until it is filed', async () => {
        const s = shelves();
        const { client, api, base, sent } = await builtTab(s);
        // Another device changed something first; this write's own change comes after it.
        s.rekey('docs');
        const pulls = gated<ChangeFeed>();
        const changes = base.changes.bind(base);
        base.changes = (ws, since, limit) =>
            limit === undefined ? changes(ws, since, limit) : pulls.after(() => changes(ws, since));
        const first = api.trash(WS, 'b.md');
        // Its own filing is out: the reply alone says the catalogue is behind.
        await expect.poll(() => sent.length).toBe(1);
        await expect(api.trash(WS, 'a.md')).rejects.toThrow(ROW_UNSETTLED);
        pulls.release();
        await first;
        expect(client.writeRefusal(WS, null)).toBeNull();
    });

    /*
     * A share or link sends the item's change number as it was shown, and its reply names the one it
     * left. Only the reply's says whether the grant's own change is accounted for here: one that names
     * none is brought in from the feed before the grant resolves. Fails if the number sent is taken
     * for it: the tab then reads as caught up over a change it never filed.
     */
    test.each(['share', 'link'] as const)(
        'a %s whose reply names no change is filed from the feed, whatever number it sent',
        async (kind) => {
            for (const named of [true, false]) {
                const s = shelves();
                const { client, base } = await builtTab(s, {
                    worker: (async (operation: string, input: never) => {
                        if (operation === 'driveSealShare') return { shareEnvelope: 'sealed' };
                        if (operation === 'driveSealLink') return { token: 't', secret: 's' };
                        if (operation === 'driveOpenWorkspace') return {};
                        return rpc(operation as never, input);
                    }) as unknown as Rpc,
                });
                base.workspace = async () => ({
                    workspaceId: WS,
                    changeSeq: await head(s),
                    grant: { workspaceKeyVersion: 1 } as never,
                    root: s.rows.get('root')!.node,
                    rotation: null,
                });
                await client.open('user');
                const sent: unknown[] = [];
                const grant = async (_ws: string, id: string, input: { changeSeq?: number }) => {
                    sent.push(input.changeSeq);
                    s.rename(id, id);
                    const { changeSeq } = s.rows.get(id)!.node;
                    return {
                        share: { id: 'made' },
                        link: { id: 'made' },
                        ...(named ? { changeSeq } : {}),
                    };
                };
                Object.assign(base, { share: grant, createLink: grant });
                const shown = client.localListing('docs')!.children.find((n) => n.id === 'a.md')!;
                const pulls = recordPulls(base);
                if (kind === 'share')
                    await client.share(
                        shown,
                        {
                            userId: 'sam',
                            keyVersion: 1,
                            encryptionPublicKey: 'x',
                            kemPublicKey: 'k',
                        },
                        'viewer',
                    );
                else await client.createLink(shown, { password: null, expiresAt: null });
                expect(sent).toEqual([shown.changeSeq]);
                expect(pulls).toHaveLength(named ? 0 : 1);
            }
        },
    );

    test('a resync said partway through a pull starts it over, so what went unnamed leaves', async () => {
        const s = shelves();
        const { client, base } = await builtTab(s);
        for (let index = 0; index < 600; index++) s.file(`f${index}`, 'root');
        // Between the pull's first page and its second, b.md is deleted forever and its tombstone
        // dropped: the second page says resync.
        const second = gated<void>();
        let pages = 0;
        const changes = base.changes.bind(base);
        base.changes = async (ws, since, limit) => {
            if (limit !== undefined && ++pages === 2) {
                await second.held;
                s.purge('b.md');
                s.expire('b.md');
            }
            return changes(ws, since, limit);
        };
        const catching = client.catchUp();
        await expect.poll(() => pages).toBe(2);
        second.release();
        await catching;
        expect(childIds(client, 'docs')).toEqual(['a.md']);
    });

    test('a created item another device changes since is exempt no more', async () => {
        const s = shelves();
        const { client, api, base } = await builtTab(s);
        s.folder('made', 'root');
        await api.createFolders(WS, [{ id: 'made', parentId: 'root' }] as never);
        // Re-keyed elsewhere after this session made it.
        expect(client.writeRefusal(WS, { items: ['made'] })).toBeNull();
        s.rekey('made');
        // The poll hears of it; the catch-up that would file it is still out.
        const pulls = gated<ChangeFeed>();
        const changes = base.changes.bind(base);
        base.changes = (ws, since, limit) =>
            limit === undefined ? changes(ws, since, limit) : pulls.after(() => changes(ws, since));
        await client.changesSince(WS, 0);
        expect(client.writeRefusal(WS, { items: ['made'] })).toBe(ROW_UNSETTLED);
        pulls.release();
    });

    test('a late listing at an older key than the worker holds never reaches it', async () => {
        const s = shelves();
        const opened: { id: string; keyEpoch: number }[] = [];
        const recorder = (async (
            operation: string,
            input: { nodes: { id: string; keyEpoch: number }[] },
        ) => {
            if (operation === 'driveOpenNodes')
                opened.push(...input.nodes.map(({ id, keyEpoch }) => ({ id, keyEpoch })));
            return (rpc as (o: string, i: unknown) => Promise<unknown>)(operation, input);
        }) as unknown as Rpc;
        s.rekey('docs');
        const { client, base } = await builtTab(s, { worker: recorder });
        expect(opened).toContainEqual({ id: 'docs', keyEpoch: 2 });
        // A listing that crossed the feed: Docs as it was before its key changed.
        const old = { ...s.rows.get('docs')!.node, keyEpoch: 1 };
        (base as { children?: unknown }).children = async () => ({
            folder: old,
            ancestors: [s.rows.get('root')!.node],
            children: [],
            nextCursor: null,
        });
        opened.length = 0;
        await client.listFolder('docs').catch(() => {});
        expect(opened).not.toContainEqual({ id: 'docs', keyEpoch: 1 });
    });

    test('a key the worker opened from a listing before the build waits until its row reopens as it now is', async () => {
        const s = shelves();
        const holding = { on: false, reached: false };
        const reopened = gated<void>();
        const opener = (async (operation: string, input: never) => {
            if (holding.on) {
                holding.reached = true;
                await reopened.held;
            }
            return (rpc as (o: string, i: never) => Promise<unknown>)(operation, input);
        }) as unknown as Rpc;
        const { client, base } = gatedTab(s, createMemoryMirror(), { worker: opener });
        // Docs listed from the server before the catalogue is built: the worker holds its key.
        (base as { children?: unknown }).children = async () => ({
            folder: s.rows.get('docs')!.node,
            ancestors: [s.rows.get('root')!.node],
            children: [],
            nextCursor: null,
        });
        // Known to this client as the feed names it, then listed: the worker holds Docs' key.
        await client.changesSince(WS, 0);
        await client.listFolder('docs');
        // Then re-keyed elsewhere; the first build's pull brings it at its new key.
        s.rekey('docs');
        holding.on = true;
        const building = client.buildCatalogue(WS);
        await expect.poll(() => holding.reached).toBe(true);
        expect(client.writeRefusal(WS, null)).toBe(ROW_UNSETTLED);
        reopened.release();
        await building;
        expect(client.writeRefusal(WS, null)).toBeNull();
    });

    test('a key the worker installed for a listing whose answer is still out waits for its row to reopen', async () => {
        const s = shelves();
        // The listing's open reached the worker (its key is installed) but its answer is held;
        // the build's batches after its first are held too.
        const answered = gated<void>();
        const rest = gated<void>();
        const mode = { listing: false, held: false, batches: 0 };
        const opener = (async (operation: string, input: never) => {
            const listing = mode.listing;
            const result = await (rpc as (o: string, i: never) => Promise<unknown>)(
                operation,
                input,
            );
            if (operation === 'driveOpenNodes') {
                if (listing) {
                    mode.held = true;
                    await answered.held;
                } else if (++mode.batches >= 2) await rest.held;
            }
            return result;
        }) as unknown as Rpc;
        const { client, base } = gatedTab(s, createMemoryMirror(), { worker: opener });
        await client.changesSince(WS, 0);
        const old = s.rows.get('photos')!.node;
        (base as { children?: unknown }).children = async () => ({
            folder: old,
            ancestors: [s.rows.get('root')!.node],
            children: [],
            nextCursor: null,
        });
        mode.listing = true;
        const listing = client.listFolder('photos').catch(() => {});
        await expect.poll(() => mode.held).toBe(true);
        mode.listing = false;
        // Re-keyed elsewhere; the build's pull and snapshot have Photos at its new key.
        s.rekey('photos');
        client.want({ folder: 'docs' });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => mode.batches).toBeGreaterThanOrEqual(2);
        // Docs is open, but the worker holds Photos' old key: nothing may be written yet.
        expect(client.writeRefusal(WS, null)).toBe(ROW_UNSETTLED);
        answered.release();
        await listing;
        rest.release();
        await building;
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
    });

    test('a build whose pull failed is caught up by the next poll’s refile, not left behind for good', async () => {
        const s = shelves();
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);
        const { client, base } = gatedTab(s, mirror);
        // The device's rows open; the build's own pull fails.
        const failing = failingPulls(base);
        failing.on = true;
        await client.buildCatalogue(WS).catch(() => {});
        failing.on = false;
        expect(client.writeRefusal(WS, null)).toBe(NOT_CAUGHT_UP);
        s.rename('a.md', 'a-renamed.md');
        await client.changesSince(WS, 0);
        await expect.poll(() => client.catalogueState.phase).toBe('ready');
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
    });

    test('a write that lands during a first build doesn’t wait for the whole tree to be pulled', async () => {
        const s = shelves();
        const { client, api, base } = gatedTab(s, createMemoryMirror());
        // The first pull never ends (a big drive, a slow line).
        let pulling = false;
        base.changes = () => ((pulling = true), new Promise(() => {}));
        void client.buildCatalogue(WS);
        await expect.poll(() => pulling).toBe(true);
        await expect(api.trash(WS, 'a.md')).resolves.toBeDefined();
        await expect(api.purgeBatch(WS, ['a.md'])).resolves.toBeDefined();
    });

    test('a listing that shows a change past what is filed holds writes until it is filed', async () => {
        const s = shelves();
        const { client, base } = await builtTab(s);
        // Another device renamed something; no poll has said so, but a listing shows it.
        s.rename('notes.md', 'renamed.md');
        (base as { children?: unknown }).children = async () => ({
            folder: s.rows.get('root')!.node,
            ancestors: [],
            children: ['docs', 'photos', 'notes.md'].map((id) => s.rows.get(id)!.node),
            nextCursor: null,
        });
        await client.listFolder('root');
        expect(client.writeRefusal(WS, null)).toBe(ROW_UNSETTLED);
    });

    test('a listing that crossed a build’s pull never puts an older key back before its row opens', async () => {
        const s = shelves();
        const opened: { id: string; keyEpoch: number }[] = [];
        const rest = gated<void>();
        let calls = 0;
        let listing = false;
        const recorder = (async (
            operation: string,
            input: { nodes: { id: string; keyEpoch: number }[] },
        ) => {
            if (operation === 'driveOpenNodes') {
                opened.push(...input.nodes.map(({ id, keyEpoch }) => ({ id, keyEpoch })));
                // The build's batches wait; the listing's open doesn't.
                if (!listing && ++calls >= 1) await rest.held;
            }
            return (rpc as (o: string, i: unknown) => Promise<unknown>)(operation, input);
        }) as unknown as Rpc;
        const { client, base } = gatedTab(s, createMemoryMirror(), { worker: recorder });
        // Photos at its old key, as a listing fetched before the re-key answers late.
        const old = s.rows.get('photos')!.node;
        s.rekey('photos');
        client.want({ folder: 'docs' });
        const building = client.buildCatalogue(WS);
        await expect.poll(() => calls).toBe(1);
        (base as { children?: unknown }).children = async () => ({
            folder: old,
            ancestors: [s.rows.get('root')!.node],
            children: [],
            nextCursor: null,
        });
        opened.length = 0;
        listing = true;
        await client.listFolder('photos').catch(() => {});
        listing = false;
        expect(opened).not.toContainEqual({ id: 'photos', keyEpoch: old.keyEpoch });
        rest.release();
        await building;
    });

    test('a fill from nothing starts over when a tombstone is dropped while it fills', async () => {
        const s = shelves();
        for (let index = 0; index < 600; index++) s.file(`f${index}`, 'root');
        const mirror = createMemoryMirror();
        const { client, base } = gatedTab(s, mirror);
        // Between the first page and the second, b.md is deleted forever and its tombstone dropped.
        let pages = 0;
        const changes = base.changes.bind(base);
        base.changes = async (ws, since, limit) => {
            if (limit !== undefined && ++pages === 2) {
                s.purge('b.md');
                s.expire('b.md');
            }
            return changes(ws, since, limit);
        };
        await client.buildCatalogue(WS);
        expect(client.catalogueState.phase).toBe('ready');
        expect(childIds(client, 'docs')).toEqual(['a.md']);
    });

    test('what is shown, searched and in Recent stays as it was through a failed poll', async () => {
        const s = shelves();
        const { client, base } = await builtTab(s);
        const shown = () => [
            childIds(client, 'docs'),
            client.rowSettled('a.md'),
            client.search('a.md').map((hit) => hit.node.id),
            recentIds(client),
            client.settledListing('docs')?.children.length,
        ];
        const before = shown();
        base.changes = async () => {
            throw new Error('Failed to fetch');
        };
        await expect(client.changesSince(WS, 0)).rejects.toThrow('Failed to fetch');
        expect(client.writeRefusal(WS, null)).toBe(NOT_CAUGHT_UP);
        expect(shown()).toEqual(before);
    });
});

describe('tags and search while rows settle', () => {
    const TAG = '11111111-1111-4111-8111-111111111111';
    const TAGGED = '22222222-2222-4222-8222-222222222222';

    test('answer from settled rows while the tree opens, keep them through a failed poll, and drop what the feed removed', async () => {
        const s = shelves();
        s.file(TAGGED, 'docs');
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);
        s.rename('a.md', 'a-renamed.md');

        // The worker's second batch of rows waits for the feed; every one after it for `rest`.
        const feedHeard = gated<void>();
        const rest = gated<void>();
        const inner = worker();
        let batches = 0;
        const opener = (async (operation: string, input: never) => {
            if (operation === 'driveOpenDocument')
                return {
                    document: {
                        version: 2,
                        tags: [{ id: TAG, name: 'Receipts' }],
                        items: { [TAG]: [TAGGED] },
                    },
                };
            const batch = ++batches;
            if (batch === 2) await feedHeard.held;
            if (batch >= 3) await rest.held;
            return (inner as (o: string, i: never) => Promise<unknown>)(operation, input);
        }) as unknown as Rpc;
        const feed = gated<ChangeFeed>();
        let offline = false;
        const changes = s.api.changes.bind(s.api);
        const api = {
            ...s.api,
            changes: (...args: Parameters<DriveApi['changes']>) =>
                feed.after(async () => {
                    if (offline) throw new Error('Failed to fetch');
                    return changes(...args);
                }),
            document: async () => ({
                document: {
                    kind: 'tags',
                    version: 1,
                    envelope: 'e',
                    updatedAt: '',
                    envelopeSuite: 1,
                },
            }),
        } as unknown as DriveApi;
        const client = createDriveClient(opener, api, {
            mirror,
            verify: allVerified,
            view: async () =>
                ({
                    workspaceId: WS,
                    changeSeq: 0,
                    grant: null,
                    root: s.rows.get('root')!.node,
                    rotation: null,
                }) as unknown as WorkspaceView,
        });
        await client.open('user');
        client.want({ folder: 'docs' });
        const building = client.buildCatalogue(WS);
        await client.tags();
        await expect.poll(() => childIds(client, 'docs')).toContain(TAGGED);
        // Drawn from the device, no pull in yet: neither tags nor search answer, and both say so.
        expect(client.byTags([TAG])).toEqual([]);
        expect(client.tagCounts().get(TAG)).toBeUndefined();
        expect(client.search('b.md')).toEqual([]);
        expect(client.settling()).toBe(true);

        feed.release();
        feedHeard.release();
        await expect.poll(() => client.rowSettled(TAGGED)).toBe(true);
        // The tree is still opening: what is settled answers, as search does.
        expect(client.catalogueState.phase).toBe('opening');
        expect(client.byTags([TAG]).map((node) => node.id)).toEqual([TAGGED]);
        expect(client.tagCounts().get(TAG)).toBe(1);
        expect(client.search('b.md').map((hit) => hit.node.id)).toEqual(['b.md']);
        expect(client.settling()).toBe(true);

        rest.release();
        await building;
        expect(client.settling()).toBe(false);

        // A poll that fails changes none of it.
        offline = true;
        await expect(client.changesSince(WS, 0)).rejects.toThrow('Failed to fetch');
        expect(client.byTags([TAG]).map((node) => node.id)).toEqual([TAGGED]);
        expect(client.tagCounts().get(TAG)).toBe(1);
        expect(client.search('b.md').map((hit) => hit.node.id)).toEqual(['b.md']);
        expect(client.settling()).toBe(false);

        // What the feed removes leaves both.
        offline = false;
        s.purge(TAGGED);
        await client.changesSince(WS, 0);
        await expect.poll(() => client.byTags([TAG])).toEqual([]);
        expect(client.tagCounts().get(TAG)).toBeUndefined();
        expect(client.search(TAGGED)).toEqual([]);
    });
});

/*
 * What someone presses in the first moments of a page, while its feed is still being taken in: asked before
 * the press starts, which then finds things as they are, without what another device changed since.
 */
describe('a press while the feed is on its way', () => {
    /* An item as it is listed now, whatever becomes of it. */
    const listed = (s: Server, id: string) => ({ ...s.rows.get(id)!.node }) as unknown as DriveNode;
    /* A tab on a device's copy, just opened: `arrive` lets the feed's answers through. */
    async function opening(s: Server, elsewhere: () => void = () => {}, worker?: Rpc) {
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);
        elsewhere();
        const made = gatedTab(s, mirror, { graceMs: 60_000, worker });
        const { base, client } = made;
        const changes = base.changes.bind(base);
        const feed = gated<ChangeFeed>();
        base.changes = (...args) => feed.after(() => changes(...args));
        void client.buildCatalogue(WS);
        await expect.poll(() => client.writeRefusal(WS, null)).not.toBeNull();
        return { ...made, arrive: feed.release };
    }
    /* What a press does first: waits, and then asks at once what changed. */
    const pressed = async (client: ReturnType<typeof tab>, shown: DriveNode[]) => {
        await client.awaitFeed(WS, { items: shown.map(({ id }) => id) });
        return client.changedSince(WS, shown);
    };
    const settled = async (work: Promise<unknown>) => {
        let done = false;
        void work.then(
            () => (done = true),
            () => (done = true),
        );
        await new Promise((resolve) => setTimeout(resolve, 30));
        return done;
    };

    test('it waits for the feed, and names only what changed since it was listed', async () => {
        const s = shelves();
        const shown = ['a.md', 'b.md', 'p0'].map((id) => listed(s, id));
        const { client, sent, arrive } = await opening(s, () => s.rename('b.md', 'other.md'));
        const changed = pressed(client, shown);
        expect(await settled(changed)).toBe(false);
        arrive();
        expect([...(await changed)]).toEqual(['b.md']);
        // What is pressed goes now, at the head.
        await client.trashMany(WS, ['a.md', 'p0']);
        expect(sent).toEqual(['trashBatch a.md p0']);
    });

    /* A tab that stood at the head, and hears of `elsewhere`: behind until `arrive`. */
    async function heardOf(s: Server, elsewhere: () => void) {
        const made = await builtTab(s, { graceMs: 60_000 });
        return { ...made, ...(await behind(s, made, elsewhere)) };
    }
    async function behind(
        s: Server,
        { base, client }: Awaited<ReturnType<typeof builtTab>>,
        elsewhere: () => void,
    ) {
        const changes = base.changes.bind(base);
        const pull = gated<ChangeFeed>();
        base.changes = (ws, since, limit) =>
            limit === undefined
                ? changes(ws, since, limit)
                : pull.after(() => changes(ws, since, limit));
        const since = Math.max(...[...s.rows.values()].map(({ node }) => node.changeSeq!));
        elsewhere();
        await client.changesSince(WS, since);
        return { arrive: pull.release };
    }

    test('put back, changed and trashed again elsewhere: the one in the Trash is another now', async () => {
        const s = shelves();
        s.trash('a.md');
        s.trash('b.md');
        const shown = ['a.md', 'b.md'].map((id) => listed(s, id));
        const { client, arrive } = await heardOf(s, () => {
            s.restore('b.md');
            s.rename('b.md', 'needed.md');
            s.trash('b.md');
        });
        const changed = pressed(client, shown);
        expect(await settled(changed)).toBe(false);
        arrive();
        expect([...(await changed)]).toEqual(['b.md']);
    });

    test('a change taken in before the press counts too, while its row on screen is the old one', async () => {
        const s = shelves();
        const shown = ['a.md', 'b.md'].map((id) => listed(s, id));
        s.rename('b.md', 'other.md');
        const { client, arrive } = await heardOf(s, () => s.rename('p0', 'elsewhere.jpg'));
        const changed = pressed(client, shown);
        arrive();
        expect([...(await changed)]).toEqual(['b.md']);
    });

    test('a change of this session’s own hides none of another device’s under it', async () => {
        const s = shelves();
        const made = await builtTab(s, { graceMs: 60_000 });
        const { client, api, base } = made;
        const shown = ['a.md', 'b.md'].map((id) => listed(s, id));
        // Edited elsewhere, and then given a link here: the feed names the link's number alone.
        s.rename('b.md', 'other.md');
        base.createLink = async () => {
            s.rename('b.md', 'other.md');
            const { changeSeq } = s.rows.get('b.md')!.node;
            return { link: { id: 'made' }, changeSeq } as never;
        };
        await api.createLink(WS, 'b.md', {} as never);
        const { arrive } = await behind(s, made, () => s.rename('p0', 'elsewhere.jpg'));
        const changed = pressed(client, shown);
        expect(await settled(changed)).toBe(false);
        arrive();
        expect([...(await changed)]).toEqual(['b.md']);
    });

    test('a row filed and not opened yet counts as it was filed', async () => {
        const s = shelves();
        for (let index = 0; index < 1_600; index++) s.file(`f${index}`, 'photos');
        const shown = listed(s, 'f1599');
        const mirror = createMemoryMirror();
        await tab(s.api, mirror).buildCatalogue(WS);
        s.rename('f1599', 'other.jpg');
        // The worker's second batch waits for the feed, the third for `rest`, the fourth a moment, and what
        // follows for `last`.
        const [feedHeard, rest, last] = [gated<void>(), gated<void>(), gated<void>()];
        const inner = worker();
        let calls = 0;
        const slow = (async (operation: string, input: never) => {
            const call = ++calls;
            if (call === 2) await feedHeard.held;
            if (call === 3) await rest.held;
            if (call === 4) await new Promise((resolve) => setTimeout(resolve, 50));
            if (call >= 5) await last.held;
            return (inner as (o: string, i: never) => Promise<unknown>)(operation, input);
        }) as unknown as Rpc;
        const { client, base } = gatedTab(s, mirror, { graceMs: 60_000, worker: slow });
        client.want({ folder: 'docs' });
        const pulls = vi.spyOn(base, 'changes');
        const building = client.buildCatalogue(WS);
        await expect.poll(() => pulls.mock.results.length).toBeGreaterThan(0);
        await new Promise((resolve) => setTimeout(resolve, 20));
        feedHeard.release();
        // At the head, the rest of the tree still opening.
        await expect.poll(() => client.writeRefusal(WS, null)).toBeNull();
        expect(client.catalogued('f1599')).toBeNull();
        // Behind once more, for something else.
        const since = s.rows.get('f1599')!.node.changeSeq!;
        s.file('new.md', 'root');
        await client.changesSince(WS, since);
        const changed = pressed(client, [shown]);
        expect(await settled(changed)).toBe(false);
        rest.release();
        expect([...(await changed)]).toEqual(['f1599']);
        expect(client.catalogued('f1599')).toBeNull();
        last.release();
        await building;
    });

    test('a feed that doesn’t come ends the press after five seconds, in the gate’s words', async () => {
        const s = shelves();
        const shown = ['a.md', 'b.md'].map((id) => listed(s, id));
        const { client, sent, arrive } = await opening(s);
        vi.useFakeTimers();
        try {
            let ended = '';
            void client.awaitFeed(WS).catch((error: Error) => (ended = error.message));
            await vi.advanceTimersByTimeAsync(4_900);
            expect(ended).toBe('');
            await vi.advanceTimersByTimeAsync(200);
            // Nothing failed: no word of a connection that may be fine.
            expect(ended).toBe(STILL_CATCHING_UP);
            // Nor can anybody say what changed.
            expect(() => client.changedSince(WS, shown)).toThrow(STILL_CATCHING_UP);
            await expect(client.trashMany(WS, ['a.md'])).rejects.toThrow(STILL_CATCHING_UP);
            arrive();
            await vi.advanceTimersByTimeAsync(10_000);
            expect(sent).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a share is stopped once the feed is in, though its item changed elsewhere', async () => {
        const s = shelves();
        const { client, base, arrive } = await opening(s, () => s.rename('a.md', 'other.md'));
        const ended: string[] = [];
        base.revokeLink = async (_ws, id) => {
            ended.push(id);
            return {} as never;
        };
        const stop = async () => {
            await client.awaitFeed(WS);
            await client.revokeLink(listed(s, 'a.md'), { id: 'link' } as never);
        };
        const stopped = stop();
        expect(await settled(stopped)).toBe(false);
        expect(ended).toEqual([]);
        arrive();
        await stopped;
        expect(ended).toEqual(['link']);
    });

    test('a feed out of reach is said as that, and what this tab made needs none', async () => {
        const s = shelves();
        const { client, api, base, sent } = await builtTab(s, { graceMs: 60_000 });
        await api.createFolders(WS, [{ id: 'made', parentId: 'root' }] as never);
        base.changes = async () => {
            throw new Error('Failed to fetch');
        };
        await expect(client.changesSince(WS, 0)).rejects.toThrow('Failed to fetch');
        await expect(client.trashMany(WS, ['a.md'])).rejects.toThrow(NOT_CAUGHT_UP);
        expect(await settled(pressed(client, [listed(s, 'made')]))).toBe(true);
        await client.trashMany(WS, ['made']);
        expect(sent).toEqual(['createFolders made', 'trashBatch made']);
    });

    test('locked while it waits, it is over: never sent in the next session', async () => {
        const s = shelves();
        const shown = listed(s, 'b.md');
        const { client, arrive } = await opening(s, () => s.rename('b.md', 'other.md'));
        const changed = pressed(client, [shown]);
        expect(await settled(changed)).toBe(false);
        const refused = expect(changed).rejects.toThrow(DRIVE_CLOSED);
        client.close();
        await refused;
        arrive();
    });
});
