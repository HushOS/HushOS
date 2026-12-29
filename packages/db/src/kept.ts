import { inArray, type SQL, sql } from 'drizzle-orm';
import type { db } from './client';
import type { Tx } from './drive';
import { driveKeptSteps, driveNodes, driveReplacedSteps } from './schema';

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
export async function isHolder(tx: Tx | typeof db, workspaceId: string, userId: string | null) {
    const found = await tx.execute<{ holder: boolean }>(
        sql`select ${holder(workspaceId, userId)} as holder`,
    );
    return found.rows[0]!.holder;
}

/*
 * Items frozen as a key change went by (docs/drive-design.md, "Items that don't open in a key change"):
 * nothing opened their key, so they and all in them keep their old ones. It hangs on the item, by a
 * kept row marked `frozen` at the key epoch it has, and not on its envelope or its place: whoever moves
 * it gives it neither new keys nor a way round this.
 */
export const isFrozen = (node: 'drive_nodes' | 'n' | 'up') => sql`exists (
    select 1 from drive_kept_keys f
    where f.node_id = ${sql.raw(node)}.id and f.frozen and f.key_epoch = ${sql.raw(node)}.key_epoch)`;

/*
 * Whether an item is frozen or in something that is, `but` one left out of it. Nothing may be sealed
 * there: whoever the key change was to shut out has the keys.
 */
export async function inFrozen(tx: Tx | typeof db, nodeId: string, but: string | null = null) {
    const found = await tx.execute<{ frozen: boolean }>(sql`
        with recursive up as (
            select id, parent_id, key_epoch, 1 as depth from drive_nodes where id = ${nodeId}
            union all
            select p.id, p.parent_id, p.key_epoch, up.depth + 1
            from drive_nodes p join up on p.id = up.parent_id where up.depth < 128
        )
        select exists (
            select 1 from up n where n.id is distinct from ${but}::uuid and ${isFrozen('n')}
        ) as frozen
    `);
    return found.rows[0]!.frozen;
}

/*
 * The one way out of a frozen folder that is neither the Trash nor deletion: the owner (or a manager)
 * takes out an item with a kept key, under the key that goes back (keepKey, `repaired`). It can't be
 * confirmed then before it has new keys, so what was sealed in there ends with the change.
 */
export async function maySaveFrom(
    tx: Tx,
    input: {
        workspaceId: string;
        nodeId: string;
        writer?: string | undefined;
        seen: boolean;
        sameKey?: boolean | undefined;
    },
) {
    if (!input.seen || input.sameKey) return false;
    if (!(await isHolder(tx, input.workspaceId, input.writer ?? null))) return false;
    return hasKeptKey(tx, input.nodeId);
}
/* Whether a key an item has had at its present epoch is kept, replaced by a write and not frozen. */
export async function hasKeptKey(tx: Tx, nodeId: string) {
    const found = await tx.execute<{ kept: boolean }>(sql`
        select exists (
            select 1 from drive_kept_keys k join drive_nodes n on n.id = k.node_id
            where n.id = ${nodeId} and k.key_epoch = n.key_epoch and not k.frozen
        ) as kept
    `);
    return found.rows[0]!.kept;
}

/*
 * Kept rows that outlive a key change of their item: it carried a part of it that opened with nothing,
 * while some of what is kept was out of reach. They stay for as long as that part does. A past key that isn't
 * sealed under the item's present one (history.ts) is such a part, and an earlier version whose key somebody named
 * that no manager's device has compared yet.
 */
const HELD = sql`k.held and (n.metadata_unopened or exists (
    select 1 from file_versions v where v.node_id = n.id and v.unopened and v.status = 'ready')
    or exists (select 1 from file_versions v where v.node_id = n.id and v.key_id_waits)
    or exists (select 1 from drive_history_keys h where h.node_id = n.id
               and (h.key_envelope is null or h.key_epoch <> n.key_epoch)))`;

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
 */
