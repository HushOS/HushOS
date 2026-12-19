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
import { useListActions } from '@/components/drive/list-actions';
import {
    NodeContextMenuItems,
    NodeMoreButton,
    SharedNodeMenu,
    useNodeMenuHandle,
} from '@/components/drive/node-actions';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu';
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
    retrySearch,
    searchBuilding,
    searchEverywhere,
    searchFailures,
    useCatalogueState,
    useCataloguesVersion,
} from '@/lib/drive/drive';
import type { PlacedHit } from '@/lib/drive/everywhere';

/*
 * The full list of matches for a query, from the catalogues: every folder and
 * file whose name, extension, kind ("photos"), tags or path the words land on, best first,
 * in My files and in every family folder opened on this device, opened where it lives.
 * Each row offers what its folder offers for it (components/drive/list-actions.tsx): a family
 * folder's item is renamed, tagged or trashed from here through that folder's own client.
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
    const list = useListActions({ onOpen: open, inherited });
    const moreMenu = useNodeMenuHandle();
    // The row a right-click landed on: its menu, worked out when it opens; nowhere else has one.
    const [menuFor, setMenuFor] = useState<string | null>(null);
    const [contextOpen, setContextOpen] = useState(false);
    const menuNode = menuFor ? (hits.find((hit) => hit.node.id === menuFor)?.node ?? null) : null;

    // A row's dialog keeps the keys: arrows and Enter there are its controls'.
    const enabled = hits.length > 0 && !list.open;
    useHotkey(
        'ArrowDown',
        () => setFocus({ query, index: Math.min(focused + 1, hits.length - 1) }),
        { enabled },
    );
    useHotkey('ArrowUp', () => setFocus({ query, index: Math.max(focused - 1, 0) }), {
        enabled,
    });
    useHotkey(
        'Enter',
        (event) => {
            // A row's open menu takes its own Enter.
            if (event.target instanceof Element && event.target.closest('[role="menu"]')) return;
            const hit = hits[focused];
            if (!hit) return;
            event.preventDefault();
            open(hit.node);
        },
        { enabled, preventDefault: false },
    );

    // One's own catalogue, a family folder's, or family folders yet to open: a partial answer.
    const building = searchBuilding();
    // What couldn't be built answers nothing: said with a retry, never as no matches.
    const failures = searchFailures();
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
            {query && failures.length > 0 && (
                <div className="flex flex-col items-start gap-3 px-5 py-12 sm:px-8">
                    <p className="text-sm text-muted-foreground">
                        {catalogue.phase === 'failed'
                            ? 'Search couldn’t get ready in this browser.'
                            : 'Search couldn’t get ready for every family folder.'}
                        {failures[0]!.error ? ` ${failures[0]!.error}` : ''}
                    </p>
                    <Button variant="outline" onClick={() => retrySearch(workspaceId)}>
                        <RotateCcwIcon />
                        Try again
                    </Button>
                </div>
            )}
            {query && catalogue.phase !== 'idle' && !failures.length && hits.length === 0 && (
                <output className="block px-5 py-12 text-sm text-muted-foreground sm:px-8">
                    {building ? 'Nothing yet. Search is still getting ready.' : 'No matches.'}
                </output>
            )}
            {hits.length > 0 && (
                // One right-click menu and one ⋯ menu for the whole list, each worked out only
                // for the row it opens on, as a folder's list does.
                <ContextMenu open={menuNode !== null && contextOpen} onOpenChange={setContextOpen}>
                    <ContextMenuTrigger
                        render={<div />}
                        onContextMenuCapture={(event) => {
                            const target = event.target instanceof Element ? event.target : null;
                            const id =
                                target?.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId ??
                                null;
                            setMenuFor(id);
                            // Off a row (the header): the browser's own menu.
                            if (!id) event.stopPropagation();
                        }}
                    >
                        <table
                            aria-label={`Results for ${query}`}
                            className="w-full table-fixed border-collapse"
                        >
                            <thead>
                                <tr className="h-10 border-b border-rule text-xs font-semibold text-muted-foreground">
                                    <th scope="col" className="pl-5 text-left sm:pl-8">
                                        Name
                                    </th>
                                    <th
                                        scope="col"
                                        className={cn(LIST_COLUMN.access, 'w-44 text-left')}
                                    >
                                        Who can open
                                    </th>
                                    <th
                                        scope="col"
                                        className={cn(LIST_COLUMN.changed, 'w-40 text-left')}
                                    >
                                        Changed
                                    </th>
                                    <th
                                        scope="col"
                                        className={cn(LIST_COLUMN.size, 'w-28 pr-2 text-right')}
                                    >
                                        Size
                                    </th>
                                    <th scope="col" className="w-14 pr-3 sm:w-16 sm:pr-5">
                                        <span className="sr-only">More</span>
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
                                            onMouseEnter={() => setFocus({ query, index })}
                                            className={`h-14 border-b border-rule ${index === focused ? 'bg-muted' : ''}`}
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
                                                                <Highlight
                                                                    text={node.name}
                                                                    query={query}
                                                                />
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
                                                {formatWhen(
                                                    node.metadata?.modified ?? node.updatedAt,
                                                )}
                                            </td>
                                            <td
                                                className={cn(
                                                    LIST_COLUMN.size,
                                                    'pr-2 text-right text-[13px] text-muted-foreground tabular-nums',
                                                )}
                                            >
                                                {node.kind === 'folder'
                                                    ? '–'
                                                    : Number.isNaN(size)
                                                      ? 'Missing'
                                                      : formatBytes(size!)}
                                            </td>
                                            <td className="pr-3 text-right sm:pr-5">
                                                <NodeMoreButton
                                                    handle={moreMenu}
                                                    id={node.id}
                                                    name={node.name}
                                                />
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </ContextMenuTrigger>
                    <ContextMenuContent className="w-60">
                        {menuNode && <NodeContextMenuItems entries={list.entriesFor(menuNode)} />}
                    </ContextMenuContent>
                </ContextMenu>
            )}
            <SharedNodeMenu
                handle={moreMenu}
                entriesFor={(id) => {
                    const hit = hits.find((entry) => entry.node.id === id);
                    return hit ? list.entriesFor(hit.node) : null;
                }}
            />
            {query && catalogue.phase !== 'idle' && (!failures.length || hits.length > 0) && (
                <p
                    // Over an empty list, the line above it is the one that is read out.
                    role={hits.length > 0 ? 'status' : undefined}
                    className="px-5 py-3 text-[13px] text-muted-foreground tabular-nums sm:px-8"
                >
                    {hits.length === LIMIT
                        ? `First ${LIMIT} matches`
                        : `${hits.length} ${hits.length === 1 ? 'match' : 'matches'}`}
                    {building && ' · search is still getting ready'}
                </p>
            )}
            {list.dialogs}
        </div>
    );
}
