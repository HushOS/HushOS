import { eq, inArray, sql } from 'drizzle-orm';
import { db } from './client';
import type { Tx } from './drive';
import { memberHoldersOf, recordEvent, type RecordedEvent } from './notifications';
import { storageFigures } from './pool';
import { driveAddLinks, users, workspaces, type LinkNotice } from './schema';

/*
 * What is said about links that let people add files (docs/editable-links-design.md 7 and 10): that
 * files came, at most once a day, and once each that one takes a quarter of the storage, half of it,
 * or had no room for a file. What becomes due is noted on the link with the act itself, under its
 * lock; it is said after that (recordLinkNotices), so nobody who sends waits for it.
 */

const FILES_AGAIN_MS = 24 * 60 * 60 * 1000;

/* A file came whole: `bytes` is all the link brought that is whole and still here, this one included. */
export async function noteReceived(
    tx: Tx,
    link: { id: string; workspaceId: string },
    bytes: bigint,
) {
    const storage = await storageFigures(tx, link.workspaceId, { lock: false });
    const allowance = storage?.allowance ?? 0n;
    const passed: LinkNotice[] = [];
    if (allowance > 0n && bytes * 4n >= allowance) passed.push('link-quarter');
    if (allowance > 0n && bytes * 2n >= allowance) passed.push('link-half');
    const { due, told, filesToldAt } = await noticesOf(tx, link.id);
    const fresh = passed.filter((kind) => !told.includes(kind));
    // Past both at once, half says it all.
    const news = fresh.slice(-1);
    const again = !filesToldAt || Date.now() - filesToldAt.getTime() >= FILES_AGAIN_MS;
    if (again) news.push('link-files');
    if (!news.length) return;
    await tx
        .update(driveAddLinks)
        .set({
            noticesDue: [...new Set([...due, ...news])],
            noticesTold: [...told, ...fresh],
            ...(again ? { filesToldAt: new Date() } : {}),
        })
        .where(eq(driveAddLinks.id, link.id));
}

/* A file was refused for want of room, the link's own or the drive's. */
export async function noteFull(tx: Tx, linkId: string) {
    const { due, told } = await noticesOf(tx, linkId);
    if (told.includes('link-full')) return;
    await tx
        .update(driveAddLinks)
        .set({
            noticesDue: [...new Set<LinkNotice>([...due, 'link-full'])],
            noticesTold: [...told, 'link-full'],
        })
        .where(eq(driveAddLinks.id, linkId));
}

async function noticesOf(tx: Tx, linkId: string) {
    const [link] = await tx
        .select({
            due: driveAddLinks.noticesDue,
            told: driveAddLinks.noticesTold,
            filesToldAt: driveAddLinks.filesToldAt,
        })
        .from(driveAddLinks)
        .where(eq(driveAddLinks.id, linkId));
    return link!;
}

/*
 * Records what is due, of any link: so what a process that stopped left undone goes with the next.
 * Its maker is told; of the space also whoever manages the family, when the folder is a family's.
 */
export async function recordLinkNotices(limit = 50) {
    const links = await db
        .select({
            id: driveAddLinks.id,
            nodeId: driveAddLinks.nodeId,
            workspaceId: driveAddLinks.workspaceId,
            makerUserId: driveAddLinks.makerUserId,
            groupId: workspaces.groupId,
        })
        .from(driveAddLinks)
        .innerJoin(workspaces, eq(workspaces.id, driveAddLinks.workspaceId))
        .where(sql`${driveAddLinks.noticesDue} <> '{}'`)
        .orderBy(driveAddLinks.id)
        .limit(limit);
    const recorded: (RecordedEvent & { kind: LinkNotice })[] = [];
    for (const link of links) recorded.push(...(await recordNotices(link)));
    return recorded;
}

function recordNotices(link: {
    id: string;
    nodeId: string;
    workspaceId: string;
    makerUserId: string;
    groupId: string | null;
}) {
    return db.transaction(async (tx) => {
        const managers = link.groupId ? await memberHoldersOf(link.groupId, tx) : [];
        const everyone = [...new Set([link.makerUserId, ...managers])].sort();
        // People before the link, the order in which deleting an account takes them.
        await tx
            .select({ id: users.id })
            .from(users)
            .where(inArray(users.id, everyone))
            .orderBy(users.id)
            .for('key share');
        const [held] = await tx
            .select({ due: driveAddLinks.noticesDue })
            .from(driveAddLinks)
            .where(eq(driveAddLinks.id, link.id))
            .for('update');
        const recorded: (RecordedEvent & { kind: LinkNotice })[] = [];
        if (!held?.due.length) return recorded;
        const data = { workspaceId: link.workspaceId, nodeId: link.nodeId, linkId: link.id };
        for (const kind of held.due)
            for (const userId of kind === 'link-files' ? [link.makerUserId] : everyone) {
                const event = await recordEvent({ userId, kind, data }, tx);
                if (event) recorded.push({ ...event, kind });
            }
        await tx.update(driveAddLinks).set({ noticesDue: [] }).where(eq(driveAddLinks.id, link.id));
        return recorded;
    });
}
