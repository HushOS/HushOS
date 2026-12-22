import { useSyncExternalStore } from 'react';

/*
 * The family this device drew before the server was asked (device-family.ts), for the shell and the
 * pages that show it: its id, its name and its folders, by what was sealed here after the last
 * check. Only until the family's own check answers, which goes by what the server serves; gone at a
 * lock, and as soon as that check doesn't accept the family. Imports nothing, so the always-on
 * shell's modules can read it.
 */
export type DeviceFolder = {
    workspaceId: string;
    rootId: string;
    name: string;
    holds(folderId: string): boolean;
};
export type DeviceFamily = {
    userId: string;
    groupId: string;
    family: string;
    folders: readonly DeviceFolder[];
};

let shown: DeviceFamily | null = null;
const watchers = new Set<() => void>();
export function showDeviceFamily(family: DeviceFamily | null) {
    if (family === shown) return;
    shown = family;
    for (const watcher of watchers) watcher();
}
export const deviceFamily = () => shown;

const watch = (watcher: () => void) => {
    watchers.add(watcher);
    return () => {
        watchers.delete(watcher);
    };
};
export function useDeviceFamily(userId: string) {
    const family = useSyncExternalStore(watch, deviceFamily, () => null);
    return family?.userId === userId ? family : null;
}
/* Which of its folders holds `folderId`, by the rows it was drawn from. */
export const deviceFolderWith = (family: DeviceFamily | null, folderId: string) =>
    family?.folders.find((folder) => folder.holds(folderId)) ?? null;
