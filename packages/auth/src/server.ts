import type {
    SecurityAction,
    SecurityChallenge,
    SecurityUpdate,
    SecurityWorkspaceGrant,
    WorkspaceKeyEnvelope,
} from '@hushos/crypto';
import {
    encodeLink,
    type AnyIdentityEnvelope,
    type IdentityEnvelopeV3,
    type UpgradeLink,
} from '@hushos/crypto/identity-v3';
import { SIZES } from '@hushos/crypto/sizes';

/* Ed25519 then ML-DSA-65: a person's hybrid signature (docs/identity-pq-design.md). */
const HYBRID_SIGNATURE_BYTES = SIZES.identity[2].hybridSignature;
/* A succession's consent: the old identity's hybrid signature, then the new one's. */
const SUCCESSION_CONSENT_BYTES = SIZES.identity[2].successionConsent;
import { SETTINGS_MAX_BYTES, SETTINGS_PAD_STEP } from '@hushos/crypto/contacts';
import {
    verifyRecoveryReset,
    type RecoveryEnvelope,
    type RecoveryReset,
} from '@hushos/crypto/recovery';
import { authEnv } from '@hushos/env/auth';
import { identityV3 } from '@hushos/env/identity-v3';
import {
    accountKeysRepository,
    adminRepository,
    authRepository,
    billingRepository,
    groupsRepository,
    twoStepRepository,
    waitingRepository,
} from '@hushos/db';
import type { SignupIntent } from '@hushos/db/schema';
import {
    sendAccountNotice,
    sendSecurityNotice,
    sendShareEmail,
    sendVerificationEmail,
    type SecurityNoticeKind,
} from '@hushos/emails/server';
import { ready, server, client } from '@hushos/crypto/server';
import { SECURITY_CHANGE_IDENTITY_BYTES, SECURITY_CHANGE_REST_BYTES } from './limits';
import { afterReply, allEnded } from './after-reply';
import { readEmail } from './email';
import { notify } from './notifications';
import { owing, startLoginStep, withStep, type StepInput } from './two-step';
import { log as serverLog } from '@hushos/logging';
import { boundAttemptHolds, type BoundPurpose } from './bound-attempt';
import { hash, noticeWhen, randomToken, serverSetup } from './internal';
import { clientNetwork } from './client-network';
import {
    codesOpen,
    giveBack,
    hashCode,
    makeSignupCode,
    readHandle,
    SIGNUP_CODE_PATTERN,
    takeTry,
    triesLeft,
} from './signup-code';
import { envelopeFromStore, envelopeToStore, sealAfterSignIn, sealKeyId } from './account-key-seal';

import {
    ENVELOPE_VERSION,
    OPAQUE_IDENTIFIERS,
    OPAQUE_PROFILE_VERSION,
    type AccountKeyEnvelope,
} from '@hushos/crypto';

import {
    AuthError,
    ENROLLMENT_SECONDS,
    SESSION_IDLE_SECONDS,
    SESSION_MAX_SECONDS,
    TOKEN_PATTERN,
} from './tokens';

export { AuthError, type AuthErrorCode } from './tokens';
export { SECURITY_CHANGE_IDENTITY_BYTES, SECURITY_CHANGE_REST_BYTES } from './limits';

/*
 * The auth domain. Nothing here reads a request: callers hand in the session or
 * enrollment token they found (see `http.ts`) and get tokens back to store.
 */
export { EMAIL_ADDRESS_PATTERN } from './email';

function config() {
    return {
        origin: authEnv.APP_ORIGIN,
        serverSetupId: authEnv.OPAQUE_SERVER_SETUP_ID,
    };
}

export function normalizeEmail(email: string) {
    const normalized = readEmail(email);
    if (!normalized) throw new AuthError('Enter a valid email address.');
    return normalized;
}

function normalizeName(value: string) {
    const name = value.trim().normalize('NFC');
    if (Array.from(name).length < 1 || Array.from(name).length > 100)
        throw new AuthError('Use a name between 1 and 100 characters.');
    return name;
}

// Per-address first, so one client cannot exhaust everyone's budget; the global
// bucket is a circuit breaker for the whole instance, not the working limit.
export async function limitAuthMutation(address: string) {
    if (!(await authRepository.consumeRateLimit(hash(`auth:address:${address}`), 120, 60_000)))
        throw new AuthError('Too many requests. Please try again shortly.', 429);
    if (!(await authRepository.consumeRateLimit(hash('auth:global'), 6_000, 60_000)))
        throw new AuthError('Too many requests. Please try again shortly.', 429);
}

// Outbound mail is the expensive, abusable resource: bound it per client and per hour.
async function limitEmailSend(address: string) {
    if (
        !(await authRepository.consumeRateLimit(
            hash(`auth:email:address:${clientNetwork(address)}`),
            20,
            60 * 60_000,
        )) ||
        !(await authRepository.consumeRateLimit(hash('auth:email:global'), 600, 60 * 60_000))
    )
        throw new AuthError('Too many verification emails. Please try again later.', 429);
}

async function limitEmail(kind: 'register' | 'recover-email' | 'recover-start', email: string) {
    if (!(await authRepository.consumeRateLimit(hash(`auth:${kind}:${email}`), 3, 15 * 60_000)))
        throw new AuthError('Too many attempts. Please try again in 15 minutes.', 429);
}

/*
 * Password attempts are counted per email *and* client address, so a stranger who
 * knows your email cannot lock you out. Authenticated security actions count per
 * account instead: they already require a live session.
 */
async function limitPasswordAttempts(key: string) {
    if (!(await authRepository.consumeRateLimit(hash(key), 10, 15 * 60_000)))
        throw new AuthError('Too many attempts. Please try again in 15 minutes.', 429);
}

/*
 * A signed-in session proving the password again (removing devices, showing the recovery
 * phrase, a security change, deleting the account) is limited per session first, so another session on the account,
 * an intruder's, can spend only its own ten and never starve the owner's; the account's
 * ceiling of thirty only bounds guessing across sessions, which needs the password to open.
 * Starts that never finish are counted: a wrong password fails on the device, so the server
 * sees only those, and past five in an hour the account's email hears of it.
 */
const UNFINISHED_LIMIT = 5;
const UNFINISHED_MS = 60 * 60_000;
const unfinishedBucket = (userId: string) => hash(`auth:security:unfinished:${userId}`);
/* How long a started password proof can be finished. */
const PASSWORD_ATTEMPT_MS = 5 * 60_000;

/*
 * Takes a start that finished off the count, in the hour it was counted in. One that began before
 * the present hour did is on no count any more: the present one holds others' tries.
 *
 * `startedAt` is one moment, taken before the start is counted: the count goes by it, and the
 * attempt keeps it (`startLogin`). So an hour the start opened begins at it exactly, and one that
 * somebody opens after the start was counted begins later, whichever server's clock it goes by:
 * the hour the start is in has to end first. One case is left: somebody opens an hour between that
 * moment and the count. The start is in it and is not taken off, so the notice comes a try early,
 * never late.
 */
async function finishedStart(userId: string, startedAt: number) {
    const bucket = unfinishedBucket(userId);
    const window = await authRepository.rateLimitEndsAt(bucket);
    if (window && window.getTime() - UNFINISHED_MS <= startedAt)
        await authRepository.releaseRateLimit(bucket, window);
}

async function limitBoundAttempts(
    binding: { userId: string; sessionTokenHash: Buffer },
    startedAt: Date,
) {
    const tooMany = () => new AuthError('Too many attempts. Please try again in 15 minutes.', 429);
    if (
        !(await authRepository.consumeRateLimit(
            hash(`auth:security:session:${binding.sessionTokenHash.toString('hex')}`),
            10,
            15 * 60_000,
        ))
    )
        throw tooMany();
    if (
        !(await authRepository.consumeRateLimit(
            hash(`auth:security:${binding.userId}`),
            30,
            15 * 60_000,
        ))
    )
        throw tooMany();
    const withinUnfinished = await authRepository.consumeRateLimit(
        unfinishedBucket(binding.userId),
        UNFINISHED_LIMIT,
        UNFINISHED_MS,
        undefined,
        startedAt,
    );
    // Once per hour at most, however long the guessing goes on.
    if (
        !withinUnfinished &&
        (await authRepository.consumeRateLimit(
            hash(`auth:security:unfinished-noticed:${binding.userId}`),
            1,
            60 * 60_000,
        ))
    )
        afterReply(notifyDevices(binding.userId, 'password-attempts'));
}

/*
 * Consumes a password proof a signed-in session made (`boundAttemptHolds` has every check)
 * and throws `failure` unless it holds. A proof that holds takes its start off the
 * unfinished count. Answers the seal key's id the start kept
 * (account-key-seal.ts); of its callers only the password change stores a key and uses it.
 */
export async function consumeBoundAttempt(
    purpose: BoundPurpose,
    user: { id: string; credentialVersion: number },
    sessionToken: string,
    proof: { attemptToken: string; finishLoginRequest: string },
    failure: () => AuthError,
) {
    if (!TOKEN_PATTERN.test(proof.attemptToken)) throw failure();
    const attempt = await authRepository.consumeLoginAttempt(hash(proof.attemptToken));
    const holds = await boundAttemptHolds(
        attempt,
        {
            purpose,
            userId: user.id,
            credentialVersion: user.credentialVersion,
            sessionTokenHash: hash(sessionToken),
        },
        proof.finishLoginRequest,
    );
    if (!attempt || !holds) throw failure();
    await finishedStart(user.id, attempt.expiresAt.getTime() - PASSWORD_ATTEMPT_MS);
    return attempt.sealKeyId;
}

const INTENT_VALUE = /^[A-Za-z0-9_-]{1,64}$/;
function normalizeIntent(intent: SignupIntent | undefined) {
    if (!intent) return undefined;
    const clean: SignupIntent = {};
    for (const key of ['plan', 'referral', 'source'] as const) {
        const value = intent[key];
        if (typeof value === 'string' && INTENT_VALUE.test(value)) clean[key] = value;
    }
    // Only with a plan to price: a currency on its own means nothing.
    if (clean.plan && typeof intent.currency === 'string' && /^[a-z]{3}$/.test(intent.currency))
        clean.currency = intent.currency;
    // As is a count of people; the plan's own limits are checked where it is read and at checkout.
    if (
        clean.plan &&
        Number.isInteger(intent.people) &&
        intent.people! >= 1 &&
        intent.people! <= 10_000
    )
        clean.people = intent.people;
    return Object.keys(clean).length ? clean : undefined;
}

export async function requestRegistrationEmail(
    email: string,
    purpose: 'register' | 'recover' = 'register',
    address = 'unknown',
    intent?: SignupIntent,
    /*
     * Asked for by the phone apps' own sign-up: its link carries ?app=1, the only sign-up link the
     * apps claim (app-links.server.ts). A web sign-up's link stays in the browser even on a phone
     * with an app installed that can't finish it there.
     *
     * `code`: asked for by a page or an app that can take the code where it asked. The email then
     * has one beside the link, and the answer a handle to use it with (signup-code.ts). Without it,
     * as older pages and every phone app up to 1.15.1 ask, the email has the link alone, and always
     * will: they have nowhere to type a code.
     */
    { app = false, code: wantsCode = false }: { app?: boolean; code?: boolean } = {},
): Promise<{ message: string; handle?: string }> {
    const normalizedEmail = normalizeEmail(email);
    await limitEmailSend(address);
    await limitEmail(purpose === 'recover' ? 'recover-email' : 'register', normalizedEmail);
    // Decided before anything is looked up, and answered alike whoever has an account.
    const signup =
        purpose === 'register' && wantsCode && (await codesOpen(normalizedEmail, address))
            ? makeSignupCode(normalizedEmail)
            : null;
    const sent = {
        message: 'Check your inbox for a verification link.',
        ...(signup ? { handle: signup.handle } : {}),
    };
    const failed = (error: unknown) =>
        new AuthError('Could not send the verification email. Please try again shortly.', 503, {
            cause: error,
        });
    /*
     * Sign-up for an address that has an account, or recovery for one that has none, could
     * only fail at the end, after a password was chosen. The address hears where to go
     * instead, with no link to verify, and nothing is stored. The answer, the limits above and
     * the one email are the same either way, so the form can't be asked who has an account.
     */
    const exists = await authRepository.accountExists(normalizedEmail);
    if (exists !== (purpose === 'recover')) {
        try {
            await sendAccountNotice(normalizedEmail, {
                kind: exists ? 'exists' : 'none',
                when: noticeWhen(),
                appUrl: config().origin,
            });
        } catch (error) {
            throw failed(error);
        }
        return sent;
    }
    const token = randomToken();
    await authRepository.createEnrollment({
        purpose,
        email: normalizedEmail,
        normalizedEmail,
        verificationTokenHash: hash(token),
        ...signup?.stored,
        expiresAt: signup?.expiresAt ?? new Date(Date.now() + ENROLLMENT_SECONDS * 1000),
        intent: purpose === 'register' ? normalizeIntent(intent) : undefined,
    });
    try {
        // The fragment is never sent in an HTTP request or recorded in access logs.
        await sendVerificationEmail(
            normalizedEmail,
            `${config().origin}/${purpose === 'register' ? 'register' : 'recover'}/complete${purpose === 'register' && app ? '?app=1' : ''}#verify=${token}`,
            purpose,
            signup?.code,
        );
    } catch (error) {
        await authRepository.removeEnrollment(hash(token));
        throw failed(error);
    }
    return sent;
}

