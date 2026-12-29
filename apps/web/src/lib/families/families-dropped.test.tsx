import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { refusal } from '@/lib/groups/test-harness';
import { appQueryClient } from '@/lib/platform/query-client';

/*
 * A family that drops off the list in a tab left in front: whether it is over is asked at once, once,
 * so what this browser keeps of it doesn't wait for the next page load.
 */
const asked = vi.hoisted(() => [] as string[]);
vi.mock('@/lib/families/families', () => ({
    familyDropped: async (_userId: string, groupId: string) => void asked.push(groupId),
    afterMembershipChange: async () => {},
}));
const { useDroppedFamilies } = await import('./families-dropped');
const { familiesQueryOptions } = await import('./families-shell');

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const list = async (...ids: string[]) => {
    await act(async () => {
        client.setQueryData(
            familiesQueryOptions('u1').queryKey,
            ids.map((id) => ({ id })) as never,
        );
    });
    await through();
};
/* Whoever is to be asked about has been: the families layer loads only for that. */
const through = () => act(() => vi.dynamicImportSettled());
const mounted = () =>
    renderHook((unlocked: boolean) => useDroppedFamilies('u1', unlocked), {
        wrapper,
        initialProps: true,
    });

beforeEach(() => {
    asked.length = 0;
    client = appQueryClient();
});
afterEach(() => client.clear());

test('asks once about each family that drops off, and again only when it drops again', async () => {
    mounted();
    // The first list there is says nothing dropped.
    await list('g1', 'g2');
    expect(asked).toEqual([]);
    await list('g2');
    expect(asked).toEqual(['g1']);
    await list('g2');
    await list('g2');
    expect(asked).toEqual(['g1']);
    await list('g1', 'g2');
    await list('g2');
    expect(asked).toEqual(['g1', 'g1']);
});

test('a list that couldn’t be read again, or went with a lock, is no drop', async () => {
    const page = mounted();
    await list('g1');
    const { queryKey } = familiesQueryOptions('u1');
    await act(() =>
        client
            .fetchQuery({ queryKey, queryFn: () => Promise.reject(new Error('x')), retry: false })
            .catch(() => {}),
    );
    await through();
    expect(asked).toEqual([]);
    page.rerender(false);
    await act(async () => client.removeQueries({ queryKey }));
    page.rerender(true);
    await list();
    expect(asked).toEqual([]);
});

test('a list that was refused names nobody, and the next that can be read says who dropped off', async () => {
    mounted();
    await list('g1', 'g2');
    const { queryKey, meta } = familiesQueryOptions('u1');
    const queryFn = () => Promise.reject(refusal(403, 'forbidden'));
    await act(() => client.prefetchQuery({ queryKey, queryFn, meta, retry: false, staleTime: 0 }));
    expect(client.getQueryData(queryKey)).toBeUndefined();
    await through();
    expect(asked).toEqual([]);
    await list('g2');
    expect(asked).toEqual(['g1']);
});
