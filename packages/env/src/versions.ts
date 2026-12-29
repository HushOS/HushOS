import { createEnv } from '@t3-oss/env-core';
import { z } from 'zod';

/*
 * A file keeps every version of the last 30 days, and then one a month for as long as its drive says
 * (docs/version-history-design.md 1), instead of one earlier version. Being built: leave it off. It needs
 * DRIVE_PAST_KEYS_ENABLED, or a key change couldn't carry that many (validateServerEnv). It decides which files
 * begin to keep more: one that does goes on by the new rule whatever this says, in the worker too, which isn't
 * told it.
 */
export const versionsEnv = createEnv({
    server: {
        DRIVE_KEEP_VERSIONS_ENABLED: z
            .enum(['true', 'false'])
            .default('false')
            .transform((value) => value === 'true'),
    },
    runtimeEnv: process.env,
    emptyStringAsUndefined: true,
});
