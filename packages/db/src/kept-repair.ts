import { sql } from 'drizzle-orm';
import { db } from './client';
import { inBatch, lockWorkspace, MAX_NODE_BATCH, selectNodes, walkAll, type Tx } from './drive';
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
async function aroundItems(tx: Tx, workspaceId: string, page: Page, most: number) {
    const there = thereOf(page);
    if (!there.length) return { items: [], above: [], steps: [], cut: false };
    const items = new Set(there);
    // The folders their kept keys are under, where they still have the key they had: in a family folder
    // a key is put back only where its folder is seen to be as it was.
    const { rows: from } = await tx.execute<{ id: string }>(sql`
        select distinct n.id from drive_kept_keys k
        join drive_nodes n on n.id = k.parent_id and n.workspace_id = ${workspaceId}
                          and n.key_epoch = k.parent_key_epoch and n.purged_at is null
        where k.node_id = any(string_to_array(${there.join(',')}, ',')::uuid[])`);
    const former = from.map(({ id }) => id);
    const walks = await walkAll(
        tx,
        former.filter((id) => !page.walks.has(id)),
    );
    const above = [
        ...new Set([
            ...there.flatMap((id) => page.walks.get(id)!.ancestors.map((each) => each.id)),
            ...former.flatMap((id) => {
                const walk = walks.get(id) ?? page.walks.get(id);
                return walk?.purged === false ? [...walk.ancestors.map((each) => each.id), id] : [];
            }),
        ]),
    ].filter((id) => !items.has(id));
    if (above.length > most && there.length > 1)
        return { items: [], above: [], steps: [], cut: true };
    const nodes = new Map(
        (await selectNodes(tx, [...there, ...above])).map((node) => [node.id, node]),
    );
    // The items' own whole; the folders', the first kept first, as far as there is room.
    const own = sql`string_to_array(${there.join(',')}, ',')::uuid[]`;
    const folders = sql`string_to_array(${above.join(',')}, ',')::uuid[]`;
    const keys = (
        await tx.execute<KeptKeyRow>(sql`
            select node_id, key_envelope, key_epoch, parent_id, parent_key_epoch, replaced_by, repaired
            from drive_kept_keys where node_id = any(${own})
            union all
            (select node_id, key_envelope, key_epoch, parent_id, parent_key_epoch, replaced_by, repaired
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
    const refs = [
        ...new Map(
            keys.map((key) => [`${key.parent_id}:${key.parent_key_epoch}`, key] as const),
        ).values(),
    ];
    // Limited inside as well, where the rows come one by one: the folders the kept keys are under, then
    // those above, level by level, and kept in that order, so what is left out is the farthest.
    const steps = refs.length
        ? (
              await tx.execute<KeptStepRow>(sql`
                  with recursive up as (
                      select * from unnest(
                          string_to_array(${refs.map((ref) => ref.parent_id).join(',')}, ',')::uuid[],
                          string_to_array(${refs.map((ref) => ref.parent_key_epoch).join(',')}, ',')::int[]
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
            // A key was put back and the item has had no new keys since.
            needsNewKeys: kept.some((key) => key.repaired && key.key_epoch === node.keyEpoch),
            keys: kept,
            names: namesOf.get(id) ?? [],
        };
    };
    return { items: there.map(itemOf), above: above.map(itemOf), steps, cut };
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
 * - `needs-new-keys` once a key was put back (keepKey), until a key change has moved the epoch;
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
                       where k.node_id = n.id and k.repaired and k.key_epoch = n.key_epoch) as repaired,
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
