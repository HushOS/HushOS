import type { KeptVerdict, NodeMetadata } from '@hushos/crypto';
import {
    DriveApiError,
    type DriveApi,
    type KeptItemView,
    type KeptPage,
    type NodeView,
} from './api';
import { MAX_KEPT_CONFIRM } from './protocol';
import { isUnsent } from './write-gate';

/*
 * The owner's device (a manager's, in a family folder) settling what the server kept when someone
 * else's move or rename replaced it (KeptPage in api.ts). The decision is the worker's
 * (driveJudgeKept); here is what is done about it, one bounded pass at a time: honest moves are
 * confirmed, and an item whose key or name was lost gets it back, then new keys.
 *
 * Nothing is remembered between passes but where to go on from. The server keeps every row until an
 * item is settled, so a pass that stops anywhere (a lock, a closed tab, no network) is taken up by the
 * next one, here or on another device, from what is left.
 */

/* The most pages one pass reads. A page is 200 items: 2,000 honest moves are one pass. */
const PAGES = 10;
/* The most items one pass asks for one by one; and once it has as many to change the keys of, it reads no further. */
const ONE_BY_ONE = 100;
const KEY_CHANGES = 25;
/* How often a page is read again when an item on it changed meanwhile, before it is left for the next pass. */
const TRIES = 3;

/* An item that has its key or its name back, after whose write (KeptVerdict `by`), and the folders it is in. */
export type RestoredItem = {
    id: string;
    workspaceId: string;
    by: string | null;
    inside: string[];
};
export type KeptPass = {
    /* Items confirmed, given new keys, and given a key or a name back. */
    confirmed: number;
    rekeyed: number;
    restored: number;
    /* Items left as they are for now: in the Trash, in a key change, or not to be opened by this client. */
    left: number;
    /*
     * Those of them that another look would find the same until they, or a folder above them, change:
     * each with the newest change number among those. The caller hands them back (`known`).
     */
    leftAt: Map<string, number>;
    /*
     * One of them failed for a reason that passes with nothing in the drive changed (its folder not to
     * be written just then, a key change running): another look is due, whatever the feed says.
     */
    retry: boolean;
    /* The bounds ended it: another would go on, from `next` (from the top without it). */
    more: boolean;
    next: string | undefined;
};
export type KeptOptions = {
    from?: string;
    /* Items earlier passes could do nothing about (`leftAt`): not looked at while nothing about them changed. */
    known?: ReadonlyMap<string, number>;
    /* False once nothing more is to be done here (a lock, the tab hidden): the pass ends between two steps. */
    stands?: () => boolean;
    /* An item has its key or its name back. */
    onRestored?: (item: RestoredItem) => void;
    /*
     * Gives an item new keys. `busy` when another key change runs, and `unopened` when this one can't
     * finish: either ends the pass, since it holds every other up. `refused`: this item can't have any.
     * `already`: it has them, from another tab or device.
     */
    changeKeys: (
        node: NodeView,
    ) => Promise<'rekeyed' | 'already' | 'busy' | 'unopened' | 'outdated' | 'refused'>;
};

type Repair = Extract<KeptVerdict, { do: 'repair' }>;

/* An item and the folders above it, as a page has them, the item first. */
export function chainOf(folders: ReadonlyMap<string, KeptItemView>, id: string) {
    const chain: KeptItemView[] = [];
    for (
        let at = folders.get(id);
        at && !chain.includes(at);
        at = folders.get(at.node.parentId ?? '')
    )
        chain.push(at);
    return chain;
}
export const foldersOf = (page: KeptPage) =>
    new Map([...page.above, ...page.items].map((each) => [each.node.id, each]));
/*
 * The page as the server would send it for `ids` alone: those items, the folders above them and above
 * their kept keys, and the steps those lead to. It is all here already, so nothing is asked for.
 */
