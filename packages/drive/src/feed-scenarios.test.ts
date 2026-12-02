import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import type { ChangeFeed, DriveApi, NodeChange, NodeView } from './api';
import { createDriveClient, type Rpc } from './client';
import { createMemoryMirror } from './mirror';

/*
 * The shared feed scenarios (crates/hushos-client/fixtures/feed-scenarios.json), which the Rust
 * client runs too: what they mean is written at the top of that file. A device here is a tab, with
 * a client and a worker of its own over the one mirror.
 */

type Step = {
    server?: string[];
    restart?: string;
    sync?: string;
    failAfter?: number;
    during?: { after: number; server?: string[]; sync?: string; clear?: boolean };
    live?: string[];
    startsOver?: boolean;
};
type Scenario = { name: string; why: string; page: number; steps: Step[] };

const { scenarios } = JSON.parse(
    readFileSync(
        new URL('../../../crates/hushos-client/fixtures/feed-scenarios.json', import.meta.url),
        'utf8',
    ),
) as { scenarios: Scenario[] };

const WS = 'ws';

/* The server's side of the feed, as listChanges serves it: each item once, at its latest change. */
function server(page: number) {
    const rows = new Map<string, { node: NodeView; purged: boolean }>();
    let seq = 0;
    let dropped = 0;
    function write(id: string, patch: Partial<NodeView>, purged = false) {
        const node = {
            id,
            workspaceId: WS,
            parentId: null,
            kind: 'file',
            keyEpoch: 1,
            parentKeyEpoch: 1,
            keyEnvelope: 'key',
            prevKeyEnvelope: null,
            prevKeyEpoch: null,
            prevParentKeyEpoch: null,
            metadataVersion: 1,
            metadataEnvelope: id,
            currentVersion: null,
            trashedAt: null,
            createdAt: '2026-12-02T00:00:00.000Z',
            updatedAt: '2026-12-02T00:00:00.000Z',
            envelopeSuite: 1,
            ...rows.get(id)?.node,
            ...patch,
            changeSeq: ++seq,
        } as NodeView;
        rows.set(id, { node, purged });
    }
    const happens: Record<string, (...args: string[]) => void> = {
        folder: (id, parentId) => write(id!, { parentId: parentId!, kind: 'folder' }),
        file: (id, parentId) => write(id!, { parentId: parentId! }),
        trash: (id) => write(id!, { trashedAt: '2026-12-02T00:00:00.000Z' }),
        restore: (id) => write(id!, { trashedAt: null }),
        rename: (id) => write(id!, { metadataEnvelope: 'renamed' }),
        move: (id, to) => write(id!, { parentId: to! }),
        purge: (id) => write(id!, {}, true),
        sweep() {
            const next = [...rows.values()].find(
                (row) => !row.purged && row.node.parentId && rows.get(row.node.parentId)?.purged,
            );
            if (!next) return;
            write(next.node.id, {}, true);
            happens.sweep!();
        },
        expire() {
            for (const [id, row] of rows) {
                const under = [...rows.values()].some((r) => !r.purged && r.node.parentId === id);
                if (!row.purged || under) continue;
                dropped = Math.max(dropped, row.node.changeSeq!);
                rows.delete(id);
            }
        },
    };
    write('root', { kind: 'folder' });
    return {
        happen(line: string) {
            const [what, ...args] = line.split(' ');
            happens[what!]!(...args);
        },
        changes(since: number, limit: number): ChangeFeed {
            const found = [...rows.values()]
                .filter((row) => row.node.changeSeq! > since)
                .sort((a, b) => a.node.changeSeq! - b.node.changeSeq!);
            const changes = found
                .slice(0, Math.min(page, limit))
                .map(({ node, purged }): NodeChange =>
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
                nextCursor: found.length > changes.length ? changes.at(-1)!.changeSeq : seq,
                hasMore: found.length > changes.length,
                resync: since > 0 && since < dropped,
            };
        },
    };
}

