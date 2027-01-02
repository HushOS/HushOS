import { and, asc, desc, eq, gt, isNull, ne, not, or, sql, type SQL } from 'drizzle-orm';
import { db } from './client';
import {
    changeable,
    lockForRevocation,
    lockWorkspace,
    MAX_DEPTH,
    putDocumentIn,
    raiseHeightBounds,
    reachableNodes,
    standing,
    transactionKeeping,
    walk,
    type PutDocument,
    type Tx,
} from './drive';
import { endAddLinks, shutSentFiles } from './add-links-end';
import { owedKeys } from './edit-links';
import { familySharing, inFamily, isManager, mayEnd } from './family-shares';
import { inFrozen } from './kept';
import { grantedByMember } from './membership';
import { driveAddLinks, driveSentFiles, users, workspaceDocuments, workspaces } from './schema';

/*
 * Links that let whoever has them add files to a folder (docs/editable-links-design.md 3, 6, 11 and
 * 17): making, listing, changing, stopping and opening one. Where a link ends because something else
 * did is in add-links-end.ts.
 *
 * Whoever may make a view link may make one of these. In a family folder every member sees that it
 * is there, and its maker or a manager changes and stops it. It waits for no one person: what opens the
 * files is in the folder's document, which goes with every link that is made, and the link goes on once
 * its maker has gone (section 19). What a manager then has to choose is oweAddLinkChoices' to mark.
 */

/* The most a folder takes, live ones only. */
export const MAX_ADD_LINKS_PER_NODE = 100;
/*
 * And a whole drive: live ones, and any with files that wait. Whoever deletes the drive for good names each
 * of those (waiting.ts), as many as one request takes (MAX_WAITING_LINKS).
 */
export const MAX_ADD_LINKS_PER_DRIVE = 500;

/* Neither stopped nor past its end date. */
const live = () => and(isNull(driveAddLinks.revokedAt), gt(driveAddLinks.expiresAt, new Date()));
/*
 * For the drive's limit alone: on until an hour past its end. Each server goes by its own clock, so one that
 * is behind takes files through a link for a little longer, and those must find room in the limit too.
 */
const LIMIT_MARGIN_MS = 3_600_000;
const maybeOn = () =>
    and(
        isNull(driveAddLinks.revokedAt),
        gt(driveAddLinks.expiresAt, new Date(Date.now() - LIMIT_MARGIN_MS)),
    );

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

/* The kind of the document that opens what a family folder's links bring. */
export const ADD_LINKS_DOCUMENT = 'add-links';
/* It with a link's entry in it, over the version the device saw, under the folder's key of that version. */
export type LinksDocument = Pick<PutDocument, 'version' | 'envelope' | 'limits'> & {
    keyVersion: number;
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
    /* With every link on a family's folder, and with none in My files. */
    document?: LinksDocument;
    /* A new address: the link on the same folder that ends for this one. */
    replaces?: ReplacedLink;
};
/*
 * A link as whoever replaces it was shown it. Where another device has changed it since, or a manager has
 * settled it, the new one would undo that: it is refused, and they look again.
 */
export type ReplacedLink = {
    id: string;
    generation: number;
    title: Buffer;
    spaceLimit: bigint | null;
    expiresAt: Date;
    /* The choice it was waiting for; null for none. */
    since: Date | null;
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
    choice: driveAddLinks.choice,
    choiceSince: driveAddLinks.choiceSince,
};
/*
 * What its maker is given besides, and a family's managers but for the maker's record: what a change
 * starts from, and what it brought.
 */
