import type { DriveNode } from '@hushos/drive/client';
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

/*
 * The question before a stranger's file that can run is on the computer: asked of what the download
 * found, answered by the person who is here, and by nobody after them.
 */
type Confirm = (files: DriveNode[]) => boolean | Promise<boolean>;
const app = vi.hoisted(() => ({
    confirm: [] as Confirm[],
    user: 'maya' as string | null,
    stopped: 0,
    watchers: new Set<(now: object, before: object) => void>(),
}));
vi.mock('@hushos/drive/downloads', () => ({
    createDownloadManager: () => ({
        download: (_nodes: unknown, _zip: unknown, how: { confirm?: Confirm } = {}) => {
            if (how.confirm) app.confirm.push(how.confirm);
        },
        deviceLocked: () => (app.stopped += 1),
    }),
}));
vi.mock('@/lib/drive/transfers/download-sinks', () => ({
    openSink: null,
    serviceWorkerUnavailable: null,
}));
vi.mock('@/lib/drive/drive', () => ({}));
vi.mock('@/lib/drive/saved-here', () => ({}));
vi.mock('@/lib/drive/drive-api', () => ({ driveApi: null }));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: {
        store: {
            getState: () => ({ unlockedUserId: app.user }),
            subscribe: (watcher: (now: object, before: object) => void) =>
                app.watchers.add(watcher),
        },
    },
}));
function signIn(user: string | null) {
    const [now, before] = [{ unlockedUserId: user }, { unlockedUserId: app.user }];
    app.user = user;
    for (const watcher of app.watchers) watcher(now, before);
}
const file = (name: string, version = 'v1', sent = true) =>
    ({
        id: name,
        kind: 'file',
        name,
        currentVersion: { id: version },
        metadata: sent ? { attributes: { 'sent-link': 'Erik' } } : {},
    }) as unknown as DriveNode;

async function page() {
    const { answerRunQuestion, downloadNodes, mayRunItem, useRunQuestion } =
        await import('@/lib/drive/transfers/downloads');
    const { result } = renderHook(() => useRunQuestion());
    /* One that begins; what it found comes later. */
    const begin = () => {
        downloadNodes([file('Summer')]);
        const confirm = app.confirm.pop()!;
        return (...files: DriveNode[]) => {
            let answer!: ReturnType<Confirm>;
            act(() => void (answer = confirm(files)));
            return answer;
        };
    };
    return {
        begin,
        asked: () => result.current?.files.map(({ name }) => name) ?? null,
        /* A download that found these files. */
        found: (...files: DriveNode[]) => begin()(...files),
        /* An item saved out of this archive. */
        item: (
            archive: DriveNode,
            index: number,
            saveName: string,
            open = new AbortController().signal,
        ) => {
            let answer!: ReturnType<Confirm>;
            act(() => void (answer = mayRunItem(archive, { index, saveName }, open)));
            return answer;
        },
        say: (yes: boolean) => act(() => answerRunQuestion(result.current!, yes)),
    };
}
afterEach(() => act(() => signIn('maya')));

test('only a stranger’s file that can run is asked about, once for each version of it', async () => {
    const { asked, found, say } = await page();
    expect(found(file('photo.jpg'), file('mine.exe', 'v1', false))).toBe(true);
    const first = found(file('photo.jpg'), file('setup.exe'));
    expect(asked()).toEqual(['setup.exe']);
    say(true);
    expect(await first).toBe(true);
    expect(found(file('setup.exe'))).toBe(true);
    const newer = found(file('setup.exe', 'v2'));
    expect(asked()).toEqual(['setup.exe']);
    say(false);
    expect(await newer).toBe(false);
});

test('an item out of a stranger’s archive is asked about by its own name, and each for itself', async () => {
    const { asked, item, say } = await page();
    const zip = file('Photos.zip');
    expect(item(zip, 0, 'beach.jpg')).toBe(true);
    expect(item(file('Mine.zip', 'v1', false), 1, 'setup.exe')).toBe(true);
    const first = item(zip, 1, 'setup.exe');
    expect(asked()).toEqual(['setup.exe']);
    say(true);
    expect(await first).toBe(true);
    expect(item(zip, 1, 'setup.exe')).toBe(true);
    void item(zip, 2, 'other.exe');
    expect(asked()).toEqual(['other.exe']);
    say(false);
});

test('closing the archive takes its question away with a no, and the item is asked about again', async () => {
    const { asked, item, say } = await page();
    const zip = file('Closed.zip');
    const viewer = new AbortController();
    const first = item(zip, 1, 'setup.exe', viewer.signal);
    expect(asked()).toEqual(['setup.exe']);
    act(() => viewer.abort());
    expect(asked()).toBeNull();
    expect(await first).toBe(false);
    void item(zip, 1, 'setup.exe');
    expect(asked()).toEqual(['setup.exe']);
    say(false);
});

test('two at once are asked about one after the other, each answered for itself', async () => {
    const { asked, found, say } = await page();
    const [one, other] = [found(file('a.exe')), found(file('b.exe'))];
    expect(asked()).toEqual(['a.exe']);
    say(false);
    expect(asked()).toEqual(['b.exe']);
    say(true);
    expect(await Promise.all([one, other])).toEqual([false, true]);
});

test('a lock takes the question away with a no, and what was agreed to before is asked again', async () => {
    const { asked, found, say } = await page();
    const agreed = found(file('setup.exe'));
    say(true);
    expect(await agreed).toBe(true);
    const open = found(file('other.exe'));
    act(() => signIn(null));
    expect(asked()).toBeNull();
    expect(await open).toBe(false);
    act(() => signIn('maya'));
    void found(file('setup.exe'));
    expect(asked()).toEqual(['setup.exe']);
});

test('a download begun before a lock asks nothing after it, nor goes on, whoever is here', async () => {
    const { asked, begin } = await page();
    const [first, second] = [begin(), begin()];
    const stopped = app.stopped;
    act(() => signIn(null));
    expect(app.stopped).toBe(stopped + 1);
    expect(first(file('setup.exe'))).toBe(false);
    act(() => signIn('maya'));
    expect(second(file('setup.exe'))).toBe(false);
    expect(asked()).toBeNull();
});
