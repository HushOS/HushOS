import { indexnowEnv } from '@hushos/env/indexnow';
import { createFileRoute } from '@tanstack/react-router';

/*
 * The IndexNow key file, at /<key>.txt as IndexNow asks, so only the operator and the
 * search engines know where it is: anyone who could read it could announce this site's
 * pages in its name. Every other name (and every name without INDEXNOW_KEY) is a 404, the
 * same as any missing page. The named files at the root (robots.txt, llms.txt) are routes
 * of their own and win over this one.
 */
export const Route = createFileRoute('/{$key}.txt')({
    server: {
        handlers: {
            GET: ({ params }) => {
                const key = indexnowEnv.INDEXNOW_KEY;
                if (!key || params.key !== key) return new Response('Not found', { status: 404 });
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
