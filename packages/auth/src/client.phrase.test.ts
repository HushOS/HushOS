import { describe, expect, test } from 'vitest';
import type { AuthApi } from './api';
import type { CryptoTransport } from './crypto-transport';
import type { DeviceKeyStore } from './device-storage';
import type { SessionUser } from './protocol';

/*
 * The recovery phrase shown again. Its 24 words open the account anywhere, so an unlocked browser
 * alone must not give them out: the password is asked for every time. The one exception is words
 * made in this tab a moment ago, which someone has just typed the password for and has to save.
 */
const items = new Map<string, string>();
const localStorage = {
    getItem: (name: string) => items.get(name) ?? null,
    setItem: (name: string, value: string) => void items.set(name, value),
    removeItem: (name: string) => void items.delete(name),
};
const pagehide = new Set<() => void>();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorage });
Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: localStorage });
Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
        localStorage,
        addEventListener(type: string, listener: () => void) {
            if (type === 'pagehide') pagehide.add(listener);
        },
        removeEventListener() {},
    },
});
const { createAuthClient } = await import('./client');

const PASSWORD = 'correct horse';
const user = {
    id: '0b7f1c2e-3d4a-4b5c-8d6e-7f8091a2b3c4',
    email: 'maya@example.com',
    credentialVersion: 1,
} as SessionUser;
const envelope = {
    envelopeVersion: 1,
    keyVersion: 1,
    credentialVersion: 1,
    wrappingSalt: 'made',
    wrappingNonce: 'bm9uY2U',
    encryptedKey: 'a2V5',
};
const wrongPassword = () =>
    Object.assign(new Error('Unable to sign in. Check your email and password.'), {
        wrongPassword: true,
        // The worker's own refusal: the browser stays unlocked.
        kept: true,
    });

/* A client whose worker knows the one password, and whose server records what it was asked for. */
function setup() {
    items.clear();
    pagehide.clear();
    let typed = '';
    const served: unknown[] = [];
    /* What the server answers: whether it has the words as saved, and whether it takes the set-up. */
    const server = { confirmed: false, setUp: true, asked: 0 };
    const transport: CryptoTransport = {
        request: async (operation, input) => {
            if (operation === 'reauthStart') typed = (input as { password: string }).password;
            if (operation === 'reauthFinish') {
                if (typed !== PASSWORD) throw wrongPassword();
                return { finishLoginRequest: 'proved' } as never;
            }
            if (operation === 'backup') return { phrase: 'the words' } as never;
            if (operation === 'recoveredPhrase') return { phrase: 'the words' } as never;
            if (operation === 'recoverFinish' || operation === 'securityFinish')
                return { envelope, recovery: { wrappingSalt: 'made' } } as never;
            return {} as never;
        },
        lock() {},
        onLock() {},
    };
    const keys: DeviceKeyStore = {
        create: async () => ({ id: 'device-key-1', key: {} as CryptoKey }),
        load: async () => null,
        clear: async () => {},
    };
    const recovery = () => ({
        userId: user.id,
        recovery: { recoveryVersion: 1 },
        confirmed: server.confirmed,
    });
    const api = {
        loginStart: async () => ({ attemptToken: 'attempt' }),
        loginFinish: async () => ({
            user,
            envelope,
            device: { id: 'device', attached: false, registered: true },
        }),
        setup: async () => {
            if (!server.setUp) throw new Error('Please try again.');
            return { missing: null };
        },
        registerStart: async () => ({}),
        registerFinish: async () => ({}),
        recoverStart: async () => ({
            userId: user.id,
            attemptToken: 'recover',
            credentialVersion: 1,
            recovery: { recoveryVersion: 1 },
        }),
        recoverFinish: async () => ({ user }),
        securityStart: async ({ action }: { action: string }) => ({
            userId: user.id,
            action,
            attemptToken: 'security',
        }),
        securityFinish: async () => ({ success: true }),
        devicesReauth: async () => {
            server.asked += 1;
            return { attemptToken: 'asked' };
        },
        recoveryBackup: async () => {
            served.push('unproved');
            return recovery();
        },
        openRecoveryBackup: async (proof: unknown) => {
            served.push(proof);
            return recovery();
        },
        confirmRecoveryBackup: async () => ({ success: true }),
    } as unknown as AuthApi;
    return { client: createAuthClient(() => transport, keys, api), served, server };
}

const proof = { attemptToken: 'asked', finishLoginRequest: 'proved' };
const enrollment = { id: 'e1', email: user.email };

