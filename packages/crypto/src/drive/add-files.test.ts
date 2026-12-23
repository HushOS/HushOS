import { describe, expect, it } from 'vitest';
import cases from '../../../../crates/hushos-core/fixtures/add-files-cases.json';
import { encryptKey } from '../primitives/aead';
import { UnopenedError } from '../primitives/errors';
import { sealAnonymousV3 } from '../primitives/sealing-v3';
import {
    addFilesKeys,
    addFilesPass,
    addFilesSecret,
    DROP_BODY_MAX_BYTES,
    DROP_BODY_MIN_BYTES,
    generateAddFilesSeed,
    openAddFilesBox,
    openDrop,
    openLinkTitle,
    openMakerRecord,
    sealAddFilesBox,
    sealDrop,
    sealLinkTitle,
    sealMakerRecord,
} from './add-files';
import { cleanLinkTitle, cleanSenderName } from './short-text';
import { linkKeyFrom, passwordKey } from './links';

const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));
const utf8 = (text: string) => new TextEncoder().encode(text);
const flipped = (bytes: Uint8Array, at: number) => {
    const out = bytes.slice();
    out[at]! ^= 1;
    return out;
};
/* What the design writes as encode(…), written here without the code under test. */
const statement = (...parts: (string | number)[]) => utf8(JSON.stringify(parts));

const ctx = {
    workspaceId: '0190a8c0-1111-4111-8111-111111111111',
    linkId: '0190a8c0-2222-4222-8222-222222222222',
};
const other = '0190a8c0-9999-4999-8999-999999999999';
const linkKey = random(32);

async function link() {
    const { seed, blind } = generateAddFilesSeed();
    const keys = await addFilesKeys(seed, ctx.linkId);
    return { seed, blind, keys, secret: await addFilesSecret(blind, keys.publicKeys, ctx) };
}

describe('the box', () => {
    it('gives the public keys its address names, and refuses any other', async () => {
        const { blind, keys, secret } = await link();
        const box = await sealAddFilesBox(blind, keys.publicKeys, linkKey, ctx);
        expect(await openAddFilesBox(box, secret, linkKey, ctx)).toEqual(keys.publicKeys);

        // Whoever knows the address can seal a box: one with other keys is another address's.
        const swapped = (await link()).keys.publicKeys;
        for (const [what, from, held] of [
            ['every public key', blind, swapped],
            ['one bit of the X25519 key', blind, flipped(keys.publicKeys, 0)],
            ['one bit of the ML-KEM key', blind, flipped(keys.publicKeys, 1599)],
            ['the blind', random(32), keys.publicKeys],
        ] as const) {
            const forged = await sealAddFilesBox(from, held, linkKey, ctx);
            await expect(openAddFilesBox(forged, secret, linkKey, ctx), what).rejects.toThrow(
                UnopenedError,
            );
        }
    });

    it('is of one link: the same keys sealed for another don’t answer to this address', async () => {
        const { blind, keys, secret } = await link();
        for (const elsewhere of [
            { ...ctx, linkId: other },
            { ...ctx, workspaceId: other },
        ]) {
            const box = await sealAddFilesBox(blind, keys.publicKeys, linkKey, elsewhere);
            await expect(openAddFilesBox(box, secret, linkKey, ctx)).rejects.toThrow(UnopenedError);
            // Nor there: the secret names the link and the space it was made for.
            await expect(openAddFilesBox(box, secret, linkKey, elsewhere)).rejects.toThrow(
                UnopenedError,
            );
        }
    });

    it('is refused changed, cut, or under another password', async () => {
        const { blind, keys, secret } = await link();
        const box = await sealAddFilesBox(blind, keys.publicKeys, linkKey, ctx);
        for (const bad of [flipped(box, 0), flipped(box, 700), box.slice(1), new Uint8Array()])
            await expect(openAddFilesBox(bad, secret, linkKey, ctx)).rejects.toThrow(UnopenedError);
        await expect(openAddFilesBox(box, secret, random(32), ctx)).rejects.toThrow(UnopenedError);
    });
});

it('makes other keys for another link from the same seed', async () => {
    const { seed, keys } = await link();
    const elsewhere = await addFilesKeys(seed, other);
    expect(elsewhere.publicKeys.slice(0, 32)).not.toEqual(keys.publicKeys.slice(0, 32));
    expect(elsewhere.publicKeys.slice(32)).not.toEqual(keys.publicKeys.slice(32));
});

