import { DriveApiError } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { appQueryClient } from '@/lib/platform/query-client';
import type { Pin } from '@/lib/trust/contacts';

/*
 * The share sheet (docs/optional-verification.md 6.3, 6.7): what someone
 * asked to share is what gets shared. A share that meets a changed account
 * opens the notice in the sheet's own place (one dialog), and once Continue
 * settles it the share they asked for goes ahead, with the role they chose,
 * on a fresh look at the item. Someone new by email is shared with as the
 * picker beside the field says, never always as a viewer.
 */
// The people field (cmdk) measures and scrolls its list; jsdom has neither.
globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
} as unknown as typeof ResizeObserver;
if (!('scrollIntoView' in Element.prototype))
    Object.defineProperty(Element.prototype, 'scrollIntoView', { value: () => {} });

const SAM = 'a0000000-0000-4000-8000-000000000003';
const sam: Pin = {
    userId: SAM,
    email: 'sam@example.com',
    name: 'Sam Okafor',
    pinnedAt: '2026-10-27T00:00:00.000Z',
    encryptionPublicKey: 'x',
    signingPublicKey: 'e',
    fingerprint: '',
};
const item = {
    id: 'file-1',
    name: 'notes.md',
    kind: 'file',
    parentId: 'root',
    workspaceId: 'w1',
    metadata: { mime: 'text/markdown' },
    currentVersion: { id: 'v1', objectStatus: 'ready' },
} as unknown as DriveNode;
const fresh = { ...item, keyEpoch: 3 } as DriveNode;

const MADE = { listed: true, share: { id: 'share-1' } };
const share = vi.fn(async (..._args: unknown[]) => MADE);
const granteeKeys = vi.fn();
const continueWith = vi.fn(async () => sam);
const addContact = vi.fn();
const currentNode = vi.fn(async (_client: unknown, node: DriveNode) =>
    node.id === item.id ? fresh : node,
);
const links = vi.fn(async (_node?: DriveNode): Promise<unknown[]> => []);
const nodeShares = vi.fn(async (_node: DriveNode): Promise<unknown[]> => []);
/* A family folder's item, and what this device may do there. */
const FAMILY_WS = 'w-family';
/* Whether that folder's family is known here yet, and who hears when it is. */
const known = vi.hoisted(() => ({
    family: true,
    refused: null as string | null,
    watchers: new Set<() => void>(),
}));
const familyKnown = () => {
    known.family = true;
    for (const heard of known.watchers) heard();
};
/* What the server says of the photo's versions: whether each is this person's to delete. */
const versionsNow = vi.fn(async () => [{ mayDelete: true }]);
/* The photo's changes, as the Replace question reads them when it opens. */
const COUNTED = { currentVersionId: 'v-original', versionChanges: 4, alone: false };
const historyNow = vi.fn(async (): Promise<unknown> => COUNTED);
const familyAccess = vi.fn((): { writable: boolean; waiting: boolean } | null => ({
    writable: true,
    waiting: false,
}));
/* The write gate: behind until the feed somebody waits for is in, and what is stopped meanwhile is refused, unheard. */
const feed = { behind: true, in: () => {} };
const awaitFeed = () =>
    new Promise<void>((resolve) => {
        feed.in = () => {
            feed.behind = false;
            resolve();
        };
    });
const atHead =
    <T,>(stop: (...args: unknown[]) => Promise<T>) =>
    async (...args: unknown[]) => {
        if (feed.behind) throw new Error('Still catching up.');
        feed.behind = true;
        return stop(...args);
    };
/* Turning a link off waits for the feed, and reaches the server once that is in. */
async function stopsOnceIn(stop: { mock: { calls: unknown[][] } }, args: unknown[]) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stop).not.toHaveBeenCalled();
    feed.in();
    await vi.waitFor(() => expect(stop).toHaveBeenCalledWith(...args));
}
const revokeLink = vi.fn(async (..._args: unknown[]) => ({ listed: true }));
const rotateAfterRevoke = vi.fn();
type Bound = { versionId?: string; signal?: AbortSignal; onSend?: () => void };
const createLink = vi.fn(async (node: DriveNode, _input?: unknown, _bound?: Bound) => ({
    link: { ...LINK_BASE, id: `link-of-${node.id}`, nodeId: node.id },
    token: 't',
    secret: 's',
    listed: true,
}));
const mine = vi.fn(async (): Promise<unknown> => ({ shares: [], links: [] }));
/* The cleaned image, made: what the sheet shares in the original's place, kept or deleted. */
const cleaned = { remove: vi.fn(async (): Promise<'gone' | 'changed' | 'left'> => 'gone') };
/* Whether the family lets this person share, asked afresh. */
const mayShareNow = vi.fn(async (_node: unknown) => true);
const cleanForSharing = vi.fn(
    async (
        _client: unknown,
        job: { node: DriveNode; mode: string; signal: AbortSignal; startedFrom: string },
    ) => ({
        node: job.mode === 'copy' ? copy : { ...job.node, currentVersion: { id: 'v-clean' } },
        versionId: job.mode === 'copy' ? 'v-copy' : 'v-clean',
        ...cleaned,
    }),
);
/* What the server can do, and links that let people add files (add-link.tsx). */
const capabilities = vi.fn(async (): Promise<{ addLinks: boolean }> => ({ addLinks: false }));
const storage = vi.fn(async (): Promise<unknown> => null);
const family = vi.fn(async (): Promise<unknown> => null);
const addLinks = vi.fn(async (): Promise<unknown> => ({ links: [], undo: [] }));
const createAddLink = vi.fn(async (..._args: unknown[]) => ({
    link: { id: 'made' },
    token: 't',
    secret: 's',
}));
const updateAddLink = vi.fn(async (..._args: unknown[]) => ({}));
const stopAddLink = vi.fn(async (..._args: unknown[]) => {});
const undoAddLink = vi.fn(async (..._args: unknown[]) => ({ trashed: 0, deleted: 1 }));
vi.mock('@/lib/images/clean-copy', () => ({
    cleanForSharing: (...args: unknown[]) => cleanForSharing(...(args as [never, never])),
}));
const LINK_BASE = {
    id: 'link-1',
    nodeId: 'file-1',
    createdAt: '2026-10-27T00:00:00.000Z',
    expiresAt: null,
    hasPassword: false,
    useCount: 0,
};
const photo = {
    id: 'photo-1',
    name: 'IMG_0001.jpg',
    kind: 'file',
    parentId: 'holiday',
    workspaceId: 'w1',
    metadata: { mime: 'image/jpeg' },
    currentVersion: { id: 'v-original', objectStatus: 'ready' },
} as unknown as DriveNode;
const heic = {
    ...photo,
    id: 'photo-2',
    name: 'IMG_0002.HEIC',
    metadata: { mime: 'image/heic' },
} as unknown as DriveNode;
const copy = {
    ...photo,
    id: 'copy-1',
    name: 'IMG_0001 (cleaned).jpg',
} as unknown as DriveNode;
const LINK = {
    id: 'link-1',
    nodeId: 'file-1',
    createdAt: '2026-10-27T00:00:00.000Z',
    expiresAt: null,
    hasPassword: false,
    useCount: 0,
};

