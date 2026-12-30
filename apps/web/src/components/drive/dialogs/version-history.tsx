import type { HistoryPage } from '@hushos/drive/api';
import type { DriveClient, DriveNode } from '@hushos/drive/client';
import { recordIssues, type IntegrityIssue } from '@hushos/drive/trust';
import {
    useInfiniteQuery,
    useQueries,
    useQuery,
    useQueryClient,
    type QueryClient,
} from '@tanstack/react-query';
import { DownloadIcon, EyeIcon, InfoIcon, RotateCcwIcon, Trash2Icon } from 'lucide-react';
import { Fragment, useEffect, useRef, useState } from 'react';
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
    writableClientFor,
} from '@/lib/drive/drive';
import { driveApi } from '@/lib/drive/drive-api';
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
import { noAnswer } from '@/lib/platform/no-answer';
import { cue } from '@/lib/platform/sounds';
import {
    changedByLabel,
    changedByWords,
    versionWriter,
    type SignerNames,
} from '@/lib/trust/integrity-lines';

/*
 * A file's versions where the server keeps more than one (docs/version-history-design.md 7): newest first under their
 * days, a page at a time as it is scrolled. A row says who wrote it once that is checked, and nothing before. Restore
 * makes a new version on top, so nothing is lost by it and it asks nothing.
 */

type Page = Awaited<ReturnType<DriveClient['versionsPage']>>;
type Version = Page['versions'][number];
/* By `recordOf`. */
type Checks = Awaited<ReturnType<DriveClient['checkVersions']>>;

const cameAt = (version: Version) => version.readyAt ?? version.createdAt;
/* The file as of one version: its content (size, thumbnail) is that version's. */
const asOf = (node: DriveNode, version: Version): DriveNode => ({
    ...node,
    currentVersion: version,
    content: version.content,
});
const sizeOf = ({ content }: Version) =>
    content ? formatBytes(content.plaintextSize) : 'Size unknown';

