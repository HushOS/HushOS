import { Swatch, TagColourButton } from '@/components/drive/tags/tag-colour';
import { Spinner } from '@/components/shared/motion';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { sessionNow } from '@/lib/account/device-session';
import { driveError } from '@/lib/drive/drive';
import { cue } from '@/lib/platform/sounds';
import { applyTagChoice, type TagChoice } from '@/lib/drive/tag-choice';
import {
    invalidateTags,
    placeTagsQueryOptions,
    saveTags,
    suggestedColour,
    useTagCounts,
} from '@/lib/drive/tags';
import {
    addTag,
    findTag,
    type DriveNode,
    type Tag,
    type TagColour,
    type TagRegistry,
} from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { cn } from 'cn';
import { useEffect, useId, useRef, useState, type RefObject } from 'react';

/*
 * The tags one or more items carry. Every tag in the place's list is a row:
 * on for all of the chosen items, some, or none. A new tag is made here too,
 * and goes on at once. Saving writes the place's tag list, sealed on this
 * device; no item is touched. `workspaceId` names a family folder, whose list
 * is the family's; without it, the list is My files'.
 */
export function TagDialog({
    nodes,
    open,
    onOpenChange,
    workspaceId = null,
}: {
    nodes: DriveNode[];
    open: boolean;
    onOpenChange: (open: boolean) => void;
    workspaceId?: string | null;
}) {
    // Focus opens in the text box, not on the colour button before it: T then a name is the whole flow.
    const field = useRef<HTMLInputElement>(null);
    return (
        <Dialog open={open && nodes.length > 0} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-115" initialFocus={field}>
                {nodes.length > 0 && (
                    <TagForm
                        key={nodes.map((node) => node.id).join(',')}
                        nodes={nodes}
                        field={field}
                        onOpenChange={onOpenChange}
                        workspaceId={workspaceId}
                    />
                )}
            </DialogContent>
        </Dialog>
    );
}

type Mark = 'all' | 'some' | 'none';

function marksFor(nodes: DriveNode[], registry: TagRegistry) {
    const marks: Record<string, Mark> = {};
    for (const tag of registry.tags) {
        const carrying = nodes.filter((node) => registry.items[tag.id]?.includes(node.id)).length;
        marks[tag.id] = carrying === 0 ? 'none' : carrying === nodes.length ? 'all' : 'some';
    }
    return marks;
}

