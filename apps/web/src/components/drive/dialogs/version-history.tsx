import type { HistoryPage } from '@hushos/drive/api';
import type { DriveClient, DriveNode } from '@hushos/drive/client';
import { PENDING, type IntegrityIssue } from '@hushos/drive/trust';
import {
    useInfiniteQuery,
    useQueries,
    useQuery,
    useQueryClient,
    type QueryClient,
} from '@tanstack/react-query';
import { DownloadIcon, EyeIcon, InfoIcon, RotateCcwIcon, Trash2Icon } from 'lucide-react';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Fact } from '@/components/drive/fact';
import { NodeMoreMenu, type MenuEntry } from '@/components/drive/node-actions';
import { firstName } from '@/components/drive/sharing/add-someone';
import { UnverifiedMark, useSignerNames } from '@/components/drive/sharing/unverified-mark';
import { Preview } from '@/components/drive/viewers/preview';
import { Spinner } from '@/components/shared/motion';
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
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { toast } from '@/components/ui/toast';
import { sessionNow } from '@/lib/account/device-session';
import { useAuthView } from '@/lib/auth/auth-view';
import {
    clientFor,
    driveError,
    driveKeys,
    folderQueryOptions,
    formatBytes,
    invalidateFolders,
    settleAfterWrite,
    stillWanted,
    versionTimeQueryOptions,
    writableClientFor,
} from '@/lib/drive/drive';
import { sentOf, sentWords } from '@/lib/drive/sent-by';
import { downloadAsShown } from '@/lib/drive/transfers/downloads';
import {
    goesWords,
    keptWords,
    staysWords,
    versionFrom,
    whenExactly,
    whenListed,
} from '@/lib/drive/version-words';
import { goesWhenRefused, noAnswer, unreadable } from '@/lib/platform/no-answer';
import { cue } from '@/lib/platform/sounds';
import {
    changedByLabel,
    changedByWords,
    versionWriter,
    type SignerNames,
} from '@/lib/trust/integrity-lines';
import { isLookedAt, versionIssues, versionVerdict, type VersionRow } from '@/lib/trust/looked-at';
import { useLook } from '@/lib/trust/use-looked-at';

/*
 * A file's versions where the server keeps more than one (docs/version-history-design.md 7): newest first under their
 * days, a page at a time as it is scrolled. A row says who wrote it once that is checked, and nothing before. Restore
 * makes a new version on top, so nothing is lost by it and it asks nothing.
 *
 * What the person sees and what is read meanwhile are kept apart:
 * - Pinned at the press: the version open in the viewer, its bytes, and which version was the file then; a menu's
 *   entries, as they stood when it opened; what a question named, with the server's figures. An act goes by these
 *   alone, so whatever changed since is refused, never put aside unseen.
 * - Following the server, read again on every change here, on focus and while a version is open: the rows, their
 *   checks, the figures, and so whether the open one is the file, when it was replaced and whether it is there.
 */

type Page = Awaited<ReturnType<DriveClient['versionsPage']>>;
type Version = Page['versions'][number];
/* By each version's `checkedOf`: a verdict is for that alone. */
type Checks = Awaited<ReturnType<DriveClient['checkVersions']>>;

/* As its own check has it. Not in yet, it says nothing, like one in version 2 that nobody looked at. */
const UNSAID = { integrity: 'unchecked', rekeyed: null, waits: true } as const;
const checkedRow = (version: Version, check: ReturnType<Checks['get']>): VersionRow => ({
    ...version,
    ...(check ?? UNSAID),
});

const cameAt = (version: Pick<Version, 'readyAt' | 'createdAt'>) =>
    version.readyAt ?? version.createdAt;
/*
 * The file as of one version, for the viewer and a download: its bytes, and its own check, never the one of the row
 * in the folder. Not checked yet until that is in.
 */
function asOf(node: DriveNode, version: Version, check: ReturnType<Checks['get']>): DriveNode {
    const { integrity } = node;
    return {
        ...node,
        currentVersion: version,
        content: version.content,
        integrity: !integrity
            ? null
            : integrity === PENDING || !check
              ? PENDING
              : {
                    metadata: integrity.metadata,
                    version: check.integrity,
                    rekeyed: {
                        metadata: integrity.rekeyed?.metadata ?? null,
                        version: check.rekeyed,
                    },
                    waits: {
                        metadata: integrity.waits?.metadata ?? null,
                        version: check.waits ? 'unasked' : null,
                    },
                },
    };
}
const sizeOf = ({ content }: Pick<Version, 'content'>) =>
    content ? formatBytes(content.plaintextSize) : 'Size unknown';

