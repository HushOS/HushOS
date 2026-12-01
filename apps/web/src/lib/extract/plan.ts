import { saveName, type Lock, type Support } from '@/lib/archives/zip-format';

/*
 * Extracting an archive into a new folder (docs/file-tools-design.md, feature (d) and section 3):
 * the plan made from the archive's listing before anything is created. Pure and dependency-free
 * past zip-format.ts, so it runs in the extraction's tools worker and in the page's tests. Its twin
 * is crates/hushos-core/src/tools/extract.rs, held to the same plans by the fixtures in
 * e2e/fixtures/archives and their extract.json. Change one, change both.
 *
 * - **The caps first**, on what the directory declares: at most 10,000 entries, 4 GiB in all, and
 *   a declared ratio of at most 200:1 once an entry declares over 1 MiB. No cap on one entry: one
 *   too large to hold whole (`holdBytes`) streams into its upload a piece at a time. An entry
 *   HushOS can't decode (its method, its kind of encryption) refuses the run too: a tree with a
 *   hole in it is not what the archive holds.
 * - **One path function** (`entryPath`) for every entry: backslashes separate; an absolute path, a
 *   drive letter, a UNC path or any `..` is refused, never resolved; `.` and empty parts go; each
 *   part is made a safe name (`extractName`: zip-format.ts's `saveName`, NFC, forbidden and invisible
 *   characters as `_`, no trailing dots or spaces, a leading `_` for a Windows device name, at most
 *   255 bytes, but its leading dots kept);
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
    /* An entry this large is held whole while it uploads (one result: tools/protocol.ts RESULT_MAX_BYTES); a larger one streams. */
    holdBytes: 256 * MiB,
    /* A streamed entry comes in pieces of this many bytes but the last: an upload's chunk (packages/crypto CHUNK_SIZE). */
    pieceBytes: 8 * MiB,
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
    /* A tar's sparse or multi-volume entry: the run can't be made without it, wherever it sits. */
    stops?: boolean;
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
    /*
     * The kept locked file a password is tried on first (the lowest in the directory): a Mac resource
     * entry left out, under another password, never decides whether the right one opens the archive.
     */
    lockedIndex: number | null;
};

const DRIVE = /^[A-Za-z]:/;
const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/*
 * A part as Drive keeps it: `saveName`'s rules (NFC, forbidden and invisible characters as `_`, no
 * dots or spaces at its end, a leading `_` for a Windows device name, at most 255 bytes), except that
 * its leading dots stay (owner, 2026-11-29): ".gitignore" is extracted as ".gitignore", ".git" as
 * ".git". Drive's names may start with a dot; `.` and `..` never get here (the path function drops
 * and refuses them). A part of dots alone ("...") is kept as it is, at most 255 of them.
 */
export function extractName(part: string) {
    const dots = /^\.*/.exec(part)![0];
    if (dots.length === part.length) return part.slice(0, 255);
    const lead = dots.slice(0, 200);
    const rest = saveName(part.slice(dots.length));
    if (!lead || lead.length + utf8Length(rest) <= 255) return `${lead}${rest}`;
    // Too long with its dots: the rest cut between whole characters before its extension.
    const dot = rest.lastIndexOf('.');
    const extension = dot > 0 && utf8Length(rest.slice(dot)) <= 32 ? rest.slice(dot) : '';
    const room = 255 - lead.length - utf8Length(extension);
    let kept = '';
    for (const char of extension ? rest.slice(0, dot) : rest) {
        if (utf8Length(kept) + utf8Length(char) > room) break;
        kept += char;
    }
    return `${lead}${kept}${extension}`;
}

/*
 * The parts an entry is extracted to, or why it is refused. Backslashes are separators; an absolute
 * path (a leading separator, UNC paths among them), a drive letter on the first part and any `..`
 * are refused; `.` and empty parts are dropped; more than 32 parts is too deep. Each part kept is
 * made safe as a download's name is. No parts at all is an empty list (the caller decides).
 */
export function entryPath(
    path: string,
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
    return { parts: kept.map(extractName) };
}

/*
 * `name` with the number `n`, as every client's next-name writes it ("a (2).txt"), its base cut
 * between whole characters so the whole stays within 255 bytes of UTF-8.
 */
export function numbered(name: string, n: number) {
    // A name's leading dots are part of its base, never where its extension starts: "..hidden" is
    // "..hidden (2)", ".env.local" is ".env (2).local".
    const lead = /^\.*/.exec(name)![0].length;
    const dot = name.lastIndexOf('.');
    const split = dot >= lead && dot > 0;
    let base = split ? name.slice(0, dot) : name;
    let extension = split ? name.slice(dot) : '';
    if (utf8Length(` (${n})${extension}`) > 200) {
        base = name;
        extension = '';
    }
    // A base of dots alone takes the number without a space ("...(2)"): a space after leading dots
    // is an edge a name's safe form drops, so "... (2)" would not be a name the path function makes.
    const space = /^\.*$/.test(base) ? '' : ' ';
    const suffix = `${space}(${n})${extension}`;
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
export function planExtraction(entries: readonly PlanEntry[]): Plan {
    if (entries.length > EXTRACT_LIMITS.entries) throw new PlanError('too-many-entries');
    // Before any path is left out: a sparse or multi-volume entry stops the run even where the
    // plan would have left it out (a Mac resource folder, a path outside the folder).
    if (entries.some((entry) => entry.stops)) throw new PlanError('method');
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
        const path = entryPath(entry.path);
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
    for (const { entry } of files) total += entry.size;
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
    // The next number to try for a name in a folder, once it has been numbered.
    const next = new Map<string, number>();
    for (const { entry, parts } of files.sort((a, b) => a.entry.index - b.entry.index)) {
        const folder = folderOf(parts.slice(0, -1));
        const names = taken.get(folder)!;
        const wanted = parts.at(-1)!;
        let name = wanted;
        // Numbering goes on from where this name's last stopped (every number below it is taken),
        // so 10,000 files of one name cost 10,000 tries, not 50 million.
        const counter = `${folder}/${nameKey(wanted)}`;
        let n = next.get(counter) ?? 2;
        while (names.has(nameKey(name))) name = numbered(wanted, n++);
        if (name !== wanted) next.set(counter, n);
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
        lockedIndex: files
            .filter(({ entry }) => entry.lock !== 'none')
            .reduce<number | null>(
                (low, { entry }) => (low === null ? entry.index : Math.min(low, entry.index)),
                null,
            ),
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
