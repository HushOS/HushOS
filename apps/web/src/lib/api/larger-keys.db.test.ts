import 'fake-indexeddb/auto';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { authClient as AuthClient } from '@/lib/auth/auth-client';
import type * as Contacts from '@/lib/trust/contacts';
import { loadEdge, PASSWORD, type Edge } from '@/test/auth-edge.server';

/*
 * An account on its way to version 3 keys (docs/identity-v3-design.md 2 and 8), in a page: the web's own client,
 * worker and API client, over the HTTP edge and Postgres. Stood in for are only what a browser brings (its worker's
 * thread, its cookies, its storage) and the server's switch.
 */
const serves = vi.hoisted(() => ({ identity: false, files: true }));
vi.mock('@hushos/env/identity-v3', () => ({ identityV3: serves }));
vi.setConfig({ testTimeout: 60_000 });

let edge: Edge;
let authClient: typeof AuthClient;
let contacts: typeof Contacts;
/* What the page sent, as `POST /register/finish 400`, and what comes before a request of it is handled. */
const sent: string[] = [];
let before: (call: string) => void | Promise<void> = () => {};
/* The request whose answer gets lost on its way back. */
let lost = '';
let cookies = new Map<string, string>();

beforeAll(async () => {
    edge = await loadEdge();
    browser();
    ({ authClient } = await import('@/lib/auth/auth-client'));
    contacts = await import('@/lib/trust/contacts');
});
beforeEach(async () => {
    await edge.resetDatabase();
    Object.assign(serves, { identity: true });
    sent.length = 0;
    before = () => {};
    lost = '';
    cookies = new Map();
});
afterEach(async () => {
    vi.restoreAllMocks();
    await authClient.logout();
});
afterAll(() => edge.closeDatabase());

function browser() {
    const items = new Map<string, string>();
    const storage = {
        getItem: (name: string) => items.get(name) ?? null,
        setItem: (name: string, value: string) => void items.set(name, value),
        removeItem: (name: string) => void items.delete(name),
    };
    const origin = 'http://localhost:5173';
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);
    vi.stubGlobal('window', {
        localStorage: storage,
        sessionStorage: storage,
        location: { origin },
        addEventListener() {},
        removeEventListener() {},
    });
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const call = `${request.method} ${new URL(request.url).pathname.replace('/api', '')}`;
        await before(call);
        const headers = new Headers(request.headers);
        headers.set('origin', origin);
        headers.set('cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '));
        const body = request.method === 'GET' ? undefined : await request.text();
        const reply = await edge.handleApiRequest(
            new Request(request.url, { method: request.method, headers, body }),
        );
        for (const cookie of reply.headers.getSetCookie()) {
            const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
            if (value) cookies.set(name!, value);
            else cookies.delete(name!);
        }
        sent.push(`${call} ${reply.status}`);
        if (call === lost) throw new TypeError('Failed to fetch');
        return reply;
    });
    const inside = {
        crypto,
        onmessage: null as ((event: MessageEvent) => unknown) | null,
        postMessage: (data: unknown) => toPage?.(data),
    };
    let toPage: ((data: unknown) => void) | undefined;
    vi.stubGlobal('self', inside);
    vi.stubGlobal(
        'Worker',
        class {
            onmessage: ((event: MessageEvent) => void) | null = null;
            ready = import('@hushos/auth/worker');
            async postMessage(message: unknown) {
                const data = structuredClone(message);
                await this.ready;
                toPage = (answer) => this.onmessage?.({ data: answer } as MessageEvent);
                void inside.onmessage?.({ data } as MessageEvent);
            }
            terminate() {}
        },
    );
}

/* Signed up in the page, from an address just confirmed, and open there. */
async function signUp(name = 'Maya') {
    const email = `${randomUUID()}@hush.example`;
    const link = edge.sha256(randomUUID());
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + 3_600_000);
    await edge.authRepository.createEnrollment({
        purpose: 'register',
        email,
        normalizedEmail: email,
        verificationTokenHash: link,
        expiresAt,
    });
    await edge.authRepository.verifyEnrollment(link, edge.sha256(token), expiresAt);
    cookies.set('hushos-enrollment', token);
    const enrollment = (await authClient.enrollment('register')).enrollment!;
    const user = await authClient.register(enrollment, name, PASSWORD);
    return { ...user, email, credentialVersion: 1, role: 'member' as const };
}
const isOpen = (userId: string) => authClient.store.getState().unlockedUserId === userId;
const stored = async () => (await authClient.identity()).identity;

const finishes = () => sent.filter((call) => call.includes('/register/finish'));

describe('a new account', () => {
    test('begins with version 3 keys where the server takes them', async () => {
        const user = await signUp();
        expect(finishes()).toEqual(['POST /auth/register/finish 200']);
        expect(isOpen(user.id)).toBe(true);
        expect((await stored()).version).toBe(3);
    });

    test('begins with version 2 keys where a server said yes and another refuses', async () => {
        before = (call) => {
            if (call === 'POST /auth/register/finish') serves.identity = false;
        };
        const user = await signUp();
        expect(finishes()).toEqual([
            'POST /auth/register/finish 400',
            'POST /auth/register/finish 200',
        ]);
        expect(isOpen(user.id)).toBe(true);
        expect((await stored()).version).toBe(2);
    });
});

