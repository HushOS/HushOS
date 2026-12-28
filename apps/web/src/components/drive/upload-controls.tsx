import type { DriveNode } from '@hushos/drive/client';
import { dropTargetForExternal } from '@atlaskit/pragmatic-drag-and-drop/external/adapter';
import { containsFiles } from '@atlaskit/pragmatic-drag-and-drop/external/file';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { FileUpIcon } from 'lucide-react';
import { useEffect, useImperativeHandle, useRef, useState, type Ref, type RefObject } from 'react';
import { isTyping } from '@/components/drive/shortcuts';
import { toast } from '@/components/ui/toast';
import {
    collectDroppedFiles,
    filesFromInput,
    namePastedImages,
} from '@/lib/drive/transfers/dropped-files';
import { driveError } from '@/lib/drive/drive';
import { enqueueDropped, enqueueOnceReady, type QueuedFile } from '@/lib/drive/transfers/uploads';
import { isEmpty, NothingUploaded, type HeldPlace } from '@/lib/drive/transfers/held-files';
import type { Dropped } from '@/lib/drive/transfers/dropped-files';

export type UploadPicker = { pickFiles: () => void; pickFolder: () => void };

/*
 * The pickers behind Add: files, or a whole folder. They are hidden inputs, so the
 * Add menu, the palette, the folder's own menu and the empty state can all open
 * them through the handle.
 */
export function UploadInputs({
    folder,
    known,
    handle,
    onQueued,
    onPicked,
}: {
    folder: DriveNode;
    known: DriveNode[];
    handle?: Ref<UploadPicker>;
    /* The files of one choice that are on their way, once each name that was taken is settled. */
    onQueued?: (files: QueuedFile[]) => void;
    /* Has them instead: nothing goes up until it says so. */
    onPicked?: (files: File[]) => void;
}) {
    const queryClient = useQueryClient();
    const files = useRef<HTMLInputElement>(null);
    const directory = useRef<HTMLInputElement>(null);
    useImperativeHandle(handle, () => ({
        pickFiles: () => files.current?.click(),
        pickFolder: () => directory.current?.click(),
    }));
    async function picked(input: HTMLInputElement) {
        const list = Array.from(input.files ?? []);
        input.value = '';
        if (!list.length) return;
        if (onPicked) return onPicked(list);
        try {
            const queued = await enqueueDropped(queryClient, folder, filesFromInput(list), known);
            onQueued?.(queued);
        } catch (error) {
            toast.add({
                type: 'error',
                title: 'Couldn’t start the upload',
                description: driveError(error),
            });
        }
    }
    return (
        <>
            <input
                ref={files}
                type="file"
                multiple
                hidden
                onChange={(event) => void picked(event.currentTarget)}
            />
            <input
                ref={directory}
                type="file"
                hidden
                {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
                onChange={(event) => void picked(event.currentTarget)}
            />
        </>
    );
}

/*
 * Where files dropped or pasted on a page go: the folder it lists, or, while the page still waits
 * for that folder, the place alone (`waiting`), and they go in once it is ready (held-files.ts).
 */
type Into = {
    folder: DriveNode | undefined;
    known: DriveNode[];
    waiting?: HeldPlace;
};
async function take(queryClient: QueryClient, into: Into, gathered: Promise<Dropped>) {
    try {
        if (into.folder) {
            const dropped = await gathered;
            if (isEmpty(dropped)) return;
            await enqueueDropped(queryClient, into.folder, dropped, into.known);
        } else if (into.waiting) await enqueueOnceReady(queryClient, into.waiting, gathered);
    } catch (error) {
        toast.add({
            type: 'error',
            title:
                error instanceof NothingUploaded
                    ? 'Nothing was uploaded'
                    : 'Couldn’t start the upload',
            description: driveError(error),
        });
    }
}

/*
 * Makes an element accept files from the desktop. Folders arrive as entries and
 * are walked; the browser only exposes them during the drop, so items are read
 * synchronously before anything awaits. Files dropped beside it stay out of the
 * browser too (lib/platform/stray-drops.ts).
 */
export function useDropZone(
    ref: RefObject<HTMLElement | null>,
    folder: DriveNode | undefined,
    known: DriveNode[],
    waiting?: HeldPlace,
) {
    const queryClient = useQueryClient();
    const [over, setOver] = useState(false);
    const latest = useRef<Into>({ folder, known, waiting });
    useEffect(() => {
        latest.current = { folder, known, waiting };
    });
    useEffect(() => {
        const element = ref.current;
        if (!element) return;
        return dropTargetForExternal({
            element,
            canDrop: ({ source }) =>
                containsFiles({ source }) &&
                Boolean(latest.current.folder ?? latest.current.waiting),
            onDragEnter: () => setOver(true),
            onDragLeave: () => setOver(false),
            onDrop: ({ source }) => {
                setOver(false);
                void take(queryClient, latest.current, collectDroppedFiles([...source.items]));
            },
        });
    }, [ref, queryClient]);
    return over;
}

/* Over the page while files are dragged across it: where they would go. */
export function DropNotice({ title }: { title: string }) {
    return (
        <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-3 top-0 bottom-3 z-20 flex flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-primary bg-[color-mix(in_oklab,var(--accent)_88%,transparent)] sm:inset-x-6 sm:bottom-6"
        >
            <FileUpIcon className="size-8 text-primary" strokeWidth={1.8} />
            <p className="px-6 text-center text-xl font-bold text-accent-foreground">
                {/* A folder still being opened may have no name to show yet. */}
                {title ? `Drop to add to “${title}”` : 'Drop to add here'}
            </p>
        </div>
    );
}

/*
 * Files and pictures pasted on the page go into its folder, as a drop does: what was copied in
 * Finder or Explorer, or a screenshot. A paste into a text field or a dialog stays theirs, and
 * so does text alone. The clipboard is readable only during the event, so its items are read
 * before anything awaits.
 */
export function usePasteUpload(
    ref: RefObject<HTMLElement | null>,
    folder: DriveNode | undefined,
    known: DriveNode[],
    enabled: boolean,
    waiting?: HeldPlace,
) {
    const queryClient = useQueryClient();
    const latest = useRef<Into & { enabled: boolean }>({ folder, known, waiting, enabled });
    useEffect(() => {
        latest.current = { folder, known, waiting, enabled };
    });
    useEffect(() => {
        const onPaste = (event: ClipboardEvent) => {
            const into = latest.current;
            if (!(into.folder ?? into.waiting) || !into.enabled || event.defaultPrevented) return;
            if (isTyping(event.target)) return;
            if (
                event.target instanceof Element &&
                event.target.closest('[role=dialog], [role=alertdialog]')
            )
                return;
            // A page still hidden behind its loading line takes nothing (DriveShell).
            if (!ref.current?.getClientRects().length) return;
            const items = [...(event.clipboardData?.items ?? [])].filter(
                (item) => item.kind === 'file',
            );
            if (!items.length) return;
            event.preventDefault();
            const at = new Date();
            const gathered = collectDroppedFiles(items);
            void take(
                queryClient,
                into,
                gathered.then((pasted) => namePastedImages(pasted, at)),
            );
        };
        document.addEventListener('paste', onPaste);
        return () => document.removeEventListener('paste', onPaste);
    }, [ref, queryClient]);
}
