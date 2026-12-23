import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { decode, encode } from '../primitives/keys';
import type { Writer } from '../primitives/signature-batch';
import {
    checkedHistoryList,
    historyKeyId,
    isListed,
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
type WireWriter = ['account' | 'link', string, number];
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
            writer: WireWriter;
            signature: string | null;
            rekeySignature: string | null;
        };
    }[];
    lists: (Served & { signingSeed: string; statement: string; digest: string })[];
    refusedLists: Served[];
    entries: {
        name: string;
        context: { workspaceId: string; nodeId: string; keyId: string; keyEpoch: number };
        presentKey: string;
        envelope: string;
        opens: Record<'key' | 'list' | 'upgrade' | 'reserved', string | null> | null;
    }[];
};

const writerOf = ([kind, id, number]: WireWriter): Writer =>
    kind === 'account'
        ? { kind, userId: id, keyVersion: number }
        : { kind, linkId: id, generation: number };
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
        const place = listedVersion(listVersion, {
            ...version,
            contentKeyEnvelope: decode(version.contentKeyEnvelope),
            writer: writerOf(version.writer),
            signature: version.signature && decode(version.signature),
            rekeySignature: version.rekeySignature && decode(version.rekeySignature),
        } as Parameters<typeof listedVersion>[1]);
        if (said.refused) await expect(place).rejects.toThrow();
        else expect(await place.then((bytes) => bytes && encode(bytes))).toBe(said.listed);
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
