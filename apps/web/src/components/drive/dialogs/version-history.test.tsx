import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { Dialog, DialogContent } from '@/components/ui/dialog';

/*
 * Who a row says wrote a version. The server may word a record differently at the next read, under the same version
 * and signature: the name it had was for the old words.
 */
const world = vi.hoisted(() => ({
    checkedOf: 'as it was',
    answer: true,
    /* With an earlier version in the list, and the rows' menus. */
    earlier: false,
    restoreVersion: vi.fn(),
    undo: null as (() => void) | null,
}));
vi.mock('@/components/ui/toast', () => ({
    toast: {
        add: ({ actionProps }: { actionProps?: { onClick: () => void } }) => {
            if (actionProps) world.undo = actionProps.onClick;
        },
        close: () => {},
    },
}));
vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => true }));
vi.mock('@/lib/auth/auth-view', () => ({ useAuthView: () => 'me' }));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@/lib/drive/transfers/downloads', () => ({ downloadAsShown: () => {} }));
vi.mock('@/lib/drive/sent-by', () => ({ sentOf: () => null, sentWords: () => '' }));
/* Says whose record it holds, and the key it opens its bytes with. */
vi.mock('@/components/drive/viewers/preview', () => ({
    Preview: ({
        current,
    }: {
        current: { keyEpoch: number; currentVersion: { checkedOf: string } } | null;
    }) =>
        current && (
            <output>
                open: {current.currentVersion.checkedOf}, key {current.keyEpoch}
            </output>
        ),
}));
vi.mock('@/components/drive/node-actions', () => ({
    NodeMoreMenu: ({ entries }: { entries: { label: string; onSelect: () => void }[][] }) =>
        world.earlier &&
        entries.flat().map(({ label, onSelect }) => (
            <button key={label} type="button" onClick={onSelect}>
                {label}
            </button>
        )),
}));
vi.mock('@/components/drive/sharing/add-someone', () => ({ firstName: (name: string) => name }));
vi.mock('@/components/drive/sharing/unverified-mark', () => ({
    UnverifiedMark: () => null,
    useSignerNames: () => ({}),
}));
vi.mock('@/lib/trust/integrity-lines', () => ({
    changedByLabel: String,
    changedByWords: String,
    versionWriter: (_: unknown, check?: { integrity: string }) =>
        check?.integrity === 'verified' ? { name: 'Tomas', checked: true } : null,
}));
vi.mock('@/lib/drive/drive', async () => {
    const { createLookedAt } = await import('@/lib/trust/looked-at');
    const day = '2026-12-01T10:00:00.000Z';
    const version = () => ({
        id: 'v1',
        signature: 'same',
        checkedOf: world.checkedOf,
        current: true,
        createdAt: day,
        readyAt: day,
        supersededAt: null,
        objectStatus: 'ready',
        content: null,
        mayDelete: true,
        // The file got new keys since the row it is opened from was listed.
        keyEpoch: 2,
    });
    const client = {
        versionsPage: async () => ({
            versions: [
                version(),
                ...(world.earlier
                    ? [{ ...version(), id: 'v0', checkedOf: 'v0', current: false }]
                    : []),
            ],
            earlier: { versions: world.earlier ? 1 : 0, mayDelete: false, currentVersionId: 'v1' },
            nextCursor: null,
            whole: true,
        }),
        checkVersions: async () => {
            if (!world.answer) await new Promise(() => {});
            return new Map([['v1', { integrity: 'verified', rekeyed: null }]]);
        },
    };
    return {
        clientFor: () => client,
        writableClientFor: () => ({ restoreVersion: world.restoreVersion }),
        stillWanted: () => undefined,
        settleAfterWrite: () => {},
        invalidateFolders: async () => {},
        folderQueryOptions: () => ({ queryKey: ['folder'] }),
        lookedAt: createLookedAt(() => {
            throw new Error('No version here is looked at.');
        }),
        driveKeys: { versions: (id: string) => ['versions', id] },
        versionTimeQueryOptions: () => ({ queryKey: ['time'], queryFn: async () => null }),
        driveError: String,
        formatBytes: String,
        formatDay: String,
        formatTime: String,
        formatWhen: String,
    };
});
const { VersionHistory } = await import('./version-history');

afterEach(cleanup);

function show() {
    const queryClient = new QueryClient();
    render(
        <QueryClientProvider client={queryClient}>
            <Dialog open>
                <DialogContent>
                    <VersionHistory
                        node={
                            {
                                id: 'f',
                                name: 'Payroll.xlsx',
                                workspaceId: 'w',
                                keyEpoch: 1,
                            } as DriveNode
                        }
                        onOpenChange={() => {}}
                        writable
                    />
                </DialogContent>
            </Dialog>
        </QueryClientProvider>,
    );
    return queryClient;
}

test('a name stands for the record that was checked, not for another under the same signature', async () => {
    const queryClient = show();
    await screen.findByText(/Tomas/);
    // Read again word for word, its check still out: what was said of it stands.
    world.answer = false;
    void queryClient.invalidateQueries({ queryKey: ['versions', 'f'] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByText(/Tomas/)).toBeDefined();
    world.checkedOf = 'in other words';
    void queryClient.invalidateQueries({ queryKey: ['versions', 'f'] });
    await waitFor(() => expect(screen.queryByText(/Tomas/)).toBeNull());
});

test('the viewer closes, and says why, once its version has another record: nothing new is said of the bytes on screen', async () => {
    Object.assign(world, { checkedOf: 'as it was', answer: true });
    const queryClient = show();
    fireEvent.click(await screen.findByRole('button', { name: /^Open/ }));
    await screen.findByText('open: as it was, key 2');
    // Read again word for word: it stays.
    await queryClient.invalidateQueries({ queryKey: ['versions', 'f'] });
    expect(screen.getByText('open: as it was, key 2')).toBeDefined();
    world.checkedOf = 'in other words';
    await queryClient.invalidateQueries({ queryKey: ['versions', 'f'] });
    await screen.findByText('This version changed. Open it again.');
    expect(screen.queryByText(/^open:/)).toBeNull();
});

test('Undo takes back the version the restore made, never one saved by somebody before its answer came', async () => {
    Object.assign(world, { checkedOf: 'as it was', answer: true, earlier: true });
    const file = { id: 'f', parentId: 'p', workspaceId: 'w', currentVersion: { id: 'theirs' } };
    world.restoreVersion.mockResolvedValue({ node: file, versionId: 'made' });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(world.undo).not.toBeNull());
    expect(world.restoreVersion.mock.lastCall!.slice(1, 3)).toEqual(['v0', 'v1']);
    world.undo!();
    await waitFor(() => expect(world.restoreVersion).toHaveBeenCalledTimes(2));
    expect(world.restoreVersion.mock.lastCall!.slice(0, 3)).toEqual([file, 'v1', 'made']);
});
