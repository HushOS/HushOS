import { sql } from 'drizzle-orm';
import { db } from './client';
import { inBatch, lockWorkspace, MAX_NODE_BATCH, selectNodes, walkAll, type Tx } from './drive';
import { dropKept, isHolder } from './kept';

/*
 * What the owner's device (in a family folder, a manager's) does with kept envelopes (kept.ts):
 * reads them, and confirms the items whose present envelopes it found good. Putting a key or a name
 * back is an ordinary move or rename. Every function refuses anyone else as it refuses a
 * stranger: what is kept is never theirs to know of.
 */

/* Items in one page of listKept. */
export const KEPT_PAGE = 200;

/* Whether anything in the workspace is kept, for someone who may read it; false for anyone else. */
export async function anyKept(workspaceId: string, userId: string) {
    const found = await db.execute<{ any: boolean }>(sql`
        select exists (select 1 from drive_kept_keys where workspace_id = ${workspaceId})
            or exists (select 1 from drive_kept_names where workspace_id = ${workspaceId}) as any
    `);
    return found.rows[0]!.any && (await isHolder(db, workspaceId, userId));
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
 * A page of the items with anything kept, by id, each as it is now with its kept keys and names, and
 * every step above the page's kept keys, once. All of one moment, so an item's change number is that
 * of the envelopes beside it. Items in the Trash are in it; those inside a folder deleted forever,
 * which only wait for the worker, are not.
 */
export async function listKept(input: { workspaceId: string; userId: string; after?: string }) {
    const { workspaceId, userId } = input;
    return db.transaction(
        async (tx) => {
            if (!(await isHolder(tx, workspaceId, userId)))
                return { status: 'not-holder' as const };
            const after = input.after ? sql`and node_id > ${input.after}::uuid` : sql``;
            const side = (table: string) => sql`
                (select distinct node_id from ${sql.raw(table)}
                 where workspace_id = ${workspaceId} ${after}
                 order by node_id limit ${KEPT_PAGE + 1})`;
            const ids = (
                await tx.execute<{ node_id: string }>(sql`
                    ${side('drive_kept_keys')} union ${side('drive_kept_names')}
                    order by node_id limit ${KEPT_PAGE + 1}
                `)
            ).rows.map((row) => row.node_id);
            const page = ids.slice(0, KEPT_PAGE);
            const nextCursor = ids.length > KEPT_PAGE ? page.at(-1)! : null;
            if (!page.length)
                return { status: 'ok' as const, items: [], steps: [], nextCursor: null };
            const walks = await walkAll(tx, page);
            const there = page.filter((id) => walks.get(id)?.purged === false);
            const nodes = new Map((await selectNodes(tx, there)).map((node) => [node.id, node]));
            const among = sql`string_to_array(${there.join(',')}, ',')::uuid[]`;
            const keys = (
                await tx.execute<KeptKeyRow>(sql`
                    select node_id, key_envelope, key_epoch, parent_id, parent_key_epoch, replaced_by,
                           repaired
                    from drive_kept_keys where node_id = any(${among})
                `)
            ).rows;
            const names = (
                await tx.execute<KeptNameRow>(
                    sql`select * from drive_kept_names where node_id = any(${among})`,
                )
            ).rows;
            const steps = (
                await tx.execute<KeptStepRow>(sql`
                    with recursive up as (
                        select parent_id as node_id, parent_key_epoch as key_epoch
                        from drive_kept_keys where node_id = any(${among})
                        union
                        select s.parent_id, s.parent_key_epoch
                        from up join drive_kept_steps s
                            on s.workspace_id = ${workspaceId} and s.node_id = up.node_id
                           and s.key_epoch = up.key_epoch
                        where s.parent_id is not null
                    )
                    select s.node_id, s.key_epoch, s.key_envelope, s.parent_id, s.parent_key_epoch,
                           s.previous
                    from up join drive_kept_steps s
                        on s.workspace_id = ${workspaceId} and s.node_id = up.node_id
                       and s.key_epoch = up.key_epoch
                `)
            ).rows;
            return {
                status: 'ok' as const,
                items: there.map((id) => {
                    const node = nodes.get(id)!;
                    const own = keys.filter((key) => key.node_id === id);
                    return {
                        node,
                        // A key was put back and the item has had no new keys since.
                        needsNewKeys: own.some(
                            (key) => key.repaired && key.key_epoch === node.keyEpoch,
                        ),
                        keys: own,
                        names: names.filter((name) => name.node_id === id),
                    };
                }),
                steps,
                nextCursor,
            };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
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
