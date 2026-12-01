import { createEnv } from '@t3-oss/env-core';
import { z } from 'zod';

/*
 * IndexNow (docs/self-hosting.md, Search engines). Both the web app, which serves the key at
 * /<key>.txt, and the worker, whose release job tells the IndexNow engines about the sitemap,
 * read it, so it lives apart from the web app's settings. Unset, nothing is ever sent to a
 * search engine and no key file exists.
 */
export const indexnowEnv = createEnv({
    server: {
        // IndexNow's own rule: 8 to 128 letters, digits or dashes.
        INDEXNOW_KEY: z
            .string()
            .regex(/^[A-Za-z0-9-]{8,128}$/)
            .optional(),
        // The public origin whose pages are announced; the worker may run without it.
        APP_ORIGIN: z
            .url()
            .transform((value) => new URL(value).origin)
            .optional(),
    },
    runtimeEnv: process.env,
    emptyStringAsUndefined: true,
});
