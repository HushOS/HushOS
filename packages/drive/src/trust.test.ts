import { describe, expect, test } from 'vitest';
import { fingerprint, keyDigest } from '@hushos/crypto/fingerprint';
import { pinTrust, pinVerified } from '@hushos/crypto/pins';
import type { ServedIdentity } from './api';
import {
    comparePin,
    copySignatureForms,
    formToSignAgain,
    granterKeysOf,
    integrityIssues,
    pinOfServed,
    keysPassedThrough,
    signatureFormFor,
    identityOf,
    keysChangedAt,
    pinAfterSuccession,
    PENDING,
    replacementUnseen,
    signersFromPins,
    type Pin,
} from './trust';

/*
 * Who a person trusts decides what Drive calls verified, which keys a share
 * opens with and when a pin moves on without a words check. Every case here is
 * one a server could try to exploit: an unchecked pin passing on trust, a key
 * swapped at the same version, a pin that forgets the keys it held, a pin from
 * before the post-quantum release trusted over keys its words never covered.
 */

const key = (byte: number) => Buffer.from(new Uint8Array(32).fill(byte)).toString('base64url');
const lattice = (bytes: number, fill: number) =>
    Buffer.from(new Uint8Array(bytes).fill(fill)).toString('base64url');
const KEM = lattice(1184, 9);
const OTHER_KEM = lattice(1184, 8);
const ML_DSA = lattice(1952, 5);
const OTHER_ML_DSA = lattice(1952, 6);
const bytesOf = (value: string) => Buffer.from(value, 'base64url');
const digest = (value: string) => keyDigest(bytesOf(value));
const hexBytes = (hex: string) => Buffer.from(hex, 'hex');

/* An identity she had before, as a pin notes it: by its version, its Ed25519 key and its ML-DSA key. */
const had = async (keyVersion: number, ed: string, ml = ML_DSA) => ({
    keyVersion,
    signingPublicKey: ed,
    mlDsaPublicKeyHash: await digest(ml),
});

/* A version 3 pin of Maya: her four keys as the words compared them. */
async function pin(overrides: Partial<Pin> = {}): Promise<Pin> {
    const mlDsaPublicKeyHash = await digest(ML_DSA);
    const kemPublicKeyHash = await digest(KEM);
    const base: Pin = {
        userId: 'maya',
        email: 'maya@example.com',
        name: 'Maya Lindqvist',
        encryptionPublicKey: key(1),
        signingPublicKey: key(2),
        mlDsaPublicKeyHash,
        kemPublicKeyHash,
        fingerprint: await fingerprint(
            bytesOf(key(1)),
            bytesOf(key(2)),
            hexBytes(mlDsaPublicKeyHash),
            hexBytes(kemPublicKeyHash),
        ),
        pinnedAt: '2026-10-01T00:00:00.000Z',
        keyVersion: 1,
    };
    return { ...base, ...overrides };
}
/* Whom these pins vouch for, and by which keys; what else goes with them is `saidOf`'s. */
const keysOf = async (contacts: Record<string, Pin>) =>
    Object.fromEntries(
        Object.entries(await signersFromPins(contacts)).map(([id, keys]) => [
            id,
            { ...keys, pin: undefined },
        ]),
    );
/* What of a pin goes to the worker for version 2 signatures: whose keys, under which version. */
const saidOf = ({ encryptionPublicKey, signingPublicKey, mlDsaPublicKeyHash }: Pin) => ({
    keyVersion: 1,
    encryptionPublicKey,
    signingPublicKey,
    mlDsaPublicKeyHash,
    replacedKeys: [],
});
/* A pin made before the release: the version 2 fingerprint over X25519 and Ed25519 alone. */
async function versionTwoPin(): Promise<Pin> {
    const prefix = new TextEncoder().encode('hushos/identity/fingerprint/v2');
    const value = new Uint8Array(
        await crypto.subtle.digest(
            'SHA-256',
            Buffer.concat([prefix, bytesOf(key(1)), bytesOf(key(2))]),
        ),
    );
    const print = Array.from(value.subarray(0, 20), (b) => b.toString(16).padStart(2, '0'))
        .join('')
        .match(/.{4}/g)!
        .join(' ');
    const { mlDsaPublicKeyHash: _gone, ...rest } = await pin();
    return { ...rest, fingerprint: print };
}
const served = (overrides: Partial<Parameters<typeof comparePin>[1]> = {}) => ({
    keyVersion: 1,
    encryptionPublicKey: key(1),
    signingPublicKey: key(2),
    mlDsaPublicKey: ML_DSA as string | null,
    kemPublicKey: KEM as string | null,
    ...overrides,
});

