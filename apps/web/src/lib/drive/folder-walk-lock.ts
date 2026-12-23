/*
 * One walk of a drive's key change at a time, across this browser's tabs and within one: two at once
 * re-key the same items under each other's hands, and each stops at what the other has begun. In a
 * family folder its own walks take it (lib/families/spaces.ts), the items still due for new keys
 * (lib/families/family-work.ts), and an item put right after a member's move (lib/drive/kept-items.ts);
 * in one's own drive, a change taken up again (lib/drive/rotation.ts).
 */
export function folderWalkLock<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    if (typeof navigator !== 'undefined' && navigator.locks)
        return navigator.locks.request(`hushos-area-walk:${workspaceId}`, work) as Promise<T>;
    return work();
}

/*
 * The same, never waited for: `busy` at once while another tab walks. What waits here holds up this
 * tab's shares and links too (rotationSettled), and a browser may stop the other tab for hours.
 */
export function folderWalkLockIfFree<T>(workspaceId: string, work: () => Promise<T>) {
    if (typeof navigator !== 'undefined' && navigator.locks)
        return navigator.locks.request(
            `hushos-area-walk:${workspaceId}`,
            { ifAvailable: true },
            async (lock) => (lock ? work() : ('busy' as const)),
        ) as Promise<T | 'busy'>;
    return work();
}
