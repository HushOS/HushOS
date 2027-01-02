import type { DriveNode } from '@hushos/drive/client';
import type { FileReader } from '@hushos/drive/downloads';
import { useFormatForDisplay, useHotkey, useHotkeys } from '@tanstack/react-hotkeys';
import { useQueryClient } from '@tanstack/react-query';
import { useBlocker } from '@tanstack/react-router';
import { SaveIcon, Trash2Icon } from 'lucide-react';
import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactNode,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import { openStorageFull } from '@/components/drive/dialogs/storage-full-dialog';
import { ImageEditorMore } from '@/components/drive/viewers/image-editor-more';
import {
    ColourButton,
    MarkContextMenu,
    MarkMenu,
    markWords,
    SizeButton,
} from '@/components/drive/viewers/image-mark-options';
import { CropBar, useShift } from '@/components/drive/viewers/image-crop';
import { ImageStage, type StageTool as Tool } from '@/components/drive/viewers/image-stage';
import {
    ImageTools,
    toolWords,
    useRoomForTools,
    type ToolAct,
} from '@/components/drive/viewers/image-tools';
import { useDrive } from '@/components/drive/drive-shell';
import { Notice, Opening } from '@/components/drive/viewers/viewer-parts';
import { toast } from '@/components/ui/toast';
import { Spinner } from '@/components/shared/motion';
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
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { deviceSession, sessionNow } from '@/lib/account/device-session';
import { unlockedNow } from '@/lib/auth/auth-view';
import { sessionKeys } from '@/lib/auth/session';
import { clientFor, invalidateFolders, nodeSize, driveClient } from '@/lib/drive/drive';
import { placeTakesWrites } from '@/lib/drive/queued-writes';
import { saveFailure } from '@/lib/editor/save-failure';
import type { EditorRead } from '@/lib/editor/editor-marks';
import { keepsDrive, useUnmounted } from '@/lib/editor/leave-guard';
import { checkSources, notSavedToMine, SAVE_TO_MINE, useSavePlace } from '@/lib/editor/save-place';
import { SaveRefused, startSaveRun } from '@/lib/drive/runs/save-runs';
import {
    openedTarget,
    saveCopy,
    savedTarget,
    saveVersion,
    sessionSave,
    sessionSaved,
    type EditTarget,
    type StartRun,
} from '@/lib/editor/text-save';
import { Deciding, orUnknown } from '@/lib/images/deciding';
import { handOver, type KeptEdit, type SaveNews, type Stale } from '@/lib/images/edit-hand-over';
import { IMAGE_EDIT_MAX_BYTES } from '@/lib/images/editable';
import {
    changeList,
    listFits,
    redoList,
    replaced,
    startHistory,
    stillSelected,
    undoList,
    type EditHistory,
} from '@/lib/images/edit-history';
import {
    dragCrop,
    grabCrop,
    pickCrop,
    releaseCrop,
    shiftCrop,
    startCrop,
    swapCrop,
    typeCrop,
    type Crop,
} from '@/lib/images/edit-crop';
import {
    copyMark,
    isMark,
    joined,
    markPlace,
    markSizes,
    nudgeMark,
    reorderMark,
    sameOps,
    turnMark,
    upright,
    type Mark,
    type MarkMap,
    type MarkOrder,
} from '@/lib/images/edit-marks';
import {
    EDIT_MAX_OPERATIONS,
    editSize,
    heldText,
    type EditOp,
    type Size,
} from '@/lib/images/edit-ops';
import { IMAGE_EDIT_WORDS, openImage, renderImage, type Running } from '@/lib/images/edit-run';
import {
    behind,
    attemptOf,
    copyAfterStale,
    newFileName,
    knownOpened,
    knownSaved,
    nextStep,
    purgeEarlierVersions,
    savedApart,
    shownBy,
    UNREAD,
    savePlan,
    type Known,
    type SavePlan,
    type Shown,
    type StaleAttempt,
    whoCouldHaveIt,
    type SaveQuestion,
    type WhoCanOpen,
} from '@/lib/images/edit-save';
import { mayReplaceOriginal } from '@/lib/images/clean-plan';
import { cropOffset, snapCrop, textInk, textWidth } from '@/lib/images/edit-screen';
import type { ConvertFormat } from '@/lib/images/limits';
import type { EditOpenSummary } from '@/lib/images/protocol';
import { audienceNow } from '@/lib/images/who-can-open';
import { holdPageWhile } from '@/lib/platform/leave-guard';
import { openReader, readAll, type ReadProgress } from '@/lib/viewers/previews';
import type { EditGuard } from './text-editor';

/*
 * The image editor (docs/editing-design.md, section 2; editing milestone 3). The version opened is
 * read once into memory and handed to the image worker (lib/images/edit-run.ts), which makes the
 * screen's small sRGB copy; every crop, turn, flip, resize, redaction and mark is recorded as an
 * operation on the full-resolution image (lib/images/edit-ops.ts), played over that copy on screen
 * and, on save, rendered by the image module from the original (lib/images/edit-render.ts): one
 * pipeline, the conversion's. A save keeps the colour profile and the photo's details (its date,
 * camera and place, rebuilt by lib/images/details.ts), or the profile alone once Remove location and
 * camera details is on: off each time the editor opens, a change of its own, never part of Undo.
 *
 * Saving is the text editor's (lib/editor/text-save.ts): a new version in the same format, one per
 * editing session, with the stale choices; a HEIC or a motion photo is never written over, and its first
 * save is a new picture beside it; a redaction (or a shared photo's location) asks first, and its default is
 * a new file beside the original, with Replace and delete the original behind a confirmation that names
 * what is lost and who could have it (lib/images/edit-save.ts).
 *
 * No drafts: what an image edit is, is a list of operations on a version, and a sealed record of
 * where someone drew redaction boxes is the one thing such an edit means to leave nowhere. Leaving
 * with unsaved changes asks first, as the text editor does.
 *
 * Not in the post-unlock preload: this module comes with the first image Edit, and libvips's
 * WebAssembly with it (section 4).
 */

export const imageEditorWords = {
    ...IMAGE_EDIT_WORDS,
    save: 'Save',
    saving: 'Saving',
    saved: 'Saved',
    savedAs: (name: string) => `Saved as “${name}”`,
    heic: 'Saved as a new JPEG beside the original.',
    motion: 'Saved as a new picture. The original keeps its video.',
    failed: 'This file couldn’t be opened for editing.',
    movedAway: 'This file was moved or deleted.',
    tryAgain: 'Try again',
    cancel: 'Cancel',
    width: 'Width',
    height: 'Height',
    resizeTitle: 'Resize image',
    redactedTitle: 'Save the redacted image',
    redactedText:
        'A new version keeps the original in Versions, where anyone who can open the file sees it.',
    locationTitle: 'Save without the location',
    locationText:
        'A new version keeps the original in Versions, where anyone who can open the file sees it.',
    asNewFile: 'Save as a new file',
    replace: 'Replace and delete the original',
    confirmTitle: 'Delete the original for good?',
    confirmRedacted: 'The original and its earlier versions are deleted for good.',
    confirmLocation: 'The original and its earlier versions are deleted for good.',
    couldHaveIt: (who: string) => `${who} could already have opened or kept it.`,
    replaceButton: 'Replace and delete',
    purged: 'Saved. Earlier versions deleted.',
    purgeLeft: 'Saved, but earlier versions are still there. Delete them in Versions.',
    /* For whoever may not delete them there either. */
    purgeNotYours: 'Saved, but earlier versions are still there.',
    purgeLeftTitle: 'The original is still in this file’s history',
    purgeUnsupported: 'Saved, but earlier versions are still there. Delete them in Versions.',
    ok: 'OK',
    staleTitle: 'This file changed',
    staleText: 'Someone saved a newer version. Yours isn’t saved yet.',
    goneTitle: 'This file was moved or deleted',
    goneText: 'Your changes aren’t saved. Save them as a new file.',
    onTop: 'Save on top',
    copy: 'Save as a copy',
    theirs: 'Open theirs',
    theirsTitle: 'Discard your changes?',
    theirsText: 'The newer version opens. Your changes are lost.',
    discard: 'Discard changes',
    theirsGone: 'This file is no longer there.',
    finishing: 'Finishing your save, then closing',
    tooManyChanges: 'An edit holds 1,000 changes. Save it, then open the image again to go on.',
};

