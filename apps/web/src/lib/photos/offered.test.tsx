import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { usePhotosInViewer } from './offered';

afterEach(() => void vi.unstubAllGlobals());

/*
 * Fails if a visitor who is signed in here is tied to the link by this request too
 * (content/security.mdx: a link's API requests carry no session).
 */
test('a link’s viewer asks for Photos without the session’s cookie', async () => {
    const asked = vi.fn(async (_url: string, _init?: RequestInit) =>
        Response.json({ photos: true }),
    );
    vi.stubGlobal('fetch', asked);
    const client = new QueryClient();
    const { result } = renderHook(() => usePhotosInViewer(true), {
        wrapper: ({ children }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
    });
    await vi.waitFor(() => expect(result.current).toBe(true));
    expect(
        asked.mock.calls.map(([url, init]) => [new URL(url).pathname, init?.credentials]),
    ).toEqual([['/api/drive/capabilities', 'omit']]);
});
