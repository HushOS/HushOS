import type { FamilyEnd, FamilySharesMark } from '@hushos/crypto';
import {
    MAX_FAMILY_SHARES,
    UNLINKED_LIST,
    endedEntries,
    shareRecordStatement,
} from '@hushos/crypto/family-shares';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { DriveApi } from './api';
import { DriveApiError } from './api';
import {
    FAMILY_SHARES_DOCUMENT,
    createDriveClient,
    type DriveNode,
    type FamilyCarried,
    type FamilySharing,
    type Rpc,
} from './client';
import { createMemoryMirror } from './mirror';

/*
 * What a family folder's client does when its list of shares can't be written
 * (docs/family-sharing-design.md 3, 4): the server has already granted or
 * ended the share, so the client says the list is behind instead of failing
 * or pretending, keeps an ended record's removal on this device until a later
 * write takes it off, and never takes off one that was listed since. And a
 * key change reports only what the server took. The worker keeps the list as
 * plain entries here, each with the version it was added at as the worker's
 * own rule gives it: the crypto is the worker's own tests'.
 */

const WS = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const GRANTEE = '33333333-3333-4333-8333-333333333333';
const N1 = '44444444-4444-4444-8444-444444444444';
/* Later than any request is waited for. */
const requestsOver = () =>
    void vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5 * 60_000 });
afterEach(() => vi.useRealTimers());

const node = { id: N1, workspaceId: WS, keyEpoch: 5, kind: 'file', parentId: null } as DriveNode;

/* Every record made here, by its digest: what the server serves of a share another device listed. */
const records = new Map<
    string,
    { statement: string; signature: string; granterMlDsaPublicKey: string }
>();
/* The record the worker signs for a share of N1 (or of `nodeId`), as the server serves it, and its list digest. */
async function recordOf(
    role: 'viewer' | 'editor',
    rosterVersion = 2,
    nodeId = N1,
    grantee = GRANTEE,
) {
    const statement = shareRecordStatement({
        groupId: '77777777-7777-4777-8777-777777777777',
        workspaceId: WS,
        nodeId,
        grantee,
        granteeKeyDigest: grantee.startsWith('link:') && role === 'viewer' ? '' : 'A'.repeat(43),
        role,
        granterUserId: USER,
        granterKeyVersion: 1,
        rosterVersion,
    });
    const digest = Buffer.from(await crypto.subtle.digest('SHA-256', statement)).toString(
        'base64url',
    );
    const record = {
        statement: Buffer.from(statement).toString('base64url'),
        signature: 's',
        granterMlDsaPublicKey: 'k',
    };
    records.set(digest, record);
    return {
        record,
        digest,
        /* Its entry on the list: the digest, and the item and recipient it names. */
        entry: { digest, nodeId, grantee },
    };
}
type Rec = Awaited<ReturnType<typeof recordOf>>;
type Entry = Rec['entry'] & { addedAt?: number };

/*
 * The server: the folder's list (its entries, plain), and the live share to GRANTEE on N1, whose
 * record a new role replaces. `serve` stands in for a server that serves another record.
 */
