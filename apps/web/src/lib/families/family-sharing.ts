import type { FamilyEnd, FamilySharesMark } from '@hushos/crypto';
import { MAX_FAMILY_SHARES, isListVersion, rowsInReach } from '@hushos/crypto/family-shares';
import type {
    FamilyCarried,
    FamilyKeyChange,
    FamilyLive,
    FamilyPair,
    FamilySharing,
} from '@hushos/drive/client';
import { onSignedOutElsewhere } from '@/lib/account/device-data';
import { deviceSession } from '@/lib/account/device-session';
import { groupsApi } from '@/lib/groups/api';

/*
 * Sharing from family folders on the web (docs/family-sharing-design.md): what
 * a family folder's Drive client and a roster call's rotations need beyond
 * the family's member list the worker holds.
 *
 * - The member list statements as served: a share's record and a version of
 *   the folder's list each name the one they were made under, which the
 *   worker keeps only if its digest is on the family's verified chain.
 * - This device's mark of each folder's list: the newest version it has seen
 *   at each member list version. A key change refuses a list older than it
 *   (a replay) and, for someone removed, carries only what this device saw
 *   listed before their removal. It is kept in this browser's storage per
 *   account and goes with everything else at sign-out (device-data.ts); a
 *   browser without it walks as a device that never saw the list, and says
 *   so (`fromRemoved`).
 */

/* Every member list statement of the family, version 1 first (route 5, paged). */
export async function familyRosters(groupId: string) {
    const statements: string[] = [];
    let after = 0;
    for (;;) {
        const page = await groupsApi.rosters(groupId, after);
        for (const roster of page.rosters) statements.push(roster.statement);
        if (page.next === null || page.rosters.length === 0) return statements;
        after = page.rosters.at(-1)!.version;
    }
}

/*
 * The mark only ever moves forward: two tabs that each read the list write their own marks, and
 * a tab that read an older version must not put its mark over the newer one (the next key
 * change would then take a replayed list). So a write merges into what is stored, row by member
 * list version, keeping the newer list version of each (mergeMarks), under a lock per account
 * and folder where the browser has Web Locks: from what is stored then, never from what this tab read
 * before it had the lock. Until its writes land, this tab reads them on top of what is stored.
 */
type Write = { mark: FamilySharesMark; seen: boolean };
type Held = { writes: Write[]; generation: number };
const unwritten = new Map<string, Held>();

/*
 * The session a write belongs to: nothing of an account is written once it signed out (the clean-up
 * has been through the storage by then), however long the write waited for its lock or its answer.
 */
export type SharesSession = { generation: number };
const sessionNow = (): SharesSession => ({ generation: deviceSession.generation() });
const stillOn = (session: SharesSession) =>
    deviceSession.open() && deviceSession.generation() === session.generation;
// Another tab signed out, and may have cleared this storage before this tab heard of it.
onSignedOutElsewhere(() => {
    unwritten.clear();
    try {
        for (const key of Object.keys(localStorage))
            if (/^hushos\.family-shares-(mark|number|pending):/.test(key))
                localStorage.removeItem(key);
    } catch {
        // No storage to clear.
    }
});

/*
 * The document number of the mark (FamilySharesMark.documentVersion) is also kept under a key of its
 * own, which a tab of a release from before it never writes: such a tab writes the mark back without
 * it, and with the number gone this browser could no longer tell a list written out of turn from an
 * older copy. Only ever raised. What an old tab still costs: the rows it writes may be from a list
 * taken at a later number than this key says, so a later list may read as out of turn where it is
 * older, and is repaired (never taken as it is) by a manager's device.
 */
