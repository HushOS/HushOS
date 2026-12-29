import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, Navigate } from '@tanstack/react-router';
import { FolderXIcon, RotateCcwIcon, UsersIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { EmptyState } from '@/components/drive/file-list';
import { useDrive } from '@/components/drive/drive-shell';
import { areaBeingFound, type FamilyArea } from '@/components/drive/family-area';
import { FolderPage } from '@/components/drive/folder-page';
import { FamilySpaceScope } from '@/components/families/family-space';
import { Button } from '@/components/ui/button';
import { driveError, driveKeys } from '@/lib/drive/drive';
import { markOpen } from '@/lib/drive/open-marks';
import {
    deviceFolderWith,
    useDeviceFamily,
    type DeviceFolder,
} from '@/lib/families/device-family-state';
import { activeFamily, familiesQueryOptions } from '@/lib/families/families';
import {
    areaOf,
    knownAreaOf,
    membersById,
    openArea,
    openedArea,
    useAreaFeed,
    useFamilySpace,
} from '@/lib/families/spaces';
import { errorCopy } from '@/lib/groups/copy';
import { goesWhenRefused, neverAnswered, unreadable } from '@/lib/platform/no-answer';

export const Route = createFileRoute('/_authenticated/app/_drive/family/folders/$folderId')({
    head: () => ({ meta: [{ title: 'Family folder · HushOS' }] }),
    // The file open in the viewer, as in My files: a preview has an address of its own.
    validateSearch: (search: Record<string, unknown>): { preview?: string } =>
        typeof search.preview === 'string' && /^[0-9a-f-]{36}$/.test(search.preview)
            ? { preview: search.preview }
            : {},
    component: FamilyFolderRoute,
});

/*
 * The one family the account is in (docs/families-shared-pool.md decision 2), whose folders these
 * are. In none, the family page says so and offers to make one.
 */
function FamilyFolderRoute() {
    const { userId } = useDrive();
    const { folderId } = Route.useParams();
    const families = useQuery(familiesQueryOptions(userId));
    const device = useDeviceFamily(userId);
    // The folders this device kept show before the server says which family that is, or while it
    // can't be asked.
    const drawn = neverAnswered(families) ? device : null;
    if (families.isPending && !drawn)
        return <FolderPage folderId={folderId} area={areaBeingFound()} />;
    if (unreadable(families) && !drawn)
        return (
            <EmptyState
                icon={UsersIcon}
                title="Your family couldn’t be opened"
                body={errorCopy(families.error)}
            >
                <Button variant="outline" onClick={() => void families.refetch()}>
                    <RotateCcwIcon />
                    Try again
                </Button>
            </EmptyState>
        );
    const groupId = drawn?.groupId ?? activeFamily(families.data)?.id;
    if (!groupId) return <Navigate to="/app/family" replace />;
    return (
        <FamilySpaceScope
            key={groupId}
            groupId={groupId}
            waiting={
                <FolderPage
                    folderId={folderId}
                    area={areaBeingFound({
                        groupId,
                        family: activeFamily(families.data)?.name ?? drawn?.family,
                    })}
                />
            }
        >
            <FamilyFolderPage />
        </FamilySpaceScope>
    );
}

/*
 * A folder inside one of the family's folders: the same page as a folder in
 * My files, listed, checked and written by that family folder's own Drive
 * client. Which family folder holds it is found first (its top folder, one
 * listed already, or each asked in turn after a reload): where that is known here, and the folder's
 * client open, the page has it in its first frame; until it is, the page's frame stands with
 * placeholders in it. Before the family's check answers, the
 * folder is drawn from this device's copy, in the very list the checked one goes on in, so nothing
 * on the page starts over when it does; nothing in it acts meanwhile (FolderView's `fromDevice`).
 */
function FamilyFolderPage() {
    const { folderId } = Route.useParams();
    const space = useFamilySpace();
    const groupId = space.groupId;
    const queryClient = useQueryClient();
    // Asked again whenever the family's folders change as areaOf reads them (a sync that opens
    // one, drops one, or gives one another top folder); never for what may be written there,
    // which `state` below always reads from the latest sync.
    const folders = space.areas
        .map((area) => `${area.workspaceId}:${area.opened ? 'open' : 'shut'}:${area.view.root?.id}`)
        .join(',');
    const located = useQuery({
        queryKey: [...driveKeys.all, 'space', groupId, 'folder', folderId, folders],
        queryFn: () =>
            areaOf(space.userId, groupId, space.areas, folderId, (listing) =>
                queryClient.setQueryData(driveKeys.folder(folderId), listing),
            ),
        // At once where it is known here. Meanwhile this folder stays where it was found, while
        // that family folder is still listed and open: the page keeps its list rather than flashing
        // empty rows.
        placeholderData: (previous, previousQuery) =>
            knownAreaOf(space.userId, groupId, space.areas, folderId) ??
            (previous &&
            previousQuery?.queryKey[2] === groupId &&
            previousQuery.queryKey[4] === folderId &&
            space.areas.some((area) => area.workspaceId === previous && area.opened)
                ? previous
                : undefined),
        enabled: space.device === null,
        staleTime: Infinity,
        ...goesWhenRefused,
        retry: false,
    });
    const state = space.areas.find((area) => area.workspaceId === located.data);
    const opened = useQuery({
        queryKey: [...driveKeys.all, 'space', state?.workspaceId ?? '', 'open'],
        queryFn: () => openArea(space.userId, groupId, state!),
        // Its client already open here (search and Recent open every family folder's).
        placeholderData: () => state && openedArea(space.userId, groupId, state),
        enabled: state !== undefined && state.opened !== null,
        staleTime: Infinity,
        ...goesWhenRefused,
        retry: false,
    });
    useAreaFeed(opened.data ?? null, state?.workspaceId ?? '', space.recheck);
    const members = useMemo(() => membersById(space.members), [space.members]);
    // Open, by a check this page made itself: from here on the folder's rows act.
    const ready = opened.data !== undefined && !space.unchecked;
    useEffect(() => {
        if (ready) markOpen('open:family-ready');
    }, [ready]);

    // What the device drew stays until the folder's own client has it open.
    const drawn = deviceFolderWith(useDeviceFamily(space.userId), folderId);
    const [first, setFirst] = useState<{ folderId: string; at: DeviceFolder } | null>(null);
    if (drawn && (first?.folderId !== folderId || first.at.workspaceId !== drawn.workspaceId))
        setFirst({ folderId, at: drawn });
    const kept = space.device ? drawn : first?.folderId === folderId ? first.at : null;
    const waiting = located.isPending || (state !== undefined && opened.isPending);

    // Found, but its key did not open on this device: nothing to list it with.
    if (state && state.opened === null)
        return (
            <EmptyState
                icon={FolderXIcon}
                title="This folder couldn’t be opened"
                body={`HushOS couldn’t check this folder’s keys on this device. ${state.error ?? ''}`.trim()}
            >
                <Button variant="outline" onClick={space.recheck}>
                    <RotateCcwIcon />
                    Check again
                </Button>
            </EmptyState>
        );
    // What was found and opened stays when asking again gets no answer.
    const failed = [located, opened].find(unreadable);
    const error = failed?.error;
    if (!waiting && (error || !state))
        return (
            <EmptyState
                icon={FolderXIcon}
                title="This folder couldn’t be opened"
                body={error ? driveError(error) : 'It may have been deleted.'}
            >
                {error ? (
                    <Button variant="outline" onClick={() => void failed?.refetch()}>
                        <RotateCcwIcon />
                        Try again
                    </Button>
                ) : (
                    <Link
                        to="/app/family/folders"
                        className="text-sm font-semibold text-primary underline"
                    >
                        {space.family}
                    </Link>
                )}
            </EmptyState>
        );
    const shared = {
        groupId,
        family: space.family,
        members,
        manager: space.manager,
        mayShare: space.mayShare,
        recheck: space.recheck,
    };
    let area: FamilyArea;
    if (state && opened.data)
        area = {
            ...shared,
            workspaceId: state.workspaceId,
            rootId: opened.data.root.id,
            name: state.name ?? 'Family folder',
            write: state.write,
            rotation: state.view.rotation,
            unchecked: space.unchecked || undefined,
        };
    else if (kept) area = { ...shared, ...kept, write: 'writable', rotation: null, device: true };
    else area = areaBeingFound(shared);
    return <FolderPage folderId={folderId} area={area} />;
}
