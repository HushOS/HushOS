import { randomBytes, randomUUID } from 'node:crypto';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from '@hushos/crypto';
import { createIdentity, type IdentityEnvelopeV2 } from '@hushos/crypto/identity';
import {
    upgradeToV3,
    type AnyIdentityEnvelope,
    type IdentityEnvelopeV3,
} from '@hushos/crypto/identity-v3';
import { openRecovery } from '@hushos/crypto/recovery';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadEdge, PASSWORD, type Edge, type Reply } from '@/test/auth-edge.server';

/*
 * An account stays on its newest keys (docs/identity-v3-design.md 8): every way it can replace, wrap again or
 * recover them, over HTTP and Postgres, with the keys and proofs the web's own worker makes. The server's switch
 * says who may come to version 3 and nothing of whoever is there, so all of it holds with it on and off.
 */
const serves = vi.hoisted(() => ({ identity: false }));
vi.mock('@hushos/env/identity-v3', () => ({ identityV3: serves }));

const CHANGED = 'Your account changed on another device. Reload and try again.';

/* Up to eight passwords stretched in one test, each a second or more on a busy machine. */
vi.setConfig({ testTimeout: 60_000 });

let edge: Edge;
beforeAll(async () => {
    edge = await loadEdge();
});
beforeEach(() => edge.resetDatabase());
afterAll(() => edge.closeDatabase());

/* A tab's worker. */
function worker() {
    const session = createCryptoSession();
    let id = 0;
    return <K extends keyof CryptoRequests>(operation: K, input: CryptoRequests[K]) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0]) as Promise<CryptoResults[K]>;
}
type Worker = ReturnType<typeof worker>;
type Device = { own: Worker; cookie: string; userId: string };

function took(reply: Reply) {
    if (reply.status !== 200) throw new Error(`${reply.status}: ${JSON.stringify(reply.body)}`);
    return reply.body;
}
/* The address confirmed, as the link in the email does it. */
async function confirmed(purpose: 'register' | 'recover', email: string) {
    const link = randomUUID();
    const enrollment = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + 3_600_000);
    const verificationTokenHash = edge.sha256(link);
    await edge.authRepository.createEnrollment({
        purpose,
        email,
        normalizedEmail: email,
        verificationTokenHash,
        expiresAt,
    });
    await edge.authRepository.verifyEnrollment(
        verificationTokenHash,
        edge.sha256(enrollment),
        expiresAt,
    );
    return enrollment;
}
async function signIn(email: string, password = PASSWORD): Promise<Device> {
    const own = worker();
    const started = await own('loginStart', { password });
    const challenge = took(await edge.call('POST', '/login/start', { email, ...started }));
    const reply = await edge.call('POST', '/login/finish', {
        attemptToken: challenge.attemptToken,
        ...(await own('loginFinish', challenge)),
    });
    const { user, envelope } = took(reply);
    await own('unlock', { userId: user.id, envelope });
    return { own, cookie: reply.session!, userId: user.id };
}
const read = async ({ cookie }: Device, path: string) =>
    took(await edge.call('GET', path, undefined, { cookie }));
const send = ({ cookie }: Device, path: string, body: object) =>
    edge.call('POST', path, body, { cookie });

const identityOf = async (device: Device): Promise<AnyIdentityEnvelope> =>
    (await read(device, '/identity')).identity;
/* What the server serves, opened by the worker: proven to be keys this account holds. */
async function opened(device: Device) {
    const identity = await identityOf(device);
    const { identities: history } = await read(device, '/identity/history');
    const { userId } = device;
    const open = await device.own('identityOpen', { userId, identity, history, refresh: true });
    return { identity, version: open.identityVersion, earlier: open.history.length };
}
async function phraseOf(device: Device) {
    const { recovery } = await read(device, '/recovery-key');
    const { phrase } = await device.own('backup', { userId: device.userId, recovery });
    return { phrase, recovery };
}