/* This browser is still signed in to the account the sheet was opened by. */
const session = vi.hoisted(() => ({ signedIn: true }));
vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => session.signedIn }));
/* The folders a phone backs photos up to that the item opens, null for none, and the yeses noted. */
const said = vi.fn(async (_node: DriveNode): Promise<unknown> => null);
const agreed = vi.fn(async (..._args: unknown[]) => true);
vi.mock('@/lib/drive/backup-here', () => ({
    backupRecord: () => ({ said, agreed }),
    backsUp: () => 'Maya’s iPhone backs up here.',
    soon: (read: Promise<unknown>) => read,
    calledBy: ({ contact, email }: { contact: string | null; email: string }) =>
        contact?.split(' ')[0] ?? email,
}));
vi.mock('@/components/drive/drive-shell', () => ({
    useDrive: () => ({ userId: 'me', workspaceId: 'w1' }),
}));
vi.mock('@/lib/trust/contacts', () => {
    class AccountChangedError extends Error {
        constructor(
            readonly contactId: string,
            readonly person: string,
        ) {
            super('changed');
        }
    }
    return {
        AccountChangedError,
        TrustMovedError: class extends Error {},
        accountChangeOf: () => null,
        addContact: (...args: unknown[]) => addContact(...(args as [])),
        continueWith: (...args: unknown[]) => continueWith(...(args as [])),
        granteeKeys: (...args: unknown[]) => granteeKeys(...(args as [])),
        lookupContact: async () => ({
            contact: { userId: SAM, email: sam.email, name: sam.name },
            fingerprint: 'f',
            pinned: sam,
            changed: true,
            stale: false,
            verified: false,
            wasVerified: false,
            heldFingerprint: 'h',
            followed: false,
            upgraded: true,
        }),
        notUpgradedWords: (name: string) => name,
        pinContact: vi.fn(),
        settingsQueryOptions: () =>
            queryOptions({
                queryKey: ['settings'],
                queryFn: async () => ({
                    settings: { version: 2, contacts: { [SAM]: sam } },
                    version: 1,
                }),
            }),
        shareeStanding: async () => 'ok',
        useAccountChanges: () => 0,
    };
});
vi.mock('@/lib/drive/drive', () => {
    const driveClient = {
        nodeShares: (at: DriveNode) => nodeShares(at),
        nodeLinks: (at: DriveNode) => links(at),
        awaitFeed: () => awaitFeed(),
        revokeLink: (...args: unknown[]) => atHead(revokeLink)(...args),
        share: (...args: unknown[]) => share(...(args as [])),
        createLink: (...args: unknown[]) => createLink(...(args as [DriveNode, unknown, Bound])),
        upgradeShares: async () => ({ resealed: 0, refused: 0 }),
        versionsNow: async () => versionsNow(),
        historyNow: async () => historyNow(),
        addLinks: () => addLinks(),
        addLinkTitles: async (own: unknown[]) => own.map(() => 'Photos from the lake'),
        createAddLink: (...args: unknown[]) => createAddLink(...args),
        updateAddLink: (...args: unknown[]) => updateAddLink(...args),
        undoAddLink: (...args: unknown[]) => undoAddLink(...args),
        stopAddLink: (...args: unknown[]) => atHead(stopAddLink)(...args),
    };
    return {
        driveClient,
        // My files' own client: the sheet asks for the item's folder's (a family folder has its own).
        clientFor: () => driveClient,
        refusedIn: (workspaceId: string, own: string) => {
            if (workspaceId === own) return null;
            const told = workspaceId === FAMILY_WS && known.family;
            return told ? known.refused : 'HushOS is still checking this family. Try again.';
        },
        onSpacesChanged: (heard: () => void) => {
            known.watchers.add(heard);
            return () => known.watchers.delete(heard);
        },
        myAddLinksQueryOptions: queryOptions({
            queryKey: ['drive', 'mine', 'add'],
            queryFn: async () => (await addLinks()) as never,
        }),
        groupOfSpace: (workspaceId: string) =>
            workspaceId === FAMILY_WS && known.family ? 'family-1' : null,
        familyAccessOf: () => familyAccess(),
        mayShareNow: (node: unknown) => mayShareNow(node),
        familySpaceOf: () => ({ family: 'Okafor family', folder: 'Photos' }),
        folderQueryOptions: (id: string) =>
            queryOptions({
                queryKey: ['drive', 'folder', id],
                queryFn: async () => ({
                    folder: { id, name: 'Holiday', kind: 'folder' },
                    ancestors: [{ id: 'root', name: 'My files', kind: 'folder' }],
                    children: [],
                }),
            }),
        mySharingQueryOptions: queryOptions({
            queryKey: ['drive', 'mine'],
            queryFn: async () => mine(),
        }),
        displayName: (node: DriveNode) => node.name,
        driveError: (error: Error) => error.message,
        driveKeys: {
            all: ['drive'],
            shared: ['drive', 'shared'],
            mine: ['drive', 'mine'],
            folder: (id: string) => ['drive', 'folder', id],
            versions: (id: string) => ['drive', 'versions', id],
        },
        formatDay: () => '3 Nov',
        formatWhen: () => 'today',
        formatTime: () => '14:08',
    };
});
vi.mock('@/lib/drive/rotation', () => ({
    currentNode: (...args: unknown[]) => currentNode(...(args as [unknown, DriveNode])),
    rotateAfterRevoke: (...args: unknown[]) => rotateAfterRevoke(...(args as [])),
}));
vi.mock('@/lib/auth/session', () => ({
    sessionQueryOptions: queryOptions({
        queryKey: ['session'],
        queryFn: async () => ({ name: 'Maya', email: 'maya@example.com' }),
    }),
}));
vi.mock('@/lib/trust/integrity', () => ({ afterTrustChanged: vi.fn() }));
vi.mock('@/lib/families/families-shell', () => ({
    capabilitiesQueryOptions: queryOptions({
        queryKey: ['capabilities'],
        queryFn: () => capabilities(),
    }),
    canManage: (roles: string[]) => roles.includes('members'),
    familyQueryOptions: (_userId: string, groupId: string) =>
        queryOptions({ queryKey: ['family', groupId], queryFn: () => family() }),
}));
vi.mock('@/lib/billing/queries', () => ({
    storageQueryOptions: queryOptions({ queryKey: ['storage'], queryFn: () => storage() }),
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));
const { alreadyOpened, ShareDialog } = await import('./share-dialog');
const { useFolderAddLinks, useMyAddLinks } = await import('./add-link');

function open(
    node: DriveNode = item,
    onOpenChange = vi.fn(),
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
    const sheet = render(
        <QueryClientProvider client={client}>
            <ShareDialog node={node} open onOpenChange={onOpenChange} />
        </QueryClientProvider>,
    );
    return { ...sheet, client };
}
const dialogs = () => document.querySelectorAll('[role="dialog"], [role="alertdialog"]');

/* Picks "Can edit" in a role select, as a person does. */
async function canEdit(label: string) {
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: label }));
    await user.click(await screen.findByRole('option', { name: 'Can edit' }));
    await vi.waitFor(() =>
        expect(screen.getByRole('combobox', { name: label })).toHaveTextContent('Can edit'),
    );
}

