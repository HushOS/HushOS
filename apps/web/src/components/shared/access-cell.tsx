import { cn } from 'cn';
import { Link2Icon } from 'lucide-react';
import { PersonAvatar } from '@/components/shared/person-avatar';

/*
 * The "Shared with" cell and the "Who can open" sentence, apart from the drive's queries so the
 * public site's demos draw exactly what the app draws. drive/access.tsx
 * re-exports both for the app.
 */

export type Access = { people: { id: string; name: string }[]; links: number };

/*
 * "Sam and anyone with the link": who it is shared with, by name. What a folder above it is
 * shared with (`inherited`) opens it too, and is said, or the names would read as all of them.
 */
function sharedWith({ people, links }: Access, inherited: boolean, first: string[] = []) {
    const parts = [...first, ...people.map((person) => person.name)];
    if (links > 0) parts.push('anyone with the link');
    if (inherited) parts.push('everyone its folder is shared with');
    return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;

/*
 * A row's "Shared with": the people on it (one by first name, more by a count) and a link icon when
 * a link opens it too, or that it opens as its folder does. A private item says nothing, as most
 * are: only a screen reader hears "Only you". While who opens it isn't known (null), nothing says that
 * nobody does. In a detail panel (`detail`) it is the whole
 * sentence, wrapping, with no link icon: there is room to say it, and the icon is for rows short
 * of it.
 */
export function AccessCell({
    access,
    inherited,
    detail = false,
    alone,
}: {
    access: Access | undefined | null;
    inherited: boolean;
    detail?: boolean;
    /*
     * What to show for an item nothing is shared from: the family's name, in its folder; "Only you"
     * where the cell stands alone (the viewer).
     */
    alone?: string;
}) {
    // In a detail panel its line keeps its room.
    if (access === null) return detail && <span className="h-[1lh] text-[13px] leading-snug" />;
    if (detail)
        return (
            <span
                className={cn(
                    'text-[13px] leading-snug text-pretty',
                    !access && 'text-muted-foreground',
                )}
            >
                {access
                    ? sharedWith(access, inherited, ['You'])
                    : inherited
                      ? 'Same as folder'
                      : 'Only you'}
            </span>
        );
    if (!access && !inherited && alone === undefined)
        return <span className="sr-only">Only you</span>;
    if (!access)
        return (
            <span className="text-[13px] text-muted-foreground">
                {inherited ? 'Same as folder' : alone}
            </span>
        );
    const { people, links } = access;
    return (
        <span
            className="flex min-w-0 items-center gap-2 text-[13px]"
            // Not "You and Sam": in a family's folder the whole family opens it as well.
            title={people.length > 0 ? `Shared with ${sharedWith(access, inherited)}` : undefined}
        >
            {people.length > 0 && (
                <span className="flex shrink-0 -space-x-1.5">
                    {people.slice(0, 3).map((person) => (
                        <PersonAvatar
                            key={person.id}
                            name={person.name}
                            seed={person.id}
                            size={22}
                            className="ring-2 ring-panel"
                        />
                    ))}
                </span>
            )}
            {people.length > 0 && (
                <span className="min-w-0 truncate text-muted-foreground">
                    {people.length === 1 ? firstName(people[0]!.name) : `${people.length} people`}
                </span>
            )}
            {/* A blue link icon marks "anyone with the link"; the words stay quiet. */}
            {links > 0 && (
                <Link2Icon
                    className="size-3.5 shrink-0 text-primary"
                    strokeWidth={2.4}
                    aria-hidden="true"
                />
            )}
            {links > 0 && (
                <span
                    className={
                        people.length > 0 ? 'sr-only' : 'min-w-0 truncate text-muted-foreground'
                    }
                >
                    {people.length > 0 ? 'and anyone with the link' : 'Anyone with the link'}
                </span>
            )}
        </span>
    );
}
