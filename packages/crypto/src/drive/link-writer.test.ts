import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import sodium from 'libsodium-wrappers';
import cases from '../../../../crates/hushos-core/fixtures/link-writer-cases.json';
import type { RecordVerdict, ShareRecord } from '../groups/family-shares';
import { encryptKey } from '../primitives/aead';
import { UnopenedError } from '../primitives/errors';
import { encode } from '../primitives/keys';
import { mlDsaKeypair } from '../primitives/pq';
import { mlDsa87Keypair } from '../primitives/pq-v3';
import { reusedWhileHashing } from '../primitives/reused-buffer-testkit';
import { signHybrid } from '../primitives/signatures';
import {
    formAfterLink,
    linkKeysDigest,
    linkTrust,
    linkWordStatement,
    linkWritingKeys,
    openFamilyLinkRecord,
    openLinkWriterRecord,
    openWriterName,
    sealFamilyLinkRecord,
    sealLinkWriterRecord,
    sealWriterName,
    signLinkTicket,
    signLinkWord,
    verifyLinkTicket,
    vouchedByFamily,
    vouchedByMaker,
    type LinkWord,
} from './link-writer';
import {
    familyCase,
    filled,
    placeOf,
    standingOf,
    vouching,
    type FamilyCase,
} from './link-writer-testkit';
import { linkKeyFrom } from './links';
import type { SignedVerdict, TrustedWriter } from './signed-records';

const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));
const utf8 = (text: string) => new TextEncoder().encode(text);
/* What the design writes as encode(…), written here without the code under test. */
const statement = (...parts: (string | number)[]) => utf8(JSON.stringify(parts));
const sha256 = async (bytes: Uint8Array) =>
    encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))));
const flipped = (bytes: Uint8Array, at: number) => {
    const out = bytes.slice();
    out[at]! ^= 1;
    return out;
};

const at = {
    workspaceId: '0190a8c0-1111-4111-8111-111111111111',
    linkId: '0190a8c0-2222-4222-8222-222222222222',
    generation: 2,
};
const [nodeId, userId, other] = [
    '0190a8c0-4444-4444-8444-444444444444',
    '0190a8c0-3333-4333-8333-333333333333',
    '0190a8c0-9999-4999-8999-999999999999',
];
const LISTED = { listed: true } as const;
/* Every way for a record of this generation to be served as another's. */
const elsewhere = [
    { workspaceId: other },
    { linkId: other },
    { generation: 1 },
    { generation: 3 },
] as const;
const [linkKey, token] = [random(32), random(32)];

type Keys = Awaited<ReturnType<typeof linkWritingKeys>>;
type Maker = ReturnType<typeof identity>;
let keys: Keys;
let maker: Maker;
const identity = (keyVersion = 3) => {
    const [first, second] = [sodium.crypto_sign_keypair(), mlDsa87Keypair(random(32))];
    const writer = { kind: 'account' as const, userId, keyVersion };
    return {
        signer: { signingKey: first.privateKey, mlDsaSecretKey: second.secretKey },
        keys: { writer, signingPublicKey: first.publicKey, mlDsaPublicKey: second.publicKey },
    };
};
beforeAll(async () => {
    await sodium.ready;
    keys = await linkWritingKeys(linkKey, token, at);
    maker = identity();
});

describe('the writing keys', () => {
    it('are others for another link, generation, space, link key or token, in both halves', async () => {
        const again = await linkWritingKeys(linkKey, token, at);
        expect([again.signingPublicKey, again.mlDsaPublicKey]).toEqual([
            keys.signingPublicKey,
            keys.mlDsaPublicKey,
        ]);
        const others = await Promise.all([
            ...elsewhere.map((change) => linkWritingKeys(linkKey, token, { ...at, ...change })),
            linkWritingKeys(flipped(linkKey, 0), token, at),
            linkWritingKeys(linkKey, flipped(token, 0), at),
        ]);
        for (const half of ['signingPublicKey', 'mlDsaPublicKey'] as const)
            expect(new Set([keys, ...others].map((of) => encode(of[half]))).size).toBe(7);
        await expect(linkWritingKeys(linkKey, token.slice(1), at)).rejects.toThrow(
            'Invalid link token.',
        );
    });

    it('have the digest the design writes down', async () => {
        const named = statement(
            'hushos/drive/link-writer-keys',
            1,
            at.workspaceId,
            at.linkId,
            2,
            encode(keys.signingPublicKey),
            await sha256(keys.mlDsaPublicKey),
        );
        expect(await linkKeysDigest(keys, at)).toBe(await sha256(named));
    });
});

