import { DriveApiError, type AddLinkView } from '@hushos/drive/api';
import { WriteRefused } from '@hushos/drive/write-gate';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';

/* What a manager decides about links for adding files whose maker goes: in their removal, and on the family page. */
const drive = vi.hoisted(() => ({
    links: [] as unknown[],
    titles: {} as Record<string, string | null>,
    keep: null as unknown,
    renew: null as unknown,
    stop: null as unknown,
    keys: Promise.resolve(),
    removed: [] as { addLinks?: unknown }[],
}));
const client = {
    open: async () => {},
    driveLinks: async () => drive.links,
    addLinkTitles: async (asked: { link: AddLinkView }[]) =>
        asked.map(({ link }) => drive.titles[link.id] ?? null),
    catalogued: () => ({ id: 'school', trashedAt: null }),
    ancestorsOf: () => [],
    keepAddLink: (...args: unknown[]) => (drive.keep as (...args: unknown[]) => unknown)(...args),
    renewAddLink: (...args: unknown[]) => (drive.renew as (...args: unknown[]) => unknown)(...args),
    stopAddLink: (...args: unknown[]) => (drive.stop as (...args: unknown[]) => unknown)(...args),
    awaitFeed: async () => {},
    keysSettled: () => drive.keys,
    addLinks: async () => ({ links: [], undo: [] }),
};
const SPACES = [{ workspaceId: 'w-family' }];
vi.mock('@/lib/drive/drive', () => ({
    clientFor: () => client,
    displayName: () => 'School',
    driveError: (cause: Error) => cause.message,
    driveKeys: { all: ['drive'], mine: ['drive', 'mine'] },
    formatDay: () => '22 Jan',
    formatTime: () => '',
    formatWhen: () => '',
    groupOfSpace: () => 'lees',
    onSpacesChanged: () => () => {},
    refusedIn: () => null,
    spaceEntries: () => SPACES,
    stillWanted: () => () => {},
}));
vi.mock('@/lib/account/device-session', async (original) => ({
    ...(await original<object>()),
    sessionNow: () => () => true,
}));
vi.mock('@/components/drive/drive-shell', () => ({ useDrive: () => ({ workspaceId: 'own' }) }));
vi.mock('@/components/drive/family-area', () => ({ useFamilyArea: () => null }));
vi.mock('@/components/ui/toast', () => ({ toast: { add: () => {} } }));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@/lib/billing/queries', () => ({ storageQueryOptions: { queryKey: ['storage'] } }));
vi.mock('@/lib/families/families-shell', () => ({
    capabilitiesQueryOptions: { queryKey: ['can'], queryFn: async () => ({ addLinks: true }) },
    familyKeys: { family: () => ['family'] },
    familyQueryOptions: () => ({ queryKey: ['family'], queryFn: async () => null }),
    canManage: () => true,
}));
vi.mock('@/lib/families/families', () => ({
    afterMembershipChange: async () => {},
    familyBillingQueryOptions: () => ({ queryKey: ['billing'], queryFn: async () => null }),
    familyContext: () => ({}),
    firstName: (name: string) => name.split(' ')[0],
}));
vi.mock('@/lib/families/spaces', () => ({}));
vi.mock('@/lib/groups/removal', () => ({
    removeMember: async (_ctx: unknown, _groupId: string, options: { addLinks?: unknown }) => {
        drive.removed.push(options);
        // As the server: what it was told is so, and the rest is shut.
        const { keep = [], stop = [] } = (options.addLinks ?? {}) as Record<string, string[]>;
        drive.links = (drive.links as AddLinkView[])
            .filter(({ id }) => !stop.includes(id))
            .map((one) => (keep.includes(one.id) ? one : { ...one, choice: shut }));
        return { status: 'removed' };
    },
}));
const { RemoveDialog } = await import('./remove-dialog');
const { FamilyLinkLines } = await import('./family-links');

const shut = { after: 'removed' as const, since: '2027-01-01T09:00:00.000Z' };
const left = { after: 'left' as const, since: '2027-01-01T10:00:00.000Z' };
const link = (id: string, over: Partial<AddLinkView> = {}) =>
    ({
        id,
        nodeId: 'school',
        madeById: 'sam',
        createdAt: '2026-12-22T09:00:00.000Z',
        expiresAt: '2027-01-22T09:00:00.000Z',
        hasPassword: false,
        maker: null,
        ...over,
    }) as AddLinkView;
