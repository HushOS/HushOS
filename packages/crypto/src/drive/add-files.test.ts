import { describe, expect, it } from 'vitest';
import cases from '../../../../crates/hushos-core/fixtures/add-files-cases.json';
import boxes from '../../../../crates/hushos-core/fixtures/sent-box-cases.json';
import { encryptKey } from '../primitives/aead';
import { deriveId } from '../primitives/ids';
import { decode, encode } from '../primitives/keys';
import { UnknownSuiteError, UnopenedError } from '../primitives/errors';
import { sealAnonymousV3 } from '../primitives/sealing-v3';
import {
    addFilesKeys,
    addFilesPass,
    addFilesPin,
    addFilesSecret,
    boxBytes,
    DROP_BODY_MAX_BYTES,
    DROP_BODY_MIN_BYTES,
    generateAddFilesSeed,
    openAddFilesBox,
    openDrop,
    openLinkTitle,
    openMakerRecord,
    openRecordsSeed,
    readBox,
    sealAddFilesBox,
    sealDrop,
    sealLinkTitle,
    sealMakerRecord,
    sentFileIds,
    type DropFile,
} from './add-files';
import { sealRecordBefore } from './add-files-testkit';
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

const family = {
    groupId: '0190a8c0-7777-4777-8777-777777777777',
    groupKeyVersion: 2,
    groupKeyDigest: encode(random(32)),
};
async function link(of: typeof family | null = family) {
    const { seed, blind } = generateAddFilesSeed();
    const keys = await addFilesKeys(seed, ctx.linkId);
    const parts = { blind, pin: await addFilesPin(ctx.linkId, of) };
    return { seed, parts, keys, secret: await addFilesSecret(parts, keys.publicKeys, ctx) };
}

it('names the family’s key in the address of a link to its folder, and nobody in another’s', async () => {
    const said = statement(
        'hushos/drive/request/renewer',
        1,
        ctx.linkId,
        family.groupId,
        family.groupKeyVersion,
        family.groupKeyDigest,
    );
    const pin = await addFilesPin(ctx.linkId, family);
    expect(pin).toEqual(new Uint8Array(await crypto.subtle.digest('SHA-256', said)));
    expect(await addFilesPin(ctx.linkId, null)).toEqual(new Uint8Array(32));
    // The same family's other links have others: two addresses say nothing of each other.
    for (const [linkId, change] of [
        [other, {}],
        [ctx.linkId, { groupId: other }],
        [ctx.linkId, { groupKeyVersion: 3 }],
        [ctx.linkId, { groupKeyDigest: encode(random(32)) }],
    ] as const)
        expect(await addFilesPin(linkId, { ...family, ...change })).not.toEqual(pin);
    await expect(
        addFilesPin(ctx.linkId, { ...family, groupKeyDigest: encode(random(31)) }),
    ).rejects.toThrow('group key digest');
});

