import { createFileRoute, Link } from '@tanstack/react-router';
import { ChevronRightIcon, EllipsisIcon, FolderOpenIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { EmptyState, RowMenuButton } from '@/components/drive/file-list';
import { FINISHING_KEY_CHANGE } from '@/components/drive/family-area';
import { useFamilyPage } from '@/components/families/family-page';
import { FamilySpaceView } from '@/components/families/family-space';
import { RenameFamilyFolderDialog } from '@/components/families/rename-folder-dialog';
import { DeleteFamilyFolderDialog } from '@/components/families/delete-folder-dialog';
import { FolderMark } from '@/components/marks/folder-mark';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useDeviceFamily } from '@/lib/families/device-family-state';
import type { AreaState } from '@/lib/groups/sync';
import { useFamilySpace } from '@/lib/families/spaces';

export const Route = createFileRoute('/_authenticated/app/_drive/family/_page/folders/')({
    head: () => ({ meta: [{ title: 'Family folders · HushOS' }] }),
    component: FoldersTab,
});

/* What a folder's row says under its name: only something out of the ordinary (nothing for a folder that's fine). */
function areaLine(area: AreaState): string | null {
    if (!area.opened || !area.view.root) return 'Couldn’t check this folder’s keys';
    if (area.write === 'read-only') return 'Open only: its keys couldn’t be checked here';
    if (area.write === 'keys-changed') return 'Its keys changed. Open it to check again.';
    if (area.view.rotation) return FINISHING_KEY_CHANGE;
    return null;
}

type FolderRow = {
    workspaceId: string;
    /* Its top folder, where its key opened. */
    rootId: string | null;
    name: string | null;
    line?: string | null;
    write?: AreaState['write'];
};
const rowOf = (area: AreaState): FolderRow => ({
    workspaceId: area.workspaceId,
    rootId: area.opened ? (area.view.root?.id ?? null) : null,
    name: area.name,
    line: areaLine(area),
    write: area.write,
});

/* The Folders tab, over what the family's page read; what is wrong with the family is said there. */
function FoldersTab() {
    const { userId, groupId, summary, detail, sync } = useFamilyPage();
    const device = useDeviceFamily(userId);
    // The page synced as it opened, maybe a while ago on another tab: a folder renamed since moves
    // no member list, so its new name is only found by asking.
    const { refetch } = sync;
    useEffect(() => {
        void refetch({ cancelRefetch: false });
    }, [refetch]);
    return (
        <FamilySpaceView
            userId={userId}
            groupId={groupId}
            summary={summary}
            detail={detail.data}
            sync={sync}
            device={device?.groupId === groupId ? device : null}
            alerts={false}
        >
            <FolderList />
        </FamilySpaceView>
    );
}

/*
 * The family's folders, as folder rows: each opens as its own Drive. Those who manage the family
 * make new ones (the page's button), and rename and delete them (each row's menu).
 */
