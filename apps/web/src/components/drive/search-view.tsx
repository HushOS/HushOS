import { cn } from 'cn';
import { Link } from '@tanstack/react-router';
import { useHotkey } from '@tanstack/react-hotkeys';
import { useState } from 'react';
import type { DriveNode } from '@hushos/drive/client';
import { RotateCcwIcon } from 'lucide-react';
import { AccessCell, FamilyAccess, useAccessIndex } from '@/components/drive/sharing/access';
import { useDrive } from '@/components/drive/drive-shell';
import { LIST_COLUMN } from '@/components/drive/file-list';
import { FileMark } from '@/components/drive/file-mark';
import { UnverifiedMark } from '@/components/drive/sharing/unverified-mark';
import { Highlight } from '@/components/drive/viewers/highlight';
import { useOpenNode } from '@/lib/drive/open-node';
import { nodeKind } from '@/lib/viewers/previews';
import { Spinner } from '@/components/shared/motion';
import { PageHeader } from '@/components/shared/page-header';
import { Button } from '@/components/ui/button';
import {
    driveClient,
    formatBytes,
    formatWhen,
    nodeSize,
    searchBuilding,
    searchEverywhere,
    useCatalogueState,
    useCataloguesVersion,
} from '@/lib/drive/drive';
import type { PlacedHit } from '@/lib/drive/everywhere';

/*
 * The full list of matches for a query, from the catalogues: every folder and
 * file whose name, extension, kind ("photos"), tags or path the words land on, best first,
 * in My files and in every family folder opened on this device, opened where it lives.
 * Nothing is asked of the server, and the answer is as complete as the builds are; while
 * rows are still opening the footer says so. Shared folders are not part of a catalogue
 * yet, so they are not searched.
 */

const LIMIT = 200;

