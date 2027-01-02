import { DriveApiError, waitingNow, type WaitingTold } from '@hushos/drive/api';
import type { DriveClient, DriveNode, TrashItem } from '@hushos/drive/client';
import { MAX_TRASH_BATCH, TRASH_RETENTION_DAYS } from '@hushos/drive/protocol';
import { asShown } from '@/lib/drive/as-shown';
import { FOLDER_GONE, type createSpaceRegistry } from '@/lib/drive/space-registry';
import { purgeBatch, restoreBatch, SESSION_OVER } from '@/lib/drive/trash-batch';
import { refusedTogether } from '@/lib/drive/waiting-told';
import { KEY_CHANGE_WAIT } from '@/lib/families/key-change-words';

/*
 * One Trash for My files and for the family folders (components/drive/trash-view.tsx): what
 * differs between them is a place, given to the same view. A place says how its Trash is listed,
 * what may be done with a row, the client each request goes through, and the words that really
 * differ. Kept free of the app's Drive client, so what is sent where is tested without one.
 */

/* Why a row can't be put back or deleted from this device; null when it can. */
export type TrashRefused =
    /* The folder's keys changed: Check again on the folder may let it go. */
    | 'keys-changed'
    /* Its keys couldn't be checked here at all. */
    | 'read-only'
    | null;

/*
 * A row among all the family folders' Trash: its folder and its id. Never the id alone, which is
 * unique only within a folder: picking one row would restore or delete another's beside it.
 */
export const trashKey = (node: Pick<DriveNode, 'workspaceId' | 'id'>) =>
    `${node.workspaceId}:${node.id}`;

/* A Trash as it was read: its rows newest first, and whether a folder that didn't open is missing. */
export type TrashListing = { items: TrashItem[]; unopened: boolean };

export type TrashPlace = {
    kind: 'mine' | 'family';
    /* Where the listing is kept, and how it is read. */
    query: {
        queryKey: readonly unknown[];
        queryFn: () => Promise<TrashListing>;
        staleTime: number;
        retry: number;
    };
    /* Why a row may not be restored or deleted here, by the folder's own capabilities. */
    refused: (item: TrashItem) => TrashRefused;
    /* The folder an item goes to while its own is in the Trash too: My files, or the family folder. */
    top: (item: TrashItem) => { id: string; name: string };
    /* A run of requests beginning now, held to the session it begins in. */
    begin: () => TrashRun;
    /*
     * Empties what is listed; resolves to how many of `going` went, with why the first that stayed
     * did, and hears how many have gone as they go, which may be more than `going`. `told` as
     * TrashRun's `purge`; `upTo`: what My files' question counted (useTrashQuestion).
     */
    empty: (
        run: TrashRun,
        going: TrashItem[],
        onGone: (gone: number) => void,
        told: WaitingTold[],
        upTo?: string,
    ) => Promise<{ gone: number; error: unknown; changed?: boolean }>;
    words: TrashWords;
};

/* ------------------------------------------------------------------------ */
/* What is sent, and through which client                                    */
/* ------------------------------------------------------------------------ */

type Client = Pick<
    DriveClient,
    | 'close'
    | 'knows'
    | 'restore'
    | 'purge'
    | 'listFolder'
    | 'restoreMany'
    | 'purgeMany'
    | 'awaitFeed'
    | 'changedSince'
>;
type Spaces = Pick<
    ReturnType<typeof createSpaceRegistry<Client>>,
    'groupOf' | 'clientFor' | 'refuseTrash' | 'turnOf' | 'waitsForKeyChange'
>;

/* Why a run sends nothing more: the session or the family it began in is over. Said nowhere. */
export const RUN_OVER = SESSION_OVER;