describe('the box', () => {
    it('gives the public keys its address names, and refuses any other', async () => {
        const { parts, keys, secret } = await link();
        const box = await sealAddFilesBox(parts, keys.publicKeys, linkKey, ctx);
        expect(await openAddFilesBox(box, secret, linkKey, ctx)).toEqual(keys.publicKeys);

        // Whoever knows the address can seal a box: one with other keys is another address's.
        const swapped = (await link()).keys.publicKeys;
        for (const [what, from, held] of [
            ['every public key', parts, swapped],
            ['one bit of the X25519 key', parts, flipped(keys.publicKeys, 0)],
            ['one bit of the ML-KEM key', parts, flipped(keys.publicKeys, 1599)],
            ['the blind', { ...parts, blind: random(32) }, keys.publicKeys],
            ['no pin', { ...parts, pin: new Uint8Array(32) }, keys.publicKeys],
            [
                'another family’s pin',
                { ...parts, pin: await addFilesPin(ctx.linkId, { ...family, groupId: other }) },
                keys.publicKeys,
            ],
        ] as const) {
            const forged = await sealAddFilesBox(from, held, linkKey, ctx);
            await expect(openAddFilesBox(forged, secret, linkKey, ctx), what).rejects.toThrow(
                UnopenedError,
            );
        }
    });

    it('is of one link: the same keys sealed for another don’t answer to this address', async () => {
        const { parts, keys, secret } = await link();
        for (const elsewhere of [
            { ...ctx, linkId: other },
            { ...ctx, workspaceId: other },
        ]) {
            const box = await sealAddFilesBox(parts, keys.publicKeys, linkKey, elsewhere);
            await expect(openAddFilesBox(box, secret, linkKey, ctx)).rejects.toThrow(UnopenedError);
            // Nor there: the secret names the link and the space it was made for.
            await expect(openAddFilesBox(box, secret, linkKey, elsewhere)).rejects.toThrow(
                UnopenedError,
            );
        }
    });

    it('is refused with a family’s pin where the address names none, in My files', async () => {
        const { parts, keys, secret } = await link(null);
        const right = await sealAddFilesBox(parts, keys.publicKeys, linkKey, ctx);
        expect(await openAddFilesBox(right, secret, linkKey, ctx)).toEqual(keys.publicKeys);
        const pinned = { ...parts, pin: await addFilesPin(ctx.linkId, family) };
        const box = await sealAddFilesBox(pinned, keys.publicKeys, linkKey, ctx);
        await expect(openAddFilesBox(box, secret, linkKey, ctx)).rejects.toThrow(UnopenedError);
    });

    it('is refused changed, cut, or under another password', async () => {
        const { parts, keys, secret } = await link();
        const box = await sealAddFilesBox(parts, keys.publicKeys, linkKey, ctx);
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
        pin: random(32),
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
        for (const field of ['seed', 'blind', 'token', 'fromPassword', 'pin'])
            await expect(
                sealMakerRecord({ ...record, [field]: random(31) }, settingsKey, maker),
                field,
            ).rejects.toThrow('Invalid link record.');
    });

    it('of an ended link from before there were pins opens what was sent, and is no record of now', async () => {
        const old = await sealRecordBefore(record, settingsKey, maker);
        expect(old.length).toBe(168);
        const { fromPassword: _, ...seed } = record;
        expect(await openRecordsSeed(old, settingsKey, maker)).toEqual({
            ...seed,
            pin: new Uint8Array(32),
        });
        // Of today's length it says its pin too.
        const now = await sealMakerRecord(record, settingsKey, maker);
        expect(await openRecordsSeed(now, settingsKey, maker)).toEqual(seed);
        await expect(openMakerRecord(old, settingsKey, maker)).rejects.toThrow(UnopenedError);
        // Not as another link's, nor padded to today's length or cut to the old one.
        const elsewhere = { ...maker, linkId: other };
        await expect(openRecordsSeed(old, settingsKey, elsewhere)).rejects.toThrow(UnopenedError);
        const padded = new Uint8Array(200);
        padded.set(old);
        for (const bad of [padded, now.slice(0, 168), old.slice(1)])
            await expect(openRecordsSeed(bad, settingsKey, maker)).rejects.toThrow(UnopenedError);
    });
});

describe('the ids of a sent file', () => {
    const objectId = '0190a8c0-6666-4666-8666-666666666666';

    it('are the same on every device, and others for another link, object or seed', async () => {
        const seed = random(32);
        const ids = await sentFileIds(seed, { ...ctx, objectId });
        // As two devices are told of them: one of them in capitals.
        expect(
            await sentFileIds(seed.slice(), {
                workspaceId: ctx.workspaceId.toUpperCase(),
                linkId: ctx.linkId.toUpperCase(),
                objectId: objectId.toUpperCase(),
            }),
        ).toEqual(ids);
        // What the server asks of an id: that its seed makes it, for its kind and its drive.
        for (const kind of ['node', 'version'] as const) {
            const { id, seed } = ids[kind];
            expect(await deriveId(kind, ctx.workspaceId, seed)).toBe(id);
        }
        for (const [from, change] of [
            [random(32), {}],
            [seed, { linkId: other }],
            [seed, { objectId: other }],
        ] as const) {
            const others = await sentFileIds(from, { ...ctx, objectId, ...change });
            expect(others.node.id).not.toBe(ids.node.id);
            expect(others.version.id).not.toBe(ids.version.id);
        }
    });

    it('follow from the seed as the design writes it', async () => {
        const seed = random(32);
        const material = await crypto.subtle.importKey('raw', seed, 'HKDF', false, ['deriveBits']);
        const { node, version } = await sentFileIds(seed, { ...ctx, objectId });
        for (const [name, said] of [
            ['node', node],
            ['version', version],
        ] as const) {
            const info = statement('hushos/drive/request', 1, name, ctx.linkId, objectId);
            const salt = utf8('hushos/drive/request/v1');
            const bits = await crypto.subtle.deriveBits(
                { name: 'HKDF', hash: 'SHA-256', salt, info },
                material,
                128,
            );
            expect(said.seed).toBe(encode(new Uint8Array(bits)));
        }
    });
});

