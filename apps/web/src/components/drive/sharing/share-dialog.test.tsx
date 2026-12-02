import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';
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
    metadata: { mime: 'text/markdown' },
    currentVersion: { id: 'v1', objectStatus: 'ready' },
} as unknown as DriveNode;
const fresh = { ...item, keyEpoch: 3 } as DriveNode;

const share = vi.fn(async (..._args: unknown[]) => ({}));
const granteeKeys = vi.fn();
const continueWith = vi.fn(async () => sam);
const addContact = vi.fn();
const currentNode = vi.fn(async (_client: unknown, node: DriveNode) =>
    node.id === item.id ? fresh : node,
);
const links = vi.fn(async (): Promise<unknown[]> => []);
const revokeLink = vi.fn(async () => {});
const rotateAfterRevoke = vi.fn();
type Bound = { versionId?: string; signal?: AbortSignal };
const createLink = vi.fn(async (node: DriveNode, _input?: unknown, _bound?: Bound) => ({
    link: { ...LINK_BASE, id: `link-of-${node.id}`, nodeId: node.id },
    token: 't',
    secret: 's',
}));
const mine = vi.fn(async (): Promise<unknown> => ({ shares: [], links: [] }));
/* The cleaned image, made: what the sheet shares in the original's place, kept or deleted. */
const cleaned = {
    keep: vi.fn(async () => {}),
    drop: vi.fn(async (): Promise<unknown> => null),
};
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

vi.mock('@/components/drive/drive-shell', () => ({ useDrive: () => ({ userId: 'me' }) }));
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
vi.mock('@/lib/drive/drive', () => ({
    driveClient: {
        nodeShares: async () => [],
        nodeLinks: () => links(),
        revokeLink: (...args: unknown[]) => revokeLink(...(args as [])),
        share: (...args: unknown[]) => share(...(args as [])),
        createLink: (...args: unknown[]) => createLink(...(args as [DriveNode, unknown, Bound])),
        upgradeShares: async () => ({ resealed: 0, refused: 0 }),
    },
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
}));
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
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));
const { ShareDialog } = await import('./share-dialog');

function open(node: DriveNode = item, onOpenChange = vi.fn()) {
    return render(
        <QueryClientProvider
            client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
            <ShareDialog node={node} open onOpenChange={onOpenChange} />
        </QueryClientProvider>,
    );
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
        await vi.waitFor(() => expect(revokeLink).toHaveBeenCalledWith(item, LINK.id));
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
            { versionId: undefined, signal: expect.any(AbortSignal) },
        );
        expect(granteeKeys).toHaveBeenCalledTimes(2);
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
        });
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
        cleaned.keep.mockClear();
        cleaned.drop.mockReset().mockResolvedValue(null);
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
        expect(screen.getByText(/“IMG_0001 \(cleaned\)\.jpg”, beside the original/)).toBeVisible();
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
        await vi.waitFor(() => expect(cleaned.keep).toHaveBeenCalledTimes(1));
        expect(cleaned.drop).not.toHaveBeenCalled();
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
        await vi.waitFor(() => expect(cleaned.keep).toHaveBeenCalledTimes(1));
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
        expect(cleaned.drop).toHaveBeenCalledTimes(1);
        expect(cleaned.keep).not.toHaveBeenCalled();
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
        fireEvent.click(await screen.findByRole('button', { name: 'Replace and delete' }));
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
        cleaned.drop.mockResolvedValueOnce({
            cleanup: 'left',
            message: 'Some of what was made may still be there.',
        });
        open(photo);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'No network. Some of what was made may still be there.',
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
            return {};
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
        await vi.waitFor(() => expect(cleaned.drop).toHaveBeenCalledTimes(1));
        expect(cleaned.keep).not.toHaveBeenCalled();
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
            return {};
        });
        const view = open(photo);
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
        view.unmount();
        expect(bound!.signal?.aborted ?? false).toBe(false);
        sending();
        await expect(share.mock.results[0]!.value).resolves.toEqual({});
        expect(cleanForSharing).not.toHaveBeenCalled();
    });

    test('a share made whose note in the settings failed keeps the copy, and says so', async () => {
        const { GrantUnrecordedError } = await import('@hushos/drive/client');
        const { toast } = await import('@/components/ui/toast');
        const said = vi.spyOn(toast, 'add');
        share.mockRejectedValueOnce(
            new GrantUnrecordedError({}, new Error('Settings are locked.')),
        );
        open(photo);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        await pickSam();
        fireEvent.click(screen.getByRole('button', { name: 'Share' }));
        await vi.waitFor(() => expect(cleaned.keep).toHaveBeenCalledTimes(1));
        expect(cleaned.drop).not.toHaveBeenCalled();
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
        await vi.waitFor(() => expect(cleaned.keep).toHaveBeenCalledTimes(1));
        expect(cleaned.drop).not.toHaveBeenCalled();
        // The sheet becomes the copy's, its link listed as made.
        expect(await screen.findByText('IMG_0001 (cleaned).jpg')).toBeVisible();
    });

    test('a HEIC is shared as a cleaned JPEG copy; replacing isn’t offered', async () => {
        open(heic);
        fireEvent.click(
            await screen.findByRole('checkbox', { name: 'Remove location and camera details' }),
        );
        expect(screen.queryByRole('radio')).toBeNull();
        expect(screen.getByText(/“IMG_0002 \(cleaned\)\.jpg”, beside the original/)).toBeVisible();
    });
});
