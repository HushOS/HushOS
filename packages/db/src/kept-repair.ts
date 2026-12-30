import { type SQL, sql } from 'drizzle-orm';
import { db } from './client';
import {
    changeable,
    inBatch,
    lockWorkspace,
    MAX_NODE_BATCH,
    namesBefore,
    selectNodes,
    walkAll,
    type Tx,
    type Walk,
} from './drive';
import { confirmHistory, pastPage, pastWaits, type PastKeys } from './history';
import { asideWithPast, dropKept, dropReplaced, isHolder, NO_JIT } from './kept';

/*
 * What the owner's device (in a family folder, a manager's) does with kept envelopes (kept.ts):
 * reads them, and confirms the items whose present envelopes it found good. Putting a key or a name
 * back is an ordinary move or rename. Every function refuses anyone else as it refuses a
 * stranger: what is kept is never theirs to know of.
 */

/*
 * A page of listKept: at most so many items, and no more of them once it has so many rows. An item
 * comes whole, however many rows it has, since its device compares every key.
 */
export const KEPT_PAGE = 200;
export const KEPT_PAGE_ROWS = 1000;
/*
 * The most rows a page has beside its items: the folders above them, what is kept for those, and the
 * steps. A page of several items that would have more is made of fewer. One item alone may have twice
 * as many (6 MB as sent), and past that it is cut, the nearest first (`cut`): its device then
 * confirms nothing.
 *
 * Every row came of a write. With at most MAX_KEPT_BY_OTHERS kept keys an item, 64 folders deep, the
 * path above one item is 6,500 wraps at the worst; more takes folders moved between many others, each
 * with as many. An honest drive has one or two for each folder above.
 */
export const KEPT_PAGE_AROUND = 10_000;
export const KEPT_ALONE_AROUND = 2 * KEPT_PAGE_AROUND;

/*
 * The next items with anything kept, by id. Those inside a folder deleted forever, which only wait
 * for the worker, are passed over: nothing can be done with them.
 */
async function keptPage(tx: Tx, workspaceId: string, after: string | undefined): Promise<Page> {
    const from = after ? sql`and node_id > ${after}::uuid` : sql``;
    const side = (table: string) => sql`
        (select node_id, count(*)::int as n from ${sql.raw(table)}
         where workspace_id = ${workspaceId} ${from}
         group by node_id order by node_id limit ${KEPT_PAGE + 1})`;
    const { rows } = await tx.execute<{ node_id: string; n: number }>(sql`
        select node_id, sum(n)::int as n
        from (${side('drive_kept_keys')} union all ${side('drive_kept_names')}) t
        group by node_id order by node_id limit ${KEPT_PAGE + 1}
    `);
    const page: string[] = [];
    let total = 0;
    for (const row of rows) {
        if (page.length === KEPT_PAGE || (page.length > 0 && total + row.n > KEPT_PAGE_ROWS)) break;
        page.push(row.node_id);
        total += row.n;
    }
    const walks = await walkAll(tx, page);
    return { ids: page, walks, nextCursor: rows.length > page.length ? page.at(-1)! : null };
}
type Page = {
    ids: string[];
    walks: Awaited<ReturnType<typeof walkAll>>;
    nextCursor: string | null;
};
const thereOf = ({ ids, walks }: Page) => ids.filter((id) => walks.get(id)?.purged === false);

/* One item by itself, if anything is kept for it: the only one on its page. */
async function keptItem(tx: Tx, workspaceId: string, nodeId: string): Promise<Page> {
    const { rows } = await tx.execute<{ node_id: string }>(sql`
        select node_id from drive_kept_keys where workspace_id = ${workspaceId} and node_id = ${nodeId}
        union select node_id from drive_kept_names
        where workspace_id = ${workspaceId} and node_id = ${nodeId}`);
    const ids = rows.length ? [nodeId] : [];
    return { ids, walks: await walkAll(tx, ids), nextCursor: null };
}

/* Whether listKept has anything, for someone who may read it; false for anyone else. */
export async function anyKept(workspaceId: string, userId: string) {
    const found = await db.execute<{ any: boolean }>(sql`
        select exists (select 1 from drive_kept_keys where workspace_id = ${workspaceId})
            or exists (select 1 from drive_kept_names where workspace_id = ${workspaceId}) as any
    `);
    if (!found.rows[0]!.any || !(await isHolder(db, workspaceId, userId))) return false;
    return db.transaction(async (tx) => {
        for (let after: string | undefined; ;) {
            const page = await keptPage(tx, workspaceId, after);
            if (thereOf(page).length) return true;
            if (!page.nextCursor) return false;
            after = page.nextCursor;
        }
    });
}

export type KeptKeyRow = {
    node_id: string;
    key_envelope: Buffer;
    key_epoch: number;
    parent_id: string;
    parent_key_epoch: number;
    replaced_by: string | null;
    repaired: boolean;
    frozen: boolean;
};
export type KeptStepRow = {
    node_id: string;
    key_epoch: number;
    key_envelope: Buffer;
    parent_id: string | null;
    parent_key_epoch: number;
    previous: boolean;
};
export type KeptNameRow = {
    node_id: string;
    key_epoch: number;
    metadata_version: number;
    metadata_envelope: Buffer;
    metadata_signer: string | null;
    metadata_signature: Buffer | null;
    metadata_origin_envelope: Buffer | null;
    metadata_origin_key_envelope: Buffer | null;
    metadata_origin_signer: string | null;
    metadata_origin_signature: Buffer | null;
    metadata_rekey_signature: Buffer | null;
    unopened: boolean;
};

