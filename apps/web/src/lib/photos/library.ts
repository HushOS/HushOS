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

/* How reading something stands. */
export type Reading = 'waiting' | 'read' | 'failed';
/* What a timeline is read from, each with its own word on how that went. */
export type Sources = {
    /* The server's list of families, and whether it has any. */
    list: Reading;
    /* The opening of the family's folders (lib/families/family-index.ts). */
    familyIndex: FamilyIndex;
    /* The drive and the folders themselves, null before any was begun (`photosOf`). */
    spaces: Photos['read'];
    /* Which folders the phones back up to: what is a photo goes by them. */
    backup: Reading;
};
export type Source = keyof Sources;
export type Library = {
    shows: 'photos' | 'loading' | 'empty' | 'failed' | 'no-family';
    /* What couldn't be read, also beside photos that could: Try again asks for these and no others. */
    failed: Source[];
};

/*
 * The one answer for the page. Photos show as soon as there is one; without any, the page waits while
 * anything may still bring one, and only when everything was read says that there are none.
 */
export function libraryOf(whose: Whose, count: number, sources: Sources): Library {
    const readings = Object.entries({
        list: sources.list,
        familyIndex: INDEXED[sources.familyIndex],
        spaces: spacesRead(sources),
        backup: sources.backup,
    } satisfies Record<Source, Reading>) as [Source, Reading][];
    const failed = readings.filter(([, reading]) => reading === 'failed').map(([source]) => source);
    const waiting = readings.some(([, reading]) => reading === 'waiting');
    const shows =
        whose === 'none'
            ? 'no-family'
            : whose === 'waiting'
              ? 'loading'
              : whose === 'failed'
                ? 'failed'
                : count > 0
                  ? 'photos'
                  : waiting
                    ? 'loading'
                    : failed.length
                      ? 'failed'
                      : 'empty';
    return { shows, failed };
}
const INDEXED = {
    none: 'read',
    pending: 'waiting',
    whole: 'read',
    partial: 'failed',
} as const satisfies Record<FamilyIndex, Reading>;

/* All of them read, or the worst of what they say: one still to come before one that failed. */
function spacesRead({ spaces, familyIndex }: Sources): Reading {
    if (!spaces) return 'waiting';
    // A family's folder that nothing is opening, though the opening of them is over: that failed.
    const each = spaces.map(({ family, read }) =>
        read === 'idle' && family && familyIndex === 'partial' ? 'failed' : read,
    );
    if (each.some((read) => read === 'idle' || read === 'pending')) return 'waiting';
    return each.includes('failed') ? 'failed' : 'read';
}
