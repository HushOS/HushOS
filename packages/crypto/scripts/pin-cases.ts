import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { fingerprint } from '../src/primitives/fingerprint';
import { metadataStatement } from '../src/primitives/signatures';
import { keyCommitment, pinKeysOfServed } from '../src/trust/pins';

/*
 * Writes crates/hushos-core/fixtures/pin-cases.json: the pin rules of
 * docs/optional-verification.md 2 (first-seen pins, key commitments, a pin
 * compared with served keys, the guard's rule without a chain, a kept
 * admission told by its keys, whose keys an old key version was, which links can
 * be read, which served identities hold, which keys never signed version 1 and
 * what a pin and a guard note of them, and how the 0.10.0 apps read a
 * first-seen pin),
 * as cases both twins must decide alike: packages/drive/src/pin-cases.test.ts
 * and crates/hushos-core/tests/pin_cases.rs. Every expected outcome is stated
 * here by hand; only the keys, their digests and their commitments are
 * computed. Run with `bun packages/crypto/scripts/pin-cases.ts`.
 */

const fixture = new URL('../../../crates/hushos-core/fixtures/pin-cases.json', import.meta.url);
const b64 = (length: number, fill: number) =>
    Buffer.from(new Uint8Array(length).fill(fill)).toString('base64url');
const USER = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d';
const ADMIN = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const GROUP = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';

/* The keys the server serves, made of four fill bytes. */
const served = (
    [x, ed, mlDsa, kem]: [number, number, number, number],
    keyVersion = 1,
): {
    keyVersion: number;
    encryptionPublicKey: string;
    signingPublicKey: string;
    mlDsaPublicKey: string | null;
    kemPublicKey: string | null;
} => ({
    keyVersion,
    encryptionPublicKey: b64(32, x),
    signingPublicKey: b64(32, ed),
    mlDsaPublicKey: b64(1952, mlDsa),
    kemPublicKey: b64(1184, kem),
});
const pin = async (
    fills: [number, number, number, number],
    form: 'verified' | 'seen',
    keyVersion = 1,
) => pinKeysOfServed(served(fills, keyVersion) as never, form);
const commitment = async (fills: [number, number, number, number]) =>
    (await keyCommitment(await pin(fills, 'seen')))!;

const K1: [number, number, number, number] = [1, 2, 3, 4];
const K2: [number, number, number, number] = [9, 10, 11, 12];
const C1 = await commitment(K1);
const C2 = await commitment(K2);
const seen1 = await pin(K1, 'seen');
const verified1 = await pin(K1, 'verified');
const { mlDsaPublicKeyHash: _ml, kemPublicKeyHash: _kem, ...classical1 } = seen1;

const trust = [
    { name: 'verified', pin: verified1, trust: 'verified', commitment: C1 },
    { name: 'first-seen', pin: seen1, trust: 'seen', commitment: C1 },
    {
        name: 'first-seen with a fingerprint over other keys written in',
        pin: { ...seen1, fingerprint: (await pin(K2, 'verified')).fingerprint },
        trust: 'invalid',
        commitment: C1,
    },
    {
        name: 'first-seen with a blank that is not empty',
        pin: { ...seen1, fingerprint: ' ' },
        trust: 'invalid',
        commitment: C1,
    },
    {
        name: 'legacy: no lattice digests',
        pin: { ...classical1, fingerprint: verified1.fingerprint },
        trust: 'legacy',
        commitment: null,
    },
    {
        name: 'legacy: an empty ML-DSA digest',
        pin: { ...seen1, mlDsaPublicKeyHash: '' },
        trust: 'legacy',
        commitment: null,
    },
    {
        name: 'no ML-KEM digest',
        pin: { ...seen1, kemPublicKeyHash: null },
        trust: 'invalid',
        commitment: null,
    },
    {
        name: 'an upper-case digest',
        pin: { ...(await pin([1, 2, 3, 0xab], 'seen')), kemPublicKeyHash: 'AB'.repeat(32) },
        trust: 'invalid',
        commitment: null,
    },
    {
        name: 'a padded key',
        pin: { ...seen1, signingPublicKey: `${seen1.signingPublicKey}=` },
        trust: 'invalid',
        commitment: null,
    },
];

