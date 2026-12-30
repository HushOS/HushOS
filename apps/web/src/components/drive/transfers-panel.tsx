import type { DownloadItem } from '@hushos/drive/downloads';
import { MAKING_ROOM } from '@hushos/drive/making-room';
import { fileProgress, formatRate, type UploadItem } from '@hushos/drive/transfers';
import { cn } from 'cn';
import {
    ChevronDownIcon,
    CircleCheckIcon,
    CircleXIcon,
    ClockIcon,
    CloudOffIcon,
    FileUpIcon,
    PauseIcon,
    PlayIcon,
    RotateCcwIcon,
    TriangleAlertIcon,
    XIcon,
} from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { FileMark } from '@/components/drive/file-mark';
import { openStorageFull } from '@/components/drive/dialogs/storage-full-dialog';
import { Ring } from '@/components/drive/viewers/viewer-parts';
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
import { downloads, useDownloads } from '@/lib/drive/transfers/downloads';
import {
    FINISHING_KEY_CHANGE,
    formatBytes,
    isNetworkFailure,
    OFFLINE_WORDS,
} from '@/lib/drive/drive';
import { transfers, useTransfers } from '@/lib/drive/transfers/transfers';
import {
    ended,
    claimedBy,
    toolRunRows,
    useToolRunRows,
    type RunRow as ToolRunRow,
} from '@/lib/drive/runs/tool-run-rows';
import { useBatchProgress } from '@/lib/drive/transfers/batch-progress';
import { formatTimeLeft } from '@/lib/drive/transfers/progress';
import { useOffline } from '@/lib/platform/use-offline';
import {
    doneLine,
    opensByItself,
    transferHeadline,
    waitsForKeyChange,
    movesNow,
    waitsForRoom,
    WAITING_FOR_CONNECTION as WAITING,
} from '@/lib/drive/transfers/transfer-headline';

/*
 * The one panel that follows the person around the app while transfers run: a
 * lifted card, bottom right, with a row per file, uploads and downloads
 * together. One headline, one status line per file, the same words the phones
 * use. It appears with the first transfer and can be closed once everything
 * has settled; cancelling what is still on its way always asks.
 */

const OVER_QUOTA = 'over-quota';

/* What went wrong, said as what to do about it. */
function failure(item: { error: string | null; errorCode?: string | null }) {
    if (item.errorCode === 'unavailable' || isNetworkFailure(item.error)) return OFFLINE_WORDS;
    return item.error ?? 'This didn’t finish. Retry, or remove it.';
}

function statusLine(item: UploadItem, offline: boolean) {
    const shown = fileProgress(item);
    const sent = `${formatBytes(shown.loaded)} of ${formatBytes(shown.total)}`;
    switch (item.status) {
        case 'queued':
            return item.waitingFor ?? 'Waiting';
        case 'preparing':
            // Kept only by this tab: a reload asks for the file again, as for any upload.
            if (waitsForRoom(item)) return `${MAKING_ROOM} · Waiting while this tab is open`;
            return item.waitingFor
                ? `${FINISHING_KEY_CHANGE} · Waiting while this tab is open`
                : 'Preparing';
        case 'uploading':
            if (offline) return `${WAITING} · ${sent}`;
            return item.bytesPerSecond ? `${sent} · ${formatRate(item.bytesPerSecond)}` : sent;
        case 'paused':
            if (opensByItself(item)) return 'Waiting';
            // A copy has no file to choose: its bytes come back from this device.
            if (!item.needsFile || item.origin === 'copy') return `Paused · ${sent}`;
            // Came back after a reload: what the store already has, or nothing yet.
            return item.startedAt === null
                ? `Choose “${item.name}” again to finish`
                : `Choose “${item.name}” again to finish · ${sent} kept`;
        case 'completing':
            // Sent, and attaching waits for a key change the server named, as a new upload does.
            return item.waitingFor
                ? `${FINISHING_KEY_CHANGE} · Waiting while this tab is open`
                : 'Finishing';
        case 'done':
            return `Uploaded · ${formatBytes(item.size)}`;
        case 'failed':
            return item.errorCode === OVER_QUOTA && !item.shared
                ? `Not enough room · needs ${formatBytes(item.total)}`
                : failure(item);
        case 'cancelled':
            return 'Cancelled';
    }
}

