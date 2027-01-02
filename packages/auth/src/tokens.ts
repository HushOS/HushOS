/*
 * Shared between the domain (`server.ts`) and the HTTP edge (`http.ts`): what a
 * token looks like, how long each kind lives, and how auth reports a failure.
 */

// Sessions slide: thirty days from the last request, never more than ninety from sign-in. A
// week was a bank's length, not a drive's: a phone left a week went back to the password, and
// one used every day did anyway at thirty.
export const SESSION_IDLE_SECONDS = 30 * 24 * 60 * 60;
export const SESSION_MAX_SECONDS = 90 * 24 * 60 * 60;
export const ENROLLMENT_SECONDS = 30 * 60;
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type TokenKind = 'session' | 'enrollment';

/*
 * A refusal a client may act on by its code rather than its words: `current`
 * (the device asking is the one named; sign out instead), `registered` (the
 * device already described itself). Approval will add `busy` and `policy`.
 *
 * Two-step sign-in (docs/two-step-design.md 4):
 * - `update-required`: the account asks for a second step and this client cannot answer one;
 * - `two-step`: the action needs the step and came without it, or the step was turned on meanwhile;
 * - `step-wrong`: the answer was wrong, and the token still has answers left;
 * - `step-expired`: the token is over (five wrong answers, five minutes, or used): start again;
 * - `step-frozen`: the authenticator app is paused for this sign-in; use another method;
 * - `step-limited`: too many wrong codes in 15 minutes; the recovery phrase still works;
 * - `step-unavailable`: the server cannot check this method right now (a row under a key it
 *   no longer has); nothing was counted or changed, and the recovery phrase still works;
 * - `step-method`: this method can't be counted on again (a backup code, another device), and
 *   the check asks for one that can; nothing was spent;
 * - `setup-required`: the account has no recovery key yet, so the step cannot be turned on:
 *   finish account setup first;
 * - `identity-version`: this server doesn't take version 3 keys: begin with version 2 ones;
 * - `limit`: the account has as many passkeys and security keys as it may;
 * - `exists`: that passkey or security key is already on the account;
 * - `key-refused`: a key's registration did not verify, and its one answer is used up;
 * - `step-pending`: another device has not approved yet; nothing was looked at or counted;
 * - `device-limited`, `device-busy`, `device-unavailable`: another device cannot be asked
 *   now (the day's requests are spent; another sign-in's request is being answered; no device
 *   could approve);
 * - `device-choice`: turning the method on did not say which device is to approve;
 * - `device-mismatch`: what the asking device revealed is not what it committed to;
 * - `device-code`: the code typed to turn the method on is not the one the approving device shows;
 * - `code-wrong`: not the code that was emailed, and it can be tried again;
 * - `code-over`: that emailed code is used, out of time, or out of tries: send a new one;
 * - `code-limited`: too many wrong codes lately, here or on this server: use the link;
 * - `code-unavailable`: this server did not make the handle that came with the code (it
 *   restarted, or another one did, with no OPAQUE_SERVER_SETUP to share): use the link;
 * - `enrollment-changed`: the browser has since verified another address or email, in another
 *   tab, so what this page was about to finish is no longer this browser's to finish;
 * - `approval-over`, `approval-taken`, `approval-refused`: a request an approving device
 *   can no longer answer, one another device is answering, and a signature that did not verify;
 * - `files-waiting`: as Drive's code of that name (@hushos/drive/protocol), to an account's deletion.
 */
export type AuthErrorCode =
    | 'current'
    | 'registered'
    | 'key-in-use'
    | 'update-required'
    | 'unsupported'
    | 'two-step'
    | 'step-wrong'
    | 'step-expired'
    | 'step-frozen'
    | 'step-limited'
    | 'step-unavailable'
    | 'setup-required'
    | 'identity-version'
    | 'limit'
    | 'exists'
    | 'last-method'
    | 'step-method'
    | 'key-refused'
    | 'step-pending'
    | 'device-limited'
    | 'device-busy'
    | 'device-unavailable'
    | 'device-choice'
    | 'device-mismatch'
    | 'device-code'
    | 'code-wrong'
    | 'code-over'
    | 'code-limited'
    | 'code-unavailable'
    | 'enrollment-changed'
    | 'approval-over'
    | 'approval-taken'
    | 'approval-refused'
    | 'files-waiting';

export class AuthError extends Error {
    readonly code?: AuthErrorCode;
    constructor(
        message: string,
        readonly status: 400 | 401 | 403 | 404 | 409 | 426 | 429 | 501 | 503 = 400,
        options?: { cause?: unknown; code?: AuthErrorCode },
    ) {
        super(message, options);
        this.name = 'AuthError';
        this.code = options?.code;
    }
}