/* What a check was of: the same version signed again is another. */
const recordOf = ({ id, signature }: Pick<Version, 'id' | 'signature'>) => `${id}.${signature}`;
/* Of all pages, by record. */
const together = (pages: { data?: Checks | undefined }[]): Checks =>
    new Map(pages.flatMap(({ data }) => (data ? [...data] : [])));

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
    const [viewing, setViewing] = useState<Version | null>(null);
    const [lost, setLost] = useState(false);
    const [detailed, setDetailed] = useState<Version | null>(null);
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
    });
    const pages = list.data?.pages ?? [];
    const answers = useQueries({
        queries: pages.map((page) => ({
            queryKey: [...key, 'checks', page.keyEpoch, page.versions.map(recordOf).join()],
            queryFn: async (): Promise<Checks> => {
                const found = await clientFor(node.workspaceId).checkVersions(page);
                return new Map(
                    page.versions.map((version) => [recordOf(version), found.get(version.id)!]),
                );
            },
            staleTime: 0,
            gcTime: 0,
        })),
        combine: together,
    });
    // One more or less moves every page, which is then checked again: a record says what it said until that is in.
    const [checked, setChecked] = useState<Checks>(new Map());
    const news = [...answers].filter(([record, check]) => checked.get(record) !== check);
    if (news.length) setChecked(new Map([...checked, ...news]));
    // Whose drive this isn't isn't told how long it keeps them.
    const time = useQuery({
        queryKey: driveKeys.versionTime(node.workspaceId),
        queryFn: () => driveApi.versionTime(node.workspaceId),
        retry: false,
    }).data;

    // A list that failed to be read again isn't acted on: what it shows may be gone. Nor is one after a refusal.
    const stale = list.isRefetchError && !noAnswer(list.error);
    const rows = stale ? [] : pages.flatMap(({ versions }) => versions);
    const present = rows.find((version) => version.current);
    const [first] = pages;
    const all = stale ? undefined : first?.earlier;

    // The open version was deleted somewhere else, or this account may not see it any more: the viewer closes. Only
    // an answer says so, and one with the page it would be on by now.
    const { isFetching, hasNextPage, fetchNextPage, isError, error } = list;
    const unseen = viewing !== null && !isFetching && !rows.some(({ id }) => id === viewing.id);
    const lookOn = unseen && !isError && hasNextPage;
    if (unseen && !lookOn && !(isError && noAnswer(error))) {
        setViewing(null);
        setLost(!isError);
    }
    useEffect(() => {
        if (lookOn) void fetchNextPage();
    }, [lookOn, fetchNextPage]);

    async function refresh() {
        settleAfterWrite(queryClient);
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: driveKeys.versions(node.id) }),
            invalidateFolders(queryClient, node.parentId),
        ]);
    }
    // Both are held to the session they begin in: once a sign-out starts, in any tab, or the device locks, nothing is
    // sent and an answer still on its way says nothing.
    async function restore(version: Version) {
        const stands = sessionNow();
        if (!stands() || !present) return;
        setPending('restore');
        try {
            const made = await writableClientFor(node.workspaceId).restoreVersion(
                asOf(node, present),
                version.id,
            );
            if (!stands()) return;
            cue('success');
            sayRestored(queryClient, made, present.id, `Restored ${versionFrom(cameAt(version))}`);
            onOpenChange(false);
        } catch (error) {
            if (!stands()) return;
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
        const client = writableClientFor(node.workspaceId);
        const said = () => {
            cue('close');
            const many = asked.kind === 'all' && asked.versions !== 1;
            toast.add({ type: 'success', title: many ? 'Versions deleted' : 'Version deleted' });
        };
        try {
            if (asked.kind === 'one') await client.discardVersion(node, asked.version.id);
            else await client.discardHistory(node, asked.currentId, asked);
            if (stands()) said();
        } catch (error) {
            // It may have been done and only its answer lost: what is there now says so.
            const done = noAnswer(error) && stands() && (await isGone(client, node, asked));
            if (!stands()) return;
            if (done) return said();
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

    const said = (version: Version) => saidOf(version, checked.get(recordOf(version)), names);
    const view = (version: Version) => {
        setLost(false);
        setViewing(version);
    };
    const download = (version: Version) => void downloadAsShown(asOf(node, version), { ask: true });
    const entriesFor = (version: Version): MenuEntry[][] => {
        const there = version.objectStatus === 'ready';
        const mayRestore = there && writable && !version.current && pending === null;
        const open = { label: 'Open', icon: EyeIcon, onSelect: () => view(version) };
        const back = {
            label: 'Restore',
            icon: RotateCcwIcon,
            onSelect: () => void restore(version),
        };
        const save = { label: 'Download', icon: DownloadIcon, onSelect: () => download(version) };
        const details = {
            label: 'Details',
            icon: InfoIcon,
            onSelect: () => setDetailed(version),
        };
        const away = {
            label: 'Delete',
            icon: Trash2Icon,
            destructive: true,
            onSelect: () => setAsking({ kind: 'one', version }),
        };
        const mayDelete = writable && !version.current && version.mayDelete && pending === null;
        return [
            [...(there ? [open] : []), ...(mayRestore ? [back] : []), ...(there ? [save] : [])],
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
                                  currentId: present.id,
                                  versions: all.versions,
                                  versionChanges: changes,
                              });
                          },
                      },
                  ],
              ]
            : [];
    const kept = !hasNextPage && !stale ? keptWords(time) : null;
    return (
        <>
            <DialogHeader>
                <DialogTitle className={away.length ? 'pr-10' : undefined}>
                    Versions of “{node.name}”
                </DialogTitle>
            </DialogHeader>
            {away.length > 0 && (
                // Beside the button that closes the dialog.
                <div className="absolute top-3.5 right-13 pointer-coarse:top-2.5 pointer-coarse:right-14 sm:top-4.5 sm:right-14 sm:pointer-coarse:top-3.5 sm:pointer-coarse:right-15">
                    <NodeMoreMenu name="these versions" entries={away} />
                </div>
            )}
            {lost && (
                <p role="alert" className="text-sm text-destructive">
                    This version isn’t there any more.
                </p>
            )}
            <div className="-mx-3 flex max-h-[min(60dvh,560px)] min-h-[136px] flex-col overflow-y-auto">
                {list.isPending && (
                    <div className="flex flex-1 items-center justify-center text-muted-foreground">
                        <Spinner />
                    </div>
                )}
                {(list.isLoadingError || stale) && (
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
                                    version={version}
                                    at={listed.at}
                                    said={said(version)}
                                    now={openedAt}
                                    entries={entriesFor(version)}
                                    onOpen={() => view(version)}
                                />
                            </Fragment>
                        );
                    })}
                </ul>
                {hasNextPage && !stale && (
                    <More
                        failed={list.isFetchNextPageError}
                        busy={isFetching}
                        onMore={fetchNextPage}
                    />
                )}
                {present && !hasNextPage && (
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
                current={viewing ? asOf(node, viewing) : null}
                onChange={(next) => !next && setViewing(null)}
                onDownload={(shown) => void downloadAsShown(shown, { ask: true })}
                version={
                    viewing && !viewing.current
                        ? {
                              meta: [
                                  whenExactly(cameAt(viewing)),
                                  said(viewing).writer?.name,
                                  sizeOf(viewing),
                              ]
                                  .filter(Boolean)
                                  .join(' · '),
                              banner: viewing.supersededAt
                                  ? `Replaced ${whenExactly(viewing.supersededAt, { lower: true })}.`
                                  : '',
                              restoring: pending === 'restore',
                              onRestore: writable ? () => void restore(viewing) : undefined,
                          }
                        : undefined
                }
            />
            <Dialog
                open={detailed !== null && rows.some(({ id }) => id === detailed.id)}
                onOpenChange={(open) => !open && setDetailed(null)}
            >
                <DialogContent className="sm:max-w-[420px]">
                    {detailed && (
                        <Details
                            node={node}
                            version={detailed}
                            said={said(detailed)}
                            names={names}
                            stays={staysWords(detailed.stays, time)}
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
async function isGone(client: DriveClient, node: DriveNode, asked: Asked) {
    const now =
        asked.kind === 'one'
            ? await client.versionsNow(node).catch(() => null)
            : await client.versionsPage(node).catch(() => null);
    if (!now) return false;
    return 'versions' in now
        ? now.earlier?.versions === 0
        : asked.kind === 'one' && !now.some(({ id }) => id === asked.version.id);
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
            await writableClientFor(made.workspaceId).restoreVersion(made, before);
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
type Said = { issues: IntegrityIssue[]; writer: ReturnType<typeof versionWriter> };
function saidOf(version: Version, check: ReturnType<Checks['get']>, names: SignerNames): Said {
    const issues = check?.integrity
        ? recordIssues('version', check.integrity, version.signer ?? null, check.rekeyed)
        : [];
    return { issues, writer: issues.length ? null : versionWriter(version, check, names) };
}

function Row({
    version,
    at,
    said,
    now,
    entries,
    onOpen,
}: {
    version: Version;
    at: string;
    said: Said;
    now: number;
    entries: MenuEntry[][];
    onOpen: () => void;
}) {
    const there = version.objectStatus === 'ready';
    const facts = [
        said.writer && firstName(said.writer.name),
        sizeOf(version),
        version.objectStatus === 'missing' && 'missing',
        version.restoredFromAt && `From ${whenExactly(version.restoredFromAt, { lower: true })}`,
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
                        <UnverifiedMark issues={said.issues} variant="icon" />
                    </span>
                </span>
                <span className="text-[13px] text-muted-foreground tabular-nums">
                    {facts.join(' · ')}
                </span>
            </span>
            <span className="relative">
                <NodeMoreMenu name={versionFrom(cameAt(version))} entries={entries} />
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
    said,
    names,
    stays,
}: {
    node: DriveNode;
    version: Version;
    said: Said;
    names: SignerNames;
    stays: string | null;
}) {
    const { writer } = said;
    const [issue] = said.issues;
    const sent = version.byLink ? sentWords(sentOf(node) ?? { name: null }) : null;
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
                            {changedByWords(issue, names)}
                            <UnverifiedMark issues={[issue]} />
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