function downloadLine(item: DownloadItem, offline: boolean) {
    const files = item.files > 1 ? ` · ${item.files} files` : '';
    const sent =
        item.size !== null
            ? `${formatBytes(item.loaded)} of ${formatBytes(item.size)}`
            : formatBytes(item.loaded);
    switch (item.status) {
        case 'queued':
            return 'Waiting';
        case 'preparing':
            return `Preparing${files}`;
        case 'paused':
            return `Paused · ${sent}`;
        case 'downloading':
            if (offline) return `${WAITING} · ${sent}`;
            return item.bytesPerSecond ? `${sent} · ${formatRate(item.bytesPerSecond)}` : sent;
        case 'done':
            return `Downloaded · ${formatBytes(item.size ?? item.loaded)}${files}`;
        case 'failed':
            return failure({ error: item.error });
        case 'cancelled':
            return 'Cancelled';
    }
}

type Tone = 'active' | 'paused' | 'failed' | 'done';

/* One file: its mark, name, a bar while it moves, the status line, and what can be done. */
function Row({
    name,
    line,
    tone,
    progress,
    actions,
    wrap = false,
}: {
    name: string;
    line: string;
    tone: Tone;
    progress: { value: number | undefined; max: number | undefined } | null;
    actions: ReactNode;
    /* A line that must be read whole (what an upload waits for) wraps rather than truncating. */
    wrap?: boolean;
}) {
    return (
        <li className="flex items-center gap-3 border-t border-rule py-2.5 pr-2 pl-4">
            <FileMark kind="file" name={name} size="row" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
                <p className="truncate text-sm font-semibold">{name}</p>
                {progress && (
                    <progress
                        value={progress.value}
                        max={progress.max}
                        aria-label={`${name} progress`}
                        className={cn(
                            'block h-1 w-full appearance-none overflow-hidden rounded-full border-0 bg-rule [&::-webkit-progress-bar]:bg-rule [&::-webkit-progress-value]:transition-[width] [&::-webkit-progress-value]:duration-300',
                            tone === 'failed'
                                ? '[&::-moz-progress-bar]:bg-destructive [&::-webkit-progress-value]:bg-destructive'
                                : tone === 'paused'
                                  ? '[&::-moz-progress-bar]:bg-muted-foreground [&::-webkit-progress-value]:bg-muted-foreground'
                                  : '[&::-moz-progress-bar]:bg-primary [&::-webkit-progress-value]:bg-primary',
                        )}
                    />
                )}
                <p
                    className={cn(
                        'text-xs leading-snug tabular-nums',
                        wrap ? 'text-pretty' : 'truncate',
                        tone === 'failed'
                            ? 'text-destructive'
                            : tone === 'done'
                              ? 'text-success'
                              : 'text-muted-foreground',
                    )}
                    title={line}
                >
                    {line}
                </p>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">{actions}</div>
        </li>
    );
}

function IconAction({
    label,
    icon: Icon,
    onClick,
}: {
    label: string;
    icon: typeof PauseIcon;
    onClick: () => void;
}) {
    return (
        <Button variant="ghost" size="icon-sm" aria-label={label} title={label} onClick={onClick}>
            <Icon />
        </Button>
    );
}

