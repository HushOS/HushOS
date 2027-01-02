import '@/lib/platform/zod-config';
import { createRouter } from '@tanstack/react-router';
import { setupRouterSsrQueryIntegration } from '@tanstack/react-router-ssr-query';
import { createIsomorphicFn } from '@tanstack/react-start';

import { watchFirstPage } from '@/lib/platform/load-again';
import { appQueryClient } from '@/lib/platform/query-client';
import { routeTree } from '@/routeTree.gen';

/*
 * The nonce the security-headers plugin minted for this request: TanStack
 * stamps it on the inline scripts it writes, the router's dehydrated
 * state among them, which the page's Content Security Policy otherwise refuses.
 */
const cspNonce = createIsomorphicFn()
    .server(async () => {
        const { useRequest } = await import('nitro/context');
        const nonce = useRequest().context?.cspNonce;
        return typeof nonce === 'string' ? nonce : undefined;
    })
    .client(() => undefined);

export async function getRouter() {
    // Each SSR request gets its own cache; the browser keeps its router instance.
    const queryClient = appQueryClient();
    const nonce = await cspNonce();
    if (typeof window !== 'undefined') watchFirstPage();
    /*
     * The component playground (/dev/components), in development only. Vite replaces
     * import.meta.env.DEV with false in a build, so this branch and the import go with
     * it: no route, page or DialKit in production. `bun run build` checks the output.
     */
    if (import.meta.env.DEV) (await import('@/dev/routes')).addPlayground(routeTree);
    const router = createRouter({
        routeTree,
        context: { queryClient },
        scrollRestoration: true,
        defaultPreload: 'intent',
        defaultPreloadStaleTime: 0,
        ...(nonce ? { ssr: { nonce } } : {}),
    });

    setupRouterSsrQueryIntegration({ router, queryClient });
    return router;
}

declare module '@tanstack/react-router' {
    interface Register {
        router: Awaited<ReturnType<typeof getRouter>>;
    }
}
declare module 'nitro' {
    interface ServerRequestContext {
        cspNonce?: string;
    }
}
