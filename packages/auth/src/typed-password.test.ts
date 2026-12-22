import { client as opaque, ready, server } from '@hushos/crypto/server';
import { createDeviceKey } from '@hushos/crypto/device';
import { createIdentity } from '@hushos/crypto/identity';
import {
    KEY_STRETCHING,
    OPAQUE_IDENTIFIERS,
    OPAQUE_PROFILE_VERSION,
} from '@hushos/crypto/protocol';
import { createRecovery } from '@hushos/crypto/recovery';
import { sealedAccountKey } from '@hushos/crypto/testing';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import cuts from '../../../crates/hushos-core/fixtures/cut-passwords.json';
import type { AuthApi } from './api';
import { createBrowserCryptoTransport } from './crypto-transport';
import type { SessionUser } from './protocol';
import { asBoxesHeld } from './typed-password';

/*
 * A password over 128 characters, on an account made when the web's boxes cut it there, or made on
 * a phone that took the whole: whoever types it gets in either way. The worker, the client and the
 * OPAQUE exchange are the real ones; only the server's routes are played here, over its real
 * record, so a second try that sends the wrong password, or opens nothing, fails.
 */
const items = new Map<string, string>();
const localStorage = {
    getItem: (name: string) => items.get(name) ?? null,
    setItem: (name: string, value: string) => void items.set(name, value),
    removeItem: (name: string) => void items.delete(name),
};
vi.stubGlobal('localStorage', localStorage);
vi.stubGlobal('sessionStorage', localStorage);
vi.stubGlobal('window', { localStorage, addEventListener() {}, removeEventListener() {} });

/* The worker's own module, answering whichever page-side worker spoke last. */
let page: { onmessage: ((event: MessageEvent) => void) | null };
const inside = {
    // OPAQUE's own module draws its randomness from here.
    crypto,
    onmessage: null as ((event: MessageEvent) => unknown) | null,
    postMessage: (message: unknown) => page.onmessage?.({ data: message } as MessageEvent),
};
vi.stubGlobal('self', inside);
await import('./worker');
const { createAuthClient } = await import('./client');
function createWorker() {
    const worker = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        onerror: null,
        postMessage(message: unknown) {
            page = worker;
            void inside.onmessage?.({ data: structuredClone(message) } as MessageEvent);
        },
        terminate() {},
    };
    return worker as unknown as Worker;
}

const USER = '0b7f1c2e-3d4a-4b5c-8d6e-7f8091a2b3c4';
const EMAIL = 'maya@example.com';
const user = { id: USER, email: EMAIL, credentialVersion: 1 } as SessionUser;
const LONG = `${'long enough to be cut '.repeat(7)}🙂`;
const HELD = LONG.slice(0, 128);
const refusal = (message: string, status: number) => Object.assign(new Error(message), { status });

/* An account whose password is `password`, and the server that holds its record. */
async function account(password: string) {
    items.clear();
    await ready;
    const serverSetup = server.createSetup();
    const answerTo = (registrationRequest: string) =>
        server.createRegistrationResponse({
            serverSetup,
            userIdentifier: USER,
            registrationRequest,
        }).registrationResponse;
    const start = opaque.startRegistration({ password });
    const made = opaque.finishRegistration({
        password,
        clientRegistrationState: start.clientRegistrationState,
        registrationResponse: answerTo(start.registrationRequest),
        identifiers: OPAQUE_IDENTIFIERS,
        keyStretching: KEY_STRETCHING,
    });
    const root = crypto.getRandomValues(new Uint8Array(32));
    const { recovery } = await createRecovery(root, USER, 1, 1);
    const held = {
        record: made.registrationRecord,
        recovery,
        envelope: await sealedAccountKey(root, USER, made.exportKey),
    };
    const attempts = new Map<string, string>();
    const seen = { starts: 0, changed: 0, deleted: false, removed: [] as string[] };
    const begin = ({ startLoginRequest }: { startLoginRequest: string }) => {
        const attemptToken = `attempt-${++seen.starts}`;
        const { loginResponse, serverLoginState } = server.startLogin({
            serverSetup,
            userIdentifier: USER,
            registrationRecord: held.record,
            startLoginRequest,
            identifiers: OPAQUE_IDENTIFIERS,
        });
        attempts.set(attemptToken, serverLoginState);
        return { attemptToken, loginResponse, profileVersion: OPAQUE_PROFILE_VERSION };
    };
    /* Throws unless the finish proves the record's password, on the attempt it names. */
    const proves = (proof: { attemptToken: string; finishLoginRequest: string }) => {
        const serverLoginState = attempts.get(proof.attemptToken)!;
        attempts.delete(proof.attemptToken);
        server.finishLogin({
            serverLoginState,
            finishLoginRequest: proof.finishLoginRequest,
            identifiers: OPAQUE_IDENTIFIERS,
        });
    };
    const identity = await createIdentity(root, USER, 1);
    const api = {
        loginStart: async (input: { startLoginRequest: string }) => begin(input),
        loginFinish: async (input: never) => {
            proves(input);
            return {
                user,
                envelope: held.envelope,
                device: { id: 'device', attached: false, registered: true },
            };
        },
        devicesReauth: async (input: { startLoginRequest: string }) => begin(input),
        removeDevice: async (id: string, proof: never) => {
            proves(proof);
            seen.removed.push(id);
            return { success: true, removed: 1 };
        },
        deleteStart: async (input: { startLoginRequest: string }) => begin(input),
        deleteFinish: async (input: never) => {
            proves(input);
            seen.deleted = true;
            return { success: true };
        },
        securityStart: async (input: {
            action: string;
            startLoginRequest: string;
            registrationRequest: string;
        }) => ({
            ...begin(input),
            action: input.action,
            userId: USER,
            registrationResponse: answerTo(input.registrationRequest),
            envelope: held.envelope,
            recovery: held.recovery,
            identity,
            workspaces: [],
        }),
        securityFinish: async (
            input: { registrationRecord: string } & Pick<typeof held, 'envelope' | 'recovery'>,
        ) => {
            proves(input as never);
            seen.changed++;
            held.record = input.registrationRecord;
            held.envelope = input.envelope;
            held.recovery = input.recovery ?? held.recovery;
            return { success: true };
        },
    };
    const cleared: string[] = [];
    const keys = {
        create: async () => ({ id: 'device-key', key: await createDeviceKey() }),
        load: async () => null,
        clear: async () => void cleared.push('device key'),
    };
    const open = (changes: Partial<Record<keyof AuthApi, unknown>> = {}) =>
        createAuthClient(() => createBrowserCryptoTransport(createWorker), keys, {
            ...api,
            ...changes,
        } as unknown as AuthApi);
    return { open, seen, begin, cleared };
}