function DownloadRow({ item, offline }: { item: DownloadItem; offline: boolean }) {
    const settled =
        item.status === 'done' || item.status === 'cancelled' || item.status === 'failed';
    return (
        <Row
            name={item.name}
            line={downloadLine(item, offline)}
            tone={
                item.status === 'failed'
                    ? 'failed'
                    : item.status === 'done'
                      ? 'done'
                      : item.status === 'paused'
                        ? 'paused'
                        : 'active'
            }
            progress={
                settled
                    ? null
                    : {
                          value: item.size === null ? undefined : item.loaded,
                          max: item.size ?? undefined,
                      }
            }
            actions={
                <>
                    {item.status === 'paused' ? (
                        <IconAction
                            label={`Resume ${item.name}`}
                            icon={PlayIcon}
                            onClick={() => downloads.resume(item.id)}
                        />
                    ) : !settled ? (
                        <IconAction
                            label={`Pause ${item.name}`}
                            icon={PauseIcon}
                            onClick={() => downloads.pause(item.id)}
                        />
                    ) : null}
                    {settled ? (
                        <IconAction
                            label={`Remove ${item.name} from the list`}
                            icon={XIcon}
                            onClick={() => downloads.remove(item.id)}
                        />
                    ) : (
                        <IconAction
                            label={`Cancel ${item.name}`}
                            icon={XIcon}
                            onClick={() => void downloads.cancel(item.id)}
                        />
                    )}
                </>
            }
        />
    );
}

/*
 * A restored upload needs its file again. Where the browser kept a handle, one
 * click reopens it after a permission prompt; otherwise the person picks it, and
 * the engine proves it is the same file before continuing.
 */
function AttachFile({ item }: { item: UploadItem }) {
    const input = useRef<HTMLInputElement>(null);
    return (
        <>
            <input
                ref={input}
                type="file"
                hidden
                onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    if (file) void transfers.attachFile(item.id, file);
                }}
            />
            <Button
                variant="outline"
                size="sm"
                onClick={() =>
                    item.hasHandle ? void transfers.resume(item.id) : input.current?.click()
                }
            >
                <FileUpIcon />
                {item.hasHandle ? 'Resume' : 'Choose file'}
            </Button>
        </>
    );
}

function UploadRow({ item, offline }: { item: UploadItem; offline: boolean }) {
    // A tool's result refused for room stops its whole run, which says so itself: no "Make room"
    // that would promise to send again what the run cancelled.
    // Nor in someone else's drive, whose owner's room is not this person's to make.
    const overQuota =
        item.status === 'failed' &&
        item.errorCode === OVER_QUOTA &&
        item.origin !== 'result' &&
        !item.shared;
    // Waiting out a key change, or for room: nothing moves, so no bar, and the reason is read whole.
    const waiting = waitsForKeyChange(item) || waitsForRoom(item);
    // Nothing to resume or to choose while it goes on by itself.
    const paused = item.status === 'paused' && !opensByItself(item);
    return (
        <Row
            name={item.name}
            line={statusLine(item, offline)}
            // As is why someone else's folder didn't take it, or what may have become of a copy.
            wrap={
                waiting ||
                (item.status === 'failed' && (item.shared === true || item.origin === 'copy'))
            }
            tone={
                item.status === 'failed'
                    ? 'failed'
                    : item.status === 'done'
                      ? 'done'
                      : paused
                        ? 'paused'
                        : 'active'
            }
            progress={
                waiting ||
                item.status === 'done' ||
                item.status === 'cancelled' ||
                item.status === 'failed'
                    ? null
                    : { value: item.loaded, max: item.total || 1 }
            }
            actions={
                <>
                    {overQuota && (
                        <Button variant="outline" size="sm" onClick={openStorageFull}>
                            Make room
                        </Button>
                    )}
                    {item.status === 'uploading' || item.status === 'queued' ? (
                        <IconAction
                            label={`Pause ${item.name}`}
                            icon={PauseIcon}
                            onClick={() => void transfers.pause(item.id)}
                        />
                    ) : paused && item.needsFile ? (
                        <AttachFile item={item} />
                    ) : paused ? (
                        <IconAction
                            label={`Resume ${item.name}`}
                            icon={PlayIcon}
                            onClick={() => void transfers.resume(item.id)}
                        />
                    ) : item.status === 'failed' && !item.needsFile && !overQuota ? (
                        <IconAction
                            label={`Retry ${item.name}`}
                            icon={RotateCcwIcon}
                            onClick={() => void transfers.retry(item.id)}
                        />
                    ) : null}
                    {item.status === 'done' ||
                    item.status === 'cancelled' ||
                    item.status === 'failed' ? (
                        <IconAction
                            label={`Remove ${item.name} from the list`}
                            icon={XIcon}
                            onClick={() => transfers.remove(item.id)}
                        />
                    ) : paused && item.needsFile ? (
                        <IconAction
                            label={`Discard ${item.name}`}
                            icon={XIcon}
                            onClick={() => void transfers.discard(item.id)}
                        />
                    ) : (
                        <IconAction
                            label={`Cancel ${item.name}`}
                            icon={XIcon}
                            onClick={() => void transfers.cancel(item.id)}
                        />
                    )}
                </>
            }
        />
    );
}

