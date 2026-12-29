import { authEnv } from './auth';
import { billingEnv, validateBillingProvider } from './billing';
import { dbEnv } from './db';
import { emailEnv, validateEmailAdapter } from './email';
import { groupsEnv } from './groups';
import { storageEnv } from './storage';
import { versionsEnv } from './versions';

export function validateServerEnv() {
    validateEmailAdapter();
    validateBillingProvider();
    // A key change without past keys seals every version of a file again, which many of them would stop.
    if (versionsEnv.DRIVE_KEEP_VERSIONS_ENABLED && !storageEnv.DRIVE_PAST_KEYS_ENABLED)
        throw new Error(
            'DRIVE_KEEP_VERSIONS_ENABLED needs DRIVE_PAST_KEYS_ENABLED. Turn that on first.',
        );
    return {
        ...dbEnv,
        ...authEnv,
        ...emailEnv,
        ...billingEnv,
        ...storageEnv,
        ...versionsEnv,
        ...groupsEnv,
    };
}
