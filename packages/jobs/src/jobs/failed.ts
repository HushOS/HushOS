import { sanitizeFailure, withoutMessage, type RequestLogger } from '@hushos/logging';

/*
 * A job's failure on its event, and what to throw for pg-boss, which retries the job and keeps what it
 * threw: the class and code of the error, never its message.
 */
export function failed(event: RequestLogger, error: unknown) {
    const bare = withoutMessage(error, 'The job failed.');
    event.error(bare);
    event.set({ failure: sanitizeFailure(error) });
    return bare;
}
