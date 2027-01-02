import type { CryptoRequests, ReplacedLook, ReplacedVerdict } from '@hushos/crypto';
import type { FileAddress } from '@hushos/crypto/stored-pieces';
import { DriveApiError, type DriveApi, type NodeView, type ReplacedPage } from './api';
import { addressOf } from './file-address';
import { chainOf, foldersOf, pageOf, type KeptOptions, type RestoredItem } from './kept';
import { CHUNK_SIZE } from '@hushos/crypto/drive';
import { GUARD_LATE, GUARD_NOT_KEPT } from '@hushos/crypto/protocol';
import { MAX_KEPT_CONFIRM, THUMBNAIL_BATCH } from './protocol';
import { RECORD_UNSURE } from './trust';
import { isUnsent } from './write-gate';

/*
 * The device of someone who manages the family settling what a member's batch of a key change replaced
 * (ReplacedPage in api.ts), beside what moves and renames left (kept.ts). The decision is the worker's
 * (driveJudgeReplaced): records that are the same are confirmed, and an item where one isn't gets it
 * back in a key change, then is compared once more.
 *
 * As there, nothing is remembered between passes but where to go on from. The server keeps every row
 * until an item is confirmed, which a key change that puts something back doesn't do.
 */
const PAGES = 10;
const ONE_BY_ONE = 100;
/* The most key changes one pass makes. With more due, those in one folder are one change, the folder's. */
export const KEY_CHANGES = 25;
/* The most of the stored files one pass reads to tell two records apart. */
export const FILE_BYTES = 256 * 1024 * 1024;
/*
 * How often one item is put right on this device before it is left as it is. A record that is replaced
 * again and again would keep a device at it for as long as that goes on. A time nobody answered isn't
 * one of them, nor one that found another key change running, nor one that waits for something on this
 * device (`passesByItself`): they say nothing of the item.
 */
export const REPAIRS = 3;
/*
 * What passes by itself, and no item is to blame for: a family's guard isn't stored on this device yet, or
 * couldn't be, so its keys wait; or who wrote a name that goes back couldn't be checked just now.
 */
export const passesByItself = (error: unknown) =>
    error instanceof Error && [GUARD_LATE, GUARD_NOT_KEPT, RECORD_UNSURE].includes(error.message);
const unanswered = (error: unknown) =>
    error instanceof DriveApiError
        ? error.status < 400 || [408, 429, 502, 503, 504].includes(error.status)
        : isUnsent(error) || error instanceof TypeError || passesByItself(error);

export type ReplacedPass = {
    confirmed: number;
    restored: number;
    left: number;
    /* Those another look would find the same, as KeptPass has it, for as long as `reach` is the same. */
    leftAt: Map<string, number>;
    reach: string;
    retry: boolean;
    more: boolean;
    next: string | undefined;
};
export type ReplacedOptions = Omit<KeptOptions, 'known'> & {
    /*
     * Items earlier passes could do nothing about, and what this device could open then (`reach`): with
     * another, what was out of reach may not be, so all of them are looked at again.
     */
    known?: { items: ReadonlyMap<string, number>; reach: string };
    /* A moment for the next file; false once there is to be none. One is read at a time. */
    rest?: () => Promise<boolean>;
};

type Item = ReplacedPage['items'][number];
type PutBack = Extract<ReplacedVerdict, { do: 'put-back' }>;
/* The page as the server would send it for `ids` alone. */
function cutTo(page: ReplacedPage, ids: ReadonlySet<string>): ReplacedPage {
    if (page.items.every(({ node }) => ids.has(node.id))) return page;
    return {
        ...page,
        ...pageOf(page, ids),
        items: page.items.filter(({ node }) => ids.has(node.id)),
    };
}

