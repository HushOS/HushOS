import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { Tx } from './drive';
import { uuids } from './kept';
import { keptV1, type KeptSignature } from './record-signatures';
import { accountIdentities, driveHistoryKeys, fileVersions } from './schema';
import { digest, historyListStatement, listedVersion, verifySignature } from './signatures';

/*
 * A file's past keys in a key change (docs/version-history-design.md 4). The change seals the present version again
 * and leaves the earlier ones as they are, each under the key its row names. For every such key the batch brings the
 * key sealed under the file's new one, and a signed list of the versions under it when it was ended, once.
 *
 * The server can open none of it. What it holds a batch to: every earlier version has a key named, or is said to
 * open with none; the entries are for exactly the keys that are named; and each list is of the versions that are
 * there, signed by whoever sends it.
 */

const LISTED_BYTES = 32;
export const KEY_ID_BYTES = 16;

/* An earlier version, or a present one that goes along as it is. */
type Earlier = {
    node_id: string;
    id: string;
    object_id: string;
    content_suite: number;
    content_key_envelope: Buffer;
    signer: string | null;
    signature: Buffer | null;
    rekey_signature: Buffer | null;
    key_id: Buffer | null;
    key_epoch: number | null;
    key_id_waits: boolean;
    unopened: boolean;
    /* A record of it that a member's batch replaced is kept. */
    replaced: boolean;
};
type EntryRow = {
    node_id: string;
    key_id: Buffer;
    key_envelope: Buffer | null;
    key_epoch: number;
    waits: boolean;
    /* Of one without an envelope: nothing else asks for it. */
    listed: Buffer | null;
    signer: string;
    signer_key_version: number;
    signature: Buffer;
    /* The entry, and where another took its place the list, from before the running change. */
    prev_key_envelope: Buffer | null;
    prev_key_epoch: number | null;
    prev_listed: Buffer | null;
    prev_signer: string | null;
    prev_signer_key_version: number | null;
    prev_signature: Buffer | null;
};
/* The epoch of the key a past one was sealed under before the running change, or since, where that made its entry. */
const sealedBefore = (row: EntryRow) => row.prev_key_epoch ?? row.key_epoch;

const named = (keyId: Uint8Array) => Buffer.from(keyId).toString('base64url');

async function earlierOf(tx: Tx, nodeIds: readonly string[]) {
    const { rows } = await tx.execute<Earlier>(sql`
        select v.node_id, v.id, v.object_id, o.content_suite, v.content_key_envelope, v.signer, v.signature,
               v.rekey_signature, v.key_id, v.key_epoch, v.key_id_waits, v.unopened,
               exists (select 1 from drive_replaced_parts p
                       where p.node_id = v.node_id and p.version_id = v.id) as replaced
        from file_versions v join drive_objects o on o.id = v.object_id
        where v.node_id = any(${uuids(nodeIds)}) and v.status = 'ready' and v.superseded_at is not null
        order by v.node_id, v.id`);
    return rows;
}
async function entriesOf(tx: Tx, nodeIds: readonly string[]) {
    const { rows } = await tx.execute<EntryRow>(sql`
        select node_id, key_id, key_envelope, key_epoch, waits, signer, signer_key_version, signature,
               prev_key_envelope, prev_key_epoch, prev_listed, prev_signer, prev_signer_key_version, prev_signature,
               case when key_envelope is null or (prev_key_epoch is not null and prev_key_envelope is null)
                    then listed end as listed
        from drive_history_keys
        where node_id = any(${uuids(nodeIds)}) order by node_id, key_id`);
    return rows;
}

/* What is on the list of some versions: in the order of the bytes, so that everybody makes the same one. */
export function listOf(versions: readonly Earlier[]) {
    return Buffer.concat(
        versions
            .map((version) =>
                listedVersion({
                    versionId: version.id,
                    objectId: version.object_id,
                    contentSuite: version.content_suite,
                    contentKeyEnvelope: version.content_key_envelope,
                    signerId: version.signer,
                    signature: version.signature,
                    rekeySignature: version.rekey_signature,
                }),
            )
            .filter((entry) => entry !== null)
            .sort((a, b) => a.compare(b)),
    );
}

