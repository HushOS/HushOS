import { familyChecked } from '@/lib/families/family-index-state';
import { failedSync, type FailedSync } from '@/lib/groups/refused';
import type { SyncResult } from '@/lib/groups/sync';

/*
 * What the always-on Drive shell needs of families beyond lib/families/families-shell
 * without loading the families layer: the key of the app-wide families pass
 * it shares with the families pages (familiesSyncKey in lib/families/families.ts, a
 * test holds them equal), and a note each family sync leaves, so the family
 * folders' clients follow a sync the shell ran (lib/families/spaces.ts listens).
 */

export const familiesSyncAllKey = (userId: string) => ['families', userId, 'sync-all'] as const;

/* `groupId` is null for a pass that failed before it asked about any family: no family was checked. */
type Listener = (
    ...checked:
        | [groupId: string, result: SyncResult | FailedSync]
        | [groupId: null, result: FailedSync]
) => void;
const listeners = new Set<Listener>();
export function onFamilySynced(listener: Listener) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
/* How many checks of each family were announced here, so one can tell whether another came between. */
const announced = new Map<string, number>();
export const checksAnnounced = (): ReadonlyMap<string, number> => new Map(announced);
/*
 * The families a check has judged here since the last unlock, whatever it came to; one that got no
 * answer judged nothing. From then on the check speaks for the family, never this device's copy
 * (device-family.ts): what a refusal closes there is still being written as it is told.
 */
const judged = new Set<string>();
export const familyJudged = (groupId: string) => judged.has(groupId);
export const forgetJudged = () => judged.clear();
export function familySynced(...checked: Parameters<Listener>) {
    if (checked[0] !== null) announced.set(checked[0], (announced.get(checked[0]) ?? 0) + 1);
    const refused = checked[1].status === 'failed' && checked[1].refused;
    if (checked[0] !== null && (checked[1].status !== 'failed' || refused)) judged.add(checked[0]);
    familyChecked(checked[0], refused ? 'refused' : checked[1].status);
    for (const listener of listeners) listener(...checked);
}
/*
 * A check, and that it failed, said before the failure is thrown on: the query running it keeps
 * what it last had on screen, and nothing may be deleted for a family on the strength of that.
 */
export async function checkingFamily<T>(groupId: string | null, check: () => Promise<T>) {
    try {
        return await check();
    } catch (error) {
        const failed = failedSync(error);
        if (groupId === null) familySynced(null, failed);
        else familySynced(groupId, failed);
        throw error;
    }
}
