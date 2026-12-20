import { sql } from 'drizzle-orm';
import type { db } from './client';
import type { Tx } from './drive';

/*
 * Keeping what a move, a restore to the top folder or a rename replaces (docs/drive-design.md,
 * "Envelopes kept after a move or a rename"). Anyone who may edit an item can send an envelope that
 * opens for nobody, or a different key that does open, and the server, which opens nothing, can't
 * tell. So before such a write overwrites the only wrap of a key, or a name, that wrap is copied,
 * until the owner's device has seen that nothing is lost (kept-repair.ts).
 *
 * Every function here runs in the write's own transaction, under the workspace's lock, which all
 * writes to a workspace's tree take: nothing can be sealed under a key between the look at what
 * was and the write that replaces it.
 */

/*
 * How many keys, or names, other people's writes may leave waiting on one item for its owner's
 * device. Past it only the owner or a manager moves or renames the item: a kept one is never
 * dropped to make room. Every move by an editor adds one until that device has looked at the item.
 */
export const KEPT_MAX = 100;

/*
 * Who may look at kept envelopes, confirm and repair, and whose own writes need none kept: the owner
 * of a personal drive, or in a family's folder an active member who manages the family.
 */
function holder(workspaceId: string, userId: string | null) {
    return sql`exists (
        select 1 from workspaces w
        left join personal_workspaces pw on pw.workspace_id = w.id
        left join group_memberships gm on gm.group_id = w.group_id and gm.user_id = ${userId}::uuid
        where w.id = ${workspaceId} and w.deleted_at is null
          and ((w.owner_kind = 'personal' and pw.user_id = ${userId}::uuid)
               or (w.owner_kind = 'group' and gm.state = 'active' and 'members' = any(gm.roles)))
    )`;
}
export async function isHolder(tx: Tx | typeof db, workspaceId: string, userId: string) {
    const found = await tx.execute<{ holder: boolean }>(
        sql`select ${holder(workspaceId, userId)} as holder`,
    );
    return found.rows[0]!.holder;
}

type Replacing = {
    workspaceId: string;
    nodeId: string;
    writer: string | undefined;
    /*
     * The write named the item's change number, and it was the item's: the device made it from the
     * item as it is, so its owner knew what they were replacing. The key's epoch alone says less: a
     * key someone swapped in, and one put back over it, have the same.
     */
    seen: boolean;
};

/*
 * Before a move or a restore to the top folder replaces an item's wrapped key: keeps every key that
 * someone other than the owner (or a manager) replaces, with nothing asked of what was written under
 * it. A key someone swapped in opens, and a device that saw it can write under it long after it was
 * replaced: with every one kept, whatever it wrote still opens.
 *
 * A write by the owner or a manager who has seen the item as it is replaces a key by itself, so it
 * keeps nothing, unless the item has a kept key already. Then it may put one of those back, and what
 * it replaces is kept like any other. Unless it says `sameKey`, that is what it is taken to do
 * (`repaired`): the key put back has the epoch of the one it replaces, so only new keys refuse the
 * devices that still have the other, and confirmKept waits for them.
 *
 * 'full' refuses the write (KEPT_MAX), for anyone but them.
 */
export async function keepKey(
    tx: Tx,
    input: Replacing & { sameKey?: boolean; changeSeq: number },
): Promise<'ok' | 'full'> {
    const { workspaceId, nodeId, changeSeq } = input;
    const writer = input.writer ?? null;
    const state = await tx.execute<{
        holder: boolean;
        keys: number;
        names: number;
        any: boolean;
    }>(sql`
        select ${holder(workspaceId, writer)} as holder,
               (select count(*)::int from drive_kept_keys where node_id = n.id and by_other) as keys,
               (select count(*)::int from drive_kept_names where node_id = n.id and by_other) as names,
               exists (select 1 from drive_kept_keys k
                       where k.node_id = n.id and k.key_epoch = n.key_epoch) as any
        from drive_nodes n where n.id = ${nodeId}
    `);
    const { holder: theirs, keys, names, any } = state.rows[0]!;
    if (theirs && input.seen && !any) return 'ok';
    if (!theirs && (keys >= KEPT_MAX || names >= KEPT_MAX)) return 'full';
    await keepSteps(tx, workspaceId, nodeId);
    // A released app's write names no number: it only moved the item, and put nothing back.
    const repaired = theirs && input.seen && !input.sameKey;
    await tx.execute(sql`
        insert into drive_kept_keys
            (node_id, replaced_seq, workspace_id, key_envelope, key_epoch, parent_id,
             parent_key_epoch, replaced_by, by_other, repaired)
        select id, ${changeSeq}, workspace_id, key_envelope, key_epoch, parent_id,
               parent_key_epoch, ${writer}::uuid, ${!theirs}, ${repaired}
        from drive_nodes where id = ${nodeId}
    `);
    return 'ok';
}