const cache = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
function removal(queryClient = cache()) {
    const member = { userId: 'sam', name: 'Sam Lee' } as never;
    return render(
        <QueryClientProvider client={queryClient}>
            <RemoveDialog
                userId="me"
                groupId="lees"
                family="Lees"
                member={member}
                entry={{} as never}
                entryNow={() => undefined}
                onClose={() => {}}
            />
        </QueryClientProvider>,
    );
}
const pick = async (title: string, choice: string) =>
    userEvent.click(
        within(await screen.findByRole('group', { name: new RegExp(title) })).getByRole('button', {
            name: choice,
        }),
    );

beforeEach(() => {
    drive.titles = { class: 'Class photos', trip: 'Trip' };
    drive.links = [link('class'), link('trip'), link('locked', { hasPassword: true })];
    drive.removed = [];
    drive.keep = vi.fn(async () => ({}));
    drive.stop = vi.fn(async () => {});
    drive.keys = Promise.resolve();
    drive.renew = vi.fn(async () => ({ link: link('new'), token: 'tok', secret: 'sec' }));
});

test('with nothing chosen the removal goes through and says nothing of their links', async () => {
    removal();
    await screen.findByText('Class photos');
    await userEvent.click(screen.getByRole('button', { name: 'Remove from family' }));
    await screen.findByRole('button', { name: 'Done' });
    expect(drive.removed).toHaveLength(1);
    expect(drive.removed[0]).not.toHaveProperty('addLinks');
    expect(drive.renew).not.toHaveBeenCalled();
});

test('each goes as chosen, and a new address is made after the removal, with a password typed again', async () => {
    removal();
    await pick('Class photos', 'Keep');
    await pick('Trip', 'Turn off');
    await pick('· password', 'New address');
    const remove = screen.getByRole('button', { name: 'Remove from family' });
    await userEvent.click(remove);
    expect(await screen.findByRole('alert')).toHaveTextContent('characters for the password');
    expect(drive.removed).toHaveLength(0);
    await userEvent.type(screen.getByLabelText('Password'), 'a new password');
    await userEvent.click(remove);
    expect(await screen.findByRole('button', { name: 'Copy link' })).toBeVisible();
    expect(drive.removed[0]!.addLinks).toEqual({ keep: ['class'], stop: ['trip'] });
    expect(drive.renew).toHaveBeenCalledExactlyOnceWith(
        'w-family',
        expect.objectContaining({ id: 'locked', choice: shut }),
        { title: '', password: 'a new password' },
        expect.any(Function),
    );
});