/* A new account on version 2, signed in on one device. */
async function onVersion2() {
    const email = `${randomUUID()}@hush.example`;
    const enrollment = await confirmed('register', email);
    const own = worker();
    const started = await own('registerStart', { password: PASSWORD });
    const challenge = took(await edge.call('POST', '/register/start', started, { enrollment }));
    const made = await own('registerFinish', challenge);
    took(await edge.call('POST', '/register/finish', { name: 'Maya', ...made }, { enrollment }));
    const device = await signIn(email);
    const old = (await identityOf(device)) as IdentityEnvelopeV2;
    const { phrase, recovery } = await phraseOf(device);
    const root = (await openRecovery(phrase, device.userId, recovery)).accountKey;
    return { ...device, email, old, root };
}
const upgradeOf = async ({ root, userId, old }: Awaited<ReturnType<typeof onVersion2>>) => {
    const { identity, link } = await upgradeToV3(root, userId, old);
    return { identity, signature: link.signature, accountKeyVersion: 1 };
};
/* The same account once a device upgraded it. */
async function onVersion3() {
    const account = await onVersion2();
    const switched = serves.identity;
    serves.identity = true;
    took(await send(account, '/identity/upgrade/v3', await upgradeOf(account)));
    serves.identity = switched;
    return { ...account, now: (await identityOf(account)) as IdentityEnvelopeV3 };
}

/* The master key changed, with what the worker made of it or something else in its place. */
async function changeMasterKey(
    device: Device,
    put = (update: CryptoResults['securityFinish']): object => update,
) {
    const action = 'master-key' as const;
    const started = await device.own('securityStart', { password: PASSWORD, action });
    const challenge = took(await send(device, '/security/start', { action, ...started }));
    const update = await device.own('securityFinish', challenge);
    return send(device, '/security/finish', {
        action,
        attemptToken: challenge.attemptToken,
        ...put(update),
    });
}
/* Signed in again after a change of its master key. */
async function signedInAfterChange(email: string) {
    expect((await changeMasterKey(await signIn(email))).status).toBe(200);
    return signIn(email);
}
const putSettingsKey = ({ cookie }: Device, body: object) =>
    edge.call('PUT', '/settings-key', body, { cookie });
async function replaceKeys(device: Device, identity: AnyIdentityEnvelope) {
    const { userId } = device;
    return send(
        device,
        '/identity/succession',
        await device.own('identitySucceed', { userId, identity }),
    );
}