describe('the share sheet', () => {
    beforeEach(() => {
        share.mockClear();
        granteeKeys.mockReset();
        continueWith.mockClear();
        addContact.mockReset();
        currentNode.mockClear();
        links.mockReset().mockResolvedValue([]);
        revokeLink.mockClear();
        rotateAfterRevoke.mockClear();
    });

    test('a link’s password and end date, and turning it off, each take the sheet’s place', async () => {
        links.mockResolvedValue([LINK]);
        const user = userEvent.setup();
        open();
        await user.click(await screen.findByRole('button', { name: 'More for this link' }));
        await user.click(await screen.findByRole('menuitem', { name: 'Password and end date' }));
        // One dialog: the sheet's content gives way, and closing comes back to it.
        expect(await screen.findByText('Password and end date')).toBeVisible();
        expect(screen.queryByText('Who can open this?')).toBeNull();
        expect(dialogs()).toHaveLength(1);
        await user.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(await screen.findByText('Who can open this?')).toBeVisible();

        // Turn off link from the options: asked in the same place; Cancel goes back to them.
        await user.click(await screen.findByRole('button', { name: 'More for this link' }));
        await user.click(await screen.findByRole('menuitem', { name: 'Password and end date' }));
        await user.click(await screen.findByRole('button', { name: 'Turn off link' }));
        expect(await screen.findByText('Turn off this link?')).toBeVisible();
        expect(dialogs()).toHaveLength(1);
        await user.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(await screen.findByText('Password and end date')).toBeVisible();
        expect(revokeLink).not.toHaveBeenCalled();

        // From the sheet's menu: asked in place, then turned off and re-keyed, back on the sheet.
        await user.keyboard('{Escape}');
        expect(await screen.findByText('Who can open this?')).toBeVisible();
        await user.click(await screen.findByRole('button', { name: 'More for this link' }));
        await user.click(await screen.findByRole('menuitem', { name: 'Turn off link' }));
        expect(await screen.findByText('Turn off this link?')).toBeVisible();
        expect(dialogs()).toHaveLength(1);
        await user.click(screen.getByRole('button', { name: 'Turn off link' }));
        await stopsOnceIn(revokeLink, [item, LINK]);
        await vi.waitFor(() => expect(rotateAfterRevoke).toHaveBeenCalledTimes(1));
        expect(await screen.findByText('Who can open this?')).toBeVisible();
        expect(dialogs()).toHaveLength(1);
    });

    test('a share that met a changed account goes ahead after Continue, as asked', async () => {
        const { AccountChangedError } = await import('@/lib/trust/contacts');
        granteeKeys
            .mockRejectedValueOnce(new AccountChangedError(SAM, 'Sam Okafor'))
            .mockResolvedValue({ userId: SAM, encryptionPublicKey: 'x2', kemPublicKey: 'k2' });
        open();
        const field = await screen.findByRole('combobox', { name: 'Add people' });
        fireEvent.pointerDown(field);
        fireEvent.click(await screen.findByRole('option', { name: /Sam Okafor/ }));
        await canEdit('What Sam Okafor can do');
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));

        // The notice fills the sheet's own place: one dialog, the sheet's content gone.
        expect(await screen.findByText('Sam’s account changed')).toBeVisible();
        expect(screen.queryByText('Who can open this?')).toBeNull();
        expect(dialogs()).toHaveLength(1);
        expect(share).not.toHaveBeenCalled();

        fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
        // With the keys looked up again, the item as it is now, and the role chosen before.
        expect(share).toHaveBeenCalledWith(
            fresh,
            { userId: SAM, encryptionPublicKey: 'x2', kemPublicKey: 'k2' },
            'editor',
            {
                versionId: undefined,
                signal: expect.any(AbortSignal),
                keysAgain: expect.any(Function),
            },
        );
        expect(granteeKeys).toHaveBeenCalledTimes(2);
        // Asked for once more, for a share the server found out of date: the same person's, checked again.
        granteeKeys.mockResolvedValueOnce({ userId: SAM, kemPublicKey: 'k3' });
        const { keysAgain } = share.mock.calls[0]![3] as { keysAgain: () => Promise<unknown> };
        expect(await keysAgain()).toMatchObject({ kemPublicKey: 'k3' });
        expect(granteeKeys.mock.calls[2]).toEqual(granteeKeys.mock.calls[1]);
        expect(await screen.findByText('Who can open this?')).toBeVisible();
    });

    test('closing the notice comes back to the sheet and shares nothing', async () => {
        const { AccountChangedError } = await import('@/lib/trust/contacts');
        granteeKeys.mockRejectedValue(new AccountChangedError(SAM, 'Sam Okafor'));
        open();
        const field = await screen.findByRole('combobox', { name: 'Add people' });
        fireEvent.pointerDown(field);
        fireEvent.click(await screen.findByRole('option', { name: /Sam Okafor/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        const notice = await screen.findByText('Sam’s account changed');
        fireEvent.click(within(dialogs()[0] as HTMLElement).getByRole('button', { name: 'Close' }));
        expect(await screen.findByText('Who can open this?')).toBeVisible();
        expect(notice).not.toBeInTheDocument();
        expect(share).not.toHaveBeenCalled();
    });

    test('someone new by email is shared with as the picker beside the field says', async () => {
        addContact.mockResolvedValue({
            outcome: 'added',
            pin: { ...sam, userId: 'new', email: 'new@example.com', name: 'New Person' },
        });
        granteeKeys.mockResolvedValue({
            userId: 'new',
            encryptionPublicKey: 'n',
            kemPublicKey: 'k',
        });
        open();
        const field = await screen.findByRole('combobox', { name: 'Add people' });
        await canEdit('What they can do');
        fireEvent.change(field, { target: { value: 'new@example.com' } });
        fireEvent.click(await screen.findByRole('option', { name: 'Share with new@example.com' }));
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
        expect(share).toHaveBeenCalledWith(fresh, expect.anything(), 'editor', {
            versionId: undefined,
            signal: expect.any(AbortSignal),
            keysAgain: expect.any(Function),
        });
    });
});

/*
 * A folder a phone backs photos up to (docs/photos-design.md 3.3): who will see new photos is said before
 * anybody is let in, and the yes is noted once they are, never for a share or link that wasn't made.
 */
describe('a folder a phone backs photos up to', () => {
    const summer = {
        ...item,
        id: 'summer',
        name: 'Summer',
        kind: 'folder',
        workspaceId: 'w1',
        currentVersion: null,
    } as unknown as DriveNode;
    const backup = { folders: [{}], asked: {} };
    beforeEach(() => {
        share.mockClear();
        createLink.mockClear();
        agreed.mockClear();
        said.mockReset().mockResolvedValue(backup);
        granteeKeys
            .mockReset()
            .mockResolvedValue({ userId: SAM, encryptionPublicKey: 'x', kemPublicKey: 'k' });
        links.mockReset().mockResolvedValue([]);
    });
    afterEach(() => void said.mockReset().mockResolvedValue(null));
    async function pickSam() {
        fireEvent.pointerDown(await screen.findByRole('combobox', { name: 'Add people' }));
        fireEvent.click(await screen.findByRole('option', { name: /Sam Okafor/ }));
    }

    /* The record came back, and the sheet drew what it says. */
    async function answered() {
        await vi.waitFor(() => expect(said).toHaveBeenCalled());
        await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    }

    test('sharing with somebody says that they will see new photos, and notes their share', async () => {
        let answer!: () => void;
        share.mockImplementationOnce(
            () => new Promise((resolve) => (answer = () => resolve(MADE))),
        );
        open(summer);
        await pickSam();
        expect(
            await screen.findByText('Maya’s iPhone backs up here. Sam will see new photos too.'),
        ).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
        expect(agreed).not.toHaveBeenCalled();
        answer();
        await vi.waitFor(() =>
            expect(agreed.mock.calls).toEqual([[backup, 'person', SAM, 'share-1']]),
        );
    });

    test('a share that couldn’t be noted in the settings was made, and is a yes all the same', async () => {
        const { GrantUnrecordedError } = await import('@hushos/drive/client');
        share.mockRejectedValueOnce(
            new GrantUnrecordedError({ share: { id: 'share-2' } }, new Error('Locked.')),
        );
        open(summer);
        await pickSam();
        await screen.findByText(/will see new photos too/);
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        await vi.waitFor(() =>
            expect(agreed.mock.calls).toEqual([[backup, 'person', SAM, 'share-2']]),
        );
    });

    test('a share or link the server refused notes nothing', async () => {
        share.mockRejectedValueOnce(new DriveApiError('In the Trash.', 'trashed', 409));
        createLink.mockRejectedValueOnce(new DriveApiError('In the Trash.', 'trashed', 409));
        open(summer);
        await answered();
        fireEvent.click(await screen.findByRole('button', { name: /New link/ }));
        fireEvent.click(await screen.findByRole('button', { name: 'Make link' }));
        await vi.waitFor(() => expect(createLink).toHaveBeenCalledTimes(1));
        await pickSam();
        fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('In the Trash.');
        expect(agreed).not.toHaveBeenCalled();
    });

    test('a link is made only once the person said yes to anyone with it', async () => {
        open(summer);
        await answered();
        fireEvent.click(await screen.findByRole('button', { name: /New link/ }));
        expect(
            await screen.findByText(
                'Maya’s iPhone backs up here. Anyone with the link will see new photos.',
            ),
        ).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        fireEvent.click(await screen.findByRole('button', { name: /New link/ }));
        expect(createLink).not.toHaveBeenCalled();
        fireEvent.click(await screen.findByRole('button', { name: 'Make link' }));
        await vi.waitFor(() =>
            expect(agreed.mock.calls).toEqual([[backup, 'link', 'link-of-summer', undefined]]),
        );
    });

    test('an address shares only once the person said yes to it', async () => {
        const email = 'new@example.com';
        addContact.mockResolvedValue({ outcome: 'added', pin: { ...sam, userId: 'new', email } });
        open(summer);
        await answered();
        fireEvent.change(await screen.findByRole('combobox', { name: 'Add people' }), {
            target: { value: email },
        });
        fireEvent.click(await screen.findByRole('option', { name: `Share with ${email}` }));
        expect(
            await screen.findByText(new RegExp(`${email} will see new photos too`)),
        ).toBeVisible();
        expect(addContact).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        await vi.waitFor(() =>
            expect(agreed.mock.calls).toEqual([[backup, 'person', 'new', 'share-1']]),
        );
    });

    test('nobody is let in until the record was read, and what it says stands beside Share by then', async () => {
        let answer!: (value: unknown) => void;
        said.mockReset().mockReturnValue(new Promise((resolve) => (answer = resolve)));
        open(summer);
        const field = await screen.findByRole('combobox', { name: 'Add people' });
        fireEvent.change(field, { target: { value: 'new@example.com' } });
        const address = await screen.findByRole('option', { name: 'Share with new@example.com' });
        expect(address).toHaveAttribute('aria-disabled', 'true');
        fireEvent.change(field, { target: { value: '' } });
        await pickSam();
        const button = await screen.findByRole('button', { name: 'Share' });
        expect(button).toBeDisabled();
        await vi.waitFor(() => expect(links).toHaveBeenCalled());
        await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
        expect(screen.getByRole('button', { name: /New link/ })).toBeDisabled();
        answer(backup);
        await vi.waitFor(() => expect(button).toBeEnabled());
        expect(screen.getByText(/will see new photos too/)).toBeVisible();
        expect(screen.getByRole('button', { name: /New link/ })).toBeEnabled();
    });

    test('a record that can’t be read holds nobody up, and is no yes', async () => {
        said.mockReset().mockRejectedValue(new Error('Offline.'));
        open(summer);
        await pickSam();
        const button = await screen.findByRole('button', { name: 'Share' });
        await vi.waitFor(() => expect(button).toBeEnabled());
        fireEvent.click(button);
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(button).not.toBeInTheDocument());
        expect(agreed).not.toHaveBeenCalled();
    });
});