export type TrashRun = {
    /*
     * Whether the session the run began in, and the family as it stood then, are still the ones
     * here: a family let go of and opened again is another. Once they aren't, nothing more is sent, a
     * retry included, and what answers late says and changes nothing.
     */
    stands: () => boolean;
    /*
     * First of all in a run (`purge` asks it itself): waits a moment for the feed, and says which of these
     * go on, and which stay and why (lib/drive/as-shown.ts).
     */
    asShown: (
        items: TrashItem[],
    ) => Promise<{ left: TrashItem[]; held: { item: TrashItem; error: unknown }[] }>;
    /* Puts one item back where it was. */
    restore: (item: TrashItem) => Promise<unknown>;
    /* The place's top folder as the server has it now, to put items in. */
    top: (workspaceId: string, topId: string) => Promise<DriveNode>;
    /* Puts one item in the top folder, its key wrapped again under that folder's. */
    restoreTo: (item: TrashItem, top: DriveNode) => Promise<unknown>;
    /* Puts several back where they were, in batch requests (trash-batch.ts restoreBatch). Rows by `trashKey`. */
    restoreMany: (
        items: TrashItem[],
        onBack?: (keys: string[]) => void,
    ) => Promise<{ failed: { key: string; error: unknown }[] }>;
    /*
     * Deletes forever, in batch requests (purgeBatch): `gone` holds what went, inside a folder too. `told`:
     * what the person was told waits in them, sent through links, every request with all of it. Where more does, `error` is the server's
     * refusal, of all the requests it refused for that together.
     */
    purge: (
        items: TrashItem[],
        onGone?: (keys: string[]) => void,
        told?: WaitingTold[],
    ) => Promise<{ gone: string[]; error: unknown }>;
};

/* Whose Trash it is: a family's folders', or this person's own workspace and no other. */
export type TrashOwner = { groupId: string } | { groupId: null; workspaceId: string | null };

/* This isn't in the Trash the person is looking at: never sent, whatever the server listed. */
export const NOT_IN_TRASH = 'This isn’t in your Trash.';

/*
 * One run of a Trash's requests, each through the client of the workspace its item is in. Right
 * before every request, a retry included, the run and the place are looked up again: a session that
 * ended, an item that isn't this Trash's (My files' Trash never reaches a family's folder or a
 * share), a folder no longer open here or that this device may not change now, or whose family's
 * latest check got no answer, sends nothing. It
 * never falls back to another client, which for a family's item would be this person's own.
 */