export function createReplacedPass(does: {
    api: Pick<DriveApi, 'replaced' | 'confirmReplaced' | 'downloadUrls'>;
    /* What this device can open, as a word that changes when that does. */
    reach: (workspaceId: string) => Promise<string>;
    judge: (workspaceId: string, page: ReplacedPage) => Promise<ReplacedLook[]>;
    settle: (
        workspaceId: string,
        item: {
            id: string;
            changeSeq: number;
            files: CryptoRequests['driveSettleReplaced']['files'];
        },
    ) => Promise<ReplacedVerdict>;
}) {
    /* How often each item was put right here. */
    const repairs = new Map<string, number>();

    return async function settle(
        workspaceId: string,
        options: ReplacedOptions,
    ): Promise<ReplacedPass> {
        const { stands = () => true, rest = async () => stands(), onRestored } = options;
        const done: ReplacedPass = {
            confirmed: 0,
            restored: 0,
            left: 0,
            leftAt: new Map(),
            reach: await does.reach(workspaceId),
            retry: false,
            more: false,
            next: undefined,
        };
        const known =
            options.known?.reach === done.reach ? options.known.items : new Map<string, number>();
        /* Left items: the change number to remember each by, or null for one to look at again. */
        const left = new Map<string, number | null>();
        const due = new Map<string, { node: NodeView; inside: string[]; verdict: PutBack }>();
        /* Every item and folder a page had, for the one whose keys are changed. */
        const nodes = new Map<string, NodeView>();
        let bytes = 0;
        /* Files are left for the next pass, which begins with this page again. */
        let filesLeft = false;
        let judgedAlone = 0;
        function finish() {
            done.left = left.size;
            for (const [id, stamp] of left) if (stamp !== null) done.leftAt.set(id, stamp);
            return done;
        }

        /* One page: what is the same confirmed. True when an item on it changed meanwhile. */
        async function look(whole: ReplacedPage, after = false): Promise<boolean> {
            const folders = foldersOf(whole);
            for (const [id, { node }] of folders) nodes.set(id, node);
            const stampOf = (id: string) =>
                Math.max(...chainOf(folders, id).map(({ node }) => node.changeSeq ?? 0));
            const news = new Set<string>();
            for (const { node } of whole.items)
                if (known.get(node.id) === stampOf(node.id)) left.set(node.id, stampOf(node.id));
                else news.add(node.id);
            if (!news.size) return false;
            const page = cutTo(whole, news);
            const looks = await does.judge(workspaceId, page).catch((error: unknown) => {
                // The folder isn't open here yet, or the page can't be judged: nothing is decided.
                if (passesByItself(error)) done.retry = true;
                for (const id of news) left.set(id, null);
                return [] as ReplacedLook[];
            });
            const verdicts: ReplacedVerdict[] = [];
            const asks: Extract<ReplacedLook, { files: unknown }>[] = [];
            for (const each of looks)
                if ('verdict' in each) verdicts.push(each.verdict);
                else asks.push(each);
            // Most settle for next to nothing, so those go first.
            const weight = ({ files }: (typeof asks)[number]) =>
                files.reduce((sum, { size }) => sum + Math.min(size, CHUNK_SIZE), 0);
            for (const ask of asks.sort((a, b) => weight(a) - weight(b))) {
                // The store couldn't be reached for one: no other is asked until the next look.
                const over = bytes > 0 && bytes + weight(ask) > FILE_BYTES;
                if (over) filesLeft = true;
                if (over || done.retry || !(await rest())) {
                    left.set(ask.id, null);
                    continue;
                }
                bytes += weight(ask);
                verdicts.push(
                    await settled(
                        ask,
                        page.items.find(({ node }) => node.id === ask.id)!,
                    ),
                );
            }
            let again = false;
            const fine: { id: string; changeSeq: number }[] = [];
            for (const verdict of verdicts) {
                const { id, changeSeq } = verdict;
                left.delete(id);
                due.delete(id);
                if (verdict.do === 'confirm') fine.push({ id, changeSeq });
                else if (verdict.do === 'put-back') {
                    // Not right after its key change either: once more at the next look, up to a point.
                    if ((repairs.get(id) ?? 0) >= REPAIRS) left.set(id, stampOf(id));
                    else if (after) left.set(id, null);
                    else
                        due.set(id, {
                            node: folders.get(id)!.node,
                            inside: chainOf(folders, id)
                                .slice(1)
                                .map(({ node }) => node.id)
                                .reverse(),
                            verdict,
                        });
                } else if (verdict.for === 'fetch') {
                    left.set(id, null);
                    done.retry = true;
                } else if (verdict.for === 'unchecked') {
                    // Who wrote its name couldn't be told now: at the next look, which nothing hurries.
                    left.set(id, null);
                } else if (verdict.for !== 'alone' || page.items.length === 1)
                    left.set(id, stampOf(id));
                // Too much to try for all of them at once, so each from what is here, by itself.
                else if (judgedAlone++ < ONE_BY_ONE)
                    again = (await look(cutTo(page, new Set([id])), after)) || again;
                else {
                    left.set(id, null);
                    done.more = true;
                }
            }
            return (await confirm(fine)) || again;
        }
        async function settled(
            { id, changeSeq, files }: Extract<ReplacedLook, { files: unknown }>,
            item: Item,
        ) {
            const addresses = new Map<string, FileAddress>();
            for (let at = 0; at < files.length; at += THUMBNAIL_BATCH) {
                const some = files.slice(at, at + THUMBNAIL_BATCH).map((file) => file.versionId);
                const given = await does.api.downloadUrls(workspaceId, some);
                for (const { versionId, ...address } of given.urls)
                    addresses.set(versionId, addressOf(address));
            }
            return does.settle(workspaceId, {
                id,
                changeSeq,
                files: files.map(({ versionId }) => ({
                    versionId,
                    ...(addresses.get(versionId) ?? { url: null }),
                    contentNonce: item.versions.find((each) => each.id === versionId)!.contentNonce,
                })),
            });
        }
        async function confirm(items: { id: string; changeSeq: number }[]) {
            let stale = false;
            for (let at = 0; at < items.length; at += MAX_KEPT_CONFIRM) {
                const { results } = await does.api.confirmReplaced(
                    workspaceId,
                    items.slice(at, at + MAX_KEPT_CONFIRM),
                );
                for (const result of results)
                    if (result.status === 'confirmed') done.confirmed++;
                    else if (result.reason === 'stale') stale = true;
            }
            return stale;
        }

        let after = options.from;
        for (let pages = 0; ;) {
            if (!stands()) return finish();
            const ask = after ? { after } : {};
            const page = await does.api.replaced(workspaceId, ask);
            // Changed by someone meanwhile: judged once more from what is there now.
            if ((await look(page)) && stands())
                await look(await does.api.replaced(workspaceId, ask));
            if (filesLeft) {
                done.more = true;
                done.next = after;
                break;
            }
            after = page.nextCursor ?? undefined;
            if (!after) break;
            if (++pages === PAGES) {
                done.more = true;
                done.next = after;
                break;
            }
        }

        const targets = targetsOf(due, nodes);
        let changed = 0;
        for (const target of targets) {
            if (!stands()) return finish();
            const under = [...due].filter(
                ([id, { inside }]) => id === target || inside.includes(target),
            );
            if (changed++ === KEY_CHANGES) {
                done.more = true;
                done.next = options.from;
                break;
            }
            const tried = () => {
                for (const [id] of under) repairs.set(id, (repairs.get(id) ?? 0) + 1);
            };
            const outcome = await options.changeKeys(nodes.get(target)!).catch((error: unknown) => {
                if (!unanswered(error)) tried();
                throw error;
            });
            if (outcome !== 'busy') tried();
            if (outcome !== 'rekeyed') {
                for (const [id] of under) left.set(id, null);
                if (outcome === 'refused') continue;
                // One that runs, or can't finish, holds every other up. It can end with nothing
                // changed in the folder, so another look is due either way.
                done.retry = true;
                break;
            }
            // Compared once more: what is right now is confirmed, and said to have been put back.
            const ids = under.map(([id]) => id);
            for (let at = 0; at < ids.length; at += MAX_KEPT_CONFIRM) {
                const some = ids.slice(at, at + MAX_KEPT_CONFIRM);
                const before = new Map(some.map((id) => [id, due.get(id)!]));
                for (let from = some; from.length;) {
                    const page = await does.api.replaced(workspaceId, { items: from });
                    await look(page, true);
                    // Fewer than were asked for, where there was too much around them all.
                    const last = page.nextCursor;
                    from = last ? from.filter((id) => id > last) : [];
                }
                for (const [id, { inside, verdict }] of before) {
                    due.delete(id);
                    if (left.has(id)) continue;
                    done.restored++;
                    const item: RestoredItem = { id, workspaceId, by: verdict.by, inside };
                    onRestored?.(item);
                }
            }
        }
        for (const id of due.keys()) if (!left.has(id)) left.set(id, null);
        // Nothing to go on with at once then.
        if (done.retry) done.more = false;
        return finish();
    };
}

