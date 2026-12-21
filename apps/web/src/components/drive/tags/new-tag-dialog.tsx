import { addTag, type TagColour } from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { TagColourButton } from '@/components/drive/tags/tag-colour';
import { PendingLabel } from '@/components/shared/motion';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import { driveError } from '@/lib/drive/drive';
import { invalidateTags, placeTagsQueryOptions, saveTags, suggestedColour } from '@/lib/drive/tags';
import type { TagPlace } from '@/lib/families/tag-places';
import { cue } from '@/lib/platform/sounds';

/* My files' place in the select, whose values can't be null. */
const MINE = 'mine';

/*
 * A tag made without putting it on anything: its name, its colour, and, for someone who can write
 * in more than one place, which it is for. Each place keeps its own list, so a name already in the
 * one chosen makes no second tag there. Mounted only while open.
 */
export function NewTagDialog({
    places,
    initial,
    onClose,
}: {
    /* Where this device may write, open here. */
    places: readonly TagPlace[];
    initial: string | null;
    onClose: () => void;
}) {
    const id = useId();
    const queryClient = useQueryClient();
    const [name, setName] = useState('');
    const [picked, setPicked] = useState<TagColour | null>(null);
    const [chosen, setChosen] = useState(initial);
    // The folder chosen may go meanwhile (deleted, or its key changed): My files, always there, then.
    const at = places.some((place) => place.workspaceId === chosen) ? chosen : null;
    const registry = useQuery(placeTagsQueryOptions(at));
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const trimmed = name.trim();

    async function submit(event: FormEvent) {
        event.preventDefault();
        if (!trimmed || !registry.data || pending) return;
        setPending(true);
        setError('');
        try {
            const { registry: next } = addTag(
                registry.data,
                trimmed,
                picked ?? suggestedColour(registry.data),
            );
            if (next !== registry.data) await saveTags(at, next);
            await invalidateTags(queryClient);
            cue('success', { volume: 0.4 });
            onClose();
        } catch (cause) {
            cue('error');
            setError(driveError(cause));
            setPending(false);
        }
    }

    return (
        <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
            <DialogContent className="sm:max-w-[440px]">
                <DialogHeader>
                    <DialogTitle>New tag</DialogTitle>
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
                        <div className="flex items-center gap-2">
                            {registry.data && (
                                <TagColourButton
                                    value={picked ?? suggestedColour(registry.data)}
                                    onChange={setPicked}
                                    disabled={pending}
                                />
                            )}
                            <Input
                                id={id}
                                value={name}
                                onChange={(event) => setName(event.target.value)}
                                autoComplete="off"
                                spellCheck={false}
                                maxLength={40}
                                disabled={pending}
                                aria-invalid={Boolean(error) || undefined}
                                aria-describedby={
                                    error || registry.isError ? `${id}-error` : undefined
                                }
                                className="flex-1"
                            />
                        </div>
                        {(error || registry.isError) && (
                            <p
                                id={`${id}-error`}
                                role="alert"
                                className="text-[13px] text-destructive"
                            >
                                {error || driveError(registry.error)}
                            </p>
                        )}
                    </div>
                    {places.length > 1 && (
                        <div className="flex flex-col gap-1.5">
                            <label htmlFor={`${id}-place`} className="text-[13px] font-semibold">
                                Used in
                            </label>
                            <Select
                                value={at ?? MINE}
                                onValueChange={(next) => {
                                    setChosen(next === MINE ? null : (next as string));
                                    setError('');
                                }}
                                items={places.map((place) => ({
                                    value: place.workspaceId ?? MINE,
                                    label: place.label,
                                }))}
                                disabled={pending}
                            >
                                <SelectTrigger
                                    id={`${id}-place`}
                                    className="w-full min-w-0 text-[15px]"
                                >
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {places.map((place) => (
                                        <SelectItem
                                            key={place.workspaceId ?? MINE}
                                            value={place.workspaceId ?? MINE}
                                        >
                                            {place.label}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                    )}
                    <DialogFooter>
                        <Button
                            type="button"
                            variant="outline"
                            disabled={pending}
                            onClick={onClose}
                        >
                            Cancel
                        </Button>
                        <Button type="submit" disabled={pending || !trimmed || !registry.data}>
                            <PendingLabel pending={pending} idle="Add tag" busy="Adding" />
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