export function trashRun(
    spaces: Spaces,
    owner: TrashOwner,
    session: () => boolean,
    pause?: (ms: number) => Promise<void>,
): TrashRun {
    const { groupId } = owner;
    const turn = groupId === null ? 0 : spaces.turnOf(groupId);
    const stands = () => session() && (groupId === null || spaces.turnOf(groupId) === turn);
    const refuse = (workspaceId: string) => {
        if (!stands()) return RUN_OVER;
        if (spaces.groupOf(workspaceId) !== owner.groupId) return FOLDER_GONE;
        if (owner.groupId === null && workspaceId !== owner.workspaceId) return NOT_IN_TRASH;
        return spaces.refuseTrash(workspaceId) ?? null;
    };
    const client = (workspaceId: string) => {
        const refused = refuse(workspaceId);
        if (refused) throw new Error(refused);
        return spaces.clientFor(workspaceId);
    };
    const parts = (items: TrashItem[], told: WaitingTold[] = []) => {
        // Rows carry their own folders: the catalogue leaves out what is in the Trash.
        const above = new Map(items.map((item) => [item.node.id, item.ancestors]));
        return {
            // `refuse` asked again where each request really leaves (trash-batch.ts, `beforeSend`):
            // a family refused or unanswered meanwhile, or a session that ended, sends nothing.
            restore: (workspaceId: string, ids: string[], beforeSend?: () => void) =>
                client(workspaceId).restoreMany(workspaceId, ids, beforeSend),
            purge: (workspaceId: string, ids: string[], beforeSend?: () => void) =>
                client(workspaceId).purgeMany(workspaceId, ids, beforeSend, told),
            ancestorsOf: (node: DriveNode) => above.get(node.id) ?? [],
            refuse,
            pause,
        };
    };
    // One folder's rows at a time: within one, an id names one row.
    const perFolder = (items: TrashItem[], told?: WaitingTold[]) =>
        [...new Set(items.map((item) => item.node.workspaceId))].map((workspaceId) => {
            const rows = items.filter((item) => item.node.workspaceId === workspaceId);
            return {
                nodes: rows.map((item) => item.node),
                parts: parts(rows, told),
                keyOf: (id: string) => trashKey({ workspaceId, id }),
            };
        });
    const check = (item: TrashItem, top?: DriveNode) => () => {
        client(item.node.workspaceId);
        // A new key wrap under a folder a running key change hasn't reached: the server refuses it
        // too (409 rotating), so it waits, as every other write that adds there.
        if (top && spaces.waitsForKeyChange(top)) throw new Error(KEY_CHANGE_WAIT);
    };
    const shown = async (items: TrashItem[]) => {
        const of = new Map(items.map((item) => [item.node, item]));
        const { left, held } = await asShown(
            items.map((item) => item.node),
            {
                clientFor: spaces.clientFor,
                refuse,
                above: (node) => of.get(node)!.ancestors,
            },
        );
        return {
            left: left.map((node) => of.get(node)!),
            held: held.map(({ node, error }) => ({ item: of.get(node)!, error })),
        };
    };
    return {
        stands,
        asShown: shown,
        restore: async (item) =>
            client(item.node.workspaceId).restore(item.node, undefined, check(item)),
        top: async (workspaceId, topId) => (await client(workspaceId).listFolder(topId)).folder,
        restoreTo: async (item, top) => {
            const at = client(item.node.workspaceId);
            // Asked before the wrap and again after it, as the request goes (client.ts restore).
            return at.restore(item.node, top, check(item, top));
        },
        restoreMany: async (items, onBack) => {
            const failed: { key: string; error: unknown }[] = [];
            for (const folder of perFolder(items)) {
                const result = await restoreBatch(folder.nodes, folder.parts, (back) => {
                    if (stands()) onBack?.(back.map(trashKey));
                });
                for (const { node, error } of result.failed)
                    failed.push({ key: trashKey(node), error });
            }
            return { failed };
        },
        purge: async (picked, onGone, told) => {
            const { left: items, held } = await shown(picked);
            const gone: string[] = [];
            let why: unknown = null;
            const refused: WaitingTold[] = [];
            for (const folder of perFolder(items, told)) {
                const noting: typeof folder.parts = {
                    ...folder.parts,
                    purge: (...request) =>
                        folder.parts.purge(...request).catch((error: unknown) => {
                            refused.push(...(waitingNow(error) ?? []));
                            throw error;
                        }),
                };
                const result = await purgeBatch(folder.nodes, noting, (ids) => {
                    if (stands()) onGone?.(ids.map(folder.keyOf));
                });
                gone.push(...result.gone.map(folder.keyOf));
                why ??= result.error;
            }
            if (refused.length) return { gone, error: refusedTogether(refused) };
            return { gone, error: why ?? held[0]?.error ?? null };
        },
    };
}

/*
 * My files' Trash, or every file's earlier versions (lib/billing/storage.ts), emptied by the server a
 * step at a time, until nothing is left or nothing moves.
 * `stands` is asked before every step: the old session's loop never empties on after a sign-out, nor
 * into the account signed in since. Resolves to what went, or null when the session ended first.
 */
export async function drainTrash(
    step: (beforeSend: () => void) => Promise<{ purged: number; remaining: number }>,
    stands: () => boolean,
    onStep?: (purged: number) => unknown,
) {
    let purged = 0;
    // Asked again where each request leaves (the client's `sendAdmitted`): a sign-out that began
    // between this check and the send sends nothing.
    const stillHere = () => {
        if (!stands()) throw new Error(RUN_OVER);
    };
    for (;;) {
        if (!stands()) return null;
        let done;
        try {
            done = await step(stillHere);
        } catch (error) {
            // The refusal a sign-out causes is no news to whoever is here next.
            if (!stands()) return null;
            throw error;
        }
        if (!stands()) return null;
        purged += done.purged;
        await onStep?.(purged);
        if (done.remaining === 0 || done.purged === 0) return stands() ? purged : null;
    }
}