describe('Remove location and camera details', () => {
    const option = () =>
        screen.queryByRole('checkbox', { name: 'Remove location and camera details' });
    beforeEach(() => {
        share.mockClear();
        createLink.mockClear();
        granteeKeys
            .mockReset()
            .mockResolvedValue({ userId: SAM, encryptionPublicKey: 'x', kemPublicKey: 'k' });
        links.mockReset().mockResolvedValue([]);
        mine.mockReset().mockResolvedValue({ shares: [], links: [] });
        cleanForSharing.mockClear();
        cleaned.remove.mockReset().mockResolvedValue('gone');
        mayShareNow.mockReset().mockResolvedValue(true);
        historyNow.mockReset().mockResolvedValue(COUNTED);
    });
    async function pickSam() {
        const field = await screen.findByRole('combobox', { name: 'Add people' });
        fireEvent.pointerDown(field);
        fireEvent.click(await screen.findByRole('option', { name: /Sam Okafor/ }));
    }

    test('is offered for a photo, and not for what isn’t one', async () => {
        const view = open(photo);
        expect(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        ).toBeVisible();
        view.unmount();
        open(item);
        expect(await screen.findByText('Who can open this?')).toBeVisible();
        expect(option()).toBeNull();
    });

    test('off, the photo itself is shared, and nothing is cleaned', async () => {
        open(photo);
        expect(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        ).not.toBeChecked();
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
        expect(share.mock.calls[0]![0]).toBe(photo);
        expect(cleanForSharing).not.toHaveBeenCalled();
    });

    test('on, the cleaned copy is shared, never the original, and the sheet becomes the copy’s', async () => {
        open(photo);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        // A new file by default, named before anything is made.
        expect(screen.getByRole('radio', { name: 'Save as a new file' })).toBeChecked();
        expect(
            screen.getByText(/“IMG_0001 \(cleaned\)\.jpg”, saved beside the original/),
        ).toBeVisible();
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
        expect(cleanForSharing.mock.calls[0]![1]).toMatchObject({ node: photo, mode: 'copy' });
        // The keys were looked up before the copy was made: a changed account makes nothing.
        expect(granteeKeys.mock.invocationCallOrder[0]!).toBeLessThan(
            cleanForSharing.mock.invocationCallOrder[0]!,
        );
        expect(share.mock.calls[0]![0]).toBe(copy);
        // Held to the cleaned version: the server refuses it once another version is current.
        expect(share.mock.calls[0]![3]).toMatchObject({ versionId: 'v-copy' });
        expect(share).not.toHaveBeenCalledWith(photo, expect.anything(), expect.anything());
        expect(await screen.findByText('IMG_0001 (cleaned).jpg')).toBeVisible();
        expect(cleaned.remove).not.toHaveBeenCalled();
        expect(await screen.findByText('IMG_0001 (cleaned).jpg')).toBeVisible();
    });

    test('a new link with it on goes to the copy', async () => {
        open(photo);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        fireEvent.click(await screen.findByRole('button', { name: /New link/ }));
        await vi.waitFor(() => expect(createLink).toHaveBeenCalledTimes(1));
        expect(createLink.mock.calls[0]![0]).toBe(copy);
        expect(createLink.mock.calls[0]![2]).toMatchObject({ versionId: 'v-copy' });
        expect(await screen.findByText('IMG_0001 (cleaned).jpg')).toBeVisible();
        expect(cleaned.remove).not.toHaveBeenCalled();
    });

    test('a share that fails once the copy is made deletes the copy', async () => {
        share.mockRejectedValueOnce(new Error('No network.'));
        open(photo);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('No network.');
        expect(cleaned.remove).toHaveBeenCalledTimes(1);
    });

    test('closing the sheet while it cleans stops it, and nothing is shared', async () => {
        let started: AbortSignal | null = null;
        cleanForSharing.mockImplementationOnce(
            (_client, job) =>
                new Promise((_resolve, reject) => {
                    started = job.signal;
                    job.signal.addEventListener('abort', () =>
                        reject(new (class extends Error {})()),
                    );
                }),
        );
        const onOpenChange = vi.fn();
        const view = open(photo, onOpenChange);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        expect(await screen.findByText('Removing location and camera details')).toBeVisible();
        expect(started!.aborted).toBe(false);
        view.unmount();
        expect(started!.aborted).toBe(true);
        expect(share).not.toHaveBeenCalled();
    });

    test('replacing asks first, naming who could already have it, and Cancel changes nothing', async () => {
        links.mockResolvedValue([{ ...LINK_BASE, nodeId: photo.id }]);
        // Someone reaches it through the folder it is in.
        mine.mockResolvedValue({
            shares: [{ node: { id: 'holiday' }, grantee: { id: 'p2', name: 'Priya Nair' } }],
            links: [],
        });
        open(photo);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        fireEvent.click(screen.getByRole('radio', { name: 'Replace and delete the original' }));
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        expect(
            await screen.findByText('Replace “IMG_0001.jpg” and delete the original?'),
        ).toBeVisible();
        await vi.waitFor(() =>
            expect(screen.getByText(/deleted for good/)).toHaveTextContent(
                'Priya Nair and anyone with a link could already have opened or kept it.',
            ),
        );
        expect(cleanForSharing).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(await screen.findByText('Who can open this?')).toBeVisible();
        expect(cleanForSharing).not.toHaveBeenCalled();
        expect(share).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        // Asked afresh each time: not to be confirmed until it answered.
        const replace = await screen.findByRole('button', { name: 'Replace and delete' });
        await vi.waitFor(() => expect(replace).toBeEnabled());
        fireEvent.click(replace);
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
        expect(cleanForSharing.mock.calls[0]![1]).toMatchObject({ node: photo, mode: 'replace' });
        // The same file, now its cleaned version.
        expect(share.mock.calls[0]![0]).toMatchObject({
            id: photo.id,
            currentVersion: { id: 'v-clean' },
        });
        expect(share.mock.calls[0]![3]).toMatchObject({ versionId: 'v-clean' });
        // On top of the version the sheet opened, never one a refresh brought in.
        expect(cleanForSharing.mock.calls[0]![1].startedFrom).toBe('v-original');
    });

    test('replacing hands on the count its question opened with, whatever is saved while it is up', async () => {
        const { client } = open(photo, vi.fn(), appQueryClient());
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        fireEvent.click(screen.getByRole('radio', { name: 'Replace and delete the original' }));
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        const replace = await screen.findByRole('button', { name: 'Replace and delete' });
        await vi.waitFor(() => expect(replace).toBeEnabled());
        // Somebody saves, and every open question is told to ask again.
        historyNow.mockResolvedValue({
            currentVersionId: 'v-theirs',
            versionChanges: 5,
            alone: false,
        });
        await act(async () => {
            await client.invalidateQueries();
            // Told to the page a moment after.
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        fireEvent.click(replace);
        await vi.waitFor(() => expect(cleanForSharing).toHaveBeenCalledTimes(1));
        expect(cleanForSharing.mock.calls[0]![1]).toMatchObject({ mode: 'replace', counted: 4 });
    });

    test.each([
        ['fails', () => Promise.reject(new Error('No network.'))],
        ['doesn’t tell this account of every version', () => Promise.resolve(null)],
    ])('a count that %s replaces nothing until it is asked again', async (_, answer) => {
        historyNow.mockImplementationOnce(answer);
        // As the app asks: a second try of its own would count later than the question opened.
        open(photo, vi.fn(), appQueryClient());
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        fireEvent.click(screen.getByRole('radio', { name: 'Replace and delete the original' }));
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        expect(await screen.findByText('Couldn’t check its earlier versions.')).toBeVisible();
        const replace = () => screen.getByRole('button', { name: 'Replace and delete' });
        expect(replace()).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        await vi.waitFor(() => expect(replace()).toBeEnabled());
        expect(screen.queryByText('Couldn’t check its earlier versions.')).toBeNull();
        expect(cleanForSharing).not.toHaveBeenCalled();
        fireEvent.click(replace());
        await vi.waitFor(() => expect(cleanForSharing).toHaveBeenCalledTimes(1));
        expect(cleanForSharing.mock.calls[0]![1]).toMatchObject({ mode: 'replace', counted: 4 });
    });

    test('the question waits for who has it, and says so when that can’t be told', async () => {
        let answer: (value: unknown[]) => void = () => {};
        links.mockReturnValue(new Promise((resolve) => (answer = resolve)));
        open(photo);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        fireEvent.click(screen.getByRole('radio', { name: 'Replace and delete the original' }));
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        expect(await screen.findByText(/Checking who could already have it/)).toBeVisible();
        // Not to be confirmed on an unanswered lookup taken for "nobody".
        expect(screen.getByRole('button', { name: 'Replace and delete' })).toBeDisabled();
        answer([]);
        await vi.waitFor(() =>
            expect(screen.getByRole('button', { name: 'Replace and delete' })).toBeEnabled(),
        );
    });

    test('a lookup that fails is said, never read as nobody', async () => {
        links.mockRejectedValue(new Error('No network.'));
        open(photo);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        fireEvent.click(screen.getByRole('radio', { name: 'Replace and delete the original' }));
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        expect(
            await screen.findByText(
                /HushOS couldn’t check who else could already have it/,
                undefined,
                {
                    timeout: 5000,
                },
            ),
        ).toBeVisible();
    });

    test('the question in My files counts only answers from when it was asked too', async () => {
        // Read a moment ago: shared with nobody. From this person's phone, the folder has been since.
        const client = new QueryClient({
            defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
        });
        client.setQueryData(['drive', 'mine'], { shares: [], links: [] });
        let answer!: (value: unknown) => void;
        mine.mockReset().mockReturnValue(new Promise((resolve) => (answer = resolve)));
        render(
            <QueryClientProvider client={client}>
                <ShareDialog node={photo} open onOpenChange={vi.fn()} />
            </QueryClientProvider>,
        );
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        fireEvent.click(screen.getByRole('radio', { name: 'Replace and delete the original' }));
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        const question = await screen.findByText(/deleted for good/);
        await vi.waitFor(() => expect(mine).toHaveBeenCalled());
        expect(question).toHaveTextContent('Checking who could already have it.');
        expect(screen.getByRole('button', { name: 'Replace and delete' })).toBeDisabled();
        answer({
            shares: [{ node: { id: 'holiday' }, grantee: { id: 'p2', name: 'Priya Nair' } }],
            links: [],
        });
        await vi.waitFor(() =>
            expect(question).toHaveTextContent('Priya Nair could already have opened or kept it.'),
        );
    });

    test('closing the sheet while a contact is looked up: nothing is cleaned or shared after', async () => {
        let found: (value: unknown) => void = () => {};
        granteeKeys.mockReturnValueOnce(new Promise((resolve) => (found = resolve)));
        const view = open(photo);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        await vi.waitFor(() => expect(granteeKeys).toHaveBeenCalledTimes(1));
        view.unmount();
        found({ userId: SAM, encryptionPublicKey: 'x', kemPublicKey: 'k' });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(cleanForSharing).not.toHaveBeenCalled();
        expect(share).not.toHaveBeenCalled();
    });

    test('the choice is the one pressed: it can’t be changed while the act waits', async () => {
        let found: (value: unknown) => void = () => {};
        granteeKeys.mockReturnValueOnce(new Promise((resolve) => (found = resolve)));
        open(photo);
        const box = await screen.findByRole('checkbox', {
            name: 'Remove location and camera details',
        });
        fireEvent.click(box);
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        await vi.waitFor(() => expect(granteeKeys).toHaveBeenCalledTimes(1));
        // Waiting on the contact: neither the option nor the choice under it can change now.
        expect(box).toHaveAttribute('data-disabled');
        expect(
            screen.getByRole('radio', { name: 'Replace and delete the original' }),
        ).toHaveAttribute('data-disabled');
        found({ userId: SAM, encryptionPublicKey: 'x', kemPublicKey: 'k' });
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
        expect(cleanForSharing.mock.calls[0]![1]).toMatchObject({ mode: 'copy' });
    });

    test('a failed share whose copy may still be there says so', async () => {
        share.mockRejectedValueOnce(new Error('No network.'));
        cleaned.remove.mockResolvedValueOnce('left');
        open(photo);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'No network. “IMG_0001 (cleaned).jpg” is still in the folder.',
        );
    });

    test('closing the sheet once the copy is made stops the share before it is sent', async () => {
        // As the client does: the stop is asked last thing before the request goes out.
        let bound: Bound | undefined;
        let sending!: () => void;
        share.mockImplementationOnce(async (...args: unknown[]) => {
            bound = args[3] as Bound;
            await new Promise<void>((resolve) => {
                sending = resolve;
            });
            bound.signal!.throwIfAborted();
            return MADE;
        });
        const view = open(photo);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
        expect(bound?.signal?.aborted).toBe(false);
        view.unmount();
        expect(bound!.signal!.aborted).toBe(true);
        sending();
        // Nothing was granted, so the copy goes, and nothing is said to a closed sheet.
        await vi.waitFor(() => expect(cleaned.remove).toHaveBeenCalledTimes(1));
    });

    test('closing the sheet after Share for the photo itself lets the share go ahead, as it always has', async () => {
        // Only an act that cleans is stopped by closing: a share of the item as it is, once
        // pressed, is made (e2e editing-access closes the sheet right after pressing Share).
        let bound: Bound | undefined;
        let sending!: () => void;
        share.mockImplementationOnce(async (...args: unknown[]) => {
            bound = args[3] as Bound;
            await new Promise<void>((resolve) => {
                sending = resolve;
            });
            bound.signal?.throwIfAborted();
            return MADE;
        });
        const view = open(photo);
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
        view.unmount();
        expect(bound!.signal?.aborted ?? false).toBe(false);
        sending();
        await expect(share.mock.results[0]!.value).resolves.toEqual(MADE);
        expect(cleanForSharing).not.toHaveBeenCalled();
    });

    test('a share made whose note in the settings failed keeps the copy, and says so', async () => {
        const { GrantUnrecordedError } = await import('@hushos/drive/client');
        const { toast } = await import('@/components/ui/toast');
        const said = vi.spyOn(toast, 'add');
        share.mockRejectedValueOnce(
            new GrantUnrecordedError({ share: MADE.share }, new Error('Settings are locked.')),
        );
        open(photo);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        expect(await screen.findByText('IMG_0001 (cleaned).jpg')).toBeVisible();
        expect(cleaned.remove).not.toHaveBeenCalled();
        await vi.waitFor(() =>
            expect(said).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'error',
                    title: 'Couldn’t note it in your settings',
                }),
            ),
        );
        said.mockRestore();
    });

    test('a link made whose note in the settings failed keeps the copy and its address', async () => {
        const { GrantUnrecordedError } = await import('@hushos/drive/client');
        createLink.mockRejectedValueOnce(
            new GrantUnrecordedError(
                {
                    link: { ...LINK_BASE, id: 'link-of-copy', nodeId: copy.id },
                    token: 't',
                    secret: 's',
                },
                new Error('Settings are locked.'),
            ),
        );
        open(photo);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        fireEvent.click(await screen.findByRole('button', { name: /New link/ }));
        expect(await screen.findByText('IMG_0001 (cleaned).jpg')).toBeVisible();
        expect(cleaned.remove).not.toHaveBeenCalled();
        // The sheet becomes the copy's, its link listed as made.
        expect(await screen.findByText('IMG_0001 (cleaned).jpg')).toBeVisible();
    });

    test('a HEIC is shared as a cleaned JPEG copy; replacing isn’t offered', async () => {
        open(heic);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        expect(screen.queryByRole('radio')).toBeNull();
        expect(
            screen.getByText(/“IMG_0002 \(cleaned\)\.jpg”, saved beside the original/),
        ).toBeVisible();
    });
});

