import { describe, expect, test } from 'vitest';
import { lastChanged, type DriveNode } from './client';

/*
 * When a file last changed, as the phones say it (Vault.swift's and Vault.kt's `modified`). The date
 * sealed with the name is the file's own. It counts unless the size sealed beside it is another
 * version's; then the server's does, which moves with every new version and every restore.
 */

const OWN = '2026-09-20T10:00:00.000Z';
const SERVER = '2026-12-23T16:57:00.000Z';
const file = (
    now: number | null,
    sealed: { size: number | null; modified: string | null } | null,
) =>
    ({
        updatedAt: SERVER,
        content: now === null ? null : { plaintextSize: now, thumbnailBytes: 0 },
        currentVersion: null,
        metadata: sealed && { name: 'notes.txt', mime: null, ...sealed },
    }) satisfies Partial<DriveNode>;

describe('when a file last changed', () => {
    test('never edited: its own date, though a rename or a move came later', () => {
        expect(lastChanged(file(31, { size: 31, modified: OWN }))).toBe(OWN);
    });

    test('edited, or an earlier version restored, with the details of another version still there: when that was', () => {
        expect(lastChanged(file(35, { size: 31, modified: OWN }))).toBe(SERVER);
        // An empty file is a version like any other.
        expect(lastChanged(file(0, { size: 31, modified: OWN }))).toBe(SERVER);
    });

    test('replaced by a device that sealed the details again: the date of the file it sent', () => {
        const sent = '2026-12-20T08:00:00.000Z';
        expect(lastChanged(file(35, { size: 35, modified: sent }))).toBe(sent);
    });

    test('a folder, a name that doesn’t open or a size that isn’t known: what there is', () => {
        expect(lastChanged(file(null, { size: null, modified: null }))).toBe(SERVER);
        expect(lastChanged(file(31, null))).toBe(SERVER);
        expect(lastChanged(file(null, { size: 31, modified: OWN }))).toBe(OWN);
    });
});
