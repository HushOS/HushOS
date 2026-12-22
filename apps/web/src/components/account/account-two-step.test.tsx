import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * Turning two-step sign-in on, in Account. The offer to remove the account's other devices
 * must do what its tick says whatever this page knows of the device list (a list that failed
 * to load, or is a moment old, must not quietly skip it), and goes with the request that turns
 * the step on, so leaving the page cannot cut it off; and an answer that is not the server's must not be read as the
 * step being on.
 */

const password = 'correct horse battery staple';
/* The auth client's store, as far as a lock shows in it: a lock or a sign-out, here or in another tab. */
const locks = (() => {
    let state = { lockRevision: 1, locks: 0 };
    const listeners = new Set<(next: typeof state, previous: typeof state) => void>();
    return {
        subscribe(listener: (next: typeof state, previous: typeof state) => void) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        getState: () => state,
        lock() {
            const previous = state;
            state = { ...state, locks: state.locks + 1 };
            for (const listener of listeners) listener(state, previous);
        },
    };
})();
const codes = Array.from({ length: 10 }, (_, index) => `CODE${index}-AAAAA`);
const api = {
    twoStep: vi.fn(async () => ({ on: false, methods: [], backupCodesLeft: 0, totpFrozen: false })),
    securityEvents: vi.fn(async () => ({ events: [] })),
    devices: vi.fn<() => Promise<{ devices: { id: string; current: boolean }[] }>>(),
    startAuthenticator: vi.fn(async () => ({
        id: 'app-1',
        secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
        uri: 'otpauth://totp/HushOS:maya@example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
    })),
    confirmAuthenticator:
        vi.fn<
            (
                ...input: unknown[]
            ) => Promise<{ backupCodes: string[]; devicesRemoved?: number } | { replaced: true }>
        >(),
    removeTwoStepMethod: vi.fn<(...input: unknown[]) => Promise<{ removed: true; on: boolean }>>(),
    stepChallenge: vi.fn(async (): Promise<object | null> => null),
    proveStep: vi.fn(async () => ({ token: 'step', proof: { kind: 'totp', code: '123456' } })),
    canUsePasskeys: () => true,
    startPasskey: vi.fn(async () => ({ registrationToken: 'registration', options: {} })),
    addPasskey:
        vi.fn<
            (
                ...input: unknown[]
            ) => Promise<{ method: object; backupCodes?: string[]; devicesRemoved?: number }>
        >(),
    renameTwoStepMethod: vi.fn(async () => ({ method: {} })),
    setTwoStepDefault: vi.fn(async (kind: string) => ({ defaultKind: kind })),
    store: locks,
};
vi.mock('@/lib/auth/auth-client', () => ({ authClient: api }));
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));
// Dates are worded by Drive's helpers; the module behind them opens Drive, which this page does not.
vi.mock('@/lib/drive/drive', () => ({ formatDay: () => '13 Nov', formatTime: () => '14:08' }));
const toasts = vi.fn();
vi.mock('@/components/ui/toast', () => ({ toast: { add: (toast: unknown) => toasts(toast) } }));
const { AccountTwoStep } = await import('./account-two-step');

const user = { id: 'user-1', email: 'maya@example.com', name: 'Maya', credentialVersion: 1 };

const view = () =>
    render(
        <QueryClientProvider
            client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
            <AccountTwoStep user={user as never} />
        </QueryClientProvider>,
    );

/* What a row's menu holds: opens it by the name of what it is for. */
async function menu(person: ReturnType<typeof userEvent.setup>, name: string) {
    await person.click(await screen.findByRole('button', { name: `More for ${name}` }));
    return within(await screen.findByRole('menu'));
}
async function choose(person: ReturnType<typeof userEvent.setup>, name: string, item: string) {
    await person.click((await menu(person, name)).getByRole('menuitem', { name: item }));
}
const names = (items: HTMLElement[]) => items.map((item) => item.textContent);

/* Turn on, then the way chosen: the password, with the offer to remove the other devices. */
async function turnOnWith(person: ReturnType<typeof userEvent.setup>, way: string) {
    await person.click(await screen.findByRole('button', { name: 'Turn on two-step sign-in' }));
    await person.click(await screen.findByRole('button', { name: way }));
    return screen.findByLabelText('Password');
}
async function toTheOffer() {
    const person = userEvent.setup();
    render(
        <QueryClientProvider
            client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
            <AccountTwoStep user={user as never} />
        </QueryClientProvider>,
    );
    await person.type(await turnOnWith(person, 'Authenticator app'), password);
    return person;
}
/* From there to the screen with the QR code. */
async function toTheCode(person: ReturnType<typeof userEvent.setup>) {
    await person.click(screen.getByRole('button', { name: 'Continue' }));
    return screen.findByLabelText('Code from your authenticator app');
}