export async function verifyEmail(token: string) {
    // Clients read "expired" in this sentence, here and below, to say the link is over: keep it.
    if (!TOKEN_PATTERN.test(token)) throw new AuthError('This link has expired. Send a new one.');
    const enrollmentToken = randomToken();
    const enrollment = await authRepository.verifyEnrollment(
        hash(token),
        hash(enrollmentToken),
        new Date(Date.now() + ENROLLMENT_SECONDS * 1000),
    );
    if (!enrollment) throw new AuthError('This link has expired. Send a new one.');
    return { enrollment, enrollmentToken };
}

/*
 * The code from a sign-up's email, typed in the tab or app that asked for it (signup-code.ts). Nothing
 * is counted until the handle proves an email was sent for it, so nobody spends a budget with
 * made-up ones. Every refusal reads the same for an address that has an account, for which no
 * code exists.
 */
export async function verifySignupCode(
    input: { email: string; handle: string; code: string },
    address = 'unknown',
    /* The enrollment token the browser came with, if it has one. */
    held: string | null = null,
) {
    const email = normalizeEmail(input.email);
    if (!SIGNUP_CODE_PATTERN.test(input.code))
        throw new AuthError('Enter the six digits from the email.', 400);
    const handle = readHandle(input.handle, email);
    if (!handle)
        throw new AuthError(
            'Codes don’t work right now. Open the link in the email instead.',
            409,
            {
                code: 'code-unavailable',
            },
        );
    const over = () =>
        new AuthError('This code no longer works. Send a new one, or open the link.', 409, {
            code: 'code-over',
        });
    /*
     * Over for good, unless this very code is what the browser already verified: a duplicated
     * tab, or a page back from the browser's cache, then goes on with it. Told by the handle,
     * not by the address: an older sign-up for the same one is another sign-up. Its link opened
     * here is not its code used (`codeHash` is still there). No new token: the browser has one.
     */
    const usedHere = async () => {
        const enrollment =
            held && TOKEN_PATTERN.test(held)
                ? await authRepository.getEnrollment(hash(held))
                : null;
        if (enrollment?.codeHash !== null || !enrollment.codeHandleHash?.equals(handle.handleHash))
            throw over();
        const { id, purpose } = enrollment;
        return { enrollment: { id, email: enrollment.email, purpose }, enrollmentToken: null };
    };
    if (handle.expired) return usedHere();
    const taken = await takeTry(handle.handleHash, email, address);
    if (taken === 'over') return usedHere();
    if (taken === 'limited')
        throw new AuthError('Too many wrong codes. Open the link in the email instead.', 429, {
            code: 'code-limited',
        });
    const enrollmentToken = randomToken();
    const result = await authRepository.verifyEnrollmentCode({
        codeHandleHash: handle.handleHash,
        codeHash: hashCode(handle.handleHash, email, input.code),
        enrollmentTokenHash: hash(enrollmentToken),
        expiresAt: new Date(Date.now() + ENROLLMENT_SECONDS * 1000),
    });
    if (result.status === 'wrong')
        throw (await triesLeft(handle.handleHash))
            ? new AuthError('That isn’t the code. Check the newest email.', 400, {
                  code: 'code-wrong',
              })
            : over();
    await giveBack(taken);
    if (result.status === 'used') return usedHere();
    return { enrollment: result.enrollment, enrollmentToken };
}

/* The verified enrollment behind a token, if it exists and serves the given purpose. */
export async function getEnrollment(
    enrollmentToken: string | null,
    purpose: 'register' | 'recover' = 'register',
) {
    if (!enrollmentToken || !TOKEN_PATTERN.test(enrollmentToken)) return null;
    const enrollment = await authRepository.getEnrollment(hash(enrollmentToken));
    return enrollment?.purpose === purpose
        ? { id: enrollment.id, email: enrollment.email, profileVersion: OPAQUE_PROFILE_VERSION }
        : null;
}

/*
 * `named`: the enrollment the page asking was opened for. A browser has one enrollment cookie for
 * all its tabs, so a second address verified in another tab replaces the first one's, and the
 * first tab would make the account for an address it does not show, or try one account's recovery
 * phrase on another's. It is refused before anything it sent is looked at. The phone apps, and pages from before this, name none: a phone holds its
 * enrollment's own token and sends no other.
 */
async function requireEnrollment(
    enrollmentToken: string | null,
    purpose: 'register' | 'recover',
    message: string,
    named?: string,
) {
    const enrollment =
        enrollmentToken && TOKEN_PATTERN.test(enrollmentToken)
            ? await authRepository.getEnrollment(hash(enrollmentToken))
            : null;
    if (!enrollmentToken || !enrollment) throw new AuthError(message, 401);
    // Before its purpose: a sign-up verified elsewhere ends a reset's page as another reset does.
    if (named !== undefined && named !== enrollment.id)
        throw new AuthError(
            `This ${purpose === 'register' ? 'sign-up' : 'password reset'} was continued in another tab. Start again here.`,
            409,
            { code: 'enrollment-changed' },
        );
    if (enrollment.purpose !== purpose) throw new AuthError(message, 401);
    return { enrollment, token: enrollmentToken };
}

export async function startRegistration(
    enrollmentToken: string | null,
    registrationRequest: string,
    enrollmentId?: string,
) {
    const { enrollment } = await requireEnrollment(
        enrollmentToken,
        'register',
        'Verify your email before creating an account.',
        enrollmentId,
    );
    await ready;
    const setup = await serverSetup();
    let response;
    try {
        response = server.createRegistrationResponse({
            serverSetup: setup,
            userIdentifier: enrollment.id,
            registrationRequest,
        });
    } catch {
        throw new AuthError('Could not start registration. Please try again.');
    }
    await authRepository.noteRegistrationStart(enrollment.id, await sealKeyId());
    return { ...response, userId: enrollment.id, profileVersion: OPAQUE_PROFILE_VERSION };
}

function decodeField(value: string, length: number) {
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.length !== length || bytes.toString('base64url') !== value)
        throw new AuthError('Invalid account-key envelope.');
    return bytes;
}

export async function finishRegistration(
    enrollmentToken: string | null,
    input: {
        name: string;
        registrationRecord: string;
        envelope: AccountKeyEnvelope;
        recovery: RecoveryEnvelope;
        identity: StoredIdentityEnvelope;
        workspace: { id: string; grant: WorkspaceKeyEnvelope };
        enrollmentId?: string;
    },
) {
    const { enrollment, token } = await requireEnrollment(
        enrollmentToken,
        'register',
        'Your registration session expired. Verify your email again.',
        input.enrollmentId,
    );
    const name = normalizeName(input.name);
    if (
        input.envelope.envelopeVersion !== ENVELOPE_VERSION ||
        input.envelope.keyVersion !== 1 ||
        input.envelope.credentialVersion !== 1
    )
        throw new AuthError('Unsupported account-key envelope.');

    // Parse the registration record through OPAQUE before persisting it.
    await ready;
    try {
        const { startLoginRequest } = client.startLogin({ password: randomToken() });
        server.startLogin({
            serverSetup: await serverSetup(),
            userIdentifier: enrollment.id,
            registrationRecord: input.registrationRecord,
            startLoginRequest,
            identifiers: OPAQUE_IDENTIFIERS,
        });
    } catch {
        throw new AuthError('Invalid registration record. Please try again.');
    }

    const result = await authRepository.registerAccount({
        enrollmentTokenHash: hash(token),
        recovery: decodeRecovery(input.recovery, 1),
        identity: await decodeIdentity(input.identity, 1, enrollment.id, { current: true }),
        workspace: decodeWorkspaceGrant(input.workspace, 1),
        initialQuotaBytes: authEnv.INITIAL_STORAGE_QUOTA_BYTES,
        name,
        registrationRecord: input.registrationRecord,
        profileVersion: OPAQUE_PROFILE_VERSION,
        serverSetupId: config().serverSetupId,
        envelope: await envelopeToStore(
            enrollment.sealKeyId,
            enrollment.id,
            input.envelope.credentialVersion,
            {
                wrappingSalt: decodeField(input.envelope.wrappingSalt, 32),
                wrappingNonce: decodeField(input.envelope.wrappingNonce, 24),
                encryptedKey: decodeField(input.envelope.encryptedKey, 48),
            },
        ),
    });
    if (result.status === 'exists')
        throw new AuthError('An account already uses this email. Please sign in.', 409);
    if (result.status === 'expired')
        throw new AuthError('Your registration session expired. Verify your email again.', 401);
    return { user: result.user };
}

// Refusing every sign-in, not only stranded accounts, keeps known and unknown emails
// indistinguishable after a setup rotation.
let setupChecked = 0;
async function assertCredentialsMatchSetup() {
    // A missing setup says so here, before anything could mistake it for a wrong password.
    await serverSetup();
    if (Date.now() - setupChecked < 60_000) return;
    if (await authRepository.hasCredentialsOutside(OPAQUE_PROFILE_VERSION, config().serverSetupId))
        throw new AuthError(
            'Sign-in is unavailable until the server configuration is fixed.',
            503,
            {
                cause: Object.assign(new Error('OPAQUE setup mismatch'), {
                    name: 'ConfigurationError',
                    code: 'OPAQUE_SETUP_MISMATCH',
                }),
            },
        );
    setupChecked = Date.now();
}

export async function startLogin(
    email: string,
    startLoginRequest: string,
    binding?: {
        purpose: SecurityAction | 'delete' | 'devices' | 'two-step';
        sessionTokenHash: Buffer;
        userId: string;
    },
    address = 'unknown',
) {
    const normalizedEmail = normalizeEmail(email);
    // Before anything is counted: `finishedStart` goes by it.
    const startedAt = new Date();
    if (binding) await limitBoundAttempts(binding, startedAt);
    else await limitPasswordAttempts(`auth:login:${normalizedEmail}:${address}`);
    await assertCredentialsMatchSetup();
    const credential = await authRepository.findCredential(normalizedEmail);
    await ready;
    let response;
    try {
        response = server.startLogin({
            serverSetup: await serverSetup(),
            userIdentifier:
                credential?.userId ??
                hash(`hushos/opaque/decoy/v1:${normalizedEmail}`).toString('hex'),
            registrationRecord: credential?.registrationRecord ?? null,
            startLoginRequest,
            identifiers: OPAQUE_IDENTIFIERS,
        });
    } catch {
        // A signed-in session's malformed request is not a lost session: 400, so no client signs out over it.
        // Clients read "Unable to sign in" at the start of the other sentence: keep it.
        throw binding
            ? new AuthError('Your password couldn’t be checked. Try again.', 400)
            : new AuthError('Unable to sign in. Check your email and password.', 401);
    }
    const attemptToken = randomToken();
    await authRepository.createLoginAttempt({
        tokenHash: hash(attemptToken),
        userId: credential?.userId ?? null,
        credentialVersion: credential?.version ?? null,
        profileVersion: OPAQUE_PROFILE_VERSION,
        serverState: response.serverLoginState,
        sealKeyId: await sealKeyId(),
        purpose: binding?.purpose ?? 'login',
        sessionTokenHash: binding?.sessionTokenHash ?? null,
        expiresAt: new Date(startedAt.getTime() + PASSWORD_ATTEMPT_MS),
    });
    return {
        attemptToken,
        loginResponse: response.loginResponse,
        profileVersion: OPAQUE_PROFILE_VERSION,
    };
}

