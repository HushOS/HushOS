import { appEnv } from '@hushos/env/app';
import { createFileRoute } from '@tanstack/react-router';

/*
 * The IndexNow key, for search engines to check that a submission came from this site
 * (server/plugins/indexnow.ts sends this path as the keyLocation). Without INDEXNOW_KEY
 * there is no key and nothing is submitted, so the path is a 404 like any other.
 */
export const Route = createFileRoute('/indexnow.txt')({
    server: {
        handlers: {
            GET: () => {
                const key = appEnv.INDEXNOW_KEY;
                if (!key) return new Response('Not found', { status: 404 });
                return new Response(key, {
                    headers: {
                        'Content-Type': 'text/plain; charset=utf-8',
                        'X-Content-Type-Options': 'nosniff',
                        'Cache-Control': 'public, max-age=3600',
                    },
                });
            },
        },
    },
});