const NUMBER = 'hushos.family-shares-number:';
function storedNumber(userId: string, workspaceId: string) {
    const value = Number(localStorage.getItem(`${NUMBER}${userId}:${workspaceId}`));
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
}
function storedMark(userId: string, workspaceId: string): FamilySharesMark | null {
    try {
        const stored = localStorage.getItem(`hushos.family-shares-mark:${userId}:${workspaceId}`);
        if (!stored) return null;
        const mark = JSON.parse(stored) as FamilySharesMark;
        const number = Math.max(mark.documentVersion ?? 0, storedNumber(userId, workspaceId));
        return number > 0 ? { ...mark, documentVersion: number } : mark;
    } catch {
        return null;
    }
}
export function readMark(userId: string, workspaceId: string): FamilySharesMark | null {
    const held = unwritten.get(`${userId}:${workspaceId}`);
    const stored = storedMark(userId, workspaceId);
    return held && stillOn(held) ? withWrites(stored, held) : stored;
}
/* Only the row a list was seen at counts as seen: the others are as this tab read them, maybe since moved on. */
function withWrites(stored: FamilySharesMark | null, { writes }: Held) {
    return writes.reduce((mark, write) => {
        const moved = mergeMarks(mark, movedMark(mark, write.mark));
        return write.seen
            ? mergeMarks(moved, { ...write.mark, seen: write.mark.seen.slice(-1) })
            : moved;
    }, stored);
}
const newestList = ({ mark }: Write) => Math.max(0, ...mark.seen.map((row) => row[1]));
export function writeMark(
    userId: string,
    workspaceId: string,
    mark: FamilySharesMark,
    /* Whether what the list holds counts as seen (FamilySharing.writeMark), or only its version does. */
    seen = false,
    session: SharesSession = sessionNow(),
) {
    if (!stillOn(session)) return;
    const key = `${userId}:${workspaceId}`;
    const held = unwritten.get(key);
    const write = { mark, seen };
    const before = held && stillOn(held) ? held.writes : [];
    const mine: Held = {
        // A list seen whole takes the place of everything before it but a later version (storage that
        // keeps refusing would otherwise leave every check's mark here).
        writes: seen
            ? [write, ...before.filter((other) => newestList(other) > newestList(write))]
            : [...before, write],
        generation: session.generation,
    };
    unwritten.set(key, mine);
    const store = () => {
        // Asked under the lock: the account may have signed out while this waited for it.
        if (!stillOn(session)) {
            if (unwritten.get(key) === mine) unwritten.delete(key);
            return;
        }
        try {
            const mark = withWrites(storedMark(userId, workspaceId), mine);
            localStorage.setItem(
                `hushos.family-shares-mark:${userId}:${workspaceId}`,
                JSON.stringify(mark),
            );
            if ((mark?.documentVersion ?? 0) > storedNumber(userId, workspaceId))
                localStorage.setItem(
                    `${NUMBER}${userId}:${workspaceId}`,
                    String(mark!.documentVersion),
                );
        } catch {
            // Storage refused (full, private browsing): kept in this tab, which goes on judging by
            // it, and written with the next mark that is.
            return;
        }
        if (unwritten.get(key) === mine) unwritten.delete(key);
    };
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks) return store();
    void locks.request(`family-shares-mark:${key}`, store).catch(() => {});
}

/* How many member list versions a mark keeps, as the worker keeps them (family-shares.ts). */
const MARK_ENTRIES = 64;

/*
 * A mark moved by an edit or a walk, whose list may have been read while someone who left was still
 * on the member list, who holds the folder's keys until they are marked left: its rows move the
 * newest version this device refuses to go behind, and of what each holds only what was seen before
 * (and is still listed) counts as seen. With nothing seen before, the first list it read does: what is
 * listed after it still ends.
 */
export function movedMark(from: FamilySharesMark | null, to: FamilySharesMark): FamilySharesMark {
    const held = from?.seen ?? [];
    return {
        ...to,
        seen: to.seen.map((row): typeof row => {
            const same = held.find((at) => at[0] === row[0] && at[1] === row[1]);
            if (same) return same;
            const seen = held.filter((at) => at[0] <= row[0] && at[3]).at(-1)?.[3];
            if (!seen) return row;
            const listed = row[3] && new Set(row[3]);
            return [row[0], row[1], row[2], listed ? seen.filter((at) => listed.has(at)) : seen];
        }),
    };
}