/* How many batch requests a run takes for `items`: each workspace's go on their own (trash-batch.ts sendEach). */
function batches(items: TrashItem[]) {
    const perWorkspace = new Map<string, number>();
    for (const { node } of items)
        perWorkspace.set(node.workspaceId, (perWorkspace.get(node.workspaceId) ?? 0) + 1);
    let total = 0;
    for (const count of perWorkspace.values()) total += Math.ceil(count / MAX_TRASH_BATCH);
    return total;
}

const keysOf = (items: TrashItem[]) => new Set(items.map((item) => trashKey(item.node)));

/* Whether a folder above `item` is in the Trash and not among `picked`: it has no place to go back to. */
const homeless = (item: TrashItem, picked: ReadonlySet<string>) =>
    item.ancestors.some((ancestor) => ancestor.trashedAt && !picked.has(trashKey(ancestor)));

/* How many requests a run of several takes: with one, it is over before a bar could say anything. */
export function restoreRequests(items: TrashItem[]) {
    const picked = keysOf(items);
    const inPlace = items.filter((item) => !homeless(item, picked));
    return batches(inPlace) + items.length - inPlace.length;
}
/* What is inside a picked folder goes with it, so it isn't asked for. */
export function purgeRequests(items: TrashItem[]) {
    const picked = keysOf(items);
    return batches(
        items.filter((item) => !item.ancestors.some((folder) => picked.has(trashKey(folder)))),
    );
}

/*
 * Puts several items back. Those whose folders in the Trash are all picked too go back where they
 * were, in batch requests that bring each folder back before what is in it. The rest, and any
 * whose folder could not come back, go to the top of their own place, one request each, since
 * each needs its key wrapped again. `on.back` hears the rows (`trashKey`) as they land, `on.done` how many items
 * each request settled, one that failed for the top folder included.
 */
export async function restoreAll(
    listed: TrashItem[],
    place: Pick<TrashPlace, 'top'>,
    run: TrashRun,
    on: {
        back?: (keys: string[]) => void;
        toTop?: (item: TrashItem) => void;
        done?: (settled: number) => void;
    } = {},
) {
    const { left: items, held } = await run.asShown(listed);
    if (held.length) on.done?.(held.length);
    const picked = keysOf(items);
    const byKey = new Map(items.map((item) => [trashKey(item.node), item]));
    const toTop = items.filter((item) => homeless(item, picked));
    const inPlace = items.filter((item) => !homeless(item, picked));
    const failed: { item: TrashItem; error: unknown }[] = [...held];
    const moved: TrashItem[] = [];
    if (inPlace.length) {
        const result = await run.restoreMany(inPlace, (back) => {
            on.back?.(back);
            on.done?.(back.length);
        });
        for (const { key, error } of result.failed) {
            const item = byKey.get(key)!;
            // Its folder was picked but stayed in the Trash: the top folder, as for the rest.
            if (error instanceof DriveApiError && error.code === 'parent-trashed') toTop.push(item);
            else failed.push({ item, error });
        }
    }
    // Each top folder is read once for the run; one that changed meanwhile is refused (`stale`).
    const tops = new Map<string, Promise<DriveNode>>();
    for (const item of toTop) {
        on.toTop?.(item);
        try {
            const at = item.node.workspaceId;
            if (!tops.has(at)) tops.set(at, run.top(at, place.top(item).id));
            await run.restoreTo(item, await tops.get(at)!);
            if (!run.stands()) break;
            moved.push(item);
            on.back?.([trashKey(item.node)]);
        } catch (error) {
            if (!run.stands()) break;
            failed.push({ item, error });
        }
        on.done?.(1);
    }
    return { failed, moved };
}