/*
 * Completes a sign-in and opens a session. `previousSessionToken` is the session the
 * browser still holds, if any, so the repository can retire it in the same step.
 * `device` is a device key's proof for this attempt (docs/devices-design.md): a
 * valid one brings the device back to its own row; anything else makes a new
 * device and never fails the sign-in. `newDevice` says whether that new device
 * came in with the password alone, which is what the sign-in notice is for.
 *
 * An account that has two-step sign-in on gets no session here unless the sign-in is exempt
 * (docs/two-step-design.md 4; the repository decides, under the account's lock). A client
 * that says it can answer a step (`twoStep`) gets a step token in place of the session:
 * no cookie, no envelope. One that does not is told to update, and nothing is made.
 * `twoStepMethods` is the kinds of method the client says it can answer beyond a code and the
 * phrase (docs/two-step-design.md 12): the step lists only those, so a client is never shown
 * a passkey it cannot use. Null from a client that sent none.
 */
export async function finishLogin(
    attemptToken: string,
    finishLoginRequest: string,
    previousSessionToken: string | null = null,
    device?: { id: string; signature: string },
    options: { twoStep?: boolean; twoStepMethods?: readonly string[] | null } = {},
) {
    // Clients read "Unable to sign in" at the start of this sentence: keep it.
    const failure = () => new AuthError('Unable to sign in. Check your email and password.', 401);
    if (!TOKEN_PATTERN.test(attemptToken)) throw failure();
    const attempt = await authRepository.consumeLoginAttempt(hash(attemptToken));
    if (
        !attempt ||
        attempt.purpose !== 'login' ||
        attempt.expiresAt.getTime() <= Date.now() ||
        attempt.profileVersion !== OPAQUE_PROFILE_VERSION
    )
        throw failure();
    await ready;
    try {
        server.finishLogin({
            serverLoginState: attempt.serverState,
            finishLoginRequest,
            identifiers: OPAQUE_IDENTIFIERS,
        });
    } catch {
        throw failure();
    }
    if (!attempt.userId || !attempt.credentialVersion) throw failure();
    // Before a session or a step is made: a stored key this server can't open is a 503 that
    // leaves nothing behind.
    const held = await accountKeysRepository.getAccountKey(
        attempt.userId,
        attempt.credentialVersion,
    );
    if (!held) throw failure();
    await envelopeFromStore(held);
    // OPAQUE has accepted this account's password, under the setup the start had.
    afterReply(sealAfterSignIn(attempt.sealKeyId, held), (error) =>
        serverLog.error({
            message: 'A stored account key could not be sealed after a sign-in.',
            failure: error instanceof Error ? error.name : typeof error,
        }),
    );

    const token = randomToken();
    const previousToken =
        previousSessionToken && TOKEN_PATTERN.test(previousSessionToken)
            ? previousSessionToken
            : null;
    const signature = device ? decodeSignature(device.signature) : null;
    // The attempt's digest is its stored token hash: the statement names that.
    const proof =
        device && signature
            ? { id: device.id, signature, attemptDigest: hash(attemptToken) }
            : undefined;
    const previousTokenHash = previousToken ? hash(previousToken) : null;
    const result = await authRepository.createSession({
        userId: attempt.userId,
        credentialVersion: attempt.credentialVersion,
        tokenHash: hash(token),
        previousTokenHash,
        expiresAt: new Date(Date.now() + SESSION_IDLE_SECONDS * 1000),
        device: proof,
    });
    if (!result) throw failure();
    if ('suspended' in result)
        throw new AuthError('This account is suspended. Contact whoever runs this instance.', 403);
    if ('twoStep' in result) {
        // A client that cannot ask for the step never gets an envelope it should not have,
        // and the person is told why instead of seeing a broken sign-in.
        if (!options.twoStep)
            throw new AuthError('Update HushOS to sign in.', 409, { code: 'update-required' });
        return {
            twoStep: await startLoginStep({
                userId: attempt.userId,
                credentialVersion: attempt.credentialVersion,
                previousTokenHash,
                device: proof,
                methods: options.twoStepMethods,
            }),
        };
    }
    const { key, user } = result;
    return {
        user,
        envelope: await envelopeFromStore(key),
        device: {
            id: result.device.id,
            attached: result.device.attached,
            registered: result.device.registered,
        },
        newDevice: result.device.created === 'password',
        sessionToken: token,
    };
}

/* A device proof's 64 bytes, or null for anything else: a malformed proof is no proof, not a failure. */
function decodeSignature(value: string) {
    const bytes = Buffer.from(value, 'base64url');
    return bytes.length === 64 && bytes.toString('base64url') === value ? bytes : null;
}

/* The user behind a session token, or null when the token is missing, malformed, or expired. */
export async function getSessionUser(sessionToken: string | null) {
    return (await getSession(sessionToken))?.user ?? null;
}

/*
 * Whether a token opens a session, by the same rules, without counting as its use: drawing a
 * public page's header is not someone using their account.
 */
export async function peekSessionUser(sessionToken: string | null) {
    if (!sessionToken || !TOKEN_PATTERN.test(sessionToken)) return null;
    const session = await authRepository.getSession(
        hash(sessionToken),
        { idleSeconds: SESSION_IDLE_SECONDS, maxSeconds: SESSION_MAX_SECONDS },
        { touch: false },
    );
    return session?.user ?? null;
}

/* The session behind a token with its device, or null. */
export async function getSession(sessionToken: string | null) {
    if (!sessionToken || !TOKEN_PATTERN.test(sessionToken)) return null;
    return authRepository.getSession(hash(sessionToken), {
        idleSeconds: SESSION_IDLE_SECONDS,
        maxSeconds: SESSION_MAX_SECONDS,
    });
}

/*
 * What `/auth/session` answers: the user and the session's device, or no user,
 * and then whether this token's device was removed (in the last week), so the
 * device can clear what it kept.
 */
export async function sessionState(sessionToken: string | null) {
    const session = await getSession(sessionToken);
    if (session) return { user: session.user, device: session.device };
    const removed =
        sessionToken !== null &&
        TOKEN_PATTERN.test(sessionToken) &&
        (await authRepository.wasRemoved(hash(sessionToken)));
    return removed
        ? { user: null, device: null, removed: true as const }
        : { user: null, device: null };
}

export async function requireSession(sessionToken: string | null, message: string) {
    const user = await getSessionUser(sessionToken);
    if (!sessionToken || !user) throw new AuthError(message, 401);
    return { user, token: sessionToken };
}

/*
 * A removed device that finished clearing what it kept lets go of its cookie. Only a token
 * that has no live session and was removed qualifies: a browser where someone signed in again
 * meanwhile presents the new cookie, which this leaves alone (sign-out would end that session).
 */
export async function mayForgetSession(sessionToken: string | null) {
    if (!sessionToken || !TOKEN_PATTERN.test(sessionToken)) return false;
    if (await getSession(sessionToken)) return false;
    return authRepository.wasRemoved(hash(sessionToken));
}

/* ------------------------------------------------------------------------- */
/* Identity, contacts, settings                                               */
/* ------------------------------------------------------------------------- */

/* The columns an identity envelope is made of: the current row and every row of its history. */
type IdentityRow = Pick<
    NonNullable<Awaited<ReturnType<typeof authRepository.getIdentity>>>,
    | 'keyVersion'
    | 'wrappingSalt'
    | 'encryptionPublicKey'
    | 'encryptionPrivateKeyNonce'
    | 'encryptedEncryptionPrivateKey'
    | 'signingPublicKey'
    | 'signingSeedNonce'
    | 'encryptedSigningSeed'
    | 'version'
    | 'kemPublicKey'
    | 'kemSeedNonce'
    | 'encryptedKemSeed'
    | 'kemSignature'
    | 'mlDsaPublicKey'
    | 'mlDsaSeedNonce'
    | 'encryptedMlDsaSeed'
    | 'keysSignature'
>;
/* An identity as the server keeps it, in any version. */
export type StoredIdentityEnvelope = AnyIdentityEnvelope;
function encodeIdentity(i: IdentityRow): StoredIdentityEnvelope {
    const b64 = (bytes: Buffer) => bytes.toString('base64url');
    if (i.version === 2 || i.version === 3)
        return {
            version: i.version,
            keyVersion: i.keyVersion,
            wrappingSalt: b64(i.wrappingSalt),
            encryptionPublicKey: b64(i.encryptionPublicKey),
            encryptionPrivateKeyNonce: b64(i.encryptionPrivateKeyNonce),
            encryptedEncryptionPrivateKey: b64(i.encryptedEncryptionPrivateKey),
            signingPublicKey: b64(i.signingPublicKey),
            signingSeedNonce: b64(i.signingSeedNonce),
            encryptedSigningSeed: b64(i.encryptedSigningSeed),
            kem: {
                publicKey: b64(i.kemPublicKey!),
                seedNonce: b64(i.kemSeedNonce!),
                encryptedSeed: b64(i.encryptedKemSeed!),
            },
            mlDsa: {
                publicKey: b64(i.mlDsaPublicKey!),
                seedNonce: b64(i.mlDsaSeedNonce!),
                encryptedSeed: b64(i.encryptedMlDsaSeed!),
            },
            keysSignature: b64(i.keysSignature!),
        };
    return {
        version: 1,
        keyVersion: i.keyVersion,
        wrappingSalt: i.wrappingSalt.toString('base64url'),
        encryptionPublicKey: i.encryptionPublicKey.toString('base64url'),
        encryptionPrivateKeyNonce: i.encryptionPrivateKeyNonce.toString('base64url'),
        encryptedEncryptionPrivateKey: i.encryptedEncryptionPrivateKey.toString('base64url'),
        signingPublicKey: i.signingPublicKey.toString('base64url'),
        signingSeedNonce: i.signingSeedNonce.toString('base64url'),
        encryptedSigningSeed: i.encryptedSigningSeed.toString('base64url'),
        kem:
            i.kemPublicKey && i.kemSeedNonce && i.encryptedKemSeed && i.kemSignature
                ? {
                      publicKey: i.kemPublicKey.toString('base64url'),
                      seedNonce: i.kemSeedNonce.toString('base64url'),
                      encryptedSeed: i.encryptedKemSeed.toString('base64url'),
                      signature: i.kemSignature.toString('base64url'),
                  }
                : null,
    };
}

/* The person's own identity envelope, for the worker to open the private keys. */
export async function getIdentityEnvelope(sessionToken: string | null) {
    const { user } = await requireSession(sessionToken, 'Sign in to open your identity.');
    const i = await authRepository.getIdentity(user.id);
    if (!i) throw new AuthError('Finish account setup first.', 409);
    return { identity: encodeIdentity(i) };
}

/*
 * The upgrade of a version 1 identity to version 2, made on the person's device
 * (docs/identity-pq-design.md 2): the same keys and key version plus an ML-DSA
 * key and the keys statement, checked here before the repository, under the
 * account's lock, checks the keys are the current ones. A device that lost a
 * race is answered 409 with a message only; it reads the identity again
 * (GET /auth/identity) and opens and adopts the one that won.
 */
export async function upgradeIdentity(
    sessionToken: string | null,
    input: { identity: StoredIdentityEnvelope },
) {
    const { user, token } = await requireSession(sessionToken, 'Sign in to upgrade your keys.');
    // To version 3 it is upgradeIdentityToV3, which carries a link.
    if (input.identity.version === 3) throw new AuthError('Unsupported identity version.', 400);
    const decoded = await decodeIdentity(input.identity, input.identity.keyVersion, user.id, {
        current: true,
    });
    const result = await authRepository.upgradeIdentity({
        userId: user.id,
        credentialVersion: user.credentialVersion,
        sessionTokenHash: hash(token),
        identity: decoded as authRepository.IdentityV2,
    });
    switch (result.status) {
        case 'ok':
            return { identity: encodeIdentity({ ...decoded, version: 2 } as IdentityRow) };
        case 'stale':
            // Another device won: the caller reads the identity again and opens that one.
            throw new AuthError('Your keys were upgraded on another device.', 409);
        case 'session':
            throw new AuthError('Sign in again to upgrade your keys.', 401);
        case 'no-identity':
            throw new AuthError('Finish account setup first.', 409);
        case 'mismatch':
            throw new AuthError('An upgrade must keep your current keys.', 400);
    }
}

/*
 * The upgrade of a version 2 identity to version 3 (docs/identity-v3-design.md
 * 2), made on the person's device from the seeds it has: the keys statement is
 * checked here, the link under the account's lock in the repository. The answer
 * is the identity as it is stored, which is another device's when that one was
 * first: both made the same keys, and only one copy is kept.
 */