describe('a new account, where it ends in the middle', () => {
    test('isn’t made a second time where the answer got lost', async () => {
        lost = 'POST /auth/register/finish';
        await expect(signUp()).rejects.toThrow();
        expect(sent.filter((call) => call.includes('/auth/register/'))).toEqual([
            'POST /auth/register/start 200',
            `${lost} 200`,
        ]);
    });

    test('isn’t tried again with version 2 keys where the server refuses something else', async () => {
        await expect(signUp(' ')).rejects.toThrow('Use a name');
        expect(finishes()).toEqual(['POST /auth/register/finish 400']);
    });

    test('isn’t made where the page was locked while it asked for the kind of keys', async () => {
        before = (call) => (call === 'GET /drive/capabilities' ? authClient.lock() : undefined);
        await expect(signUp()).rejects.toThrow();
        expect(sent.filter((call) => call.includes('/auth/register/'))).toEqual([]);
    });

    test.each([
        ['takes them', true, 3],
        ['said so and refuses', false, 2],
    ])(
        'gets the keys it lacks at its next unlock, where the server %s',
        async (_, taken, version) => {
            const user = await signUp();
            const { accountIdentities } = edge.schema;
            await edge.db.delete(accountIdentities);
            before = (call) => {
                if (call === 'POST /auth/setup') serves.identity = taken;
            };
            await authClient.initializeAccount(user);
            expect((await stored()).version).toBe(version);
            expect(await contacts.openIdentity(user.id)).toMatchObject({
                identityVersion: version,
            });
        },
    );
});