const comparisons = [
    { name: 'first-seen, the same keys', pin: seen1, served: served(K1), expected: 'same' },
    { name: 'verified, the same keys', pin: verified1, served: served(K1), expected: 'same' },
    {
        name: 'first-seen, another ML-DSA key',
        pin: seen1,
        served: { ...served(K1), mlDsaPublicKey: b64(1952, 7) },
        expected: 'changed',
    },
    {
        name: 'first-seen, another ML-KEM key',
        pin: seen1,
        served: { ...served(K1), kemPublicKey: b64(1184, 7) },
        expected: 'changed',
    },
    {
        name: 'first-seen, no ML-DSA key',
        pin: seen1,
        served: { ...served(K1), mlDsaPublicKey: null },
        expected: 'changed',
    },
    {
        name: 'first-seen, other keys at a higher version',
        pin: seen1,
        served: served(K2, 2),
        expected: 'succession',
    },
    {
        name: 'first-seen, other keys at the same version',
        pin: seen1,
        served: served(K2, 1),
        expected: 'changed',
    },
    {
        name: 'first-seen, other keys at a higher version without an ML-KEM key',
        pin: seen1,
        served: { ...served(K2, 2), kemPublicKey: null },
        expected: 'changed',
    },
    {
        name: 'legacy, the same classical keys',
        pin: { ...classical1, fingerprint: verified1.fingerprint },
        served: served(K1),
        expected: 'recheck',
    },
    {
        name: 'legacy, other keys at a higher version',
        pin: { ...classical1, fingerprint: verified1.fingerprint },
        served: served(K2, 2),
        expected: 'changed',
    },
    {
        name: 'invalid, other keys at a higher version: never followed',
        pin: { ...seen1, fingerprint: (await pin(K2, 'verified')).fingerprint },
        served: served(K2, 2),
        expected: 'changed',
    },
];

/*
 * A canonical base64url key written another way that a lenient decoder reads as the same bytes:
 * with padding, or with the last character's spare bits set (Codex review of #206, P2).
 */
const padded = (key: string) => `${key}=`;
const spareBits = (key: string) => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(key.at(-1)!);
    return key.slice(0, -1) + alphabet[last + 1];
};
for (const [what, change] of [
    ['padded', padded],
    ['with spare bits set', spareBits],
] as const) {
    comparisons.push(
        {
            name: `first-seen, the same ML-DSA key ${what}: never the same keys`,
            pin: seen1,
            served: { ...served(K1), mlDsaPublicKey: change(served(K1).mlDsaPublicKey!) },
            expected: 'changed',
        },
        {
            name: `first-seen, the same ML-KEM key ${what}: never the same keys`,
            pin: seen1,
            served: { ...served(K1), kemPublicKey: change(served(K1).kemPublicKey!) },
            expected: 'changed',
        },
        {
            name: `verified, the same ML-DSA key ${what}: never the same keys`,
            pin: verified1,
            served: { ...served(K1), mlDsaPublicKey: change(served(K1).mlDsaPublicKey!) },
            expected: 'changed',
        },
    );
}

/* Written out from the digests, not by the function the cases are for. */
const digest = (length: number, fill: number) =>
    createHash('sha256').update(new Uint8Array(length).fill(fill)).digest();
const larger = (print: string) => ({
    encryptionPublicKey: b64(32, 1),
    signingPublicKey: b64(32, 2),
    mlDsaPublicKeyHash: digest(2592, 3).toString('hex'),
    kemPublicKeyHash: digest(1568, 4).toString('hex'),
    keyVersion: 3,
    fingerprint: print,
});
const LARGER = {
    seen: larger(''),
    verified: larger(
        await fingerprint(
            new Uint8Array(32).fill(1),
            new Uint8Array(32).fill(2),
            digest(2592, 3),
            digest(1568, 4),
        ),
    ),
};