describe('the maker’s word', () => {
    const said = (): LinkWord => ({
        ...at,
        nodeId,
        keyEpoch: 9,
        granterUserId: userId,
        granterKeyVersion: 3,
    });
    const trusted = (by = maker): TrustedWriter => ({ current: by.keys, retired: [] });

    it('is the statement the design writes down', async () => {
        const digest = await linkKeysDigest(keys, at);
        const parts = [at.workspaceId, nodeId, 9, at.linkId, 2, digest, userId, 3];
        expect(await linkWordStatement(said(), keys)).toEqual(
            statement('hushos/drive/link-writer', 1, ...parts),
        );
    });

    it('vouches for the keys it was given for, and for no others', async () => {
        const word = said();
        const signature = await signLinkWord(word, keys, maker.signer);
        expect(await vouchedByMaker({ word, keys, signature }, trusted())).toEqual({
            keys: {
                writer: { kind: 'link', linkId: at.linkId, generation: 2 },
                signingPublicKey: keys.signingPublicKey,
                mlDsaPublicKey: keys.mlDsaPublicKey,
            },
            standing: { by: 'maker', keyEpoch: 9 },
        });
        // The server's own keys in place of either half, or another generation's.
        const theirs = await linkWritingKeys(random(32), token, at);
        const later = await linkWritingKeys(linkKey, token, { ...at, generation: 3 });
        for (const swapped of [
            { ...keys, signingPublicKey: theirs.signingPublicKey },
            { ...keys, mlDsaPublicKey: theirs.mlDsaPublicKey },
            { ...keys, mlDsaPublicKey: keys.mlDsaPublicKey.slice(1) },
            theirs,
            later,
        ])
            expect(await vouchedByMaker({ word, keys: swapped, signature }, trusted())).toBeNull();
    });

    it('gives back the keys it checked, whatever happens to the buffers meanwhile', async () => {
        const word = said();
        const signature = await signLinkWord(word, keys, maker.signer);
        const theirs = await linkWritingKeys(random(32), token, at);
        for (const half of ['signingPublicKey', 'mlDsaPublicKey'] as const) {
            const vouched = await reusedWhileHashing(keys[half], theirs[half], (buffer) =>
                vouchedByMaker({ word, keys: { ...keys, [half]: buffer }, signature }, trusted()),
            );
            expect(vouched?.keys[half], half).toEqual(keys[half]);
        }
        // The word itself, changed as the first hash is awaited.
        const served = said();
        const pending = vouchedByMaker({ word: served, keys, signature }, trusted());
        Object.assign(served, { keyEpoch: 12, generation: 3 });
        expect(await pending).toMatchObject({
            keys: { writer: { generation: 2 } },
            standing: { by: 'maker', keyEpoch: 9 },
        });
    });

    it('says nothing of another item, key, link or generation', async () => {
        const signature = await signLinkWord(said(), keys, maker.signer);
        for (const change of [...elsewhere, { nodeId: other }, { keyEpoch: 8 }, { keyEpoch: 10 }]) {
            const word = { ...said(), ...change };
            expect(
                await vouchedByMaker({ word, keys, signature }, trusted()),
                JSON.stringify(change),
            ).toBeNull();
        }
    });

    it('is nobody’s from anyone else, from keys since replaced, or by half a signature', async () => {
        const word = said();
        const signature = await signLinkWord(word, keys, maker.signer);
        const stranger = identity();
        const refused = async (served: Uint8Array, by: TrustedWriter | null, over = {}) =>
            expect(
                await vouchedByMaker({ word: { ...word, ...over }, keys, signature: served }, by),
            ).toBeNull();
        await refused(signature, null);
        await refused(signature, trusted(stranger));
        await refused(await signLinkWord(word, keys, stranger.signer), trusted());
        // Another account than the one the reader trusts for this drive, though it signed for itself.
        await refused(
            await signLinkWord({ ...word, granterUserId: other }, keys, maker.signer),
            trusted(),
            { granterUserId: other },
        );
        // Their keys were replaced: the pair that signed is no longer the present one.
        const next = identity(4);
        await refused(signature, { current: next.keys, retired: [maker.keys] });
        // Each half has to hold by itself.
        const forged = await signLinkWord(word, keys, stranger.signer);
        const [own, foreign] = [signature.slice(), signature.slice()];
        own.set(forged.subarray(64), 64);
        foreign.set(forged.subarray(0, 64));
        await refused(own, trusted());
        await refused(foreign, trusted());
    });

    it('takes an identity on version 3', async () => {
        const lattice = mlDsaKeypair(random(32));
        const before = { ...maker.signer, mlDsaSecretKey: lattice.secretKey };
        await expect(signLinkWord(said(), keys, before)).rejects.toThrow('Invalid identity key.');
        const signature = await signHybrid(await linkWordStatement(said(), keys), before);
        const by = { current: { ...maker.keys, mlDsaPublicKey: lattice.publicKey }, retired: [] };
        expect(await vouchedByMaker({ word: said(), keys, signature }, by)).toBeNull();
    });
});