export async function upgradeIdentityToV3(
    sessionToken: string | null,
    input: { identity: IdentityEnvelopeV3; signature: string; accountKeyVersion: number },
) {
    const { user, token } = await requireSession(sessionToken, 'Sign in to upgrade your keys.');
    const decoded = await decodeIdentity(input.identity, input.identity.keyVersion, user.id, {
        current: true,
    });
    const result = await authRepository.upgradeToV3({
        userId: user.id,
        credentialVersion: user.credentialVersion,
        sessionTokenHash: hash(token),
        identity: decoded as authRepository.IdentityV3,
        signature: decodeField(input.signature, SIZES.identity[3].upgrade),
        accountKeyVersion: input.accountKeyVersion,
    });
    switch (result.status) {
        case 'ok':
            return { identity: encodeIdentity(result.current) };
        case 'session':
            throw new AuthError('Sign in again to upgrade your keys.', 401);
        case 'no-identity':
            throw new AuthError('Finish account setup first.', 409);
        case 'not-upgraded':
        case 'stale':
            throw new AuthError(
                'Your account changed on another device. Reload and try again.',
                409,
            );
        case 'mismatch':
            throw new AuthError('An upgrade must keep your signing key and change the rest.', 400);
        case 'bad-signature':
            throw new AuthError('The new keys are not signed by your current keys.', 400);
    }
}

/*
 * Replaces the person's identity with one minted on their device at the next
 * key version, vouched for by the current identity's hybrid signature
 * (docs/identity-pq-design.md 2). The new identity's keys statement is checked
 * here; the succession statement, the key version and the session under the
 * account's lock in the repository. The old identity stays, sealed, in the
 * history, because shares sealed to it still open only with it.
 */
export async function succeedIdentity(
    sessionToken: string | null,
    input: {
        identity: StoredIdentityEnvelope;
        signature: string;
        consent?: string;
        accountKeyVersion?: number;
    },
) {
    const { user, token } = await requireSession(sessionToken, 'Sign in to replace your keys.');
    // Version 3 keys replace version 3 keys only, which the repository sees to under its lock. So an
    // account that has them can still replace them while the switch is off.
    const v3 = input.identity.version === 3;
    const decoded = await decodeIdentity(input.identity, input.identity.keyVersion, user.id, {
        current: !v3,
    });
    const result = await authRepository.succeedIdentity({
        userId: user.id,
        credentialVersion: user.credentialVersion,
        sessionTokenHash: hash(token),
        identity: decoded as authRepository.IdentityV2 | authRepository.IdentityV3,
        signature: decodeField(
            input.signature,
            v3 ? SIZES.identity[3].replacement : HYBRID_SIGNATURE_BYTES,
        ),
        // Optional until a later gate, once iOS and Android send it (docs/groups-server.md 5); checked when sent.
        consent:
            input.consent === undefined
                ? null
                : decodeField(input.consent, SUCCESSION_CONSENT_BYTES),
        accountKeyVersion: input.accountKeyVersion,
    });
    switch (result.status) {
        case 'ok':
            return { keyVersion: result.keyVersion };
        case 'session':
            throw new AuthError('Sign in again to replace your keys.', 401);
        case 'no-identity':
            throw new AuthError('Finish account setup first.', 409);
        case 'not-upgraded':
            throw new AuthError('Update HushOS to replace your keys.', 409);
        case 'stale':
            throw new AuthError(
                'Your account changed on another device. Reload and try again.',
                409,
            );
        case 'unchanged':
            throw new AuthError('The new keys must differ from the current ones.', 400);
        case 'bad-signature':
            throw new AuthError('The new keys are not signed by your current keys.', 400);
        case 'history-full':
            throw new AuthError('This account can’t replace its keys again. Contact support.', 409);
    }
}

/*
 * The successor's consent for one of the person's own earlier successions,
 * made before their client sent it (docs/groups-server.md 5): checked as the
 * /succession consent is, under the keys the stored link names, and stored
 * only where the link has none. Idempotent: a stored consent is never
 * replaced, and a second upload that holds answers `stored: false`. Bounded
 * per account (each check is two hybrid verifications) on top of the auth
 * edge's per-address budget.
 */
export async function backfillSuccessionConsent(
    sessionToken: string | null,
    input: { oldKeyVersion: number; consent: string },
) {
    const { user, token } = await requireSession(sessionToken, 'Sign in to update your keys.');
    if (
        !(await authRepository.consumeRateLimit(
            hash(`identity:consent:user:${user.id}`),
            60,
            60 * 60_000,
        ))
    )
        throw new AuthError('Too many requests. Please try again shortly.', 429);
    const result = await authRepository.backfillSuccessionConsent({
        userId: user.id,
        credentialVersion: user.credentialVersion,
        sessionTokenHash: hash(token),
        oldKeyVersion: input.oldKeyVersion,
        consent: decodeField(input.consent, SUCCESSION_CONSENT_BYTES),
    });
    switch (result.status) {
        case 'ok':
            return { stored: result.stored };
        case 'session':
            throw new AuthError('Sign in again to update your keys.', 401);
        case 'no-link':
            throw new AuthError('These keys never replaced others on this account.', 404);
        case 'not-upgraded':
            throw new AuthError('Keys from before this version of HushOS cannot consent.', 409);
        case 'bad-signature':
            throw new AuthError('This consent is not signed by both sets of keys.', 400);
    }
}

/*
 * The most bytes a security change may send for this session's account (see
 * limits.ts). Null without a current session.
 */
export async function securityChangeBodyLimit(sessionToken: string | null) {
    const user = await getSessionUser(sessionToken);
    if (!user) return null;
    const earlier = await authRepository.countIdentityHistory(user.id);
    return (earlier + 1) * SECURITY_CHANGE_IDENTITY_BYTES + SECURITY_CHANGE_REST_BYTES;
}

/* The person's own earlier identities, oldest first, to open shares sealed to earlier keys. */
export async function getIdentityHistory(sessionToken: string | null) {
    const { user } = await requireSession(sessionToken, 'Sign in to open your identity.');
    const history = await authRepository.listIdentityHistory(user.id);
    return { identities: history.map(encodeIdentity) };
}

/*
 * Lookups walk the directory, so they are bounded per account and per client
 * address: someone with many accounts behind one address gets no more than a
 * busy household would, and one account cannot spread across addresses either.
 */
async function limitLookups(kind: 'lookup' | 'succession', userId: string, address: string) {
    if (
        !(await authRepository.consumeRateLimit(hash(`contacts:${kind}:${userId}`), 60, 60_000)) ||
        !(await authRepository.consumeRateLimit(
            hash(`contacts:${kind}:address:${address}`),
            120,
            60_000,
        ))
    )
        throw new AuthError('Too many lookups. Please try again shortly.', 429);
}

/*
 * How an account's identity got from key version `from` to the current one:
 * each succession with the keys on both sides and the old signing key's
 * signature. A contact whose pin is at `from` checks every link before taking
 * the new keys. Bounded per person and per address like a lookup.
 */
export async function contactSuccession(
    sessionToken: string | null,
    userId: string,
    from: number,
    address: string,
) {
    const { user } = await requireSession(sessionToken, 'Sign in to look up a contact.');
    await limitLookups('succession', user.id, address);
    if (!Number.isSafeInteger(from) || from < 1)
        throw new AuthError('Ask from a key version of 1 or more.', 400);
    const chain = await authRepository.successionChain(userId, from);
    const links =
        chain?.flatMap(encodeLink) ??
        (await authRepository.formerSealerLinks(userId, { granteeUserId: user.id, from }));
    if (!links) throw new AuthError('No HushOS account with that id has finished setup.', 404);
    return { links };
}

/*
 * Another person's public identity, by email. Bounded per person and per
 * address so the directory cannot be walked; an unknown address and an
 * account without an identity are the same answer.
 */
export async function lookupContact(sessionToken: string | null, email: string, address: string) {
    const { user } = await requireSession(sessionToken, 'Sign in to look up a contact.');
    await limitLookups('lookup', user.id, address);
    const found = await authRepository.lookupIdentity(normalizeEmail(email));
    if (!found) throw new AuthError('No HushOS account with that email has finished setup.', 404);
    const upgrade =
        found.identityVersion === 3
            ? await authRepository.upgradeLinkOf(found.userId, found.keyVersion)
            : null;
    return {
        contact: {
            userId: found.userId,
            name: found.name,
            email: found.email,
            ...publicIdentityOf(found),
            // How they came to the larger keys, for a pin from before; absent from everybody else.
            ...(upgrade
                ? { upgrade: encodeLink(upgrade)[0] as { kind: 'upgrade' } & UpgradeLink }
                : {}),
        },
    };
}

/* The settings key wrapped under the account root: a nonce and the sealed 32-byte key. */
export type SettingsKeyEnvelope = { nonce: string; ciphertext: string };
function encodeSettingsKey(key: { nonce: Buffer; ciphertext: Buffer } | null) {
    return key
        ? {
              nonce: key.nonce.toString('base64url'),
              ciphertext: key.ciphertext.toString('base64url'),
          }
        : null;
}
function decodeSettingsKey(key: SettingsKeyEnvelope) {
    return { nonce: decodeField(key.nonce, 24), ciphertext: decodeField(key.ciphertext, 48) };
}

export async function getSettings(sessionToken: string | null) {
    const { user } = await requireSession(sessionToken, 'Sign in to read your settings.');
    const [stored, settingsKey] = await Promise.all([
        authRepository.getSettings(user.id),
        authRepository.getSettingsKey(user.id),
    ]);
    // A version 1 document is served as none, beside the stored sequence: clients open version 2
    // only, and the next save names that sequence, is sealed at the one after, and replaces it.
    const document = stored.document;
    return {
        settings: document
            ? {
                  version: 2 as const,
                  settingsVersion: document.settingsVersion,
                  nonce: document.nonce.toString('base64url'),
                  ciphertext: document.ciphertext.toString('base64url'),
              }
            : null,
        settingsKey: encodeSettingsKey(settingsKey),
        settingsVersion: stored.settingsVersion,
    };
}

/*
 * Stores the settings key once, wrapped on the person's device under the
 * account root. A device that raced is told so, and uses the stored one.
 */
export async function putSettingsKey(
    sessionToken: string | null,
    input: SettingsKeyEnvelope & { accountKeyVersion?: number },
) {
    const signIn = 'Sign in to save your settings.';
    const { user, token } = await requireSession(sessionToken, signIn);
    const stored = await authRepository.putSettingsKey({
        ...decodeSettingsKey(input),
        accountKeyVersion: input.accountKeyVersion,
        userId: user.id,
        credentialVersion: user.credentialVersion,
        sessionTokenHash: hash(token),
    });
    if (stored === 'session') throw new AuthError(signIn, 401);
    if (stored !== 'stored')
        throw new AuthError('Your account changed on another device. Reload and try again.', 409);
    return { ok: true as const };
}

export async function putSettings(
    sessionToken: string | null,
    input: {
        expectedVersion: number;
        /* 2, sealed under the settings key, is the only version taken; an older client hears 409. */
        version?: number;
        nonce: string;
        ciphertext: string;
    },
) {
    const { user } = await requireSession(sessionToken, 'Sign in to save your settings.');
    // Settings sealed the old way (version 1, under a key derived from the identity) no longer
    // open on any client: refused before anything else, so an old client is told to update.
    if ((input.version ?? 1) !== 2)
        throw new AuthError('Update HushOS to save your settings.', 409);
    // Every client pads settings to 1 KiB steps (see @hushos/crypto/contacts); an unpadded one
    // would tell the server how many people are pinned, so it is refused rather than stored.
    const body = Buffer.from(input.ciphertext, 'base64url').length - 16;
    if (body < SETTINGS_PAD_STEP || body > SETTINGS_MAX_BYTES || body % SETTINGS_PAD_STEP !== 0)
        throw new AuthError('These settings were not sealed the way this server expects.', 400);
    const result = await authRepository.putSettings({
        userId: user.id,
        expectedVersion: input.expectedVersion,
        version: input.version ?? 1,
        nonce: Buffer.from(input.nonce, 'base64url'),
        ciphertext: Buffer.from(input.ciphertext, 'base64url'),
    });
    // Clients read "another device" in this sentence to save again: keep it.
    if (result.status === 'conflict')
        throw new AuthError('Your settings changed on another device. Try again.', 409);
    if (result.status === 'no-key')
        throw new AuthError('Save your settings key before settings sealed under it.', 409);
    if (result.status === 'unsupported')
        throw new AuthError('Update HushOS to save your settings.', 409);
    return { settingsVersion: result.settingsVersion };
}

/*
 * A share's email: three an hour from one person to another, fifty an hour from one sharer, so
 * replaying a share (it updates in place) can't flood someone's inbox through this server's mail.
 * Past either the share still lands; only its email is skipped. Asked before the email is sent,
 * while the request is still open, so the caller can log the answer.
 */
const SHARE_NOTICE_LIMITS = { pair: 3, sharer: 50, windowMs: 60 * 60_000 } as const;