/* A key that an earlier version is under and no list closes yet. */
export type OpenKey = {
    keyId: Buffer;
    count: number;
    digest: string;
    /*
     * The list itself, where the file has versions whose key isn't known, or that a batch nobody who may has compared
     * named the key of or sealed: the device adds those it finds under it, and takes off those it seals again.
     */
    listed: Buffer | null;
};
export type HistoryWork = {
    entries: {
        keyId: Buffer;
        keyEnvelope: Buffer | null;
        /* The epoch of the key it is sealed under. */
        keyEpoch: number;
        /* The past key's own, as a version under it names it: for another version found under it. */
        ofEpoch: number | null;
        /*
         * Of one closed by a device that didn't have the key: that list, which one that has it seals the key with.
         * A list is made once.
         */
        closed: {
            listed: Buffer;
            signerId: string;
            signerKeyVersion: number;
            signature: Buffer;
        } | null;
    }[];
    open: OpenKey[];
    /* The earlier versions nobody has named the key of: with the present one, those the work has whole. */
    unnamed: string[];
    /*
     * Of a file the running change gave a key already: the entries it had before, the keys ended since among the
     * open ones, and the epoch its key had. For one given a key again from the one before (`againAt`).
     */
    before?: Pick<HistoryWork, 'entries' | 'open'> & { keyEpoch: number };
};
/* One entry of the work, as it is or as it was before the running change. */
function entryOf(row: EntryRow, before = false): HistoryWork['entries'][number] {
    const earlier = before && row.prev_key_epoch !== null;
    const keyEnvelope = earlier ? row.prev_key_envelope : row.key_envelope;
    const listed = before && row.prev_listed ? row.prev_listed : row.listed;
    const list = before && row.prev_listed ? 'before' : 'now';
    return {
        keyId: row.key_id,
        keyEnvelope,
        keyEpoch: earlier ? row.prev_key_epoch! : row.key_epoch,
        ofEpoch: null,
        closed:
            keyEnvelope || !listed
                ? null
                : list === 'before'
                  ? {
                        listed,
                        signerId: row.prev_signer!,
                        signerKeyVersion: row.prev_signer_key_version!,
                        signature: row.prev_signature!,
                    }
                  : {
                        listed,
                        signerId: row.signer,
                        signerKeyVersion: row.signer_key_version,
                        signature: row.signature,
                    },
    };
}
/* What a key change needs of these files besides their present versions, by file; nothing for one without a past. */
export async function historyWork(
    tx: Tx,
    nodeIds: readonly string[],
    /* Those the running change gave a key already, with the epoch the one before it had. */
    changed: ReadonlyMap<string, number> = new Map(),
) {
    const out = new Map<string, HistoryWork>();
    if (!nodeIds.length) return out;
    const rows = grouped(await entriesOf(tx, nodeIds));
    const versions = grouped(await earlierOf(tx, nodeIds));
    for (const nodeId of new Set([...rows.keys(), ...versions.keys()])) {
        const [own, earlier] = [rows.get(nodeId) ?? [], versions.get(nodeId) ?? []];
        const unnamed = earlier.filter((version) => !version.key_id).map((version) => version.id);
        const now = pastOf(
            own.map((row) => entryOf(row)),
            earlier,
        );
        const keyEpoch = changed.get(nodeId);
        const had = own.filter((row) => sealedBefore(row) <= (keyEpoch ?? 0));
        out.set(nodeId, {
            ...now,
            unnamed,
            ...(keyEpoch !== undefined
                ? {
                      before: {
                          keyEpoch,
                          ...pastOf(
                              had.map((row) => entryOf(row, true)),
                              earlier,
                          ),
                      },
                  }
                : {}),
        });
    }
    return out;
}
function grouped<Row extends { node_id: string }>(rows: readonly Row[]) {
    const out = new Map<string, Row[]>();
    for (const row of rows) out.set(row.node_id, [...(out.get(row.node_id) ?? []), row]);
    return out;
}
/* These entries with the epoch their versions name, and the keys of the others, which no list closes. */
function pastOf(entries: HistoryWork['entries'], versions: readonly Earlier[]) {
    const byId = new Map(entries.map((entry) => [named(entry.keyId), entry]));
    const under = new Map<string, Earlier[]>();
    for (const version of versions) {
        if (version.key_id === null) continue;
        const key = named(version.key_id);
        const entry = byId.get(key);
        if (entry) entry.ofEpoch ??= version.key_epoch;
        else under.set(key, [...(under.get(key) ?? []), version]);
    }
    // Also where a record of one is kept, as it is of every version a batch named the key of: a manager's device may
    // find that another key opens the version, or put its record back.
    const whole = versions.some((version) => version.key_id === null || version.replaced);
    const open = [...under.values()].map((each): OpenKey => {
        const listed = listOf(each);
        return {
            keyId: each[0]!.key_id!,
            count: listed.length / LISTED_BYTES,
            digest: digest(listed),
            listed: whole ? listed : null,
        };
    });
    return { entries, open };
}

