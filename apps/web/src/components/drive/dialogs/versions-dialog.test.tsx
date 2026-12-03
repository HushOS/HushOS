import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';

/* A file with an earlier version, and a sign-out that starts in another tab while its dialog is open. */
const world = vi.hoisted(() => ({
    signedIn: true,
    sent: [] as string[],
    listed: 0,
    said: [] as string[],
    answer: () => {},
}));
vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => world.signedIn }));
vi.mock('@/components/ui/toast', () => ({
    toast: { add: ({ title }: { title: string }) => world.said.push(title) },
}));
vi.mock('@/components/drive/viewers/preview', () => ({ Preview: () => null }));
vi.mock('@/components/drive/file-mark', () => ({ FileMark: () => null }));
vi.mock('@/lib/drive/transfers/downloads', () => ({ downloadNodes: () => {} }));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@/lib/drive/drive', () => {
    const send = (what: string) => async (_node: unknown, id: string) => {
        world.sent.push(`${what} ${id}`);
        await new Promise<void>((resolve) => (world.answer = resolve));
    };
    const day = '2026-12-01T10:00:00.000Z';
    const version = (id: string, current: boolean) => ({
        id,
        current,
        createdAt: day,
        readyAt: day,
        objectStatus: 'ready',
        content: null,
        integrity: null,
    });
    const client = {
        versions: async () => {
            world.listed++;
            return [version('v2', true), version('v1', false)];
        },
        discardVersion: send('delete'),
        restoreVersion: send('restore'),
    };
    return {
        clientFor: () => client,
        writableClientFor: () => client,
        driveError: String,
        driveKeys: { versions: (id: string) => ['versions', id] },
        formatBytes: String,
        formatDay: String,
        formatTime: String,
        formatWhen: String,
        invalidateFolders: async () => {},
    };
});
const { VersionsDialog } = await import('./versions-dialog');

beforeEach(() => Object.assign(world, { signedIn: true, sent: [], listed: 0, said: [] }));

async function deleting() {
    const user = userEvent.setup();
    render(
        <QueryClientProvider client={new QueryClient()}>
            <VersionsDialog
                node={
                    { id: 'f', name: 'Payroll.xlsx', parentId: 'p', workspaceId: 'w' } as DriveNode
                }
                open
                onOpenChange={() => {}}
            />
        </QueryClientProvider>,
    );
    await user.click(await screen.findByRole('button', { name: 'Delete earlier version' }));
    return () => user.click(screen.getByRole('button', { name: 'Delete version' }));
}

test('confirmed once a sign-out has started: nothing is deleted', async () => {
    const confirm = await deleting();
    world.signedIn = false;
    await confirm();
    expect(world.sent).toEqual([]);
});

test('an answer that comes after a sign-out starts names no file and asks for nothing more', async () => {
    const confirm = await deleting();
    await confirm();
    expect(world.sent).toEqual(['delete v1']);
    world.signedIn = false;
    world.answer();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(world.said).toEqual([]);
    expect(world.listed).toBe(1);
});