describe('signers', () => {
    test('a verified pin vouches for its current key; the keys it followed from are only retired', async () => {
        const followed = await pin({ previousSigningKeys: [key(6), key(7)] });
        expect(await keysOf({ maya: followed })).toEqual({
            maya: { current: key(2), retired: [key(6), key(7)] },
        });
    });

    test('a pin whose words never covered all four keys vouches for nobody', async () => {
        const stale = await pin({ fingerprint: 'not-the-v3-fingerprint' });
        const unsigned = await pin({ signingPublicKey: '' });
        const before = await versionTwoPin();
        expect(
            await signersFromPins({
                maya: stale,
                sam: { ...unsigned, userId: 'sam' },
                ana: { ...before, userId: 'ana' },
            }),
        ).toEqual({});
    });
});

describe('comparing a pin with the served keys', () => {
    test('the pinned keys are the same; a swapped or missing ML-DSA or ML-KEM key is a change', async () => {
        const pinned = await pin();
        expect(await comparePin(pinned, served())).toBe('same');
        expect(await comparePin(pinned, served({ kemPublicKey: OTHER_KEM }))).toBe('changed');
        expect(await comparePin(pinned, served({ kemPublicKey: null }))).toBe('changed');
        // The pinned classical keys beside another ML-DSA key: what a quantum forger would serve.
        expect(await comparePin(pinned, served({ mlDsaPublicKey: OTHER_ML_DSA }))).toBe('changed');
        // The version 1 form, stripped of its ML-DSA key: a downgrade.
        expect(await comparePin(pinned, served({ mlDsaPublicKey: null }))).toBe('changed');
    });

    test('a pin from before the release asks for the words again over the same keys, whatever is served', async () => {
        const before = await versionTwoPin();
        expect(await pinVerified(before)).toBe(false);
        // Upgraded, or served as the version 1 form: either way only a words check trusts it.
        expect(await comparePin(before, served())).toBe('recheck');
        expect(await comparePin(before, served({ mlDsaPublicKey: null }))).toBe('recheck');
        // Other keys are the changed-key warning, as ever.
        expect(
            await comparePin(before, served({ encryptionPublicKey: key(3), keyVersion: 2 })),
        ).toBe('changed');
    });

    test('new keys at a higher version may be a succession; at the same or lower, a change', async () => {
        const pinned = await pin({ keyVersion: 2 });
        const moved = { encryptionPublicKey: key(3), signingPublicKey: key(4) };
        expect(await comparePin(pinned, served({ ...moved, keyVersion: 3 }))).toBe('succession');
        expect(await comparePin(pinned, served({ ...moved, keyVersion: 2 }))).toBe('changed');
        expect(await comparePin(pinned, served({ ...moved, keyVersion: 1 }))).toBe('changed');
    });

    test('a pin with no version is followed from version 1', async () => {
        const pinned = await pin({ keyVersion: null });
        const moved = { encryptionPublicKey: key(3), signingPublicKey: key(4) };
        expect(await comparePin(pinned, served({ ...moved, keyVersion: 2 }))).toBe('succession');
        expect(await comparePin(pinned, served({ ...moved, keyVersion: 1 }))).toBe('changed');
    });

    test('an unchecked pin, or one from before the release, cannot pass its trust on through a chain', async () => {
        const moved = { encryptionPublicKey: key(3), signingPublicKey: key(4), keyVersion: 5 };
        expect(await comparePin(await pin({ fingerprint: 'old' }), served(moved))).toBe('changed');
        expect(await comparePin(await versionTwoPin(), served(moved))).toBe('changed');
    });

    test('new keys served without an ML-DSA or ML-KEM key cannot be a succession', async () => {
        const pinned = await pin();
        const moved = { encryptionPublicKey: key(3), signingPublicKey: key(4), keyVersion: 2 };
        expect(await comparePin(pinned, served({ ...moved, kemPublicKey: null }))).toBe('changed');
        expect(await comparePin(pinned, served({ ...moved, mlDsaPublicKey: null }))).toBe(
            'changed',
        );
    });
});

