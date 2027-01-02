import type { WaitingTold } from '@hushos/drive/api';
import type { TrashItem } from '@hushos/drive/client';
import { useHotkey } from '@tanstack/react-hotkeys';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { cn } from 'cn';
import { ListChecksIcon, RotateCcwIcon, Trash2Icon } from 'lucide-react';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import {
    EmptyState,
    MarqueeBox,
    ROW_FOCUS,
    SelectableMark,
    SelectionAction,
    SelectionBar,
    SkeletonRows,
    useListSelection,
} from '@/components/drive/file-list';
import { FileMark } from '@/components/drive/file-mark';
import { keyLabel } from '@/components/drive/shortcuts';
import { Spinner } from '@/components/shared/motion';
import { PageHeader } from '@/components/shared/page-header';
import { useIsMobile } from '@/hooks/use-mobile';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuShortcut,
    ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { toast } from '@/components/ui/toast';
import {
    formatBytes,
    formatWhen,
    invalidateFolders,
    nodeSize,
    refreshSharing,
} from '@/lib/drive/drive';
import { useClosesWithFolder } from '@/lib/drive/closes-with-folder';
import { useTrashQuestion } from '@/lib/drive/trash-question';
import {
    NO_LOSS,
    useWaitingInTrash,
    useWaitingLoss,
    type WaitingLoss,
} from '@/lib/drive/waiting-loss';
import { WaitingLossLine } from '@/components/drive/waiting-loss';
import { useOpenNode } from '@/lib/drive/open-node';
import { cue } from '@/lib/platform/sounds';
import { trashError } from '@/lib/drive/trash';
import {
    emptyPlan,
    emptyResult,
    purgeRequests,
    restoreAll,
    restoreRequests,
    othersStay,
    staysLine,
    waitsLine,
    trashKey,
    type TrashListing,
    type TrashPlace,
} from '@/lib/drive/trash-place';

/*
 * The one Trash: My files' and the family folders', as a place given to it
 * (lib/drive/trash-place.ts). Everything with its own trashed_at, newest first. It
 * reads and selects as Files does: click, Mod-click, Shift-click, a box drawn on
 * empty space, arrows. Restore puts an item back where it was; when that place is
 * itself in the Trash, it goes to the top of its place instead (My files, or its
 * family folder), which is a move and a restore in one request. Deleting forever
 * always asks first. Several go in batch requests (lib/drive/trash-batch.ts), and the
 * rows each request settles leave the list as it lands.
 *
 * A row in a family folder this device can't change takes no part: it isn't selected,
 * offers nothing and stays through Empty Trash, and the line under the list says why.
 */

/* The folder an item was in, as the person knows it: a top folder by its place's name for it. */
function folderOf(place: TrashPlace, item: TrashItem, folder = item.ancestors.at(-1)) {
    return !folder || folder.parentId === null ? place.top(item).name : folder.name;
}

type Confirm = { kind: 'one'; item: TrashItem } | { kind: 'many' } | { kind: 'empty' } | null;

type PartialRestore = {
    restored: number;
    total: number;
    failed: { item: TrashItem; reason: string }[];
    /* Back, but in their place's top folder: their own is still in the Trash. */
    moved: TrashItem[];
};

/* A bar under the title while several go back or go for good. */
function Progress({ label, done, total }: { label: string; done: number; total: number }) {
    return (
        <output className="flex items-center gap-3 px-5 pb-4 sm:px-8">
            <span className="text-sm font-semibold whitespace-nowrap">{label}</span>
            <span className="flex h-1.5 flex-1 overflow-hidden rounded-full bg-rule">
                <span
                    className="rounded-full bg-primary transition-[width] duration-500"
                    style={{ width: `${(done / Math.max(1, total)) * 100}%` }}
                />
            </span>
            <span className="text-[13px] text-muted-foreground tabular-nums">
                {done} of {total}
            </span>
        </output>
    );
}

