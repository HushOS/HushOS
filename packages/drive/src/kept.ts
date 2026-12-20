import type { KeptVerdict, NodeMetadata } from '@hushos/crypto';
import {
    DriveApiError,
    type DriveApi,
    type KeptItemView,
    type KeptPage,
    type NodeView,
} from './api';
import { MAX_KEPT_CONFIRM } from './protocol';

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
    /* The bounds ended it: another would go on, from `next` (from the top without it). */
    more: boolean;
    next: string | undefined;
};
export type KeptOptions = {
    from?: string;
    /* False once nothing more is to be done here (a lock, the tab hidden): the pass ends between two steps. */
    stands?: () => boolean;
    /* An item has its key or its name back. */
    onRestored?: (item: RestoredItem) => void;
    /* Gives an item new keys; `busy` when another key change runs, which ends the pass. */
    changeKeys: (node: NodeView) => Promise<'rekeyed' | 'busy' | 'unopened'>;
};

type Repair = Extract<KeptVerdict, { do: 'repair' }>;

export function createKeptPass(does: {
    api: Pick<DriveApi, 'kept' | 'confirmKept'>;
    judge: (
        workspaceId: string,
        page: KeptPage,
    ) => Promise<{ verdicts: KeptVerdict[]; names: { id: string; metadata: NodeMetadata }[] }>;
    /* Opens the folders' keys, the outermost first, so something can be wrapped under the last. */
    open: (folders: NodeView[]) => Promise<unknown>;
    /* A folder's keys open, by asking the server; null when it isn't there or doesn't open. */
    folder: (id: string) => Promise<NodeView | null>;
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
    const refused = (error: unknown, ...codes: string[]) =>
        error instanceof DriveApiError && codes.includes(error.code);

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
        const left = new Set<string>();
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
        const alone = new Set<string>();
        const waiting = new Set<string>();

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
                    else left.add(result.id);
            }
            return { stale };
        }

        /* A key and a name back where they are missing. False when the item changed meanwhile. */
        async function repair(page: KeptPage, names: Map<string, NodeMetadata>, verdict: Repair) {
            const folders = new Map(
                [...page.above, ...page.items].map((each) => [each.node.id, each]),
            );
            const item = folders.get(verdict.id)!;
            let node = item.node;
            let inside: string[] = [];
            for (let at = node.parentId; at; at = folders.get(at)?.node.parentId ?? null)
                inside.unshift(at);
            const above = inside.flatMap((id) => folders.get(id)?.node ?? []);
            try {
                if (verdict.key?.back) {
                    if (!verdict.key.out) {
                        await open(above);
                        node = await does.putBack(node, above.at(-1)!);
                    } else {
                        const moved = await takeOut(node, verdict.key.from, above[0]!);
                        node = moved.node;
                        inside = moved.inside;
                    }
                } else await open(above);
                const name = names.get(verdict.id);
                if (verdict.name !== null && name) {
                    const was =
                        item.names.find((each) => each.metadataVersion === verdict.name) ??
                        item.node;
                    node = await does.rename(node, was, name);
                }
            } catch (error) {
                // Changed by someone meanwhile: judged again from what is there now.
                if (refused(error, 'stale')) return false;
                // Trashed, deleted, or in a key change since the page was read: the next pass sees.
                if (refused(error, 'not-found', 'trashed', 'parent-trashed', 'rotating')) {
                    left.add(verdict.id);
                    return true;
                }
                throw error;
            }
            const whole = verdict.key === null || verdict.key.back;
            if (whole && (verdict.key || verdict.name !== null)) restored(node, verdict.by, inside);
            if (verdict.newKeys)
                due.set(node.id, { node, inside, ...(whole ? {} : { by: verdict.by }) });
            // Nothing but this name was wrong, and nothing has changed but by putting it back.
            else await confirm([{ id: node.id, changeSeq: node.changeSeq ?? 0 }]);
            return true;
        }
        /* Out of a folder that never opens: to the first it was kept from that does, or else the top one. */
        async function takeOut(node: NodeView, from: string[], top: NodeView) {
            for (const id of from) {
                const folder = await does.folder(id);
                if (!folder) continue;
                try {
                    return { node: await does.putBack(node, folder), inside: [id] };
                } catch (error) {
                    if (!refused(error, 'not-found', 'parent-trashed', 'cycle', 'too-deep'))
                        throw error;
                }
            }
            await open([top]);
            return { node: await does.putBack(node, top), inside: [top.id] };
        }

        /* One page: what is fine confirmed, what isn't repaired, the outermost first. */
        async function look(page: KeptPage) {
            const { verdicts, names } = await does
                .judge(workspaceId, page)
                .catch((error: unknown) => {
                    throw new Undecided(error);
                });
            const fine = verdicts.filter((verdict) => verdict.do === 'confirm');
            let { stale } = fine.length
                ? await confirm(fine.map(({ id, changeSeq }) => ({ id, changeSeq })))
                : { stale: false };
            const toSeal = new Map(names.map(({ id, metadata }) => [id, metadata]));
            for (const verdict of verdicts) {
                waiting.delete(verdict.id);
                if (verdict.do === 'stuck') left.add(verdict.id);
                else if (verdict.do === 'wait')
                    if (verdict.for === 'alone') alone.add(verdict.id);
                    else if (verdict.for === 'folder') waiting.add(verdict.id);
                    else left.add(verdict.id);
                else if (verdict.do === 'repair') {
                    if (!stands()) return false;
                    if (!(await repair(page, toSeal, verdict))) stale = true;
                }
            }
            return stale;
        }
        async function byItself(id: string) {
            for (let tries = 1; stands(); tries++) {
                const stale = await look(await does.api.kept(workspaceId, { item: id }));
                if (!stale || tries === TRIES) return;
            }
        }

        let after = options.from;
        for (let pages = 0; ;) {
            if (!stands()) return done;
            const page = await does.api.kept(workspaceId, after ? { after } : {});
            let stale = await look(page);
            for (let tries = 1; stale && tries < TRIES && stands(); tries++)
                stale = await look(await does.api.kept(workspaceId, after ? { after } : {}));
            after = page.nextCursor ?? undefined;
            if (!after) break;
            if (++pages === PAGES || due.size >= ONE_BY_ONE) {
                done.more = true;
                done.next = after;
                break;
            }
        }
        let asked = 0;
        for (const id of alone) {
            if (asked++ === ONE_BY_ONE) {
                // With any of those settled, the same pages have the rest; with none, they would again.
                if (done.confirmed + done.restored) {
                    done.more = true;
                    done.next = options.from;
                }
                break;
            }
            await byItself(id);
        }
        // Inside a folder that has its key back by now, perhaps: again for as long as any comes free.
        for (let before = Infinity; waiting.size && waiting.size < before && done.restored;) {
            before = waiting.size;
            // As they are now: looking at one may take it off the list, or put it back.
            const asking = [...waiting];
            for (const id of asking) {
                if (!stands()) return done;
                if (asked++ >= ONE_BY_ONE) break;
                await byItself(id);
            }
        }

        // One change for all that is in an item, whatever else in it is due.
        let changed = 0;
        for (const { node, inside, by } of due.values()) {
            if (inside.some((id) => due.has(id))) continue;
            if (!stands()) return done;
            if (changed++ === KEY_CHANGES) {
                done.more = true;
                done.next = options.from;
                break;
            }
            const outcome = await changeKeys(node);
            if (outcome === 'rekeyed') {
                done.rekeyed++;
                if (by !== undefined) restored(node, by, inside);
                continue;
            }
            left.add(node.id);
            // One that runs, or can't finish, holds every other up: for the next opening.
            return { ...done, left: left.size + waiting.size, more: false };
        }
        done.left = left.size + waiting.size;
        return done;
    }
}
