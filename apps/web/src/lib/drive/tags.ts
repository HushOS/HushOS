import {
    COLOUR_NAMES,
    nextColour,
    OFFERED_TAG_COLOURS,
    type TagColour,
    type TagPreset,
    type TagRegistry,
} from '@hushos/drive/client';
import { queryOptions, useQuery, type QueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import {
    clientFor,
    driveClient,
    groupOfSpace,
    refreshKeyChange,
    refuseChange,
    useCatalogueState,
} from '@/lib/drive/drive';
import { createTagPlaces } from '@/lib/drive/tag-writes';

/*
 * Tag lists as the query layer sees them, and what a tag looks like. Each is a
 * workspace's sealed document: My files' (`null` below), this account's own,
 * and one per family folder, the family's (docs/folder-capabilities.md, Tags),
 * read and written through that folder's own client. The counts come from the
 * place's catalogue on this device, so they follow the build and the feed.
 */
export const tagKeys = {
    all: ['drive', 'tags'] as const,
    registry: (workspaceId: string | null) => ['drive', 'tags', workspaceId ?? 'mine'] as const,
};

const places = createTagPlaces({
    clientFor,
    groupOf: groupOfSpace,
    refuseChange,
    refresh: (workspaceId) => refreshKeyChange({ workspaceId }),
});

/* A place's tag list: `null` is My files, a workspace id a family folder opened on this device. */
export const placeTagsQueryOptions = (workspaceId: string | null) =>
    queryOptions({
        queryKey: tagKeys.registry(workspaceId),
        queryFn: () => places.read(workspaceId, true),
        staleTime: 30_000,
    });
export const tagsQueryOptions = placeTagsQueryOptions(null);

/*
 * Saves a place's tag list; a family folder's is refused before any request where this device
 * may not write there, and waits out a key change once (lib/drive/tag-writes.ts).
 */
export function saveTags(workspaceId: string | null, next: TagRegistry) {
    return places.save(workspaceId, next);
}

export function invalidateTags(queryClient: QueryClient) {
    return queryClient.invalidateQueries({ queryKey: tagKeys.all });
}

/*
 * The swatches offered for a tag: the ones folders offer, stored as their hex, so
 * the two pickers match. Tags made before keep their Ledger preset (TAG_SWATCH).
 */
export const OFFERED_COLOURS = OFFERED_TAG_COLOURS;
/* The colour a new tag starts with: the next offered one, cycling. */
export function suggestedColour(registry: TagRegistry): TagColour {
    return nextColour(registry);
}
const TEAL = '#23766d';
const CORAL = '#b4503b';

/* The presets as the swatch's background; a hex colour paints itself. */
export const TAG_SWATCH: Record<TagPreset, string> = {
    blue: 'bg-primary',
    ink: 'bg-ink',
    yellow: 'bg-(--tag-yellow)',
    teal: 'bg-[#23766d]',
    coral: 'bg-[#b4503b]',
};
const TAG_COLOUR_LABEL: Record<TagPreset, string> = {
    blue: 'Blue',
    ink: 'Ink',
    yellow: 'Yellow',
    teal: 'Teal',
    coral: 'Coral',
};
/* A tag colour's name: an offered swatch's, an older tag's preset, or null for one of its own. */
export function tagColourLabel(colour: TagColour): string | null {
    return (
        (COLOUR_NAMES as Record<string, string>)[colour] ??
        (TAG_COLOUR_LABEL as Record<string, string>)[colour] ??
        null
    );
}
/*
 * A stamp's ink: the colour as CSS and the text that reads on it. A preset
 * brings its own foreground token, so it follows the theme; a hex colour gets
 * ink or sheet-coloured text, whichever contrasts more with it, and a rim of
 * itself a shade deeper so a white or pale tag keeps an edge on the page.
 */
const TAG_INK: Record<TagPreset, { fill: string; text: string }> = {
    blue: { fill: 'var(--primary)', text: 'var(--primary-foreground)' },
    ink: { fill: 'var(--ink)', text: 'var(--card)' },
    yellow: { fill: 'var(--tag-yellow)', text: 'var(--on-tag-yellow)' },
    teal: { fill: TEAL, text: '#ffffff' },
    coral: { fill: CORAL, text: '#ffffff' },
};
function luminance(hex: string) {
    const channel = (at: number) => {
        const c = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}
// A hex tag is the same in both themes, so its text is too: the light theme's ink and sheet.
const INK = '#17203a';
const SHEET = '#ffffff';
const INK_LUMINANCE = luminance(INK);
const SHEET_LUMINANCE = luminance(SHEET);
/*
 * What reads on a fixed `#rrggbb` fill, the same in both themes: the light theme's ink or
 * white, whichever contrasts more. Tag stamps use it, and so do the pickers' checks.
 */
export function inkOn(hex: string): string {
    const fill = luminance(hex);
    const onInk = (fill + 0.05) / (INK_LUMINANCE + 0.05);
    const onSheet = (SHEET_LUMINANCE + 0.05) / (fill + 0.05);
    return onInk >= onSheet ? INK : SHEET;
}
export function tagInk(colour: TagColour | null): { fill: string; text: string } {
    if (colour && colour in TAG_INK) return TAG_INK[colour as TagPreset];
    if (colour) return { fill: colour, text: inkOn(colour) };
    return { fill: 'var(--muted-foreground)', text: 'var(--card)' };
}
export function swatchProps(colour: TagColour | null) {
    if (colour && colour in TAG_SWATCH)
        return { className: TAG_SWATCH[colour as TagPreset], style: undefined };
    if (colour) return { className: '', style: { backgroundColor: colour } };
    return { className: 'bg-muted-foreground', style: undefined };
}

export function tagById(registry: TagRegistry | null | undefined, id: string) {
    return registry?.tags.find((tag) => tag.id === id) ?? null;
}

/*
 * The client a place's items are counted from: never the personal one in place of a family
 * folder this device has not opened (or has let go of), which would count My files instead.
 */
function countingClient(workspaceId: string | null) {
    if (workspaceId === null) return driveClient;
    return groupOfSpace(workspaceId) === null ? null : clientFor(workspaceId);
}

/*
 * Whether a place's counts are no final word: its catalogue isn't built, or holds rows not settled
 * yet (DriveClient.settling), or its family folder isn't open here, so nothing is counted at all.
 */
export function useTagCountsSettling(workspaceId: string | null = null) {
    const client = countingClient(workspaceId);
    useCatalogueState(client ?? driveClient);
    return client?.settling() ?? true;
}
/* Live items per tag in a place on this device, settled ones only (DriveClient.tagCounts); recomputed as its catalogue changes and as its list arrives. */
export function useTagCounts(workspaceId: string | null = null) {
    const client = countingClient(workspaceId);
    const state = useCatalogueState(client ?? driveClient);
    const registry = useQuery(placeTagsQueryOptions(workspaceId)).data;
    return useMemo(
        () => client?.tagCounts() ?? new Map<string, number>(),
        // Every change of the catalogue's state, settling included (rows count once settled).
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [client, state, registry],
    );
}
