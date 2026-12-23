import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';
import type * as EditRun from '@/lib/images/edit-run';
import type * as Previews from '@/lib/viewers/previews';
import type * as TextSave from '@/lib/editor/text-save';

/* What the router asks of the editor drawn last, before it moves on. */
const asked = vi.hoisted(() => ({ holds: (_move: { action: string }): boolean => false }));
vi.mock('@tanstack/react-router', () => ({
    useBlocker: ({ shouldBlockFn }: { shouldBlockFn: typeof asked.holds }) => {
        asked.holds = shouldBlockFn;
        return { status: 'idle' };
    },
}));
vi.mock('@/components/drive/drive-shell', () => ({
    useDrive: () => ({ userId: 'maya', workspaceId: 'mine', rootId: 'top' }),
}));
vi.mock('@/lib/auth/session', () => ({ sessionKeys: { user: ['user'] } }));
vi.mock('@/lib/drive/runs/save-runs', () => ({ SaveRefused: Error, startSaveRun: async () => {} }));
vi.mock('@/components/drive/dialogs/storage-full-dialog', () => ({ openStorageFull: () => {} }));
/* The picture on screen: its canvas isn't what this is about. */
vi.mock('@/components/drive/viewers/image-stage', () => ({ ImageStage: () => <p>The photo</p> }));
const photo = new Uint8Array([1, 2, 3]);
vi.mock('@/lib/viewers/previews', async (original) => ({
    ...(await original<typeof Previews>()),
    openReader: () => ({ size: 3, read: async () => photo, close: async () => {} }),
}));
const opened = vi.hoisted(() => ({ bytes: [] as Uint8Array[] }));
vi.mock('@/lib/images/edit-run', async (original) => ({
    ...(await original<typeof EditRun>()),
    openImage: (bytes: Uint8Array) => {
        opened.bytes.push(bytes);
        const summary = { width: 40, height: 30, kind: 'jpeg', alpha: false, location: false };
        return {
            result: Promise.resolve({
                summary: { ...summary, motion: false, grid: null },
                preview: new Uint8Array(1),
                mime: 'image/png',
            }),
            cancel: () => {},
        };
    },
    renderImage: () => ({
        result: Promise.resolve({
            image: { bytes: new ArrayBuffer(1), release: () => {} },
            thumbnail: null,
        }),
        cancel: () => {},
    }),
}));
vi.mock('@/lib/editor/text-save', async (original) => ({
    ...(await original<typeof TextSave>()),
    saveCopy: async () => ({ node: { id: 'copy' }, versionId: 'v-copy' }),
}));
const { authClient } = await import('@/lib/auth/auth-client');
const { deviceSession } = await import('@/lib/account/device-session');
const { KeptEdits } = await import('@/components/drive/viewers/kept-edits');
const { Preview } = await import('@/components/drive/viewers/preview');
await import('@/components/drive/viewers/image-editor');

const row = (id: string, workspaceId: string, parentId: string) =>
    ({
        id,
        workspaceId,
        parentId,
        kind: 'file',
        name: 'Harbour.jpg',
        keyEpoch: 1,
        metadata: { name: 'Harbour.jpg', mime: 'image/jpeg', size: 3, modified: null },
        content: { plaintextSize: 3, thumbnailBytes: 0 },
        currentVersion: { id: `v-${id}`, contentSuite: 3, plaintextSize: null },
    }) as unknown as DriveNode;
const theirs = row('theirs', 'family', 'summer');
const folder = (id: string, workspaceId: string) => ({ id, workspaceId, kind: 'folder' });

beforeEach(() => {
    opened.bytes.length = 0;
    globalThis.createImageBitmap = async () => ({ close: () => {} }) as ImageBitmap;
    // Signed in anew: a sign-out in the test before is over.
    authClient.store.setState({ unlockedUserId: null });
    authClient.store.setState({ unlockedUserId: 'maya' });
});

async function turn() {
    await screen.findByText('The photo');
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rotate right' }));
}

/* A family's photo Maya may only look at now, turned, and saved to her own files if she did that. */
async function editing(copied: boolean) {
    const client = new QueryClient();
    client.fetchQuery = (async ({ queryKey }: { queryKey: readonly unknown[] }) =>
        queryKey.includes('summer')
            ? { folder: folder('summer', 'family'), children: [theirs] }
            : {
                  folder: folder('top', 'mine'),
                  children: [row('copy', 'mine', 'top')],
              }) as typeof client.fetchQuery;
    const app = (page: boolean) => (
        <QueryClientProvider client={client}>
            {page && (
                <Preview
                    files={[theirs]}
                    current={theirs}
                    onChange={() => {}}
                    onDownload={() => {}}
                    editable={() => true}
                    viewOnly={(node) => node.workspaceId === 'family'}
                />
            )}
            <KeptEdits />
        </QueryClientProvider>
    );
    const { rerender } = render(app(true));
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    await turn();
    if (copied) {
        await userEvent.click(screen.getByRole('button', { name: 'Save to My files' }));
        await screen.findByText('Saved as “Harbour.jpg”');
        await turn();
    }
    return { familyLetsGo: async () => act(async () => rerender(app(false))) };
}
const viewer = () => screen.queryByRole('dialog');

/*
 * The family lets Maya go while she edits the copy in her own files: its pages go, and the editor with
 * them. Fails if what she did since saving is lost, or comes back as though it were saved.
 */
test('changes to a file of one’s own are back, unsaved, once the page under the editor is gone', async () => {
    const { familyLetsGo } = await editing(true);
    await familyLetsGo();
    expect(await screen.findByText('The photo')).toBeTruthy();
    expect(opened.bytes).toEqual([photo, photo]);
    // Her own file's Save, and Undo goes back past the save: both turns are there.
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false);
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false);
});

/*
 * The page under it goes on to the Family page as it closes, then or a moment later. Fails if an editor
 * that is gone holds that up, leaving a blank page, or the one taken up asks to discard over it.
 */
test('neither the editor that went nor the one taken up holds the page as it moves on', async () => {
    const { familyLetsGo } = await editing(true);
    const left = asked.holds;
    // While it is open every move is held, wherever it comes from.
    for (const action of ['PUSH', 'BACK', 'REPLACE']) expect(left({ action })).toBe(true);
    await familyLetsGo();
    expect(left({ action: 'REPLACE' })).toBe(false);
    await screen.findByText('The photo');
    expect(asked.holds({ action: 'REPLACE' })).toBe(false);
    expect(asked.holds({ action: 'BACK' })).toBe(true);
});

/* What is unsaved in the family's own file stays with the family, whoever it was that turned it. */
test('nothing of a family’s own photo outlives its page', async () => {
    const { familyLetsGo } = await editing(false);
    await familyLetsGo();
    expect(viewer()).toBeNull();
});

test.each([
    ['a sign-out', () => deviceSession.signedOut()],
    ['a lock', () => authClient.store.setState({ unlockedUserId: null })],
    ['somebody else signing in', () => authClient.store.setState({ unlockedUserId: 'sam' })],
])('nothing is kept over %s', async (_, ends) => {
    const { familyLetsGo } = await editing(true);
    await act(async () => ends());
    await familyLetsGo();
    // The same person again changes nothing: the session it was edited in is over.
    await act(async () => authClient.store.setState({ unlockedUserId: 'maya' }));
    expect(viewer()).toBeNull();
});
