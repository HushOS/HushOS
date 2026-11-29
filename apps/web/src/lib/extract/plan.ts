import { saveName, type Lock, type Support } from '@/lib/archives/zip-format';

/*
 * Extracting an archive into a new folder (docs/file-tools-design.md, feature (d) and section 3):
 * the plan made from the archive's listing before anything is created. Pure and dependency-free
 * past zip-format.ts, so it runs in the extraction's tools worker and in the page's tests. Its twin
 * is crates/hushos-core/src/tools/extract.rs, held to the same plans by the fixtures in
 * e2e/fixtures/archives and their extract.json. Change one, change both.
 *
 * - **The caps first**, on what the directory declares: at most 10,000 entries, 256 MiB an entry,
 *   4 GiB in all, and a declared ratio of at most 200:1 once an entry declares over 1 MiB. An entry
 *   HushOS can't decode (its method, its kind of encryption) refuses the run too: a tree with a
 *   hole in it is not what the archive holds.
 * - **One path function** (`entryPath`) for every entry: backslashes separate; an absolute path, a
 *   drive letter, a UNC path or any `..` is refused, never resolved; `.` and empty parts go; each
 *   part is made a safe name (zip-format.ts's `saveName`: NFC, forbidden and invisible characters as
 *   `_`, no dots or spaces at the edges, a leading `_` for a Windows device name, at most 255 bytes);
 *   more than 32 parts refuses the entry.
 * - **Names in a folder** compare as every client's next-name does (case aside, after NFC): folders
 *   of the same name are one folder, the first spelling kept; a file whose name a folder has takes
 *   the next number, and so does a file whose name an earlier file took, in the directory's order.
 * - **Left out, and said:** links and special files (devices, FIFOs, sockets), refused paths and
 *   entries too deep. Mac resource entries (`__MACOSX/`, `._x` beside `x`) are left out quietly, as
 *   the list hides them, and counted.
 *
 * Folder 0 is the new folder itself; files are listed in the order of their data in the archive,
 * which is the order they are inflated in (the tool reader reads forwards).
 */

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export const EXTRACT_LIMITS = {
    entries: 10_000,
    entryBytes: 256 * MiB,
    totalBytes: 4 * GiB,
    depth: 32,
    /* Folders made, the new one aside: not in section 3, but each is a request, and a tree of 32 levels under every file would be 320,000. */
    folders: 10_000,
    ratio: 200,
    ratioFrom: MiB,
    /* Drive's own height bound: the destination's depth, the new folder and the archive's deepest path together. */
    driveDepth: 64,
    /* Past this many bytes declared, the dialog asks first (the large-file card). */
    cardFrom: GiB,
};

/* Why a whole run is refused before anything is made: codes the page and the phones put into words. */
export type PlanRefusal =
    | 'too-many-entries'
    | 'entry-too-large'
    | 'too-large'
    | 'ratio'
    | 'method'
    | 'encryption'
    | 'too-many-folders'
    | 'empty';

/* Why one entry is left out, named in the run's summary. */
export type LeftReason = 'link' | 'special' | 'unsafe-path' | 'too-deep';

export class PlanError extends Error {
    constructor(readonly code: PlanRefusal) {
        super(code);
        this.name = 'PlanError';
    }
}

/* What the plan needs of each entry: the listing's record and what the list made of it. */
export type PlanEntry = {
    index: number;
    path: string;
    directory: boolean;
    link: boolean;
    special: boolean;
    hidden: boolean;
    size: number;
    packed: number;
    offset: number;
    support: Support;
    lock: Lock;
    dos: number;
    mtime: number | null;
};

export type PlannedFolder = { parent: number; name: string };
export type PlannedFile = {
    index: number;
    folder: number;
    name: string;
    size: number;
    /* The entry's own time, when the archive kept a usable one. */
    modified: number | null;
};
export type Plan = {
    folders: PlannedFolder[];
    files: PlannedFile[];
    left: { path: string; reason: LeftReason }[];
    /* Mac resource files left out. */
    mac: number;
    /* The most parts any kept path has: the new folder's own depth comes on top. */
    depth: number;
    total: number;
    /* Whether a kept file needs the password. */
    locked: boolean;
};

const DRIVE = /^[A-Za-z]:/;
const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/*
 * Whether a part's leading dots go, as section 3 has it (a download's safe name drops them), so
 * ".gitignore" is extracted as "gitignore". Drive's own names may start with a dot; the owner may
 * keep them instead, which is this one line (the core's STRIP_LEADING_DOTS with it). Both ways are
 * held by extract-dotfiles.zip in the shared table.
 */
export const STRIP_LEADING_DOTS = true;

