import { useQuery } from '@tanstack/react-query';
import { ChevronRightIcon, Link2Icon } from 'lucide-react';
import { useAccessIndex, useFamilyAccessIndex } from '@/components/drive/sharing/access';
import { PersonAvatar } from '@/components/shared/person-avatar';
import {
    clientHere,
    displayName,
    folderQueryOptions,
    groupOfSpace,
    useCataloguesVersion,
} from '@/lib/drive/drive';
import type { DriveNode } from '@hushos/drive/client';

/*
 * The folders above an item that are shared, the nearest first: whoever can open one can open the
 * item too. In My files from this person's own sharing, in a family's folder from the family's
 * shares and links, whoever made them. Null while that isn't known.
 */
export function useOpenAbove(node: DriveNode) {
    const family = groupOfSpace(node.workspaceId) !== null;
    const own = useAccessIndex(!family);
    const grants = useFamilyAccessIndex(family ? node.workspaceId : null);
    const access = family ? grants : own;
    // The folder it is in now: the sheet keeps the row it was opened with, and it may have been moved since.
    useCataloguesVersion();
    const held = clientHere(node.workspaceId)?.catalogued(node.id);
    const { parentId } = held && (held.changeSeq ?? 0) >= (node.changeSeq ?? 0) ? held : node;
    const { data } = useQuery({
        ...folderQueryOptions(parentId ?? node.id, node.workspaceId),
        enabled: parentId !== null,
    });
    if (parentId === null) return [];
    if (!data?.children.some(({ id }) => id === node.id) || access.get(parentId) === null)
        return null;
    return [data.folder, ...[...data.ancestors].reverse()].flatMap((folder) => {
        const who = access.get(folder.id);
        return who ? [{ folder, ...who }] : [];
    });
}

/*
 * Who opens an item through a folder above it, under those it is shared with itself: each person
 * once, unless they are among `here` already, and each folder's link. A row opens that folder's sheet.
 */
export function OpenAboveRows({
    above,
    here,
    disabled,
    onFolder,
}: {
    above: NonNullable<ReturnType<typeof useOpenAbove>>;
    here: readonly string[];
    disabled: boolean;
    onFolder: (folder: DriveNode) => void;
}) {
    const seen = new Set(here);
    const rows = [
        ...above.flatMap(({ folder, people }) =>
            people
                .filter(({ id }) => !seen.has(id) && seen.add(id))
                .map((person) => ({
                    key: person.id,
                    name: person.name,
                    mark: <PersonAvatar name={person.name} seed={person.id} />,
                    folder,
                })),
        ),
        ...above
            .filter(({ links }) => links > 0)
            .map(({ folder }) => ({
                key: folder.id,
                name: 'Anyone with the link',
                mark: (
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent">
                        <Link2Icon className="size-4 text-primary" strokeWidth={2.2} />
                    </span>
                ),
                folder,
            })),
    ];
    return rows.map(({ key, name, mark, folder }) => (
        <button
            key={key}
            type="button"
            disabled={disabled}
            onClick={() => onFolder(folder)}
            className="flex h-16 cursor-pointer items-center gap-3 border-b border-rule text-left outline-none last:border-0 hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring disabled:cursor-default"
            data-open-above={folder.id}
        >
            {mark}
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[15px] font-medium">{name}</span>
                <span className="truncate text-[13px] text-muted-foreground">
                    From the folder “{displayName(folder)}”
                </span>
            </span>
            <ChevronRightIcon
                className="mr-3 size-4 shrink-0 text-muted-foreground"
                aria-hidden="true"
            />
        </button>
    ));
}