/* Of all pages. */
const together = (pages: { data?: Checks | undefined }[]): Checks =>
    new Map(pages.flatMap(({ data }) => (data ? [...data] : [])));

/*
 * A version open in the viewer: its record as it was opened, whose bytes are shown, and which one was the file then,
 * as Restore puts back over that alone.
 */
type Viewing = { version: Version; over: string | undefined };

/* Counts the dialog's openings, each with its own list. */
let openings = 0;
/* While a version is open in the viewer. No feed says that one was deleted. */
const LOOK_AGAIN_MS = 30_000;

export function VersionHistory({
    node,
    onOpenChange,
    writable,
}: {
    node: DriveNode;
    onOpenChange: (open: boolean) => void;
    writable: boolean;
}) {
    const queryClient = useQueryClient();
    const names = useSignerNames(
        useAuthView((state) => state.unlockedUserId),
        true,
    );
    const [openedAt] = useState(() => Date.now());
    const [opening] = useState(() => ++openings);
    const [pending, setPending] = useState<'restore' | 'delete' | null>(null);
    const [viewing, setViewing] = useState<Viewing | null>(null);
    /* Why the viewer closed by itself. */
    const [lost, setLost] = useState<'gone' | 'changed' | null>(null);
    const [detailed, setDetailed] = useState({ id: '', open: false });
    const [asking, setAsking] = useState<Asked | null>(null);
    const key = [...driveKeys.versions(node.id), 'history', opening];
    const list = useInfiniteQuery({
        queryKey: key,
        queryFn: ({ pageParam }) =>
            clientFor(node.workspaceId).versionsPage(node, pageParam ?? undefined),
        initialPageParam: null as string | null,
        getNextPageParam: (page) => page.nextCursor,
        staleTime: 0,
        gcTime: 0,
        refetchInterval: viewing ? LOOK_AGAIN_MS : false,
        ...goesWhenRefused,
    });
    const pages = list.data?.pages ?? [];
    const answers = useQueries({
        queries: pages.map((page) => ({
            queryKey: [...key, 'checks', page.versions.map((version) => version.checkedOf).join()],
            queryFn: async (): Promise<Checks> => {
                const found = await clientFor(node.workspaceId).checkVersions(page);
                return new Map(
                    page.versions.map((version) => [version.checkedOf, found.get(version.id)!]),
                );
            },
            staleTime: 0,
            gcTime: 0,
        })),
        combine: together,
    });
    // One more or less moves every page, which is then checked again: one with the same `checkedOf` says what it said till then.
    const [checked, setChecked] = useState<Checks>(new Map());
    const news = [...answers].filter(([of, check]) => checked.get(of) !== check);
    if (news.length) setChecked(new Map([...checked, ...news]));
    const time = useQuery(versionTimeQueryOptions(node.workspaceId)).data;

    // Nothing is left of them after a refusal (`goesWhenRefused`); without an answer they stay.
    const rows = pages.flatMap(({ versions }) => versions);
    const [first] = pages;
    const all = first?.earlier;
    const present = all?.currentVersionId;
    // False once this account is told of the present version alone: one that isn't listed may well be there.
    const whole = pages.length > 0 && pages.every((page) => page.whole);

    // The open version was deleted somewhere else, or this account may not see it any more: the viewer closes. Only
    // an answer says so, and one with the page it would be on by now.
    const { isFetching, hasNextPage, fetchNextPage, isError, error } = list;
    const rowOf = (id: string) => rows.find((version) => version.id === id);
    const unseen = viewing !== null && !isFetching && !rowOf(viewing.version.id);
    const lookOn = unseen && !isError && hasNextPage;
    if (unseen && !lookOn && !(isError && noAnswer(error))) {
        setViewing(null);
        setLost(!isError && whole ? 'gone' : null);
    }
    // The server has another record under its id now (a key change seals one, too): what is said of that isn't of the
    // bytes on screen.
    const listed = viewing && rowOf(viewing.version.id);
    if (viewing && listed && listed.checkedOf !== viewing.version.checkedOf) {
        setViewing(null);
        setLost('changed');
    }
    useEffect(() => {
        if (lookOn) void fetchNextPage();
    }, [lookOn, fetchNextPage]);
    const shown = viewing && {
        ...viewing.version,
        ...(listed && { current: listed.current, supersededAt: listed.supersededAt }),
    };
    const detail = rowOf(detailed.id);

    async function refresh() {
        settleAfterWrite(queryClient);
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: driveKeys.versions(node.id) }),
            invalidateFolders(queryClient, node.parentId),
        ]);
    }
    // Both are held to the session they begin in: once a sign-out starts, in any tab, or the device locks, nothing is
    // sent and an answer still on its way says nothing.
    async function restore(version: Version, over: string) {
        const stands = sessionNow();
        if (!stands()) return;
        setPending('restore');
        try {
            const made = await writableClientFor(node.workspaceId).restoreVersion(
                node,
                version.id,
                over,
                stillWanted(stands, node.workspaceId),
            );
            if (!stands()) return;
            cue('success');
            sayRestored(queryClient, made, over, `Restored ${versionFrom(cameAt(version))}`);
            // It goes on once this is closed, and doesn't close another opened after it.
            if (opening === openings) onOpenChange(false);
        } catch (error) {
            if (!stands()) return;
            // Another is the file by now: they look at the list first.
            if ((error as { code?: unknown }).code === 'stale') setViewing(null);
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t restore this version',
                description: driveError(error),
            });
        } finally {
            setPending(null);
            if (stands()) await refresh();
        }
    }
    async function remove(asked: Asked) {
        const stands = sessionNow();
        if (!stands()) return;
        setPending('delete');
        const done = () => {
            cue('close');
            const many = asked.kind === 'all' && asked.versions !== 1;
            toast.add({ type: 'success', title: many ? 'Versions deleted' : 'Version deleted' });
        };
        try {
            // Refused here already where the folder can't be written any more.
            const client = writableClientFor(node.workspaceId);
            const wanted = stillWanted(stands, node.workspaceId);
            if (asked.kind === 'one')
                await client.discardVersion(node, asked.version.id, undefined, wanted);
            else await client.discardHistory(node, asked.currentId, asked, wanted);
            if (stands()) done();
        } catch (error) {
            // It may have been done and only its answer lost: what is there now says so.
            const gone = noAnswer(error) && stands() && (await isGone(node, asked));
            if (!stands()) return;
            if (gone) return done();
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t delete',
                description: driveError(error),
            });
        } finally {
            setPending(null);
            if (stands()) await refresh();
        }
    }

    const rowFor = (version: Version) => checkedRow(version, checked.get(version.checkedOf));
    const shownRow = shown && rowFor(shown);
    const shownSaid = useSaid(node, shownRow, names);
    const view = (version: Version) => {
        setLost(null);
        setViewing({ version, over: present });
    };
    const fileAsOf = (version: Version) => asOf(node, version, checked.get(version.checkedOf));
    const download = (version: Version) => void downloadAsShown(fileAsOf(version), { ask: true });
    const entriesFor = (version: Version): MenuEntry[][] => {
        const there = version.objectStatus === 'ready';
        const open = { label: 'Open', icon: EyeIcon, onSelect: () => view(version) };
        const back =
            there && writable && present && !version.current && pending === null
                ? {
                      label: 'Restore',
                      icon: RotateCcwIcon,
                      onSelect: () => void restore(version, present),
                  }
                : null;
        const save = { label: 'Download', icon: DownloadIcon, onSelect: () => download(version) };
        const details = {
            label: 'Details',
            icon: InfoIcon,
            onSelect: () => setDetailed({ id: version.id, open: true }),
        };
        const away = {
            label: 'Delete',
            icon: Trash2Icon,
            destructive: true,
            onSelect: () => setAsking({ kind: 'one', version }),
        };
        const mayDelete = writable && !version.current && version.mayDelete && pending === null;
        return [
            [...(there ? [open] : []), ...(back ? [back] : []), ...(there ? [save] : [])],
            [details],
            mayDelete ? [away] : [],
        ].filter(({ length }) => length > 0);
    };

    // The server's own figure, never the rows loaded so far: it deletes that many or none.
    const changes = first?.versionChanges;
    const away: MenuEntry[][] =
        writable && all?.mayDelete && all.versions > 0 && present && typeof changes === 'number'
            ? [
                  [
                      {
                          label: 'Delete earlier versions',
                          icon: Trash2Icon,
                          destructive: true,
                          onSelect: () => {
                              if (pending !== null) return;
                              setAsking({
                                  kind: 'all',
                                  currentId: present,
                                  versions: all.versions,
                                  versionChanges: changes,
                              });
                          },
                      },
                  ],
              ]
            : [];
    const kept = keptWords(time);
    return (
        <>
            <DialogHeader className="pr-0">
                <DialogTitle>Versions</DialogTitle>
                <DialogDescription className="line-clamp-2" title={node.name}>
                    {node.name}
                </DialogDescription>
            </DialogHeader>
            {away.length > 0 && (
                // Beside the button that closes the dialog.
                <div className="absolute top-3.5 right-13 pointer-coarse:top-2.5 pointer-coarse:right-14 sm:top-4.5 sm:right-14 sm:pointer-coarse:top-3.5 sm:pointer-coarse:right-15">
                    <PinnedMenu name="these versions" entries={away} />
                </div>
            )}
            {lost && (
                <p role="alert" className="text-sm text-destructive">
                    {lost === 'gone'
                        ? 'This version isn’t there any more.'
                        : 'This version changed. Open it again.'}
                </p>
            )}
            <div className="-mx-3 flex max-h-[min(60dvh,560px)] min-h-[136px] flex-col overflow-y-auto">
                {list.isPending && (
                    <div className="flex flex-1 items-center justify-center text-muted-foreground">
                        <Spinner />
                    </div>
                )}
                {unreadable(list) && (
                    <p className="px-3 py-5 text-sm text-destructive">{driveError(list.error)}</p>
                )}
                <ul className="flex flex-col">
                    {rows.map((version, index) => {
                        const listed = whenListed(cameAt(version), openedAt);
                        const above = rows[index - 1];
                        const heads =
                            !above || whenListed(cameAt(above), openedAt).under !== listed.under;
                        return (
                            <Fragment key={version.id}>
                                {heads && (
                                    <li className="px-3 pt-4 pb-1 text-[13px] font-semibold text-muted-foreground first:pt-0">
                                        {listed.under}
                                    </li>
                                )}
                                <Row
                                    node={node}
                                    version={rowFor(version)}
                                    names={names}
                                    at={listed.at}
                                    now={openedAt}
                                    entries={entriesFor(version)}
                                    onOpen={() => view(version)}
                                />
                            </Fragment>
                        );
                    })}
                </ul>
                {hasNextPage && (
                    <More
                        failed={list.isFetchNextPageError}
                        busy={isFetching}
                        onMore={fetchNextPage}
                    />
                )}
                {whole && !hasNextPage && (
                    <p className="px-3 pt-4 pb-1 text-[13px] text-muted-foreground">
                        {rows.length === 1 && 'No earlier versions yet. '}
                        {kept}
                    </p>
                )}
            </div>
            <DialogFooter>
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                    Done
                </Button>
            </DialogFooter>
            <Preview
                files={[]}
                current={shown && fileAsOf(shown)}
                onChange={(next) => !next && setViewing(null)}
                onDownload={(shown) => void downloadAsShown(shown, { ask: true })}
                version={
                    viewing && shown && shownRow && !shown.current
                        ? {
                              row: shownRow,
                              meta: [
                                  whenExactly(cameAt(shown)),
                                  shownSaid?.sent ?? shownSaid?.writer?.name,
                                  sizeOf(shown),
                              ]
                                  .filter(Boolean)
                                  .join(' · '),
                              banner: shown.supersededAt
                                  ? `Replaced ${whenExactly(shown.supersededAt, { lower: true })}.`
                                  : '',
                              restoring: pending === 'restore',
                              onRestore:
                                  writable && viewing.over
                                      ? () => void restore(viewing.version, viewing.over!)
                                      : undefined,
                          }
                        : undefined
                }
            />
            <Dialog
                open={detailed.open && detail !== undefined}
                onOpenChange={(open) => !open && setDetailed({ ...detailed, open })}
            >
                <DialogContent className="sm:max-w-[420px]">
                    {detail && (
                        <Details
                            node={node}
                            version={rowFor(detail)}
                            names={names}
                            stays={staysWords(detail.stays)}
                        />
                    )}
                </DialogContent>
            </Dialog>
            <Question
                asked={asking}
                onClose={() => setAsking(null)}
                onDelete={(asked) => void remove(asked)}
            />
        </>
    );
}

