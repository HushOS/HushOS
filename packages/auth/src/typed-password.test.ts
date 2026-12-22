import { client as opaque, ready, server } from '@hushos/crypto/server';
import { createDeviceKey } from '@hushos/crypto/device';
import { createIdentity } from '@hushos/crypto/identity';
import {
    accountKeyContext,
    KEY_STRETCHING,
    OPAQUE_IDENTIFIERS,
    OPAQUE_PROFILE_VERSION,
} from '@hushos/crypto/protocol';
import { createRecovery } from '@hushos/crypto/recovery';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import cuts from '../../../crates/hushos-core/fixtures/cut-passwords.json';
import { encryptKey } from '../../crypto/src/primitives/aead';
import { encode, wrappingKey } from '../../crypto/src/primitives/keys';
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
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const nonce = crypto.getRandomValues(new Uint8Array(24));
    const { recovery } = await createRecovery(root, USER, 1, 1);
    const held = {
        record: made.registrationRecord,
        recovery,
        envelope: {
            envelopeVersion: 1,
            keyVersion: 1,
            credentialVersion: 1,
            wrappingSalt: encode(salt),
            wrappingNonce: encode(nonce),
            encryptedKey: encode(
                await encryptKey(
                    root,
                    await wrappingKey(made.exportKey, salt),
                    nonce,
                    accountKeyContext(USER, 1, 1),
                ),
            ),
        },
    };
    const attempts = new Map<string, string>();
    const seen = { starts: 0, deleted: false, removed: [] as string[] };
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
            held.record = input.registrationRecord;
            held.envelope = input.envelope;
            held.recovery = input.recovery ?? held.recovery;
            return { success: true };
        },
    };
    const keys = {
        create: async () => ({ id: 'device-key', key: await createDeviceKey() }),
        load: async () => null,
        clear: async () => {},
    };
    const open = (changes: Partial<Record<keyof AuthApi, unknown>> = {}) =>
        createAuthClient(() => createBrowserCryptoTransport(createWorker), keys, {
            ...api,
            ...changes,
        } as unknown as AuthApi);
    return { open, seen, begin };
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
        const { open } = await account(HELD);
        for (const route of ['loginStart', 'loginFinish'] as const) {
            const asked = vi.fn(() => Promise.reject(refused));
            const typed = route === 'loginStart' ? LONG : HELD;
            await expect(open({ [route]: asked }).login(EMAIL, typed)).rejects.toThrow(
                refused.message,
            );
            expect(asked).toHaveBeenCalledTimes(1);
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
        // Two for the change and one for the sign-in after it, with the new password.
        expect(seen.starts).toBe(3);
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
