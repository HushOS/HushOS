import {
    COLOUR_NAMES,
    FOLDER_COLOURS,
    folderColour,
    type DriveNode,
    type TagColour,
} from '@hushos/drive/client';
import { useQueryClient } from '@tanstack/react-query';
import { CheckIcon } from 'lucide-react';
import { cn } from 'cn';
import { useId, useState } from 'react';
import { swatchColour, swatchHex } from '@/components/marks/folder-mark';
import { inkOn } from '@/lib/drive/tags';
import { CustomColour } from '@/components/drive/tags/tag-colour';
import { PendingLabel } from '@/components/shared/motion';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { driveError, invalidateFolders, writableClientFor } from '@/lib/drive/drive';
import { cue } from '@/lib/platform/sounds';

/*
 * A folder's colour: the plain folder colour every folder starts with, the swatches
 * as round buttons, and one of your own, the tag picker's square, hue strip and hex. Choosing only marks the choice; Save seals
 * it into each folder's record, one signed write per folder rather than one per
 * swatch tried.
 */

/* Where Custom starts: the plum the swatches leave out. */
const FIRST_CUSTOM = '#7c5cbf';

export function FolderColourDialog({
    nodes,
    onOpenChange,
}: {
    nodes: DriveNode[] | null;
    onOpenChange: (open: boolean) => void;
}) {
    return (
        <Dialog open={nodes !== null && nodes.length > 0} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-115">
                {nodes && nodes.length > 0 && (
                    <ColourForm
                        key={nodes.map((node) => node.id).join(',')}
                        nodes={nodes}
                        onOpenChange={onOpenChange}
                    />
                )}
            </DialogContent>
        </Dialog>
    );
}

