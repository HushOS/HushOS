import { openArchiveSource, type Archive, type ArchiveFormat } from '@/lib/archives/tar-archive';
import type { Source } from '@/lib/archives/zip-archive';
import { supportOf, ZipError } from '@/lib/archives/zip-format';
import { EXTRACT_LIMITS, planExtraction, PlanError, type Plan, type PlanEntry } from './plan';

/*
 * Extraction's work on an open zip or tar, as the tools worker runs it (extract.tool-worker.ts) and the
 * tests run it over the fixtures: the plan from the listing, then each planned file in turn through
 * the archive's counter (an error at the byte past its declared size; its CRC or AES code checked at
 * its end), handed on: whole when it is small enough to hold, else a piece at a time, the last piece
 * only once the entry checked out. Nothing is written anywhere here: `produce` is the page's (the
 * budget holds the next entry back while 512 MiB wait for upload).
 */

/* What the plan needs of each entry, from the archive's directory and its list. */
export function planEntries(archive: Archive): PlanEntry[] {
    const hidden = new Set(archive.listed.filter((item) => item.hidden).map((item) => item.index));
    return archive.entries.map((entry) => ({
        index: entry.index,
        path: entry.path,
        directory: entry.directory,
        link: entry.link,
        special: entry.special,
        hidden: hidden.has(entry.index),
        size: entry.size,
        packed: entry.packed,
        offset: entry.offset,
        support: supportOf(entry),
        lock: entry.lock,
        dos: entry.dos,
        mtime: entry.mtime,
        stops: 'kind' in entry && entry.kind === 'unsupported',
    }));
}

/* A refusal by its code: the archive's (zip-format.ts) or the plan's. */
export function codeOf(error: unknown) {
    if (error instanceof ZipError || error instanceof PlanError) return error.code;
    return null;
}

/*
 * Opens the archive (every listing cap and refusal of (a), or of (g) for a tar) and plans it. A
 * tar's entries are all stored and unlocked, so its plan's caps and paths are a zip's; a tar.gz
 * is read once to list it and once, front to back, to extract it.
 */
export async function openForExtraction(source: Source, format: ArchiveFormat = 'zip') {
    const archive = await openArchiveSource(format, source);
    return { archive, plan: planExtraction(planEntries(archive)) };
}

/*
 * The password checked as browsing checks it, before anything is made: none given where a kept file
 * is locked is `password`; one that opens nothing is `wrong-password`. It is tried on a kept locked
 * file first (`lockedIndex`), so an entry left out under another password never decides it. An unlock inflates no entry
 * past 16 MiB or the declared ratio, so it never inflates a bomb to prove a password.
 */
export async function checkPassword(archive: Archive, plan: Plan, password: string | null) {
    if (!plan.locked) return;
    if (password === null || password === '') throw new ZipError('password');
    if (!(await archive.unlock(password, plan.lockedIndex ?? undefined)))
        throw new ZipError('wrong-password');
}

/*
 * Each planned file, in the order of its data in the archive, handed to `produce` with its place in
 * the plan. One of at most `hold` bytes declared is inflated whole into a buffer of its size and
 * handed on as one. A larger one streams: pieces of exactly `piece` bytes but the last, each handed
 * on as it fills, the last only once the archive has checked the entry to its end, so an entry that
 * ends short, runs past its size, or fails its CRC or AES code never reaches `produce` whole. Any of
 * those stops the run with its code.
 */
export async function extractFiles(
    archive: Archive,
    plan: Plan,
    password: string | null,
    produce: (file: number, bytes: Uint8Array) => Promise<void>,
    moved: () => void = () => {},
    { hold = EXTRACT_LIMITS.holdBytes, piece = EXTRACT_LIMITS.pieceBytes } = {},
) {
    for (const [number, file] of plan.files.entries()) {
        if (file.size <= hold) {
            const out = new Uint8Array(file.size);
            let at = 0;
            await archive.download(
                file.index,
                (chunk) => {
                    moved();
                    out.set(chunk, at);
                    at += chunk.length;
                },
                undefined,
                password,
            );
            if (at !== file.size) throw new ZipError('short');
            await produce(number, out);
            continue;
        }
        // Each piece sized to what is left, at most `piece`: the counter refuses a byte past the
        // declared size before it gets here, so a piece is never overrun.
        let handed = 0;
        let current = new Uint8Array(Math.min(piece, file.size));
        let at = 0;
        await archive.download(
            file.index,
            async (chunk) => {
                moved();
                let offset = 0;
                while (offset < chunk.length) {
                    // A full piece goes only once a byte after it has come: the entry's last is kept back.
                    if (at === current.length) {
                        const full = current;
                        handed += full.length;
                        // More than declared (the counter says so first): never a piece past it.
                        if (handed >= file.size) throw new ZipError('size');
                        current = new Uint8Array(Math.min(piece, file.size - handed));
                        at = 0;
                        await produce(number, full);
                    }
                    const take = Math.min(current.length - at, chunk.length - offset);
                    current.set(chunk.subarray(offset, offset + take), at);
                    at += take;
                    offset += take;
                }
            },
            undefined,
            password,
        );
        if (handed + at !== file.size) throw new ZipError('short');
        await produce(number, current);
    }
}
