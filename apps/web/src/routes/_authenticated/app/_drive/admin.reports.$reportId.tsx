import { useDrive } from '@/components/drive/drive-shell';
import { UnverifiedMark } from '@/components/drive/sharing/unverified-mark';
import { FileMark } from '@/components/drive/file-mark';
import { Preview } from '@/components/drive/viewers/preview';
import { PendingLabel, Spinner } from '@/components/shared/motion';
import { OperatorHeader } from '@/components/app/operator';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioItem } from '@/components/ui/radio-group';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { GUIDANCE } from '@/lib/admin/authorities';
import { openIdentity } from '@/lib/trust/contacts';
import { downloadAsShown } from '@/lib/drive/transfers/downloads';
import {
    driveClient,
    driveError,
    folderQueryOptions,
    formatBytes,
    formatDay,
    formatWhen,
    sortNodes,
} from '@/lib/drive/drive';
import { reportApi, setActiveReport, setEvidenceUrls } from '@/lib/drive/drive-api';
import { buildEvidencePacket, saveEvidencePacket } from '@/lib/admin/evidence-packet';
import {
    categoryLabel,
    describeDue,
    dueAt,
    HASH_MAX_BYTES,
    reportContentHash,
    reportKeys,
    reportQueryOptions,
    statusLabel,
} from '@/lib/admin/reports';
import { cue } from '@/lib/platform/sounds';
import type { ReportEventView, ReportItemMark, ReportView } from '@hushos/drive/api';
import { contentSize, type DriveNode, type ReportedPage } from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, redirect } from '@tanstack/react-router';
import {
    ArchiveIcon,
    DatabaseIcon,
    DownloadIcon,
    FlagIcon,
    KeyRoundIcon,
    LockOpenIcon,
} from 'lucide-react';
import { useEffect, useId, useState } from 'react';

/*
 * One report: what was said, who said it and about whose files, the record of
 * every look and decision, the content itself once this operator opens their
 * sealed key, and the actions: dismiss, remove, file with an authority, hold,
 * suspend the owner, note.
 */
export const Route = createFileRoute('/_authenticated/app/_drive/admin/reports/$reportId')({
    beforeLoad: ({ context }) => {
        if (context.user.role !== 'admin') throw redirect({ to: '/app/drive' });
    },
    head: () => ({ meta: [{ title: 'Report · HushOS' }] }),
    component: ReportPage,
});

function ReportPage() {
    return (
        <>
            <ReportDetail />
        </>
    );
}

const box = 'rounded-xl border border-rule';
const row = 'grid gap-x-4 gap-y-1 px-3 py-2 sm:grid-cols-[9rem_minmax(0,1fr)] sm:items-baseline';
const label = 'text-[13px] text-muted-foreground';
const value = 'min-w-0 text-[13px] leading-relaxed wrap-anywhere';
const mono = 'min-w-0 font-mono text-xs leading-relaxed wrap-anywhere';

/* The most one removal takes (the route's limit). */
const MAX_PICKED = 1000;

function ReportDetail() {
    const { reportId } = Route.useParams();
    const detail = useQuery(reportQueryOptions(reportId));
    const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
    const marks = new Map(detail.data?.items.map((item) => [item.nodeId, item]));
    if (detail.isPending)
        return (
            <div className="flex flex-1 items-center justify-center py-24 text-muted-foreground">
                <Spinner />
            </div>
        );
    if (detail.isError)
        return (
            <div className="px-5 py-6 sm:px-8">
                <Alert variant="destructive">
                    <AlertTitle>Could not load</AlertTitle>
                    <AlertDescription>{driveError(detail.error)}</AlertDescription>
                </Alert>
            </div>
        );
    const { report, events } = detail.data;
    const due = describeDue(report);
    return (
        <div className="flex flex-1 flex-col">
            <OperatorHeader
                back={
                    <Link to="/app/admin/reports" className="hover:underline">
                        Reports
                    </Link>
                }
                title={categoryLabel(report.category)}
                description={
                    <>
                        {statusLabel(report)}
                        {report.releasedAt ? ', released' : report.heldAt ? ', on hold' : ''}.
                        Reported {formatWhen(report.createdAt, { lower: true })}
                        {due ? (
                            <>
                                , due {formatDay(dueAt(report).toISOString())}{' '}
                                <span className={due.overdue ? 'text-destructive' : ''}>
                                    ({due.label})
                                </span>
                            </>
                        ) : null}
                        .
                    </>
                }
            />
            {/* What happened and its record on the left; what to do about it on the right. */}
            <div className="flex flex-col gap-6 px-5 pb-10 sm:px-8">
                <section className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
                    <div className="flex min-w-0 flex-col gap-5">
                        <Facts report={report} />
                        <Contents
                            // Shut again once released: its keys are deleted.
                            key={report.releasedAt ? 'released' : 'kept'}
                            report={report}
                            events={events}
                            marks={marks}
                            picked={picked}
                            onPick={setPicked}
                        />
                        <Timeline events={events} />
                    </div>
                    <div className="flex flex-col gap-5 lg:sticky lg:top-20 lg:self-start">
                        <Actions report={report} marks={marks} picked={picked} />
                    </div>
                </section>
            </div>
        </div>
    );
}