type Phase =
    | { kind: 'loading'; progress: ReadProgress | null }
    | { kind: 'failed'; message: string; retry: boolean }
    | { kind: 'editing' };

/* What the editor opened: the version's bytes (held in memory only), what the worker found, the screen's copy. */
type Opened = {
    /* The photo opened: its name for a new file's, and its id, for whether that is still the file written. */
    photo: KeptEdit['photo'];
    bytes: Uint8Array;
    summary: EditOpenSummary;
    bitmap: ImageBitmap;
};

/* What a save renders: the recorded operations, and whether the photo's details go. */
type Edit = { ops: readonly EditOp[]; removeDetails: boolean };
/* An opened image as it is: no operation, its details kept. */
const UNEDITED: Edit = { ops: [], removeDetails: false };

/* The arrow keys, and the way each moves the selected mark on the picture. */
const ARROWS: Record<string, readonly [number, number]> = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1],
};

type SessionToken = { opening: number; account: number };
type GuardRef = { readonly current: EditGuard };

const sessionEnding = () => unlockedNow() === null || !deviceSession.open();

function editFailure(error: unknown) {
    if (error instanceof Error && Object.values(IMAGE_EDIT_WORDS).includes(error.message))
        return error.message;
    return saveFailure(error);
}

/* What the next mark of each tool is drawn with: its colour, and how many times the usual size (markSizes). */
type Look = { colour: number; times: number };
const LOOKS: Record<Mark['op'], Look> = {
    redact: { colour: 0x000000, times: 1 },
    arrow: { colour: 0xe53935, times: 1 },
    box: { colour: 0xe53935, times: 1 },
    highlight: { colour: 0xffd60a, times: 1 },
    text: { colour: 0xe53935, times: 1 },
};

/* A text being typed on the picture: the list without it, its place there, and whether it was already one. */
type Typing = {
    op: Extract<EditOp, { op: 'text' }>;
    index: number;
    existing: boolean;
    map: MarkMap;
};

const sameEdit = (a: Edit, b: Edit) => a.removeDetails === b.removeDetails && sameOps(a.ops, b.ops);

/* The list with the text as typed so far in its place; none kept while it is blank. */
function withTyped(ops: readonly EditOp[], typing: Typing | null) {
    if (!typing) return ops;
    // Line breaks after the last word hold nothing, and a blank text is none at all.
    const text = typing.op.text.replace(/\n+$/, '');
    const op = text.trim() ? { ...typing.op, text } : null;
    if (typing.existing) return replaced(ops, typing.index, op);
    return op ? [...ops, op] : ops;
}

const MIME: Record<ConvertFormat, string> = {
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
};