/*
 * The wrapped keys above an item, copied up to the top folder in one statement. For each folder, at
 * the epoch its child names: its envelope of that epoch, the present one or, while a key change
 * runs, the previous; and every key kept for it at that epoch, since a swapped key has the same
 * epoch as the one it replaced and only opening the child tells which it was. The walk ends at an
 * envelope that is copied already, with all above it, and at a kept key, whose own path was
 * copied when it was kept.
 */
async function keepSteps(tx: Tx, workspaceId: string, nodeId: string) {
    const step = (id: string, epoch: string) => sql`
        select f.id as node_id, ${sql.raw(epoch)} as key_epoch, c.*
        from drive_nodes f cross join lateral (
            select f.key_envelope, f.parent_id, f.parent_key_epoch, false as previous, true as climb
            where f.key_epoch = ${sql.raw(epoch)}
            union all
            select f.prev_key_envelope, f.parent_id, f.prev_parent_key_epoch, true, true
            where f.prev_key_epoch = ${sql.raw(epoch)}
            union all
            select k.key_envelope, k.parent_id, k.parent_key_epoch, false, false
            from drive_kept_keys k
            where k.node_id = f.id and k.key_epoch = ${sql.raw(epoch)}
        ) c
        where f.id = ${sql.raw(id)} and c.key_envelope is not null
          and not exists (
              select 1 from drive_kept_steps s
              where s.workspace_id = f.workspace_id and s.node_id = f.id
                and s.key_epoch = ${sql.raw(epoch)} and s.key_envelope = c.key_envelope)`;
    await tx.execute(sql`
        with recursive path as (
            select s.* from drive_nodes n
            cross join lateral (${step('n.parent_id', 'n.parent_key_epoch')}) s
            where n.id = ${nodeId}
            union
            select s.* from path p
            cross join lateral (${step('p.parent_id', 'p.parent_key_epoch')}) s
            where p.climb and p.parent_id is not null
        )
        insert into drive_kept_steps
            (workspace_id, node_id, key_epoch, key_envelope, parent_id, parent_key_epoch, previous)
        select ${workspaceId}::uuid, node_id, key_epoch, key_envelope, parent_id, parent_key_epoch,
               previous
        from path
        on conflict do nothing
    `);
}

/*
 * Before a rename replaces an item's name (the whole metadata envelope). Keeps the first at the
 * item's epoch, and any later one the owner or a manager wrote, or that nobody is named for. A rename
 * by the owner or a manager who has seen the item as it is keeps nothing. 'full' as for a key.
 */
export async function keepName(tx: Tx, input: Replacing): Promise<'ok' | 'full'> {
    const { workspaceId, nodeId } = input;
    const state = await tx.execute<{
        holder: boolean;
        keys: number;
        names: number;
        keep: boolean;
    }>(sql`
        select ${holder(workspaceId, input.writer ?? null)} as holder,
               (select count(*)::int from drive_kept_keys where node_id = n.id and by_other) as keys,
               (select count(*)::int from drive_kept_names where node_id = n.id and by_other) as names,
               (n.metadata_signer is null
                or not exists (select 1 from drive_kept_names k
                               where k.node_id = n.id and k.key_epoch = n.key_epoch)
                or exists (
                    select 1 from workspaces w
                    left join personal_workspaces pw on pw.workspace_id = w.id
                    left join group_memberships gm
                        on gm.group_id = w.group_id and gm.user_id = n.metadata_signer
                    where w.id = n.workspace_id
                      and (pw.user_id = n.metadata_signer
                           or (gm.state = 'active' and 'members' = any(gm.roles))))) as keep
        from drive_nodes n where n.id = ${nodeId}
    `);
    const { holder: theirs, keys, names, keep } = state.rows[0]!;
    if (theirs && input.seen) return 'ok';
    if (!theirs && (keys >= KEPT_MAX || names >= KEPT_MAX)) return 'full';
    if (keep)
        await tx.execute(sql`
            insert into drive_kept_names
                (node_id, metadata_version, workspace_id, key_epoch, metadata_envelope,
                 metadata_signer, metadata_signature, metadata_origin_envelope,
                 metadata_origin_key_envelope, metadata_origin_signer, metadata_origin_signature,
                 metadata_rekey_signature, by_other)
            select id, metadata_version, workspace_id, key_epoch, metadata_envelope,
                   metadata_signer, metadata_signature, metadata_origin_envelope,
                   metadata_origin_key_envelope, metadata_origin_signer, metadata_origin_signature,
                   metadata_rekey_signature, ${!theirs}
            from drive_nodes where id = ${nodeId}
            on conflict do nothing
        `);
    return 'ok';
}