/* What was opened: an item, or the page of a link that lets people add files, which has only a title. */
type Opened = { node: DriveNode } | { page: ReportedPage };

function Facts({ report }: { report: ReportView }) {
    const page = report.nodeKind === 'page';
    return (
        <div className={`${box} divide-y divide-rule`}>
            <div className={row}>
                <span className={label}>Reason</span>
                <p className={`${value} whitespace-pre-wrap`}>
                    {report.reason ?? 'Cleared when the report was released.'}
                </p>
            </div>
            <div className={row}>
                <span className={label}>Item</span>
                <span className={value}>
                    {page
                        ? 'The page of a link that lets people add files'
                        : report.nodeKind === 'folder'
                          ? `A folder holding ${report.itemCount - 1} ${report.itemCount - 1 === 1 ? 'item' : 'items'}${report.itemsTruncated ? ', more than the snapshot kept' : ''}`
                          : 'One file'}
                    {page || !report.via
                        ? ''
                        : report.via === 'drive'
                          ? ', reported from the Drive it is in'
                          : `, seen via a ${report.via}`}
                </span>
            </div>
            <div className={row}>
                <span className={label}>Reporter</span>
                <span className={value}>
                    {report.reporter.userId
                        ? `Account ${report.reporter.userId}`
                        : report.reporter.email
                          ? `Anonymous, ${report.reporter.email}`
                          : 'Anonymous, no email left'}
                </span>
            </div>
            <div className={row}>
                <span className={label}>Owner</span>
                <span className={value}>
                    {report.uploader.email ?? 'Unknown'}
                    {report.uploader.suspended ? ' · suspended' : ''}
                </span>
            </div>
            {!page && (
                <div className={row}>
                    <span className={label}>Evidence</span>
                    <span className={value}>
                        {
                            {
                                pending: 'Waiting for the worker to copy the bytes',
                                copied: 'Copied to the evidence store',
                                skipped:
                                    'No evidence store configured; the hold keeps the bytes in the primary bucket',
                                failed: 'The copy failed; the worker will try the rest again',
                                purged: 'Copy deleted after dismissal',
                            }[report.evidenceStatus]
                        }
                    </span>
                </div>
            )}
            {report.filedWith && (
                <div className={row}>
                    <span className={label}>Filed with</span>
                    <span className={value}>
                        {report.filedWith}
                        {report.filedReference ? ` · ${report.filedReference}` : ''}
                    </span>
                </div>
            )}
            <div className={row}>
                <span className={label}>Ids</span>
                <span className={`${mono} text-muted-foreground`}>
                    report {report.id}
                    {report.nodeId ? ` · node ${report.nodeId}` : ''} · workspace{' '}
                    {report.workspaceId}
                </span>
            </div>
        </div>
    );
}

/* The file's SHA-256, worked out here from the decrypted bytes when asked: the server never holds it. */
function ContentHash({ node }: { node: DriveNode }) {
    const [state, setState] = useState<
        { phase: 'idle' | 'working' } | { phase: 'done'; hash: string | null } | { phase: 'failed' }
    >({ phase: 'idle' });
    if (state.phase === 'done')
        return (
            <span className={`${mono} w-full wrap-anywhere`}>
                {state.hash
                    ? `sha256 ${state.hash}`
                    : `Larger than ${formatBytes(HASH_MAX_BYTES)}, not hashed`}
            </span>
        );
    return (
        <Button
            variant="outline"
            size="sm"
            disabled={state.phase === 'working'}
            onClick={() => {
                setState({ phase: 'working' });
                reportContentHash(node).then(
                    (hash) => setState({ phase: 'done', hash }),
                    () => setState({ phase: 'failed' }),
                );
            }}
        >
            {state.phase === 'failed' ? 'Hash failed, try again' : 'SHA-256'}
        </Button>
    );
}

/* Who sent it isn't the owner, and nobody can say who it is: a link asks for no account. */
function LinkMark({ mark }: { mark: ReportItemMark | undefined }) {
    if (!mark?.fromLink && !mark?.removed) return null;
    return (
        <span className="text-xs text-muted-foreground">
            {[
                mark.fromLink && 'Came through a link. Sender unknown.',
                mark.changedSince && 'Renamed, moved or shared since.',
                mark.removed && 'Removed.',
            ]
                .filter(Boolean)
                .join(' ')}
        </span>
    );
}

