import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, test, vi } from 'vitest';

/*
 * A family folder's Who can open column (docs/folder-capabilities.md 4): each
 * item's people and links come from the folder's shares and links, which every
 * member sees, as in the item's Info; a link past its end date opens nothing
 * and is not counted.
 */

const WS = 'f0f0f0f0-0000-4000-8000-000000000001';
const DAY = 86_400_000;
const workspaceGrants = vi.fn(async (_ws: string) => ({
    shares: [
        { nodeId: 'taxes', grantee: { id: 'ana', name: 'Ana Ruiz' } },
        { nodeId: 'taxes', grantee: { id: 'sam', name: 'Sam Lee' } },
    ],
    links: [
        { nodeId: 'taxes', expiresAt: null },
        { nodeId: 'photos', expiresAt: new Date(Date.now() - DAY).toISOString() },
    ],
}));
vi.mock('@/lib/drive/drive', () => ({
    clientFor: () => ({ workspaceGrants }),
    driveKeys: { all: ['drive'], mine: ['drive', 'mine'] },
    familySpaceOf: () => null,
    mySharingQueryOptions: { queryKey: ['drive', 'mine'], queryFn: async () => null },
}));

const { useFamilyAccessIndex } = await import('./access');
const { AccessCell } = await import('@/components/shared/access-cell');

function wrapper({ children }: { children: ReactNode }) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe('a family folder’s Who can open', () => {
    test('names who each item is shared with and counts the links that still open it', async () => {
        const { result } = renderHook(() => useFamilyAccessIndex(WS), { wrapper });
        // Nothing is said of any item before the server answers.
        expect(result.current.known).toBe(false);
        await waitFor(() => expect(result.current.known).toBe(true));
        expect(workspaceGrants).toHaveBeenCalledWith(WS);
        expect(result.current.index.get('taxes')).toEqual({
            people: [
                { id: 'ana', name: 'Ana Ruiz' },
                { id: 'sam', name: 'Sam Lee' },
            ],
            links: 1,
        });
        // Its only link ended: nothing opens it beyond the family.
        expect(result.current.index.get('photos')).toBeUndefined();
    });

    test('an answer that never comes leaves who can open unknown, not the family alone', async () => {
        workspaceGrants.mockRejectedValueOnce(new Error('offline'));
        const { result } = renderHook(() => useFamilyAccessIndex(WS), { wrapper });
        await waitFor(() => expect(workspaceGrants).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(result.current.known).toBe(false);
        const cell = (alone: string | null) =>
            render(<AccessCell access={undefined} inherited={false} alone={alone} />).container
                .textContent;
        expect(cell(result.current.known ? 'The Lees' : null)).toBe('');
        expect(cell('The Lees')).toBe('The Lees');
    });

    test('asks nothing outside a family folder', () => {
        workspaceGrants.mockClear();
        renderHook(() => useFamilyAccessIndex(null), { wrapper });
        expect(workspaceGrants).not.toHaveBeenCalled();
    });
});
