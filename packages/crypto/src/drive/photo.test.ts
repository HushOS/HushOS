import { describe, expect, it } from 'vitest';
import shared from '../../../../crates/hushos-core/fixtures/photo-cases.json';
import { encryptKey } from '../primitives/aead';
import { decode, encode } from '../primitives/keys';
import {
    generateKey,
    METADATA_PAD_STEP,
    metadataContext,
    openEnvelopeBytes,
    openMetadata,
    PHOTO_ATTRIBUTE,
    sealMetadata,
    type NodeMetadata,
} from './drive';
import {
    openPhoto,
    photoTaggedBefore,
    openPhotoKeyBefore,
    photoTagKey,
    sealPhotoKeyBefore,
    refillPhoto,
    sealPhoto,
    UNKNOWN_PHOTO,
    type OpenedPhoto,
    type PhotoDetails,
} from './photo';

const key = decode(shared.contentKey, 32);
const nonce = decode(shared.nonce, 24);
const ctx = { workspaceId: shared.workspaceId, objectId: shared.objectId };
const owner = { userId: shared.userId, accountKey: decode(shared.accountKey, 32) };
const other = { userId: crypto.randomUUID(), accountKey: generateKey() };
const details = (entry: { details: unknown }) => entry.details as PhotoDetails;
const full = shared.written.find(({ name }) => name === 'a photo with everything')!;
const elsewhere = '1f0c1d2e-3a4b-4c5d-9e6f-7a8b9c0d1e2f';