export function pageOf(page: KeptPage, ids: ReadonlySet<string>): KeptPage {
    const folders = foldersOf(page);
    const items = page.items.filter(({ node }) => ids.has(node.id));
    const above = new Set<KeptItemView>();
    for (const item of items)
        for (const from of [item.node.id, ...item.keys.map((key) => key.parentId)])
            for (const each of chainOf(folders, from)) if (!ids.has(each.node.id)) above.add(each);
    const under = new Map<string, KeptPage['steps']>();
    for (const step of page.steps) {
        const at = `${step.nodeId}:${step.keyEpoch}`;
        const there = under.get(at);
        if (there) there.push(step);
        else under.set(at, [step]);
    }
    const refs = [...items, ...above].flatMap(({ keys }) =>
        keys.map((key) => `${key.parentId}:${key.parentKeyEpoch}`),
    );
    const steps: KeptPage['steps'] = [];
    const seen = new Set<string>();
    for (let at = refs.shift(); at !== undefined; at = refs.shift()) {
        if (seen.has(at)) continue;
        seen.add(at);
        for (const step of under.get(at) ?? []) {
            steps.push(step);
            if (step.parentId) refs.push(`${step.parentId}:${step.parentKeyEpoch}`);
        }
    }
    return { ...page, items, above: [...above], steps };
}

