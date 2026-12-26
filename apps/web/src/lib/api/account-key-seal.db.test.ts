import { randomBytes } from 'node:crypto';
import {
    deriveAccountKeySealKey,
    sealWrappedAccountKey,
} from '@hushos/crypto/account-key-seal/server';
import { createCryptoSession, KEY_STRETCHING, OPAQUE_IDENTIFIERS } from '@hushos/crypto';
import { client, server as opaque } from '@hushos/crypto/server';
import { deriveTwoStepKey } from '@hushos/crypto/two-step/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadEdge, PASSWORD, type Account, type Edge } from '@/test/auth-edge.server';

/*
 * The stored account keys and the server's seal over them (docs/opaque-auth-design.md, "The
 * password envelope at rest"), through the HTTP edge, real OPAQUE and Postgres. What must hold:
 * the person gets back exactly the bytes their device stored, in every form a row can have,
 * and no row is ever sealed that the right setup could not open.
 */

const HALF_HOUR = 30 * 60_000;

let edge: Edge;
/* How long this process has been up, as it sees it. */
let up: number;

/* Each test is a process of its own: what one has learnt of the seal must not help the next. */
beforeEach(async () => {
    vi.resetModules();
    edge = await loadEdge();
    up = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => up);
    await edge.resetDatabase();
});
afterEach(async () => {
    await edge.closeDatabase();
    vi.restoreAllMocks();
});

const stored = async (who: Account) =>
    (await edge.db.select().from(edge.schema.accountKeys)).find(
        (row) => row.userId === who.userId,
    )!;
/* A statement as another program would send it. */
const run = (statement: string, values: unknown[]) => edge.db.$client.query(statement, values);
const plain = async (who: Account) => (await stored(who)).encryptedKey.length === 48;

/* A readiness check, and what it left running. */
async function ready() {
    expect((await edge.call('GET', '/ready', undefined, { api: '/api' })).status).toBe(200);
    await edge.quiet();
}

/* The envelope a sign-in answers with. */
async function envelopeOf(who: Account, password = PASSWORD) {
    const reply = await edge.signIn(who, { password });
    await edge.quiet();
    expect(reply.status).toBe(200);
    return reply.body.envelope;
}
const asSent = (row: Awaited<ReturnType<typeof stored>>) => ({
    envelopeVersion: 1,
    keyVersion: row.keyVersion,
    credentialVersion: row.credentialVersion,
    wrappingSalt: row.wrappingSalt.toString('base64url'),
    wrappingNonce: row.wrappingNonce.toString('base64url'),
    encryptedKey: row.encryptedKey.toString('base64url'),
});

/* An account whose key is sealed, and the envelope its device stored. */
async function sealed() {
    const who = await edge.account();
    const sent = asSent(await stored(who));
    up = HALF_HOUR;
    await envelopeOf(who);
    expect(await plain(who)).toBe(false);
    return { who, sent };
}

/* A password change as a device makes it: the envelope the server showed it, and the one it sent. */
async function changePassword(who: Account, to: string) {
    const cookie = (await edge.signIn(who)).session!;
    const registration = client.startRegistration({ password: to });
    const { challenge, proof } = await edge.passwordProof(
        '/security/start',
        { action: 'password', registrationRequest: registration.registrationRequest },
        { cookie },
    );
    const { registrationRecord } = client.finishRegistration({
        password: to,
        clientRegistrationState: registration.clientRegistrationState,
        registrationResponse: challenge.registrationResponse,
        identifiers: OPAQUE_IDENTIFIERS,
        keyStretching: KEY_STRETCHING,
    });
    const sent = {
        envelopeVersion: 1,
        keyVersion: challenge.envelope.keyVersion as number,
        credentialVersion: (challenge.envelope.credentialVersion as number) + 1,
        wrappingSalt: randomBytes(32).toString('base64url'),
        wrappingNonce: randomBytes(24).toString('base64url'),
        encryptedKey: randomBytes(48).toString('base64url'),
    };
    const reply = await edge.call(
        'POST',
        '/security/finish',
        { action: 'password', ...proof, registrationRecord, envelope: sent },
        { cookie },
    );
    expect(reply.status).toBe(200);
    return { shown: challenge.envelope, sent };
}

