import { lastChanged, type DriveNode } from '@hushos/drive/client';
import { integrityIssues } from '@hushos/drive/trust';
import { OFFICE_LIMIT, officeKind } from '@/lib/viewers/office';
import type { FileReader } from '@hushos/drive/downloads';
import { useHotkey } from '@tanstack/react-hotkeys';
import { cn } from 'cn';
import {
    ChevronLeftIcon,
    ChevronRightIcon,
    DownloadIcon,
    EllipsisIcon,
    FileQuestionIcon,
    InfoIcon,
    PencilIcon,
    RotateCcwIcon,
    UserPlusIcon,
    XIcon,
} from 'lucide-react';
import {
    createContext,
    lazy,
    Suspense,
    useContext,
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
    type ReactNode,
} from 'react';
import { FileMark } from '@/components/drive/file-mark';
import { SentLine } from '@/components/drive/sent-line';
import { SavedFromLinkLine, UnverifiedMark } from '@/components/drive/sharing/unverified-mark';
import {
    archiveView,
    jsonView,
    Late,
    officeViewer,
    pdfViewer,
    richText,
} from '@/components/drive/viewers/late';
import { isLookedAt, withLook, type VersionRow } from '@/lib/trust/looked-at';
import { useLook, useLookAt } from '@/lib/trust/use-looked-at';
import { headerRow, nextRead, type EditorRead } from '@/lib/editor/editor-marks';
import {
    LargeFile,
    LargeFileBar,
    Notice,
    Opening,
    Ring,
    RING_FROM,
    SourceSwitch,
    useSourceSwitch,
    tooBigToDecode,
    viewerWords,
} from '@/components/drive/viewers/viewer-parts';
import { Spinner } from '@/components/shared/motion';
import type { EditGuard } from '@/components/drive/viewers/text-editor';
import {
    AlertDialog,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { formatBytes, formatWhen, nodeSize } from '@/lib/drive/drive';
import { sentOf } from '@/lib/drive/sent-by';
import { archiveFormatOf } from '@/lib/archives/format';
import { languageFor } from '@/lib/viewers/highlight';
import {
    holdUrl,
    imageCeiling,
    isJsonFile,
    largeFileStage,
    looksLikeText,
    openReader,
    PREVIEW_LIMITS,
    previewKind,
    servedMime,
    readAll,
    type ReadProgress,
    recallPreview,
    rememberPreview,
    OFFICE_CEILING,
    serveMedia,
    TEXT_CEILING,
} from '@/lib/viewers/previews';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { segmentOn, segmentTrack } from '@/components/ui/segment';
import { editableFile, TEXT_EDIT_LIMIT, viewText } from '@/lib/editor/text-edit';
import { atHand, type StandIn, useStandIn } from '@/lib/viewers/stand-in';
import { swipeAllowed } from '@/lib/viewers/swipe';
import { usePhotosInViewer } from '@/lib/photos/offered';
import {
    inRow,
    PreviewRow,
    SlidOver,
    type SmallPictures,
} from '@/components/drive/viewers/preview-row';
import { useSwipe } from '@/components/drive/viewers/use-swipe';
import { editableImage, IMAGE_EDIT_MAX_BYTES } from '@/lib/images/editable';
import type { KeptEdit } from '@/lib/images/edit-hand-over';

/*
 * The viewer: one file at a time over the folder, with the neighbours a key
 * press away. Each kind of file has its own renderer under the same header;
 * everything decrypts on this device and nothing is written anywhere.
 */

// The text editor and CodeMirror come in with the first Edit, never with the drive.
const loadEditor = () => import('@/components/drive/viewers/text-editor');
const TextEditor = lazy(() => loadEditor().then((m) => ({ default: m.TextEditor })));
// The image editor with the first Edit of an image, and libvips's WebAssembly once it opens.
const loadImageEditor = () => import('@/components/drive/viewers/image-editor');
const ImageEditor = lazy(() => loadImageEditor().then((m) => ({ default: m.ImageEditor })));

/*
 * A file of no known kind the viewer read and found to be text, by its version id: the viewer offers
 * Edit for it too (the editor still checks every byte).
 */
/* Told once the open picture is drawn: the row under it asks for its own only then. */
const Drawn = createContext<(() => void) | null>(null);
/* What stands where the photo would, because it can't be shown, tells it too. */
function useTold(shown = true) {
    const onDrawn = useContext(Drawn);
    useEffect(() => {
        if (shown) onDrawn?.();
    }, [shown, onDrawn]);
}
/* A video says nothing of it, and of a picture it is only a last way out. */
const DRAWN_MS = { video: 1_500, picture: 20_000 };
/* While it isn't shown yet, a film or a sound doesn't begin either. */
const Unjudged = createContext(false);
const SniffedText = createContext<((versionId: string) => void) | null>(null);

/* An editing session: the file Edit was pressed on, and the one being written now. */
/* `read`: the version the editor's text is, and the row it was read from: the marks speak for it (editor-marks.ts). */
type Editing = {
    session: number;
    start: DriveNode;
    target: DriveNode;
    read: EditorRead;
    kind: 'text' | 'image';
};
let sessions = 0;

/*
 * A control inside the viewer that uses the arrow keys itself keeps them: the JSON tree, and a
 * focused box that scrolls sideways (a document's table or code block), which they scroll.
 */
const ownsArrows = (target: EventTarget | null) =>
    target instanceof Element &&
    target.closest('[role="tree"], .rt-table, .rt-markdown pre') !== null;

/*
 * Left and Right step through the folder's files. The key's own action is cancelled only here,
 * never where the focused control keeps the key, or a table could not be scrolled from the keyboard.
 */
function useStepKey(
    key: 'ArrowLeft' | 'ArrowRight',
    to: DriveNode | undefined,
    open: boolean,
    onChange: (node: DriveNode) => void,
) {
    useHotkey(
        key,
        (event) => {
            if (ownsArrows(event.target)) return;
            event.preventDefault();
            if (to) onChange(to);
        },
        { enabled: open, preventDefault: false },
    );
}

/* An earlier version open in the viewer: when it was replaced, how long it stays, and Restore. */
export type ViewerVersion = {
    /* As the file's versions list it. */
    row: VersionRow;
    meta: string;
    banner: string;
    restoring: boolean;
    /* Absent where nothing may be changed (a family folder this device may not write). */
    onRestore?: () => void;
};

export function Preview({
    files,
    current,
    place,
    onChange,
    onEnded,
    onOpen,
    onDownload,
    onShare,
    onInfo,
    access,
    version,
    editable,
    viewOnly,
    unasked = false,
    visiting = false,
    resume = null,
    small,
    onPlace,
}: {
    files: DriveNode[];
    current: DriveNode | null;
    /* Which of how many `current` is, where `files` are only those near it in a longer list (Photos). */
    place?: { at: number; of: number; all: number[] } | null;
    onChange: (node: DriveNode | null) => void;
    /*
     * Given once the files are no longer this person's to open (their share ended, or the folder was
     * moved out of it): an editor closes unless it holds something unsaved, and this is called once none
     * is open. One that does stays until the person closes it, on its copy in their own files too.
     */
    onEnded?: () => void;
    /* Whether the viewer is open, each time that changes. */
    onOpen?: (open: boolean) => void;
    onDownload: (node: DriveNode) => void;
    /* Where the person may share the file, Share in the header. */
    onShare?: (node: DriveNode) => void;
    /* Where the place has Info, a photo's in the header's menu: its details are in it. */
    onInfo?: (node: DriveNode) => void;
    /* Who can open the file, beside the actions. */
    access?: (node: DriveNode) => ReactNode;
    /* An earlier version instead of the file: no neighbours, no Share, a banner with Restore. */
    version?: ViewerVersion;
    /*
     * Whether the person may change this file here (an owner, an editor of the share, a family
     * folder this device may write): its text files then offer Edit. Absent: nothing is edited.
     */
    editable?: (node: DriveNode) => boolean;
    /* Whether they may only look at it now: what an open editor holds is then saved to their own files. */
    viewOnly?: (node: DriveNode) => boolean;
    /* A visitor's page and a report's: downloads there ask nothing about files that can run. */
    unasked?: boolean;
    /* On a link's page, whose requests carry no session. */
    visiting?: boolean;
    /*
     * Unsaved changes to `current`, a photo, from an editor that went with its page: its editor opens with
     * them, and the viewer closes with the editor.
     */
    resume?: KeptEdit | null;
    /* Opens the one at a place of that longer list. */
    onPlace?: (place: number) => void;
    /* Where the row's small pictures come from, if not from the thumbnails a list shows. */
    small?: SmallPictures;
}) {
    /*
     * The text editor, over the file it opened on. It stays while it has changes even if the
     * listing lets go of the file (moved or deleted elsewhere): the save then says so.
     */
    const [editing, setEditing] = useState<Editing | null>(() =>
        resume
            ? {
                  session: ++sessions,
                  start: resume.target.file,
                  target: resume.target.file,
                  read: resume.read,
                  kind: 'image',
              }
            : null,
    );
    /* Whether the editor has changes, as it said last: read when a close asks (after any wait, afresh). */
    const dirtyNow = useRef(false);
    const [asking, setAsking] = useState<((discard: boolean) => void) | null>(null);
    const [actions, setActions] = useState<HTMLElement | null>(null);
    const [sniffed, setSniffed] = useState<string | null>(null);
    /* The session's way out: set once the person chose to discard, so nothing asks again. */
    const guard = useRef<EditGuard>({ discarded: false });
    // The file being edited as listed now (its new size and time after a save), while it is listed.
    const shown = editing
        ? current?.id === editing.target.id
            ? current
            : editing.target
        : current;
    // The row of small pictures, where Photos is: which one is in its middle while it slides, in place of the open photo.
    const withPhotos = usePhotosInViewer(visiting);
    const pictured =
        withPhotos && !version && !editing && current !== null && inRow(current) !== null;
    const pictures = useMemo(() => (pictured ? files.filter(inRow) : []), [pictured, files]);
    const rowed =
        current !== null && pictures.length > 1 && pictures.some(({ id }) => id === current.id);
    const [passed, setPassed] = useState<{ node: DriveNode; from: string } | null>(null);
    if (
        passed &&
        (!rowed || passed.from !== current?.id || !pictures.some(({ id }) => id === passed.node.id))
    )
        setPassed(null);
    const slid = rowed && passed?.from === current.id ? passed.node : null;
    const slideTo = (node: DriveNode | null) =>
        setPassed(node && current ? { node, from: current.id } : null);
    // The marks while editing: of the version the editor holds, never a newer one the listing shows.
    const held = headerRow(shown, current, editing);
    const looked = visiting ? null : editing ? held : current;
    const { waiting } = useLookAt(looked, { version: version?.row });
    // Said by what a look found of it, in the row as here; a draft of another text by nothing that is found.
    const look = useLook(slid ? null : held);
    const marked = slid
        ? null
        : headerRow(shown, current, editing, (row) => ({
              ...row,
              integrity: withLook(row.integrity, look),
          }));
    /*
     * A file signed in version 2 is checked before it is shown, for ten seconds at most, while it loads all the same.
     * One that is on screen stays there, whatever is asked about it later.
     */
    const body = current ? (current.currentVersion?.id ?? current.id) : null;
    const [onScreen, setOnScreen] = useState<string | null>(null);
    if (!waiting && !editing && onScreen !== body) setOnScreen(body);
    const unjudged = waiting && !editing && onScreen !== body;
    const unsure = marked !== null && integrityIssues(marked)[0]?.integrity === 'unchecked';
    const sent = marked && sentOf(marked);
    const index = current ? files.findIndex((file) => file.id === current.id) : -1;
    /* The open one's place, or that of the one in the row's middle. */
    const middle = slid ? files.findIndex(({ id }) => id === slid.id) : index;
    const nth = (place?.all[middle] ?? middle) + 1;
    const previous = !version && !editing && index > 0 ? files[index - 1] : undefined;
    const next =
        !version && !editing && index >= 0 && index < files.length - 1
            ? files[index + 1]
            : undefined;
    const open = shown !== null;
    useEffect(() => onOpen?.(open), [onOpen, open]);
    useStepKey('ArrowLeft', previous, open, onChange);
    useStepKey('ArrowRight', next, open, onChange);
    // On a touch screen, a swipe across the body does what the arrows do.
    const swipeSurface = useSwipe({
        allowed: (zoom) =>
            swipeAllowed({
                editing: editing !== null,
                version: Boolean(version),
                files: files.length,
                zoom,
            }),
        hasPrevious: previous !== undefined,
        hasNext: next !== undefined,
        onStep: (by) => {
            const to = by < 0 ? previous : next;
            if (to) onChange(to);
        },
    });
    /* "Discard your changes?", answered true to discard. Only while there are changes to lose. */
    /*
     * The session an editor's late result belongs to: a save that lands after its editor closed (and
     * another opened) changes nothing of the new one.
     */
    const liveSession = useRef<number | null>(null);
    useEffect(() => {
        liveSession.current = editing?.session ?? null;
    }, [editing?.session]);
    const session = editing?.session ?? null;
    // The drive of the file being written, known as a copy lands: a close waiting on that save asks it.
    const writingIn = useRef<string | null>(null);
    useEffect(() => {
        writingIn.current = null;
    }, [session]);
    const sessionCalls = useMemo(
        () => ({
            onDirty: (value: boolean) => {
                if (session === null || liveSession.current !== session) return;
                dirtyNow.current = value;
            },
            onTarget: (target: DriveNode) => {
                if (session !== null && liveSession.current === session)
                    writingIn.current = target.workspaceId;
                setEditing((now) => (now && now.session === session ? { ...now, target } : now));
            },
            onRead: (versionId: string | null, row?: DriveNode, contentUnknown?: boolean) =>
                setEditing((now) =>
                    now && now.session === session
                        ? { ...now, read: nextRead(now.read, versionId, row, contentUnknown) }
                        : now,
                ),
            onFinishing: (wait: () => Promise<boolean> | null) => {
                if (session !== null && liveSession.current === session)
                    guard.current.finishing = wait;
            },
            onEscape: (leave: () => boolean) => {
                if (session !== null && liveSession.current === session)
                    guard.current.escape = leave;
            },
            onLeave: () => {
                if (session === null || liveSession.current !== session) return;
                liveSession.current = null;
                guard.current.discarded = true;
                setEditing(null);
                dirtyNow.current = false;
            },
        }),
        [session],
    );
    const askDiscard = useCallback(
        () =>
            new Promise<boolean>((resolve) => {
                // Awaiting the answer: the editor starts no save meanwhile (Ctrl or Cmd+S included).
                guard.current.deciding = true;
                setAsking(() => (discard: boolean) => {
                    guard.current.deciding = false;
                    setAsking(null);
                    resolve(discard);
                });
            }).then((discard) => {
                if (discard) {
                    guard.current.discarded = true;
                    liveSession.current = null;
                    setEditing(null);
                    dirtyNow.current = false;
                }
                return discard;
            }),
        [],
    );
    /*
     * Closing the viewer: with unsaved changes, only once the person chose to discard them. While a
     * save is on its way (it may still publish) Discard isn't offered: the close waits for it, goes
     * on once it landed (asking first if typed meanwhile), and leaves the editor open if it didn't.
     */
    const closing = useRef(false);
    const close = async () => {
        if (closing.current) return;
        const finishing = editing && !guard.current.discarded ? guard.current.finishing?.() : null;
        if (finishing) {
            closing.current = true;
            const landed = await finishing.finally(() => {
                closing.current = false;
            });
            if (!landed || liveSession.current !== editing?.session) return;
        }
        if (editing && dirtyNow.current && !guard.current.discarded && !(await askDiscard()))
            return;
        guard.current.discarded = true;
        liveSession.current = null;
        setEditing(null);
        dirtyNow.current = false;
        onChange(null);
    };
    const over = editing === null;
    useEffect(() => {
        if (resume && over) onChange(null);
    }, [resume, over, onChange]);
    // Saved to the person's own files meanwhile: what the editor is on now didn't end.
    const openedIn = editing?.start.workspaceId;
    const mine = editing !== null && editing.target.workspaceId !== openedIn;
    // Whether what the editor writes now can't be changed where it is: never asked of the file it was opened from.
    const editingEnded =
        editing !== null && !mine && (onEnded !== undefined || viewOnly?.(editing.target) === true);
    useEffect(() => {
        if (!onEnded || mine) return;
        if (over) return onEnded();
        const session = liveSession.current;
        const leave = () => {
            if (liveSession.current !== session || dirtyNow.current) return;
            if (writingIn.current !== null && writingIn.current !== openedIn) return;
            guard.current.discarded = true;
            liveSession.current = null;
            setEditing(null);
        };
        // A save on its way is waited for: it may still land, or leave its text here unsaved.
        const finishing = guard.current.finishing?.();
        if (finishing) void finishing.then((landed) => landed && leave());
        else leave();
    }, [onEnded, over, mine, openedIn]);
    const canEditText =
        current !== null &&
        editableFile(current, sniffed !== null && current.currentVersion?.id === sniffed) &&
        !((nodeSize(current) ?? 0) > TEXT_EDIT_LIMIT);
    const canEditImage =
        current !== null &&
        !canEditText &&
        editableImage(current) &&
        !((nodeSize(current) ?? 0) > IMAGE_EDIT_MAX_BYTES);
    const canEdit =
        !version &&
        !editing &&
        current !== null &&
        (canEditText || canEditImage) &&
        (editable?.(current) ?? false);
    const startEditing = (node: DriveNode) => {
        dirtyNow.current = false;
        guard.current = { discarded: false };
        const session = ++sessions;
        liveSession.current = session;
        setEditing({
            session,
            start: node,
            target: node,
            read: { row: node, versionId: node.currentVersion?.id ?? null },
            kind: canEditImage ? 'image' : 'text',
        });
    };

    const moves = current !== null && inRow(current) === 'video';
    // Of the open photo alone: the one before it, or a text read for a while, says nothing of it.
    const opened = current ? (current.currentVersion?.id ?? current.id) : null;
    const [drawn, setDrawn] = useState<string | null>(null);
    if (!open && drawn) setDrawn(null);
    const onDrawn = useCallback(() => setDrawn(opened), [opened]);
    useEffect(() => {
        if (!opened) return;
        const timer = setTimeout(onDrawn, moves ? DRAWN_MS.video : DRAWN_MS.picture);
        return () => clearTimeout(timer);
    }, [opened, moves, onDrawn]);
    const zoomed = useZoomed();

    // Formatted | Source, offered by the renderer and kept per file.
    const [offered, setOffered] = useState(false);
    const [sourceFor, setSourceFor] = useState<string | null>(null);
    const source = current !== null && sourceFor === current.id;
    const offer = useCallback((available: boolean) => setOffered(available), []);
    const switchValue = useMemo(() => ({ source, offer }), [source, offer]);
    return (
        <Dialog
            open={open}
            onOpenChange={(value, details) => {
                if (value) return;
                if (!editing) return onChange(null);
                // Escape is the editor's only when it handled it (its search panel closing, which
                // marks the key handled and may already have taken the panel, focus and all, off the
                // page) or still has a panel open; otherwise it is Close, with Close's own guards.
                const event = details.event;
                const target = event?.target;
                const inEditor = target instanceof Element && target.closest('[data-text-editor]');
                if (
                    details.reason === 'escape-key' &&
                    (event?.defaultPrevented ||
                        (inEditor && inEditor.querySelector('.cm-panel')) ||
                        guard.current.escape?.())
                ) {
                    details.cancel();
                    return;
                }
                details.cancel();
                void close();
            }}
        >
            <DialogContent
                showCloseButton={false}
                // No enter or exit transition: Base UI waits for the popup's transition to end
                // before unmounting, and a viewer this size can be closed before its
                // opening transition has begun, which left an invisible popup over the page.
                className="inset-0 top-0 left-0 flex h-dvh max-h-none w-dvw max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 bg-background p-0 text-base shadow-none transition-none *:min-w-0 sm:max-w-none sm:p-0"
                onKeyDown={(event) => {
                    // The dialog holds focus, so the arrows are handled here as well.
                    if (editing) return;
                    if (
                        (event.target as HTMLElement).tagName === 'INPUT' ||
                        ownsArrows(event.target)
                    )
                        return;
                    if (event.key === 'ArrowLeft' && previous) onChange(previous);
                    else if (event.key === 'ArrowRight' && next) onChange(next);
                    else return;
                    event.preventDefault();
                }}
            >
                {shown && (
                    <>
                        <header className="flex min-h-16 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 sm:gap-x-3 border-b border-rule bg-card py-2 pr-2 pl-5 sm:flex-nowrap sm:pr-3">
                            {/* On a phone the name takes a full line; wider, it shortens in the middle so its type stays. */}
                            <div className="min-w-0 basis-full sm:flex-1 sm:basis-auto">
                                <div className="flex min-w-0 items-center gap-2">
                                    <DialogTitle
                                        className="flex min-w-0 text-[15px] font-bold"
                                        title={(slid ?? marked ?? shown).name}
                                    >
                                        {/* The name and its mark from one row: while editing, the version the text is. */}
                                        <MiddleName name={(slid ?? marked ?? shown).name} />
                                    </DialogTitle>
                                    {/* Asked about again, one that couldn't be checked says nothing until it was. */}
                                    {!version && marked && !(unjudged && unsure) && (
                                        <UnverifiedMark node={marked} />
                                    )}
                                    {/* The versions list marks an earlier one; what was asked as it opened is said here. */}
                                    {version &&
                                        current &&
                                        isLookedAt(current, version.row) &&
                                        !unjudged && (
                                            <UnverifiedMark node={current} version={version.row} />
                                        )}
                                </div>
                                <DialogDescription className="truncate text-[13px] text-muted-foreground tabular-nums">
                                    {version
                                        ? version.meta
                                        : [
                                              formatBytes(nodeSize(slid ?? shown)),
                                              formatWhen(lastChanged(slid ?? shown)),
                                              files.length > 1 && !editing
                                                  ? `${nth} of ${place?.of ?? files.length}`
                                                  : null,
                                          ]
                                              .filter(Boolean)
                                              .join(' · ')}
                                </DialogDescription>
                                {!version && marked && (
                                    <SavedFromLinkLine node={marked} className="leading-snug" />
                                )}
                                {!version && sent && (
                                    <SentLine sent={sent} className="text-[13px] leading-snug" />
                                )}
                            </div>
                            {/* Empty while who can open it isn’t known: then it isn’t there. */}
                            {access && !version && (
                                <span
                                    className={cn(
                                        'hidden h-8 max-w-56 shrink-0 items-center rounded-full bg-muted px-3 lg:not-empty:flex',
                                        // What is said and done here is the open photo's, never of one slid past.
                                        slid && 'invisible',
                                    )}
                                >
                                    {access(shown)}
                                </span>
                            )}
                            {offered && !editing && (
                                <fieldset
                                    className={cn(
                                        'm-0 inline-flex min-w-0 shrink-0 rounded-md border-0 p-0.5',
                                        segmentTrack,
                                    )}
                                >
                                    <legend className="sr-only">Show</legend>
                                    {(['Formatted', 'Source'] as const).map((label) => {
                                        const on = (label === 'Source') === source;
                                        return (
                                            <button
                                                key={label}
                                                type="button"
                                                aria-pressed={on}
                                                onClick={() =>
                                                    setSourceFor(
                                                        label === 'Source' ? shown.id : null,
                                                    )
                                                }
                                                className={cn(
                                                    'h-8 cursor-pointer rounded-sm px-2.5 text-[13px] sm:px-3 font-semibold outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring',
                                                    on
                                                        ? segmentOn
                                                        : 'text-muted-foreground hover:text-foreground',
                                                )}
                                            >
                                                {label}
                                            </button>
                                        );
                                    })}
                                </fieldset>
                            )}
                            <div className="ml-auto flex shrink-0 items-center sm:gap-1">
                                {/* The editor's Save and what it says: in the header, beside Close. */}
                                {editing && (
                                    <div
                                        ref={setActions}
                                        className="mr-1 flex min-w-0 items-center"
                                    />
                                )}
                                {canEdit && (
                                    <Button
                                        variant="outline"
                                        aria-label="Edit"
                                        disabled={slid !== null || unjudged}
                                        className="max-sm:size-9 max-sm:px-0 max-sm:pointer-coarse:size-11"
                                        // The text editor's chunk early on a hover; the image editor's
                                        // only once Edit is pressed (it says an image is being edited).
                                        onPointerEnter={() => {
                                            if (!canEditImage) void loadEditor();
                                        }}
                                        onClick={() => startEditing(current)}
                                    >
                                        <PencilIcon />
                                        <span className="max-sm:hidden">Edit</span>
                                    </Button>
                                )}
                                {!version && !editing && files.length > 1 && (
                                    <>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            aria-label="Previous file"
                                            title="Previous file (←)"
                                            disabled={!previous}
                                            onClick={() => previous && onChange(previous)}
                                        >
                                            <ChevronLeftIcon />
                                        </Button>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            aria-label="Next file"
                                            title="Next file (→)"
                                            disabled={!next}
                                            onClick={() => next && onChange(next)}
                                        >
                                            <ChevronRightIcon />
                                        </Button>
                                    </>
                                )}
                                {!version && !editing && onShare && current && (
                                    <>
                                        <span
                                            className="mx-1 h-6 w-px bg-rule max-sm:hidden"
                                            aria-hidden="true"
                                        />
                                        <Button
                                            variant="outline"
                                            aria-label="Share"
                                            disabled={slid !== null}
                                            className="max-sm:size-9 max-sm:px-0 max-sm:pointer-coarse:size-11"
                                            onClick={() => onShare(current)}
                                        >
                                            <UserPlusIcon />
                                            <span className="max-sm:hidden">Share</span>
                                        </Button>
                                    </>
                                )}
                                {!editing && current && (
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        aria-label="Download"
                                        disabled={slid !== null}
                                        title="Download"
                                        onClick={() => onDownload(current)}
                                    >
                                        <DownloadIcon />
                                    </Button>
                                )}
                                {!version &&
                                    !editing &&
                                    onInfo &&
                                    current &&
                                    editableImage(current) && (
                                        <DropdownMenu>
                                            <DropdownMenuTrigger
                                                render={
                                                    <Button
                                                        variant="ghost"
                                                        size="icon"
                                                        aria-label="More"
                                                        disabled={slid !== null}
                                                        title="More"
                                                    />
                                                }
                                            >
                                                <EllipsisIcon />
                                            </DropdownMenuTrigger>
                                            <DropdownMenuContent align="end">
                                                <DropdownMenuItem onClick={() => onInfo(current)}>
                                                    <InfoIcon aria-hidden="true" />
                                                    Info
                                                </DropdownMenuItem>
                                            </DropdownMenuContent>
                                        </DropdownMenu>
                                    )}
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    aria-label="Close preview"
                                    title="Close (Esc)"
                                    onClick={() => void close()}
                                >
                                    <XIcon />
                                </Button>
                            </div>
                        </header>
                        {version && (
                            <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-rule bg-accent px-5 py-2.5 text-sm text-accent-foreground">
                                <span className="min-w-0 flex-1">
                                    <b>Earlier version.</b> {version.banner}
                                </span>
                                {version.onRestore && (
                                    <Button
                                        size="sm"
                                        disabled={version.restoring}
                                        onClick={version.onRestore}
                                    >
                                        {version.restoring ? <Spinner /> : <RotateCcwIcon />}
                                        {version.restoring ? 'Restoring…' : 'Restore this version'}
                                    </Button>
                                )}
                            </div>
                        )}
                        {editing ? (
                            <Suspense fallback={<Opening />}>
                                {editing.kind === 'image' ? (
                                    <ImageEditor
                                        key={editing.session}
                                        node={editing.start}
                                        actions={actions}
                                        guard={guard}
                                        ended={editingEnded}
                                        read={editing.read}
                                        resume={resume}
                                        askDiscard={askDiscard}
                                        onTarget={sessionCalls.onTarget}
                                        onDirty={sessionCalls.onDirty}
                                        onLeave={sessionCalls.onLeave}
                                        onRead={sessionCalls.onRead}
                                        onFinishing={sessionCalls.onFinishing}
                                        onEscape={sessionCalls.onEscape}
                                    />
                                ) : (
                                    <TextEditor
                                        key={editing.session}
                                        node={editing.start}
                                        actions={actions}
                                        guard={guard}
                                        ended={editingEnded}
                                        askDiscard={askDiscard}
                                        onTarget={sessionCalls.onTarget}
                                        onDirty={sessionCalls.onDirty}
                                        onLeave={sessionCalls.onLeave}
                                        onRead={sessionCalls.onRead}
                                        onFinishing={sessionCalls.onFinishing}
                                    />
                                )}
                            </Suspense>
                        ) : (
                            current && (
                                // Where a swipe is read, and inside it what it moves: the body, never the header.
                                <div
                                    ref={swipeSurface}
                                    data-viewer-swipe
                                    className="relative flex min-h-0 flex-1 flex-col"
                                >
                                    {unjudged && (
                                        <div className="absolute inset-0 flex">
                                            <Opening />
                                        </div>
                                    )}
                                    <div
                                        inert={unjudged}
                                        className={cn(
                                            'flex min-h-0 flex-1 flex-col *:min-w-0',
                                            unjudged && 'invisible',
                                        )}
                                    >
                                        <SourceSwitch.Provider value={switchValue}>
                                            <SniffedText.Provider value={setSniffed}>
                                                <Unjudged.Provider value={unjudged}>
                                                    <Drawn.Provider value={onDrawn}>
                                                        {slid ? (
                                                            <SlidOver node={slid} small={small} />
                                                        ) : (
                                                            <PreviewBody
                                                                key={
                                                                    current.currentVersion?.id ??
                                                                    current.id
                                                                }
                                                                node={current}
                                                                onDownload={onDownload}
                                                                unasked={unasked}
                                                            />
                                                        )}
                                                    </Drawn.Provider>
                                                </Unjudged.Provider>
                                            </SniffedText.Provider>
                                        </SourceSwitch.Provider>
                                    </div>
                                </div>
                            )
                        )}
                        {rowed && (
                            <div
                                className={cn(
                                    'shrink-0 pb-[env(safe-area-inset-bottom)]',
                                    zoomed && 'invisible',
                                )}
                            >
                                <PreviewRow
                                    files={pictures}
                                    current={current}
                                    place={
                                        place ?? {
                                            at: pictures.findIndex(({ id }) => id === current.id),
                                            of: pictures.length,
                                        }
                                    }
                                    small={small}
                                    // Whoever slides on waits for the open one no more.
                                    ready={drawn === opened || slid !== null}
                                    onOver={slideTo}
                                    onPlace={onPlace}
                                    onChange={(node) => {
                                        slideTo(node);
                                        onChange(node);
                                    }}
                                />
                            </div>
                        )}
                    </>
                )}
            </DialogContent>
            <AlertDialog open={asking !== null} onOpenChange={(value) => !value && asking?.(false)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Discard your changes?</AlertDialogTitle>
                        <AlertDialogDescription>
                            Your changes to “{shown?.name}” aren’t saved.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Keep editing</AlertDialogCancel>
                        <Button variant="destructive" onClick={() => asking?.(true)}>
                            Discard changes
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </Dialog>
    );
}

/* Whether the browser's own zoom is on: the row is out of the photo's way then. */
function useZoomed() {
    return useSyncExternalStore(
        (listener) => {
            window.visualViewport?.addEventListener('resize', listener);
            return () => window.visualViewport?.removeEventListener('resize', listener);
        },
        () => (window.visualViewport?.scale ?? 1) > 1.01,
        () => false,
    );
}

/*
 * A long name shortened in the middle, so its end and its type stay visible:
 * the start truncates, the last few characters and the extension never do.
 */
function MiddleName({ name }: { name: string }) {
    const dot = name.lastIndexOf('.');
    const cut = Math.max(0, (dot > 0 ? dot : name.length) - 6);
    if (cut < 8) return <span className="truncate">{name}</span>;
    return (
        <>
            {/* A space right at the cut would be dropped from the end of this part, so it is held as a no-break space. */}
            <span className="truncate">{name.slice(0, cut).replace(/ $/, ' ')}</span>
            <span className="shrink-0 whitespace-pre">{name.slice(cut)}</span>
        </>
    );
}

/*
 * A reader for the node, open for as long as the body shows it. The reader is
 * made inside the effect and closed in its cleanup, so a remount (React runs
 * effects twice in development) closes one reader and opens another rather than
 * closing the one still in use.
 */
const NO_READER: { reader: FileReader | null; error: string | null } = {
    reader: null,
    error: null,
};

function useReader(
    node: DriveNode,
    enabled: boolean,
    wholeRead: boolean,
    open?: (signal: AbortSignal) => Promise<FileReader>,
) {
    const [state, setState] = useState(NO_READER);
    /*
     * Opened again only for another file or version. A refetched listing hands the viewer a new
     * node object for the same version (every window focus does); reopening on that read the
     * file again and remounted what showed it, which undid Colour anyway and Expand all.
     */
    const latest = useRef({ node, open });
    useEffect(() => {
        latest.current = { node, open };
    });
    const identity = `${node.id}:${node.currentVersion?.id ?? ''}:${node.keyEpoch}`;
    useEffect(() => {
        if (!enabled) return;
        let active = true;
        let opened: FileReader | null = null;
        // An archive entry left while it opens stops being read: its worker lets the bytes go.
        const leaving = new AbortController();
        const publish = (reader: FileReader | null, error: string | null) => {
            if (!active) {
                void reader?.close();
                return;
            }
            opened = reader;
            setState({ reader, error });
        };
        const failure = (cause: unknown) =>
            cause instanceof Error ? cause.message : 'This file could not be opened.';
        const { node: current, open: opener } = latest.current;
        if (opener)
            // An entry of an archive: what the archive's worker hands back, once it is checked.
            opener(leaving.signal).then(
                (reader) => publish(reader, null),
                (cause: unknown) => publish(null, failure(cause)),
            );
        else {
            let reader: FileReader | null = null;
            let error: string | null = null;
            try {
                reader = openReader(current, wholeRead);
            } catch (cause) {
                error = failure(cause);
            }
            // Published after the effect settles, never during it; a new reader clears an old error.
            void Promise.resolve().then(() => publish(reader, error));
        }
        return () => {
            active = false;
            leaving.abort();
            void opened?.close();
            // A closed reader must never be handed out again: the next one starts from nothing.
            setState(NO_READER);
        };
    }, [identity, enabled, wholeRead]);
    // While disabled (the preview is remembered, or held behind the card) there is no reader.
    return enabled ? state : NO_READER;
}

/*
 * After an opt-in the button that had focus is gone. Focus goes to what takes
 * its place once it shows (the sheet, the picture, or a card saying why not),
 * marked data-viewer-body, rather than falling back to the page.
 */
function useFocusWhenShown(armed: boolean) {
    useEffect(() => {
        if (!armed) return;
        const dialog = document.querySelector('[data-slot=dialog-content]');
        if (!dialog) return;
        const focus = () => {
            const target = dialog.querySelector<HTMLElement>('[data-viewer-body]');
            target?.focus({ preventScroll: true });
            return Boolean(target);
        };
        if (focus()) return;
        const observer = new MutationObserver(() => {
            if (focus()) observer.disconnect();
        });
        observer.observe(dialog, { childList: true, subtree: true });
        const timer = window.setTimeout(() => observer.disconnect(), 120_000);
        return () => {
            observer.disconnect();
            window.clearTimeout(timer);
        };
    }, [armed]);
}

export function PreviewBody({
    node,
    onDownload,
    open,
    unasked = false,
}: {
    node: DriveNode;
    onDownload: (node: DriveNode) => void;
    unasked?: boolean;
    /* Where the bytes come from instead of the node's version: an entry of an archive. */
    open?: (signal: AbortSignal) => Promise<FileReader>;
}) {
    // An archive inside an archive is never opened in place (the archive view says so first).
    const kind = open && previewKind(node) === 'archive' ? 'none' : previewKind(node);
    const size = nodeSize(node) ?? 0;
    // The large-file card's choices, for this viewing only: the body is keyed by version.
    const [opened, setOpened] = useState(false);
    const [textWhole, setTextWhole] = useState(false);
    // Images, Office files and large tars wait behind the card, before any chunk or renderer loads.
    const cardKind =
        kind === 'image' || kind === 'office'
            ? kind
            : kind === 'archive' && archiveFormatOf(node.name, node.metadata?.mime) === 'tar'
              ? 'archive'
              : null;
    const stage = cardKind ? largeFileStage(cardKind, size) : 'fine';
    const held = stage === 'ceiling' || (stage === 'offer' && !opened);
    useFocusWhenShown(opened || textWhole);
    useTold(held);
    // An unknown type still gets a look: a small file that reads as text opens as text.
    const sniff = kind === 'none' && size <= PREVIEW_LIMITS.text && Boolean(node.currentVersion);
    // What this device remembers of the version, looked up once, when the body opens. Looked up
    // on every render, it turned up as soon as the read below stored it, so the next render (a
    // refetched listing, a window focus) swapped what was showing for the remembered copy, and
    // undid Colour anyway or Expand all, even the first click right after opening.
    const [recalled] = useState(() =>
        node.currentVersion ? recallPreview(node.currentVersion.id) : null,
    );
    // Asked for the whole of a text remembered in part: read it again. And one this kind can't show
    // (the file renamed since: a zip's bytes, now a .png) is read afresh, never waited on.
    const usable =
        recalled?.kind === 'image'
            ? kind === 'image'
            : recalled?.kind === 'text'
              ? kind === 'text' || kind === 'markdown' || sniff
              : recalled?.kind === 'document'
                ? kind === 'pdf' || kind === 'office'
                : recalled?.kind === 'media'
                  ? kind === 'video' || kind === 'audio'
                  : false;
    const remembered =
        !usable || (textWhole && recalled?.kind === 'text' && recalled.truncated) ? null : recalled;
    const { reader, error } = useReader(
        node,
        (kind !== 'none' || sniff) && kind !== 'archive' && !held && remembered === null,
        kind === 'image' || kind === 'office' || kind === 'text' || kind === 'markdown' || sniff,
        open,
    );
    // Only for the file itself, as listed: an archive's entry has no thumbnail of its own.
    const standsIn =
        !open && !held && (kind === 'image' || (kind === 'pdf' && remembered === null));
    const standIn = useStandIn(standsIn ? node : null, kind === 'pdf' ? 'pdf' : 'image');
    // A file of no known kind shown as text from memory: the viewer's own file (not an archive's entry) offers Edit.
    const reportText = useContext(SniffedText);
    const shownAsText = sniff && !open && remembered?.kind === 'text';
    const versionId = node.currentVersion?.id ?? null;
    useEffect(() => {
        if (shownAsText && versionId) reportText?.(versionId);
    }, [shownAsText, versionId, reportText]);
    const download = () => onDownload(node);
    const textLimit = textWhole ? TEXT_CEILING : PREVIEW_LIMITS.text;
    const loadWhole = () => setTextWhole(true);
    if (kind === 'none' && !sniff) return <NoPreview node={node} onDownload={download} />;
    if (kind === 'archive' && !held)
        return (
            <Late from={archiveView}>
                {({ ArchiveView }) => (
                    <ArchiveView node={node} onDownload={download} unasked={unasked} />
                )}
            </Late>
        );
    if (held && cardKind)
        return (
            <LargeFile
                kind={cardKind}
                size={size}
                stage={stage}
                icon={<FileMark node={node} size="large" />}
                onContinue={() => setOpened(true)}
                onDownload={download}
            />
        );
    if (error) return <Failed message={error} onDownload={download} />;
    if (remembered?.kind === 'image')
        return (
            <ImageFrame
                url={remembered.url}
                standIn={standIn}
                node={node}
                large={opened}
                onDownload={download}
            />
        );
    if (remembered?.kind === 'text')
        return (
            <TextFrame
                node={node}
                kind={kind === 'markdown' ? 'markdown' : 'text'}
                text={remembered.text}
                truncated={remembered.truncated}
                onWhole={loadWhole}
            />
        );
    if (remembered?.kind === 'document' && (kind === 'pdf' || kind === 'office'))
        return kind === 'pdf' ? (
            <Late from={pdfViewer}>
                {({ PdfViewer }) => (
                    <PdfViewer
                        source={remembered.data}
                        standIn={null}
                        versionId={null}
                        name={node.name}
                        onDownload={download}
                    />
                )}
            </Late>
        ) : (
            <Late from={officeViewer}>
                {({ OfficeViewer }) => (
                    <OfficeViewer
                        source={remembered.data}
                        versionId={null}
                        kind={officeKind(node.name, node.metadata?.mime ?? null)!}
                        name={node.name}
                        onDownload={download}
                    />
                )}
            </Late>
        );
    if (remembered?.kind === 'media' && (kind === 'video' || kind === 'audio'))
        return <MediaFrame url={remembered.url} kind={kind} />;
    // A photo and a PDF have their stand-in to show before there is a reader.
    if (kind === 'image')
        return (
            <ImagePreview
                reader={reader}
                standIn={standIn}
                node={node}
                limit={opened ? imageCeiling() : PREVIEW_LIMITS.image}
                onDownload={download}
            />
        );
    if (kind === 'pdf')
        return (
            <Late from={pdfViewer}>
                {({ PdfViewer }) => (
                    <PdfViewer
                        source={reader}
                        standIn={standIn}
                        versionId={node.currentVersion?.id ?? null}
                        name={node.name}
                        onDownload={download}
                    />
                )}
            </Late>
        );
    if (!reader) return <Opening />;
    switch (kind) {
        case 'text':
        case 'markdown':
            return (
                <TextPreview
                    // A new limit reads afresh, with its own progress, rather than leaving the part on screen.
                    key={textLimit}
                    reader={reader}
                    node={node}
                    kind={kind}
                    limit={textLimit}
                    onWhole={loadWhole}
                    onDownload={download}
                />
            );
        case 'none':
            return (
                <TextPreview
                    reader={reader}
                    node={node}
                    kind="sniff"
                    limit={PREVIEW_LIMITS.text}
                    onWhole={loadWhole}
                    onDownload={download}
                    onText={open || !versionId ? undefined : () => reportText?.(versionId)}
                />
            );
        case 'office':
            return (
                <Late from={officeViewer}>
                    {({ OfficeViewer }) => (
                        <OfficeViewer
                            source={reader}
                            versionId={node.currentVersion?.id ?? null}
                            kind={officeKind(node.name, node.metadata?.mime ?? null)!}
                            name={node.name}
                            limit={opened ? OFFICE_CEILING : OFFICE_LIMIT}
                            onDownload={download}
                        />
                    )}
                </Late>
            );
        case 'video':
        case 'audio':
            return <MediaPreview reader={reader} node={node} kind={kind} onDownload={download} />;
    }
}

/* Couldn't be read: the reason the reader gave, and Download to try elsewhere. */
function Failed({ message, onDownload }: { message: string; onDownload: () => void }) {
    useTold();
    return (
        <Notice
            icon={
                <FileQuestionIcon
                    className="size-8 text-muted-foreground"
                    strokeWidth={1.6}
                    aria-hidden="true"
                />
            }
            title={viewerWords.broken}
            text={message}
            onDownload={onDownload}
        />
    );
}

function NoPreview({ node, onDownload }: { node: DriveNode; onDownload: () => void }) {
    useTold();
    return (
        <Notice
            icon={<FileMark node={node} size="large" />}
            title={viewerWords.noPreview}
            text={`${node.name} · ${formatBytes(nodeSize(node))}`}
            onDownload={onDownload}
        />
    );
}

function TooLarge({ node, onDownload }: { node: DriveNode; onDownload: () => void }) {
    useTold();
    return (
        <Notice
            icon={<FileMark node={node} size="large" />}
            title={viewerWords.tooLarge(nodeSize(node) ?? 0)}
            onDownload={onDownload}
        />
    );
}

const readFailure = (cause: unknown) =>
    cause instanceof Error ? cause.message : 'The file could not be read.';

/*
 * Decrypts the image to a blob URL and remembers it for the session; SVG goes
 * through <img>, never inline. The cache owns the URL and revokes it on eviction.
 */
function ImagePreview({
    reader,
    standIn,
    node,
    limit,
    onDownload,
}: {
    /* Null until the file is being read. */
    reader: FileReader | null;
    /* Shown in the picture's place until it comes; undefined for the moment that isn't known. */
    standIn: StandIn | null | undefined;
    node: DriveNode;
    /* How much may be read: the usual limit, or the ceiling once the person chose Open anyway. */
    limit: number;
    onDownload: () => void;
}) {
    const mime = servedMime(node, 'image');
    const versionId = node.currentVersion?.id ?? null;
    const [progress, setProgress] = useState<ReadProgress | null>(null);
    const [state, setState] = useState<{ url: string | null; error: string | null }>({
        url: null,
        error: null,
    });
    useEffect(() => {
        if (!reader) return;
        let active = true;
        // Set when the cache didn't keep the URL (an image past the usual limit): this view owns it then.
        let release: (() => void) | null = null;
        readAll(reader, limit, (value) => active && setProgress(value))
            .then(({ bytes }) => {
                if (!active) return;
                const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
                const kept = versionId
                    ? rememberPreview(versionId, { kind: 'image', url, bytes: bytes.byteLength })
                    : false;
                if (!kept) release = holdUrl(url);
                setState({ url, error: null });
            })
            .catch((cause: unknown) => {
                if (active) setState({ url: null, error: readFailure(cause) });
            });
        return () => {
            active = false;
            release?.();
            // What came of an earlier read goes with it.
            setState({ url: null, error: null });
            setProgress(null);
        };
    }, [reader, mime, versionId, limit]);
    const [misplaced, setMisplaced] = useState(false);
    if (state.error) return <Failed message={state.error} onDownload={onDownload} />;
    if (!state.url && standIn === undefined) return <div className="min-h-0 flex-1" />;
    if (!state.url && (!standIn || misplaced))
        return <Opening name={node.name} progress={progress} />;
    return (
        <ImageFrame
            url={state.url}
            standIn={misplaced ? null : standIn}
            onMisplaced={() => setMisplaced(true)}
            opening={<Opening name={node.name} progress={progress} />}
            progress={progress}
            node={node}
            large={limit > PREVIEW_LIMITS.image}
            onDownload={onDownload}
        />
    );
}

/*
 * The picture; one the browser can't decode (damaged, or too big for this device) says so. What stood
 * in its place (the thumbnail, or the spinner) lies over it until it is decoded: taken away at its load,
 * which comes sooner, or before the picture under it was whole, the empty window showed through.
 */
function ImageFrame({
    url,
    standIn = null,
    onMisplaced,
    opening,
    progress = null,
    node,
    large = false,
    onDownload,
}: {
    /* Null while only the stand-in is here. */
    url: string | null;
    standIn?: StandIn | null;
    /* The stand-in's place can't be told in this window: the caller goes back to its spinner. */
    onMisplaced?: () => void;
    /* What showed before the picture came, where there is no stand-in. */
    opening?: ReactNode;
    progress?: ReadProgress | null;
    node: DriveNode;
    /* Opened past the usual limit, where a failed decode most likely means too big for this device. */
    large?: boolean;
    onDownload?: () => void;
}) {
    const [broken, setBroken] = useState(false);
    // One remembered from before is most times still at hand: nothing need stand in its place.
    const [drawn, setDrawn] = useState(() => url !== null && atHand(url) !== null);
    useTold(drawn || broken);
    if (broken)
        return (
            <Notice
                icon={<FileMark node={node} size="large" />}
                title={viewerWords.broken}
                text={large ? tooBigToDecode : viewerWords.brokenText}
                onDownload={onDownload}
            />
        );
    return (
        <div
            // The file itself, for focus and for tests: not while only its thumbnail shows.
            data-viewer-body={url ? true : undefined}
            tabIndex={-1}
            className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-4 outline-none sm:p-6"
        >
            {url && (
                <img
                    src={url}
                    alt={node.name}
                    // Drawn in one go with the rest of the window, never a frame after it.
                    decoding="sync"
                    onLoad={({ currentTarget }) => {
                        const done = () => setDrawn(true);
                        // Refused for a picture that is too large to decode ahead, and drawn all the same.
                        currentTarget.decode().then(done, done);
                    }}
                    onError={() => setBroken(true)}
                    className="max-h-full max-w-full rounded-sm object-contain"
                />
            )}
            {standIn ? (
                <StandInPicture standIn={standIn} gone={drawn} onMisplaced={onMisplaced} />
            ) : (
                opening && !drawn && <div className="absolute inset-0 flex">{opening}</div>
            )}
            {/* Over the stand-in, which may fill the window. */}
            {!url && <StandInProgress progress={progress} />}
        </div>
    );
}

/*
 * The thumbnail exactly where the picture will be: in the middle of the same space, as large as the
 * picture there and no larger than its own size. Where the picture may turn out smaller than this window
 * has room for, its place isn't known, and nothing is drawn. It fades off the picture once that is drawn.
 */
function StandInPicture({
    standIn,
    gone,
    onMisplaced,
}: {
    standIn: StandIn;
    gone: boolean;
    onMisplaced?: () => void;
}) {
    const space = useRef<HTMLDivElement>(null);
    const [placed, setPlaced] = useState(!standIn.atLeast);
    const { url, width, height, atLeast } = standIn;
    const shape = width / height;
    useLayoutEffect(() => {
        const { clientWidth, clientHeight } = space.current!;
        if (!atLeast || Math.min(clientWidth, clientHeight * shape) <= width) setPlaced(true);
        else onMisplaced?.();
        // Asked once: a window made larger while the picture loads isn't worth a second look.
        // oxlint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    const own = atLeast ? '' : `, ${width}px`;
    return (
        <div
            ref={space}
            aria-hidden="true"
            className={cn(
                'pointer-events-none absolute inset-4 [container-type:size] flex items-center justify-center transition-opacity duration-150 ease-out motion-reduce:transition-none sm:inset-6',
                gone && 'opacity-0',
            )}
        >
            {placed && (
                <div
                    data-stand-in
                    className="shrink-0 rounded-sm bg-size-[100%_100%]"
                    style={{
                        backgroundImage: `url("${url}")`,
                        aspectRatio: shape,
                        width: `min(100cqw, ${shape * 100}cqh${own})`,
                    }}
                />
            )}
        </div>
    );
}

/* A large file still on its way says so in the corner once it has taken a while; otherwise only a screen reader is told. */
function StandInProgress({ progress }: { progress: ReadProgress | null }) {
    const [slow, setSlow] = useState(false);
    useEffect(() => {
        const timer = setTimeout(() => setSlow(true), 1500);
        return () => clearTimeout(timer);
    }, []);
    return (
        <output aria-label="Opening">
            {slow && progress && progress.total >= RING_FROM && (
                <span className="absolute right-4 bottom-4 rounded-full bg-card p-1.5 shadow-sm">
                    <Ring value={progress.done / progress.total} size={28} />
                </span>
            )}
        </output>
    );
}

/*
 * Text of every kind. Markdown renders from its syntax tree; code highlights
 * once its grammar has loaded, plain text until then; a file of unknown type is
 * read first and shown only if its bytes look like text.
 */
function TextPreview({
    reader,
    node,
    kind,
    limit,
    onWhole,
    onDownload,
    onText,
}: {
    reader: FileReader;
    node: DriveNode;
    kind: 'text' | 'markdown' | 'sniff';
    /* Read and found to be text (a sniffed file): the viewer offers Edit for it. */
    onText?: () => void;
    /* How much is read: the first 8 MB, or up to the ceiling once the person asked for it all. */
    limit: number;
    onWhole: () => void;
    onDownload: () => void;
}) {
    const versionId = node.currentVersion?.id ?? null;
    const [progress, setProgress] = useState<ReadProgress | null>(null);
    const [state, setState] = useState<
        { text: string; truncated: boolean; binary: false } | { binary: true } | null
    >(null);
    const [error, setError] = useState<string | null>(null);
    /* A file recorded as video but shown as text (a .ts file) may really be a video. */
    const unsure =
        kind === 'sniff' || (node.metadata?.mime ?? '').toLowerCase().startsWith('video/');
    const textShown = useRef(onText);
    useEffect(() => {
        textShown.current = onText;
    });
    useEffect(() => {
        let active = true;
        readAll(reader, limit, (value) => active && setProgress(value))
            .then(({ bytes, truncated }) => {
                if (!active) return;
                // UTF-16 with a byte order mark reads as itself; anything else as UTF-8.
                const text = viewText(bytes);
                // A zero character is never text, whatever the name says.
                if (text.includes('\0') || (unsure && !looksLikeText(bytes))) {
                    setState({ binary: true });
                    setError(null);
                    return;
                }
                if (versionId)
                    rememberPreview(versionId, {
                        kind: 'text',
                        text,
                        truncated,
                        bytes: bytes.byteLength,
                    });
                setState({ text, truncated, binary: false });
                setError(null);
                textShown.current?.();
            })
            .catch((cause: unknown) => {
                if (active) setError(readFailure(cause));
            });
        return () => {
            active = false;
        };
    }, [reader, unsure, versionId, limit]);
    if (error) return <Failed message={error} onDownload={onDownload} />;
    if (!state) return <Opening name={node.name} progress={progress} />;
    if (state.binary) return <NoPreview node={node} onDownload={onDownload} />;
    return (
        <TextFrame
            node={node}
            kind={kind === 'markdown' ? 'markdown' : 'text'}
            text={state.text}
            truncated={state.truncated}
            onWhole={onWhole}
        />
    );
}

/* The text itself; Markdown offers Formatted | Source in the header. */
function TextFrame({
    node,
    kind,
    text,
    truncated,
    onWhole,
}: {
    node: DriveNode;
    kind: 'text' | 'markdown';
    text: string;
    truncated: boolean;
    /* Loads the whole of a file shown in part. */
    onWhole: () => void;
}) {
    // Markdown renders from its tree on the page, so only up to the usual limit; a larger
    // file loaded whole shows as its source.
    const formattable = kind === 'markdown' && !truncated && text.length <= PREVIEW_LIMITS.text;
    const source = useSourceSwitch(formattable);
    const rendered = formattable && !source;
    const size = nodeSize(node) ?? 0;
    const stage = truncated ? largeFileStage('text', size) : 'fine';
    const language = kind === 'markdown' ? 'markdown' : languageFor(node.name);
    if (!text.trim())
        return <Notice icon={<FileMark node={node} size="large" />} title={viewerWords.nothing} />;
    // Over 8 MB (a file loaded whole) JSON shows as plain code: no worker, no layout, no tree.
    if (
        kind === 'text' &&
        !truncated &&
        text.length <= PREVIEW_LIMITS.text &&
        isJsonFile(node.name, node.metadata?.mime)
    )
        return (
            <Late from={jsonView}>
                {({ JsonView }) => <JsonView text={text} name={node.name} />}
            </Late>
        );
    return (
        // No empty sheet while the code is fetched: the spinner stays in the middle until there is text.
        <Late from={richText}>
            {({ CodeView, MarkdownView }) => (
                // A document is a sheet lying on the desk, at reading width; long lines scroll inside it.
                <div
                    data-viewer-body
                    tabIndex={-1}
                    className="min-h-0 flex-1 overflow-auto px-3 py-4 outline-none sm:px-6 sm:py-8"
                >
                    <div className="sheet mx-auto flex w-full max-w-4xl min-w-0 flex-col">
                        {stage !== 'fine' && (
                            <LargeFileBar
                                kind="text"
                                size={size}
                                stage={stage}
                                onContinue={onWhole}
                            />
                        )}
                        {rendered ? (
                            <MarkdownView text={text} />
                        ) : (
                            // One bar at a time: shown in part, the text says so, not its colouring.
                            <CodeView text={text} language={language} quiet={stage !== 'fine'} />
                        )}
                        {/* A file of unknown size can still stop at the limit; there is no card to offer then. */}
                        {truncated && stage === 'fine' && (
                            <p className="border-t border-rule px-6 py-3 text-[13px] text-muted-foreground">
                                Showing the first {formatBytes(PREVIEW_LIMITS.text)}. Download it
                                for the rest.
                            </p>
                        )}
                    </div>
                </div>
            )}
        </Late>
    );
}

/*
 * A short clip is decrypted whole to a blob URL and remembered for the session,
 * like an image. Longer media plays from the download worker's player page,
 * which asks this page for ranges as it seeks; without the worker, a blob under
 * the larger limit, else the too-large card.
 */
function MediaPreview({
    reader,
    node,
    kind,
    onDownload,
}: {
    reader: FileReader;
    node: DriveNode;
    kind: 'video' | 'audio';
    onDownload: () => void;
}) {
    const mime = servedMime(node, kind);
    const versionId = node.currentVersion?.id ?? null;
    const [progress, setProgress] = useState<ReadProgress | null>(null);
    const [source, setSource] = useState<
        { via: 'worker' | 'blob'; url: string } | { via: 'none' } | null
    >(null);
    const [error, setError] = useState<string | null>(null);
    const unjudged = useContext(Unjudged);
    useEffect(() => {
        let active = true;
        let release: (() => void) | null = null;
        let releaseBlob: (() => void) | null = null;
        const report = (value: ReadProgress) => active && setProgress(value);
        const show = (next: typeof source) => {
            setSource(next);
            setError(null);
        };
        void (async () => {
            try {
                if (reader.size <= PREVIEW_LIMITS.media) {
                    const { bytes } = await readAll(reader, PREVIEW_LIMITS.media, report);
                    if (!active) return;
                    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
                    // The cache owns a URL it kept and revokes it on eviction; this view owns the rest.
                    const kept = versionId
                        ? rememberPreview(versionId, {
                              kind: 'media',
                              url,
                              bytes: bytes.byteLength,
                          })
                        : false;
                    if (!kept) releaseBlob = holdUrl(url);
                    show({ via: 'blob', url });
                    return;
                }
                const served = await serveMedia(reader, { name: node.name, mime, kind });
                if (!active) {
                    served?.release();
                    return;
                }
                if (served) {
                    release = served.release;
                    show({ via: 'worker', url: served.url });
                    return;
                }
                if (reader.size > PREVIEW_LIMITS.mediaBlob) {
                    show({ via: 'none' });
                    return;
                }
                const { bytes } = await readAll(reader, PREVIEW_LIMITS.mediaBlob, report);
                if (!active) return;
                const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
                releaseBlob = holdUrl(url);
                show({ via: 'blob', url });
            } catch (cause) {
                if (active) setError(readFailure(cause));
            }
        })();
        return () => {
            active = false;
            release?.();
            releaseBlob?.();
        };
    }, [reader, node.name, mime, kind, versionId]);
    if (error) return <Failed message={error} onDownload={onDownload} />;
    if (!source || unjudged) return <Opening name={node.name} progress={progress} />;
    if (source.via === 'none') return <TooLarge node={node} onDownload={onDownload} />;
    if (source.via === 'worker')
        return (
            <iframe
                title={node.name}
                src={source.url}
                className="min-h-0 flex-1 border-0 bg-black"
                allow="autoplay; fullscreen"
            />
        );
    return <MediaFrame url={source.url} kind={kind} />;
}

function MediaFrame({ url, kind }: { url: string; kind: 'video' | 'audio' }) {
    if (useContext(Unjudged)) return <Opening />;
    return (
        <div
            className={cn(
                'flex min-h-0 flex-1 items-center justify-center p-4',
                kind === 'video' && 'bg-black',
            )}
        >
            {kind === 'audio' ? (
                // oxlint-disable-next-line jsx-a11y/media-has-caption -- a person's own file carries no caption track
                <audio controls autoPlay src={url} className="w-full max-w-2xl" />
            ) : (
                // oxlint-disable-next-line jsx-a11y/media-has-caption -- a person's own file carries no caption track
                <video controls autoPlay playsInline src={url} className="max-h-full max-w-full" />
            )}
        </div>
    );
}