/* The reported content, opened on this device under the operator's identity, every open on the record. */
function Contents({
    report,
    events,
    marks,
    picked,
    onPick,
}: {
    report: ReportView;
    events: ReportEventView[];
    marks: ReadonlyMap<string, ReportItemMark>;
    picked: ReadonlySet<string>;
    onPick: (picked: ReadonlySet<string>) => void;
}) {
    const { userId } = useDrive();
    const [opened, setOpened] = useState<Opened | null>(null);
    const node = opened && 'node' in opened ? opened.node : null;
    const page = report.nodeKind === 'page';
    const [folderId, setFolderId] = useState<string | null>(null);
    const [previewing, setPreviewing] = useState<DriveNode | null>(null);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const queryClient = useQueryClient();
    useEffect(() => () => setActiveReport(null), []);

    async function open() {
        setPending(true);
        setError('');
        try {
            await openIdentity(userId);
            // A page is nothing of the Drive it is in, which is read as ever.
            if (!page) setActiveReport({ reportId: report.id, workspaceId: report.workspaceId });
            const result = await driveClient.openReport(report.id);
            setOpened(result);
            if (result.node) setFolderId(result.node.kind === 'folder' ? result.node.id : null);
            await queryClient.invalidateQueries({ queryKey: reportKeys.one(report.id) });
        } catch (cause) {
            setActiveReport(null);
            setError(driveError(cause));
        } finally {
            setPending(false);
        }
    }

    const listing = useQuery({
        ...folderQueryOptions(folderId ?? ''),
        enabled: opened !== null && folderId !== null,
    });
    const rows = listing.data ? sortNodes(listing.data.children) : [];
    const files = rows.filter((node) => node.kind === 'file');
    const crumbs = listing.data ? [...listing.data.ancestors, listing.data.folder] : [];
    const picking = report.status === 'open' && rows.length > 0;
    const pickedHere = rows.filter(({ id }) => picked.has(id)).length;
    function pick(ids: string[], on: boolean) {
        const next = new Set(picked);
        for (const id of ids)
            if (!on) next.delete(id);
            else if (next.size < MAX_PICKED) next.add(id);
        onPick(next);
    }

    return (
        <section className="flex flex-col gap-3">
            <h2 className="text-[15px] font-bold">Content</h2>
            {!opened ? (
                <div className={`${box} flex flex-col gap-3 px-4 py-4`}>
                    <p className="text-sm leading-relaxed text-muted-foreground">
                        The reporter sealed the key to this {page ? 'page’s title' : 'item'} to you.
                        Opening it decrypts on this device and adds a “viewed” entry to the record.
                    </p>
                    {error && (
                        <p
                            role="alert"
                            className="rounded-md bg-destructive-soft px-3 py-2 text-sm text-destructive"
                        >
                            {error}
                        </p>
                    )}
                    <div>
                        <Button onClick={() => void open()} disabled={pending}>
                            <LockOpenIcon />
                            <PendingLabel
                                pending={pending}
                                idle={page ? 'Open the title' : 'Open the content'}
                                busy="Opening"
                            />
                        </Button>
                    </div>
                </div>
            ) : 'page' in opened ? (
                <div className={`${box} flex flex-wrap items-baseline gap-x-4 gap-y-1 px-4 py-3`}>
                    <span className={label}>Title</span>
                    <span className="min-w-0 text-sm font-medium wrap-anywhere">
                        {opened.page.title || 'None'}
                    </span>
                </div>
            ) : opened.node.kind === 'file' ? (
                <div className={`${box} flex flex-wrap items-center gap-3 px-4 py-3`}>
                    <FileMark kind="file" name={opened.node.name} />
                    <span className="flex min-w-0 flex-col">
                        <span className="text-sm font-medium wrap-anywhere">
                            {opened.node.name}
                        </span>
                        <LinkMark mark={marks.get(opened.node.id)} />
                    </span>
                    <UnverifiedMark node={opened.node} />
                    <span className="text-xs text-muted-foreground tabular-nums">
                        {formatBytes(contentSize(opened.node) ?? 0)}
                    </span>
                    <span className="flex-1" />
                    <ContentHash node={opened.node} />
                    <Button variant="outline" size="sm" onClick={() => setPreviewing(opened.node)}>
                        Preview
                    </Button>
                    <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void downloadAsShown(opened.node)}
                    >
                        <DownloadIcon />
                        Download
                    </Button>
                </div>
            ) : (
                <div className={box}>
                    <nav
                        aria-label="breadcrumb"
                        className="flex flex-wrap items-center gap-1 border-b border-rule px-4 py-2 text-sm"
                    >
                        {picking && (
                            <Checkbox
                                aria-label="Pick everything here"
                                className="mr-3.5"
                                checked={pickedHere === rows.length}
                                indeterminate={pickedHere > 0 && pickedHere < rows.length}
                                onCheckedChange={(on) =>
                                    pick(
                                        rows.map(({ id }) => id),
                                        on,
                                    )
                                }
                            />
                        )}
                        {crumbs.map((crumb, index) => (
                            <span key={crumb.id} className="flex items-center gap-1">
                                {index > 0 && <span className="text-muted-foreground/60">/</span>}
                                <button
                                    type="button"
                                    data-crumb-id={crumb.id}
                                    className={`cursor-pointer hover:underline ${index === crumbs.length - 1 ? 'font-semibold text-foreground' : 'text-muted-foreground'}`}
                                    onClick={() => setFolderId(crumb.id)}
                                >
                                    {crumb.name}
                                </button>
                            </span>
                        ))}
                        <span className="flex-1" />
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => void downloadAsShown(opened.node)}
                        >
                            <DownloadIcon />
                            Download all
                        </Button>
                    </nav>
                    {listing.isPending ? (
                        <div className="flex h-12 items-center px-4">
                            <Spinner className="size-4 text-muted-foreground" />
                        </div>
                    ) : listing.isError ? (
                        <p className="px-4 py-3 text-sm text-destructive">
                            {driveError(listing.error)}
                        </p>
                    ) : rows.length === 0 ? (
                        <p className="px-4 py-3 text-sm text-muted-foreground">Nothing here.</p>
                    ) : (
                        <ul className="divide-y divide-rule">
                            {rows.map((node) => (
                                <li
                                    key={node.id}
                                    data-node-id={node.id}
                                    className="flex items-center hover:bg-hover"
                                >
                                    {picking && (
                                        <Checkbox
                                            aria-label={`Pick ${node.name}`}
                                            className="ml-4"
                                            checked={picked.has(node.id)}
                                            onCheckedChange={(on) => pick([node.id], on)}
                                        />
                                    )}
                                    <button
                                        type="button"
                                        className="flex min-h-[46px] w-full min-w-0 flex-1 cursor-pointer items-center gap-3.5 px-4 py-2 text-left text-sm"
                                        onClick={() =>
                                            node.kind === 'folder'
                                                ? setFolderId(node.id)
                                                : setPreviewing(node)
                                        }
                                    >
                                        <span className="flex w-[30px] shrink-0 justify-center">
                                            <FileMark kind={node.kind} name={node.name} />
                                        </span>
                                        <span className="flex min-w-0 flex-col">
                                            <span className="truncate font-medium">
                                                {node.name}
                                            </span>
                                            <LinkMark mark={marks.get(node.id)} />
                                        </span>
                                        <span className="ml-auto text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                                            {node.kind === 'folder'
                                                ? '-'
                                                : formatBytes(contentSize(node) ?? 0)}
                                        </span>
                                    </button>
                                    <UnverifiedMark node={node} className="mr-4" />
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}
            {opened && (
                <EvidenceTools report={report} events={events} marks={marks} opened={opened} />
            )}
            {node && (
                <Preview
                    files={node.kind === 'file' ? [node] : files}
                    current={previewing}
                    onChange={setPreviewing}
                    onDownload={(node) => void downloadAsShown(node)}
                    unasked
                />
            )}
        </section>
    );
}

/*
 * Two things an operator does with opened content beyond looking: read the
 * evidence copy when the primary bytes are gone, through a request the worker
 * answers, and build the packet to hand an authority, on this device.
 */
function EvidenceTools({
    report,
    events,
    marks,
    opened,
}: {
    report: ReportView;
    events: ReportEventView[];
    marks: ReadonlyMap<string, ReportItemMark>;
    opened: Opened;
}) {
    const queryClient = useQueryClient();
    const [fetching, setFetching] = useState<'pending' | 'ready' | null>(null);
    const [packet, setPacket] = useState<{ done: number; total: number } | null>(null);
    const [resealing, setResealing] = useState(false);
    const guidance = GUIDANCE[report.category];
    const holders = useQuery({
        queryKey: [...reportKeys.one(report.id), 'keys'],
        queryFn: () => reportApi.keyHolders(report.id),
        staleTime: 10_000,
    });
    const unsealed = holders.data?.operators.filter((o) => !o.sealed).length ?? 0;

    async function reseal() {
        setResealing(true);
        try {
            const { added } = await driveClient.resealReport(report.id, opened);
            await Promise.all([
                holders.refetch(),
                queryClient.invalidateQueries({ queryKey: reportKeys.one(report.id) }),
            ]);
            cue('success');
            toast.add({
                type: 'success',
                title:
                    added === 1
                        ? 'One more operator can open this report'
                        : `${added} more operators can open this report`,
            });
        } catch (error) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Could not grant access',
                description: driveError(error),
            });
        } finally {
            setResealing(false);
        }
    }

    async function fetchEvidence() {
        setFetching('pending');
        try {
            const { request } = await reportApi.requestEvidence(report.id);
            const deadline = Date.now() + 120_000;
            for (;;) {
                await new Promise((resolve) => setTimeout(resolve, 2_000));
                const { request: current } = await reportApi.evidenceRequest(report.id, request.id);
                if (current.status === 'ready') {
                    setEvidenceUrls(current.urls ?? {}, current.urlExpiresAt!);
                    setFetching('ready');
                    toast.add({
                        type: 'success',
                        title: 'Reading from the evidence store',
                        description: `${Object.keys(current.urls ?? {}).length} files for the next fifteen minutes.`,
                    });
                    break;
                }
                if (current.status === 'failed')
                    throw new Error(current.error ?? 'The worker refused.');
                if (Date.now() > deadline)
                    throw new Error('The worker did not answer. Is it running?');
            }
            await queryClient.invalidateQueries({ queryKey: reportKeys.one(report.id) });
        } catch (error) {
            setFetching(null);
            cue('error');
            toast.add({ type: 'error', title: 'Could not fetch', description: driveError(error) });
        }
    }
    async function download() {
        setPacket({ done: 0, total: 1 });
        try {
            const built = await buildEvidencePacket(report, events, marks, opened, (done, total) =>
                setPacket({ done, total }),
            );
            const name = await saveEvidencePacket(report, built.entries);
            await reportApi.recordPacket(report.id);
            await queryClient.invalidateQueries({ queryKey: reportKeys.one(report.id) });
            cue('success');
            toast.add({
                type: 'success',
                title: `${name} saved`,
                description:
                    'page' in opened
                        ? 'The page’s title, the report, the record and the guidance.'
                        : built.includeFiles
                          ? `${built.files.length} files with hashes, the report, the record and the guidance.`
                          : `Hashes and metadata for ${built.files.length} files, the report, the record and the guidance. The files themselves are withheld for this category.`,
            });
        } catch (error) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Could not build the packet',
                description: driveError(error),
            });
        } finally {
            setPacket(null);
        }
    }
    return (
        <div className={`${box} flex flex-col gap-3 px-4 py-3`}>
            <div className="flex flex-wrap items-center gap-2">
                <Button
                    variant="outline"
                    size="sm"
                    disabled={packet !== null}
                    onClick={() => void download()}
                >
                    <ArchiveIcon />
                    <PendingLabel
                        pending={packet !== null}
                        idle="Download evidence packet"
                        busy={
                            packet && packet.total > 1
                                ? `Hashing ${packet.done} of ${packet.total}`
                                : 'Building'
                        }
                    />
                </Button>
                {unsealed > 0 && (
                    <Button
                        variant="outline"
                        size="sm"
                        disabled={resealing}
                        onClick={() => void reseal()}
                    >
                        <KeyRoundIcon />
                        <PendingLabel
                            pending={resealing}
                            idle={`Grant access to ${unsealed} operator${unsealed === 1 ? '' : 's'}`}
                            busy="Sealing"
                        />
                    </Button>
                )}
                {report.evidenceStatus === 'copied' && (
                    <Button
                        variant="outline"
                        size="sm"
                        disabled={fetching !== null}
                        onClick={() => void fetchEvidence()}
                    >
                        <DatabaseIcon />
                        <PendingLabel
                            pending={fetching === 'pending'}
                            idle={
                                fetching === 'ready'
                                    ? 'Reading from the evidence store'
                                    : 'Fetch from the evidence store'
                            }
                            busy="Asking the worker"
                        />
                    </Button>
                )}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
                {'page' in opened
                    ? 'The packet holds the title, the report, the record and where to file. Built on this device; every download is on the record.'
                    : guidance.includeFiles
                      ? 'The packet holds the files, their MD5, SHA-1 and SHA-256, the report, the record and where to file. Built on this device; every download is on the record.'
                      : 'For this category the packet holds hashes and metadata only, never the files: hand those to the authority through its own channel. Built on this device; every download is on the record.'}
                {report.evidenceStatus === 'copied'
                    ? ' Fetching from the evidence store reads the worker’s copy instead of the primary bucket, for when the primary copy is missing.'
                    : ''}
                {unsealed > 0
                    ? ` ${unsealed === 1 ? 'One operator was' : `${unsealed} operators were`} promoted after this was filed and cannot open it until you grant access, which seals the key to them on this device.`
                    : ''}
            </p>
        </div>
    );
}