function ColourForm({
    nodes,
    onOpenChange,
}: {
    nodes: DriveNode[];
    onOpenChange: (open: boolean) => void;
}) {
    const queryClient = useQueryClient();
    const id = useId();
    // null is the plain folder colour: no colour of its own.
    const [value, setValue] = useState<string | null>(() => folderColour(nodes[0]!));
    const swatch = value === null || (FOLDER_COLOURS as readonly string[]).includes(value);
    const [customOpen, setCustomOpen] = useState(!swatch);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    /*
     * Each folder as its save returned it. A batch that fails partway keeps these, so
     * Save again starts from what is now stored: the folders already done are not sent
     * again at the version they were read at, which the server would refuse as stale.
     */
    const [saved, setSaved] = useState<ReadonlyMap<string, DriveNode>>(new Map());
    const what = nodes.length === 1 ? `“${nodes[0]!.name}”` : `${nodes.length} folders`;

    async function submit() {
        const current = nodes.map((node) => saved.get(node.id) ?? node);
        const changing = current.filter((node) => folderColour(node) !== value);
        if (!changing.length) {
            onOpenChange(false);
            return;
        }
        setPending(true);
        setError('');
        const done = new Map(saved);
        const parents = new Set<string | null>();
        try {
            for (const node of changing) {
                const result = await writableClientFor(node.workspaceId).recolour(node, value);
                done.set(node.id, result);
                parents.add(result.parentId);
            }
            cue('success');
            onOpenChange(false);
        } catch (error) {
            cue('error');
            setError(driveError(error));
        } finally {
            setSaved(done);
            // The lists show what was saved, all of it or the part before a failure.
            await Promise.all([...parents].map((parent) => invalidateFolders(queryClient, parent)));
            setPending(false);
        }
    }

    const ring = (on: boolean) =>
        cn(
            'relative flex size-9 cursor-pointer items-center justify-center rounded-full border-2 outline-none has-focus-visible:outline-2 has-focus-visible:outline-solid has-focus-visible:outline-offset-1 has-focus-visible:outline-ring has-disabled:cursor-not-allowed has-disabled:opacity-50 pointer-coarse:size-11',
            on ? 'border-foreground' : 'border-transparent hover:border-rule',
        );

    return (
        <form
            className="contents"
            onSubmit={(event) => {
                event.preventDefault();
                void submit();
            }}
        >
            <DialogHeader>
                <DialogTitle>Colour for {what}</DialogTitle>
            </DialogHeader>
            <fieldset
                aria-label="Colour"
                disabled={pending}
                className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0"
            >
                <div className="flex flex-wrap items-center gap-1">
                    <label className={ring(value === null)}>
                        <input
                            type="radio"
                            name={id}
                            value="default"
                            aria-label="Default"
                            checked={value === null}
                            onChange={() => {
                                setCustomOpen(false);
                                setValue(null);
                            }}
                            className="absolute inset-0 size-full cursor-pointer appearance-none rounded-full"
                        />
                        <span
                            aria-hidden="true"
                            className="pointer-events-none flex size-6 items-center justify-center rounded-full bg-(--folder-front)"
                        >
                            {value === null && (
                                <CheckIcon
                                    className="size-3.5 text-(--folder-back)"
                                    strokeWidth={3}
                                />
                            )}
                        </span>
                    </label>
                    {FOLDER_COLOURS.map((colour) => (
                        <label key={colour} className={ring(value === colour)}>
                            <input
                                type="radio"
                                name={id}
                                value={colour}
                                aria-label={COLOUR_NAMES[colour]}
                                checked={value === colour}
                                onChange={() => {
                                    setCustomOpen(false);
                                    setValue(colour);
                                }}
                                className="absolute inset-0 size-full cursor-pointer appearance-none rounded-full"
                            />
                            <span
                                aria-hidden="true"
                                className="pointer-events-none flex size-6 items-center justify-center rounded-full"
                                style={{ background: swatchColour(colour) }}
                            >
                                {value === colour && (
                                    <CheckIcon
                                        className="size-3.5"
                                        style={{ color: inkOn(swatchHex(colour)) }}
                                        strokeWidth={3}
                                    />
                                )}
                            </span>
                        </label>
                    ))}
                    <label className={ring(!swatch)}>
                        <input
                            type="radio"
                            name={id}
                            value="custom"
                            aria-label="Custom colour"
                            checked={!swatch}
                            onChange={() => {
                                // With the editor already open its colour stands; it reads a value only as it opens.
                                if (swatch && !customOpen) setValue(FIRST_CUSTOM);
                                setCustomOpen(true);
                            }}
                            onClick={() => setCustomOpen(true)}
                            className="absolute inset-0 size-full cursor-pointer appearance-none rounded-full"
                        />
                        <span
                            aria-hidden="true"
                            className="pointer-events-none size-6 rounded-full"
                            style={{
                                background: swatch
                                    ? `conic-gradient(${FOLDER_COLOURS.map(swatchColour).join(', ')}, ${swatchColour(FOLDER_COLOURS[0])})`
                                    : swatchColour(value!),
                            }}
                        />
                    </label>
                </div>
                {customOpen && (
                    <div className="border-t border-rule pt-3">
                        {/* The editor holds the hex chosen, a swatch's included, so typing one keeps it in place. */}
                        <CustomColour
                            key={value === null ? 'plain' : 'hex'}
                            value={(value ?? FIRST_CUSTOM) as TagColour}
                            disabled={pending}
                            onChoose={(hex: TagColour) => setValue(hex.toLowerCase())}
                        />
                    </div>
                )}
                {error && (
                    <p role="alert" className="text-[13px] text-destructive">
                        {error}
                    </p>
                )}
            </fieldset>
            <DialogFooter>
                <Button
                    type="button"
                    variant="outline"
                    onClick={() => onOpenChange(false)}
                    disabled={pending}
                >
                    Cancel
                </Button>
                <Button type="submit" disabled={pending}>
                    <PendingLabel pending={pending} idle="Save" busy="Saving" />
                </Button>
            </DialogFooter>
        </form>
    );
}