export async function shareNoticeAllowed(granterUserId: string, granteeUserId: string) {
    return (
        (await authRepository.consumeRateLimit(
            hash(`share:notice:${granterUserId}:${granteeUserId}`),
            SHARE_NOTICE_LIMITS.pair,
            SHARE_NOTICE_LIMITS.windowMs,
        )) &&
        (await authRepository.consumeRateLimit(
            hash(`share:notice:${granterUserId}`),
            SHARE_NOTICE_LIMITS.sharer,
            SHARE_NOTICE_LIMITS.windowMs,
        ))
    );
}

/*
 * Tells someone that something was shared with them: who and what role, with
 * a link to Shared with me. The server cannot name the item. Mail failures are
 * logged, never surfaced: the share itself already succeeded. The caller asks
 * shareNoticeAllowed first.
 */
export async function notifyShare(
    granterUserId: string,
    granteeUserId: string,
    role: 'viewer' | 'editor',
) {
    const [granter, grantee] = await allEnded([
        authRepository.getUserById(granterUserId),
        authRepository.getUserById(granteeUserId),
    ]);
    if (!granter || !grantee) return;
    await sendShareEmail(grantee.email, {
        granterName: granter.name,
        granterEmail: granter.email,
        role,
        sharedUrl: new URL('/app/shared', authEnv.APP_ORIGIN).href,
    });
}

/* ------------------------------------------------------------------------- */
/* Management                                                                 */
/* ------------------------------------------------------------------------- */

/* Operator-only. The role is on the session user; a member gets the same 404 as a missing page. */
export async function requireAdmin(sessionToken: string | null) {
    const { user } = await requireSession(sessionToken, 'Sign in to continue.');
    if (user.role !== 'admin') throw new AuthError('This page does not exist.', 404);
    return user;
}

export async function getAdminOverview(sessionToken: string | null) {
    await requireAdmin(sessionToken);
    const [overview, stuck, owed, unrefundable, doubled, unended, unlisted, orphaned] =
        await Promise.all([
            adminRepository.getOverview(),
            billingRepository.listGivenUpReissues(),
            billingRepository.listRefundsOwed(),
            billingRepository.listUnrefundable(),
            billingRepository.listDoubleCharging(),
            billingRepository.listLapsedRevokeRefusals(),
            billingRepository.listUnlistedFamilies(),
            billingRepository.listOrphanedPlans(),
        ]);
    return {
        ...overview,
        /*
         * Family plans whose scheduled change (a cut or a tier move) HushOS gave up asking
         * Polar for: Polar answered 200 and kept nothing, five times. Fixed in Polar's dashboard;
         * the row goes once Polar holds the change. Ids only; no names.
         */
        stuckPlanChanges: stuck.map((row) => ({
            groupId: row.groupId,
            subscriptionId: row.subscriptionId,
            wanted: row.wanted,
            reason: row.reason,
            since: row.since?.toISOString() ?? null,
        })),
        /*
         * Refunds of a personal plan ended because its owner joined a family's pool
         * (docs/families-shared-pool.md 5.1) that failed five times in a row: refunded in
         * Polar's dashboard by hand, the row goes at the next try. Ids only; no names.
         */
        refundsOwed: owed.map((row) => ({
            orderId: row.orderId,
            subscriptionId: row.subscriptionId,
            userId: row.userId,
            groupId: row.groupId,
            amount: row.amount,
            currency: row.currency,
            failures: row.failures,
            since: row.since?.toISOString() ?? null,
        })),
        /*
         * Ended personal plans whose unused part Polar won't fully refund (more than it takes
         * back on the period's orders, as when a balance paid them): operators decide. Ids only.
         */
        unrefundable: unrefundable.map((row) => ({
            subscriptionId: row.subscriptionId,
            userId: row.userId,
            groupId: row.planOfGroupId,
            amount: row.amount ?? 0,
            currency: row.currency ?? 'usd',
            since: row.since.toISOString(),
        })),
        /*
         * Families and people with more than one subscription that can still charge (live, or
         * lapsed and able to come back): a double charge, or one waiting to happen. Checkouts
         * revoke a lapsed plan first, so a row here slipped past them. Ids and statuses only.
         */
        doubleCharges: doubled,
        /*
         * Lapsed family plans (unpaid, incomplete, paused) HushOS set out to revoke and couldn't:
         * each blocks what asked for it (its payer's deletion or leave, a new plan) until it ends.
         * Ids and the refusal only.
         */
        lapsedRevokeRefusals: unended.map((row) => ({
            groupId: row.groupId,
            subscriptionId: row.subscriptionId,
            status: row.status,
            refusal: row.refusal,
            since: row.since?.toISOString() ?? null,
        })),
        /*
         * Families whose list of plans at Polar couldn't be read (an outage, a refusal): a plan the
         * mirror never held may be charging. Retried by the daily reconcile; the family is kept
         * from the purge meanwhile. Ids only.
         */
        unlistedFamilies: unlisted.map((row) => ({
            groupId: row.groupId,
            since: row.since?.toISOString() ?? null,
        })),
        /*
         * Plans of families HushOS has deleted that Polar billed again (reinstated or resumed
         * after they ended): revoked by HushOS, and what they took after the family's plans had
         * ended refunded whole by the plan-ending job. Listed while one still bills, while its
         * refunds are being made, and for 30 days after. Ids and amounts only.
         */
        orphanedPlans: orphaned.map((row) => ({
            groupId: row.groupId,
            /* Its family is gone (purged); otherwise it was the family's second plan. */
            why: row.secondPlan ? ('second-plan' as const) : ('deleted-family' as const),
            subscriptionId: row.subscriptionId,
            status: row.status,
            revoked: row.revokedAt !== null,
            refunded: row.refunded,
            toRefund: row.toRefund,
            currency: row.currency ?? 'usd',
            since: new Date(row.since).toISOString(),
        })),
        workspaces: { ...overview.workspaces, usedBytes: String(overview.workspaces.usedBytes) },
        objects: {
            ...overview.objects,
            lastAuditedAt: overview.objects.lastAuditedAt
                ? new Date(overview.objects.lastAuditedAt).toISOString()
                : null,
        },
        missing: overview.missing.map((row) => ({
            ...row,
            ciphertextSize: row.ciphertextSize.toString(),
            replicatedAt: row.replicatedAt?.toISOString() ?? null,
            auditedAt: row.auditedAt?.toISOString() ?? null,
        })),
        damaged: overview.damaged.map((row) => ({
            ...row,
            ciphertextSize: row.ciphertextSize.toString(),
            replicatedAt: row.replicatedAt?.toISOString() ?? null,
            damagedAt: row.damagedAt?.toISOString() ?? null,
        })),
    };
}

const iso = (value: Date | string | null | undefined) =>
    value ? new Date(value).toISOString() : null;

/* Accounts for an operator to find someone: details and numbers, no content. */
export async function listAdminAccounts(
    sessionToken: string | null,
    input: {
        role?: 'admin' | 'member';
        query?: string;
        sort?: 'joined' | 'stored';
        offset?: number;
    },
) {
    await requireAdmin(sessionToken);
    const { total, accounts } = await adminRepository.listAccounts(input);
    return {
        total,
        pageSize: adminRepository.ADMIN_PAGE,
        accounts: accounts.map((row) => ({
            ...row,
            suspendedAt: iso(row.suspendedAt),
            createdAt: iso(row.createdAt)!,
            lastSeenAt: iso(row.lastSeenAt),
        })),
    };
}

/*
 * Suspends or reinstates an account from the console: sign-in is refused and
 * its sessions end at once. Not yourself, and not another admin, whose role is
 * taken away from the command line first.
 */
export async function setAdminAccountSuspended(
    sessionToken: string | null,
    userId: string,
    suspended: boolean,
) {
    const operator = await requireAdmin(sessionToken);
    if (userId === operator.id) throw new AuthError('You cannot suspend yourself.', 409);
    const account = await adminRepository.getAccount(userId);
    if (!account) throw new AuthError('This account does not exist.', 404);
    if (suspended && account.role === 'admin')
        throw new AuthError(
            'This account is an admin. Take the role away from the command line first.',
            409,
        );
    const result = await authRepository.setUserSuspended(userId, suspended);
    if (!result) throw new AuthError('This account does not exist.', 404);
    return { operatorId: operator.id, suspendedAt: iso(result.suspendedAt) };
}

export async function getAdminAccount(sessionToken: string | null, userId: string) {
    await requireAdmin(sessionToken);
    const account = await adminRepository.getAccount(userId);
    if (!account) throw new AuthError('This account does not exist.', 404);
    return {
        ...account,
        suspendedAt: iso(account.suspendedAt),
        createdAt: iso(account.createdAt)!,
        emailVerifiedAt: iso(account.emailVerifiedAt),
        lastSeenAt: iso(account.lastSeenAt),
        baseQuotaBytes: account.baseQuotaBytes?.toString() ?? null,
        usedBytes: account.usedBytes?.toString() ?? null,
        reservedBytes: account.reservedBytes?.toString() ?? null,
        grants: account.grants.map((grant) => ({
            ...grant,
            quotaBytes: grant.quotaBytes.toString(),
            startsAt: iso(grant.startsAt)!,
            expiresAt: iso(grant.expiresAt),
            revokedAt: iso(grant.revokedAt),
        })),
    };
}

/*
 * Adds storage to an account by hand, for a support case, a trial or a
 * correction, optionally until a date. It counts at once and is listed with
 * the account's other grants, naming who granted it. Amounts are decimal byte
 * strings, as every byte count on the wire is.
 */
export async function grantAdminAccountStorage(
    sessionToken: string | null,
    userId: string,
    input: { quotaBytes: string; expiresAt?: string | null; note?: string | null },
) {
    const operator = await requireAdmin(sessionToken);
    if (!/^[0-9]{1,20}$/.test(input.quotaBytes)) throw new AuthError('Enter an amount of storage.');
    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
    if (expiresAt && Number.isNaN(expiresAt.getTime())) throw new AuthError('Enter a valid date.');
    const account = await adminRepository.getAccount(userId);
    if (!account) throw new AuthError('This account does not exist.', 404);
    if (!account.workspaceId) throw new AuthError('This account has no storage yet.', 409);
    const result = await adminRepository.grantAdminStorage({
        workspaceId: account.workspaceId,
        quotaBytes: BigInt(input.quotaBytes),
        expiresAt,
        actorUserId: operator.id,
        note: input.note,
    });
    switch (result.status) {
        case 'invalid-amount':
            throw new AuthError('Add between 1 byte and 100 TiB at a time.');
        case 'invalid-expiry':
            throw new AuthError('The end date has to be in the future.');
        case 'invalid-note':
            throw new AuthError('Keep the note under 500 characters.');
        case 'not-found':
            throw new AuthError('This account has no storage yet.', 409);
        case 'ok':
            return {
                operatorId: operator.id,
                entitlementId: result.entitlementId,
                quotaBytes: result.quotaBytes,
            };
    }
}

/* Ends storage an operator added; a plan's or an invite bonus's is not theirs to end here. */
export async function revokeAdminAccountStorage(
    sessionToken: string | null,
    userId: string,
    entitlementId: string,
) {
    const operator = await requireAdmin(sessionToken);
    const account = await adminRepository.getAccount(userId);
    if (!account?.workspaceId) throw new AuthError('This account does not exist.', 404);
    const result = await adminRepository.revokeAdminStorage(entitlementId, account.workspaceId);
    if (result.status !== 'ok')
        throw new AuthError('There is no storage an operator added with that id.', 404);
    return { operatorId: operator.id, quotaBytes: result.quotaBytes };
}

export async function listAdminWorkspaces(
    sessionToken: string | null,
    input: { sort?: 'stored' | 'created'; offset?: number },
) {
    await requireAdmin(sessionToken);
    const { total, workspaces } = await adminRepository.listWorkspaces(input);
    return {
        total,
        pageSize: adminRepository.ADMIN_PAGE,
        workspaces: workspaces.map((row) => ({ ...row, createdAt: iso(row.createdAt)! })),
    };
}

export async function updateProfile(sessionToken: string | null, input: { name: string }) {
    const { user } = await requireSession(sessionToken, 'Sign in to update your profile.');
    const updated = await authRepository.updateUserName(user.id, normalizeName(input.name));
    if (!updated) throw new AuthError('Sign in to update your profile.', 401);
    return { user: { ...updated, credentialVersion: user.credentialVersion } };
}

/*
 * Signing out: the session ends and its device is removed with it, so this
 * browser or phone keeps nothing tied to the account and the next sign-in here
 * is a new device. Clearing the cookie is the caller's job.
 */