/*
 * The most keys and names of one item that other people's writes may leave waiting. Past it only the
 * owner (or a manager) moves or renames the item, until their device has settled it: it bounds what
 * that device is made to read and try, and someone who reaches it has nothing honest to lose.
 */
export const MAX_KEPT_BY_OTHERS = 100;
async function full(tx: Tx, nodeId: string) {
    const found = await tx.execute<{ full: boolean }>(sql`
        select (select count(*) from drive_kept_keys where node_id = ${nodeId} and by_other)
             + (select count(*) from drive_kept_names where node_id = ${nodeId} and by_other)
             + (select count(*) from drive_replaced_keys where node_id = ${nodeId})
             + (select count(*) from drive_replaced_parts where node_id = ${nodeId} and kind = 'name')
             >= ${MAX_KEPT_BY_OTHERS} as full
    `);
    return found.rows[0]!.full;
}

/* False, with nothing kept, when the writer may not: the caller refuses the write (MAX_KEPT_BY_OTHERS). */
export async function keepKey(
    tx: Tx,
    input: Replacing & {
        /* The folders above the item before this write, root first. */
        above: readonly string[];
        sameKey?: boolean;
        changeSeq: number;
        /* A key change's own write, which the limit never refuses: it would leave the change waiting. */
        always?: boolean;
    },
): Promise<boolean> {
    const { workspaceId, nodeId, changeSeq } = input;
    const writer = input.writer ?? null;
    const state = await tx.execute<{ holder: boolean; any: boolean }>(sql`
        select ${holder(workspaceId, writer)} as holder,
               exists (select 1 from drive_kept_keys k
                       where k.node_id = n.id and k.key_epoch = n.key_epoch) as any
        from drive_nodes n where n.id = ${nodeId}
    `);
    const { holder: theirs, any } = state.rows[0]!;
    if (theirs && input.seen && !any) return true;
    if (!theirs && !input.always && (await full(tx, nodeId))) return false;
    await keepSteps(tx, workspaceId, nodeId, input.above);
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
    return true;
}

/*
 * The wrapped keys above an item, copied up to the top folder. For each folder, at the epoch its
 * child names: its envelope of that epoch, the present one or, while a key change runs, the
 * previous; and every key kept for it at that epoch, since a swapped key has the same epoch as the
 * one it replaced and only opening the child tells which it was.
 *
 * Every present envelope is followed all the way up, even when its step is here already: someone can
 * put a wrap in place before the key it opens under, so what stood above it then may not be what
 * opens it now. A kept key's own path was copied when it was kept.
 *
 * Read by id and followed here: as one recursive statement its cost was guessed from the kept rows
 * there are, and Postgres now and then compiled it for longer than it ran, under the workspace's lock.
 */