const SIGN_UP_PASSWORD = 'long enough words';
/* A sign-up with the keys the web's own worker makes, the email confirmed by its link. */
async function signUp() {
    const email = `${randomBytes(6).toString('hex')}@hush.example`;
    await edge.call('POST', '/register/email', { email });
    const { text } = edge.verifications.at(-1)!;
    const opened = await edge.call('POST', '/register/verify', {
        token: /#verify=([A-Za-z0-9_-]{43})/.exec(text)![1],
    });
    const enrollment = opened.enrollment!;
    const session = createCryptoSession();
    let id = 0;
    const own = (operation: string, input: unknown) =>
        session.handle({ id: ++id, operation, input } as Parameters<typeof session.handle>[0]);
    const started = await edge.call(
        'POST',
        '/register/start',
        await own('registerStart', { password: SIGN_UP_PASSWORD }),
        { enrollment },
    );
    const details = (await own('registerFinish', started.body)) as { envelope: unknown };
    const reply = await edge.call(
        'POST',
        '/register/finish',
        { name: 'Maya', ...details },
        { enrollment },
    );
    expect(reply.status).toBe(200);
    const who: Account = { userId: reply.body.user.id, email, phrase: '' };
    return { who, sent: details.envelope };
}

const sealKey = async (setup: string) =>
    deriveAccountKeySealKey(new Uint8Array(Buffer.from(setup, 'base64url')));

describe('sealing stored account keys', () => {
    test('a sign-in seals its own account’s key, and every way out still gives back what the device stored', async () => {
        const { who, sent } = await sealed();
        // What the device stored is nowhere in the row.
        const { encryptedKey } = await stored(who);
        expect(encryptedKey.includes(Buffer.from(sent.encryptedKey, 'base64url'))).toBe(false);
        expect(await envelopeOf(who)).toEqual(sent);
        // The other two ways out: at the start of a password change, and behind the second step.
        const change = await changePassword(who, 'another password entirely');
        expect(change.shown).toEqual(sent);
        expect(await plain(who)).toBe(false);
        expect(await envelopeOf(who, 'another password entirely')).toEqual(change.sent);

        const second = await sealed();
        const session = (await edge.signIn(second.who)).session!;
        const key = await deriveTwoStepKey(
            new Uint8Array(Buffer.from(await edge.serverSetup(), 'base64url')),
        );
        const { codes } = await edge.stepUnder(key, second.who, session);
        const asked = await edge.signIn(second.who, { twoStep: true });
        const stepped = await edge.call('POST', '/login/two-step', {
            token: asked.body.twoStep.token,
            proof: { kind: 'backup', code: codes[0]! },
        });
        expect(stepped.body.envelope).toEqual(second.sent);
    }, 60_000);

    test('seals nothing until the process has been up for half an hour, to the millisecond', async () => {
        const who = await edge.account();
        up = HALF_HOUR - 1;
        await envelopeOf(who);
        const { reply } = await edge.reset(who, who.phrase, 'another password entirely');
        expect(reply.status).toBe(200);
        expect(await plain(who)).toBe(true);
        up = HALF_HOUR;
        await envelopeOf(who, 'another password entirely');
        expect(await plain(who)).toBe(false);
    }, 60_000);

    test('a wrong setup pasted in seals the accounts made under it and leaves the others as they were', async () => {
        const right = process.env.OPAQUE_SERVER_SETUP!;
        const old = await edge.account();
        const before = await stored(old);
        /* The same database, under another process with this setup. */
        const restart = async (setup: string) => {
            await edge.closeDatabase();
            vi.resetModules();
            up = 0;
            edge = await loadEdge({ OPAQUE_SERVER_SETUP: setup });
        };
        await restart(opaque.createSetup());
        const since = [await edge.account(), await edge.account()];
        up = HALF_HOUR;
        for (const who of since) await envelopeOf(who);
        expect((await edge.signIn(old)).status).toBe(401);
        await ready();
        expect(await plain(since[0]!)).toBe(false);
        expect(await stored(old)).toEqual(before);
        await restart(right);
        expect(await envelopeOf(old)).toEqual(asSent(before));
    }, 60_000);

    test('a wrong password seals nothing', async () => {
        const who = await edge.account();
        up = HALF_HOUR;
        expect((await edge.signIn(who, { password: 'not the password' })).status).toBe(401);
        await edge.quiet();
        expect(await plain(who)).toBe(true);
    }, 60_000);

    test('a reset is stored sealed at once', async () => {
        const who = await edge.account();
        up = HALF_HOUR;
        const { reply } = await edge.reset(who, who.phrase, 'another password entirely');
        expect(reply.status).toBe(200);
        expect(await plain(who)).toBe(false);
        const envelope = await envelopeOf(who, 'another password entirely');
        expect(envelope).toMatchObject({ envelopeVersion: 1, credentialVersion: 2 });
        expect(Buffer.from(envelope.encryptedKey, 'base64url')).toHaveLength(48);
    }, 60_000);
});

