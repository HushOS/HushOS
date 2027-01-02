import 'fake-indexeddb/auto';
import type { Draft } from '@hushos/crypto/drafts';
import { createIndexedDbMirror, type DriveNode } from '@hushos/drive/client';
import { createIndexedDbJournal, type QueuedEntry } from '@hushos/drive/journal';
import { QueryClient } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import type { EndsRead } from '@/lib/editor/draft-ends';
import type * as DriveApiModule from '@/lib/drive/drive-api';
import type { GroupContext, RotationSource } from '@/lib/groups/context';
import { AREA, GROUP, USER, harness, pinAt, refusal } from '@/lib/groups/test-harness';

/*
 * Someone removed from a family whose server only stops listing it: the app-wide pass takes every
 * trace of it off this device, through the real folder clients, registry and mirrors. What stays
 * would go on showing the family's files, by name, to someone no longer in it.
 */
const world = vi.hoisted(() => ({
    ctx: null as unknown as GroupContext,
    rotations: null as RotationSource | null,
}));
vi.mock('@/lib/groups/client', () => ({
    groupContext: () => world.ctx,
    provideRotations: (source: RotationSource) => void (world.rotations = source),
}));
vi.mock('@/lib/drive/drive-api', async (original) => {
    const real = await original<typeof DriveApiModule>();
    return {
        ...real,
        driveApi: {
            ...real.driveApi,
            thumbnailUrls: async (_at: string, ids: string[]) => ({
                urls: ids.map((versionId) => ({ versionId, url: 'https://store.test/x' })),
            }),
        },
    };
});
const { authClient } = await import('@/lib/auth/auth-client');
const { clientFor, driveKeys, onSpaceForgotten, spaceEntries } = await import('@/lib/drive/drive');
const { FOLDER_GONE } = await import('@/lib/drive/space-registry');
const { forgetSpaceReads } = await import('@/lib/drive/forget-space');
const { tagKeys } = await import('@/lib/drive/tags');
const { AREA_MIRROR_PREFIX } = await import('@/lib/groups/store');
const { forgetFolders } = await import('@/lib/groups/forget-folders');
const { drafts } = await import('@/lib/editor/drafts');
const { draftEnds } = await import('@/lib/editor/draft-ends');
const { readPending } = await import('./family-sharing');
const { useThumbnail } = await import('@/lib/viewers/thumbnails');
const { areaClient } = await import('./spaces');
const { syncFamilies } = await import('./families');
const { familyClosed, familySynced, forgetWords } = await import('./families-keys');
const { driveApi } = await import('@/lib/drive/drive-api');
const { deleteDatabase } = await import('@/lib/account/device-data');

const photo = (workspaceId: string, id: string) =>
    ({
        id,
        workspaceId,
        kind: 'file',
        content: { thumbnailBytes: 10 },
        currentVersion: { id: `${id}-v1`, contentNonce: 'n' },
    }) as unknown as DriveNode;

const PENDING = JSON.stringify([{ nodeId: 'their-file', grantee: 'someone' }]);