function harness(start: Entry[]) {
    // The list's own version goes with the document's here, but where another device wrote it out of turn.
    let stored: { version: number; listVersion: number; entries: Entry[] } = {
        version: 1,
        listVersion: 1,
        entries: start.map((at) => ({ addedAt: 1, ...at })),
    };
    // This device's mark of the list, and whether the list can be read at all.
    let mark: FamilySharesMark | null = null;
    let read: 'served' | 'fails' | 'hangs' = 'served';
    const seen: string[] = [];
    let loseWrite: 'dropped' | 'open' | null = null;
    let beaten: (() => unknown) | null = null;
    let reading: (() => void) | null = null;
    let held: Promise<void> | null = null;
    // What happens elsewhere as this device asks for the member lists, the live shares or an end.
    const during: { rosters?: () => void; live?: () => void; end?: () => void } = {};
    const meanwhile = (when: keyof typeof during) => {
        const what = during[when];
        delete during[when];
        what?.();
    };
    // Its answer to which shares of an item are live, as it arrives here.
    let checks = (answer: { shares?: unknown[]; links?: unknown[] }): unknown => answer;
    const listedFor = (nodeId: string, links: boolean) =>
        [...others.values()].filter(
            (at) => at.nodeId === nodeId && at.grantee.startsWith('link:') === links,
        );
    // Each write the server refuses as if the network dropped it, while above zero.
    let failWrites = 0;
    const pending = new Map<string, FamilyEnd[]>();
    // A browser storage with no room left: it takes nothing but a removal.
    let full = false;
    // The document whose list was written out of turn: refused, and repaired by this device.
    let outOfTurn: number | null = null;
    // The record the worker seals next, and the live share on the node.
    let next: Rec | null = null;
    let row: { id: string; record: Rec['record'] } | null = null;
    let serve: Rec['record'] | null = null;
    // The live shares other devices listed, whoever made them; `gone` ends one.
    const others = new Map(start.map((at) => [at.digest, at]));
    // The next share or End lands, but this comes in place of its answer; or the server refuses it.
    let loseAnswer: Error | null = null;
    let refuse: DriveApiError | null = null;
    // The next share or End stays under way: nothing of it is done until `land`, and no answer comes.
    let wayUnder: 'next' | (() => void) | null = null;
    // Run as a share's request reaches the server.
    let whileOut = () => {};
    const underWay = (lands: () => void) => {
        if (wayUnder !== 'next') return false;
        wayUnder = lands;
        return true;
    };
    // The account's identity, which every write waits for, can't be read.
    let unreachable = false;
    const versions: string[] = [];
    // The folder’s news, asked for once its catalogue is built.
    let news = Promise.resolve();
    const answered = () => {
        const instead = loseAnswer;
        loseAnswer = null;
        if (instead) throw instead;
    };
    const rpc = (async (operation: string, input: Record<string, unknown>) => {
        switch (operation) {
            case 'driveOpenDocument':
                return {
                    document: JSON.parse(input.envelope as string),
                    workspaceKeyVersion: 1,
                    version: input.version,
                };
            case 'familySharesCheck': {
                const document = input.document as { listVersion: number; entries: Entry[] };
                if (input.documentVersion === outOfTurn) throw new Error(UNLINKED_LIST);
                const { listVersion } = document;
                return {
                    list: { listVersion, entries: document.entries, digest: 'x' },
                    mark: {
                        seen: [[1, listVersion, 'x', document.entries.map((at) => at.digest)]],
                    },
                };
            }
            case 'familySharesRepair': {
                // As repairFamilyShares: less what is owed, everything it keeps at the version it writes.
                const listVersion = (input.documentVersion as number) + 1;
                const { entries } = input.current as { entries: Entry[] };
                const ended = endedEntries(input.ended as FamilyEnd[], entries);
                const kept = entries.filter((at) => !ended.includes(at));
                const digests = kept.map((at) => at.digest);
                return {
                    document: {
                        listVersion,
                        entries: kept.map((at) => ({ ...at, addedAt: listVersion })),
                    },
                    mark: { seen: [[1, listVersion, 'x', digests]] },
                    kept: digests,
                    ended,
                };
            }
            case 'familySharesSign': {
                if ((input.entries as Entry[]).length > MAX_FAMILY_SHARES)
                    throw new Error('Too many shares.');
                // As writeFamilyShares: an entry as it was read keeps its version, any other is new.
                const current = input.current as { listVersion: number; entries: Entry[] };
                const before = new Map(current.entries.map((at) => [at.digest, at.addedAt]));
                const version = current.listVersion + 1;
                const entries = (input.entries as Entry[]).map((at) => ({
                    ...at,
                    addedAt:
                        at.addedAt && before.get(at.digest) === at.addedAt ? at.addedAt : version,
                }));
                return {
                    document: { listVersion: version, entries },
                    mark: { seen: [[1, version, 'x', entries.map((at) => at.digest)]] },
                };
            }
            case 'driveSealDocument':
                return { envelope: JSON.stringify(input.document) };
            case 'driveSealShare':
                return { shareEnvelope: 'sealed', record: next!.record };
            default:
                throw new Error(`unexpected ${operation}`);
        }
    }) as unknown as Rpc;
    const api = {
        document: async (_ws: string, kind: string) => {
            expect(kind).toBe(FAMILY_SHARES_DOCUMENT);
            seen.push('list');
            if (read === 'fails') throw new TypeError('Failed to fetch');
            if (read === 'hangs') return new Promise<never>(() => {});
            const [what, late] = [reading, held];
            [reading, held] = [null, null];
            what?.();
            const document = {
                kind,
                version: stored.version,
                envelope: JSON.stringify({
                    listVersion: stored.listVersion,
                    entries: stored.entries,
                }),
                envelopeSuite: 1,
                updatedAt: '',
            };
            if (late) await late;
            return { document };
        },
        putDocument: async (
            _ws: string,
            _kind: string,
            body: { version: number; envelope: string },
        ) => {
            seen.push(`write, ${(pending.get(WS) ?? []).filter((at) => !at.look).length} owed`);
            const first = beaten;
            beaten = null;
            await first?.();
            if (failWrites > 0) {
                failWrites--;
                throw new Error('Network error');
            }
            if (body.version !== stored.version) throw new DriveApiError('stale', 'stale', 409);
            stored = {
                version: stored.version + 1,
                ...(JSON.parse(body.envelope) as { listVersion: number; entries: Entry[] }),
            };
            const lost = loseWrite;
            loseWrite = null;
            if (lost === 'dropped') throw new TypeError('Failed to fetch');
            if (lost) return new Promise<never>(() => {});
            return { document: { version: stored.version } };
        },
        revokeLink: async () => {
            seen.push('end');
            answered();
            return { revoked: true };
        },
        startRotation: async () => {
            throw new DriveApiError('busy', 'conflict', 409);
        },
        changes: async () => {
            seen.push('news');
            await news;
            return {
                changes: [],
                nextCursor: 1,
                hasMore: false,
                resync: false,
                head: 1,
                droppedThrough: 0,
            };
        },
        // A live share to the same person is replaced: same row, the new record.
        share: async (_ws: string, _node: string, body: { record: Rec['record'] }) => {
            if (refuse) throw refuse;
            whileOut();
            if (underWay(() => (row = { id: 's1', record: body.record })))
                return new Promise<never>(() => {});
            row = { id: 's1', record: body.record };
            answered();
            return { share: { id: 's1' } };
        },
        // A cleaned photo's share, on the version's own route.
        shareVersion: async (
            _ws: string,
            _node: string,
            versionId: string,
            body: { record?: Rec['record'] },
        ) => {
            versions.push(versionId);
            row = { id: 's1', record: body.record! };
            return { share: { id: 's1' } };
        },
        nodeShares: async (_ws: string, nodeId: string) => {
            seen.push('live');
            return checks({
                shares: [
                    ...(row
                        ? [{ id: row.id, grantee: { id: GRANTEE }, record: serve ?? row.record }]
                        : []),
                    ...listedFor(nodeId, false).map((at) => ({
                        id: at.digest,
                        grantee: { id: at.grantee },
                        record: records.get(at.digest),
                    })),
                ],
            });
        },
        nodeLinks: async (_ws: string, nodeId: string) =>
            checks({
                links: listedFor(nodeId, true).map((at) => ({
                    id: at.grantee.slice('link:'.length),
                    record: records.get(at.digest),
                })),
            }),
        revokeShare: async () => {
            seen.push('end');
            if (refuse) throw refuse;
            if (underWay(() => (row = null))) return new Promise<never>(() => {});
            // Ended before: the server says so, as it does to whoever may end it.
            if (!row) throw new DriveApiError('This share no longer exists.', 'ended', 404);
            row = null;
            meanwhile('end');
            answered();
            return { revoked: true };
        },
    } as unknown as DriveApi;
    const familyShares: FamilySharing = {
        rosters: async () => {
            meanwhile('rosters');
            return [];
        },
        live: async () => {
            meanwhile('live');
            return [];
        },
        readMark: () => mark,
        writeMark: (_ws, next) => void (mark = next),
        readPending: (ws) => pending.get(ws) ?? [],
        writePending: (ws, pairs) => {
            if (!full || pairs.length === 0) pending.set(ws, pairs);
        },
    };
    const client = createDriveClient(rpc, api, {
        familyShares,
        mirror: createMemoryMirror(),
        view: async () =>
            ({
                workspaceId: WS,
                root: { id: 'root' },
                changeSeq: 0,
            }) as never,
        openIdentity: async () => {
            if (unreachable) throw new TypeError('Failed to fetch');
        },
    });
    return {
        client,
        stored: () => stored.entries.map((at) => at.digest),
        version: () => stored.version,
        /* Another device's next version of the list: what it kept as it was, what it listed now. */
        replaceList: (entries: Entry[], listVersion = stored.listVersion + 1) => {
            for (const at of entries) others.set(at.digest, at);
            stored = {
                version: stored.version + 1,
                listVersion,
                entries: entries.map((at) => ({ addedAt: listVersion, ...at })),
            };
        },
        /* Somebody ended it on the server. */
        gone: (rec: Rec) => {
            others.delete(rec.digest);
            if (row?.record.statement === rec.record.statement) row = null;
        },
        /* Somebody made it on the server, and hasn't listed it. */
        made: (rec: Rec) => void others.set(rec.digest, rec.entry),
        /* And the one it stored was written out of turn: only a repair of it is taken. */
        outOfTurn: () => void (outOfTurn = stored.version),
        entries: () => stored.entries,
        listAnswers: (how: typeof read) => void (read = how),
        mark: (to: FamilySharesMark | null) => void (mark = to),
        /* What was asked, in order. */
        asked: seen,
        loseNextWriteAnswer: () => void (loseWrite = 'dropped'),
        /* The next write lands and is never answered. */
        leaveNextWriteOpen: () => void (loseWrite = 'open'),
        /* The folder's news doesn't come until what this gives back is called. */
        holdNews: () => {
            let come = () => {};
            news = new Promise((resolve) => (come = resolve));
            return come;
        },
        /* Something else is done just before this device's next write lands. */
        beatNextWrite: (what: () => unknown) => void (beaten = what),
        /* Something else happens on this device while its next read is on its way. */
        duringNextRead: (what: () => void) => void (reading = what),
        /* The next read's answer, the list as it is then, doesn't come until what this gives back is called. */
        holdNextRead: () => {
            let come = () => {};
            held = new Promise((resolve) => (come = resolve));
            return come;
        },
        /* Something happens elsewhere while the next one of those is on its way. */
        during: (when: keyof typeof during, what: () => void) => void (during[when] = what),
        /* What becomes of the server's answer to which shares of an item are live. */
        checksAnswer: (how: typeof checks) => void (checks = how),
        owes: (ends: FamilyEnd[]) => void pending.set(WS, ends),
        /* What is owed off the list, and the looks owed at it. */
        pending: () => (pending.get(WS) ?? []).filter((at) => at.look === undefined),
        looks: () => (pending.get(WS) ?? []).filter((at) => at.look !== undefined),
        fillStorage: (to = true) => void (full = to),
        failNextWrites: (n: number) => void (failWrites = n),
        sealNext: (rec: Rec) => void (next = rec),
        serve: (record: Rec['record']) => void (serve = record),
        /* The version each share was bound to, and the record the server holds. */
        versions,
        served: () => row?.record ?? null,
        loseNextAnswer: (instead: Error = new TypeError('Failed to fetch')) =>
            void (loseAnswer = instead),
        refuse: (error: DriveApiError) => void (refuse = error),
        whileOut: (act: () => void) => void (whileOut = act),
        /* The next share or End never answers; what this gives back has it land. */
        leaveNextUnderWay: () => {
            wayUnder = 'next';
            return () => (wayUnder as () => void)();
        },
        noIdentity: () => void (unreachable = true),
        /* End pressed on the share's row, as the page last showed it. */
        end: () =>
            client.revokeShare(node, {
                id: 's1',
                grantee: { id: GRANTEE },
                record: serve ?? next!.record,
            }),
        share: async (rec: Rec) => {
            next = rec;
            return client.share(node, contact, 'viewer');
        },
    };
}

