import { DriveApiError } from '@hushos/drive/api';
import { queryOptions, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { PickFolderDialog } from '@/components/drive/dialogs/move-dialog';
import { SentLine } from '@/components/drive/sent-line';
import { FileMark } from '@/components/drive/file-mark';
import { Spinner } from '@/components/shared/motion';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { toast } from '@/components/ui/toast';
import { useAuthView } from '@/lib/auth/auth-view';
import { addAside, deleteAside, useArrivals, useRefusedIn } from '@/lib/drive/arrivals';
import {
    displayName,
    driveError,
    driveKeys,
    driveOpenQueryOptions,
    familySpaceOf,
    folderQueryOptions,
    formatBytes,
    groupOfSpace,
} from '@/lib/drive/drive';
import {
    asideAnywhere,
    asideGroups,
    asideIn,
    sameFiles,
    type AsideFile,
} from '@/lib/drive/taking-in';
import { pinOf } from '@/lib/families/family-pin';
import { cue } from '@/lib/platform/sounds';
import { settingsQueryOptions } from '@/lib/trust/contacts';
import { cn } from '@/lib/utils';

/*
 * What is coming into a folder through this person's links, and what couldn't be added
 * (lib/drive/taking-in.ts). On Home, `folderId` null: what couldn't be, of every folder.
 */
const counted = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;

export function ArrivalsLine({ folderId }: { folderId: string | null }) {
    const arrivals = useArrivals();
    const [open, setOpen] = useState(false);
    const adding = folderId ? (arrivals.adding.get(folderId) ?? 0) : 0;
    const aside = folderId
        ? asideIn(arrivals, folderId)
        : asideAnywhere(arrivals, (workspaceId) => groupOfSpace(workspaceId) !== null);
    // Nothing left to review, by a lock too: what comes later is looked at when asked for.
    if (open && !aside.length) setOpen(false);
    if (!adding && !aside.length) return null;
    const asks = aside.every(({ why }) => why === 'seen');
    return (
        <>
            {adding > 0 && (
                <output
                    data-arriving
                    className="flex min-h-8 items-center gap-2 px-5 pb-2 text-[13px] text-muted-foreground tabular-nums sm:px-8"
                >
                    <Spinner className="size-4" />
                    Adding {counted(adding)}
                </output>
            )}
            {aside.length > 0 && (
                <div
                    data-aside
                    className={cn(
                        'mx-5 flex min-h-12 items-center gap-3 rounded-xl bg-muted px-4 py-2 sm:mx-8',
                        // On Home a heading follows, not a list's.
                        folderId ? 'mb-3' : 'mb-6',
                    )}
                >
                    <span className="min-w-0 flex-1 text-sm">
                        {asks
                            ? `${counted(aside.length)} came through a link`
                            : `${counted(aside.length)} couldn’t be added`}
                    </span>
                    <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
                        Review
                    </Button>
                </div>
            )}
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="sm:max-w-[520px]">
                    <DialogHeader>
                        <DialogTitle>Sent through a link</DialogTitle>
                    </DialogHeader>
                    {asideGroups(aside).map(({ key, files }) => (
                        <AsideGroup key={key} files={files} />
                    ))}
                </DialogContent>
            </Dialog>
        </>
    );
}

/* The top folder of a drive: where the picker begins, whatever became of the folder they were for. */
const topQueryOptions = (queryClient: QueryClient, userId: string, workspaceId: string) =>
    queryOptions({
        queryKey: [...driveKeys.all, 'top', userId, workspaceId],
        queryFn: async () => {
            const mine = await queryClient.fetchQuery(driveOpenQueryOptions(userId));
            if (mine.workspaceId === workspaceId) return mine.root.id;
            const { movePlaces } = await import('@/lib/drive/move-across');
            const places = await movePlaces(queryClient, userId);
            return places.find((place) => place.workspaceId === workspaceId)?.rootId ?? null;
        },
        staleTime: 60_000,
    });

/* One folder's, for one reason. A new one where who can open it changes (`asideGroups`), its question gone. */
function AsideGroup({ files }: { files: AsideFile[] }) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    // Of the very files it named: others here now, and it is gone.
    const [question, setQuestion] = useState<{
        kind: 'delete' | 'place';
        files: AsideFile[];
    } | null>(null);
    const first = files[0]!;
    const seenBy = useSeenBy(first, files.length);
    const { workspaceId, folderId } = first;
    const refused = useRefusedIn(workspaceId);
    if (question && (refused || !sameFiles(question.files, files))) setQuestion(null);
    const userId = useAuthView((state) => state.unlockedUserId);
    const placed = first.why === 'folder' || first.why === 'seen';
    const { data: top } = useQuery({
        ...topQueryOptions(queryClient, userId ?? '', workspaceId),
        enabled: placed && userId !== null,
    });
    const listing = useQuery({
        ...folderQueryOptions(folderId, workspaceId),
        // A family folder this device let go of has no client to ask, not even for what it kept.
        ...(refused ? { enabled: false, placeholderData: undefined } : {}),
    });
    const where = listing.data
        ? displayName(listing.data.folder)
        : listing.error instanceof DriveApiError && listing.error.status === 404
          ? 'Deleted folder'
          : listing.isError
            ? 'A folder'
            : '';
    const family = familySpaceOf({ workspaceId })?.family;
    async function run(work: () => Promise<void>, failed: string) {
        setBusy(true);
        try {
            await work();
        } catch (error) {
            cue('error');
            toast.add({ type: 'error', title: failed, description: driveError(error) });
        } finally {
            setBusy(false);
        }
    }
    const one = files.length === 1;
    const reason = {
        damaged: one ? 'It’s damaged.' : 'They’re damaged.',
        unopened: `This device can’t open ${one ? 'it' : 'them'}.`,
        later: `Update HushOS to add ${one ? 'this file' : 'these files'}.`,
        folder: `This folder can’t take ${one ? 'it' : 'them'}.`,
        seen: seenBy,
    }[first.why];
    const count = question?.files.length ?? files.length;
    return (
        <section className="flex flex-col gap-3" data-aside-why={first.why}>
            <div className="flex flex-col gap-1">
                <h3 className="flex min-h-6 min-w-0 items-baseline gap-2 text-base font-semibold">
                    <span className="truncate">{where}</span>
                    {family && (
                        <span className="shrink-0 text-[13px] font-normal text-muted-foreground">
                            {family}
                        </span>
                    )}
                </h3>
                <p className="text-sm">{reason}</p>
            </div>
            <ul className="flex max-h-56 flex-col overflow-y-auto rounded-xl border border-rule">
                {files.map(({ file }) => (
                    <li
                        key={file.file.objectId}
                        className="flex min-h-14 shrink-0 items-center gap-3 border-b border-rule px-3 last:border-0"
                    >
                        <FileMark kind="file" name={file.opened?.name ?? ''} />
                        <span className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate text-[15px] font-medium">
                                {file.opened?.name ?? 'Unnamed file'}
                            </span>
                            {file.opened && <SentLine sent={{ name: file.opened.from }} />}
                        </span>
                        {file.opened && (
                            <span className="shrink-0 text-[13px] text-muted-foreground tabular-nums">
                                {formatBytes(file.opened.size)}
                            </span>
                        )}
                    </li>
                ))}
            </ul>
            {first.why !== 'unopened' && !refused && (
                <DialogFooter className="pt-0">
                    {busy && <Spinner className="m-auto size-4 sm:mx-0" />}
                    {first.decides && (
                        <Button
                            variant="outline"
                            disabled={busy}
                            onClick={() => setQuestion({ kind: 'delete', files })}
                        >
                            Delete
                        </Button>
                    )}
                    {placed && first.decides && (
                        <Button
                            variant={first.why === 'folder' ? 'default' : 'outline'}
                            disabled={busy || !top}
                            onClick={() => setQuestion({ kind: 'place', files })}
                        >
                            Choose another folder
                        </Button>
                    )}
                    {first.why === 'seen' && (
                        <Button
                            disabled={busy}
                            onClick={() =>
                                void run(
                                    () => addAside(queryClient, files),
                                    'Couldn’t add the files',
                                )
                            }
                        >
                            Add here
                        </Button>
                    )}
                </DialogFooter>
            )}
            {top && (
                <PickFolderDialog
                    title={`Add ${counted(count)}`}
                    workspaceId={workspaceId}
                    rootId={top}
                    from={folderId}
                    open={question?.kind === 'place'}
                    onOpenChange={(open) => !open && setQuestion(null)}
                    onPick={async (folder) => {
                        if (question) await addAside(queryClient, question.files, folder);
                    }}
                />
            )}
            <AlertDialog
                open={question?.kind === 'delete'}
                onOpenChange={(open) => !open && setQuestion(null)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Delete {counted(count)} forever?</AlertDialogTitle>
                        <AlertDialogDescription>This can’t be undone.</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            onClick={() => {
                                if (!question) return;
                                setQuestion(null);
                                void run(
                                    () => deleteAside(queryClient, question.files),
                                    'Couldn’t delete the files',
                                );
                            }}
                        >
                            Delete forever
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </section>
    );
}

/* Whom this person hasn't been told of: a contact by the name they keep, anyone else by address. */
function useSeenBy(file: AsideFile, files: number) {
    const userId = useAuthView((state) => state.unlockedUserId);
    const by = file.why === 'seen' ? file.by : [];
    const settings = useQuery({
        ...settingsQueryOptions(userId ?? ''),
        enabled: userId !== null && by.length > 0,
    });
    const people = by
        .filter(({ kind }) => kind === 'person')
        .map(
            ({ id, email }) => pinOf(settings.data?.settings.contacts ?? {}, id)?.pin.name ?? email,
        );
    return seenWords(
        people,
        by.some(({ kind }) => kind === 'link'),
        files,
    );
}

/*
 * "Sam, Ana and 2 others can open this folder, so they’d see these files too." Two are named and the rest
 * counted; null for somebody neither a contact nor an address names.
 */
export function seenWords(people: readonly (string | null)[], linked: boolean, files: number) {
    const named = people.filter((name) => name !== null).slice(0, 2);
    const rest = people.length - named.length;
    const others = named.length
        ? `${rest} ${rest === 1 ? 'other' : 'others'}`
        : rest === 1
          ? 'Someone else'
          : `${rest} people`;
    const who = [
        ...named,
        ...(rest ? [others] : []),
        ...(linked ? [people.length ? 'anyone with a link' : 'Anyone with a link'] : []),
    ];
    const list = who.length < 2 ? who.join('') : `${who.slice(0, -1).join(', ')} and ${who.at(-1)}`;
    return `${list} can open this folder, so they’d see ${files === 1 ? 'this file' : 'these files'} too.`;
}