describe('a family’s record', () => {
    const record = async (over: Partial<ShareRecord> = {}): Promise<RecordVerdict> => ({
        ok: true,
        digest: 'a record’s digest',
        record: {
            groupId: other,
            workspaceId: at.workspaceId,
            nodeId,
            grantee: `link:${at.linkId}`,
            granteeKeyDigest: await linkKeysDigest(keys, at),
            role: 'editor',
            granterUserId: userId,
            granterKeyVersion: 3,
            rosterVersion: 4,
            ...over,
        },
    });

    it('vouches for the keys it names, for the link it is of', async () => {
        const vouched = await vouchedByFamily({ at, keys }, await record(), LISTED);
        expect(vouched).toMatchObject({
            keys: { writer: keys.writer, signingPublicKey: keys.signingPublicKey },
            standing: { by: 'family', ...LISTED },
        });
        const theirs = await linkWritingKeys(random(32), token, at);
        expect(await vouchedByFamily({ at, keys: theirs }, await record(), LISTED)).toBeNull();
        for (const change of elsewhere)
            expect(
                await vouchedByFamily({ at: { ...at, ...change }, keys }, await record(), LISTED),
                JSON.stringify(change),
            ).toBeNull();
    });

    it('gives back the keys it checked, and what the list says', async () => {
        const theirs = await linkWritingKeys(random(32), token, at);
        const [verdict, ended] = [await record(), { listed: false, lastKeyEpoch: 4 } as const];
        for (const half of ['signingPublicKey', 'mlDsaPublicKey'] as const) {
            const vouched = await reusedWhileHashing(keys[half], theirs[half], (buffer) =>
                vouchedByFamily({ at, keys: { ...keys, [half]: buffer } }, verdict, ended),
            );
            expect(vouched?.keys[half], half).toEqual(keys[half]);
            expect(vouched?.standing).toEqual({ by: 'family', ...ended });
        }
    });

    it('is judged by the list, whatever else the list’s row holds', async () => {
        // Under the maker's rules, epoch 9 would let it count on what hangs from a key of now.
        const row = { listed: false, lastKeyEpoch: 4, by: 'maker', keyEpoch: 9 } as const;
        const vouched = await vouchedByFamily({ at, keys }, await record(), row);
        const now = { under: 'present', linked: { keyEpoch: 9, heldByEpoch: 9 } } as const;
        expect(linkTrust(vouched, now)).toBeNull();
        expect(vouched?.standing).toEqual({ by: 'family', listed: false, lastKeyEpoch: 4 });
    });

    it('vouches for nothing if it doesn’t hold, or is a view link’s or somebody’s share', async () => {
        for (const refused of [
            { ok: false, reason: 'not-allowed' } as const,
            await record({ role: 'viewer' }),
            await record({ role: 'viewer', granteeKeyDigest: '' }),
            await record({ grantee: at.linkId }),
            await record({ grantee: `link:${other}` }),
            await record({ workspaceId: other }),
        ])
            expect(await vouchedByFamily({ at, keys }, refused, LISTED)).toBeNull();
    });
});

