import { afterReplySettled } from '@hushos/auth/after-reply';
import { endPools } from '@hushos/db';
import { log } from '@hushos/logging';
import { definePlugin } from 'nitro';

/*
 * Notices and pushes a request left running get a few seconds to end before the pools close
 * under them. They follow the requests, which get SERVER_SHUTDOWN_TIMEOUT (5 seconds unless set):
 * the container's stop grace must be longer than the two together.
 */
const SHUTDOWN_WAIT_MS = 5_000;
/*
 * The process ends by itself once nothing is open. Should something be left open all the same, or
 * a pool wait for a database that no longer answers, it is ended here, or it would sit until the
 * container is killed: every deploy waited for that when two modules meant for the browser each
 * opened a BroadcastChannel (scripts/check-server-stops.ts).
 */
const EXIT_WAIT_MS = 2_000;

export default definePlugin((nitroApp) => {
    nitroApp.hooks.hook('close', async () => {
        if (!(await afterReplySettled(SHUTDOWN_WAIT_MS)))
            log.warn({ message: 'Stopped with notices or pushes still being sent.' });
        // From here on: the requests are answered and the notices had their time. Before the pools,
        // which wait for every query still running.
        if (process.env.NODE_ENV === 'production')
            setTimeout(() => {
                log.warn({ message: 'Something kept the server running after it closed.' });
                process.exit(0);
            }, EXIT_WAIT_MS).unref();
        await endPools();
    });
});
