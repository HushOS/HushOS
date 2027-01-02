import { createIdentity, type IdentityEnvelopeV2 } from '@hushos/crypto/identity';
import {
    createIdentityV3,
    replaceIdentityV3,
    upgradeToV3,
    type IdentityEnvelopeV3,
} from '@hushos/crypto/identity-v3';
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * Version 3 keys at the account's edge (docs/identity-v3-design.md 2 and 8):
 * what gets past the switch and what doesn't, and what a contact is told. The
 * envelopes and links are the web's own; the repository is recorded, not
 * trusted, and has tests of its own on Postgres (packages/db/src/auth.v3.test.ts).
 */
process.env.APP_ORIGIN = 'https://hush.example';
process.env.OPAQUE_SERVER_SETUP = 'A'.repeat(120);
process.env.TRUSTED_PROXY_HEADER = 'x-forwarded-for';
process.env.EMAIL_ADAPTER = 'log';
process.env.EMAIL_FROM = 'HushOS <hushos@hushos.test>';

const USER = { id: '1c8f2d3e-4e5b-4c6d-9e7f-8091a2b3c4d5', credentialVersion: 1 };
const TOKEN = 'k'.repeat(43);
const open = vi.hoisted(() => ({ identity: false, files: false }));
vi.mock('@hushos/env/identity-v3', () => ({ identityV3: open }));

type Row = Record<string, unknown>;
const reached: { call: string; identity: Row }[] = [];
let found: Row = {};
let links: Row[] = [];
vi.mock('@hushos/db', () => {
    const record = (call: string) => async (input: { identity: Row }) => {
        reached.push({ call, identity: input.identity });
        return { status: 'ok', keyVersion: 2, current: input.identity };
    };
    return {
        adminRepository: {},
        groupsRepository: {},
        accountKeysRepository: {},
        billingRepository: {},
        twoStepRepository: {},
        authRepository: {
            getSession: async () => ({ user: USER }),
            consumeRateLimit: async () => true,
            identityKeysHold: async () => true,
            getAccountKeyVersion: async () => 1,
            initializeAccount: async (input: { identity: Row }) => {
                reached.push({ call: 'setup', identity: input.identity });
                return true;
            },
            upgradeToV3: record('upgrade'),
            upgradeIdentity: record('upgrade to 2'),
            succeedIdentity: record('replace'),
            lookupIdentity: async () => found,
            upgradeLinkOf: async () => links[0] ?? null,
            successionChain: async () => links,
        },
    };
});
const auth = await import('./server');

const root = crypto.getRandomValues(new Uint8Array(32));
let old: IdentityEnvelopeV2;
let fresh: IdentityEnvelopeV3;
let made: Awaited<ReturnType<typeof upgradeToV3>>;
beforeAll(async () => {
    old = await createIdentity(root, USER.id);
    fresh = await createIdentityV3(root, USER.id);
    made = await upgradeToV3(root, USER.id, old);
});
beforeEach(() => {
    reached.length = 0;
    links = [];
    open.identity = false;
});

