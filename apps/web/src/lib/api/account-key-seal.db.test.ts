import { randomBytes } from 'node:crypto';
import {
    deriveAccountKeySealKey,
    sealWrappedAccountKey,
} from '@hushos/crypto/account-key-seal/server';
import { KEY_STRETCHING, OPAQUE_IDENTIFIERS } from '@hushos/crypto';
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

const MINUTE = 60_000;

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

/* An instance where every account's key is sealed. */
async function sealed(accounts = 1) {
    const all: { who: Account; sent: ReturnType<typeof asSent> }[] = [];
    for (let made = 0; made < accounts; made++) {
        const who = await edge.account();
        all.push({ who, sent: asSent(await stored(who)) });
    }
    up = 31 * MINUTE;
    await envelopeOf(all[0]!.who);
    await ready();
    for (const { who } of all) expect(await plain(who)).toBe(false);
    return all;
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

const sealKey = async (setup: string) =>
    deriveAccountKeySealKey(new Uint8Array(Buffer.from(setup, 'base64url')));

describe('sealing stored account keys', () => {
    test('a process up for half an hour seals old rows after a sign-in, and every sign-in still gets its own bytes', async () => {
        const [first, second] = await sealed(2);
        for (const { who, sent } of [first!, second!]) {
            const row = await stored(who);
            // What the device stored is nowhere in the row.
            expect(row.encryptedKey.includes(Buffer.from(sent.encryptedKey, 'base64url'))).toBe(
                false,
            );
            expect(await envelopeOf(who)).toEqual(sent);
        }
        // The other two ways out: at the start of a password change, and behind the second step.
        const change = await changePassword(first!.who, 'another password entirely');
        expect(change.shown).toEqual(first!.sent);
        expect(await plain(first!.who)).toBe(false);
        expect(await envelopeOf(first!.who, 'another password entirely')).toEqual(change.sent);

        const session = (await edge.signIn(second!.who)).session!;
        const key = await deriveTwoStepKey(
            new Uint8Array(Buffer.from(await edge.serverSetup(), 'base64url')),
        );
        const { codes } = await edge.stepUnder(key, second!.who, session);
        const asked = await edge.signIn(second!.who, { twoStep: true });
        const stepped = await edge.call('POST', '/login/two-step', {
            token: asked.body.twoStep.token,
            proof: { kind: 'backup', code: codes[0]! },
        });
        expect(stepped.body.envelope).toEqual(second!.sent);
    }, 60_000);

    test('seals nothing before that: not at a sign-in, a readiness check or a reset', async () => {
        const who = await edge.account();
        up = 29 * MINUTE;
        await envelopeOf(who);
        await ready();
        const { reply } = await edge.reset(who, who.phrase, 'another password entirely');
        expect(reply.status).toBe(200);
        expect(await plain(who)).toBe(true);
        // Nor after it, until a password has been accepted: the setup may be the wrong one.
        up = 40 * MINUTE;
        await ready();
        expect(await plain(who)).toBe(true);
    }, 60_000);

    test('does not take the word of the newest accounts, which are all a wrong setup can sign in', async () => {
        const old = await edge.account();
        const older = await edge.account();
        const since = await edge.account();
        up = 31 * MINUTE;
        await envelopeOf(since);
        await ready();
        expect(await plain(old)).toBe(true);
        expect(await plain(older)).toBe(true);
        // Until one from before speaks for it.
        await envelopeOf(old);
        up += 2 * MINUTE;
        await ready();
        expect(await plain(older)).toBe(false);
    }, 60_000);

    test('once open, a reset is stored sealed at once', async () => {
        const who = (await sealed())[0]!.who;
        const { reply } = await edge.reset(who, who.phrase, 'another password entirely');
        expect(reply.status).toBe(200);
        expect(await plain(who)).toBe(false);
        const envelope = await envelopeOf(who, 'another password entirely');
        expect(envelope).toMatchObject({ envelopeVersion: 1, credentialVersion: 2 });
        expect(Buffer.from(envelope.encryptedKey, 'base64url')).toHaveLength(48);
    }, 60_000);
});

describe('beside the release before the seal', () => {
    /*
     * Its statements, as it sends them: it never names `envelope_version` when it changes a row,
     * and says 1 when it makes one. After a rollback, or beside this release in a rolling
     * update, it runs them over rows this release sealed.
     */
    test('what it writes over a sealed row is read as the plain envelope it is, then sealed again', async () => {
        const who = (await sealed())[0]!.who;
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
        // Its look for old rows is an hour away once none was left.
        up += 61 * MINUTE;
        await ready();
        expect(await plain(who)).toBe(false);
        expect(await envelopeOf(who)).toEqual(sent);
    }, 60_000);

    test('a row it makes is read, and sealed at the next look', async () => {
        await sealed();
        const who = await edge.account();
        const before = await stored(who);
        await run('delete from "account_keys" where "user_id" = $1', [who.userId]);
        await run(
            `insert into "account_keys" ("user_id", "key_version", "credential_version", "envelope_version",
                "wrapping_salt", "wrapping_nonce", "encrypted_key", "created_at", "updated_at")
             values ($1, default, default, $2, $3, $4, $5, default, default)`,
            [who.userId, 1, before.wrappingSalt, before.wrappingNonce, before.encryptedKey],
        );
        expect(await envelopeOf(who)).toEqual(asSent(before));
        up += 61 * MINUTE;
        await ready();
        expect(await plain(who)).toBe(false);
        expect(await envelopeOf(who)).toEqual(asSent(before));
    }, 60_000);

    test('it is told by the row’s version not to serve a sealed key', async () => {
        const who = (await sealed())[0]!.who;
        // The version is what it checks before answering (`supportedEnvelope`): anything but 1 is a 503.
        expect((await stored(who)).envelopeVersion).not.toBe(1);
        // And the table refuses a sealed key that says it is plain.
        await expect(
            run('update account_keys set envelope_version = 1 where user_id = $1', [who.userId]),
        ).rejects.toThrow('account_keys_envelope_supported');
    });
});

describe('a key this server cannot open', () => {
    test('is a 503 and an error in the log, never a wrong password, and the row stays as it was', async () => {
        const who = await edge.account();
        const row = await stored(who);
        const other = await sealKey(opaque.createSetup());
        const under = Buffer.from(
            await sealWrappedAccountKey({
                wrapped: new Uint8Array(row.encryptedKey),
                userId: who.userId,
                with: other,
            }),
        );
        await run(
            'update account_keys set envelope_version = 2, encrypted_key = $1 where user_id = $2',
            [under, who.userId],
        );
        // Said at the first readiness check, before anyone tries to sign in.
        await ready();
        const said = () =>
            edge.emitted.filter((event) =>
                JSON.stringify(event).includes('another OPAQUE_SERVER_SETUP'),
            );
        expect(said()).toHaveLength(1);
        expect(said()[0]).toMatchObject({ level: 'error', accounts: 1 });

        const reply = await edge.signIn(who);
        expect(reply.status).toBe(503);
        expect(reply.session).toBeUndefined();
        expect(JSON.stringify(reply.body)).not.toMatch(/password/i);

        up = 31 * MINUTE;
        await edge.signIn(who);
        await edge.quiet();
        await ready();
        expect((await stored(who)).encryptedKey).toEqual(under);
    }, 60_000);

    test('another account’s sealed key is refused too', async () => {
        const [one, two] = await sealed(2);
        const { encryptedKey } = await stored(one!.who);
        await run('update account_keys set encrypted_key = $1 where user_id = $2', [
            encryptedKey,
            two!.who.userId,
        ]);
        expect((await edge.signIn(two!.who)).status).toBe(503);
    }, 60_000);
});