it('gives another pass for a wrong password, no password and another link', async () => {
    const [secret, salt] = [random(32), random(16)];
    const passFor = async (password?: string, linkId = ctx.linkId) =>
        addFilesPass(await linkKeyFrom(secret, await passwordKey(password ?? null, salt)), linkId);
    const right = await passFor('correct horse');
    expect(await passFor('correct horse')).toEqual(right);
    expect(await passFor('correct horsf')).not.toEqual(right);
    expect(await passFor()).not.toEqual(right);
    expect(await passFor('correct horse', other)).not.toEqual(right);
});

describe('the title', () => {
    const repeated = (text: string, times = 1) => text.repeat(times);

    it('is kept or refused as the core does, and a sender’s name with it', () => {
        const why = (refused: string) =>
            refused === 'length' ? /at most/ : /characters that can’t/;
        for (const row of cases.typed) {
            const typed = repeated(row.typed, row.times);
            const kept = repeated(row.kept ?? row.typed, row.keptTimes);
            const what = JSON.stringify(typed);
            if (row.refused) {
                expect(() => cleanLinkTitle(typed), what).toThrow(why(row.refused));
                expect(() => cleanSenderName(typed), what).toThrow(why(row.refused));
            } else {
                expect(cleanLinkTitle(typed), what).toBe(kept);
                if (row.refusedAsName)
                    expect(() => cleanSenderName(typed), what).toThrow(why(row.refusedAsName));
                else expect(cleanSenderName(typed), what).toBe(kept || null);
            }
        }
        // Half a surrogate pair, which a fixture both languages read can't hold.
        expect(() => cleanLinkTitle('Tax \ud83d papers')).toThrow(/characters that can’t/);
    });

    it('is as long sealed whether there is one or not', async () => {
        for (const typed of ['', 'Tax papers', '📁'.repeat(100)]) {
            const sealed = await sealLinkTitle(typed, linkKey, ctx);
            expect(sealed.length).toBe(442);
            expect(await openLinkTitle(sealed, linkKey, ctx)).toBe(typed);
        }
    });

    it('reads as none when what was sealed breaks the rules, and as nothing else', async () => {
        const material = await crypto.subtle.importKey('raw', linkKey, 'HKDF', false, [
            'deriveBits',
        ]);
        const key = new Uint8Array(
            await crypto.subtle.deriveBits(
                {
                    name: 'HKDF',
                    hash: 'SHA-256',
                    salt: utf8('hushos/drive/request/v1'),
                    info: statement('hushos/drive/request', 1, 'title', ctx.linkId),
                },
                material,
                256,
            ),
        );
        const bound = statement('hushos/drive/request/title', 1, ctx.workspaceId, ctx.linkId);
        for (const row of cases.titles) {
            const body = new Uint8Array(402);
            new DataView(body.buffer).setUint16(0, row.length);
            body.set(
                row.hex
                    ? Uint8Array.from(row.hex.match(/../g)!, (byte) => parseInt(byte, 16))
                    : utf8(repeated(row.text!, row.times)),
                2,
            );
            const nonce = random(24);
            const sealed = new Uint8Array([
                ...nonce,
                ...(await encryptKey(body, key, nonce, bound)),
            ]);
            expect(await openLinkTitle(sealed, linkKey, ctx), JSON.stringify(row)).toBe(
                repeated(row.shown, row.shownTimes),
            );
        }
    });

    it('doesn’t open for another link, another key or changed', async () => {
        const sealed = await sealLinkTitle('Tax papers', linkKey, ctx);
        for (const [envelope, key, context] of [
            [sealed, linkKey, { ...ctx, linkId: other }],
            [sealed, linkKey, { ...ctx, workspaceId: other }],
            [sealed, random(32), ctx],
            [flipped(sealed, 441), linkKey, ctx],
            [sealed.slice(0, -1), linkKey, ctx],
        ] as const)
            await expect(openLinkTitle(envelope, key, context)).rejects.toThrow(UnopenedError);
    });
});