/* ------------------------------------------------------------------------ */
/* Empty Trash: what goes, what stays                                        */
/* ------------------------------------------------------------------------ */

export type EmptyPlan = {
    /* Every listed item that goes; one inside a listed folder goes with it. */
    going: TrashItem[];
    /* What stays: items in folders this device can't change. */
    stays: number;
    /* What stays too: items that aren't this person's to delete, in folders this device can change. */
    others: number;
    /* Some of what stays is in a folder whose keys changed: Check again may let it go. */
    keysChanged: boolean;
    /* A folder is among what goes, so what is inside it goes too. */
    folders: boolean;
    /* Family folders this device couldn't open: their Trash isn't listed, so isn't counted. */
    unopened: boolean;
};

/*
 * Only items in folders this device may write are asked for, a rule that is the page's alone, and
 * only those this person may delete for good, which the server holds them to.
 */
export function emptyPlan(
    items: readonly TrashItem[],
    refused: (item: TrashItem) => TrashRefused,
    unopened = false,
): EmptyPlan {
    const changeable = items.filter((item) => refused(item) === null);
    const going = changeable.filter((item) => item.mayDelete);
    return {
        going,
        stays: items.length - changeable.length,
        others: changeable.length - going.length,
        keysChanged: items.some((item) => refused(item) === 'keys-changed'),
        folders: going.some((item) => item.node.kind === 'folder'),
        unopened,
    };
}

/* ------------------------------------------------------------------------ */
/* The words that differ                                                     */
/* ------------------------------------------------------------------------ */