/* What a question to delete is about, as the list had it when it was asked. */
type Asked =
    | { kind: 'one'; version: Version }
    | {
          kind: 'all';
          currentId: string;
          versions: number;
          versionChanges: NonNullable<HistoryPage['versionChanges']>;
      };

/* Whether what was to be deleted is, by the server's own list. */
async function isGone(node: DriveNode, asked: Asked) {
    const client = clientFor(node.workspaceId);
    if (asked.kind === 'all')
        return (await client.historyNow(node).catch(() => null))?.alone === true;
    const now = await client.versionsNow(node).catch(() => null);
    return now !== null && !now.some(({ id }) => id === asked.version.id);
}

/*
 * Undo puts the version back that was there before, as another one on top, and only while the one the restore made is
 * the file: the server holds it to that, and the button goes once the folder's list says otherwise.
 */
function sayRestored(queryClient: QueryClient, made: DriveNode, before: string, title: string) {
    const its = folderQueryOptions(made.parentId ?? '', made.workspaceId).queryKey;
    const replaced = () => {
        const row = queryClient
            .getQueryData(its)
            ?.children.find((child) => child.id === made.id)?.currentVersion;
        // The list may still be the one from before the restore.
        return row && ![made.currentVersion?.id, before].includes(row.id);
    };
    const unwatch = queryClient.getQueryCache().subscribe(() => {
        if (replaced()) toast.close(notice);
    });
    const notice = toast.add({
        type: 'success',
        title,
        timeout: 8_000,
        onClose: unwatch,
        actionProps: { children: 'Undo', onClick: () => void undo() },
    });
    async function undo() {
        toast.close(notice);
        const stands = sessionNow();
        if (!stands()) return;
        try {
            await writableClientFor(made.workspaceId).restoreVersion(
                made,
                before,
                undefined,
                stillWanted(stands, made.workspaceId),
            );
            if (!stands()) return;
            cue('success');
            toast.add({ type: 'success', title: 'Restore undone' });
        } catch (error) {
            if (!stands()) return;
            cue('error');
            toast.add({ type: 'error', title: 'Couldn’t undo', description: driveError(error) });
        }
        settleAfterWrite(queryClient);
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: driveKeys.versions(made.id) }),
            invalidateFolders(queryClient, made.parentId),
        ]);
    }
}

