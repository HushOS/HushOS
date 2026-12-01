import { formatBytes } from '@/lib/platform/format';
import { COMPRESS_LIMITS } from './format';

/*
 * What Compress says (docs/file-tools-design.md, feature (f)). The phones say the same
 * (HushOSKit/Transfers/Compress.swift, data/transfers/Compress.kt): change them together.
 */

const ON_COMPUTER = 'Download them to make a zip on your computer.';

/* Why a run was refused or stopped, by the code the plan or the worker gave. */
export const compressRefusals: Record<string, string> = {
    empty: 'There’s nothing here to compress.',
    'too-many-files': `These items hold more than ${COMPRESS_LIMITS.files.toLocaleString('en-US')} files, too many to compress here. ${ON_COMPUTER}`,
    'too-many-folders': `These items hold more than ${COMPRESS_LIMITS.folders.toLocaleString('en-US')} folders, too many to compress here. ${ON_COMPUTER}`,
    'too-many-items': `These items hold more than ${COMPRESS_LIMITS.items.toLocaleString('en-US')} files and folders, too many to compress here. ${ON_COMPUTER}`,
    'listing-mismatch':
        'HushOS was sent a list of a folder that doesn’t match it, so no zip was made. Try again.',
    'directory-too-large':
        'These items’ names are too long together to fit in a zip HushOS can open. Choose fewer items.',
    'too-large': `These items come to more than ${formatBytes(COMPRESS_LIMITS.inputBytes)}, too much to compress here. ${ON_COMPUTER}`,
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
        `These files come to ${formatBytes(total)}. Compressing them takes a while.`,
    unreadable: (name: string) => `“${name}” can’t be read here, so it can’t go into a zip.`,
    mixedFolders: 'These items are in different folders. Compress from one folder at a time.',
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