describe('a pin after a succession', () => {
    test('holds the new keys as a version 3 pin and keeps the old ones', async () => {
        const before = await pin();
        const next = {
            keyVersion: 2,
            encryptionPublicKey: key(3),
            signingPublicKey: key(4),
            mlDsaPublicKey: OTHER_ML_DSA,
            kemPublicKey: OTHER_KEM,
        };
        const after = await pinAfterSuccession(
            before,
            next,
            new Date('2026-10-12T10:00:00.000Z'),
            [await had(1, key(2))],
            true,
        );
        expect(after).toMatchObject({
            encryptionPublicKey: key(3),
            signingPublicKey: key(4),
            keyVersion: 2,
            mlDsaPublicKeyHash: await digest(OTHER_ML_DSA),
            kemPublicKeyHash: await digest(OTHER_KEM),
            previousSigningKeys: [key(2)],
            keysReplacedAt: '2026-10-12T10:00:00.000Z',
            resealShares: true,
            // When the words were compared does not move: the notice asks to compare again.
            pinnedAt: before.pinnedAt,
        });
        expect(await pinVerified(after)).toBe(true);
        expect(await comparePin(after, served(next))).toBe('same');
        // The old lattice keys beside the new classical ones would be a change.
        expect(await comparePin(after, served({ ...next, kemPublicKey: KEM }))).toBe('changed');
        expect(await comparePin(after, served({ ...next, mlDsaPublicKey: ML_DSA }))).toBe(
            'changed',
        );
        // Records signed before the succession read as a retired key, never as verified.
        expect(await keysOf({ maya: after })).toEqual({
            maya: { current: key(4), retired: [key(2)] },
        });
        // A share opens only against the current keys: the pinned Ed25519 key, and the served
        // ML-DSA key only when its digest is the pin's.
        const now = { keyVersion: 9, mlDsaPublicKey: OTHER_ML_DSA };
        const keys = { keyVersion: 2, signingPublicKey: key(4), mlDsaPublicKey: OTHER_ML_DSA };
        // The version is the pin's too: a share names it.
        expect(await granterKeysOf(after, now)).toEqual(keys);
        // The link of their own upgrade goes along, for the worker to check.
        const upgrade = { kind: 'upgrade' } as NonNullable<ServedIdentity['upgrade']>;
        expect(await granterKeysOf(after, { ...now, upgrade })).toEqual({ ...keys, upgrade });
        expect(await granterKeysOf(after, { ...now, mlDsaPublicKey: ML_DSA })).toBeNull();
        expect(await granterKeysOf(after, { ...now, mlDsaPublicKey: null })).toBeNull();
        expect(
            await granterKeysOf(await versionTwoPin(), { ...now, mlDsaPublicKey: ML_DSA }),
        ).toBeNull();
    });
});

/* Maya as a first-seen pin: the keys first seen for her, which nobody checked. */
async function firstSeen(overrides: Partial<Pin> = {}): Promise<Pin> {
    return { ...(await pin()), fingerprint: '', firstSeen: 'added', ...overrides };
}