test('its clients, mirrors, listings, tags, thumbnails, uploads and drafts go, and one’s own stay', async () => {
    const h = harness();
    world.ctx = Object.assign(h.ctx, {
        rotations: world.rotations,
        forgetFolders: (ids: readonly string[]) => forgetFolders(USER, ids),
        drafts: {
            read: () => draftEnds().read(USER),
            hold: (groupId: string, ids: readonly string[], read: EndsRead) =>
                draftEnds().hold(USER, groupId, ids, read),
            holds: () => draftEnds().holds(USER),
            letGo: (groupId: string) => draftEnds().letGo(USER, groupId),
            end: (ids: readonly string[], stay: string) => draftEnds().end(USER, ids, stay),
        },
    });
    h.settings.doc = { version: 2, contacts: {}, groups: { [GROUP]: pinAt(5) } };
    await h.store.putChain({
        userId: USER,
        groupId: GROUP,
        envelope: 'record-5',
        rosterVersion: 5,
        areas: [AREA],
    });
    // The folder opened here, as an accepted check notes it.
    await h.store.putState(USER, GROUP, async () => ({ folders: [AREA], envelope: null }));
    const client = areaClient(USER, GROUP, {
        workspaceId: AREA,
        name: 'Photos',
        view: { root: null, rotation: null, changeSeq: 1, workspaceKeyVersion: 1 },
    } as never);
    // What the folder's client has listed: the folder, and a file in it.
    client.knows = (id) => ['theirs', 'their-file'].includes(id);
    const mirrors = async () => (await indexedDB.databases()).map(({ name }) => name);
    await createIndexedDbMirror(AREA_MIRROR_PREFIX + AREA).apply(AREA, 0, [], 4);
    expect(await mirrors()).toContain(AREA_MIRROR_PREFIX + AREA);
    // Another tab, with a page of the folder's changes on its way.
    const elsewhere = createIndexedDbMirror(AREA_MIRROR_PREFIX + AREA);
    const asked = await elsewhere.database();
    expect(await elsewhere.cursor(AREA)).toBe(4);

    const queries = new QueryClient();
    const listing = (workspaceId: string) => ({ folder: { workspaceId }, children: [] });
    queries.setQueryData(driveKeys.folder('theirs'), listing(AREA));
    queries.setQueryData(driveKeys.folder('mine'), listing('own'));
    queries.setQueryData(driveKeys.versions('their-file'), []);
    queries.setQueryData([...driveKeys.all, 'extract-name', 'theirs', 'their-file'], 'Taxes');
    queries.setQueryData(driveKeys.versions('my-file'), []);
    queries.setQueryData(tagKeys.registry(AREA), []);
    queries.setQueryData(tagKeys.registry(null), []);
    onSpaceForgotten((workspaceId, knows) => forgetSpaceReads(queries, workspaceId, knows));

    vi.spyOn(authClient, 'rpc').mockImplementation(async (operation, input) => {
        const at = input as { workspaceId: string; nodeId: string };
        const record = { slot: at.nodeId, record: 'sealed', workspace: at.workspaceId };
        return {
            driveThumbnailFetch: { plaintext: new Uint8Array([1]) },
            driveDraftSeal: record,
            driveDraftSlot: record,
            driveDraftWorkspaceTag: { tag: at.workspaceId },
            driveDraftOpen: { draft: { frame: { savedAt: Date.now() } } },
        }[operation as string] as never;
    });
    let made = 0;
    URL.createObjectURL = () => `blob:${++made}`;
    const revoked: string[] = [];
    URL.revokeObjectURL = (url) => void revoked.push(url);
    const theirs = renderHook(() => useThumbnail(photo(AREA, 'a')));
    const mine = renderHook(() => useThumbnail(photo('own', 'b')));
    await waitFor(() => expect([theirs, mine].every((at) => at.result.current)).toBe(true));
    const shown = { theirs: theirs.result.current, mine: mine.result.current };
    theirs.unmount();

    // An upload waiting for its file, from before this page; text typed and not saved; a share
    // ended here that the folder's list still holds; and the mark of that list.
    const journal = createIndexedDbJournal();
    const queued = (id: string, workspaceId: string) =>
        ({ id, workspaceId, parentName: 'Photos', name: `${id}.jpg`, stash: null }) as QueuedEntry;
    await journal.putQueued(queued('waiting', AREA));
    await journal.putQueued(queued('own', 'own'));
    const draftAt = (workspaceId: string) => ({ userId: USER, workspaceId, nodeId: workspaceId });
    const typed = { frame: { savedAt: Date.now() } } as Draft;
    for (const at of [AREA, 'own'])
        await drafts().write(draftAt(at), typed, { session: 's', revision: 1 });
    localStorage.setItem(`hushos.family-shares-pending:${USER}:${AREA}`, PENDING);
    localStorage.setItem(`hushos.family-shares-mark:${USER}:${AREA}`, '{"seen":[]}');
    expect(readPending(USER, AREA)).toHaveLength(1);
    expect(await drafts().read(draftAt(AREA))).not.toBeNull();

    Object.assign(h.ctx.api, {
        rosters: async () => {
            throw refusal(404, 'not-member');
        },
    });
    const onGone = vi.fn();
    await syncFamilies(USER, { onGone });
    expect(familyClosed(GROUP)).toBe(true);
    expect(spaceEntries()).toEqual([]);
    // Never the personal client, which would judge the family's files by personal rules.
    expect(() => clientFor(AREA)).toThrow(FOLDER_GONE);
    expect(await mirrors()).not.toContain(AREA_MIRROR_PREFIX + AREA);
    // That page comes in: refused, and no mirror is made again for it, whose name is the folder's id.
    await expect(elsewhere.apply(AREA, 0, [], 9, asked)).rejects.toThrow('deleted');
    expect(await mirrors()).not.toContain(AREA_MIRROR_PREFIX + AREA);
    expect(
        queries
            .getQueryCache()
            .getAll()
            .map(({ queryKey }) => queryKey),
    ).toEqual([driveKeys.folder('mine'), driveKeys.versions('my-file'), tagKeys.registry(null)]);
    expect((await journal.listQueued()).map(({ id }) => id)).toEqual(['own']);
    expect(await drafts().read(draftAt(AREA))).toBeNull();
    expect(await drafts().read(draftAt('own'))).not.toBeNull();
    expect(readPending(USER, AREA)).toEqual([]);
    // What refuses an older list of shares, should the family come back, is never the server's to clear.
    expect(localStorage.getItem(`hushos.family-shares-mark:${USER}:${AREA}`)).not.toBeNull();
    expect(revoked).toEqual([shown.theirs]);
    expect(mine.result.current).toBe(shown.mine);
    expect(onGone).toHaveBeenCalledTimes(1);
    // Nothing is left to find but the pin: no pass from now on reads the list again for it.
    await syncFamilies(USER, { onGone });
    expect(onGone).toHaveBeenCalledTimes(1);
}, 20_000);