function TagForm({
    nodes,
    field,
    onOpenChange,
    workspaceId,
}: {
    nodes: DriveNode[];
    field: RefObject<HTMLInputElement | null>;
    onOpenChange: (open: boolean) => void;
    workspaceId: string | null;
}) {
    const queryClient = useQueryClient();
    const id = useId();
    const registry = useQuery(placeTagsQueryOptions(workspaceId));
    // What the person checked or cleared, and only that: the boxes they left alone follow the
    // list as it refetches (another member's tags), and a save changes only these.
    const [choice, setChoice] = useState<TagChoice>({});
    const [draft, setDraft] = useState('');
    const [picked, setPicked] = useState<TagColour | null>(null);
    const [pending, setPending] = useState<'save' | 'create' | null>(null);
    const [error, setError] = useState('');
    // The marks the items carry in the latest list, with the person's own changes on top.
    const current = registry.data
        ? {
              ...marksFor(nodes, registry.data),
              ...Object.fromEntries(
                  Object.entries(choice).map(([tagId, set]) => [
                      tagId,
                      set === 'on' ? 'all' : 'none',
                  ]),
              ),
          }
        : null;

    function toggle(tagId: string) {
        if (!current) return;
        setChoice({ ...choice, [tagId]: current[tagId] === 'all' ? 'off' : 'on' });
    }

    // What the box holds: the tags it narrows to, and the one it names exactly, if any.
    const typed = draft.trim();
    const exact = (() => {
        if (!typed || !registry.data) return null;
        try {
            return findTag(registry.data, typed);
        } catch {
            return null;
        }
    })();
    // The list narrows to the typed text, but a checked tag never leaves it: what is about to be saved stays in sight.
    const matches = (tag: Tag) =>
        !typed || tag.name.toLocaleLowerCase().includes(typed.toLocaleLowerCase());
    const anyMatch = !typed || (registry.data?.tags ?? []).some(matches);
    const selected = exact !== null && current?.[exact.id] === 'all';
    const shown = [...(registry.data?.tags ?? [])]
        .filter((tag) => matches(tag) || (current?.[tag.id] ?? 'none') !== 'none')
        .sort((a, b) => a.name.localeCompare(b.name));

    // An Enter pressed while the list is still loading, kept until it is in: whether the session it
    // was pressed in still stands. Editing the text takes it back.
    const early = useRef<(() => boolean) | null>(null);
    // One at a time from the press itself: `pending` is only known at the next render.
    const making = useRef(false);
    useEffect(() => {
        if (!registry.data && !registry.isError) return;
        const stands = early.current;
        early.current = null;
        if (registry.data && stands?.()) void create();
    });

    /* Enter on a name that exists checks it; on a new name, makes it and checks it. */
    async function create() {
        const name = typed;
        if (!name || !registry.data || !current || making.current) return;
        if (exact) {
            if (current[exact.id] !== 'all') setChoice({ ...choice, [exact.id]: 'on' });
            setDraft('');
            return;
        }
        making.current = true;
        setPending('create');
        setError('');
        try {
            const { registry: next, tag } = addTag(
                registry.data,
                name,
                picked ?? suggestedColour(registry.data),
            );
            if (next !== registry.data) await saveTags(workspaceId, next);
            await invalidateTags(queryClient);
            // Marks may have moved while the save was out; check on top of what is there now.
            setChoice((choice) => ({ ...choice, [tag.id]: 'on' }));
            setDraft('');
            setPicked(null);
            cue('success', { volume: 0.4 });
        } catch (error) {
            cue('error');
            setError(driveError(error));
        } finally {
            making.current = false;
            setPending(null);
        }
    }

    async function save() {
        if (!current || !registry.data) return;
        setPending('save');
        setError('');
        try {
            // One registry write for the whole selection; nothing on any node changes. Only what
            // the person changed, on the list as it is now.
            const next = applyTagChoice(
                registry.data,
                nodes.map((node) => node.id),
                choice,
            );
            if (next !== registry.data) await saveTags(workspaceId, next);
            await invalidateTags(queryClient);
            cue('success');
            onOpenChange(false);
        } catch (error) {
            cue('error');
            setError(driveError(error));
        } finally {
            setPending(null);
        }
    }

    const busy = pending !== null;
    const what = nodes.length === 1 ? `“${nodes[0]!.name}”` : `${nodes.length} selected items`;
    const counts = useTagCounts(workspaceId);
    return (
        <form
            className="contents"
            onSubmit={(event) => {
                event.preventDefault();
                void save();
            }}
            noValidate
        >
            <DialogHeader>
                <DialogTitle>Tags for {what}</DialogTitle>
            </DialogHeader>
            <div className="flex flex-col gap-3">
                <div className="flex items-center gap-2">
                    {registry.data && (
                        <TagColourButton
                            value={exact?.colour ?? picked ?? suggestedColour(registry.data)}
                            onChange={setPicked}
                            disabled={busy || exact !== null}
                        />
                    )}
                    <label htmlFor={id} className="sr-only">
                        Find or add a tag
                    </label>
                    <Input
                        ref={field}
                        id={id}
                        value={draft}
                        onChange={(event) => {
                            early.current = null;
                            setDraft(event.target.value);
                        }}
                        onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                                event.preventDefault();
                                if (registry.isPending) early.current = sessionNow();
                                else if (!pending) void create();
                            }
                        }}
                        placeholder="Find or add a tag"
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={40}
                        className="h-9 flex-1 pointer-coarse:h-11"
                    />
                    <Button
                        type="button"
                        variant="outline"
                        disabled={busy || !typed || !registry.data || selected}
                        onClick={() => void create()}
                    >
                        {pending === 'create' ? 'Adding…' : 'Add'}
                    </Button>
                </div>
                {registry.isPending && (
                    <div className="flex items-center justify-center py-6 text-muted-foreground">
                        <Spinner />
                    </div>
                )}
                {registry.isError && (
                    <p role="alert" className="text-[13px] text-destructive">
                        {driveError(registry.error)}
                    </p>
                )}
                {registry.data && current && (
                    <div className="-mx-2 flex max-h-64 flex-col overflow-y-auto">
                        {registry.data.tags.length === 0 && !typed && (
                            <p className="px-2 py-3 text-sm text-muted-foreground">
                                No tags yet. Type a name above to make the first one.
                            </p>
                        )}
                        {typed && !anyMatch && (
                            <button
                                type="button"
                                disabled={busy}
                                onClick={() => void create()}
                                className="flex h-10 cursor-pointer items-center rounded-md px-2 text-left text-sm font-semibold text-primary hover:bg-hover"
                            >
                                Add “{typed}”
                            </button>
                        )}
                        {shown.map((tag) => {
                            const mark = current[tag.id] ?? 'none';
                            return (
                                <label
                                    key={tag.id}
                                    // The checkbox carries the state; the row stays plain.
                                    className="flex h-10 shrink-0 cursor-pointer items-center gap-3 rounded-md px-2 hover:bg-hover"
                                >
                                    <Checkbox
                                        checked={mark === 'all'}
                                        indeterminate={mark === 'some'}
                                        onCheckedChange={() => toggle(tag.id)}
                                        aria-label={tag.name}
                                    />
                                    <Swatch colour={tag.colour} className="size-2.5 rounded-full" />
                                    <span
                                        className={cn(
                                            'min-w-0 flex-1 truncate text-sm',
                                            mark !== 'none' && 'font-semibold',
                                        )}
                                    >
                                        {tag.name}
                                    </span>
                                    <span className="text-[13px] text-muted-foreground tabular-nums">
                                        {mark === 'some' ? 'On some' : (counts.get(tag.id) ?? '')}
                                    </span>
                                </label>
                            );
                        })}
                    </div>
                )}
                {error && (
                    <p role="alert" className="text-[13px] text-destructive">
                        {error}
                    </p>
                )}
            </div>
            <DialogFooter>
                <Link
                    to="/app/tags"
                    onClick={() => onOpenChange(false)}
                    className="mr-auto text-sm font-semibold text-primary underline underline-offset-4 hover:text-primary-hover max-sm:order-last max-sm:self-center"
                >
                    Manage tags
                </Link>
                <Button
                    type="button"
                    variant="outline"
                    onClick={() => onOpenChange(false)}
                    disabled={busy}
                >
                    Cancel
                </Button>
                <Button type="submit" disabled={busy || !current}>
                    {pending === 'save' ? 'Saving…' : 'Save tags'}
                </Button>
            </DialogFooter>
        </form>
    );
}