const contact = {
    userId: GRANTEE,
    encryptionPublicKey: 'x',
    kemPublicKey: 'k',
} as Parameters<ReturnType<typeof createDriveClient>['share']>[1];

describe('a family share whose list write fails', () => {
    test('is reported as shared but not listed, not as a failed share', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        h.failNextWrites(1);
        expect(await h.share(a)).toMatchObject({ share: { id: 's1' }, listed: false });
        expect(h.stored()).toEqual([]);
        // Sharing it again lists it.
        expect(await h.share(a)).toMatchObject({ listed: true });
        expect(h.stored()).toEqual([a.digest]);
    });
});

describe('a family share for one version (a photo without its location)', () => {
    test('carries its maker’s record on the version’s route, and goes on the list every key change carries by', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        h.sealNext(a);
        expect(
            await h.client.share(node, contact, 'viewer', { versionId: 'v-clean' }),
        ).toMatchObject({ listed: true });
        expect(h.versions).toEqual(['v-clean']);
        expect(h.served()).toEqual(a.record);
        expect(h.stored()).toEqual([a.digest]);
    });

    test('one whose list write fails was still made: the caller keeps the copy and says so', async () => {
        const h = harness([]);
        await h.client.open(USER);
        h.sealNext(await recordOf('viewer'));
        h.failNextWrites(1);
        expect(
            await h.client.share(node, contact, 'viewer', { versionId: 'v-clean' }),
        ).toMatchObject({ share: { id: 's1' }, listed: false });
    });
});

describe('a new role for a family share', () => {
    test('replaces its record on the list, so ending it leaves neither there', async () => {
        const [viewer, editor] = [await recordOf('viewer'), await recordOf('editor')];
        const h = harness([]);
        await h.client.open(USER);
        await h.share(viewer);
        expect(h.stored()).toEqual([viewer.digest]);
        await h.share(editor);
        expect(h.stored()).toEqual([editor.digest]);
        expect(await h.end()).toEqual({ listed: true });
        expect(h.stored()).toEqual([]);
        expect(h.pending()).toEqual([]);
    });
});

describe('ending a family share by its item and recipient', () => {
    test('a served statement from before a role change cannot keep the current grant listed', async () => {
        const [viewer, editor] = [await recordOf('viewer'), await recordOf('editor')];
        const h = harness([]);
        await h.client.open(USER);
        await h.share(editor);
        h.serve(viewer.record);
        expect(await h.end()).toEqual({ listed: true });
        // Whatever statement the server served, every entry for N1 and GRANTEE is off.
        expect(h.stored()).toEqual([]);
        expect(h.pending()).toEqual([]);
    });

    test('takes off only that item’s and recipient’s entries, whatever record the server serves', async () => {
        const [mine, elsewhere] = [
            await recordOf('viewer'),
            await recordOf('viewer', 2, '99999999-9999-4999-8999-999999999999'),
        ];
        const h = harness([elsewhere.entry]);
        await h.client.open(USER);
        await h.share(mine);
        h.serve(elsewhere.record);
        expect(await h.end()).toEqual({ listed: true });
        expect(h.stored()).toEqual([elsewhere.digest]);
    });

    test('an entry already taken off elsewhere ends it at once, nothing written or owed', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        // Another member's device took it off the list meanwhile.
        h.replaceList([]);
        const before = h.version();
        expect(await h.end()).toEqual({ listed: true });
        expect(h.version()).toBe(before);
        expect(h.pending()).toEqual([]);
    });
});

describe('an ended share whose list write fails', () => {
    test('is kept on this device, reported as not finished, and taken off at the next write', async () => {
        const [a, b] = [await recordOf('viewer'), await recordOf('viewer', 3)];
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.failNextWrites(1);
        expect(await h.end()).toEqual({ listed: false });
        expect(h.stored()).toEqual([a.digest]);
        // The list at version 2 held its record: nothing listed later is its.
        expect(h.pending()).toEqual([{ nodeId: N1, grantee: GRANTEE, addedAt: 2 }]);
        // The next share in the folder writes the list: it takes the kept record off too.
        expect(await h.share(b)).toMatchObject({ listed: true });
        expect(h.stored()).toEqual([b.digest]);
        expect(h.pending()).toEqual([]);
    });

    test('a family check retries it on its own', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.failNextWrites(1);
        await h.end();
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('the same share made again is live, and the kept removal never takes it off', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.failNextWrites(1);
        await h.end();
        // Shared again with the same person, role and member list: the same record.
        expect(await h.share(a)).toMatchObject({ listed: true });
        expect(h.pending()).toEqual([]);
        expect(h.stored()).toEqual([a.digest]);
    });
});

describe('a share listed after the end it follows', () => {
    test('by somebody else stays, and only the ended one comes off when its removal is tried again', async () => {
        const [ended, since] = [await recordOf('viewer'), await recordOf('viewer', 3)];
        const h = harness([]);
        await h.client.open(USER);
        await h.share(ended);
        h.failNextWrites(1);
        expect(await h.end()).toEqual({ listed: false });
        // Another member's device lists theirs beside it, as a merge of two writes leaves it.
        h.replaceList([...h.entries(), since.entry]);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([since.digest]);
        expect(h.pending()).toEqual([]);
    });

    test('stays though its record is the very same, and nothing of the end is owed any more', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.failNextWrites(1);
        await h.end();
        // Its maker shares again on another device: the same record, listed at the version it wrote.
        h.replaceList([a.entry]);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([a.digest]);
        expect(h.pending()).toEqual([]);
    });

    test('stays where it was listed between the end and this device’s own write', async () => {
        const [ended, since] = [await recordOf('viewer'), await recordOf('viewer', 3)];
        const h = harness([]);
        await h.client.open(USER);
        await h.share(ended);
        h.beatNextWrite(() => h.replaceList([since.entry]));
        expect(await h.end()).toEqual({ listed: true });
        expect(h.stored()).toEqual([since.digest]);
    });

    test('a link’s next record stays, whether it edits now or only shows again', async () => {
        const link = `link:${GRANTEE}`;
        const [editor, viewer] = [
            await recordOf('editor', 2, N1, link),
            await recordOf('viewer', 2, N1, link),
        ];
        for (const [before, after] of [
            [viewer, editor],
            [editor, viewer],
            [viewer, viewer],
        ] as const) {
            const h = harness([before.entry]);
            await h.client.open(USER);
            // The end got no answer and never landed: the link goes on, under its next record.
            h.loseNextAnswer();
            await expect(
                h.client.endFamilyGrant(WS, {
                    kind: 'link',
                    id: GRANTEE,
                    nodeId: N1,
                    record: before.record,
                }),
            ).rejects.toThrow('Failed to fetch');
            h.replaceList([after.entry]);
            requestsOver();
            expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
            expect(h.stored()).toEqual([after.digest]);
        }
    });

    test('a share made here that was listed though the answer was lost stays at the next try', async () => {
        const [viewer, editor] = [await recordOf('viewer'), await recordOf('editor')];
        const h = harness([]);
        await h.client.open(USER);
        await h.share(viewer);
        h.loseNextWriteAnswer();
        expect(await h.share(editor)).toMatchObject({ listed: false });
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([editor.digest]);
    });

    test('a share made again here stays though the list is not written, also after an end still owed', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.failNextWrites(1);
        expect(await h.share(a)).toMatchObject({ listed: false });
        await h.client.retryFamilyRemovals(WS);
        expect(h.pending()).toEqual([]);
        expect(h.stored()).toEqual([a.digest]);
        h.failNextWrites(2);
        await h.end();
        expect(await h.share(a)).toMatchObject({ listed: false });
        await h.client.retryFamilyRemovals(WS);
        expect(h.pending()).toEqual([]);
        expect(h.stored()).toEqual([a.digest]);
    });

    test('the same record listed again stays once the end that named it has read the list', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        // Nothing to go by before the end but its record; then the list reads, and isn't written.
        h.mark(null);
        h.listAnswers('fails');
        expect(await h.end()).toEqual({ listed: false });
        h.listAnswers('served');
        h.failNextWrites(1);
        await h.client.retryFamilyRemovals(WS);
        expect(h.pending()).toHaveLength(1);
        h.replaceList([a.entry]);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([a.digest]);
    });

    test('two devices that list the same record at once leave one entry for it', async () => {
        const a = await recordOf('viewer');
        const h = harness([a.entry]);
        await h.client.open(USER);
        h.beatNextWrite(() => h.replaceList([a.entry]));
        expect(await h.share(a)).toMatchObject({ listed: true });
        expect(h.entries()).toEqual([{ ...a.entry, addedAt: 3 }]);
    });
});

