import { sanitizeFailure } from '@hushos/logging';

/*
 * Failures in a row, each of another object, after which a run ends: the store is away or refuses
 * everything, and the queue's own waiting serves it better than asking for every object there is. Those
 * that failed come last in the next run, so a few bad ones never keep it from the others.
 */
export const GIVE_UP_AFTER = 5;

export type Failures = {
    failed: number;
    gaveUp: boolean;
    failures: { object: string; error: string }[];
};

/* What a run says of a failure. True when it is one too many. */
export function failing(counts: Failures) {
    let inARow = 0;
    return {
        went: () => void (inARow = 0),
        failed(object: string, error: unknown) {
            counts.failed++;
            if (counts.failures.length < 5) counts.failures.push({ object, error: said(error) });
            if (++inARow >= GIVE_UP_AFTER) counts.gaveUp = true;
            return inARow >= GIVE_UP_AFTER;
        },
    };
}

/* What a store answered, for the event. Of a failed query only its class and code: its message holds the keys. */
export function said(error: unknown) {
    if (!(error instanceof Error)) return String(error);
    if (!('params' in error)) return `${error.name}: ${error.message}`;
    const failure = sanitizeFailure(error);
    return [failure?.kind, failure?.cause?.code].filter(Boolean).join(', ');
}