describe('the sealed photo value', () => {
    // The answers are a third implementation's (make_photo_cases.py): a field moved, a context or a
    // label changed on this side alone is a value the phones can't read.
    it.each(shared.written)(
        'writes $name as stated, byte for byte, and reads it',
        async (entry) => {
            const by = entry.tagged ? owner : null;
            expect(await sealPhoto(details(entry), key, ctx, by, nonce)).toBe(entry.value);
            expect(await openPhoto(entry.value, key, ctx, owner)).toEqual({
                state: 'open',
                details: entry.details,
                own: entry.tagged,
            });
        },
    );

    it.each(shared.read)('reads $name, losing nothing else', async (entry) => {
        expect(await openPhoto(entry.value, key, ctx, owner)).toEqual({
            state: 'open',
            details: entry.details,
            own: entry.own,
        });
    });

    it.each(shared.later)('says of $name that it is, and never writes over it', async (entry) => {
        expect(await openPhoto(entry.value, key, ctx, owner)).toEqual({ state: 'later' });
        expect(await refillPhoto(entry.value, details(full), key, ctx, owner)).toBeNull();
    });

    it('opens for no other key, object or workspace, and never with a byte changed', async () => {
        const unopened: OpenedPhoto = { state: 'unopened' };
        expect(await openPhoto(full.value, generateKey(), ctx, owner)).toEqual(unopened);
        for (const at of [
            { ...ctx, objectId: elsewhere },
            { ...ctx, workspaceId: elsewhere },
        ]) {
            expect(await openPhoto(full.value, key, at, owner)).toEqual(unopened);
            expect(await refillPhoto(full.value, UNKNOWN_PHOTO, key, at, owner)).toBeNull();
        }
        const sealed = decode(full.value.slice(2));
        for (let at = 0; at < sealed.length; at++) {
            sealed[at]! ^= 1;
            expect(await openPhoto(`1.${encode(sealed)}`, key, ctx, owner)).toEqual(unopened);
            sealed[at]! ^= 1;
        }
        for (const text of ['', '1.', full.value.slice(0, -1), `${full.value}A`, 'red', '1'])
            expect(await openPhoto(text, key, ctx, owner)).toEqual(unopened);
    });

    it('is not opened by the content key itself, nor by the thumbnail’s', async () => {
        // The nonce is random here and counted in the content: one key for both would be one keystream twice.
        const sealed = decode(full.value.slice(2));
        const context = new TextEncoder().encode(
            JSON.stringify(['hushos/drive/photo', 1, ctx.workspaceId, ctx.objectId]),
        );
        await expect(openEnvelopeBytes(sealed, key, context)).rejects.toThrow();
    });

    it('knows a tag from before the account key was replaced by its key alone', async () => {
        const kept = await photoTagKey(owner);
        expect(encode(kept)).toBe(shared.tagKey);
        const now = { ...other, userId: owner.userId };
        const own = await photoTagKey(now);
        const print = { ...UNKNOWN_PHOTO, fingerprint: details(full).fingerprint };
        const value = await sealPhoto(print, key, ctx, owner);
        expect(await photoTaggedBefore(value, key, ctx, [own, kept])).toBe(true);
        expect(await photoTaggedBefore(value, key, ctx, [own])).toBe(false);
        expect(await photoTaggedBefore(value, key, ctx, [])).toBe(false);
        // Under the present key it is nobody's: only who asks for the keys before hears of them.
        expect(await openPhoto(value, key, ctx, now)).toMatchObject({ state: 'open', own: false });
        // Taken from another file; or changed by somebody without the key.
        const at = { ...ctx, objectId: elsewhere };
        const theirs = await valueOf(await bodyOf(await sealPhoto(print, key, at, owner), at));
        expect(await photoTaggedBefore(theirs, key, ctx, [kept])).toBe(false);
        const body = await bodyOf(value);
        body[46]! ^= 1;
        expect(await photoTaggedBefore(await valueOf(body), key, ctx, [kept])).toBe(false);
        await expect(photoTaggedBefore(value, key, ctx, [kept.slice(1)])).rejects.toThrow();
        // A later app's value says nothing here, and a wrong content key is a mistake with that one too.
        expect(await photoTaggedBefore('2.', key, ctx, [kept])).toBe(false);
        await expect(photoTaggedBefore('2.', key.slice(1), ctx, [kept])).rejects.toThrow(
            'content key',
        );
    });

    it('hands the key before on only to the account with the key that came after it', async () => {
        const next = { userId: owner.userId.toUpperCase(), accountKey: other.accountKey };
        const sealed = await sealPhotoKeyBefore(owner, next.accountKey);
        expect(encode((await openPhotoKeyBefore(sealed, next))!)).toBe(shared.tagKey);
        // Never replaced after all; replaced once more; and somebody else's.
        const later = { ...next, accountKey: new Uint8Array(32).fill(9) };
        for (const at of [owner, later, { ...next, userId: elsewhere }])
            expect(await openPhotoKeyBefore(sealed, at)).toBeNull();
        const bytes = decode(sealed);
        bytes[30]! ^= 1;
        for (const text of ['', shared.tagKey, encode(bytes)])
            expect(await openPhotoKeyBefore(text, next)).toBeNull();
    });

    it('is one’s own only under one’s own tag for this object', async () => {
        const print = { ...UNKNOWN_PHOTO, fingerprint: details(full).fingerprint };
        const mine = async (value: string, by = owner, at = ctx) => {
            const opened = await openPhoto(value, key, at, by);
            return opened.state === 'open' && opened.own;
        };
        expect(await mine(await sealPhoto(print, key, ctx, owner))).toBe(true);
        // Planted: by an editor with keys of their own, with none, and with this account's id alone.
        expect(await mine(await sealPhoto(print, key, ctx, other))).toBe(false);
        expect(await mine(await sealPhoto(print, key, ctx, null))).toBe(false);
        const posing = { ...other, userId: owner.userId };
        expect(await mine(await sealPhoto(print, key, ctx, posing))).toBe(false);
        expect(await mine(await sealPhoto(print, key, ctx, owner), other)).toBe(false);
        // This account's own tag from another object, put beside the same fingerprint on this one.
        const at = { ...ctx, objectId: elsewhere };
        const theirs = await bodyOf(await sealPhoto(print, key, at, owner), at);
        const body = await bodyOf(await sealPhoto(print, key, ctx, null));
        body.set(theirs.subarray(78, 94), 78);
        const moved = await valueOf(body);
        expect(await openPhoto(moved, key, ctx, owner)).toEqual({
            state: 'open',
            details: print,
            own: false,
        });
    });

    it('never becomes one’s own by filling in what someone else wrote', async () => {
        const said: PhotoDetails = {
            ...UNKNOWN_PHOTO,
            taken: { state: 'utc', at: 929_385_720_000 },
        };
        const print = { ...UNKNOWN_PHOTO, fingerprint: encode(generateKey()) };
        for (const [by, own] of [
            [owner, true],
            [other, false],
            [null, false],
        ] as const) {
            const value = await sealPhoto(said, key, ctx, by);
            const filled = (await refillPhoto(value, print, key, ctx, owner))!;
            expect(await openPhoto(filled, key, ctx, owner)).toEqual({
                state: 'open',
                details: { ...said, fingerprint: print.fingerprint },
                own,
            });
        }
    });

    it('fills in what is known and leaves the rest, a later app’s fields included', async () => {
        const later = shared.read.at(-1)!;
        const known: PhotoDetails = {
            ...UNKNOWN_PHOTO,
            place: { state: 'none' },
        };
        const expected = Uint8Array.from(Buffer.from(later.body, 'hex'));
        expect(expected.slice(94)).toEqual(new Uint8Array(37).fill(1));
        for (const by of [owner, null]) {
            const same = (await refillPhoto(later.value, UNKNOWN_PHOTO, key, ctx, by))!;
            expect(await bodyOf(same)).toEqual(expected);
        }
        // The place is another now and its coordinates are gone; whoever hasn't the account's keys ends its tag.
        expected[15] = 1;
        expected.fill(0, 16, 24);
        const filled = (await refillPhoto(later.value, known, key, ctx, owner))!;
        const body = await bodyOf(filled);
        expect(await openPhoto(filled, key, ctx, owner)).toMatchObject({
            own: true,
            details: { place: { state: 'none' } },
        });
        expected.fill(0, 78, 94);
        const without = (await refillPhoto(later.value, known, key, ctx, null))!;
        expect(await bodyOf(without)).toEqual(expected);
        expected.set(body.subarray(78, 94), 78);
        expect(body).toEqual(expected);
    });

    it('refuses to seal what no reader would take back', async () => {
        const bad: Partial<PhotoDetails>[] = [
            { taken: { state: 'local', at: 1, offsetMinutes: 1081 } },
            { taken: { state: 'utc', at: 8_640_000_000_000_001 } },
            { taken: { state: 'utc', at: 1.5 } },
            { place: { state: 'at', latitudeE6: 90_000_001, longitudeE6: 0 } },
            { place: { state: 'at', latitudeE6: NaN, longitudeE6: 0 } },
            { lengthMs: 2 ** 32 },
            { pair: { state: 'raw', id: '0'.repeat(32) } },
            { pair: { state: 'live-still' } as never },
            { fingerprint: 'AAAA' },
        ];
        for (const each of bad)
            await expect(
                sealPhoto({ ...UNKNOWN_PHOTO, ...each }, key, ctx, owner),
            ).rejects.toThrow();
    });
});

