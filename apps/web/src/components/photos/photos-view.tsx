import type { DriveNode } from '@hushos/drive/client';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi, Navigate, useRouter } from '@tanstack/react-router';
import { ChevronDownIcon, FileUpIcon, ImageIcon } from 'lucide-react';
import { useMemo, useRef } from 'react';
import { useDrive } from '@/components/drive/drive-shell';
import { EmptyState } from '@/components/drive/file-list';
import { useListActions } from '@/components/drive/list-actions';
import { AccessCell, FamilyAccess, useAccessIndex } from '@/components/drive/sharing/access';
import { UploadInputs, type UploadPicker } from '@/components/drive/upload-controls';
import { Preview } from '@/components/drive/viewers/preview';
import { PhotoGrid, PhotoSkeleton, type FamilyMark } from '@/components/photos/photo-grid';
import { PageHeader } from '@/components/shared/page-header';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { Button } from '@/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
    driveClient,
    folderQueryOptions,
    groupOfSpace,
    useCataloguesVersion,
    useCatalogueState,
} from '@/lib/drive/drive';
import { useFamilyIndex } from '@/lib/families/family-index';
import { useYourFamily } from '@/lib/families/your-family';
import { usePhotosOffered } from '@/lib/photos/offered';
import { usePhotos } from '@/lib/photos/photos';
import type { Photos } from '@/lib/photos/timeline';

/*
 * Photos (docs/photos-design.md 4.1): every photo and video by the month it was taken in, this person's own
 * or their family's. It draws from the index on this device; a photo opens once its own row has.
 */

const page = getRouteApi('/_authenticated/app/_drive/photos');
/* The viewer goes to the next photos either way; it is given no more of them at a time. */
const NEIGHBOURS = 50;

export function PhotosView() {
    const offered = usePhotosOffered();
    // A bookmark, on a server where Photos is off.
    if (offered === false) return <Navigate to="/app" replace />;
    return offered ? <Timeline /> : <PhotoSkeleton />;
}

function Timeline() {
    const { rootId, userId, workspaceId } = useDrive();
    const { of, preview } = page.useSearch();
    const navigate = page.useNavigate();
    const router = useRouter();
    const family = useYourFamily(userId) ?? null;
    const shown = of === 'family' ? family : null;
    const photos = usePhotos(userId, workspaceId, shown?.id ?? null);
    const { phase } = useCatalogueState();
    const familyIndex = useFamilyIndex(userId);
    const top = useQuery(folderQueryOptions(rootId)).data;
    const picker = useRef<UploadPicker>(null);
    const pushed = useRef(false);

    const { viewable, current, place } = useViewed(photos, preview);
    const access = useAccessIndex(true);
    const inherited = (node: DriveNode) =>
        driveClient.ancestorsOf(node.id).some((above) => access.has(above.id));
    function show(node: DriveNode | null, replace = false) {
        if (node) {
            if (!replace) pushed.current = true;
            void navigate({ search: { of, preview: node.id }, replace });
        } else if (pushed.current) {
            pushed.current = false;
            router.history.back();
        } else void navigate({ search: { of }, replace: true });
    }
    const list = useListActions({ onOpen: show, inherited });

    const upload = top && !shown && (
        <Button onClick={() => picker.current?.pickFiles()}>
            <FileUpIcon />
            Upload
        </Button>
    );
    return (
        <div className="flex flex-[1_0_auto] flex-col">
            <PageHeader
                title="Photos"
                // The first month's heading brings its own room.
                className="pb-0 md:pb-1"
                titleAction={
                    family && (
                        <WhoseMenu
                            family={family}
                            shown={shown !== null}
                            onShow={(theirs) =>
                                void navigate({ search: theirs ? { of: 'family' } : {} })
                            }
                        />
                    )
                }
            >
                {photos.count > 0 && upload}
            </PageHeader>
            {photos.count > 0 ? (
                <div className="flex flex-col pb-8 md:px-8">
                    <PhotoGrid
                        // Another's photos begin at their own top.
                        key={shown?.id ?? 'yours'}
                        photos={photos}
                        family={shown ? null : family}
                        onOpen={(photo) => {
                            const node = photos.settled(photo);
                            if (node) show(node);
                        }}
                    />
                </div>
            ) : phase === 'failed' && !shown ? (
                <EmptyState
                    icon={ImageIcon}
                    title="Your photos couldn’t be opened"
                    body="Reload the page to try again."
                />
            ) : photos.whole && familyIndex !== 'pending' ? (
                <EmptyState icon={ImageIcon} title="No photos yet">
                    {upload}
                </EmptyState>
            ) : (
                <div className="md:px-8">
                    <PhotoSkeleton />
                </div>
            )}
            {top && !shown && (
                <UploadInputs folder={top.folder} known={top.children} handle={picker} />
            )}
            {list.dialogs}
            <Preview
                files={viewable}
                current={current}
                place={place}
                onChange={(node) => show(node, node !== null)}
                onDownload={(node) => list.download([node])}
                onShare={list.share}
                onInfo={list.openInfo}
                access={(node) =>
                    groupOfSpace(node.workspaceId) === null ? (
                        <AccessCell
                            access={access.get(node.id)}
                            inherited={inherited(node)}
                            alone="Only you"
                        />
                    ) : (
                        <FamilyAccess node={node} />
                    )
                }
                editable={(node) => list.capsOf([node]).edit}
            />
        </div>
    );
}