describe('a first-seen pin', () => {
    test('is the same keys only while every served key matches; a served ML-DSA or ML-KEM key whose digest differs is a change', async () => {
        const pinned = await firstSeen();
        expect(await pinTrust(pinned)).toBe('seen');
        expect(await comparePin(pinned, served())).toBe('same');
        expect(await comparePin(pinned, served({ mlDsaPublicKey: OTHER_ML_DSA }))).toBe('changed');
        expect(await comparePin(pinned, served({ kemPublicKey: OTHER_KEM }))).toBe('changed');
        expect(await comparePin(pinned, served({ mlDsaPublicKey: null }))).toBe('changed');
        expect(await comparePin(pinned, served({ kemPublicKey: null }))).toBe('changed');
        // Other classical keys at the same version: no chain can explain it.
        expect(await comparePin(pinned, served({ signingPublicKey: key(9) }))).toBe('changed');
    });

    test('may be followed along a succession, and the followed pin is still first-seen, never verified', async () => {
        const before = await firstSeen({ keyVersion: 1 });
        const next = {
            keyVersion: 2,
            encryptionPublicKey: key(3),
            signingPublicKey: key(4),
            mlDsaPublicKey: OTHER_ML_DSA,
            kemPublicKey: OTHER_KEM,
        };
        expect(await comparePin(before, served(next))).toBe('succession');
        const after = await pinAfterSuccession(
            before,
            next,
            new Date('2026-10-26T10:00:00.000Z'),
            [await had(1, key(2))],
            true,
        );
        expect(after).toMatchObject({
            encryptionPublicKey: key(3),
            signingPublicKey: key(4),
            mlDsaPublicKeyHash: await digest(OTHER_ML_DSA),
            kemPublicKeyHash: await digest(OTHER_KEM),
            fingerprint: '',
            firstSeen: 'added',
            previousSigningKeys: [key(2)],
            resealShares: true,
        });
        expect(await pinVerified(after)).toBe(false);
        expect(await pinTrust(after)).toBe('seen');
        expect(await comparePin(after, served(next))).toBe('same');
        // A verified pin followed the same way stays verified.
        const checked = await pinAfterSuccession(await pin(), next, new Date(), [], true);
        expect(await pinTrust(checked)).toBe('verified');
        // Only a pin comparePin would follow is followed.
        await expect(
            pinAfterSuccession(await versionTwoPin(), next, new Date(), [], true),
        ).rejects.toThrow();
    });

    test('is written over the served keys, "" in place of the fingerprint', async () => {
        const fresh = await pinOfServed(served() as never, 'seen');
        expect(fresh).toEqual({
            encryptionPublicKey: key(1),
            signingPublicKey: key(2),
            mlDsaPublicKeyHash: await digest(ML_DSA),
            kemPublicKeyHash: await digest(KEM),
            keyVersion: 1,
            fingerprint: '',
        });
        expect((await pinOfServed(served() as never)).fingerprint).toBe((await pin()).fingerprint);
    });

    test('vouches for its key as seen, never as verified; a verified pin as verified; anything else for nobody', async () => {
        const sam = await firstSeen({ userId: 'sam', previousSigningKeys: [key(7)] });
        // A fingerprint written in over keys the pin does not hold.
        const forged = await firstSeen({
            userId: 'ana',
            signingPublicKey: key(8),
            fingerprint: (await pin()).fingerprint,
        });
        expect(
            await signersFromPins({
                maya: await pin(),
                sam,
                ana: forged,
                old: { ...(await versionTwoPin()), userId: 'old' },
            }),
        ).toEqual({
            maya: { current: key(2), retired: [], pin: saidOf(await pin()) },
            sam: { current: key(2), retired: [key(7)], seen: true, pin: saidOf(sam) },
        });
    });

    test('a first-seen writer’s record carries no mark, and a copy of it is signed as the copier’s own', () => {
        expect(
            integrityIssues({
                metadataSigner: null,
                currentVersion: { signer: null },
                integrity: { metadata: 'seen', version: 'seen' },
            }),
        ).toEqual([]);
        expect(signatureFormFor('seen')).toBe('ordinary');
        expect(signatureFormFor('seen', 'link')).toBe('saved');
    });
});

describe('a second succession', () => {
    test('appends the replaced key, oldest first, and opens shares with the newest only', async () => {
        const once = await pinAfterSuccession(
            await pin(),
            {
                keyVersion: 2,
                encryptionPublicKey: key(3),
                signingPublicKey: key(4),
                mlDsaPublicKey: OTHER_ML_DSA,
                kemPublicKey: KEM,
            },
            new Date('2026-10-12T10:00:00.000Z'),
            [await had(1, key(2))],
            true,
        );
        const twice = await pinAfterSuccession(
            once,
            {
                keyVersion: 3,
                encryptionPublicKey: key(5),
                signingPublicKey: key(6),
                mlDsaPublicKey: ML_DSA,
                kemPublicKey: OTHER_KEM,
            },
            new Date('2026-10-13T10:00:00.000Z'),
            [await had(2, key(4), OTHER_ML_DSA)],
            true,
        );
        expect(twice.previousSigningKeys).toEqual([key(2), key(4)]);
        // Each by its own version, so a record is only held against the keys of its time.
        expect(twice.replacedKeys).toEqual([
            await had(1, key(2)),
            await had(2, key(4), OTHER_ML_DSA),
        ]);
        expect(await granterKeysOf(twice, { keyVersion: 3, mlDsaPublicKey: ML_DSA })).toEqual({
            keyVersion: 3,
            signingPublicKey: key(6),
            mlDsaPublicKey: ML_DSA,
        });
        // People says so until the person dismisses this replacement; a later one shows again.
        expect(replacementUnseen(twice)).toBe(true);
        expect(replacementUnseen({ ...twice, replacementSeen: twice.keysReplacedAt })).toBe(false);
        expect(replacementUnseen({ ...twice, replacementSeen: once.keysReplacedAt })).toBe(true);
    });
});

