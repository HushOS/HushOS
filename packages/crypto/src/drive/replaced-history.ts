import { sameBytes } from '../primitives/canonical';
import { CryptoError } from '../primitives/errors';
import { decode, encode } from '../primitives/keys';
import { SIGNED_CONTENT_SUITE } from './drive';
import { isByLink } from './record-signature';
import {
    historyKeyId,
    isListed,
    KEY_ID_BYTES,
    LISTED_BYTES,
    listVersionOf,
    openHistoryEntry,
    type HistoryEntry,
} from './history';
import {
    digestOf,
    lineOn,
    lineUntold,
    listOf,
    listedBytes,
    opensUnder,
    type UnnamedVersion,
} from './ring';

/*
 * What a manager's device makes of a file's past keys after a key change's batch from someone who doesn't manage
 * the family (docs/drive-design.md, "What a member's batch replaced"; replaced.ts for the file's name and its
 * versions' records). Pure: what the server has of them and the keys that opened here in, and out what the file's
 * next key change puts right (ring.ts, `back`). The twin is crates/hushos-core/src/drive/past.rs, with past-versions.ts;
 * past-cases.json holds both to one answer.
 *
 * 1. A past key confirmed before: where a batch replaced its entry, the kept one says what the entry holds. One
 *    nobody replaced is as it was. One that opens with nothing now is made again of the file's own kept key.
 *    A kept entry from before the last confirmation says that by itself, whatever is said of the key's list.
 * 2. A past key closed since then: its list has to be signed by whoever may, and have every version under the key on
 *    it. Otherwise it is signed again, unless nothing is under it any more. An older list never is: it reads
 *    "HushOS couldn't confirm this version".
 * 3. A version whose key was named since then has to open under it. If it doesn't, the key that opens it is
 *    named, or none; and with none the file waits.
 * 4. What nothing here opens, with no key on the way to it missing, stands in nobody's way. With one missing the
 *    file waits, and nothing is written from half a view.
 *    A list that no entry here names counts only if its signer is on the member list now, as in ring.ts: whoever has
 *    left knew the key, and the entry may have named another. One made since is signed again, one from before is not.
 * 5. An entry left without an envelope is of a key the device that closed it didn't have. Where the key is here, it is
 *    as one that opens with nothing: made with the list of then, and a version that isn't on that stays off it.
 */

