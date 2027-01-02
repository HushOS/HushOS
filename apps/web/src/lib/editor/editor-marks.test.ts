import type { DriveNode } from '@hushos/drive/client';
import { describe, expect, test } from 'vitest';
import { integrityIssues, shownIntegrity } from '@hushos/drive/trust';
import { headerRow, markedRow, nextRead } from '@/lib/editor/editor-marks';
import { withLook, type Listed, type Look } from '@/lib/trust/looked-at';

/*
 * While the editor is open the viewer's Unverified mark speaks for the text on screen. Fails if a
 * newer version another device published (verified) takes the warning off text that came from an
 * unverified one, or if a save's own version never gets its marks.
 */

const row = (
    version: string,
    verdict: 'verified' | 'unverified',
    workspaceId = 'w',
    name = 'notes.txt',
) =>
    ({
        id: 'f',
        kind: 'file',
        name,
        workspaceId,
        parentId: 'root',
        currentVersion: { id: version },
        integrity: { metadata: verdict, version: verdict },
    }) as unknown as DriveNode;

describe('the marks while editing', () => {
    const opened = row('v1', 'unverified');

    test('text restored from another version shows as unchecked, never as the verified version read', () => {
        const read = row('v2', 'verified');
        const restored = nextRead({ row: read, versionId: 'v2' }, 'v2', undefined, true);
        const marked = markedRow(read, read, restored);
        expect(shownIntegrity(marked.integrity)?.version).toBe('unchecked');
        // The name record is still this row's.
        expect(shownIntegrity(marked.integrity)?.metadata).toBe('verified');
        // A save of the restored text is the person's own version again: its own verdict speaks.
        const saved = nextRead(restored, 'v3', row('v3', 'verified'));
        expect(
            shownIntegrity(markedRow(row('v3', 'verified'), read, saved).integrity)?.version,
        ).toBe('verified');
    });

    test('a draft from another version stays unchecked whatever is found of the version opened', () => {
        // Checked since others are trusted: later than anything a draft's row says.
        const good = { metadata: 'verified', version: 'verified', trust: 3 } as const;
        const waits = { metadata: 'unasked', version: 'unasked' } as const;
        const read = {
            ...row('v2', 'verified'),
            integrity: { metadata: 'unchecked', version: 'unchecked', waits },
        } as DriveNode;
        const look: Look = { asked: null, answer: { checks: good, whole: true } };
        const judged = (one: DriveNode) => withLook(one, look);
        const editing = (contentUnknown: boolean) => ({
            target: read,
            read: nextRead({ row: read, versionId: 'v2' }, 'v2', undefined, contentUnknown),
        });
        expect(headerRow(read, read, editing(false), judged)?.integrity).toEqual(good);
        const draft = headerRow(read, read, editing(true), judged)!;
        expect(integrityIssues(draft)).toMatchObject([
            { record: 'version', integrity: 'unchecked' },
        ]);
        // The name's own warning stands: whoever changed its keys can't be confirmed.
        const by = { id: 'maya', name: 'Maya' };
        const note = { writer: by, by, integrity: 'bad-signature', bound: true } as const;
        const rekeyed = { metadata: note, version: { ...note, by: null } };
        const renamed = headerRow(read, read, editing(true), (one) =>
            withLook(one, { asked: null, answer: { checks: { ...good, rekeyed }, whole: true } }),
        );
        expect(
            integrityIssues(renamed!).map((issue) => [issue.record, issue.rekey?.cause]),
        ).toEqual([
            ['metadata', 'unattested'],
            ['version', undefined],
        ]);
        // A mark that looks for itself would take that back, so it doesn't take such a row.
        // @ts-expect-error The look is in it already.
        draft satisfies Listed;
    });

    test('another device’s newer version never takes the warning off the text read', () => {
        const theirs = row('v2', 'verified');
        const marked = markedRow(theirs, opened, { row: opened, versionId: 'v1' });
        expect(shownIntegrity(marked.integrity)?.version).toBe('unverified');
    });

    test('the listing speaks for the text once it lists the very version the editor holds', () => {
        const mine = row('v3', 'verified');
        expect(markedRow(mine, opened, { row: opened, versionId: 'v3' })).toBe(mine);
        // A save whose version isn't known never adopts whatever the listing shows.
        expect(markedRow(mine, opened, { row: opened, versionId: null })).toBe(opened);
    });

    test('a row with the file’s id in another drive is not the file', () => {
        const elsewhere = row('v1', 'verified', 'other');
        expect(markedRow(elsewhere, opened, { row: opened, versionId: 'v1' })).toBe(opened);
    });

    test('a rename and a new version from another device: the header’s name and mark come from one row', () => {
        const read = row('v1', 'verified');
        // Renamed by someone whose name record doesn't check, with a new version: the listing now.
        const listed = {
            ...row('v2', 'verified', 'w', 'renamed.txt'),
            integrity: { metadata: 'unverified', version: 'verified' },
        } as unknown as DriveNode;
        const header = headerRow(listed, listed, {
            target: read,
            read: { row: read, versionId: 'v1' },
        });
        // Never the new name under the old name's verdict: both are the row the text came from.
        expect(header).toBe(read);
        expect(header?.name).toBe('notes.txt');
        // Without an editor, the listing's row as it is: the new name with its own Unverified record.
        const viewing = headerRow(listed, listed, null);
        expect(viewing?.name).toBe('renamed.txt');
        expect(shownIntegrity(viewing!.integrity)?.metadata).toBe('unverified');
    });

    test('after Save as a copy the header names the copy, once its row lists the version published', () => {
        const original = row('v1', 'unverified');
        const copy = {
            ...row('c1', 'unverified', 'w', 'notes (2).txt'),
            id: 'copy',
        } as unknown as DriveNode;
        const read = nextRead({ row: original, versionId: 'v1' }, 'c1', copy);
        expect(read.row).toBe(copy);
        expect(headerRow(original, original, { target: copy, read })?.name).toBe('notes (2).txt');
        // The copy's row already showing someone else's version speaks for nothing: the row before stands.
        const theirs = { ...copy, currentVersion: { id: 'c2' } } as unknown as DriveNode;
        expect(nextRead({ row: original, versionId: 'v1' }, 'c1', theirs).row).toBe(original);
        // A save's row from before it (its old version) never does either.
        expect(nextRead({ row: original, versionId: 'v1' }, 'v2', original).row).toBe(original);
    });
});