const servedPins = [
    { name: 'first-seen', served: served(K1, 3), form: 'seen', expected: await pin(K1, 'seen', 3) },
    {
        name: 'verified',
        served: served(K1, 3),
        form: 'verified',
        expected: await pin(K1, 'verified', 3),
    },
    // The larger keys (docs/identity-v3-design.md 1): both of them, never one of each.
    ...(['seen', 'verified'] as const).map((form) => ({
        name: `the larger keys, ${form}`,
        served: { ...served(K1, 3), mlDsaPublicKey: b64(2592, 3), kemPublicKey: b64(1568, 4) },
        form,
        expected: LARGER[form],
    })),
    {
        name: 'the larger ML-DSA key beside the smaller ML-KEM key',
        served: { ...served(K1), mlDsaPublicKey: b64(2592, 3) },
        form: 'seen',
        expected: null,
    },
    {
        name: 'the larger ML-KEM key beside the smaller ML-DSA key',
        served: { ...served(K1), kemPublicKey: b64(1568, 4) },
        form: 'seen',
        expected: null,
    },
    {
        name: 'a padded key',
        served: { ...served(K1), signingPublicKey: `${b64(32, 2)}=` },
        form: 'seen',
        expected: null,
    },
    {
        name: 'an ML-KEM key one byte short',
        served: { ...served(K1), kemPublicKey: b64(1183, 4) },
        form: 'seen',
        expected: null,
    },
    {
        name: 'an ML-DSA key with its spare bits set',
        served: { ...served(K1), mlDsaPublicKey: spareBits(b64(1952, 3)) },
        form: 'seen',
        expected: null,
    },
    {
        name: 'a padded ML-KEM key',
        served: { ...served(K1), kemPublicKey: padded(b64(1184, 4)) },
        form: 'seen',
        expected: null,
    },
    {
        name: 'key version 0',
        served: served(K1, 0),
        form: 'seen',
        expected: null,
    },
];

/* This device's guard entry for the person: the keys of K1, as it last acted on them. */
const guard = {
    revision: 3,
    keyVersion: 1,
    encryptionPublicKey: seen1.encryptionPublicKey,
    signingPublicKey: seen1.signingPublicKey,
    mlDsaPublicKeyHash: seen1.mlDsaPublicKeyHash,
    kemPublicKeyHash: seen1.kemPublicKeyHash,
    previousSigningKeys: [],
    verified: false,
};
const guards = [
    { name: 'no entry: first use', guard: null, pin: seen1, expected: 'first-use' },
    { name: 'no entry and no pin: first use', guard: null, pin: null, expected: 'first-use' },
    { name: 'unreadable: never first use', guard: 'unreadable', pin: seen1, expected: 'unchecked' },
    { name: 'the guard’s keys, first-seen', guard, pin: seen1, expected: 'agrees' },
    { name: 'the guard’s keys, verified', guard, pin: verified1, expected: 'agrees' },
    {
        name: 'a stale verified pin of other keys',
        guard,
        pin: await pin(K2, 'verified'),
        expected: 'changed',
    },
    { name: 'other keys, first-seen', guard, pin: await pin(K2, 'seen'), expected: 'changed' },
    {
        name: 'only the ML-KEM key moved',
        guard,
        pin: await pin([1, 2, 3, 12], 'seen'),
        expected: 'changed',
    },
    { name: 'the pin dropped from the settings', guard, pin: null, expected: 'changed' },
    {
        name: 'a legacy pin of the guard’s classical keys',
        guard,
        pin: { ...classical1, fingerprint: verified1.fingerprint },
        expected: 'changed',
    },
    {
        name: 'the guard’s keys under a forged fingerprint',
        guard,
        pin: { ...seen1, fingerprint: (await pin(K2, 'verified')).fingerprint },
        expected: 'changed',
    },
];

