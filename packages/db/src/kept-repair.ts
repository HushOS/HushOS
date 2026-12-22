import { sql } from 'drizzle-orm';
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
import { dropKept, isHolder, NO_JIT } from './kept';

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
            let ids = await withinRows(tx, there, left);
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
                    const versions = await lookVersions(tx, ids);
                    const before = await namesBefore(tx, ids);
                    const items = around.items.map((item) => ({
                        ...item,
                        versions: versions.get(item.node.id) ?? [],
                        nameBefore: before.get(item.node.id) ?? null,
                    }));
                    return { status: 'ok' as const, ...around, items, left };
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
async function lookVersions(tx: Tx, ids: readonly string[]) {
    const { rows } = await tx.execute<LookVersionRow>(sql`
        select v.id, v.node_id, v.object_id, o.content_suite, v.content_key_envelope,
               v.origin_envelope, v.unopened
        from file_versions v join drive_objects o on o.id = v.object_id
        where v.node_id = any(${idList(ids)}) and v.status = 'ready'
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