describe('what an end takes off the list', () => {
    afterEach(() => void vi.useRealTimers());
    const markAt = (version: number, records: string[]): FamilySharesMark => ({
        seen: [[1, version, 'x', records]],
    });

    test('is every entry the list has for the item and person, an old role’s as well', async () => {
        const [viewer, editor] = [await recordOf('viewer'), await recordOf('editor')];
        const h = harness([viewer.entry, editor.entry]);
        await h.client.open(USER);
        h.sealNext(editor);
        await h.share(editor);
        h.replaceList([viewer.entry, editor.entry]);
        expect(await h.end()).toEqual({ listed: true });
        expect(h.stored()).toEqual([]);
    });

    test('is owed before the list is written', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.asked.length = 0;
        await h.end();
        // The list is looked at, the share ended, and the list read again and written.
        expect(h.asked).toEqual(['list', 'end', 'list', 'write, 1 owed']);
        expect(h.pending()).toEqual([]);
    });

    test('is the role a new one replaced, kept before the folder’s news is asked for', async () => {
        const [viewer, editor] = [await recordOf('viewer'), await recordOf('editor')];
        const h = harness([]);
        await h.client.open(USER);
        await h.client.buildCatalogue(WS);
        await h.share(viewer);
        const come = h.holdNews();
        h.asked.length = 0;
        const shared = h.share(editor);
        await vi.waitFor(() => expect(h.asked).toEqual(['news']));
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
        come();
        expect(await shared).toMatchObject({ listed: true });
        expect(h.stored()).toEqual([editor.digest]);
    });

    test('is the role a new one replaced, also when the list could not be read then', async () => {
        const [viewer, editor] = [await recordOf('viewer'), await recordOf('editor')];
        const h = harness([]);
        await h.client.open(USER);
        await h.share(editor);
        h.mark(markAt(2, [editor.digest]));
        h.listAnswers('fails');
        expect(await h.share(viewer)).toMatchObject({ listed: false });
        h.listAnswers('served');
        // Never the record it put in its place, however that came on the list.
        h.replaceList([...h.entries(), viewer.entry]);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([viewer.digest]);
    });

    test('is the role a new one replaced where this device never saw the list: once the new one is listed', async () => {
        const [viewer, editor] = [await recordOf('viewer'), await recordOf('editor')];
        const h = harness([]);
        await h.client.open(USER);
        await h.share(editor);
        h.mark(null);
        expect(await h.share(viewer)).toMatchObject({ listed: true });
        expect(h.stored()).toEqual([viewer.digest]);
        expect(h.pending()).toEqual([]);
    });

    test('stays owed when it came to be owed after the list was asked for', async () => {
        const a = await recordOf('viewer');
        const h = harness([a.entry]);
        await h.client.open(USER);
        h.owes([{ nodeId: 'elsewhere', grantee: GRANTEE, addedAt: 1 }]);
        // Another tab ends a share listed after the version this read brings.
        const theirs = { nodeId: N1, grantee: GRANTEE, addedAt: 5 };
        const ahead = { ...a.entry, addedAt: 5 };
        h.replaceList([]);
        h.duringNextRead(() => h.owes([...h.pending(), theirs]));
        expect(await h.client.retryFamilyRemovals(WS)).toBe(1);
        expect(h.pending()).toEqual([theirs]);
        h.replaceList([ahead]);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('is left to a later edit where another tab shared its record again while the list was read', async () => {
        const a = await recordOf('viewer');
        const h = harness([a.entry]);
        await h.client.open(USER);
        const end = { nodeId: N1, grantee: GRANTEE, addedAt: 1 };
        h.owes([end]);
        h.duringNextRead(() => h.owes([{ ...end, except: a.digest }]));
        await h.client.retryFamilyRemovals(WS);
        expect(h.stored()).toEqual([a.digest]);
    });

    test('is owed no more once the list is found without it, whoever took it off', async () => {
        const [a, other] = [
            await recordOf('viewer'),
            await recordOf('viewer', 2, '99999999-9999-4999-8999-999999999999'),
        ];
        const h = harness([other.entry]);
        await h.client.open(USER);
        await h.share(a);
        h.failNextWrites(1);
        await h.end();
        expect(h.pending()).toHaveLength(1);
        h.replaceList([other.entry]);
        const before = h.version();
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.version()).toBe(before);
        expect(h.stored()).toEqual([other.digest]);
    });

    test('goes by the newest list this device saw when the list can’t be read, and the end goes out', async () => {
        const [a, since] = [await recordOf('viewer'), await recordOf('viewer', 3)];
        for (const [mark, owed] of [
            // Seen on it: everything up to that version is what was ended, and nothing later.
            [markAt(2, [a.digest]), [{ addedAt: 2 }]],
            // Listed since this device last looked: the record itself too.
            [markAt(1, []), [{ addedAt: 1 }, { digest: a.digest }]],
            // Nothing seen: the record alone, never whatever the pair has.
            [null, [{ digest: a.digest }]],
        ] as const) {
            const h = harness([]);
            await h.client.open(USER);
            await h.share(a);
            h.mark(mark);
            h.listAnswers('fails');
            expect(await h.end()).toEqual({ listed: false });
            expect(h.asked).toContain('end');
            expect(h.pending()).toEqual(
                owed.map((at) => ({ nodeId: N1, grantee: GRANTEE, ...at })),
            );
            h.listAnswers('served');
            h.replaceList([...h.entries(), since.entry]);
            expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
            expect(h.stored()).toEqual([since.digest]);
        }
    });

    test('goes by item and person where neither the list nor the row says which record it was', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        // Listed at a version this device hasn't seen.
        h.mark(markAt(1, []));
        h.listAnswers('fails');
        expect(
            await h.client.revokeShare(node, { id: 's1', grantee: { id: GRANTEE }, record: null }),
        ).toEqual({ listed: false });
        h.listAnswers('served');
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('never holds the end up for longer than three seconds', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.listAnswers('hangs');
        h.asked.length = 0;
        vi.useFakeTimers();
        const end = h.end();
        await vi.advanceTimersByTimeAsync(2_900);
        expect(h.asked).toEqual(['list']);
        // For the edit after it. The read that hangs never answers.
        h.listAnswers('served');
        await vi.advanceTimersByTimeAsync(200);
        // Waited for itself: the clock is past the three seconds, and digests take time of their own.
        expect(await end).toEqual({ listed: true });
        expect(h.asked.slice(0, 2)).toEqual(['list', 'end']);
    });

    test('kept by an earlier release, with no version or record, is all the pair has, once', async () => {
        const [a, since] = [await recordOf('viewer'), await recordOf('viewer', 3)];
        const h = harness([a.entry]);
        await h.client.open(USER);
        h.owes([{ nodeId: N1, grantee: GRANTEE }]);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
        h.replaceList([since.entry]);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([since.digest]);
    });

    test('kept by an earlier release goes back to the list first read for it, and no further', async () => {
        const [a, since] = [await recordOf('viewer'), await recordOf('viewer', 3)];
        const h = harness([a.entry]);
        await h.client.open(USER);
        h.owes([{ nodeId: N1, grantee: GRANTEE }]);
        h.failNextWrites(1);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(1);
        h.replaceList([...h.entries(), since.entry]);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([since.digest]);
    });
});

