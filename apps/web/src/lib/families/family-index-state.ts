/*
 * Where the indexing of each family's folders stands (lib/families/family-index.ts reads it): the
 * checks and the indexing write here. Imports nothing, so the always-on shell's modules can.
 */

/* What the last indexing to end came to, and the one under way (`turn`), if any. */
export type Entry = { known: 'whole' | 'partial' | null; turn: number; running: boolean };
const entries = new Map<string, Entry>();
/* Never the same twice, across families and locks: what a superseded one found is told from it. */
let turns = 0;
const watchers = new Set<() => void>();
const changed = () => {
    for (const watcher of watchers) watcher();
};
const NOTHING: Entry = { known: null, turn: 0, running: false };

/*
 * A family's check, as it ended (families-keys.ts familySynced). One not accepted is over for
 * whatever indexing an earlier one began: its folders show nothing now.
 */
export function familyChecked(groupId: string | null, status: string) {
    if (groupId === null || status === 'accepted') return;
    const entry = entries.get(groupId) ?? NOTHING;
    // One that got no answer leaves what was indexed, or is being, as it is.
    if (status === 'failed' && (entry.known || entry.running)) return;
    entries.set(groupId, { known: 'partial', turn: ++turns, running: false });
    changed();
}
/* An accepted check's folders are about to be opened and indexed: its turn, which `familyIndexed` takes. */
export function familyIndexing(groupId: string) {
    const turn = ++turns;
    entries.set(groupId, { ...(entries.get(groupId) ?? NOTHING), turn, running: true });
    changed();
    return turn;
}
/* They were, every one of them or not: kept only while no later check or indexing took its place. */
export function familyIndexed(groupId: string, turn: number, whole: boolean) {
    if (entries.get(groupId)?.turn !== turn) return;
    entries.set(groupId, { known: whole ? 'whole' : 'partial', turn, running: false });
    changed();
}
/* Locked or signed out: nothing is indexed for whoever unlocks next. */
export function forgetFamilyIndex() {
    entries.clear();
    changed();
}

export function watchFamilyIndex(watcher: () => void) {
    watchers.add(watcher);
    return () => {
        watchers.delete(watcher);
    };
}

export const familyIndexOf = (groupId: string | undefined) =>
    (groupId && entries.get(groupId)) || NOTHING;
