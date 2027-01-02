import 'fake-indexeddb/auto';
import { createIndexedDbJournal } from '@hushos/drive/journal';
import { afterEach, expect, test, vi } from 'vitest';
import { authClient } from '@/lib/auth/auth-client';

/*
 * The app's own transfers, with Drive open in two tabs: an upload the other tab is sending is
 * waited for while this one is unlocked, and only then.
 */
vi.mock('@/lib/auth/auth-client', async () => {
    const { createStore } = await import('zustand/vanilla');
    const store = createStore(() => ({ unlockedUserId: 'user-1' as string | null }));
    return { authClient: { store, rpc: async () => ({}) } };
});

/* The browser's Web Locks, for the one lock the other tab holds. */
function webLocks() {
    let free = false;
    const queue = new Set<() => void>();
    vi.stubGlobal('navigator', {
        platform: '',
        userAgent: '',
        locks: {
            request: (
                _name: string,
                options: { ifAvailable?: boolean; signal?: AbortSignal },
                work: (lock: object | null) => unknown,
            ) =>
                new Promise((resolve, reject) => {
                    const grant = () => resolve(work({}));
                    if (free) return grant();
                    if (options.ifAvailable) return resolve(work(null));
                    queue.add(grant);
                    options.signal?.addEventListener('abort', () => {
                        if (queue.delete(grant)) reject(options.signal!.reason);
                    });
                }),
        },
    });
    return {
        waiting: () => queue.size,
        otherTabCloses: () => {
            free = true;
            for (const grant of queue) grant();
            queue.clear();
        },
    };
}

afterEach(() => vi.unstubAllGlobals());

test('a lock stops waiting for another tab’s upload, and opening Drive after the unlock takes it up', async () => {
    const locks = webLocks();
    await createIndexedDbJournal().putQueued({
        id: 'upload-1',
        workspaceId: 'ws',
        parentId: 'root',
        parentName: 'My files',
        name: 'report.pdf',
        replacesId: null,
        file: { name: 'report.pdf', size: 10, lastModified: 0, type: 'application/pdf' },
        handle: null,
        origin: 'file',
        stash: 'copy-1',
        createdAt: 0,
        updatedAt: 0,
    });
    const { restoreTransfers, transfers } = await import('./transfers');
    const listed = () => transfers.getState().uploads.map((item) => item.name);
    await restoreTransfers('ws');
    expect(listed()).toEqual([]);
    expect(locks.waiting()).toBe(1);

    authClient.store.setState({ unlockedUserId: null });
    expect(locks.waiting()).toBe(0);
    locks.otherTabCloses();

    authClient.store.setState({ unlockedUserId: 'user-1' });
    await restoreTransfers('ws');
    expect(listed()).toEqual(['report.pdf']);
});
