import type { TransfersState, UploadItem } from '@hushos/drive/transfers';
import { expect, test } from 'vitest';
import { createUploadsInto, NO_UPLOADS } from './uploads-into';

/*
 * What a folder's pending rows read of the uploads: the same list while only bytes move, a new
 * one when an upload is added or changes phase, and nothing kept for a folder once no upload goes
 * into it, whether or not that folder is on screen.
 */
const upload = (id: string, parentId: string, over: Partial<UploadItem> = {}) =>
    ({ id, name: `${id}.txt`, parentId, status: 'uploading', loaded: 0, ...over }) as UploadItem;

function queue(uploads: UploadItem[]) {
    let state: TransfersState = { uploads, active: 0, bytesPerSecond: 0 };
    const listeners = new Set<() => void>();
    const into = createUploadsInto(
        () => state,
        (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    );
    const set = (next: UploadItem[]) => {
        state = { ...state, uploads: next };
        for (const listener of listeners) listener();
    };
    return { into, set };
}

test('bytes going change nothing; a new phase gives a new list', () => {
    const { into, set } = queue([upload('a', 'docs')]);
    const first = into.of('docs');
    set([upload('a', 'docs', { loaded: 500 })]);
    expect(into.of('docs')).toBe(first);
    set([upload('a', 'docs', { status: 'done', nodeId: 'n' })]);
    expect(into.of('docs')).not.toBe(first);
});

test('a folder left with its uploads cleared, or all forgotten at a sign-out, keeps nothing', () => {
    const { into, set } = queue([upload('a', 'docs'), upload('b', 'photos')]);
    into.of('docs');
    into.of('photos');
    expect(into.held()).toBe(2);
    // The person moved on to Photos, then cleared what finished in Docs.
    set([upload('b', 'photos')]);
    expect(into.held()).toBe(1);
    // A sign-out forgets every upload.
    set([]);
    expect(into.held()).toBe(0);
    expect(into.of('photos')).toBe(NO_UPLOADS);
});