/*
 * Two marks as one: each member list version's row from whichever saw the newer list version
 * there (the second's, the later, on a tie, unless only the first holds that row's record set), the
 * newest 64 rows, and, newest first, the record sets that fit in what the worker takes. With them, in
 * the same value, the higher document number of the two: a row no list could have (rowsInReach)
 * goes, or it would stay the newest for good.
 */
export function mergeMarks(
    a: FamilySharesMark | null | undefined,
    b: FamilySharesMark | null | undefined,
): FamilySharesMark | null {
    if (!a && !b) return null;
    const number = Math.max(a?.documentVersion ?? 0, b?.documentVersion ?? 0) || undefined;
    // Each mark's rows as the worker reads them (rowsInReach): one kept before the number was
    // holds none above the other's number.
    const known = (mark: FamilySharesMark | null | undefined) =>
        rowsInReach(mark ?? null, mark?.documentVersion === undefined ? number : undefined);
    const rows = new Map<number, FamilySharesMark['seen'][number]>();
    for (const row of known(a)) rows.set(row[0], row);
    for (const row of known(b)) {
        const held = rows.get(row[0]);
        if (!held || row[1] > held[1] || (row[1] === held[1] && row[2] === held[2] && row[3]))
            rows.set(row[0], row);
    }
    const seen = [...rows.values()]
        .sort((x, y) => x[0] - y[0])
        .slice(-MARK_ENTRIES)
        .map((row) => [...row] as FamilySharesMark['seen'][number]);
    let total = 0;
    for (let index = seen.length - 1; index >= 0; index--) {
        const records = seen[index]![3];
        if (!records) continue;
        if (total + records.length > MAX_FAMILY_SHARES) seen[index]![3] = null;
        else total += records.length;
    }
    return number === undefined ? { seen } : { seen, documentVersion: number };
}

/*
 * What this account ended or replaced in a family folder and its list may still hold (FamilyEnd):
 * kept here, per account and folder, until a later write or the family's next check finds or leaves
 * the list without it (packages/drive client `listedOnce`). One an earlier release kept names only
 * the item and recipient, and is written back so. One with a field that doesn't read is no end, and
 * never passes for one of those.
 */
export function readPending(userId: string, workspaceId: string): FamilyEnd[] {
    try {
        const stored = localStorage.getItem(
            `hushos.family-shares-pending:${userId}:${workspaceId}`,
        );
        const parsed: unknown = stored ? JSON.parse(stored) : [];
        return Array.isArray(parsed) ? parsed.flatMap(endOf) : [];
    } catch {
        return [];
    }
}
function endOf(kept: unknown): FamilyEnd[] {
    if (typeof kept !== 'object' || kept === null) return [];
    const { nodeId, grantee, digest, addedAt, except, look, from, sent } = kept as Record<
        string,
        unknown
    >;
    if (typeof nodeId !== 'string' || typeof grantee !== 'string') return [];
    const reads = (value: unknown) => value === undefined || (typeof value === 'string' && !!value);
    // A look the device still owes the list, and that alone, is at no version.
    const at = look === undefined ? addedAt === undefined || isListVersion(addedAt) : addedAt === 0;
    const waits = from === undefined || (look !== undefined && isListVersion(from));
    const out = sent === undefined || (look !== undefined && Number.isFinite(sent));
    if (!reads(digest) || !reads(except) || !reads(look) || !at || !waits || !out) return [];
    return [{ nodeId, grantee, digest, addedAt, except, look, from, sent } as FamilyEnd];
}
export function writePending(
    userId: string,
    workspaceId: string,
    ends: FamilyEnd[],
    session: SharesSession = sessionNow(),
) {
    if (!stillOn(session)) return;
    try {
        if (ends.length === 0)
            localStorage.removeItem(`hushos.family-shares-pending:${userId}:${workspaceId}`);
        else
            localStorage.setItem(
                `hushos.family-shares-pending:${userId}:${workspaceId}`,
                JSON.stringify(ends),
            );
    } catch {
        // Storage refused: the removal is tried at once only, and the ending says it didn't finish.
    }
}