/* The column heads, there before the rows are. */
function TrashHeads() {
    return (
        <thead>
            <tr className="h-10 border-b border-rule text-xs font-semibold text-muted-foreground">
                <th scope="col" className="pl-5 text-left sm:pl-8">
                    <span className="flex items-center gap-3 md:gap-4">
                        <span className="w-8 shrink-0 md:w-10" />
                        Name
                    </span>
                </th>
                <th scope="col" className={cn(TRASH_COLUMN.where, 'w-[22%] text-left')}>
                    Was in
                </th>
                <th scope="col" className={cn(TRASH_COLUMN.trashed, 'w-36 text-left')}>
                    Trashed
                </th>
                <th scope="col" className={cn(TRASH_COLUMN.size, 'w-24 pr-2 text-right')}>
                    Size
                </th>
                <th scope="col" className={cn(TRASH_COLUMN.actionsWide, 'w-32 pr-3 sm:pr-5')}>
                    <span className="sr-only">Actions</span>
                </th>
            </tr>
        </thead>
    );
}
function TrashRowsWaiting({ since }: { since?: number }) {
    return (
        <>
            <table className="w-full table-fixed border-collapse">
                <TrashHeads />
            </table>
            <SkeletonRows since={since} />
        </>
    );
}
/* Trash before anything of it is known: its title, and its tabs where they are. */
export function TrashWaiting({ tabs, since }: { tabs?: ReactNode; since?: number }) {
    return (
        <div className="@container/list relative flex flex-1 flex-col">
            <PageHeader title="Trash" />
            {tabs}
            <TrashRowsWaiting since={since} />
        </div>
    );
}

/*
 * What a restore of several couldn't do, and why, with Try again. It stays above
 * the list, where the failed rows also say so, instead of a toast that goes.
 */
function PartialBanner({
    partial,
    place,
    busy,
    onRetry,
    onDismiss,
}: {
    partial: PartialRestore;
    place: TrashPlace;
    busy: boolean;
    onRetry: () => void;
    onDismiss: () => void;
}) {
    const shown = partial.failed.slice(0, 3);
    const more = partial.failed.length - shown.length;
    return (
        <div
            role="alert"
            className="mx-5 mb-4 flex flex-col gap-1.5 rounded-xl bg-destructive-soft px-4 py-3 sm:mx-8"
        >
            <span className="text-[15px] font-semibold text-destructive">
                Restored {partial.restored} of {partial.total}
            </span>
            {shown.map(({ item, reason }) => (
                <span key={trashKey(item.node)} className="text-sm wrap-anywhere">
                    “{item.node.name}” couldn’t be restored. {reason}
                </span>
            ))}
            {more > 0 && <span className="text-sm">{more} more couldn’t be restored either.</span>}
            {partial.moved.map((item) => (
                <span
                    key={trashKey(item.node)}
                    className="text-sm text-muted-foreground wrap-anywhere"
                >
                    “{item.node.name}” went back to {place.top(item).name}: its folder is still in
                    the Trash.
                </span>
            ))}
            <span className="flex gap-2 pt-1">
                <Button size="sm" disabled={busy} onClick={onRetry}>
                    <RotateCcwIcon />
                    Try again
                </Button>
                <Button size="sm" variant="ghost" onClick={onDismiss}>
                    Dismiss
                </Button>
            </span>
        </div>
    );
}