describe('which signatures count', () => {
    it.each(cases.trust.map((row) => [row.name, row] as const))('%s', (_, row) => {
        const vouched = { keys, standing: standingOf(row.standing) };
        const trust = linkTrust(vouched, placeOf(row.place));
        expect(trust).toEqual(row.counts ? { current: keys, retired: [] } : null);
        expect(linkTrust(null, placeOf(row.place))).toBeNull();
    });

    it('goes by the kind it is told, not by what else is there', () => {
        const linked = { keyEpoch: 9, heldByEpoch: 9 };
        // Off the family's list, though it names an epoch as a maker's word does.
        const off = { by: 'family', listed: false, lastKeyEpoch: 4, keyEpoch: 9 } as const;
        expect(linkTrust({ keys, standing: off }, { under: 'present', linked })).toBeNull();
        // Under the present key, though it says something of a closed list.
        const present = { under: 'present', linked, onClosedList: true } as const;
        const ended = { by: 'maker', keyEpoch: 8 } as const;
        expect(linkTrust({ keys, standing: ended }, present)).toBeNull();
    });

    it('is the only thing a key change keeps the link as the writer for', () => {
        for (const [verdict, form] of Object.entries(cases.after))
            expect(formAfterLink(verdict as SignedVerdict), verdict).toBe(form);
    });
});

describe('a ticket', () => {
    it('answers one challenge, for one generation, by both halves', async () => {
        const challenge = random(32);
        const ticket = await signLinkTicket(keys, at, challenge);
        expect(await verifyLinkTicket(keys, at, challenge, ticket)).toBe(true);
        expect(await verifyLinkTicket(keys, at, flipped(challenge, 0), ticket)).toBe(false);
        for (const change of elsewhere)
            expect(
                await verifyLinkTicket(keys, { ...at, ...change }, challenge, ticket),
                JSON.stringify(change),
            ).toBe(false);
        const theirs = await linkWritingKeys(random(32), token, at);
        const forged = await signLinkTicket(theirs, at, challenge);
        const [first, second] = [ticket.slice(), ticket.slice()];
        first.set(forged.subarray(0, 64));
        second.set(forged.subarray(64), 64);
        for (const bad of [first, second, forged, ticket.slice(1), new Uint8Array()])
            expect(await verifyLinkTicket(keys, at, challenge, bad)).toBe(false);
    });
});

describe('the maker’s record', () => {
    const settingsKey = random(32);
    const ctx = { ...at, userId, nodeId };
    const record = { secret: random(32), token: random(32), fromPassword: random(32) };

    it('gives its maker back what they sealed, and nobody it as another’s', async () => {
        const sealed = await sealLinkWriterRecord(record, settingsKey, ctx);
        expect(await openLinkWriterRecord(sealed, settingsKey, ctx)).toEqual(record);
        for (const change of [...elsewhere, { nodeId: other }, { userId: other }])
            await expect(
                openLinkWriterRecord(sealed, settingsKey, { ...ctx, ...change }),
                JSON.stringify(change),
            ).rejects.toThrow(UnopenedError);
        for (const bad of [flipped(sealed, 30), sealed.slice(1)])
            await expect(openLinkWriterRecord(bad, settingsKey, ctx)).rejects.toThrow(
                UnopenedError,
            );
        await expect(openLinkWriterRecord(sealed, random(32), ctx)).rejects.toThrow(UnopenedError);
    });

    it('is not sealed with a key of another length', async () => {
        for (const field of ['secret', 'token', 'fromPassword'])
            await expect(
                sealLinkWriterRecord({ ...record, [field]: random(31) }, settingsKey, ctx),
                field,
            ).rejects.toThrow('Invalid link record.');
    });

    describe('wipes what it was about to seal and the key', () => {
        afterEach(() => void vi.restoreAllMocks());
        const fails = () => {
            throw new Error('no such luck');
        };
        it.each([
            [
                'the key isn’t taken',
                () => vi.spyOn(crypto.subtle, 'importKey').mockImplementation(fails),
                0,
            ],
            [
                'no key is derived',
                () => vi.spyOn(crypto.subtle, 'deriveBits').mockImplementation(fails),
                0,
            ],
            [
                'there is no nonce',
                () => vi.spyOn(crypto, 'getRandomValues').mockImplementation(fails),
                1,
            ],
        ] as const)('when %s', async (_, failing, keys) => {
            const written = vi.spyOn(Uint8Array.prototype, 'set');
            const derived = vi.spyOn(crypto.subtle, 'deriveBits');
            failing();
            await expect(sealLinkWriterRecord(record, settingsKey, ctx)).rejects.toThrow(
                'no such luck',
            );
            const bodies = (written.mock.contexts as Uint8Array[]).filter((to) => to.length === 96);
            expect(bodies).toHaveLength(3);
            for (const body of bodies) expect(body).toEqual(new Uint8Array(96));
            const made = await Promise.all(
                derived.mock.results.flatMap((of) => (of.type === 'return' ? [of.value] : [])),
            );
            expect(made.map((key) => new Uint8Array(key))).toEqual(
                Array.from({ length: keys }, () => new Uint8Array(32)),
            );
        });
    });
});