/* An id list as one parameter. */
const uuids = (ids: readonly string[]) => sql`string_to_array(${ids.join(',')}, ',')::uuid[]`;

/* Everything kept for items: the owner's device found nothing lost, or they are deleted forever. */
export async function dropKept(tx: Tx, workspaceId: string, nodeIds: readonly string[]) {
    if (!nodeIds.length) return;
    const gone = await tx.execute<StepRef>(sql`
        with names as (delete from drive_kept_names where node_id = any(${uuids(nodeIds)}))
        delete from drive_kept_keys where node_id = any(${uuids(nodeIds)})
        returning parent_id, parent_key_epoch
    `);
    await dropSteps(tx, workspaceId, gone.rows);
}

/*
 * An item just given a new key by a key change (never one only wrapped again): its kept names are
 * under a key it no longer has, and go. Its kept keys stay until the change finishes: what is still
 * to be re-keyed inside may open only through one.
 */
export async function dropKeptNames(tx: Tx, nodeId: string) {
    await tx.execute(sql`delete from drive_kept_names where node_id = ${nodeId}`);
}

/* As a key change finishes, with the previous envelopes: the kept keys of the items it re-keyed. */
export async function dropReplacedKeys(tx: Tx, workspaceId: string, nodeIds: readonly string[]) {
    const gone = await tx.execute<StepRef>(sql`
        delete from drive_kept_keys k using drive_nodes n
        where n.id = k.node_id and k.node_id = any(${uuids(nodeIds)}) and k.key_epoch < n.key_epoch
        returning k.parent_id, k.parent_key_epoch
    `);
    await dropSteps(tx, workspaceId, gone.rows);
}

type StepRef = { parent_id: string; parent_key_epoch: number };

/*
 * The steps that only dropped keys led through. `freed` is all that can be reached from them;
 * `needed`, the part of it that another kept key, or a step outside it, still leads to. Worked out
 * as a whole rather than step by step: folders moved into each other at different times can
 * lead round in a circle, which counting references would never free.
 */
async function dropSteps(tx: Tx, workspaceId: string, refs: readonly StepRef[]) {
    if (!refs.length) return;
    const distinct = [
        ...new Map(refs.map((ref) => [`${ref.parent_id}:${ref.parent_key_epoch}`, ref])).values(),
    ];
    await tx.execute(sql`
        with recursive freed as (
            select * from unnest(
                ${uuids(distinct.map((ref) => ref.parent_id))},
                string_to_array(${distinct.map((ref) => ref.parent_key_epoch).join(',')}, ',')::int[]
            ) as r(node_id, key_epoch)
            union
            select s.parent_id, s.parent_key_epoch
            from freed f join drive_kept_steps s
                on s.workspace_id = ${workspaceId} and s.node_id = f.node_id
               and s.key_epoch = f.key_epoch
            where s.parent_id is not null
        ),
        needed as (
            select f.node_id, f.key_epoch from freed f
            where exists (select 1 from drive_kept_keys k
                          where k.parent_id = f.node_id and k.parent_key_epoch = f.key_epoch)
               or exists (select 1 from drive_kept_steps s
                          where s.parent_id = f.node_id and s.parent_key_epoch = f.key_epoch
                            and not exists (select 1 from freed o where o.node_id = s.node_id
                                                                    and o.key_epoch = s.key_epoch))
            union
            select s.parent_id, s.parent_key_epoch
            from needed n join drive_kept_steps s
                on s.workspace_id = ${workspaceId} and s.node_id = n.node_id
               and s.key_epoch = n.key_epoch
            where s.parent_id is not null
        )
        delete from drive_kept_steps s using freed f
        where s.workspace_id = ${workspaceId} and s.node_id = f.node_id
          and s.key_epoch = f.key_epoch
          and not exists (select 1 from needed n
                          where n.node_id = s.node_id and n.key_epoch = s.key_epoch)
    `);
}
