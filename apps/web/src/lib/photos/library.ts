import type { FamilyIndex } from '@/lib/families/family-index';
import type { Photos } from '@/lib/photos/timeline';

/*
 * What Photos has to show, kept free of the page so that it is tested on its own. Three things are never
 * taken for one another: a library with no photos in it, one that isn't read yet, and one that couldn't be.
 * And what was asked for is shown or nothing is: a family's photos are never answered with one's own.
 */

/* Whose photos: one's own, a family's, or a family asked for that isn't known, is nobody's or couldn't be asked about. */
export type Whose<Family = { id: string }> = 'yours' | Family | 'waiting' | 'none' | 'failed';
export function whoseOf<Family extends { id: string } = { id: string }>(
    of: 'family' | undefined,
    { family, standing }: { family?: Family; standing: 'known' | 'waiting' | 'failed' },
): Whose<Family> {
    if (of !== 'family') return 'yours';
    return family ?? (standing === 'known' ? 'none' : standing);
}

/* The space the photos are taken from (`photosOf`): a family that isn't known has nobody's. */
export const groupOf = (whose: Whose) =>
    whose === 'yours' ? null : typeof whose === 'object' ? whose.id : NOBODY;
const NOBODY = '';

export type Library = 'photos' | 'loading' | 'empty' | 'failed' | 'no-family';
export function libraryOf({
    whose,
    photos,
    familyIndex,
    backupFolders,
}: {
    whose: Whose;
    photos: Pick<Photos, 'count' | 'read'>;
    familyIndex: FamilyIndex;
    /* Which folders the phones back up to: what is a photo goes by them. */
    backupFolders: 'pending' | 'read' | 'failed';
}): Library {
    if (whose === 'none') return 'no-family';
    if (whose === 'waiting') return 'loading';
    if (whose === 'failed') return 'failed';
    if (photos.count > 0) return 'photos';
    if (photos.read === 'pending' || familyIndex === 'pending' || backupFolders === 'pending')
        return 'loading';
    if (photos.read === 'failed' || familyIndex === 'partial' || backupFolders === 'failed')
        return 'failed';
    return 'empty';
}
