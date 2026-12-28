import { createPhotoIndex } from '@hushos/drive/photos';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { authClient } from '@/lib/auth/auth-client';
import { backupFolderIds } from '@/lib/drive/backup-here';
import { driveClient, onSpacesChanged, spaceEntries } from '@/lib/drive/drive';
import { driveApi } from '@/lib/drive/drive-api';
import { kindOf } from '@/lib/images/photo-value';
import { createPictures } from '@/lib/photos/pictures';
import { photoThumbnails } from '@/lib/photos/thumbnail-store';
import type { Reading } from '@/lib/photos/library';
import { createPhotoSpaces, photosOf, type Photos } from '@/lib/photos/timeline';
import { forgetWithThumbnails } from '@/lib/viewers/thumbnails';

/* The photos of this account, through the app's own clients (timeline.ts), and their pictures (pictures.ts). */

const pictureKind = (name: string, mime: string | null) => {
    const kind = kindOf(name, mime ?? '');
    return kind === 'picture' || kind === 'video' ? kind : null;
};

/* The folders this person's phones back up to: pictures there without a date of their own count as photos. */
const backupFoldersQueryOptions = (userId: string, workspaceId: string) => ({
    queryKey: ['drive', 'backup-folders', userId, workspaceId] as const,
    queryFn: async () => {
        // The record is the drive's own, and a page drawn from this device comes before the drive is.
        await driveClient.ready(workspaceId);
        return backupFolderIds(userId);
    },
    staleTime: 60_000,
    retry: 1,
});
/* `groupId`: a family's, or null for one's own (`photosOf`). */
export function usePhotos(userId: string, workspaceId: string, groupId: string | null) {
    const backup = useQuery(backupFoldersQueryOptions(userId, workspaceId));
    const folders = backup.data;
    const spaces = useMemo(
        () =>
            createPhotoSpaces({
                own: { workspaceId, client: driveClient },
                families: spaceEntries,
                onFamilies: onSpacesChanged,
                openIndex: (client, space, backupFolders) =>
                    createPhotoIndex({
                        client,
                        rpc: authClient.rpc,
                        userId,
                        workspaceId: space,
                        kindOf: pictureKind,
                        backupFolders,
                    }),
            }),
        [userId, workspaceId],
    );
    useEffect(() => spaces.start(), [spaces]);
    useEffect(() => {
        if (folders) spaces.backsUpTo(folders);
    }, [spaces, folders]);
    const version = useSyncExternalStore(spaces.subscribe, spaces.version, spaces.version);
    /* Others of them, or an album's, from the same indexes. */
    const photosFor = useCallback(
        (groupId: string | null, album?: string): Photos =>
            photosOf(spaces.spaces(), groupId, album),
        // The version stands in for the tables, which change in place.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [spaces, version],
    );
    const photos = useMemo(() => photosFor(groupId), [photosFor, groupId]);
    const { refetch } = backup;
    const retry = useCallback(
        (what: 'spaces' | 'backup') => (what === 'spaces' ? spaces.retry() : void refetch()),
        [spaces, refetch],
    );
    const backupRead: Reading = folders ? 'read' : backup.isError ? 'failed' : 'waiting';
    return { photos, photosFor, backup: backupRead, retry };
}

/* The app's pictures of photos, let go of with a lock, a sign-out and a family (lib/viewers/thumbnails.ts). */
export const pictures = createPictures({
    source: {
        urls: (space, versionIds) => driveApi.thumbnailUrls(space, versionIds),
        open: (input) => authClient.rpc('driveThumbnailFetch', input),
    },
    store: photoThumbnails,
});
forgetWithThumbnails(pictures.forget);
