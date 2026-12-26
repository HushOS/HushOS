import { useSyncExternalStore } from 'react';
import type { GroupNotice } from '@/lib/groups/context';

/*
 * What a family's background pass (lib/families/family-work.ts) last found, kept apart from the pass
 * itself so the drive shell can read it: the sidebar counts members waiting to be checked from
 * it, and the shell stays off the groups data layer (lib/families/families-shell.ts). Nothing here does
 * work; the pass writes, the pages and the sidebar read.
 */

export type FamilyWork = {
    /* A pass is running. */
    running: boolean;
    /* Why the last pass stopped; it runs again at the next sync. */
    error: string | null;
    /* Members whose words need comparing again before their new keys are taken in. */
    needsCheck: string[];
    /* Folders' documents that changes made in this tab left empty, each once. */
    cleared: readonly GroupNotice[];
};

const IDLE: FamilyWork = { running: false, error: null, needsCheck: [], cleared: [] };
const states = new Map<string, FamilyWork>();
const listeners = new Set<() => void>();

export function setFamilyWork(groupId: string, next: Partial<FamilyWork>) {
    states.set(groupId, { ...(states.get(groupId) ?? IDLE), ...next });
    for (const listener of listeners) listener();
}
/* Found beside a pass, by a change asked for here: offered Continue with whoever the last pass found. */
export function waitsForContinue(groupId: string, userIds: readonly string[]) {
    const { needsCheck } = states.get(groupId) ?? IDLE;
    setFamilyWork(groupId, { needsCheck: [...new Set([...needsCheck, ...userIds])] });
}
export function documentsCleared(groupId: string, notices: readonly GroupNotice[]) {
    const { cleared } = states.get(groupId) ?? IDLE;
    const said = new Set(cleared.map((notice) => JSON.stringify(notice)));
    const more = notices.filter((notice) => !said.has(JSON.stringify(notice)));
    if (more.length > 0) setFamilyWork(groupId, { cleared: [...cleared, ...more] });
}
function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function useFamilyWork(groupId: string): FamilyWork {
    return useSyncExternalStore(
        subscribe,
        () => states.get(groupId) ?? IDLE,
        () => IDLE,
    );
}
