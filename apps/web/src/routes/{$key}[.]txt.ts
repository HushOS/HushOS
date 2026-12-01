import { indexnowEnv } from '@hushos/env/indexnow';
import { createFileRoute } from '@tanstack/react-router';
import { indexnowKeyFile } from '@/lib/site/indexnow';

/*
 * The IndexNow key file (lib/site/indexnow.ts). The named files at the root (robots.txt,
 * llms.txt) are routes of their own and win over this one.
 */
export const Route = createFileRoute('/{$key}.txt')({
    server: {
        handlers: {
            GET: ({ params }) => indexnowKeyFile(params.key, indexnowEnv.INDEXNOW_KEY),
        },
    },
});
