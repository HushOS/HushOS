import { CryptoError } from '../primitives/errors';
import { decode, encode } from '../primitives/keys';
import { COMPARE_AGAIN, KEYS_MOVED } from '../protocol';
import type { DriveVersionEnvelope } from '../session';
import {
    contentKeyContext,
    openEnvelopeBytes,
    SIGNED_CONTENT_SUITE,
    versionEnvelopeBytes,
} from './drive';
import {
    historyKeyId,
    historyListBy,
    KEY_ID_BYTES,
    LISTED_BYTES,
    listedVersion,
    openHistoryEntry,
    sealHistoryEntry,
    signHistoryList,
    type HistoryEntry,
    type HistoryList,
    type ListSigner,
} from './history';
import type { InVersion2 } from './own-signatures';
import type { PastRepair } from './replaced-history';

/*
 * A file's past keys in the key change that gives it a new one (docs/version-history-design.md 4): the entries
 * sealed again, one made for each key that ends with a version under it, that key's list signed once, and the
 * versions nobody named the key of given the name of the one that opens them. Nothing of an earlier version is
 * sealed again. The twin is crates/hushos-core/src/drive/ring.rs; past-cases.json holds
 * both to one answer.
 *
 * A key this device can't open the entry of goes along as it is: said to be missing, never left out.
 */

/* As many past keys, and versions named at once, as the server takes with a file. */
export const MOST_WITH_A_FILE = 1000;

/* An earlier version whose key the server has no name of, as the work serves it. */
export type UnnamedVersion = DriveVersionEnvelope & {
    signer: string | null;
    signature: string | null;
    rekey?: { signature: string } | null;
};
/* What the work says of the file's past (RotationWorkNode's `history` in @hushos/drive/api). */
export type ServedHistory = {
    /* The version of the lists `open` has lines and digests of, which is the one the asker signs. Absent: 1. */
    list?: 2;
    entries: {
        keyId: string;
        keyEnvelope: string | null;
        keyEpoch: number;
        ofEpoch: number | null;
        /* Where it was closed without the key: that list. */
        closed: {
            listed: string;
            signerId: string;
            signerKeyVersion: number;
            signature: string;
        } | null;
    }[];
    open: { keyId: string; count: number; digest: string; listed: string | null }[];
    unnamed: UnnamedVersion[];
    /*
     * Of a file the running change gave a key already: what it had before that, at the epoch its key had. For
     * one whose key from before goes back, since a batch that sealed the entries for nobody is undone with it.
     */
    before?: Pick<ServedHistory, 'entries' | 'open'> & { keyEpoch: number };
};
export type Ring = {
    keyId: string;
    entries: { keyId: string; keyEnvelope: string | null }[];
    closes: { keyId: string; signature: string }[];
    named: { versionId: string; key: { id: string; epoch: number } | null }[];
    /* Made from the entries of before the running change, which name the lists of then. */
    fromBefore?: true;
};

export const digestOf = async (bytes: Uint8Array) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice()));
const inOrder = (a: Uint8Array, b: Uint8Array) => {
    for (let at = 0; at < LISTED_BYTES; at++) if (a[at] !== b[at]) return a[at]! - b[at]!;
    return 0;
};
/* A list without the lines of versions that turned out to be under another key than the one they were named with. */
function without(listed: Uint8Array, moved: readonly Uint8Array[]) {
    let left = listed;
    for (const line of moved)
        for (let at = 0; at < left.length; at += LISTED_BYTES)
            if (inOrder(left.subarray(at, at + LISTED_BYTES), line) === 0) {
                left = Uint8Array.of(...left.subarray(0, at), ...left.subarray(at + LISTED_BYTES));
                break;
            }
    return left;
}
/* The digests of a list, those it had and the ones found since: each once, in the order everybody makes it in. */
export function listOf(had: Uint8Array, found: readonly Uint8Array[]) {
    if (had.length % LISTED_BYTES !== 0) throw new CryptoError('Invalid list.');
    const all = [...found];
    for (let at = 0; at < had.length; at += LISTED_BYTES)
        all.push(had.subarray(at, at + LISTED_BYTES));
    all.sort(inOrder);
    const listed = new Uint8Array(all.length * LISTED_BYTES);
    for (const [index, line] of all.entries()) listed.set(line, index * LISTED_BYTES);
    return listed;
}

