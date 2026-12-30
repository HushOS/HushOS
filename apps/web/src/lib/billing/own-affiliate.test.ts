import { beforeEach, expect, test, vi } from 'vitest';
import { appQueryClient } from '@/lib/platform/query-client';
import { ownAffiliateQueryOptions } from './own-affiliate';

/* What is left on screen of an affiliate's page once the server refused it. */
const server = vi.hoisted(() => ({ page: vi.fn() }));
vi.mock('@/lib/billing/growth-api', () => ({ growthApi: { ownAffiliate: server.page } }));
beforeEach(() => {
    server.page.mockReset();
});

test('whoever is no affiliate any more never sees the money and the people of it again', async () => {
    const client = appQueryClient();
    const read = async () => {
        await client
            .fetchQuery({ ...ownAffiliateQueryOptions, staleTime: 0, retryDelay: 0 })
            .catch(() => {});
        return client.getQueryData(ownAffiliateQueryOptions.queryKey);
    };
    const page = { asOf: '2026-12-30T12:00:00.000Z', places: [{ id: 'mine' }] };
    server.page.mockResolvedValueOnce(page);
    expect(await read()).toEqual(page);
    // Without a connection it stays: nothing was said against it.
    server.page.mockRejectedValue(new Error('Failed to fetch'));
    expect(await read()).toEqual(page);
    server.page.mockRejectedValue(
        Object.assign(new Error('You’re not an affiliate.'), { status: 404, answered: true }),
    );
    expect(await read()).toBeUndefined();
    server.page.mockRejectedValue(new Error('Failed to fetch'));
    expect(await read()).toBeUndefined();
});