type Action = 'dismiss' | 'remove' | 'file' | 'suspend' | 'note';

const countOf = (count: number) => `${count} ${count === 1 ? 'item' : 'items'}`;

function Actions({
    report,
    marks,
    picked,
}: {
    report: ReportView;
    marks: ReadonlyMap<string, ReportItemMark>;
    picked: ReadonlySet<string>;
}) {
    const queryClient = useQueryClient();
    const id = useId();
    const [action, setAction] = useState<Action | null>(null);
    const [hold, setHold] = useState(false);
    /* Null until chosen: what was picked, if anything was. The whole of it is never a folder's default. */
    const [whole, setWhole] = useState<boolean | null>(null);
    const [authority, setAuthority] = useState('');
    const [reference, setReference] = useState('');
    const [note, setNote] = useState('');
    const [pending, setPending] = useState<string | null>(null);
    const refresh = () =>
        Promise.all([
            queryClient.invalidateQueries({ queryKey: reportKeys.one(report.id) }),
            queryClient.invalidateQueries({ queryKey: reportKeys.all }),
        ]);
    async function run(name: string, work: () => Promise<unknown>, done: string) {
        setPending(name);
        try {
            await work();
            await refresh();
            cue('success');
            toast.add({ type: 'success', title: done });
            setAction(null);
            setNote('');
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Could not do that',
                description: driveError(cause),
            });
            // What it was refused over may have changed: the count of what would go, say.
            void refresh();
        } finally {
            setPending(null);
        }
    }
    const open = report.status === 'open';
    const released = report.releasedAt !== null;
    const folder = report.nodeKind === 'folder';
    const page = report.nodeKind === 'page';
    const taken = !folder || whole === true ? 'whole' : picked.size > 0 ? 'picked' : null;
    const nodeIds =
        taken === 'picked'
            ? [...picked].sort()
            : taken === 'whole' && report.nodeId
              ? [report.nodeId]
              : [];
    const removal = useQuery({
        queryKey: [...reportKeys.one(report.id), 'removal', nodeIds],
        queryFn: () => reportApi.removal(report.id, nodeIds),
        enabled: action === 'remove' && nodeIds.length > 0,
        staleTime: 0,
        gcTime: 0,
    });
    const goes = removal.isFetching ? undefined : removal.data;
    /* Something in it came from who knows whom: the owner may be the one it was done to. */
    const strangers = [...marks.values()].some(({ fromLink }) => fromLink);
    const suspend = () =>
        void run(
            'suspend',
            () => reportApi.suspendUploader(report.id, !report.uploader.suspended),
            report.uploader.suspended ? 'Owner reinstated' : 'Owner suspended',
        );
    return (
        <section className="flex flex-col gap-3">
            <h2 className="text-[15px] font-bold">Actions</h2>
            <div className={`${box} flex flex-col divide-y divide-rule overflow-hidden`}>
                {open ? (
                    <>
                        <ActionRow
                            active={action === 'dismiss'}
                            onClick={() => setAction(action === 'dismiss' ? null : 'dismiss')}
                        >
                            Dismiss
                        </ActionRow>
                        <ActionRow
                            active={action === 'remove'}
                            tone="destructive"
                            onClick={() => setAction(action === 'remove' ? null : 'remove')}
                        >
                            {page ? 'Turn off the link' : 'Remove content'}
                        </ActionRow>
                        <ActionRow
                            active={action === 'file'}
                            onClick={() => setAction(action === 'file' ? null : 'file')}
                        >
                            Mark as filed with an authority
                        </ActionRow>
                    </>
                ) : released ? (
                    <p className="px-4 py-3 text-sm text-muted-foreground">
                        Released when it closed without a hold: the operators’ keys to it and the
                        reporter’s and owner’s details are deleted, so it can’t be opened, held or
                        reopened. File a new report if needed.
                    </p>
                ) : (
                    <ActionRow
                        onClick={() =>
                            void run('reopen', () => reportApi.reopen(report.id), 'Report reopened')
                        }
                    >
                        Reopen
                    </ActionRow>
                )}
                {!released && (
                    <ActionRow
                        onClick={() =>
                            void run(
                                'hold',
                                () => reportApi.hold(report.id, !report.heldAt),
                                report.heldAt ? 'Hold released' : 'Kept on hold',
                            )
                        }
                    >
                        {!report.heldAt
                            ? 'Keep on hold'
                            : open
                              ? 'Release the hold'
                              : 'Release the hold and the keys'}
                    </ActionRow>
                )}
                {report.uploader.userId && (
                    <ActionRow
                        active={action === 'suspend'}
                        tone={report.uploader.suspended ? undefined : 'destructive'}
                        onClick={() =>
                            strangers && !report.uploader.suspended
                                ? setAction(action === 'suspend' ? null : 'suspend')
                                : suspend()
                        }
                    >
                        {report.uploader.suspended ? 'Reinstate the owner' : 'Suspend the owner'}
                    </ActionRow>
                )}
                <ActionRow
                    active={action === 'note'}
                    onClick={() => setAction(action === 'note' ? null : 'note')}
                >
                    Add a note
                </ActionRow>
            </div>
            {action && (
                <form
                    noValidate
                    className={`${box} flex flex-col gap-3 px-4 py-4`}
                    onSubmit={(event) => {
                        event.preventDefault();
                        if (action === 'dismiss')
                            void run(
                                'resolve',
                                () => reportApi.resolve(report.id, { status: 'dismissed', hold }),
                                'Report dismissed',
                            );
                        if (action === 'remove' && goes)
                            void run(
                                'resolve',
                                () =>
                                    reportApi.resolve(report.id, {
                                        status: 'removed',
                                        hold,
                                        nodeIds,
                                        peoples: goes.peoples,
                                        latest: goes.latest,
                                    }),
                                'Content removed',
                            );
                        if (action === 'remove' && page)
                            void run(
                                'resolve',
                                () => reportApi.resolve(report.id, { status: 'link-ended', hold }),
                                'Link turned off',
                            );
                        if (action === 'suspend') suspend();
                        if (action === 'file')
                            void run(
                                'resolve',
                                () =>
                                    reportApi.resolve(report.id, {
                                        status: 'filed',
                                        filedWith: authority.trim(),
                                        filedReference: reference.trim() || null,
                                    }),
                                'Marked as filed',
                            );
                        if (action === 'note')
                            void run('note', () => reportApi.note(report.id, note), 'Note added');
                    }}
                >
                    {action === 'dismiss' && (
                        <p className="text-sm leading-relaxed text-muted-foreground">
                            Closes the report as unfounded.{' '}
                            {page
                                ? 'Without a hold the title and every operator’s key to it are deleted, so it can’t be opened again.'
                                : 'Without a hold the bytes are released to the owner’s ordinary deletion, the evidence copy is removed, and every operator’s key to it is deleted, so it can’t be opened again.'}
                        </p>
                    )}
                    {action === 'suspend' && (
                        <p className="text-sm leading-relaxed text-muted-foreground">
                            Some of this came through a link, and nobody knows who sent it. The
                            owner may have had no part in it.
                        </p>
                    )}
                    {action === 'remove' && page && (
                        <p className="text-sm leading-relaxed text-muted-foreground">
                            Nobody can add files with it any more. The folder, the files added and
                            those still waiting stay. Without a hold, the title and every operator’s
                            key to it are deleted as the report closes.
                        </p>
                    )}
                    {action === 'remove' && !page && (
                        <>
                            {folder && (
                                <RadioGroup
                                    aria-label="What to remove"
                                    className="flex-col items-stretch gap-0"
                                    value={taken ?? ''}
                                    onValueChange={(value) => setWhole(value === 'whole')}
                                >
                                    <RadioItem value="picked" disabled={picked.size === 0}>
                                        {picked.size === 0
                                            ? 'What you pick in the content'
                                            : `The ${picked.size === 1 ? 'item' : `${picked.size} items`} you picked`}
                                    </RadioItem>
                                    <RadioItem value="whole">The whole folder</RadioItem>
                                </RadioGroup>
                            )}
                            {removal.isError ? (
                                <p role="alert" className="text-sm text-destructive">
                                    {driveError(removal.error)}
                                </p>
                            ) : (
                                // Of one ordinary file there is nothing to say.
                                (folder || strangers) &&
                                goes && (
                                    <p className="text-sm font-medium">
                                        {goes.peoples === 0
                                            ? 'Includes nothing people put there.'
                                            : `Includes ${countOf(goes.peoples)} people put there.`}
                                        {goes.unseen > 0 &&
                                            ` ${countOf(goes.unseen)} ${goes.unseen === 1 ? 'isn’t' : 'aren’t'} in this report.`}
                                    </p>
                                )
                            )}
                            <p className="text-sm leading-relaxed text-muted-foreground">
                                It moves to the owner’s Trash, where it can’t be restored, and every
                                share and link on it ends. The owner can still delete it forever; a
                                hold keeps the bytes regardless. Without a hold, every operator’s
                                key to the report and the evidence copy are deleted as it closes.
                            </p>
                        </>
                    )}
                    {(action === 'dismiss' || action === 'remove') && (
                        <label htmlFor={`${id}-hold`} className="flex items-center gap-2 text-sm">
                            <Checkbox
                                id={`${id}-hold`}
                                checked={hold}
                                onCheckedChange={(checked) => setHold(checked === true)}
                            />
                            {page
                                ? 'Keep the title on hold after closing'
                                : 'Keep the bytes on hold after closing'}
                        </label>
                    )}
                    {action === 'file' && (
                        <>
                            <p className="text-sm leading-relaxed text-muted-foreground">
                                Records who you filed this with and their reference. A filed report
                                is always held: someone else now relies on{' '}
                                {page ? 'the title' : 'the bytes'}.
                            </p>
                            <label
                                htmlFor={`${id}-authority`}
                                className="text-[13px] font-semibold"
                            >
                                Authority
                            </label>
                            <Input
                                id={`${id}-authority`}
                                value={authority}
                                maxLength={200}
                                onChange={(event) => setAuthority(event.target.value)}
                                placeholder="NCMEC CyberTipline, a police force, a hotline"
                            />
                            <label
                                htmlFor={`${id}-reference`}
                                className="text-[13px] font-semibold"
                            >
                                Their reference
                            </label>
                            <Input
                                id={`${id}-reference`}
                                value={reference}
                                maxLength={200}
                                onChange={(event) => setReference(event.target.value)}
                                placeholder="Optional"
                            />
                        </>
                    )}
                    {action === 'note' && (
                        <Textarea
                            aria-label="Note"
                            value={note}
                            maxLength={2000}
                            onChange={(event) => setNote(event.target.value)}
                            placeholder="For the record."
                        />
                    )}
                    <div className="flex justify-end gap-2">
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setAction(null)}
                        >
                            Cancel
                        </Button>
                        <Button
                            type="submit"
                            size="sm"
                            variant={
                                action === 'remove' || action === 'suspend'
                                    ? 'destructive'
                                    : 'default'
                            }
                            disabled={
                                pending !== null ||
                                (action === 'remove' && !page && !goes) ||
                                (action === 'file' && !authority.trim()) ||
                                (action === 'note' && !note.trim())
                            }
                        >
                            <FlagIcon />
                            <PendingLabel
                                pending={pending !== null}
                                idle={
                                    action === 'dismiss'
                                        ? 'Dismiss'
                                        : action === 'remove'
                                          ? page
                                              ? 'Turn off'
                                              : 'Remove'
                                          : action === 'file'
                                            ? 'Mark as filed'
                                            : action === 'suspend'
                                              ? 'Suspend'
                                              : 'Add note'
                                }
                                busy="Saving"
                            />
                        </Button>
                    </div>
                </form>
            )}
        </section>
    );
}