test('an End answered after the family went from this browser owes its folder nothing, and one in a family found here again does', async () => {
    const state = {
        workspaceId: AREA,
        name: 'Photos',
        write: 'writable',
        opened: true,
        view: { root: null, rotation: null, changeSeq: 1, workspaceKeyVersion: 1 },
    } as never;
    const grant = {
        kind: 'share',
        id: 's1',
        nodeId: 'their-file',
        granteeUserId: 'someone',
        record: null,
    } as const;
    // The server's answer to the next End, held until it is given.
    const held = () => {
        let answer!: () => void;
        const sent = new Promise<void>((went) => {
            vi.spyOn(driveApi, 'revokeShare').mockImplementationOnce(
                () =>
                    (went(),
                    new Promise((resolve) => (answer = () => resolve({ revoked: true })))) as never,
            );
        });
        return { sent, answer: () => answer() };
    };
    const first = held();
    const ending = areaClient(USER, GROUP, state)
        .endFamilyGrant(AREA, grant)
        .catch(() => {});
    await first.sent;
    world.rotations!.wiped!(GROUP);
    await forgetFolders(USER, [AREA]);
    first.answer();
    await ending;
    expect(readPending(USER, AREA)).toEqual([]);

    const again = held();
    const next = areaClient(USER, GROUP, state)
        .endFamilyGrant(AREA, grant)
        .catch(() => {});
    await again.sent;
    again.answer();
    await next;
    expect(readPending(USER, AREA)).toContainEqual(
        expect.objectContaining({ nodeId: 'their-file', grantee: 'someone', look: undefined }),
    );
}, 20_000);

test('a folder’s mirror another tab deleted is not made again by this tab’s next pull, until the family is found here again', async () => {
    const workspaceId = 'c4c4c4c4-0000-4000-8000-000000000004';
    const state = {
        workspaceId,
        name: 'Photos',
        view: { root: null, rotation: null, changeSeq: 1, workspaceKeyVersion: 1 },
    } as never;
    const page = { changes: [], nextCursor: 1, hasMore: false, resync: false, head: 1 };
    vi.spyOn(driveApi, 'changes').mockResolvedValue(page as never);
    const name = AREA_MIRROR_PREFIX + workspaceId;
    const there = async () => (await indexedDB.databases()).some((db) => db.name === name);
    const client = areaClient(USER, GROUP, state);
    await client.buildCatalogue(workspaceId);
    expect(await there()).toBe(true);
    await deleteDatabase(name);
    await client.catchUp().catch(() => {});
    expect(await there()).toBe(false);
    familySynced(GROUP, { status: 'accepted', areas: [state] } as never);
    await client.catchUp();
    expect(await there()).toBe(true);
});

test('a folder’s client names a file again with its new version only while the latest sync says this person manages the family', async () => {
    const workspaceId = 'c5c5c5c5-0000-4000-8000-000000000005';
    const state = (manager: boolean) =>
        ({
            workspaceId,
            name: 'Photos',
            manager,
            view: { root: null, rotation: null, changeSeq: 1, workspaceKeyVersion: 1 },
        }) as never;
    const file = { ...photo(workspaceId, 'p'), metadata: { name: 'a.heic' } } as DriveNode;
    const client = areaClient(USER, GROUP, state(false));
    // A manager's gets as far as sealing, which this worker doesn't do.
    const names = () =>
        client.sealPhotoRecord(file, 'x', { size: 1, modified: null }).then(
            (record) => record !== undefined,
            () => true,
        );
    expect(await names()).toBe(false);
    familySynced(GROUP, { status: 'accepted', areas: [state(true)] } as never);
    expect(await names()).toBe(true);
    familySynced(GROUP, { status: 'accepted', areas: [state(false)] } as never);
    expect(await names()).toBe(false);
});

test('a family the list still names is no reason to read the list again, which would start the pass over', async () => {
    forgetWords();
    const h = harness();
    world.ctx = h.ctx;
    h.settings.doc = { version: 2, contacts: {}, groups: { [GROUP]: pinAt(5) } };
    Object.assign(h.ctx.api, {
        listGroups: async () => ({ groups: [{ id: GROUP, state: 'active', roles: [] }] }),
        rosters: async () => {
            throw refusal(404, 'not-member');
        },
    });
    const onGone = vi.fn();
    // Another account's context: one is kept per account.
    await syncFamilies('another-account', { onGone });
    expect(familyClosed(GROUP)).toBe(true);
    expect(onGone).not.toHaveBeenCalled();
});
