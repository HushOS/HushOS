import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { authRepository, serverHashKey } from '@hushos/db';
import { log as serverLog, sanitizeFailure } from '@hushos/logging';
import { clientNetwork } from './client-network';
import { hash } from './internal';
import { ENROLLMENT_SECONDS } from './tokens';

/*
 * The six-digit code a sign-up's email carries beside its link
 * (docs/opaque-auth-design.md, "The sign-up code"). Six digits are guessable, so a code is
 * worth something only together with the handle the asking tab or app was given, is kept only as an
 * HMAC under a key the database never holds, and can be tried a few times. Every budget here
 * stops codes and never links.
 */

const DAY = 24 * 60 * 60_000;

/* Wrong codes for one emailed code. The next one needs a new email. */
export const SIGNUP_CODE_TRIES = 5;
/* Wrong codes for one email address in a day, whoever types them: 1 in 100,000 for a chosen address. */
export const SIGNUP_CODE_WRONG_PER_EMAIL = 10;
/* Wrong codes from one client in a day (client-network.ts): one can't spend the server's budget. */
export const SIGNUP_CODE_WRONG_PER_CLIENT = 20;
/*
 * Wrong codes on the whole server in a day. This is the number that bounds guessing spread
 * over many addresses and many clients: N wrong codes a day give a guesser N chances in a
 * million a day of taking some address, so 300 is about one success in nine years of it, and
 * 3,000 would be one in eleven months.
 *
 * Honest typos count too. If one sign-up in ten types one wrong code, 300 is reached at about
 * 3,000 sign-ups a day; from there on people are asked to open the link instead until the day
 * is over, and the log says so once (`warnPaused`). Raise it when real sign-ups come near
 * that, knowing the odds above rise with it.
 */
export const SIGNUP_CODE_WRONG_PER_SERVER = 300;

/* expiry (8 bytes), random (16), HMAC-SHA-256 (32): 56 bytes, Base64url. */
export const SIGNUP_HANDLE_PATTERN = /^[A-Za-z0-9_-]{75}$/;
export const SIGNUP_CODE_PATTERN = /^[0-9]{6}$/;

const mac = (value: unknown[]) =>
    createHmac('sha256', serverHashKey()).update(JSON.stringify(value)).digest();
const handleMac = (expiry: number, random: Buffer, email: string) =>
    mac(['hushos/signup-code/handle', 1, expiry, random.toString('base64url'), email]);

/*
 * The handle for the tab or app that asked. It carries its own expiry and is made the same way when
 * the address already has an account and nothing is stored, so holding one says nothing.
 */
function makeHandle(email: string, expiresAt: Date) {
    const expiry = expiresAt.getTime();
    const random = randomBytes(16);
    const head = Buffer.alloc(8);
    head.writeBigUInt64BE(BigInt(expiry));
    return Buffer.concat([head, random, handleMac(expiry, random, email)]).toString('base64url');
}

/*
 * What a handle says, or null for one this server did not make for this address: made up, for
 * another address, or made by a process with another key. Only the one spelling of its bytes
 * is taken: the last character has two bits to spare, and each other spelling would otherwise
 * be a handle with tries of its own.
 */
export function readHandle(handle: string, email: string) {
    if (!SIGNUP_HANDLE_PATTERN.test(handle)) return null;
    const bytes = Buffer.from(handle, 'base64url');
    if (bytes.length !== 56 || bytes.toString('base64url') !== handle) return null;
    const expiry = Number(bytes.readBigUInt64BE(0));
    const random = bytes.subarray(8, 24);
    if (!timingSafeEqual(bytes.subarray(24), handleMac(expiry, random, email))) return null;
    return { handleHash: hash(handle), expired: expiry <= Date.now() };
}

/* What the row keeps of a code: bound to its handle and address, so it fits no other row. */
export function hashCode(handleHash: Buffer, email: string, code: string) {
    return mac(['hushos/signup-code/code', 1, handleHash.toString('base64url'), email, code]);
}

/* A new code and its handle, good for as long as the link they are emailed beside. */
export function makeSignupCode(email: string) {
    const expiresAt = new Date(Date.now() + ENROLLMENT_SECONDS * 1000);
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const handle = makeHandle(email, expiresAt);
    const codeHandleHash = hash(handle);
    return {
        code,
        handle,
        expiresAt,
        stored: { codeHandleHash, codeHash: hashCode(codeHandleHash, email, code) },
    };
}