/* What a change did is said once, in a toast, and nowhere on the page. */
const said = (title: string) =>
    expect(toasts).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', title }));

beforeEach(() => {
    for (const mock of Object.values(api)) if ('mockClear' in mock) mock.mockClear();
    toasts.mockClear();
    api.devices.mockRejectedValue(new Error('offline'));
    api.confirmAuthenticator.mockResolvedValue({ backupCodes: codes });
});

describe('turning two-step sign-in on', () => {
    test('a device list that could not be read does not skip the removal: the box is there, ticked, claims no number, and removes', async () => {
        const person = await toTheOffer();
        // No count is claimed for a list nobody could read.
        const offer = await screen.findByRole('checkbox', { name: 'Remove my other devices' });
        expect(offer).toBeChecked();
        expect(offer).toHaveAccessibleDescription('They sign in once more, with the new step.');
        const code = await toTheCode(person);
        await person.type(code, '123456');
        await person.click(screen.getByRole('button', { name: 'Turn on' }));
        await screen.findByRole('heading', { name: 'Save your backup codes' });
        expect(api.confirmAuthenticator).toHaveBeenCalledWith('app-1', '123456', true);
    });

    test('a list that shows no other device offers nothing, and does not skip it either: the server is asked, and says how many it removed', async () => {
        // Only this browser in the list: another may have signed in since it was read.
        api.devices.mockResolvedValue({ devices: [{ id: 'this', current: true }] });
        api.confirmAuthenticator.mockResolvedValue({ backupCodes: codes, devicesRemoved: 1 });
        const person = await toTheOffer();
        await waitFor(() => expect(screen.queryByRole('checkbox')).toBeNull());
        await person.type(await toTheCode(person), '123456');
        await person.click(screen.getByRole('button', { name: 'Turn on' }));
        await screen.findByRole('heading', { name: 'Save your backup codes' });
        expect(api.confirmAuthenticator).toHaveBeenCalledWith('app-1', '123456', true);
        await screen.findByText('1 other device removed');
    });

    test('with two others listed the box says so, and unticked nothing is removed', async () => {
        api.devices.mockResolvedValue({
            devices: [
                { id: 'this', current: true },
                { id: 'phone', current: false },
                { id: 'laptop', current: false },
            ],
        });
        const person = await toTheOffer();
        await person.click(
            await screen.findByRole('checkbox', { name: 'Remove my 2 other devices' }),
        );
        await person.type(await toTheCode(person), '123456');
        await person.click(screen.getByRole('button', { name: 'Turn on' }));
        await screen.findByRole('heading', { name: 'Save your backup codes' });
        expect(api.confirmAuthenticator).toHaveBeenCalledWith('app-1', '123456', false);
    });

    test('approving on another device offers it too, ticked, without counting the device that approves', async () => {
        const approver = (id: string, name: string) => ({
            id,
            name,
            kind: 'web',
            createdAt: '2026-11-13T09:00:00Z',
        });
        api.twoStep.mockResolvedValueOnce({
            on: false,
            methods: [],
            backupCodesLeft: 0,
            totpFrozen: false,
            otherDevice: true,
            approvers: [approver('phone', 'Phone'), approver('laptop', 'Laptop')],
        } as never);
        api.devices.mockResolvedValue({
            devices: [
                { id: 'this', current: true },
                { id: 'phone', current: false },
                { id: 'laptop', current: false },
            ],
        });
        const person = userEvent.setup();
        view();
        await turnOnWith(person, 'Approve on another device');
        const offer = await screen.findByRole('checkbox', { name: 'Remove my other device' });
        expect(offer).toBeChecked();
        expect(offer).toHaveAccessibleDescription(/The one that approves stays signed in/);
        await person.click(screen.getByRole('radio', { name: 'Phone' }));
        // Chosen, it changes neither the offer nor what it says.
        expect(screen.getByRole('checkbox', { name: 'Remove my other device' })).toBeChecked();
    });

    test('an answer that does not say the devices were removed is not taken as if they were: the codes are shown, with what to do', async () => {
        // A server from before it could remove them in the same request.
        api.confirmAuthenticator.mockResolvedValue({ backupCodes: codes });
        const person = await toTheOffer();
        await person.type(await toTheCode(person), '123456');
        await person.click(screen.getByRole('button', { name: 'Turn on' }));
        const list = await screen.findByRole('list', { name: 'Backup codes' });
        expect(list).toHaveTextContent(codes[0]!);
        expect(screen.getByRole('alert')).toHaveTextContent('Your other devices weren’t removed');
        await person.click(screen.getByRole('button', { name: 'Done' }));
        await waitFor(() =>
            expect(screen.queryByRole('heading', { name: 'Save your backup codes' })).toBeNull(),
        );
    });

    test('an answer without the backup codes is not read as the step being on, or as an app replaced', async () => {
        // The server's answer to a replacement, where turning the step on was asked for.
        api.confirmAuthenticator.mockResolvedValue({ replaced: true });
        const person = await toTheOffer();
        await person.type(await toTheCode(person), '123456');
        await person.click(screen.getByRole('button', { name: 'Turn on' }));
        await screen.findByText(/can’t tell whether two-step sign-in was turned on/);
        expect(screen.queryByRole('heading', { name: 'Save your backup codes' })).toBeNull();
        expect(toasts).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
        // The settings behind the dialog were read again, to show what is true.
        expect(api.twoStep.mock.calls.length).toBeGreaterThan(1);
    });
});

