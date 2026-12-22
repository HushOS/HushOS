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

/* A refusal, a guard of another history included. */
export const isFamilyRefused = (error: unknown) =>
    error instanceof FamilyRefusedError ||
    (error instanceof Error && error.name === 'GuardConflictError');

/* A check that threw. `refused`: nothing of the family shows until one is accepted. */
export type FailedSync = { status: 'failed'; error: string; refused?: true };
export const failedSync = (error: unknown): FailedSync => ({
    status: 'failed',
    error: error instanceof Error ? error.message : 'Please try again.',
    ...(isFamilyRefused(error) ? { refused: true } : {}),
});
