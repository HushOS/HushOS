import { identityV3 } from '@hushos/env/identity-v3';
import { definePlugin } from 'nitro';

/*
 * Finds out how the store checks the parts of signed uploads (packages/drive/src/part-check.ts), which no request has
 * to wait for then. Not at all while no such upload begins.
 */
export default definePlugin((nitroApp) => {
    if (!identityV3.files) return;
    const watch = import('@hushos/drive/part-check-watch').then(({ partCheck }) => partCheck());
    void watch.then((its) => its.start());
    nitroApp.hooks.hook('close', async () => (await watch).stop());
});
