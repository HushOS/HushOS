import 'fake-indexeddb/auto';
import { createIndexedDbMirror, type DriveNode } from '@hushos/drive/client';
import { QueryClient } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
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
const { AREA_MIRROR_PREFIX, deleteAreaMirrors } = await import('@/lib/groups/store');
const { useThumbnail } = await import('@/lib/viewers/thumbnails');
const { areaClient } = await import('./spaces');
const { syncFamilies } = await import('./families');

const photo = (workspaceId: string, id: string) =>
    ({
        id,
        workspaceId,
        kind: 'file',
        content: { thumbnailBytes: 10 },
        currentVersion: { id: `${id}-v1`, contentNonce: 'n' },
    }) as unknown as DriveNode;

test('its clients, mirrors, listings, tags and thumbnails go, and one’s own stay', async () => {
    const h = harness();
    world.ctx = Object.assign(h.ctx, {
        rotations: world.rotations,
        deleteMirrors: deleteAreaMirrors,
    });
    h.settings.doc = { version: 2, contacts: {}, groups: { [GROUP]: pinAt(5) } };
    await h.store.putChain({
        userId: USER,
        groupId: GROUP,
        envelope: 'record-5',
        rosterVersion: 5,
        areas: [AREA],
    });
    areaClient(USER, GROUP, {
        workspaceId: AREA,
        name: 'Photos',
        view: { root: null, rotation: null, changeSeq: 1, workspaceKeyVersion: 1 },
    } as never);
    const mirrors = async () => (await indexedDB.databases()).map(({ name }) => name);
    await createIndexedDbMirror(AREA_MIRROR_PREFIX + AREA).apply(AREA, 0, [], 4);
    expect(await mirrors()).toContain(AREA_MIRROR_PREFIX + AREA);

    const queries = new QueryClient();
    const listing = (workspaceId: string) => ({ folder: { workspaceId }, children: [] });
    queries.setQueryData(driveKeys.folder('theirs'), listing(AREA));
    queries.setQueryData(driveKeys.folder('mine'), listing('own'));
    queries.setQueryData(tagKeys.registry(AREA), []);
    queries.setQueryData(tagKeys.registry(null), []);
    onSpaceForgotten((workspaceId) => forgetSpaceReads(queries, workspaceId));

    vi.spyOn(authClient, 'rpc').mockResolvedValue({ plaintext: new Uint8Array([1]) } as never);
    let made = 0;
    URL.createObjectURL = () => `blob:${++made}`;
    const revoked: string[] = [];
    URL.revokeObjectURL = (url) => void revoked.push(url);
    const theirs = renderHook(() => useThumbnail(photo(AREA, 'a')));
    const mine = renderHook(() => useThumbnail(photo('own', 'b')));
    await waitFor(() => expect([theirs, mine].every((at) => at.result.current)).toBe(true));
    const shown = { theirs: theirs.result.current, mine: mine.result.current };
    theirs.unmount();

    Object.assign(h.ctx.api, {
        rosters: async () => {
            throw refusal(404, 'not-member');
        },
    });
    const onGone = vi.fn();
    const { results } = await syncFamilies(USER, { onGone });
    expect(results.get(GROUP)).toEqual({ status: 'wiped' });
    expect(spaceEntries()).toEqual([]);
    // Never the personal client, which would judge the family's files by personal rules.
    expect(() => clientFor(AREA)).toThrow(FOLDER_GONE);
    expect(await mirrors()).not.toContain(AREA_MIRROR_PREFIX + AREA);
    expect(
        queries
            .getQueryCache()
            .getAll()
            .map(({ queryKey }) => queryKey),
    ).toEqual([driveKeys.folder('mine'), tagKeys.registry(null)]);
    expect(revoked).toEqual([shown.theirs]);
    expect(mine.result.current).toBe(shown.mine);
    expect(onGone).toHaveBeenCalledTimes(1);
    // Nothing is left to find: the list isn't read again at every pass from now on.
    await syncFamilies(USER, { onGone });
    expect(onGone).toHaveBeenCalledTimes(1);
}, 20_000);

test('a family the list still names is no reason to read the list again, which would start the pass over', async () => {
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
    const { results } = await syncFamilies('another-account', { onGone });
    expect(results.get(GROUP)).toEqual({ status: 'wiped' });
    expect(onGone).not.toHaveBeenCalled();
});