const entry = (admits: unknown) => ({
    v: 1,
    id: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c',
    groupId: GROUP,
    route: { kind: 'admit', userId: USER },
    body: { expectedRevision: 3 },
    stagedEnvelope: '',
    state: 'ready',
    attempts: 0,
    joinCode: null,
    ...(admits === undefined ? {} : { admits }),
});
const admissions = [
    {
        name: 'staged over the pin’s keys',
        entry: entry({ userId: USER, keys: C1 }),
        pin: { userId: USER, keys: C1 },
        expected: 'send',
    },
    {
        name: 'the pin moved to other keys',
        entry: entry({ userId: USER, keys: C1 }),
        pin: { userId: USER, keys: C2 },
        expected: 'hold',
    },
    {
        name: 'from before: a fingerprint that is the pin’s key commitment',
        entry: entry({ userId: USER, fingerprint: C1 }),
        pin: { userId: USER, keys: C1 },
        expected: 'send',
    },
    {
        name: 'from before: a fingerprint over other keys',
        entry: entry({ userId: USER, fingerprint: C2 }),
        pin: { userId: USER, keys: C1 },
        expected: 'hold',
    },
    {
        name: 'a first-seen fingerprint against a first-seen fingerprint',
        entry: entry({ userId: USER, fingerprint: '' }),
        pin: { userId: USER, keys: '' },
        expected: 'hold',
    },
    {
        name: 'a first-seen fingerprint against keys',
        entry: entry({ userId: USER, fingerprint: '' }),
        pin: { userId: USER, keys: C1 },
        expected: 'hold',
    },
    {
        name: 'both fields: keys decide, against the fingerprint’s keys',
        entry: entry({ userId: USER, keys: C2, fingerprint: C1 }),
        pin: { userId: USER, keys: C1 },
        expected: 'hold',
    },
    {
        name: 'both fields: keys decide, against their own',
        entry: entry({ userId: USER, keys: C2, fingerprint: C1 }),
        pin: { userId: USER, keys: C2 },
        expected: 'send',
    },
    {
        name: 'keys that are not a string: no fall back to the fingerprint',
        entry: entry({ userId: USER, keys: null, fingerprint: C1 }),
        pin: { userId: USER, keys: C1 },
        expected: 'hold',
    },
    {
        name: 'no admits at all',
        entry: entry(undefined),
        pin: { userId: USER, keys: C1 },
        expected: 'hold',
    },
    {
        name: 'no pin of them',
        entry: entry({ userId: USER, keys: C1 }),
        pin: null,
        expected: 'hold',
    },
    {
        name: 'admits names someone else',
        entry: entry({ userId: ADMIN, keys: C1 }),
        pin: { userId: USER, keys: C1 },
        expected: 'hold',
    },
];

const app = {
    userId: USER,
    email: 'maya@example.com',
    name: 'Maya',
    pinnedAt: '2026-10-26T10:00:00.000Z',
};
/* Whose keys a key version was, for a pin that was upgraded from version 3 to 4 and passed version 2 unseen. */
const sum = (fill: number) => Buffer.from(new Uint8Array(32).fill(fill));
const was = (keyVersion: number, ed: number, mlDsa: number) => ({
    keyVersion,
    signingPublicKey: b64(32, ed),
    mlDsaPublicKeyHash: sum(mlDsa).toString('hex'),
});
const had = (ed: number, mlDsa: number) => ({
    signingPublicKey: b64(32, ed),
    mlDsaPublicKeyDigest: sum(mlDsa).toString('base64url'),
});
const upgraded = {
    ...seen1,
    ...was(4, 2, 6),
    replacedKeys: [was(1, 1, 5), was(3, 2, 3)],
};
const versions = [
    { name: 'the present one', pin: upgraded, keyVersion: 4, expected: had(2, 6) },
    {
        name: 'the one before the upgrade, with the same Ed25519 key',
        pin: upgraded,
        keyVersion: 3,
        expected: had(2, 3),
    },
    { name: 'an earlier one', pin: upgraded, keyVersion: 1, expected: had(1, 5) },
    { name: 'one passed unseen', pin: upgraded, keyVersion: 2, expected: null },
    { name: 'one newer than the pin', pin: upgraded, keyVersion: 5, expected: null },
    { name: 'none', pin: upgraded, keyVersion: 0, expected: null },
    {
        name: 'none, for a pin without its version',
        pin: { ...upgraded, keyVersion: null },
        keyVersion: 0,
        expected: null,
    },
    {
        name: 'two identities under it: somebody who started over',
        pin: { ...upgraded, replacedKeys: [was(1, 1, 5), was(1, 3, 8)] },
        keyVersion: 1,
        expected: null,
    },
    {
        name: 'another identity under the present one',
        pin: { ...upgraded, replacedKeys: [was(4, 1, 5)] },
        keyVersion: 4,
        expected: null,
    },
    {
        name: 'a digest that is none',
        pin: { ...upgraded, replacedKeys: [{ ...was(1, 1, 5), mlDsaPublicKeyHash: 'odd' }] },
        keyVersion: 1,
        expected: null,
    },
    {
        name: 'no Ed25519 key',
        pin: { ...upgraded, replacedKeys: [{ ...was(1, 1, 5), signingPublicKey: '' }] },
        keyVersion: 1,
        expected: null,
    },
    {
        name: 'the present one of a pin from before ML-DSA',
        pin: { ...upgraded, mlDsaPublicKeyHash: null },
        keyVersion: 4,
        expected: null,
    },
];