describe('a start on one server, a finish on another with a wrong setup', () => {
    /* Two servers on one database, both up for half an hour. The accounts belong to `right`. */
    let right: Edge;
    let wrong: Edge;
    let who: Account;
    let sent: ReturnType<typeof asSent>;
    beforeEach(async () => {
        right = edge;
        who = await right.account();
        sent = asSent(await stored(who));
        vi.resetModules();
        wrong = await loadEdge({ OPAQUE_SERVER_SETUP: opaque.createSetup() });
        wrong.startsOn(right);
        up = HALF_HOUR;
        edge = wrong;
    });
    afterEach(async () => {
        await wrong.closeDatabase();
        edge = right;
    });

    /* Nothing sealed; and the server the password belongs to lets the person in, and seals it. */
    async function kept(person: Account, password: string, envelope: unknown) {
        expect(await plain(person)).toBe(true);
        edge = right;
        expect(await envelopeOf(person, password)).toEqual(envelope);
        expect(await plain(person)).toBe(false);
        expect(await envelopeOf(person, password)).toEqual(envelope);
    }

    test('a sign-in leaves the row as it is', async () => {
        expect(await envelopeOf(who)).toEqual(sent);
        await kept(who, PASSWORD, sent);
    }, 60_000);

    test('a password change is stored plain', async () => {
        const change = await changePassword(who, 'another password entirely');
        await kept(who, 'another password entirely', change.sent);
    }, 60_000);

    test('a reset is stored plain', async () => {
        const { reply } = await edge.reset(who, who.phrase, 'another password entirely');
        expect(reply.status).toBe(200);
        await kept(who, 'another password entirely', asSent(await stored(who)));
    }, 60_000);

    test('a sign-up is stored plain', async () => {
        const made = await signUp();
        await kept(made.who, SIGN_UP_PASSWORD, made.sent);
    }, 60_000);

    test('and with one server, or two with one setup, each is sealed at once', async () => {
        edge = right;
        const made = await signUp();
        expect(await plain(made.who)).toBe(false);
        expect(await envelopeOf(made.who, SIGN_UP_PASSWORD)).toEqual(made.sent);
    }, 60_000);

    test('what a server from before started seals nothing', async () => {
        edge = right;
        const { proof } = await edge.passwordProof('/login/start', { email: who.email });
        // It names the columns it knows, and this isn't one.
        await run('update opaque_login_attempts set seal_key_id = null', []);
        expect((await edge.call('POST', '/login/finish', proof)).status).toBe(200);
        await edge.quiet();
        expect(await plain(who)).toBe(true);
    }, 60_000);
});

describe('beside the release before the seal', () => {
    /*
     * Its statements, as it sends them: it never names `envelope_version` when it changes a row,
     * and says 1 when it makes one. After a rollback, or beside this release in a rolling
     * update, it runs them over rows this release sealed.
     */
    test('what it writes over a sealed row is read as the plain envelope it is, then sealed again', async () => {
        const { who } = await sealed();
        const written = {
            salt: randomBytes(32),
            nonce: randomBytes(24),
            key: randomBytes(48),
        };
        await run(
            `update "account_keys" set "key_version" = $1, "wrapping_salt" = $2, "wrapping_nonce" = $3,
                "encrypted_key" = $4, "credential_version" = $5, "updated_at" = $6
             where "account_keys"."user_id" = $7`,
            [1, written.salt, written.nonce, written.key, 1, new Date(), who.userId],
        );
        const sent = {
            envelopeVersion: 1,
            keyVersion: 1,
            credentialVersion: 1,
            wrappingSalt: written.salt.toString('base64url'),
            wrappingNonce: written.nonce.toString('base64url'),
            encryptedKey: written.key.toString('base64url'),
        };
        expect(await envelopeOf(who)).toEqual(sent);
        expect(await plain(who)).toBe(false);
        expect(await envelopeOf(who)).toEqual(sent);
    }, 60_000);

    test('a row it makes is read, and sealed at that sign-in', async () => {
        const who = await edge.account();
        const before = await stored(who);
        up = HALF_HOUR;
        await run('delete from "account_keys" where "user_id" = $1', [who.userId]);
        await run(
            `insert into "account_keys" ("user_id", "key_version", "credential_version", "envelope_version",
                "wrapping_salt", "wrapping_nonce", "encrypted_key", "created_at", "updated_at")
             values ($1, default, default, $2, $3, $4, $5, default, default)`,
            [who.userId, 1, before.wrappingSalt, before.wrappingNonce, before.encryptedKey],
        );
        expect(await envelopeOf(who)).toEqual(asSent(before));
        expect(await plain(who)).toBe(false);
        expect(await envelopeOf(who)).toEqual(asSent(before));
    }, 60_000);

    test('it is told by the row’s version not to serve a sealed key', async () => {
        const { who } = await sealed();
        // The version is what it checks before answering (`supportedEnvelope`): anything but 1 is a 503.
        expect((await stored(who)).envelopeVersion).not.toBe(1);
        // And the table refuses a sealed key that says it is plain.
        await expect(
            run('update account_keys set envelope_version = 1 where user_id = $1', [who.userId]),
        ).rejects.toThrow('account_keys_envelope_supported');
    });
});