const makers = {
    generation: driveAddLinks.generation,
    salt: sql<Buffer>`${driveAddLinks.salt}`,
    title: sql<Buffer>`${driveAddLinks.title}`,
    makerRecord: driveAddLinks.makerRecord,
    recordGeneration: driveAddLinks.recordGeneration,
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
 *
 * In a family's folder its entry in the folder's document goes with it: both land, or neither does. None
 * is made while the folder is owed new keys, since the document is under the one it has.
 */
export async function createAddLink(input: CreateAddLink) {
    return transactionKeeping(['ok'], async (tx) => {
        // The family's setting before the workspace's lock, in the order a roster takes them (createLink).
        const family = await familySharing(tx, input.workspaceId, input.makerUserId);
        if (family.kind === 'refused') return { status: 'family-sharing' as const };
        const { document, replaces, ...made } = input;
        if ((family.kind === 'family') !== (document !== undefined))
            return { status: 'document' as const };
        await lockWorkspace(tx, input.workspaceId, input.makerUserId);
        const chain = await walk(tx, input.nodeId);
        if (!changeable(chain, input.workspaceId)) return { status: 'not-found' as const };
        if (chain.node.kind !== 'folder') return { status: 'not-folder' as const };
        if (chain.trashed) return { status: 'trashed' as const };
        if (await inFrozen(tx, input.nodeId)) return { status: 'frozen' as const };
        if (chain.depth + 1 > MAX_DEPTH) return { status: 'too-deep' as const };
        if (await owedKeys(tx, input.workspaceId)) return { status: 'folder-owed-keys' as const };
        if (replaces !== undefined) {
            const [old] = await tx
                .select({
                    makerUserId: driveAddLinks.makerUserId,
                    generation: driveAddLinks.generation,
                    title: makers.title,
                    spaceLimit: driveAddLinks.spaceLimit,
                    expiresAt: listed.expiresAt,
                    since: driveAddLinks.choiceSince,
                })
                .from(driveAddLinks)
                .where(
                    and(
                        eq(driveAddLinks.id, replaces.id),
                        eq(driveAddLinks.workspaceId, input.workspaceId),
                        eq(driveAddLinks.nodeId, input.nodeId),
                        live(),
                    ),
                )
                .for('update');
            if (!old) return { status: 'replaced-gone' as const };
            if (!(await mayEnd(tx, input.workspaceId, input.makerUserId, old.makerUserId)))
                return { status: 'forbidden' as const };
            const same =
                old.generation === replaces.generation &&
                old.title.equals(replaces.title) &&
                old.spaceLimit === replaces.spaceLimit &&
                old.expiresAt.getTime() === replaces.expiresAt.getTime() &&
                old.since?.getTime() === replaces.since?.getTime();
            if (!same) return { status: 'replaced-changed' as const };
        }
        const there = await tx.$count(
            driveAddLinks,
            and(
                eq(driveAddLinks.nodeId, input.nodeId),
                live(),
                // It leaves its place to the new one.
                replaces === undefined ? undefined : ne(driveAddLinks.id, replaces.id),
            ),
        );
        if (there >= MAX_ADD_LINKS_PER_NODE) return { status: 'too-many-links' as const };
        // Under the drive's lock, which every file that comes takes too, so none gets past this.
        const inDrive = await tx.$count(
            driveAddLinks,
            and(
                eq(driveAddLinks.workspaceId, input.workspaceId),
                or(
                    // As above, but for what waits: that stays the old one's.
                    and(
                        maybeOn(),
                        replaces === undefined ? undefined : ne(driveAddLinks.id, replaces.id),
                    ),
                    gt(driveAddLinks.waiting, 0),
                ),
            ),
        );
        if (inDrive >= MAX_ADD_LINKS_PER_DRIVE) return { status: 'too-many-in-drive' as const };
        const put =
            document &&
            (await putDocumentIn(tx, {
                ...document,
                kind: ADD_LINKS_DOCUMENT,
                workspaceId: input.workspaceId,
            }));
        if (put && put.status !== 'ok') return { status: 'refused-document' as const, put };
        const [link] = await tx
            .insert(driveAddLinks)
            .values({ ...made, titleBy: input.makerUserId })
            .onConflictDoNothing()
            .returning({ ...listed, ...makers });
        if (!link) return { status: 'conflict' as const };
        if (replaces !== undefined) await endAddLinks(tx, eq(driveAddLinks.id, replaces.id));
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
        return {
            status: 'ok' as const,
            link: seenBy(input.makerUserId, false, link),
            document: put?.document ?? null,
        };
    });
}

/* A row as `userId` may see it: `manage` is a family manager's of a link somebody else made. */
function seenBy(
    userId: string,
    manager: boolean,
    {
        generation,
        salt,
        title,
        makerRecord,
        recordGeneration,
        waiting,
        files,
        bytes,
        ...link
    }: Made,
) {
    const manage = { generation, salt, title, waiting, files, bytes };
    const own = link.makerUserId === userId;
    return {
        ...link,
        // Every row with a maker has their record (the table's checks).
        maker: own ? { ...manage, makerRecord: makerRecord!, recordGeneration } : null,
        manage: !own && manager ? manage : null,
    };
}
type Made = Awaited<ReturnType<typeof readLinks>>[number];
const readLinks = (tx: Tx | typeof db, which: SQL) =>
    tx
        .select({ ...listed, ...makers })
        .from(driveAddLinks)
        .where(which)
        .orderBy(asc(driveAddLinks.createdAt), asc(driveAddLinks.id));

/* Whether `userId` manages the family whose folder this is: never in My files. */
async function manages(tx: Tx | typeof db, workspaceId: string, userId: string) {
    const [workspace] = await tx
        .select({ groupId: workspaces.groupId })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
    return !!workspace?.groupId && isManager(tx, workspace.groupId, userId);
}

/* A folder's live links as `userId`, a member of the drive, may see them. */
export async function listAddLinks(workspaceId: string, nodeId: string, userId: string) {
    const rows = await readLinks(
        db,
        and(eq(driveAddLinks.workspaceId, workspaceId), eq(driveAddLinks.nodeId, nodeId), live())!,
    );
    const manager = rows.length > 0 && (await manages(db, workspaceId, userId));
    return rows.map((row) => seenBy(userId, manager, row));
}

/*
 * Every link of a drive whose entry its document still needs: the live ones, on any folder, and which of
 * the ended ones have files that wait, or that were taken in and not read back yet. From one look, so
 * that none is on neither list. A device leaves the rest out of the document (section 19).
 */
export async function listDriveAddLinks(workspaceId: string, userId: string) {
    return db.transaction(
        async (tx) => {
            const inDrive = eq(driveAddLinks.workspaceId, workspaceId);
            const links = await readLinks(tx, and(inDrive, live())!);
            const ended = await tx
                .select({ id: driveAddLinks.id, nodeId: driveAddLinks.nodeId })
                .from(driveAddLinks)
                .where(
                    and(
                        inDrive,
                        not(live()!),
                        or(
                            isNull(driveAddLinks.revokedAt),
                            gt(driveAddLinks.waiting, 0),
                            sql`exists (select 1 from ${driveSentFiles} where ${driveSentFiles.linkId} = ${driveAddLinks.id}
                                and ${driveSentFiles.status} = 'taken')`,
                        ),
                    ),
                )
                .orderBy(driveAddLinks.id);
            const manager = links.length > 0 && (await manages(tx, workspaceId, userId));
            return { links: links.map((row) => seenBy(userId, manager, row)), ended };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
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
        return rows.flatMap((row) => {
            const node = nodes.get(row.nodeId);
            return node ? [{ ...seenBy(userId, false, row), node }] : [];
        });
    });
}

/*
 * Changes a link: a new password (everything it goes into, sealed again), or a new title, end date
 * or space, or several of these. The address stays. A new password is a new generation, so visits
 * opened with the old one are over.
 *
 * Its maker's to do, or a family manager's, who has from the folder's document what the maker's record
 * holds. `generation` is the one they saw: sealed under another, a title would open for no visitor, so a
 * link whose password changed meanwhile is `stale`. So is one with another title than `titleWas`, which a
 * new password would otherwise put back.
 *
 * The maker sends their record with a new password. Nobody else can seal one: the maker's stays as it was,
 * with the generation it is of, good for putting the link's entry back into the document and nothing else.
 *
 * Whoever sends a title is who it is by from then on. `titleWas` says that a new password's title is the one
 * there was, which the server can't check: of somebody else's it then names nobody.
 */
export async function updateAddLink(input: {
    userId: string;
    workspaceId: string;
    linkId: string;
    generation: number;
    seal?: Omit<AddLinkSeal, 'makerRecord'> & { makerRecord: Buffer | null };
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
                recordGeneration: driveAddLinks.recordGeneration,
                spaceLimit: driveAddLinks.spaceLimit,
                title: driveAddLinks.title,
                titleBy: driveAddLinks.titleBy,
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
        if (!(await mayEnd(tx, input.workspaceId, input.userId, link.makerUserId)))
            return { status: 'forbidden' as const };
        if (link.generation !== input.generation) return { status: 'stale' as const };
        if (input.titleWas && !link.title?.equals(input.titleWas))
            return { status: 'stale' as const };
        const own = link.makerUserId === input.userId;
        const { makerRecord, ...seal } = input.seal ?? { makerRecord: null };
        if (input.seal && (makerRecord !== null) !== own) return { status: 'record' as const };
        if (input.seal && (await owedKeys(tx, input.workspaceId)))
            return { status: 'folder-owed-keys' as const };
        const anew = input.title !== undefined || (input.seal && !input.titleWas);
        const resealed = input.seal && link.titleBy !== input.userId;
        const [row] = await tx
            .update(driveAddLinks)
            .set({
                ...(anew ? { titleBy: input.userId } : resealed ? { titleBy: null } : {}),
                ...(input.title ? { title: input.title } : {}),
                ...(input.seal ? { ...seal, generation: link.generation + 1 } : {}),
                ...(makerRecord ? { makerRecord, recordGeneration: null } : {}),
                ...(input.seal && !own && link.makerUserId
                    ? { recordGeneration: link.recordGeneration ?? link.generation }
                    : {}),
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
        return { status: 'ok' as const, link: seenBy(input.userId, !own, row!) };
    });
}

/*
 * A live link in a family's folder, held for a manager who decides about it. None of a manager who is
 * paused (lockWorkspace throws), and never one in My files.
 */
async function forManager(tx: Tx, at: { workspaceId: string; linkId: string; userId: string }) {
    await lockWorkspace(tx, at.workspaceId, at.userId);
    const [link] = await tx
        .select({
            groupId: workspaces.groupId,
            makerUserId: driveAddLinks.makerUserId,
            choice: driveAddLinks.choice,
            since: driveAddLinks.choiceSince,
        })
        .from(driveAddLinks)
        .innerJoin(workspaces, eq(workspaces.id, driveAddLinks.workspaceId))
        .where(
            and(
                eq(driveAddLinks.id, at.linkId),
                eq(driveAddLinks.workspaceId, at.workspaceId),
                live(),
            ),
        )
        .for('update', { of: driveAddLinks });
    if (!link?.groupId) return { status: 'not-found' as const };
    if (!(await isManager(tx, link.groupId, at.userId))) return { status: 'forbidden' as const };
    return { status: 'ok' as const, link: { ...link, groupId: link.groupId } };
}
async function choose(
    tx: Tx,
    { linkId, userId }: { linkId: string; userId: string },
    choice: { choice: 'lost' | null; choiceSince: SQL | null },
) {
    const [row] = await tx
        .update(driveAddLinks)
        .set(choice)
        .where(eq(driveAddLinks.id, linkId))
        .returning({ ...listed, ...makers });
    return { status: 'ok' as const, link: seenBy(userId, true, row!) };
}
/* Now, and later than the choice there was, by a millisecond at least: as finely as an app sends it back. */
export const nextChoice = sql`greatest(clock_timestamp(), ${driveAddLinks.choiceSince} + interval '1 millisecond')`;

/*
 * A manager keeps a link as it is, though whoever made it went. `since` is the choice they were shown: if
 * their going has become another since, a removal say, the manager is asked again.
 */
export async function keepAddLink(input: {
    workspaceId: string;
    linkId: string;
    userId: string;
    since: Date;
}) {
    return db.transaction(async (tx) => {
        const found = await forManager(tx, input);
        if (found.status !== 'ok') return found;
        const { choice, since } = found.link;
        if (!choice || since?.getTime() !== input.since.getTime())
            return { status: 'stale' as const };
        // Nobody could open what it would bring.
        if (choice === 'lost') return { status: 'lost' as const };
        return choose(tx, input, { choice: null, choiceSince: null });
    });
}

/*
 * A manager's device found no entry for a link in the folder's document, at `documentVersion` (0 for no
 * document). While its maker is in the family their device puts it back. Once they aren't, nobody can, so
 * the link takes nothing more until a manager gives it a new address or turns it off.
 */
export async function loseAddLink(input: {
    workspaceId: string;
    linkId: string;
    userId: string;
    documentVersion: number;
}) {
    return db.transaction(async (tx) => {
        const found = await forManager(tx, input);
        if (found.status !== 'ok') return found;
        const { makerUserId, groupId, choice } = found.link;
        if (makerUserId && (await inFamily(tx, groupId, makerUserId)))
            return { status: 'makers' as const };
        const [document] = await tx
            .select({ version: workspaceDocuments.version })
            .from(workspaceDocuments)
            .where(
                and(
                    eq(workspaceDocuments.workspaceId, input.workspaceId),
                    eq(workspaceDocuments.kind, ADD_LINKS_DOCUMENT),
                ),
            );
        if ((document?.version ?? 0) !== input.documentVersion) return { status: 'stale' as const };
        const choiceSince = choice === 'lost' ? sql`${driveAddLinks.choiceSince}` : nextChoice;
        await shutSentFiles(tx, [input.linkId]);
        return choose(tx, input, { choice: 'lost', choiceSince });
    });
}

/*
 * Stops a link, for good: there is no way back, and its address opens nothing from here on. Its
 * maker's to do, or a family manager's, whatever the family's setting says by now. `since` is the
 * choice the link was shown with, null for none, whoever asks: if it waits for another by now, or for none any
 * more, they are asked again.
 */
export async function stopAddLink(
    workspaceId: string,
    linkId: string,
    userId: string,
    since: Date | null,
) {
    return db.transaction(async (tx) => {
        if (!(await lockForRevocation(tx, workspaceId))) return 'not-found' as const;
        const [link] = await tx
            .select({
                makerUserId: driveAddLinks.makerUserId,
                revokedAt: driveAddLinks.revokedAt,
                since: driveAddLinks.choiceSince,
            })
            .from(driveAddLinks)
            .where(and(eq(driveAddLinks.id, linkId), eq(driveAddLinks.workspaceId, workspaceId)))
            .for('update');
        if (!link) return 'not-found' as const;
        if (!(await mayEnd(tx, workspaceId, userId, link.makerUserId))) return 'forbidden' as const;
        if (link.revokedAt) return 'ended' as const;
        if (link.since?.getTime() !== since?.getTime()) return 'stale' as const;
        await endAddLinks(tx, eq(driveAddLinks.id, linkId));
        return 'ok' as const;
    });
}

/*
 * The one link `which` names, while it takes files: it is live, and its folder is there and outside the
 * Trash. Whoever made it answers for it in My files, and in a family's folder while they are in the family:
 * their account isn't suspended, and they may still add to the folder. Once they aren't, it goes on by the
 * family's word: turning its setting for sharing off ends every such link there is (endDisallowedShares).
 *
 * `held`: a manager has paused its maker, or has still to choose what becomes of it. That passes, or may,
 * and whoever has the link is told so. For anything else it is `gone`, and nothing says which. Only the end
 * is an end: a suspension or the Trash over, it opens again.
 */
export async function addLinkOpen(tx: Tx, which: SQL) {
    const [found] = await tx
        .select({
            link: {
                id: driveAddLinks.id,
                workspaceId: driveAddLinks.workspaceId,
                nodeId: driveAddLinks.nodeId,
                makerUserId: driveAddLinks.makerUserId,
                titleBy: driveAddLinks.titleBy,
                generation: driveAddLinks.generation,
                hasPassword: driveAddLinks.hasPassword,
                spaceLimit: driveAddLinks.spaceLimit,
                salt: sql<Buffer>`${driveAddLinks.salt}`,
                box: sql<Buffer>`${driveAddLinks.box}`,
                title: sql<Buffer>`${driveAddLinks.title}`,
                passHash: sql<Buffer>`${driveAddLinks.passHash}`,
            },
            choice: driveAddLinks.choice,
            groupId: workspaces.groupId,
            suspendedAt: users.suspendedAt,
        })
        .from(driveAddLinks)
        .innerJoin(workspaces, eq(workspaces.id, driveAddLinks.workspaceId))
        .leftJoin(users, eq(users.id, driveAddLinks.makerUserId))
        .where(and(which, live()));
    if (!found) return { status: 'gone' as const };
    const { link, choice, groupId } = found;
    const chain = await walk(tx, link.nodeId);
    if (!chain || chain.purged || chain.trashed) return { status: 'gone' as const };
    const maker = link.makerUserId;
    if (!groupId || (maker && (await inFamily(tx, groupId, maker)))) {
        const { refused } = await standing(tx, maker, chain);
        if (found.suspendedAt || (refused && refused !== 'held'))
            return { status: 'gone' as const };
        if (refused) return { status: 'held' as const };
    }
    if (choice && choice !== 'left') return { status: 'held' as const };
    return { status: 'ok' as const, link };
}

/*
 * What a token opens (addLinkOpen). A token that never was, one of a link that ended (whose row no
 * longer holds it) and one past its date are one query that finds no row.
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
