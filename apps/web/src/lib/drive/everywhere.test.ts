import { Catalogue, type DriveNode } from '@hushos/drive/client';
import { describe, expect, test } from 'vitest';
import {
    addedAcross,
    buildingAcross,
    failedAcross,
    nodeTarget,
    recheckAcross,
    recentAcrossSpaces,
    searchAcross,
    type FamilySpace,
    type Searchable,
} from '@/lib/drive/everywhere';

/*
 * Search and Home's Recent read one's own Drive and every family folder opened on this device,
 * each with a catalogue of its own. What these leave out is a file a person can't find; what
 * they rank or place wrongly is a file opened in the wrong Drive.
 */

function node(
    id: string,
    parentId: string | null,
    workspaceId: string,
    options: { kind?: 'file' | 'folder'; name?: string; updatedAt?: string } = {},
) {
    return {
        id,
        parentId,
        workspaceId,
        kind: options.kind ?? 'file',
        name: options.name ?? id,
        updatedAt: options.updatedAt ?? '2026-11-01T00:00:00.000Z',
        trashedAt: null,
    } as unknown as DriveNode;
}

/* A client as its catalogue answers once built (packages/drive client.ts). */
function client(catalogue: Catalogue, phase: 'ready' | 'opening' | 'failed' = 'ready'): Searchable {
    return {
        catalogueState: { phase, pulled: 0, opened: 0, error: null },
        settling: () => phase !== 'ready',
        search: (query, limit, kindOf, top) => catalogue.search({ query, limit, kindOf, top }),
        recentNodes: (keep, fresher) => catalogue.recentNodes(keep, fresher),
        parentOf: (id) => catalogue.parentOf(id),
        ancestorsOf: (id) => catalogue.ancestors(id),
        rowSettled: () => true,
    };
}

/* My files: root ─ Work (Oct 1) ─ leasehold.txt (Nov 2); root ─ notes.md (Nov 3). */
function own() {
    const catalogue = new Catalogue();
    catalogue.upsert(node('own-root', null, 'ws-own', { kind: 'folder', name: 'root' }));
    catalogue.upsert(
        node('work', 'own-root', 'ws-own', {
            kind: 'folder',
            name: 'Work',
            updatedAt: '2026-10-01T00:00:00.000Z',
        }),
    );
    catalogue.upsert(
        node('draft', 'work', 'ws-own', {
            name: 'leasehold.txt',
            updatedAt: '2026-11-02T00:00:00.000Z',
        }),
    );
    catalogue.upsert(
        node('notes', 'own-root', 'ws-own', {
            name: 'notes.md',
            updatedAt: '2026-11-03T00:00:00.000Z',
        }),
    );
    return client(catalogue);
}

/*
 * The family folder "House": its top ─ Papers (Oct 1), and lease.pdf (`at`, Nov 4 unless said)
 * inside Papers or at the top.
 */
function house({ at = '2026-11-04T00:00:00.000Z', inPapers = true } = {}): FamilySpace {
    const catalogue = new Catalogue();
    catalogue.upsert(node('house-root', null, 'ws-house', { kind: 'folder', name: 'House' }));
    catalogue.upsert(
        node('papers', 'house-root', 'ws-house', {
            kind: 'folder',
            name: 'Papers',
            updatedAt: '2026-10-01T00:00:00.000Z',
        }),
    );
    catalogue.upsert(
        node('lease', inPapers ? 'papers' : 'house-root', 'ws-house', {
            name: 'lease.pdf',
            updatedAt: at,
        }),
    );
    return {
        workspaceId: 'ws-house',
        groupId: 'family-1',
        client: client(catalogue),
        family: 'Lindqvists',
        folder: 'House',
        searchable: true,
    };
}