describe('a sent file', () => {
    const at = {
        ...ctx,
        dropId: '0190a8c0-5555-4555-8555-555555555555',
        objectId: '0190a8c0-6666-4666-8666-666666666666',
    };
    const record = { contentKey: random(32), plaintextSize: 5_000_000_000, thumbnailBytes: 1234 };
    const file = { suite: 3, record } as const;
    const details = {
        name: 'Steuer 2026 (final).pdf',
        mime: 'application/pdf',
        modified: '2026-12-01T09:00:00.000Z',
        from: 'Erik',
    };

    it('opens for the link’s maker', async () => {
        const { keys } = await link();
        const drop = await sealDrop(file, details, keys.publicKeys, at);
        expect(await openDrop(drop, keys, at, 3)).toEqual({ file, details });
        const bare = { name: 'a', mime: null, modified: null, from: null };
        const plain = await sealDrop(file, bare, keys.publicKeys, at);
        expect(await openDrop(plain, keys, at, 3)).toEqual({ file, details: bare });
    });

    it('doesn’t open moved to another link, space, object or drop, or with another link’s keys', async () => {
        const { keys } = await link();
        const drop = await sealDrop(file, details, keys.publicKeys, at);
        for (const field of ['linkId', 'workspaceId', 'objectId', 'dropId'])
            await expect(openDrop(drop, keys, { ...at, [field]: other }, 3), field).rejects.toThrow(
                UnopenedError,
            );
        await expect(openDrop(drop, (await link()).keys, at, 3)).rejects.toThrow(UnopenedError);
    });

    it('doesn’t open changed, cut, or with another file’s other half', async () => {
        const { keys } = await link();
        const drop = await sealDrop(file, details, keys.publicKeys, at);
        const second = await sealDrop(file, details, keys.publicKeys, at);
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
            await expect(openDrop(bad, keys, at, 3)).rejects.toThrow(UnopenedError);
    });

    it('says the length of its details in steps only', async () => {
        const { keys } = await link();
        const lengthOf = async (name: string, from: string | null = null, rest = {}) =>
            (await sealDrop(file, { ...details, name, from, ...rest }, keys.publicKeys, at))
                .bodyEnvelope.length;
        expect(await lengthOf('a')).toBe(DROP_BODY_MIN_BYTES);
        expect(await lengthOf('a'.repeat(60), 'Erik')).toBe(DROP_BODY_MIN_BYTES);
        expect(await lengthOf('a'.repeat(255))).toBe(DROP_BODY_MIN_BYTES + 256);
        // The longest there is: four bytes a character in the names, and the longest type and time.
        const longest = await lengthOf('📁'.repeat(255), '📁'.repeat(60), {
            mime: `${'a'.repeat(127)}/${'b'.repeat(127)}`,
            modified: '2026-12-01T09:00:00.123456789Z',
        });
        // Suite 4's part is 68 bytes longer.
        expect(longest).toBeLessThanOrEqual(DROP_BODY_MAX_BYTES - 68);
        expect([DROP_BODY_MIN_BYTES, DROP_BODY_MAX_BYTES]).toEqual([296, 4392]);
    });

    /* A drop as a changed page seals it, past every check of ours: `body` is what stands under its key. */
    async function forged(body: Uint8Array, publicKeys: Uint8Array) {
        const ids = [at.workspaceId, at.linkId, at.dropId, at.objectId];
        const [key, nonce] = [random(32), random(24)];
        const bound = statement('hushos/drive/request-drop/body', 2, ...ids);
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
    function bodyOf(json: string) {
        const said = utf8(json);
        const body = new Uint8Array(Math.ceil((46 + said.length) / 256) * 256).fill(0x20);
        body.set([2, 3]);
        body.set(record.contentKey, 2);
        new DataView(body.buffer).setBigUint64(34, 5n);
        body.fill(0, 42, 46);
        body.set(said, 46);
        return body;
    }

    it('leaves out what a changed page wrote against the rules, as the core does', async () => {
        const { keys } = await link();
        for (const { json, opened } of cases.details) {
            const opening = openDrop(await forged(bodyOf(json), keys.publicKeys), keys, at, 3);
            if (opened) expect((await opening).details, json).toEqual(opened);
            else await expect(opening, json).rejects.toThrow(UnopenedError);
        }
    });

    /* What a box holds, byte by byte, and what each reader makes of one it can't use: told by neither language alone. */
    it.each(boxes.boxes)('is written and read as stated: $name', (row) => {
        const { suite, plaintextSize, thumbnailBytes, thumbnailHash } = row;
        const sizes = { contentKey: decode(row.contentKey), plaintextSize, thumbnailBytes };
        const hash = thumbnailHash === null ? null : decode(thumbnailHash);
        const said: DropFile =
            suite === 4
                ? { suite, record: { ...sizes, thumbnailHash: hash }, root: decode(row.root!) }
                : { suite: 3, record: sizes };
        const plain = boxBytes(said, row.details);
        expect(encode(plain)).toBe(row.plain);
        expect(readBox(plain, suite)).toEqual({ file: said, details: row.details });
    });

    it('isn’t called damaged where a later version of HushOS sent it', async () => {
        const { keys } = await link();
        const { workspaceId, linkId, dropId, objectId } = boxes.place;
        const ids = [workspaceId, linkId, dropId, objectId].map((id) => id.toLowerCase());
        expect(ids).toEqual([at.workspaceId, at.linkId, at.dropId, at.objectId]);
        // What `forged` binds a box to, and with it what openDrop asks for.
        expect(JSON.stringify(['hushos/drive/request-drop/body', 2, ...ids])).toBe(boxes.bound);
        for (const { name, served, plain, outcome } of boxes.read) {
            const box = plain ? decode(plain) : new Uint8Array();
            const drop = await forged(box, keys.publicKeys);
            await expect(openDrop(drop, keys, at, served), name).rejects.toThrow(
                outcome === 'later' ? UnknownSuiteError : UnopenedError,
            );
        }
        // Named by the server alone, a later suite needs nothing here to be of any form we know.
        const strange = { keyEnvelope: random(9), bodyEnvelope: random(9) };
        await expect(openDrop(strange, keys, at, 5)).rejects.toThrow(UnknownSuiteError);
    });

    it('is sealed without a type or a time that isn’t one', async () => {
        const { keys } = await link();
        const said = { ...details, mime: 'checked by HushOS', modified: 'yesterday' };
        const drop = await sealDrop(file, said, keys.publicKeys, at);
        expect((await openDrop(drop, keys, at, 3)).details).toEqual({
            ...details,
            mime: null,
            modified: null,
        });
        // Sealed as null, and not only read so: the longest type there is would take another step.
        const long = { ...details, name: 'a'.repeat(100), mime: 'x'.repeat(200) };
        const { bodyEnvelope } = await sealDrop(file, long, keys.publicKeys, at);
        expect(bodyEnvelope.length).toBe(DROP_BODY_MIN_BYTES);
    });

    it('isn’t sealed with a name, a sender or keys nobody could open', async () => {
        const { keys } = await link();
        const seal = (change: object, to = keys.publicKeys) =>
            sealDrop(file, { ...details, ...change }, to, at);
        await expect(seal({ name: '../tax.pdf' })).rejects.toThrow('cannot contain');
        await expect(seal({ from: 'Erik\nJamie' })).rejects.toThrow('can’t be sent');
        await expect(seal({ from: '\u200b' })).rejects.toThrow('can’t be sent');
        await expect(seal({}, keys.publicKeys.slice(1))).rejects.toThrow('Invalid link keys.');
        // Nor in suite 4 a thumbnail nobody could check, or a file without its root.
        for (const [thumbnailHash, rootBytes, sealed] of [
            [new Uint8Array(32).fill(5), 32, true],
            [new Uint8Array(32).fill(5), 31, false],
            [new Uint8Array(32), 32, false],
            [null, 32, false],
        ] as const) {
            const signed = { ...record, thumbnailHash };
            const sealing = sealDrop(
                { suite: 4, record: signed, root: random(rootBytes) },
                details,
                keys.publicKeys,
                at,
            );
            if (sealed) await sealing;
            else await expect(sealing).rejects.toThrow('Invalid');
        }
    });
});