test('a new address waits for the folder’s new keys, and is asked for again where they held it back', async () => {
    let settle = () => {};
    drive.keys = new Promise((resolve) => (settle = resolve));
    const made = drive.renew;
    drive.renew = vi
        .fn()
        .mockRejectedValueOnce(new WriteRefused())
        .mockImplementation(made as never);
    removal();
    await pick('Class photos', 'New address');
    await userEvent.click(screen.getByRole('button', { name: 'Remove from family' }));
    await vi.waitFor(() => expect(drive.removed).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(drive.renew).not.toHaveBeenCalled();
    settle();
    expect(await screen.findByRole('button', { name: 'Copy link' })).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
});

test('a new address that couldn’t be made is said, and the removal stands', async () => {
    drive.renew = vi.fn(async () => {
        throw new Error('No answer.');
    });
    removal();
    await pick('Class photos', 'New address');
    await userEvent.click(screen.getByRole('button', { name: 'Remove from family' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Couldn’t make a new address for “Class photos”. It’s on the family page.',
    );
    expect(screen.getByText(/Sam is no longer in/)).toBeVisible();
});

test('a link that got a password meanwhile is asked about again before it has a new address', async () => {
    drive.links = [link('class', { choice: shut })];
    drive.renew = vi.fn(async () => {
        drive.links = [link('class', { choice: shut, hasPassword: true })];
        throw new DriveApiError('This link was changed meanwhile.', 'link-changed', 409);
    });
    const names = {};
    render(
        <QueryClientProvider client={cache()}>
            <FamilyLinkLines userId="me" groupId="lees" manager names={names} />
        </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Review' }));
    await userEvent.click(screen.getByRole('button', { name: 'More for this link' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'New address' }));
    const make = await screen.findByRole('button', { name: 'New address' });
    await userEvent.click(make);
    expect(await screen.findByLabelText('Password')).toBeVisible();
    await userEvent.click(make);
    expect(await screen.findByRole('alert')).toHaveTextContent('characters for the password');
    expect(drive.renew).toHaveBeenCalledOnce();
});

test('two people’s links that read the same are told apart, and one kept meanwhile isn’t turned off', async () => {
    drive.links = [
        link('class', { choice: shut, hasPassword: true }),
        link('trip', { choice: shut, hasPassword: true, madeById: 'nils' }),
    ];
    drive.titles = {};
    drive.stop = vi.fn(async () => {
        drive.links = [link('class', { hasPassword: true }), drive.links[1]];
        throw new DriveApiError('This changed meanwhile.', 'stale', 409);
    });
    render(
        <QueryClientProvider client={cache()}>
            <FamilyLinkLines
                userId="me"
                groupId="lees"
                manager
                names={{ sam: 'Sam', nils: 'Nils' }}
            />
        </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Review' }));
    expect(screen.getByText('By Nils · ends 22 Jan · password')).toBeVisible();
    const sams = screen.getByText('By Sam · ends 22 Jan · password').closest('li')!;
    await userEvent.click(within(sams).getByRole('button', { name: 'More for this link' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Turn off link' }));
    await userEvent.click(await screen.findByRole('button', { name: /^Turn off/ }));
    await vi.waitFor(() => expect(screen.queryByText(/^By Sam/)).toBeNull());
    expect(screen.getByText(/^(By Nils · )?[Ee]nds 22 Jan · password/)).toBeVisible();
    expect(drive.stop).toHaveBeenCalledExactlyOnceWith(
        'w-family',
        expect.objectContaining({ id: 'class', choice: shut }),
    );
});

test('one that goes on and that another manager kept meanwhile leaves the sheet', async () => {
    drive.links = [link('class', { choice: left }), link('trip', { choice: left })];
    drive.stop = vi.fn(async () => {
        drive.links = [link('class'), drive.links[1]];
        throw new DriveApiError('This changed meanwhile.', 'stale', 409);
    });
    render(
        <QueryClientProvider client={cache()}>
            <FamilyLinkLines userId="me" groupId="lees" manager names={{ sam: 'Sam' }} />
        </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Review' }));
    const kept = screen.getByText('Class photos').closest('li')!;
    await userEvent.click(within(kept).getByRole('button', { name: 'More for this link' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Turn off link' }));
    await userEvent.click(await screen.findByRole('button', { name: /^Turn off/ }));
    expect(await screen.findByText('Trip')).toBeVisible();
    await vi.waitFor(() => expect(screen.queryByText('Class photos')).toBeNull());
});

test('a link changed after it was chosen is held to what was shown', async () => {
    const queryClient = cache();
    removal(queryClient);
    await pick('· password', 'New address');
    await userEvent.type(screen.getByLabelText('Password'), 'a new password');
    drive.links = [link('locked', { hasPassword: false, spaceLimit: '5' })];
    await act(() => queryClient.invalidateQueries());
    await userEvent.click(screen.getByRole('button', { name: 'Remove from family' }));
    await screen.findByRole('button', { name: 'Done' });
    expect(drive.renew).toHaveBeenCalledExactlyOnceWith(
        'w-family',
        expect.not.objectContaining({ spaceLimit: '5' }),
        { title: '', password: 'a new password' },
        expect.any(Function),
    );
});

test('Done keeps the links that were shown, by the choice shown, and none that came after', async () => {
    drive.links = [link('class', { choice: left })];
    const queryClient = cache();
    render(
        <QueryClientProvider client={queryClient}>
            <FamilyLinkLines userId="me" groupId="lees" manager names={{ sam: 'Sam' }} />
        </QueryClientProvider>,
    );
    await screen.findByText('Sam left. 1 link for adding files goes on.');
    await userEvent.click(screen.getByRole('button', { name: 'Review' }));
    drive.links = [
        link('class', { choice: { ...left, since: '2027-01-02T10:00:00.000Z' } }),
        link('trip', { choice: left }),
    ];
    await act(() => queryClient.invalidateQueries());
    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(drive.keep).toHaveBeenCalledExactlyOnceWith(
        'w-family',
        expect.objectContaining({ id: 'class', choice: left }),
        expect.any(Function),
    );
});