/* A part as Drive keeps it: `saveName`'s rules, its leading dots kept unless `strip`. */
export function extractName(part: string, strip = STRIP_LEADING_DOTS) {
    if (strip) return saveName(part);
    const dots = /^\.*/.exec(part)![0];
    // Only dots ("..." and more: "." and ".." never get here): a name Drive takes as it is.
    if (dots.length === part.length) return part;
    const rest = saveName(part.slice(dots.length));
    if (!dots || utf8Length(dots) + utf8Length(rest) <= 255) return `${dots}${rest}`;
    // Too long with its dots: the rest cut between whole characters before its extension.
    const dot = rest.lastIndexOf('.');
    const extension = dot > 0 && utf8Length(rest.slice(dot)) <= 32 ? rest.slice(dot) : '';
    const room = 255 - utf8Length(dots) - utf8Length(extension);
    let kept = '';
    for (const char of extension ? rest.slice(0, dot) : rest) {
        if (utf8Length(kept) + utf8Length(char) > room) break;
        kept += char;
    }
    return `${dots}${kept}${extension}`;
}

/*
 * The parts an entry is extracted to, or why it is refused. Backslashes are separators; an absolute
 * path (a leading separator, UNC paths among them), a drive letter on the first part and any `..`
 * are refused; `.` and empty parts are dropped; more than 32 parts is too deep. Each part kept is
 * made safe as a download's name is. No parts at all is an empty list (the caller decides).
 */
export function entryPath(
    path: string,
    strip = STRIP_LEADING_DOTS,
): { parts: string[] } | { refused: 'unsafe-path' | 'too-deep' } {
    const slashed = path.replaceAll('\\', '/');
    if (slashed.startsWith('/')) return { refused: 'unsafe-path' };
    const raw = slashed.split('/');
    if (DRIVE.test(raw[0]!)) return { refused: 'unsafe-path' };
    const kept: string[] = [];
    for (const part of raw) {
        if (part === '' || part === '.') continue;
        if (part === '..') return { refused: 'unsafe-path' };
        kept.push(part);
    }
    if (kept.length > EXTRACT_LIMITS.depth) return { refused: 'too-deep' };
    return { parts: kept.map((part) => extractName(part, strip)) };
}

/*
 * `name` with the number `n`, as every client's next-name writes it ("a (2).txt"), its base cut
 * between whole characters so the whole stays within 255 bytes of UTF-8.
 */
export function numbered(name: string, n: number) {
    const dot = name.lastIndexOf('.');
    let base = dot > 0 ? name.slice(0, dot) : name;
    let extension = dot > 0 ? name.slice(dot) : '';
    let suffix = ` (${n})${extension}`;
    if (utf8Length(suffix) > 200) {
        base = name;
        extension = '';
        suffix = ` (${n})`;
    }
    const room = 255 - utf8Length(suffix);
    let kept = '';
    let bytes = 0;
    for (const char of base) {
        const length = utf8Length(char);
        if (bytes + length > room) break;
        bytes += length;
        kept += char;
    }
    return `${kept}${suffix}`;
}

/* How names in one folder are compared: as every client's next-name does, case aside. */
export const nameKey = (name: string) => name.toLowerCase();

/* A path for the person to read in the run's summary: controls and direction marks as `_`, at most 200 characters. */
export function shownPath(path: string) {
    const chars = Array.from(path, (char) => {
        const code = char.codePointAt(0)!;
        return code < 0x20 ||
            (code >= 0x7f && code <= 0x9f) ||
            code === 0x061c ||
            code === 0x200e ||
            code === 0x200f ||
            (code >= 0x202a && code <= 0x202e) ||
            (code >= 0x2066 && code <= 0x2069)
            ? '_'
            : char;
    });
    return chars.length > 200 ? `${chars.slice(0, 199).join('')}…` : chars.join('');
}

/* An entry's time: its Unix time when kept, else its MS-DOS date and time as the device's local time. */
export function modifiedOf(entry: Pick<PlanEntry, 'dos' | 'mtime'>) {
    if (entry.mtime !== null && Number.isFinite(entry.mtime)) return entry.mtime;
    const date = entry.dos >>> 16;
    const time = entry.dos & 0xffff;
    const day = date & 0x1f;
    const month = (date >>> 5) & 0x0f;
    if (day < 1 || month < 1 || month > 12) return null;
    const at = new Date(
        1980 + (date >>> 9),
        month - 1,
        day,
        time >>> 11,
        (time >>> 5) & 0x3f,
        (time & 0x1f) * 2,
    ).getTime();
    return Number.isFinite(at) ? at : null;
}

/*
 * The plan, or the run's refusal (PlanError). The caps are weighed in a fixed order, as the core
 * weighs them: the count, then each kept file's method and encryption, its size, the total, its
 * declared ratio; then the folders made.
 */
