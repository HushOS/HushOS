import {
    OLDER_LIST,
    UNLINKED_LIST,
    endsFamilyEntry,
    shareRecordStatement,
    type FamilyEnd,
    type FamilySharesMark,
} from '@hushos/crypto/family-shares';
import { describe, expect, test } from 'vitest';
import type { DriveApi } from './api';
import { DriveApiError } from './api';
import {
    FAMILY_SHARES_DOCUMENT,
    RotationWaitsError,
    createDriveClient,
    type FamilyLive,
    type FamilyKeyChange,
    type FamilySharing,
    type Rpc,
} from './client';

/*
 * A family folder's list of shares as the client keeps it
 * (docs/family-sharing-design.md 3, 4): a manager ending a share from the
 * managers' list ends it on the server first, then takes its record's digest
 * off the folder's list, signed and sealed again, and made again over theirs
 * when another member wrote the list meanwhile, never dropping their entry.
 * The worker here keeps the list as plain entries: the crypto is the worker's
 * own tests'.
 */

const WS = '11111111-1111-4111-8111-111111111111';
const N1 = '44444444-4444-4444-8444-444444444444';
const GRANTEE = '55555555-5555-4555-8555-555555555555';
const L1 = '66666666-6666-4666-8666-666666666666';
/* A record as the server serves it beside a share or link on N1, and the digest the list holds. */
async function recordOf(grantee: string) {
    const statement = shareRecordStatement({
        groupId: '77777777-7777-4777-8777-777777777777',
        workspaceId: WS,
        nodeId: N1,
        grantee,
        granteeKeyDigest: grantee.startsWith('link:') ? '' : 'A'.repeat(43),
        role: 'viewer',
        granterUserId: '88888888-8888-4888-8888-888888888888',
        granterKeyVersion: 1,
        rosterVersion: 2,
    });
    const digest = Buffer.from(await crypto.subtle.digest('SHA-256', statement)).toString(
        'base64url',
    );
    return {
        record: {
            statement: Buffer.from(statement).toString('base64url'),
            signature: 's',
            granterMlDsaPublicKey: 'k',
        },
        digest,
        entry: { digest, nodeId: N1, grantee },
    };
}
type Entry = { digest: string; nodeId: string; grantee: string; addedAt?: number };
const SHARE = await recordOf(GRANTEE);
const LINK = await recordOf(`link:${L1}`);
const MINE = SHARE.entry;
/* Another member's shares on the list, of other items. */
const THEIRS = { digest: 'd2', nodeId: '99999999-9999-4999-8999-999999999992', grantee: GRANTEE };
const OTHER = { digest: 'd3', nodeId: '99999999-9999-4999-8999-999999999993', grantee: GRANTEE };
const digests = (entries: Entry[]) => entries.map((at) => at.digest).sort();