describe('an account on version 2', () => {
    const upgrades = () => sent.filter((call) => call.startsWith('POST /auth/identity/upgrade/v3'));
    async function signedUp() {
        serves.identity = false;
        const user = await signUp();
        serves.identity = true;
        return user;
    }
    async function signInAgain({ email }: { email: string }) {
        await authClient.logout();
        await authClient.login(email, PASSWORD);
    }
    /* The same account upgraded on another device, which makes the same keys. */
    async function elsewhere(userId: string) {
        const { identity } = await authClient.identity();
        if (identity.version !== 2) throw new Error('This account should be on version 2.');
        await authClient.upgradeIdentityToV3(
            await authClient.rpc('identityUpgradeV3', { userId, identity }),
        );
    }

    test('moves at its first opening, and keeps working with both', async () => {
        const user = await signedUp();
        expect(await contacts.openIdentity(user.id)).toMatchObject({ identityVersion: 3 });
        expect(upgrades()).toHaveLength(1);
        expect(contacts.signsVersion2(user.id)).toBe(true);
        await signInAgain(user);
        expect(await contacts.openIdentity(user.id)).toMatchObject({ identityVersion: 3 });
        expect(upgrades()).toHaveLength(1);
    });

    test('goes on as it was where the server says yes and then refuses, until the next unlock', async () => {
        const user = await signedUp();
        before = (call) => {
            if (call.endsWith('/upgrade/v3')) serves.identity = false;
        };
        expect(await contacts.openIdentity(user.id)).toMatchObject({ identityVersion: 2 });
        expect(isOpen(user.id)).toBe(true);
        before = () => {};
        serves.identity = true;
        // Not in the middle of work, whatever is opened again.
        expect(await contacts.openIdentity(user.id, true)).toMatchObject({ identityVersion: 2 });
        expect(upgrades()).toEqual(['POST /auth/identity/upgrade/v3 400']);
        await signInAgain(user);
        expect(await contacts.openIdentity(user.id)).toMatchObject({ identityVersion: 3 });
    });

    test('opened again while it moves, gets the new keys both times', async () => {
        const user = await signedUp();
        const [first, second] = await Promise.all([
            contacts.openIdentity(user.id),
            contacts.openIdentity(user.id, true),
        ]);
        expect([first.identityVersion, second.identityVersion]).toEqual([3, 3]);
        expect(isOpen(user.id)).toBe(true);
    });

    test('moved on another device meanwhile, opens those keys', async () => {
        const user = await signedUp();
        before = async (call) => {
            if (!call.endsWith('/upgrade/v3')) return;
            before = () => {};
            await elsewhere(user.id);
        };
        expect(await contacts.openIdentity(user.id)).toMatchObject({ identityVersion: 3 });
        expect(upgrades()).toHaveLength(2);
        expect((await authClient.identityHistory()).identities).toHaveLength(1);
    });

    test.each([
        ['another account', true],
        ['the same one', false],
    ])('is not upgraded by an opening from before %s signed in', async (_, another) => {
        const second = await signedUp();
        await authClient.logout();
        const first = await signedUp();
        const next = another ? second : first;
        // Its keys are open, and only the server's answer is still to come.
        const { rpc } = authClient;
        let opened = () => {};
        const open = new Promise<void>((resolve) => (opened = resolve));
        vi.spyOn(authClient, 'rpc').mockImplementation(async (operation, input, options) => {
            const answer = await rpc(operation, input, options);
            if (operation === 'identityOpen') opened();
            return answer;
        });
        let signedIn: Promise<void> | undefined;
        before = async (call) => {
            if (call !== 'GET /drive/capabilities') return;
            before = () => {};
            await open;
            await new Promise((resolve) => setTimeout(resolve, 200));
            await (signedIn = signInAgain(next));
        };
        await expect(contacts.openIdentity(first.id)).rejects.toThrow('Unlock your account first.');
        // The opening may give up before that sign-in is through.
        await signedIn;
        expect(isOpen(next.id)).toBe(true);
        expect(upgrades()).toEqual([]);
        expect(contacts.identityInUse(first.id)).toBeUndefined();
    });

    test('has its one try at the unlock after an opening that was under way', async () => {
        const user = await signedUp();
        serves.identity = false;
        await contacts.openIdentity(user.id);
        await signInAgain(user);
        serves.identity = true;
        // Signed in again while the opening from before reads what this browser remembers of the keys.
        const { rpc } = authClient;
        let fetched = false;
        let signedIn: Promise<void> | undefined;
        const opens: unknown[] = [];
        before = (call) => {
            fetched ||= call === 'GET /auth/identity';
        };
        vi.spyOn(authClient, 'rpc').mockImplementation(async (operation, input, options) => {
            if (operation === 'identityOpen') opens.push(input);
            const answer = await rpc(operation, input, options);
            if (fetched && operation === 'rollbackMarksUpdate') {
                fetched = false;
                before = () => {};
                await (signedIn = signInAgain(user));
            }
            return answer;
        });
        await expect(contacts.openIdentity(user.id)).rejects.toThrow('Unlock your account first.');
        // The opening may give up before that sign-in is through.
        await signedIn;
        expect(upgrades()).toEqual([]);
        expect(opens).toEqual([]);
        expect(await contacts.openIdentity(user.id)).toMatchObject({ identityVersion: 3 });
    });

    test('locked while the keys are made, sends nothing', async () => {
        const user = await signedUp();
        const { rpc } = authClient;
        vi.spyOn(authClient, 'rpc').mockImplementation(async (operation, input, options) => {
            const answer = await rpc(operation, input, options);
            if (operation === 'identityUpgradeV3') await authClient.lock();
            return answer;
        });
        await expect(contacts.openIdentity(user.id)).rejects.toThrow();
        expect(upgrades()).toEqual([]);
    });

    test('names the account key its new keys are sealed under, and the server takes no other', async () => {
        const user = await signedUp();
        // A new account key, so that the account is at its second.
        await authClient.changeSecurity(user, 'master-key', PASSWORD);
        await signInAgain(user);
        const { identity } = await authClient.identity();
        if (identity.version !== 2) throw new Error('This account should be on version 2.');
        const made = await authClient.rpc('identityUpgradeV3', { userId: user.id, identity });
        for (const accountKeyVersion of [1, 3])
            await expect(
                authClient.upgradeIdentityToV3({ ...made, accountKeyVersion }),
            ).rejects.toMatchObject({ status: 409 });
        expect((await stored()).version).toBe(2);
        await authClient.upgradeIdentityToV3(made);
        expect(await contacts.openIdentity(user.id)).toMatchObject({ identityVersion: 3 });
    });

    test('a new account key made for the keys before the upgrade is refused', async () => {
        const user = await signedUp();
        const { identity } = await authClient.identity();
        if (identity.version !== 2) throw new Error('This account should be on version 2.');
        const made = await authClient.rpc('identityUpgradeV3', { userId: user.id, identity });
        before = async (call) => {
            if (!call.endsWith('/security/finish')) return;
            before = () => {};
            await authClient.upgradeIdentityToV3(made);
        };
        await expect(authClient.changeSecurity(user, 'master-key', PASSWORD)).rejects.toThrow();
        await signInAgain(user);
        expect(await contacts.openIdentity(user.id)).toMatchObject({ identityVersion: 3 });
    });
});

describe('keys that can’t be made', () => {
    test('leave the account open, with the keys it has', async () => {
        serves.identity = false;
        const { id: userId } = await signUp();
        const identity = await stored();
        if (identity.version !== 2) throw new Error('This account should be on version 2.');
        await authClient.rpc('identityOpen', { userId, identity, history: [] });
        const damaged = {
            ...identity,
            encryptedSigningSeed: identity.encryptedEncryptionPrivateKey,
        };
        await expect(
            authClient.rpc('identityUpgradeV3', { userId, identity: damaged }),
        ).rejects.toThrow();
        expect(isOpen(userId)).toBe(true);
        // The worker too: what it opened is still there to replace the keys with.
        await expect(authClient.rpc('identitySucceed', { userId, identity })).resolves.toBeTruthy();
    });
});
