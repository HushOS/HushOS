import { useQuery } from '@tanstack/react-query';
import { Link2Icon, UsersIcon } from 'lucide-react';
import { useMemo } from 'react';
import { cn } from 'cn';
import type { Access } from '@/components/shared/access-cell';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { DriveNode } from '@hushos/drive/client';
import { clientFor, driveKeys, familySpaceOf, mySharingQueryOptions } from '@/lib/drive/drive';
import { accessIndex } from '@/lib/images/who-can-open';

/*
 * Who can open one's own items, from everything this person shares: the people
 * on each item and the links that open it. A folder that is shared opens to the
 * same people everything inside it, which rows say as "Same as folder".
 */

/*
 * Who has each item and how many links open it: undefined for one that isn't shared, and null for every
 * one until the server answered (and if it never does), since any of them may be. AccessCell takes all
 * three as they are.
 */
export type AccessIndex = {
    get: (id: string) => Access | undefined | null;
    /* Whether it is known to be shared. */
    has: (id: string) => boolean;
};
const NOT_KNOWN: AccessIndex = { get: () => null, has: () => false };

/* One's own items. A link that ended opens nothing, though the server still lists it. */
export function useAccessIndex(enabled: boolean): AccessIndex {
    const { data } = useQuery({ ...mySharingQueryOptions, enabled });
    return useMemo(
        () =>
            data
                ? accessIndex({
                      shares: data.shares,
                      links: data.links.filter(({ ended }) => !ended),
                  })
                : NOT_KNOWN,
        [data],
    );
}

/*
 * A family folder's items: who outside the family has each and how many links still open it, from
 * the folder's shares and links (every member sees them, as in each item's Info). `workspaceId` null
 * for none: nothing is asked.
 */
export function familyGrantsKey(workspaceId: string | null) {
    return [...driveKeys.all, 'grants', workspaceId] as const;
}
export function useFamilyAccessIndex(workspaceId: string | null): AccessIndex {
    const grants = useQuery({
        queryKey: familyGrantsKey(workspaceId),
        queryFn: () => clientFor(workspaceId!).workspaceGrants(workspaceId!),
        enabled: workspaceId !== null,
        staleTime: 15_000,
    });
    return useMemo(() => {
        if (!grants.data) return NOT_KNOWN;
        const index = new Map<string, Access>();
        const entry = (id: string) => {
            let found = index.get(id);
            if (!found) index.set(id, (found = { people: [], links: 0 }));
            return found;
        };
        // As of when the server answered: one that ends after it shows until the next ask.
        const now = grants.dataUpdatedAt;
        for (const share of grants.data.shares)
            entry(share.nodeId).people.push({ id: share.grantee.id, name: share.grantee.name });
        // The server sends only links that still open; one that ended since is left out too.
        for (const link of grants.data.links)
            if (!link.expiresAt || Date.parse(link.expiresAt) > now) entry(link.nodeId).links++;
        return index;
    }, [grants.data, grants.dataUpdatedAt]);
}

/*
 * "You, Sam and anyone with the link can open everything in this folder", said
 * of the folder or a folder above it, in the apps' words: it starts with You, or
 * in a family's folder (`family`) with everyone in it.
 */
export function accessSentence(access: Access, family?: string) {
    const names = access.people.map((person) => person.name.trim().split(/\s+/)[0]!);
    const others =
        names.length <= 2
            ? names
            : [
                  ...names.slice(0, 2),
                  `${names.length - 2} ${names.length - 2 === 1 ? 'other' : 'others'}`,
              ];
    const parts = [
        family ? `Everyone in ${family}` : 'You',
        ...others,
        ...(access.links ? ['anyone with the link'] : []),
    ];
    const subject =
        parts.length === 1 ? 'Only you' : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
    return `${subject} can open everything in this folder.`;
}

export function AccessBanner({
    text,
    action,
    onAction,
}: {
    text: string;
    action?: string;
    onAction?: () => void;
}) {
    return (
        <div className="mx-5 mb-3 flex min-h-12 shrink-0 items-center gap-3 rounded-xl bg-muted px-4 py-2 sm:mx-8">
            <UsersIcon
                className="size-[18px] shrink-0 text-primary"
                strokeWidth={2}
                aria-hidden="true"
            />
            <span className="min-w-0 flex-1 text-sm">{text}</span>
            {action && (
                <button
                    type="button"
                    onClick={onAction}
                    className="shrink-0 cursor-pointer text-sm font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
                >
                    {action}
                </button>
            )}
        </div>
    );
}

/*
 * Who can open a folder one shared, or a family's that is open outside it, beside its title:
 * up to three avatars, "+N" past them, the blue link icon when a link opens it, and "via Photos"
 * when the sharing is a folder above's. The full sentence is its label and its tooltip; it opens
 * the sharing, or Info for someone who may not share there.
 */
export function AccessMarker({
    access,
    family,
    via,
    onOpen,
    className,
}: {
    access: Access;
    /* The family's name, in its folder. */
    family?: string;
    via?: string | null;
    onOpen: () => void;
    className?: string;
}) {
    const sentence = accessSentence(access, family) + (via ? ` Shared through “${via}”.` : '');
    const { people, links } = access;
    const more = people.length - 3;
    return (
        <Tooltip>
            <TooltipTrigger
                render={<button type="button" aria-label={sentence} />}
                onClick={onOpen}
                className={cn(
                    'flex shrink-0 cursor-pointer items-center gap-2 rounded-full py-1 pr-2.5 pl-1 text-[13px] text-muted-foreground transition-colors outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring',
                    className,
                )}
            >
                {people.length > 0 && (
                    <span className="flex shrink-0 -space-x-1.5">
                        {people.slice(0, 3).map((person) => (
                            <PersonAvatar
                                key={person.id}
                                name={person.name}
                                seed={person.id}
                                size={24}
                                className="ring-2 ring-background"
                            />
                        ))}
                    </span>
                )}
                {more > 0 && <span className="tabular-nums">+{more}</span>}
                {links > 0 && (
                    <Link2Icon
                        className="size-3.5 shrink-0 text-primary"
                        strokeWidth={2.4}
                        aria-hidden="true"
                    />
                )}
                {people.length === 0 && links > 0 && <span>Link</span>}
                {via && <span className="truncate">via {via}</span>}
            </TooltipTrigger>
            <TooltipContent side="bottom" className="max-w-72">
                {sentence}
            </TooltipContent>
        </Tooltip>
    );
}

/* The row's cell lives in access-cell.tsx, which public pages can load without the drive. */
export { AccessCell, type Access } from '@/components/shared/access-cell';

/* Who can open a family folder's item, where it shows beside one's own (search, Recent): its family. */
export function FamilyAccess({ node }: { node: Pick<DriveNode, 'workspaceId'> }) {
    return (
        <span className="block truncate text-[13px] text-muted-foreground">
            {familySpaceOf(node)?.family ?? 'Your family'}
        </span>
    );
}
