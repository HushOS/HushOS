import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { decode, encode } from '../primitives/keys';
import { changedWhileAsked } from '../primitives/reused-buffer-testkit';
import {
    checkedHistoryList,
    checkedHistoryListV2,
    historyKeyId,
    historyListBy,
    listSignerOf,
    isListed,
    listSignature,
    listedVersion,
    openHistoryEntry,
    sealHistoryEntry,
    signHistoryList,
    type HistoryList,
} from './history';

/*
 * A past key's name, its entry, and the list of what it sealed, on the cases the core's twin is held to as well.
 * scripts/history-cases.ts puts every expected byte together from the agreed form, not from this code. A form that
 * differs by one byte on one client has another's lists fail there, and its files' earlier versions stop opening.
 */
type WireList = {
    version: number;
    workspaceId: string;
    nodeId: string;
    closes: ['key', string] | ['upgrade'];
    signer: { userId: string; keyVersion: number };
};
type Served = {
    name: string;
    list: WireList;
    listed: string;
    signature: string;
    signingPublicKey: string;
};
const cases = JSON.parse(
    readFileSync(
        new URL('../../../../crates/hushos-core/fixtures/history-cases.json', import.meta.url),
        'utf8',
    ),
) as {
    keyIds: { key: string; keyId: string }[];
    versions: {
        name: string;
        listVersion: number;
        refused: boolean;
        listed?: string | null;
        version: {
            versionId: string;
            objectId: string;
            contentSuite: number;
            contentKeyEnvelope: string;
            bytes: 'unread' | { root: string };
            signer: string | null;
            signature: string | null;
            rekeySignature: string | null;
        };
    }[];
    lists: (Served & { signingSeed: string; statement: string; digest: string })[];
    refusedLists: Served[];
    listsV2: (Omit<Served, 'signingPublicKey'> & {
        signingSeed?: string;
        statement?: string;
        proof:
            | { signature: string; count: number; index: number; path: string }
            | null
            | 'not asked';
        keys: { userId: string; keyVersion: number } & Record<
            'signingPublicKey' | 'mlDsaPublicKey',
            string
        >;
        expected: string | null;
    })[];
    listSignatures: { name: string; stored: string; is: 1 | 2 | null; signature: string }[];
    entries: {
        name: string;
        context: { workspaceId: string; nodeId: string; keyId: string; keyEpoch: number };
        presentKey: string;
        envelope: string;
        opens: Record<'key' | 'list' | 'upgrade' | 'reserved', string | null> | null;
    }[];
};

const listOf = ({ closes, ...list }: WireList): HistoryList => ({
    ...list,
    closes: closes[0] === 'key' ? { key: decode(closes[1]) } : 'upgrade',
});
/* `decode` refuses an empty string, and a list may be empty. */
const listedOf = (listed: string) => (listed ? decode(listed) : new Uint8Array(0));
const sha256 = async (bytes: Uint8Array) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice()));

test('a key has the name every client gives it', async () => {
    for (const { key, keyId } of cases.keyIds)
        expect(encode(await historyKeyId(decode(key)))).toBe(keyId);
    await expect(historyKeyId(new Uint8Array(31))).rejects.toThrow();
});

test.each(cases.versions)(
    'a version on a list: $name',
    async ({ listVersion, version, ...said }) => {
        const row = () => ({
            ...version,
            contentKeyEnvelope: decode(version.contentKeyEnvelope),
            signerId: version.signer,
            signature: version.signature ? decode(version.signature) : null,
            rekeySignature: version.rekeySignature ? decode(version.rekeySignature) : null,
        });
        const place = listedVersion(listVersion, row());
        if (said.refused) {
            await expect(place).rejects.toThrow();
            return;
        }
        expect(await place.then((bytes) => bytes && encode(bytes))).toBe(said.listed);
        const reused = await changedWhileAsked([listVersion, row()], listedVersion);
        expect(reused && encode(reused)).toBe(said.listed);
    },
);