/* What a manager's device compares of a file's past keys (kept-repair.ts, listReplaced). */
export type PastPage = {
    entries: (EntryRow & {
        listed: Buffer;
        signer_id: string;
        signer_key_version: number;
        signature: Buffer;
        ofEpoch: number | null;
        /* Of one that waits: the lines of the versions under it that don't. */
        rest: Buffer | null;
    })[];
    /* `since`: of a key that waits, so it was made since the file was last confirmed as well. */
    kept: { key_id: Buffer; key_envelope: Buffer; key_epoch: number; since: boolean }[];
    /* The earlier versions whose key a batch named since the file was last confirmed, or nobody has. */
    versions: { id: string; keyId: Buffer | null }[];
};
/* Of these files, by file; nothing for one without past keys. */
export async function pastPage(tx: Tx, nodeIds: readonly string[]) {
    const out = new Map<string, PastPage>();
    if (!nodeIds.length) return out;
    const { rows: entries } = await tx.execute<PastPage['entries'][number]>(sql`
        select node_id, key_id, key_envelope, key_epoch, waits, listed, signer as signer_id, signer_key_version,
               signature
        from drive_history_keys where node_id = any(${uuids(nodeIds)}) order by node_id, key_id`);
    const { rows: kept } = await tx.execute<PastPage['kept'][number] & { node_id: string }>(sql`
        select r.node_id, r.key_id, r.key_envelope, r.key_epoch, coalesce(h.waits, false) as since
        from drive_replaced_history r
        left join drive_history_keys h on h.node_id = r.node_id and h.key_id = r.key_id
        where r.node_id = any(${uuids(nodeIds)}) order by r.node_id, r.key_id`);
    const versions = await earlierOf(tx, nodeIds);
    for (const id of nodeIds) {
        const own = versions.filter((version) => version.node_id === id);
        const past: PastPage = {
            entries: entries
                .filter((entry) => entry.node_id === id)
                .map((entry) => {
                    const under = own.filter((version) => version.key_id?.equals(entry.key_id));
                    return {
                        ...entry,
                        ofEpoch: under[0]?.key_epoch ?? null,
                        rest: entry.waits
                            ? listOf(under.filter((version) => !version.key_id_waits))
                            : null,
                    };
                }),
            kept: kept.filter((entry) => entry.node_id === id),
            versions: own
                .filter((version) => version.key_id_waits || version.key_id === null)
                .map((version) => ({ id: version.id, keyId: version.key_id })),
        };
        const waits = own.some((version) => version.key_id_waits);
        if (past.entries.length || past.kept.length || waits) out.set(id, past);
    }
    return out;
}

/* What a batch says of a file's past, beside its present version. */
export type RingInput = {
    /* The name of the key the batch gives the file. */
    keyId: Buffer;
    /* One for each past key; without an envelope where the device has no such key. */
    entries: readonly { keyId: Buffer; keyEnvelope: Buffer | null }[];
    /* The lists of the keys that had none, signed by the sender. */
    closes: readonly { keyId: Buffer; signature: Buffer }[];
    /* The versions whose key the work didn't name: the one that opens each, or null where none does. */
    named: readonly { versionId: string; key: { id: Buffer; epoch: number } | null }[];
    /* The device took its entries from before the running change: the lists of then go back with them. */
    fromBefore?: boolean;
};
export type RingPlan = {
    input: RingInput;
    entries: { keyId: Buffer; keyEnvelope: Buffer | null; had: boolean }[];
    closes: Map<string, { listed: Buffer; signature: KeptSignature }>;
    signerKeyVersion: number;
    /* Of a file given a key again: its entries are those of before the change. */
    fromBefore: boolean;
    /* A past key goes along as it is, or a version without a name: what is kept of the file may open it. */
    incomplete: boolean;
};
export type RingRefusal = 'stale' | 'bad-signature' | 'unsupported';