describe('search across family folders', () => {
    test('finds a family folder’s file by name, placed under its family and folder', () => {
        const hits = searchAcross(own(), [house()], 'lease', 50);
        expect(hits.map((hit) => [hit.node.name, hit.groupId, hit.path])).toEqual([
            // A whole word in the name outranks a word the name only starts with, whichever Drive.
            ['lease.pdf', 'family-1', ['Lindqvists', 'House', 'Papers']],
            ['leasehold.txt', null, ['My files', 'Work']],
        ]);
    });

    test('matches the family folder’s own name as a folder on the path, as My files’ folders are', () => {
        // lease.pdf sits right under House: House is only in the family folder's top.
        const hits = searchAcross(own(), [house({ inPapers: false })], 'house lease', 50);
        expect(hits.map((hit) => [hit.node.id, hit.path])).toEqual([
            ['lease', ['Lindqvists', 'House']],
        ]);
        // The same query shape for one's own: a folder's name on the path finds what is in it.
        expect(searchAcross(own(), [], 'work leasehold', 50).map((hit) => hit.node.id)).toEqual([
            'draft',
        ]);
    });

    test('keeps the best `limit` of all of them, not one Drive’s first', () => {
        const hits = searchAcross(own(), [house()], 'lease', 1);
        expect(hits.map((hit) => hit.node.id)).toEqual(['lease']);
    });

    test('opens a family hit in its family folder, previewed there, and one’s own in My files', () => {
        const [family, mine] = searchAcross(own(), [house()], 'lease', 50);
        const here = (hit: typeof family) => ({
            rootId: 'own-root',
            family: hit!.groupId !== null,
        });
        expect(nodeTarget(family!.node, here(family))).toEqual({
            to: '/app/family/folders/$folderId',
            params: { folderId: 'papers' },
            search: { preview: 'lease' },
        });
        expect(nodeTarget(mine!.node, here(mine))).toEqual({
            to: '/app/drive/f/$folderId',
            params: { folderId: 'work' },
            search: { preview: 'draft' },
        });
    });
});

describe('Recent across family folders', () => {
    test('lists a family file changed after one’s own files first', () => {
        const rows = recentAcrossSpaces(own(), [house({ inPapers: false })], 50);
        // Work stands in for leasehold.txt, at its time; Papers holds nothing newer than itself.
        expect(rows.map((row) => row.id)).toEqual(['lease', 'notes', 'work', 'papers']);
    });

    test('a family file older than one’s own falls in behind them', () => {
        const rows = recentAcrossSpaces(
            own(),
            [house({ at: '2026-10-15T00:00:00.000Z', inPapers: false })],
            50,
        );
        expect(rows.map((row) => row.id)).toEqual(['notes', 'work', 'lease', 'papers']);
    });

    test('a family folder stands in for what it holds, as one’s own do', () => {
        const rows = recentAcrossSpaces(own(), [house()], 50);
        expect(rows.map((row) => [row.id, row.recentAt])).toEqual([
            ['papers', '2026-11-04T00:00:00.000Z'],
            ['notes', '2026-11-03T00:00:00.000Z'],
            ['work', '2026-11-02T00:00:00.000Z'],
        ]);
    });

    test('is one window: a family folder outside it never takes in a file shown inside it', () => {
        // Collapsing each Drive alone, Papers (Oct 1) would stand in for lease.pdf; across all
        // of them the window closes on lease.pdf and notes.md, before Papers is reached.
        const rows = recentAcrossSpaces(own(), [house()], 2);
        expect(rows.map((row) => row.id)).toEqual(['lease', 'notes']);
    });

    test('passes the family folder’s rows through `keep` too', () => {
        const rows = recentAcrossSpaces(own(), [house()], 50, (row) => row.kind === 'file');
        expect(rows.map((row) => row.id)).toEqual(['lease', 'notes', 'draft']);
    });
});

describe('whether search is still getting ready', () => {
    const built = () => house();
    test('not once one’s own and every family folder’s catalogue is built', () => {
        expect(buildingAcross(own(), [built()], false)).toBe(false);
    });

    test('while a family folder’s catalogue is still opening rows', () => {
        const opening = { ...built(), client: client(new Catalogue(), 'opening') };
        expect(buildingAcross(own(), [built(), opening], false)).toBe(true);
    });

    test('while one’s own catalogue is built but its rows aren’t settled yet', () => {
        // Ready, but no pull has settled what it holds: an empty answer is "not yet" (settling).
        const unsettled = { ...client(new Catalogue()), settling: () => true };
        expect(buildingAcross(unsettled, [built()], false)).toBe(true);
    });

    test('not for one that failed: it is named as failed, with what went wrong, for another try', () => {
        const offline = {
            ...client(new Catalogue(), 'failed'),
            catalogueState: { phase: 'failed' as const, pulled: 0, opened: 0, error: 'Offline.' },
        };
        const failed = { ...built(), client: offline };
        expect(buildingAcross(offline, [failed], false)).toBe(false);
        expect(failedAcross(offline, [built()])).toEqual([
            { workspaceId: null, error: 'Offline.' },
        ]);
        expect(failedAcross(own(), [built(), failed])).toEqual([
            { workspaceId: failed.workspaceId, error: 'Offline.' },
        ]);
        // One this person can't search is neither.
        expect(failedAcross(own(), [{ ...failed, searchable: false }])).toEqual([]);
    });

    test('while a family’s folders are yet to be opened at all', () => {
        expect(buildingAcross(own(), [], true)).toBe(true);
    });
});