/*
 * Replacing the app offers no removal of devices and must do none. The trap: another tab
 * removed the app meanwhile, so this confirmation turns the step on and comes back with
 * codes, the path that removes devices when turning on was what the person asked for.
 */
describe('replacing the authenticator app', () => {
    test('never removes a device, even when the confirmation comes back with backup codes', async () => {
        api.twoStep.mockResolvedValue({
            on: true,
            methods: [
                {
                    id: 'app-0',
                    kind: 'totp',
                    name: null,
                    createdAt: '2026-11-01T10:00:00.000Z',
                    lastUsedAt: null,
                    synced: false,
                },
            ],
            backupCodesLeft: 10,
            totpFrozen: false,
        } as never);
        api.devices.mockResolvedValue({
            devices: [
                { id: 'this', current: true },
                { id: 'phone', current: false },
            ],
        });
        const person = userEvent.setup();
        render(
            <QueryClientProvider
                client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
            >
                <AccountTwoStep user={user as never} />
            </QueryClientProvider>,
        );
        await choose(person, 'authenticator app', 'Replace');
        await person.type(await screen.findByLabelText('Password'), password);
        // No removal is offered here, nor on the next screen.
        expect(screen.queryByRole('checkbox')).toBeNull();
        await person.click(screen.getByRole('button', { name: 'Continue' }));
        const code = await screen.findByLabelText('Code from your authenticator app');
        expect(screen.queryByRole('checkbox')).toBeNull();
        await person.type(code, '123456');
        await person.click(screen.getByRole('button', { name: 'Replace app' }));
        // The codes are shown, since the step was turned on after all.
        await screen.findByRole('heading', { name: 'Save your backup codes' });
        expect(api.confirmAuthenticator).toHaveBeenCalledWith('app-1', '123456', false);
    });
});

/*
 * Turning it off, when the server's answer does not arrive: the removal may have gone through,
 * so the section behind the dialog must be read again, or Account keeps saying the step is
 * on for an account that no longer has one.
 */
describe('turning two-step sign-in off', () => {
    test.each([
        ['an answer that was not the server’s', 'lost'],
        ['a gateway’s 502', 'gateway'],
        ['a dropped connection', 'network'],
    ])(
        '%s reads the settings again, so the page never keeps claiming the step is on',
        async (_name, kind) => {
            const { LostReply } = await import('@hushos/auth/client');
            api.twoStep.mockResolvedValue({
                on: true,
                methods: [
                    {
                        id: 'app-0',
                        kind: 'totp',
                        name: null,
                        createdAt: '2026-11-01T10:00:00.000Z',
                        lastUsedAt: null,
                        synced: false,
                    },
                ],
                backupCodesLeft: 10,
                totpFrozen: false,
            } as never);
            api.removeTwoStepMethod.mockRejectedValue(
                kind === 'lost'
                    ? new LostReply(
                          'The server’s answer didn’t arrive, so HushOS can’t tell whether two-step sign-in was turned off. Check before you try again.',
                      )
                    : kind === 'gateway'
                      ? Object.assign(new Error('Bad gateway'), { status: 502 })
                      : new TypeError('Failed to fetch'),
            );
            const person = userEvent.setup();
            render(
                <QueryClientProvider
                    client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
                >
                    <AccountTwoStep user={user as never} />
                </QueryClientProvider>,
            );
            await choose(person, 'authenticator app', 'Turn off');
            const reads = api.twoStep.mock.calls.length;
            await person.type(await screen.findByLabelText('Password'), password);
            await person.click(
                within(screen.getByRole('dialog')).getByRole('button', { name: 'Turn off' }),
            );
            await waitFor(() => expect(api.twoStep.mock.calls.length).toBeGreaterThan(reads));
        },
    );
});

