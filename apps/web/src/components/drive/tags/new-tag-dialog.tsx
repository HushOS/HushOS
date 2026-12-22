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
 * one chosen makes no second tag there. The place is only ever the one chosen: where that can't be
 * written (any more), another has to be, since a family's tag must not end up in My files unasked,
 * nor the other way round. Mounted only while open.
 */
export function NewTagDialog({
    places,
    initial,
    onClose,
}: {
    /* Where this device may write, open here. */
    places: readonly TagPlace[];
    /* The one chosen as it opens; undefined where none of those shown can be written. */
    initial: string | null | undefined;
    onClose: () => void;
}) {
    const id = useId();
    const queryClient = useQueryClient();
    const [name, setName] = useState('');
    const [picked, setPicked] = useState<TagColour | null>(null);
    const [chosen, setChosen] = useState(initial);
    // The folder chosen may go meanwhile (deleted, or its key changed): nothing is chosen then.
    const at = places.find((place) => place.workspaceId === chosen)?.workspaceId;
    const list = useQuery({ ...placeTagsQueryOptions(at ?? null), enabled: at !== undefined });
    const registry = at === undefined ? undefined : list.data;
    const unread = at !== undefined && list.isError;
    const lost = at === undefined && chosen !== undefined;
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const trimmed = name.trim();

    async function submit(event: FormEvent) {
        event.preventDefault();
        if (!trimmed || at === undefined || !registry || pending) return;
        setPending(true);
        setError('');
        try {
            const { registry: next } = addTag(
                registry,
                trimmed,
                picked ?? suggestedColour(registry),
            );
            if (next !== registry) await saveTags(at, next);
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
                            {registry && (
                                <TagColourButton
                                    value={picked ?? suggestedColour(registry)}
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
                                aria-describedby={error || unread ? `${id}-error` : undefined}
                                className="flex-1"
                            />
                        </div>
                        {(error || unread) && (
                            <p
                                id={`${id}-error`}
                                role="alert"
                                className="text-[13px] text-destructive"
                            >
                                {error || driveError(list.error)}
                            </p>
                        )}
                    </div>
                    {(places.length > 1 || at === undefined) && (
                        <div className="flex flex-col gap-1.5">
                            <label htmlFor={`${id}-place`} className="text-[13px] font-semibold">
                                Used in
                            </label>
                            <Select
                                value={at === undefined ? null : (at ?? MINE)}
                                onValueChange={(next, { reason }) => {
                                    // When the place chosen goes, the select picks another by
                                    // itself. Only the person's own choice counts.
                                    if (at === undefined && reason !== 'item-press') return;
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
                                    aria-describedby={lost ? `${id}-lost` : undefined}
                                    className="w-full min-w-0 text-[15px]"
                                >
                                    <SelectValue placeholder="Choose a place" />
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
                            {lost && (
                                <p
                                    id={`${id}-lost`}
                                    role="alert"
                                    className="text-[13px] text-destructive"
                                >
                                    You can’t add tags there now. Choose another place.
                                </p>
                            )}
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
                        <Button type="submit" disabled={pending || !trimmed || !registry}>
                            <PendingLabel pending={pending} idle="Add tag" busy="Adding" />
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