function harness(
    options: {
        conflictOnce?: boolean;
        keyChangedOnce?: boolean;
        renewIdentity?: () => Promise<boolean>;
        mine?: Entry;
        linkEnded?: boolean;
        /* The list is one written out of turn until a repair is stored: then what the repair kept. */
        repairs?: { live: FamilyLive[]; kept: string[] };
        /* What this device still owes the list. */
        owes?: FamilyEnd[];
        /* What comes to be owed while a repair is signed. */
        owesMeanwhile?: FamilyEnd;
        /* The answer for the list's document, in place of the one stored. */
        answer?: unknown;
        /* What else the server answers, and a list the check refuses. */
        more?: object;
        refuse?: boolean;
    } = {},
) {
    // The server's document: version and the entries sealed in it (the "envelope" is the list).
    let stored: { version: number; entries: Entry[] } = {
        version: 1,
        entries: [options.mine ?? MINE, OTHER].map((at) => ({ ...at, addedAt: 1 })),
    };
    let conflict = options.conflictOnce ?? false;
    // A key change this device has not taken yet: the server refuses the list until it syncs.
    let keyVersion = options.keyChangedOnce ? 2 : 1;
    let refreshed = 0;
    const sentKeyVersions: unknown[] = [];
    const calls: string[] = [];
    const marks: unknown[] = [];
    // Whether each was kept as a list seen whole, or only moved.
    const seen: unknown[] = [];
    let toRepair = options.repairs !== undefined;
    const ending: unknown[] = [];
    let owed = options.owes ?? [];
    // The marks each signing was handed, and how many it signed.
    const signedOver: unknown[] = [];
    let signings = 0;
    const rpc = (async (operation: string, input: Record<string, unknown>) => {
        calls.push(operation);
        switch (operation) {
            case 'driveOpenDocument':
                return {
                    document: JSON.parse(input.envelope as string),
                    workspaceKeyVersion: 1,
                    version: input.version,
                };
            case 'driveOpenNodes':
                return {
                    nodes: (input.nodes as { id: string }[]).map(({ id }) => ({
                        id,
                        metadata: { name: id },
                    })),
                };
            case 'driveVerify':
                return { nodes: [] };
            case 'familySharesRepair':
                if (options.owesMeanwhile) owed = [...owed, options.owesMeanwhile];
                return {
                    document: {
                        entries: stored.entries.filter((at) =>
                            options.repairs!.kept.includes(at.digest),
                        ),
                    },
                    kept: options.repairs!.kept,
                    ended: stored.entries
                        .filter((at) =>
                            (input.ended as FamilyEnd[]).some((end) => endsFamilyEntry(end, at)),
                        )
                        .map((at) => at.digest),
                    mark: { seen: [[1, 1, 'repaired', []]] },
                    listVersion: (input.documentVersion as number) + 1,
                };
            case 'familySharesCheck': {
                const document = input.document as { entries: Entry[] } | null;
                if (toRepair) throw new Error(UNLINKED_LIST);
                if (options.refuse) throw new Error('forged');
                return {
                    list: document
                        ? { listVersion: 1, entries: document.entries, digest: 'x' }
                        : null,
                    mark: { seen: [[1, 1, 'x']] },
                };
            }
            case 'familySharesSign':
                signedOver.push(input.mark);
                signings++;
                return {
                    document: {
                        entries: (input.entries as Entry[]).map((at) => ({
                            ...at,
                            addedAt: at.addedAt || (input.documentVersion as number) + 1,
                        })),
                    },
                    mark: { seen: [[1, 1 + signings, `signed-${signings}`, []]] },
                };
            case 'driveSealDocument':
                // Sealed under the key this device holds now: 1 until a sync opens 2.
                return {
                    envelope: JSON.stringify(input.document),
                    workspaceKeyVersion: refreshed > 0 ? 2 : 1,
                };
            default:
                throw new Error(`unexpected ${operation}`);
        }
    }) as unknown as Rpc;
    const api = {
        document: async (_ws: string, kind: string) => {
            expect(kind).toBe(FAMILY_SHARES_DOCUMENT);
            if ('answer' in options) return options.answer;
            return {
                document: {
                    kind,
                    version: stored.version,
                    envelope: JSON.stringify({ entries: stored.entries }),
                    envelopeSuite: 1,
                    updatedAt: '',
                },
            };
        },
        putDocument: async (
            _ws: string,
            _kind: string,
            body: { version: number; envelope: string; keyVersion?: number },
        ) => {
            calls.push('putDocument');
            sentKeyVersions.push(body.keyVersion);
            if (body.keyVersion !== keyVersion)
                throw new DriveApiError('key-changed', 'key-changed', 409);
            if (conflict) {
                // Another member listed their share first.
                conflict = false;
                stored = { version: stored.version + 1, entries: [...stored.entries, THEIRS] };
                throw new DriveApiError('stale', 'stale', 409);
            }
            if (body.version !== stored.version) throw new DriveApiError('stale', 'stale', 409);
            toRepair = false;
            stored = {
                version: stored.version + 1,
                entries: (JSON.parse(body.envelope) as { entries: Entry[] }).entries,
            };
            return { document: { version: stored.version } };
        },
        revokeShare: async () => {
            calls.push('revokeShare');
            return { revoked: true };
        },
        revokeLink: async () => {
            calls.push('revokeLink');
            // Ended by an earlier try whose answer was lost.
            if (options.linkEnded)
                throw new DriveApiError('This link no longer exists.', 'ended', 404);
            return { revoked: true };
        },
        // The item's key change: answered "busy" (another key change runs in the folder), so the
        // test sees it asked for, without walking it; `top` answers as the server does for the
        // folder's own top folder.
        startRotation: async (_ws: string, nodeId: string) => {
            calls.push(`startRotation:${nodeId}`);
            if (nodeId === 'top') throw new DriveApiError('top', 'forbidden', 403);
            throw new DriveApiError('busy', 'conflict', 409);
        },
        ...options.more,
    } as unknown as DriveApi;
    const familyShares: FamilySharing = {
        rosters: async () => [],
        readMark: () => (marks.at(-1) ?? null) as ReturnType<FamilySharing['readMark']>,
        writeMark: (_ws, mark, whole) => {
            marks.push(mark);
            seen.push(whole);
        },
        refresh: async () => {
            refreshed++;
        },
        ...(options.repairs ? { live: async () => options.repairs!.live } : {}),
        ...(options.owes
            ? { readPending: () => owed, writePending: (_ws, ends) => void (owed = ends) }
            : {}),
        onRepaired: (_ws, pairs) => void ending.push(pairs),
    };
    const client = createDriveClient(rpc, api, {
        familyShares,
        renewIdentity: options.renewIdentity,
    });
    return {
        client,
        ending,
        owed: () => owed,
        calls,
        stored: () => ({ version: stored.version, digests: digests(stored.entries) }),
        marks,
        seen,
        signedOver,
        sentKeyVersions,
        refreshed: () => refreshed,
        keyVersion: (to: number) => {
            keyVersion = to;
        },
    };
}