/*
 * The setup key and the backup codes are secrets: a lock or a sign-out in another tab, while
 * they are on screen, must take them off it, and an answer that arrives after must not put
 * them back. Account stays mounted when the browser locks, so the dialog has to do it.
 */
describe('a lock while two-step secrets are on screen', () => {
    test('closes the codes the moment the browser locks, and a late answer does not bring them back', async () => {
        api.twoStep.mockResolvedValue({
            on: false,
            methods: [],
            backupCodesLeft: 0,
            totpFrozen: false,
        });
        const person = await toTheOffer();
        await person.type(await toTheCode(person), '123456');
        await person.click(screen.getByRole('button', { name: 'Turn on' }));
        await screen.findByRole('list', { name: 'Backup codes' });
        act(() => locks.lock());
        await waitFor(() =>
            expect(screen.queryByRole('list', { name: 'Backup codes' })).toBeNull(),
        );
        expect(screen.queryByText(codes[0]!)).toBeNull();
    });

    test('an authenticator key that arrives after a lock is never shown', async () => {
        api.twoStep.mockResolvedValue({
            on: false,
            methods: [],
            backupCodesLeft: 0,
            totpFrozen: false,
        });
        let answer!: (value: { id: string; secret: string; uri: string }) => void;
        api.startAuthenticator.mockReturnValueOnce(
            new Promise((resolve) => {
                answer = resolve;
            }),
        );
        const person = userEvent.setup();
        render(
            <QueryClientProvider
                client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
            >
                <AccountTwoStep user={user as never} />
            </QueryClientProvider>,
        );
        await person.type(await turnOnWith(person, 'Authenticator app'), password);
        await person.click(screen.getByRole('button', { name: 'Continue' }));
        await waitFor(() => expect(api.startAuthenticator).toHaveBeenCalled());
        act(() => locks.lock());
        answer({
            id: 'app-1',
            secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
            uri: 'otpauth://totp/HushOS:x?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.queryByText(/JBSW/)).toBeNull();
        expect(screen.queryByLabelText('Code from your authenticator app')).toBeNull();
    });
});

/*
 * Passkeys and security keys, and the default (docs/two-step-design.md 3, 12). The list must
 * say what each key is without claiming more than is true; a key is asked only on the press
 * that adds it; the default is where the server says it is; and the last method is turned
 * off, not removed.
 */
describe('passkeys, security keys and the default', () => {
    const method = (id: string, kind: 'totp' | 'webauthn', extra: object = {}) => ({
        id,
        kind,
        name: kind === 'webauthn' ? 'Desk key' : null,
        createdAt: '2026-11-01T10:00:00.000Z',
        lastUsedAt: null,
        synced: false,
        ...extra,
    });
    const account = (methods: object[], defaultKind: string | null = null) =>
        api.twoStep.mockResolvedValue({
            on: methods.length > 0,
            methods,
            backupCodesLeft: methods.length > 0 ? 10 : 0,
            totpFrozen: false,
            defaultKind,
        } as never);
    const keyRows = () => [...document.querySelectorAll<HTMLElement>('[data-two-step-key-row]')];

    test('one key is its kind’s row; more are a row each that says where it lives, under a row for the kind that counts them', async () => {
        account([method('k1', 'webauthn')], 'webauthn');
        const { unmount } = view();
        const [row] = await waitFor(() => {
            expect(keyRows()).toHaveLength(1);
            return keyRows();
        });
        expect(within(row!).getByText('Desk key')).toBeVisible();
        // A key bound to one device is not called synced.
        expect(screen.queryByText(/Saved in a password manager/)).toBeNull();
        // Nothing to count: the row that names the kind is the key's own.
        expect(row).toHaveAttribute('data-two-step-keys', '1');
        expect(within(row!).getByText('Passkey')).toBeVisible();
        unmount();

        account(
            [
                method('k1', 'webauthn', { name: 'Passkey', synced: true }),
                method('k2', 'webauthn', { name: 'Blue key' }),
                method('app', 'totp'),
            ],
            'webauthn',
        );
        view();
        const rows = await waitFor(() => {
            expect(keyRows()).toHaveLength(2);
            return keyRows();
        });
        expect(within(rows[0]!).getByText(/Saved in a password manager/)).toBeVisible();
        expect(within(rows[1]!).queryByText(/Saved in a password manager/)).toBeNull();
        expect(screen.getByText('2')).toBeVisible();
    });

    test('Add belongs to the kind, never to a key: it is in the kind’s menu, and each key has only its own two actions', async () => {
        account(
            [method('k1', 'webauthn'), method('k2', 'webauthn', { name: 'Spare' })],
            'webauthn',
        );
        view();
        const rows = await waitFor(() => {
            expect(keyRows()).toHaveLength(2);
            return keyRows();
        });
        const person = userEvent.setup();
        for (const [index, name] of ['Desk key', 'Spare'].entries()) {
            expect(within(rows[index]!).getAllByRole('button')).toHaveLength(1);
            const items = (await menu(person, name)).getAllByRole('menuitem');
            expect(names(items)).toEqual(['Rename', 'Remove']);
            await person.keyboard('{Escape}');
            await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
        }
        // On the row that names the kind and counts its keys, in that row's actions.
        const kind = screen
            .getByRole('button', { name: 'More for passkeys' })
            .closest<HTMLElement>('[data-two-step-keys]');
        expect(kind).toHaveAttribute('data-two-step-keys', '2');
        expect(within(kind!).queryAllByRole('listitem')).toHaveLength(0);
        const items = (await menu(person, 'passkeys')).getAllByRole('menuitem');
        expect(names(items)).toEqual(['Add another']);
    });

    test('with ten keys there is no Add, and the row says that is the most; with none it says so', async () => {
        account(
            Array.from({ length: 10 }, (_, index) =>
                method(`k${index}`, 'webauthn', { name: `Key ${index}` }),
            ),
            'webauthn',
        );
        const { unmount } = view();
        await waitFor(() => expect(keyRows()).toHaveLength(10));
        // Nothing left to do with the kind, so it has no menu; the keys' own hold no Add either.
        expect(screen.queryByRole('button', { name: 'Add passkey or security key' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'More for passkeys' })).toBeNull();
        expect(screen.getByText('10, the most an account can have')).toBeVisible();
        unmount();

        account([method('app', 'totp')], 'totp');
        view();
        await screen.findByRole('button', { name: 'Add passkey or security key' });
        expect(keyRows()).toHaveLength(0);
        expect(screen.getByText('None')).toBeVisible();
    });

    test('the section says whether the step is on once, beside its title', async () => {
        account([method('app', 'totp')], 'totp');
        const { unmount } = view();
        const on = await screen.findByText('On');
        expect(on.closest('section')).toBe(
            screen.getByRole('region', { name: /Two-step sign-in/ }),
        );
        // Read out with what it is the state of, not as a bare "On".
        expect(on.parentElement).toHaveTextContent('Two-step sign-in: On');
        expect(screen.getAllByText('On')).toHaveLength(1);
        expect(screen.queryByText('Status')).toBeNull();
        unmount();

        account([]);
        view();
        await screen.findByText('Off');
        expect(screen.getAllByText('Off')).toHaveLength(1);
        expect(screen.queryByText('On')).toBeNull();
        // Nothing is there: one row says so, with one button, and no more.
        expect(screen.getAllByText('None')).toHaveLength(1);
        expect(screen.getAllByRole('button')).toHaveLength(1);
    });

    test('Asked first is beside the kind the server says comes first, and Ask first asks for the other', async () => {
        account([method('k1', 'webauthn'), method('app', 'totp')], 'totp');
        const person = userEvent.setup();
        view();
        const row = (name: string) =>
            document.querySelector<HTMLElement>(`[data-two-step-${name}]`)!;
        // One Asked first, on the app's row; no Ask first there.
        await screen.findByText('Asked first');
        expect(within(row('app')).getByText('Asked first')).toBeVisible();
        expect(screen.getAllByText('Asked first')).toHaveLength(1);
        const items = (await menu(person, 'authenticator app')).getAllByRole('menuitem');
        expect(names(items)).toEqual(['Replace', 'Remove']);
        await person.keyboard('{Escape}');
        await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
        const others = await menu(person, 'Desk key');
        account([method('k1', 'webauthn'), method('app', 'totp')], 'webauthn');
        await person.click(others.getByRole('menuitem', { name: 'Ask first' }));
        expect(api.setTwoStepDefault).toHaveBeenCalledWith('webauthn');
        // The page shows what the server now says, not what was pressed.
        await waitFor(() => expect(within(row('keys')).getByText('Asked first')).toBeVisible());
        expect(within(row('app')).queryByText('Asked first')).toBeNull();
        said('Passkey is now asked first');
        // Said in the toast only: no line of it stays on the page.
        expect(screen.queryByText(/is now asked first/)).toBeNull();
    });

    test('two backup codes or fewer are shown as a warning, in the same words and with no sentence', async () => {
        const left = (count: number) =>
            api.twoStep.mockResolvedValue({
                on: true,
                methods: [method('app', 'totp')],
                backupCodesLeft: count,
                totpFrozen: false,
                defaultKind: 'totp',
            } as never);
        const warned = () => document.querySelector('[data-codes-low]');
        for (const [count, words, low] of [
            [3, '3 left', false],
            [2, '2 left', true],
            [0, 'None left', true],
        ] as const) {
            left(count);
            const { unmount } = view();
            const value = await screen.findByText(words);
            expect(warned() !== null).toBe(low);
            if (low) expect(warned()).toBe(value);
            expect(screen.queryByText(/Make a new set/)).toBeNull();
            unmount();
        }
    });

    test('the app’s row says one fact: when it was last used, or when it was added if it never was', async () => {
        const appRow = () => document.querySelector<HTMLElement>('[data-two-step-app]')!;
        account([method('app', 'totp')], 'totp');
        const { unmount } = view();
        await screen.findByRole('button', { name: 'More for authenticator app' });
        expect(within(appRow()).getByText('Added 13 Nov')).toBeVisible();
        expect(within(appRow()).queryByText(/Used/)).toBeNull();
        unmount();

        account([method('app', 'totp', { lastUsedAt: '2026-11-02T10:00:00.000Z' })], 'totp');
        view();
        await screen.findByRole('button', { name: 'More for authenticator app' });
        expect(within(appRow()).getByText('Used 13 Nov')).toBeVisible();
        expect(within(appRow()).queryByText(/Added/)).toBeNull();
    });

    test('with one kind of method there is nothing to choose, so neither Asked first nor Ask first shows', async () => {
        account(
            [method('k1', 'webauthn'), method('k2', 'webauthn', { name: 'Spare' })],
            'webauthn',
        );
        view();
        await waitFor(() => expect(keyRows()).toHaveLength(2));
        expect(screen.queryByText('Asked first')).toBeNull();
        const person = userEvent.setup();
        for (const name of ['passkeys', 'Desk key', 'Spare']) {
            const items = await menu(person, name);
            expect(items.queryByRole('menuitem', { name: 'Ask first' })).toBeNull();
            await person.keyboard('{Escape}');
            await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
        }
    });

    test('a refused Ask first is said, and nothing claims a change', async () => {
        account([method('k1', 'webauthn'), method('app', 'totp')], 'totp');
        api.setTwoStepDefault.mockRejectedValueOnce(
            Object.assign(
                new Error('Sign out and sign in again on this device to change your default.'),
                { status: 403 },
            ),
        );
        const person = userEvent.setup();
        view();
        await choose(person, 'Desk key', 'Ask first');
        expect(await screen.findByRole('alert')).toHaveTextContent('Sign out and sign in again');
        expect(toasts).not.toHaveBeenCalled();
        await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
        const items = await menu(person, 'Desk key');
        expect(items.getByRole('menuitem', { name: 'Ask first' })).toBeVisible();
    });

    test('the last method is turned off, any other is removed, and each says which it did', async () => {
        account([method('k1', 'webauthn'), method('app', 'totp')], 'webauthn');
        api.removeTwoStepMethod.mockResolvedValue({ removed: true, on: true });
        const person = userEvent.setup();
        const { unmount } = view();
        await choose(person, 'Desk key', 'Remove');
        const dialog = await screen.findByRole('dialog');
        expect(
            within(dialog).getByRole('heading', { name: 'Remove this passkey or security key?' }),
        ).toBeVisible();
        await person.type(within(dialog).getByLabelText('Password'), password);
        await person.click(within(dialog).getByRole('button', { name: 'Remove' }));
        await waitFor(() =>
            expect(api.removeTwoStepMethod).toHaveBeenCalledWith('k1', password, undefined, true),
        );
        await waitFor(() => said('Passkey or security key removed'));
        unmount();

        // The only method: the same press is turning the step off, and is worded so.
        account([method('k1', 'webauthn')], 'webauthn');
        view();
        const items = await menu(person, 'Desk key');
        expect(items.queryByRole('menuitem', { name: 'Remove' })).toBeNull();
        await person.click(items.getByRole('menuitem', { name: 'Turn off' }));
        expect(
            within(await screen.findByRole('dialog')).getByRole('heading', {
                name: 'Turn off two-step sign-in?',
            }),
        ).toBeVisible();
    });

    test('the other method went in another tab: the removal is refused, the dialog says it turns the step off, and only another press does', async () => {
        account([method('k1', 'webauthn'), method('app', 'totp')], 'webauthn');
        const person = userEvent.setup();
        view();
        await choose(person, 'Desk key', 'Remove');
        const dialog = await screen.findByRole('dialog');
        await person.type(within(dialog).getByLabelText('Password'), password);
        api.removeTwoStepMethod.mockRejectedValueOnce(
            Object.assign(
                new Error(
                    'This is your only method now, so removing it turns two-step sign-in off.',
                ),
                { status: 409, code: 'last-method' },
            ),
        );
        await person.click(within(dialog).getByRole('button', { name: 'Remove' }));
        expect(await within(dialog).findByRole('alert')).toHaveTextContent('your only method now');
        expect(
            within(dialog).getByRole('heading', { name: 'Turn off two-step sign-in?' }),
        ).toBeVisible();
        expect(within(dialog).getByText(/Your password alone will sign you in/)).toBeVisible();
        // The cursor is on what changed, not lost behind the dialog.
        await waitFor(() =>
            expect(
                within(dialog).getByRole('heading', { name: 'Turn off two-step sign-in?' }),
            ).toHaveFocus(),
        );
        expect(api.removeTwoStepMethod).toHaveBeenCalledTimes(1);
        // Told, and pressed again: now it may.
        api.removeTwoStepMethod.mockResolvedValueOnce({ removed: true, on: false });
        await person.click(within(dialog).getByRole('button', { name: 'Turn off' }));
        await waitFor(() => said('Two-step sign-in is off'));
        expect(api.removeTwoStepMethod).toHaveBeenLastCalledWith('k1', password, undefined, false);
    });

    test('another tab turned the step on while Turn on was open: the passkey is added beside it, said so, and no device is removed', async () => {
        account([]);
        const person = userEvent.setup();
        view();
        await person.type(await turnOnWith(person, 'Passkey'), password);
        expect(
            await screen.findByRole('checkbox', { name: 'Remove my other devices' }),
        ).toBeChecked();
        // The server knows better than this page: the step is on, so it asks for it.
        api.startPasskey.mockRejectedValueOnce(
            Object.assign(new Error('Two-step sign-in is on.'), { status: 403, code: 'two-step' }),
        );
        api.stepChallenge.mockResolvedValueOnce({ token: 'step', methods: ['totp', 'phrase'] });
        await person.click(screen.getByRole('button', { name: 'Continue' }));
        await person.type(
            await screen.findByLabelText('Code from your authenticator app'),
            '123456',
        );
        // Turning it on is no longer what this does, nor is removing the devices.
        expect(screen.queryByRole('checkbox')).toBeNull();
        await person.click(screen.getByRole('button', { name: 'Continue' }));
        api.addPasskey.mockResolvedValueOnce({ method: method('k1', 'webauthn') });
        await person.click(await screen.findByRole('button', { name: 'Add' }));
        await waitFor(() => said('Passkey or security key added'));
        expect(api.addPasskey).toHaveBeenCalledTimes(1);
        expect(api.addPasskey.mock.calls[0]![2]).toBe(false);
    });

    test('a first passkey answered without backup codes is not called a success: the codes were missed', async () => {
        account([]);
        const person = userEvent.setup();
        view();
        await person.type(await turnOnWith(person, 'Passkey'), password);
        await person.click(screen.getByRole('button', { name: 'Continue' }));
        api.addPasskey.mockResolvedValueOnce({ method: method('k1', 'webauthn') });
        await person.click(await screen.findByRole('button', { name: 'Add and turn on' }));
        await screen.findByText(/can’t tell whether two-step sign-in was turned on/);
        expect(toasts).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    });

    test('another tab turned the step on with an app while Turn on was open: this one asks to replace it, and says it did', async () => {
        account([]);
        const person = userEvent.setup();
        view();
        await person.type(await turnOnWith(person, 'Authenticator app'), password);
        account([method('app', 'totp')], 'totp');
        api.startAuthenticator.mockRejectedValueOnce(
            Object.assign(new Error('Two-step sign-in is on.'), { status: 403, code: 'two-step' }),
        );
        api.stepChallenge.mockResolvedValueOnce({ token: 'step', methods: ['totp', 'phrase'] });
        await person.click(screen.getByRole('button', { name: 'Continue' }));
        const title = await screen.findByRole('heading', {
            name: 'Replace your authenticator app?',
        });
        await waitFor(() => expect(title).toHaveFocus());
        await person.type(
            await screen.findByLabelText('Code from your authenticator app'),
            '123456',
        );
        await person.click(screen.getByRole('button', { name: 'Continue' }));
        await screen.findByRole('heading', { name: 'Add your new authenticator app' });
        await person.type(screen.getByLabelText('Code from your authenticator app'), '123456');
        api.confirmAuthenticator.mockResolvedValueOnce({ replaced: true });
        await person.click(screen.getByRole('button', { name: 'Replace app' }));
        await waitFor(() => said('Authenticator app replaced'));
    });

    test('an app added in another tab after Add was opened: nothing is started until the replacement is agreed to', async () => {
        account([method('k1', 'webauthn')], 'webauthn');
        api.stepChallenge.mockResolvedValueOnce({ token: 'step', methods: ['phrase', 'totp'] });
        const person = userEvent.setup();
        view();
        await person.click(await screen.findByRole('button', { name: 'Add authenticator app' }));
        const dialog = within(await screen.findByRole('dialog'));
        await dialog.findByText('Use another way');
        await person.type(dialog.getByLabelText('Password'), password);
        await person.click(dialog.getByRole('button', { name: 'Use another way' }));
        await person.click(await dialog.findByRole('button', { name: 'Authenticator app' }));
        await person.type(dialog.getByLabelText('Code from your authenticator app'), '123456');
        account([method('k1', 'webauthn'), method('app', 'totp')], 'webauthn');
        await person.click(dialog.getByRole('button', { name: 'Continue' }));
        const title = await dialog.findByRole('heading', {
            name: 'Replace your authenticator app?',
        });
        await waitFor(() => expect(title).toHaveFocus());
        expect(api.startAuthenticator).not.toHaveBeenCalled();
        await person.click(dialog.getByRole('button', { name: 'Continue' }));
        await screen.findByRole('heading', { name: 'Add your new authenticator app' });
        expect(api.startAuthenticator).toHaveBeenCalledTimes(1);
    });

    test('a key is asked only on the press that adds it, and a closed sheet keeps the setup for another press', async () => {
        account([method('app', 'totp')], 'totp');
        const person = userEvent.setup();
        view();
        await person.click(
            await screen.findByRole('button', { name: 'Add passkey or security key' }),
        );
        await person.type(await screen.findByLabelText('Password'), password);
        await person.click(screen.getByRole('button', { name: 'Continue' }));
        await screen.findByRole('heading', { name: 'Add your passkey' });
        expect(api.startPasskey).toHaveBeenCalledTimes(1);
        // The password was taken and the options are here: the key has still not been asked.
        expect(api.addPasskey).not.toHaveBeenCalled();
        // A second method turns nothing on, so no devices are offered for removal.
        expect(screen.queryByRole('checkbox')).toBeNull();

        // The sheet is closed: nothing was sent, and the same setup takes another press.
        api.addPasskey.mockRejectedValueOnce(
            Object.assign(new Error('Your passkey or security key wasn’t added. Try again.'), {
                kept: true,
            }),
        );
        await person.type(screen.getByLabelText('Name'), 'Blue key');
        await person.click(screen.getByRole('button', { name: 'Add' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('wasn’t added');
        api.addPasskey.mockResolvedValueOnce({ method: method('k9', 'webauthn') });
        await person.click(screen.getByRole('button', { name: 'Add' }));
        await waitFor(() => expect(api.addPasskey).toHaveBeenCalledTimes(2));
        expect(api.addPasskey.mock.calls[1]![1]).toBe('Blue key');
        // The password was asked once.
        expect(api.startPasskey).toHaveBeenCalledTimes(1);
        await waitFor(() => said('Passkey or security key added'));
    });

    test('the first key turns the step on: the codes are shown, and the other devices go as ticked', async () => {
        account([]);
        api.addPasskey.mockResolvedValue({
            method: method('k1', 'webauthn'),
            backupCodes: codes,
            devicesRemoved: 2,
        });
        const person = userEvent.setup();
        view();
        await person.type(await turnOnWith(person, 'Passkey'), password);
        expect(
            await screen.findByRole('checkbox', { name: 'Remove my other devices' }),
        ).toBeChecked();
        await person.click(screen.getByRole('button', { name: 'Continue' }));
        await person.click(await screen.findByRole('button', { name: 'Add and turn on' }));
        const list = await screen.findByRole('list', { name: 'Backup codes' });
        expect(within(list).getAllByRole('listitem')).toHaveLength(10);
        expect(api.addPasskey.mock.calls[0]![2]).toBe(true);
        expect(screen.getByText('2 other devices removed')).toBeVisible();
    });

    test('a refusal from the server ends the setup: the key’s one answer is used, and the password is asked again', async () => {
        account([method('app', 'totp')], 'totp');
        api.addPasskey.mockRejectedValue(
            Object.assign(
                new Error('That passkey or security key couldn’t be added. Start again.'),
                { status: 400, code: 'key-refused' },
            ),
        );
        const person = userEvent.setup();
        view();
        await person.click(
            await screen.findByRole('button', { name: 'Add passkey or security key' }),
        );
        await person.type(await screen.findByLabelText('Password'), password);
        await person.click(screen.getByRole('button', { name: 'Continue' }));
        await person.click(await screen.findByRole('button', { name: 'Add' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Start again');
        // Back at the password, not left on a press that can never work again.
        expect(screen.getByRole('heading', { name: 'Add a passkey' })).toBeVisible();
        expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
    });
});
