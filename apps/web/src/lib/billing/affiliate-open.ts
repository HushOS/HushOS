import { useSyncExternalStore } from 'react';

/*
 * Whose branch somebody opened or closed, for as long as the page isn't loaded again: it stays while
 * they go to a person and come back. A short tree starts open, a long one with its top only: with
 * `root` at the top, that is whoever is directly below it.
 */
const SHORT = 20;

let chosen: Readonly<Record<string, boolean>> = {};
const readers = new Set<() => void>();
const subscribe = (reader: () => void) => {
    readers.add(reader);
    return () => void readers.delete(reader);
};

export function setBranchOpen(id: string, open: boolean) {
    chosen = { ...chosen, [id]: open };
    for (const reader of readers) reader();
}

export function useOpenBranches(people: number, root?: string) {
    const now = useSyncExternalStore(
        subscribe,
        () => chosen,
        () => chosen,
    );
    return (id: string) => now[id] ?? (id === root || people <= SHORT);
}