/*
 * Links as a server sends them, over the identities of web-identity-v3.json: the one that replaced
 * the first identity, changed as a case says, then the upgrade. A pin of the second one, which stands
 * after the changed link, is held against the third (`pinned`: one of the first). One link that can't be
 * read refuses them all. `followed`: whether she replaced her keys on the way, or null where none leads there.
 */
const links = [
    { name: 'as they are served', set: {}, followed: { replaced: false } },
    {
        name: 'as they are served, for a pin of the first',
        pinned: 'first',
        set: {},
        followed: { replaced: true },
    },
    {
        name: 'a succession of before, without a kind',
        drop: ['kind'],
        followed: { replaced: false },
    },
    { name: 'a succession without its consent', drop: ['consent'], followed: { replaced: false } },
    { name: 'a field nobody knows yet', set: { note: 1 }, followed: { replaced: false } },
    { name: 'a kind nobody knows yet', set: { kind: 'handover' }, followed: null },
    { name: 'a kind every object has by name', set: { kind: 'constructor' }, followed: null },
    { name: 'a null kind', set: { kind: null }, followed: null },
    { name: 'the fields of another kind', set: { kind: 'upgrade' }, followed: null },
    ...['oldKeyVersion', 'newKeyVersion', 'newKemPublicKey', 'signature'].map((field) => ({
        name: `no ${field}`,
        drop: [field],
        followed: null,
    })),
    { name: 'a null key', set: { oldSigningPublicKey: null }, followed: null },
    { name: 'a key that is a number', set: { newMlDsaPublicKey: 1 }, followed: null },
    { name: 'a version that is text', set: { oldKeyVersion: '1' }, followed: null },
    { name: 'a version below none', set: { oldKeyVersion: -1 }, followed: null },
    { name: 'a version and a half', set: { newKeyVersion: 1.5 }, followed: null },
    { name: 'a version past counting', set: { newKeyVersion: 2 ** 53 }, followed: null },
];

/* Identities of web-identity-v3.json (`keysSignatureOf`: with another one’s keys statement) and the version the server says they are. */
const servedIdentities = [
    { name: 'version 2', identity: 'second', identityVersion: 2, holds: true },
    { name: 'version 3', identity: 'third', identityVersion: 3, holds: true },
    {
        name: 'called version 1 beside all four keys',
        identity: 'second',
        identityVersion: 1,
        holds: false,
    },
    {
        name: 'larger keys called version 1',
        identity: 'third',
        identityVersion: 1,
        holds: false,
    },
    { name: 'without a version', identity: 'third', identityVersion: null, holds: false },
    {
        name: 'another identity’s keys statement',
        identity: 'third',
        keysSignatureOf: 'stranger',
        identityVersion: 3,
        holds: false,
    },
];

/*
 * The Ed25519 keys among somebody's identities that never signed version 1 (`onlyVersion2`): their first ones, made
 * for version 3, and those made to replace a version 3 identity's. Each identity by its version and one fill byte.
 */