describe('the maker’s record', () => {
    const settingsKey = random(32);
    const maker = {
        ...ctx,
        userId: '0190a8c0-3333-4333-8333-333333333333',
        nodeId: '0190a8c0-4444-4444-8444-444444444444',
        generation: 2,
    };
    const record = {
        seed: random(32),
        blind: random(32),
        token: random(32),
        fromPassword: random(32),
    };

    it('gives its maker back what they sealed', async () => {
        const sealed = await sealMakerRecord(record, settingsKey, maker);
        expect(await openMakerRecord(sealed, settingsKey, maker)).toEqual(record);
    });

    it('doesn’t open as another generation, link, folder, space or person', async () => {
        const sealed = await sealMakerRecord(record, settingsKey, maker);
        for (const change of [
            { generation: 1 },
            { generation: 3 },
            { linkId: other },
            { nodeId: other },
            { workspaceId: other },
            { userId: other },
        ])
            await expect(
                openMakerRecord(sealed, settingsKey, { ...maker, ...change }),
                JSON.stringify(change),
            ).rejects.toThrow(UnopenedError);
        for (const bad of [flipped(sealed, 30), sealed.slice(1)])
            await expect(openMakerRecord(bad, settingsKey, maker)).rejects.toThrow(UnopenedError);
        await expect(openMakerRecord(sealed, random(32), maker)).rejects.toThrow(UnopenedError);
    });

    it('is not sealed with a key of another length', async () => {
        for (const field of ['seed', 'blind', 'token', 'fromPassword'])
            await expect(
                sealMakerRecord({ ...record, [field]: random(31) }, settingsKey, maker),
                field,
            ).rejects.toThrow('Invalid link record.');
    });
});

