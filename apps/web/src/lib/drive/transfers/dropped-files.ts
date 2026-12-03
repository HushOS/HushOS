/*
 * Turns what a person dropped into a flat list of files with the folder path each
 * came from, plus every folder the drop held (so an empty one is made too),
 * walking dropped directories through the entries API. Browsers only expose
 * entries during the drop event, so the items are read synchronously first and
 * the tree is walked afterwards. Hidden files and folders (.DS_Store, .git) stay
 * behind, as Finder and Explorer hide them.
 */

export type DroppedFile = { file: File; path: string[]; handle?: FileSystemFileHandle };
export type Dropped = { files: DroppedFile[]; folders: string[][] };

const hidden = (name: string) => name.startsWith('.');

type FileSystemEntryLike = {
    isFile: boolean;
    isDirectory: boolean;
    name: string;
    file?: (success: (file: File) => void, failure: (error: unknown) => void) => void;
    createReader?: () => {
        readEntries: (
            success: (entries: FileSystemEntryLike[]) => void,
            failure: (error: unknown) => void,
        ) => void;
    };
};

function readAll(entry: FileSystemEntryLike) {
    const reader = entry.createReader!();
    const all: FileSystemEntryLike[] = [];
    return new Promise<FileSystemEntryLike[]>((resolve, reject) => {
        const step = () =>
            reader.readEntries((batch) => {
                if (!batch.length) resolve(all);
                else {
                    all.push(...batch);
                    step();
                }
            }, reject);
        step();
    });
}

async function walk(entry: FileSystemEntryLike, path: string[], out: Dropped) {
    // Finder drops .DS_Store and friends, and a project brings its .git; nobody wants those in their Drive.
    if (hidden(entry.name)) return;
    if (entry.isFile && entry.file) {
        const file = await new Promise<File>((resolve, reject) => entry.file!(resolve, reject));
        out.files.push({ file, path });
        return;
    }
    if (entry.isDirectory && entry.createReader) {
        const here = [...path, entry.name];
        out.folders.push(here);
        for (const child of await readAll(entry)) await walk(child, here, out);
    }
}

export async function collectDroppedFiles(items: DataTransferItem[]): Promise<Dropped> {
    const entries: (FileSystemEntryLike | null)[] = [];
    const plain: File[] = [];
    // Handles let Chromium reopen the file after a reload; they must be requested
    // synchronously during the drop, before anything awaits.
    const handles: Promise<FileSystemHandle | null>[] = [];
    for (const item of items) {
        if (item.kind !== 'file') continue;
        const withHandle = item as DataTransferItem & {
            getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>;
        };
        handles.push(
            withHandle.getAsFileSystemHandle
                ? withHandle.getAsFileSystemHandle().catch(() => null)
                : Promise.resolve(null),
        );
        const entry = (
            item as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntryLike | null }
        ).webkitGetAsEntry?.();
        if (entry) entries.push(entry);
        else {
            const file = item.getAsFile();
            if (file) plain.push(file);
        }
    }
    const out: Dropped = {
        files: plain.filter((file) => !hidden(file.name)).map((file) => ({ file, path: [] })),
        folders: [],
    };
    for (const entry of entries) if (entry) await walk(entry, [], out);
    const resolved = await Promise.all(handles);
    for (const handle of resolved) {
        if (!handle || handle.kind !== 'file') continue;
        const match = out.files.find(
            (entry) => entry.path.length === 0 && entry.file.name === handle.name && !entry.handle,
        );
        if (match) match.handle = handle as FileSystemFileHandle;
    }
    return out;
}

/*
 * From an <input type=file webkitdirectory>: the relative path carries the folders.
 * The input lists files only, so an empty folder in the pick cannot be made.
 */
export function filesFromInput(list: FileList | File[]): Dropped {
    const files = Array.from(list)
        .map((file) => {
            const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
            const parts = relative ? relative.split('/').slice(0, -1) : [];
            return { file, path: parts };
        })
        .filter(({ file, path }) => !hidden(file.name) && !path.some(hidden));
    return { files, folders: [] };
}

/* The second the last pasted picture was named by, and how many were: two in one second get their own names. */
const named = { stamp: '', count: 0 };

/*
 * A picture pasted from the clipboard (a screenshot, an image copied in a page) is a file only
 * for that moment, which browsers all call `image.png`: it gets the time it was pasted as its
 * name, so the next one isn't a new version of it. A real file of that name copied in Finder or
 * Explorer keeps its name: Chromium gives a handle for it, and anywhere else its date is older.
 */
export function namePastedImages(dropped: Dropped, at: Date): Dropped {
    const two = (value: number) => String(value).padStart(2, '0');
    const day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
    const time = `${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())}`;
    const stamp = `${day} ${time}`;
    return {
        ...dropped,
        files: dropped.files.map((entry) => {
            const { file, path, handle } = entry;
            const extension = /^image\.([a-z]+)$/i.exec(file.name)?.[1];
            if (!extension || !file.type.startsWith('image/') || path.length || handle)
                return entry;
            if (at.getTime() - file.lastModified > 2_000) return entry;
            named.count = named.stamp === stamp ? named.count + 1 : 1;
            named.stamp = stamp;
            const again = named.count > 1 ? ` (${named.count})` : '';
            const name = `Pasted image ${stamp}${again}.${extension}`;
            const { type, lastModified } = file;
            return { file: new File([file], name, { type, lastModified }), path };
        }),
    };
}
