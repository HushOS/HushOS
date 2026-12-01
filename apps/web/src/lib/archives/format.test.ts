import { describe, expect, it } from 'vitest';
import { folderNameFor } from '@/lib/extract/words';
import { archiveFormatOf } from './format';

/* Which files open as an archive's list, and as which: the menus' Extract and the viewer both ask. */
describe('archiveFormatOf', () => {
    it.each([
        ['Photos.zip', null, 'zip'],
        ['download', 'application/x-zip-compressed; charset=binary', 'zip'],
        ['site.tar', null, 'tar'],
        ['site.TAR.GZ', null, 'tar'],
        ['backup.tgz', null, 'tar'],
        ['download', 'application/x-tar', 'tar'],
        ['download', 'application/x-gtar', 'tar'],
        // A gzip that isn't named a tar is a file, not an archive's list.
        ['notes.txt.gz', 'application/gzip', null],
        // Not opened in this milestone.
        ['site.tar.bz2', null, null],
        ['site.tar.xz', null, null],
        ['site.tar.zst', null, null],
        ['tar', null, null],
    ])('%s (%s) is %s', (name, mime, format) => {
        expect(archiveFormatOf(name, mime)).toBe(format);
    });

    it('names the new folder after the archive without its extension', () => {
        expect(folderNameFor('site.tar.gz')).toBe('site');
        expect(folderNameFor('backup.TGZ')).toBe('backup');
        expect(folderNameFor('photos.tar')).toBe('photos');
    });
});