export type ServedPast = {
    entries: {
        keyId: string;
        keyEnvelope: string | null;
        /* The epoch of the key it is sealed under. */
        keyEpoch: number;
        /* The past key's own, as a version under it names it. */
        ofEpoch: number | null;
        /* Closed since the file was last confirmed. */
        waits: boolean;
        listed: string;
        signerId: string;
        signerKeyVersion: number;
        signature: string;
        /* Of one that waits: the lines of the versions under it that aren't in `versions`. */
        rest: string | null;
    }[];
    /* Of each entry replaced since then, the first. `since`: it was itself made since then, so it may be wrong too. */
    kept: { keyId: string; keyEnvelope: string; keyEpoch: number; since?: true }[];
    /* The earlier versions whose key was named since then, or isn't known. */
    versions: (UnnamedVersion & { keyId: string | null })[];
};
export type PastInput = {
    workspaceId: string;
    nodeId: string;
    past: ServedPast;
    /* The file's present key, and any a move left waiting beside it. */
    present: readonly Uint8Array[];
    /* The keys it had at an epoch, of those kept with what was replaced, that opened here. */
    had: readonly { key: Uint8Array; epoch: number }[];
    /* A key on the way to one of those isn't here: another device, or this one later, may open more. */
    missing: boolean;
    /* The digest of an entry's list, if whoever may sign one did; null for one that doesn't hold. */
    checked: (entry: ServedPast['entries'][number]) => Promise<Uint8Array | 'unchecked' | null>;
    /* Whether that person is on the family's member list now. */
    here: (userId: string) => boolean;
    /* The version of the lists this account signs; 1 if it isn't there. */
    signs?: 1 | 2;
    /* The records of every earlier version the file has now: what the lines in an entry's `rest` are of. */
    records?: readonly UnnamedVersion[];
};
const signedByLink = ({ signature, rekey }: UnnamedVersion) => {
    const on = rekey?.signature ?? signature;
    return !!on && isByLink(decode(on));
};
/* A file's past keys as they opened here, until `close`. */
export type OpenedPast = {
    /* The kept keys of the file, by their names, and with them every past one that opened. */
    kept: Map<string, { key: Uint8Array; epoch: number }>;
    known: Map<string, { key: Uint8Array; epoch: number }>;
    /* Each entry under the present key, and the one from before; `closed`: that is from before the last confirmation. */
    read: Map<string, { own: HistoryEntry | null; first: HistoryEntry | null; closed: boolean }>;
    /* A key on the way to one isn't here. */
    missing: boolean;
    close: () => void;
};
/* What the file's next key change puts right (rekeyRing). The keys in it are its own copies: let go of them (letGo). */
export type PastRepair = {
    /* Kept keys of the file, by their names. */
    keys: Map<string, { key: Uint8Array; epoch: number }>;
    /* What an entry has to hold, in place of what the one there does. */
    entries: Map<string, HistoryEntry>;
    /* The lists to sign again, and the version their lines are of. Absent: 1. */
    list?: 2;
    sign: Map<string, { count: number; digest: Uint8Array }>;
    names: Map<string, { version: UnnamedVersion; key: { id: string; epoch: number } | null }>;
};
export type PastVerdict = {
    repair: PastRepair | null;
    /* `key`: one is missing here. `list`: who signed one can't be told now. `unnamed`: a version nothing opens. */
    wait: 'key' | 'list' | 'unnamed' | null;
};

const equal = (a: Uint8Array | null, b: Uint8Array | null) =>
    a === null || b === null ? a === b : sameBytes(a, b);
const ignoreCryptoError = (error: unknown) => {
    if (error instanceof CryptoError) return null;
    throw error;
};
export function letGo(repair: PastRepair | null) {
    for (const { key } of [...(repair?.keys.values() ?? []), ...(repair?.entries.values() ?? [])])
        key.fill(0);
}

export async function openPast(
    input: Pick<PastInput, 'workspaceId' | 'nodeId' | 'past' | 'present' | 'had' | 'missing'>,
): Promise<OpenedPast> {
    const { workspaceId, nodeId, past, present, had } = input;
    const at = { workspaceId, nodeId };
    const opened: HistoryEntry[] = [];
    const close = () => {
        for (const { key } of opened) key.fill(0);
    };
    let missing = false;
    const open = async (
        from: { keyId: string; keyEnvelope: string | null; keyEpoch: number } | undefined,
        keys: readonly Uint8Array[],
    ) => {
        if (!from?.keyEnvelope) return null;
        const keyId = decode(from.keyId, KEY_ID_BYTES);
        for (const key of keys) {
            const entry = await openHistoryEntry(
                { ...at, keyId, keyEpoch: from.keyEpoch },
                key,
                decode(from.keyEnvelope),
            ).catch(ignoreCryptoError);
            if (!entry) continue;
            opened.push(entry);
            return entry;
        }
        return null;
    };

    try {
        const kept: OpenedPast['kept'] = new Map();
        for (const each of had) kept.set(encode(await historyKeyId(each.key)), each);
        const known: OpenedPast['known'] = new Map(kept);
        const read: OpenedPast['read'] = new Map();
        for (const entry of past.entries) {
            const { keyId } = entry;
            const own = await open(entry, present);
            const before = past.kept.find((each) => each.keyId === keyId);
            const earlier = had.map(({ key }) => key);
            const replaced = await open(before, earlier);
            // One that went along as it was is still under a key the file had.
            const first = replaced ?? (own ? null : await open(entry, earlier));
            // The first may be the one that is right, or its key the only one there is.
            if (input.missing && !first && (before || (!own && !kept.has(keyId)))) missing = true;
            read.set(keyId, { own, first, closed: replaced !== null && !before!.since });
            const key = own?.key ?? first?.key;
            // Where no version left says its epoch, the entry's stands in, and a record re-keyed since reads as
            // not checked (as in ring.ts).
            if (key && !kept.has(keyId))
                known.set(keyId, { key, epoch: entry.ofEpoch ?? entry.keyEpoch });
        }
        return { kept, known, read, missing, close };
    } catch (error) {
        close();
        throw error;
    }
}

