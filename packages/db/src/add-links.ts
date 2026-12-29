import { and, asc, desc, eq, gt, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from './client';
import {
    changeable,
    lockForRevocation,
    lockWorkspace,
    MAX_DEPTH,
    raiseHeightBounds,
    reachableNodes,
    standing,
    transactionKeeping,
    walk,
    type Tx,
} from './drive';
import { endAddLinks } from './add-links-end';
import { familySharing, mayEnd } from './family-shares';
import { inFrozen } from './kept';
import { grantedByMember } from './membership';
import { driveAddLinks, users } from './schema';

/*
 * Links that let whoever has them add files to a folder (docs/editable-links-design.md 3, 6, 11 and
 * 17): making, listing, changing, stopping and opening one. Where a link ends because something else
 * did is in add-links-end.ts.
 *
 * Whoever may make a view link may make one of these. In a family folder every member sees that it
 * is there; its maker alone changes it, and its maker or a manager stops it.
 */

/* The most a folder takes, live ones only. */
export const MAX_ADD_LINKS_PER_NODE = 100;

/* Neither stopped nor past its end date. */
const live = () => and(isNull(driveAddLinks.revokedAt), gt(driveAddLinks.expiresAt, new Date()));

/* What a password goes into, made again together whenever it changes. */
export type AddLinkSeal = {
    salt: Buffer;
    box: Buffer;
    title: Buffer;
    makerRecord: Buffer;
    /* SHA-256 of the pass. */
    passHash: Buffer;
    hasPassword: boolean;
};

export type CreateAddLink = AddLinkSeal & {
    /* Made on the maker's device: the address's secret and every seal are bound to it. */
    id: string;
    workspaceId: string;
    nodeId: string;
    makerUserId: string;
    tokenHash: Buffer;
    spaceLimit: bigint | null;
    expiresAt: Date;
};

/* What a member of the drive sees of one. */
const listed = {
    id: driveAddLinks.id,
    workspaceId: driveAddLinks.workspaceId,
    nodeId: driveAddLinks.nodeId,
    makerUserId: driveAddLinks.makerUserId,
    hasPassword: driveAddLinks.hasPassword,
    spaceLimit: driveAddLinks.spaceLimit,
    expiresAt: sql<Date>`${driveAddLinks.expiresAt}`.mapWith(driveAddLinks.expiresAt),
    useCount: driveAddLinks.useCount,
    lastUsedAt: driveAddLinks.lastUsedAt,
    createdAt: driveAddLinks.createdAt,
};
/* What only its maker is given besides: how to show the address again, and what a change starts from. */
const makers = {
    generation: driveAddLinks.generation,
    salt: sql<Buffer>`${driveAddLinks.salt}`,
    title: sql<Buffer>`${driveAddLinks.title}`,
    makerRecord: sql<Buffer>`${driveAddLinks.makerRecord}`,
    waiting: driveAddLinks.waiting,
    // What it brought and is still here, as its limits count it but for what is on its way. The
    // table by its name: Drizzle leaves that out in a RETURNING, and `id` would be the inner one's.
    files: sql<number>`(drive_add_links.waiting + (
        select count(distinct v.object_id) from file_versions v
        where v.writer_link = drive_add_links.id and v.status <> 'purged'
    ))::int`,
    bytes: sql<string>`(
        select coalesce(sum(o.ciphertext_size), 0) from drive_objects o
        where o.id in (
            select v.object_id from file_versions v
            where v.writer_link = drive_add_links.id and v.status <> 'purged'
            union all
            select s.object_id from drive_sent_files s
            where s.link_id = drive_add_links.id and s.status = 'waiting'
        )
    )::text`,
};

/*
 * A new link on a live folder. The folder must have room for one more level, and keeps it: making
 * the link raises the height bounds as a file in the folder would, so no move takes it, or a folder
 * above it, to where a sent file could no longer go in.
 */
export async function createAddLink(input: CreateAddLink) {
    return transactionKeeping(['ok'], async (tx) => {
        // The family's setting before the workspace's lock, in the order a roster takes them (createLink).
        const family = await familySharing(tx, input.workspaceId, input.makerUserId);
        if (family.kind === 'refused') return { status: 'family-sharing' as const };
        await lockWorkspace(tx, input.workspaceId, input.makerUserId);
        const chain = await walk(tx, input.nodeId);
        if (!changeable(chain, input.workspaceId)) return { status: 'not-found' as const };
        if (chain.node.kind !== 'folder') return { status: 'not-folder' as const };
        if (chain.trashed) return { status: 'trashed' as const };
        if (await inFrozen(tx, input.nodeId)) return { status: 'frozen' as const };
        if (chain.depth + 1 > MAX_DEPTH) return { status: 'too-deep' as const };
        const there = await tx.$count(
            driveAddLinks,
            and(eq(driveAddLinks.nodeId, input.nodeId), live()),
        );
        if (there >= MAX_ADD_LINKS_PER_NODE) return { status: 'too-many-links' as const };
        const [link] = await tx
            .insert(driveAddLinks)
            .values(input)
            .onConflictDoNothing()
            .returning({ ...listed, ...makers });
        if (!link) return { status: 'conflict' as const };
        await raiseHeightBounds(
            tx,
            [
                ...chain.ancestors,
                {
                    id: chain.node.id,
                    parentId: chain.node.parent_id,
                    keyEpoch: chain.node.key_epoch,
                },
            ],
            0,
        );
        return { status: 'ok' as const, link };
    });
}

/* A folder's live links as `userId`, a member of the drive, may see them. */
export async function listAddLinks(workspaceId: string, nodeId: string, userId: string) {
    const rows = await db
        .select({ ...listed, ...makers })
        .from(driveAddLinks)
        .where(
            and(
                eq(driveAddLinks.workspaceId, workspaceId),
                eq(driveAddLinks.nodeId, nodeId),
                live(),
            ),
        )
        .orderBy(asc(driveAddLinks.createdAt));
    return rows.map(({ generation, salt, title, makerRecord, waiting, files, bytes, ...link }) => ({
        ...link,
        maker:
            link.makerUserId === userId
                ? { generation, salt, title, makerRecord, waiting, files, bytes }
                : null,
    }));
}

/*
 * The live links somebody made, in every drive, each with its folder: beside what else they share
 * (listLinksByGranter), and like that without those on a folder in the Trash.
 */
export async function listAddLinksByMaker(userId: string) {
    return db.transaction(async (tx) => {
        const rows = await tx
            .select({ ...listed, ...makers })
            .from(driveAddLinks)
            .where(
                and(
                    eq(driveAddLinks.makerUserId, userId),
                    live(),
                    grantedByMember(userId, driveAddLinks.workspaceId),
                ),
            )
            .orderBy(desc(driveAddLinks.createdAt));
        const nodes = await reachableNodes(tx, [...new Set(rows.map(({ nodeId }) => nodeId))]);
        return rows.flatMap(
            ({ generation, salt, title, makerRecord, waiting, files, bytes, ...link }) => {
                const node = nodes.get(link.nodeId);
                const maker = { generation, salt, title, makerRecord, waiting, files, bytes };
                return node ? [{ ...link, maker, node }] : [];
            },
        );
    });
}

/*
 * Changes a link: a new password (everything it goes into, sealed again), or a new title, end date
 * or space, or several of these. The address stays. A new password is a new generation, so visits
 * opened with the old one are over.
 *
 * Its maker alone, who alone can seal any of it. `generation` is the one they saw: sealed under
 * another, a title would open for no visitor, so a link whose password changed meanwhile is `stale`.
 * So is one with another title than `titleWas`, which a new password would otherwise put back.
 */
export async function updateAddLink(input: {
    userId: string;
    workspaceId: string;
    linkId: string;
    generation: number;
    seal?: AddLinkSeal;
    title?: Buffer;
    titleWas?: Buffer;
    expiresAt?: Date;
    spaceLimit?: bigint | null;
}) {
    return db.transaction(async (tx) => {
        // As updateLink: the family's setting, then the writer's standing under the workspace's lock.
        if ((await familySharing(tx, input.workspaceId, input.userId)).kind === 'refused')
            return { status: 'family-sharing' as const };
        await lockWorkspace(tx, input.workspaceId, input.userId);
        const [link] = await tx
            .select({
                makerUserId: driveAddLinks.makerUserId,
                generation: driveAddLinks.generation,
                spaceLimit: driveAddLinks.spaceLimit,
                title: driveAddLinks.title,
            })
            .from(driveAddLinks)
            .where(
                and(
                    eq(driveAddLinks.id, input.linkId),
                    eq(driveAddLinks.workspaceId, input.workspaceId),
                    live(),
                ),
            )
            .for('update');
        if (!link) return { status: 'not-found' as const };
        if (link.makerUserId !== input.userId) return { status: 'forbidden' as const };
        if (link.generation !== input.generation) return { status: 'stale' as const };
        if (input.titleWas && !link.title?.equals(input.titleWas))
            return { status: 'stale' as const };
        const [row] = await tx
            .update(driveAddLinks)
            .set({
                ...(input.title ? { title: input.title } : {}),
                ...(input.seal ? { ...input.seal, generation: link.generation + 1 } : {}),
                ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
                ...(input.spaceLimit !== undefined ? { spaceLimit: input.spaceLimit } : {}),
                // With other room than it had, that it has none is news again.
                ...(input.spaceLimit !== undefined && input.spaceLimit !== link.spaceLimit
                    ? {
                          noticesTold: sql`array_remove(${driveAddLinks.noticesTold}, 'link-full')`,
                      }
                    : {}),
            })
            .where(eq(driveAddLinks.id, input.linkId))
            .returning({ ...listed, ...makers });
        return { status: 'ok' as const, link: row! };
    });
}

/*
 * Stops a link, for good: there is no way back, and its address opens nothing from here on. Its
 * maker's to do, or a family manager's, whatever the family's setting says by now.
 */
export async function stopAddLink(workspaceId: string, linkId: string, userId: string) {
    return db.transaction(async (tx) => {
        if (!(await lockForRevocation(tx, workspaceId))) return 'not-found' as const;
        const [link] = await tx
            .select({ makerUserId: driveAddLinks.makerUserId, revokedAt: driveAddLinks.revokedAt })
            .from(driveAddLinks)
            .where(and(eq(driveAddLinks.id, linkId), eq(driveAddLinks.workspaceId, workspaceId)))
            .for('update');
        if (!link) return 'not-found' as const;
        if (!(await mayEnd(tx, workspaceId, userId, link.makerUserId))) return 'forbidden' as const;
        if (link.revokedAt) return 'ended' as const;
        await endAddLinks(tx, eq(driveAddLinks.id, linkId));
        return 'ok' as const;
    });
}

/*
 * The one link `which` names, while it takes files: it is live, its maker's account isn't suspended
 * and may still add to its folder (a family's manager can pause a member), and its folder is there
 * and outside the Trash. Null for anything else, and nothing says which. Only the end is an end: a
 * suspension, a pause or the Trash over, it opens again.
 */
export async function addLinkOpen(tx: Tx, which: SQL) {
    const [link] = await tx
        .select({
            id: driveAddLinks.id,
            workspaceId: driveAddLinks.workspaceId,
            nodeId: driveAddLinks.nodeId,
            makerUserId: driveAddLinks.makerUserId,
            generation: driveAddLinks.generation,
            hasPassword: driveAddLinks.hasPassword,
            spaceLimit: driveAddLinks.spaceLimit,
            salt: sql<Buffer>`${driveAddLinks.salt}`,
            box: sql<Buffer>`${driveAddLinks.box}`,
            title: sql<Buffer>`${driveAddLinks.title}`,
            passHash: sql<Buffer>`${driveAddLinks.passHash}`,
        })
        .from(driveAddLinks)
        .innerJoin(users, eq(users.id, driveAddLinks.makerUserId))
        .where(and(which, live(), isNull(users.suspendedAt)));
    if (!link) return null;
    const chain = await walk(tx, link.nodeId);
    if (!chain || chain.trashed) return null;
    return (await standing(tx, link.makerUserId, chain)).refused ? null : link;
}

/*
 * What a token opens (addLinkOpen). A token that never was, one of a link that ended (whose row no
 * longer holds it), one past its date and one of a suspended maker are one query that finds no row.
 */
export function resolveAddLink(tokenHash: Buffer) {
    return db.transaction((tx) => addLinkOpen(tx, eq(driveAddLinks.tokenHash, tokenHash)));
}

/*
 * A visit, counted at most once a minute a link, as a view link's (touchLink). No visitor is noted. By
 * the database's clock, and never back: the last use orders the files that come (sent-files.ts).
 */
export async function touchAddLink(linkId: string) {
    await db
        .update(driveAddLinks)
        .set({
            useCount: sql`${driveAddLinks.useCount} + 1`,
            lastUsedAt: sql`date_trunc('milliseconds', now())`,
        })
        .where(
            and(
                eq(driveAddLinks.id, linkId),
                live(),
                sql`(${driveAddLinks.lastUsedAt} is null or ${driveAddLinks.lastUsedAt} < now() - interval '1 minute')`,
            ),
        );
}