export async function rekeyRing(input: {
    workspaceId: string;
    nodeId: string;
    /* Only a file has past keys: a folder said to have some is refused. */
    kind: 'folder' | 'file';
    history: ServedHistory | null;
    /*
     * The keys the file has had that this device has, its own first: at its epoch (rotation-records.ts, `old` and
     * `others`), and before (`earlier`), which an entry may still be sealed under that went along as it was.
     */
    keys: readonly { key: Uint8Array; epoch: number }[];
    keyEpoch: number;
    fresh: Uint8Array;
    targetEpoch: number;
    /* What a manager's device puts right of the file's past in this change (replaced-history.ts). */
    back?: PastRepair | null;
    /* Earlier versions this change seals under the new key, as they are now: no key that ends has them under it. */
    leave?: readonly UnnamedVersion[];
    signer: {
        userId: string;
        keyVersion: number;
        signingKey: Uint8Array;
        /* On version 3 keys, which sign lists of version 2. */
        inVersion2?: InVersion2 | null;
    };
    /* Whose signature is taken for a past key that comes without its entry: of those who are here now (session.ts). */
    closer: (userId: string) => ListSigner | Promise<ListSigner>;
    /* The key that ends here was put in the place of a later one: a change before this may have ended it too. */
    goesBack?: boolean;
}): Promise<Ring> {
    const { workspaceId, nodeId, keys, keyEpoch, fresh, targetEpoch, signer } = input;
    const back = input.back ?? null;
    const at = { workspaceId, nodeId };
    const history = input.history ?? { entries: [], open: [], unnamed: [] };
    if (input.kind !== 'file') throw new CryptoError('Invalid list.');
    const listVersion = signer.inVersion2 ? 2 : 1;
    // Asked for with other keys than it is signed by: every line and digest here is of the other version.
    if (input.history && (history.list ?? 1) !== listVersion) throw new CryptoError(KEYS_MOVED);
    if (back?.sign.size && (back.list ?? 1) !== listVersion) throw new CryptoError(COMPARE_AGAIN);
    const lineOf = (version: UnnamedVersion) => lineOn(version, listVersion);
    // More than the server takes with one file, before any work on them: what is here goes into the ring whole, but
    // for the versions somebody else settles, and that adds to it (counted again below).
    const settled = new Set([
        ...(back?.names.keys() ?? []),
        ...(input.leave ?? []).map(({ id }) => id),
    ]);
    const toName = history.unnamed.filter(({ id }) => !settled.has(id));
    if (
        history.entries.length + history.open.length > MOST_WITH_A_FILE ||
        toName.length + (back?.names.size ?? 0) > MOST_WITH_A_FILE
    )
        throw new CryptoError('Invalid list.');
    // A key is ended once. Said twice, the second word would stand in for what its entry holds.
    const said = [...history.entries, ...history.open].map(({ keyId }) => keyId);
    const ends = encode(await historyKeyId(keys[0]!.key));
    if (
        new Set(said).size !== said.length ||
        (!input.goesBack && history.entries.some(({ keyId }) => keyId === ends))
    )
        throw new CryptoError('Invalid list.');
    const past = new Map<string, HistoryEntry>();
    /* Every key the file has or had, by its name, at the epoch it had it. */
    const held = new Map<string, { key: Uint8Array; epoch: number }>();
    try {
        for (const each of keys) {
            const id = encode(await historyKeyId(each.key));
            // Its own comes first, and the epoch that one has.
            if (!held.has(id)) held.set(id, each);
        }
        for (const { keyId, keyEnvelope, keyEpoch: sealedAt, ofEpoch } of history.entries) {
            const context = { ...at, keyId: decode(keyId, KEY_ID_BYTES), keyEpoch: sealedAt };
            for (const { key, epoch } of keyEnvelope ? keys : []) {
                if (epoch !== sealedAt) continue;
                const entry = await openHistoryEntry(context, key, decode(keyEnvelope!)).catch(
                    ignoreCryptoError,
                );
                if (!entry) continue;
                past.set(keyId, entry);
                // No version left says its epoch: the file's present one stands in, and a record re-keyed since reads
                // as not checked. A version that nobody has named may be under it, and opens with nothing else.
                held.set(keyId, { key: entry.key, epoch: ofEpoch ?? keyEpoch });
                break;
            }
        }
        for (const [keyId, own] of back?.keys ?? []) if (!held.has(keyId)) held.set(keyId, own);
        for (const [keyId, entry] of back?.entries ?? []) {
            past.get(keyId)?.key.fill(0);
            past.set(keyId, { ...entry, key: entry.key.slice() });
        }

        // Closed by a device that didn't have the key: with it here, from a look, sealed with the list there is, if
        // somebody made it who is here now. Who has left knew the key too, and the entry may have named another list.
        for (const { keyId, keyEnvelope, closed } of history.entries) {
            const own = held.get(keyId);
            if (keyEnvelope || past.has(keyId) || !closed || !own) continue;
            const list = await historyListBy(
                {
                    version: 1,
                    ...at,
                    closes: { key: decode(keyId, KEY_ID_BYTES) },
                    signer: { userId: closed.signerId, keyVersion: closed.signerKeyVersion },
                },
                listedBytes(closed.listed),
                decode(closed.signature),
                await input.closer(closed.signerId),
            );
            // Who signed it can't be told now: it stays as it is, for a device that can.
            if (list === 'unchecked') continue;
            // With a list that doesn't hold, the versions under it open and none is confirmed.
            past.set(keyId, { key: own.key.slice(), list, upgrade: null, reserved: null });
        }

        const named: Ring['named'] = [];
        const found = new Map<string, Uint8Array[]>();
        const name = async (version: UnnamedVersion, key: { id: string; epoch: number } | null) => {
            named.push({ versionId: version.id, key });
            if (!key) return;
            const line = await lineOf(version);
            found.set(key.id, [...(found.get(key.id) ?? []), ...(line ? [line] : [])]);
        };
        for (const version of toName) await name(version, await nameOf(version));
        // The comparison goes by what was kept there; a key this device has of before may still open it.
        const moved: Uint8Array[] = [];
        for (const version of input.leave ?? []) {
            const line = await lineOf(version);
            if (line) moved.push(line);
        }
        for (const { version, key } of back?.names.values() ?? []) {
            await name(version, key ?? (await nameOf(version)));
            const line = await lineOf(version);
            if (line) moved.push(line);
        }

        // Each key that ends here and has no list: the server's digest of what is under it, or the list itself
        // with the versions just found.
        const ending = new Set([...history.open.map(({ keyId }) => keyId), ...found.keys()]);
        const closes: Ring['closes'] = [];
        for (const { keyId } of history.entries) ending.delete(keyId);
        for (const keyId of [...ending, ...(back?.sign.keys() ?? [])]) {
            const again = back?.sign.get(keyId);
            const open = history.open.find((each) => each.keyId === keyId);
            const extra = found.get(keyId) ?? [];
            let count: number;
            let digest: Uint8Array;
            if (again) ({ count, digest } = again);
            else if (open && !extra.length && !moved.length)
                [count, digest] = [open.count, decode(open.digest, LISTED_BYTES)];
            else {
                if (open && open.listed === null) throw new CryptoError('Invalid list.');
                const had = open ? listedBytes(open.listed!) : new Uint8Array(0);
                const listed = listOf(without(had, moved), extra);
                [count, digest] = [listed.length / LISTED_BYTES, await digestOf(listed)];
            }
            const list: HistoryList = {
                version: listVersion,
                ...at,
                closes: { key: decode(keyId, KEY_ID_BYTES) },
                signer: { userId: signer.userId, keyVersion: signer.keyVersion },
            };
            const { signature, statement, statementDigest } = await signHistoryList(
                list,
                count,
                digest,
                signer.signingKey,
            );
            closes.push({
                keyId,
                signature:
                    signer.inVersion2?.kept(signature, statement, { form: 'written' }) ??
                    encode(signature),
            });
            const own = again ? past.get(keyId) : held.get(keyId);
            if (own)
                past.set(keyId, {
                    key: own.key.slice(),
                    list: statementDigest,
                    upgrade: null,
                    reserved: null,
                });
        }

        const entries: Ring['entries'] = [];
        for (const keyId of [...history.entries.map((entry) => entry.keyId), ...ending]) {
            const entry = past.get(keyId);
            const context = {
                ...at,
                keyId: decode(keyId, KEY_ID_BYTES),
                keyEpoch: targetEpoch,
            };
            entries.push({
                keyId,
                keyEnvelope: entry ? encode(await sealHistoryEntry(context, fresh, entry)) : null,
            });
        }
        if (Math.max(entries.length, closes.length, named.length) > MOST_WITH_A_FILE)
            throw new CryptoError('Invalid list.');
        return { keyId: encode(await historyKeyId(fresh)), entries, closes, named };
    } finally {
        for (const { key } of past.values()) key.fill(0);
    }

    /* The name of the key that opens a version's record, of those the file has had. */
    async function nameOf(version: UnnamedVersion) {
        for (const [id, { key, epoch }] of held)
            if (await opensUnder(at, version, key)) return { id, epoch };
        return null;
    }
}

