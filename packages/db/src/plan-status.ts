/*
 * Polar's statuses of a subscription that gives storage. `past_due` keeps it through the retry window; the
 * entitlement's own expiry bounds it. Without an import, so that who only asks this loads nothing of billing's.
 */
export const LIVE_STATUSES: ReadonlySet<string> = new Set(['active', 'trialing', 'past_due']);