const perEmail = (email: string) => hash(`auth:signup-code:email:${email}`);
const perClient = (address: string) => hash(`auth:signup-code:client:${clientNetwork(address)}`);
const PER_SERVER = hash('auth:signup-code:server');
const tries = (handleHash: Buffer) => hash(`auth:signup-code:tries:${handleHash.toString('hex')}`);

/*
 * Once for each day's budget, whichever request notices first: named by when that budget ends,
 * so the next one's warning is never held back by this one's. Counts only: no address, no code.
 */
async function warnPaused() {
    const until = (await authRepository.rateLimitEndsAt(PER_SERVER))?.getTime();
    const logged = hash(`auth:signup-code:paused-logged:${until}`);
    if (!(await authRepository.consumeRateLimit(logged, 1, DAY))) return;
    serverLog.warn({
        message:
            `Sign-up codes are paused for up to a day: this server counted ${SIGNUP_CODE_WRONG_PER_SERVER} wrong codes within one. ` +
            'People can still sign up with the link in their email; nothing needs restarting. ' +
            'If someone is guessing, find who sends most of the POST /api/auth/register/code requests in your proxy’s log and block them there. ' +
            'If these are ordinary typos from many real sign-ups, raise SIGNUP_CODE_WRONG_PER_SERVER in packages/auth/src/signup-code.ts, which says what that costs.',
    });
}

/*
 * Whether an email sent now should carry a code. Not while a budget it would be tried against
 * is spent: the person would type it and be refused. Asked the same way whether or not the
 * address has an account.
 */
export async function codesOpen(email: string, address: string) {
    if (!(await authRepository.rateLimitHasRoom(PER_SERVER, SIGNUP_CODE_WRONG_PER_SERVER))) {
        await warnPaused();
        return false;
    }
    return (
        (await authRepository.rateLimitHasRoom(perClient(address), SIGNUP_CODE_WRONG_PER_CLIENT)) &&
        (await authRepository.rateLimitHasRoom(perEmail(email), SIGNUP_CODE_WRONG_PER_EMAIL))
    );
}

/*
 * Twice as long as a handle lives. It starts at the first try, by the clock of the server that
 * took it; the handle's expiry is by the clock of the one that made it. Were the two equal, a
 * server behind the other would start the tries over while the handle still worked.
 */
const TRIES_WINDOW = 2 * ENROLLMENT_SECONDS * 1000;

/* The budgets other people's codes share, in the order they are taken: the server's last. */
const shared = (email: string, address: string) =>
    [
        [perClient(address), SIGNUP_CODE_WRONG_PER_CLIENT],
        [perEmail(email), SIGNUP_CODE_WRONG_PER_EMAIL],
        [PER_SERVER, SIGNUP_CODE_WRONG_PER_SERVER],
    ] as const;

/* A use of a shared budget, and the window it was taken in: given back in that one or not at all. */
type Taken = { bucket: Buffer; window: Date };

/*
 * Takes one try from every budget, before the code is looked at, so guesses sent at the same
 * moment can't share one. It stops at the first shared budget that is spent, leaves that one as
 * it is and gives back those before it: only a wrong code that was looked at stays counted. The
 * emailed code's own try is not given back. Returns what it took, for `giveBack`.
 */
export async function takeTry(handleHash: Buffer, email: string, address: string) {
    if (
        !(await authRepository.consumeRateLimit(tries(handleHash), SIGNUP_CODE_TRIES, TRIES_WINDOW))
    )
        return 'over' as const;
    const taken: Taken[] = [];
    for (const [bucket, limit] of shared(email, address)) {
        const window = await authRepository.reserveRateLimit(bucket, limit, DAY);
        if (window) {
            taken.push({ bucket, window });
            continue;
        }
        await giveBack(taken);
        if (bucket === PER_SERVER) await warnPaused();
        return 'limited' as const;
    }
    return taken;
}

/* Whether the emailed code can be tried again. */
export function triesLeft(handleHash: Buffer) {
    return authRepository.rateLimitHasRoom(tries(handleHash), SIGNUP_CODE_TRIES);
}

/*
 * The code was not wrong, or was not looked at: the shared budgets count wrong ones only. The
 * answer is settled by now, a right code spent and its address verified, so a failure here
 * is the operator's to see and never the person's: that budget then counts one use too many
 * until its day is over.
 */
export async function giveBack(taken: readonly Taken[]) {
    for (const { bucket, window } of taken)
        try {
            await authRepository.releaseRateLimit(bucket, window);
        } catch (error) {
            serverLog.warn({
                message:
                    'A sign-up code that was not wrong could not be taken off the count of wrong ones.',
                failure: sanitizeFailure(error),
            });
        }
}
