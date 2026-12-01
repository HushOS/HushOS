import { serveTool, ToolError } from '@/lib/tools/worker';
import { checkPassword, codeOf, extractFiles, openForExtraction } from './engine';
import { MANIFEST, type ExtractInput, type InspectSummary, type Manifest } from './protocol';

/*
 * The extraction's worker (docs/file-tools-design.md, feature (d)): a tools worker, so it runs
 * under a policy that names no source and is bundled as one file with zip.js and fflate inside,
 * zip.js's own workers off (zip-archive.ts configures it). It reads the archive only by range, through the page; the password the dialog
 * passed lives here for the run and goes when the page terminates it.
 *
 * - `inspect` (a viewer's look): what the dialog shows, or the refusal before anything is made.
 * - `extract`: the plan first, as one result the page checks before it makes anything; the page
 *   accepts it only once the new folder and its tree exist. Then each planned file: inflated whole
 *   and handed on when it is small enough to hold, else in pieces the page feeds to its upload, the
 *   last only once the entry checked out (engine.ts). The page takes the next result only when it
 *   has room for it.
 */

const utf8 = new TextEncoder();

serveTool<ExtractInput, InspectSummary | { files: number }>(async (input, context) => {
    const source = context.sources[0];
    if (!source || context.sources.length !== 1) throw new ToolError('damaged');
    try {
        const { archive, plan } = await openForExtraction(
            {
                size: source.size,
                read: (offset, length) => source.read(offset, length),
            },
            input.format === 'tar' ? 'tar' : 'zip',
        );
        if (input.kind === 'inspect') {
            let password: InspectSummary['password'] = plan.locked ? 'needed' : 'none';
            if (plan.locked && input.password) {
                password = (await archive.unlock(input.password, plan.lockedIndex ?? undefined))
                    ? 'ok'
                    : 'wrong';
            }
            source.close?.();
            return {
                files: plan.files.length,
                folders: plan.folders.length,
                total: plan.total,
                depth: plan.depth,
                left: plan.left.length,
                mac: plan.mac,
                password,
            };
        }
        await checkPassword(archive, plan, input.password);
        const manifest: Manifest = {
            folders: plan.folders,
            files: plan.files.map(({ folder, name, size, modified }) => ({
                folder,
                name,
                size,
                modified,
            })),
            left: plan.left,
            mac: plan.mac,
            depth: plan.depth,
            total: plan.total,
        };
        await context.produce(MANIFEST, utf8.encode(JSON.stringify(manifest)), 'application/json');
        // Progress for the watchdog while a large entry inflates, at most once a second.
        let last = 0;
        let produced = 0;
        await extractFiles(
            archive,
            plan,
            input.password,
            async (file, bytes) => {
                produced += bytes.length;
                context.progress(file + 1, plan.files.length);
                await context.produce(String(file), bytes);
            },
            () => {
                const now = Date.now();
                if (now - last < 1_000) return;
                last = now;
                context.progress(produced, null);
            },
        );
        source.close?.();
        return { files: plan.files.length };
    } catch (error) {
        throw new ToolError(codeOf(error) ?? 'damaged');
    }
});
