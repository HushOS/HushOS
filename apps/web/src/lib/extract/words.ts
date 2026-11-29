import { formatBytes } from '@/lib/platform/format';
import { refusalWords as archiveRefusals } from '@/lib/archives/words';
import { EXTRACT_LIMITS, type LeftReason } from './plan';

/*
 * What extraction says (docs/file-tools-design.md, feature (d)). The phones say the same
 * (HushOSKit/Transfers/ExtractWords.swift, data/transfers/ExtractWords.kt): change them together.
 */

const DAMAGED = 'This archive is damaged, or isn’t something HushOS can read.';
const ON_COMPUTER = 'Download it to extract it on your computer.';

/* Why a run was refused or stopped, by the code the worker or the plan gave. */
export const extractRefusals: Record<string, string> = {
    ...archiveRefusals,
    damaged: DAMAGED,
    crc: DAMAGED,
    auth: DAMAGED,
    size: DAMAGED,
    short: DAMAGED,
    local: DAMAGED,
    'too-many-entries': `This archive has more than ${EXTRACT_LIMITS.entries.toLocaleString('en-US')} items, too many to extract here. ${ON_COMPUTER}`,
    'entry-too-large': `An item in this archive is larger than ${formatBytes(EXTRACT_LIMITS.entryBytes)}, too large to extract here. ${ON_COMPUTER}`,
    'too-large': `This archive expands to more than ${formatBytes(EXTRACT_LIMITS.totalBytes)}, too much to extract here. ${ON_COMPUTER}`,
    ratio: 'An item in this archive expands far more than ordinary files do, which is how some zip bombs work. HushOS won’t extract it.',
    method: `This archive uses a kind of compression HushOS can’t open. ${ON_COMPUTER}`,
    encryption: `This archive uses a kind of encryption HushOS can’t open. ${ON_COMPUTER}`,
    'too-many-folders': `This archive makes more than ${EXTRACT_LIMITS.folders.toLocaleString('en-US')} folders, too many to extract here. ${ON_COMPUTER}`,
    empty: 'Nothing in this archive can be extracted.',
    password: 'This archive needs its password.',
    'wrong-password': 'That password doesn’t open this archive.',
    'password-unproven': 'An item didn’t open with that password. It may be wrong: try again.',
    'too-deep-here':
        'This folder is too deep to extract this archive into. Extract it into a folder nearer the top.',
};

export const extractWords = {
    title: (name: string) => `Extract “${name}”`,
    into: (folder: string) => `Into a new folder, “${folder}”`,
    holds: (files: number, folders: number, total: number) =>
        `${files === 1 ? '1 file' : `${files.toLocaleString('en-US')} files`}${
            folders
                ? `, ${folders === 1 ? '1 folder' : `${folders.toLocaleString('en-US')} folders`}`
                : ''
        }, ${formatBytes(total)}`,
    leftOut: (count: number) =>
        count === 1
            ? '1 item won’t be extracted: a link, a special file or a path outside the folder.'
            : `${count.toLocaleString('en-US')} items won’t be extracted: links, special files or paths outside the folder.`,
    large: (total: number) =>
        `This archive expands to ${formatBytes(total)}. Extracting it takes a while and uses that much of your storage.`,
    password: 'Password',
    passwordNeeded: 'This archive needs its password.',
    wrongPassword: 'That password doesn’t open this archive.',
    extract: 'Extract',
    cancel: 'Cancel',
    close: 'Close',
    reading: 'Reading the archive',
    rowTitle: (name: string) => `Extracting ${name}`,
    cancelQuestion: 'Stop extracting?',
    cancelWarning: 'What was extracted so far is deleted.',
    folders: (done: number, of: number) => `Making folders, ${done} of ${of}`,
    files: (done: number, of: number) =>
        `${done.toLocaleString('en-US')} of ${of.toLocaleString('en-US')} files`,
    done: (folder: string) => `Extracted into “${folder}”`,
    extracted: (archive: string) => `Extracted ${archive}`,
    notExtracted: (archive: string) => `${archive} not extracted`,
};

const REASON: Record<LeftReason, string> = {
    link: 'a link',
    special: 'a special file',
    'unsafe-path': 'outside the folder',
    'too-deep': 'too deep',
};

/* The run's summary of what it left out: up to three named, with why, and how many more. */
export function leftWords(left: readonly { path: string; reason: LeftReason }[]) {
    if (left.length === 0) return '';
    const named = left.slice(0, 3).map((item) => `“${item.path}” (${REASON[item.reason]})`);
    const more = left.length - named.length;
    const list =
        more > 0
            ? `${named.join(', ')} and ${more.toLocaleString('en-US')} more`
            : named.length > 1
              ? `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`
              : named[0]!;
    return `Left out: ${list}.`;
}

/* The new folder's name: the archive's without its extension ("Photos.zip" is "Photos"). */
export function folderNameFor(archive: string) {
    const stripped = archive.replace(/\.(zip|tar\.gz|tgz|tar)$/i, '');
    // Nothing left, or only "." or "..", which no folder may be named: the archive's own name.
    return stripped.trim() && stripped !== '.' && stripped !== '..' ? stripped : archive;
}
