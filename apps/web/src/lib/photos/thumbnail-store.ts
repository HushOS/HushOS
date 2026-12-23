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
 * mirror has too, and in what order they were last seen, a counter and never a time.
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
}
export type KeptThumbnail = { versionId: string; workspaceId: string; bytes: Uint8Array };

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
        },
        session,
    );
    /* How often each space was forgotten: what was fetched before the last time is kept for nobody. */
    const forgets = new Map<string, number>();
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
        /* `began`: from `writing`, before they were fetched. */
        writing(workspaceId: string) {
            const began = forgets.get(workspaceId);
            const write = open.writing();
            return async (kept: readonly KeptThumbnail[]) => {
                try {
                    await write(async (db) => {
                        if (forgets.get(workspaceId) !== began) return;
                        const tx = db.transaction(['thumbnails', 'seen'], 'readwrite');
                        const [thumbnails, seen] = [
                            tx.objectStore('thumbnails'),
                            tx.objectStore('seen'),
                        ];
                        const turn = await nextTurn(seen);
                        for (const { versionId, workspaceId: space, bytes } of kept) {
                            void thumbnails.put({ versionId, bytes });
                            void seen.put({
                                versionId,
                                workspaceId: space,
                                size: bytes.byteLength,
                                turn,
                            });
                        }
                        let total = 0;
                        const rows = await seen.index('turn').getAll();
                        for (const { size } of rows) total += size;
                        if (total > most)
                            for (const { versionId, size } of rows) {
                                if (total <= most * CLEARED_TO) break;
                                total -= size;
                                void thumbnails.delete(versionId);
                                void seen.delete(versionId);
                            }
                        await tx.done;
                    });
                } catch {
                    // Not kept: fetched again next time.
                }
            };
        },
        /* A family's, once it is let go of here. */
        async forget(workspaceId: string) {
            forgets.set(workspaceId, (forgets.get(workspaceId) ?? 0) + 1);
            const tx = (await open()).transaction(['thumbnails', 'seen'], 'readwrite');
            const seen = tx.objectStore('seen');
            for (const versionId of await seen.index('workspaceId').getAllKeys(workspaceId)) {
                void tx.objectStore('thumbnails').delete(versionId);
                void seen.delete(versionId);
            }
            await tx.done;
        },
    };
}
export type ThumbnailStore = ReturnType<typeof createThumbnailStore>;

export const photoThumbnails = createThumbnailStore(undefined, { session: deviceSession });
