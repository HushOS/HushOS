/*
 * Settings' sections, each a page of its own under /app/settings, and where the pages they came
 * from (/app/account with its #devices and #two-step, in emails and notifications already sent)
 * lead now. The old addresses redirect in the browser: a fragment never reaches the server.
 */
export type SettingsPath =
    | '/app/settings'
    | '/app/settings/profile'
    | '/app/settings/security'
    | '/app/settings/devices'
    | '/app/settings/notifications'
    | '/app/settings/appearance'
    | '/app/settings/storage'
    | '/app/settings/about';

/* The section an old /app/account address was about, by its fragment (with or without its `#`). */
export function oldAccountAddress(hash: string): { to: SettingsPath; hash?: string } {
    const part = hash.replace(/^#/, '');
    if (part === 'devices') return { to: '/app/settings/devices' };
    if (part === 'two-step') return { to: '/app/settings/security', hash: 'two-step' };
    return { to: '/app/settings' };
}