describe.each([
    ['off', false],
    ['on', true],
])('with the switch %s', (_, on) => {
    beforeEach(() => {
        serves.identity = on;
    });

    describe('an account on version 3', () => {
        test('replaces its keys with version 3 ones', async () => {
            const maya = await onVersion3();
            await opened(maya);
            expect((await replaceKeys(maya, maya.now)).status).toBe(200);
            const after = await opened(maya);
            expect(after).toMatchObject({ version: 3, earlier: 2 });
            expect(after.identity.keyVersion).toBe(maya.now.keyVersion + 1);
            expect(after.identity.signingPublicKey).not.toBe(maya.now.signingPublicKey);
        });

        test('keeps the same keys when its master key changes', async () => {
            const maya = await onVersion3();
            expect((await changeMasterKey(maya)).status).toBe(200);
            const after = await opened(await signIn(maya.email));
            expect(after).toMatchObject({ version: 3, earlier: 1 });
            expect(after.identity.keysSignature).toBe(maya.now.keysSignature);
            expect(after.identity.wrappingSalt).not.toBe(maya.now.wrappingSalt);
        });

        test('takes no version 2 keys with a new master key', async () => {
            const maya = await onVersion3();
            // At the account's own key version, so that nothing but the identity itself can be what is refused.
            const identity = await createIdentity(maya.root, maya.userId, maya.now.keyVersion);
            const reply = await changeMasterKey(maya, (update) => ({ ...update, identity }));
            expect(reply.status).toBe(409);
            expect(await identityOf(maya)).toEqual(maya.now);
        });

        test('keeps the same keys when its password is reset by the recovery phrase', async () => {
            const maya = await onVersion3();
            const { phrase } = await phraseOf(maya);
            const enrollment = await confirmed('recover', maya.email);
            const own = worker();
            const password = 'another long password';
            const started = await own('registerStart', { password });
            const challenge = took(
                await edge.call('POST', '/recover/start', started, { enrollment }),
            );
            const { userId, attemptToken, credentialVersion } = challenge;
            const made = await own('recoverFinish', { ...challenge, phrase });
            took(
                await edge.call(
                    'POST',
                    '/recover/finish',
                    { userId, attemptToken, credentialVersion, ...made },
                    { enrollment },
                ),
            );
            const after = await opened(await signIn(maya.email, password));
            expect(after).toEqual({ identity: maya.now, version: 3, earlier: 1 });
        });

        test('takes no version 2 keys as a replacement, an upgrade or its first', async () => {
            const maya = await onVersion3();
            // A tab from before the upgrade: it has the account's version 2 keys open.
            const tab = await signIn(maya.email);
            const { userId, old } = maya;
            await tab.own('identityOpen', { userId, identity: old, history: [] });
            expect(await replaceKeys(tab, old)).toMatchObject({
                status: 409,
                body: { message: CHANGED },
            });
            const smaller = await createIdentity(maya.root, userId, maya.now.keyVersion);
            expect((await send(maya, '/identity/upgrade', { identity: smaller })).status).toBe(409);
            // Setting up answers yes to whatever is there already, and leaves it as it is.
            const first = await createIdentity(maya.root, userId, 1);
            expect((await send(maya, '/setup', { identity: first })).status).toBe(200);
            expect(await opened(maya)).toEqual({ identity: maya.now, version: 3, earlier: 1 });
        });
    });

    test('an account on version 2 replaces and wraps its keys as it always did', async () => {
        const sam = await onVersion2();
        await opened(sam);
        expect((await replaceKeys(sam, sam.old)).status).toBe(200);
        expect(await opened(sam)).toMatchObject({ version: 2, earlier: 1 });
        expect((await changeMasterKey(sam)).status).toBe(200);
        const after = await opened(await signIn(sam.email));
        expect(after).toMatchObject({ version: 2, earlier: 1 });
        expect(after.identity.keyVersion).toBe(sam.old.keyVersion + 1);
    });

    /* Once its master key was changed: the account key is at version 2, as the worker that signed in again says. */
    test.each([
        ['version 2', onVersion2],
        ['version 3', onVersion3],
    ])('new keys of %s name the account key they are sealed under', async (_, account) => {
        const { email } = await account();
        const device = await signedInAfterChange(email);
        const { identity } = await opened(device);
        const { userId } = device;
        const made = await device.own('identitySucceed', { userId, identity });
        expect(made.accountKeyVersion).toBe(2);
        for (const accountKeyVersion of [1, 3])
            expect(
                await send(device, '/identity/succession', { ...made, accountKeyVersion }),
            ).toMatchObject({ status: 409, body: { message: CHANGED } });
        expect(await identityOf(device)).toEqual(identity);
        expect((await send(device, '/identity/succession', made)).status).toBe(200);
        expect((await opened(device)).identity).toEqual(made.identity);
    });

    test('a request that names no account key is taken as before', async () => {
        const sam = await onVersion2();
        await opened(sam);
        const { userId, old: identity } = sam;
        const { accountKeyVersion: _, ...made } = await sam.own('identitySucceed', {
            userId,
            identity,
        });
        expect((await send(sam, '/identity/succession', made)).status).toBe(200);
        const { settingsKey } = await sam.own('settingsKeyCreate', { userId });
        expect((await putSettingsKey(sam, settingsKey)).status).toBe(200);
    });

    test('a settings key names the account key it is wrapped under', async () => {
        const { email } = await onVersion2();
        const device = await signedInAfterChange(email);
        const { userId } = device;
        const made = await device.own('settingsKeyCreate', { userId });
        expect(made.accountKeyVersion).toBe(2);
        for (const accountKeyVersion of [1, 3])
            expect(
                await putSettingsKey(device, { ...made.settingsKey, accountKeyVersion }),
            ).toMatchObject({ status: 409, body: { message: CHANGED } });
        const { settingsKey, accountKeyVersion } = made;
        expect((await putSettingsKey(device, { ...settingsKey, accountKeyVersion })).status).toBe(
            200,
        );
        expect((await read(device, '/settings')).settingsKey).toEqual(settingsKey);
    });

    test('version 3 keys sent as a replacement for version 2 ones are still told to update', async () => {
        const sam = await onVersion2();
        const made = await upgradeOf(sam);
        const signature = randomBytes(9382).toString('base64url');
        expect(
            await send(sam, '/identity/succession', { identity: made.identity, signature }),
        ).toMatchObject({ status: 409, body: { message: 'Update HushOS to replace your keys.' } });
        expect(await identityOf(sam)).toEqual(sam.old);
    });
});
