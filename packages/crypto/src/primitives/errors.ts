// Only these messages cross the worker boundary; anything else is replaced.
export class CryptoError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CryptoError';
    }
}

/*
 * Marks an error that says the password itself is wrong: found here, by the exchange's own check,
 * whatever its words. The client's second try (packages/auth/src/typed-password.ts) goes by it.
 */
export const wrongPassword = <E extends CryptoError>(error: E) =>
    Object.assign(error, { wrongPassword: true as const });

/*
 * Marks an error that refuses a family's member list as it was served: another history than this
 * device checked, an older one, or one that doesn't verify. Marked where the list is judged, whatever
 * the words, so nothing else that goes wrong there passes for one (a lock, a mark that can't be read).
 */
export const refusedChain = <E extends CryptoError>(error: E) =>
    Object.assign(error, { refusedChain: true as const });

/*
 * An envelope that fails its authentication under the key it should open with: damaged, or sealed
 * with another key, or bytes its key opens to nonsense. Trying again changes nothing, unlike a key not held yet or a format not read.
 */
export class UnopenedError extends CryptoError {
    constructor(
        message: string,
        /* The version of a file it is, where a file's versions are opened together. */
        readonly versionId?: string,
    ) {
        super(message);
        this.name = 'UnopenedError';
    }
}

/*
 * The file is stored in a way only a later version of HushOS knows. Nothing was found out about it: never written down
 * as a file that is damaged, missing or not whole.
 */
export class UnknownSuiteError extends CryptoError {
    constructor() {
        super('Update HushOS to open this file.');
        this.name = 'UnknownSuiteError';
    }
}

/*
 * A request refused before anything in the session changed, such as older
 * keys served than the ones open: the session is as it was, so neither the
 * worker nor the client has reason to start over or lock.
 */
export class RefusedError extends CryptoError {
    constructor(message: string) {
        super(message);
        this.name = 'RefusedError';
    }
}

/*
 * The saved unlock and the device key given for it do not open (a wrong key, a changed or
 * unsupported bundle). The one restore failure that is a verdict on the saved device access:
 * the client erases it for this, and keeps it through anything else (a lock, a page left).
 */
export class SavedAccessError extends CryptoError {
    constructor(message: string) {
        super(message);
        this.name = 'SavedAccessError';
    }
}