/*
 * A tool's run (docs/file-tools-design.md, "Runs in the transfers panel"): its headline, where it
 * is, and while its result uploads, that upload's bytes, Pause and Resume. Cancel asks first.
 */
/*
 * A run's results still on their way, as its row shows them while it saves: one upload as itself,
 * several as one (their bytes together, each paused or resumed with the rest).
 */
function runUploads(uploads: readonly UploadItem[], offline: boolean) {
    const live = uploads.filter((item) => item.status !== 'done' && item.status !== 'cancelled');
    if (!live.length) return null;
    let loaded = 0;
    let total = 0;
    for (const item of live) {
        const shown = fileProgress(item);
        loaded += shown.loaded;
        total += shown.total;
    }
    const paused = live.every((item) => item.status === 'paused');
    const sent = `${formatBytes(loaded)} of ${formatBytes(total)} · ${live.length} files`;
    return {
        paused,
        progress: { value: loaded, max: total || 1 },
        line:
            live.length === 1
                ? statusLine(live[0]!, offline)
                : paused
                  ? `Paused · ${sent}`
                  : offline
                    ? `${WAITING} · ${sent}`
                    : live.some(waitsForRoom) && !live.some(movesNow)
                      ? MAKING_ROOM
                      : sent,
        pausable: live.filter((item) => item.status === 'uploading' || item.status === 'queued'),
        resumable: live.filter((item) => item.status === 'paused'),
    };
}

