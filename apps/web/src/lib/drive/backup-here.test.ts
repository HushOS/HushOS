import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => true }));
vi.mock('@/lib/auth/auth-client', () => ({ authClient: {} }));
const { whoCanOpen, contacts } = vi.hoisted(() => ({ whoCanOpen: vi.fn(), contacts: vi.fn() }));
vi.mock('@/lib/drive/drive', () => ({ clientFor: () => ({ whoCanOpen }) }));
vi.mock('@/lib/trust/contacts', () => ({ settingsQueryOptions: () => ({ queryFn: contacts }) }));
vi.mock('@/lib/drive/drive-api', () => ({}));
const { seen, seersOf, soon } = await import('./backup-here');

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

test('a dialog waits two seconds for the record, and a later answer is none', async () => {
    let answer!: (value: string) => void;
    const settled = vi.fn();
    void soon(new Promise<string>((resolve) => (answer = resolve))).then(settled);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(null);
    answer('late');
    await vi.runAllTimersAsync();
    expect(settled).toHaveBeenCalledTimes(1);

    await expect(soon(Promise.resolve('in time'))).resolves.toBe('in time');
    await expect(soon(Promise.reject(new Error('Offline.')))).rejects.toThrow('Offline.');
});

const first = (name: string) => name.split(' ')[0]!;
const person = (id: string, email: string | null) => ({ kind: 'person', id, email, shares: ['s'] });
async function named(openers: unknown[], family: { groupId: string; name: string } | null = null) {
    whoCanOpen.mockResolvedValue(openers);
    contacts.mockResolvedValue({
        settings: {
            contacts: {
                a: { userId: 'SAM', name: 'Sam Berg' },
                b: { userId: 'lund', name: 'Sam Lund' },
            },
        },
    });
    const queryClient = { fetchQuery: ({ queryFn }: { queryFn: () => unknown }) => queryFn() };
    return seen(await seersOf(queryClient as never, 'maya', {} as never, family), first);
}

test('everyone who will see the photos is named, by the name this account knows', async () => {
    const link = (id: string) => ({ kind: 'link', id, email: null, shares: [] });
    const family = { groupId: 'g', name: 'Lindqvist family' };
    expect(await named([person('sam', 'sam@example.com')])).toBe('Sam');
    expect(await named([link('1'), person('sam', null), link('2')], family)).toBe(
        'Everyone in Lindqvist family, Sam and anyone with the link',
    );
    // A namesake isn't taken for the same person.
    expect(await named([person('sam', null), person('lund', null)])).toBe('Sam Berg and Sam Lund');
    const many = ['ann', 'bo', 'cy', 'di', 'ed'];
    expect(await named(many.map((at) => person(at, `${at}@x.se`)))).toBe(
        'ann@x.se, bo@x.se, cy@x.se, di@x.se and ed@x.se',
    );
});

test('somebody who is no contact goes by their address, never by a name the server gives them', async () => {
    const posing = { ...person('stranger', 'stranger@example.com'), name: 'Sam Berg' };
    expect(await named([posing])).toBe('stranger@example.com');
    // Without one, only this device's list has them: said all the same.
    expect(await named([person('x', null)])).toBe('Someone else it’s shared with');
    expect(await named([person('sam', null), person('x', null), person('y', null)])).toBe(
        'Sam and 2 other people it’s shared with',
    );
});
