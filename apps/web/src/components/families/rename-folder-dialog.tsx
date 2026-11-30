import { useId, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { driveError } from '@/lib/drive/drive';
import { renameFamilyFolder } from '@/lib/families/spaces';
import type { AreaState } from '@/lib/groups/sync';
import { cue } from '@/lib/platform/sounds';

/*
 * Renaming a family folder, for those who manage the family: the name prefilled, Save. Its top
 * folder's record is sealed again through the folder's own client; the server refuses anyone
 * who doesn't manage the family. The folder is looked up as it is when Save is pressed
 * (`current`), never as it was when the menu opened. Everyone sees the new name once the family
 * is read again (`onRenamed`). Mounted only while a folder is chosen, so each opening starts
 * from its name; it can't be closed while the rename is on its way.
 */
export function RenameFamilyFolderDialog({
    userId,
    groupId,
    folder,
    current,
    onOpenChange,
    onRenamed,
}: {
    userId: string;
    groupId: string;
    folder: { workspaceId: string; name: string } | null;
    current: (workspaceId: string) => AreaState | undefined;
    onOpenChange: (open: boolean) => void;
    onRenamed: () => void;
}) {
    const [pending, setPending] = useState(false);
    return (
        <Dialog open={folder !== null} onOpenChange={(next) => !pending && onOpenChange(next)}>
            <DialogContent className="sm:max-w-[440px]">
                {folder && (
                    <RenameForm
                        key={folder.workspaceId}
                        userId={userId}
                        groupId={groupId}
                        folder={folder}
                        current={current}
                        pending={pending}
                        setPending={setPending}
                        onOpenChange={onOpenChange}
                        onRenamed={onRenamed}
                    />
                )}
            </DialogContent>
        </Dialog>
    );
}

function RenameForm({
    userId,
    groupId,
    folder,
    current,
    pending,
    setPending,
    onOpenChange,
    onRenamed,
}: {
    userId: string;
    groupId: string;
    folder: { workspaceId: string; name: string };
    current: (workspaceId: string) => AreaState | undefined;
    pending: boolean;
    setPending: (pending: boolean) => void;
    onOpenChange: (open: boolean) => void;
    onRenamed: () => void;
}) {
    const id = useId();
    const [name, setName] = useState(folder.name);
    const [error, setError] = useState('');
    const trimmed = name.trim();

    async function submit(event: FormEvent) {
        event.preventDefault();
        if (!trimmed || trimmed === folder.name) return;
        setPending(true);
        setError('');
        try {
            await renameFamilyFolder(
                userId,
                groupId,
                current(folder.workspaceId),
                trimmed,
                folder.name,
            );
            cue('success');
            toast.add({ type: 'success', title: `Renamed to ${trimmed}` });
            onRenamed();
            onOpenChange(false);
        } catch (cause) {
            cue('error');
            setError(driveError(cause));
        } finally {
            setPending(false);
        }
    }

    return (
        <>
            <DialogHeader>
                <DialogTitle>Rename family folder</DialogTitle>
            </DialogHeader>
            <form
                noValidate
                onSubmit={(event) => void submit(event)}
                className="flex flex-col gap-4"
            >
                <div className="flex flex-col gap-1.5">
                    <label htmlFor={id} className="text-[13px] font-semibold">
                        Name
                    </label>
                    <Input
                        id={id}
                        autoComplete="off"
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        disabled={pending}
                        aria-invalid={Boolean(error) || undefined}
                        aria-describedby={error ? `${id}-error` : undefined}
                    />
                    {error && (
                        <p id={`${id}-error`} role="alert" className="text-[13px] text-destructive">
                            {error}
                        </p>
                    )}
                </div>
                <div className="flex justify-end gap-2">
                    <Button
                        type="button"
                        variant="outline"
                        disabled={pending}
                        onClick={() => onOpenChange(false)}
                    >
                        Cancel
                    </Button>
                    <Button type="submit" disabled={pending || !trimmed || trimmed === folder.name}>
                        {pending ? 'Saving…' : 'Save'}
                    </Button>
                </div>
            </form>
        </>
    );
}