/*
 * The same option for a family folder's photo (docs/editing-design.md, "As built: cleaned share
 * copies"): the photo is the family's, so the question before a replacement names the family and
 * whoever any member shared it with, which this person's own sharing knows nothing of.
 */
describe('Remove location and camera details in a family folder', () => {
    const familyPhoto = { ...photo, workspaceId: FAMILY_WS } as DriveNode;
    const priya = { id: 's-priya', role: 'viewer', grantee: { id: 'p2', name: 'Priya Nair' } };
    const checkbox = () =>
        screen.findByRole('checkbox', { name: 'Remove location and camera details' });
    beforeEach(() => {
        share.mockReset().mockResolvedValue(MADE);
        createLink.mockClear();
        granteeKeys
            .mockReset()
            .mockResolvedValue({ userId: SAM, encryptionPublicKey: 'x', kemPublicKey: 'k' });
        links.mockReset().mockResolvedValue([]);
        nodeShares.mockReset().mockResolvedValue([]);
        // This person has shared nothing: what others in the family shared is not here.
        mine.mockReset().mockResolvedValue({ shares: [], links: [] });
        familyAccess.mockReset().mockReturnValue({ writable: true, waiting: false });
        cleanForSharing.mockClear();
        cleaned.remove.mockReset().mockResolvedValue('gone');
        mayShareNow.mockReset().mockResolvedValue(true);
    });
    async function pressShare() {
        const field = await screen.findByRole('combobox', { name: 'Add people' });
        fireEvent.pointerDown(field);
        fireEvent.click(await screen.findByRole('option', { name: /Sam Okafor/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    }
    async function askToReplace() {
        open(familyPhoto);
        fireEvent.click(await checkbox());
        fireEvent.click(
            await screen.findByRole('radio', { name: 'Replace and delete the original' }),
        );
        await pressShare();
        return screen.findByText(/deleted for good/);
    }

    test('a photo somebody else had a part in is only copied: its original isn’t theirs to delete', async () => {
        versionsNow.mockResolvedValueOnce([{ mayDelete: true }, { mayDelete: false }]);
        open(familyPhoto);
        fireEvent.click(await checkbox());
        expect(await screen.findByText(/^You share a copy/)).toBeVisible();
        await vi.waitFor(() => expect(versionsNow).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.queryByRole('radio')).toBeNull();
        await pressShare();
        await vi.waitFor(() => expect(cleanForSharing).toHaveBeenCalledTimes(1));
        expect(cleanForSharing.mock.calls[0]![1]).toMatchObject({ mode: 'copy' });
    });

    test('what an earlier opening was told never offers Replace in this one', async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const sheet = () =>
            render(
                <QueryClientProvider client={client}>
                    <ShareDialog node={familyPhoto} open onOpenChange={vi.fn()} />
                </QueryClientProvider>,
            );
        const first = sheet();
        fireEvent.click(await checkbox());
        await screen.findByRole('radio', { name: 'Replace and delete the original' });
        first.unmount();

        // Asked again, with no answer: not known, so not offered.
        versionsNow.mockClear().mockRejectedValueOnce(new Error('No network.'));
        sheet();
        fireEvent.click(await checkbox());
        expect(screen.queryByRole('radio')).toBeNull();
        await vi.waitFor(() => expect(versionsNow).toHaveBeenCalledTimes(1));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.queryByRole('radio')).toBeNull();
        expect(await screen.findByText(/^You share a copy/)).toBeVisible();
    });

    test('replacing names the family first, then who another member shared it or a folder above it with', async () => {
        // Shared by someone else in the family, on the folder the photo is in; a link at the top.
        nodeShares.mockImplementation(async (at) => (at.id === 'holiday' ? [priya] : []));
        links.mockImplementation(async (at) =>
            at?.id === 'root' ? [{ ...LINK_BASE, nodeId: 'root' }] : [],
        );
        const question = await askToReplace();
        await vi.waitFor(() =>
            expect(question).toHaveTextContent(
                'Everyone in Okafor family, Priya Nair and anyone with a link could already have opened or kept it.',
            ),
        );
        expect(question).not.toHaveTextContent('couldn’t check');
    });

    test('what couldn’t be read is said, and the family is still named', async () => {
        nodeShares.mockImplementation(async (at) => {
            if (at.id === 'holiday') throw new Error('No network.');
            return [];
        });
        const question = await askToReplace();
        await vi.waitFor(() =>
            expect(question).toHaveTextContent(
                'HushOS couldn’t check who else could already have it. Everyone in Okafor family could already have opened or kept it.',
            ),
        );
    });

    test('the default makes a copy without asking who has the original, and shares that', async () => {
        open(familyPhoto);
        fireEvent.click(await checkbox());
        await pressShare();
        expect(await screen.findByText('IMG_0001 (cleaned).jpg')).toBeVisible();
        expect(cleaned.remove).not.toHaveBeenCalled();
        expect(cleanForSharing.mock.calls[0]![1]).toMatchObject({ mode: 'copy' });
        expect(share.mock.calls[0]![0]).toBe(copy);
        expect(share.mock.calls[0]![3]).toMatchObject({ versionId: 'v-copy' });
        expect(screen.queryByText(/could already have opened or kept it/)).toBeNull();
    });

    test('a copy that was shared but not listed is kept: it opens now, and sharing it again fixes it', async () => {
        share.mockResolvedValue({ ...MADE, listed: false });
        open(familyPhoto);
        fireEvent.click(await checkbox());
        await pressShare();
        expect(await screen.findByText('IMG_0001 (cleaned).jpg')).toBeVisible();
        expect(cleaned.remove).not.toHaveBeenCalled();
    });

    test('withdrawn while it is on, Share still never sends the photo as it is', async () => {
        const view = open(familyPhoto);
        fireEvent.click(await checkbox());
        // A key change reaches the folder while the sheet is open.
        familyAccess.mockReturnValue({ writable: true, waiting: true });
        await pressShare();
        await vi.waitFor(() => expect(cleanForSharing).toHaveBeenCalledTimes(1));
        expect(await screen.findByText('IMG_0001 (cleaned).jpg')).toBeVisible();
        expect(cleaned.remove).not.toHaveBeenCalled();
        for (const [target] of share.mock.calls) expect(target).not.toMatchObject({ id: photo.id });
        view.unmount();
    });

    test('is not offered where nothing may be saved beside the photo', async () => {
        for (const access of [
            { writable: false, waiting: false },
            { writable: true, waiting: true },
        ]) {
            familyAccess.mockReturnValue(access);
            const view = open(familyPhoto);
            expect(await screen.findByText('Who can open this?')).toBeVisible();
            expect(
                screen.queryByRole('checkbox', { name: 'Remove location and camera details' }),
            ).toBeNull();
            view.unmount();
        }
    });
});

/*
 * What becomes of the cleaned copy, and of the photo, whatever happens to the sheet or the server: a
 * share that was made never loses its file, one that wasn't leaves nothing that is still only the
 * maker's, and the photo itself is never sent for a copy that was asked for.
 */
describe('a cleaned copy whose share didn’t go as asked', () => {
    const familyPhoto = { ...photo, workspaceId: FAMILY_WS } as DriveNode;
    const option = { name: 'Remove location and camera details' };
    beforeEach(() => {
        share.mockReset().mockResolvedValue(MADE);
        createLink.mockClear();
        granteeKeys
            .mockReset()
            .mockResolvedValue({ userId: SAM, encryptionPublicKey: 'x', kemPublicKey: 'k' });
        links.mockReset().mockResolvedValue([]);
        nodeShares.mockReset().mockResolvedValue([]);
        mine.mockReset().mockResolvedValue({ shares: [], links: [] });
        familyAccess.mockReset().mockReturnValue({ writable: true, waiting: false });
        cleanForSharing.mockClear();
        cleaned.remove.mockReset().mockResolvedValue('gone');
        mayShareNow.mockReset().mockResolvedValue(true);
    });
    async function pickSam() {
        const field = await screen.findByRole('combobox', { name: 'Add people' });
        fireEvent.pointerDown(field);
        fireEvent.click(await screen.findByRole('option', { name: /Sam Okafor/ }));
    }
    async function shareCleaned(node: DriveNode = photo) {
        const view = open(node);
        fireEvent.click(await screen.findByRole('checkbox', option));
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        return view;
    }
    /* The request goes out, then answers as told. */
    const answer = (outcome: () => Promise<typeof MADE>) =>
        share.mockImplementationOnce(async (...args: unknown[]) => {
            (args[3] as Bound).onSend?.();
            return outcome();
        });

    test('closing the sheet once the share went out keeps the copy: its answer decides', async () => {
        let made!: () => void;
        answer(() => new Promise((resolve) => (made = () => resolve(MADE))));
        const view = await shareCleaned(familyPhoto);
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
        view.unmount();
        made();
        await vi.waitFor(() => expect(share.mock.results[0]!.type).toBe('return'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(cleaned.remove).not.toHaveBeenCalled();
    });

    describe('with the sheet closed meanwhile', () => {
        async function noticed() {
            const { toast } = await import('@/components/ui/toast');
            return vi.spyOn(toast, 'add');
        }
        const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

        test('an answer that never came is said as a notice that stays, unless they signed out', async () => {
            const said = await noticed();
            for (const signedIn of [true, false]) {
                said.mockClear();
                share.mockClear();
                session.signedIn = true;
                let lose!: () => void;
                answer(
                    () =>
                        new Promise((_, reject) => {
                            lose = () => reject(new TypeError('Failed to fetch'));
                        }),
                );
                const view = await shareCleaned();
                await vi.waitFor(() => expect(lose).toBeDefined());
                view.unmount();
                session.signedIn = signedIn;
                lose();
                await settled();
                expect(said.mock.calls.map(([notice]) => notice)).toEqual(
                    signedIn
                        ? [
                              {
                                  type: 'warning',
                                  title: '“IMG_0001 (cleaned).jpg” may have been shared, so it was kept. Check who can open it.',
                                  timeout: 0,
                              },
                          ]
                        : [],
                );
            }
            session.signedIn = true;
            said.mockRestore();
        });

        test('a link’s copy left behind is said in the same notice', async () => {
            const said = await noticed();
            let lose!: () => void;
            createLink.mockImplementationOnce(async (_node, _input, bound) => {
                bound!.onSend!();
                await new Promise((_, reject) => {
                    lose = () => reject(new TypeError('Failed to fetch'));
                });
                throw new Error('unreachable');
            });
            const view = open(photo);
            fireEvent.click(await screen.findByRole('checkbox', option));
            fireEvent.click(await screen.findByRole('button', { name: /New link/ }));
            await vi.waitFor(() => expect(lose).toBeDefined());
            view.unmount();
            lose();
            await settled();
            expect(said.mock.calls.map(([notice]) => notice)).toEqual([
                {
                    type: 'warning',
                    title: '“IMG_0001 (cleaned).jpg” may have been shared, so it was kept. Check who can open it.',
                    timeout: 0,
                },
            ]);
            said.mockRestore();
        });

        test('a copy that couldn’t be taken back is said; one that went says nothing', async () => {
            const said = await noticed();
            for (const left of [true, false]) {
                said.mockClear();
                let sending!: () => void;
                share.mockImplementationOnce(async (...args: unknown[]) => {
                    await new Promise<void>((resolve) => (sending = resolve));
                    (args[3] as Bound).signal!.throwIfAborted();
                    return MADE;
                });
                cleaned.remove.mockResolvedValueOnce(left ? 'left' : 'gone');
                const view = await shareCleaned();
                await vi.waitFor(() => expect(sending).toBeDefined());
                view.unmount();
                sending();
                await settled();
                expect(said.mock.calls.map(([notice]) => notice.title)).toEqual(
                    left ? ['“IMG_0001 (cleaned).jpg” is still in the folder.'] : [],
                );
            }
            said.mockRestore();
        });
    });

    test.each([
        ['in My files', photo, /couldn’t check who else could already have it\.$/],
        [
            'in a family folder',
            familyPhoto,
            /couldn’t check who else could already have it\. Everyone in Okafor family could already have opened or kept it\.$/,
        ],
    ])('%s, a lookup that fails names nobody from an older answer', async (_where, node, words) => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        // Read by Info a while ago. Priya has been taken off since, and now nothing answers.
        const priya = { id: 's', role: 'viewer', grantee: { id: 'p2', name: 'Priya Nair' } };
        client.setQueryData(['drive', 'shares', photo.id], [priya]);
        client.setQueryData(['drive', 'links', photo.id], [LINK]);
        client.setQueryData(['drive', 'mine'], {
            shares: [{ node: { id: 'holiday' }, grantee: { id: 'p3', name: 'Noor Haddad' } }],
            links: [],
        });
        const down = new Error('No network.');
        nodeShares.mockRejectedValue(down);
        links.mockRejectedValue(down);
        mine.mockRejectedValue(down);
        render(
            <QueryClientProvider client={client}>
                <ShareDialog node={node} open onOpenChange={vi.fn()} />
            </QueryClientProvider>,
        );
        fireEvent.click(await screen.findByRole('checkbox', option));
        fireEvent.click(
            await screen.findByRole('radio', { name: 'Replace and delete the original' }),
        );
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        const question = await screen.findByText(/deleted for good/);
        await vi.waitFor(() => expect(question).toHaveTextContent(words));
    });

    test('an answer that never says whether it was shared keeps the copy, and says so', async () => {
        answer(() => Promise.reject(new TypeError('Failed to fetch')));
        await shareCleaned();
        expect(await screen.findByRole('alert')).toHaveTextContent(
            '“IMG_0001 (cleaned).jpg” may have been shared, so it was kept. Check who can open it.',
        );
        expect(cleaned.remove).not.toHaveBeenCalled();
    });

    test('a share the server refused takes the copy back, unless someone changed it since', async () => {
        const refused = () => Promise.reject(new DriveApiError('Changed since.', 'stale', 409));
        answer(refused);
        const view = await shareCleaned();
        expect(await screen.findByRole('alert')).toHaveTextContent(/^Changed since\.$/);
        expect(cleaned.remove).toHaveBeenCalledTimes(1);
        view.unmount();
        cleaned.remove.mockResolvedValueOnce('changed');
        answer(refused);
        await shareCleaned();
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Changed since. “IMG_0001 (cleaned).jpg” was changed or shared meanwhile, so it was kept.',
        );
    });

    test('a photo renamed under the sheet until nothing says it is one is never shared as it is', async () => {
        // Its type is "some bytes": only its name said JPEG.
        const generic = {
            ...photo,
            metadata: { mime: 'application/octet-stream' },
        } as unknown as DriveNode;
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const sheet = (node: DriveNode) => (
            <QueryClientProvider client={client}>
                <ShareDialog node={node} open onOpenChange={vi.fn()} />
            </QueryClientProvider>
        );
        const view = render(sheet(generic));
        fireEvent.click(await screen.findByRole('checkbox', option));
        // Someone else in the folder renames it while the sheet is open.
        view.rerender(sheet({ ...generic, name: 'IMG_0001' } as DriveNode));
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Nothing was shared: “IMG_0001” can’t be cleaned now. Turn the option off to share it with its details.',
        );
        fireEvent.click(screen.getByRole('button', { name: /New link/ }));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(share).not.toHaveBeenCalled();
        expect(createLink).not.toHaveBeenCalled();
        expect(cleanForSharing).not.toHaveBeenCalled();
        // Only switching it off shares the photo as it is.
        fireEvent.click(screen.getByRole('checkbox', option));
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    });

    test('nothing is made or deleted once the family no longer lets this person share', async () => {
        mayShareNow.mockResolvedValue(false);
        const view = await shareCleaned(familyPhoto);
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Your family’s managers haven’t turned on sharing for you.',
        );
        view.unmount();
        // The same at the question before a replacement.
        open(familyPhoto);
        fireEvent.click(await screen.findByRole('checkbox', option));
        fireEvent.click(
            await screen.findByRole('radio', { name: 'Replace and delete the original' }),
        );
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        const replace = await screen.findByRole('button', { name: 'Replace and delete' });
        await vi.waitFor(() => expect(replace).toBeEnabled());
        fireEvent.click(replace);
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Your family’s managers haven’t turned on sharing for you.',
        );
        expect(cleanForSharing).not.toHaveBeenCalled();
        expect(share).not.toHaveBeenCalled();
    });

    test('the question before a replacement counts only answers from when it was asked', async () => {
        // Read a moment ago, by Info say: nobody. Another member has shared the folder since.
        const client = new QueryClient({
            defaultOptions: { queries: { retry: false, staleTime: 15_000 } },
        });
        client.setQueryData(['drive', 'shares', 'holiday'], []);
        client.setQueryData(['drive', 'links', 'holiday'], []);
        let shared!: (value: unknown[]) => void;
        nodeShares.mockImplementation((at) =>
            at.id === 'holiday'
                ? new Promise((resolve) => (shared = resolve))
                : Promise.resolve([]),
        );
        render(
            <QueryClientProvider client={client}>
                <ShareDialog node={familyPhoto} open onOpenChange={vi.fn()} />
            </QueryClientProvider>,
        );
        fireEvent.click(await screen.findByRole('checkbox', option));
        fireEvent.click(
            await screen.findByRole('radio', { name: 'Replace and delete the original' }),
        );
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        const question = await screen.findByText(/deleted for good/);
        await vi.waitFor(() => expect(shared).toBeDefined());
        expect(question).toHaveTextContent('Checking who could already have it.');
        expect(screen.getByRole('button', { name: 'Replace and delete' })).toBeDisabled();
        shared([{ id: 's', role: 'viewer', grantee: { id: 'p2', name: 'Priya Nair' } }]);
        await vi.waitFor(() =>
            expect(question).toHaveTextContent(
                'Everyone in Okafor family and Priya Nair could already have opened or kept it.',
            ),
        );
    });
});