export async function logout(sessionToken: string | null) {
    if (sessionToken && TOKEN_PATTERN.test(sessionToken))
        await authRepository.signOutDevice(hash(sessionToken));
}

/* ------------------------------------------------------------------------- */
/* Devices                                                                    */
/* ------------------------------------------------------------------------- */

const HOUR_MS = 60 * 60 * 1000;
const toHour = (date: Date) =>
    new Date(Math.floor(date.getTime() / HOUR_MS) * HOUR_MS).toISOString();
const DEVICE_NAME = /^[\p{L}\p{M}\p{N} '’()._·-]+$/u;
export const DEVICE_NAME_MAX = 40;

/*
 * A device's name as it is stored: trimmed, NFC, 1 to 40 characters of
 * letters, marks, numbers, spaces and a little punctuation. Control and format
 * characters (bidi overrides among them) are refused, so a name cannot read
 * backwards in the list or pass for another.
 */
export function normalizeDeviceName(value: string) {
    const name = value.trim().replace(/\s+/gu, ' ').normalize('NFC');
    const length = Array.from(name).length;
    if (length < 1 || length > DEVICE_NAME_MAX || !DEVICE_NAME.test(name))
        throw new AuthError(
            `Use a name of up to ${DEVICE_NAME_MAX} letters, numbers and spaces.`,
            400,
        );
    return name;
}

async function requireDeviceSession(sessionToken: string | null) {
    const session = await getSession(sessionToken);
    if (!sessionToken || !session) throw new AuthError('Sign in to see your devices.', 401);
    return { ...session, token: sessionToken };
}

async function limitDeviceNames(userId: string) {
    if (
        !(await authRepository.consumeRateLimit(
            hash(`auth:device-name:${userId}`),
            20,
            60 * 60_000,
        ))
    )
        throw new AuthError('Too many changes to device names. Try again later.', 429);
}

type DeviceRow = NonNullable<Awaited<ReturnType<typeof authRepository.renameDevice>>> & {
    current: boolean;
    signedIn: boolean;
};
function encodeDevice(row: DeviceRow) {
    return {
        id: row.id,
        kind: row.kind,
        name: row.name,
        approvedBy: row.approvedBy,
        approvedByDeviceId: row.approvedByDeviceId,
        // Both to the hour: every session on the account reads this list, and minutes would say
        // when the owner added a device or is awake to anyone signed in as them.
        createdAt: toHour(row.createdAt),
        lastSeenAt: toHour(row.lastSeenAt),
        current: row.current,
        signedIn: row.signedIn,
    };
}

/* The account's devices, the one asking first. */
export async function listDevices(sessionToken: string | null) {
    const { user, device } = await requireDeviceSession(sessionToken);
    const rows = await authRepository.listDevices(user.id, device.id);
    return { devices: rows.map(encodeDevice) };
}

/*
 * The session's device describes itself, once: its kind, its name, and its
 * signing key when the client could make one. A key is 32 bytes, base64url.
 */
export async function registerDevice(
    sessionToken: string | null,
    input: { kind: 'web' | 'ios' | 'android'; name: string; signingPublicKey?: string },
) {
    // Not under the rename budget: once per device, and the per-address limit already applies.
    // An intruder spending that budget must not stop the owner's devices getting their keys.
    const { token } = await requireDeviceSession(sessionToken);
    const name = normalizeDeviceName(input.name);
    let key: Buffer | null = null;
    if (input.signingPublicKey !== undefined) {
        key = Buffer.from(input.signingPublicKey, 'base64url');
        if (key.length !== 32 || key.toString('base64url') !== input.signingPublicKey)
            throw new AuthError('This device key is not one HushOS can use.', 400);
    }
    const result = await authRepository.registerDevice({
        sessionTokenHash: hash(token),
        kind: input.kind,
        name,
        signingPublicKey: key,
    });
    switch (result.status) {
        case 'ok':
            return { device: encodeDevice(result.device) };
        case 'session':
            throw new AuthError('Sign in to see your devices.', 401);
        case 'registered':
            throw new AuthError('This device is already set up.', 409, { code: 'registered' });
        case 'key-in-use':
            throw new AuthError('Another of your devices uses this key. Make a new one.', 409, {
                code: 'key-in-use',
            });
    }
}

/* Any of the account's devices, renamed from any of them. */
export async function renameDevice(
    sessionToken: string | null,
    deviceId: string,
    input: { name: string },
) {
    const { user, device } = await requireDeviceSession(sessionToken);
    await limitDeviceNames(user.id);
    const row = await authRepository.renameDevice({
        userId: user.id,
        deviceId,
        name: normalizeDeviceName(input.name),
    });
    // Another account's device, a revoked one and one that never existed are the same answer.
    if (!row) throw new AuthError('This device isn’t on your account.', 404);
    const listed = (await authRepository.listDevices(user.id, device.id)).find(
        (entry) => entry.id === row.id,
    );
    return {
        device: encodeDevice(listed ?? { ...row, current: row.id === device.id, signedIn: false }),
    };
}

/*
 * Removing devices asks for the password again, through the same one-use OPAQUE
 * exchange account deletion uses, bound to this session and tagged `devices`: a
 * session cookie alone (a browser left locked, a stolen cookie) must not be able
 * to sign every other device out and have them clear what they kept. Code running
 * in the page itself (a hostile extension, a script injected into HushOS) can read
 * the password as it is typed, and is out of scope here as everywhere on the web.
 * Step 2 adds a removal signed by the account's identity, which a removed device
 * checks itself.
 */
export async function startDeviceRemoval(sessionToken: string | null, startLoginRequest: string) {
    const { user, token } = await requireDeviceSession(sessionToken);
    return startLogin(user.email, startLoginRequest, {
        purpose: 'devices',
        sessionTokenHash: hash(token),
        userId: user.id,
    });
}

export type DeviceRemovalProof = { attemptToken: string; finishLoginRequest: string };

async function checkDeviceRemoval(
    user: { id: string; credentialVersion: number },
    token: string,
    proof: DeviceRemovalProof,
) {
    await consumeBoundAttempt(
        'devices',
        user,
        token,
        proof,
        () => new AuthError('That password isn’t right. Check it and try again.', 403),
    );
}

/*
 * Removes one of the account's other devices: it is signed out at once and
 * needs the password to sign in again. Not the device asking; that is signing out.
 */
export async function removeDevice(
    sessionToken: string | null,
    deviceId: string,
    proof: DeviceRemovalProof,
) {
    const { user, token } = await requireDeviceSession(sessionToken);
    await checkDeviceRemoval(user, token, proof);
    const result = await authRepository.revokeDevice({
        userId: user.id,
        deviceId,
        sessionTokenHash: hash(token),
    });
    switch (result.status) {
        case 'ok':
            return { userId: user.id, removed: result.removed };
        case 'session':
            throw new AuthError('Sign in to see your devices.', 401);
        case 'missing':
            throw new AuthError('This device isn’t on your account.', 404);
        case 'current':
            throw new AuthError('This is the device you’re using. Sign out instead.', 409, {
                code: 'current',
            });
    }
}

/* Removes every device of the account but the one asking. */
export async function removeOtherDevices(
    sessionToken: string | null,
    proof: DeviceRemovalProof & {
        /* One other device to leave signed in: the one that approves for this one. */
        keep?: string;
    },
) {
    const { user, token } = await requireDeviceSession(sessionToken);
    await checkDeviceRemoval(user, token, proof);
    const result = await authRepository.revokeOtherDevices({
        userId: user.id,
        sessionTokenHash: hash(token),
        keepDeviceId: proof.keep ?? null,
    });
    if (result.status !== 'ok') throw new AuthError('Sign in to see your devices.', 401);
    return { userId: user.id, removed: result.removed };
}

/*
 * A security notice about the account's devices, by email. It cannot be turned
 * off, but it is bounded: past ten an hour for one account, notices are dropped
 * and the action they describe still happens. Never the device's name, address
 * or browser. Callers send it after the action, and a mail failure is theirs to
 * log; the action already happened.
 */
export type DeviceNoticeKind = Extract<
    SecurityNoticeKind,
    'new-device' | 'device-removed' | 'devices-removed' | 'password-attempts'
>;
export async function notifyDevices(
    userId: string,
    kind: DeviceNoticeKind,
    count?: number,
    at: Date = new Date(),
    /* How a new device signed in, when it passed a second step: the kind of method, never a name. */
    signedInWith?: string,
) {
    if (!(await authRepository.consumeDeviceNotice(userId))) return;
    const user = await authRepository.getUserById(userId);
    if (!user) return;
    // Every device too, within the same bound. A push problem is never the mail's.
    const pushed =
        kind === 'devices-removed'
            ? notify(userId, kind, { count: count ?? 1 })
            : notify(userId, kind, {});
    afterReply(pushed, (error: unknown) =>
        serverLog.error({
            message: 'Security notice push failed.',
            notifications: { kind, failure: error instanceof Error ? error.name : typeof error },
        }),
    );
    await sendSecurityNotice(user.email, {
        kind,
        when: noticeWhen(at),
        count,
        method: signedInWith,
        accountUrl: new URL('/app/settings/devices', authEnv.APP_ORIGIN).href,
    });
}

function decodeRecovery(input: RecoveryEnvelope, expectedVersion: number, keyVersion = 1) {
    if (
        input.version !== 1 ||
        input.keyVersion !== keyVersion ||
        input.recoveryVersion !== expectedVersion
    )
        throw new AuthError('Unsupported recovery key envelope.');
    return {
        version: 1,
        keyVersion,
        recoveryVersion: input.recoveryVersion,
        wrappingSalt: decodeField(input.wrappingSalt, 32),
        wrappingNonce: decodeField(input.wrappingNonce, 24),
        encryptedKey: decodeField(input.encryptedKey, 48),
        backupNonce: decodeField(input.backupNonce, 24),
        encryptedRecoveryKey: decodeField(input.encryptedRecoveryKey, 48),
        publicKey: decodeField(input.publicKey, 32),
    };
}
function encodeRecovery(
    key: NonNullable<Awaited<ReturnType<typeof authRepository.getRecoveryKey>>>,
): RecoveryEnvelope {
    return {
        version: 1,
        keyVersion: key.keyVersion,
        recoveryVersion: key.recoveryVersion,
        wrappingSalt: key.wrappingSalt.toString('base64url'),
        wrappingNonce: key.wrappingNonce.toString('base64url'),
        encryptedKey: key.encryptedKey.toString('base64url'),
        backupNonce: key.backupNonce.toString('base64url'),
        encryptedRecoveryKey: key.encryptedRecoveryKey.toString('base64url'),
        publicKey: key.publicKey.toString('base64url'),
    };
}
export async function getRecoveryBackup(sessionToken: string | null) {
    const { user } = await requireSession(sessionToken, 'Sign in to view your recovery key.');
    const key = await authRepository.getRecoveryKey(user.id);
    if (!key) throw new AuthError('This account does not have a recovery key.', 409);
    return { userId: user.id, recovery: encodeRecovery(key), confirmed: key.confirmedAt !== null };
}
/*
 * The recovery key for showing its phrase, to a session that proves the password again. The proof
 * is finished here and not only in the browser: a start that never finishes counts as a wrong
 * password (`limitBoundAttempts`), so an owner looking at their words would be warned of themselves.
 */
export async function openRecoveryBackup(sessionToken: string | null, proof: DeviceRemovalProof) {
    const { user, token } = await requireSession(
        sessionToken,
        'Sign in to view your recovery key.',
    );
    await checkDeviceRemoval(user, token, proof);
    return getRecoveryBackup(sessionToken);
}
export async function confirmRecoveryBackup(sessionToken: string | null, recoveryVersion: number) {
    const { user } = await requireSession(sessionToken, 'Sign in to confirm your recovery key.');
    if (!(await authRepository.confirmRecoveryKey(user.id, recoveryVersion)))
        throw new AuthError('Your recovery key changed. Save the current key.');
    return { success: true };
}
export async function startRecovery(
    enrollmentToken: string | null,
    registrationRequest: string,
    enrollmentId?: string,
) {
    const { enrollment } = await requireEnrollment(
        enrollmentToken,
        'recover',
        'Verify your email before recovering your account.',
        enrollmentId,
    );
    await limitEmail('recover-start', normalizeEmail(enrollment.email));
    const credential = await authRepository.findCredential(normalizeEmail(enrollment.email));
    const recovery = credential ? await authRepository.getRecoveryKey(credential.userId) : null;
    if (!credential || !recovery)
        throw new AuthError('No recovery key is available for this account.', 409);
    await ready;
    const setup = await serverSetup();
    let response;
    try {
        response = server.createRegistrationResponse({
            serverSetup: setup,
            userIdentifier: credential.userId,
            registrationRequest,
        });
    } catch {
        throw new AuthError('Could not start recovery. Please try again.');
    }
    const attemptToken = randomToken();
    await authRepository.createRecoveryAttempt({
        tokenHash: hash(attemptToken),
        userId: credential.userId,
        enrollmentId: enrollment.id,
        credentialVersion: credential.version,
        sealKeyId: await sealKeyId(),
        expiresAt: new Date(Date.now() + 5 * 60_000),
    });
    return {
        ...response,
        attemptToken,
        userId: credential.userId,
        credentialVersion: credential.version,
        profileVersion: OPAQUE_PROFILE_VERSION,
        recovery: encodeRecovery(recovery),
    };
}
export async function finishRecovery(
    enrollmentToken: string | null,
    input: RecoveryReset & { signature: string; enrollmentId?: string },
) {
    const { enrollment, token } = await requireEnrollment(
        enrollmentToken,
        'recover',
        'Your recovery session expired. Verify your email again.',
        input.enrollmentId,
    );
    const failure = () =>
        new AuthError('Couldn’t recover your account. Check your phrase and try again.');
    if (!TOKEN_PATTERN.test(input.attemptToken)) throw failure();
    const attempt = await authRepository.consumeRecoveryAttempt(hash(input.attemptToken));
    if (
        !attempt ||
        attempt.expiresAt.getTime() <= Date.now() ||
        attempt.userId !== input.userId ||
        attempt.enrollmentId !== enrollment.id ||
        attempt.credentialVersion !== input.credentialVersion
    )
        throw failure();
    const oldRecovery = await authRepository.getRecoveryKey(attempt.userId);
    if (!oldRecovery) throw failure();
    try {
        if (
            !(await verifyRecoveryReset(
                input,
                input.signature,
                oldRecovery.publicKey.toString('base64url'),
            ))
        )
            throw failure();
    } catch {
        throw failure();
    }
    if (
        input.envelope.envelopeVersion !== 1 ||
        input.envelope.keyVersion !== oldRecovery.keyVersion ||
        input.envelope.credentialVersion !== attempt.credentialVersion + 1
    )
        throw failure();
    await ready;
    try {
        const { startLoginRequest } = client.startLogin({ password: randomToken() });
        server.startLogin({
            serverSetup: await serverSetup(),
            userIdentifier: attempt.userId,
            registrationRecord: input.registrationRecord,
            startLoginRequest,
            identifiers: OPAQUE_IDENTIFIERS,
        });
    } catch {
        throw failure();
    }
    const { telling, send } = owing();
    const user = await authRepository.resetAccountPassword({
        userId: attempt.userId,
        enrollmentId: enrollment.id,
        enrollmentTokenHash: hash(token),
        credentialVersion: attempt.credentialVersion,
        registrationRecord: input.registrationRecord,
        profileVersion: OPAQUE_PROFILE_VERSION,
        serverSetupId: config().serverSetupId,
        envelope: {
            keyVersion: input.envelope.keyVersion,
            ...(await envelopeToStore(
                attempt.sealKeyId,
                attempt.userId,
                input.envelope.credentialVersion,
                {
                    wrappingSalt: decodeField(input.envelope.wrappingSalt, 32),
                    wrappingNonce: decodeField(input.envelope.wrappingNonce, 24),
                    encryptedKey: decodeField(input.envelope.encryptedKey, 48),
                },
            )),
        },
        recovery: decodeRecovery(
            input.recovery,
            oldRecovery.recoveryVersion + 1,
            oldRecovery.keyVersion,
        ),
        telling,
    });
    if (!user) throw failure();
    // Whoever did it could open the address's mail and had the phrase; the owner, if that was
    // someone else, hears of it here and nowhere else.
    send();
    return { user };
}

export async function getStorageAllowance(sessionToken: string | null) {
    const { user } = await requireSession(sessionToken, 'Sign in to view your storage allowance.');
    return { storage: await authRepository.getStorageAllowance(user.id) };
}

const WORKSPACE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function decodeWorkspaceGrant(
    input: { id: string; grant: WorkspaceKeyEnvelope },
    keyVersion?: number,
    workspaceKeyVersion?: number,
) {
    const grant = input.grant;
    if (
        grant.version !== 1 ||
        !WORKSPACE_ID_PATTERN.test(input.id) ||
        grant.workspaceId !== input.id ||
        !Number.isSafeInteger(grant.keyVersion) ||
        grant.keyVersion < 1 ||
        (keyVersion !== undefined && grant.keyVersion !== keyVersion) ||
        !Number.isSafeInteger(grant.workspaceKeyVersion) ||
        grant.workspaceKeyVersion < 1 ||
        (workspaceKeyVersion !== undefined && grant.workspaceKeyVersion !== workspaceKeyVersion)
    )
        throw new AuthError('Unsupported workspace key envelope.');
    return {
        id: input.id,
        grant: {
            version: 1 as const,
            keyVersion: grant.keyVersion,
            workspaceKeyVersion: grant.workspaceKeyVersion,
            wrappingSalt: decodeField(grant.wrappingSalt, 32),
            wrappingNonce: decodeField(grant.wrappingNonce, 24),
            encryptedKey: decodeField(grant.encryptedKey, 48),
        },
    };
}
function encodeWorkspaceGrant(
    grant: NonNullable<
        Awaited<ReturnType<typeof authRepository.getSecurityBundles>>
    >['workspaces'][number],
): SecurityWorkspaceGrant {
    return {
        version: 1,
        workspaceId: grant.workspaceId,
        groupId: grant.groupId,
        keyVersion: grant.keyVersion,
        workspaceKeyVersion: grant.workspaceKeyVersion,
        wrappingSalt: grant.wrappingSalt.toString('base64url'),
        wrappingNonce: grant.wrappingNonce.toString('base64url'),
        encryptedKey: grant.encryptedKey.toString('base64url'),
    };
}
export const servedIdentityVersion = (version: number) =>
    version === 3 ? (3 as const) : version === 2 ? (2 as const) : (1 as const);
/*
 * Someone's public identity as contacts and shares see it: every public key,
 * and the keys statement of versions 2 and 3. A version 1 identity (not yet
 * upgraded) has no ML-DSA key and no keys statement, and nothing about it is
 * trusted; its ML-KEM key is served bare, without the old binding.
 */
export function publicIdentityOf(i: {
    keyVersion: number;
    identityVersion: number;
    encryptionPublicKey: Buffer;
    signingPublicKey: Buffer;
    mlDsaPublicKey: Buffer | null;
    kemPublicKey: Buffer | null;
    keysSignature: Buffer | null;
}) {
    const b64 = (bytes: Buffer | null) => bytes?.toString('base64url') ?? null;
    return {
        keyVersion: i.keyVersion,
        identityVersion: servedIdentityVersion(i.identityVersion),
        encryptionPublicKey: i.encryptionPublicKey.toString('base64url'),
        signingPublicKey: i.signingPublicKey.toString('base64url'),
        mlDsaPublicKey: b64(i.mlDsaPublicKey),
        kemPublicKey: b64(i.kemPublicKey),
        keysSignature: b64(i.keysSignature),
    };
}

/*
 * An identity envelope's columns, refused unless well formed. An identity of
 * version 2 or 3 needs its ML-KEM and ML-DSA halves and a keys statement that
 * holds for `userId`; `current` (registration, initialization, upgrade,
 * succession) accepts version 2, and version 3 once the server's switch is on.
 * Version 1 is accepted only where an existing one is rewrapped (master-key
 * rotation), with its old KEM binding as stored.
 */
async function decodeIdentity(
    input: StoredIdentityEnvelope,
    keyVersion: number,
    userId: string,
    options: { current?: boolean } = {},
) {
    if (
        (input.version !== 1 && input.version !== 2 && input.version !== 3) ||
        (options.current && input.version !== 2 && !(input.version === 3 && identityV3.identity)) ||
        input.keyVersion !== keyVersion ||
        !Number.isSafeInteger(keyVersion) ||
        keyVersion < 1
    )
        throw new AuthError(
            input.version === 1
                ? 'Update HushOS to save changes.'
                : 'Unsupported identity version.',
            input.version === 1 ? 409 : 400,
            // What a new account with version 3 keys goes by, to begin with version 2 ones.
            input.version === 3 && !identityV3.identity ? { code: 'identity-version' } : undefined,
        );
    const common = {
        version: input.version,
        keyVersion,
        wrappingSalt: decodeField(input.wrappingSalt, 32),
        encryptionPublicKey: decodeField(input.encryptionPublicKey, 32),
        encryptionPrivateKeyNonce: decodeField(input.encryptionPrivateKeyNonce, 24),
        encryptedEncryptionPrivateKey: decodeField(input.encryptedEncryptionPrivateKey, 48),
        signingPublicKey: decodeField(input.signingPublicKey, 32),
        signingSeedNonce: decodeField(input.signingSeedNonce, 24),
        encryptedSigningSeed: decodeField(input.encryptedSigningSeed, 48),
    };
    if (input.version === 1)
        return {
            ...common,
            kemPublicKey: input.kem
                ? decodeField(input.kem.publicKey, SIZES.mlKem[768].publicKey)
                : null,
            kemSeedNonce: input.kem ? decodeField(input.kem.seedNonce, 24) : null,
            encryptedKemSeed: input.kem
                ? decodeField(input.kem.encryptedSeed, SIZES.mlKem[768].wrappedSeed)
                : null,
            kemSignature: input.kem?.signature
                ? decodeField(input.kem.signature, SIZES.ed25519.signature)
                : null,
            mlDsaPublicKey: null,
            mlDsaSeedNonce: null,
            encryptedMlDsaSeed: null,
            keysSignature: null,
        };
    if (!input.kem || !input.mlDsa || !input.keysSignature)
        throw new AuthError('An identity needs all four of its keys.', 400);
    const { version } = input;
    const kem = SIZES.mlKem[version === 3 ? 1024 : 768];
    const mlDsa = SIZES.mlDsa[version === 3 ? 87 : 65];
    const identity = {
        ...common,
        version,
        kemPublicKey: decodeField(input.kem.publicKey, kem.publicKey),
        kemSeedNonce: decodeField(input.kem.seedNonce, 24),
        encryptedKemSeed: decodeField(input.kem.encryptedSeed, kem.wrappedSeed),
        kemSignature: null,
        mlDsaPublicKey: decodeField(input.mlDsa.publicKey, mlDsa.publicKey),
        mlDsaSeedNonce: decodeField(input.mlDsa.seedNonce, 24),
        encryptedMlDsaSeed: decodeField(input.mlDsa.encryptedSeed, mlDsa.wrappedSeed),
        keysSignature: decodeField(input.keysSignature, SIZES.identity[version].hybridSignature),
    };
    if (!(await authRepository.identityKeysHold(userId, identity)))
        throw new AuthError('These keys are not signed by this identity.', 400);
    return identity;
}

/* One after another: an account may have a thousand, and each takes two signatures to check. */
async function decodeHistory(earlier: StoredIdentityEnvelope[], userId: string) {
    const decoded = [];
    for (const identity of earlier)
        decoded.push(await decodeIdentity(identity, identity.keyVersion, userId));
    return decoded;
}

/*
 * A group's only `billing` holder, or its last `members` holder with others
 * active, hands over before their account can go. Asked before the password
 * ceremony and again before billing stops, so a refusal never follows a
 * cancelled plan except in the narrow race the repository answers below.
 */
async function refuseWhileHoldingGroups(userId: string) {
    const blockers = await groupsRepository.deletionBlockers(userId);
    // The last member of a family with a plan still paid for: deleting would dissolve it.
    if (blockers.some((blocker) => blocker.reason === 'billed'))
        throw new AuthError(
            'Your family still has a paid plan. Cancel it on the family’s page at hushos.com first, or contact support.',
            409,
        );
    // In DESIGN.md's words: an organizer can't leave, and nor can a family's last manager.
    if (blockers.some((blocker) => blocker.reason === 'organizer'))
        throw new AuthError(
            'Make someone else the family’s organizer before deleting your account.',
            409,
        );
    if (blockers.length > 0)
        throw new AuthError(
            'Let someone else manage the family before deleting your account.',
            409,
        );
}

export async function startAccountDeletion(sessionToken: string | null, startLoginRequest: string) {
    const { user, token } = await requireSession(
        sessionToken,
        'Sign in before deleting your account.',
    );
    await refuseWhileHoldingGroups(user.id);
    return startLogin(user.email, startLoginRequest, {
        purpose: 'delete',
        sessionTokenHash: hash(token),
        userId: user.id,
    });
}
export async function finishAccountDeletion(
    sessionToken: string | null,
    input: {
        attemptToken: string;
        finishLoginRequest: string;
        twoStep?: StepInput;
        /* What they were told waits where this deletes (authRepository.deleteAccount). */
        waiting?: waitingRepository.WaitingTold[];
        /* Asked again: the links go off first, so that no sender can put this off for ever. */
        endLinks?: boolean;
    },
    /* Says whether it stopped a plan. */
    beforeDelete?: (userId: string) => Promise<boolean>,
) {
    const { user, token } = await requireSession(
        sessionToken,
        'Sign in before deleting your account.',
    );
    const failure = () =>
        new AuthError('Your account wasn’t deleted. Check your password and try again.');
    await refuseWhileHoldingGroups(user.id);
    await consumeBoundAttempt('delete', user, token, input, failure);
    // An account with two-step sign-in on is deleted only with its second step
    // (docs/two-step-design.md 4): after the password, and before anything billed to the
    // account is touched. A missing or wrong answer is refused here, with the plan as it was;
    // the repository spends the answer with the deletion, and refuses again if it must.
    let planStopped = false;
    const deleted = await withStep(
        { userId: user.id, sessionToken: token, purpose: 'delete', step: input.twoStep },
        async (twoStep) => {
            const deletion = {
                userId: user.id,
                credentialVersion: user.credentialVersion,
                sessionTokenHash: hash(token),
                twoStep,
                waiting: input.waiting,
            };
            // Only once nothing else would refuse the deletion.
            if (input.endLinks) {
                const would = await authRepository.deleteAccount({
                    ...deletion,
                    rehearse: 'checks',
                    waiting: null,
                });
                if (would !== true) return would;
                await authRepository.endLinksBeforeDeletion(user.id);
            }
            /*
             * Anything billed to the account stops before the account goes; an outage there leaves
             * the account in place rather than a subscription without an owner. A stopped plan
             * can't be brought back, so the whole deletion is rehearsed first: whatever would
             * refuse or fail it does so with the plan as it was. That can take a while (a large
             * account, a lock), and the step, the session or their family may have changed since
             * it was checked, so the checks are made once more right before the plan is stopped.
             */
            if (beforeDelete) {
                for (const rehearse of ['all', 'checks'] as const) {
                    const rehearsed = await authRepository.deleteAccount({ ...deletion, rehearse });
                    if (rehearsed !== true) return rehearsed;
                }
                planStopped = await beforeDelete(user.id);
            }
            return authRepository.deleteAccount(deletion);
        },
        (result) => result === true,
    ).catch((error: unknown) => {
        if (error instanceof waitingRepository.FilesWaitingError && planStopped)
            error.planStopped = 'account';
        // A step the repository refused after all (its code was used meanwhile, or the step was
        // turned on since the check above) is answered as the step's own refusal. Once billing
        // has stopped the refusal says so, rather than pretend nothing happened.
        if (planStopped && error instanceof AuthError && error.status === 403)
            throw new AuthError(
                'Your plan was stopped, but your account wasn’t deleted. It needs your second step.',
                403,
                { code: error.code },
            );
        throw error;
    });
    // Another holder may leave between the rehearsal and the deletion (docs/groups-server.md 3).
    // Billing has already stopped then; say so rather than pretend nothing happened.
    if (deleted !== true)
        throw (
            notDeleted(deleted, planStopped ? 'Your plan was stopped, but your' : 'Your') ??
            failure()
        );
    return { success: true };
}

/* Why the repository left the account in place, after `your`; null for what the password's failure says. */
function notDeleted(
    result: Awaited<ReturnType<typeof authRepository.deleteAccount>>,
    your: 'Your' | 'Your plan was stopped, but your',
) {
    switch (result) {
        case 'group-holder':
            return new AuthError(
                `${your} account wasn’t deleted: your family needs another organizer or manager first.`,
                409,
            );
        case 'unavailable':
            return new AuthError(`${your} account couldn’t be deleted just now. Try again.`, 503);
        // They became the payer of a renewing family plan after billing was checked (a resume landed).
        case 'pays':
            return new AuthError(
                `${your} account wasn’t deleted: you pay for a family plan. Hand over its billing or cancel it on the family’s page at hushos.com first.`,
                409,
            );
        // A change to the family plan they pay for was under way: the departure waits for it.
        case 'busy':
            return new AuthError(
                `${your} account wasn’t deleted: your family’s plan is changing. Try again in a moment.`,
                409,
            );
        default:
            return null;
    }
}

export async function getAccountSetup(sessionToken: string | null) {
    const { user } = await requireSession(sessionToken, 'Sign in to finish account setup.');
    return { missing: await authRepository.getAccountSetup(user.id) };
}

export async function initializeAccount(
    sessionToken: string | null,
    input: {
        recovery?: RecoveryEnvelope;
        identity?: StoredIdentityEnvelope;
        workspace?: { id: string; grant: WorkspaceKeyEnvelope };
    },
) {
    const { user, token } = await requireSession(sessionToken, 'Sign in to finish account setup.');
    const keyVersion = await authRepository.getAccountKeyVersion(user.id);
    if (!keyVersion) throw new AuthError('Sign in to finish account setup.', 401);
    const initialized = await authRepository.initializeAccount({
        userId: user.id,
        credentialVersion: user.credentialVersion,
        sessionTokenHash: hash(token),
        initialQuotaBytes: authEnv.INITIAL_STORAGE_QUOTA_BYTES,
        recovery: input.recovery ? decodeRecovery(input.recovery, 1, keyVersion) : undefined,
        identity: input.identity
            ? await decodeIdentity(input.identity, keyVersion, user.id, { current: true })
            : undefined,
        workspace: input.workspace
            ? decodeWorkspaceGrant(input.workspace, undefined, keyVersion)
            : undefined,
    });
    if (!initialized) throw new AuthError('Sign in to finish account setup.', 401);
    return { ok: true };
}

export async function startSecurityChange(
    sessionToken: string | null,
    input: {
        action: SecurityAction;
        startLoginRequest: string;
        registrationRequest: string;
    },
): Promise<ServerSecurityChallenge> {
    const { user, token } = await requireSession(
        sessionToken,
        'Sign in before changing account security.',
    );
    const bundles = await authRepository.getSecurityBundles(user.id);
    if (!bundles || bundles.envelope.credentialVersion !== user.credentialVersion)
        throw new AuthError('Unlock your account and finish recovery setup first.', 409);
    const challenge = await startLogin(user.email, input.startLoginRequest, {
        purpose: input.action,
        sessionTokenHash: hash(token),
        userId: user.id,
    });
    let registration;
    try {
        registration = server.createRegistrationResponse({
            serverSetup: await serverSetup(),
            userIdentifier: user.id,
            registrationRequest: input.registrationRequest,
        });
    } catch {
        throw new AuthError('Could not start the security change. Please try again.');
    }
    const e = bundles.envelope;
    const i = bundles.identity;
    return {
        ...challenge,
        ...registration,
        action: input.action,
        userId: user.id,
        envelope: await envelopeFromStore(e),
        recovery: encodeRecovery(bundles.recovery),
        workspaces: bundles.workspaces.map(encodeWorkspaceGrant),
        identity: encodeIdentity(i),
        identityHistory: bundles.identityHistory.map(encodeIdentity),
        settingsKey: encodeSettingsKey(bundles.settingsKey),
    };
}

/*
 * What a security change carries beyond the worker's own types: every earlier
 * identity and the settings key, since a master-key rotation must re-wrap
 * those under the new root too or what they open is lost with the old root.
 */
export type ServerSecurityChallenge = Omit<SecurityChallenge, 'identity' | 'identityHistory'> & {
    identity: StoredIdentityEnvelope;
    identityHistory: StoredIdentityEnvelope[];
    settingsKey: SettingsKeyEnvelope | null;
};
export type ServerSecurityUpdate = Omit<SecurityUpdate, 'identity' | 'identityHistory'> & {
    identity?: StoredIdentityEnvelope;
    identityHistory?: StoredIdentityEnvelope[];
    settingsKey?: SettingsKeyEnvelope;
};

export async function finishSecurityChange(
    sessionToken: string | null,
    input: ServerSecurityUpdate & {
        action: SecurityAction;
        attemptToken: string;
        twoStep?: StepInput;
        /*
         * Asked by a client that will take it: a session for this device, written with the
         * change when the change passes the second step, so the device is not asked for the
         * step again a moment later. Capped, and replaced by the sign-in that follows.
         */
        keepSession?: boolean;
    },
) {
    const { user, token } = await requireSession(
        sessionToken,
        'Sign in before changing account security.',
    );
    const failure = () =>
        new AuthError('That couldn’t be changed. Sign in again, then retry.', 409);
    const startedUnder = await consumeBoundAttempt(input.action, user, token, input, failure);
    // The replacement registration record must parse before anything is stored.
    try {
        const { startLoginRequest } = client.startLogin({ password: randomToken() });
        server.startLogin({
            serverSetup: await serverSetup(),
            userIdentifier: user.id,
            registrationRecord: input.registrationRecord,
            startLoginRequest,
            identifiers: OPAQUE_IDENTIFIERS,
        });
    } catch {
        throw failure();
    }
    const old = await authRepository.getSecurityBundles(user.id);
    if (!old) throw failure();
    const keyVersion = old.envelope.keyVersion + (input.action === 'master-key' ? 1 : 0);
    if (
        input.envelope.envelopeVersion !== 1 ||
        input.envelope.keyVersion !== keyVersion ||
        input.envelope.credentialVersion !== user.credentialVersion + 1 ||
        (input.action === 'password' ? input.recovery !== undefined : !input.recovery) ||
        (input.action === 'master-key' ? !input.identity : input.identity !== undefined) ||
        (input.action === 'master-key' ? !input.workspaces : input.workspaces !== undefined) ||
        (input.action !== 'master-key' &&
            (input.identityHistory !== undefined || input.settingsKey !== undefined))
    )
        throw failure();
    // The second step, for an account that has it on: after the password, and before the
    // first write. The repository spends the answer in the transaction that makes the change,
    // so a refused step never leaves a new credential behind.
    const replacement = randomToken();
    const { telling, send } = owing();
    // A part that does not decode stops the change for its own reason, after a right answer.
    const changed = await withStep(
        {
            userId: user.id,
            sessionToken: token,
            purpose: input.action,
            step: input.twoStep,
        },
        async (step) =>
            authRepository.changeAccountSecurity({
                userId: user.id,
                action: input.action,
                sessionTokenHash: hash(token),
                credentialVersion: user.credentialVersion,
                registrationRecord: input.registrationRecord,
                envelope: {
                    keyVersion,
                    ...(await envelopeToStore(
                        startedUnder,
                        user.id,
                        input.envelope.credentialVersion,
                        {
                            wrappingSalt: decodeField(input.envelope.wrappingSalt, 32),
                            wrappingNonce: decodeField(input.envelope.wrappingNonce, 24),
                            encryptedKey: decodeField(input.envelope.encryptedKey, 48),
                        },
                    )),
                },
                recovery: input.recovery
                    ? decodeRecovery(input.recovery, old.recovery.recoveryVersion + 1, keyVersion)
                    : undefined,
                // The identity keeps its own key version (or takes the root's, when higher); the
                // repository holds it to the current one, since a succession moves it on its own.
                identity: input.identity
                    ? await decodeIdentity(input.identity, input.identity.keyVersion, user.id)
                    : undefined,
                identityHistory:
                    input.identityHistory && (await decodeHistory(input.identityHistory, user.id)),
                settingsKey: input.settingsKey ? decodeSettingsKey(input.settingsKey) : undefined,
                workspaces: input.workspaces?.map((grant) =>
                    decodeWorkspaceGrant({ id: grant.workspaceId, grant }, keyVersion),
                ),
                twoStep: step,
                telling,
                // Only a change that passes the step can sign its own device back in, and only when asked.
                replacement:
                    input.keepSession && step
                        ? {
                              tokenHash: hash(replacement),
                              expiresAt: new Date(
                                  Date.now() + twoStepRepository.REPLACEMENT_SESSION_SECONDS * 1000,
                              ),
                          }
                        : undefined,
            }),
        (result) => result === true || result === 'replaced',
    );
    if (!changed) throw failure();
    // A rotation replaces the recovery phrase: the account is told that it did.
    send();
    return { success: true, sessionToken: changed === 'replaced' ? replacement : null };
}

export { afterReply, afterReplySettled } from './after-reply';
export * from './notifications';
export * from './two-step';
export { reportServerSetup } from './account-key-seal';
