import { ZipArchive, type Source } from '@/lib/archives/zip-archive';
import { supportOf, ZipError } from '@/lib/archives/zip-format';
import { planExtraction, PlanError, type Plan, type PlanEntry } from './plan';

/*
 * Extraction's work on an open zip, as the tools worker runs it (extract.tool-worker.ts) and the
 * tests run it over the fixtures: the plan from the listing, then each planned file inflated whole,
 * one at a time, through the archive's counter (an error at the byte past its declared size; its
 * CRC or AES code checked at its end), and handed on. Nothing is written anywhere here: `produce`
 * is the page's (the budget holds the next entry back while 512 MiB wait for upload).
 */

/* What the plan needs of each entry, from the archive's directory and its list. */
export function planEntries(archive: ZipArchive): PlanEntry[] {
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
    }));
}

/* A refusal by its code: the archive's (zip-format.ts) or the plan's. */
export function codeOf(error: unknown) {
    if (error instanceof ZipError || error instanceof PlanError) return error.code;
    return null;
}

/* Opens the archive (every listing cap and refusal of (a)) and plans it. */
export async function openForExtraction(source: Source) {
    const archive = await ZipArchive.open(source);
    return { archive, plan: planExtraction(planEntries(archive)) };
}

/*
 * The password checked as browsing checks it, before anything is made: none given where a kept file
 * is locked is `password`; one that opens nothing is `wrong-password`. It is tried on a kept locked
 * file first (`lockedIndex`), so an entry left out under another password never decides it. An unlock inflates no entry
 * past 16 MiB or the declared ratio, so it never inflates a bomb to prove a password.
 */
export async function checkPassword(archive: ZipArchive, plan: Plan, password: string | null) {
    if (!plan.locked) return;
    if (password === null || password === '') throw new ZipError('password');
    if (!(await archive.unlock(password, plan.lockedIndex ?? undefined)))
        throw new ZipError('wrong-password');
}

/*
 * Each planned file, in the order of its data in the archive, inflated whole into a buffer of its
 * declared size and handed to `produce` with its place in the plan. A file that ends short, runs
 * past its size, or fails its CRC or AES code stops the run with that code.
 */
export async function extractFiles(
    archive: ZipArchive,
    plan: Plan,
    password: string | null,
    produce: (file: number, bytes: Uint8Array) => Promise<void>,
    moved: () => void = () => {},
) {
    for (const [number, file] of plan.files.entries()) {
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
    }
}
