import { LATER_KIND } from '@hushos/crypto/protocol';
import { saysNothing } from '@/lib/platform/no-answer';
import { isNotMember } from './api';

/* Marked in the worker where what was served is judged (`refusedChain`, group-trust.ts), never by its words. */
export const saysRefused = (error: unknown) =>
    (error as { refusedChain?: unknown } | null)?.refusedChain === true;

/*
 * What the server served of a family is not the history this device checked (an older member list,
 * another one, one that doesn't verify), as the worker says once every attempt is through. Told
 * apart from a check that got no answer: a refused family shows nothing until one is accepted.
 */
export class FamilyRefusedError extends Error {
    override name = 'FamilyRefusedError';
    constructor(cause: unknown) {
        super(cause instanceof Error ? cause.message : String(cause), { cause });
    }
}

/* Refused because this page is older than what signed it: only an update opens the family again. */
export const needsUpdate = (error: unknown) =>
    error instanceof FamilyRefusedError && error.message === LATER_KIND;

/* A refusal, a guard of another history included. */
export const isFamilyRefused = (error: unknown) =>
    error instanceof FamilyRefusedError ||
    (error instanceof Error && error.name === 'GuardConflictError');

/*
 * The server said this account isn't in the family, and what this device keeps of it couldn't all be
 * let go of yet (sync.ts wiped): the family is over all the same.
 */
export class FamilyEndedError extends Error {
    override name = 'FamilyEndedError';
    constructor(cause: unknown) {
        super(cause instanceof Error ? cause.message : String(cause), { cause });
    }
}
const isFamilyEnded = (error: unknown) => error instanceof FamilyEndedError || isNotMember(error);

/*
 * A check that threw. It closes the family here, whatever it was: what was served didn't hold, or it
 * can't be told that it did. Except `unanswered`, which says nothing of the family (`saysNothing`): no
 * answer, or this browser's own storage, before there was one. What was accepted last still stands
 * then. A refusal and an end come first: a storage that fails while an end is being cleared up is an
 * end all the same. `cause` is the error itself, for its words (copy.ts errorCopy).
 */
export type FailedSync = {
    status: 'failed';
    error: string;
    cause?: unknown;
    unanswered?: true;
};
export const failedSync = (error: unknown): FailedSync => ({
    status: 'failed',
    error: error instanceof Error ? error.message : 'Please try again.',
    cause: error,
    ...(!isFamilyRefused(error) &&
        !isFamilyEnded(error) &&
        saysNothing(error) && { unanswered: true }),
});
/* Whether a check's failure is an answer all the same, which closes the family here. */
export const closesFamily = ({ unanswered }: FailedSync) => !unanswered;