/* What a row, the viewer and the details say of who wrote a version: the one place its check becomes words. */
type Said = {
    issues: IntegrityIssue[];
    writer: ReturnType<typeof versionWriter>;
    /* "Greta, by link", for one that came through a link. */
    sent: string | null;
};
/* By its own check, and by what a look at that one found (lib/trust/looked-at.ts). It asks for nothing. */
function useSaid<T extends VersionRow | null>(
    node: DriveNode,
    version: T,
    names: SignerNames,
): Said | (T & null) {
    const found = useLook(
        version && isLookedAt(node, version) ? node : null,
        version ?? undefined,
    )?.found;
    if (!version) return null as T & null;
    // The name they typed is kept on the file, for the version it was made with: another came from somebody else.
    const made = version.createdAt === node.createdAt ? sentOf(node) : null;
    const sent = version.byLink ? sentWords(made ?? { name: null }) : null;
    const issues = versionIssues(version, found);
    const writer = issues.length
        ? null
        : versionWriter(version, versionVerdict(version, found), names);
    return { issues, writer, sent };
}

/* What is chosen in it is done to the list as it stood when it opened. */
function PinnedMenu({ name, entries }: { name: string; entries: MenuEntry[][] }) {
    const [held, setHeld] = useState<MenuEntry[][] | null>(null);
    const drawn = useRef(entries);
    useEffect(() => {
        drawn.current = entries;
    });
    const onOpenChange = useCallback((open: boolean) => setHeld(open ? drawn.current : null), []);
    return <NodeMoreMenu name={name} entries={held ?? entries} onOpenChange={onOpenChange} />;
}

