import { EXTRACT_LIMITS, extractName, nameKey } from './plan';
import { MANIFEST, type Manifest } from './protocol';

/*
 * The page's checks on what the extraction's worker hands back (make.ts). The worker parses a file
 * anyone could have uploaded and is trusted for nothing: its plan is read once into a fresh record
 * and held to every rule the plan itself keeps (names Drive takes and the path function would make,
 * no two alike in a folder, each folder after its parent, the caps), with its depth worked out
 * here, not taken from it. Then each file must be the next one planned, by name and size. Pure,
 * so it is tested without a worker.
 */

export class ExtractMismatch extends Error {
    constructor() {
        super('A tool handed back something it wasn’t asked for.');
        this.name = 'ExtractMismatch';
    }
}

const REASONS = new Set(['link', 'special', 'unsafe-path', 'too-deep']);
const whole = (value: unknown, max: number): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;

/* A name Drive takes and the path function would have made: 1 to 255 code points and 255 bytes, no `/`, no control, not `.` or `..`. */
function driveName(value: unknown): value is string {
    if (typeof value !== 'string' || value === '' || value === '.' || value === '..') return false;
    if (new TextEncoder().encode(value).length > 255) return false;
    for (const char of value) {
        const code = char.codePointAt(0)!;
        if (code < 0x20 || code === 0x7f || char === '/' || char === '\\') return false;
    }
    return extractName(value) === value;
}

/* The worker's plan, checked and copied; throws ExtractMismatch on anything out of shape. */
export function readManifest(name: string, mime: string | null, bytes: ArrayBuffer): Manifest {
    if (name !== MANIFEST || mime !== 'application/json') throw new ExtractMismatch();
    let raw: Record<string, unknown>;
    try {
        raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
        throw new ExtractMismatch();
    }
    const { folders, files, left, mac, total } = raw ?? {};
    if (
        !Array.isArray(folders) ||
        !Array.isArray(files) ||
        !Array.isArray(left) ||
        folders.length > EXTRACT_LIMITS.folders ||
        files.length > EXTRACT_LIMITS.entries ||
        left.length > EXTRACT_LIMITS.entries ||
        !whole(mac, EXTRACT_LIMITS.entries) ||
        (files.length === 0 && folders.length === 0)
    )
        throw new ExtractMismatch();
    // Each folder's depth below the new one (folder 0), and the names taken in each.
    const depths = [0];
    const taken: Set<string>[] = [new Set()];
    const out: Manifest = { folders: [], files: [], left: [], mac, depth: 0, total: 0 };
    folders.forEach((folder: Record<string, unknown>, i) => {
        const parent = folder?.parent;
        if (!whole(parent, i) || !driveName(folder.name)) throw new ExtractMismatch();
        const key = nameKey(folder.name);
        if (taken[parent]!.has(key)) throw new ExtractMismatch();
        taken[parent]!.add(key);
        taken.push(new Set());
        depths.push(depths[parent]! + 1);
        out.folders.push({ parent, name: folder.name });
    });
    for (const file of files as Record<string, unknown>[]) {
        const folder = file?.folder;
        const modified = file?.modified;
        if (
            !whole(folder, folders.length) ||
            !driveName(file.name) ||
            !whole(file.size, EXTRACT_LIMITS.entryBytes) ||
            !(modified === null || (typeof modified === 'number' && Number.isFinite(modified)))
        )
            throw new ExtractMismatch();
        const key = nameKey(file.name);
        if (taken[folder]!.has(key)) throw new ExtractMismatch();
        taken[folder]!.add(key);
        out.total += file.size;
        out.files.push({ folder, name: file.name, size: file.size, modified });
    }
    if (out.total > EXTRACT_LIMITS.totalBytes || out.total !== total) throw new ExtractMismatch();
    for (const file of out.files) out.depth = Math.max(out.depth, depths[file.folder]! + 1);
    for (const depth of depths) out.depth = Math.max(out.depth, depth);
    if (out.depth > EXTRACT_LIMITS.depth) throw new ExtractMismatch();
    for (const item of left as Record<string, unknown>[]) {
        const path = item?.path;
        if (
            typeof path !== 'string' ||
            Array.from(path).length > 200 ||
            !REASONS.has(item.reason as string)
        )
            throw new ExtractMismatch();
        out.left.push({ path, reason: item.reason as Manifest['left'][number]['reason'] });
    }
    return out;
}

/* Each file the plan named, in order, by its place and its size: anything else, or one missing at the end, is a mismatch. */
export class ExtractLedger {
    #next = 0;
    constructor(private readonly files: readonly { size: number }[]) {}

    take(name: string, mime: string | null, size: number) {
        const index = this.#next;
        if (index >= this.files.length || name !== String(index) || mime !== null)
            throw new ExtractMismatch();
        if (size !== this.files[index]!.size) throw new ExtractMismatch();
        this.#next++;
        return index;
    }

    complete() {
        if (this.#next !== this.files.length) throw new ExtractMismatch();
    }
}

/* Whether the plan fits under `destinationDepth`: Drive holds 64 levels below the top, the new folder among them. */
export function fitsBelow(destinationDepth: number, depth: number) {
    return destinationDepth + 1 + depth <= EXTRACT_LIMITS.driveDepth;
}