export function TrashView({
    place,
    tabs,
    since,
}: {
    place: TrashPlace;
    /* When this list was asked for, where another stage of the page waited for it first (useSince). */
    since?: number;
    /* For someone in a family, the tabs of My files' and the family folders' Trash, under the title. */
    tabs?: ReactNode;
}) {
    const queryClient = useQueryClient();
    const { folderLink } = useOpenNode();
    const trash = useQuery(place.query);
    /* The row a request is working on, so it can say so in place. */
    const [active, setActive] = useState<{ key: string; verb: 'restoring' | 'deleting' } | null>(
        null,
    );
    const [confirm, setConfirm] = useState<Confirm>(null);
    /* Emptying: how many are gone of how many there were. */
    const [emptying, setEmptying] = useState<{ gone: number; total: number } | null>(null);
    /* What a restore of several couldn't do; it stays until dismissed or retried. */
    const [partial, setPartial] = useState<PartialRestore | null>(null);
    /*
     * A batch under way: what it is doing, and how far. `requests` is how many it
     * takes; with one, it is over before a bar could say anything, so none shows.
     */
    const [batch, setBatch] = useState<{
        verb: 'Restoring' | 'Deleting';
        done: number;
        total: number;
        requests: number;
    } | null>(null);
    const rows = useMemo(() => trash.data?.items ?? [], [trash.data]);
    const mayChange = (item: TrashItem) => place.refused(item) === null;
    // What Empty Trash deletes and what stays, from the same reading as the list and the line under it.
    const plan = emptyPlan(rows, place.refused, trash.data?.unopened);
    const waitingIn = useWaitingInTrash(rows);
    const stays = staysLine(
        plan,
        rows.some((item) => !mayChange(item) && waitingIn.has(trashKey(item.node))),
    );
    // Not with others' items there: it could empty only some of it.
    const emptiable = plan.going.length > 0 && plan.others === 0;
    // Only what may be acted on is selected, so Select all and the keys skip the rest. All of it can be
    // restored; not all of it need be this person's to delete.
    const changeable = rows.filter(mayChange);
    const ids = changeable.map((item) => trashKey(item.node));
    const listRef = useRef<HTMLDivElement>(null);
    const mobile = useIsMobile();
    const {
        coarse,
        selected,
        setSelected,
        marquee,
        marqueeRef,
        select,
        toggle,
        clear,
        selectAll,
        moveFocus,
        focusShown,
    } = useListSelection(ids, listRef);
    // Only rows still in the trash count: one restored or deleted elsewhere drops out of the selection.
    const picked = changeable.filter((item) => selected.has(trashKey(item.node)));
    const allPicked = picked.length > 0 && picked.length === changeable.length;
    const deletable = picked.filter((item) => item.mayDelete);
    const working = batch !== null || active !== null || emptying !== null;
    /* A row as the list has it now: the one a refusal kept may hold the key of before a key change. */
    const listed = (item: TrashItem) =>
        rows.find((row) => trashKey(row.node) === trashKey(item.node)) ?? item;
    const failedKeys = useMemo(
        () => new Set(partial?.failed.map((entry) => trashKey(entry.item.node))),
        [partial],
    );

    // Keys work while nothing else has them: no dialog open, nothing under way.
    const keys = confirm === null && !working;
    useHotkey('ArrowDown', () => moveFocus(1), { enabled: keys });
    useHotkey('ArrowUp', () => moveFocus(-1), { enabled: keys });
    useHotkey('Shift+ArrowDown', () => moveFocus(1, true), { enabled: keys });
    useHotkey('Shift+ArrowUp', () => moveFocus(-1, true), { enabled: keys });
    useHotkey('Mod+A', selectAll, { enabled: keys, ignoreInputs: true });
    useHotkey('Escape', clear, { enabled: keys });
    // In the Trash the delete key deletes forever, so it always asks first.
    useHotkey('Backspace', () => deletable.length > 0 && setConfirm({ kind: 'many' }), {
        enabled: keys,
    });
    useHotkey('Delete', () => deletable.length > 0 && setConfirm({ kind: 'many' }), {
        enabled: keys,
    });
    // Enter acts on the selection as it opens in Files: here that is bringing it back.
    useHotkey(
        'Enter',
        (event) => {
            if (event.target instanceof Element && event.target.closest('a, button')) return;
            if (picked.length > 0) void restoreMany(picked);
        },
        { enabled: keys, preventDefault: false },
    );

    /* Takes finished rows off the list at once, before the refetch confirms it. */
    function drop(gone: string[]) {
        const keys = new Set(gone);
        queryClient.setQueryData<TrashListing>(
            place.query.queryKey,
            (current) =>
                current && {
                    ...current,
                    items: current.items.filter((item) => !keys.has(trashKey(item.node))),
                },
        );
        setSelected((current) => new Set([...current].filter((key) => !keys.has(key))));
    }
    /* What a run changed is stale, in the background: the rows have already gone. */
    function refresh(items: TrashItem[]) {
        void invalidateFolders(
            queryClient,
            ...new Set(items.flatMap((item) => [item.node.parentId, place.top(item).id])),
        );
    }

    /*
     * Restores the picked rows (lib/drive/trash-place.ts restoreAll): back where they were in
     * batch requests, or to the top of their place while their own folder is in the Trash.
     */
    async function restoreMany(items: TrashItem[]) {
        if (working) return;
        setPartial(null);
        const run = place.begin();
        const total = items.length;
        const requests = restoreRequests(items);
        let done = 0;
        setBatch({ verb: 'Restoring', done, total, requests });
        const { failed, moved } = await restoreAll(items, place, run, {
            back: drop,
            toTop: (item) => setActive({ key: trashKey(item.node), verb: 'restoring' }),
            done: (settled) => {
                done += settled;
                setBatch({ verb: 'Restoring', done, total, requests });
            },
        });
        setActive(null);
        setBatch(null);
        // Signed out or locked meanwhile: what came of it is nobody's here to read.
        if (!run.stands()) return;
        refresh(items);
        const restored = total - failed.length;
        if (restored > 0) void refreshSharing(queryClient);
        if (failed.length) {
            // Several, and some didn't come back: that stays on the page, not in a toast.
            cue('error');
            setPartial({
                restored,
                total,
                failed: failed.map(({ item, error }) => ({ item, reason: trashError(error) })),
                moved,
            });
            return;
        }
        cue('success');
        const first = items[0]!;
        const tops = [...new Set(moved.map((item) => place.top(item).name))];
        toast.add({
            type: 'success',
            title:
                restored === 1
                    ? `Restored “${first.node.name}” to ${moved.length ? place.top(first).name : folderOf(place, first)}`
                    : `${restored} items restored`,
            description: moved.length
                ? `${moved.length === 1 ? 'One went' : `${moved.length} went`} back to ${tops.length === 1 ? tops[0] : 'their family folders'}: ${moved.length === 1 ? 'its folder is' : 'their folders are'} still in the Trash.`
                : undefined,
        });
    }

    /*
     * Deletes the picked rows forever, in batch requests; anything inside a picked
     * folder goes with it, so it is not asked for twice. The count is of the rows
     * picked that are gone, those inside a deleted folder included.
     */
    async function purgeMany(items: TrashItem[], told: WaitingTold[]) {
        if (working || items.length === 0) return;
        const run = place.begin();
        const total = items.length;
        let done = 0;
        const requests = purgeRequests(items);
        setBatch({ verb: 'Deleting', done, total, requests });
        const { gone, error } = await run.purge(
            items,
            (keys) => {
                drop(keys);
                done += keys.length;
                setBatch({ verb: 'Deleting', done, total, requests });
            },
            told,
        );
        const again = run.stands() && (await refused(error, gone.length));
        setBatch(null);
        if (!run.stands()) return;
        refresh(items);
        if (again) return setConfirm({ kind: 'many' });
        const all = gone.length === total;
        cue(all ? 'close' : 'error');
        toast.add({
            type: all ? 'success' : 'error',
            title: !all
                ? gone.length === 0
                    ? total === 1
                        ? `Couldn’t delete “${items[0]!.node.name}”`
                        : 'Couldn’t delete them'
                    : `${gone.length} of ${total} deleted forever`
                : total === 1
                  ? `Deleted “${items[0]!.node.name}” forever`
                  : `${total} items deleted forever`,
            description: all ? undefined : trashError(error),
        });
    }

    /* Empties what this device may delete, and says what is left. */
    async function emptyAll(told: WaitingTold[], upTo?: string) {
        if (working) return;
        setPartial(null);
        const run = place.begin();
        const total = plan.going.length;
        setEmptying({ gone: 0, total });
        let sofar = 0;
        const askAgain = async (error: unknown, gone: number) => {
            const ask = place.kind === 'mine' ? mine.refused : refused;
            if (!(await ask(error, gone))) return false;
            if (run.stands()) setConfirm({ kind: 'empty' });
            return true;
        };
        try {
            const { gone, error, changed } = await place.empty(
                run,
                plan.going,
                (done) => {
                    sofar = done;
                    setEmptying({ gone: Math.min(done, total), total });
                },
                told,
                upTo,
            );
            if (!run.stands() || (await askAgain(error, gone))) return;
            const why = trashError(error);
            const result = emptyResult({ ...plan, asked: total, gone, why, changed });
            cue(result.type === 'error' ? 'error' : 'close');
            toast.add(result);
        } catch (error) {
            if (!run.stands() || (await askAgain(error, sofar))) return;
            cue('error');
            toast.add({
                type: 'error',
                title: 'The Trash couldn’t be emptied',
                description: trashError(error),
            });
        } finally {
            setEmptying(null);
            if (run.stands()) await invalidateFolders(queryClient);
        }
    }

    async function restore(item: TrashItem) {
        if (working) return;
        setActive({ key: trashKey(item.node), verb: 'restoring' });
        const run = place.begin();
        const top = place.top(item);
        try {
            const [stays] = (await run.asShown([item])).held;
            if (stays) throw stays.error;
            if (item.parentTrashed)
                await run.restoreTo(item, await run.top(item.node.workspaceId, top.id));
            else await run.restore(item);
            if (!run.stands()) return;
            drop([trashKey(item.node)]);
            cue('success');
            toast.add({
                type: 'success',
                title: `Restored “${item.node.name}” to ${item.parentTrashed ? top.name : folderOf(place, item)}`,
                description: item.parentTrashed
                    ? `Its folder “${folderOf(place, item)}” is in the Trash too.`
                    : undefined,
            });
            void refreshSharing(queryClient);
        } catch (error) {
            if (!run.stands()) return;
            cue('error');
            toast.add({
                type: 'error',
                title: `Couldn’t restore “${item.node.name}”`,
                description: trashError(error),
            });
        } finally {
            setActive(null);
            if (run.stands()) refresh([item]);
        }
    }

    /* Delete forever: the server purges the node now; anything inside follows in the background. */
    async function purge(item: TrashItem, told: WaitingTold[]) {
        if (working) return;
        setActive({ key: trashKey(item.node), verb: 'deleting' });
        const run = place.begin();
        const { gone, error } = await run.purge([item], drop, told);
        const again = run.stands() && (await refused(error));
        setActive(null);
        if (!run.stands()) return;
        refresh([item]);
        if (gone.length) {
            cue('close');
            toast.add({
                type: 'success',
                title: `Deleted “${item.node.name}” forever`,
            });
            return;
        }
        if (again) return setConfirm({ kind: 'one', item });
        cue('error');
        toast.add({
            type: 'error',
            title: `Couldn’t delete “${item.node.name}”`,
            description: trashError(error),
        });
    }

    const asked = confirm?.kind === 'one' ? [confirm.item] : deletable;
    const kept = confirm?.kind === 'many' ? picked.length - deletable.length : 0;
    // What came through a link into a folder that goes, and hasn't been added.
    const going = (confirm?.kind === 'empty' ? plan.going : asked).map(({ node }) => node);
    // One's own is emptied whole by the server, with what this list doesn't show.
    const whole = confirm?.kind === 'empty' && place.kind === 'mine';
    const mine = useTrashQuestion(whole, () => setConfirm(null));
    const holds = !whole && going.some(({ kind }) => kind === 'folder');
    const { loss, refused } = useWaitingLoss(confirm !== null && holds, ({ trashed }) =>
        going.some(({ id }) => trashed.includes(id)),
    );
    const lost: WaitingLoss = whole ? mine.loss : holds ? loss : NO_LOSS;
    const asking =
        confirm?.kind === 'empty'
            ? {
                  title: place.words.emptyTitle,
                  text: place.words.emptyText?.(plan) ?? mine.says,
                  action: 'Empty Trash',
              }
            : {
                  title:
                      asked.length === 1
                          ? `Delete “${asked[0]!.node.name}” forever?`
                          : `Delete ${asked.length} items forever?`,
                  text: [place.words.deleteText(asked), othersStay(kept)].filter(Boolean).join(' '),
                  action: 'Delete forever',
              };
    // What it asks about goes with its family folder: the question too.
    useClosesWithFolder(
        (confirm?.kind === 'empty' ? plan.going : confirm ? asked : []).map(({ node }) => node),
        () => setConfirm(null),
    );
    // As it closes the dialog keeps what it asked, not what the answer made of it ("0 items").
    const [said, setSaid] = useState(asking);
    // The list changed under the question, somebody else's item in it now: it can't be answered as asked.
    if (confirm?.kind === 'empty' && !emptiable) setConfirm(null);
    else if (confirm && (said.title !== asking.title || said.text !== asking.text)) setSaid(asking);
    const words = confirm ? asking : said;
    const empty = trash.data !== undefined && rows.length === 0 && !trash.data.unopened;
    return (
        <div
            ref={listRef}
            // Columns by the list's own width, as the file lists' (LIST_COLUMN in file-list.tsx):
            // the name column keeps at least 320px; Was in goes first (its words move under the
            // name), then Size, then the action labels, then Trashed.
            className={cn(
                '@container/list relative flex flex-1 flex-col',
                marquee && 'select-none',
            )}
            data-family-trash={place.kind === 'family' || undefined}
        >
            <MarqueeBox ref={marqueeRef} />
            <PageHeader
                title="Trash"
                // Empty, the message in the middle says the same.
                description={empty ? undefined : place.words.description}
            >
                {emptiable && (
                    <Button
                        variant="outline"
                        disabled={working}
                        onClick={() => setConfirm({ kind: 'empty' })}
                    >
                        {emptying ? <Spinner /> : <Trash2Icon />}
                        {emptying
                            ? `Emptying… ${emptying.gone} of ${emptying.total}`
                            : 'Empty Trash'}
                    </Button>
                )}
            </PageHeader>
            {tabs}
            {(emptying || (batch && batch.requests > 1)) && (
                <Progress
                    label={
                        emptying
                            ? 'Emptying the Trash…'
                            : batch!.verb === 'Restoring'
                              ? 'Restoring…'
                              : 'Deleting forever…'
                    }
                    done={emptying ? emptying.gone : batch!.done}
                    total={emptying ? emptying.total : batch!.total}
                />
            )}
            {partial && (
                <PartialBanner
                    partial={partial}
                    place={place}
                    busy={working}
                    onRetry={() => void restoreMany(partial.failed.map(({ item }) => listed(item)))}
                    onDismiss={() => setPartial(null)}
                />
            )}
            {trash.isPending && <TrashRowsWaiting since={since} />}
            {trash.isError && (
                <EmptyState
                    icon={Trash2Icon}
                    title="The Trash couldn’t be opened"
                    body={`${trashError(trash.error)} Nothing in it has been deleted.`}
                >
                    <Button onClick={() => void trash.refetch()}>
                        <RotateCcwIcon />
                        Try again
                    </Button>
                </EmptyState>
            )}
            {empty && (
                <EmptyState icon={Trash2Icon} title="Trash is empty" body={place.words.empty} />
            )}
            {rows.length > 0 && (
                <table
                    aria-label={place.words.label}
                    aria-multiselectable="true"
                    className="w-full table-fixed border-collapse"
                >
                    <TrashHeads />
                    <tbody>
                        {rows.map((item) => {
                            const key = trashKey(item.node);
                            const changeable = mayChange(item);
                            const isSelected = changeable && selected.has(key);
                            const parent = item.ancestors.at(-1);
                            const parentName = folderOf(place, item);
                            const topName = place.top(item).name;
                            const location = item.ancestors
                                .map((folder) => folderOf(place, item, folder))
                                .join(' › ');
                            // The folder it was in: a link back to it, unless it is gone or in the Trash too.
                            const whereFolder =
                                item.parentTrashed || !parent ? (
                                    <span className="font-semibold">{parentName}</span>
                                ) : (
                                    <Link
                                        {...folderLink(parent.id, parent.workspaceId)}
                                        className="font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
                                    >
                                        {parentName}
                                    </Link>
                                );
                            const rowBusy = active?.key === key ? active.verb : null;
                            const rowFailed = failedKeys.has(key);
                            const filesWaiting = waitingIn.get(key);
                            const mark = (
                                <FileMark node={item.node} size={mobile ? 'row' : 'list'} />
                            );
                            return (
                                <ContextMenu
                                    key={key}
                                    disabled={!changeable}
                                    onOpenChange={(open) => {
                                        // A right-click on a row outside the selection acts on that row alone.
                                        if (open && !isSelected) select(key);
                                    }}
                                >
                                    <ContextMenuTrigger
                                        render={
                                            <tr
                                                aria-selected={changeable ? isSelected : undefined}
                                                data-node-id={key}
                                            />
                                        }
                                        className={cn(
                                            'group/row h-14 cursor-default border-b border-rule select-none',
                                            isSelected ? 'bg-accent' : 'hover:bg-hover',
                                            focusShown(key) && ROW_FOCUS,
                                        )}
                                    >
                                        <td className="min-w-0 p-0">
                                            <span
                                                className={cn(
                                                    'grid min-w-0 grid-cols-[2rem_minmax(0,1fr)] items-center gap-x-3 pl-5 sm:pl-8 md:grid-cols-[2.5rem_minmax(0,1fr)] md:gap-x-4',
                                                    // A third line makes the row taller than its least height.
                                                    filesWaiting && 'py-1.5',
                                                )}
                                            >
                                                <span
                                                    className={cn(
                                                        filesWaiting ? 'row-span-3' : 'row-span-2',
                                                        // A line less where Was in has a column of its own.
                                                        !rowFailed &&
                                                            (filesWaiting
                                                                ? TRASH_COLUMN.whereSpanWaiting
                                                                : TRASH_COLUMN.whereSpan),
                                                    )}
                                                >
                                                    {changeable ? (
                                                        <SelectableMark
                                                            name={item.node.name}
                                                            checked={isSelected}
                                                            revealed={coarse && picked.length > 0}
                                                            onToggle={() => toggle(key)}
                                                        >
                                                            {mark}
                                                        </SelectableMark>
                                                    ) : (
                                                        <span className="flex size-8 items-center justify-center md:size-10">
                                                            {mark}
                                                        </span>
                                                    )}
                                                </span>
                                                <span className="truncate text-[14px] font-medium md:text-[15px]">
                                                    {item.node.name}
                                                </span>
                                                {rowFailed ? (
                                                    <span className="col-start-2 truncate text-[13px] font-semibold text-destructive">
                                                        Couldn’t be restored
                                                    </span>
                                                ) : (
                                                    // Where it was, on screens with no room for the column.
                                                    <span
                                                        className={cn(
                                                            TRASH_COLUMN.whereLine,
                                                            'truncate text-[13px] text-muted-foreground',
                                                        )}
                                                        title={location}
                                                    >
                                                        Was in {whereFolder}
                                                        {item.parentTrashed &&
                                                            ', also in the Trash'}
                                                    </span>
                                                )}
                                                {!!filesWaiting && (
                                                    <span className="col-start-2 text-[13px] text-muted-foreground">
                                                        {waitsLine(filesWaiting)}
                                                    </span>
                                                )}
                                            </span>
                                        </td>
                                        <td
                                            className={cn(
                                                TRASH_COLUMN.where,
                                                'min-w-0 pr-4 text-[13px]',
                                            )}
                                        >
                                            <span
                                                className="flex min-w-0 flex-col"
                                                title={location}
                                            >
                                                <span className="truncate">{whereFolder}</span>
                                                {item.parentTrashed && (
                                                    <span className="text-muted-foreground">
                                                        Also in the Trash
                                                    </span>
                                                )}
                                            </span>
                                        </td>
                                        <td
                                            className={cn(
                                                TRASH_COLUMN.trashed,
                                                'text-[13px] text-muted-foreground tabular-nums',
                                            )}
                                        >
                                            {formatWhen(item.node.trashedAt)}
                                        </td>
                                        <td
                                            className={cn(
                                                TRASH_COLUMN.size,
                                                'pr-2 text-right text-[13px] text-muted-foreground tabular-nums',
                                            )}
                                        >
                                            {item.node.kind === 'folder' ? (
                                                '–'
                                            ) : !item.node.currentVersion ? (
                                                <span title="This upload didn’t finish, so nothing was stored.">
                                                    –
                                                </span>
                                            ) : (
                                                formatBytes(nodeSize(item.node))
                                            )}
                                        </td>
                                        <td className="pr-3 text-right sm:pr-5">
                                            {rowBusy ? (
                                                <output className="inline-flex items-center gap-2 pr-2 text-[13px] text-muted-foreground">
                                                    <Spinner />
                                                    <span className={TRASH_COLUMN.actionLabel}>
                                                        {rowBusy === 'restoring'
                                                            ? 'Restoring…'
                                                            : 'Deleting forever…'}
                                                    </span>
                                                </output>
                                            ) : !changeable ? null : (
                                                <span
                                                    className={cn(
                                                        'flex justify-end gap-1 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100',
                                                        coarse || isSelected
                                                            ? 'opacity-100'
                                                            : 'opacity-0',
                                                    )}
                                                >
                                                    <Button
                                                        variant="outline"
                                                        disabled={working}
                                                        aria-label={
                                                            item.parentTrashed
                                                                ? `Restore “${item.node.name}” to ${topName}`
                                                                : `Restore “${item.node.name}”`
                                                        }
                                                        title={
                                                            item.parentTrashed
                                                                ? `Its folder “${parentName}” is in the Trash too.`
                                                                : undefined
                                                        }
                                                        onClick={() => void restore(item)}
                                                    >
                                                        <RotateCcwIcon />
                                                        <span className={TRASH_COLUMN.actionLabel}>
                                                            {item.parentTrashed
                                                                ? `Restore to ${topName}`
                                                                : 'Restore'}
                                                        </span>
                                                    </Button>
                                                    {item.mayDelete && (
                                                        <Button
                                                            variant="ghost"
                                                            size="icon"
                                                            aria-label={`Delete “${item.node.name}” forever`}
                                                            title="Delete forever"
                                                            className="text-destructive hover:bg-destructive-soft hover:text-destructive"
                                                            disabled={working}
                                                            onClick={() =>
                                                                setConfirm({ kind: 'one', item })
                                                            }
                                                        >
                                                            <Trash2Icon />
                                                        </Button>
                                                    )}
                                                </span>
                                            )}
                                        </td>
                                    </ContextMenuTrigger>
                                    <ContextMenuContent>
                                        <ContextMenuItem
                                            disabled={working}
                                            onClick={() =>
                                                isSelected && picked.length > 1
                                                    ? void restoreMany(picked)
                                                    : void restore(item)
                                            }
                                        >
                                            {isSelected && picked.length > 1
                                                ? `Restore ${picked.length} items`
                                                : item.parentTrashed
                                                  ? `Restore to ${topName}`
                                                  : 'Restore'}
                                            <ContextMenuShortcut>
                                                {keyLabel('Enter')}
                                            </ContextMenuShortcut>
                                        </ContextMenuItem>
                                        {(isSelected && picked.length > 1
                                            ? deletable.length > 0
                                            : item.mayDelete) && (
                                            <>
                                                <ContextMenuSeparator />
                                                <ContextMenuItem
                                                    variant="destructive"
                                                    disabled={working}
                                                    onClick={() =>
                                                        setConfirm(
                                                            isSelected && picked.length > 1
                                                                ? { kind: 'many' }
                                                                : { kind: 'one', item },
                                                        )
                                                    }
                                                >
                                                    Delete forever
                                                    <ContextMenuShortcut>
                                                        {keyLabel('Backspace')}
                                                    </ContextMenuShortcut>
                                                </ContextMenuItem>
                                            </>
                                        )}
                                    </ContextMenuContent>
                                </ContextMenu>
                            );
                        })}
                    </tbody>
                </table>
            )}
            {stays && (
                <p
                    data-family-trash-stays
                    className="px-5 py-4 text-[13px] text-muted-foreground sm:px-8"
                >
                    {stays}
                </p>
            )}
            {picked.length > 0 && (
                <SelectionBar
                    label={
                        batch
                            ? `${batch.verb} ${batch.done} of ${batch.total}`
                            : `${picked.length} selected`
                    }
                    onClear={batch ? undefined : clear}
                >
                    <SelectionAction
                        icon={RotateCcwIcon}
                        label="Restore"
                        disabled={working}
                        onClick={() => void restoreMany(picked)}
                    />
                    {deletable.length > 0 && (
                        <SelectionAction
                            icon={Trash2Icon}
                            label="Delete forever"
                            disabled={working}
                            onClick={() => setConfirm({ kind: 'many' })}
                        />
                    )}
                    {!allPicked && (
                        <SelectionAction
                            icon={ListChecksIcon}
                            label="Select all"
                            secondary
                            disabled={working}
                            onClick={selectAll}
                        />
                    )}
                </SelectionBar>
            )}
            <AlertDialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{words.title}</AlertDialogTitle>
                        <AlertDialogDescription>{words.text}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <WaitingLossLine loss={lost} />
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            disabled={lost.state !== 'known' || (whole && !mine.ready)}
                            onClick={() => {
                                const target = confirm;
                                if (lost.state !== 'known') return;
                                const { told } = lost;
                                setConfirm(null);
                                // Ended in the same moment: nothing of the session after it goes.
                                if (whole && !mine.stands()) return;
                                if (target?.kind === 'empty')
                                    void emptyAll(told, whole ? mine.upTo : undefined);
                                else if (target?.kind === 'many') void purgeMany(deletable, told);
                                else if (target?.kind === 'one') void purge(target.item, told);
                            }}
                        >
                            {words.action}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
}

/*
 * The Trash list's columns by its own width (see the list's comment): the name column keeps
 * at least 320px beside 128px of icon actions (on touch, Restore 48px and Delete forever 44px).
 * Was in goes first (its words move under the name, `whereLine`, and the mark spans both lines,
 * `whereSpan`), then Size, then the action labels (the actions widen to 256px, which "Restore to
 * My files" and Delete forever need on touch), then Trashed.
 */
const TRASH_COLUMN = {
    where: 'hidden @min-[66rem]/list:table-cell',
    whereLine: '@min-[66rem]/list:hidden',
    whereSpan: '@min-[66rem]/list:row-span-1',
    whereSpanWaiting: '@min-[66rem]/list:row-span-2',
    trashed: 'hidden @min-[37rem]/list:table-cell',
    size: 'hidden @min-[51rem]/list:table-cell',
    actionsWide: '@min-[45rem]/list:w-64',
    actionLabel: '@max-[45rem]/list:sr-only',
} as const;
