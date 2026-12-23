import type { DBSchema } from 'idb';
import { accountDatabase, type SignedOutOf } from '@/lib/account/account-database';
import { deviceSession } from '@/lib/account/device-session';

/*
 * The thumbnails Photos has shown, kept in this browser exactly as the server holds them: sealed under
 * each file's own key, so a locked browser has nothing to open them with (docs/photos-design.md 4.2).
 * 200 MB at most, the longest unseen going first. Of one's own drive and of families, never of what somebody
 * else shared. A sign-out deletes the database (lib/account/device-data.ts); a family's go as the family does.
 *
 * What a locked browser shows: how many, their versions' random ids and their sizes, all of which the tree's
 * mirror has too, in what order they were last seen, a counter and never a time, and how often a family's
 * were let go of, not whose.
 */

const MOST_BYTES = 200_000_000;
/* How far under it a clearing goes, so that not every new one is followed by another. */
const CLEARED_TO = 0.9;

type Row = { versionId: string; bytes: Uint8Array };
/* Beside it, what the clearing reads: the bytes themselves are never read for that. */
type Seen = { versionId: string; workspaceId: string; size: number; turn: number };
interface Schema extends DBSchema {
    thumbnails: { key: string; value: Row };
    seen: { key: string; value: Seen; indexes: { turn: number; workspaceId: string } };
    /*
     * `bytes`: what all of them take, kept with every change rather than counted. `forgets`: how often any
     * family's were let go of, by whichever tab: what was fetched before the last time is kept for nobody.
     */
    counts: { key: 'bytes' | 'forgets'; value: number };
}
export type KeptThumbnail = { versionId: string; workspaceId: string; bytes: Uint8Array };

/* Not waited for one by one: a write that fails takes the others with it, and the transaction's end says so. */
const letBe = (work: Promise<unknown>) => void work.catch(() => {});

export function createThumbnailStore(
    name = 'hushos-photo-thumbnails',
    { most = MOST_BYTES, session }: { most?: number; session?: SignedOutOf } = {},
) {
    const open = accountDatabase<Schema>(
        name,
        1,
        (db) => {
            db.createObjectStore('thumbnails', { keyPath: 'versionId' });
            const seen = db.createObjectStore('seen', { keyPath: 'versionId' });
            seen.createIndex('turn', 'turn');
            seen.createIndex('workspaceId', 'workspaceId');
            db.createObjectStore('counts');
        },
        session,
    );
    const nextTurn = async (seen: {
        index(name: 'turn'): {
            openKeyCursor(range: null, direction: 'prev'): Promise<{ key: number } | null>;
        };
    }) => ((await seen.index('turn').openKeyCursor(null, 'prev'))?.key ?? 0) + 1;

    return {
        /* The ones kept of `versionIds`, each now the latest seen. Never fails: none is an answer. */
        async read(versionIds: readonly string[]): Promise<Map<string, Uint8Array>> {
            const found = new Map<string, Uint8Array>();
            try {
                const tx = (await open()).transaction(['thumbnails', 'seen'], 'readwrite');
                letBe(tx.done);
                const seen = tx.objectStore('seen');
                const turn = await nextTurn(seen);
                await Promise.all(
                    versionIds.map(async (versionId) => {
                        const [row, at] = await Promise.all([
                            tx.objectStore('thumbnails').get(versionId),
                            seen.get(versionId),
                        ]);
                        if (!row || !at) return;
                        found.set(versionId, row.bytes);
                        await seen.put({ ...at, turn });
                    }),
                );
                await tx.done;
            } catch {
                // Private browsing, a full disk, signed out: fetched again.
            }
            return found;
        },
        /* Asked for before they are fetched: what it returns keeps them, unless a family was let go of meanwhile. */
        async writing() {
            const write = open.writing();
            const began = await open()
                .then((db) => db.get('counts', 'forgets'))
                .catch(() => null);
            return async (kept: readonly KeptThumbnail[]) => {
                if (began === null) return;
                try {
                    await write(async (db) => {
                        const tx = db.transaction(['thumbnails', 'seen', 'counts'], 'readwrite');
                        letBe(tx.done);
                        const thumbnails = tx.objectStore('thumbnails');
                        const seen = tx.objectStore('seen');
                        const counts = tx.objectStore('counts');
                        if ((await counts.get('forgets')) !== began) return tx.done;
                        const turn = await nextTurn(seen);
                        let total = (await counts.get('bytes')) ?? 0;
                        for (const { versionId, workspaceId, bytes } of kept) {
                            const size = bytes.byteLength;
                            total += size - ((await seen.get(versionId))?.size ?? 0);
                            letBe(thumbnails.put({ versionId, bytes }));
                            letBe(seen.put({ versionId, workspaceId, size, turn }));
                        }
                        if (total > most) {
                            let oldest = await seen.index('turn').openCursor();
                            while (oldest && total > most * CLEARED_TO) {
                                total -= oldest.value.size;
                                letBe(thumbnails.delete(oldest.value.versionId));
                                letBe(oldest.delete());
                                oldest = await oldest.continue();
                            }
                        }
                        letBe(counts.put(total, 'bytes'));
                        await tx.done;
                    });
                } catch {
                    // Not kept: fetched again next time.
                }
            };
        },
        /* A family's, once it is let go of here: gone for every tab, and none of them brings one back. */
        async forget(workspaceId: string) {
            const tx = (await open()).transaction(['thumbnails', 'seen', 'counts'], 'readwrite');
            letBe(tx.done);
            const seen = tx.objectStore('seen');
            const counts = tx.objectStore('counts');
            let total = (await counts.get('bytes')) ?? 0;
            for (const { versionId, size } of await seen.index('workspaceId').getAll(workspaceId)) {
                total -= size;
                letBe(tx.objectStore('thumbnails').delete(versionId));
                letBe(seen.delete(versionId));
            }
            letBe(counts.put(total, 'bytes'));
            letBe(counts.put(((await counts.get('forgets')) ?? 0) + 1, 'forgets'));
            await tx.done;
        },
    };
}
export type ThumbnailStore = ReturnType<typeof createThumbnailStore>;

export const photoThumbnails = createThumbnailStore(undefined, { session: deviceSession });