function RunRowView({
    row,
    uploads,
    offline,
}: {
    row: ToolRunRow;
    uploads: readonly UploadItem[];
    offline: boolean;
}) {
    const [asking, setAsking] = useState(false);
    const over = ended(row.phase);
    const sending = row.phase === 'saving' ? runUploads(uploads, offline) : null;
    const paused = sending?.paused ?? false;
    const line = sending ? sending.line : row.line;
    return (
        <>
            <Row
                name={row.title}
                line={line}
                wrap={row.phase === 'failed'}
                tone={
                    row.phase === 'failed'
                        ? 'failed'
                        : row.phase === 'done'
                          ? 'done'
                          : paused
                            ? 'paused'
                            : 'active'
                }
                progress={
                    over || row.phase === 'stopping'
                        ? null
                        : sending
                          ? sending.progress
                          : row.progress
                            ? { value: row.progress.value, max: row.progress.max }
                            : { value: undefined, max: undefined }
                }
                actions={
                    <>
                        {sending && sending.pausable.length > 0 && (
                            <IconAction
                                label={`Pause ${row.title}`}
                                icon={PauseIcon}
                                onClick={() => {
                                    for (const item of sending.pausable)
                                        void transfers.pause(item.id);
                                }}
                            />
                        )}
                        {sending && paused && (
                            <IconAction
                                label={`Resume ${row.title}`}
                                icon={PlayIcon}
                                onClick={() => {
                                    for (const item of sending.resumable)
                                        void transfers.resume(item.id);
                                }}
                            />
                        )}
                        {over ? (
                            <IconAction
                                label={`Remove ${row.title} from the list`}
                                icon={XIcon}
                                onClick={() => {
                                    toolRunRows.remove(row.id);
                                    // Its uploads go with it, or they would come back as rows of their own.
                                    for (const id of claimedBy(row)) transfers.remove(id);
                                }}
                            />
                        ) : row.phase !== 'stopping' ? (
                            <IconAction
                                label={`Cancel ${row.title}`}
                                icon={XIcon}
                                onClick={() => setAsking(true)}
                            />
                        ) : null}
                    </>
                }
            />
            {/* A run that ended while this was open: nothing left to stop, so the question goes. */}
            <AlertDialog open={asking && !over} onOpenChange={setAsking}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{row.cancelQuestion}</AlertDialogTitle>
                        <AlertDialogDescription>{row.cancelWarning}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Keep going</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            onClick={() => {
                                setAsking(false);
                                toolRunRows.cancel(row.id);
                            }}
                        >
                            Stop
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}

export function TransfersPanel() {
    const all = useTransfers();
    const down = useDownloads();
    const runs = useToolRunRows();
    const [collapsed, setCollapsed] = useState(false);
    const [confirming, setConfirming] = useState(false);
    // What "Cancel all" was asked about: whatever comes later isn't meant.
    const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
    const { batch, timeLeft } = useBatchProgress();
    const offline = useOffline();
    // A run's result uploads under the run's own row, not a second one of its own.
    const claimed = new Set(runs.flatMap(claimedBy));
    const state = claimed.size
        ? { ...all, uploads: all.uploads.filter((item) => !claimed.has(item.id)) }
        : all;
    const liveRuns = runs.filter((row) => !ended(row.phase));
    const counted = state.uploads.length + down.downloads.length;
    if (!state.uploads.length && !down.downloads.length && !runs.length) return null;
    const settled = (status: string) => status === 'done' || status === 'cancelled';
    const finished =
        state.uploads.filter((item) => settled(item.status)).length +
        down.downloads.filter((item) => settled(item.status)).length +
        runs.filter((row) => ended(row.phase)).length;
    // The one headline every client uses. An upload waiting for a key change moves nothing,
    // so it never counts as active here: no ring, bytes or Pause for it.
    const headline = transferHeadline({
        uploads: state.uploads,
        downloads: down.downloads,
        downloadsActive: down.active,
        offline,
    });
    // A run going is what the panel is about: its headline, unless other files move beside it.
    const run = liveRuns[0] ?? null;
    // Only runs that ended are listed (their uploads under them), or files cancelled beside them: the headline is theirs.
    const endedRuns = runs.filter((row) => ended(row.phase));
    const onlyEnded =
        !run && endedRuns.length > 0 && (counted === 0 || headline.mode === 'cancelled');
    const unmade = endedRuns.filter((row) => row.phase === 'failed').length;
    const title = onlyEnded
        ? endedRuns.length === 1 && endedRuns[0]!.outcome
            ? endedRuns[0]!.outcome
            : unmade > 0
              ? `${unmade === 1 ? '1 file' : `${unmade} files`} not made`
              : `${endedRuns.length === 1 ? '1 file' : `${endedRuns.length} files`} made`
        : run && headline.moving === 0
          ? run.title
          : headline.title;
    const mode = onlyEnded
        ? unmade > 0
            ? 'failed'
            : 'done'
        : run && headline.mode !== 'moving'
          ? 'moving'
          : headline.mode;
    const active = headline.moving + liveRuns.length;
    const rate = state.bytesPerSecond + down.bytesPerSecond;
    // Under the headline: files done of all, and the time left once the rate has settled.
    const summary = onlyEnded
        ? null
        : run && headline.moving === 0
          ? run.line
          : active > 0
            ? [
                  batch.files.total > 1
                      ? `${batch.files.done} of ${batch.files.total} files`
                      : `${formatBytes(batch.bytes.loaded)} of ${formatBytes(batch.bytes.total)}`,
                  // Nothing moves while offline, so no estimate.
                  offline
                      ? null
                      : timeLeft !== null
                        ? formatTimeLeft(timeLeft)
                        : rate > 0
                          ? formatRate(rate)
                          : null,
              ]
                  .filter(Boolean)
                  .join(' · ')
            : // Waiting for a key change: nothing to count yet; each row says what it waits for.
              mode === 'waiting'
              ? null
              : doneLine([...state.uploads, ...down.downloads]);
    // Failed items first: the reason the panel is still open is what to look at.
    const uploadRows = [
        ...state.uploads.filter((item) => item.status === 'failed'),
        ...state.uploads.filter((item) => item.status !== 'failed'),
    ];
    const retryable = state.uploads.filter(
        (item) =>
            item.status === 'failed' &&
            !item.needsFile &&
            (item.errorCode !== OVER_QUOTA || item.shared === true),
    );
    // Still on their way, paused included: what the header's cross would cancel.
    const unsettled = [
        ...state.uploads.filter((item) => !settled(item.status) && item.status !== 'failed'),
        ...down.downloads.filter((item) => !settled(item.status) && item.status !== 'failed'),
        ...liveRuns,
    ];
    const meant = unsettled.filter((item) => asked.has(item.id));
    function removeEverything() {
        for (const item of state.uploads) transfers.remove(item.id);
        for (const item of down.downloads) downloads.remove(item.id);
        // Finished runs' uploads, which the rows above leave out, go with their runs.
        for (const row of runs)
            if (ended(row.phase)) for (const id of claimedBy(row)) transfers.remove(id);
        toolRunRows.clearFinished();
    }
    async function cancelEverything() {
        // A run's own upload stops with it: the run cleans up what it made.
        for (const row of liveRuns) if (asked.has(row.id)) toolRunRows.cancel(row.id);
        const stays = new Set(unsettled.filter(({ id }) => !asked.has(id)).map(({ id }) => id));
        await Promise.all([
            ...state.uploads
                .filter((item) => meant.includes(item))
                .map((item) => transfers.cancel(item.id)),
            ...down.downloads
                .filter((item) => meant.includes(item))
                .map((item) => downloads.cancel(item.id)),
        ]);
        transfers.clearFinished();
        downloads.clearFinished();
        toolRunRows.clearFinished();
        for (const { id } of state.uploads) if (!stays.has(id)) transfers.remove(id);
        for (const { id } of down.downloads) if (!stays.has(id)) downloads.remove(id);
    }
    return (
        <section
            aria-label="Transfers"
            // It sits above the selection bar; toasts sit in front of it.
            className="fixed right-4 bottom-[calc(1rem+var(--selection-lift,0px))] z-40 flex w-[calc(100%-2rem)] max-w-[420px] flex-col overflow-hidden rounded-xl border border-edge bg-card text-card-foreground shadow-xl transition-[bottom] duration-200 sm:right-6 sm:bottom-[calc(1.5rem+var(--selection-lift,0px))]"
        >
            <header className="flex items-center gap-3 py-3 pr-2 pl-4">
                <span className="flex size-[22px] shrink-0 items-center justify-center">
                    {active > 0 && offline ? (
                        <CloudOffIcon className="size-5 text-muted-foreground" aria-hidden="true" />
                    ) : active > 0 ? (
                        <Ring
                            value={
                                run && headline.moving === 0
                                    ? run.progress
                                        ? run.progress.value / (run.progress.max || 1)
                                        : 0
                                    : batch.bytes.total
                                      ? batch.bytes.loaded / batch.bytes.total
                                      : 0
                            }
                            size={22}
                        />
                    ) : mode === 'waiting' ? (
                        <ClockIcon className="size-5 text-muted-foreground" aria-hidden="true" />
                    ) : mode === 'paused' ? (
                        <PauseIcon className="size-5 text-muted-foreground" aria-hidden="true" />
                    ) : mode === 'failed' ? (
                        <TriangleAlertIcon className="size-5 text-destructive" aria-hidden="true" />
                    ) : mode === 'cancelled' ? (
                        <CircleXIcon className="size-5 text-muted-foreground" aria-hidden="true" />
                    ) : (
                        <CircleCheckIcon className="size-5 text-success" aria-hidden="true" />
                    )}
                </span>
                <div className="min-w-0 flex-1">
                    <p className="text-[15px] leading-snug font-bold text-pretty">{title}</p>
                    {summary && (
                        <p
                            className="truncate text-xs text-muted-foreground tabular-nums"
                            data-batch-progress
                        >
                            {summary}
                        </p>
                    )}
                </div>
                {headline.moving > 0 ? (
                    <IconAction
                        label="Pause all"
                        icon={PauseIcon}
                        onClick={() => {
                            transfers.pauseAll();
                            downloads.pauseAll();
                        }}
                    />
                ) : mode === 'paused' ? (
                    <IconAction
                        label="Resume all"
                        icon={PlayIcon}
                        onClick={() => {
                            transfers.resumeAll();
                            downloads.resumeAll();
                        }}
                    />
                ) : null}
                <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={collapsed ? 'Expand transfers' : 'Collapse transfers'}
                    aria-expanded={!collapsed}
                    // The ghost variant paints an expanded trigger as open, meant for menus; this one is open most of the time.
                    className="aria-expanded:bg-transparent hover:aria-expanded:bg-highlight"
                    onClick={() => setCollapsed((value) => !value)}
                >
                    <ChevronDownIcon className={collapsed ? 'rotate-180' : ''} />
                </Button>
                {/* The cross ends it all: cancels what is on its way, after asking, or closes a finished panel. */}
                <IconAction
                    label={unsettled.length > 0 ? 'Cancel all transfers' : 'Close transfers'}
                    icon={XIcon}
                    onClick={() => {
                        if (unsettled.length === 0) return removeEverything();
                        setAsked(new Set(unsettled.map(({ id }) => id)));
                        setConfirming(true);
                    }}
                />
            </header>
            {!collapsed && (
                <>
                    <ul className="max-h-[min(380px,32svh)] overflow-y-auto">
                        {runs.map((row) => (
                            <RunRowView
                                key={row.id}
                                row={row}
                                uploads={claimedBy(row).flatMap((id) =>
                                    all.uploads.filter((item) => item.id === id),
                                )}
                                offline={offline}
                            />
                        ))}
                        {down.downloads.map((item) => (
                            <DownloadRow key={item.id} item={item} offline={offline} />
                        ))}
                        {uploadRows.map((item) => (
                            <UploadRow key={item.id} item={item} offline={offline} />
                        ))}
                    </ul>
                    {/* The batch's leftovers: clear what is done, retry what failed. */}
                    {(retryable.length > 0 || finished > 0) && (
                        <div
                            className="flex items-center justify-end gap-2 border-t border-rule bg-muted px-4 py-2.5"
                            data-batch-actions
                        >
                            {finished > 0 && (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => {
                                        transfers.clearFinished();
                                        downloads.clearFinished();
                                        toolRunRows.clearFinished();
                                    }}
                                >
                                    Clear finished
                                </Button>
                            )}
                            {retryable.length > 0 && (
                                <Button
                                    size="sm"
                                    onClick={() => {
                                        for (const item of retryable) void transfers.retry(item.id);
                                    }}
                                >
                                    <RotateCcwIcon />
                                    {retryable.length === 1
                                        ? 'Retry the failed one'
                                        : `Retry ${retryable.length} failed`}
                                </Button>
                            )}
                        </div>
                    )}
                </>
            )}
            {/* Its question goes with the last of what it was asked about. */}
            <AlertDialog open={confirming && meant.length > 0} onOpenChange={setConfirming}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            {(meant.length || asked.size) === 1
                                ? 'Cancel this transfer?'
                                : `Cancel ${meant.length || asked.size} transfers?`}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            What is still on its way stops and isn’t kept.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Keep going</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            onClick={() => {
                                setConfirming(false);
                                void cancelEverything();
                            }}
                        >
                            {(meant.length || asked.size) === 1 ? 'Cancel it' : 'Cancel them all'}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </section>
    );
}