describe('the family’s record', () => {
    const { base, records } = cases.family;
    it.each((records as FamilyCase[]).map((row) => [row.name, row] as const))(
        'opens or stays shut: %s',
        async (_, row) => {
            const { sealed, contents, opened, vouching } = await familyCase(base, row);
            const envelope =
                row.sealed?.as === 'maker'
                    ? await sealLinkWriterRecord(contents, filled(sealed.areaKey), {
                          ...sealed,
                          userId: sealed.groupId,
                      })
                    : await sealFamilyLinkRecord(contents, filled(sealed.areaKey), sealed);
            const opening = openFamilyLinkRecord(
                envelope,
                filled(opened.areaKey),
                opened,
                vouching,
            );
            if (row.opens) expect(await opening).toEqual(contents);
            else await expect(opening).rejects.toThrow(UnopenedError);
        },
    );

    it('is refused when it is damaged, or its record doesn’t hold', async () => {
        const { sealed, contents, vouching } = await familyCase(base, { name: '', opens: true });
        const areaKey = filled(sealed.areaKey);
        const envelope = await sealFamilyLinkRecord(contents, areaKey, sealed);
        for (const bad of [flipped(envelope, 30), envelope.slice(1)])
            await expect(openFamilyLinkRecord(bad, areaKey, sealed, vouching)).rejects.toThrow(
                UnopenedError,
            );
        const refused = { ok: false, reason: 'not-allowed' } as const;
        await expect(
            openFamilyLinkRecord(envelope, areaKey, sealed, { ...vouching, record: refused }),
        ).rejects.toThrow(UnopenedError);
    });

    it('doesn’t open as the record its maker keeps, under the same key and in the same place', async () => {
        const { sealed, contents } = await familyCase(base, { name: '', opens: true });
        const key = filled(sealed.areaKey);
        const envelope = await sealFamilyLinkRecord(contents, key, sealed);
        await expect(
            openLinkWriterRecord(envelope, key, { ...sealed, userId: sealed.groupId }),
        ).rejects.toThrow(UnopenedError);
    });

    it('wipes what it opened when it isn’t the link somebody signed for, and the keys it made', async () => {
        const { sealed, contents, vouching } = await familyCase(base, {
            name: '',
            sealed: { token: 5 },
            opens: false,
        });
        const areaKey = filled(sealed.areaKey);
        const envelope = await sealFamilyLinkRecord(contents, areaKey, sealed);
        const cut = vi.spyOn(Uint8Array.prototype, 'slice');
        const made = vi.spyOn(sodium, 'crypto_generichash');
        const pair = vi.spyOn(sodium, 'crypto_sign_seed_keypair');
        try {
            await expect(openFamilyLinkRecord(envelope, areaKey, sealed, vouching)).rejects.toThrow(
                UnopenedError,
            );
            const fields = cut.mock.results
                .map((of) => of.value as Uint8Array)
                .filter((_, index) => (cut.mock.contexts[index] as Uint8Array).length === 96);
            expect(fields).toHaveLength(3);
            const linkKeys = made.mock.results.map((of) => of.value as Uint8Array);
            expect(linkKeys).toHaveLength(1);
            const signing = pair.mock.results.map(
                (of) => (of.value as { privateKey: Uint8Array }).privateKey,
            );
            expect(signing).toHaveLength(1);
            for (const secret of [...fields, ...linkKeys, ...signing])
                expect(secret.every((byte) => byte === 0)).toBe(true);
        } finally {
            vi.restoreAllMocks();
        }
    });

    /* Maya made the link and left; Sam, a manager, gave it a new address. What came through hers stays hers. */
    it('gives way to the new address, and what the old one wrote still counts where it did', async () => {
        const story = async (generation: number, granter: string) => {
            const ctx = { ...base, generation };
            const contents = { secret: random(32), token: random(32), fromPassword: random(32) };
            const own = await linkWritingKeys(
                await linkKeyFrom(contents.secret, contents.fromPassword),
                contents.token,
                ctx,
            );
            const record: ShareRecord = {
                groupId: base.groupId,
                workspaceId: base.workspaceId,
                nodeId: base.nodeId,
                grantee: `link:${base.linkId}`,
                granteeKeyDigest: await linkKeysDigest(own, ctx),
                role: 'editor',
                granterUserId: granter,
                granterKeyVersion: 1,
                rosterVersion: generation,
            };
            return { ctx, contents, own, ...(await vouching(record)) };
        };
        const [hers, his] = [await story(1, userId), await story(2, other)];
        const areaKey = random(32);
        const [old, present] = await Promise.all(
            [hers, his].map((of) => sealFamilyLinkRecord(of.contents, areaKey, of.ctx)),
        );
        const { list } = his;
        expect(await openFamilyLinkRecord(present!, areaKey, his.ctx, his)).toEqual(his.contents);
        await expect(
            openFamilyLinkRecord(old!, areaKey, hers.ctx, { record: hers.record, list }),
        ).rejects.toThrow(UnopenedError);

        const ended = { listed: false, lastKeyEpoch: 4 } as const;
        const vouched = await vouchedByFamily({ at: hers.ctx, keys: hers.own }, hers.record, ended);
        const under = (keyEpoch: number, heldByEpoch: number) =>
            linkTrust(vouched, { under: 'present', linked: { keyEpoch, heldByEpoch } });
        expect(linkTrust(vouched, { under: 'past', onClosedList: true })).not.toBeNull();
        expect(under(9, 4)).not.toBeNull();
        expect(under(9, 9)).toBeNull();
        // Hers never stand for his, nor his for hers.
        expect(
            await vouchedByFamily({ at: his.ctx, keys: hers.own }, his.record, LISTED),
        ).toBeNull();
        expect(
            await vouchedByFamily({ at: his.ctx, keys: his.own }, hers.record, LISTED),
        ).toBeNull();
    });
});