export async function keepSteps(
    tx: Tx,
    workspaceId: string,
    nodeId: string,
    /* The folders above it, root first. */
    above: readonly string[],
    into: typeof driveKeptSteps | typeof driveReplacedSteps = driveKeptSteps,
) {
    const ids = [...above, nodeId];
    const rows = await tx
        .select({
            id: driveNodes.id,
            parentId: driveNodes.parentId,
            keyEnvelope: driveNodes.keyEnvelope,
            keyEpoch: driveNodes.keyEpoch,
            parentKeyEpoch: driveNodes.parentKeyEpoch,
            prevKeyEnvelope: driveNodes.prevKeyEnvelope,
            prevKeyEpoch: driveNodes.prevKeyEpoch,
            prevParentKeyEpoch: driveNodes.prevParentKeyEpoch,
        })
        .from(driveNodes)
        .where(inArray(driveNodes.id, ids));
    const byId = new Map(rows.map((row) => [row.id, row]));
    const steps: (typeof driveKeptSteps.$inferInsert)[] = [];
    const groups: { id: string; epoch: number }[] = [];
    let epochs = new Set([byId.get(nodeId)!.parentKeyEpoch]);
    for (const id of [...above].reverse()) {
        const folder = byId.get(id)!;
        const { parentId } = folder;
        const named = new Set<number>();
        const step = { workspaceId, nodeId: id, parentId };
        if (epochs.has(folder.keyEpoch)) {
            const { keyEpoch, parentKeyEpoch } = folder;
            const keyEnvelope = folder.keyEnvelope!;
            steps.push({ ...step, keyEpoch, keyEnvelope, parentKeyEpoch, previous: false });
            named.add(parentKeyEpoch);
        }
        if (folder.prevKeyEnvelope && epochs.has(folder.prevKeyEpoch!)) {
            const keyEpoch = folder.prevKeyEpoch!;
            const parentKeyEpoch = folder.prevParentKeyEpoch!;
            const keyEnvelope = folder.prevKeyEnvelope;
            steps.push({ ...step, keyEpoch, keyEnvelope, parentKeyEpoch, previous: true });
            named.add(parentKeyEpoch);
        }
        for (const epoch of epochs) groups.push({ id, epoch });
        epochs = named;
    }
    if (steps.length) await tx.insert(into).values(steps).onConflictDoNothing();
    // Copied where they are: a folder may have more than one request's worth of parameters.
    await tx.execute(sql`
        insert into ${into}
            (workspace_id, node_id, key_epoch, key_envelope, parent_id, parent_key_epoch, previous)
        select k.workspace_id, k.node_id, k.key_epoch, k.key_envelope, k.parent_id,
               k.parent_key_epoch, false
        from unnest(${uuids(groups.map((group) => group.id))},
                    string_to_array(${groups.map((group) => group.epoch).join(',')}, ',')::int[])
                 as g(id, epoch)
        join drive_kept_keys k on k.node_id = g.id and k.key_epoch = g.epoch
        on conflict do nothing
    `);
}

/*
 * Before a rename replaces an item's name (the whole metadata envelope, its colour and attributes
 * with it). Keeps the first at the item's epoch, and any later one that someone other than the
 * writer gave: only what a person writes over a name of their own goes. A rename by the owner or a
 * manager who has seen the item as it is keeps nothing, unless the item has a kept key: the oldest
 * name at its epoch is what says which of its keys is the right one (kept-cases.md), so nobody
 * replaces that one without a trace while there is more than one to choose from. False as keepKey's.
 */
export async function keepName(tx: Tx, input: Replacing): Promise<boolean> {
    const { workspaceId, nodeId } = input;
    const writer = input.writer ?? null;
    const theirs = await isHolder(tx, workspaceId, writer);
    if (!theirs && (await full(tx, nodeId))) return false;
    await tx.execute(sql`
        insert into drive_kept_names
            (node_id, metadata_version, workspace_id, key_epoch, metadata_envelope,
             metadata_signer, metadata_signature, metadata_origin_envelope,
             metadata_origin_key_envelope, metadata_origin_signer, metadata_origin_signature,
             metadata_rekey_signature, unopened, by_other)
        select n.id, n.metadata_version, n.workspace_id, n.key_epoch, n.metadata_envelope,
               n.metadata_signer, n.metadata_signature, n.metadata_origin_envelope,
               n.metadata_origin_key_envelope, n.metadata_origin_signer, n.metadata_origin_signature,
               n.metadata_rekey_signature, n.metadata_unopened, ${!theirs}
        from drive_nodes n
        where n.id = ${nodeId}
          and not (${input.seen && theirs}
                   and not exists (select 1 from drive_kept_keys k
                                   where k.node_id = n.id and k.key_epoch = n.key_epoch))
          and (n.metadata_signer is distinct from ${writer}::uuid
               or not exists (select 1 from drive_kept_names k
                              where k.node_id = n.id and k.key_epoch = n.key_epoch))
        on conflict do nothing
    `);
    return true;
}

/* An id list as one parameter. */
export const uuids = (ids: readonly string[]) =>
    sql`string_to_array(${ids.join(',')}, ',')::uuid[]`;