test.each(cases.lists)('a list that holds: $name', async (each) => {
    const [list, listed] = [listOf(each.list), listedOf(each.listed)];
    const by = decode(each.signingPublicKey);
    const digest = await checkedHistoryList(list, listed, decode(each.signature), by);
    expect(digest && encode(digest)).toBe(each.digest);
    // Signed here it is the same, bit for bit: Ed25519 has one signature for a statement.
    const secret = new Uint8Array([...decode(each.signingSeed), ...by]);
    const signed = await signHistoryList(list, listed.length / 32, await sha256(listed), secret);
    expect([encode(signed.signature), encode(signed.statementDigest)]).toEqual([
        each.signature,
        each.digest,
    ]);
});

test.each(cases.refusedLists)('a list that doesn’t: $name', async (each) => {
    const by = decode(each.signingPublicKey);
    const signature = decode(each.signature);
    expect(
        await checkedHistoryList(listOf(each.list), listedOf(each.listed), signature, by),
    ).toBeNull();
});

test.each(cases.listsV2)('a list of version 2: $name', async (each) => {
    const { userId, keyVersion, signingPublicKey, mlDsaPublicKey } = each.keys;
    const asked = () => {
        const { proof } = each;
        return [
            listOf(each.list),
            listedOf(each.listed),
            decode(each.signature),
            proof === null || proof === 'not asked'
                ? proof
                : {
                      ...proof,
                      signature: decode(proof.signature),
                      path: listedOf(proof.path),
                  },
            {
                writer: { kind: 'account' as const, userId, keyVersion },
                signingPublicKey: decode(signingPublicKey),
                mlDsaPublicKey: decode(mlDsaPublicKey),
            },
        ] as const;
    };
    const text = (held: Uint8Array | string | null) =>
        held instanceof Uint8Array ? encode(held) : held;
    expect(text(await checkedHistoryListV2(...asked()))).toBe(each.expected);
    expect(text(await changedWhileAsked([...asked()], checkedHistoryListV2))).toBe(each.expected);
    // By its Ed25519 half alone it is no list of version 1 either.
    const [list, listed, signature] = asked();
    if (list.version === 2)
        expect(
            await checkedHistoryList(list, listed, signature, decode(signingPublicKey)),
        ).toBeNull();
    if (!each.signingSeed) return;
    const secret = new Uint8Array([...decode(each.signingSeed), ...decode(signingPublicKey)]);
    const signed = await signHistoryList(list, listed.length / 32, await sha256(listed), secret);
    expect(new TextDecoder().decode(signed.statement)).toBe(each.statement);
    expect([encode(signed.signature), encode(signed.statementDigest)]).toEqual([
        each.signature,
        each.expected,
    ]);
});

test.each(cases.listSignatures)('the signature of a list: $name', ({ stored, is, signature }) => {
    const read = listSignature(decode(stored), 4);
    expect(read && { ...read, signature: encode(read.signature) }).toEqual(
        is && { version: is, signature },
    );
    expect(() => listSignature(decode(stored).subarray(1), 4)).toThrow();
});

test('nothing is said against a list of version 2 where only Ed25519 keys are at hand', async () => {
    const { list, listed, signingPublicKey } = cases.lists[0]!;
    const signer = { keys: [decode(signingPublicKey)], linksLoaded: true };
    const by = (stored: Uint8Array) =>
        historyListBy(listOf(list), listedOf(listed), stored, signer);
    const { stored } = cases.listSignatures.find(({ is }) => is === 2)!;
    expect(await by(decode(stored))).toBe('unchecked');
    expect(await by(new Uint8Array(64))).toBeNull();
});

test('a list of version 1 holds under no key of its signer’s that never signed one', async () => {
    const { list, listed, signature, signingPublicKey, digest } = cases.lists[0]!;
    const [key, other] = [decode(signingPublicKey), new Uint8Array(32).fill(9)];
    const by = async (known: Parameters<typeof listSignerOf>[0], linksLoaded = true) => {
        const signer = listSignerOf(known, linksLoaded);
        const held = await historyListBy(listOf(list), listedOf(listed), decode(signature), signer);
        return held instanceof Uint8Array ? encode(held) : held;
    };
    for (const [current, retired] of [
        [key, []],
        [other, [key]],
    ] as [Uint8Array, Uint8Array[]][]) {
        expect(await by({ current, retired })).toBe(digest);
        expect(await by({ current, retired, onlyVersion2: [other] })).toBe(digest);
        expect(await by({ current, retired, onlyVersion2: [key] })).toBeNull();
        // An earlier key of theirs may be missing: nothing is said against it.
        expect(await by({ current, retired, onlyVersion2: [key] }, false)).toBe('unchecked');
    }
});