describe('what an item shows', () => {
    const maya = { id: 'maya', name: 'Maya', email: 'maya@example.com' };
    const sam = { id: 'sam', name: 'Sam', email: 'sam@example.com' };

    test('a verified item, or one with nothing to check, shows nothing', () => {
        expect(
            integrityIssues({
                metadataSigner: maya,
                currentVersion: { signer: maya },
                integrity: { metadata: 'verified', version: 'verified' },
            }),
        ).toEqual([]);
        expect(
            integrityIssues({ metadataSigner: null, currentVersion: null, integrity: null }),
        ).toEqual([]);
    });

    test('both records explained, worst first, each with the writer the server named', () => {
        expect(
            integrityIssues({
                metadataSigner: maya,
                currentVersion: { signer: sam },
                integrity: { metadata: 'unsigned', version: 'bad-signature' },
            }),
        ).toEqual([
            { record: 'version', integrity: 'bad-signature', signer: sam },
            { record: 'metadata', integrity: 'unsigned', signer: maya },
        ]);
    });

    test('a copy saved from a link is no issue; a saved name over an unverified version still is', () => {
        expect(
            integrityIssues({
                metadataSigner: maya,
                currentVersion: { signer: maya },
                integrity: { metadata: 'saved-from-link', version: 'saved-from-link' },
            }),
        ).toEqual([]);
        expect(
            integrityIssues({
                metadataSigner: maya,
                currentVersion: { signer: sam },
                integrity: { metadata: 'saved-from-link', version: 'resealed' },
            }),
        ).toEqual([{ record: 'version', integrity: 'resealed', signer: sam }]);
    });

    test('every verdict but verified is an issue: unsigned, re-sealed, retired and unchecked included', () => {
        for (const integrity of [
            'unsigned',
            'resealed',
            'retired-key',
            'unknown-signer',
            'bad-signature',
            'unchecked',
        ] as const)
            expect(
                integrityIssues({
                    metadataSigner: maya,
                    currentVersion: null,
                    integrity: { metadata: integrity, version: null },
                }),
            ).toEqual([{ record: 'metadata', integrity, signer: maya }]);
        // Signed in a way this app doesn't know: said of nobody, a re-key beside it or not.
        const note = { writer: maya, by: sam, integrity: 'unchecked', bound: null } as const;
        for (const rekeyed of [undefined, { metadata: note, version: null }])
            expect(
                integrityIssues({
                    metadataSigner: maya,
                    currentVersion: null,
                    integrity: { metadata: 'newer-app', version: null, rekeyed },
                }),
            ).toEqual([{ record: 'metadata', integrity: 'newer-app', signer: null }]);
        // A bad signature outranks a check that did not run, so a server cannot hide one behind it.
        expect(
            integrityIssues({
                metadataSigner: maya,
                currentVersion: { signer: sam },
                integrity: { metadata: 'unchecked', version: 'bad-signature' },
            })[0]!.integrity,
        ).toBe('bad-signature');
    });
});