/*
 * Whether a version's record opens under this key of its file. One of a suite this app doesn't know is refused, and so
 * is one said to be in suite 4 with another suite's record: it would be put down as under no key the file has had.
 */
export async function opensUnder(
    at: { workspaceId: string; nodeId: string },
    version: DriveVersionEnvelope,
    key: Uint8Array,
) {
    const suite = version.contentSuite;
    const envelope = decode(version.contentKeyEnvelope);
    if (envelope.length !== versionEnvelopeBytes(suite)) {
        if (suite === SIGNED_CONTENT_SUITE) throw new CryptoError('Invalid file record.');
        return false;
    }
    const aad = contentKeyContext({
        ...at,
        versionId: version.id,
        objectId: version.objectId,
        suite,
    });
    const opened = await openEnvelopeBytes(envelope, key, aad).catch(ignoreCryptoError);
    opened?.fill(0);
    return opened !== null;
}
/*
 * Whether a version's line can't be made here: on a list of version 2 it says what the stored bytes of one in suite 4
 * are, and this row doesn't bring that. Nothing may be said of that list, or of the version, for it.
 */
export const lineUntold = (version: DriveVersionEnvelope, listVersion: 1 | 2) =>
    listVersion === 2 &&
    version.contentSuite === SIGNED_CONTENT_SUITE &&
    version.contentRoot == null;
/* A version's line on a list, as the server has the version. Null: signed by nobody who can be named, and on no list. */
export async function lineOn(version: UnnamedVersion, listVersion: 1 | 2) {
    return listedVersion(listVersion, {
        versionId: version.id,
        objectId: version.objectId,
        contentSuite: version.contentSuite,
        contentKeyEnvelope: decode(version.contentKeyEnvelope),
        // A line of version 1 has no word for them. The root is the row's, as the version itself is judged with.
        bytes:
            version.contentSuite === SIGNED_CONTENT_SUITE && version.contentRoot != null
                ? { root: version.contentRoot }
                : 'unread',
        signerId: version.signer || null,
        signature: version.signature ? decode(version.signature) : null,
        rekeySignature: version.rekey ? decode(version.rekey.signature) : null,
    });
}

const ignoreCryptoError = (error: unknown) => {
    if (error instanceof CryptoError) return null;
    throw error;
};
/* A list as served: `decode` refuses no bytes at all, which a list may be. */
export const listedBytes = (listed: string) => (listed ? decode(listed) : new Uint8Array(0));
/* The same on a list of version 1. */
export const lineOf = (version: UnnamedVersion) => lineOn(version, 1);