export function SearchView({ query }: { query: string }) {
    const catalogue = useCatalogueState();
    const { workspaceId } = useDrive();
    const { open, nodeLink } = useOpenNode();
    const access = useAccessIndex(true);
    const inherited = (node: DriveNode) =>
        driveClient.ancestorsOf(node.id).some((ancestor) => access.has(ancestor.id));
    const [focus, setFocus] = useState<{ query: string; index: number }>({ query, index: 0 });
    // A new query starts at the top; the index is kept per query, without an effect.
    const focused = focus.query === query ? focus.index : 0;
    // Read with every catalogue's state, so this recomputes as rows open, family folders' too.
    useCataloguesVersion();
    const hits: PlacedHit[] = query ? searchEverywhere(query, LIMIT, nodeKind) : [];

    const enabled = hits.length > 0;
    useHotkey(
        'ArrowDown',
        () => setFocus({ query, index: Math.min(focused + 1, hits.length - 1) }),
        { enabled },
    );
    useHotkey('ArrowUp', () => setFocus({ query, index: Math.max(focused - 1, 0) }), {
        enabled,
    });
    useHotkey('Enter', () => hits[focused] && open(hits[focused].node), { enabled });

    // One's own catalogue, a family folder's, or family folders yet to open: a partial answer.
    const building = searchBuilding();
    return (
        // Columns by the list's own width, as in a folder (LIST_COLUMN).
        <div className="@container/list flex flex-col">
            <PageHeader
                title={query ? <>Results for “{query}”</> : 'Search your files'}
                description="Names, tags, folders and file types, matched word by word on this device. Shared folders are not searched yet."
            />
            {!query && (
                <p className="px-5 py-12 text-sm text-muted-foreground sm:px-8">
                    Press / or ⌘K anywhere in the app, or choose Search in the sidebar.
                </p>
            )}
            {query && catalogue.phase === 'idle' && (
                <div className="flex items-center justify-center py-24 text-muted-foreground">
                    <Spinner />
                </div>
            )}
            {query && catalogue.phase === 'failed' && (
                <div className="flex flex-col items-start gap-3 px-5 py-12 sm:px-8">
                    <p className="text-sm text-muted-foreground">
                        Search couldn’t get ready in this browser.
                        {catalogue.error ? ` ${catalogue.error}` : ''}
                    </p>
                    <Button
                        variant="outline"
                        onClick={() => void driveClient.buildCatalogue(workspaceId)}
                    >
                        <RotateCcwIcon />
                        Try again
                    </Button>
                </div>
            )}
            {query && catalogue.phase !== 'idle' && hits.length === 0 && (
                <p className="px-5 py-12 text-sm text-muted-foreground sm:px-8">
                    {building ? 'Nothing yet. Search is still getting ready.' : 'No matches.'}
                </p>
            )}
            {hits.length > 0 && (
                <table
                    aria-label={`Results for ${query}`}
                    className="w-full table-fixed border-collapse"
                >
                    <thead>
                        <tr className="h-10 border-b border-rule text-xs font-semibold text-muted-foreground">
                            <th scope="col" className="pl-5 text-left sm:pl-8">
                                Name
                            </th>
                            <th scope="col" className={cn(LIST_COLUMN.access, 'w-44 text-left')}>
                                Who can open
                            </th>
                            <th scope="col" className={cn(LIST_COLUMN.changed, 'w-40 text-left')}>
                                Changed
                            </th>
                            <th
                                scope="col"
                                className={cn(LIST_COLUMN.size, 'w-28 pr-5 text-right sm:pr-8')}
                            >
                                Size
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {hits.map(({ node, path, groupId }, index) => {
                            const size = nodeSize(node);
                            const target = nodeLink(node) ?? { to: '/app/drive' as const };
                            return (
                                <tr
                                    key={node.id}
                                    data-node-id={node.id}
                                    className={`h-14 border-b border-rule ${index === focused ? 'bg-muted' : ''}`}
                                    onMouseEnter={() => setFocus({ query, index })}
                                >
                                    <td className="min-w-0 pr-5 pl-5 sm:pl-8">
                                        <span className="flex min-w-0 items-center gap-4">
                                            <Link
                                                {...target}
                                                className="flex min-w-0 items-center gap-4 text-[15px] font-medium hover:[&>span>span:first-child]:underline"
                                            >
                                                <FileMark node={node} size="list" />
                                                <span className="flex min-w-0 flex-col">
                                                    <span className="truncate">
                                                        <Highlight text={node.name} query={query} />
                                                    </span>
                                                    <span className="truncate text-[13px] font-normal text-muted-foreground">
                                                        {path.join(' › ')}
                                                    </span>
                                                </span>
                                            </Link>
                                            <UnverifiedMark node={node} variant="icon" />
                                        </span>
                                    </td>
                                    <td className={cn(LIST_COLUMN.access, 'min-w-0 pr-4')}>
                                        {groupId ? (
                                            <FamilyAccess node={node} />
                                        ) : (
                                            <AccessCell
                                                access={access.get(node.id)}
                                                inherited={inherited(node)}
                                            />
                                        )}
                                    </td>
                                    <td
                                        className={cn(
                                            LIST_COLUMN.changed,
                                            'text-[13px] text-muted-foreground tabular-nums',
                                        )}
                                    >
                                        {formatWhen(node.metadata?.modified ?? node.updatedAt)}
                                    </td>
                                    <td
                                        className={cn(
                                            LIST_COLUMN.size,
                                            'pr-5 text-right text-[13px] text-muted-foreground tabular-nums sm:pr-8',
                                        )}
                                    >
                                        {node.kind === 'folder'
                                            ? '–'
                                            : Number.isNaN(size)
                                              ? 'Missing'
                                              : formatBytes(size!)}
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
            {query && catalogue.phase !== 'idle' && (
                <p className="px-5 py-3 text-[13px] text-muted-foreground tabular-nums sm:px-8">
                    {hits.length === LIMIT
                        ? `First ${LIMIT} matches`
                        : `${hits.length} ${hits.length === 1 ? 'match' : 'matches'}`}
                    {building && ' · search is still getting ready'}
                </p>
            )}
        </div>
    );
}