describe('what a copy, a rename or a recreated folder is signed with', () => {
    const issues = [
        'resealed',
        'retired-key',
        'unknown-signer',
        'bad-signature',
        'unsigned',
        'unchecked',
    ] as const;

    test('from a link: saved, files and folders alike, whatever the original showed', () => {
        for (const prior of [...issues, 'verified', 'saved-from-link', null] as const) {
            expect(signatureFormFor(prior, 'link')).toBe('saved');
            expect(
                copySignatureForms(
                    { kind: 'file', integrity: prior ? { metadata: prior, version: prior } : null },
                    'link',
                ),
            ).toEqual({ metadata: 'saved', version: 'saved' });
        }
        expect(copySignatureForms({ kind: 'folder', integrity: null }, 'link').metadata).toBe(
            'saved',
        );
    });

    test('a check still to run is no verdict: nothing is copied from it, by link or from the drive', () => {
        for (const source of ['link', 'drive'] as const)
            for (const kind of ['file', 'folder'] as const)
                expect(() => copySignatureForms({ kind, integrity: PENDING }, source)).toThrow(
                    /still checking/,
                );
    });

    test('otherwise: ordinary only for what verified, saved only for what verified as saved', () => {
        expect(signatureFormFor('verified')).toBe('ordinary');
        expect(signatureFormFor('saved-from-link')).toBe('saved');
        // Unverified, Couldn't check, re-sealed, retired keys, never checked: re-sealed.
        for (const prior of [...issues, null, undefined])
            expect(signatureFormFor(prior)).toBe('resealed');
    });

    test('what a person asks for is refused where a version 2 record can’t be checked, and version 1 is as ever', () => {
        const [one, two] = [lattice(64, 1), lattice(70, 1)];
        const kept = (rekey: string, origin: string | null) => ({
            signature: rekey,
            rekey: { signature: rekey, origin: { signature: origin } },
        });
        for (const prior of ['unchecked', 'newer-app'] as const) {
            for (const row of [{ signature: two }, kept(two, one), kept(one, two)])
                expect(() => formToSignAgain(prior, row)).toThrow('couldn’t check who wrote this');
            for (const row of [{ signature: one }, { signature: null }, {}, kept(one, one)])
                expect(formToSignAgain(prior, row)).toBe('resealed');
        }
        // What was found out goes by what it is, in either version.
        for (const signature of [one, two]) {
            expect(formToSignAgain('verified', { signature })).toBe('ordinary');
            expect(formToSignAgain('saved-from-link', { signature })).toBe('saved');
            for (const prior of ['bad-signature', 'unknown-signer', 'retired-key', null] as const)
                expect(formToSignAgain(prior, { signature })).toBe('resealed');
        }
    });

    test('a file’s two records are chosen apart, so a verified name never covers unverified content', () => {
        expect(
            copySignatureForms(
                { kind: 'file', integrity: { metadata: 'verified', version: 'unknown-signer' } },
                'drive',
            ),
        ).toEqual({ metadata: 'ordinary', version: 'resealed' });
        expect(
            copySignatureForms(
                { kind: 'file', integrity: { metadata: 'verified', version: null } },
                'drive',
            ),
        ).toEqual({ metadata: 'ordinary', version: 'resealed' });
        expect(
            copySignatureForms(
                { kind: 'file', integrity: { metadata: 'verified', version: 'verified' } },
                'drive',
            ),
        ).toEqual({ metadata: 'ordinary', version: 'ordinary' });
        expect(copySignatureForms({ kind: 'file', integrity: null }, 'drive')).toEqual({
            metadata: 'resealed',
            version: 'resealed',
        });
    });
});

describe('keys a followed chain retires', () => {
    test('every signing key the verified chain passed through, and nothing a decoy link names', async () => {
        const pinned = await pin();
        const link = (
            oldKeyVersion: number,
            old: { x: string; ed: string; ml: string },
            ed: string,
        ) => ({
            oldKeyVersion,
            newKeyVersion: oldKeyVersion + 1,
            oldEncryptionPublicKey: old.x,
            oldSigningPublicKey: old.ed,
            oldMlDsaPublicKey: old.ml,
            newEncryptionPublicKey: key(20),
            newSigningPublicKey: ed,
            newMlDsaPublicKey: ML_DSA,
            newKemPublicKey: KEM,
            signature: '',
        });
        const chain = [
            link(1, { x: key(1), ed: key(2), ml: ML_DSA }, key(4)),
            link(2, { x: key(3), ed: key(4), ml: OTHER_ML_DSA }, key(6)),
        ];
        const both = [await had(1, key(2)), await had(2, key(4), OTHER_ML_DSA)];
        expect(await keysPassedThrough(pinned, chain)).toMatchObject(both);
        // A decoy in front with the pinned classical keys and another ML-DSA key, naming an
        // attacker's key as the next one's old key: the chain starts where the pin's ML-DSA
        // digest matches, so neither the decoy's nor the attacker's key is retired.
        const decoy = link(1, { x: key(1), ed: key(2), ml: OTHER_ML_DSA }, key(9));
        const evil = link(1, { x: key(8), ed: key(9), ml: OTHER_ML_DSA }, key(4));
        const past = await keysPassedThrough(pinned, [decoy, evil, ...chain]);
        expect(past).toHaveLength(2);
        expect(past).toMatchObject(both);
        // No link starts at the pin: nothing passed through.
        expect(await keysPassedThrough(pinned, [decoy, evil])).toEqual([]);
        // And the pin after the chain keeps them, oldest first, with no duplicates.
        const after = await pinAfterSuccession(
            await pin({ previousSigningKeys: [key(7)] }),
            {
                keyVersion: 3,
                encryptionPublicKey: key(5),
                signingPublicKey: key(6),
                mlDsaPublicKey: ML_DSA,
                kemPublicKey: KEM,
            },
            new Date('2026-10-15T00:00:00.000Z'),
            [...both, await had(3, key(7))],
            true,
        );
        expect(after.previousSigningKeys).toEqual([key(7), key(2), key(4)]);
        expect(await keysOf({ maya: after })).toEqual({
            maya: { current: key(6), retired: [key(7), key(2), key(4)] },
        });
        // A chain that returns to a key it passed through leaves that key current, never
        // retired as well: records it signs read as theirs, not as a replaced key's.
        const back = await pinAfterSuccession(
            await pin({ previousSigningKeys: [key(6)] }),
            {
                keyVersion: 3,
                encryptionPublicKey: key(5),
                signingPublicKey: key(6),
                mlDsaPublicKey: ML_DSA,
                kemPublicKey: KEM,
            },
            new Date('2026-10-15T00:00:00.000Z'),
            [await had(1, key(2)), await had(2, key(6))],
            true,
        );
        expect(back.previousSigningKeys).toEqual([key(2)]);
        // Whatever the keys passed through, the pinned one is kept: records it signed stay theirs.
        const unfound = await pinAfterSuccession(
            await pin(),
            {
                keyVersion: 2,
                encryptionPublicKey: key(3),
                signingPublicKey: key(4),
                mlDsaPublicKey: OTHER_ML_DSA,
                kemPublicKey: KEM,
            },
            new Date('2026-10-15T00:00:00.000Z'),
            [],
            true,
        );
        expect(unfound.previousSigningKeys).toEqual([key(2)]);
        expect(unfound.replacedKeys).toEqual([await had(1, key(2))]);
    });
});

