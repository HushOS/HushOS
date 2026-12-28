import type { DriveNode } from '@hushos/drive/client';
import { dropTargetForExternal } from '@atlaskit/pragmatic-drag-and-drop/external/adapter';
import { containsFiles } from '@atlaskit/pragmatic-drag-and-drop/external/file';
import { preventUnhandled } from '@atlaskit/pragmatic-drag-and-drop/prevent-unhandled';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useImperativeHandle, useRef, useState, type Ref, type RefObject } from 'react';
import { isTyping } from '@/components/drive/shortcuts';
import { toast } from '@/components/ui/toast';
import {
    collectDroppedFiles,
    filesFromInput,
    namePastedImages,
} from '@/lib/drive/transfers/dropped-files';
import { driveError } from '@/lib/drive/drive';
import { enqueueDropped, type QueuedFile } from '@/lib/drive/transfers/uploads';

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
 * Makes an element accept files from the desktop. Folders arrive as entries and
 * are walked; the browser only exposes them during the drop, so items are read
 * synchronously before anything awaits.
 */
export function useDropZone(
    ref: RefObject<HTMLElement | null>,
    folder: DriveNode | undefined,
    known: DriveNode[],
) {
    const queryClient = useQueryClient();
    const [over, setOver] = useState(false);
    const latest = useRef({ folder, known });
    useEffect(() => {
        latest.current = { folder, known };
    }, [folder, known]);
    useEffect(() => {
        const element = ref.current;
        if (!element) return;
        return dropTargetForExternal({
            element,
            canDrop: ({ source }) =>
                containsFiles({ source }) && latest.current.folder !== undefined,
            onDragEnter: () => {
                setOver(true);
                // Without this the browser would open a file dropped outside a target.
                preventUnhandled.start();
            },
            onDragLeave: () => {
                setOver(false);
                preventUnhandled.stop();
            },
            onDrop: ({ source }) => {
                setOver(false);
                preventUnhandled.stop();
                const target = latest.current.folder;
                if (!target) return;
                const items = [...source.items];
                void collectDroppedFiles(items)
                    .then((dropped) => {
                        if (!dropped.files.length && !dropped.folders.length) return;
                        return enqueueDropped(queryClient, target, dropped, latest.current.known);
                    })
                    .catch((error: unknown) =>
                        toast.add({
                            type: 'error',
                            title: 'Couldn’t start the upload',
                            description: driveError(error),
                        }),
                    );
            },
        });
    }, [ref, queryClient]);
    return over;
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
) {
    const queryClient = useQueryClient();
    const latest = useRef({ folder, known, enabled });
    useEffect(() => {
        latest.current = { folder, known, enabled };
    }, [folder, known, enabled]);
    useEffect(() => {
        const onPaste = (event: ClipboardEvent) => {
            const { folder: target, known: children, enabled: on } = latest.current;
            if (!target || !on || event.defaultPrevented) return;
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
            void collectDroppedFiles(items)
                .then((pasted) => {
                    if (!pasted.files.length && !pasted.folders.length) return;
                    return enqueueDropped(
                        queryClient,
                        target,
                        namePastedImages(pasted, at),
                        children,
                    );
                })
                .catch((error: unknown) =>
                    toast.add({
                        type: 'error',
                        title: 'Couldn’t start the upload',
                        description: driveError(error),
                    }),
                );
        };
        document.addEventListener('paste', onPaste);
        return () => document.removeEventListener('paste', onPaste);
    }, [ref, queryClient]);
}