describe('a link the managers’ list ends a second time', () => {
    test('has ended already: its entry leaves the list and the item still gets new keys', async () => {
        const h = harness({ mine: LINK.entry, linkEnded: true });
        const ended = await h.client.endFamilyGrant(WS, {
            kind: 'link',
            id: L1,
            nodeId: N1,
            record: LINK.record,
        });
        expect(ended.listed).toBe(true);
        expect(h.stored().digests).toEqual([OTHER.digest]);
        expect(h.calls).toContain(`startRotation:${N1}`);
    });
});

describe('who can open a family’s folder', () => {
    const top = { id: N1, parentId: null, workspaceId: WS, kind: 'folder', keyEpoch: 1 };
    const listing = { children: async () => ({ folder: top, ancestors: [], children: [] }) };
    const none = {
        nodeShares: async () => ({ shares: [] }),
        nodeLinks: async () => ({ links: [] }),
    };

    test('by the family’s own signed list, also when the server names nobody', async () => {
        const h = harness({ mine: SHARE.entry, more: { ...listing, ...none } });
        expect(await h.client.whoCanOpen({ id: N1, workspaceId: WS })).toEqual([
            {
                kind: 'person',
                id: GRANTEE,
                email: null,
                shares: [],
                served: false,
                noted: true,
            },
        ]);
    });

    test('is not told by a list that doesn’t check out', async () => {
        const h = harness({ more: { ...listing, ...none }, refuse: true });
        await expect(h.client.whoCanOpen({ id: N1, workspaceId: WS })).rejects.toThrow('forged');
    });
});

describe('seeing a folder’s list before someone is removed', () => {
    test('moves this device’s mark to it only when told to keep it, and writes nothing', async () => {
        const h = harness();
        const seen = await h.client.seenFamilyShares(WS);
        // Someone may have left by now: what the mark holds is what their shares are carried by.
        expect(h.marks).toEqual([]);
        seen.keep();
        // Whole, as listed: the mark may have moved to this version before with less seen on it.
        expect(h.marks).toEqual([{ seen: [[1, 1, 'x', digests([MINE, OTHER])]] }]);
        expect(h.seen).toEqual([true]);
        expect(h.calls).not.toContain('putDocument');
    });
});

describe('a list write that meets a key change', () => {
    test('names the key version it is sealed under, and syncs the family and tries once more', async () => {
        const h = harness({ keyChangedOnce: true });
        await h.client.endFamilyGrant(WS, {
            kind: 'share',
            id: 's1',
            nodeId: N1,
            granteeUserId: GRANTEE,
            record: SHARE.record,
        });
        // Refused under the old key, written under the new one after one sync.
        expect(h.sentKeyVersions).toEqual([1, 2]);
        expect(h.refreshed()).toBe(1);
        expect(h.stored().digests).toEqual([OTHER.digest]);
    });

    test('one met while repairing the list syncs the family and tries once more too', async () => {
        const live = [
            { nodeId: N1, grantee: GRANTEE, statement: SHARE.record.statement },
            { nodeId: 'n9', grantee: GRANTEE, statement: null },
        ];
        const h = harness({ keyChangedOnce: true, repairs: { live, kept: [MINE.digest] } });
        const ended = await h.client.endFamilyGrant(WS, {
            kind: 'share',
            id: 's1',
            nodeId: N1,
            granteeUserId: GRANTEE,
            record: SHARE.record,
        });
        expect(ended.listed).toBe(true);
        expect(h.refreshed()).toBe(1);
        // The repair under the old key, then the repair and the edit under the new one.
        expect(h.sentKeyVersions).toEqual([1, 2, 2]);
        expect(h.stored().digests).toEqual([]);
        // What it left off, still live: said once the edit is through.
        expect(h.ending).toEqual([[{ nodeId: 'n9', grantee: GRANTEE }]]);
    });

    test('a key change still unseen after the sync is not retried again', async () => {
        const h = harness({ keyChangedOnce: true });
        h.keyVersion(3);
        const ended = await h.client.endFamilyGrant(WS, {
            kind: 'share',
            id: 's1',
            nodeId: N1,
            granteeUserId: GRANTEE,
            record: SHARE.record,
        });
        expect(h.sentKeyVersions).toEqual([1, 2]);
        expect(ended.listed).toBe(false);
    });
});

describe('a share a repair leaves off', () => {
    test('is told to end, unless it is what this device ended itself', async () => {
        const pair = { nodeId: N1, grantee: GRANTEE };
        const live = [{ ...pair, statement: SHARE.record.statement }];
        const ending = async (owed: FamilyEnd) => {
            const h = harness({ repairs: { live, kept: [] }, owes: [owed] });
            await h.client.retryFamilyRemovals(WS);
            return h.ending;
        };
        expect(await ending({ ...pair, addedAt: 1 })).toEqual([]);
        // Owed for the same item and person, but for some other record: this one is news.
        expect(await ending({ ...pair, addedAt: 1, digest: 'other' })).toEqual([[pair]]);
        expect(await ending({ ...pair, addedAt: 1, except: MINE.digest })).toEqual([[pair]]);
    });
});