/*
 * A folder whose family ended here is owed nothing: what was goes, and an answer that comes after it
 * to a client made before it owes nothing either (`familySharing`). A family that comes back gets new
 * clients.
 */
const endedAt = new Map<string, number>();
let endings = 0;
export function endPending(userId: string, workspaceId: string) {
    endedAt.set(`${userId}:${workspaceId}`, ++endings);
    writePending(userId, workspaceId, []);
}

/*
 * What this tab's key changes did with a family's shares, for the manager who ran them. Kept until
 * the sign-out: someone is removed on one tab of the family's page and the shares are listed on
 * another, so whoever shows it may not be on the page when it comes. A removal gives every folder
 * new keys, and each reports for itself. What an item keeps is what its latest key change kept, so
 * no share is counted twice or left out; what ended adds up, never replaced by a later report.
 */
type FolderCarried = {
    kept: Map<string, { epoch: number; carried: number; fromRemoved: number }>;
    ended: number;
    listUnchecked: boolean;
};
type HeldCarried = {
    session: SharesSession;
    folders: Map<string, FolderCarried>;
    total: FamilyCarried;
};
const carried = new Map<string, HeldCarried>();
const carriedListeners = new Set<() => void>();
/* The same object until the next report: useSyncExternalStore reads it on every render. */
export function lastCarried(groupId: string) {
    const held = carried.get(groupId);
    return held && stillOn(held.session) ? held.total : null;
}
function keepCarried(groupId: string, session: SharesSession, change: FamilyKeyChange) {
    const held = carried.get(groupId);
    const folders = held && stillOn(held.session) ? held.folders : new Map<string, FolderCarried>();
    const folder = folders.get(change.workspaceId) ?? {
        kept: new Map(),
        ended: 0,
        listUnchecked: false,
    };
    folders.set(change.workspaceId, folder);
    for (const [id, item] of change.items) {
        folder.ended += item.ended;
        folder.listUnchecked ||= item.listUnchecked === true;
        if (item.carried)
            folder.kept.set(id, {
                epoch: change.epoch,
                carried: item.carried,
                fromRemoved: item.fromRemoved,
            });
        else folder.kept.delete(id);
    }
    if (change.whole)
        for (const [id, { epoch }] of folder.kept) if (epoch < change.epoch) folder.kept.delete(id);
    const total: FamilyCarried = { carried: 0, ended: 0, fromRemoved: 0 };
    for (const { kept, ended, listUnchecked } of folders.values()) {
        total.ended += ended;
        if (listUnchecked) total.listUnchecked = true;
        for (const item of kept.values()) {
            total.carried += item.carried;
            total.fromRemoved += item.fromRemoved;
        }
    }
    carried.set(groupId, { session, folders, total });
    for (const listener of carriedListeners) listener();
}
export function onFamilyCarried(listener: () => void) {
    carriedListeners.add(listener);
    return () => {
        carriedListeners.delete(listener);
    };
}

/* The same, for what this device's repair of a folder's list left out (packages/drive client `onRepaired`). */
type EndingShares = { groupId: string; workspaceId: string; ending: FamilyPair[] };
const endingListeners = new Set<(shares: EndingShares) => void>();
export function onSharesEnding(listener: (shares: EndingShares) => void) {
    endingListeners.add(listener);
    return () => {
        endingListeners.delete(listener);
    };
}

/*
 * A folder's live shares and links as the family's managers see them, with the record each was made
 * with. Anyone else is refused, and their device leaves a list that needs repair to a manager's.
 */
async function liveShares(groupId: string, workspaceId: string) {
    return liveOf(await groupsApi.familyShares(groupId), workspaceId);
}
/*
 * The managers' list as a repair goes by it. An answer with anything missing is no answer: read as
 * "none shared", or "no record", it would take live shares off the list.
 */