const once = (ids: readonly string[]) => new Set(ids).size === ids.length;

/*
 * A batch's ring against the rows, with nothing written yet. `stale`: it isn't of the versions and keys that are
 * here, and the device reads again. `unsupported`: a part of it is for the owner, or someone who manages the family,
 * as it is of the item's other records (rotateNodeIn): what waits, and what the device couldn't open, but for what one
 * of theirs has left as it is before.
 */
export async function planRing(
    tx: Tx,
    input: {
        workspaceId: string;
        nodeId: string;
        /* The file's epoch before the batch. */
        keyEpoch: number;
        ring: RingInput;
        signer: { userId: string; key: Uint8Array };
        /* The owner of the drive, or someone who manages the family: what waits may be put right. */
        holder: boolean;
        /* The earlier versions the batch seals under the new key itself: under no key that ends. */
        sealed?: readonly string[];
        /*
         * Of a file given a key again in the change that gave it one that opens for nobody: the epoch of the key it
         * had before. A list that was made since is of that batch, and the key ends anew.
         */
        since: number | null;
    },
): Promise<RingPlan | RingRefusal> {
    const { workspaceId, nodeId, ring, signer, holder } = input;
    const all = await earlierOf(tx, [nodeId]);
    const sealed = new Set(input.sealed);
    const versions = all.filter((version) => !sealed.has(version.id));
    const byId = new Map(versions.map((version) => [version.id, version]));
    const names = new Map(ring.named.map((each) => [each.versionId.toLowerCase(), each.key]));
    if (!once(ring.named.map((each) => each.versionId.toLowerCase()))) return 'stale';
    for (const [id, key] of names) {
        const version = byId.get(id);
        if (!version) return 'stale';
        // One named already stays so, but for a name that nobody who may has compared yet.
        if (version.key_id !== null && !version.key_id_waits) return 'stale';
        if (version.key_id !== null && !holder) return 'unsupported';
        if (key && (key.epoch < 1 || key.epoch > input.keyEpoch)) return 'stale';
    }
    if (versions.some((version) => version.key_id === null && !names.has(version.id)))
        return 'stale';
    const under = new Map<string, Earlier[]>();
    for (const version of versions) {
        const key = names.has(version.id) ? names.get(version.id)?.id : version.key_id;
        if (key) under.set(named(key), [...(under.get(named(key)) ?? []), version]);
    }
    // A past key is never the present one.
    if (under.has(named(ring.keyId))) return 'stale';
    const had = new Map((await entriesOf(tx, [nodeId])).map((row) => [named(row.key_id), row]));
    // A key that only versions given another name or key here were named with: it has no entry, and needs none.
    const unused = new Set(
        all
            .filter(
                (version) =>
                    version.key_id !== null && (names.has(version.id) || sealed.has(version.id)),
            )
            .map((version) => named(version.key_id!))
            .filter((key) => !under.has(key) && !had.has(key)),
    );
    const used = <T extends { keyId: Buffer }>(all: readonly T[]) =>
        all.filter((each) => !unused.has(named(each.keyId)));
    const [entries, lists] = [used(ring.entries), used(ring.closes)];
    const sent = new Set(entries.map((entry) => named(entry.keyId)));
    // One there is goes along though nothing is under it any more: what was replaced may name it, and a
    // release from before past keys leaves it as it deletes the last version under it.
    if (sent.size !== entries.length) return 'stale';
    if ([...sent].some((key) => !under.has(key) && !had.has(key))) return 'stale';
    if ([...under.keys()].some((key) => !sent.has(key))) return 'stale';

    if (!once(lists.map((each) => named(each.keyId)))) return 'stale';
    const [identity] = lists.length
        ? await tx
              .select({ keyVersion: accountIdentities.keyVersion })
              .from(accountIdentities)
              .where(eq(accountIdentities.userId, signer.userId))
        : [];
    // As for a signature that doesn't hold: the account has no keys that could have made one.
    if (lists.length && !identity) return 'bad-signature';
    const signerKeyVersion = identity?.keyVersion ?? 0;
    const closes: RingPlan['closes'] = new Map();
    for (const { keyId, signature } of lists) {
        const key = named(keyId);
        const there = under.get(key);
        if (!there) return 'stale';
        const row = had.get(key);
        // A list is made once, but for one that nobody who may has compared yet.
        const anew = row && input.since !== null && sealedBefore(row) > input.since;
        if (row && !row.waits && !anew) return 'stale';
        if (row && !holder) return 'unsupported';
        const listed = listOf(there);
        const statement = historyListStatement({
            workspaceId,
            nodeId,
            keyId,
            signerId: signer.userId,
            signerKeyVersion,
            listed,
        });
        if (!verifySignature(signer.key, statement, signature)) return 'bad-signature';
        closes.set(key, { listed, signature: keptV1(signature) });
    }
    if ([...under.keys()].some((key) => !had.has(key) && !closes.has(key))) return 'stale';
    const leftBefore = (key: string) => {
        const row = had.get(key);
        return row !== undefined && (!row.key_envelope || row.key_epoch !== input.keyEpoch);
    };
    const shut = entries.filter((entry) => !entry.keyEnvelope).map((entry) => named(entry.keyId));
    // What opens one that isn't sealed under the file's present key is only ever given to a holder.
    if (!holder && entries.some((entry) => entry.keyEnvelope && leftBefore(named(entry.keyId))))
        return 'unsupported';
    const nameless = [...names].flatMap(([id, key]) => (key ? [] : [byId.get(id)!]));
    if (!holder && !(shut.every(leftBefore) && nameless.every((version) => version.unopened)))
        return 'unsupported';
    return {
        input: ring,
        entries: entries.map((entry) => ({ ...entry, had: had.has(named(entry.keyId)) })),
        closes,
        signerKeyVersion,
        fromBefore: input.since !== null && ring.fromBefore === true,
        incomplete: shut.length + nameless.length > 0,
    };
}