test('a repair settles what it took off, and nothing that came to be owed meanwhile', async () => {
    const pair = { nodeId: N1, grantee: GRANTEE };
    const later = { ...pair, addedAt: 9 };
    const h = harness({
        repairs: { live: [], kept: [OTHER.digest] },
        owes: [{ ...pair, digest: MINE.digest }],
        owesMeanwhile: later,
    });
    // Not an edit: only the list read again before a key change.
    await h.client.settleFamilyList(WS);
    expect(h.stored().digests).toEqual([OTHER.digest]);
    expect(h.owed()).toEqual([later]);
});

describe('ending a family share from the managers’ list', () => {
    test('ends it on the server first, then takes its digest off the folder’s list', async () => {
        const h = harness();
        await h.client.endFamilyGrant(WS, {
            kind: 'share',
            id: 's1',
            nodeId: N1,
            granteeUserId: GRANTEE,
            record: SHARE.record,
        });
        // The list is only looked at before.
        expect(h.calls.slice(0, 3)).toEqual([
            'driveOpenDocument',
            'familySharesCheck',
            'revokeShare',
        ]);
        expect(h.stored().digests).toEqual([OTHER.digest]);
        // Then the item's own key change, as Stop sharing does in My files.
        expect(h.calls.at(-1)).toBe(`startRotation:${N1}`);
        // The list was checked before it was written, and signed over the mark that check kept.
        expect(h.calls.indexOf('familySharesCheck')).toBeLessThan(
            h.calls.indexOf('familySharesSign'),
        );
        expect(h.signedOver).toEqual([{ seen: [[1, 1, 'x']] }]);
        // Once stored, the version this device signed is its mark: the list before the edit,
        // replayed to the next key change, is then refused as older.
        expect(h.marks).toEqual([
            { seen: [[1, 1, 'x']] },
            { seen: [[1, 1, 'x']] },
            { seen: [[1, 2, 'signed-1', []]] },
        ]);
        // An edit may read a list someone who left still writes to: it never counts as seen.
        expect(h.seen).toEqual([undefined, undefined, undefined]);
    });

    test('keeps another member’s entry when they wrote the list meanwhile', async () => {
        const h = harness({ conflictOnce: true, mine: LINK.entry });
        await h.client.endFamilyGrant(WS, {
            kind: 'link',
            id: L1,
            nodeId: N1,
            record: LINK.record,
        });
        expect(h.calls.indexOf('revokeLink')).toBeLessThan(h.calls.indexOf('familySharesSign'));
        expect(h.stored().digests).toEqual(digests([OTHER, THEIRS]));
        // The refused write's version was never stored, so its mark is never kept; the one stored is.
        expect(h.marks).not.toContainEqual({ seen: [[1, 2, 'signed-1', []]] });
        expect(h.marks.at(-1)).toEqual({ seen: [[1, 3, 'signed-2', []]] });
    });

    test('a link from before records ends with nothing written to the list', async () => {
        const h = harness();
        await h.client.endFamilyGrant(WS, {
            kind: 'link',
            id: L1,
            nodeId: N1,
            record: null,
        });
        expect(h.calls).not.toContain('putDocument');
        expect(h.calls).toContain(`startRotation:${N1}`);
        expect(h.stored().version).toBe(1);
    });

    test('is refused by a client that keeps no list, before anything is sent', async () => {
        const sent: string[] = [];
        const api = new Proxy({} as DriveApi, {
            get: (_, name) => async () => void sent.push(String(name)),
        });
        const client = createDriveClient((async () => ({})) as unknown as Rpc, api, {});
        for (const kind of ['share', 'link'] as const)
            await expect(
                client.endFamilyGrant(WS, {
                    kind,
                    id: L1,
                    nodeId: N1,
                    granteeUserId: GRANTEE,
                    record: null,
                }),
            ).rejects.toThrow('isn’t open here');
        expect(sent).toEqual([]);
    });

    test('a server that serves the row without its record cannot keep its entry listed', async () => {
        const h = harness({ mine: LINK.entry });
        await h.client.endFamilyGrant(WS, { kind: 'link', id: L1, nodeId: N1, record: null });
        expect(h.stored().digests).toEqual([OTHER.digest]);
    });
});

describe('new keys after a family share ends', () => {
    /* Fails if the server is left holding a change nobody can go on with, which keeps the folder's others out. */
    test('are not begun while the server can’t say which keys this account has', async () => {
        const h = harness({ renewIdentity: () => Promise.reject(new TypeError('No answer')) });
        h.client.open('me').catch(() => {});
        await expect(h.client.rekeyItem(WS, N1)).rejects.toThrow('No answer');
        expect(h.calls).not.toContain(`startRotation:${N1}`);
    });

    test('the folder’s top folder is left to a manager’s Replace keys; a busy folder leaves it due', async () => {
        const h = harness();
        expect(await h.client.rekeyItem(WS, 'top')).toBe('top');
        expect(await h.client.rekeyItem(WS, 'n1')).toBe('busy');
        expect(
            await h.client.endFamilyGrant(WS, {
                kind: 'share',
                id: 's1',
                nodeId: N1,
                record: null,
            }),
        ).toEqual({ rekey: 'busy', listed: true });
    });
});