describe('a password over 128 characters', () => {
    let warned: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
        warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    test('the whole of it, taken by a phone, opens the account at the first try', async () => {
        const { open, seen } = await account(LONG);
        const client = open();
        expect(await client.login(EMAIL, LONG)).toEqual(user);
        expect(client.store.getState().unlockedUserId).toBe(USER);
        expect(seen.starts).toBe(1);
    });

    test('cut by the web’s box, it opens the account at the second, and this browser keeps access', async () => {
        const { open, seen } = await account(HELD);
        const client = open();
        expect(await client.login(EMAIL, LONG)).toEqual(user);
        expect(client.store.getState().unlockedUserId).toBe(USER);
        // The key it is saved under came from the second exchange; nothing was left of the first.
        expect(client.store.getState().device?.userId).toBe(USER);
        expect(warned).not.toHaveBeenCalled();
        expect(seen.starts).toBe(2);
    });

    test.each([
        ['of exactly 128 characters', 'w'.repeat(128), 1],
        ['shorter than that', 'not the password', 1],
        ['longer, and wrong cut as well', 'w'.repeat(200), 2],
    ])('a wrong one %s is refused after the tries it is worth', async (_name, typed, tries) => {
        const { open, seen } = await account(HELD);
        await expect(open().login(EMAIL, typed)).rejects.toThrow('Unable to sign in');
        expect(seen.starts).toBe(tries);
    });

    test.each([
        ['a limit reached', refusal('Too many attempts. Please try again in 15 minutes.', 429)],
        ['the server out of reach', new TypeError('Failed to fetch')],
        // The server's own words for a wrong password: said for other refusals too.
        [
            'a refusal by the server',
            refusal('Unable to sign in. Check your email and password.', 401),
        ],
    ])('%s is not a reason to try again', async (_name, refused) => {
        // Made whole, so that its first try is the one the server is asked to finish.
        const { open, seen } = await account(LONG);
        for (const route of ['loginStart', 'loginFinish'] as const) {
            const asked = vi.fn(() => Promise.reject(refused));
            seen.starts = 0;
            await expect(open({ [route]: asked }).login(EMAIL, LONG)).rejects.toThrow(
                refused.message,
            );
            expect(asked).toHaveBeenCalledTimes(1);
            expect(seen.starts).toBe(route === 'loginStart' ? 0 : 1);
        }
    });

    test('a limit reached at the second try is what is said', async () => {
        const { open, begin, seen } = await account(HELD);
        const limited = open({
            loginStart: async (input: { startLoginRequest: string }) => {
                if (seen.starts === 1) throw refusal('Too many attempts.', 429);
                return begin(input);
            },
        });
        await expect(limited.login(EMAIL, LONG)).rejects.toThrow('Too many attempts.');
    });

    test('a browser locked between the two tries starts no second one', async () => {
        const { open, begin, seen } = await account(HELD);
        const client = open({
            loginStart: async (input: { startLoginRequest: string }) => {
                const answer = begin(input);
                queueMicrotask(() => void client.lock());
                return answer;
            },
        });
        await expect(client.login(EMAIL, LONG)).rejects.toThrow('locked');
        expect(seen.starts).toBe(1);
    });

    test('proves itself for removing a device and for deleting the account', async () => {
        const { open, seen } = await account(HELD);
        const client = open();
        await client.login(EMAIL, LONG);
        await client.removeDevice('other', LONG);
        expect(seen.removed).toEqual(['other']);
        // The first of the two was a wrong password while unlocked: the browser stays open.
        expect(client.store.getState().unlockedUserId).toBe(USER);
        await client.deleteAccount(LONG);
        expect(seen.deleted).toBe(true);
    });

    /* The server counts a start that is never finished as a guess, and warns the owner at the sixth. */
    test('confirmed again, it takes one try, until this browser is locked', async () => {
        const { open, seen } = await account(HELD);
        const client = open();
        const tries = async (confirm: () => Promise<unknown>) => {
            const before = seen.starts;
            await confirm();
            return seen.starts - before;
        };
        // Signed in with the cut one, which says nothing about a longer one typed later.
        await client.login(EMAIL, HELD);
        const remove = () => client.removeDevice('other', LONG);
        expect(await tries(remove)).toBe(2);
        expect(await tries(remove)).toBe(1);
        // The sign-in that found it out counts as well, but nothing outlives the lock before it.
        await client.lock();
        expect(await tries(() => client.login(EMAIL, LONG))).toBe(2);
        expect(await tries(remove)).toBe(1);
        expect(await tries(() => client.changeSecurity(user, 'recovery-key', LONG))).toBe(2);
        expect(await tries(remove)).toBe(2);
        expect(await tries(() => client.deleteAccount(LONG))).toBe(1);
    });

    test('locked and opened again without the password, it is not taken for cut any more', async () => {
        const { open, seen } = await account(HELD);
        const client = open();
        await client.login(EMAIL, LONG);
        client.resync();
        // As the saved device key opens it (`restore`): the password may have changed since.
        client.store.setState({ unlockedUserId: USER });
        seen.starts = 0;
        await client.removeDevice('other', LONG);
        expect(seen.starts).toBe(2);
    });

    test('a wrong one stays wrong on an account known to be cut', async () => {
        const { open, seen } = await account(HELD);
        const client = open();
        await client.login(EMAIL, LONG);
        seen.starts = 0;
        await expect(client.removeDevice('other', 'w'.repeat(200))).rejects.toThrow(
            'That password isn’t right.',
        );
        // The whole of it as well: what is remembered only says which to try first.
        expect(seen.starts).toBe(2);
        expect(seen.removed).toEqual([]);
        expect(client.store.getState().unlockedUserId).toBe(USER);
    });

    test('changed to its own cut form is no change: nothing is sent, and no device signed out', async () => {
        const { open, seen, cleared } = await account(HELD);
        const client = open();
        await client.login(EMAIL, LONG);
        await expect(client.changeSecurity(user, 'password', LONG, HELD)).rejects.toThrow(
            'Choose a password you haven’t used here.',
        );
        expect(seen.changed).toBe(0);
        expect(cleared).toEqual([]);
        expect(await open().login(EMAIL, LONG)).toEqual(user);
    });

    test('changes to a new password that opens the same account', async () => {
        const { open, seen } = await account(HELD);
        const client = open();
        await client.login(EMAIL, LONG);
        seen.starts = 0;
        const next = 'a new password for this';
        expect(await client.changeSecurity(user, 'password', LONG, next)).toMatchObject({
            signedIn: true,
            uncertain: false,
        });
        // One for the change, the sign-in having found out which; one for the sign-in after it.
        expect(seen.starts).toBe(2);
        const later = open();
        expect(await later.login(EMAIL, next)).toEqual(user);
        expect(later.store.getState().unlockedUserId).toBe(USER);
        await expect(open().login(EMAIL, LONG)).rejects.toThrow('Unable to sign in');
    });

    test('a new recovery phrase keeps the password it opened with, and signs in with that', async () => {
        const { open, seen } = await account(HELD);
        const client = open();
        expect(await client.changeSecurity(user, 'recovery-key', LONG)).toMatchObject({
            signedIn: true,
            uncertain: false,
        });
        // Two for the change; the sign-in after it already knows which password it is.
        expect(seen.starts).toBe(3);
        expect(await open().login(EMAIL, HELD)).toEqual(user);
    });
});

describe('the cut', () => {
    test.each(cuts.cases)('$name', ({ of, repeat, then, keeps, utf8 }) => {
        const typed = of.repeat(repeat) + then;
        const held = asBoxesHeld(typed);
        expect(typed.startsWith(held)).toBe(true);
        expect(held.length).toBe(keeps);
        expect(new TextEncoder().encode(held).length).toBe(utf8);
    });
});