/* Opened and sealed with a key and a context made here from the stated labels, not by photo.ts. */
async function outside(at: typeof ctx) {
    const sodium = (await import('libsodium-wrappers')).default;
    await sodium.ready;
    return {
        subkey: new Uint8Array(sodium.crypto_kdf_derive_from_key(32, 3, 'hushphot', key)),
        context: new TextEncoder().encode(
            JSON.stringify(['hushos/drive/photo', 1, at.workspaceId, at.objectId]),
        ),
    };
}
async function bodyOf(value: string, at = ctx) {
    const { subkey, context } = await outside(at);
    return new Uint8Array(await openEnvelopeBytes(decode(value.slice(2)), subkey, context));
}
async function valueOf(body: Uint8Array) {
    const { subkey, context } = await outside(ctx);
    const sealed = await encryptKey(body, subkey, nonce, context);
    return `1.${encode(Uint8Array.of(...nonce, ...sealed))}`;
}

describe('a record with the photo value', () => {
    const at = { workspaceId: ctx.workspaceId, nodeId: crypto.randomUUID(), metadataVersion: 1 };
    const record = (name: string, attributes?: NodeMetadata['attributes']): NodeMetadata => ({
        name,
        mime: 'image/heic',
        size: 3_145_728,
        modified: '2024-06-14T18:42:00.000Z',
        ...(attributes ? { attributes } : {}),
    });
    const sealed = (metadata: NodeMetadata) => sealMetadata(metadata, key, at);

    it('is one step longer than without, for every name, whatever the value says', async () => {
        for (const entry of shared.written) expect(entry.value).toHaveLength(230);
        for (let length = 1; length <= 255; length++) {
            const name = 'n'.repeat(length);
            const before = (await sealed(record(name))).length;
            for (const { value } of [shared.written[0]!, full])
                expect((await sealed(record(name, { photo: value }))).length).toBe(
                    before + METADATA_PAD_STEP,
                );
        }
    });

    it('is saved without the value where both don’t fit, and never refused for it', async () => {
        const notes = { notes: 'x'.repeat(3700) };
        const fits = record('a.jpg', { ...notes, [PHOTO_ATTRIBUTE]: full.value });
        expect(await openMetadata(await sealed(fits), key, at)).toEqual(fits);
        // Renamed to something longer: the value goes, the other attribute and the name stay.
        const renamed = { ...fits, name: 'a'.repeat(250) };
        expect(await openMetadata(await sealed(renamed), key, at)).toEqual({
            ...renamed,
            attributes: notes,
        });
        // Too long without it too is still refused, never trimmed further.
        await expect(
            sealed(record('a.jpg', { notes: 'x'.repeat(4096), photo: full.value })),
        ).rejects.toThrow('too long');
    });

    it('keeps its name readable when the value is damaged or another version’s', async () => {
        for (const photo of ['', 'nonsense', `1.${'A'.repeat(228)}`]) {
            const broken = record('IMG_4021.HEIC', { photo });
            const plain = await openEnvelopeBytes(await sealed(broken), key, metadataContext(at));
            expect(JSON.parse(new TextDecoder().decode(plain)).attributes).toEqual({ photo });
            expect(await openMetadata(await sealed(broken), key, at)).toEqual(broken);
        }
    });
});
