import { hasSessionCookie, readSessionToken } from '@hushos/auth/http';
import { getSessionUser, peekSessionUser } from '@hushos/auth/server';
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { createIsomorphicFn } from '@tanstack/react-start';
import { useRequest } from 'nitro/context';
import { authClient } from '@/lib/auth/auth-client';

/*
 * The session lives in the query cache, the way TanStack's auth guide keeps auth
 * state in router context rather than refetching it per navigation: the server
 * answers once per document, the SSR query integration hands that answer to the
 * browser, and guards read the cache until it goes stale or an auth event clears it.
 */
export const sessionKeys = {
    user: ['session', 'user'] as const,
    hint: ['session', 'hint'] as const,
};

const readSessionUser = createIsomorphicFn()
    .server(() => getSessionUser(readSessionToken(useRequest())))
    .client(async () => (await authClient.session()).user);

export const sessionQueryOptions = queryOptions({
    queryKey: sessionKeys.user,
    queryFn: () => readSessionUser(),
    staleTime: 30_000,
    gcTime: 5 * 60_000,
    retry: 1,
});

/*
 * On the server, whether the cookie still opens a session: a cookie outlives a session that
 * ended unused, and drawing "Go to Drive" from its presence alone sent people to sign in from a
 * page that said they were in. The lookup only reads (drawing a header is not using the
 * account), and the browser cannot see the cookie, so it asks nothing here.
 * - A route that looks the session up itself (/app, /setup, /login, /register) keeps presence
 *   until it does, rather than wait for two lookups.
 * - A link, a shared one (/s) or one that takes files (/add), says nothing to the server of who
 *   opens it (docs/self-hosting.md, /security): presence only, and no lookup.
 * - A lookup that fails falls back to presence rather than drawing a signed-out header.
 */
const GUARDED = new Set(['app', 'setup', 'login', 'register', 's', 'add']);

const readSessionHint = createIsomorphicFn()
    .server(async (pathname: string): Promise<boolean | undefined> => {
        const request = useRequest();
        if (!hasSessionCookie(request)) return false;
        const first = pathname.split('/')[1]?.toLowerCase();
        if (first && GUARDED.has(first)) return true;
        try {
            return (await peekSessionUser(readSessionToken(request))) !== null;
        } catch {
            return true;
        }
    })
    .client(async (_pathname: string): Promise<boolean | undefined> => undefined);

/*
 * Whether to draw the signed-in header on a public page: the server's lookup, once per
 * document, then what the session queries learn. Never a lookup from the browser.
 */
export async function sessionHint(queryClient: QueryClient, pathname: string) {
    const user = queryClient.getQueryData(sessionKeys.user);
    if (user !== undefined) return user !== null;
    const known = queryClient.getQueryData<boolean>(sessionKeys.hint);
    if (known !== undefined) return known;
    const value = (await readSessionHint(pathname)) ?? false;
    queryClient.setQueryData(sessionKeys.hint, value);
    return value;
}

/* The real check, cached for the stale window. Throws when the lookup itself fails. */
export async function ensureSessionUser(queryClient: QueryClient) {
    const user = await queryClient.ensureQueryData(sessionQueryOptions);
    queryClient.setQueryData(sessionKeys.hint, user !== null);
    return user;
}

export function fetchSessionUser(queryClient: QueryClient) {
    return queryClient.fetchQuery({ ...sessionQueryOptions, staleTime: 0 });
}

/* After an auth event: forget what was known so the next guard asks again. */
export function forgetSession(queryClient: QueryClient, hint?: boolean) {
    queryClient.removeQueries({ queryKey: sessionKeys.user });
    if (hint === undefined) queryClient.removeQueries({ queryKey: sessionKeys.hint });
    else queryClient.setQueryData(sessionKeys.hint, hint);
}
