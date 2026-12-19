import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';

/* Search results with nothing found: what is said depends on how the catalogues' builds went. */
const world = vi.hoisted(() => ({
    phase: 'ready',
    building: false,
    failures: [] as { workspaceId: string | null; error: string | null }[],
    retried: [] as string[],
}));
vi.mock('@/lib/drive/drive', () => ({
    driveClient: { ancestorsOf: () => [] },
    useCatalogueState: () => ({ phase: world.phase, error: null }),
    useCataloguesVersion: () => {},
    searchEverywhere: () => [],
    searchBuilding: () => world.building,
    searchFailures: () => world.failures,
    retrySearch: (own: string) => void world.retried.push(own),
}));
vi.mock('@tanstack/react-hotkeys', () => ({ useHotkey: () => {} }));
vi.mock('@tanstack/react-router', () => ({ Link: () => null }));
vi.mock('@/components/drive/drive-shell', () => ({ useDrive: () => ({ workspaceId: 'mine' }) }));
vi.mock('@/lib/drive/open-node', () => ({ useOpenNode: () => ({}) }));
vi.mock('@/components/drive/sharing/access', () => ({ useAccessIndex: () => new Map() }));
vi.mock('@/components/drive/sharing/unverified-mark', () => ({ UnverifiedMark: () => null }));
vi.mock('@/components/drive/file-mark', () => ({ FileMark: () => null }));
vi.mock('@/components/drive/file-list', () => ({ LIST_COLUMN: {} }));
vi.mock('@/components/drive/viewers/highlight', () => ({ Highlight: () => null }));
vi.mock('@/components/drive/list-actions', () => ({ useListActions: () => ({}) }));
vi.mock('@/components/drive/node-actions', () => ({
    SharedNodeMenu: () => null,
    useNodeMenuHandle: () => ({}),
}));
vi.mock('@/lib/viewers/previews', () => ({ nodeKind: () => null }));
const { SearchView } = await import('@/components/drive/search-view');

beforeEach(() =>
    Object.assign(world, { phase: 'ready', building: false, failures: [], retried: [] }),
);

test('nothing found is said as that only once every file is searched, and read out as it changes', () => {
    world.building = true;
    const { rerender } = render(<SearchView query="lease" />);
    expect(screen.getByRole('status')).toHaveTextContent('Nothing yet.');
    world.building = false;
    rerender(<SearchView query="lease" />);
    expect(screen.getByRole('status')).toHaveTextContent('No matches.');
});

test.each([
    ['one’s own files', 'failed', null, 'Search couldn’t get ready in this browser. Offline.'],
    [
        'a family folder',
        'ready',
        'photos',
        'Search couldn’t get ready for every family folder. Offline.',
    ],
])(
    'when %s couldn’t be loaded, that is said with a retry, never “No matches”',
    async (_what, phase, workspaceId, says) => {
        Object.assign(world, { phase, failures: [{ workspaceId, error: 'Offline.' }] });
        render(<SearchView query="lease" />);
        expect(screen.getByText(says)).toBeInTheDocument();
        expect(screen.queryByText(/No matches|0 matches|getting ready\./)).toBeNull();
        await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
        expect(world.retried).toEqual(['mine']);
    },
);
