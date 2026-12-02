import type { DriveNode } from '@hushos/drive/client';
import type { FileReader } from '@hushos/drive/downloads';
import { useFormatForDisplay, useHotkey } from '@tanstack/react-hotkeys';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useBlocker } from '@tanstack/react-router';
import {
    CropIcon,
    FlipHorizontal2Icon,
    FlipVertical2Icon,
    HighlighterIcon,
    MoveUpRightIcon,
    Redo2Icon,
    RotateCcwIcon,
    RotateCwIcon,
    SaveIcon,
    ScalingIcon,
    SquareIcon,
    SquareSquareIcon,
    TypeIcon,
    Undo2Icon,
} from 'lucide-react';
import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type PointerEvent as ReactPointerEvent,
    type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { cn } from 'cn';
import { openStorageFull } from '@/components/drive/dialogs/storage-full-dialog';
import { ImageEditorMore } from '@/components/drive/viewers/image-editor-more';
import { Notice, Opening } from '@/components/drive/viewers/viewer-parts';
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
import { segmentOn, segmentTrack } from '@/components/ui/segment';
import { deviceSession } from '@/lib/account/device-session';
import { unlockedNow } from '@/lib/auth/auth-view';
import {
    clientFor,
    driveError,
    folderQueryOptions,
    invalidateFolders,
    nodeSize,
    driveClient,
} from '@/lib/drive/drive';
import { RunStopped, SaveRefused, startSaveRun } from '@/lib/drive/runs/save-runs';
import {
    editTargetOf,
    openedTarget,
    saveCopy,
    savedTarget,
    saveVersion,
    sessionSave,
    sessionSaved,
    type EditTarget,
    type StartRun,
} from '@/lib/editor/text-save';
import { Deciding } from '@/lib/images/deciding';
import { IMAGE_EDIT_MAX_BYTES } from '@/lib/images/editable';
import {
    canRecord,
    defaultStroke,
    defaultTextSize,
    EDIT_MAX_OPERATIONS,
    EDIT_COLOURS,
    EDIT_MAX_POINTS,
    EDIT_MAX_TEXT,
    EDIT_RGB,
    editedName,
    editSize,
    type EditColour,
    type EditOp,
    type Rect,
    type Size,
} from '@/lib/images/edit-ops';
import { IMAGE_EDIT_WORDS, openImage, renderImage, type Running } from '@/lib/images/edit-run';
import {
    behind,
    copyAfterStale,
    knownOpened,
    knownSaved,
    nextStep,
    purgeEarlierVersions,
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
import {
    CROP_RATIOS,
    cropOffset,
    drawScreen,
    fitRatio,
    orientedRatio,
    snapCrop,
} from '@/lib/images/edit-screen';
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
 * editing session, with the stale choices; a HEIC always saves a new JPEG beside it; a redaction (or
 * a shared photo's location) asks first, and its default is a new file beside the original, with
 * Replace and delete the original behind a confirmation that names what is lost and who could have
 * it (lib/images/edit-save.ts).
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
    failed: 'This file couldn’t be opened for editing.',
    movedAway: 'This file was moved or deleted, so it can’t be opened here.',
    tryAgain: 'Try again',
    crop: 'Crop',
    rotateLeft: 'Rotate left',
    rotateRight: 'Rotate right',
    flipHorizontal: 'Flip horizontally',
    flipVertical: 'Flip vertically',
    resize: 'Resize',
    redact: 'Redact',
    arrow: 'Arrow',
    box: 'Box',
    highlighter: 'Highlighter',
    text: 'Text',
    undo: 'Undo',
    redo: 'Redo',
    colour: 'Colour',
    apply: 'Apply',
    cancel: 'Cancel',
    add: 'Add',
    width: 'Width',
    height: 'Height',
    resizeTitle: 'Resize image',
    textTitle: 'Add text',
    colours: {
        red: 'Red',
        yellow: 'Yellow',
        blue: 'Blue',
        black: 'Black',
        white: 'White',
    } as Record<EditColour, string>,
    redactedTitle: 'Save the redacted image',
    redactedText:
        'A new version would keep the unredacted original in this file’s history, where anyone who can open the file can see it.',
    locationTitle: 'Save without the location',
    locationText:
        'A new version would keep the original, with its location, in this file’s history, where anyone who can open the file can see it.',
    asNewFile: 'Save as a new file',
    replace: 'Replace and delete the original',
    confirmTitle: 'Delete the original for good?',
    confirmRedacted: 'The unredacted original and its earlier versions are deleted for good.',
    confirmLocation:
        'The original, with its location and camera details, and its earlier versions are deleted for good.',
    couldHaveIt: (who: string) => `${who} could already have opened or kept it.`,
    replaceButton: 'Replace and delete',
    purged: 'Saved. Earlier versions deleted.',
    purgeLeft: 'Saved. An earlier version couldn’t be deleted: delete it from Versions.',
    purgeLeftTitle: 'The original is still in this file’s history',
    purgeUnsupported:
        'Saved. This server can’t yet delete earlier versions only while yours is the newest, so nothing was deleted: delete them from Versions. Whoever runs it needs to update HushOS.',
    ok: 'OK',
    staleTitle: 'This file changed',
    staleText:
        'Someone saved a newer version while you were editing. Your changes aren’t saved yet.',
    goneTitle: 'This file was moved or deleted',
    goneText: 'Your changes aren’t saved yet. Save them as a new file to keep them.',
    onTop: 'Save on top',
    copy: 'Save as a copy',
    theirs: 'Open theirs',
    theirsTitle: 'Discard your changes?',
    theirsText: 'The newer version opens instead, and your changes are lost.',
    discard: 'Discard changes',
    theirsGone: 'This file is no longer there.',
    finishing: 'Finishing your save, then closing',
    tooManyChanges:
        'This edit has 1,000 changes, the most one can hold. Save it, then close and reopen the image to go on.',
};

type Tool = 'none' | 'crop' | 'redact' | 'arrow' | 'box' | 'highlight' | 'text';

type Phase =
    | { kind: 'loading'; progress: ReadProgress | null }
    | { kind: 'failed'; message: string; retry: boolean }
    | { kind: 'editing' };

/* What the editor opened: the version's bytes (held in memory only), what the worker found, the screen's copy. */
type Opened = {
    file: DriveNode;
    bytes: Uint8Array;
    summary: EditOpenSummary;
    bitmap: ImageBitmap;
};

/* What a save renders: the recorded operations, and whether the photo's details go. */
type Edit = { ops: EditOp[]; removeDetails: boolean };
/* An opened image as it is: no operation, its details kept. */
const UNEDITED: Edit = { ops: [], removeDetails: false };

type SessionToken = { opening: number; account: number };
type GuardRef = { readonly current: EditGuard };

const sessionEnding = () => unlockedNow() === null || !deviceSession.open();

async function targetOf(queryClient: QueryClient, file: DriveNode) {
    const listing = await queryClient.fetchQuery({
        ...folderQueryOptions(file.parentId!, file.workspaceId),
        staleTime: 0,
    });
    return { ...editTargetOf(listing, file), children: listing.children };
}

function saveFailure(error: unknown) {
    if (error instanceof RunStopped || error instanceof SaveRefused) return error.message;
    if (error instanceof Error && Object.values(IMAGE_EDIT_WORDS).includes(error.message))
        return error.message;
    return driveError(error);
}

const sameOps = (a: readonly EditOp[], b: readonly EditOp[]) =>
    a.length === b.length && a.every((op, i) => op === b[i]);

const MIME: Record<ConvertFormat, string> = {
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
};

export function ImageEditor({
    node,
    actions,
    guard,
    askDiscard,
    onTarget,
    onDirty,
    onLeave,
    onFinishing,
    onRead,
    onEscape,
}: {
    node: DriveNode;
    actions: HTMLElement | null;
    guard: GuardRef;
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
    const target = useRef<EditTarget>(openedTarget(node));

    /* The recorded operations, what Redo brings back, and the edit as last saved. */
    const [ops, setOps] = useState<EditOp[]>([]);
    const [redo, setRedo] = useState<EditOp[]>([]);
    const [removeDetails, setRemoveDetails] = useState(false);
    const [saved, setSaved] = useState(UNEDITED);
    const opsNow = useRef<EditOp[]>([]);
    useEffect(() => {
        opsNow.current = ops;
    }, [ops]);
    /* How many saves this session has made: a HEIC's first one makes its JPEG. */
    const [saveCount, setSaveCount] = useState(0);
    /* The versions of the file being written that this session knows, for what a save leaves behind it. */
    const known = useRef<Known>(knownOpened(null, UNREAD));
    /* Whether the file being written has a video beside its picture: the photo opened may, a new file saved from it never. */
    const [motion, setMotion] = useState(false);
    const dirty = !sameOps(ops, saved.ops) || removeDetails !== saved.removeDetails;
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
    const [colours, setColours] = useState<
        Record<'arrow' | 'box' | 'highlight' | 'text', EditColour>
    >({
        arrow: 'red',
        box: 'red',
        highlight: 'yellow',
        text: 'red',
    });
    const [redactColour, setRedactColour] = useState<'black' | 'white'>('black');
    const [cropBox, setCropBox] = useState<Rect | null>(null);
    const [cropRatio, setCropRatio] = useState<number | null>(null);
    const [resizing, setResizing] = useState<{ width: string; height: string } | null>(null);
    const [texting, setTexting] = useState<{ x: number; y: number; text: string } | null>(null);

    const [saving, setSaving] = useState(false);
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
    const [stale, setStale] = useState<{
        currentVersionId: string | null;
        attempt: StaleAttempt;
        edit: Edit;
    } | null>(null);
    const [confirmTheirs, setConfirmTheirs] = useState(false);
    const running = useRef<Running<unknown> | null>(null);

    // The screen: the opened copy with the operations played over it.
    const screen = useMemo(
        () =>
            opened
                ? drawScreen(
                      opened.bitmap,
                      { width: opened.summary.width, height: opened.summary.height },
                      ops,
                  )
                : null,
        [opened, ops],
    );
    const size: Size | null = screen?.size ?? null;

    // Read the version afresh, into memory, and open it in the image worker.
    useEffect(() => {
        let active = true;
        let reader: FileReader | null = null;
        let run: Running<unknown> | null = null;
        let bitmap: ImageBitmap | null = null;
        const account = deviceSession.generation();
        const still = () => active && deviceSession.generation() === account;
        void (async () => {
            const listed = await targetOf(queryClient, loadFrom).catch(() => null);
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
                reader = openReader(file, true);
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
                const opening = openImage(bytes, file.name);
                run = opening;
                const { summary, preview, mime } = await opening.result;
                if (!still()) return;
                bitmap = await createImageBitmap(new Blob([preview as BlobPart], { type: mime }));
                if (!still()) {
                    bitmap.close();
                    return;
                }
                target.current = openedTarget(file);
                onRead(file.currentVersion?.id ?? null, file);
                setOpened({ file, bytes, summary, bitmap });
                setOps([]);
                setRedo([]);
                setRemoveDetails(false);
                setSaved(UNEDITED);
                setSaveCount(0);
                known.current = knownOpened(file.currentVersion?.id ?? null, {
                    ops: [],
                    location: summary.location,
                });
                setMotion(summary.motion);
                setPhase({ kind: 'editing' });
            } catch (error) {
                if (!still()) return;
                const message =
                    error instanceof Error &&
                    Object.values(IMAGE_EDIT_WORDS).includes(error.message)
                        ? error.message
                        : imageEditorWords.failed;
                setPhase({ kind: 'failed', message, retry: message === imageEditorWords.failed });
            }
        })();
        return () => {
            active = false;
            run?.cancel();
            void reader?.close();
            bitmap = null;
        };
    }, [loadFrom, attempt, queryClient, onTarget, onRead]);

    // The screen's copy goes with the editor (or the next opening).
    useEffect(() => () => opened?.bitmap.close(), [opened]);

    const token = useCallback(
        (): SessionToken => ({ opening: opening.current, account: deviceSession.generation() }),
        [],
    );
    const live = useCallback(
        (taken: SessionToken) =>
            mounted.current &&
            !guard.current.discarded &&
            !sessionEnding() &&
            deviceSession.generation() === taken.account &&
            opening.current === taken.opening,
        [guard],
    );

    // Leaving with unsaved changes asks; a save on its way is waited for.
    useEffect(
        () => holdPageWhile(() => dirtyNow.current && !guard.current.discarded && !sessionEnding()),
        [guard],
    );
    const beginSaving = useCallback(() => {
        let settle: (landed: boolean) => void = () => {};
        const done = new Promise<boolean>((resolve) => {
            settle = resolve;
        });
        pending.current = { done, settle };
        savingNow.current = true;
        setSaving(true);
    }, []);
    const endSaving = useCallback((landed: boolean) => {
        const was = pending.current;
        pending.current = null;
        savingNow.current = false;
        running.current = null;
        if (mounted.current) setSaving(false);
        was?.settle(landed);
    }, []);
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
    useEffect(() => () => running.current?.cancel(), []);

    const blocker = useBlocker({
        shouldBlockFn: () => {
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

    const record = useCallback(
        (op: EditOp) => {
            if (!size) return;
            // The list's own bound, said rather than drawn: a mark past it would never save.
            if (!canRecord(opsNow.current, op, size)) {
                if (opsNow.current.length >= EDIT_MAX_OPERATIONS)
                    setFailure(imageEditorWords.tooManyChanges);
                return;
            }
            setOps((list) => (canRecord(list, op, size) ? [...list, op] : list));
            setRedo([]);
            setStatus(null);
        },
        [size],
    );
    const undo = useCallback(() => {
        if (savingNow.current || tool === 'crop') return;
        setOps((list) => {
            if (!list.length) return list;
            setRedo((back) => [list.at(-1)!, ...back]);
            return list.slice(0, -1);
        });
    }, [tool]);
    const redoOne = useCallback(() => {
        if (savingNow.current || tool === 'crop') return;
        setRedo((back) => {
            if (!back.length) return back;
            setOps((list) => [...list, back[0]!]);
            return back.slice(1);
        });
    }, [tool]);

    /*
     * Render and save. `mode`: a new version (from `onTopOf`, Save on top's, or the version the
     * session is at), a new file beside the source (`mark` names why), or a new version and then
     * every earlier one deleted (`replace`, once confirmed).
     */
    const save = useCallback(
        async (
            how: (
                | { mode: 'version'; onTopOf?: string }
                | { mode: 'file'; mark: 'none' | 'redacted' | 'no-location'; asCopy?: boolean }
                | { mode: 'replace'; mark: 'redacted' | 'no-location'; onTopOf?: string }
            ) & { edit?: Edit; begun?: boolean },
        ) => {
            const current = opened;
            if (!current || !size || (savingNow.current && !how.begun) || askedToLeave()) {
                if (how.begun) endSaving(false);
                return;
            }
            const taken = token();
            // A confirmed save renders the edit its confirmation described, never one changed since.
            const edit = how.edit ?? { ops, removeDetails };
            const { location } = current.summary;
            const counted = () => {
                setSaved(edit);
                setSaveCount((count) => count + 1);
            };
            const heic = current.summary.kind === 'heif';
            const kind = current.summary.kind;
            const outFormat: ConvertFormat = kind === 'heif' ? 'jpeg' : kind;
            const { file, startedFrom, session, source } = target.current;
            const newName =
                how.mode === 'file'
                    ? how.asCopy
                        ? file.name
                        : (editedName(current.file.name, heic, how.mark) ?? file.name)
                    : file.name;
            let landed = false;
            let purgeComplete = true;
            if (!how.begun) beginSaving();
            setStatus(null);
            setFailure(null);
            let rendered: Awaited<ReturnType<typeof renderImage>['result']> | null = null;
            try {
                const render = renderImage(current.bytes, {
                    ...edit,
                    format: outFormat,
                    name: newName,
                    still: !motion,
                });
                running.current = render;
                rendered = await render.result;
                if (!live(taken)) return;
                const listing = await targetOf(queryClient, file);
                if (!live(taken)) return;
                const bytes = new Uint8Array(rendered.image.bytes);
                const thumbnail = rendered.thumbnail;
                if (how.mode === 'file') {
                    const made = await saveCopy(
                        start,
                        {
                            file,
                            source,
                            folder: listing.folder,
                            bytes,
                            name: newName,
                            mime: MIME[outFormat],
                            thumbnail,
                        },
                        {
                            stillOn: () => live(taken),
                            check: (nodes) => clientFor(file.workspaceId).checkNow(nodes),
                        },
                    );
                    if (!live(taken)) return;
                    landed = true;
                    const located = made.node
                        ? (await targetOf(queryClient, file).catch(() => null))?.children.find(
                              (child) => child.id === made.node?.id,
                          )
                        : undefined;
                    if (!live(taken)) return;
                    // Written to from here on. A copy that can't be found again stays unsaved here, so
                    // the next save asks again rather than writing over the original.
                    if (located) {
                        target.current = savedTarget(target.current, located, made.versionId);
                        known.current = knownOpened(made.versionId, shownBy(edit, location));
                        setMotion(false);
                        onTarget(located);
                        onRead(made.versionId, located);
                        counted();
                    }
                    setStatus(imageEditorWords.savedAs(located?.name ?? newName));
                    void invalidateFolders(queryClient, file.parentId);
                    return;
                }
                const listed = listing.file;
                if (!listed) {
                    setStale({ currentVersionId: null, attempt: attemptOf(how), edit });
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
                    setStale({
                        currentVersionId: result.currentVersionId,
                        attempt: attemptOf(how),
                        edit,
                    });
                    return;
                }
                landed = true;
                target.current = savedTarget(
                    target.current,
                    listed,
                    result.versionId,
                    sessionSaved(using, result.versionId, Date.now()),
                );
                onRead(result.versionId, listed);
                known.current = knownSaved(known.current, result.versionId, edit, location);
                counted();
                void invalidateFolders(queryClient, listed.parentId);
                if (how.mode !== 'replace') {
                    setStatus(imageEditorWords.saved);
                    return;
                }
                // Replace and delete the original: every earlier version, once this one is current.
                const purged = result.versionId
                    ? await purgeEarlierVersions(
                          clientFor(listed.workspaceId),
                          listed,
                          result.versionId,
                      ).catch(() => null)
                    : null;
                if (!live(taken)) return;
                if (purged?.status === 'purged') setStatus(imageEditorWords.purged);
                else {
                    // Saved, but the original may still be in Versions: the editor stays, and says so,
                    // until the person acknowledges it; a close waiting on this save doesn't go on.
                    purgeComplete = false;
                    const words =
                        purged?.status === 'unsupported'
                            ? imageEditorWords.purgeUnsupported
                            : imageEditorWords.purgeLeft;
                    setStatus(words);
                    setPurgeNote(words);
                }
            } catch (error) {
                if (!live(taken)) return;
                if (error instanceof SaveRefused && error.reason === 'no-room' && error.room)
                    openStorageFull();
                setFailure(saveFailure(error));
            } finally {
                rendered?.image.release();
                endSaving(landed && purgeComplete);
            }
        },
        [
            opened,
            size,
            ops,
            removeDetails,
            motion,
            askedToLeave,
            token,
            live,
            beginSaving,
            endSaving,
            queryClient,
            start,
            onTarget,
            onRead,
        ],
    );

    /*
     * How `edit` is saved: the only way from an edit to a save or its question. Where the edit takes
     * something away, the server is asked first, every time: which versions the file has now, and who
     * can open it (after Save as a new file it is the copy, whose versions and sharing are its own).
     * The edit can't change meanwhile, and what can't be told is taken for a version that shows
     * everything and for a shared file. `retry`: Save on top, after `attempt` was refused stale.
     */
    const decide = useCallback(
        async (edit: Edit, retry?: { attempt: StaleAttempt; onTopOf: string | undefined }) => {
            if (!opened || savingNow.current) return;
            const { file, startedFrom } = target.current;
            // A HEIC saves a new JPEG beside it until there is one to write to: never a version of the HEIC.
            const heic = opened.summary.kind === 'heif' && file.id === opened.file.id;
            const onTopOf = retry?.onTopOf;
            const go = (decided: SavePlan) =>
                save(
                    heic
                        ? { mode: 'file', mark: decided.mark, edit, begun: true }
                        : { mode: 'version', edit, onTopOf, begun: true },
                );
            const plan = (left: Shown, whoCanOpen: WhoCanOpen | null) =>
                savePlan({ heic, edit, behind: left, whoCanOpen });
            beginSaving();
            // Nothing an edit can take away is taken away: nothing to ask, and nobody is waited for.
            const most = plan(UNREAD, null);
            if (most.mark === 'none' && retry?.attempt.mode !== 'replace') return go(most);
            const taken = token();
            const told = await deciding.current.ask(() =>
                Promise.all([
                    audienceNow(driveClient, file).catch(() => null),
                    // A new file leaves nothing behind it: its name says what the photo opened has.
                    heic
                        ? (known.current.versions.get(known.current.from ?? '') ?? UNREAD)
                        : clientFor(file.workspaceId)
                              .versionsNow(file)
                              .catch(() => null)
                              .then((listed) =>
                                  behind(known.current, listed, onTopOf ?? startedFrom),
                              ),
                ]),
            );
            if (told === undefined) return;
            if (!live(taken)) return endSaving(false);
            const [who, left] = told ?? [null, UNREAD];
            const decided = plan(left, who);
            const next = nextStep(decided, retry?.attempt ?? null);
            if (next.do === 'save') return go(decided);
            endSaving(false);
            const asked = { reason: next.reason, onTopOf, edit, who };
            if (next.do === 'confirm') setConfirming(asked);
            else setQuestion(asked);
        },
        [opened, save, token, live, beginSaving, endSaving],
    );

    const requestSave = useCallback(() => {
        if (dirty && tool !== 'crop') void decide({ ops, removeDetails });
    }, [dirty, tool, ops, removeDetails, decide]);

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
        texting !== null ||
        purgeNote !== null;
    const keys = phase.kind === 'editing' && !dialogOpen;
    useHotkey('Mod+S', () => requestSave(), { enabled: keys });
    useHotkey('Enter', () => applyCropNow.current(), { enabled: keys && tool === 'crop' });
    // Escape leaves a tool first (the crop unapplied); only then is it the viewer's Close.
    useEffect(() => {
        onEscape(() => {
            if (toolNow.current === 'none') return false;
            setTool('none');
            setCropBox(null);
            return true;
        });
    }, [onEscape]);
    useHotkey('Mod+Z', () => undo(), { enabled: keys });
    useHotkey('Mod+Shift+Z', () => redoOne(), { enabled: keys });

    const openTheirs = useCallback(async () => {
        const { file } = target.current;
        setStatus(null);
        setFailure(null);
        const taken = token();
        const listed = (await targetOf(queryClient, file).catch(() => null))?.file;
        if (!live(taken)) return;
        if (!listed) return setFailure(imageEditorWords.theirsGone);
        opening.current += 1;
        onTarget(listed);
        setOpened(null);
        setOps([]);
        setRedo([]);
        setRemoveDetails(false);
        setSaved(UNEDITED);
        setTool('none');
        setPhase({ kind: 'loading', progress: null });
        setLoadFrom(listed);
    }, [queryClient, token, live, onTarget]);

    // Crop: the box starts as the whole image (or the ratio's largest), kept to a JPEG's grid where that keeps it lossless.
    const grid = useMemo(() => {
        if (!opened?.summary.grid) return null;
        const offset = cropOffset(ops);
        return offset ? { grid: opened.summary.grid, offset } : null;
    }, [opened, ops]);
    /* A free crop of a JPEG kept to its block grid, inward, as it is dragged; a fixed ratio is kept as drawn. */
    const snapped = useCallback(
        (box: Rect) =>
            grid && size && cropRatio === null
                ? (snapCrop(box, grid.offset, grid.grid, size) ?? box)
                : box,
        [grid, size, cropRatio],
    );
    const chooseTool = (next: Tool) => {
        if (!size) return;
        setTool(next);
        if (next === 'crop') {
            setCropRatio(null);
            setCropBox(fitRatio(size, null));
        } else setCropBox(null);
    };
    const applyCrop = () => {
        if (!size || !cropBox) return;
        // The box as shown: kept to the grid while it was dragged, never moved again here.
        const box = cropBox;
        if (
            box.left !== 0 ||
            box.top !== 0 ||
            box.width !== size.width ||
            box.height !== size.height
        )
            record({ op: 'crop', ...box });
        setTool('none');
        setCropBox(null);
    };

    useEffect(() => {
        applyCropNow.current = applyCrop;
    });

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
                          className="min-w-0 truncate text-[13px] text-destructive"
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
                  {phase.kind === 'editing' && (
                      <ImageEditorMore
                          removeDetails={removeDetails}
                          onRemoveDetails={(remove) => {
                              // Never while a save is asked about or on its way: it is of the edit as it was.
                              if (savingNow.current || motion) return;
                              setRemoveDetails(remove);
                              setStatus(null);
                          }}
                          disabled={saving}
                          removable={!motion}
                          notes={[
                              opened?.summary.kind === 'heif' && saveCount === 0
                                  ? imageEditorWords.heic
                                  : null,
                              motion ? IMAGE_EDIT_WORDS.motion : null,
                          ].filter((note) => note !== null)}
                      />
                  )}
                  <Button
                      disabled={!savable}
                      onClick={requestSave}
                      title={`${imageEditorWords.save} (${format('Mod+S')})`}
                  >
                      {saving ? <Spinner /> : <SaveIcon />}
                      {saving ? imageEditorWords.saving : imageEditorWords.save}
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
    else if (screen && size && opened) {
        const annotating =
            tool === 'arrow' || tool === 'box' || tool === 'highlight' || tool === 'text';
        body = (
            <div className="flex min-h-0 flex-1 flex-col" data-image-editor>
                <div
                    role="toolbar"
                    aria-label="Image tools"
                    className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-rule px-3 py-1.5"
                >
                    {tool === 'crop' ? (
                        <>
                            <fieldset
                                className={cn(
                                    'm-0 inline-flex shrink-0 rounded-md border-0 p-0.5',
                                    segmentTrack,
                                )}
                            >
                                <legend className="sr-only">Ratio</legend>
                                {CROP_RATIOS.map(({ label, ratio }) => (
                                    <button
                                        key={label}
                                        type="button"
                                        aria-pressed={cropRatio === ratio}
                                        onClick={() => {
                                            setCropRatio(ratio);
                                            setCropBox(fitRatio(size, orientedRatio(ratio, size)));
                                        }}
                                        className={cn(
                                            'h-8 cursor-pointer rounded-sm px-2.5 text-[13px] font-semibold outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring sm:px-3',
                                            cropRatio === ratio
                                                ? segmentOn
                                                : 'text-muted-foreground hover:text-foreground',
                                        )}
                                    >
                                        {label}
                                    </button>
                                ))}
                            </fieldset>
                            <span className="flex-1" />
                            <Button
                                variant="outline"
                                onClick={() => {
                                    setTool('none');
                                    setCropBox(null);
                                }}
                            >
                                {imageEditorWords.cancel}
                            </Button>
                            <Button variant="outline" onClick={applyCrop}>
                                {imageEditorWords.apply}
                            </Button>
                        </>
                    ) : (
                        <>
                            <ToolButton
                                label={imageEditorWords.crop}
                                onClick={() => chooseTool('crop')}
                                disabled={saving}
                            >
                                <CropIcon />
                            </ToolButton>
                            <ToolButton
                                label={imageEditorWords.rotateLeft}
                                onClick={() => record({ op: 'rotate', turns: 3 })}
                                disabled={saving}
                            >
                                <RotateCcwIcon />
                            </ToolButton>
                            <ToolButton
                                label={imageEditorWords.rotateRight}
                                onClick={() => record({ op: 'rotate', turns: 1 })}
                                disabled={saving}
                            >
                                <RotateCwIcon />
                            </ToolButton>
                            <ToolButton
                                label={imageEditorWords.flipHorizontal}
                                onClick={() => record({ op: 'flip', direction: 'horizontal' })}
                                disabled={saving}
                            >
                                <FlipHorizontal2Icon />
                            </ToolButton>
                            <ToolButton
                                label={imageEditorWords.flipVertical}
                                onClick={() => record({ op: 'flip', direction: 'vertical' })}
                                disabled={saving}
                            >
                                <FlipVertical2Icon />
                            </ToolButton>
                            <ToolButton
                                label={imageEditorWords.resize}
                                onClick={() =>
                                    setResizing({
                                        width: String(size.width),
                                        height: String(size.height),
                                    })
                                }
                                disabled={saving}
                            >
                                <ScalingIcon />
                            </ToolButton>
                            <span className="mx-1 h-6 w-px shrink-0 bg-rule" aria-hidden="true" />
                            <ToolButton
                                label={imageEditorWords.redact}
                                pressed={tool === 'redact'}
                                onClick={() => chooseTool(tool === 'redact' ? 'none' : 'redact')}
                                disabled={saving}
                            >
                                <SquareSquareIcon />
                            </ToolButton>
                            <ToolButton
                                label={imageEditorWords.arrow}
                                pressed={tool === 'arrow'}
                                onClick={() => chooseTool(tool === 'arrow' ? 'none' : 'arrow')}
                                disabled={saving}
                            >
                                <MoveUpRightIcon />
                            </ToolButton>
                            <ToolButton
                                label={imageEditorWords.box}
                                pressed={tool === 'box'}
                                onClick={() => chooseTool(tool === 'box' ? 'none' : 'box')}
                                disabled={saving}
                            >
                                <SquareIcon />
                            </ToolButton>
                            <ToolButton
                                label={imageEditorWords.highlighter}
                                pressed={tool === 'highlight'}
                                onClick={() =>
                                    chooseTool(tool === 'highlight' ? 'none' : 'highlight')
                                }
                                disabled={saving}
                            >
                                <HighlighterIcon />
                            </ToolButton>
                            {/* Text is drawn by the worker's OffscreenCanvas: offered only where there is one. */}
                            {typeof OffscreenCanvas === 'function' && (
                                <ToolButton
                                    label={imageEditorWords.text}
                                    pressed={tool === 'text'}
                                    onClick={() => chooseTool(tool === 'text' ? 'none' : 'text')}
                                    disabled={saving}
                                >
                                    <TypeIcon />
                                </ToolButton>
                            )}
                            {(annotating || tool === 'redact') && (
                                <Swatches
                                    colours={tool === 'redact' ? ['black', 'white'] : EDIT_COLOURS}
                                    value={
                                        tool === 'redact'
                                            ? redactColour
                                            : colours[tool as keyof typeof colours]
                                    }
                                    onChange={(colour) =>
                                        tool === 'redact'
                                            ? setRedactColour(colour as 'black' | 'white')
                                            : setColours((was) => ({ ...was, [tool]: colour }))
                                    }
                                />
                            )}
                            <span className="flex-1" />
                            <ToolButton
                                label={imageEditorWords.undo}
                                onClick={undo}
                                disabled={saving || ops.length === 0}
                                shortcut={format('Mod+Z')}
                            >
                                <Undo2Icon />
                            </ToolButton>
                            <ToolButton
                                label={imageEditorWords.redo}
                                onClick={redoOne}
                                disabled={saving || redo.length === 0}
                                shortcut={format('Mod+Shift+Z')}
                            >
                                <Redo2Icon />
                            </ToolButton>
                        </>
                    )}
                </div>
                <Stage
                    screen={screen.canvas}
                    size={size}
                    tool={tool}
                    cropBox={cropBox}
                    cropRatio={orientedRatio(cropRatio, size)}
                    onCropBox={(box) => setCropBox(snapped(box))}
                    colour={
                        tool === 'redact'
                            ? redactColour
                            : (colours[tool as keyof typeof colours] ?? 'red')
                    }
                    onRecord={record}
                    onText={(x, y) => setTexting({ x, y, text: '' })}
                    disabled={saving}
                />
            </div>
        );
    }

    const gone = stale !== null && stale.currentVersionId === null;
    const confirmWho = confirming && whoCouldHaveIt(confirming.who);
    return (
        <>
            {header}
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
                            <Button type="submit">{imageEditorWords.resize}</Button>
                        </DialogFooter>
                    </form>
                </DialogContent>
            </Dialog>
            <Dialog open={texting !== null} onOpenChange={(open) => !open && setTexting(null)}>
                <DialogContent className="sm:max-w-sm">
                    <form
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (!texting || !size || !texting.text.trim()) return;
                            record({
                                op: 'text',
                                x: texting.x,
                                y: texting.y,
                                text: texting.text,
                                colour: colours.text,
                                size: defaultTextSize(size),
                            });
                            setTexting(null);
                        }}
                    >
                        <DialogHeader>
                            <DialogTitle>{imageEditorWords.textTitle}</DialogTitle>
                        </DialogHeader>
                        <div className="my-4 grid gap-1.5">
                            <Label htmlFor="image-text">{imageEditorWords.text}</Label>
                            <Input
                                id="image-text"
                                maxLength={EDIT_MAX_TEXT}
                                value={texting?.text ?? ''}
                                onChange={(event) =>
                                    setTexting((was) => was && { ...was, text: event.target.value })
                                }
                            />
                        </div>
                        <DialogFooter>
                            <Button
                                type="button"
                                variant="outline"
                                onClick={() => setTexting(null)}
                            >
                                {imageEditorWords.cancel}
                            </Button>
                            <Button type="submit">{imageEditorWords.add}</Button>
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
                        <Button
                            variant="outline"
                            onClick={() => {
                                if (question) setConfirming(question);
                                setQuestion(null);
                            }}
                        >
                            {imageEditorWords.replace}
                        </Button>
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
            <AlertDialog
                open={stale !== null && !confirmTheirs}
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
                            variant={gone ? 'default' : 'outline'}
                            onClick={() => {
                                if (!stale) return;
                                setStale(null);
                                void save({ ...copyAfterStale(stale.attempt), edit: stale.edit });
                            }}
                        >
                            {imageEditorWords.copy}
                        </Button>
                        {!gone && (
                            <Button
                                onClick={() => {
                                    if (!stale) return;
                                    setStale(null);
                                    void decide(stale.edit, {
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
 * on top of (after a stale save); `who` could have opened the original, as asked for this question.
 */
type Asked = {
    reason: Exclude<SaveQuestion, null>;
    onTopOf: string | undefined;
    edit: Edit;
    who: WhoCanOpen | null;
};

/* What a refused save was, for its stale choices. */
function attemptOf(how: { mode: string; mark?: string }): StaleAttempt {
    return how.mode === 'replace' && (how.mark === 'redacted' || how.mark === 'no-location')
        ? { mode: 'replace', mark: how.mark }
        : { mode: 'version' };
}

function ToolButton({
    label,
    onClick,
    pressed,
    disabled,
    shortcut,
    children,
}: {
    label: string;
    onClick: () => void;
    pressed?: boolean;
    disabled?: boolean;
    shortcut?: string;
    children: ReactNode;
}) {
    return (
        <Button
            variant="ghost"
            size="icon"
            aria-label={label}
            title={shortcut ? `${label} (${shortcut})` : label}
            aria-pressed={pressed}
            disabled={disabled}
            onClick={onClick}
            className={cn(pressed && 'bg-foreground/10 text-foreground')}
        >
            {children}
        </Button>
    );
}

function Swatches({
    colours,
    value,
    onChange,
}: {
    colours: readonly EditColour[];
    value: EditColour;
    onChange: (colour: EditColour) => void;
}) {
    return (
        <fieldset className="m-0 ml-1 inline-flex shrink-0 items-center gap-1 border-0 p-0">
            <legend className="sr-only">{imageEditorWords.colour}</legend>
            {colours.map((colour) => (
                <button
                    key={colour}
                    type="button"
                    aria-label={imageEditorWords.colours[colour]}
                    aria-pressed={value === colour}
                    title={imageEditorWords.colours[colour]}
                    onClick={() => onChange(colour)}
                    className={cn(
                        'size-7 cursor-pointer rounded-full border border-rule outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring pointer-coarse:size-9',
                        value === colour &&
                            'ring-2 ring-foreground ring-offset-2 ring-offset-background',
                    )}
                    style={{ backgroundColor: `rgb(${EDIT_RGB[colour].join(' ')})` }}
                />
            ))}
        </fieldset>
    );
}

type Drag =
    | { kind: 'rect'; x0: number; y0: number; x1: number; y1: number }
    | { kind: 'arrow'; x0: number; y0: number; x1: number; y1: number }
    | { kind: 'line'; points: [number, number][] }
    | { kind: 'crop'; handle: string; start: Rect; x0: number; y0: number };

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/*
 * The picture, fitted to the space, with an SVG over it in the image's full-resolution pixels: the
 * crop box and its handles, and the mark being drawn, so a gesture's coordinates are the saved
 * image's own.
 */
function Stage({
    screen,
    size,
    tool,
    cropBox,
    cropRatio,
    onCropBox,
    colour,
    onRecord,
    onText,
    disabled,
}: {
    screen: HTMLCanvasElement;
    size: Size;
    tool: Tool;
    cropBox: Rect | null;
    cropRatio: number | null;
    onCropBox: (box: Rect) => void;
    colour: EditColour;
    onRecord: (op: EditOp) => void;
    onText: (x: number, y: number) => void;
    disabled: boolean;
}) {
    const box = useRef<HTMLDivElement>(null);
    const svg = useRef<SVGSVGElement>(null);
    const [space, setSpace] = useState<{ width: number; height: number } | null>(null);
    const [drag, setDrag] = useState<Drag | null>(null);
    useLayoutEffect(() => {
        const element = box.current;
        if (!element) return;
        const observer = new ResizeObserver(() =>
            setSpace({ width: element.clientWidth, height: element.clientHeight }),
        );
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    /*
     * The screen's canvas drawn into the one on the page: when that canvas mounts (once the space
     * is measured, after the first render) and whenever the screen changes. A ref, not an effect on
     * `screen` alone, which ran before the canvas was there and left it blank until the first edit.
     */
    const canvas = useCallback(
        (target: HTMLCanvasElement | null) => {
            if (!target) return;
            target.width = screen.width;
            target.height = screen.height;
            target.getContext('2d')?.drawImage(screen, 0, 0);
        },
        [screen],
    );
    const fit = space
        ? Math.min((space.width - 32) / size.width, (space.height - 32) / size.height)
        : 0;
    const shown = { width: Math.max(1, size.width * fit), height: Math.max(1, size.height * fit) };
    // One screen pixel in the image's pixels: handles and hairlines keep their size on screen.
    const unit = fit > 0 ? 1 / fit : 1;

    const point = (event: ReactPointerEvent) => {
        const element = svg.current!;
        const matrix = element.getScreenCTM();
        if (!matrix) return [0, 0] as const;
        const at = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
        return [at.x, at.y] as const;
    };

    const down = (event: ReactPointerEvent<SVGSVGElement>, handle?: string) => {
        if (disabled || event.button !== 0) return;
        const [x, y] = point(event);
        const ix = Math.round(clamp(x, 0, size.width));
        const iy = Math.round(clamp(y, 0, size.height));
        if (tool === 'crop' && cropBox && handle) {
            setDrag({ kind: 'crop', handle, start: cropBox, x0: x, y0: y });
        } else if (tool === 'redact' || tool === 'box') {
            setDrag({ kind: 'rect', x0: ix, y0: iy, x1: ix, y1: iy });
        } else if (tool === 'arrow') {
            setDrag({
                kind: 'arrow',
                x0: Math.round(x),
                y0: Math.round(y),
                x1: Math.round(x),
                y1: Math.round(y),
            });
        } else if (tool === 'highlight') {
            setDrag({ kind: 'line', points: [[Math.round(x), Math.round(y)]] });
        } else if (tool === 'text') {
            onText(Math.round(x), Math.round(y));
            return;
        } else return;
        event.currentTarget.setPointerCapture(event.pointerId);
        event.preventDefault();
    };

    const move = (event: ReactPointerEvent<SVGSVGElement>) => {
        if (!drag) return;
        const [x, y] = point(event);
        if (drag.kind === 'rect')
            setDrag({
                ...drag,
                x1: Math.round(clamp(x, 0, size.width)),
                y1: Math.round(clamp(y, 0, size.height)),
            });
        else if (drag.kind === 'arrow') setDrag({ ...drag, x1: Math.round(x), y1: Math.round(y) });
        else if (drag.kind === 'line') {
            const last = drag.points.at(-1)!;
            const next: [number, number] = [Math.round(x), Math.round(y)];
            // Points closer than a screen pixel add nothing a person can see.
            if (
                Math.hypot(next[0] - last[0], next[1] - last[1]) >= unit &&
                drag.points.length < EDIT_MAX_POINTS
            )
                setDrag({ kind: 'line', points: [...drag.points, next] });
        } else if (drag.kind === 'crop') onCropBox(dragCrop(drag, x, y, size, cropRatio));
    };

    const up = () => {
        if (!drag) return;
        setDrag(null);
        if (drag.kind === 'rect') {
            const rect = {
                left: Math.min(drag.x0, drag.x1),
                top: Math.min(drag.y0, drag.y1),
                width: Math.abs(drag.x1 - drag.x0),
                height: Math.abs(drag.y1 - drag.y0),
            };
            // A tap isn't a box: at least two screen pixels each way.
            if (rect.width < 2 * unit || rect.height < 2 * unit) return;
            if (tool === 'redact')
                onRecord({ op: 'redact', ...rect, colour: colour === 'white' ? 'white' : 'black' });
            else onRecord({ op: 'box', ...rect, colour, stroke: defaultStroke('box', size) });
        } else if (drag.kind === 'arrow') {
            if (Math.hypot(drag.x1 - drag.x0, drag.y1 - drag.y0) < 4 * unit) return;
            onRecord({
                op: 'arrow',
                x1: drag.x0,
                y1: drag.y0,
                x2: drag.x1,
                y2: drag.y1,
                colour,
                stroke: defaultStroke('arrow', size),
            });
        } else if (drag.kind === 'line') {
            onRecord({
                op: 'highlight',
                points: drag.points,
                colour,
                stroke: defaultStroke('highlight', size),
            });
        }
    };

    const stroke = (kind: 'arrow' | 'box' | 'highlight') => defaultStroke(kind, size);
    const ink = `rgb(${EDIT_RGB[colour].join(' ')})`;
    const handles = cropBox
        ? ([
              ['nw', cropBox.left, cropBox.top],
              ['n', cropBox.left + cropBox.width / 2, cropBox.top],
              ['ne', cropBox.left + cropBox.width, cropBox.top],
              ['e', cropBox.left + cropBox.width, cropBox.top + cropBox.height / 2],
              ['se', cropBox.left + cropBox.width, cropBox.top + cropBox.height],
              ['s', cropBox.left + cropBox.width / 2, cropBox.top + cropBox.height],
              ['sw', cropBox.left, cropBox.top + cropBox.height],
              ['w', cropBox.left, cropBox.top + cropBox.height / 2],
          ] as const)
        : [];
    return (
        <div
            ref={box}
            className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-muted"
        >
            {fit > 0 && (
                <div className="relative" style={{ width: shown.width, height: shown.height }}>
                    <canvas
                        ref={canvas}
                        aria-hidden="true"
                        className="absolute inset-0 size-full"
                        // The checkerboard shows transparency.
                        style={{
                            backgroundImage:
                                'repeating-conic-gradient(var(--color-muted) 0% 25%, var(--color-background) 0% 50%)',
                            backgroundSize: '16px 16px',
                        }}
                    />
                    <svg
                        ref={svg}
                        role="img"
                        aria-label="Image being edited"
                        data-image-stage
                        viewBox={`0 0 ${size.width} ${size.height}`}
                        preserveAspectRatio="none"
                        className={cn(
                            'absolute inset-0 size-full touch-none select-none',
                            tool !== 'none' && tool !== 'crop' && 'cursor-crosshair',
                        )}
                        onPointerDown={(event) => down(event, tool === 'crop' ? 'move' : undefined)}
                        onPointerMove={move}
                        onPointerUp={up}
                        onPointerCancel={() => setDrag(null)}
                    >
                        {tool === 'crop' && cropBox && (
                            <>
                                <path
                                    fill="rgb(0 0 0 / 0.5)"
                                    fillRule="evenodd"
                                    d={`M0 0H${size.width}V${size.height}H0Z M${cropBox.left} ${cropBox.top}h${cropBox.width}v${cropBox.height}h${-cropBox.width}Z`}
                                    pointerEvents="none"
                                />
                                <rect
                                    {...{
                                        x: cropBox.left,
                                        y: cropBox.top,
                                        width: cropBox.width,
                                        height: cropBox.height,
                                    }}
                                    fill="transparent"
                                    stroke="white"
                                    strokeWidth={2 * unit}
                                    className="cursor-move"
                                    data-crop-box
                                />
                                {handles.map(([name, x, y]) => (
                                    <rect
                                        key={name}
                                        data-crop-handle={name}
                                        x={x - 8 * unit}
                                        y={y - 8 * unit}
                                        width={16 * unit}
                                        height={16 * unit}
                                        fill="white"
                                        stroke="black"
                                        strokeWidth={unit}
                                        style={{ cursor: `${name}-resize` }}
                                        onPointerDown={(event) => {
                                            event.stopPropagation();
                                            down(
                                                event as unknown as ReactPointerEvent<SVGSVGElement>,
                                                name,
                                            );
                                            svg.current?.setPointerCapture(event.pointerId);
                                        }}
                                    />
                                ))}
                            </>
                        )}
                        {drag?.kind === 'rect' && (
                            <rect
                                x={Math.min(drag.x0, drag.x1)}
                                y={Math.min(drag.y0, drag.y1)}
                                width={Math.abs(drag.x1 - drag.x0)}
                                height={Math.abs(drag.y1 - drag.y0)}
                                fill={tool === 'redact' ? ink : 'none'}
                                stroke={ink}
                                strokeWidth={tool === 'redact' ? 0 : stroke('box')}
                            />
                        )}
                        {drag?.kind === 'arrow' && (
                            <line
                                x1={drag.x0}
                                y1={drag.y0}
                                x2={drag.x1}
                                y2={drag.y1}
                                stroke={ink}
                                strokeWidth={stroke('arrow')}
                                strokeLinecap="round"
                            />
                        )}
                        {drag?.kind === 'line' && (
                            <polyline
                                points={drag.points.map((p) => p.join(',')).join(' ')}
                                fill="none"
                                stroke={ink}
                                strokeOpacity={0.4}
                                strokeWidth={stroke('highlight')}
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            />
                        )}
                    </svg>
                </div>
            )}
        </div>
    );
}

/* The crop box after a drag of its body or one of its handles, inside the image and at its ratio. */
function dragCrop(
    drag: Extract<Drag, { kind: 'crop' }>,
    x: number,
    y: number,
    size: Size,
    ratio: number | null,
): Rect {
    const dx = x - drag.x0;
    const dy = y - drag.y0;
    const s = drag.start;
    if (drag.handle === 'move') {
        return {
            ...s,
            left: Math.round(clamp(s.left + dx, 0, size.width - s.width)),
            top: Math.round(clamp(s.top + dy, 0, size.height - s.height)),
        };
    }
    let left = s.left;
    let top = s.top;
    let right = s.left + s.width;
    let bottom = s.top + s.height;
    if (drag.handle.includes('w')) left = clamp(s.left + dx, 0, right - 1);
    if (drag.handle.includes('e')) right = clamp(right + dx, left + 1, size.width);
    if (drag.handle.includes('n')) top = clamp(s.top + dy, 0, bottom - 1);
    if (drag.handle.includes('s')) bottom = clamp(bottom + dy, top + 1, size.height);
    if (ratio !== null) {
        // The side dragged leads; the other follows, held inside the image.
        let width = right - left;
        let height = bottom - top;
        if (drag.handle === 'n' || drag.handle === 's') width = height * ratio;
        else height = width / ratio;
        const maxWidth = drag.handle.includes('w') ? right : size.width - left;
        const maxHeight = drag.handle.includes('n') ? bottom : size.height - top;
        if (width > maxWidth) {
            width = maxWidth;
            height = width / ratio;
        }
        if (height > maxHeight) {
            height = maxHeight;
            width = height * ratio;
        }
        if (drag.handle.includes('w')) left = right - width;
        else right = left + width;
        if (drag.handle.includes('n')) top = bottom - height;
        else bottom = top + height;
    }
    const rect = {
        left: Math.round(left),
        top: Math.round(top),
        width: Math.max(1, Math.round(right - left)),
        height: Math.max(1, Math.round(bottom - top)),
    };
    rect.width = Math.min(rect.width, size.width - rect.left);
    rect.height = Math.min(rect.height, size.height - rect.top);
    return rect;
}
