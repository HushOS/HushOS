import { createPhotoIndex } from '@hushos/drive/photos';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { authClient } from '@/lib/auth/auth-client';
import { backupRecord } from '@/lib/drive/backup-here';
import { driveClient, onSpacesChanged, spaceEntries } from '@/lib/drive/drive';
import { driveApi } from '@/lib/drive/drive-api';
import { kindOf } from '@/lib/images/photo-value';
import { createPictures } from '@/lib/photos/pictures';
import { photoThumbnails } from '@/lib/photos/thumbnail-store';
import { createPhotoSpaces, photosOf, type Photos } from '@/lib/photos/timeline';
import { forgetWithThumbnails } from '@/lib/viewers/thumbnails';

/* The photos of this account, through the app's own clients (timeline.ts), and their pictures (pictures.ts). */

const pictureKind = (name: string, mime: string | null) => {
    const kind = kindOf(name, mime ?? '');
    return kind === 'picture' || kind === 'video' ? kind : null;
};

/* The folders this person's phones back up to: pictures there without a date of their own count as photos. */
const backupFoldersQueryOptions = (userId: string) => ({
    queryKey: ['drive', 'backup-folders', userId] as const,
    queryFn: async () => {
        const folders = await backupRecord(userId).inside(() => true);
        return new Set(folders.map(({ place }) => place.folder));
    },
    staleTime: 60_000,
    retry: false,
});
export function usePhotos(userId: string, workspaceId: string, groupId: string | null): Photos {
    const { data: folders } = useQuery(backupFoldersQueryOptions(userId));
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
    return useMemo(
        () => photosOf(spaces.spaces(), groupId),
        // The version stands in for the tables, which change in place.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [spaces, version, groupId],
    );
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