export async function judgePast(input: PastInput, from?: OpenedPast): Promise<PastVerdict> {
    const { workspaceId, nodeId, past, present, missing, signs = 1, records = [] } = input;
    const at = { workspaceId, nodeId };
    const { kept, known, read, ...opened } = from ?? (await openPast(input));
    // What nothing may be written before; and a version nothing here opens, which hinders nothing.
    let wait: 'key' | 'list' | null = opened.missing ? 'key' : null;
    let nameless = false;

    try {
        const repair: PastRepair = {
            ...(signs === 2 ? { list: signs } : {}),
            keys: new Map(),
            entries: new Map(),
            sign: new Map(),
            names: new Map(),
        };
        const own = await Promise.all(
            present.map(async (key) => ({ key, id: encode(await historyKeyId(key)) })),
        );
        const underPresent = async (version: UnnamedVersion) => {
            for (const { key, id } of own) if (await opensUnder(at, version, key)) return id;
            return null;
        };

        /* What each version is under, once all of this has gone back. */
        const under = new Map<string, UnnamedVersion[]>();
        for (const version of past.versions) {
            // Saved over since: under the file's own key, which no list closes. Without a name it gets it in the next
            // change, and one with another key's gets the right one there.
            const now = await underPresent(version);
            if (now) {
                if (version.keyId !== null && version.keyId !== now)
                    repair.names.set(version.id, { version, key: null });
                continue;
            }
            const said = version.keyId === null ? undefined : known.get(version.keyId);
            let id = said && (await opensUnder(at, version, said.key)) ? version.keyId : null;
            if (id === null)
                for (const [name, { key }] of known) {
                    if (!(await opensUnder(at, version, key))) continue;
                    id = name;
                    break;
                }
            if (id === null && missing) {
                wait ??= 'key';
                continue;
            }
            if (id === null) nameless = true;
            else under.set(id, [...(under.get(id) ?? []), version]);
            if (id !== version.keyId)
                repair.names.set(version.id, {
                    version,
                    key: id === null ? null : { id, epoch: known.get(id)!.epoch },
                });
        }

        /* Each of those records by its line on a list of version 1. */
        let byLine: Promise<Map<string, UnnamedVersion>> | undefined;
        const recordsByLine = async () => {
            // One of a link's, or that can't be read, is on no such list.
            const lineAs = (record: UnnamedVersion) =>
                lineOn(record, 1).catch((error: unknown) => {
                    if (error instanceof CryptoError) return null;
                    throw error;
                });
            const lines = await Promise.all(records.map(lineAs));
            return new Map(
                lines.flatMap((line, at) => (line ? [[encode(line), records[at]!] as const] : [])),
            );
        };
        /*
         * The lines of version 2 for what a list of version 1 has to have, or null where one can't be told. A device
         * says nothing of a version because the server has a line of it: each is made of the record whose line that is,
         * and the record is on the list somebody signed, or opens under this key as one named since has to.
         */
        const linesAgain = async (
            key: Uint8Array,
            has: Uint8Array,
            listed: Uint8Array | null,
            ofLinks: readonly Uint8Array[],
        ) => {
            const again = [...ofLinks];
            for (let from = 0; from < has.length; from += LISTED_BYTES) {
                const line = has.subarray(from, from + LISTED_BYTES);
                const record = (await (byLine ??= recordsByLine())).get(encode(line));
                // A line of version 1 has no word for the stored bytes one in suite 4 is signed for, also where the server
                // gives some.
                if (!record || record.contentSuite >= SIGNED_CONTENT_SUITE) return null;
                if (!(listed && isListed(listed, line)) && !(await opensUnder(at, record, key)))
                    return null;
                again.push((await lineOn(record, 2))!);
            }
            return listOf(new Uint8Array(0), again);
        };

        for (const entry of past.entries) {
            const { keyId } = entry;
            const { own, first, closed } = read.get(keyId)!;
            const key = known.get(keyId)?.key;
            if (!key) continue;
            // The key was closed before where the entry kept from then opens, also where its list is said to wait.
            if (!entry.waits || closed) {
                if (!first && own) continue;
                const said = first ? first.list : await input.checked(entry);
                if (said === 'unchecked') {
                    wait ??= 'list';
                    continue;
                }
                const list = first || input.here(entry.signerId) ? said : null;
                const { upgrade, reserved } = first ?? { upgrade: null, reserved: null };
                // Nobody has cause to change either in an entry that is there, so what it held is right.
                if (
                    own &&
                    equal(own.list, list) &&
                    equal(own.upgrade, upgrade) &&
                    equal(own.reserved, reserved)
                )
                    continue;
                repair.entries.set(keyId, { key: key.slice(), list, upgrade, reserved });
                continue;
            }
            const list = await input.checked(entry);
            if (list === 'unchecked') {
                wait ??= 'list';
                continue;
            }
            const listVersion = listVersionOf(decode(entry.signature));
            if (under.get(keyId)?.some((version) => lineUntold(version, listVersion))) {
                wait ??= 'list';
                continue;
            }
            const found: Uint8Array[] = [];
            // Of a link's, which a list of version 1 has no words for: it is signed again with them.
            const ofLinks: Uint8Array[] = [];
            for (const version of under.get(keyId) ?? []) {
                const byLink = listVersion === 1 && signedByLink(version);
                const line = await lineOn(version, byLink ? 2 : listVersion);
                if (line) (byLink ? ofLinks : found).push(line);
            }
            const right = listOf(listedBytes(entry.rest ?? ''), found);
            const listed = listedBytes(entry.listed);
            let whole = list !== null && !ofLinks.length;
            for (let line = 0; whole && line < right.length; line += LISTED_BYTES)
                whole = isListed(listed, right.subarray(line, line + LISTED_BYTES));
            if (whole && own && equal(own.list, list) && own.upgrade === null) continue;
            whole &&= input.here(entry.signerId);
            // Nothing is left under it that a list could say: the server drops it once the file is confirmed.
            const some = right.length + ofLinks.length > 0;
            if (!whole && !some && own) continue;
            if (!whole && some) {
                // What was closed by both halves is never closed again by one: that waits for somebody on version 3 keys.
                const lines =
                    signs === listVersion && !ofLinks.length
                        ? right
                        : signs === 2
                          ? await linesAgain(key, right, list && listed, ofLinks)
                          : null;
                if (!lines) {
                    wait ??= 'list';
                    continue;
                }
                repair.sign.set(keyId, {
                    count: lines.length / LISTED_BYTES,
                    digest: await digestOf(lines),
                });
            }
            repair.entries.set(keyId, {
                key: key.slice(),
                list: whole ? list : null,
                upgrade: null,
                reserved: null,
            });
        }

        // Nothing is written from half a view.
        if (wait) {
            letGo(repair);
            return { repair: null, wait };
        }
        // What a version nothing opens waits for hinders nothing else, so it is never what is said while something else waits.
        const last = nameless ? 'unnamed' : null;
        if (!repair.entries.size && !repair.sign.size && !repair.names.size)
            return { repair: null, wait: last };
        for (const [id, { key, epoch }] of kept)
            if (!repair.keys.has(id)) repair.keys.set(id, { key: key.slice(), epoch });
        return { repair, wait: last };
    } finally {
        if (!from) opened.close();
    }
}
