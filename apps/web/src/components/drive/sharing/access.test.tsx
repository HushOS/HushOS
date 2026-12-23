import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, test, vi } from 'vitest';

/*
 * A family folder's Who can open column (docs/folder-capabilities.md 4): each
 * item's people and links come from the folder's shares and links, which every
 * member sees, as in the item's Info; a link past its end date opens nothing
 * and is not counted. And one's own items: "Only you" is said once the server answered, never before.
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
const mySharing = vi.fn(async () => ({
    shares: [{ node: { id: 'taxes' }, grantee: { id: 'ana', name: 'Ana Ruiz' } }],
    links: [],
}));
vi.mock('@/lib/drive/drive', () => ({
    clientFor: () => ({ workspaceGrants }),
    driveKeys: { all: ['drive'], mine: ['drive', 'mine'] },
    familySpaceOf: () => null,
    mySharingQueryOptions: { queryKey: ['drive', 'mine'], queryFn: () => mySharing() },
}));

const { useAccessIndex, useFamilyAccessIndex } = await import('./access');
const { AccessCell } = await import('@/components/shared/access-cell');

function wrapper({ children }: { children: ReactNode }) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/* What a cell says, to a screen reader too. */
const said = (
    access: ReturnType<ReturnType<typeof useAccessIndex>['get']>,
    rest: { alone?: string; detail?: boolean } = {},
) => render(<AccessCell access={access} inherited={false} {...rest} />).container.textContent;
/* A row, the viewer and Info. */
const places = [{}, { alone: 'Only you' }, { detail: true }];

describe('one’s own files', () => {
    test('nothing says "Only you" before the server answered; then only what isn’t shared does', async () => {
        const { result } = renderHook(() => useAccessIndex(true), { wrapper });
        for (const place of places) expect(said(result.current.get('taxes'), place)).toBe('');
        await waitFor(() => expect(result.current.has('taxes')).toBe(true));
        for (const place of places) {
            expect(said(result.current.get('taxes'), place)).toContain('Ana');
            expect(said(result.current.get('diary'), place)).toBe('Only you');
        }
    });

    test('nor when it couldn’t be asked', async () => {
        mySharing.mockRejectedValueOnce(new Error('offline'));
        const { result } = renderHook(() => useAccessIndex(true), { wrapper });
        await waitFor(() => expect(mySharing).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve, 20));
        for (const place of places) expect(said(result.current.get('diary'), place)).toBe('');
    });
});

describe('a family folder’s Who can open', () => {
    test('names who each item is shared with and counts the links that still open it', async () => {
        const { result } = renderHook(() => useFamilyAccessIndex(WS), { wrapper });
        // Nothing is said of any item before the server answers.
        expect(result.current.get('taxes')).toBeNull();
        await waitFor(() => expect(result.current.get('taxes')).not.toBeNull());
        expect(workspaceGrants).toHaveBeenCalledWith(WS);
        expect(result.current.get('taxes')).toEqual({
            people: [
                { id: 'ana', name: 'Ana Ruiz' },
                { id: 'sam', name: 'Sam Lee' },
            ],
            links: 1,
        });
        // Its only link ended: nothing opens it beyond the family.
        expect(result.current.get('photos')).toBeUndefined();
    });

    test('an answer that never comes leaves who can open unknown, not the family alone', async () => {
        workspaceGrants.mockRejectedValueOnce(new Error('offline'));
        const { result } = renderHook(() => useFamilyAccessIndex(WS), { wrapper });
        await waitFor(() => expect(workspaceGrants).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(said(result.current.get('taxes'), { alone: 'The Lees' })).toBe('');
        expect(said(undefined, { alone: 'The Lees' })).toBe('The Lees');
    });

    test('asks nothing outside a family folder', () => {
        workspaceGrants.mockClear();
        renderHook(() => useFamilyAccessIndex(null), { wrapper });
        expect(workspaceGrants).not.toHaveBeenCalled();
    });
});