export function createKeptPass(does: {
    api: Pick<DriveApi, 'kept' | 'confirmKept'>;
    judge: (
        workspaceId: string,
        page: KeptPage,
    ) => Promise<{ verdicts: KeptVerdict[]; names: { id: string; metadata: NodeMetadata }[] }>;
    /* Opens the folders' keys, the outermost first, so something can be wrapped under the last. */
    open: (folders: NodeView[]) => Promise<unknown>;
    /* The item's right key under `to`, as the ordinary move from the item as `node` has it. */
    putBack: (node: NodeView, to: NodeView) => Promise<NodeView>;
    /* The name sealed again under the item's key, as the ordinary rename; `was` is the record it comes from. */
    rename: (
        node: NodeView,
        was: KeptItemView['names'][number] | NodeView,
        metadata: NodeMetadata,
    ) => Promise<NodeView>;
}) {
    /* The page could not be judged: what no honest server sends, or this client can't read it. */
    class Undecided extends Error {
        constructor(readonly cause: unknown) {
            super('This page decides nothing.');
        }
    }
    const stale = (error: unknown) => error instanceof DriveApiError && error.code === 'stale';
    /*
     * Whether a failure is of the pass, not of the item it came at: no network, a server in trouble or
     * asking for a rest, access gone, or writes held back. After anything else the rest goes on.
     */
    const endsPass = (error: unknown) =>
        error instanceof DriveApiError
            ? error.status < 400 ||
              error.status >= 500 ||
              [401, 403, 408, 429].includes(error.status)
            : isUnsent(error) || error instanceof TypeError;
    /*
     * Whether the server refused the item as it stands, so it would again until something about it
     * changes. A key change ends without touching the item, and what the worker refuses (a key not
     * opened yet, a family it can't write to just then) says nothing about the item at all.
     */
    const refusesItem = (error: unknown) =>
        error instanceof DriveApiError && error.code !== 'rotating';

    /*
     * A page that can't be judged ends the pass with that much left, and no more to do at once: the
     * same page would say the same, until something in the drive changes.
     */
    return async function settle(workspaceId: string, options: KeptOptions): Promise<KeptPass> {
        const done: KeptPass = {
            confirmed: 0,
            rekeyed: 0,
            restored: 0,
            left: 0,
            leftAt: new Map(),
            retry: false,
            more: false,
            next: undefined,
        };
        try {
            return await pass(workspaceId, options, done);
        } catch (error) {
            if (!(error instanceof Undecided)) throw error;
            return { ...done, left: done.left + 1, more: false, next: undefined };
        }
    };
    async function pass(
        workspaceId: string,
        options: KeptOptions,
        done: KeptPass,
    ): Promise<KeptPass> {
        const { stands = () => true, onRestored, changeKeys } = options;
        /* Items to give new keys, by id, with the folders each is in, and what it is restored by if only they do it. */
        const due = new Map<string, { node: NodeView; inside: string[]; by?: string | null }>();
        /* Left items: the change number to remember each by, or null for one to look at again. */
        const left = new Map<string, number | null>();
        const known = options.known ?? new Map<string, number>();
        const stampOf = (folders: ReadonlyMap<string, KeptItemView>, id: string) =>
            Math.max(...chainOf(folders, id).map(({ node }) => node.changeSeq ?? 0));
        function finish() {
            done.left = left.size;
            for (const [id, stamp] of left) if (stamp !== null) done.leftAt.set(id, stamp);
            return done;
        }
        const opened = new Set<string>();
        async function open(folders: NodeView[]) {
            const shut = folders.filter((each) => !opened.has(`${each.id}:${each.changeSeq}`));
            if (shut.length) await does.open(shut);
            for (const each of shut) opened.add(`${each.id}:${each.changeSeq}`);
        }
        function restored(node: NodeView, by: string | null, inside: string[]) {
            done.restored++;
            onRestored?.({ id: node.id, workspaceId, by, inside });
        }
        /* Inside a folder still to be put right, each with its number. */
        const waiting = new Map<string, number>();
        let judgedAlone = 0;
        let tooMany = false;

        async function confirm(items: { id: string; changeSeq: number }[]) {
            let stale = false;
            for (let at = 0; at < items.length; at += MAX_KEPT_CONFIRM) {
                const { results } = await does.api.confirmKept(
                    workspaceId,
                    items
                        .slice(at, at + MAX_KEPT_CONFIRM)
                        .map((item) => ({ ...item, everyKeptKeyIsThePresentOne: true as const })),
                );
                for (const result of results)
                    if (result.status === 'confirmed') done.confirmed++;
                    else if (result.reason === 'stale') stale = true;
                    else left.set(result.id, null);
            }
            return { stale };
        }

        /* A key and a name back where they are missing. False when the item changed meanwhile. */
        async function repair(page: KeptPage, names: Map<string, NodeMetadata>, verdict: Repair) {
            const folders = foldersOf(page);
            const item = folders.get(verdict.id)!;
            let node = item.node;
            const above = chainOf(folders, verdict.id)
                .slice(1)
                .map((each) => each.node)
                .reverse();
            let inside = above.map(({ id }) => id);
            // Nothing is sealed in a frozen item: the change that gives it new keys puts its name back.
            const inChange = verdict.name !== null && verdict.newKeys && node.frozen === true;
            try {
                // Named by the page and not on it: what the judge would have left waiting.
                if (above.at(-1)?.id !== node.parentId) throw new Error('Its folder is missing.');
                await open(above);
                if (verdict.key?.back) {
                    // Out of a folder that never opens, to the top one: the folder it came from may
                    // be shared with other people by now, who could then open it.
                    const to = verdict.key.out ? above[0]! : above.at(-1)!;
                    node = await does.putBack(node, to);
                    if (verdict.key.out) inside = [to.id];
                }
                const name = names.get(verdict.id);
                if (verdict.name !== null && name && !inChange) {
                    const was =
                        item.names.find((each) => each.metadataVersion === verdict.name) ??
                        item.node;
                    node = await does.rename(node, was, name);
                }
            } catch (error) {
                // Changed by someone meanwhile: judged again from what is there now.
                if (stale(error)) return false;
                if (endsPass(error)) throw error;
                const refused = refusesItem(error);
                left.set(verdict.id, refused ? stampOf(folders, verdict.id) : null);
                if (!refused) done.retry = true;
                return true;
            }
            const whole = !inChange && (verdict.key === null || verdict.key.back);
            if (whole && (verdict.key || verdict.name !== null)) restored(node, verdict.by, inside);
            if (verdict.newKeys)
                due.set(node.id, { node, inside, ...(whole ? {} : { by: verdict.by }) });
            // Nothing but this name was wrong, and nothing has changed but by putting it back.
            else if (verdict.name !== null)
                await confirm([{ id: node.id, changeSeq: node.changeSeq ?? 0 }]);
            // Its key is back and no name of it can be read: there is more to do once it has one.
            else left.set(node.id, null);
            return true;
        }
        /*
         * One page: what is fine confirmed, what isn't repaired. What an earlier pass left is passed over,
         * and only there as a folder above something else.
         */
        async function look(whole: KeptPage) {
            const folders = foldersOf(whole);
            const news = new Set<string>();
            for (const { node } of whole.items) {
                const stamp = stampOf(folders, node.id);
                if (known.get(node.id) === stamp) left.set(node.id, stamp);
                else news.add(node.id);
            }
            if (!news.size) return false;
            return judge(news.size === whole.items.length ? whole : pageOf(whole, news));
        }
        async function judge(page: KeptPage): Promise<boolean> {
            const folders = foldersOf(page);
            const { verdicts, names } = await does
                .judge(workspaceId, page)
                .catch((error: unknown) => {
                    throw new Undecided(error);
                });
            const fine = verdicts.filter((verdict) => verdict.do === 'confirm');
            let { stale: again } = fine.length
                ? await confirm(fine.map(({ id, changeSeq }) => ({ id, changeSeq })))
                : { stale: false };
            const toSeal = new Map(names.map(({ id, metadata }) => [id, metadata]));
            for (const verdict of verdicts) {
                const { id } = verdict;
                waiting.delete(id);
                left.delete(id);
                if (!stands()) return false;
                if (verdict.do === 'repair') {
                    if (!(await repair(page, toSeal, verdict))) again = true;
                } else if (verdict.do === 'wait' && verdict.for === 'folder')
                    waiting.set(id, stampOf(folders, id));
                else if (verdict.do === 'wait' && verdict.for === 'alone') {
                    // Too much to try for all of them at once, so each from what is here, by itself.
                    if (page.items.length === 1) left.set(id, stampOf(folders, id));
                    else if (judgedAlone++ < ONE_BY_ONE)
                        again = (await judge(pageOf(page, new Set([id])))) || again;
                    else tooMany = true;
                } else if (verdict.do !== 'confirm') left.set(id, stampOf(folders, id));
            }
            return again;
        }
        async function byItself(id: string) {
            for (let tries = 1; stands(); tries++) {
                const again = await look(await does.api.kept(workspaceId, { item: id }));
                if (!again || tries === TRIES) return;
            }
        }

        let after = options.from;
        for (let pages = 0; ;) {
            if (!stands()) return finish();
            const page = await does.api.kept(workspaceId, after ? { after } : {});
            let again = await look(page);
            for (let tries = 1; again && tries < TRIES && stands(); tries++)
                again = await look(await does.api.kept(workspaceId, after ? { after } : {}));
            // Once some of those were settled, or are known, the same page has the rest.
            if (tooMany) {
                const learned = [...left].some(
                    ([id, stamp]) => stamp !== null && known.get(id) !== stamp,
                );
                done.more = done.confirmed + done.restored > 0 || learned;
                done.next = after;
                break;
            }
            after = page.nextCursor ?? undefined;
            if (!after) break;
            if (++pages === PAGES || due.size >= ONE_BY_ONE) {
                done.more = true;
                done.next = after;
                break;
            }
        }
        // Inside a folder that has its key back by now, perhaps: again for as long as any comes free.
        let asked = 0;
        for (let before = Infinity; waiting.size && waiting.size < before && done.restored;) {
            before = waiting.size;
            // As they are now: looking at one may take it off the list, or put it back.
            const asking = [...waiting.keys()];
            for (const id of asking) {
                if (!stands()) return finish();
                if (asked++ >= ONE_BY_ONE) break;
                await byItself(id);
            }
        }
        for (const [id, stamp] of waiting) left.set(id, stamp);

        // One change for all that is in an item, whatever else in it is due.
        let changed = 0;
        for (const { node, inside, by } of due.values()) {
            if (inside.some((id) => due.has(id))) continue;
            if (!stands()) return finish();
            if (changed++ === KEY_CHANGES) {
                done.more = true;
                done.next = options.from;
                break;
            }
            const outcome = await changeKeys(node);
            if (outcome === 'rekeyed' || outcome === 'already') {
                done.rekeyed++;
                if (by !== undefined) restored(node, by, inside);
                continue;
            }
            left.set(node.id, null);
            if (outcome === 'refused') continue;
            // One that runs, or can't finish, holds every other up: for the next opening.
            done.more = false;
            break;
        }
        return finish();
    }
}