describe('the switch', () => {
    const asks = {
        'a new account': () => auth.initializeAccount(TOKEN, { identity: fresh }),
        'an upgrade': () =>
            auth.upgradeIdentityToV3(TOKEN, {
                identity: made.identity,
                signature: made.link.signature,
                accountKeyVersion: 1,
            }),
    };
    test.each(Object.entries(asks))('off, takes no version 3 keys for %s', async (_, ask) => {
        await expect(ask()).rejects.toMatchObject({ status: 400 });
        expect(reached).toEqual([]);
        open.identity = true;
        await ask();
        expect(reached.map(({ identity }) => identity.version)).toEqual([3]);
    });

    test('off, still lets an account that has them replace them', async () => {
        const next = await replaceIdentityV3(root, USER.id, made.identity);
        await auth.succeedIdentity(TOKEN, {
            identity: next.identity,
            signature: next.link.signature,
        });
        expect(reached).toMatchObject([{ call: 'replace', identity: { version: 3 } }]);
        // Signed the way version 2 is, there is no new identity's signature in it.
        await expect(
            auth.succeedIdentity(TOKEN, {
                identity: next.identity,
                signature: Buffer.alloc(3373, 1).toString('base64url'),
            }),
        ).rejects.toMatchObject({ status: 400 });
        expect(reached).toHaveLength(1);
    });

    test('doesn’t turn the older upgrade into a way in without a link', async () => {
        open.identity = true;
        await expect(
            auth.upgradeIdentity(TOKEN, { identity: made.identity }),
        ).rejects.toMatchObject({ status: 400 });
        expect(reached).toEqual([]);
    });

    test('takes no envelope that says 3 and holds version 2 keys', async () => {
        open.identity = true;
        await expect(
            auth.initializeAccount(TOKEN, { identity: { ...old, version: 3 } }),
        ).rejects.toMatchObject({ status: 400 });
        expect(reached).toEqual([]);
    });
});

describe('what a contact is served', () => {
    const raw = (value: string) => Buffer.from(value, 'base64url');
    const served = (identity: IdentityEnvelopeV2 | IdentityEnvelopeV3) => ({
        userId: USER.id,
        name: 'Maya',
        email: 'maya@hushos.test',
        identityVersion: identity.version,
        keyVersion: identity.keyVersion,
        encryptionPublicKey: raw(identity.encryptionPublicKey),
        signingPublicKey: raw(identity.signingPublicKey),
        mlDsaPublicKey: raw(identity.mlDsa.publicKey),
        kemPublicKey: raw(identity.kem.publicKey),
        keysSignature: raw(identity.keysSignature),
    });
    const linkRow = () => ({
        oldKeyVersion: made.link.oldKeyVersion,
        newKeyVersion: made.link.newKeyVersion,
        oldEncryptionPublicKey: raw(made.link.oldEncryptionPublicKey),
        oldSigningPublicKey: raw(made.link.signingPublicKey),
        oldMlDsaPublicKey: raw(made.link.oldMlDsaPublicKey),
        newEncryptionPublicKey: raw(made.link.newEncryptionPublicKey),
        newSigningPublicKey: raw(made.link.signingPublicKey),
        newMlDsaPublicKey: raw(made.link.newMlDsaPublicKey),
        newKemPublicKey: raw(made.link.newKemPublicKey),
        signature: raw(made.link.signature),
        consent: null,
    });

    test('has the upgrade beside the keys it led to, exactly as it was made', async () => {
        found = served(made.identity);
        links = [linkRow()];
        const { contact } = await auth.lookupContact(TOKEN, 'maya@hushos.test', '192.0.2.1');
        expect(contact.identityVersion).toBe(3);
        expect(contact.upgrade).toEqual({ kind: 'upgrade', ...made.link });
        expect(await auth.contactSuccession(TOKEN, USER.id, 1, '192.0.2.1')).toEqual({
            links: [{ kind: 'upgrade', ...made.link }],
        });
    });

    test('is what it always was for somebody on version 2', async () => {
        found = served(old);
        links = [{ ...linkRow(), signature: Buffer.alloc(3373, 1) }];
        const { contact } = await auth.lookupContact(TOKEN, 'maya@hushos.test', '192.0.2.1');
        expect(Object.keys(contact).sort()).toEqual(
            [
                'userId',
                'name',
                'email',
                'keyVersion',
                'identityVersion',
                'encryptionPublicKey',
                'signingPublicKey',
                'mlDsaPublicKey',
                'kemPublicKey',
                'keysSignature',
            ].sort(),
        );
        // Released apps read a link that has no kind.
        const chain = await auth.contactSuccession(TOKEN, USER.id, 1, '192.0.2.1');
        expect(chain.links[0]).not.toHaveProperty('kind');
        expect(chain.links[0]).toMatchObject({ consent: null });
    });
});
