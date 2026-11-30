import { createFileRoute, Link } from '@tanstack/react-router';
import { ChevronRightIcon, EllipsisIcon, FolderPlusIcon } from 'lucide-react';
import { useState } from 'react';
import { EmptyState, RowMenuButton } from '@/components/drive/file-list';
import { FINISHING_KEY_CHANGE } from '@/components/drive/family-area';
import { useFamilyPlanGate } from '@/components/families/family-billing';
import { RenameFamilyFolderDialog } from '@/components/families/rename-folder-dialog';
import { DeleteFamilyFolderDialog } from '@/components/families/delete-folder-dialog';
import { NewFamilyFolderDialog } from '@/components/families/new-folder-dialog';
import { FolderMark } from '@/components/marks/folder-mark';
import { PageHeader } from '@/components/shared/page-header';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { AreaState } from '@/lib/groups/sync';
import { useWaitingOn } from '@/lib/families/families-shell';
import { useFamilySpace } from '@/lib/families/spaces';

export const Route = createFileRoute('/_authenticated/app/_drive/s/$groupId/')({
    component: FamilySpacePage,
});

/* What a folder's row says under its name: only something out of the ordinary (nothing for a folder that's fine). */
function areaLine(area: AreaState): string | null {
    if (!area.opened || !area.view.root) return 'Couldn’t check this folder’s keys';
    if (area.write === 'read-only') return 'Open only: its keys couldn’t be checked here';
    if (area.write === 'keys-changed') return 'Its keys changed. Open it to check again.';
    if (area.view.rotation) return FINISHING_KEY_CHANGE;
    return null;
}

/*
 * The family's folders, as folder rows: each opens as its own Drive. Those
 * who manage the family make new ones and delete them (each row's menu); who
 * is in it is on the family's page, Family settings, one click from here.
 */
function FamilySpacePage() {
    const space = useFamilySpace();
    const [creating, setCreating] = useState(false);
    // Where plans are sold, a new family folder waits for one: the pool is empty until it is paid.
    // Deleting adds no storage, so it never waits: a family whose plan lapsed frees space with it.
    const plan = useFamilyPlanGate(space.userId, space.groupId);
    const canCreate = space.manager && !plan.waiting;
    // What the family item's count in the sidebar stands for, said where that item leads.
    const waiting = useWaitingOn(space.userId, space.groupId, space.manager, { poll: false });
    const [deleting, setDeleting] = useState<{ workspaceId: string; name: string } | null>(null);
    const [renaming, setRenaming] = useState<{ workspaceId: string; name: string } | null>(null);
    // A folder whose root did not open has no name to show; it is listed by what it is.
    const rows = [...space.areas].sort((a, b) =>
        (a.name ?? '').localeCompare(b.name ?? '', undefined, { numeric: true }),
    );
    return (
        <div className="flex flex-1 flex-col">
            <PageHeader title={space.family}>
                {/* The family's own page: who is in it, inviting, its plan, and leaving. */}
                <Link to="/app/family" className={buttonVariants({ variant: 'outline' })}>
                    Family settings
                </Link>
                <Link
                    to="/app/trash"
                    search={{ view: 'family' }}
                    className={buttonVariants({ variant: 'outline' })}
                >
                    Trash
                </Link>
                {canCreate && (
                    <Button onClick={() => setCreating(true)}>
                        <FolderPlusIcon />
                        New family folder
                    </Button>
                )}
            </PageHeader>
            {waiting > 0 && (
                <output className="mx-5 mb-3 block sm:mx-8" data-family-waiting-notice>
                    {/* A status note (output), not an alert: it must not cut into what a screen reader is saying. */}
                    <Alert variant="info" role={undefined}>
                        <AlertTitle>
                            {waiting === 1
                                ? 'Someone is waiting for you'
                                : `${waiting} people are waiting for you`}
                        </AlertTitle>
                        <AlertDescription>Open Family settings to see who.</AlertDescription>
                    </Alert>
                </output>
            )}
            {rows.length === 0 ? (
                <EmptyState
                    title="No family folders yet"
                    body={
                        canCreate
                            ? 'Make one, and everyone in the family can open it.'
                            : plan.waiting && plan.summary
                              ? `Family folders wait for ${space.family} to have a plan.`
                              : 'Someone who manages the family can make one.'
                    }
                />
            ) : (
                <ul aria-label="Family folders" className="flex flex-col border-t border-rule">
                    {rows.map((area) => {
                        const root = area.view.root;
                        const name = area.name ?? 'Family folder';
                        const line = areaLine(area);
                        const body = (
                            <>
                                <FolderMark box={36} />
                                <span className="flex min-w-0 flex-1 flex-col">
                                    <span className="truncate text-[15px] font-medium">{name}</span>
                                    {line && (
                                        <span className="truncate text-[13px] text-muted-foreground">
                                            {line}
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
                                {root && area.opened ? (
                                    <Link
                                        to="/app/s/$groupId/f/$folderId"
                                        params={{ groupId: space.groupId, folderId: root.id }}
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
                                                {root && area.write === 'writable' && area.name && (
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
            {canCreate && (
                <NewFamilyFolderDialog
                    userId={space.userId}
                    groupId={space.groupId}
                    family={space.family}
                    open={creating}
                    onOpenChange={setCreating}
                />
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