/* Links that let people add files (docs/editable-links-design.md 7 and 8), on a server that has them. */
describe('links that let people add files', () => {
    const inbox = {
        ...item,
        id: 'inbox',
        name: 'Holiday',
        kind: 'folder',
        workspaceId: 'w1',
        currentVersion: null,
    } as unknown as DriveNode;
    const theirs = { ...inbox, workspaceId: FAMILY_WS } as DriveNode;
    const GB = 1024n ** 3n;
    const entry = (generation = 1, more = {}) => ({
        id: 'add-1',
        nodeId: 'inbox',
        madeById: 'me',
        hasPassword: false,
        spaceLimit: GB.toString(),
        expiresAt: '2027-01-22T00:00:00.000Z',
        useCount: 0,
        lastUsedAt: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        maker: { generation, salt: '', title: '', record: '', waiting: 0, files: 0, bytes: '0' },
        ...more,
    });
    const told = (waiting: number, waitingUntil: string) => ({
        linkId: 'add-1',
        madeById: 'me',
        endedAt: null,
        files: 0,
        changed: 0,
        waiting,
        waitingUntil,
    });
    const newLink = () => screen.findByRole('button', { name: 'New link' });
    const menu = async (user: ReturnType<typeof userEvent.setup>, choice: string) => {
        await user.click(await screen.findByRole('button', { name: 'More for this link' }));
        await user.click(await screen.findByRole('menuitem', { name: choice }));
    };
    beforeEach(() => {
        said.mockReset().mockResolvedValue(null);
        links.mockReset().mockResolvedValue([]);
        capabilities.mockReset().mockResolvedValue({ addLinks: true });
        storage.mockReset().mockResolvedValue({ quotaBytes: (50n * GB).toString(), pool: null });
        addLinks.mockReset().mockResolvedValue({ links: [], undo: [] });
        for (const call of [createLink, createAddLink, updateAddLink, undoAddLink, stopAddLink])
            call.mockClear();
    });
    afterEach(() => {
        known.family = true;
        capabilities.mockReset().mockResolvedValue({ addLinks: false });
    });

    test('no link is made until the server has said which it has: it would be one to view', async () => {
        let answer!: (at: { addLinks: boolean }) => void;
        capabilities
            .mockRejectedValueOnce(new Error('offline'))
            .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
        const user = userEvent.setup();
        open(inbox);
        const failed = await screen.findByText('Couldn’t check which links this folder can have.');
        const button = await newLink();
        expect(button).toBeDisabled();
        fireEvent.click(button);
        // Asked again, and still on its way.
        await user.click(within(failed.parentElement!).getByRole('button', { name: 'Try again' }));
        await vi.waitFor(() => expect(capabilities).toHaveBeenCalledTimes(2));
        expect(await newLink()).toBeDisabled();
        fireEvent.click(await newLink());
        expect(createLink).not.toHaveBeenCalled();
        await act(async () => answer({ addLinks: true }));
        await vi.waitFor(async () => expect(await newLink()).toBeEnabled());
        await user.click(await newLink());
        expect(await screen.findByRole('radio', { name: 'Can add files' })).toBeVisible();
        expect(createLink).not.toHaveBeenCalled();
    });

    test('undoing is asked with what waits at that moment, and sent as what was told', async () => {
        // Nothing had come as the sheet opened.
        addLinks.mockResolvedValue({ links: [entry()], undo: [] });
        const user = userEvent.setup();
        open(inbox);
        await screen.findByRole('button', { name: 'More for this link' });
        let answer!: (at: unknown) => void;
        addLinks.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
        await menu(user, 'Turn off link');
        const both = await screen.findByRole('button', { name: 'Turn off and undo' });
        expect(both).toBeDisabled();
        await act(async () =>
            answer({ links: [entry()], undo: [told(2, '2026-12-23T10:00:00Z')] }),
        );
        expect(await screen.findByText(/Undo deletes 2 files not added yet\./)).toBeVisible();
        await user.click(await screen.findByRole('button', { name: 'Turn off and undo' }));
        expect(undoAddLink).toHaveBeenCalledWith('w1', 'add-1', '2026-12-23T10:00:00Z');
    });

    test('a change refused as out of date is sent again against the link as it is now', async () => {
        addLinks.mockResolvedValue({ links: [entry()], undo: [] });
        const user = userEvent.setup();
        open(inbox);
        await menu(user, 'Change link');
        // Nothing changed, nothing to send.
        expect(await screen.findByRole('button', { name: 'Save' })).toBeDisabled();
        const title = screen.getByRole('textbox', { name: 'Title (optional)' });
        await user.clear(title);
        await user.type(title, 'Lake');
        // Another device gave it a password meanwhile.
        const now = entry(2, { hasPassword: true });
        addLinks.mockResolvedValue({ links: [now], undo: [] });
        updateAddLink.mockRejectedValueOnce(new Error('It changed on another device.'));
        await user.click(screen.getByRole('button', { name: 'Save' }));
        expect(await screen.findByRole('checkbox', { name: 'Remove the password' })).toBeVisible();
        expect(title).toHaveValue('Lake');
        await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
        await user.click(screen.getByRole('button', { name: 'Save' }));
        await vi.waitFor(() => expect(updateAddLink).toHaveBeenCalledTimes(2));
        expect(updateAddLink.mock.calls[1]!.slice(1)).toEqual([
            now,
            expect.objectContaining({ title: 'Lake', password: undefined }),
        ]);
    });

    test('a request that ends late closes only its own step', async () => {
        const user = userEvent.setup();
        addLinks.mockResolvedValue({ links: [entry()], undo: [] });
        open(inbox);
        await vi.waitFor(async () => expect(await newLink()).toBeEnabled());
        await user.click(await newLink());
        await user.click(await screen.findByRole('radio', { name: 'Can add files' }));
        let answer!: (at: { link: { id: string }; token: string; secret: string }) => void;
        createAddLink.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
        await user.click(screen.getByRole('button', { name: 'Make link' }));
        // Closed while it is being made, and another step opened.
        await user.keyboard('{Escape}');
        await menu(user, 'Change link');
        const title = await screen.findByRole('textbox', { name: 'Title (optional)' });
        await user.type(title, '!');
        await act(async () => answer({ link: { id: 'made' }, token: 't', secret: 's' }));
        expect(screen.getByRole('textbox', { name: 'Title (optional)' })).toHaveValue(
            'Photos from the lake!',
        );

        // So does a change that ends late, under the question it was closed for.
        let saved!: (at: object) => void;
        updateAddLink.mockReturnValueOnce(new Promise((resolve) => (saved = resolve)));
        await user.click(screen.getByRole('button', { name: 'Save' }));
        await user.keyboard('{Escape}');
        await menu(user, 'Turn off link');
        await screen.findByText('Turn off this link?');
        await act(async () => saved({}));
        expect(screen.getByText('Turn off this link?')).toBeVisible();
    });

    test('two that read the same, made in one minute too, have a number each, in the row and in the question', async () => {
        const at = (id: string, createdAt: string) => entry(1, { id, createdAt });
        addLinks.mockResolvedValue({
            links: [
                at('add-2', '2026-12-01T14:08:40.000Z'),
                at('add-1', '2026-12-01T14:08:20.000Z'),
            ],
            undo: [],
        });
        const user = userEvent.setup();
        open(inbox);
        // The first made is the first, in whatever order the server lists them.
        const rows = await screen.findAllByText(/can add files · made today, 14:08/);
        expect(rows.map((row) => /^Link \d/.exec(row.textContent ?? '')?.[0])).toEqual([
            'Link 2',
            'Link 1',
        ]);
        await user.click(
            (await screen.findAllByRole('button', { name: 'More for this link' }))[0]!,
        );
        await user.click(await screen.findByRole('menuitem', { name: 'Turn off link' }));
        expect(
            await screen.findByText(
                /with “Photos from the lake”, link 2, made today, 14:08, any more/,
            ),
        ).toBeVisible();
        await user.click(await screen.findByRole('button', { name: 'Turn off link' }));
        await stopsOnceIn(stopAddLink, ['w1', 'add-2']);
    });

    test('opened where no family is shown around it, a manager is told whose a link is and may turn it off', async () => {
        addLinks.mockResolvedValue({
            links: [entry(1, { madeById: 'ana', maker: null })],
            undo: [],
        });
        const member = (roles: string[]) => ({
            members: [
                { userId: 'me', name: 'Maya', state: 'active', roles },
                { userId: 'ana', name: 'Ana Ruiz', state: 'active', roles: [] },
            ],
        });
        family.mockResolvedValue(member([]));
        const { unmount } = open(theirs);
        expect(await screen.findByText(/made by Ana Ruiz/i)).toBeVisible();
        expect(screen.queryByRole('button', { name: 'More for this link' })).toBeNull();
        unmount();
        family.mockResolvedValue(member(['members']));
        open(theirs);
        await menu(userEvent.setup(), 'Turn off link');
        expect(await screen.findByText(/with the link made by Ana Ruiz any more/)).toBeVisible();
    });

    test('opened before the family is known here, it says whose a link is and offers the rest once it is', async () => {
        known.family = false;
        addLinks.mockResolvedValue({
            links: [entry(1, { madeById: 'ana', maker: null })],
            undo: [],
        });
        family.mockResolvedValue({
            members: [
                { userId: 'me', name: 'Maya', state: 'active', roles: ['members'] },
                { userId: 'ana', name: 'Ana Ruiz', state: 'active', roles: [] },
            ],
        });
        open(theirs);
        expect(await screen.findByText(/made by someone else/i)).toBeVisible();
        expect(screen.queryByRole('button', { name: 'More for this link' })).toBeNull();
        act(familyKnown);
        expect(await screen.findByText(/made by Ana Ruiz/i)).toBeVisible();
        await menu(userEvent.setup(), 'Turn off link');
        expect(await screen.findByText('Turn off this link?')).toBeVisible();
    });

    test('nothing is undone in a family’s folder before the family is known here', async () => {
        known.family = false;
        addLinks.mockResolvedValue({ links: [entry()], undo: [told(2, '2026-12-23T10:00:00Z')] });
        const user = userEvent.setup();
        open(theirs);
        await menu(user, 'Turn off link');
        expect(await screen.findByText(/HushOS is still checking this family\./)).toBeVisible();
        const both = screen.getByRole('button', { name: 'Turn off and undo' });
        expect(both).toBeDisabled();
        act(familyKnown);
        expect(both).toBeEnabled();
        expect(screen.queryByText(/still checking this family/)).toBeNull();
        await user.click(both);
        expect(undoAddLink).toHaveBeenCalledTimes(1);
    });

    test('no link is made in a family’s folder before the family is known here', async () => {
        known.family = false;
        const user = userEvent.setup();
        open(theirs);
        const make = async (kind: 'Can view' | 'Can add files') => {
            await vi.waitFor(async () => expect(await newLink()).toBeEnabled());
            await user.click(await newLink());
            await user.click(await screen.findByRole('radio', { name: kind }));
            await user.click(screen.getByRole('button', { name: 'Make link' }));
        };
        await make('Can view');
        await make('Can add files');
        expect(await screen.findByText(/HushOS is still checking this family\./)).toBeVisible();
        expect(createLink).not.toHaveBeenCalled();
        expect(createAddLink).not.toHaveBeenCalled();
        act(familyKnown);
        await user.click(screen.getByRole('button', { name: 'Make link' }));
        await vi.waitFor(() => expect(createAddLink).toHaveBeenCalledTimes(1));
        await make('Can view');
        await vi.waitFor(() => expect(createLink).toHaveBeenCalledTimes(1));
    });

    test('no link is made once the family refuses changes, before it is asked for or while it is made', async () => {
        onTestFinished(() => void (known.refused = null));
        const user = userEvent.setup();
        open(theirs);
        await vi.waitFor(async () => expect(await newLink()).toBeEnabled());
        await user.click(await newLink());
        await user.click(await screen.findByRole('radio', { name: 'Can add files' }));
        known.refused = 'This folder is read-only here.';
        const make = () => user.click(screen.getByRole('button', { name: 'Make link' }));
        await make();
        expect(await screen.findByText('This folder is read-only here.')).toBeVisible();
        expect(createAddLink).not.toHaveBeenCalled();
        known.refused = null;
        createAddLink.mockImplementationOnce(async (_node, _choices, beforeSend) => {
            known.refused = 'The keys of this folder changed.';
            (beforeSend as () => void)();
            throw new Error('It was sent.');
        });
        await make();
        expect(await screen.findByText('The keys of this folder changed.')).toBeVisible();
    });

    test.each(['New link', 'Change link', 'Turn off link'])(
        'switched off meanwhile, an open “%s” gives way to the sheet',
        async (step) => {
            addLinks.mockResolvedValue({ links: [entry()], undo: [] });
            const user = userEvent.setup();
            const { client } = open(inbox);
            await vi.waitFor(async () => expect(await newLink()).toBeEnabled());
            if (step === 'New link') await user.click(await newLink());
            else await menu(user, step);
            await vi.waitFor(() =>
                expect(screen.queryByRole('button', { name: 'New link' })).toBeNull(),
            );
            capabilities.mockResolvedValue({ addLinks: false });
            await act(() => client.refetchQueries({ queryKey: ['capabilities'] }));
            expect(await newLink()).toBeVisible();
            expect(screen.queryByText('Photos from the lake')).toBeNull();
        },
    );

    test('switched off, what was read of them before is neither shown nor in the way', async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const wrapper = ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        );
        addLinks.mockResolvedValue({ links: [entry()], undo: [] });
        const both = (offered: boolean) => ({
            // Spread, so that every part of them is watched.
            here: { ...useFolderAddLinks(inbox, offered) },
            mine: { ...useMyAddLinks(offered) },
        });
        const { result, rerender } = renderHook(({ offered }) => both(offered), {
            wrapper,
            initialProps: { offered: true },
        });
        await vi.waitFor(() => expect(result.current.here.data).toBeDefined());
        addLinks.mockRejectedValue(new Error('gone'));
        await act(() => client.refetchQueries());
        await vi.waitFor(() => expect(result.current.mine.isError).toBe(true));
        rerender({ offered: false });
        for (const list of [result.current.here, result.current.mine])
            expect(list).toMatchObject({ data: undefined, isError: false, isLoading: false });
    });

    test('with the storage not known yet it starts at the small amount, and stays there', async () => {
        let answer!: (at: unknown) => void;
        storage.mockReset().mockReturnValue(new Promise((resolve) => (answer = resolve)));
        const user = userEvent.setup();
        open(inbox);
        await vi.waitFor(async () => expect(await newLink()).toBeEnabled());
        await user.click(await newLink());
        await user.click(await screen.findByRole('radio', { name: 'Can add files' }));
        const space = await screen.findByRole('combobox', { name: 'Space it may use' });
        expect(space).toHaveTextContent('1 GB');
        await act(async () => answer({ quotaBytes: (500n * GB).toString(), pool: null }));
        expect(space).toHaveTextContent('1 GB');
        await user.click(screen.getByRole('button', { name: 'Make link' }));
        await vi.waitFor(() => expect(createAddLink).toHaveBeenCalledTimes(1));
        expect(createAddLink.mock.calls[0]![1]).toMatchObject({ spaceLimit: GB });
    });
});

describe('who could already have it, in words', () => {
    test('a family counts as one name and is never among the others', () => {
        const family = 'Everyone in Okafor family';
        expect(alreadyOpened([], false, family)).toBe(
            'Everyone in Okafor family could already have opened or kept it.',
        );
        expect(alreadyOpened(['Ana', 'Lee', 'Sam'], true, family)).toBe(
            'Everyone in Okafor family, Ana, 2 others and anyone with a link could already have opened or kept it.',
        );
    });
});