describe('the typed name', () => {
    const contentKey = random(32);
    const ctx = {
        ...at,
        nodeId,
        versionId: '0190a8c0-5555-4555-8555-555555555555',
        objectId: '0190a8c0-6666-4666-8666-666666666666',
    };

    it('is as long whether there is one or not, and opens with its version alone', async () => {
        for (const [typed, shown] of [
            [' José ', 'José'],
            ['', null],
            ['📁'.repeat(60), '📁'.repeat(60)],
        ] as const) {
            const sealed = await sealWriterName(typed, contentKey, ctx);
            expect(sealed.length).toBe(442);
            expect(await openWriterName(sealed, contentKey, ctx)).toBe(shown);
        }
        await expect(sealWriterName('📁'.repeat(61), contentKey, ctx)).rejects.toThrow('at most');
        const sealed = await sealWriterName('José', contentKey, ctx);
        for (const change of [
            ...elsewhere,
            { nodeId: other },
            { versionId: other },
            { objectId: other },
        ])
            await expect(
                openWriterName(sealed, contentKey, { ...ctx, ...change }),
                JSON.stringify(change),
            ).rejects.toThrow(UnopenedError);
        await expect(openWriterName(sealed, random(32), ctx)).rejects.toThrow(UnopenedError);
        await expect(openWriterName(sealed.slice(1), contentKey, ctx)).rejects.toThrow(
            UnopenedError,
        );
    });

    it('is left out when a changed page sealed one that can’t be shown', async () => {
        const material = await crypto.subtle.importKey('raw', contentKey, 'HKDF', false, [
            'deriveBits',
        ]);
        const info = statement(
            'hushos/drive/link-write',
            1,
            'name',
            at.workspaceId,
            at.linkId,
            at.generation,
        );
        const salt = utf8('hushos/drive/link-write/v1');
        const key = new Uint8Array(
            await crypto.subtle.deriveBits(
                { name: 'HKDF', hash: 'SHA-256', salt, info },
                material,
                256,
            ),
        );
        const bound = statement(
            'hushos/drive/link-write/name',
            1,
            nodeId,
            ctx.versionId,
            ctx.objectId,
            at.workspaceId,
            at.linkId,
            at.generation,
        );
        const open = async (text: string, length = utf8(text).length) => {
            const body = new Uint8Array(402);
            new DataView(body.buffer).setUint16(0, length);
            body.set(utf8(text), 2);
            const nonce = random(24);
            const sealed = await encryptKey(body, key, nonce, bound);
            return openWriterName(new Uint8Array([...nonce, ...sealed]), contentKey, ctx);
        };
        expect(await open('José')).toBe('José');
        for (const [text, length] of [
            ['Maya\u202E'],
            ['Maya\nSaved by Sam'],
            ['\u200B\u200D'],
            ['a'.repeat(61)],
            ['Maya', 3],
            ['Maya', 401],
        ] as [string, number?][])
            expect(await open(text, length), JSON.stringify(text)).toBeNull();
    });
});