const hexes = (ids: readonly Buffer[]) =>
    sql`string_to_array(${ids.map((id) => id.toString('hex')).join(',')}, ',')`;

/* Everything kept for items: they are deleted forever, or `settled`: the owner's device found nothing lost. */
export async function dropKept(
    tx: Tx,
    workspaceId: string,
    nodeIds: readonly string[],
    settled = false,
) {
    if (!nodeIds.length) return;
    const but = settled ? sql`and not (${HELD})` : sql``;
    const gone = await tx.execute<StepRef & { node_id: string; frozen: boolean }>(sql`
        with names as (
            delete from drive_kept_names k using drive_nodes n
            where n.id = k.node_id and k.node_id = any(${uuids(nodeIds)}) ${but}
        )
        delete from drive_kept_keys k using drive_nodes n
        where n.id = k.node_id and k.node_id = any(${uuids(nodeIds)}) ${but}
        returning k.parent_id, k.parent_key_epoch, k.node_id, k.frozen
    `);
    await dropSteps(tx, workspaceId, await withOwnSteps(tx, workspaceId, gone.rows));
}

/*
 * Before a key change's batch from someone who doesn't manage the family gives an item a new key: the
 * item's key, its name and each version's record as they are, until a manager's device has compared them
 * with what took their place (kept-repair.ts, listReplaced).
 *
 * Of a part that is here already only who replaced it since is noted: a version's content key never
 * changes and a name only with its version number, so the first record is what any later one has to say.
 * The key, and the folders' above it, are copied only for a part that wasn't here. What a move or a
 * rename left waiting goes along, since a new key ends that (dropKeptNames, dropReplacedKeys).
 */