/*
 * The photo open in the viewer and those either side of it, each as the server last had it: one
 * deleted, moved to the Trash or in a family folder that closed is in neither.
 */
function useViewed(photos: Photos, preview: string | undefined) {
    const catalogues = useCataloguesVersion();
    return useMemo(() => {
        const at = preview === undefined ? -1 : photos.indexOf(preview);
        if (at < 0) return { viewable: [], current: null, place: null };
        const viewable: DriveNode[] = [];
        const last = Math.min(photos.count - 1, at + NEIGHBOURS);
        for (let photo = Math.max(0, at - NEIGHBOURS); photo <= last; photo++) {
            const node = photos.settled(photo);
            if (node) viewable.push(node);
        }
        return {
            viewable,
            current: viewable.find((node) => node.id === preview) ?? null,
            place: { at, of: photos.count },
        };
        // The version stands in for the catalogues' contents.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [photos, preview, catalogues]);
}

/* Whose photos: this person's, or their family's. Not there at all for somebody without one. */
function WhoseMenu({
    family,
    shown,
    onShow,
}: {
    family: FamilyMark;
    shown: boolean;
    onShow: (family: boolean) => void;
}) {
    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                render={
                    <Button
                        variant="ghost"
                        // A long name gives way to the title, on a phone's top bar too.
                        className="min-w-0 shrink-[99999] text-primary max-md:gap-1 max-md:px-2"
                        aria-label={`Whose photos: ${shown ? family.name : 'Yours'}`}
                    />
                }
            >
                {shown && <PersonAvatar name={family.name} seed={family.id} size={20} />}
                <span className="truncate">{shown ? family.name : 'Yours'}</span>
                <ChevronDownIcon aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
                align="start"
                sideOffset={6}
                className="w-auto max-w-[min(24rem,calc(100vw-2rem))] min-w-56"
            >
                <DropdownMenuRadioGroup
                    value={shown ? 'family' : 'yours'}
                    aria-label="Whose photos"
                >
                    <DropdownMenuRadioItem closeOnClick value="yours" onClick={() => onShow(false)}>
                        Yours
                    </DropdownMenuRadioItem>
                    <DropdownMenuRadioItem closeOnClick value="family" onClick={() => onShow(true)}>
                        <span className="min-w-0 wrap-anywhere">{family.name}</span>
                    </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