/* What is given out is a copy of its own: the opened bytes themselves stay with nobody. */
describe('every opener wipes the bytes it opened', () => {
    afterEach(() => void vi.restoreAllMocks());
    const key = random(32);
    const secrets = { secret: random(32), token: random(32), fromPassword: random(32) };
    const version = { ...at, nodeId, versionId: other, objectId: userId };
    it.each([
        [
            'the maker’s record',
            async () => {
                const ctx = { ...at, userId, nodeId };
                const sealed = await sealLinkWriterRecord(secrets, key, ctx);
                return () => openLinkWriterRecord(sealed, key, ctx);
            },
        ],
        [
            'the family’s record',
            async () => {
                const made = await familyCase(cases.family.base, { name: '', opens: true });
                const areaKey = filled(made.sealed.areaKey);
                const sealed = await sealFamilyLinkRecord(made.contents, areaKey, made.sealed);
                return () => openFamilyLinkRecord(sealed, areaKey, made.sealed, made.vouching);
            },
        ],
        [
            'the typed name',
            async () => {
                const sealed = await sealWriterName('José', key, version);
                return () => openWriterName(sealed, key, version);
            },
        ],
    ] as [string, () => Promise<() => Promise<unknown>>][])('%s', async (_, prepare) => {
        const opening = await prepare();
        const decrypted = vi.spyOn(sodium, 'crypto_aead_xchacha20poly1305_ietf_decrypt');
        // What each wiped buffer held just before.
        const wiped: string[] = [];
        const fill = vi.spyOn(Uint8Array.prototype, 'fill');
        fill.mockImplementation(function (this: Uint8Array, value, from, to) {
            if (value === 0 && from === undefined) wiped.push(encode(this));
            for (let i = from ?? 0; i < (to ?? this.length); i++) this[i] = value;
            return this;
        });
        expect(await opening()).not.toBeNull();
        // `decryptKey` hands on a copy of what sodium gave it, so this one still says what was opened.
        const opened = decrypted.mock.results.map((of) => encode(of.value as Uint8Array));
        expect(opened).toHaveLength(1);
        expect(wiped).toContain(opened[0]);
    });
});