describe('an answer for the list with nothing in it', () => {
    test('is no answer: nothing is written over the list, and the removal stays owed', async () => {
        for (const answer of [{}, '', null]) {
            const h = harness({ answer });
            const ended = await h.client.endFamilyGrant(WS, {
                kind: 'share',
                id: 's1',
                nodeId: N1,
                granteeUserId: GRANTEE,
                record: SHARE.record,
            });
            expect(ended.listed).toBe(false);
            expect(h.calls).not.toContain('putDocument');
            expect(h.marks).toEqual([]);
        }
        // Said to be none: there is nothing on it to take off.
        const none = harness({ answer: { document: null } });
        expect(
            (
                await none.client.endFamilyGrant(WS, {
                    kind: 'share',
                    id: 's1',
                    nodeId: N1,
                    granteeUserId: GRANTEE,
                    record: SHARE.record,
                })
            ).listed,
        ).toBe(true);
    });
});

describe('a family folder’s walk and its list', () => {
    /*
     * One batch of one node with a link, which the server takes (`ok`) or not; the worker hands
     * back what the test asks (a mark, or an empty list to put back), and the folder's list is
     * served at version 4, opening or not.
     */
    function walk(options: {
        opens: boolean;
        takes: boolean;
        handed: Record<string, unknown>;
        putFails?: boolean;
        answer?: unknown;
    }) {
        const marks: unknown[] = [];
        const sent: Record<string, unknown>[] = [];
        const puts: { version: number; envelope: string; keyVersion?: number }[] = [];
        const changes: FamilyKeyChange[] = [];
        let worked = false;
        const rpc = (async (operation: string, input: Record<string, unknown>) => {
            switch (operation) {
                case 'driveOpenDocument':
                    if (!options.opens) throw new Error('This document could not be opened.');
                    return {
                        document: { opened: true },
                        workspaceKeyVersion: 1,
                        version: input.version,
                    };
                case 'driveRotateNodes':
                    sent.push(input.familyShares as Record<string, unknown>);
                    return {
                        nodes: (input.nodes as { id: string }[]).map((n) => ({
                            id: n.id,
                            keyEnvelope: 'k',
                            metadataEnvelope: 'm',
                            metadataSignature: 'sig',
                            versions: [],
                            shares: [],
                            links: [],
                        })),
                        familyShares: { carried: 0, ended: [], fromRemoved: {}, ...options.handed },
                    };
                case 'driveSealDocument':
                    return {
                        envelope: `sealed:${JSON.stringify(input.document)}`,
                        workspaceKeyVersion: 7,
                    };
                case 'driveRotateCommit':
                case 'driveRotateDrop':
                    return {};
                default:
                    throw new Error(`unexpected ${operation}`);
            }
        }) as unknown as Rpc;
        const api = {
            startRotation: async () => ({ rotation: { nodeId: 'n1', targetEpoch: 9 } }),
            document: async () =>
                'answer' in options
                    ? options.answer
                    : {
                          document: {
                              kind: FAMILY_SHARES_DOCUMENT,
                              version: 4,
                              envelope: 'served',
                          },
                      },
            putDocument: async (
                _ws: string,
                _kind: string,
                body: { version: number; envelope: string; keyVersion?: number },
            ) => {
                puts.push(body);
                if (options.putFails) throw new DriveApiError('stale', 'stale', 409);
                return { document: { version: body.version + 1 } };
            },
            rotationWork: async () => {
                if (worked) return { done: true, nodes: [], nextCursor: null };
                worked = true;
                return {
                    done: false,
                    nodes: [
                        {
                            id: 'n1',
                            workspaceId: WS,
                            parentId: null,
                            kind: 'file',
                            keyEpoch: 1,
                            parentKeyEpoch: 1,
                            changeSeq: 1,
                            versions: [],
                            shares: [],
                            links: [
                                {
                                    id: 'l1',
                                    hasPassword: false,
                                    secretEnvelope: null,
                                    record: null,
                                },
                            ],
                        },
                    ],
                    nextCursor: null,
                };
            },
            rotateNodes: async (_ws: string, _root: string, part: { id: string }[]) => ({
                results: part.map((n) => ({ id: n.id, status: options.takes ? 'ok' : 'stale' })),
            }),
        } as unknown as DriveApi;
        const client = createDriveClient(rpc, api, {
            signers: async () => ({}) as never,
            rotationTrust: async () => ({}) as never,
            familyShares: {
                rosters: async () => [],
                readMark: () => ({ seen: [[1, 1, 'old', []]] }),
                writeMark: (_ws, mark) => marks.push(mark),
                onCarried: (change) => changes.push(change),
            },
        });
        return { client, marks, sent, puts, changes };
    }
    const node = { id: 'n1', workspaceId: WS, keyEpoch: 1, kind: 'file', parentId: null };
    const read = { seen: [[2, 3, 'read', []]] };

    test('keeps the mark of the list it read once the server takes the batch, and only then', async () => {
        const taken = walk({ opens: true, takes: true, handed: { mark: read } });
        await taken.client.rotate(node as never);
        // The worker judged by the mark this device had, and handed back the one after reading.
        expect(taken.sent[0]).toMatchObject({ mark: { seen: [[1, 1, 'old', []]] } });
        expect(taken.marks).toEqual([read]);
        const refused = walk({ opens: true, takes: false, handed: { mark: read } });
        await refused.client.rotate(node as never).catch(() => {});
        expect(refused.marks).toEqual([]);
    });

    test('a list that does not open is sent as such, and the empty one the worker made is put back at the served version before its mark is kept', async () => {
        const fresh = { seen: [[2, 5, 'fresh', []]] };
        const handed = {
            ended: [{ id: 'l1', reason: 'list-unreadable' }],
            replacement: { document: { list: 'empty' }, version: 4, mark: fresh },
        };
        const h = walk({ opens: false, takes: true, handed });
        await h.client.rotate(node as never);
        expect(h.sent[0]).toMatchObject({
            document: { unreadable: true },
            served: { version: 4, envelope: 'served' },
        });
        // Under the key it was sealed with: a family folder takes it only under its current key.
        expect(h.puts).toEqual([
            { version: 4, envelope: 'sealed:{"list":"empty"}', keyVersion: 7 },
        ]);
        expect(h.marks).toEqual([fresh]);
        // The manager who ran it is told why the link ended, not just that it did.
        expect(h.changes[0]!.items.get('n1')).toEqual({
            carried: 0,
            ended: 1,
            fromRemoved: 0,
            listUnchecked: true,
        });
        // Another member wrote meanwhile: theirs stands, and no mark of the one not stored is kept.
        const lost = walk({ opens: false, takes: true, handed, putFails: true });
        await lost.client.rotate(node as never);
        expect(lost.marks).toEqual([]);
    });

    test('stops at an answer with no list in it, rather than ending every share as unlisted', async () => {
        const h = walk({ opens: true, takes: true, handed: { mark: read }, answer: {} });
        await expect(h.client.rotate(node as never)).rejects.toThrow('incomplete');
        expect(h.sent).toEqual([]);
    });

    test('a share ended by a rule of its own does not say the list could not be checked', async () => {
        const h = walk({
            opens: true,
            takes: true,
            handed: { ended: [{ id: 'l1', reason: 'not-listed' }], mark: read },
        });
        await h.client.rotate(node as never);
        // One file's new keys, not its folder's: what the rest of the folder kept still stands.
        expect(h.changes).toEqual([
            {
                workspaceId: WS,
                epoch: 9,
                whole: false,
                items: new Map([['n1', { carried: 0, ended: 1, fromRemoved: 0 }]]),
            },
        ]);
    });
});