describe('what is owed a list this device repairs first', () => {
    const pair = { nodeId: N1, grantee: GRANTEE };
    /* A list written out of turn with `entries`, at a version of its own, and what is owed it. */
    async function toRepair(entries: Entry[], owed: FamilyEnd[], listVersion?: number) {
        const h = harness([]);
        await h.client.open(USER);
        h.replaceList(entries, listVersion);
        h.outOfTurn();
        h.owes(owed);
        return h;
    }

    test('goes by the records on it where the answer is lost: a share listed since stays', async () => {
        const [a, since] = [await recordOf('viewer'), await recordOf('editor')];
        const h = await toRepair([a.entry], [pair]);
        h.loseNextWriteAnswer();
        expect(await h.client.retryFamilyRemovals(WS)).toBe(1);
        expect(h.stored()).toEqual([]);
        h.replaceList([since.entry]);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([since.digest]);
    });

    test('is kept before the repair is sent: with no room for it none is, until there is', async () => {
        const a = await recordOf('viewer');
        const h = await toRepair([a.entry], [pair]);
        h.fillStorage();
        expect(await h.client.retryFamilyRemovals(WS)).toBe(1);
        expect(h.stored()).toEqual([a.digest]);
        h.fillStorage(false);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('is still owed a list whose version no list could have, where the repair fails', async () => {
        const a = await recordOf('viewer');
        const h = await toRepair([a.entry], [pair], 2 ** 52 - 1);
        h.failNextWrites(1);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(1);
        expect(h.stored()).toEqual([a.digest]);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('comes off in the same edit where another manager’s repair came first, at a later version, and kept it', async () => {
        const [a, older] = [await recordOf('viewer'), await recordOf('editor')];
        // An end whose list and row say nothing of the record: the pair, whatever it has.
        const h = await toRepair([a.entry, older.entry], [pair]);
        h.beatNextWrite(() => h.replaceList([a.entry, older.entry], 40));
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('leaves a share another manager lists for the same person as the repair is on its way', async () => {
        const [a, since] = [await recordOf('viewer'), await recordOf('editor')];
        const h = await toRepair([a.entry], [pair]);
        h.beatNextWrite(() => h.replaceList([since.entry]));
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([since.digest]);
    });

    test('never names the record shared in its place, and stays as it is with nothing to take off', async () => {
        const [a, since] = [await recordOf('viewer'), await recordOf('editor')];
        const other = { nodeId: '99999999-9999-4999-8999-999999999993', grantee: GRANTEE };
        const h = await toRepair(
            [a.entry, since.entry],
            [{ ...pair, except: since.digest }, other],
        );
        h.failNextWrites(1);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(2);
        expect(h.pending()).toEqual([{ ...pair, except: since.digest, digest: a.digest }, other]);
    });

    test('an end that came after the list to repair was read goes by the next one', async () => {
        const other = { nodeId: '99999999-9999-4999-8999-999999999993', grantee: GRANTEE };
        const [a, b] = [await recordOf('viewer'), await recordOf('editor')];
        const h = await toRepair([a.entry], [other]);
        // Another manager put `b` in its place, and another tab ends that one.
        h.during('live', () => {
            h.replaceList([b.entry]);
            h.owes([...h.pending(), pair]);
        });
        await h.client.settleFamilyList(WS);
        expect(h.pending()).toEqual([other, pair]);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('another tab’s end that comes while the repair is on its way is neither settled by it nor lost', async () => {
        const other = '99999999-9999-4999-8999-999999999993';
        const [a, b] = [await recordOf('viewer'), await recordOf('viewer', 2, other)];
        const h = await toRepair([a.entry, b.entry], [pair]);
        const meanwhile = [pair, { nodeId: other, grantee: GRANTEE }];
        h.beatNextWrite(() => h.owes([...h.pending(), ...meanwhile]));
        await h.client.settleFamilyList(WS);
        // The repair took off what was owed as it was made; the same end, owed anew, is another one.
        expect(h.stored()).toEqual([b.digest]);
        expect(h.pending()).toEqual(meanwhile);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });
});

/*
 * A share is listed after the server made it, and off the list after the server ended it, so the
 * two can cross. Whichever comes last finds the entry the server has no share for.
 */
describe('a share and an end that cross', () => {
    const pair = { nodeId: N1, grantee: GRANTEE };

    test.each([
        ['another tab’s, which still owes it', 'owes'],
        ['somebody else’s, who found nothing to take off', 'elsewhere'],
        ['somebody else’s, and no answer to the list write came', 'unanswered'],
    ])(
        'an end of a share still on its way to the list takes it off again: %s',
        async (_, whose) => {
            const [a, old] = [await recordOf('viewer'), await recordOf('editor')];
            const h = harness([old.entry]);
            await h.client.open(USER);
            h.during('rosters', () => {
                h.gone(a);
                if (whose === 'owes') h.owes([...h.pending(), { ...pair, digest: a.digest }]);
            });
            if (whose === 'unanswered') h.loseNextWriteAnswer();
            await h.share(a);
            // A write that got no answer may have landed: the family's next check looks.
            if (whose === 'unanswered') expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
            expect(h.stored()).not.toContain(a.digest);
            expect(h.pending()).toEqual([]);
            expect(h.looks()).toEqual([]);
        },
    );

    test('an end whose share is listed anew before it lands takes that off too', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.during('end', () => {
            h.replaceList([a.entry]);
            h.gone(a);
        });
        expect(await h.end()).toEqual({ listed: true });
        expect(h.stored()).toEqual([]);
    });

    test('a newer share for the same item and person stays, and the one it replaced goes', async () => {
        const [a, theirs] = [await recordOf('viewer'), await recordOf('editor')];
        const h = harness([]);
        await h.client.open(USER);
        h.mark({ seen: [[1, 1, 'x', []]] });
        // Made and listed after this one, and before this device reads the list for it.
        h.during('rosters', () => {
            h.gone(a);
            h.replaceList([theirs.entry]);
        });
        await h.share(a);
        expect(h.stored()).toEqual([theirs.digest]);
        expect(h.pending()).toEqual([]);
    });

    test('one shared again while the answer is on its way stays', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        h.during('rosters', () => h.gone(a));
        h.checksAnswer((answer) => {
            h.checksAnswer((later) => later);
            h.replaceList([a.entry]);
            return answer;
        });
        await h.share(a);
        expect(h.stored()).toEqual([a.digest]);
        expect(h.pending()).toEqual([]);
    });

    test('so does one listed at the version of a list write that never arrived', async () => {
        const [mine, theirs] = [await recordOf('viewer'), await recordOf('editor')];
        const h = harness([]);
        await h.client.open(USER);
        h.mark({ seen: [[1, 1, 'x', []]] });
        h.during('rosters', () => h.replaceList([theirs.entry]));
        h.failNextWrites(1);
        h.beatNextWrite(() => h.gone(theirs));
        h.checksAnswer((answer) => {
            h.checksAnswer((later) => later);
            h.gone(mine);
            h.replaceList([theirs.entry]);
            return answer;
        });
        expect(await h.share(mine)).toMatchObject({ listed: false });
        expect(h.stored()).toEqual([theirs.digest]);
    });

    test.each<[string, string, unknown]>([
        ['no answer comes', GRANTEE, null],
        ['the answer has no shares', GRANTEE, {}],
        ['a row names nobody', GRANTEE, { shares: [{}] }],
        ['a row’s person has no id', GRANTEE, { shares: [{ grantee: {}, record: null }] }],
        [
            'a row’s record is empty',
            GRANTEE,
            { shares: [{ grantee: { id: GRANTEE }, record: { statement: '' } }] },
        ],
        ['a link’s row has no id', `link:${GRANTEE}`, { links: [{}] }],
    ])('nothing comes off, and the look stays owed, where %s', async (_, grantee, answer) => {
        const a = await recordOf('viewer', 2, N1, grantee);
        const h = harness([a.entry]);
        await h.client.open(USER);
        h.owes([{ nodeId: N1, grantee, addedAt: 0, look: 'one' }]);
        h.checksAnswer(() => {
            if (answer === null) throw new TypeError('Failed to fetch');
            return answer;
        });
        expect(await h.client.retryFamilyRemovals(WS)).toBe(1);
        expect(h.stored()).toEqual([a.digest]);
        // The next one that reads pays it, and only what isn't live comes off.
        h.checksAnswer((whole) => whole);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([a.digest]);
    });

    test('what this device ended comes off whatever the server serves', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.checksAnswer(() => ({ shares: [{ grantee: { id: GRANTEE }, record: a.record }] }));
        expect(await h.end()).toEqual({ listed: true });
        expect(h.stored()).toEqual([]);
    });

    test('one shared again in another tab while this one’s end reads the list stays', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.during('end', () =>
            h.duringNextRead(() => {
                // Its own write of the list failed, so the entry from before is the one it has.
                h.made(a);
                h.owes([...h.looks(), ...h.pending().map((at) => ({ ...at, except: a.digest }))]);
            }),
        );
        expect(await h.end()).toEqual({ listed: true });
        expect(h.stored()).toEqual([a.digest]);
    });

    test('so does one shared again in another tab while this one’s look is on its way', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        h.during('rosters', () => h.gone(a));
        h.checksAnswer((answer) => {
            h.checksAnswer((later) => later);
            h.made(a);
            h.owes([
                ...h.looks(),
                { nodeId: N1, grantee: GRANTEE, except: a.digest, addedAt: 0, look: 'theirs' },
            ]);
            return answer;
        });
        await h.share(a);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([a.digest]);
    });

    test('an end isn’t finished while nobody could say whether what is still listed is live', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.during('end', () => {
            h.replaceList([a.entry]);
            h.gone(a);
        });
        h.checksAnswer(() => ({}));
        expect(await h.end()).toEqual({ listed: false });
        h.checksAnswer((whole) => whole);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('an end never waits for the look another item is owed', async () => {
        const other = await recordOf('viewer', 2, '99999999-9999-4999-8999-999999999999');
        const a = await recordOf('viewer');
        const h = harness([other.entry]);
        await h.client.open(USER);
        await h.share(a);
        h.owes([{ ...other.entry, digest: undefined, addedAt: 0, look: 'one' }]);
        h.asked.length = 0;
        expect(await h.end()).toEqual({ listed: true });
        expect(h.asked).not.toContain('live');
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.asked).toContain('live');
        expect(h.stored()).toEqual([other.digest]);
    });

    test('a new role fits on a list that is full', async () => {
        const [viewer, editor] = [await recordOf('viewer'), await recordOf('editor')];
        const rest = Array.from({ length: MAX_FAMILY_SHARES - 1 }, (_, n) => ({
            digest: `d${n}`,
            nodeId: `n${n}`,
            grantee: GRANTEE,
        }));
        const h = harness([viewer.entry, ...rest]);
        await h.client.open(USER);
        h.mark(null);
        h.during('rosters', () => h.gone(viewer));
        expect(await h.share(editor)).toMatchObject({ listed: true });
        expect(h.stored()).toHaveLength(MAX_FAMILY_SHARES);
        expect(h.stored()).toContain(editor.digest);
        expect(h.stored()).not.toContain(viewer.digest);
    });

    test('nor does it take off the old one there where another tab shared that again meanwhile', async () => {
        const [viewer, editor] = [await recordOf('viewer'), await recordOf('editor')];
        const rest = Array.from({ length: MAX_FAMILY_SHARES - 1 }, (_, n) => ({
            digest: `d${n}`,
            nodeId: `n${n}`,
            grantee: GRANTEE,
        }));
        const h = harness([viewer.entry, ...rest]);
        await h.client.open(USER);
        h.mark(null);
        h.during('rosters', () => h.gone(viewer));
        h.checksAnswer((answer) => {
            h.made(viewer);
            h.owes([
                ...h.looks(),
                { nodeId: N1, grantee: GRANTEE, except: viewer.digest, addedAt: 0, look: 'theirs' },
            ]);
            return answer;
        });
        expect(await h.share(editor)).toMatchObject({ listed: false });
        expect(h.stored()).toContain(viewer.digest);
    });

    test('a look still owed for an earlier share of the same record doesn’t keep an ended one listed', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.owes([{ nodeId: N1, grantee: GRANTEE, except: a.digest, addedAt: 0, look: 'earlier' }]);
        h.during('end', () => {
            h.replaceList([a.entry]);
            h.gone(a);
        });
        expect(await h.end()).toEqual({ listed: true });
        expect(h.stored()).toEqual([]);
    });

    test('a look tried again in two tabs at once, and unanswered in both, stays one', async () => {
        const a = await recordOf('viewer');
        const h = harness([a.entry]);
        await h.client.open(USER);
        h.owes([{ nodeId: N1, grantee: GRANTEE, addedAt: 0, look: 'one' }]);
        const both = () =>
            Promise.all([h.client.retryFamilyRemovals(WS), h.client.retryFamilyRemovals(WS)]);
        h.listAnswers('fails');
        for (let round = 0; round < 3; round++) await both();
        expect(h.looks()).toHaveLength(1);
        h.listAnswers('served');
        h.checksAnswer(() => ({}));
        for (let round = 0; round < 3; round++) await both();
        expect(h.looks()).toHaveLength(1);
    });

    test('a share listed over a repair owes its look from before it is listed', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        h.outOfTurn();
        let owed: FamilyEnd[] = [];
        h.checksAnswer((answer) => {
            owed = h.looks();
            return answer;
        });
        expect(await h.share(a)).toMatchObject({ listed: true });
        expect(owed).toMatchObject([{ nodeId: N1, grantee: GRANTEE, except: a.digest }]);
    });

    test('a live share the server serves without its record stays', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        h.checksAnswer(() => ({ shares: [{ grantee: { id: GRANTEE }, record: null }] }));
        expect(await h.share(a)).toMatchObject({ listed: true });
        expect(h.stored()).toEqual([a.digest]);
    });

    test('with no answer at first, the family’s next check takes the ended one off', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        h.during('rosters', () => h.gone(a));
        h.checksAnswer(() => {
            throw new TypeError('Failed to fetch');
        });
        await h.share(a);
        expect(h.stored()).toEqual([a.digest]);
        h.checksAnswer((whole) => whole);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('a look owed before a list is sent doesn’t stand for the one owed for it', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        let check: Promise<unknown> = Promise.reject(new Error('never asked'));
        check.catch(() => {});
        let answer = () => {};
        h.duringNextRead(() => {
            answer = h.holdNextRead();
            check = h.client.retryFamilyRemovals(WS);
        });
        h.leaveNextWriteOpen();
        void h.share(a);
        await vi.waitFor(() => expect(h.stored()).toEqual([a.digest]));
        answer();
        await check;
        expect(h.looks().map((at) => at.from)).toEqual([2]);
        h.gone(a);
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('a check that got no whole answer doesn’t put back a look as it was before', async () => {
        const [viewer, editor] = [await recordOf('viewer'), await recordOf('editor')];
        const h = harness([viewer.entry]);
        await h.client.open(USER);
        let check: Promise<unknown> = Promise.resolve();
        let answer = () => {};
        h.duringNextRead(() => {
            answer = h.holdNextRead();
            check = h.client.retryFamilyRemovals(WS);
        });
        h.leaveNextWriteOpen();
        void h.share(editor);
        await vi.waitFor(() => expect(h.stored()).toContain(editor.digest));
        h.checksAnswer(() => {
            throw new TypeError('Failed to fetch');
        });
        answer();
        await check;
        expect(h.looks().map((at) => at.from)).toEqual([2]);
    });

    test.each([
        ['lost', 'loseNextWriteAnswer'],
        ['still to come', 'leaveNextWriteOpen'],
    ] as const)(
        'a look owed for a list is paid by that list or a later one, its answer %s',
        async (_, how) => {
            const a = await recordOf('viewer');
            const h = harness([]);
            await h.client.open(USER);
            h.beatNextWrite(() => h.client.retryFamilyRemovals(WS));
            h[how]();
            void h.share(a);
            await vi.waitFor(() => expect(h.stored()).toEqual([a.digest]));
            h.gone(a);
            expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
            expect(h.stored()).toEqual([]);
        },
    );

    test.each([
        ['a timeout', 408, 'conflict'],
        ['a request to come back later', 429, 'conflict'],
        ['a page of something in between', 403, 'unavailable'],
    ] as const)('a share with %s for an answer owes the list a look', async (_, status, code) => {
        const [viewer, editor] = [await recordOf('viewer'), await recordOf('editor')];
        const h = harness([]);
        await h.client.open(USER);
        await h.share(viewer);
        h.loseNextAnswer(new DriveApiError('Please try again.', code, status));
        await expect(h.share(editor)).rejects.toThrow('Please try again.');
        requestsOver();
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('a new role with no answer is looked at where there was no room to keep that as it went', async () => {
        const [viewer, editor] = [await recordOf('viewer'), await recordOf('editor')];
        const h = harness([]);
        await h.client.open(USER);
        await h.share(viewer);
        h.fillStorage();
        h.whileOut(() => h.fillStorage(false));
        h.loseNextAnswer();
        await expect(h.share(editor)).rejects.toThrow('Failed to fetch');
        expect(h.looks()).toHaveLength(1);
    });

    test('a share the server refused owes the list nothing', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        h.refuse(new DriveApiError('Not yours.', 'forbidden', 403));
        await expect(h.share(a)).rejects.toThrow('Not yours.');
        expect(h.looks()).toEqual([]);
    });

    test.each([
        ['the list can’t be read then, nor was it seen before', 'unread'],
        ['the new one’s own answer never comes', 'unanswered'],
    ])('the role a new one replaced goes at the next check where %s', async (_, how) => {
        const [viewer, editor] = [await recordOf('viewer'), await recordOf('editor')];
        const h = harness([]);
        await h.client.open(USER);
        await h.share(viewer);
        if (how === 'unanswered') h.loseNextAnswer();
        else {
            h.mark(null);
            h.listAnswers('fails');
        }
        await h.share(editor).catch(() => {});
        h.listAnswers('served');
        expect(h.stored()).toEqual([viewer.digest]);
        requestsOver();
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('an ended share listed anew behind every edit is left to the next check, still owed', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        let left = 20;
        const again = () => {
            h.replaceList([a.entry]);
            h.gone(a);
            if (--left > 0) h.duringNextRead(again);
        };
        h.duringNextRead(again);
        h.during('rosters', () => h.gone(a));
        await h.share(a);
        expect(left).toBeGreaterThan(0);
        expect(h.looks()).toHaveLength(1);
        h.duringNextRead(() => {});
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });
});

test('no list is written until this browser has kept how far an open end goes', async () => {
    const a = await recordOf('viewer');
    const h = harness([a.entry]);
    await h.client.open(USER);
    const pair = { nodeId: N1, grantee: GRANTEE };
    h.owes([pair]);
    h.fillStorage();
    expect(await h.client.retryFamilyRemovals(WS)).toBe(1);
    expect(h.asked.filter((at) => at.startsWith('write'))).toEqual([]);
    expect(h.stored()).toEqual([a.digest]);
    expect(h.pending()).toEqual([pair]);
    h.fillStorage(false);
    expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
    expect(h.stored()).toEqual([]);
});

test('an end owed again while the list is written without the first one stays owed', async () => {
    const a = await recordOf('viewer');
    const h = harness([a.entry]);
    await h.client.open(USER);
    const pair = { nodeId: N1, grantee: GRANTEE };
    h.owes([pair]);
    h.beatNextWrite(() => h.owes([...h.pending(), pair]));
    await h.client.retryFamilyRemovals(WS);
    expect(h.stored()).toEqual([]);
    expect(h.pending()).toEqual([pair]);
});

describe('ending a family share whose answer is lost', () => {
    test.each(['share', 'link'] as const)('a %s that never went out owes nothing', async (kind) => {
        const a = await recordOf('viewer');
        const h = harness([a.entry]);
        h.noIdentity();
        await h.client.open(USER).catch(() => {});
        await expect(
            h.client.endFamilyGrant(WS, {
                kind,
                id: kind === 'link' ? 'l1' : 's1',
                nodeId: N1,
                granteeUserId: GRANTEE,
                record: a.record,
            }),
        ).rejects.toThrow('Failed to fetch');
        expect(h.asked).not.toContain('end');
        expect([...h.pending(), ...h.looks()]).toEqual([]);
    });

    test('a second try is told it has ended already, and takes its entry off the list', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.loseNextAnswer();
        await expect(h.end()).rejects.toThrow('Failed to fetch');
        // Still listed: a server that presented the record again could have it carried.
        expect(h.stored()).toEqual([a.digest]);
        expect(await h.end()).toEqual({ listed: true });
        expect(h.stored()).toEqual([]);
        expect(h.pending()).toEqual([]);
    });

    test('with no second try, the family’s next check takes it off', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.loseNextAnswer();
        await h.end().catch(() => {});
        // The page reloads without the share, so nobody can end it again.
        requestsOver();
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test.each([
        ['a timeout', 408, 'conflict'],
        ['a page of something in between', 403, 'unavailable'],
    ] as const)('an end with %s for an answer owes its entry', async (_, status, code) => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        h.loseNextAnswer(new DriveApiError('Please try again.', code, status));
        await expect(h.end()).rejects.toThrow('Please try again.');
        requestsOver();
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('a folder this person can’t open, a share not theirs to end, or too many requests ends nothing and owes nothing', async () => {
        for (const refusal of [
            new DriveApiError('Please try again.', 'unavailable', 429),
            new DriveApiError('This workspace does not exist.', 'not-found', 404),
            new DriveApiError('Not yours.', 'forbidden', 403),
        ]) {
            const a = await recordOf('viewer');
            const h = harness([]);
            await h.client.open(USER);
            await h.share(a);
            h.refuse(refusal);
            await expect(h.end()).rejects.toBe(refusal);
            expect(h.looks()).toEqual([]);
            await h.client.retryFamilyRemovals(WS);
            expect(h.stored()).toEqual([a.digest]);
            expect(h.pending()).toEqual([]);
        }
    });
});

/* The page closed, the app locked or stopped while a request is under way: nothing after it runs here. */
describe('a request no answer comes to any more', () => {
    test('an end is looked at once it must be over, not while it may still land', async () => {
        const a = await recordOf('viewer');
        const h = harness([]);
        await h.client.open(USER);
        await h.share(a);
        const land = h.leaveNextUnderWay();
        void h.end();
        await vi.waitFor(() => expect(h.asked).toContain('end'));
        expect(h.looks()).toHaveLength(1);
        // Still served: a look now would find nothing to take off, and be paid.
        await h.client.retryFamilyRemovals(WS);
        expect(h.looks()).toHaveLength(1);
        land();
        expect(h.stored()).toEqual([a.digest]);
        requestsOver();
        expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
        expect(h.stored()).toEqual([]);
    });

    test('a new role takes the one it replaced off, or leaves it where it never landed', async () => {
        for (const lands of [true, false]) {
            const [a, b] = [await recordOf('viewer'), await recordOf('editor')];
            const h = harness([]);
            await h.client.open(USER);
            await h.share(a);
            const land = h.leaveNextUnderWay();
            void h.share(b);
            await vi.waitFor(() => expect(h.looks()).toHaveLength(1));
            if (lands) land();
            requestsOver();
            expect(await h.client.retryFamilyRemovals(WS)).toBe(0);
            expect(h.stored()).toEqual(lands ? [] : [a.digest]);
        }
    });
});

describe('what a key change reports carrying', () => {
    test('counts only the nodes the server took', async () => {
        const reports: Record<string, FamilyCarried>[] = [];
        let worked = false;
        const workNode = (id: string, shares: string[], links: string[] = []) => ({
            id,
            workspaceId: WS,
            parentId: null,
            kind: 'file',
            keyEpoch: 1,
            parentKeyEpoch: 1,
            changeSeq: 1,
            versions: [],
            shares: shares.map((share) => ({
                id: share,
                granteeUserId: GRANTEE,
                grantee: { encryptionPublicKey: 'x', kemPublicKey: 'k' },
                record: null,
            })),
            links: links.map((link) => ({
                id: link,
                hasPassword: false,
                secretEnvelope: null,
                kdfVersion: 2,
                record: null,
            })),
        });
        const rpc = (async (operation: string, input: Record<string, unknown>) => {
            switch (operation) {
                case 'driveOpenDocument':
                    return { document: null, workspaceKeyVersion: 1, version: input.version };
                case 'driveRotateNodes': {
                    const nodes = input.nodes as { id: string }[];
                    return {
                        nodes: nodes.map((n) => ({
                            id: n.id,
                            keyEnvelope: 'k',
                            metadataEnvelope: 'm',
                            metadataSignature: 'sig',
                            versions: [],
                            shares: [],
                            // a's link was carried but could not be sealed again: the server
                            // closes it, so it is ended.
                            links: n.id === 'a' ? [{ id: 'a3', unsealable: true }] : [],
                        })),
                        // a: two carried; b: one carried, one ended. The server takes only a.
                        familyShares: {
                            carried: 3,
                            ended: [{ id: 'b2', reason: 'not-listed' }],
                            fromRemoved: { a: 1, b: 1 },
                        },
                    };
                }
                case 'driveRotateCommit':
                case 'driveRotateDrop':
                    return {};
                default:
                    throw new Error(`unexpected ${operation}`);
            }
        }) as unknown as Rpc;
        const api = {
            startRotation: async () => ({ rotation: { nodeId: 'a', targetEpoch: 9 } }),
            document: async () => ({ document: null }),
            rotationWork: async () => {
                if (worked) return { done: true, nodes: [], nextCursor: null };
                worked = true;
                return {
                    done: false,
                    nodes: [workNode('a', ['a1', 'a2'], ['a3']), workNode('b', ['b1', 'b2'])],
                    nextCursor: null,
                };
            },
            rotateNodes: async (_ws: string, _root: string, part: { id: string }[]) => ({
                results: part.map((n) => ({ id: n.id, status: n.id === 'a' ? 'ok' : 'stale' })),
            }),
        } as unknown as DriveApi;
        const client = createDriveClient(rpc, api, {
            signers: async () => ({}) as never,
            rotationTrust: async () => ({}) as never,
            familyShares: {
                rosters: async () => [],
                readMark: () => null,
                writeMark: () => {},
                onCarried: ({ items }) => reports.push(Object.fromEntries(items)),
            },
        });
        await client.rotate({ ...node, id: 'a' });
        expect(reports).toEqual([{ a: { carried: 2, ended: 1, fromRemoved: 1 } }]);
    });

    test('a share listed while the walk runs is carried by the next batch, not ended', async () => {
        const reports: Record<string, FamilyCarried>[] = [];
        // The folder's list, as the server serves it (the worker here opens it as plain digests).
        let listed = ['a1'];
        let call = 0;
        const workNode = (id: string, share: string) => ({
            id,
            workspaceId: WS,
            parentId: null,
            kind: 'file',
            keyEpoch: 1,
            parentKeyEpoch: 1,
            changeSeq: 1,
            versions: [],
            shares: [
                {
                    id: share,
                    granteeUserId: GRANTEE,
                    grantee: { encryptionPublicKey: 'x', kemPublicKey: 'k' },
                    record: null,
                },
            ],
            links: [],
        });
        const rpc = (async (operation: string, input: Record<string, unknown>) => {
            switch (operation) {
                case 'driveOpenDocument':
                    return {
                        document: JSON.parse(input.envelope as string),
                        workspaceKeyVersion: 1,
                        version: input.version,
                    };
                case 'driveRotateNodes': {
                    // The worker carries what the list it was handed holds, and ends the rest.
                    const onList = (input.familyShares as { document: { digests: string[] } })
                        .document.digests;
                    const nodes = input.nodes as { id: string; shares: { id: string }[] }[];
                    const ended = nodes.flatMap((n) =>
                        n.shares.flatMap((share) =>
                            onList.includes(share.id)
                                ? []
                                : [{ id: share.id, reason: 'not-listed' as const }],
                        ),
                    );
                    return {
                        nodes: nodes.map((n) => ({
                            id: n.id,
                            keyEnvelope: 'k',
                            metadataEnvelope: 'm',
                            metadataSignature: 'sig',
                            versions: [],
                            shares: [],
                            links: [],
                        })),
                        familyShares: { carried: 0, ended, fromRemoved: {} },
                    };
                }
                case 'driveRotateCommit':
                case 'driveRotateDrop':
                    return {};
                default:
                    throw new Error(`unexpected ${operation}`);
            }
        }) as unknown as Rpc;
        const api = {
            startRotation: async () => ({ rotation: { nodeId: 'a', targetEpoch: 9 } }),
            document: async () => ({
                document: {
                    kind: FAMILY_SHARES_DOCUMENT,
                    version: listed.length,
                    envelope: JSON.stringify({ digests: listed }),
                },
            }),
            rotationWork: async () => {
                call++;
                if (call === 1)
                    return { done: false, nodes: [workNode('a', 'a1')], nextCursor: 'c1' };
                if (call === 2)
                    return { done: false, nodes: [workNode('b', 'b1')], nextCursor: null };
                return { done: true, nodes: [], nextCursor: null };
            },
            rotateNodes: async (_ws: string, _root: string, part: { id: string }[]) => {
                // Another member shares b while the first batch is applied, and lists it.
                listed = [...listed, 'b1'];
                return { results: part.map((n) => ({ id: n.id, status: 'ok' })) };
            },
        } as unknown as DriveApi;
        const client = createDriveClient(rpc, api, {
            signers: async () => ({}) as never,
            rotationTrust: async () => ({}) as never,
            familyShares: {
                rosters: async () => [],
                readMark: () => null,
                writeMark: () => {},
                onCarried: ({ items }) => reports.push(Object.fromEntries(items)),
            },
        });
        await client.rotate({ ...node, id: 'a' });
        const carried = { carried: 1, ended: 0, fromRemoved: 0 };
        expect(reports).toEqual([{ a: carried, b: carried }]);
    });
});
