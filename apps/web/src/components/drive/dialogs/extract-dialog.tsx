import type { DriveNode } from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { DialogField } from '@/components/account/settings';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { driveKeys } from '@/lib/drive/drive';
import { suggestedName } from '@/lib/drive/runs/save-runs';
import { inspectArchive, type Inspected } from '@/lib/extract/make';
import { EXTRACT_LIMITS } from '@/lib/extract/plan';
import { extractWords, folderNameFor } from '@/lib/extract/words';

/*
 * Extract (docs/file-tools-design.md, feature (d)): what the archive holds, read in the
 * extraction's worker as a viewer's look, the new folder's name (the archive's, the next free one
 * here), the password when a file needs one, checked before Extract is offered, and the large-file
 * card past 1 GiB declared. A refusal replaces it all. Extracting runs in the transfers panel; the
 * dialog closes at once.
 */

export function ExtractDialog({
    folder,
    archive,
    onOpenChange,
    onExtract,
}: {
    folder: DriveNode;
    /* Null while closed. */
    archive: DriveNode | null;
    onOpenChange: (open: boolean) => void;
    onExtract: (password: string | null) => void;
}) {
    return (
        <Dialog open={archive !== null} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[480px]">
                {archive && (
                    <ExtractForm
                        key={archive.id}
                        folder={folder}
                        archive={archive}
                        onClose={() => onOpenChange(false)}
                        onExtract={onExtract}
                    />
                )}
            </DialogContent>
        </Dialog>
    );
}

function ExtractForm({
    folder,
    archive,
    onClose,
    onExtract,
}: {
    folder: DriveNode;
    archive: DriveNode;
    onClose: () => void;
    onExtract: (password: string | null) => void;
}) {
    const queryClient = useQueryClient();
    // The last look, with the password it tried; one for another password is still being read.
    const [seen, setSeen] = useState<{ tried: string | null; look: Inspected } | null>(null);
    // The password the next look tries, and what is typed now.
    const [tried, setTried] = useState<string | null>(null);
    const [typed, setTyped] = useState('');
    useEffect(() => {
        const running = inspectArchive(archive, tried);
        running.result.then(
            (look) => setSeen({ tried, look }),
            () => {},
        );
        // The dialog closed or a password is tried again: this look's worker goes.
        return () => running.cancel();
    }, [archive, tried]);
    const look = seen?.look ?? null;
    const checking = !seen || seen.tried !== tried;
    const folderName = useQuery({
        // Under Drive's keys, so a lock clears the name with the listings it came from.
        queryKey: [...driveKeys.all, 'extract-name', folder.id, archive.id],
        queryFn: () => suggestedName(queryClient, folder, folderNameFor(archive.name)),
        staleTime: 0,
    });
    const summary = look?.ok ? look.summary : null;
    const asks = summary && (summary.password === 'needed' || summary.password === 'wrong');
    const ready = summary && (summary.password === 'none' || summary.password === 'ok');
    const large = summary !== null && summary.total > EXTRACT_LIMITS.cardFrom;

    return (
        <form
            className="contents"
            noValidate
            onSubmit={(event) => {
                event.preventDefault();
                if (asks) {
                    if (typed) setTried(typed);
                    return;
                }
                if (!ready) return;
                onClose();
                onExtract(summary.password === 'ok' ? tried : null);
            }}
        >
            <DialogHeader>
                <DialogTitle>{extractWords.title(archive.name)}</DialogTitle>
            </DialogHeader>
            <div className="flex flex-col gap-3 text-sm" aria-busy={checking}>
                {!look && <p className="text-muted-foreground">{extractWords.reading}</p>}
                {look && !look.ok && (
                    <p className="text-destructive" role="alert">
                        {look.message}
                    </p>
                )}
                {summary && (
                    <>
                        <p>{extractWords.into(folderName.data ?? folderNameFor(archive.name))}</p>
                        <p className="text-muted-foreground tabular-nums">
                            {extractWords.holds(summary.files, summary.folders, summary.total)}
                        </p>
                        {summary.left > 0 && <p>{extractWords.leftOut(summary.left)}</p>}
                        {asks && (
                            <DialogField
                                label={extractWords.password}
                                type="password"
                                value={typed}
                                onChange={(event) => setTyped(event.target.value)}
                                error={
                                    summary.password === 'wrong' && !checking
                                        ? extractWords.wrongPassword
                                        : undefined
                                }
                            />
                        )}
                        {large && ready && <p>{extractWords.large(summary.total)}</p>}
                    </>
                )}
            </div>
            <DialogFooter>
                <Button type="button" variant="outline" onClick={onClose}>
                    {look && !look.ok ? extractWords.close : extractWords.cancel}
                </Button>
                {summary && (asks || ready) && (
                    <Button type="submit" disabled={checking || (asks ? !typed : false)}>
                        {asks ? 'Open' : large ? 'Continue' : extractWords.extract}
                    </Button>
                )}
            </DialogFooter>
        </form>
    );
}