/*
 * A walk of several batches. The list the server serves is `list()`, asked at each read; the worker
 * answers `batch(n)`; the stored mark moves as the browser's does. What each batch was judged by
 * and what each read was checked against are recorded.
 */
describe('a walk of several batches', () => {
    const row = (list: number) => [1, list, `v${list}`, []] as const;
    const at = (list: number) =>
        ({ seen: [row(list)], documentVersion: list }) as unknown as FamilySharesMark;
    function walk(options: {
        pages: number;
        version: (read: number) => number;
        batch: (n: number) => Record<string, unknown>;
        refuse?: (version: number) => string | null;
        onWork?: () => void;
        /* Pages whose item has a share. */
        shared?: number[];
        mark?: FamilySharesMark;
    }) {
        let stored = options.mark ?? at(10);
        const sent: string[] = [];
        const rotated = new Set<string>();
        let reads = 0;
        let page = 0;
        const judged: unknown[] = [];
        const checked: { version: number; mark: unknown }[] = [];
        const puts: number[] = [];
        const order: string[] = [];
        const changes: FamilyKeyChange[] = [];
        const rpc = (async (operation: string, input: Record<string, unknown>) => {
            switch (operation) {
                case 'driveOpenDocument':
                    return {
                        document: { version: input.version },
                        workspaceKeyVersion: 1,
                        version: input.version,
                    };
                case 'familySharesCheck': {
                    const { version } = input.document as { version: number };
                    checked.push({ version, mark: input.mark });
                    const refused = options.refuse?.(version);
                    if (refused) throw new Error(refused);
                    return { list: null, mark: input.mark };
                }
                case 'driveRotateNodes': {
                    const family = input.familyShares as { mark: unknown } | undefined;
                    if (family) judged.push(family.mark);
                    for (const n of input.nodes as { id: string }[]) sent.push(n.id);
                    return {
                        nodes: (input.nodes as { id: string }[]).map((n) => ({
                            id: n.id,
                            keyEnvelope: 'k',
                            metadataEnvelope: 'm',
                            metadataSignature: 'sig',
                            versions: [],
                            shares: [],
                            links: [],
                        })),
                        familyShares: {
                            carried: 0,
                            ended: [],
                            fromRemoved: {},
                            ...options.batch(judged.length),
                        },
                    };
                }
                case 'driveSealDocument':
                    return { envelope: 'sealed', workspaceKeyVersion: 1 };
                case 'driveRotateCommit':
                case 'driveRotateDrop':
                    return {};
                default:
                    throw new Error(`unexpected ${operation}`);
            }
        }) as unknown as Rpc;
        const api = {
            startRotation: async () => ({ rotation: { nodeId: 'n1', targetEpoch: 9 } }),
            document: async () => {
                order.push('list');
                return {
                    document: {
                        kind: FAMILY_SHARES_DOCUMENT,
                        version: options.version(++reads),
                        envelope: 'served',
                    },
                };
            },
            putDocument: async (_ws: string, _kind: string, body: { version: number }) => {
                puts.push(body.version);
                return { document: { version: body.version + 1 } };
            },
            rotationWork: async () => {
                order.push('work');
                if (page === options.pages) {
                    // What the walk left is listed again, as the server does until it is re-keyed.
                    const left = Array.from({ length: page }, (_, n) => n + 1).filter(
                        (n) => !rotated.has(`n${n}`),
                    );
                    if (left.length === 0) return { done: true, nodes: [], nextCursor: null };
                    return { done: false, nodes: left.map(nodeAt), nextCursor: null };
                }
                page++;
                return { done: false, nodes: [nodeAt(page)], nextCursor: 'next' };
            },
            // Nothing kept by the server to try before what is left is called late.
            kept: async () => ({ items: [], nextCursor: null }),
            rotateNodes: async (_ws: string, _root: string, part: { id: string }[]) => {
                for (const n of part) rotated.add(n.id);
                return { results: part.map((n) => ({ id: n.id, status: 'ok' })) };
            },
        } as unknown as DriveApi;
        function nodeAt(at: number) {
            return {
                id: `n${at}`,
                workspaceId: WS,
                parentId: null,
                kind: 'file',
                keyEpoch: 1,
                parentKeyEpoch: 1,
                changeSeq: 1,
                versions: [],
                shares: options.shared?.includes(at)
                    ? [{ id: `s${at}`, granteeUserId: GRANTEE, grantee: {} }]
                    : [],
                links: [],
            };
        }
        const client = createDriveClient(rpc, api, {
            signers: async () => ({}) as never,
            rotationTrust: async () => ({}) as never,
            familyShares: {
                rosters: async () => [],
                readMark: () => stored,
                writeMark: (_ws, mark) => void (stored = mark),
                onCarried: (change) => void changes.push(change),
            },
        });
        const run = () =>
            client.rotate({
                id: 'n1',
                workspaceId: WS,
                keyEpoch: 1,
                kind: 'file',
                parentId: null,
            } as never);
        return { run, judged, checked, puts, order, sent, changes, stored: () => stored };
    }

    test('judges every batch by the mark the walk began with, however far it has moved since', async () => {
        // The list skipped v11. Judged by v12's own mark the second batch would find it unbroken,
        // and carry a departed person's ended share the first one refused.
        const h = walk({ pages: 3, version: () => 12, batch: () => ({ mark: at(12) }) });
        await h.run();
        expect(h.judged).toEqual([at(10), at(10), at(10)]);
        // While each list read is held against the newest this device has seen.
        expect(h.checked.map((check) => check.mark)).toEqual([at(10), at(12), at(12)]);
        expect(h.stored()).toEqual(at(12));
    });

    test('an empty list in place of one that does not read follows the newest mark, not the walk’s first', async () => {
        const h = walk({
            pages: 2,
            version: (read) => (read === 1 ? 12 : 13),
            batch: () => ({ mark: at(12) }),
            refuse: (version) => (version === 13 ? 'Invalid family share list.' : null),
        });
        await h.run();
        // The worker numbers the empty list after the mark it is handed: after v10's it could be
        // one this device has passed, and refuse as older.
        expect(h.judged).toEqual([at(10), at(12)]);
    });

    test('tells what became of the shares it reached when it stops part way: the walk that goes on never sees them', async () => {
        const h = walk({
            pages: 3,
            version: () => 11,
            batch: (n) => {
                if (n === 2) throw new Error('offline');
                return { ended: [{ id: 's1', reason: 'not-listed' }] };
            },
            shared: [1, 2],
        });
        await expect(h.run()).rejects.toThrow('offline');
        expect(h.changes).toEqual([
            {
                workspaceId: WS,
                epoch: 9,
                whole: false,
                items: new Map([['n1', { carried: 0, ended: 1, fromRemoved: 0 }]]),
            },
        ]);
    });

    test('stops, with nothing ended, at a list older than an earlier batch read', async () => {
        const h = walk({
            pages: 2,
            version: (read) => (read === 1 ? 12 : 11),
            batch: () => ({ mark: at(12) }),
            refuse: (version) => (version < 12 ? OLDER_LIST : null),
        });
        await expect(h.run()).rejects.toThrow(OLDER_LIST);
        expect(h.judged).toHaveLength(1);
    });

    test('while the list waits to be put right, gives new keys to all but the items with a share, and fails nothing', async () => {
        const h = walk({
            pages: 3,
            version: () => 11,
            batch: () => ({}),
            refuse: () => UNLINKED_LIST,
            shared: [2],
        });
        const waits = await h.run().catch((error: unknown) => error);
        expect(waits).toBeInstanceOf(RotationWaitsError);
        // This person doesn't manage the family (no `live`): a manager's device finishes it.
        expect((waits as RotationWaitsError).here).toBe(false);
        // True on this device whether a manager's repairs the list or just finishes the change.
        expect((waits as RotationWaitsError).message).toBe(
            'A manager’s device needs to update this folder’s sharing first. Until then it can’t be shared, or a share ended, from here.',
        );
        expect(h.sent).toEqual(['n1', 'n3']);
        // Nothing judged by a list this device refused, and its mark stays where it was.
        expect(h.stored()).toEqual(at(10));
    });

    test('a mark from before the document’s number was kept waits at an older list, rather than stopping', async () => {
        const h = walk({
            pages: 2,
            version: () => 9,
            batch: () => ({}),
            refuse: () => OLDER_LIST,
            shared: [1],
            mark: { seen: [row(10)] } as unknown as FamilySharesMark,
        });
        await expect(h.run()).rejects.toThrow(RotationWaitsError);
        expect(h.sent).toEqual(['n2']);
    });

    test('reads the list after each page of work, the first included: what the page holds was listed by then', async () => {
        const h = walk({ pages: 2, version: () => 10, batch: () => ({}) });
        await h.run();
        expect(h.order).toEqual(['work', 'list', 'work', 'list', 'work']);
    });

    test('keeps moving its mark after putting an empty list back, and puts it back once only', async () => {
        const replacement = (version: number, mark: FamilySharesMark) => ({
            replacement: { document: {}, version, mark },
        });
        const h = walk({
            pages: 3,
            version: (read) => [4, 7, 8][read - 1]!,
            batch: (n) =>
                n === 1 ? replacement(4, at(5)) : n === 2 ? { mark: at(7) } : replacement(8, at(9)),
        });
        await h.run();
        expect(h.puts).toEqual([4]);
        // v7 was read and judged by: an older one replayed to the next key change is refused.
        expect(h.stored()).toEqual(at(7));
    });
});

