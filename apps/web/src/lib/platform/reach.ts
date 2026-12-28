import { createReach } from '@hushos/drive/reach';
import { API_SERVICE } from '@hushos/shared';

/* Whether this server answers this browser, asked while a transfer waits for that and at no other time. */

const GIVE_UP_MS = 10_000;

/*
 * What answers has to be HushOS: a Wi-Fi's sign-in page answers in its place, itself or by sending the
 * browser elsewhere. A server in trouble, or something in front of it that refuses, is there: what was
 * asked before then fails with its own words. Never from a cache.
 */
export async function hushosAnswers(
    send: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
    const response = await send('/api/health', {
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'manual',
        signal: AbortSignal.timeout(GIVE_UP_MS),
    });
    // 511: a network that wants signing in to, by its own admission.
    if (response.status >= 400) return response.status !== 511;
    if (!response.ok) return false;
    const body = (await response.json()) as { service?: unknown } | null;
    return body?.service === API_SERVICE;
}

export const reach = createReach({ ask: () => hushosAnswers() });
