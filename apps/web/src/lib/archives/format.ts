/*
 * Which archive a file is, by its recorded type and its name (docs/file-tools-design.md, section 1
 * (a) and (g)): a zip, or a tar (plain or gzipped; the worker tells which by its first two
 * bytes). The name decides, not the bytes, so every client reads a file that is both as the same
 * one, and opening a zip never reads its start to sniff it. Imports nothing: the menus and the
 * preview's kind ask it.
 */
export type ArchiveFormat = 'zip' | 'tar';

const ZIP_TYPES = new Set(['application/zip', 'application/x-zip-compressed']);
const TAR_TYPES = new Set([
    'application/x-tar',
    'application/x-gtar',
    'application/x-compressed-tar',
]);

export function archiveFormatOf(
    name: string,
    recorded: string | null | undefined,
): ArchiveFormat | null {
    const mime = (recorded ?? '').toLowerCase().split(';')[0]!.trim();
    const lower = name.toLowerCase();
    if (ZIP_TYPES.has(mime) || lower.endsWith('.zip')) return 'zip';
    if (
        TAR_TYPES.has(mime) ||
        lower.endsWith('.tar') ||
        lower.endsWith('.tgz') ||
        lower.endsWith('.tar.gz')
    )
        return 'tar';
    return null;
}