describe('a family share handed to this account’s own client', () => {
    /* Shared by me, opened before the family is: the page finds no client of the folder's yet. */
    test('is not ended there: its entry would stay on the folder’s list with nothing owed', async () => {
        const sent: string[] = [];
        const client = createDriveClient(
            (async () => ({})) as unknown as Rpc,
            {
                revokeShare: async () => void sent.push('share'),
                revokeLink: async () => void sent.push('link'),
            } as unknown as DriveApi,
        );
        const node = { id: N1, workspaceId: WS } as never;
        await expect(
            client.revokeShare(node, {
                id: 's1',
                grantee: { id: GRANTEE },
                record: SHARE.record,
            }),
        ).rejects.toThrow('This family folder isn’t open here');
        await expect(client.revokeLink(node, { id: L1, record: LINK.record })).rejects.toThrow(
            'This family folder isn’t open here',
        );
        expect(sent).toEqual([]);
    });
});

describe('ending a share of My files that was made again on another device', () => {
    test('is refused, and the new one stays on this account’s record of what it shares', async () => {
        const ledger = { shares: { [N1]: [GRANTEE] } as Record<string, string[]>, links: {} };
        let answer: DriveApiError | null = new DriveApiError('Shared again.', 'conflict', 409);
        const client = createDriveClient(
            (async () => ({})) as unknown as Rpc,
            {
                revokeShare: async () => {
                    if (answer) throw answer;
                    return { revoked: true };
                },
            } as unknown as DriveApi,
            {
                ledger: {
                    read: async () => ledger,
                    addShare: async (nodeId: string, who: string) =>
                        void (ledger.shares[nodeId] ??= []).push(who),
                    removeShare: async (nodeId: string) => {
                        delete ledger.shares[nodeId];
                    },
                } as never,
            },
        );
        const node = { id: N1, workspaceId: WS } as never;
        const end = () => client.revokeShare(node, { id: 's1', grantee: { id: GRANTEE } });
        await expect(end()).rejects.toThrow('Shared again.');
        expect(ledger.shares[N1]).toEqual([GRANTEE]);
        answer = null;
        await end();
        expect(ledger.shares[N1]).toBeUndefined();
    });
});