const key = (fill: number) => b64(32, fill);
const on3 = (keyVersion: number, ed: number) => ({
    keyVersion,
    signingPublicKey: key(ed),
    mlDsaPublicKey: b64(2592, ed),
});
const on2 = (keyVersion: number, ed: number) => ({
    ...on3(keyVersion, ed),
    mlDsaPublicKey: b64(1952, ed),
});
const onlyVersion2 = [
    { name: 'began on version 3', identities: [on3(1, 1)], expected: [key(1)] },
    { name: 'began on version 2', identities: [on2(1, 1)], expected: [] },
    {
        name: 'upgraded, which keeps the Ed25519 key',
        identities: [on2(1, 1), on3(2, 1)],
        expected: [],
    },
    {
        name: 'on version 3, and what was before isn’t known',
        identities: [on3(2, 1)],
        expected: [],
    },
    {
        name: 'upgraded, then replaced',
        identities: [on2(1, 1), on3(2, 1), on3(3, 2)],
        expected: [key(2)],
    },
    {
        name: 'began on version 3 and replaced twice',
        identities: [on3(1, 1), on3(2, 2), on3(3, 3)],
        expected: [key(1), key(2), key(3)],
    },
    {
        name: 'replaced on version 2, then upgraded',
        identities: [on2(1, 1), on2(2, 2), on3(3, 2)],
        expected: [],
    },
    {
        name: 'upgraded, and the same key once more after it',
        identities: [on2(1, 1), on3(2, 1), on3(3, 1)],
        expected: [],
    },
    {
        name: 'one between them isn’t known',
        identities: [on3(2, 1), on3(4, 3)],
        expected: [],
    },
    {
        name: 'without an ML-DSA key',
        identities: [{ ...on3(1, 1), mlDsaPublicKey: null }],
        expected: [],
    },
    {
        name: 'with a padded ML-DSA key',
        identities: [{ ...on3(1, 1), mlDsaPublicKey: padded(b64(2592, 2)) }],
        expected: [],
    },
];
/* What a pin notes of them (`notes`): `more` joined to what it holds. Never fewer, and at most 64. */
const many = (length: number) => Array.from({ length }, (_, at) => key(at + 1));
const notes = [
    { name: 'none', held: null, more: null, expected: [] },
    { name: 'a first one', held: null, more: [key(1)], expected: [key(1)] },
    {
        name: 'what two devices noted, each once',
        held: [key(2), key(1)],
        more: [key(1), key(3)],
        expected: [key(2), key(1), key(3)],
    },
    { name: 'nothing new takes none away', held: [key(1)], more: [], expected: [key(1)] },
    {
        name: 'what is no key is left out',
        held: ['', padded(key(2)), spareBits(key(3)), 7, null, key(1)],
        more: null,
        expected: [key(1)],
    },
    { name: 'something that is no list', held: 'odd', more: [key(1)], expected: [key(1)] },
    {
        name: 'one more than there is room for',
        held: many(64),
        more: [key(99)],
        expected: many(64),
    },
    {
        name: 'the last one there is room for',
        held: many(63),
        more: [key(99), key(98)],
        expected: [...many(63), key(99)],
    },
];
/* What this device's guard notes after it acted on a pin (`guardNotes`, the entry's `onlyVersion2`; null for none). */
const guardNotes = [
    { name: 'none', previous: null, pin: seen1, expected: null },
    {
        name: 'the pin’s',
        previous: null,
        pin: { ...seen1, onlyVersion2: [key(2)] },
        expected: [key(2)],
    },
    {
        name: 'its own, from a pin that lost them',
        previous: { ...guard, onlyVersion2: [key(2)] },
        pin: seen1,
        expected: [key(2)],
    },
    {
        name: 'both, over other keys',
        previous: { ...guard, onlyVersion2: [key(2)] },
        pin: { ...(await pin(K2, 'seen', 2)), onlyVersion2: [key(10)] },
        expected: [key(2), key(10)],
    },
];
/* A name signed in version 1, and what it reads as under keys noted and not (`versionOne`). */
const seed = (fill: number) =>
    createPrivateKey({
        key: Buffer.concat([
            Buffer.from('302e020100300506032b657004220420', 'hex'),
            Buffer.from(new Uint8Array(32).fill(fill)),
        ]),
        format: 'der',
        type: 'pkcs8',
    });
const publicOf = (fill: number) =>
    createPublicKey(seed(fill))
        .export({ format: 'der', type: 'spki' })
        .subarray(-32)
        .toString('base64url');