function Row({
    node,
    version,
    names,
    at,
    now,
    entries,
    onOpen,
}: {
    node: DriveNode;
    version: VersionRow;
    names: SignerNames;
    at: string;
    now: number;
    entries: MenuEntry[][];
    onOpen: () => void;
}) {
    const said = useSaid(node, version, names);
    const there = version.objectStatus === 'ready';
    const facts = [
        said.sent ?? (said.writer && firstName(said.writer.name)),
        sizeOf(version),
        version.objectStatus === 'missing' && 'missing',
        version.restoredFromAt &&
            `Restored from ${whenExactly(version.restoredFromAt, { lower: true })}`,
        goesWords(version.stays, now),
    ].filter(Boolean);
    return (
        <li
            data-version={version.id}
            className="relative flex min-h-14 items-center gap-2 rounded-lg px-3 py-1.5 has-[button[data-open]:hover]:bg-hover"
        >
            {/* The whole row opens it; what stands above has its own. */}
            <button
                type="button"
                data-open
                disabled={!there}
                aria-label={`Open ${versionFrom(cameAt(version))}`}
                onClick={onOpen}
                className="absolute inset-0 cursor-pointer rounded-lg outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring disabled:cursor-default"
            />
            <span className="pointer-events-none relative flex min-w-0 flex-1 flex-col">
                <span className="flex items-center gap-2">
                    <span className="text-[15px] font-semibold tabular-nums">{at}</span>
                    {version.current && <Badge variant="secondary">Now</Badge>}
                    <span className="pointer-events-auto flex">
                        <UnverifiedMark node={node} version={version} variant="icon" />
                    </span>
                </span>
                <span className="text-[13px] text-muted-foreground tabular-nums">
                    {facts.join(' · ')}
                </span>
            </span>
            <span className="relative">
                <PinnedMenu name={versionFrom(cameAt(version))} entries={entries} />
            </span>
        </li>
    );
}

