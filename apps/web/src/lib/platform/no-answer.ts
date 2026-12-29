import { isNetworkFailure } from '@/lib/platform/network';

/*
 * Whether a request came back without HushOS's own word on what was asked: no connection, one cut off
 * or timed out, a server in trouble (5xx) or asking for a rest (429), a proxy's page in place of an
 * answer. What was accepted last still stands then, and stays on screen. Everything else (not a
 * member, signed out, families switched off, a list that is refused) is an answer. Reads the error of
 * each client by its marks: groups (`GroupApiError`), Drive (`DriveApiError`) and accounts.
 */
export function noAnswer(error: unknown) {
    const { unanswered, answered, line, status, code, name, message } = (error ?? {}) as {
        unanswered?: unknown;
        /* The account client's: the words are HushOS's own (platform/api-client.ts). */
        answered?: unknown;
        line?: { unanswered?: boolean };
        status?: unknown;
        code?: unknown;
        name?: unknown;
        message?: unknown;
    };
    if (unanswered === true || line?.unanswered) return true;
    if (typeof status === 'number') {
        if (status === 0 || status === 408 || status === 429) return true;
        // 501 is the server's own: it doesn't offer this.
        if (status >= 500) return status !== 501;
        // A 4xx none of HushOS's routes gave: theirs carry a code, or the account client's mark, and
        // any 401 ends the session.
        const own = answered === true || (typeof code === 'string' && code !== 'unavailable');
        return status !== 401 && !own;
    }
    return (
        name === 'TimeoutError' ||
        (typeof message === 'string' &&
            (isNetworkFailure(message) ||
                /^(signal timed out|the operation timed out)/i.test(message)))
    );
}

/*
 * What went wrong in this browser's own storage, marked where that is called and nowhere else: it says
 * nothing of whatever was being checked. A function handed to the storage (a row's change, worked out
 * inside its transaction) speaks for itself: what it throws isn't the storage's.
 */
const ofThisDevice = new WeakSet<object>();
export function markOfThisDevice<T>(error: T): T {
    if (typeof error === 'object' && error !== null) ofThisDevice.add(error);
    return error;
}
export function onThisDevice<T extends object>(storage: T): T {
    const marked =
        (call: (...input: unknown[]) => unknown) =>
        (...input: unknown[]) => {
            const theirs = new Set<unknown>();
            const remember = (error: unknown): never => {
                theirs.add(error);
                throw error;
            };
            const mark = (error: unknown): never => {
                throw theirs.has(error) ? error : markOfThisDevice(error);
            };
            const given = input.map((part) =>
                typeof part === 'function'
                    ? (...args: unknown[]) => settle(() => part(...args) as unknown, remember)
                    : part,
            );
            return settle(() => call(...given), mark);
        };
    return Object.fromEntries(
        Object.entries(storage).map(([name, member]) => [
            name,
            typeof member === 'function' ? marked(member as never) : (member as unknown),
        ]),
    ) as T;
}
/* `failed` hears of a throw and of a rejection alike. */
function settle(work: () => unknown, failed: (error: unknown) => never) {
    try {
        const out = work();
        return out instanceof Promise ? out.catch(failed) : out;
    } catch (error) {
        return failed(error);
    }
}
/* A failure that says nothing of what was asked: no answer, or this browser's storage, as it is or as another's cause. */
export function saysNothing(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) return false;
    return noAnswer(error) || ofThisDevice.has(error) || saysNothing((error as Error).cause);
}

/*
 * For a query whose data must not outlast an answer against it (families switched off, not a member
 * any more). TanStack keeps the last data through every failure, so a refusal and then a dropped
 * connection would show it again: the app's cache drops it as the refusal arrives (`query-client.ts`),
 * and only what got no answer is asked once more, so nothing asked after a refusal stands in for it.
 */
export const goesWhenRefused = {
    meta: { goesWhenRefused: true },
    retry: (failures: number, error: Error) => failures < 1 && noAnswer(error),
};
/* Such a query failed and holds nothing: never answered, or refused. A try without an answer leaves what is held. */
export const unreadable = (query: { isError: boolean; data: unknown }) =>
    query.isError && query.data === undefined;
/* Whether the server has said nothing yet, for or against: only until then may this device's copy speak. */
export const neverAnswered = (query: { dataUpdatedAt: number }) => query.dataUpdatedAt === 0;