/*
 * The items to change the keys of, so that everything due goes back: each by itself, or the folder
 * above it that has no key here, and never one inside another. With more of them than a pass makes, those
 * in one folder become that folder, the fullest first; a family's top folder is never one.
 */
export function targetsOf(
    due: ReadonlyMap<string, { inside: string[]; verdict: { id: string; within: string | null } }>,
    nodes: ReadonlyMap<string, Pick<NodeView, 'parentId'>>,
) {
    let targets = new Set<string>();
    for (const [id, { verdict }] of due) {
        // Its folder can't be put right yet, so nor can it.
        if (verdict.within !== null && !due.has(verdict.within)) continue;
        targets.add(verdict.within ?? id);
    }
    const chainAbove = (id: string) => {
        const above: string[] = [];
        for (let at = nodes.get(id)?.parentId; at && !above.includes(at);) {
            above.push(at);
            at = nodes.get(at)?.parentId;
        }
        return above;
    };
    const outermost = () =>
        new Set([...targets].filter((id) => !chainAbove(id).some((each) => targets.has(each))));
    targets = outermost();
    while (targets.size > KEY_CHANGES) {
        const inside = new Map<string, number>();
        for (const id of targets) {
            const parent = nodes.get(id)?.parentId;
            if (parent && nodes.get(parent)?.parentId)
                inside.set(parent, (inside.get(parent) ?? 0) + 1);
        }
        const [fullest] = [...inside].sort(([, a], [, b]) => b - a);
        if (!fullest || fullest[1] < 2) break;
        targets.add(fullest[0]);
        targets = outermost();
    }
    return targets;
}