describe('a sent file', () => {
    const at = {
        ...ctx,
        dropId: '0190a8c0-5555-4555-8555-555555555555',
        objectId: '0190a8c0-6666-4666-8666-666666666666',
    };
    const record = { contentKey: random(32), plaintextSize: 5_000_000_000, thumbnailBytes: 1234 };
    const details = {
        name: 'Steuer 2026 (final).pdf',
        mime: 'application/pdf',
        modified: '2026-12-01T09:00:00.000Z',
        from: 'Erik',
    };

    it('opens for the link’s maker', async () => {
        const { keys } = await link();
        const drop = await sealDrop(record, details, keys.publicKeys, at);
        expect(await openDrop(drop, keys, at)).toEqual({ record, details });
        const bare = { name: 'a', mime: null, modified: null, from: null };
        const plain = await sealDrop(record, bare, keys.publicKeys, at);
        expect(await openDrop(plain, keys, at)).toEqual({ record, details: bare });
    });

    it('doesn’t open moved to another link, space, object or drop, or with another link’s keys', async () => {
        const { keys } = await link();
        const drop = await sealDrop(record, details, keys.publicKeys, at);
        for (const field of ['linkId', 'workspaceId', 'objectId', 'dropId'])
            await expect(openDrop(drop, keys, { ...at, [field]: other }), field).rejects.toThrow(
                UnopenedError,
            );
        await expect(openDrop(drop, (await link()).keys, at)).rejects.toThrow(UnopenedError);
    });

    it('doesn’t open changed, cut, or with another file’s other half', async () => {
        const { keys } = await link();
        const drop = await sealDrop(record, details, keys.publicKeys, at);
        const second = await sealDrop(record, details, keys.publicKeys, at);
        for (const bad of [
            { ...drop, keyEnvelope: flipped(drop.keyEnvelope, 0) },
            { ...drop, keyEnvelope: flipped(drop.keyEnvelope, 100) },
            { ...drop, keyEnvelope: flipped(drop.keyEnvelope, 1703) },
            { ...drop, keyEnvelope: drop.keyEnvelope.slice(1) },
            // An X25519 key of zeros, with which anybody could agree.
            { ...drop, keyEnvelope: new Uint8Array(1704) },
            { ...drop, bodyEnvelope: flipped(drop.bodyEnvelope, 24) },
            { ...drop, bodyEnvelope: drop.bodyEnvelope.slice(0, -1) },
            { ...drop, bodyEnvelope: new Uint8Array() },
            { ...drop, bodyEnvelope: second.bodyEnvelope },
        ])
            await expect(openDrop(bad, keys, at)).rejects.toThrow(UnopenedError);
    });

    it('says the length of its details in steps only', async () => {
        const { keys } = await link();
        const lengthOf = async (name: string, from: string | null = null, rest = {}) =>
            (await sealDrop(record, { ...details, name, from, ...rest }, keys.publicKeys, at))
                .bodyEnvelope.length;
        expect(await lengthOf('a')).toBe(DROP_BODY_MIN_BYTES);
        expect(await lengthOf('a'.repeat(60), 'Erik')).toBe(DROP_BODY_MIN_BYTES);
        expect(await lengthOf('a'.repeat(255))).toBe(DROP_BODY_MIN_BYTES + 256);
        // The longest there is: four bytes a character in the names, and the longest type and time.
        const longest = await lengthOf('📁'.repeat(255), '📁'.repeat(60), {
            mime: `${'a'.repeat(127)}/${'b'.repeat(127)}`,
            modified: '2026-12-01T09:00:00.123456789Z',
        });
        expect(longest).toBeLessThanOrEqual(DROP_BODY_MAX_BYTES);
        expect([DROP_BODY_MIN_BYTES, DROP_BODY_MAX_BYTES]).toEqual([340, 4180]);
    });

    /* A drop as a changed page seals it, past every check of ours: `body` is what stands under its key. */
    async function forged(body: Uint8Array, publicKeys: Uint8Array) {
        const ids = [at.workspaceId, at.linkId, at.dropId, at.objectId];
        const [key, nonce] = [random(32), random(24)];
        const bound = statement('hushos/drive/request-drop/body', 1, ...ids);
        return {
            keyEnvelope: await sealAnonymousV3(
                key,
                {
                    encryptionPublicKey: publicKeys.slice(0, 32),
                    kemPublicKey: publicKeys.slice(32),
                },
                {
                    info: 'hushos/drive/request-drop/v1',
                    fields: statement('hushos/drive/request-drop', 1, 'ml-kem-1024', ...ids),
                    invalid: '',
                    other: '',
                },
            ),
            bodyEnvelope: new Uint8Array([
                ...nonce,
                ...(await encryptKey(body, key, nonce, bound)),
            ]),
        };
    }
    function bodyOf(json: string, size = 5n, thumbnail = 0) {
        const said = utf8(json);
        const body = new Uint8Array(44 + Math.max(1, Math.ceil(said.length / 256)) * 256);
        body.fill(0x20);
        body.set(record.contentKey);
        const view = new DataView(body.buffer);
        view.setBigUint64(32, size);
        view.setUint32(40, thumbnail);
        body.set(said, 44);
        return body;
    }

    it('leaves out what a changed page wrote against the rules, as the core does', async () => {
        const { keys } = await link();
        for (const { json, opened } of cases.details) {
            const opening = openDrop(await forged(bodyOf(json), keys.publicKeys), keys, at);
            if (opened) expect((await opening).details, json).toEqual(opened);
            else await expect(opening, json).rejects.toThrow(UnopenedError);
        }
    });

    it('refuses a size no file has and details of another length', async () => {
        const { keys } = await link();
        const json = '{"name":"tax.pdf"}';
        const right = bodyOf(json);
        await openDrop(await forged(right, keys.publicKeys), keys, at);
        for (const bad of [
            bodyOf(json, 2n ** 53n),
            bodyOf(json, 5n, 65_537),
            right.slice(0, -1),
            right.slice(0, 44),
            bodyOf(json + ' '.repeat(4096)),
        ])
            await expect(openDrop(await forged(bad, keys.publicKeys), keys, at)).rejects.toThrow(
                UnopenedError,
            );
    });

    it('is sealed without a type or a time that isn’t one', async () => {
        const { keys } = await link();
        const said = { ...details, mime: 'checked by HushOS', modified: 'yesterday' };
        const drop = await sealDrop(record, said, keys.publicKeys, at);
        expect((await openDrop(drop, keys, at)).details).toEqual({
            ...details,
            mime: null,
            modified: null,
        });
        // Sealed as null, and not only read so: the longest type there is would take another step.
        const long = { ...details, name: 'a'.repeat(100), mime: 'x'.repeat(200) };
        const { bodyEnvelope } = await sealDrop(record, long, keys.publicKeys, at);
        expect(bodyEnvelope.length).toBe(DROP_BODY_MIN_BYTES);
    });

    it('isn’t sealed with a name, a sender or keys nobody could open', async () => {
        const { keys } = await link();
        const seal = (change: object, to = keys.publicKeys) =>
            sealDrop(record, { ...details, ...change }, to, at);
        await expect(seal({ name: '../tax.pdf' })).rejects.toThrow('cannot contain');
        await expect(seal({ from: 'Erik\nJamie' })).rejects.toThrow('can’t be sent');
        await expect(seal({ from: '\u200b' })).rejects.toThrow('can’t be sent');
        await expect(seal({}, keys.publicKeys.slice(1))).rejects.toThrow('Invalid link keys.');
    });
});