describe('a family folder the latest sync did not accept, or whose key no longer opens', () => {
    test('shows nothing in search, Recent or the getting-ready line, cached catalogue or not', () => {
        const refused = { ...house(), searchable: false };
        expect(searchAcross(own(), [refused], 'lease', 50).map((hit) => hit.node.id)).toEqual([
            'draft',
        ]);
        expect(recentAcrossSpaces(own(), [refused], 50).map((row) => row.id)).toEqual([
            'notes',
            'work',
        ]);
        const opening = { ...refused, client: client(new Catalogue(), 'opening') };
        expect(buildingAcross(own(), [opening], false)).toBe(false);
    });
});

describe('after the people this person trusts changed', () => {
    test('a family hit is judged again by its own folder’s client, not only one’s own', async () => {
        const catalogue = new Catalogue();
        catalogue.upsert(node('house-root', null, 'ws-house', { kind: 'folder', name: 'House' }));
        catalogue.upsert({
            ...node('lease', 'house-root', 'ws-house', { name: 'lease.pdf' }),
            integrity: { kind: 'unchecked' },
        } as never);
        const space: FamilySpace = {
            ...house(),
            client: client(catalogue),
        };
        // What the family folder's client does on a recheck: its records judged again.
        const family = {
            recheckIntegrity: async () => {
                catalogue.upsert({ ...catalogue.get('lease')!, integrity: null });
            },
        };
        let ownRechecked = 0;
        const verdict = () => searchAcross(own(), [space], 'lease.pdf', 50)[0]!.node.integrity;
        expect(verdict()).toEqual({ kind: 'unchecked' });
        const mine = {
            recheckIntegrity: async () => {
                ownRechecked++;
            },
        };
        await recheckAcross(mine, [{ client: family }]);
        expect(ownRechecked).toBe(1);
        expect(verdict()).toBeNull();
    });
});

describe('what others added', () => {
    const DAY = '2026-11-04T10:00:00.000Z';
    const file = (id: string, over: object) =>
        ({
            ...node(id, 'house-root', 'ws-house'),
            createdAt: DAY,
            metadataVersion: 1,
            metadataSigner: { id: 'sam' },
            currentVersion: { createdAt: DAY, signer: { id: 'sam' } },
            ...over,
        }) as unknown as DriveNode;
    const added = (...files: DriveNode[]) => {
        const catalogue = new Catalogue();
        const top = node('house-root', null, 'ws-house', { kind: 'folder' });
        for (const each of [top, ...files]) catalogue.upsert(each);
        const space = { ...house(), client: client(catalogue) };
        const madeBy = (each: DriveNode) => each.metadataSigner?.id ?? null;
        return addedAcross([space], madeBy, 10).map((entry) => entry.node.id);
    };

    test('has a large file, whose name was sealed again as its upload ended', () => {
        expect(added(file('video', { metadataVersion: 2 }))).toEqual(['video']);
        // The keys changed since, by someone else, who signed both records again.
        const rekey = { origin: { signer: { id: 'sam' } } };
        const rekeyed = file('rekeyed', {
            metadataVersion: 2,
            metadataSigner: { id: 'kim' },
            metadataRekey: rekey,
            currentVersion: { createdAt: DAY, signer: { id: 'kim' }, rekey },
        });
        expect(added(rekeyed)).toEqual(['rekeyed']);
    });

    test('says of nobody that they added what they renamed or saved over', () => {
        const later = '2026-11-05T10:00:00.000Z';
        const kim = { metadataVersion: 2, metadataSigner: { id: 'kim' } };
        const saved = { createdAt: later, signer: { id: 'kim' } };
        expect(
            added(file('renamed', kim), file('saved', { ...kim, currentVersion: saved })),
        ).toEqual([]);
        // A server from before says no time: it can't be told, so nothing is claimed.
        const older = { signer: { id: 'sam' } };
        const untimed = { metadataVersion: 2, currentVersion: older };
        expect(added(file('untimed', untimed))).toEqual([]);
    });
});