/*
 * A page of the items with anything kept, by id, or one `item` alone: each as it is now with its kept
 * keys and names, every folder above them likewise (and those their kept keys are under, while they
 * still have that key), and every step above any of those keys, once.
 * All of one moment, so an item's change number is that of the envelopes beside it. Items in the Trash
 * are in it.
 */
export async function listKept(input: {
    workspaceId: string;
    userId: string;
    after?: string;
    item?: string;
}) {
    const { workspaceId, userId } = input;
    return db.transaction(
        async (tx) => {
            if (!(await isHolder(tx, workspaceId, userId)))
                return { status: 'not-holder' as const };
            let page = input.item
                ? await keptItem(tx, workspaceId, input.item)
                : await keptPage(tx, workspaceId, input.after);
            await tx.execute(NO_JIT);
            for (;;) {
                const there = thereOf(page);
                const several = there.length > 1;
                const around = await aroundItems(
                    tx,
                    workspaceId,
                    page,
                    several ? KEPT_PAGE_AROUND : KEPT_ALONE_AROUND,
                );
                if (!around.cut || !several)
                    return { status: 'ok' as const, ...around, nextCursor: page.nextCursor };
                // Too much around them: the first half, and the rest from there.
                const ids = there.slice(0, Math.floor(there.length / 2));
                page = { ...page, ids, nextCursor: ids.at(-1)! };
            }
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}

function byNode<Row extends { node_id: string }>(rows: readonly Row[]) {
    const found = new Map<string, Row[]>();
    for (const row of rows) {
        const there = found.get(row.node_id);
        if (there) there.push(row);
        else found.set(row.node_id, [row]);
    }
    return found;
}
type Ref = { id: string; epoch: number };
const refOf = ({ id, epoch }: Ref) => `${id}:${epoch}`;
/* `look`: the folders and epochs the items' own envelopes name, and those whose keys the device has. */
async function aroundItems(
    tx: Tx,
    workspaceId: string,
    page: Page,
    most: number,
    look: { wrapped: ReadonlyMap<string, readonly Ref[]>; had: ReadonlySet<string> } | null = null,
) {
    const there = thereOf(page);
    if (!there.length) return { items: [], above: [], steps: [], cut: false };
    const items = new Set(there);
    /* Whether the device has the keys of every folder an item's own envelopes are under. */
    const placed = (id: string) =>
        look !== null && look.wrapped.get(id)!.every((ref) => look.had.has(refOf(ref)));
    // The folders their kept keys are under, where they still have the key they had: in a family folder
    // a key is put back only where its folder is seen to be as it was.
    const { rows: from } = await tx.execute<Ref>(sql`
        select distinct n.id, n.key_epoch as epoch from drive_kept_keys k
        join drive_nodes n on n.id = k.parent_id and n.workspace_id = ${workspaceId}
                          and n.key_epoch = k.parent_key_epoch and n.purged_at is null
        where k.node_id = any(string_to_array(${there.join(',')}, ',')::uuid[])`);
    const former = from.filter((ref) => !look?.had.has(refOf(ref))).map(({ id }) => id);
    const walks = await walkAll(
        tx,
        former.filter((id) => !page.walks.has(id)),
    );
    const aboveThem = (ids: readonly string[]) =>
        ids.flatMap((id) => page.walks.get(id)!.ancestors.map((each) => each.id));
    const outside = (ids: readonly string[]) => [...new Set(ids)].filter((id) => !items.has(id));
    // Whose kept keys and names go along: not those above an item whose folder's keys the device has.
    const unopened = outside([
        ...aboveThem(there.filter((id) => !placed(id))),
        ...former.flatMap((id) => {
            const walk = walks.get(id) ?? page.walks.get(id);
            return walk?.purged === false ? [...walk.ancestors.map((each) => each.id), id] : [];
        }),
    ]);
    // The folders above are sent as they are now either way: where an item is, and what key its folder
    // has by now, are asked of every page.
    const above = outside([...aboveThem(there), ...unopened]);
    if (above.length > most && there.length > 1)
        return { items: [], above: [], steps: [], cut: true };
    const nodes = new Map(
        (await selectNodes(tx, [...there, ...above])).map((node) => [node.id, node]),
    );
    // The items' own whole; the folders', the first kept first, as far as there is room.
    const own = sql`string_to_array(${there.join(',')}, ',')::uuid[]`;
    const folders = sql`string_to_array(${unopened.join(',')}, ',')::uuid[]`;
    const keys = (
        await tx.execute<KeptKeyRow>(sql`
            select node_id, key_envelope, key_epoch, parent_id, parent_key_epoch, replaced_by, repaired, frozen
            from drive_kept_keys where node_id = any(${own})
            union all
            (select node_id, key_envelope, key_epoch, parent_id, parent_key_epoch, replaced_by, repaired, frozen
             from drive_kept_keys where node_id = any(${folders})
             order by replaced_seq limit ${most + 1})
        `)
    ).rows;
    const names = (
        await tx.execute<KeptNameRow>(sql`
            select * from drive_kept_names where node_id = any(${own})
            union all
            (select * from drive_kept_names where node_id = any(${folders})
             order by metadata_version limit ${most + 1})
        `)
    ).rows;
    // An item's own envelopes name folders that are above it, at the key they have or had before this
    // change; or, of one frozen in an earlier one, at a key only the steps still have.
    const current = new Set(
        [...nodes.values()].flatMap(({ id, keyEpoch, prevKeyEpoch }) => [
            refOf({ id, epoch: keyEpoch }),
            refOf({ id, epoch: prevKeyEpoch ?? keyEpoch }),
        ]),
    );
    const refs = [
        ...new Map(
            [
                ...keys.map((key) => ({ id: key.parent_id, epoch: key.parent_key_epoch })),
                ...there.flatMap((id) =>
                    (look?.wrapped.get(id) ?? []).filter((ref) => !current.has(refOf(ref))),
                ),
            ]
                .filter((ref) => !look?.had.has(refOf(ref)))
                .map((ref) => [refOf(ref), ref] as const),
        ).values(),
    ];
    // Limited inside as well, where the rows come one by one: the folders the kept keys are under, then
    // those above, level by level, and kept in that order, so what is left out is the farthest.
    const steps = refs.length
        ? (
              await tx.execute<KeptStepRow>(sql`
                  with recursive up as (
                      select * from unnest(
                          string_to_array(${refs.map((ref) => ref.id).join(',')}, ',')::uuid[],
                          string_to_array(${refs.map((ref) => ref.epoch).join(',')}, ',')::int[]
                      ) as r(node_id, key_epoch)
                      union
                      select s.parent_id, s.parent_key_epoch
                      from up join drive_kept_steps s
                          on s.workspace_id = ${workspaceId} and s.node_id = up.node_id
                         and s.key_epoch = up.key_epoch
                      where s.parent_id is not null
                  ),
                  near as (select *, row_number() over () as at from up limit ${most + 1})
                  select s.node_id, s.key_epoch, s.key_envelope, s.parent_id, s.parent_key_epoch,
                         s.previous
                  from near join drive_kept_steps s
                      on s.workspace_id = ${workspaceId} and s.node_id = near.node_id
                     and s.key_epoch = near.key_epoch
                  order by near.at
                  limit ${most + 1}
              `)
          ).rows
        : [];
    const around = keys.filter((key) => !items.has(key.node_id)).length;
    const cut = above.length + around + names.length + steps.length > most;
    const keysOf = byNode(keys);
    const namesOf = byNode(names);
    const itemOf = (id: string) => {
        const node = nodes.get(id)!;
        const kept = keysOf.get(id) ?? [];
        return {
            node,
            // A key was put back, or the item frozen, and it has had no new keys since.
            needsNewKeys: kept.some(
                (key) => (key.repaired || key.frozen) && key.key_epoch === node.keyEpoch,
            ),
            keys: kept,
            names: namesOf.get(id) ?? [],
        };
    };
    return { items: there.map(itemOf), above: above.map(itemOf), steps, cut };
}

/* A folder's keys at one epoch that a device found on an earlier look, and the newest change number above and at it then. */
export type HadPath = { nodeId: string; keyEpoch: number; changeSeq: number };
export type LookVersionRow = {
    id: string;
    node_id: string;
    object_id: string;
    content_suite: number;
    content_root: Buffer | null;
    content_key_envelope: Buffer;
    origin_envelope: Buffer | null;
    unopened: boolean;
};
/*
 * A look at items a key change could not re-key (docs/drive-design.md, "Items that don't open in a key
 * change"): each as listKept has an item, whether or not anything is kept for it, with its versions,
 * the folders above it and the steps its own envelopes need as well. All of one moment.
 *
 * Decided per folder and epoch, so that thousands of items under one buried path cost one: what is kept
 * for a folder whose keys the device already has (`had`), and for those above it, is left out, for as
 * long as nothing at or above that folder changed. Where there is too much around several, it answers
 * for those under some of the folders and names the rest (`left`); around one folder alone, what is too
 * much is cut.
 */
export async function lookAt(input: {
    workspaceId: string;
    userId: string;
    items: readonly string[];
    had: readonly HadPath[];
    /*
     * For these files a key change leaves earlier versions as they are: what doesn't open of one is no
     * word on the item.
     */
    pastKeys?: PastKeys;
}) {
    const { workspaceId, userId } = input;
    const asked = [...new Set(input.items.map((id) => id.toLowerCase()))];
    if (asked.length < 1 || asked.length > MAX_NODE_BATCH || input.had.length > MAX_NODE_BATCH)
        throw new RangeError(`Look at between 1 and ${MAX_NODE_BATCH} items at a time.`);
    return db.transaction(
        async (tx) => {
            if (!(await isHolder(tx, workspaceId, userId)))
                return { status: 'not-holder' as const };
            const walks = await walkAll(tx, asked);
            const there = asked.filter((id) => changeable(walks.get(id) ?? null, workspaceId));
            const left: string[] = [];
            // What a batch replaced of the item itself waits to be compared: what opens for nobody now
            // may open once that is done. Answered apart from the others, and `cut`, so that no device
            // is certain of it and offers to delete it. A folder above that waits says nothing of the
            // item: whatever it is wrapped under is here, or the look finds that folder shut.
            const { rows: waiting } = await tx.execute<{ id: string }>(sql`
                select distinct node_id as id from drive_replaced_parts
                where node_id = any(${idList(there)})`);
            const waits = new Set(waiting.map((row) => row.id));
            const certain = there.filter((id) => !waits.has(id));
            const apart = certain.length > 0 || there.length === 0 ? certain : there;
            if (apart.length < there.length) left.push(...waits);
            let ids = await withinRows(tx, apart, left);
            const had = await stillHad(tx, workspaceId, input.had);
            const wrapped = await wrapsNamed(tx, ids);
            await tx.execute(NO_JIT);
            for (;;) {
                // Items in one folder, under the same folders at the same epochs, share one path.
                const paths = new Map<string, string[]>();
                for (const id of ids) {
                    const missing = [...wrapped.around.get(id)!]
                        .map(refOf)
                        .filter((ref) => !had.has(ref));
                    // By its folder too: that one and those above it come along, whatever the device has.
                    const folder = walks.get(id)!.node.parent_id;
                    const at = [folder, ...[...new Set(missing)].sort()].join();
                    paths.set(at, [...(paths.get(at) ?? []), id]);
                }
                const several = paths.size > 1;
                const around = await aroundItems(
                    tx,
                    workspaceId,
                    { ids, walks, nextCursor: null },
                    several ? KEPT_PAGE_AROUND : KEPT_ALONE_AROUND,
                    { wrapped: wrapped.own, had },
                );
                if (!around.cut || !several) {
                    const versions = await lookVersions(tx, ids, input.pastKeys ?? 'held');
                    const before = await namesBefore(tx, ids);
                    const items = around.items.map((item) => ({
                        ...item,
                        versions: versions.get(item.node.id) ?? [],
                        nameBefore: before.get(item.node.id) ?? null,
                    }));
                    const cut = around.cut || apart !== certain;
                    return { status: 'ok' as const, ...around, cut, items, left };
                }
                const groups = [...paths.values()];
                const half = Math.floor(groups.length / 2);
                left.push(...groups.slice(half).flat());
                ids = groups.slice(0, half).flat();
            }
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}
const idList = (ids: readonly string[]) => sql`string_to_array(${ids.join(',')}, ',')::uuid[]`;
/* As many of the items, the first one always, as have KEPT_PAGE_ROWS kept rows between them; the others go in `left`. */
async function withinRows(tx: Tx, ids: readonly string[], left: string[]) {
    const { rows } = await tx.execute<{ node_id: string; n: number }>(sql`
        select node_id, count(*)::int as n from (
            select node_id from drive_kept_keys where node_id = any(${idList(ids)})
            union all select node_id from drive_kept_names where node_id = any(${idList(ids)})
        ) t group by node_id`);
    const count = new Map(rows.map((row) => [row.node_id, row.n]));
    const within: string[] = [];
    let total = 0;
    for (const id of ids) {
        const n = count.get(id) ?? 0;
        if (n > 0 && within.length > 0 && total + n > KEPT_PAGE_ROWS) left.push(id);
        else within.push(id);
        total += n;
    }
    return within;
}
/* Of the paths a device has, those of folders nothing has changed at or above since. */
async function stillHad(tx: Tx, workspaceId: string, had: readonly HadPath[]) {
    const still = new Set<string>();
    if (!had.length) return still;
    const walks = await walkAll(
        tx,
        had.map((path) => path.nodeId),
    );
    const { rows } = await tx.execute<{ id: string; newest: string }>(sql`
        with recursive up as (
            select id as origin, parent_id, change_seq, 1 as depth from drive_nodes
            where id = any(${idList(had.map((path) => path.nodeId))})
            union all
            select up.origin, p.parent_id, p.change_seq, up.depth + 1
            from drive_nodes p join up on p.id = up.parent_id where up.depth < 128
        )
        select origin as id, max(change_seq) as newest from up group by origin`);
    const newest = new Map(rows.map((row) => [row.id, Number(row.newest)]));
    for (const { nodeId, keyEpoch, changeSeq } of had) {
        const walk: Walk | null = walks.get(nodeId) ?? null;
        if (walk?.node.workspace_id !== workspaceId || walk.purged) continue;
        if (newest.get(nodeId)! <= changeSeq) still.add(refOf({ id: nodeId, epoch: keyEpoch }));
    }
    return still;
}
/*
 * The folders, and the epoch of each, that the items' envelopes name: their own, and with what is kept
 * for them. And the folder an item is in at its present epoch, whatever the item names: a released app
 * wrapped under that key with the label of the one before.
 */
async function wrapsNamed(tx: Tx, ids: readonly string[]) {
    const { rows } = await tx.execute<{ id: string; parent_id: string; at: number; own: boolean }>(
        sql`
        select id, parent_id, parent_key_epoch as at, true as own from drive_nodes
        where id = any(${idList(ids)}) and parent_id is not null
        union all
        select id, parent_id, prev_parent_key_epoch, true from drive_nodes
        where id = any(${idList(ids)}) and parent_id is not null and prev_parent_key_epoch is not null
        union all
        select n.id, n.parent_id, p.key_epoch, true from drive_nodes n
        join drive_nodes p on p.id = n.parent_id
        where n.id = any(${idList(ids)}) and p.key_epoch <> n.parent_key_epoch
        union all
        select node_id, parent_id, parent_key_epoch, false from drive_kept_keys
        where node_id = any(${idList(ids)})`,
    );
    const own = new Map<string, Ref[]>(ids.map((id) => [id, []]));
    const around = new Map<string, Ref[]>(ids.map((id) => [id, []]));
    for (const row of rows) {
        const ref = { id: row.parent_id, epoch: row.at };
        around.get(row.id)!.push(ref);
        if (row.own) own.get(row.id)!.push(ref);
    }
    return { own, around };
}
async function lookVersions(tx: Tx, ids: readonly string[], pastKeys: PastKeys) {
    const { rows } = await tx.execute<LookVersionRow>(sql`
        select v.id, v.node_id, v.object_id, o.content_suite, o.content_root, v.content_key_envelope,
               v.origin_envelope, v.unopened
        from file_versions v join drive_objects o on o.id = v.object_id
        where v.node_id = any(${idList(ids)}) and v.status = 'ready'
          and (v.superseded_at is null or ${
              pastKeys === 'every'
                  ? sql`false`
                  : sql`not exists (select 1 from drive_history_keys k where k.node_id = v.node_id)`
          })
        order by v.id`);
    return byNode(rows);
}

export type ConfirmRefusal = 'not-found' | 'stale' | 'needs-new-keys' | 'rotating';
export type ConfirmOutcome =
    | { id: string; status: 'confirmed' }
    | { id: string; status: 'refused'; reason: ConfirmRefusal };

/*
 * The owner's device checked these items: each one's present key and name open, and every kept key
 * that opens is that same key. What was kept for them goes; everything else kept stays.
 *
 * That is all it takes. Nobody else replaces a key without its being kept, so if the item ever had
 * another key at this epoch, that one is among the kept, and the device finds it different. A kept
 * envelope that opens for nobody says nothing: no device ever had a key from it to write under. So
 * everything anyone can have sealed under this item's key opens with the present one, whatever has
 * come into the item since, and nothing dropped here opens more.
 *
 * Refused, with nothing dropped:
 *
 * - `stale` when the item has another change number than `changeSeq`, the one it was checked at: a
 *   move may have replaced its key since;
 * - `needs-new-keys` once a key was put back (keepKey) or the item was frozen (isFrozen), until a key
 *   change has moved the epoch. A frozen item moved by someone with a wrap that opens looks fine, and is
 *   under a key they have;
 * - `rotating` while a key change has re-keyed it but hasn't finished: a kept key may be the only one
 *   that opens what is still to be re-keyed inside. The finish drops those.
 *
 * An item with nothing kept, confirmed already from another device, is `confirmed` again.
 */
export async function confirmKept(input: {
    workspaceId: string;
    userId: string;
    items: readonly { id: string; changeSeq: number }[];
}) {
    const { workspaceId, userId } = input;
    // As Postgres answers them, or one written in capitals would be looked up in vain below.
    const items = input.items.map((item) => ({ ...item, id: item.id.toLowerCase() }));
    if (items.length < 1 || items.length > MAX_NODE_BATCH)
        throw new RangeError(`Confirm between 1 and ${MAX_NODE_BATCH} items at a time.`);
    if (new Set(items.map((item) => item.id)).size !== items.length)
        throw new RangeError('An item is named twice.');
    return inBatch(async (tx, holding) => {
        await lockWorkspace(tx, workspaceId, userId);
        const inTime = holding();
        if (!(await isHolder(tx, workspaceId, userId))) return { status: 'not-holder' as const };
        const refused = await confirmRefusals(tx, workspaceId, items);
        inTime();
        const results = items.map(({ id }): ConfirmOutcome => {
            const reason = refused.get(id);
            return reason ? { id, status: 'refused', reason } : { id, status: 'confirmed' };
        });
        await dropKept(
            tx,
            workspaceId,
            results.filter((result) => result.status === 'confirmed').map((result) => result.id),
            true,
        );
        inTime();
        return { status: 'ok' as const, results };
    });
}

/* Which of the items may not be confirmed, and why: one statement for all of them, under the lock. */
async function confirmRefusals(
    tx: Tx,
    workspaceId: string,
    items: readonly { id: string; changeSeq: number }[],
) {
    const found = await tx.execute<{
        id: string;
        there: boolean;
        changed: boolean;
        repaired: boolean;
        rotating: boolean;
    }>(sql`
        select i.id,
               n.id is not null as there,
               n.change_seq <> i.seen as changed,
               exists (select 1 from drive_kept_keys k
                       where k.node_id = n.id and (k.repaired or k.frozen)
                         and k.key_epoch = n.key_epoch) as repaired,
               n.prev_key_envelope is not null and exists (
                   select 1 from drive_kept_keys k
                   where k.node_id = n.id and k.key_epoch < n.key_epoch) as rotating
        from unnest(string_to_array(${items.map((item) => item.id).join(',')}, ',')::uuid[],
                    string_to_array(${items.map((item) => item.changeSeq).join(',')}, ',')::bigint[])
                 as i(id, seen)
        left join drive_nodes n
            on n.id = i.id and n.workspace_id = ${workspaceId}
           and n.purged_at is null and n.change_seq is not null
    `);
    const refused = new Map<string, ConfirmRefusal>();
    for (const row of found.rows) {
        if (!row.there) refused.set(row.id, 'not-found');
        else if (row.changed) refused.set(row.id, 'stale');
        else if (row.repaired) refused.set(row.id, 'needs-new-keys');
        else if (row.rotating) refused.set(row.id, 'rotating');
    }
    return refused;
}

/*
 * What a key change's batch replaced (kept.ts, keepReplaced), for a manager's device to compare with
 * what took its place. Refused to anyone else as listKept is.
 */

/* Whether another active member manages the family of `workspaceId`: then nobody settles what they replaced themselves. */
const anotherManager = (workspaceId: string, userId: string) => sql`exists (
    select 1 from workspaces w join group_memberships gm on gm.group_id = w.group_id
    where w.id = ${workspaceId} and gm.user_id <> ${userId}::uuid
      and gm.state = 'active' and 'members' = any(gm.roles))`;
/* Whether anything of the item `node` was replaced by this person, while somebody else may settle it. */
const yours = (node: SQL, workspaceId: string, userId: string) => sql`(exists (
        select 1 from drive_replaced_parts y
        where y.node_id = ${node} and y.replaced_by @> array[${userId}::uuid])
    and ${anotherManager(workspaceId, userId)})`;

/* Whether listReplaced has anything this person may settle; false for anyone who doesn't manage the family. */
export async function anyReplaced(workspaceId: string, userId: string) {
    // Asked with every page of the feed: nothing is kept in most drives, and most people who ask of one
    // where something is don't manage the family.
    const some = await db.execute<{ any: boolean }>(sql`
        select exists (select 1 from drive_replaced_parts where workspace_id = ${workspaceId}) as any
    `);
    if (!some.rows[0]!.any || !(await isHolder(db, workspaceId, userId))) return false;
    const found = await db.execute<{ any: boolean }>(sql`
        select exists (
            select 1 from drive_replaced_parts p join drive_nodes n on n.id = p.node_id
            where p.workspace_id = ${workspaceId} and n.purged_at is null
              and not ${yours(sql`p.node_id`, workspaceId, userId)}) as any
    `);
    return found.rows[0]!.any;
}

async function replacedPage(
    tx: Tx,
    ask: { workspaceId: string; userId: string; after?: string; items?: readonly string[] },
): Promise<Page> {
    const { workspaceId, userId, after, items } = ask;
    // Named, in a key change, an item's come whoever replaced them: they may be put back by anybody
    // who manages the family. A page is of what this person can also settle.
    const some = items
        ? sql`and p.node_id = any(${idList(items)})`
        : sql`and not ${yours(sql`p.node_id`, workspaceId, userId)}
              ${after ? sql`and p.node_id > ${after}::uuid` : sql``}`;
    const { rows } = await tx.execute<{ node_id: string; n: number }>(sql`
        select p.node_id, count(*)::int as n from drive_replaced_parts p
        where p.workspace_id = ${workspaceId} ${some}
        group by p.node_id order by p.node_id limit ${KEPT_PAGE + 1}
    `);
    const page: string[] = [];
    let total = 0;
    for (const row of rows) {
        if (page.length === KEPT_PAGE || (page.length > 0 && total + row.n > KEPT_PAGE_ROWS)) break;
        page.push(row.node_id);
        total += row.n;
    }
    const walks = await walkAll(tx, page);
    return { ids: page, walks, nextCursor: rows.length > page.length ? page.at(-1)! : null };
}

export type ReplacedKeyRow = {
    node_id: string;
    key_envelope: Buffer;
    key_epoch: number;
    parent_id: string;
    parent_key_epoch: number;
};
/* A name or a version's record, as it was or as it is now. */
export type RecordRow = {
    node_id: string;
    key_epoch: number;
    envelope: Buffer;
    signer: string | null;
    signature: Buffer | null;
    origin_envelope: Buffer | null;
    origin_key_envelope: Buffer | null;
    origin_signer: string | null;
    origin_signature: Buffer | null;
    rekey_signature: Buffer | null;
    unopened: boolean;
};
export type ReplacedPartRow = RecordRow & {
    metadata_version: number | null;
    version_id: string | null;
    replaced_by: string[];
};
export type ReplacedVersionRow = RecordRow & {
    id: string;
    object_id: string;
    content_suite: number;
    content_root: Buffer | null;
    /* Not the file's present one. */
    earlier: boolean;
    /* What opens the stored file itself, which decides between two records that both open. */
    content_nonce: Buffer;
    plaintext_size: string | null;
};
export type EarlierGrantRow = {
    workspace_key_version: number;
    grantee_key_version: number;
    granter_user_id: string;
    roster_version: number;
    roster_digest: Buffer;
    envelope: Buffer;
};

/*
 * The items of a page by id, or those of `items` that have anything: each as listKept has it, with its
 * versions' records as they are now, with the keys and records a batch replaced, and with a file's past keys; the folders above;
 * and every step above any of those keys. `grants`: this person's own grants of the family folder's
 * earlier keys that those steps name, since the one they are served has only the present key. All of one
 * moment. Items in the Trash are in it, and those inside a folder deleted forever are not.
 */
export async function listReplaced(input: {
    workspaceId: string;
    userId: string;
    after?: string;
    items?: readonly string[];
}) {
    const { workspaceId, userId } = input;
    if (input.items && (input.items.length < 1 || input.items.length > MAX_NODE_BATCH))
        throw new RangeError(`Ask for between 1 and ${MAX_NODE_BATCH} items at a time.`);
    return db.transaction(
        async (tx) => {
            if (!(await isHolder(tx, workspaceId, userId)))
                return { status: 'not-holder' as const };
            let page = await replacedPage(tx, input);
            await tx.execute(NO_JIT);
            for (;;) {
                const there = thereOf(page);
                const several = there.length > 1;
                const most = several ? KEPT_PAGE_AROUND : KEPT_ALONE_AROUND;
                const around = await aroundItems(tx, workspaceId, page, most);
                const replaced = around.cut
                    ? null
                    : await replacedOf(tx, workspaceId, userId, there, most);
                const cut = around.cut || replaced!.cut;
                if (!cut || !several) {
                    const items = around.items.map((item) => ({
                        ...item,
                        versions: replaced?.versions.get(item.node.id) ?? [],
                        replaced: {
                            keys: replaced?.keys.get(item.node.id) ?? [],
                            parts: replaced?.parts.get(item.node.id) ?? [],
                        },
                        past: replaced?.past.get(item.node.id) ?? null,
                    }));
                    return {
                        status: 'ok' as const,
                        ...around,
                        cut,
                        items,
                        replacedSteps: replaced?.steps ?? [],
                        grants: replaced?.grants ?? [],
                        nextCursor: page.nextCursor,
                    };
                }
                const ids = there.slice(0, Math.floor(there.length / 2));
                page = { ...page, ids, nextCursor: ids.at(-1)! };
            }
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}
async function replacedOf(
    tx: Tx,
    workspaceId: string,
    userId: string,
    ids: readonly string[],
    most: number,
) {
    const own = idList(ids);
    const { rows: parts } = await tx.execute<ReplacedPartRow>(sql`
        select * from drive_replaced_parts where node_id = any(${own})
        order by metadata_version, version_id`);
    const { rows: keys } = await tx.execute<ReplacedKeyRow>(sql`
        select node_id, key_envelope, key_epoch, parent_id, parent_key_epoch
        from drive_replaced_keys where node_id = any(${own}) order by replaced_seq`);
    const { rows: versions } = await tx.execute<ReplacedVersionRow>(sql`
        select v.id, v.node_id, v.object_id, o.content_suite, o.content_root, o.content_nonce,
               o.plaintext_size,
               n.key_epoch, v.superseded_at is not null as earlier,
               v.content_key_envelope as envelope, v.signer, v.signature, v.origin_envelope,
               v.origin_key_envelope, v.origin_signer, v.origin_signature, v.rekey_signature, v.unopened
        from file_versions v join drive_objects o on o.id = v.object_id
        join drive_nodes n on n.id = v.node_id
        where v.node_id = any(${own}) and v.status = 'ready' order by v.id`);
    const { rows: steps } = await tx.execute<KeptStepRow>(sql`
        with recursive up as (
            select distinct parent_id as node_id, parent_key_epoch as key_epoch
            from drive_replaced_keys where node_id = any(${own})
            union
            select s.parent_id, s.parent_key_epoch
            from up join drive_replaced_steps s
                on s.workspace_id = ${workspaceId} and s.node_id = up.node_id
               and s.key_epoch = up.key_epoch
            where s.parent_id is not null
        ),
        near as (select *, row_number() over () as at from up limit ${most + 1})
        select s.node_id, s.key_epoch, s.key_envelope, s.parent_id, s.parent_key_epoch, s.previous
        from near join drive_replaced_steps s
            on s.workspace_id = ${workspaceId} and s.node_id = near.node_id
           and s.key_epoch = near.key_epoch
        order by near.at limit ${most + 1}`);
    const named = [
        ...new Set(
            steps.flatMap((step) => (step.parent_id === null ? [step.parent_key_epoch] : [])),
        ),
    ];
    const grants = named.length
        ? (
              await tx.execute<EarlierGrantRow>(sql`
                  select g.workspace_key_version, g.grantee_key_version, g.granter_user_id,
                         g.roster_version, g.roster_digest, g.envelope
                  from area_grants g join workspaces w on w.id = g.workspace_id
                  where g.workspace_id = ${workspaceId} and g.grantee_user_id = ${userId}
                    and g.workspace_key_version < w.workspace_key_version
                    and g.workspace_key_version =
                        any(string_to_array(${named.join(',')}, ',')::int[])
                  order by g.workspace_key_version, g.grantee_key_version desc`)
          ).rows
        : [];
    const past = await pastPage(tx, ids);
    const pastKeys = [...past.values()].reduce((sum, { entries }) => sum + entries.length, 0);
    return {
        parts: byNode(parts),
        keys: byNode(keys),
        versions: byNode(versions),
        steps,
        grants,
        past,
        cut: steps.length + keys.length + pastKeys > most,
    };
}

/*
 * Whoever signed what is kept for these items, for who holds the drive: names moves and renames replaced (listKept),
 * the one of before a key change (lookAt), and what one replaced with, beside it, the lists of the past keys (listReplaced).
 */
export async function keptSigners(tx: Tx, nodeIds: readonly string[]) {
    const { rows } = await tx.execute<{ id: string | null }>(sql`
        select unnest(array[metadata_signer, metadata_origin_signer]) as id from drive_kept_names
        where node_id = any(${idList(nodeIds)})
        union
        select unnest(array[signer, origin_signer]) from drive_replaced_parts
        where node_id = any(${idList(nodeIds)})
        union
        select h.signer from drive_history_keys h
        where h.node_id = any(${idList(nodeIds)})
          and exists (select 1 from drive_replaced_parts p where p.node_id = h.node_id)`);
    const names = [...(await namesBefore(tx, nodeIds)).values()];
    return [
        ...rows.map(({ id }) => id),
        ...names.flatMap(({ signerId, originSignerId }) => [signerId, originSignerId]),
    ];
}

export type SettleRefusal = 'not-found' | 'stale' | 'yours' | 'unnamed' | 'past-keys';
export type SettleOutcome =
    | { id: string; status: 'confirmed' }
    | { id: string; status: 'refused'; reason: SettleRefusal };
/*
 * A manager's device compared these items with what was replaced, and nothing of it is lost: what was
 * kept goes. Refused, with nothing dropped:
 *
 * - `stale` when the item has another change number than the one it was compared at;
 * - `yours` when this person's own batch replaced any of it, before they managed the family, while
 *   somebody else manages it too: nobody vouches for their own;
 * - `unnamed` while an earlier version has no key named since such a batch, or a file that was set aside
 *   has none for a key one names (asideWithPast): what was kept may open it;
 * - `past-keys` while anything of a file's past waits and the device didn't say that it compared that as
 *   well (`pastKeys`): an app from before past keys compares the name and the versions' records alone.
 *
 * An item with nothing kept is `confirmed` again.
 */
export async function confirmReplaced(input: {
    workspaceId: string;
    userId: string;
    items: readonly { id: string; changeSeq: number }[];
    pastKeys?: boolean;
}) {
    const { workspaceId, userId, pastKeys = false } = input;
    const items = input.items.map((item) => ({ ...item, id: item.id.toLowerCase() }));
    if (items.length < 1 || items.length > MAX_NODE_BATCH)
        throw new RangeError(`Confirm between 1 and ${MAX_NODE_BATCH} items at a time.`);
    if (new Set(items.map((item) => item.id)).size !== items.length)
        throw new RangeError('An item is named twice.');
    return inBatch(async (tx, holding) => {
        await lockWorkspace(tx, workspaceId, userId);
        const inTime = holding();
        if (!(await isHolder(tx, workspaceId, userId))) return { status: 'not-holder' as const };
        const { rows } = await tx.execute<{
            id: string;
            there: boolean;
            changed: boolean;
            yours: boolean;
            unnamed: boolean;
            past: boolean;
        }>(sql`
            select i.id, n.id is not null as there, n.change_seq <> i.seen as changed,
                   ${yours(sql`n.id`, workspaceId, userId)} as yours,
                   exists (select 1 from file_versions v
                           where v.node_id = n.id and v.key_id_waits and v.key_id is null
                             and v.status = 'ready') or ${asideWithPast(sql`n.id`)} as unnamed,
                   ${pastWaits(sql`n.id`)} as past
            from unnest(${idList(items.map((item) => item.id))},
                        string_to_array(${items.map((item) => item.changeSeq).join(',')}, ',')::bigint[])
                     as i(id, seen)
            left join drive_nodes n
                on n.id = i.id and n.workspace_id = ${workspaceId}
               and n.purged_at is null and n.change_seq is not null
        `);
        inTime();
        const found = new Map(rows.map((row) => [row.id, row]));
        const results = items.map(({ id }): SettleOutcome => {
            const row = found.get(id);
            const reason = !row?.there
                ? 'not-found'
                : row.changed
                  ? 'stale'
                  : row.yours
                    ? 'yours'
                    : row.unnamed
                      ? 'unnamed'
                      : row.past && !pastKeys
                        ? 'past-keys'
                        : null;
            return reason ? { id, status: 'refused', reason } : { id, status: 'confirmed' };
        });
        const settled = results
            .filter((result) => result.status === 'confirmed')
            .map((result) => result.id);
        await dropReplaced(tx, workspaceId, settled);
        await confirmHistory(tx, settled);
        inTime();
        return { status: 'ok' as const, results };
    });
}