export async function keepReplaced(
    tx: Tx,
    input: {
        workspaceId: string;
        nodeId: string;
        writer: string;
        /* The change number of the batch's write. */
        changeSeq: number;
        /* The folders above the item, root first: asked for only when something is copied. */
        above: () => Promise<readonly string[]>;
        /*
         * Only its name, which a manager's own batch puts an earlier one in place of, since it opens
         * with none of the item's keys: until the item is confirmed, as a rename would keep it.
         */
        nameOnly?: boolean;
        /*
         * The batch leaves the earlier versions as they are, but for the name of a key it gives one: the past keys
         * it brings an entry for in place of the one there is (history.ts, keepReplacedHistory).
         */
        ring?: { entries: readonly Buffer[] } | null;
    },
) {
    const { workspaceId, nodeId, nameOnly = false, ring = null } = input;
    // Those it touches: the present one, and those nobody who may has said the key of.
    const touched = ring
        ? sql`and (v.superseded_at is null or v.key_id is null or v.key_id_waits)`
        : sql``;
    const by = nameOnly ? sql`'{}'::uuid[]` : sql`array[${input.writer}::uuid]`;
    const { rows } = await tx.execute<{ added: boolean }>(sql`
        insert into drive_replaced_parts
            (workspace_id, node_id, kind, metadata_version, version_id, key_epoch, envelope, signer,
             signature, origin_envelope, origin_key_envelope, origin_signer, origin_signature,
             rekey_signature, unopened, replaced_by)
        select n.workspace_id, n.id, 'name', n.metadata_version, null::uuid, n.key_epoch,
               n.metadata_envelope, n.metadata_signer, n.metadata_signature, n.metadata_origin_envelope,
               n.metadata_origin_key_envelope, n.metadata_origin_signer, n.metadata_origin_signature,
               n.metadata_rekey_signature, n.metadata_unopened, ${by}
        from drive_nodes n where n.id = ${nodeId}
        union all
        select k.workspace_id, k.node_id, 'name', k.metadata_version, null, k.key_epoch,
               k.metadata_envelope, k.metadata_signer, k.metadata_signature, k.metadata_origin_envelope,
               k.metadata_origin_key_envelope, k.metadata_origin_signer, k.metadata_origin_signature,
               k.metadata_rekey_signature, k.unopened, '{}'::uuid[]
        from drive_kept_names k join drive_nodes n on n.id = k.node_id
        where k.node_id = ${nodeId} and k.key_epoch = n.key_epoch
          and k.metadata_version < n.metadata_version and not ${nameOnly}
        union all
        select v.workspace_id, v.node_id, 'version', null, v.id, n.key_epoch, v.content_key_envelope,
               v.signer, v.signature, v.origin_envelope, v.origin_key_envelope, v.origin_signer,
               v.origin_signature, v.rekey_signature, v.unopened, ${by}
        from file_versions v join drive_nodes n on n.id = v.node_id
        where v.node_id = ${nodeId} and v.status = 'ready' and not ${nameOnly} ${touched}
        on conflict on constraint drive_replaced_parts_once do update
            set replaced_by = drive_replaced_parts.replaced_by || excluded.replaced_by
            where not drive_replaced_parts.replaced_by @> excluded.replaced_by
        returning xmax = 0 as added
    `);
    /*
     * The key the batch ends is the only way to an earlier version still under it, and to an entry sealed under it
     * that is kept with this batch: kept as well where the parts were kept before, until a manager's device has
     * compared the file.
     */
    const ends =
        ring && !nameOnly
            ? await tx.execute<{ any: boolean }>(sql`
                  select exists (
                      select 1 from file_versions v join drive_nodes n on n.id = v.node_id
                      where v.node_id = ${nodeId} and v.status = 'ready' and v.superseded_at is not null
                        and (v.key_id is null or not exists (
                            select 1 from drive_history_keys h
                            where h.node_id = v.node_id and h.key_id = v.key_id)))
                      or exists (
                      select 1 from drive_history_keys h
                      where h.node_id = ${nodeId} and h.key_envelope is not null
                        and encode(h.key_id, 'hex') = any(${hexes(ring.entries)})
                        and not exists (select 1 from drive_replaced_history r
                                        where r.node_id = h.node_id and r.key_id = h.key_id)) as any`)
            : null;
    if (!rows.some((row) => row.added) && !ends?.rows[0]!.any) return;
    await keepSteps(tx, workspaceId, nodeId, await input.above(), driveReplacedSteps);
    await tx.execute(sql`
        insert into drive_replaced_keys
            (node_id, replaced_seq, workspace_id, key_envelope, key_epoch, parent_id, parent_key_epoch)
        select id, ${input.changeSeq}, workspace_id, key_envelope, key_epoch, parent_id, parent_key_epoch
        from drive_nodes where id = ${nodeId}
        union all
        select k.node_id, k.replaced_seq, k.workspace_id, k.key_envelope, k.key_epoch, k.parent_id,
               k.parent_key_epoch
        from drive_kept_keys k join drive_nodes n on n.id = k.node_id
        where k.node_id = ${nodeId} and k.key_epoch = n.key_epoch and not k.frozen
        on conflict do nothing
    `);
}

/*
 * Whether an earlier version of the file `node` is under a key it has no entry for, as a change named and closed that
 * one before the file was set aside in it (previousEntriesBack). Until its next new keys only what was kept opens it.
 */
export const asideWithPast = (node: SQL) => sql`(
    exists (select 1 from drive_kept_keys own join drive_nodes at on at.id = own.node_id
            where own.node_id = ${node} and (own.frozen or own.repaired) and own.key_epoch = at.key_epoch)
    and exists (select 1 from file_versions past
                where past.node_id = ${node} and past.status = 'ready' and past.superseded_at is not null
                  and past.key_id is not null and not exists (
                      select 1 from drive_history_keys held
                      where held.node_id = past.node_id and held.key_id = past.key_id)))`;

