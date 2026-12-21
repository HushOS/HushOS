import { formatBytes } from '@/lib/platform/format';
import { COMPRESS_LIMITS } from './format';

/*
 * What Compress says (docs/file-tools-design.md, feature (f)). The phones say the same
 * (HushOSKit/Transfers/Compress.swift, data/transfers/Compress.kt): change them together.
 */

/* Why a run was refused or stopped, by the code the plan or the worker gave. */
export const compressRefusals: Record<string, string> = {
    empty: 'There’s nothing here to compress.',
    'too-many-files': `Over ${COMPRESS_LIMITS.files.toLocaleString('en-US')} files is too many to compress here.`,
    'too-many-folders': `Over ${COMPRESS_LIMITS.folders.toLocaleString('en-US')} folders is too many to compress here.`,
    'too-many-items': `Over ${COMPRESS_LIMITS.items.toLocaleString('en-US')} items is too many to compress here.`,
    'listing-mismatch':
        'HushOS was sent the wrong list for this folder. Nothing was made. Try again.',
    'directory-too-large':
        'These names are too long for one zip. Choose fewer items.',
    'too-large': `Over ${formatBytes(COMPRESS_LIMITS.inputBytes)} is too much to compress here.`,
};

export const compressWords = {
    title: (count: number, name: string) =>
        count === 1 ? `Compress “${name}”` : `Compress ${count.toLocaleString('en-US')} items`,
    counting: 'Counting the files',
    into: (zip: string) => `Into “${zip}”, in this folder`,
    name: 'Name',
    holds: (files: number, folders: number, total: number) =>
        `${files === 1 ? '1 file' : `${files.toLocaleString('en-US')} files`}${
            folders
                ? `, ${folders === 1 ? '1 folder' : `${folders.toLocaleString('en-US')} folders`}`
                : ''
        }, ${formatBytes(total)}`,
    large: (total: number) =>
        `Compressing ${formatBytes(total)} takes a while.`,
    unreadable: (name: string) => `“${name}” can’t be read, so it can’t go into a zip.`,
    mixedFolders: 'Choose items from one folder at a time.',
    badName: 'Drive can’t save a file under that name.',
    compress: 'Compress',
    cancel: 'Cancel',
    close: 'Close',
    rowTitle: (zip: string) => `Compressing ${zip}`,
    reading: (done: number, of: number) =>
        `Reading ${done.toLocaleString('en-US')} of ${of.toLocaleString('en-US')} ${of === 1 ? 'file' : 'files'}`,
    packing: 'Packing the zip',
    cancelQuestion: 'Stop compressing?',
    cancelWarning: 'The zip won’t be saved.',
    savedIn: (folder: string) => `Saved in ${folder}`,
};