describe('a key this server cannot open', () => {
    test('is a 503 before any session, device or second step, never a wrong password, and the row stays as it was', async () => {
        const who = await edge.account();
        const session = (await edge.signIn(who)).session!;
        const row = await stored(who);
        const other = await sealKey(opaque.createSetup());
        const under = Buffer.from(
            await sealWrappedAccountKey({
                wrapped: new Uint8Array(row.encryptedKey),
                userId: who.userId,
                credentialVersion: 1,
                with: other,
            }),
        );
        await run(
            'update account_keys set envelope_version = 2, encrypted_key = $1 where user_id = $2',
            [under, who.userId],
        );
        // Said at the first readiness check, before anyone tries to sign in, and once.
        await ready();
        up = HALF_HOUR;
        await ready();
        const said = edge.emitted.filter((event) =>
            JSON.stringify(event).includes('another OPAQUE_SERVER_SETUP'),
        );
        expect(said).toHaveLength(1);
        expect(said[0]).toMatchObject({ level: 'error', accounts: 1 });

        const left = async () => ({
            sessions: (await edge.db.select().from(edge.schema.sessions)).length,
            devices: (await edge.db.select().from(edge.schema.accountDevices)).length,
            steps: (await edge.db.select().from(edge.schema.twoStepAttempts)).length,
        });
        const before = await left();
        const refused = async () => {
            // Nor does it say a sign-in would work (`/two-step/check`).
            const { proof } = await edge.passwordProof('/two-step/reauth', {}, { cookie: session });
            const check = await edge.call('POST', '/two-step/check', proof, { cookie: session });
            expect(check.status).toBe(503);
            const reply = await edge.signIn(who, { twoStep: true });
            await edge.quiet();
            expect(reply.status).toBe(503);
            expect(reply.session).toBeUndefined();
            expect(JSON.stringify(reply.body)).not.toMatch(/password/i);
            expect(await left()).toEqual(before);
        };
        await refused();
        await edge.stepUnder(
            await deriveTwoStepKey(
                new Uint8Array(Buffer.from(await edge.serverSetup(), 'base64url')),
            ),
            who,
            session,
        );
        Object.assign(before, await left());
        await refused();
        expect((await stored(who)).encryptedKey).toEqual(under);
    }, 60_000);

    test('another account’s sealed key is refused too', async () => {
        const one = await sealed();
        const two = await sealed();
        const { encryptedKey } = await stored(one.who);
        await run('update account_keys set encrypted_key = $1 where user_id = $2', [
            encryptedKey,
            two.who.userId,
        ]);
        expect((await edge.signIn(two.who)).status).toBe(503);
    }, 60_000);
});

describe('a setup in the environment and in the database', () => {
    const warned = () =>
        edge.emitted.filter((event) =>
            JSON.stringify(event).includes('the database still holds a server setup'),
        );
    test('is told to the operator until the row is gone', async () => {
        await edge.db
            .insert(edge.schema.serverSecrets)
            .values({ name: 'opaque-setup:primary', value: process.env.OPAQUE_SERVER_SETUP! });
        await ready();
        expect(warned()).toHaveLength(1);
        expect(warned()[0]).toMatchObject({ level: 'warn' });
        // Never what it holds.
        expect(JSON.stringify(edge.emitted)).not.toContain(process.env.OPAQUE_SERVER_SETUP!);

        await edge.db.delete(edge.schema.serverSecrets);
        await edge.closeDatabase();
        vi.resetModules();
        edge = await loadEdge({ OPAQUE_SERVER_SETUP: process.env.OPAQUE_SERVER_SETUP! });
        await ready();
        expect(warned()).toEqual([]);
    }, 60_000);

    test('is not said of an instance that keeps it in the database alone', async () => {
        await edge.closeDatabase();
        vi.resetModules();
        edge = await loadEdge({}, { setup: 'database' });
        await edge.resetDatabase();
        await ready();
        expect(await edge.db.select().from(edge.schema.serverSecrets)).not.toEqual([]);
        expect(warned()).toEqual([]);
    }, 60_000);
});