function ActionRow({
    children,
    onClick,
    active,
    tone,
}: {
    children: React.ReactNode;
    onClick: () => void;
    active?: boolean;
    tone?: 'destructive';
}) {
    return (
        <button
            type="button"
            aria-pressed={active}
            onClick={onClick}
            className={`flex min-h-11 cursor-pointer items-center px-4 py-2 text-left text-sm font-medium transition-colors ${active ? 'bg-accent text-accent-foreground' : 'hover:bg-hover'} ${tone === 'destructive' ? (active ? '' : 'text-destructive hover:bg-destructive-soft') : ''}`}
        >
            {children}
        </button>
    );
}

const ACTION_LABELS: Record<string, string> = {
    reported: 'Reported',
    viewed: 'Opened by an operator',
    dismissed: 'Dismissed',
    removed: 'Closed: content removed',
    'content-removed': 'Content removed',
    'link-ended': 'Closed: link turned off',
    filed: 'Filed with an authority',
    held: 'Put on hold',
    released: 'Hold released',
    reopened: 'Reopened',
    'uploader-suspended': 'Owner suspended',
    'uploader-reinstated': 'Owner reinstated',
    'evidence-requested': 'Evidence copy requested',
    resealed: 'Sealed to more operators',
    packet: 'Evidence packet downloaded',
    note: 'Note',
};

function Timeline({
    events,
}: {
    events: {
        id: string;
        action: string;
        note: string | null;
        createdAt: string;
        actorUserId: string | null;
    }[];
}) {
    return (
        <section className="flex flex-col gap-3">
            <h2 className="text-[15px] font-bold">Record</h2>
            <ol className={`${box} divide-y divide-rule`}>
                {events.map((event) => (
                    <li key={event.id} className="flex flex-col gap-0.5 px-4 py-2.5">
                        <span className="text-sm font-medium">
                            {ACTION_LABELS[event.action] ?? event.action}
                        </span>
                        {event.note && (
                            <span className="text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground wrap-anywhere">
                                {event.note}
                            </span>
                        )}
                        <span className="text-xs text-muted-foreground tabular-nums">
                            {formatWhen(event.createdAt)}
                            {event.actorUserId && (
                                <span className="font-mono">
                                    {' '}
                                    · {event.actorUserId.slice(0, 8)}
                                </span>
                            )}
                        </span>
                    </li>
                ))}
            </ol>
        </section>
    );
}