/* The list's end while there is more: it goes on once that is near. */
function More({ failed, busy, onMore }: { failed: boolean; busy: boolean; onMore: () => unknown }) {
    const end = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (failed || busy || !end.current) return;
        const watch = new IntersectionObserver(
            ([entry]) => entry?.isIntersecting && void onMore(),
            { root: end.current.parentElement, rootMargin: '400px' },
        );
        watch.observe(end.current);
        return () => watch.disconnect();
    }, [failed, busy, onMore]);
    return (
        <div
            ref={end}
            className="flex min-h-14 items-center justify-center gap-3 text-sm text-muted-foreground"
        >
            {failed ? (
                <>
                    Couldn’t load more.
                    <Button variant="outline" onClick={() => void onMore()}>
                        Try again
                    </Button>
                </>
            ) : (
                <Spinner />
            )}
        </div>
    );
}

function Details({
    node,
    version,
    names,
    stays,
}: {
    node: DriveNode;
    version: VersionRow;
    names: SignerNames;
    stays: string | null;
}) {
    const { issues, writer, sent } = useSaid(node, version, names);
    const [issue] = issues;
    return (
        <>
            <DialogHeader>
                <DialogTitle>{version.current ? 'Version now' : 'Earlier version'}</DialogTitle>
            </DialogHeader>
            <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-4 gap-y-2.5 text-sm">
                <Fact label="Saved">{whenExactly(cameAt(version))}</Fact>
                {version.supersededAt && (
                    <Fact label="Replaced">{whenExactly(version.supersededAt)}</Fact>
                )}
                {version.restoredFromAt && (
                    <Fact label="Restored from">{whenExactly(version.restoredFromAt)}</Fact>
                )}
                <Fact label="Size">{sizeOf(version)}</Fact>
                {sent && (
                    <Fact label="Added by">
                        <bdi>{sent}</bdi>
                    </Fact>
                )}
                {issue && (
                    <Fact label={changedByLabel(issue)}>
                        <span className="inline-flex flex-wrap items-center gap-2">
                            {/* The mark says it already where no answer came. */}
                            {!issue.unanswered && changedByWords(issue, names)}
                            <UnverifiedMark node={node} version={version} />
                        </span>
                    </Fact>
                )}
                {writer && (
                    <Fact label="Added by">
                        <span className="flex flex-col">
                            {writer.name}
                            {!writer.checked && (
                                <span className="text-[13px] text-muted-foreground">
                                    Not verified
                                </span>
                            )}
                        </span>
                    </Fact>
                )}
                {stays && <Fact label="Stays">{stays}</Fact>}
            </dl>
        </>
    );
}

function Question({
    asked,
    onClose,
    onDelete,
}: {
    asked: Asked | null;
    onClose: () => void;
    onDelete: (asked: Asked) => void;
}) {
    // Its words stay while it closes.
    const [last, setLast] = useState(asked);
    if (asked && asked !== last) setLast(asked);
    const one = last?.kind === 'one' ? last.version : null;
    const versions = last?.kind === 'all' ? last.versions : 1;
    return (
        <AlertDialog open={asked !== null} onOpenChange={(open) => !open && onClose()}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>
                        {one
                            ? `Delete ${versionFrom(cameAt(one))}?`
                            : versions === 1
                              ? 'Delete the earlier version?'
                              : `Delete ${versions.toLocaleString('en-US')} earlier versions?`}
                    </AlertDialogTitle>
                    <AlertDialogDescription>This can’t be undone.</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                        variant="destructive"
                        onClick={() => {
                            onClose();
                            if (asked) onDelete(asked);
                        }}
                    >
                        {versions === 1 ? 'Delete version' : 'Delete versions'}
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}