/* The past keys a batch brings another entry for in place of the one there. */
export const replacedEntries = (plan: RingPlan) =>
    plan.entries.filter((entry) => entry.had && entry.keyEnvelope).map((entry) => entry.keyId);

/*
 * Before planRing's batch overwrites anything of a file in a family, sent by someone who doesn't manage it: the
 * entries it replaces, the first of each since the file was last confirmed (kept.ts, keepReplaced, keeps the rest).
 */
export async function keepReplacedHistory(tx: Tx, nodeId: string, plan: RingPlan) {
    const replaced = replacedEntries(plan);
    if (!replaced.length) return;
    await tx.execute(sql`
        insert into drive_replaced_history (node_id, key_id, workspace_id, key_epoch, key_envelope)
        select node_id, key_id, workspace_id, key_epoch, key_envelope from drive_history_keys
        where node_id = ${nodeId} and key_envelope is not null
          and ${inArray(driveHistoryKeys.keyId, replaced)}
        on conflict do nothing`);
}

/* The entries and lists of these past keys of a file, for whoever opens the versions under them. */
export async function pastKeysOf(tx: Tx, nodeId: string, keyIds: readonly Buffer[]) {
    if (!keyIds.length) return [];
    return tx
        .select({
            keyId: driveHistoryKeys.keyId,
            keyEnvelope: driveHistoryKeys.keyEnvelope,
            keyEpoch: driveHistoryKeys.keyEpoch,
            listed: driveHistoryKeys.listed,
            signerId: driveHistoryKeys.signerId,
            signerKeyVersion: driveHistoryKeys.signerKeyVersion,
            signature: driveHistoryKeys.signature,
        })
        .from(driveHistoryKeys)
        .where(
            and(eq(driveHistoryKeys.nodeId, nodeId), inArray(driveHistoryKeys.keyId, [...keyIds])),
        )
        .orderBy(driveHistoryKeys.keyId);
}

/*
 * Which files a key change carries past keys of: `every` one, or only those that have some already
 * (`held`). A file that has some can't go the old way any more, whatever the server is set to since.
 */
export type PastKeys = 'every' | 'held';

