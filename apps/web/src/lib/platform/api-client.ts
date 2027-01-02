import { treaty } from '@elysia/eden';
import { CLIENT_HEADER } from '@hushos/drive/protocol';
import { nobodyAnswered } from '@hushos/drive/reach';
import { GROUP_WRITE_HEADER, GROUP_WRITE_PROTOCOL } from '@hushos/groups/protocol';
import type { Api } from '@/lib/api.server';
import { OFFLINE_WORDS } from '@/lib/platform/network';
import { HUSHOS_VERSION } from '@/lib/platform/version';

function createClient(credentials: RequestCredentials) {
    return treaty<Api>(window.location.origin, {
        // The client the Drive API is asked to serve, by product version; a stale tab
        // after a deploy that raised the minimum is told to reload rather than fail oddly.
        // And the family-write rules this tab follows: family changes from older code are refused.
        headers: {
            [CLIENT_HEADER]: `web/${HUSHOS_VERSION}`,
            [GROUP_WRITE_HEADER]: String(GROUP_WRITE_PROTOCOL),
        },
        fetch: { credentials, cache: 'no-store' },
        // Times stay the text the server sent, as their types say. By default Eden makes a Date of
        // any text that looks like one: Date.parse drops a Date's milliseconds, so what was made in
        // the same second was listed in the wrong order, and a name such as "2026-12-22" was a Date.
        parseDate: false,
        // Beside a call's own signal, which this would otherwise take the place of. Safari before
        // 17.4 can't have both: there the call isn't called off, and only the time limit holds.
        onRequest: (_path, { signal }) => {
            const late = AbortSignal.timeout(30_000);
            return {
                signal: signal && 'any' in AbortSignal ? AbortSignal.any([signal, late]) : late,
            };
        },
    });
}
let client: ReturnType<typeof createClient> | undefined;
export function apiClient() {
    client ??= createClient('same-origin');
    return client.api;
}
/*
 * For routes that take no session (a link's visitor routes): sent without the
 * cookie, so these API requests do not tie the link to an account. That does
 * not make the visit anonymous: the link page's own request (/s/<token>, a
 * top-level navigation) still carries the session cookie beside the token in
 * its path, as every page load does, so whoever runs the server can tie the
 * two from that request alone. The page itself never asks who is signed in
 * until the visitor presses Sign in or Save a copy.
 */
let anonymous: ReturnType<typeof createClient> | undefined;
export function anonymousApiClient() {
    anonymous ??= createClient('omit');
    return anonymous.api;
}

export async function unwrapUnread<R extends { data: unknown; error: unknown }>(
    pending: Promise<R>,
) {
    const { data, error } = await pending.catch((failure: unknown) => {
        // Cut off in the middle of its answer, which Eden reads after `fetch` is through.
        throw failure instanceof Error ? Object.assign(failure, { unanswered: true }) : failure;
    });
    if (error) {
        const value = (error as { value?: unknown }).value;
        const message =
            value &&
            typeof value === 'object' &&
            typeof (value as { message?: unknown }).message === 'string'
                ? (value as { message: string }).message
                : 'Please try again.';
        // A refusal's code, when the server gave one (`current`, `registered`): for callers that act on it.
        const code =
            value &&
            typeof value === 'object' &&
            typeof (value as { code?: unknown }).code === 'string'
                ? (value as { code: string }).code
                : undefined;
        // The status too: a caller that must tell the server's own refusal from no answer at
        // all (a second step, a security change) reads it.
        const status = (error as { status?: unknown }).status;
        // Whether the body was the server's own: its errors are an object with its words. A
        // proxy's error page, or an empty body, is not, whatever the status says: a caller
        // that must not take a proxy's 4xx for the server's refusal reads this.
        const answered =
            value !== null &&
            typeof value === 'object' &&
            typeof (value as { message?: unknown }).message === 'string';
        throw Object.assign(
            new Error(message),
            code ? { code } : {},
            // What the refusal says beside its words, where it says anything (`files-waiting`).
            value && typeof value === 'object' && 'data' in value ? { data: value.data } : {},
            typeof status === 'number' ? { status } : {},
            answered ? { answered: true } : {},
            // What `fetch` threw, or a network's own page: nobody answered (`passing`, @hushos/drive/api).
            value instanceof Error || (typeof status === 'number' && nobodyAnswered(status))
                ? { unanswered: true }
                : {},
        );
    }
    return data as NonNullable<R['data']>;
}
/*
 * The same, for everything but the replies `unwrapUnread` names. Every route answers with JSON: text
 * is another page (a proxy's sign-in), so there was no answer, and the error is as one's connection
 * would give it, without a status, which callers take for the server's word.
 */
export async function unwrap<R extends { data: unknown; error: unknown }>(pending: Promise<R>) {
    const data = await unwrapUnread(pending);
    if (typeof data === 'string')
        throw Object.assign(new Error(OFFLINE_WORDS), { unanswered: true });
    return data;
}
