import type { DriveNode, FolderListing } from '@hushos/drive/client';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine';
import {
    dropTargetForExternal,
    monitorForExternal,
    type ExternalDragPayload,
} from '@atlaskit/pragmatic-drag-and-drop/external/adapter';
import { containsFiles } from '@atlaskit/pragmatic-drag-and-drop/external/file';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { FileUpIcon } from 'lucide-react';
import {
    useCallback,
    useEffect,
    useImperativeHandle,
    useRef,
    useState,
    useSyncExternalStore,
    type Ref,
    type RefObject,
} from 'react';
import { useDrive } from '@/components/drive/drive-shell';
import { isTyping } from '@/components/drive/shortcuts';
import { toast } from '@/components/ui/toast';
import {
    collectDroppedFiles,
    filesFromInput,
    namePastedImages,
} from '@/lib/drive/transfers/dropped-files';
import { driveError, driveKeys, sharedQueryOptions } from '@/lib/drive/drive';
import { folderAt } from '@/lib/drive/folder-address';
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

/* A page that takes files dropped or pasted on it, and the folder it is of. */
type TakingPage = {
    folderId: string;
    /* What it is called there; empty while the page doesn't know yet. */
    title: string;
    /* The folder and what it holds, once it may be added to. */
    folder: DriveNode | undefined;
    known: DriveNode[];
    /* Until that is known, the place alone: files go in once it is ready (held-files.ts). */
    waiting?: HeldPlace;
};
type Into = Pick<TakingPage, 'folder' | 'known' | 'waiting'>;

/*
 * Where files given to the page this moment go. The address decides: once it names another folder, that
 * one is where the person is going, though the page they left still stands, and files wait for it.
 */
function useWhereNow(page: TakingPage) {
    const router = useRouter();
    const { rootId } = useDrive();
    const latest = useRef(page);
    useEffect(() => {
        latest.current = page;
    });
    return useCallback((): Into | null => {
        const at = folderAt(router.history.location.pathname, rootId);
        const own = latest.current;
        if (at?.folderId !== own.folderId)
            return at && { folder: undefined, known: [], waiting: at };
        return own.folder || own.waiting ? own : null;
    }, [router, rootId]);
}

/* The name of a folder this page isn't of, where something read here already says it; empty otherwise. */
function nameHere(queryClient: QueryClient, { folderId }: HeldPlace) {
    const listings = queryClient.getQueriesData<FolderListing>({
        queryKey: [...driveKeys.all, 'folder'],
    });
    for (const [, listed] of listings) {
        const node =
            listed &&
            [listed.folder, ...listed.ancestors, ...listed.children].find(
                ({ id, openError }) => id === folderId && !openError,
            );
        if (node) return node.name;
    }
    const mounts = queryClient.getQueryData(sharedQueryOptions.queryKey);
    return mounts?.find(({ node, error }) => node.id === folderId && !error)?.node.name ?? '';
}
/*
 * What the notice over the page calls the folder files would go into now: empty while its name isn't
 * known, null where they would go nowhere.
 */
function useTitleNow(page: TakingPage) {
    const { history } = useRouter();
    const { rootId } = useDrive();
    const queryClient = useQueryClient();
    const pathname = useSyncExternalStore(
        history.subscribe,
        () => history.location.pathname,
        () => history.location.pathname,
    );
    const at = folderAt(pathname, rootId);
    if (!at) return null;
    if (at.folderId === page.folderId) return page.folder || page.waiting ? page.title : null;
    return at.folderId === rootId ? 'My files' : nameHere(queryClient, at);
}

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
 * Drops already taken, by what was dropped. A page out of the document may still be heard for a moment
 * beside the one in its place: each drop is the first's that hears of it.
 */
const taken = new WeakSet<object>();

/*
 * Makes an element accept files from the desktop. Folders arrive as entries and
 * are walked; the browser only exposes them during the drop, so items are read
 * synchronously before anything awaits. Files dropped beside it stay out of the
 * browser too (lib/platform/stray-drops.ts).
 */
export function useDropZone(ref: RefObject<HTMLElement | null>, page: TakingPage) {
    const queryClient = useQueryClient();
    const [over, setOver] = useState(false);
    const title = useTitleNow(page);
    const whereNow = useWhereNow(page);
    useEffect(() => {
        const element = ref.current;
        if (!element) return;
        // Read as they are let go, not as the drag began: the page may be another's by then.
        const drop = ({ source }: { source: ExternalDragPayload }) => {
            const into = whereNow();
            if (!into || taken.has(source)) return;
            taken.add(source);
            void take(queryClient, into, collectDroppedFiles([...source.items]));
        };
        return combine(
            dropTargetForExternal({
                element,
                canDrop: ({ source }) => containsFiles({ source }) && whereNow() !== null,
                onDragEnter: () => setOver(true),
                onDragLeave: () => setOver(false),
                onDrop: (event) => {
                    setOver(false);
                    drop(event);
                },
            }),
            // Let go over a page this one took the place of since the drag last moved.
            monitorForExternal({
                canMonitor: containsFiles,
                onDrop: (event) => {
                    const [target] = event.location.current.dropTargets;
                    if (target && !target.element.isConnected) drop(event);
                },
            }),
        );
    }, [ref, queryClient, whereNow]);
    return over && title !== null ? { title } : null;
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
    page: TakingPage,
    enabled: boolean,
) {
    const queryClient = useQueryClient();
    const whereNow = useWhereNow(page);
    const on = useRef(enabled);
    useEffect(() => {
        on.current = enabled;
    });
    useEffect(() => {
        const onPaste = (event: ClipboardEvent) => {
            const into = whereNow();
            if (!into || !on.current || event.defaultPrevented) return;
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
    }, [ref, queryClient, whereNow]);
}