/* Those of the files with anything under a key that isn't its file's own any more. */
export async function withPastKeys(tx: Tx, nodeIds: readonly string[]) {
    if (!nodeIds.length) return [];
    const { rows } = await tx.execute<{ id: string }>(
        sql`select distinct node_id as id from drive_history_keys where node_id = any(${uuids(nodeIds)})`,
    );
    return rows.map((row) => row.id);
}
export const hasPastKeys = async (tx: Tx, nodeId: string) =>
    (await withPastKeys(tx, [nodeId])).length > 0;
/* Whether the key an app names for a new record of the file is one of its past ones: the app has to read it again. */
export async function isPastKey(tx: Tx, nodeId: string, keyId: Buffer | null | undefined) {
    return !!keyId && (await pastKeysOf(tx, nodeId, [keyId])).length > 0;
}

/*
 * Said in the transaction before a file with past keys gets another key: the database takes that only from a release
 * that says so (the triggers in the migration 20261223074450_past_keys).
 */
export async function carriesPastKeys(tx: Tx) {
    await tx.execute(sql`select set_config('drive.carries_past_keys', 'yes', true)`);
}

/* The batch's ring written: `waits` for one a manager's device has still to compare. */
export async function writeRing(
    tx: Tx,
    input: {
        workspaceId: string;
        nodeId: string;
        /* The epoch the file has with the batch. */
        epoch: number;
        signerId: string;
        waits: boolean;
    },
    plan: RingPlan,
) {
    const { workspaceId, nodeId, waits } = input;
    for (const entry of plan.entries) {
        const at = and(
            eq(driveHistoryKeys.nodeId, nodeId),
            eq(driveHistoryKeys.keyId, entry.keyId),
        );
        const close = plan.closes.get(named(entry.keyId));
        const list = close && {
            listed: close.listed,
            signature: close.signature,
            signerId: input.signerId,
            signerKeyVersion: plan.signerKeyVersion,
        };
        if (!entry.had)
            await tx.insert(driveHistoryKeys).values({
                nodeId,
                keyId: entry.keyId,
                workspaceId,
                keyEnvelope: entry.keyEnvelope,
                keyEpoch: input.epoch,
                ...list!,
                waits,
            });
        // One the device has no key for goes along as it is, under the key it is sealed with.
        else if (entry.keyEnvelope || list)
            await tx
                .update(driveHistoryKeys)
                .set({
                    ...(entry.keyEnvelope
                        ? {
                              // By its epoch, since one a device had no key for has no envelope before either.
                              prevKeyEnvelope: sql`case when ${driveHistoryKeys.prevKeyEpoch} is null then ${driveHistoryKeys.keyEnvelope} else ${driveHistoryKeys.prevKeyEnvelope} end`,
                              prevKeyEpoch: sql`coalesce(${driveHistoryKeys.prevKeyEpoch}, ${driveHistoryKeys.keyEpoch})`,
                              keyEnvelope: entry.keyEnvelope,
                              keyEpoch: input.epoch,
                          }
                        : {}),
                    ...(list && { ...firstList, ...list }),
                    ...(entry.keyEnvelope && !list && plan.fromBefore ? listOfThen : {}),
                    ...(list && waits ? { waits } : {}),
                })
                .where(at);
    }
    for (const { versionId, key } of plan.input.named)
        await tx
            .update(fileVersions)
            .set({
                keyId: key?.id ?? null,
                keyEpoch: key?.epoch ?? null,
                // Without a name still, it waits on if it did: a kept key this device hasn't got may open it.
                ...(key ? { keyIdWaits: waits } : {}),
                unopened: !key,
            })
            .where(and(eq(fileVersions.id, versionId), eq(fileVersions.nodeId, nodeId)));
    await dropUnusedKeys(tx, [nodeId]);
}

/* The list a batch signs another in place of stays beside it while the change runs, as the envelope does. */
const firstList = {
    prevListed: sql`coalesce(${driveHistoryKeys.prevListed}, ${driveHistoryKeys.listed})`,
    prevSignerId: sql`coalesce(${driveHistoryKeys.prevSignerId}, ${driveHistoryKeys.signerId})`,
    prevSignerKeyVersion: sql`coalesce(${driveHistoryKeys.prevSignerKeyVersion}, ${driveHistoryKeys.signerKeyVersion})`,
    prevSignature: sql`coalesce(${driveHistoryKeys.prevSignature}, ${driveHistoryKeys.signature})`,
};
/* An entry of before the change names the list it had then, also where one was signed anew in the change. */
const listOfThen = {
    listed: sql`coalesce(${driveHistoryKeys.prevListed}, ${driveHistoryKeys.listed})`,
    signerId: sql`coalesce(${driveHistoryKeys.prevSignerId}, ${driveHistoryKeys.signerId})`,
    signerKeyVersion: sql`coalesce(${driveHistoryKeys.prevSignerKeyVersion}, ${driveHistoryKeys.signerKeyVersion})`,
    signature: sql`coalesce(${driveHistoryKeys.prevSignature}, ${driveHistoryKeys.signature})`,
};
const NO_LIST_BEFORE = sql`prev_listed = null, prev_signer = null, prev_signer_key_version = null, prev_signature = null`;