const count = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`;

const allOf = (n: number) => (n === 1 ? count(n) : `All ${count(n)}`);

const CHECK_AGAIN = 'If a folder’s keys changed, check it again.';

type Stays = Pick<EmptyPlan, 'stays' | 'keysChanged' | 'unopened'>;

/*
 * The line under the list, while it holds items this device can't change or misses folders it
 * couldn't open: why those rows have no actions, and why Empty Trash leaves them. Null when
 * there is nothing to explain. `waiting`: one of those it can't change stays for what waits in it (waitsLine),
 * so no time is said.
 */
export function staysLine(plan: Stays & Pick<EmptyPlan, 'others'>, waiting = false) {
    const parts = [
        plan.others > 0 ? 'Only a family manager can delete what others added or changed.' : null,
        plan.stays > 0
            ? `Items this device can’t change stay${waiting ? '' : ` up to ${TRASH_RETENTION_DAYS} days`}.`
            : null,
        plan.stays > 0 && plan.keysChanged ? CHECK_AGAIN : null,
        plan.unopened
            ? 'Some family folders couldn’t be opened, so their Trash isn’t shown.'
            : null,
    ].filter(Boolean);
    return parts.length ? parts.join(' ') : null;
}

/* On a folder's row: the clean-up after 30 days passes it over while `files` sent through links wait in it. */
export const waitsLine = (files: number) =>
    `Stays while ${files} ${files === 1 ? 'file' : 'files'} sent through links ${files === 1 ? 'waits' : 'wait'} here`;

/* Added to a confirmation when some of what is selected isn't this person's to delete. */
export const othersStay = (n: number) =>
    n > 0 ? `${count(n)} others added or changed ${n === 1 ? 'stays' : 'stay'}.` : null;

/*
 * What is said once Empty Trash has run: "Trash emptied" only when nothing can be left, so never
 * while some family folders couldn't be opened here. A deletion that failed is an error with why
 * (`why`, as the Trash says it for any other), and what stays is said beside it; what stays on its
 * own is a plain warning. `changed`: as emptiedTitle's.
 */
export function emptyResult(
    outcome: Stays & { asked: number; gone: number; why: string; changed?: boolean },
) {
    const failed = outcome.asked - outcome.gone;
    const left = [
        outcome.stays > 0
            ? `${count(outcome.stays)} this device can’t change ${outcome.stays === 1 ? 'is' : 'are'} still there.`
            : null,
        outcome.stays > 0 && outcome.keysChanged ? CHECK_AGAIN : null,
        outcome.unopened ? 'Trash in family folders that couldn’t be opened is still there.' : null,
    ].filter(Boolean);
    if (failed > 0)
        return {
            type: 'error' as const,
            title: 'The Trash couldn’t be emptied',
            description: [
                `${failed} of ${count(outcome.asked)} couldn’t be deleted. ${outcome.why}`,
                ...left,
            ].join(' '),
        };
    if (left.length)
        return {
            type: 'warning' as const,
            title: 'Some items are still in the Trash',
            description: left.join(' '),
        };
    return {
        type: 'success' as const,
        title: emptiedTitle(outcome.changed ?? false),
        description: undefined,
    };
}

/* `changed`: something came in or changed since the question, and stayed. */
export const emptiedTitle = (changed: boolean) =>
    changed ? 'Trash emptied, except for what changed meanwhile' : 'Trash emptied';

export type TrashWords = {
    /* The list, to a screen reader. */
    label: string;
    description: string;
    empty: string;
    emptyTitle: string;
    /* What Empty Trash deletes, by the list. Not said of My files', whose question reads the Trash itself. */
    emptyText?: (plan: EmptyPlan) => string;
    /* What Delete forever says before it deletes `items`. */
    deleteText: (items: TrashItem[]) => string;
};

/* What emptying My files' Trash deletes: all of it, as it was read for the question (trash-question.ts). */
export const wholeTrashText = (items: number, size: string) =>
    `${allOf(items)} (${size}) ${items === 1 ? 'is' : 'are'} deleted. This can’t be undone.`;

/* My files' Trash; `tabs` when the family's is beside it, so Empty Trash says which it empties. */
export const myTrashWords = (tabs: boolean): TrashWords => ({
    label: 'Trash',
    description: `Items are deleted for good after ${TRASH_RETENTION_DAYS} days.`,
    empty: `Items stay here for ${TRASH_RETENTION_DAYS} days.`,
    emptyTitle: tabs ? 'Empty My files’ Trash?' : 'Empty the Trash?',
    deleteText: (items) =>
        items.some((item) => item.node.kind === 'folder')
            ? 'Everything inside goes too. This can’t be undone.'
            : 'This can’t be undone.',
});

/* The family folders' Trash: everyone's in the family, so what is deleted goes for everyone. */
export const FAMILY_TRASH_WORDS = {
    label: 'Family folders’ Trash',
    description: `Items are deleted for good after ${TRASH_RETENTION_DAYS} days.`,
    empty: `Items stay here for ${TRASH_RETENTION_DAYS} days.`,
    emptyTitle: 'Empty the family folders’ Trash?',
    emptyText: (plan: EmptyPlan) => {
        const goes = plan.going.length;
        return [
            `${plan.stays === 0 && !plan.unopened ? allOf(goes) : count(goes)} ${goes === 1 ? 'is' : 'are'} deleted for everyone in the family.`,
            plan.folders ? 'What’s inside a folder goes with it.' : null,
            plan.stays > 0
                ? `${count(plan.stays)} this device can’t change ${plan.stays === 1 ? 'stays' : 'stay'}.`
                : null,
            plan.stays > 0 && plan.keysChanged ? CHECK_AGAIN : null,
            plan.unopened ? 'Trash in family folders that couldn’t be opened stays.' : null,
            'This can’t be undone.',
        ]
            .filter(Boolean)
            .join(' ');
    },
    deleteText: (items: TrashItem[]) =>
        items.some((item) => item.node.kind === 'folder')
            ? 'Everything inside goes too, for everyone in the family. This can’t be undone.'
            : `${items.length === 1 ? 'It’s' : 'They’re'} deleted for everyone in the family. This can’t be undone.`,
} satisfies TrashWords;