export function liveOf(
    { shares, links }: Awaited<ReturnType<typeof groupsApi.familyShares>>,
    workspaceId: string,
): FamilyLive[] {
    for (const at of [...shares, ...links])
        if (
            !at.id ||
            !at.workspaceId ||
            !at.nodeId ||
            // Null where it has none; one that is there is whole.
            (at.record !== null && !at.record?.statement)
        )
            throw new Error('The server’s answer was incomplete. Try again.');
    return [
        ...shares.map((share) => ({ ...share, to: share.grantee?.id ?? '' })),
        ...links.map((link) => ({ ...link, to: `link:${link.id}` })),
    ].flatMap((at) =>
        at.workspaceId === workspaceId
            ? [{ nodeId: at.nodeId, grantee: at.to, statement: at.record?.statement ?? null }]
            : [],
    );
}

/* A family folder's Drive client's sharing options. */
export function familySharing(
    userId: string,
    groupId: string,
    refresh?: () => Promise<void>,
): FamilySharing {
    // The session this folder's client was made in: an answer that comes after it ended writes nothing.
    const session = sessionNow();
    const madeAt = endings;
    return {
        rosters: () => familyRosters(groupId),
        ...(refresh ? { refresh } : {}),
        readMark: (workspaceId) => readMark(userId, workspaceId),
        writeMark: (workspaceId, mark, seen) => writeMark(userId, workspaceId, mark, seen, session),
        readPending: (workspaceId) => readPending(userId, workspaceId),
        writePending: (workspaceId, ends) => {
            if ((endedAt.get(`${userId}:${workspaceId}`) ?? 0) <= madeAt)
                writePending(userId, workspaceId, ends, session);
        },
        onCarried: (change) => {
            if (stillOn(session)) keepCarried(groupId, session, change);
        },
        live: (workspaceId) => liveShares(groupId, workspaceId),
        onRepaired: (workspaceId, ending) => {
            for (const listener of endingListeners) listener({ groupId, workspaceId, ending });
        },
    };
}

/*
 * What a manager is told when their device repaired a folder's list of shares and left out shares
 * still live, which the next key change of their items ends (packages/drive client `onRepaired`):
 * nothing when none were left out. The items by name where this device has them, up to three.
 */
export function endingWords(folder: string | null, names: readonly (string | null)[]) {
    if (names.length === 0) return null;
    const where = folder ? ` in “${folder}”` : '';
    const known = [...new Set(names.filter((name): name is string => name !== null))];
    const again = 'If someone loses access, share with them again.';
    if (known.length === 0 || names.includes(null) || known.length > 3)
        return `Some shares${where} will end. ${again}`;
    const listed =
        known.length === 1
            ? `“${known[0]}”`
            : `${known
                  .slice(0, -1)
                  .map((name) => `“${name}”`)
                  .join(', ')} and “${known.at(-1)}”`;
    return `Some shares of ${listed}${where} will end. ${again}`;
}

/* The report's line when the folder's list of shares did not read or check (`list-unreadable`, `list-mismatch`). */
export const LIST_UNCHECKED_WORDS =
    'This folder’s sharing couldn’t be checked, so some shares ended.';

/*
 * What a key change carried, in words for the manager who ran it (design 3,
 * "What the walker reports"); null when there was nothing to carry.
 */
export function carriedWords(report: FamilyCarried) {
    if (report.carried === 0 && report.ended === 0) return null;
    const lines = [report.carried === 1 ? '1 share kept.' : `${report.carried} shares kept.`];
    if (report.fromRemoved > 0)
        lines.push(
            report.fromRemoved === 1
                ? '1 was made by someone no longer in the family. Check it in Shared outside the family.'
                : `${report.fromRemoved} were made by people no longer in the family. Check them in Shared outside the family.`,
        );
    if (report.ended > 0)
        lines.push(report.ended === 1 ? '1 share ended.' : `${report.ended} shares ended.`);
    if (report.listUnchecked) lines.push(LIST_UNCHECKED_WORDS);
    return lines.join(' ');
}
