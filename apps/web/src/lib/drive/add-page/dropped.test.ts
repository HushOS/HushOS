import { expect, test, vi } from 'vitest';
import { createChoices } from './choices';
import { addDropped } from './dropped';
import type { SendState } from './sender';

/* A folder with one photo, listed when `listed` says so. */
const folder = (listed: Promise<void>) => {
    const photo = {
        isFile: true,
        isDirectory: false,
        name: 'photo.jpg',
        file: (done: (file: File) => void) => done(new File(['x'], 'photo.jpg')),
    };
    let left = [photo];
    const entry = {
        isFile: false,
        isDirectory: true,
        name: 'Trip',
        createReader: () => ({
            readEntries: (done: (entries: unknown[]) => void) =>
                void listed.then(() => {
                    done(left);
                    left = [];
                }),
        }),
    };
    return [{ kind: 'file', webkitGetAsEntry: () => entry }] as unknown as DataTransferItem[];
};
function setUp(state: Partial<SendState> = {}) {
    let read = () => {};
    const listed = new Promise<void>((resolve) => (read = resolve));
    const add = vi.fn();
    const getState = () => ({ items: [], pause: null, title: '', ...state }) as SendState;
    const choices = createChoices();
    const done = addDropped(folder(listed), { sender: { add, getState }, choices });
    return { add, choices, done, read: () => read() };
}

test('a folder goes by the location choice as it was dropped, however long it takes to read', async () => {
    const { add, choices, done, read } = setUp();
    // Meant for what is chosen next.
    choices.setKeepLocation(true);
    read();
    await done;
    expect(add).toHaveBeenCalledOnce();
    const [files, options] = add.mock.calls[0]!;
    expect(files.map(({ name }: File) => name)).toEqual(['photo.jpg']);
    expect(options).toEqual({ keepLocation: false });
});

test('a folder read after the link ended isn’t added to it', async () => {
    const { add, done, read } = setUp({ pause: { why: 'gone' } });
    read();
    await done;
    expect(add).not.toHaveBeenCalled();
});
