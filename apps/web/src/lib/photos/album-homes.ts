import { familyAccessOf, spaceEntries } from '@/lib/drive/drive';

/* A family's folder that albums can be made in, and added to, on this device now. */
export type AlbumHome = { workspaceId: string; rootId: string; name: string };

export function albumHomes(groupId: string): AlbumHome[] {
    return spaceEntries().flatMap(({ workspaceId, groupId: of, client, searchable, folder }) => {
        const root = client.workspace?.root;
        if (of !== groupId || !searchable || !root || !client.rowSettled(root.id)) return [];
        const access = familyAccessOf(root);
        return access?.writable
            ? [{ workspaceId, rootId: root.id, name: folder ?? 'Family folder' }]
            : [];
    });
}
