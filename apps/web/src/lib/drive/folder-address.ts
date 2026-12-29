import type { HeldPlace } from '@/lib/drive/transfers/held-files';

/*
 * The folder an address of the app names, as files are given to it: Home and Recent take them into
 * My files. Null for a page that is no folder's. While a page is on its way in, the one it was opened
 * from still stands (FolderPage, and any route whose code is loading): the address already says where
 * the person is going, and so where what they drop belongs.
 */
export function folderAt(pathname: string, rootId: string): HeldPlace | null {
    const path = pathname.replace(/\/+$/, '');
    const [, family] = /^\/app\/family\/folders\/([^/]+)$/.exec(path) ?? [];
    if (family) return { folderId: family, family: true, workspaceId: null };
    const [, own] = /^\/app\/drive\/f\/([^/]+)$/.exec(path) ?? [];
    if (own) return { folderId: own, family: false, workspaceId: null };
    if (/^\/app(\/drive|\/recent)?$/.test(path))
        return { folderId: rootId, family: false, workspaceId: null };
    return null;
}