/* A worker opens a node only under a folder it opened before (the workspace key for the top one). */
function worker() {
    const opened = new Set<string>([WS]);
    return (async (_operation: string, input: { nodes: NodeView[] }) => ({
        nodes: input.nodes.map((node) => {
            if (!opened.has(node.parentId ?? WS))
                return { id: node.id, error: 'This item could not be opened.' };
            opened.add(node.id);
            return {
                id: node.id,
                metadata: { name: node.metadataEnvelope, mime: null, size: null, modified: null },
            };
        }),
    })) as unknown as Rpc;
}

async function run({ page, steps }: Scenario) {
    const there = server(page);
    const mirror = createMemoryMirror();
    const tabs = new Map<string, ReturnType<typeof tab>>();

    function tab() {
        const asked: number[] = [];
        let before: (page: number) => Promise<void> = async () => {};
        const api = {
            async changes(_ws: string, since: number, limit: number) {
                await before(asked.length);
                asked.push(since);
                return there.changes(since, limit);
            },
        } as unknown as DriveApi;
        const client = createDriveClient(worker(), api, {
            mirror,
            verify: async (_ws, nodes) =>
                nodes.map((node) => ({
                    id: node.id,
                    metadata: 'verified' as const,
                    via: null,
                    metadataRekey: null,
                    versions: [],
                })),
        });
        let built = false;
        return {
            client,
            async sync(interrupt: (page: number) => Promise<void> = async () => {}) {
                asked.length = 0;
                before = interrupt;
                if (built) await client.catchUp();
                else await client.buildCatalogue(WS);
                built = true;
                return [...asked];
            },
        };
    }
    const device = (name: string) => {
        if (!tabs.has(name)) tabs.set(name, tab());
        return tabs.get(name)!;
    };

    for (const [index, step] of steps.entries()) {
        const at = `step ${index + 1}`;
        for (const line of step.server ?? []) there.happen(line);
        if (step.restart) tabs.delete(step.restart);
        if (!step.sync) continue;
        let during = step.during;
        const syncing = device(step.sync).sync(async (pages) => {
            if (during?.after === pages) {
                const { server: lines = [], clear, sync } = during;
                during = undefined;
                for (const line of lines) there.happen(line);
                if (clear) await mirror.clear(WS);
                if (sync) await device(sync).sync();
            }
            if (step.failAfter === pages) throw new Error('offline');
        });
        if (step.failAfter !== undefined) {
            await expect(syncing, at).rejects.toThrow('offline');
            continue;
        }
        const asked = await syncing;
        expect(during, `${at}: the sync was over before that could happen`).toBeUndefined();
        const { client } = device(step.sync);
        if (step.live) {
            const live = client.recentNodes();
            expect(live.map((node) => node.id).sort(), at).toEqual(step.live);
            expect(
                live.filter((node) => node.openError),
                at,
            ).toEqual([]);
        }
        if (step.startsOver !== undefined) expect(asked.includes(0), at).toBe(step.startsOver);
    }
}

/*
 * What this client still gets wrong. Each is expected to fail, so one that is fixed fails here
 * until it is taken off the list.
 */
const WRONG: Record<string, string> = {
    'a folder moved out keeps what is inside when the sync breaks off before its move comes':
        'dropBelow drops the contents with the deleted folder, and they never come again',
    'a deletion the server forgets halfway through a sync is not missed':
        'pullFeed heeds `resync` on the first page only',
};

describe('the feed scenarios both clients run', () => {
    test('names only scenarios there are', () => {
        const names = scenarios.map((scenario) => scenario.name);
        expect(Object.keys(WRONG).filter((name) => !names.includes(name))).toEqual([]);
    });
    for (const scenario of scenarios)
        (scenario.name in WRONG ? test.fails : test)(scenario.name, () => run(scenario));
});
