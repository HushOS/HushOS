import type { Switches } from './identity-v3';

/* Read by the typecheck alone, which fails if the pair that must not be is ever allowed, or one that may be isn't. */
export const pairs: Switches[] = [
    { identity: false, files: false },
    { identity: false, files: true },
    { identity: true, files: true },
    // @ts-expect-error: accounts on version 3 keys whose every upload is refused.
    { identity: true, files: false },
];
