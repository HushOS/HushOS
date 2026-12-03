import type { DriveNode } from '@hushos/drive/client';
import { afterEach, expect, test, vi } from 'vitest';
import { asSaved, forgetSaved, maybeBeforeSave, noteSaved } from './saved-here';

const photo = (versionId: string | null) =>
    ({
        id: 'photo',
        kind: 'file',
        name: 'photo.jpg',
        currentVersion: versionId ? { id: versionId } : null,
    }) as DriveNode;

afterEach(forgetSaved);

test('a row from before a save made here is looked up, and one that shows the save is not', async () => {
    const look = vi.fn(async () => photo('saved'));
    expect(await asSaved(photo('before'), look)).toEqual(photo('before'));
    expect(look).not.toHaveBeenCalled();

    noteSaved('photo', 'saved');
    expect(await asSaved(photo('before'), look)).toEqual(photo('saved'));
    expect(look).toHaveBeenCalledTimes(1);
    expect(await asSaved(photo('saved'), look)).toEqual(photo('saved'));
    expect(look).toHaveBeenCalledTimes(1);
});

test('what the server says stands: somebody’s newer version, or an older one restored', async () => {
    noteSaved('photo', 'saved');
    const theirs = photo('theirs');
    expect(await asSaved(photo('before'), async () => theirs)).toBe(theirs);
    // Learned: their row needs no look of its own, and the save's is now the one behind.
    expect(maybeBeforeSave(theirs)).toBe(false);
    expect(maybeBeforeSave(photo('saved'))).toBe(true);
});

test('a save that lands while a row is looked up is the one handed on', async () => {
    noteSaved('photo', 'first');
    const answers = [photo('first'), photo('second')];
    const look = vi.fn(async () => {
        // The first answer was read before the second save, and arrives after it.
        if (answers.length === 2) noteSaved('photo', 'second');
        return answers.shift();
    });
    expect(await asSaved(photo('before'), look)).toEqual(photo('second'));
    expect(maybeBeforeSave(photo('first'))).toBe(true);
});

test('a save whose answer was lost has every row looked up', () => {
    noteSaved('photo', null);
    expect(maybeBeforeSave(photo('before'))).toBe(true);
});

test('a look that fails, or finds nothing, never answers the row from before', async () => {
    noteSaved('photo', 'saved');
    await expect(
        asSaved(photo('before'), () => Promise.reject(new Error('offline'))),
    ).rejects.toThrow('offline');
    await expect(asSaved(photo('before'), async () => undefined)).rejects.toThrow(
        'no longer there',
    );
    expect(maybeBeforeSave(photo('before'))).toBe(true);
});
