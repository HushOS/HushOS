import { useQuery } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useState } from 'react';
import { FamilyAreaProvider, type FamilyArea } from '@/components/drive/family-area';
import { QUIET_MS } from '@/components/drive/file-list';
import { FolderView, pageFolderQueryOptions } from '@/components/drive/folder-view';
import { useFolderFirst } from '@/lib/drive/drive';

/*
 * Which folder a folder's address draws, and from when. A folder this device can list is there in
 * the first frame. One it has to ask for lets the folder it was opened from stand for a moment
 * (QUIET_MS), where nothing acts any more, so that a short wait shows neither an empty page nor
 * grey rows; after that its own page is drawn, placeholders in its rows' place.
 */
type Shown = { folderId: string; area: FamilyArea | null; since: number };
/* The folder on screen now: the one another is opened from, whichever route draws either. */
let shown: Shown | null = null;

/* A folder as it is asked for: when, and what stands meanwhile. */
function askedFor(folderId: string): { folderId: string; since: number; from: Shown | null } {
    // Drawn again by another part of the page (its family found): the wait goes on, not anew.
    if (shown?.folderId === folderId) return { folderId, since: shown.since, from: null };
    return { folderId, since: performance.now(), from: scrolled() ? null : shown };
}
/* Scrolled down, the page it was opened from would jump to its top as the address changes. */
function scrolled() {
    if (typeof document === 'undefined') return false;
    const sheet = document.querySelector('[data-scroll-restoration-id="app-sheet"]');
    return window.scrollY > 0 || (sheet?.scrollTop ?? 0) > 0;
}

export function FolderPage({
    folderId,
    area = null,
}: {
    folderId: string;
    /* The family folder it is in; null for one's own files, and what others shared. */
    area?: FamilyArea | null;
}) {
    const [asked, setAsked] = useState(() => askedFor(folderId));
    if (asked.folderId !== folderId) setAsked(askedFor(folderId));
    // Renders as the device comes to list it, so the wait ends then.
    const caughtUp = useFolderFirst(folderId, area?.workspaceId);
    const listing = useQuery({
        ...pageFolderQueryOptions(folderId, area),
        enabled: !area?.device,
    });
    const from = listing.isPending && asked.folderId === folderId ? asked.from : null;
    const { since } = asked;
    useEffect(() => {
        if (!from) return;
        const timer = window.setTimeout(
            () => setAsked((now) => ({ ...now, from: null })),
            Math.max(0, since + QUIET_MS - performance.now()),
        );
        return () => window.clearTimeout(timer);
    }, [from, since]);
    useLayoutEffect(() => {
        if (from) return;
        shown = { folderId, area, since };
        return () => {
            shown = null;
        };
    }, [from, folderId, area, since]);
    const at = from ?? { folderId, area };
    return (
        <FamilyAreaProvider value={at.area}>
            <FolderView
                key={at.folderId}
                folderId={at.folderId}
                leaving={from !== null}
                caughtUp={caughtUp}
                since={since}
            />
        </FamilyAreaProvider>
    );
}