test('a list is checked as it was handed over, whatever its caller does with it meanwhile', async () => {
    const good = cases.lists[0]!;
    const by = decode(good.signingPublicKey);
    const asked = () => [listOf(good.list), listedOf(good.listed), decode(good.signature)] as const;
    const digest = async (held: Promise<Uint8Array | string | null>) =>
        encode((await held) as Uint8Array);
    expect(await digest(changedWhileAsked([...asked(), by], checkedHistoryList))).toBe(good.digest);
    // The key that holds is not the first, so that every one of them is waited for.
    const signer = { keys: [new Uint8Array(32).fill(9), by], linksLoaded: true };
    expect(await digest(changedWhileAsked([...asked(), signer], historyListBy))).toBe(good.digest);

    // Said to be of version 1, and of version 2 by the time its statement is made: one half is all it has.
    const later = cases.refusedLists.find(({ list }) => list.version === 2)!;
    for (const check of [
        checkedHistoryList,
        (...[list, listed, signature, key]: Parameters<typeof checkedHistoryList>) =>
            historyListBy(list, listed, signature, { keys: [key], linksLoaded: true }),
    ]) {
        const list = { ...listOf(later.list), version: 1 };
        const held = check(
            list,
            listedOf(later.listed),
            decode(later.signature),
            decode(later.signingPublicKey),
        );
        list.version = 2;
        expect(await held).toBeNull();
    }
});

test('what is on a list is found there, and nothing across two of its places', () => {
    const listed = decode(cases.lists[0]!.listed);
    for (const at of [0, 32]) expect(isListed(listed, listed.slice(at, at + 32))).toBe(true);
    expect(isListed(listed, listed.slice(16, 48))).toBe(false);
    expect(() => isListed(listed.slice(1), listed.slice(0, 32))).toThrow();
});

test.each(cases.entries)('an entry: $name', async ({ context, presentKey, envelope, opens }) => {
    const ctx = { ...context, keyId: decode(context.keyId) };
    const present = decode(presentKey);
    const opened = openHistoryEntry(ctx, present, decode(envelope));
    if (!opens) {
        await expect(opened).rejects.toThrow();
        return;
    }
    const written = ({ key, list, upgrade, reserved }: Awaited<typeof opened>) => ({
        key: encode(key),
        list: list && encode(list),
        upgrade: upgrade && encode(upgrade),
        reserved: reserved && encode(reserved),
    });
    expect(written(await opened)).toEqual(opens);
    // Sealed again for the next key change, all of it goes along as it is.
    const next = { ...ctx, keyEpoch: ctx.keyEpoch + 1 };
    const fresh = crypto.getRandomValues(new Uint8Array(32));
    const again = await sealHistoryEntry(next, fresh, await opened);
    expect(written(await openHistoryEntry(next, fresh, again))).toEqual(opens);
    await expect(openHistoryEntry(ctx, fresh, again)).rejects.toThrow();
    await expect(openHistoryEntry(next, present, again)).rejects.toThrow();
});

test('no entry is made of a key under another’s name, or of zeros for a list', async () => {
    const { context, presentKey, opens } = cases.entries[0]!;
    const ctx = { ...context, keyId: decode(context.keyId) };
    const key = decode(opens!.key!);
    const seal = (entry: Parameters<typeof sealHistoryEntry>[2]) =>
        sealHistoryEntry(ctx, decode(presentKey), entry);
    const none = { list: null, upgrade: null, reserved: null };
    await expect(seal({ key: decode(presentKey), ...none })).rejects.toThrow();
    await expect(seal({ key, ...none, list: new Uint8Array(32) })).rejects.toThrow();
    await expect(seal({ key, ...none, upgrade: new Uint8Array(32) })).rejects.toThrow();
    await expect(seal({ key, ...none, reserved: new Uint8Array(32) })).rejects.toThrow();
});