function FolderList() {
    const space = useFamilySpace();
    // Where plans are sold, a new family folder waits for one: the pool is empty until it is paid.
    // Deleting adds no storage, so it never waits: a family whose plan lapsed frees space with it.
    const { plan } = useFamilyPage();
    const canCreate = space.manager && !plan.waiting;
    const [deleting, setDeleting] = useState<{ workspaceId: string; name: string } | null>(null);
    const [renaming, setRenaming] = useState<{ workspaceId: string; name: string } | null>(null);
    // A folder whose root did not open has no name to show; it is listed by what it is.
    // Before the family's check answers, the folders as this device last kept them.
    const rows: FolderRow[] = [...(space.device?.folders ?? space.areas.map(rowOf))].sort((a, b) =>
        (a.name ?? '').localeCompare(b.name ?? '', undefined, { numeric: true }),
    );
    return (
        <div className="flex flex-1 flex-col">
            {rows.length === 0 ? (
                <EmptyState
                    icon={FolderOpenIcon}
                    title="No family folders yet"
                    body={
                        canCreate
                            ? 'Everyone in the family can open them.'
                            : plan.waiting && plan.summary
                              ? `Family folders wait for ${space.family} to have a plan.`
                              : 'Someone who manages the family can make one.'
                    }
                />
            ) : (
                <ul
                    aria-label="Family folders"
                    className="-mt-px flex flex-col border-t border-rule"
                >
                    {rows.map((area: FolderRow) => {
                        const name = area.name ?? 'Family folder';
                        const body = (
                            <>
                                <FolderMark box={36} />
                                <span className="flex min-w-0 flex-1 flex-col">
                                    <span className="truncate text-[15px] font-medium">{name}</span>
                                    {area.line && (
                                        <span className="truncate text-[13px] text-muted-foreground">
                                            {area.line}
                                        </span>
                                    )}
                                </span>
                            </>
                        );
                        return (
                            <li
                                key={area.workspaceId}
                                data-area={name}
                                data-area-write={area.write}
                                className="flex items-center border-b border-rule hover:bg-hover"
                            >
                                {area.rootId ? (
                                    <Link
                                        to="/app/family/folders/$folderId"
                                        params={{ folderId: area.rootId }}
                                        className="flex min-h-14 min-w-0 flex-1 items-center gap-3 py-2 pr-5 pl-5 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring sm:pr-8 sm:pl-8"
                                    >
                                        {body}
                                        <ChevronRightIcon
                                            className="size-4 shrink-0 text-muted-foreground"
                                            aria-hidden="true"
                                        />
                                    </Link>
                                ) : (
                                    <div className="flex min-h-14 min-w-0 flex-1 items-center gap-3 py-2 pr-5 pl-5 sm:pr-8 sm:pl-8">
                                        {body}
                                    </div>
                                )}
                                {space.manager && (
                                    <div className="shrink-0 pr-3 sm:pr-5">
                                        <DropdownMenu>
                                            <DropdownMenuTrigger
                                                render={
                                                    <RowMenuButton
                                                        aria-label={`More for ${name}`}
                                                    />
                                                }
                                            >
                                                <EllipsisIcon
                                                    className="size-5"
                                                    aria-hidden="true"
                                                />
                                            </DropdownMenuTrigger>
                                            <DropdownMenuContent align="end" className="w-56">
                                                {/* Only one whose top folder opened here, and that can be written here, has a name to change. */}
                                                {area.rootId &&
                                                    area.write === 'writable' &&
                                                    area.name && (
                                                        <DropdownMenuItem
                                                            onClick={() =>
                                                                setRenaming({
                                                                    workspaceId: area.workspaceId,
                                                                    name: area.name!,
                                                                })
                                                            }
                                                        >
                                                            Rename
                                                        </DropdownMenuItem>
                                                    )}
                                                <DropdownMenuItem
                                                    variant="destructive"
                                                    onClick={() =>
                                                        setDeleting({
                                                            workspaceId: area.workspaceId,
                                                            name,
                                                        })
                                                    }
                                                >
                                                    Delete family folder
                                                </DropdownMenuItem>
                                            </DropdownMenuContent>
                                        </DropdownMenu>
                                    </div>
                                )}
                            </li>
                        );
                    })}
                </ul>
            )}
            {space.manager && (
                <RenameFamilyFolderDialog
                    userId={space.userId}
                    groupId={space.groupId}
                    folder={renaming}
                    current={(workspaceId) =>
                        space.areas.find((area) => area.workspaceId === workspaceId)
                    }
                    onOpenChange={(open) => !open && setRenaming(null)}
                    onRenamed={space.recheck}
                />
            )}
            {space.manager && (
                <DeleteFamilyFolderDialog
                    userId={space.userId}
                    groupId={space.groupId}
                    family={space.family}
                    folder={deleting}
                    onOpenChange={(open) => !open && setDeleting(null)}
                    onDeleted={space.recheck}
                />
            )}
        </div>
    );
}
