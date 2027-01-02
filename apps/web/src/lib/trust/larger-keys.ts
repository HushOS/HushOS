import { anonymousApiClient } from '@/lib/platform/api-client';

/* Past this, no answer is a no: a sign-in and a new account go on without one. */
const WAITS_MS = 5_000;

/*
 * Whether the server takes version 3 keys now (docs/identity-v3-design.md 8). Asked anew each time, once an unlock
 * and once a new account: a copy the page kept may be from before the server took them.
 */
export async function largerKeys() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
        timer = setTimeout(resolve, WAITS_MS, null);
    });
    const asked = anonymousApiClient().drive.capabilities.get();
    const answer = await Promise.race([asked.catch(() => null), late]);
    clearTimeout(timer);
    return answer?.data?.identityV3 === true;
}
