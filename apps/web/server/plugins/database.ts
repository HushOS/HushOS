import { afterReplySettled } from '@hushos/auth/after-reply';
import { endPools } from '@hushos/db';
import { log } from '@hushos/logging';
import { definePlugin } from 'nitro';

/*
 * Notices and pushes a request left running get a few seconds to end before the pools close
 * under them, well inside the container's stop grace (Docker's default is 10 seconds).
 */
const SHUTDOWN_WAIT_MS = 5_000;

export default definePlugin((nitroApp) => {
    nitroApp.hooks.hook('close', async () => {
        if (!(await afterReplySettled(SHUTDOWN_WAIT_MS)))
            log.warn({ message: 'Stopped with notices or pushes still being sent.' });
        await endPools();
    });
});
