import {
    createCryptoSession,
    CryptoError,
    RefusedError,
    SavedAccessError,
    type CryptoRequests,
    type CryptoResults,
} from '@hushos/crypto';
import { ordinaryFailure } from './ordinary-failure';

export type WorkerRequests = CryptoRequests;
export type WorkerResults = CryptoResults;
const session = createCryptoSession();
type Message = Parameters<typeof session.handle>[0];
/* Sent by the transport as a lock begins: handled at once, never queued (session.lockBegins). */
const LOCK_BEGINS = 'lockBegins';
self.onmessage = async (event: MessageEvent<Message>) => {
    if ((event.data as { operation: string }).operation === LOCK_BEGINS) {
        session.lockBegins();
        return;
    }
    const { id } = event.data;
    try {
        const result = await session.handle(event.data, {
            progress: (value) => self.postMessage({ id, progress: value }),
            // Its turn came: the page's timer for it starts now, never while it waited.
            started: () => self.postMessage({ id, started: true }),
        });
        self.postMessage({ id, result });
    } catch (error) {
        // A failed account operation (enrolment, unlock, a key rotation) leaves the
        // session in no state to trust, so it starts over. A Drive operation that
        // fails, such as a chunk read on a preview closed a moment earlier, is an
        // ordinary error for its caller and must not wipe the keys under everything
        // else that is running; so is a family's (a member list the server sent that
        // does not hold, a change refused), which the group session undoes itself. A
        // refusal changed nothing, so it keeps the session too.
        const kept = error instanceof RefusedError;
        // The saved unlock does not open with its device key: the client's cue to erase it.
        const invalid = error instanceof SavedAccessError;
        // The password itself is wrong (`wrongPassword`): the client may have another to try.
        const wrongPassword = (error as { wrongPassword?: unknown } | null)?.wrongPassword === true;
        // What the server served of a family is refused (`refusedChain`), not any other failure.
        const refusedChain = (error as { refusedChain?: unknown } | null)?.refusedChain === true;
        if (!kept && !ordinaryFailure(String(event.data.operation))) session.reset();
        self.postMessage({
            id,
            error:
                error instanceof CryptoError
                    ? error.message
                    : 'Something went wrong on this device. Please try again.',
            ...(kept ? { kept } : {}),
            ...(invalid ? { invalid } : {}),
            ...(wrongPassword ? { wrongPassword } : {}),
            ...(refusedChain ? { refusedChain } : {}),
        });
    }
};