export function planExtraction(
    entries: readonly PlanEntry[],
    { stripLeadingDots = STRIP_LEADING_DOTS }: { stripLeadingDots?: boolean } = {},
): Plan {
    if (entries.length > EXTRACT_LIMITS.entries) throw new PlanError('too-many-entries');
    const left: Plan['left'] = [];
    let mac = 0;
    type Kept = { entry: PlanEntry; parts: string[] };
    const folders: Kept[] = [];
    const files: Kept[] = [];
    for (const entry of entries) {
        if (entry.hidden) {
            if (!entry.directory) mac++;
            continue;
        }
        if (entry.link) {
            left.push({ path: shownPath(entry.path), reason: 'link' });
            continue;
        }
        if (entry.special) {
            left.push({ path: shownPath(entry.path), reason: 'special' });
            continue;
        }
        const path = entryPath(entry.path, stripLeadingDots);
        if ('refused' in path) {
            left.push({ path: shownPath(entry.path), reason: path.refused });
            continue;
        }
        if (path.parts.length === 0) {
            // A folder that is the archive's top: nothing to make. A file named by nothing: refused.
            if (!entry.directory) left.push({ path: shownPath(entry.path), reason: 'unsafe-path' });
            continue;
        }
        (entry.directory ? folders : files).push({ entry, parts: path.parts });
    }
    for (const { entry } of files) if (entry.support !== 'ok') throw new PlanError(entry.support);
    let total = 0;
    for (const { entry } of files) {
        if (entry.size > EXTRACT_LIMITS.entryBytes) throw new PlanError('entry-too-large');
        total += entry.size;
    }
    if (total > EXTRACT_LIMITS.totalBytes) throw new PlanError('too-large');
    for (const { entry } of files)
        if (
            entry.size > EXTRACT_LIMITS.ratioFrom &&
            entry.size > EXTRACT_LIMITS.ratio * entry.packed
        )
            throw new PlanError('ratio');

    // The folders, in the directory's order: each directory entry's parts and each file's parents.
    const planned: PlannedFolder[] = [];
    // Each folder's names (folders and files), by key, and its folders' numbers by key.
    const taken = new Map<number, Set<string>>([[0, new Set()]]);
    const children = new Map<string, number>();
    const folderOf = (parts: readonly string[]) => {
        let at = 0;
        for (const part of parts) {
            const key = `${at}/${nameKey(part)}`;
            let next = children.get(key);
            if (next === undefined) {
                if (planned.length >= EXTRACT_LIMITS.folders)
                    throw new PlanError('too-many-folders');
                planned.push({ parent: at, name: part });
                next = planned.length;
                children.set(key, next);
                taken.get(at)!.add(nameKey(part));
                taken.set(next, new Set());
            }
            at = next;
        }
        return at;
    };
    const ordered = [...folders, ...files].sort((a, b) => a.entry.index - b.entry.index);
    let depth = 0;
    for (const { entry, parts } of ordered) {
        folderOf(entry.directory ? parts : parts.slice(0, -1));
        depth = Math.max(depth, parts.length);
    }
    // Then each file's name in its folder, in the directory's order.
    const named: (PlannedFile & { offset: number })[] = [];
    for (const { entry, parts } of files.sort((a, b) => a.entry.index - b.entry.index)) {
        const folder = folderOf(parts.slice(0, -1));
        const names = taken.get(folder)!;
        const wanted = parts.at(-1)!;
        let name = wanted;
        for (let n = 2; names.has(nameKey(name)); n++) name = numbered(wanted, n);
        names.add(nameKey(name));
        named.push({
            index: entry.index,
            folder,
            name,
            size: entry.size,
            modified: modifiedOf(entry),
            offset: entry.offset,
        });
    }
    if (named.length === 0 && planned.length === 0) throw new PlanError('empty');
    named.sort((a, b) => a.offset - b.offset || a.index - b.index);
    return {
        folders: planned,
        files: named.map(({ index, folder, name, size, modified }) => ({
            index,
            folder,
            name,
            size,
            modified,
        })),
        left,
        mac,
        depth,
        total,
        locked: files.some(({ entry }) => entry.lock !== 'none'),
    };
}

/* Each folder's and file's whole path inside the new folder, `/` between parts: for tests and the shared table. */
export function planPaths(plan: Pick<Plan, 'folders' | 'files'>) {
    const paths: string[] = [''];
    for (const folder of plan.folders)
        paths.push(folder.parent === 0 ? folder.name : `${paths[folder.parent]}/${folder.name}`);
    return {
        folders: paths.slice(1),
        files: plan.files.map((file) =>
            file.folder === 0 ? file.name : `${paths[file.folder]}/${file.name}`,
        ),
    };
}