const statement = {
    workspaceId: GROUP,
    nodeId: ADMIN,
    kind: 'file' as const,
    metadataVersion: 1,
};
const envelope = new Uint8Array(80).fill(5);
const signedName = await metadataStatement(statement, envelope);
const versionOne = {
    statement,
    envelope: Buffer.from(envelope).toString('base64url'),
    signature: sign(null, signedName, seed(21)).toString('base64url'),
    cases: [
        { name: 'their key', current: publicOf(21), retired: [], expected: 'verified' },
        {
            name: 'their key, noted',
            current: publicOf(21),
            retired: [],
            onlyVersion2: [publicOf(21)],
            expected: 'bad-signature',
        },
        {
            name: 'an earlier key of theirs',
            current: publicOf(22),
            retired: [publicOf(21)],
            expected: 'retired-key',
        },
        {
            name: 'an earlier key of theirs, noted',
            current: publicOf(22),
            retired: [publicOf(21)],
            onlyVersion2: [publicOf(21)],
            expected: 'bad-signature',
        },
        {
            name: 'their key, another one noted',
            current: publicOf(21),
            retired: [publicOf(22)],
            onlyVersion2: [publicOf(22)],
            expected: 'verified',
        },
    ],
};

const { fingerprint: _print, ...unprinted } = seen1;
const readers = {
    shapes: {
        'ios-0.10.0': {
            source: 'apps/ios/Packages/HushOSKit/Sources/HushOSKit/Contacts.swift at v0.10.0: ContactPin, Codable, decoded per pin by JSONDecoder in Settings.swift (a pin that fails is skipped); verified is the core’s pin_verified over the decoded fields',
            required: {
                userId: 'string',
                email: 'string',
                name: 'string',
                encryptionPublicKey: 'string',
                signingPublicKey: 'string',
                fingerprint: 'string',
                pinnedAt: 'string',
            },
            optional: {
                kemPublicKeyHash: 'string',
                mlDsaPublicKeyHash: 'string',
                keyVersion: 'u64',
                previousSigningKeys: 'string[]',
                keysReplacedAt: 'string',
                resealShares: 'bool',
                trustedVia: 'string',
            },
        },
        'android-0.10.0': {
            source: 'apps/android/app/src/main/kotlin/com/hushos/app/data/Contacts.kt at v0.10.0: ContactPin.from, getString for userId and encryptionPublicKey (present), optString for the rest ("" when absent; the digests null when absent, null or ""); verified is the core’s pinVerified over them',
            required: { userId: 'present', encryptionPublicKey: 'present' },
            optional: {},
        },
    },
    cases: [
        {
            name: 'a first-seen pin as adding someone writes it',
            pin: { ...app, ...seen1, firstSeen: 'added' },
            ios: { decodes: true, verified: false },
            android: { decodes: true, verified: false },
        },
        {
            name: 'a verified pin over the same keys',
            pin: { ...app, ...verified1 },
            ios: { decodes: true, verified: true },
            android: { decodes: true, verified: true },
        },
        {
            name: 'a first-seen pin without its fingerprint field, as no client writes it',
            pin: { ...app, ...unprinted, firstSeen: 'added' },
            ios: { decodes: false, verified: false },
            android: { decodes: true, verified: false },
        },
    ],
};

await writeFile(
    fixture,
    `${JSON.stringify(
        {
            about: 'First-seen pins (docs/optional-verification.md 2): pinTrust/pin_trust and keyCommitment/key_commitment (`trust`), comparePin/compare_pin (`comparisons`), pinOfServed/pin_of_served (`servedPins`), guardAgrees/guard_agrees without a chain (`guards`), a kept admission read by readOutboxEntry/outbox_entry_read with the admin’s pin by its key commitment (`admissions`), whose keys a key version was (`versions`, keysAt/contact_keys_at), which links can be read (`links`, followIdentityLinks/identity_links_read) and which served identities hold (`servedIdentities`, verifyServedContact/served_identity_verify), both over the identities of web-identity-v3.json, which signing keys never signed version 1 (`onlyVersion2`, onlyVersion2Keys), what a pin and a guard entry note of them (`notes`, withOnlyVersion2, and `guardNotes`, nextGuardEntry) and what a version 1 name reads as under them (`versionOne`, integrityOf), and the 0.10.0 apps’ pin readers (`readers`). Written by packages/crypto/scripts/pin-cases.ts, outcomes stated by hand; read by packages/drive/src/pin-cases.test.ts and crates/hushos-core/tests/pin_cases.rs.',
            groupId: GROUP,
            trust,
            comparisons,
            servedPins,
            guards,
            admissions,
            versions,
            links,
            servedIdentities,
            onlyVersion2,
            notes,
            guardNotes,
            versionOne,
            readers,
        },
        null,
        4,
    )}\n`,
);
console.log('wrote', fixture.pathname);