/*
 * What keepReplaced kept for items: a manager's device has confirmed them, or they are deleted for good.
 * Or of some of a file's versions alone, deleted for good, with the keys only they were under. A file that carries its past keys
 * keeps every key until it is confirmed: an earlier version, or an entry that was kept, may need one that no part
 * was kept with.
 */
export async function dropReplaced(
    tx: Tx,
    workspaceId: string,
    nodeIds: readonly string[],
    versionIds: readonly string[] | null = null,
) {
    if (!nodeIds.length) return;
    const only = versionIds === null ? sql`` : sql`and version_id = any(${uuids(versionIds)})`;
    const carries =
        versionIds === null
            ? sql``
            : sql`and not exists (select 1 from drive_history_keys h where h.node_id = k.node_id)
                  and not exists (select 1 from file_versions v
                                  where v.node_id = k.node_id and v.status = 'ready' and v.unopened
                                    and v.key_id is null and v.superseded_at is not null)`;
    const parts = await tx.execute<{ one: number }>(sql`
        with gone as (
            delete from drive_replaced_parts where node_id = any(${uuids(nodeIds)}) ${only} returning 1
        )
        select 1 as one from gone limit 1`);
    if (!parts.rows.length) return;
    const gone = await tx.execute<StepRef>(sql`
        delete from drive_replaced_keys k
        where k.node_id = any(${uuids(nodeIds)})
          and not exists (select 1 from drive_replaced_parts p
                          where p.node_id = k.node_id and p.key_epoch = k.key_epoch)
          ${carries}
        returning k.parent_id, k.parent_key_epoch
    `);
    await dropSteps(tx, workspaceId, gone.rows, 'replaced');
}

/*
 * The items of `workspaces` with something keepReplaced kept, and every folder above one: what the
 * clean-ups that run by themselves pass over, however old it is. Somebody who may delete still can.
 */
export const withReplaced = (inWorkspaces: SQL) => sql`
    with recursive up as (
        select distinct p.node_id as id from drive_replaced_parts p where p.workspace_id in (${inWorkspaces})
        union
        select n.parent_id from drive_nodes n join up on up.id = n.id where n.parent_id is not null
    )
    select id from up`;

/* Whether anything keepReplaced kept is of the item or of something in it, in the Trash too. */
export async function hasReplacedIn(tx: Tx, workspaceId: string, nodeId: string) {
    const { rows } = await tx.execute<{ has: boolean }>(
        sql`select ${nodeId}::uuid in (${withReplaced(sql`${workspaceId}::uuid`)}) as has`,
    );
    return rows[0]!.has;
}

/*
 * An item just given a new key by a key change (never one only wrapped again): its kept names are
 * under a key it no longer has, and go. Its kept keys stay until the change finishes: what is still
 * to be re-keyed inside may open only through one.
 *
 * In a family folder a member who doesn't manage the family may run the key change an ended share
 * owes, and so drops what was kept, unchecked by a manager.
 *
 * `hold`: something of it was carried that a key out of reach may open, a past key say, and all that is kept stays
 * (HELD). Called once the item has its new records and marks.
 */
export async function dropKeptNames(tx: Tx, nodeId: string, hold = false) {
    if (hold)
        await tx.execute(sql`
            with names as (update drive_kept_names set held = true where node_id = ${nodeId})
            update drive_kept_keys set held = true where node_id = ${nodeId}
        `);
    else
        await tx.execute(sql`
            delete from drive_kept_names k using drive_nodes n
            where n.id = k.node_id and k.node_id = ${nodeId} and not (${HELD})
        `);
}

