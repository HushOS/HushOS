import type { NodeView } from '@hushos/drive/api';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type * as Session from '@/lib/account/device-session';
import type * as Store from '@/lib/groups/store';
import type { SyncResult } from '@/lib/groups/sync';

/*
 * The family drawn from the device before the server is asked: nothing may be drawn once the
 * family's own check has spoken, and what that check doesn't accept goes at once, with its keys.
 */
const GROUP = 'g1';
const at = vi.hoisted(() => ({
    rows: {} as Record<string, unknown[]>,
    session: true,
    calls: [] as string[],
    /* Holds the worker's answer back until the test lets it go. */
    opening: Promise.resolve() as Promise<unknown>,
}));
vi.mock('@/lib/groups/client', () => ({
    groupContext: (userId: string) => ({
        userId,
        guard: { read: async () => ({ groupId: GROUP }) },
        store: {
            kept: async () => [
                {
                    state: {
                        userId,
                        groupId: GROUP,
                        folders: ['photos', 'papers'],
                        envelope: 'sealed',
                        keys: ['photos', 'papers'].map((workspaceId) => ({
                            workspaceId,
                            keyVersion: 1,
                            envelope: 'key',
                        })),
                    },
                    record: 'record',
                },
            ],
        },
        rpc: async (operation: string, input: { workspaceId?: string; nodes?: NodeView[] }) => {
            at.calls.push([operation, input.workspaceId].filter(Boolean).join(' '));
            if (operation === 'groupStoreOpen')
                return {
                    value: {
                        membership: 'member',
                        trust: 'ok',
                        leaving: false,
                        folders: { photos: 'open', papers: 'open' },
                    },
                };
            if (operation === 'groupOpenDevice') {
                await at.opening;
                return {
                    areas: ['photos', 'papers'].map((workspaceId) => ({
                        workspaceId,
                        family: 'Lindqvist',
                    })),
                };
            }
            if (operation === 'groupReadDevice')
                return {
                    nodes: input.nodes!.map(({ id }) => ({
                        id,
                        metadata: { name: `name of ${id}` },
                        content: null,
                    })),
                };
            return { closed: true };
        },
    }),
}));
vi.mock('@/lib/groups/store', async (actual) => ({
    ...(await actual<typeof Store>()),
    confirmedRows: async (id: string) => at.rows[id] ?? null,
}));
vi.mock('@/lib/trust/rollback-marks', () => ({ settingsSeen: async () => 1 }));
vi.mock('@/lib/account/device-session', async (actual) => ({
    ...(await actual<typeof Session>()),
    holdSession: () => () => at.session,
}));

const { drawFromDevice } = await import('./device-family');
const { deviceFamily, showDeviceFamily } = await import('./device-family-state');
const { familySynced, forgetJudged } = await import('./families-keys');
const { clientFor, closeSpaces } = await import('@/lib/drive/drive');

const top = (workspaceId: string) =>
    ({ id: `${workspaceId}-top`, workspaceId, parentId: null, kind: 'folder' }) as NodeView;
const drawn = () => deviceFamily()?.folders.map(({ workspaceId }) => workspaceId) ?? [];
const accepted = (areas: { workspaceId: string; opened: object | null }[]) =>
    ({ status: 'accepted', areas, notices: [] }) as unknown as SyncResult;

beforeEach(() => {
    closeSpaces();
    forgetJudged();
    showDeviceFamily(null);
    at.rows = { photos: [top('photos')], papers: [top('papers')] };
    at.session = true;
    at.calls = [];
    at.opening = Promise.resolve();
});

describe('a family drawn from the device', () => {
    test('is its folders with a confirmed copy here, by name; the key of another is let go of', async () => {
        delete at.rows.papers;
        await drawFromDevice('u1');
        expect(deviceFamily()).toMatchObject({
            userId: 'u1',
            groupId: GROUP,
            family: 'Lindqvist',
            folders: [{ workspaceId: 'photos', rootId: 'photos-top', name: 'name of photos-top' }],
        });
        expect(deviceFamily()!.folders[0]!.holds('photos-top')).toBe(true);
        expect(at.calls).toContain('groupCloseDevice papers');
        expect(at.calls).not.toContain('groupCloseDevice photos');
    });

    test.each([
        ['its check answered first', () => familySynced(GROUP, accepted([]))],
        ['the account locked', () => void (at.session = false)],
    ])('is not drawn when, as it opened, %s', async (_, happens) => {
        let open = () => {};
        at.opening = new Promise<void>((resolve) => (open = resolve));
        const drawing = drawFromDevice('u1');
        await vi.waitFor(() => expect(at.calls).toContain('groupOpenDevice'));
        happens();
        open();
        await drawing;
        expect(deviceFamily()).toBeNull();
        expect(at.calls.at(-1)).toBe('groupCloseDevice');
    });

    /*
     * Its check answered before the draw began: nothing would end the draw, and what the check
     * closes on the device may not be written yet. A lock starts over.
     */
    test.each([
        ['refused it', { status: 'failed', error: 'not signed', refused: true, notices: [] }],
        ['accepted it', accepted([])],
    ])(
        'is not drawn once its check has %s, until the account is unlocked anew',
        async (_, result) => {
            familySynced(GROUP, result as never);
            await drawFromDevice('u1');
            expect(deviceFamily()).toBeNull();
            expect(at.calls).not.toContain('groupOpenDevice');
            closeSpaces();
            await drawFromDevice('u1');
            expect(drawn()).toEqual(['photos', 'papers']);
        },
    );

    test('is drawn after a check that got no answer', async () => {
        familySynced(GROUP, { status: 'failed', error: 'offline', notices: [] } as never);
        await drawFromDevice('u1');
        expect(drawn()).toEqual(['photos', 'papers']);
    });

    test('stays under a check that got no answer, and goes with one that is refused', async () => {
        await drawFromDevice('u1');
        familySynced(GROUP, { status: 'failed', error: 'offline', notices: [] } as never);
        familySynced(null, { status: 'failed', error: 'offline', notices: [] } as never);
        expect(drawn()).toEqual(['photos', 'papers']);
        familySynced(GROUP, {
            status: 'failed',
            error: 'not signed',
            refused: true,
            notices: [],
        } as never);
        expect(deviceFamily()).toBeNull();
        await vi.waitFor(() =>
            expect(at.calls).toEqual(
                expect.arrayContaining(['groupCloseDevice photos', 'groupCloseDevice papers']),
            ),
        );
    });

    test.each(['fork', 'wiped', 'unchecked'])('goes when its check comes to %s', async (status) => {
        await drawFromDevice('u1');
        familySynced(GROUP, { status, notices: [] } as never);
        expect(deviceFamily()).toBeNull();
        expect(clientFor('photos')).toBe(clientFor(null));
    });

    test('keeps, of an accepted family, only the folders that opened', async () => {
        await drawFromDevice('u1');
        familySynced(
            GROUP,
            accepted([
                { workspaceId: 'photos', opened: {} },
                { workspaceId: 'papers', opened: null },
            ]),
        );
        expect(drawn()).toEqual(['photos']);
    });

    test('goes at a lock', async () => {
        await drawFromDevice('u1');
        closeSpaces();
        expect(deviceFamily()).toBeNull();
    });
});