export function ImageEditor({
    node,
    actions,
    guard,
    ended,
    read,
    resume = null,
    askDiscard,
    onTarget,
    onDirty,
    onLeave,
    onFinishing,
    onRead,
    onEscape,
}: {
    node: DriveNode;
    /* Unsaved changes to `node` another editor was taken away with: it goes on from them, unsaved as they were. */
    resume?: KeptEdit | null;
    actions: HTMLElement | null;
    guard: GuardRef;
    /* The file can't be changed any more (its share ended, or only shows it): Save makes a new file in the person's own files. */
    ended: boolean;
    /* The version the picture is, as the viewer's marks speak for it (editor-marks.ts). */
    read: EditorRead;
    askDiscard: () => Promise<boolean>;
    onTarget: (file: DriveNode) => void;
    onDirty: (dirty: boolean) => void;
    onLeave: () => void;
    onFinishing: (wait: () => Promise<boolean> | null) => void;
    onRead: (versionId: string | null, row?: DriveNode, contentUnknown?: boolean) => void;
    /* Escape while a tool is chosen leaves the tool, not the viewer: `leave` says whether it did. */
    onEscape: (leave: () => boolean) => void;
}) {
    const queryClient = useQueryClient();
    const format = useFormatForDisplay();
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    const leaving = useRef(onLeave);
    useEffect(() => {
        leaving.current = onLeave;
    });
    const [phase, setPhase] = useState<Phase>({ kind: 'loading', progress: null });
    const [loadFrom, setLoadFrom] = useState(node);
    const [attempt, setAttempt] = useState(0);
    const [opened, setOpened] = useState<Opened | null>(null);
    const opening = useRef(0);
    const target = useRef<EditTarget>(resume?.target ?? openedTarget(node));
    const own = useDrive();
    const { toMine, beside, copyFolder, copied, askShares } = useSavePlace(own, ended);
    /* The session this was opened in: a lock or a sign-out ends it for good. */
    const [stands] = useState(() => resume?.stands ?? sessionNow());
    const resuming = useRef(resume);

    /* The recorded operations with Undo and Redo, and the edit as last saved. */
    const [history, setHistory] = useState(resume?.history ?? startHistory);
    const historyNow = useRef<EditHistory>(history);
    /* The text being typed on the picture: part of what is shown, saved and guarded, not yet a step. */
    const [typing, setTyping] = useState<Typing | null>(null);
    const typingNow = useRef<Typing | null>(null);
    const composing = useRef(false);
    const [selected, setSelected] = useState<number | null>(null);
    const selectedNow = useRef<number | null>(null);
    const ops = useMemo(() => withTyped(history.ops, typing), [history, typing]);
    const [removeDetails, setRemoveDetails] = useState(resume?.removeDetails ?? false);
    const detailsNow = useRef(removeDetails);
    useLayoutEffect(() => {
        detailsNow.current = removeDetails;
    }, [removeDetails]);
    const [saved, setSaved] = useState(resume?.saved ?? UNEDITED);
    /* How many saves this session has made: the first of a HEIC or a motion photo makes a new file. */
    const [saveCount, setSaveCount] = useState(resume?.saveCount ?? 0);
    /* The versions of the file being written that this session knows, for what a save leaves behind it. */
    const known = useRef<Known>(resume?.known ?? knownOpened(null, UNREAD));
    const dirty = !sameEdit({ ops, removeDetails }, saved);
    const dirtyNow = useRef(false);
    useEffect(() => {
        dirtyNow.current = dirty;
        onDirty(dirty);
    }, [dirty, onDirty]);

    const [tool, setTool] = useState<Tool>('none');
    const toolNow = useRef<Tool>('none');
    useEffect(() => {
        toolNow.current = tool;
    }, [tool]);
    const applyCropNow = useRef(() => {});
    const [looks, setLooks] = useState(LOOKS);
    const [crop, setCrop] = useState<Crop | null>(null);
    const [resizing, setResizing] = useState<{ width: string; height: string } | null>(null);
    /* The editor's own part of the page, where the arrow keys, Delete and the rest act on the selected mark. */
    const root = useRef<HTMLDivElement>(null);
    const unit = useRef(1);
    const settleDrag = useRef(() => {});

    /* A save the editor before this one started, still on its way as this one took over. */
    const underWay = resume?.saving;
    const [saving, setSaving] = useState(Boolean(underWay));
    const savingNow = useRef(false);
    const pending = useRef<{ done: Promise<boolean>; settle: (landed: boolean) => void } | null>(
        null,
    );
    /* Who can open the file, being asked for a save: it counts as saving until it is answered or let go of. */
    const deciding = useRef(new Deciding());
    const [finishing, setFinishing] = useState(false);
    const [status, setStatus] = useState<string | null>(null);
    const [failure, setFailure] = useState<string | null>(null);
    /*
     * The question a save asks, and the exact edit it asks about: what is saved (and, for Replace
     * and delete, purged under) is that one, whatever happens on screen meanwhile.
     */
    const [question, setQuestion] = useState<Asked | null>(null);
    /* A Replace and delete whose save landed and whose purge didn't finish: said until acknowledged. */
    /* What the person is told when the original stays in the history; null while nothing is. */
    const [purgeNote, setPurgeNote] = useState<string | null>(null);
    /* Replace and delete the original, to confirm. */
    const [confirming, setConfirming] = useState<Asked | null>(null);
    /* Someone else's version is current: what was being saved, so Save on top saves the same (`saveOnTop`). */
    const [stale, setStale] = useState<Stale | null>(null);
    const [confirmTheirs, setConfirmTheirs] = useState(false);
    /*
     * Whether the edit is held: a save of it is asked about or on its way, or someone else's version is being
     * chosen over. Nothing changes it then, by hand, key or menu: what is asked is about it as it is.
     */
    const asking = question !== null || confirming !== null || stale !== null || confirmTheirs;
    const askingNow = useRef(false);
    useLayoutEffect(() => {
        askingNow.current = asking;
    }, [asking]);
    const closed = useCallback(() => savingNow.current || askingNow.current, []);
    /*
     * What a save found out, taken as this editor's own: as it goes, or all at once from the editor that
     * started it and went with its page meanwhile (`resume`).
     */
    const hear = useCallback(
        (news: SaveNews) => {
            if (news.target) target.current = news.target;
            if (news.known) known.current = news.known;
            if (news.writes) onTarget(news.writes);
            if (news.read) onRead(news.read.versionId, news.read.row);
            if (news.saved) {
                setSaved(news.saved);
                setSaveCount((count) => count + 1);
                // Told at once, not with the next drawing: a close that waited for this save asks right after.
                const ops = withTyped(historyNow.current.ops, typingNow.current);
                dirtyNow.current = !sameEdit(
                    { ops, removeDetails: detailsNow.current },
                    news.saved,
                );
                onDirty(dirtyNow.current);
            }
            if (news.status !== undefined) setStatus(news.status);
            if (news.failure !== undefined) setFailure(news.failure);
            if (news.purgeNote) setPurgeNote(news.purgeNote);
            if (news.stale) {
                askingNow.current = true;
                setStale(news.stale);
            }
        },
        [onTarget, onRead, onDirty],
    );
    /* All that the save under way found out so far. */
    const heard = useRef<SaveNews>({});
    const tell = useCallback(
        (news: SaveNews) => {
            heard.current = { ...heard.current, ...news };
            hear(news);
        },
        [hear],
    );
    const running = useRef<Running<unknown> | null>(null);

    const source: Size | null = useMemo(
        () => opened && { width: opened.summary.width, height: opened.summary.height },
        [opened],
    );
    const size = useMemo(() => source && editSize(source.width, source.height, ops), [source, ops]);

    /* An opening's own list: nothing recorded, typed or selected. */
    const startOver = useCallback(() => {
        historyNow.current = startHistory;
        setHistory(startHistory);
        typingNow.current = null;
        setTyping(null);
        selectedNow.current = null;
        selectedNow.current = null;
        setSelected(null);
        setRemoveDetails(false);
        setSaved(UNEDITED);
    }, []);

    // Read the version afresh, into memory, and open it in the image worker.
    useEffect(() => {
        let active = true;
        let reader: FileReader | null = null;
        let run: Running<unknown> | null = null;
        let bitmap: ImageBitmap | null = null;
        const account = deviceSession.generation();
        const still = () => active && deviceSession.generation() === account;
        const show = async (bytes: Uint8Array, name: string) => {
            const opening = openImage(bytes, name);
            run = opening;
            const { summary, preview, mime } = await opening.result;
            if (!still()) return null;
            bitmap = await createImageBitmap(new Blob([preview as BlobPart], { type: mime }));
            if (still()) return { summary, bitmap };
            bitmap.close();
            return null;
        };
        const failed = (error: unknown) => {
            if (!still()) return;
            const message =
                error instanceof Error && Object.values(IMAGE_EDIT_WORDS).includes(error.message)
                    ? error.message
                    : imageEditorWords.failed;
            setPhase({ kind: 'failed', message, retry: message === imageEditorWords.failed });
        };
        const kept = resuming.current;
        if (kept) {
            // The picture as it was opened, and all that was done to it is here already (above).
            void show(kept.bytes, kept.photo.name).then((shown) => {
                if (!shown || !kept.stands()) return;
                setOpened({ photo: kept.photo, bytes: kept.bytes, ...shown });
                setPhase({ kind: 'editing' });
            }, failed);
            return () => {
                active = false;
                run?.cancel();
            };
        }
        void (async () => {
            const listed = await beside(loadFrom).catch(() => null);
            if (!still()) return;
            if (!listed?.file) {
                setPhase({
                    kind: 'failed',
                    message: listed ? imageEditorWords.movedAway : imageEditorWords.failed,
                    retry: !listed,
                });
                return;
            }
            const file = listed.file;
            if (file !== loadFrom) onTarget(file);
            if ((nodeSize(file) ?? 0) > IMAGE_EDIT_MAX_BYTES) {
                setPhase({ kind: 'failed', message: imageEditorWords.tooLarge, retry: false });
                return;
            }
            try {
                reader = openReader(file, true, true);
                const { bytes } = await readAll(
                    reader,
                    IMAGE_EDIT_MAX_BYTES + 1,
                    (progress) => still() && setPhase({ kind: 'loading', progress }),
                );
                void reader.close();
                reader = null;
                if (!still()) return;
                if (bytes.byteLength > IMAGE_EDIT_MAX_BYTES) {
                    setPhase({ kind: 'failed', message: imageEditorWords.tooLarge, retry: false });
                    return;
                }
                const shown = await show(bytes, file.name);
                if (!shown) return;
                const { summary } = shown;
                target.current = openedTarget(file);
                onRead(file.currentVersion?.id ?? null, file);
                setOpened({ photo: { id: file.id, name: file.name }, bytes, ...shown });
                startOver();
                setSaveCount(0);
                known.current = knownOpened(file.currentVersion?.id ?? null, {
                    ops: [],
                    location: summary.location,
                });
                setPhase({ kind: 'editing' });
            } catch (error) {
                failed(error);
            }
        })();
        return () => {
            active = false;
            run?.cancel();
            void reader?.close();
            bitmap = null;
        };
    }, [loadFrom, attempt, beside, onTarget, onRead, startOver]);

    // The screen's copy goes with the editor (or the next opening).
    useEffect(() => () => opened?.bitmap.close(), [opened]);

    const token = useCallback(
        (): SessionToken => ({ opening: opening.current, account: deviceSession.generation() }),
        [],
    );
    /*
     * A save that goes on though its editor's page is gone: for the editor that took it up (`editor`), or a
     * copy into the person's own files for nobody (`alone`), which lands quietly and says so if it fails. Only
     * as long as the session it began in stands. A lock ends that for good, though the same person unlocks
     * again.
     */
    const carriedOn = useRef<'editor' | 'alone' | null>(null);
    const live = useCallback(
        (taken: SessionToken) =>
            (mounted.current || (carriedOn.current !== null && stands())) &&
            !guard.current.discarded &&
            !sessionEnding() &&
            deviceSession.generation() === taken.account &&
            opening.current === taken.opening,
        [guard, stands],
    );

    // Leaving with unsaved changes asks; a save on its way is waited for.
    useEffect(
        () => holdPageWhile(() => dirtyNow.current && !guard.current.discarded && !sessionEnding()),
        [guard],
    );
    const holdForSave = useCallback(() => {
        let settle: (landed: boolean) => void = () => {};
        const done = new Promise<boolean>((resolve) => {
            settle = resolve;
        });
        pending.current = { done, settle };
        heard.current = {};
        savingNow.current = true;
    }, []);
    /* The save under way makes a new file in the person's own files. */
    const intoMine = useRef(false);
    const beginSaving = useCallback(
        (mine = false) => {
            holdForSave();
            intoMine.current = mine;
            setSaving(true);
        },
        [holdForSave],
    );
    const endSaving = useCallback((landed: boolean) => {
        const was = pending.current;
        pending.current = null;
        savingNow.current = false;
        running.current = null;
        if (mounted.current) setSaving(false);
        was?.settle(landed);
    }, []);
    // This one stands in it until it is settled, then goes on from what came of it.
    useLayoutEffect(() => {
        if (!underWay) return;
        let here = true;
        holdForSave();
        void underWay.then(({ landed, news }) => {
            if (!here || !stands()) return;
            hear(news);
            endSaving(landed);
        });
        return () => {
            here = false;
        };
    }, [underWay, stands, hear, holdForSave, endSaving]);

    /*
     * The page gone from under the editor (never a close, which asks): what isn't saved, once it is an edit
     * of a file of their own, is handed to the shell, which opens the editor again over that file. A first
     * copy into their own files still on its way goes on without one.
     */
    const leftOpen = useRef(() => {});
    useLayoutEffect(() => {
        leftOpen.current = () => {
            // One the shell opened goes with the shell alone: nobody is there to take it then.
            if (resume) return;
            // Who can open the file was still being asked: nothing is on its way. A copy into their own files
            // asks only for its name, and nothing of the person.
            if (!intoMine.current && deciding.current.letGo()) endSaving(false);
            const running = pending.current?.done;
            if (!opened || (!dirtyNow.current && !running)) return;
            if (guard.current.discarded || sessionEnding()) return;
            const handed = handOver(
                {
                    bytes: opened.bytes,
                    photo: opened.photo,
                    target: target.current,
                    // A text being typed is part of the edit, as it is for a save.
                    history: changeList(
                        historyNow.current,
                        withTyped(historyNow.current.ops, typingNow.current),
                    ),
                    removeDetails,
                    saved,
                    saveCount,
                    known: known.current,
                    read,
                    saving: running?.then((landed) => ({ landed, news: heard.current })) ?? null,
                    stands,
                },
                own.workspaceId,
            );
            if (handed) carriedOn.current = 'editor';
            else if (running && intoMine.current) carriedOn.current = 'alone';
        };
    });
    useEffect(() => () => leftOpen.current(), []);
    /*
     * What a close waits for: a save on its way. One still asking who can open the file is let go of
     * instead, so nothing lands behind the question about the changes.
     */
    const waitForSave = useCallback(() => {
        if (deciding.current.letGo()) endSaving(false);
        const was = pending.current;
        if (!was) return null;
        setFinishing(true);
        return was.done.finally(() => {
            if (mounted.current) setFinishing(false);
        });
    }, [endSaving]);
    useEffect(() => {
        onFinishing(waitForSave);
    }, [onFinishing, waitForSave]);
    // Closing mid-render stops the render: nothing it made is kept (the upload path cleans up its own).
    useEffect(
        () => () => {
            if (!carriedOn.current) running.current?.cancel();
        },
        [],
    );

    const unmounted = useUnmounted();
    const blocker = useBlocker({
        shouldBlockFn: ({ action, next }) => {
            // Taken up after its page went, it stands over whatever page of Drive comes: one moving on by
            // itself (REPLACE) neither asks nor ends it. Back does, and so does any page outside Drive.
            if (unmounted.current || (resume && action === 'REPLACE' && keepsDrive(next)))
                return false;
            if (
                (!dirtyNow.current && !savingNow.current) ||
                guard.current.discarded ||
                sessionEnding()
            ) {
                leaving.current();
                return false;
            }
            return true;
        },
        withResolver: true,
        enableBeforeUnload: false,
    });
    const blocked = blocker.status === 'blocked';
    const answer = useRef(blocker);
    useEffect(() => {
        answer.current = blocker;
    });
    useEffect(() => {
        if (!blocked) return;
        const held = answer.current;
        void (async () => {
            const finishingSave = waitForSave();
            if (finishingSave) {
                const landed = await finishingSave;
                if (held.status !== 'blocked') return;
                if (!landed) return held.reset();
                if (!dirtyNow.current) {
                    leaving.current();
                    return held.proceed();
                }
            }
            const discard = await askDiscard();
            if (held.status !== 'blocked') return;
            if (discard) held.proceed();
            else held.reset();
        })();
    }, [blocked, askDiscard, waitForSave]);

    const start: StartRun = useCallback((plan) => startSaveRun(queryClient, plan), [queryClient]);
    const askedToLeave = useCallback(
        () => guard.current.deciding === true || guard.current.discarded,
        [guard],
    );

    const select = useCallback((index: number | null) => {
        selectedNow.current = index;
        setSelected(index);
    }, []);
    const go = useCallback((next: EditHistory) => {
        historyNow.current = next;
        setHistory(next);
    }, []);
    /* `list` as the edit from here on, one step; refused, and said, when no save would take it. */
    const change = useCallback(
        (list: readonly EditOp[], joins: string | null = null) => {
            if (!source || closed()) return false;
            // The list's own bound, said rather than drawn: a mark past it would never save.
            if (!listFits(source, list)) {
                if (list.length > EDIT_MAX_OPERATIONS) setFailure(imageEditorWords.tooManyChanges);
                return false;
            }
            go(changeList(historyNow.current, list, joins));
            setStatus(null);
            return true;
        },
        [source, closed, go],
    );

    /* The text being typed, taken into the list as it is (nothing while it is blank), and selected. */
    const finishTyping = useCallback(() => {
        const was = typingNow.current;
        if (!was) return;
        typingNow.current = null;
        composing.current = false;
        setTyping(null);
        const kept = was.op.text.trim() !== '';
        change(withTyped(historyNow.current.ops, was));
        select(kept ? was.index : null);
    }, [change, select]);
    /* Everything on the picture taken into the list: what Save and the next change act on. */
    const settle = useCallback(() => {
        settleDrag.current();
        finishTyping();
        return historyNow.current.ops;
    }, [finishTyping]);

    const record = useCallback(
        (op: EditOp) => {
            const list = settle();
            if (change([...list, op])) select(isMark(op) ? list.length : selectedNow.current);
        },
        [settle, change, select],
    );
    const startTyping = useCallback(
        (next: Omit<Typing, 'map'>) => {
            if (!source || closed()) return;
            const list = historyNow.current.ops;
            if (!next.existing && list.length >= EDIT_MAX_OPERATIONS)
                return setFailure(imageEditorWords.tooManyChanges);
            const place = markPlace(
                source,
                next.existing ? list : [...list, { ...next.op, text: '.' }],
                next.index,
            );
            if (!place) return;
            const started = { ...next, map: place.map };
            typingNow.current = started;
            // The field must be there before the press ends, or a phone's keyboard doesn't come up.
            flushSync(() => {
                setTyping(started);
                select(next.existing ? next.index : null);
            });
        },
        [source, closed, select],
    );
    const editText = useCallback(
        (index: number) => {
            settle();
            const op = historyNow.current.ops[index];
            if (op?.op === 'text') startTyping({ op, index, existing: true });
        },
        [settle, startTyping],
    );
    const typed = useCallback(
        (text: string) => {
            const was = typingNow.current;
            if (!was || closed()) return;
            const held = heldText(was.op.text, text);
            // None of it taken: the field goes back to what it held.
            if (held === was.op.text) return setTyping({ ...was });
            const next = { ...was, op: { ...was.op, text: held } };
            typingNow.current = next;
            setTyping(next);
            setStatus(null);
        },
        [closed],
    );

    const step = useCallback(
        (next: EditHistory) => {
            if (closed() || toolNow.current === 'crop') return;
            const before = historyNow.current;
            if (next === before) return;
            go(next);
            select(stillSelected(selectedNow.current, before.ops, next.ops));
            setStatus(null);
        },
        [closed, go, select],
    );
    const undo = useCallback(() => {
        settle();
        step(undoList(historyNow.current));
    }, [settle, step]);
    const redoOne = useCallback(() => {
        settle();
        step(redoList(historyNow.current));
    }, [settle, step]);

    /*
     * Render and save. `mode`: a new version (from `onTopOf`, Save on top's, or the version the
     * session is at), a new file beside the source (`mark` names why) or in the person's own files
     * (`mine`: what the button pressed said), or a new version and then
     * every earlier one deleted (`replace`, once confirmed; `counted` as its question had it).
     */
    const save = useCallback(
        async (
            how: (
                | { mode: 'version'; onTopOf?: string }
                | {
                      mode: 'file';
                      mark: 'none' | 'redacted' | 'no-location';
                      asCopy?: boolean;
                      mine?: boolean;
                  }
                | {
                      mode: 'replace';
                      mark: 'redacted' | 'no-location';
                      onTopOf?: string;
                      counted: number | null;
                  }
            ) & { edit: Edit; begun?: boolean },
        ) => {
            const current = opened;
            if (!current || !size || (savingNow.current && !how.begun) || askedToLeave()) {
                if (how.begun) endSaving(false);
                return;
            }
            const taken = token();
            const stands = sessionNow();
            const { edit } = how;
            const { location } = current.summary;
            const heic = current.summary.kind === 'heif';
            const kind = current.summary.kind;
            const outFormat: ConvertFormat = kind === 'heif' ? 'jpeg' : kind;
            const { file, startedFrom, session, source } = target.current;
            const newName =
                how.mode === 'file'
                    ? newFileName({ name: current.photo.name, heic }, file.name, how)
                    : file.name;
            let landed = false;
            let purgeComplete = true;
            const mine = how.mode === 'file' && how.mine === true;
            if (!how.begun) beginSaving(mine);
            tell({ status: null, failure: null });
            let rendered: Awaited<ReturnType<typeof renderImage>['result']> | null = null;
            try {
                const render = renderImage(current.bytes, {
                    ...edit,
                    ops: [...edit.ops],
                    format: outFormat,
                    name: newName,
                });
                running.current = render;
                rendered = await render.result;
                if (!live(taken)) return;
                const asFile = how.mode === 'file' ? await copyFolder(file, mine) : null;
                const listing = how.mode === 'file' ? null : await beside(file);
                if (!live(taken)) return;
                const bytes = new Uint8Array(rendered.image.bytes);
                const thumbnail = rendered.thumbnail;
                if (asFile?.folder) {
                    const into = asFile.folder;
                    const made = await saveCopy(
                        start,
                        {
                            file,
                            source,
                            folder: into,
                            bytes,
                            name: newName,
                            mime: MIME[outFormat],
                            thumbnail,
                        },
                        {
                            stillOn: () => live(taken),
                            check: checkSources,
                        },
                    );
                    if (!live(taken)) return;
                    landed = true;
                    const located = made.node
                        ? (await copyFolder(file, mine).catch(() => null))?.children.find(
                              (child) => child.id === made.node?.id,
                          )
                        : undefined;
                    if (!live(taken)) return;
                    // Written to from here on. A copy that can't be found again stays unsaved here, so
                    // the next save asks again rather than writing over the original.
                    if (located) {
                        copied();
                        tell({
                            target: savedTarget(target.current, located, made.versionId),
                            known: knownOpened(made.versionId, shownBy(edit, location)),
                            writes: located,
                            read: { versionId: made.versionId, row: located },
                            saved: edit,
                        });
                    }
                    tell({ status: imageEditorWords.savedAs(located?.name ?? newName) });
                    void invalidateFolders(queryClient, into.id);
                    return;
                }
                const listed = listing?.file;
                if (!listed || how.mode === 'file') {
                    tell({ stale: { currentVersionId: null, attempt: attemptOf(how), edit } });
                    return;
                }
                const from = how.onTopOf ?? startedFrom;
                const { session: using, send } = sessionSave(session, from, Date.now());
                const result = await saveVersion(
                    start,
                    {
                        file: listed,
                        folder: listing.folder,
                        startedFrom: from,
                        bytes,
                        session: send,
                        mime: MIME[outFormat],
                        thumbnail,
                    },
                    { stillOn: () => live(taken) },
                );
                if (!live(taken)) return;
                if (result.status === 'stale') {
                    const { currentVersionId } = result;
                    tell({ stale: { currentVersionId, attempt: attemptOf(how), edit } });
                    return;
                }
                landed = true;
                tell({
                    target: savedTarget(
                        target.current,
                        listed,
                        result.versionId,
                        sessionSaved(using, result.versionId, Date.now()),
                    ),
                    known: knownSaved(known.current, result.versionId, edit, location),
                    read: { versionId: result.versionId, row: listed },
                    saved: edit,
                });
                void invalidateFolders(queryClient, listed.parentId);
                if (how.mode !== 'replace') {
                    tell({ status: imageEditorWords.saved });
                    return;
                }
                // Replace and delete the original: every earlier version, once this one is current.
                const purged = result.versionId
                    ? await purgeEarlierVersions(
                          {
                              historyNow: (file) => clientFor(file.workspaceId).historyNow(file),
                              discardHistory: (file, ...asked) =>
                                  clientFor(file.workspaceId).discardHistory(file, ...asked),
                              admitQueued: placeTakesWrites,
                          },
                          listed,
                          result.versionId,
                          how.counted,
                          stands,
                      ).catch(() => null)
                    : null;
                if (!live(taken)) return;
                if (purged?.status === 'purged') tell({ status: imageEditorWords.purged });
                else {
                    // Saved, but the original may still be in Versions: the editor stays, and says so,
                    // until the person acknowledges it; a close waiting on this save doesn't go on.
                    purgeComplete = false;
                    const words =
                        purged?.status === 'unsupported'
                            ? imageEditorWords.purgeUnsupported
                            : purged?.status === 'not-yours' || purged?.status === 'unknown'
                              ? imageEditorWords.purgeNotYours
                              : imageEditorWords.purgeLeft;
                    tell({ status: words, purgeNote: words });
                }
            } catch (error) {
                if (!live(taken)) return;
                if (carriedOn.current === 'alone')
                    return void toast.add({ type: 'error', title: notSavedToMine(newName) });
                if (error instanceof SaveRefused && error.reason === 'no-room' && error.room)
                    openStorageFull();
                tell({ failure: editFailure(error) });
                askShares();
            } finally {
                rendered?.image.release();
                endSaving(landed && purgeComplete);
            }
        },
        [
            opened,
            size,
            askedToLeave,
            token,
            live,
            beginSaving,
            endSaving,
            queryClient,
            beside,
            copyFolder,
            copied,
            askShares,
            start,
            tell,
        ],
    );

    /*
     * How `edit` is saved: the only way from an edit to a save or its question. Where the edit takes
     * something away, the server is asked first, every time: which versions the file has now, and who
     * can open it (after Save as a new file it is the copy, whose versions and sharing are its own).
     * The edit can't change meanwhile, and what can't be told is taken for a version that shows
     * everything and for a shared file. `mine`: into the person's own files, a new file always, so nothing
     * is asked and its name says what a question would be about. `retry`: Save on top, after `attempt` was
     * refused stale.
     */
    const decide = useCallback(
        async (
            edit: Edit,
            mine: boolean,
            retry?: { attempt: StaleAttempt; onTopOf: string | undefined },
        ) => {
            if (!opened || !source || savingNow.current) return;
            const { file, startedFrom } = target.current;
            // Until there is a new file to write to: never a version of the HEIC or the motion photo.
            const first = savedApart(opened.summary) && file.id === opened.photo.id;
            const apart = first || mine;
            const onTopOf = retry?.onTopOf;
            const go = (decided: SavePlan) =>
                save(
                    apart
                        ? {
                              mode: 'file',
                              mark: decided.mark,
                              asCopy: !first && decided.mark === 'none',
                              mine,
                              edit,
                              begun: true,
                          }
                        : { mode: 'version', edit, onTopOf, begun: true },
                );
            const plan = (left: readonly Shown[], whoCanOpen: WhoCanOpen | null) =>
                savePlan({ apart, source, textInk, edit, behind: left, whoCanOpen });
            beginSaving(mine);
            // Nothing an edit can take away is taken away: nothing to ask, and nobody is waited for.
            const most = plan([UNREAD], null);
            if (most.mark === 'none' && retry?.attempt.mode !== 'replace') return go(most);
            const taken = token();
            const told = await deciding.current
                .ask(() =>
                    Promise.all([
                        orUnknown(audienceNow(driveClient, file)),
                        // The new file leaves nothing behind it but the photo, which its name speaks of.
                        apart && startedFrom
                            ? [{ id: startedFrom, mayDelete: false }]
                            : orUnknown(clientFor(file.workspaceId).versionsNow(file)),
                        // What Replace and delete may delete: the versions there as it is asked, none since.
                        apart ? null : orUnknown(clientFor(file.workspaceId).historyNow(file)),
                    ]),
                )
                .catch((refusal: unknown) => ({ refusal }));
            if (told === undefined) return;
            if (!live(taken)) return endSaving(false);
            if (told && 'refusal' in told) {
                // The session that asked is over: nothing is decided, and the page asks whether one still is
                // (routes/_authenticated/app), which ends this one or finds another tab's.
                endSaving(false);
                setFailure(editFailure(told.refusal));
                void queryClient.refetchQueries({ queryKey: sessionKeys.user });
                return;
            }
            const [who, listed, history] = told ?? [null, null, null];
            const decided = plan(behind(known.current, listed, onTopOf ?? startedFrom), who);
            const mayReplace = !apart && mayReplaceOriginal(listed);
            const next = nextStep(decided, retry?.attempt ?? null, mayReplace);
            if (next.do === 'save') return go(decided);
            askingNow.current = true;
            endSaving(false);
            const counted = history?.versionChanges ?? null;
            const asked = { reason: next.reason, onTopOf, edit, who, mayReplace, counted };
            if (next.do === 'confirm') setConfirming(asked);
            else setQuestion(asked);
        },
        [opened, source, save, token, live, beginSaving, endSaving, queryClient],
    );

    const requestSave = useCallback(() => {
        if (!opened || closed() || tool === 'crop') return;
        // What was typed or dragged is in it; the question and the save are about this very edit.
        const edit = { ops: settle(), removeDetails };
        if (sameEdit(edit, saved)) return;
        void decide(edit, toMine);
    }, [opened, closed, tool, settle, removeDetails, saved, decide, toMine]);

    /*
     * A dialog owns the keyboard while it is open: no editor shortcut changes the operations under
     * a question or a confirmation (an Undo there would save, and purge under, an edit the person
     * didn't confirm).
     */
    const dialogOpen =
        question !== null ||
        confirming !== null ||
        stale !== null ||
        confirmTheirs ||
        resizing !== null ||
        purgeNote !== null;
    const keys = phase.kind === 'editing' && !dialogOpen;
    useHotkey('Mod+S', () => requestSave(), { enabled: keys });
    useHotkey('Enter', () => applyCropNow.current(), { enabled: keys && tool === 'crop' });
    // Escape leaves a tool first (the crop unapplied); only then is it the viewer's Close.
    useEffect(() => {
        onEscape(() => {
            if (typingNow.current) {
                // An input method's own Escape drops what it was composing, not the text.
                if (!composing.current) finishTyping();
                return true;
            }
            if (selectedNow.current !== null) {
                select(null);
                return true;
            }
            if (toolNow.current === 'none') return false;
            setTool('none');
            setCrop(null);
            return true;
        });
    }, [onEscape, finishTyping, select]);
    // While a text is typed, Undo and Redo are the field's own.
    useHotkey('Mod+Z', () => undo(), { enabled: keys && !typing });
    useHotkey('Mod+Shift+Z', () => redoOne(), { enabled: keys && !typing });

    /* The selected mark changed by a key or a button: in its own place in the list. */
    const replace = (op: Mark | null, joins: string | null = null) => {
        const index = selectedNow.current;
        // Only what is done to one mark joins one step.
        if (index !== null && op)
            change(replaced(historyNow.current.ops, index, op), joins && `${joins} of ${index}`);
    };
    // Whatever changes the list by a key or a button takes a drag still held into it first: what the drag
    // has hold of is a place in the list as it was.
    const settledMark = () => {
        settle();
        const index = selectedNow.current;
        const op = index === null ? undefined : historyNow.current.ops[index];
        return isMark(op) ? op : null;
    };
    const remove = () => {
        settle();
        const index = selectedNow.current;
        if (index === null || !change(replaced(historyNow.current.ops, index, null))) return;
        select(null);
    };
    const duplicate = () => {
        settle();
        const index = selectedNow.current;
        if (index === null || !source) return;
        const list = historyNow.current.ops;
        const copy = copyMark(source, list, index, 16 * unit.current, textWidth);
        // Right over the one it is a copy of, in the same image as it.
        if (copy && change([...list.slice(0, index + 1), copy, ...list.slice(index + 1)]))
            select(index + 1);
    };
    // A key held down is one step of Undo, however far it went.
    const keyRun = useRef(0);
    const nudge = (event: KeyboardEvent, across: number, down: number) => {
        settle();
        const index = selectedNow.current;
        if (index === null || !source) return;
        if (!event.repeat) keyRun.current++;
        const by = unit.current * (event.shiftKey ? 10 : 1);
        replace(
            nudgeMark(source, historyNow.current.ops, index, across * by, down * by, textWidth),
            `key ${keyRun.current}`,
        );
    };
    const turn = (by: number, repeat: boolean) => {
        settle();
        const index = selectedNow.current;
        if (index === null || !source) return;
        if (!repeat) keyRun.current++;
        replace(
            turnMark(source, historyNow.current.ops, index, by, textWidth),
            `key ${keyRun.current}`,
        );
    };
    const reorder = (order: MarkOrder) => {
        settle();
        const index = selectedNow.current;
        const next =
            index !== null && source
                ? reorderMark(source, historyNow.current.ops, index, order)
                : null;
        if (next && change(next.ops)) select(next.index);
    };
    const onMark = keys && !saving && !typing && selected !== null;
    useHotkeys(
        [
            { hotkey: 'Delete', callback: remove },
            { hotkey: 'Backspace', callback: remove },
            { hotkey: 'Mod+D', callback: duplicate },
            // The keys beside P, wherever a layout has its brackets.
            { hotkey: 'Mod+[BracketRight]', callback: () => reorder('forward') },
            { hotkey: 'Mod+[BracketLeft]', callback: () => reorder('backward') },
            { hotkey: 'Mod+Shift+[BracketRight]', callback: () => reorder('front') },
            { hotkey: 'Mod+Shift+[BracketLeft]', callback: () => reorder('back') },
        ],
        { target: root, enabled: onMark },
    );
    /* Here and not a hotkey: the viewer's dialog keeps the arrow keys from the page, where hotkeys listen. */
    const arrows = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        const way = ARROWS[event.key];
        const at = event.target as HTMLElement;
        if (!way || !onMark || event.ctrlKey || event.metaKey || event.altKey) return;
        // A popover's own sliders and fields are outside the editor's part of the page.
        if (!root.current?.contains(at) || at.closest('input, textarea, [role=slider]')) return;
        event.preventDefault();
        nudge(event.nativeEvent, way[0], way[1]);
    };

    const openTheirs = useCallback(async () => {
        const { file } = target.current;
        setStatus(null);
        setFailure(null);
        const taken = token();
        const listed = (await beside(file).catch(() => null))?.file;
        if (!live(taken)) return;
        if (!listed) return setFailure(imageEditorWords.theirsGone);
        opening.current += 1;
        // The picture taken up is let go of, in the shell's hands too.
        if (resuming.current) resuming.current.bytes = new Uint8Array();
        resuming.current = null;
        onTarget(listed);
        setOpened(null);
        startOver();
        setTool('none');
        setPhase({ kind: 'loading', progress: null });
        setLoadFrom(listed);
    }, [beside, token, live, onTarget, startOver]);

    // Crop: kept to a JPEG's grid where that keeps it lossless.
    const grid = useMemo(() => {
        if (!opened?.summary.grid) return null;
        const offset = cropOffset(ops);
        return offset ? { grid: opened.summary.grid, offset } : null;
    }, [opened, ops]);
    /*
     * The next crop, a free one's box kept to a JPEG's block grid, inward, as it is dragged; one that keeps a
     * shape (a ratio, or Shift) is kept as drawn.
     */
    const changeCrop = useCallback(
        (change: (crop: Crop, size: Size) => Crop) =>
            setCrop((crop) => {
                if (!crop || !size) return crop;
                const next = change(crop, size);
                if (!grid || next.shape || next.held || next.box === crop.box) return next;
                return {
                    ...next,
                    box: snapCrop(next.box, grid.offset, grid.grid, size) ?? next.box,
                };
            }),
        [grid, size],
    );
    const onShift = useCallback(
        (down: boolean) => changeCrop((now, whole) => shiftCrop(whole, now, down)),
        [changeCrop],
    );
    useShift(keys && tool === 'crop', onShift);
    const chooseTool = (next: Tool) => {
        if (!size) return;
        settle();
        select(null);
        setTool(next);
        setCrop(next === 'crop' ? startCrop(size) : null);
    };
    const applyCrop = () => {
        if (!size || !crop) return;
        // The box as shown: kept to the grid while it was dragged, never moved again here.
        const { box } = crop;
        if (
            box.left !== 0 ||
            box.top !== 0 ||
            box.width !== size.width ||
            box.height !== size.height
        )
            record({ op: 'crop', ...box });
        setTool('none');
        setCrop(null);
    };

    useEffect(() => {
        applyCropNow.current = applyCrop;
    });

    /* Turns, flips and Resize: buttons where the row has room, else in the editor's menu with Redo. */
    const roomy = useRoomForTools();
    const doTool = (what: ToolAct) => {
        if (what === 'redo') redoOne();
        else if (what !== 'resize') record(what);
        else if (size) {
            settle();
            setResizing({ width: String(size.width), height: String(size.height) });
        }
    };
    const editsMark = selected !== null && !typing && isMark(ops[selected]);

    const savable = dirty && !saving && phase.kind === 'editing' && tool !== 'crop';
    const header = actions
        ? createPortal(
              <div className="flex min-w-0 items-center gap-3">
                  {finishing ? (
                      <output className="truncate text-[13px] text-muted-foreground">
                          {imageEditorWords.finishing}
                      </output>
                  ) : failure ? (
                      <span
                          role="alert"
                          className="min-w-0 truncate text-[13px] text-destructive max-sm:hidden"
                          title={failure}
                      >
                          {failure}
                      </span>
                  ) : (
                      status &&
                      !dirty && (
                          <output className="truncate text-[13px] text-muted-foreground">
                              {status}
                          </output>
                      )
                  )}
                  {/* One menu at a time: a selected mark's own takes its place (MarkMenu). */}
                  {phase.kind === 'editing' && !editsMark && (
                      <ImageEditorMore
                          tools={!roomy && tool !== 'crop'}
                          redo={history.future.length > 0}
                          onDo={doTool}
                          removeDetails={removeDetails}
                          onRemoveDetails={(remove) => {
                              // Never while a save is asked about or on its way: it is of the edit as it was.
                              if (closed()) return;
                              setRemoveDetails(remove);
                              setStatus(null);
                          }}
                          disabled={saving}
                          note={
                              !opened || saveCount > 0 || !savedApart(opened.summary)
                                  ? null
                                  : opened.summary.motion
                                    ? imageEditorWords.motion
                                    : imageEditorWords.heic
                          }
                      />
                  )}
                  <Button
                      disabled={!savable}
                      onClick={requestSave}
                      title={`${toMine ? SAVE_TO_MINE : imageEditorWords.save} (${format('Mod+S')})`}
                  >
                      {saving ? <Spinner /> : <SaveIcon />}
                      {saving
                          ? imageEditorWords.saving
                          : toMine
                            ? SAVE_TO_MINE
                            : imageEditorWords.save}
                  </Button>
              </div>,
              actions,
          )
        : null;

    let body: ReactNode;
    if (phase.kind === 'loading') body = <Opening name={loadFrom.name} progress={phase.progress} />;
    else if (phase.kind === 'failed')
        body = (
            <Notice title={phase.message}>
                {phase.retry && (
                    <Button
                        variant="outline"
                        onClick={() => {
                            setPhase({ kind: 'loading', progress: null });
                            setAttempt((count) => count + 1);
                        }}
                    >
                        {imageEditorWords.tryAgain}
                    </Button>
                )}
            </Notice>
        );
    else if (source && size && opened) {
        const held = selected !== null ? ops[selected] : undefined;
        const mark = isMark(held) ? held : null;
        // The selected mark's settings, or with a tool and nothing selected the next mark's.
        const kind = mark?.op ?? (tool === 'none' || tool === 'crop' ? null : tool);
        const drawnOn = mark ? markPlace(source, ops, selected!)?.here : size;
        const sizes = kind && kind !== 'redact' && drawnOn ? markSizes(kind, drawnOn) : null;
        /* What a tool draws the next mark with on the picture as it is. */
        const nextLook = (of: Mark['op']) => {
            const { colour, times } = looks[of];
            if (of === 'redact') return { colour, stroke: 1 };
            const [, usual] = markSizes(of, size);
            return { colour, stroke: Math.max(1, Math.round(usual * times)) };
        };
        const own =
            mark && (mark.op === 'text' ? mark.size : mark.op === 'redact' ? 1 : mark.stroke);
        const setLook = (next: Partial<Look>) => {
            // The chosen tool goes on drawing as what it just drew now looks.
            if (kind && (!mark || kind === tool))
                setLooks((was) => ({ ...was, [kind]: { ...was[kind], ...next } }));
        };
        const can = (to: MarkOrder) =>
            mark !== null && reorderMark(source, history.ops, selected!, to) !== null;
        const placed = mark && !typing ? mark : null;
        const ways = {
            front: can('front'),
            forward: can('forward'),
            backward: can('backward'),
            back: can('back'),
        };
        const options = kind && (
            <>
                <ColourButton
                    colour={mark?.colour ?? looks[kind].colour}
                    disabled={saving}
                    onStart={() => {
                        keyRun.current++;
                    }}
                    onColour={(colour, last) => {
                        setLook({ colour });
                        const mark = settledMark();
                        if (mark) replace({ ...mark, colour }, `look ${keyRun.current}`);
                        // What is picked next is another change.
                        if (last) keyRun.current++;
                    }}
                />
                {sizes && (
                    <SizeButton
                        text={kind === 'text'}
                        size={own ?? nextLook(kind).stroke}
                        sizes={sizes}
                        disabled={saving}
                        onStart={() => {
                            keyRun.current++;
                        }}
                        onSize={(value) => {
                            setLook({ times: value / sizes[1] });
                            const mark = settledMark();
                            if (!mark || mark.op === 'redact') return;
                            replace(
                                mark.op === 'text'
                                    ? { ...mark, size: value }
                                    : { ...mark, stroke: value },
                                `look ${keyRun.current}`,
                            );
                        }}
                    />
                )}
                {placed && (
                    <>
                        <Button
                            variant="ghost"
                            size="icon"
                            aria-label={markWords.remove}
                            title={`${markWords.remove} (${format('Delete')})`}
                            disabled={saving}
                            onClick={remove}
                        >
                            <Trash2Icon />
                        </Button>
                        <MarkMenu
                            format={format}
                            disabled={saving}
                            can={ways}
                            onEditText={
                                placed.op === 'text' ? () => editText(selected!) : undefined
                            }
                            onDuplicate={duplicate}
                            onOrder={reorder}
                            onDelete={remove}
                        />
                    </>
                )}
            </>
        );
        body = (
            // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- the keys of the mark that has the focus inside it
            <div
                ref={root}
                className="flex min-h-0 flex-1 flex-col"
                data-image-editor
                onKeyDown={arrows}
            >
                <div
                    role="toolbar"
                    aria-label="Image tools"
                    className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-rule px-2 py-1.5 pointer-coarse:gap-0 sm:px-3"
                >
                    {tool === 'crop' && crop ? (
                        <CropBar
                            crop={crop}
                            // Free starts over from the whole image.
                            onPick={(pick) =>
                                setCrop(
                                    pick === 'free' ? startCrop(size) : pickCrop(size, crop, pick),
                                )
                            }
                            onType={(across, down) => setCrop(typeCrop(size, crop, across, down))}
                            onSwap={() => setCrop(swapCrop(size, crop))}
                            onCancel={() => {
                                setTool('none');
                                setCrop(null);
                            }}
                            onApply={applyCrop}
                        />
                    ) : (
                        <ImageTools
                            tool={tool}
                            options={options}
                            disabled={saving}
                            undo={history.past.length || typing ? undo : null}
                            redo={history.future.length ? redoOne : null}
                            shortcuts={{ undo: format('Mod+Z'), redo: format('Mod+Shift+Z') }}
                            onTool={chooseTool}
                            roomy={roomy}
                            onDo={doTool}
                            onBack={() => chooseTool('none')}
                        />
                    )}
                </div>
                <ImageStage
                    source={source}
                    bitmap={opened.bitmap}
                    ops={ops}
                    changing={typing?.index ?? null}
                    size={size}
                    tool={tool}
                    look={nextLook(tool === 'none' || tool === 'crop' ? 'redact' : tool)}
                    selected={selected}
                    typing={
                        typing && {
                            op: typing.op,
                            all: joined(upright(typing.op), typing.map),
                            label: toolWords.text,
                        }
                    }
                    crop={crop?.box ?? null}
                    disabled={saving}
                    menu={
                        placed && (
                            <MarkContextMenu
                                format={format}
                                can={ways}
                                onEditText={
                                    placed.op === 'text' ? () => editText(selected!) : undefined
                                }
                                onDuplicate={duplicate}
                                onOrder={reorder}
                                onDelete={remove}
                            />
                        )
                    }
                    unitRef={unit}
                    settleRef={settleDrag}
                    onSelect={select}
                    onChange={(index, op) => change(replaced(historyNow.current.ops, index, op))}
                    onTurn={turn}
                    onDraw={record}
                    onFull={() => setFailure(imageEditorWords.tooManyChanges)}
                    onType={({ x, y }) => {
                        const { colour, stroke: tall } = nextLook('text');
                        startTyping({
                            // The caret's middle where the press was.
                            op: {
                                op: 'text',
                                x: Math.round(x),
                                y: Math.round(y - tall / 2),
                                text: '',
                                colour,
                                size: tall,
                                angle: 0,
                                mirrored: false,
                            },
                            index: historyNow.current.ops.length,
                            existing: false,
                        });
                    }}
                    onEditText={editText}
                    onText={typed}
                    onFinishText={finishTyping}
                    onComposing={(now) => {
                        composing.current = now;
                    }}
                    onCropGrab={(handle, at, shift) =>
                        changeCrop((now, whole) =>
                            grabCrop(shiftCrop(whole, now, shift), handle, at),
                        )
                    }
                    onCropDrag={(at, shift) =>
                        changeCrop((now, whole) =>
                            dragCrop(whole, shiftCrop(whole, now, shift), at),
                        )
                    }
                    onCropEnd={() => changeCrop((now) => releaseCrop(now))}
                />
            </div>
        );
    }

    const gone = stale !== null && stale.currentVersionId === null;
    const confirmWho = confirming && whoCouldHaveIt(confirming.who);
    return (
        <>
            {header}
            {failure && !finishing && (
                // On a phone the header has no room for it beside Save and Close: said here instead.
                <p
                    role="alert"
                    className="shrink-0 border-b border-rule px-5 py-2 text-[13px] text-destructive sm:hidden"
                >
                    {failure}
                </p>
            )}
            {body}
            <Dialog open={resizing !== null} onOpenChange={(open) => !open && setResizing(null)}>
                <DialogContent className="sm:max-w-sm">
                    <form
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (!resizing || !size) return;
                            const width = Number(resizing.width);
                            const height = Number(resizing.height);
                            const op: EditOp = { op: 'resize', width, height };
                            if (editSize(size.width, size.height, [op])) {
                                if (width !== size.width || height !== size.height) record(op);
                                setResizing(null);
                            }
                        }}
                    >
                        <DialogHeader>
                            <DialogTitle>{imageEditorWords.resizeTitle}</DialogTitle>
                            <DialogDescription className="sr-only">
                                {size ? `${size.width} × ${size.height}` : ''}
                            </DialogDescription>
                        </DialogHeader>
                        {resizing && size && (
                            <div className="my-4 grid grid-cols-2 gap-3">
                                {(['width', 'height'] as const).map((side) => (
                                    <div key={side} className="grid gap-1.5">
                                        <Label htmlFor={`resize-${side}`}>
                                            {imageEditorWords[side]}
                                        </Label>
                                        <Input
                                            id={`resize-${side}`}
                                            inputMode="numeric"
                                            value={resizing[side]}
                                            onChange={(event) => {
                                                const typed = event.target.value
                                                    .replace(/\D/g, '')
                                                    .slice(0, 6);
                                                const value = Number(typed);
                                                // The proportions are kept: the other side follows.
                                                const other =
                                                    side === 'width'
                                                        ? Math.max(
                                                              1,
                                                              Math.round(
                                                                  (value * size.height) /
                                                                      size.width,
                                                              ),
                                                          )
                                                        : Math.max(
                                                              1,
                                                              Math.round(
                                                                  (value * size.width) /
                                                                      size.height,
                                                              ),
                                                          );
                                                setResizing(
                                                    side === 'width'
                                                        ? {
                                                              width: typed,
                                                              height: typed ? String(other) : '',
                                                          }
                                                        : {
                                                              height: typed,
                                                              width: typed ? String(other) : '',
                                                          },
                                                );
                                            }}
                                            aria-invalid={
                                                !editSize(size.width, size.height, [
                                                    {
                                                        op: 'resize',
                                                        width: Number(resizing.width),
                                                        height: Number(resizing.height),
                                                    },
                                                ])
                                            }
                                        />
                                    </div>
                                ))}
                            </div>
                        )}
                        <DialogFooter>
                            <Button
                                type="button"
                                variant="outline"
                                onClick={() => setResizing(null)}
                            >
                                {imageEditorWords.cancel}
                            </Button>
                            <Button type="submit">{toolWords.resize}</Button>
                        </DialogFooter>
                    </form>
                </DialogContent>
            </Dialog>
            <AlertDialog
                open={question !== null}
                onOpenChange={(open) => !open && setQuestion(null)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            {question?.reason === 'location'
                                ? imageEditorWords.locationTitle
                                : imageEditorWords.redactedTitle}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            {question?.reason === 'location'
                                ? imageEditorWords.locationText
                                : imageEditorWords.redactedText}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter className="sm:flex-wrap">
                        <AlertDialogCancel>{imageEditorWords.cancel}</AlertDialogCancel>
                        {question?.mayReplace && (
                            <Button
                                variant="outline"
                                onClick={() => {
                                    setConfirming(question);
                                    setQuestion(null);
                                }}
                            >
                                {imageEditorWords.replace}
                            </Button>
                        )}
                        <Button
                            onClick={() => {
                                if (!question) return;
                                const mark =
                                    question.reason === 'location' ? 'no-location' : 'redacted';
                                setQuestion(null);
                                void save({ mode: 'file', mark, edit: question.edit });
                            }}
                        >
                            {imageEditorWords.asNewFile}
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
            <AlertDialog
                open={confirming !== null}
                onOpenChange={(open) => !open && setConfirming(null)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{imageEditorWords.confirmTitle}</AlertDialogTitle>
                        <AlertDialogDescription>
                            {confirming?.reason === 'location'
                                ? imageEditorWords.confirmLocation
                                : imageEditorWords.confirmRedacted}
                            {confirmWho && <> {imageEditorWords.couldHaveIt(confirmWho)}</>}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>{imageEditorWords.cancel}</AlertDialogCancel>
                        <Button
                            variant="destructive"
                            onClick={() => {
                                if (!confirming) return;
                                const mark =
                                    confirming.reason === 'location' ? 'no-location' : 'redacted';
                                setConfirming(null);
                                void save({
                                    mode: 'replace',
                                    mark,
                                    onTopOf: confirming.onTopOf,
                                    counted: confirming.counted,
                                    edit: confirming.edit,
                                });
                            }}
                        >
                            {imageEditorWords.replaceButton}
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
            <AlertDialog
                open={purgeNote !== null}
                onOpenChange={(open) => !open && setPurgeNote(null)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{imageEditorWords.purgeLeftTitle}</AlertDialogTitle>
                        <AlertDialogDescription>{purgeNote}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <Button onClick={() => setPurgeNote(null)}>{imageEditorWords.ok}</Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
            {/* Its answers save the picture: not before there is one (a save taken up may be told first). */}
            <AlertDialog
                open={stale !== null && !confirmTheirs && opened !== null}
                onOpenChange={(open) => !open && setStale(null)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            {gone ? imageEditorWords.goneTitle : imageEditorWords.staleTitle}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            {gone ? imageEditorWords.goneText : imageEditorWords.staleText}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter className="sm:flex-wrap">
                        <AlertDialogCancel>{imageEditorWords.cancel}</AlertDialogCancel>
                        {!gone && (
                            <Button variant="outline" onClick={() => setConfirmTheirs(true)}>
                                {imageEditorWords.theirs}
                            </Button>
                        )}
                        <Button
                            variant={gone || toMine ? 'default' : 'outline'}
                            onClick={() => {
                                if (!stale) return;
                                setStale(null);
                                void save({
                                    ...copyAfterStale(stale.attempt),
                                    mine: toMine,
                                    edit: stale.edit,
                                });
                            }}
                        >
                            {toMine ? SAVE_TO_MINE : imageEditorWords.copy}
                        </Button>
                        {!gone && !toMine && (
                            <Button
                                onClick={() => {
                                    if (!stale) return;
                                    setStale(null);
                                    void decide(stale.edit, false, {
                                        attempt: stale.attempt,
                                        onTopOf: stale.currentVersionId ?? undefined,
                                    });
                                }}
                            >
                                {imageEditorWords.onTop}
                            </Button>
                        )}
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
            <AlertDialog
                open={confirmTheirs}
                onOpenChange={(open) => !open && setConfirmTheirs(false)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{imageEditorWords.theirsTitle}</AlertDialogTitle>
                        <AlertDialogDescription>
                            {imageEditorWords.theirsText}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>{imageEditorWords.cancel}</AlertDialogCancel>
                        <Button
                            variant="destructive"
                            onClick={() => {
                                setConfirmTheirs(false);
                                setStale(null);
                                void openTheirs();
                            }}
                        >
                            {imageEditorWords.discard}
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}

/*
 * What a save asks, and the exact edit it asks about. `onTopOf`: whose version a Replace and delete goes
 * on top of (after a stale save); `who` could have opened the original, as asked for this question;
 * `mayReplace`: every version the file has is this person's to delete.
 */
type Asked = {
    reason: Exclude<SaveQuestion, null>;
    onTopOf: string | undefined;
    edit: Edit;
    who: WhoCanOpen | null;
    mayReplace: boolean;
    /* The file's changes as it was asked (`historyNow`); null where they couldn't be told. */
    counted: number | null;
};
