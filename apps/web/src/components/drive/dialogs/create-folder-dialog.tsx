import { checkName } from '@hushos/crypto/drive';
import type { DriveNode } from '@hushos/drive/client';
import { MAX_FOLDER_BATCH } from '@hushos/drive/protocol';
import { splitPath } from '@hushos/drive/client';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { sessionNow } from '@/lib/account/device-session';
import { createFolderRows } from '@/lib/drive/create-folder';
import {
    clientFor,
    driveError,
    inShare,
    putListed,
    refuseWrite,
    settleAfterWrite,
} from '@/lib/drive/drive';
import { makeFolders, untilWritable } from '@/lib/drive/transfers/uploads';
import { cue } from '@/lib/platform/sounds';

/*
 * One field. "Reports" makes a folder; "Reports/2026/Q3" makes the chain, each
 * folder wrapped under the one before it, in a single request. The form mounts
 * with the dialog, so every opening starts clean. Create closes it at once: the
 * folders show in the list as pending until the server has them, and a failure
 * says so in a toast (lib/drive/create-folder.ts).
 */
export function CreateFolderDialog({
    parent,
    open,
    onOpenChange,
    onCreated,
}: {
    parent: DriveNode;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onCreated?: (nodes: DriveNode[]) => void;
}) {
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[440px]">
                <CreateFolderForm
                    parent={parent}
                    onOpenChange={onOpenChange}
                    onCreated={onCreated}
                />
            </DialogContent>
        </Dialog>
    );
}

function CreateFolderForm({
    parent,
    onOpenChange,
    onCreated,
}: {
    parent: DriveNode;
    onOpenChange: (open: boolean) => void;
    onCreated?: (nodes: DriveNode[]) => void;
}) {
    const queryClient = useQueryClient();
    const id = useId();
    const [value, setValue] = useState('');
    const [error, setError] = useState('');
    const segments = splitPath(value);
    // While the name is typed: the people this person trusts, which the new folders are checked
    // against as they come back.
    useEffect(() => {
        try {
            clientFor(parent.workspaceId).prepareFolders();
        } catch {
            // A family folder forgotten here: Create says so.
        }
    }, [parent.workspaceId]);

    function submit() {
        if (!segments.length) {
            setError('Enter a folder name.');
            return;
        }
        try {
            const refused = refuseWrite(parent);
            if (refused) throw new Error(refused);
            if (segments.length > MAX_FOLDER_BATCH)
                throw new Error(`Create at most ${MAX_FOLDER_BATCH} folders at a time.`);
            for (const segment of segments) checkName(segment);
        } catch (error) {
            cue('error');
            setError(driveError(error));
            return;
        }
        // Held to the session it is pressed in: an answer after a lock or a sign-out says nothing.
        const stands = sessionNow();
        onOpenChange(false);
        void createFolderRows(queryClient, parent, segments, {
            stands,
            make: async (into, names) => {
                // News from another device is on its way in: the folder shows as pending meanwhile.
                await clientFor(into.workspaceId).awaitFeed(into.workspaceId);
                // In someone else's drive, the share and the folder's key as they are now.
                const place = inShare(into) ? await untilWritable(queryClient, into) : into;
                return makeFolders(place, names);
            },
            put: putListed,
            settle: (client) => settleAfterWrite(client, { storage: false }),
            done: (nodes) => {
                cue('success');
                onCreated?.(nodes);
            },
            failed: (error) => {
                cue('error');
                toast.add({
                    type: 'error',
                    title: `Couldn’t make “${segments.join('/')}”`,
                    description: driveError(error),
                });
            },
        });
    }

    return (
        <form
            className="contents"
            onSubmit={(event) => {
                event.preventDefault();
                submit();
            }}
            noValidate
        >
            <DialogHeader>
                <DialogTitle>New folder</DialogTitle>
            </DialogHeader>
            <div className="flex flex-col gap-1.5">
                <label htmlFor={id} className="text-[13px] font-semibold">
                    Name
                </label>
                <Input
                    id={id}
                    value={value}
                    onChange={(event) => setValue(event.target.value)}
                    placeholder="Reports/2026"
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={Boolean(error)}
                    aria-describedby={`${id}-hint`}
                    maxLength={2048}
                    className="h-11 text-[15px]"
                />
                <p
                    id={`${id}-hint`}
                    role={error ? 'alert' : undefined}
                    className={`text-[13px] leading-snug ${error ? 'text-destructive' : 'text-muted-foreground'}`}
                >
                    {error ||
                        (segments.length > 1
                            ? `Creates ${segments.length} folders: ${segments.join(' › ')}`
                            : 'Use a slash to make folders inside folders: Reports › 2026.')}
                </p>
            </div>
            <DialogFooter>
                <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                    Cancel
                </Button>
                <Button type="submit">Create</Button>
            </DialogFooter>
        </form>
    );
}
