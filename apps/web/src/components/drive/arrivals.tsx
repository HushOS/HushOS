import { useQuery, useQueryClient } from '@tanstack/react-query';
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
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { toast } from '@/components/ui/toast';
import { useAuthView } from '@/lib/auth/auth-view';
import { addAside, asideIn, deleteAside, useArrivals } from '@/lib/drive/arrivals';
import { driveError, folderQueryOptions, formatBytes } from '@/lib/drive/drive';
import type { AsideFile } from '@/lib/drive/taking-in';
import { pinOf } from '@/lib/families/family-pin';
import { cue } from '@/lib/platform/sounds';
import { settingsQueryOptions } from '@/lib/trust/contacts';

/*
 * What is coming into a folder through this person's links, and what couldn't be added
 * (lib/drive/taking-in.ts). On Home, `folderId` null: what couldn't be, of every folder.
 */
const counted = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;

export function ArrivalsLine({ folderId }: { folderId: string | null }) {
    const arrivals = useArrivals();
    const [open, setOpen] = useState(false);
    const adding = folderId ? (arrivals.adding.get(folderId) ?? 0) : 0;
    const aside = folderId ? asideIn(arrivals, folderId) : arrivals.aside;
    if (!adding && !aside.length && !open) return null;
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
                    className="mx-5 mb-3 flex min-h-12 items-center gap-3 rounded-xl bg-muted px-4 py-2 sm:mx-8"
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
            <Dialog open={open && aside.length > 0} onOpenChange={setOpen}>
                <DialogContent className="sm:max-w-[520px]">
                    <DialogHeader>
                        <DialogTitle>Sent through a link</DialogTitle>
                    </DialogHeader>
                    {groupsOf(aside).map((files) => (
                        <AsideGroup key={`${files[0]!.why}:${files[0]!.folderId}`} files={files} />
                    ))}
                </DialogContent>
            </Dialog>
        </>
    );
}

/* Those with one reason and one folder are answered together. */
function groupsOf(aside: readonly AsideFile[]) {
    const groups = new Map<string, AsideFile[]>();
    for (const one of aside) {
        const key = `${one.why}:${one.folderId}`;
        groups.set(key, [...(groups.get(key) ?? []), one]);
    }
    return [...groups.values()];
}

function AsideGroup({ files }: { files: AsideFile[] }) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [asking, setAsking] = useState(false);
    const [picking, setPicking] = useState(false);
    const first = files[0]!;
    const seenBy = useSeenBy(first);
    const { workspaceId, folderId } = first;
    // Its path leads to the drive's top folder, where the picker begins.
    const listing = useQuery({
        ...folderQueryOptions(folderId, workspaceId),
        enabled: first.why === 'folder' || first.why === 'seen',
    });
    const top = listing.data ? (listing.data.ancestors[0] ?? listing.data.folder).id : undefined;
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
        folder: `This folder can’t take ${one ? 'it' : 'them'}.`,
        seen: seenBy,
    }[first.why];
    const placed = first.why === 'folder' || first.why === 'seen';
    return (
        <section className="flex flex-col gap-3" data-aside-why={first.why}>
            <p className="text-sm">{reason}</p>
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
            {first.why !== 'unopened' && (
                <div className="flex flex-wrap justify-end gap-2">
                    {busy && <Spinner className="my-auto size-4" />}
                    <Button variant="outline" disabled={busy} onClick={() => setAsking(true)}>
                        Delete
                    </Button>
                    {placed && (
                        <Button
                            variant={first.why === 'folder' ? 'default' : 'outline'}
                            disabled={busy || !top}
                            onClick={() => setPicking(true)}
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
                </div>
            )}
            {top && (
                <PickFolderDialog
                    title={`Add ${counted(files.length)}`}
                    workspaceId={workspaceId}
                    rootId={top}
                    from={folderId}
                    open={picking}
                    onOpenChange={setPicking}
                    onPick={(folder) => addAside(queryClient, files, folder)}
                />
            )}
            <AlertDialog open={asking} onOpenChange={setAsking}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Delete {counted(files.length)} forever?</AlertDialogTitle>
                        <AlertDialogDescription>This can’t be undone.</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            onClick={() => {
                                setAsking(false);
                                void run(() => deleteAside(files), 'Couldn’t delete the files');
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
function useSeenBy(file: AsideFile) {
    const userId = useAuthView((state) => state.unlockedUserId);
    const by = file.why === 'seen' ? file.by : [];
    const settings = useQuery({
        ...settingsQueryOptions(userId ?? ''),
        enabled: userId !== null && by.length > 0,
    });
    const people = by
        .filter(({ kind }) => kind === 'person')
        .map(
            ({ id, email }) =>
                pinOf(settings.data?.settings.contacts ?? {}, id)?.pin.name ??
                email ??
                'Someone else',
        );
    const who = [
        ...people,
        ...(by.some(({ kind }) => kind === 'link') ? ['Anyone with a link'] : []),
    ];
    return `${new Intl.ListFormat('en').format(who)} can open this folder.`;
}
