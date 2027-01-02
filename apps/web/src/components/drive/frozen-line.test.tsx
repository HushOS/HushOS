import { DriveApiError, type WaitingTold } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';
import { FamilyAreaProvider, type FamilyArea } from '@/components/drive/family-area';
import { FrozenNote } from '@/components/drive/frozen-line';

/*
 * The line on an item a key change set aside: said to the owner, or a family's manager, where it
 * doesn't open here; and Delete forever only where this device's own look found that nothing opens it.
 * The drive client is a stand-in that records what it was asked.
 */
const asked = vi.hoisted(() => [] as string[]);
const look = vi.hoisted(() => ({
    nowhere: false,
    outcome: 'shut' as string,
    deleted: 'deleted',
    /* What waits by the time it is deleted. */
    more: null as WaitingTold[] | null,
    held: null as Promise<void> | null,
}));
/* What each delete that went through was about: the item's change, and what was told. */
const about = vi.hoisted(() => [] as unknown[]);
const toasts = vi.hoisted(() => [] as string[]);
vi.mock('@/components/ui/toast', () => ({
    toast: { add: (said: { title: string }) => toasts.push(said.title) },
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
/* What waits for this person's links, by the folders above each, and whether the server says. */
const waits = vi.hoisted(() => ({
    links: [] as { path: string[]; files: number }[],
    down: false,
}));
vi.mock('@/lib/auth/auth-client', () => ({ authClient: {} }));
vi.mock('@/lib/groups/api', () => ({ groupsApi: {} }));
vi.mock('@/lib/families/families-shell', () => ({
    capabilitiesQueryOptions: {
        queryKey: ['capabilities'],
        queryFn: async () => ({ addLinks: true }),
    },
}));
vi.mock('@/lib/drive/drive', () => ({
    driveClient: {
        waitingCounts: async () => {
            if (waits.down) throw new Error('No connection.');
            return waits.links;
        },
    },
    driveKeys: { all: ['drive'], trash: ['drive', 'trash'] },
    driveError: (error: Error) => error.message,
    clientHere: () => ({ opensNowhere: () => look.nowhere }),
    clientFor: () => ({
        deleteShut: async (
            item: DriveNode,
            waiting: WaitingTold[],
            back: (item: DriveNode) => void,
        ) => {
            asked.push('delete');
            await look.held;
            const more = look.more;
            if (more && waiting.length < more.length) {
                // Out of the Trash again, at a later change.
                back({ ...item, changeSeq: item.changeSeq! + 2 });
                throw new DriveApiError('More files came in.', 'files-waiting', 409, {
                    waiting: more,
                });
            }
            about.push([item.changeSeq, waiting]);
            return look.deleted;
        },
    }),
}));
vi.mock('@/lib/drive/kept-items', () => ({
    tryAgain: async () => {
        asked.push('try');
        return look.outcome;
    },
}));
window.matchMedia ??= () =>
    ({ matches: false, addEventListener() {}, removeEventListener() {} }) as never;

const node = (over: Partial<DriveNode> = {}) =>
    ({
        id: 'item',
        workspaceId: 'ws',
        keyEnvelope: 'envelope',
        frozen: true,
        openError: 'This item could not be opened.',
        trashedAt: null,
        ...over,
    }) as DriveNode;
const area = (manager: boolean) => ({ manager }) as FamilyArea;
function shown(item: DriveNode, family: FamilyArea | null = null) {
    const queries = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
    const info = (node: DriveNode) => (
        <QueryClientProvider client={queries}>
            <FamilyAreaProvider value={family}>
                <FrozenNote node={node} />
            </FamilyAreaProvider>
        </QueryClientProvider>
    );
    const { rerender, ...rest } = render(info(item));
    return { ...rest, select: (node: DriveNode) => rerender(info(node)) };
}

beforeEach(() => {
    asked.length = 0;
    toasts.length = 0;
    look.nowhere = false;
    look.outcome = 'shut';
    look.deleted = 'deleted';
    look.more = null;
    look.held = null;
    about.length = 0;
    Object.assign(waits, { links: [], down: false });
});

test('is said where it doesn’t open here, to whoever may put it right', () => {
    shown(node());
    expect(screen.getByText('Doesn’t open')).toBeTruthy();
});
test('is not said of one that opens here, nor one the server doesn’t mark', () => {
    shown(node({ openError: null }));
    shown(node({ frozen: undefined }));
    expect(screen.queryByText('Doesn’t open')).toBeNull();
});
test('is not said to a family member who doesn’t manage it', () => {
    shown(node(), area(false));
    expect(screen.queryByText('Doesn’t open')).toBeNull();
    shown(node(), area(true));
    expect(screen.getByText('Doesn’t open')).toBeTruthy();
});
test('offers Delete forever only where this device found nothing opens it, and asks first', async () => {
    const { unmount } = shown(node());
    expect(screen.queryByRole('button', { name: 'Delete forever' })).toBeNull();
    unmount();
    look.nowhere = true;
    shown(node());
    await userEvent.click(screen.getByRole('button', { name: 'Delete forever' }));
    expect(asked).toEqual([]);
    await userEvent.click(await screen.findByRole('button', { name: 'Delete forever' }));
    await vi.waitFor(() => expect(asked).toEqual(['delete']));
    expect(toasts).toEqual(['Deleted forever']);
});
test('says how many files sent to a folder go with it, and waits until that is known', async () => {
    look.nowhere = true;
    waits.links = [
        { path: ['top', 'item'], files: 1 },
        { path: ['top', 'item', 'inside'], files: 2 },
        { path: ['top', 'other'], files: 5 },
    ];
    waits.down = true;
    const user = userEvent.setup();
    shown(node({ kind: 'folder' }));
    await user.click(screen.getByRole('button', { name: 'Delete forever' }));
    const remove = await screen.findByRole('button', { name: 'Delete forever' });
    expect(remove).toBeDisabled();
    expect(await screen.findByText(/Couldn’t check for files sent through links/)).toBeVisible();
    expect(remove).toBeDisabled();
    waits.down = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/^3 files sent through links aren’t added/)).toBeVisible();
    expect(asked).toEqual([]);
    await user.click(remove);
    await vi.waitFor(() => expect(asked).toEqual(['delete']));
});
test('asked again after more came, it is deleted as it is now, and as told', async () => {
    look.nowhere = true;
    look.more = [{ linkId: 'link', files: 4, until: '2026-12-30T09:00:00.000001Z' }];
    const user = userEvent.setup();
    shown(node({ kind: 'folder', changeSeq: 7 }));
    await user.click(screen.getByRole('button', { name: 'Delete forever' }));
    await user.click(await screen.findByRole('button', { name: 'Delete forever' }));
    expect(await screen.findByText(/^4 files sent through links aren’t added/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Delete forever' }));
    await vi.waitFor(() => expect(about).toEqual([[9, look.more]]));
});
test('another item in Info by the time it is refused is never the one asked about', async () => {
    look.nowhere = true;
    look.more = [{ linkId: 'link', files: 4, until: '2026-12-30T09:00:00.000001Z' }];
    let answer = () => {};
    look.held = new Promise((resolve) => (answer = resolve));
    const user = userEvent.setup();
    const { select } = shown(node({ kind: 'folder', changeSeq: 7 }));
    await user.click(screen.getByRole('button', { name: 'Delete forever' }));
    await user.click(await screen.findByRole('button', { name: 'Delete forever' }));
    await vi.waitFor(() => expect(asked).toEqual(['delete']));
    select(node({ id: 'other', kind: 'folder', changeSeq: 3 }));
    answer();
    await vi.waitFor(() => expect(toasts).toEqual(['Couldn’t delete it']));
    expect(screen.queryByRole('alertdialog')).toBeNull();
});
test.each([
    ['opens', 'It opens again'],
    ['in-trash', 'It opens again. It’s in the Trash.'],
])('never says it deleted one that opens again (%s)', async (outcome, said) => {
    look.nowhere = true;
    look.deleted = outcome;
    shown(node());
    await userEvent.click(screen.getByRole('button', { name: 'Delete forever' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Delete forever' }));
    await vi.waitFor(() => expect(toasts).toEqual([said]));
});
test('Try again says what became of it', async () => {
    shown(node());
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(toasts).toEqual(['It still doesn’t open']));
    look.outcome = 'opened';
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(toasts.at(-1)).toBe('It opens again'));
    // It opens, and only an update finishes its key change.
    look.outcome = 'outdated';
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(toasts.at(-1)).toBe('Some keys haven’t changed yet'));
});