describe('a pin after an upgrade', () => {
    /* The same Ed25519 key, and new keys of the larger sizes beside it. */
    const larger = {
        keyVersion: 2,
        encryptionPublicKey: key(3),
        signingPublicKey: key(2),
        mlDsaPublicKey: lattice(2592, 6),
        kemPublicKey: lattice(1568, 8),
    };
    const at = new Date('2026-12-23T10:00:00.000Z');

    test('moves on to the larger keys with nobody told: only its details have the day', async () => {
        const before = await pin();
        expect(await comparePin(before, served(larger))).toBe('succession');
        const after = await pinAfterSuccession(before, larger, at, [await had(1, key(2))], false);
        expect(await pinTrust(after)).toBe('verified');
        expect(await comparePin(after, served(larger))).toBe('same');
        expect(replacementUnseen(after)).toBe(false);
        expect(keysChangedAt(after)).toBe(at.toISOString());
        // Shares sealed to the smaller keys are owed the larger ones.
        expect(after.resealShares).toBe(true);
        // What she signed before is still under the key she signs with now, never an earlier one.
        expect(await keysOf({ maya: after })).toEqual({
            maya: { current: key(2), retired: [] },
        });
        // The version and the ML-DSA key did change, and each keeps its own.
        expect(after.replacedKeys).toEqual([await had(1, key(2))]);
    });

    test('leaves a replacement nobody has dismissed yet as it was, and the details say the later day', async () => {
        const replaced = '2026-12-20T10:00:00.000Z';
        const after = await pinAfterSuccession(
            await pin({ keysReplacedAt: replaced }),
            larger,
            at,
            [],
            false,
        );
        expect(replacementUnseen(after)).toBe(true);
        expect(after.keysReplacedAt).toBe(replaced);
        expect(keysChangedAt(after)).toBe(at.toISOString());
        expect(keysChangedAt({ ...after, keysReplacedAt: '2027-01-02T00:00:00.000Z' })).toBe(
            '2027-01-02T00:00:00.000Z',
        );
        expect(keysChangedAt(await pin())).toBeNull();
    });

    test('a larger key beside a smaller one is never pinned', async () => {
        for (const mixed of [
            { ...larger, kemPublicKey: KEM },
            { ...larger, mlDsaPublicKey: ML_DSA },
        ])
            await expect(pinOfServed(mixed)).rejects.toThrow();
    });

    test('an identity is noted only when both its version and its ML-DSA key are known', async () => {
        expect(identityOf(await pin())).toEqual([await had(1, key(2))]);
        expect(identityOf(await pin({ keyVersion: null }))).toEqual([]);
        expect(identityOf(await versionTwoPin())).toEqual([]);
    });
});