/* As a key change finishes, with the previous envelopes: the kept keys of the items it re-keyed, but a frozen one's. */
export async function dropReplacedKeys(tx: Tx, workspaceId: string, nodeIds: readonly string[]) {
    const gone = await tx.execute<StepRef & { node_id: string; frozen: boolean }>(sql`
        delete from drive_kept_keys k using drive_nodes n
        where n.id = k.node_id and k.node_id = any(${uuids(nodeIds)}) and k.key_epoch < n.key_epoch
          and not (${HELD}) and not ${isFrozen('n')}
        returning k.parent_id, k.parent_key_epoch, k.node_id, k.frozen
    `);
    await dropSteps(tx, workspaceId, await withOwnSteps(tx, workspaceId, gone.rows));
}
/* And with a freeze, the steps of the item itself: a key a freeze took out of it is one (freezeNodeIn). */
async function withOwnSteps(
    tx: Tx,
    workspaceId: string,
    gone: readonly (StepRef & { node_id: string; frozen: boolean })[],
): Promise<StepRef[]> {
    const thawed = gone.filter((row) => row.frozen).map((row) => row.node_id);
    if (!thawed.length) return [...gone];
    const own = await tx.execute<StepRef>(sql`
        select distinct node_id as parent_id, key_epoch as parent_key_epoch from drive_kept_steps
        where workspace_id = ${workspaceId} and node_id = any(${uuids(thawed)})`);
    return [...gone, ...own.rows];
}

/*
 * Before a recursive statement over the steps, until the transaction ends. Its cost is guessed far
 * too high when many items share a path, and compiling it for that takes longer than running it.
 */
export const NO_JIT = sql`set local jit = off`;

type StepRef = { parent_id: string; parent_key_epoch: number };

/*
 * The steps that only dropped keys led through. `freed` is all that can be reached from them;
 * `needed`, the part of it that another kept key, or a step outside it, still leads to, and what a
 * folder still frozen has: what is in there may name a key of it that is nowhere else. Worked out
 * as a whole rather than step by step: folders moved into each other at different times can
 * lead round in a circle, which counting references would never free.
 */
async function dropSteps(
    tx: Tx,
    workspaceId: string,
    refs: readonly StepRef[],
    of: 'kept' | 'replaced' = 'kept',
) {
    if (!refs.length) return;
    const distinct = [
        ...new Map(refs.map((ref) => [`${ref.parent_id}:${ref.parent_key_epoch}`, ref])).values(),
    ];
    const steps = sql.raw(`drive_${of}_steps`);
    const keys = sql.raw(`drive_${of}_keys`);
    const frozen =
        of === 'kept'
            ? sql`or exists (select 1 from drive_kept_keys k where k.node_id = f.node_id and k.frozen)`
            : sql``;
    await tx.execute(NO_JIT);
    await tx.execute(sql`
        with recursive freed as (
            select * from unnest(
                ${uuids(distinct.map((ref) => ref.parent_id))},
                string_to_array(${distinct.map((ref) => ref.parent_key_epoch).join(',')}, ',')::int[]
            ) as r(node_id, key_epoch)
            union
            select s.parent_id, s.parent_key_epoch
            from freed f join ${steps} s
                on s.workspace_id = ${workspaceId} and s.node_id = f.node_id
               and s.key_epoch = f.key_epoch
            where s.parent_id is not null
        ),
        needed as (
            select f.node_id, f.key_epoch from freed f
            where exists (select 1 from ${keys} k
                          where k.parent_id = f.node_id and k.parent_key_epoch = f.key_epoch)
               ${frozen}
               or exists (select 1 from ${steps} s
                          where s.parent_id = f.node_id and s.parent_key_epoch = f.key_epoch
                            and not exists (select 1 from freed o where o.node_id = s.node_id
                                                                    and o.key_epoch = s.key_epoch))
            union
            select s.parent_id, s.parent_key_epoch
            from needed n join ${steps} s
                on s.workspace_id = ${workspaceId} and s.node_id = n.node_id
               and s.key_epoch = n.key_epoch
            where s.parent_id is not null
        )
        delete from ${steps} s using freed f
        where s.workspace_id = ${workspaceId} and s.node_id = f.node_id
          and s.key_epoch = f.key_epoch
          and not exists (select 1 from needed n
                          where n.node_id = s.node_id and n.key_epoch = s.key_epoch)
    `);
}