/*
 * The past keys nothing is under any more: their last version was deleted, or was given another key's name. They
 * stay while the file waits to be compared, as everything that is kept of it does, and while it has an earlier
 * version nobody knows the key of: that may be one of them.
 */
export async function dropUnusedKeys(tx: Tx, nodeIds: readonly string[]) {
    if (!nodeIds.length) return;
    await tx.execute(sql`
        delete from drive_history_keys k
        where k.node_id = any(${uuids(nodeIds)})
          and not exists (select 1 from file_versions v
                          where v.node_id = k.node_id and v.status = 'ready'
                            and (v.key_id = k.key_id or (v.key_id is null and v.superseded_at is not null)))
          and not exists (select 1 from drive_replaced_parts p where p.node_id = k.node_id)`);
}

/* As a key change finishes, with the files' own previous envelopes. */
export async function dropPreviousEntries(tx: Tx, nodeIds: readonly string[]) {
    await tx.execute(sql`
        update drive_history_keys set prev_key_envelope = null, prev_key_epoch = null, ${NO_LIST_BEFORE}
        where node_id = any(${uuids(nodeIds)}) and (prev_key_epoch is not null or prev_listed is not null)`);
}

/*
 * A file whose key goes back to the one from before the running change (freezeNodeIn): its entries go back with it.
 * Those this change made are for keys it needs none for now, also where it gave the file a second key since; the
 * next change makes them again.
 */
export async function previousEntriesBack(tx: Tx, nodeId: string, epoch: number) {
    await tx.execute(sql`
        delete from drive_history_keys
        where node_id = ${nodeId} and coalesce(prev_key_epoch, key_epoch) > ${epoch}`);
    await tx.execute(sql`
        update drive_history_keys
        set key_envelope = prev_key_envelope, key_epoch = prev_key_epoch, prev_key_envelope = null,
            prev_key_epoch = null
        where node_id = ${nodeId} and prev_key_epoch is not null`);
    // The entry names its list by the digest, so they go back together.
    await tx.execute(sql`
        update drive_history_keys
        set listed = prev_listed, signer = prev_signer, signer_key_version = prev_signer_key_version,
            signature = prev_signature, ${NO_LIST_BEFORE}
        where node_id = ${nodeId} and prev_listed is not null`);
}

/* Whether anything of the past of the file `node` waits for a manager's device. */
export const pastWaits = (node: SQL) => sql`(
    exists (select 1 from drive_replaced_history r where r.node_id = ${node})
    or exists (select 1 from drive_history_keys h where h.node_id = ${node} and h.waits)
    or exists (select 1 from file_versions w where w.node_id = ${node} and w.key_id_waits))`;

/* A manager's device compared these files with what was kept of them: nothing of their past waits any more. */
export async function confirmHistory(tx: Tx, nodeIds: readonly string[]) {
    if (!nodeIds.length) return;
    const own = uuids(nodeIds);
    await tx.execute(sql`delete from drive_replaced_history where node_id = any(${own})`);
    await tx.execute(
        sql`update drive_history_keys set waits = false where node_id = any(${own}) and waits`,
    );
    await tx.execute(
        sql`update file_versions set key_id_waits = false where node_id = any(${own}) and key_id_waits`,
    );
    await dropUnusedKeys(tx, nodeIds);
}

/* A file deleted for good: its past keys, and what was kept of them. */
export async function dropHistory(tx: Tx, nodeId: string) {
    await tx.execute(sql`
        with replaced as (delete from drive_replaced_history where node_id = ${nodeId})
        delete from drive_history_keys where node_id = ${nodeId}`);
}