describe('the recovery phrase of an unlocked browser', () => {
    test('needs the password each time, proved with the server, and a wrong one gets nothing', async () => {
        const { client, served } = setup();
        await client.login(user.email, PASSWORD);
        expect(await client.justMadeBackup(user)).toBeNull();
        expect(await client.justMadeBackup(user)).toBeNull();
        await expect(client.recoveryBackup(user, '')).rejects.toThrow();
        await expect(client.recoveryBackup(user, 'a guess')).rejects.toThrow('Unable to sign in');
        expect(served).toEqual([]);

        expect(await client.recoveryBackup(user, PASSWORD)).toMatchObject({ phrase: 'the words' });
        expect(served).toEqual([proof]);
        // Seen once is not seen for good.
        expect(await client.justMadeBackup(user)).toBeNull();
        expect(served).toEqual([proof]);
    });

    test('gives nothing for a password typed before the browser was locked', async () => {
        const { client, served } = setup();
        await client.login(user.email, PASSWORD);
        const asked = client.recoveryBackup(user, PASSWORD);
        await client.lock();
        await expect(asked).rejects.toThrow();
        expect(served).toEqual([]);
    });

    test('leaves no password check unfinished when the account’s set-up fails first', async () => {
        const { client, server } = setup();
        await client.login(user.email, PASSWORD);
        server.setUp = false;
        await expect(client.recoveryBackup(user, PASSWORD)).rejects.toThrow('Please try again.');
        // The server counts a check begun and never finished as a wrong password.
        expect(server.asked).toBe(0);
    });
});

test('an unlock is the form’s own only when its own sign-in did it', async () => {
    const { client } = setup();
    const [page, menu] = [{}, {}];
    await client.login(user.email, PASSWORD, { owner: menu });
    expect(client.openedHere(menu)).toBe(true);
    expect(client.openedHere(page)).toBe(false);
    await client.lock();
    expect(client.openedHere(menu)).toBe(false);
});

describe('a phrase made in this tab a moment ago', () => {
    const makes = {
        'sign-up': (client: ReturnType<typeof setup>['client']) =>
            client.register(enrollment, 'Maya', PASSWORD),
        'a reset': (client: ReturnType<typeof setup>['client']) =>
            client.recover(enrollment, PASSWORD, 'old words'),
        'a new phrase': (client: ReturnType<typeof setup>['client']) =>
            client.changeSecurity(user, 'recovery-key', PASSWORD),
        'a new account key': (client: ReturnType<typeof setup>['client']) =>
            client.changeSecurity(user, 'master-key', PASSWORD),
    };
    test.each(Object.entries(makes))(
        'after %s is shown without the password, until it is saved',
        async (_name, make) => {
            const { client } = setup();
            await client.login(user.email, PASSWORD);
            await make(client);
            expect(await client.justMadeBackup(user)).not.toBeNull();
            expect(await client.justMadeBackup(user)).toMatchObject({ phrase: 'the words' });
            // Another look before saving them, as after Back: still theirs to save.
            expect(await client.justMadeBackup(user)).not.toBeNull();
            await client.confirmRecoveryBackup(1);
            expect(await client.justMadeBackup(user)).toBeNull();
            expect(await client.justMadeBackup(user)).toBeNull();
        },
    );

    test('is asked for once the server has it as saved, by another tab or an answer that was lost', async () => {
        const { client, server } = setup();
        await client.register(enrollment, 'Maya', PASSWORD);
        expect(await client.justMadeBackup(user)).not.toBeNull();
        server.confirmed = true;
        expect(await client.justMadeBackup(user)).toBeNull();
        // For good, whatever a later answer says.
        server.confirmed = false;
        expect(await client.justMadeBackup(user)).toBeNull();
    });

    test('is asked for like any other once the browser was locked or left', async () => {
        for (const leave of [
            (client: ReturnType<typeof setup>['client']) => client.lock(),
            () => pagehide.forEach((listener) => listener()),
        ]) {
            const { client } = setup();
            await client.register(enrollment, 'Maya', PASSWORD);
            expect(await client.justMadeBackup(user)).not.toBeNull();
            await leave(client);
            await client.login(user.email, PASSWORD);
            expect(await client.justMadeBackup(user)).toBeNull();
        }
    });

    test('is not what a password change makes, nor another account’s', async () => {
        const { client } = setup();
        await client.login(user.email, PASSWORD);
        await client.changeSecurity(user, 'password', PASSWORD, 'another horse');
        expect(await client.justMadeBackup(user)).toBeNull();
        await client.register(enrollment, 'Maya', PASSWORD);
        const other = { ...user, id: '1b7f1c2e-3d4a-4b5c-8d6e-7f8091a2b3c4' };
        expect(await client.justMadeBackup(other)).toBeNull();
    });
});
