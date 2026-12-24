import { createBrowserCryptoTransport } from '@hushos/auth/crypto-transport';
import {
    createBrowserDeviceIdentityStore,
    createBrowserDeviceKeyStore,
} from '@hushos/auth/device-storage';
import { createAuthClient } from '@hushos/auth/client';
import { authApi } from '@/lib/auth/auth-api';
import { watchSignOutElsewhere } from '@/lib/account/device-data';
import { afterSignOut } from '@/lib/auth/sign-in-gate';
import { describeBrowser } from '@/lib/account/device-name';
import { pastGuard } from '@/lib/trust/guard-turn';
import { passkeys } from '@/lib/auth/passkeys';
import { keepReplacedPhotoKey } from '@/lib/drive/replaced-photo-key';

/*
 * Workers that check signatures beside the one that holds the keys (docs/fast-open-design.md,
 * rule 6): a pool of two to four in all, one core left to the page, none on a two-core device.
 */
function signatureHelpers() {
    const cores = typeof navigator === 'undefined' ? 1 : navigator.hardwareConcurrency || 1;
    return Math.min(4, Math.max(1, cores - 1)) - 1;
}

const client = afterSignOut(
    createAuthClient(
        () =>
            createBrowserCryptoTransport(
                () => new Worker(new URL('./auth.worker.ts', import.meta.url), { type: 'module' }),
                { helpers: signatureHelpers() },
            ),
        createBrowserDeviceKeyStore(),
        authApi,
        {
            identities: createBrowserDeviceIdentityStore(),
            describeDevice: describeBrowser,
            // Removed from the account: Drive's mirror, stashed uploads and a saved return go too,
            // and a failure is reported so the wipe is tried again. Loaded on demand; the dynamic
            // import keeps sign-out.ts out of this module.
            onRemoved: () => import('@/lib/auth/sign-out').then(({ clearDevice }) => clearDevice()),
            onPhotoKeyReplaced: keepReplacedPhotoKey,
            passkeys,
        },
    ),
);

/* The worker, a write into a family waiting out a check that is storing its guard (lib/trust/guard-turn.ts). */
const rpc: typeof client.rpc = (operation, input, options) =>
    pastGuard(
        () => client.rpc(operation, input, options),
        () => client.store.getState().locks,
        { once: Boolean(options?.transfer?.length) },
    );
export const authClient = { ...client, rpc };

// A sign-out in another tab: this tab's own sessionStorage of the account goes too. Never on the
// server, which loads this module to render: an open channel would keep its process from ending.
if (typeof window !== 'undefined') watchSignOutElsewhere();
