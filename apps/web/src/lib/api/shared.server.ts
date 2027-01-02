import '@/lib/server-only';
import { EvlogError, parseError, log as serverLog, sanitizeFailure } from '@hushos/logging';
import { useRequest } from 'nitro/context';
import { Elysia, t, NotFound, ValidationError, ParseError } from 'elysia';
import * as auth from '@hushos/auth/server';
import {
    clientAddress,
    clientNetwork,
    guardAuthMutation,
    readEnrollmentToken,
    readSessionToken,
} from '@hushos/auth/http';
import * as billing from '@hushos/billing/server';
import { SIZES, base64urlLength } from '@hushos/crypto/sizes';
import { enqueue, queues } from '@hushos/jobs/client';
import {
    driveRepository,
    editLinksRepository,
    VISIT_TICKET_LENGTH,
    waitingRepository,
} from '@hushos/db';
import {
    CLIENT_HEADER,
    LINK_TOKEN_HEADER,
    MAX_WAITING_LINKS,
    MAX_KEPT_CONFIRM,
    MAX_COPIES_CHECK,
    MAX_MOVE_OUT_CHECK,
    BATCH_PART_URLS,
    MAX_PART_URLS_PER_REQUEST,
    MAX_SIGNATURE_BATCHES,
    MAX_TRASH_BATCH,
    MAX_UPLOAD_BATCH,
    checkClient,
    legacyMinimums,
    parseMinimums,
    UPDATE_WORDS,
} from '@hushos/drive/protocol';
import { REPORT_CATEGORIES } from '@hushos/drive/api';
import * as drive from '@hushos/drive/server';
import * as groups from '@hushos/groups/server';
import {
    GROUP_WRITE_HEADER,
    MAX_GRANTS_PER_CALL,
    MAX_ROTATIONS_PER_CALL,
    MAX_SEALS_PER_CALL,
} from '@hushos/groups/protocol';
import { followsGroupWrites, groupWriteMinimums } from '@/lib/groups/group-write-floor';
import { servedMinimums } from './client-floors';
import { HUSHOS_VERSION } from '@/lib/platform/version';
import { storageEnv } from '@hushos/env/storage';
import { CANCELLATION_REASONS } from '@hushos/billing/protocol';
import { appEnv } from '@hushos/env/app';
import { useLogger, useRequestId } from '@/lib/platform/server/logging.server';
// A non-literal status here would erase every response type Eden Treaty infers.
export const ERROR_CODES = [400, 401, 403, 404, 409, 422, 429, 500, 503] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
export function errorStatus(value: number): ErrorCode {
    return (ERROR_CODES as readonly number[]).includes(value) ? (value as ErrorCode) : 500;
}

/* Methods that change nothing: every other one is a write. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const requestContext = new Elysia({ name: 'hushos-api-context' })
    .derive(({ request }) => ({
        log: useLogger(),
        requestId: useRequestId(),
        // Read once per request; handlers hand the tokens to the auth domain.
        sessionToken: readSessionToken(request),
        enrollmentToken: readEnrollmentToken(request),
    }))
    .onError(({ error, status, request }) => {
        // A response that fails its own schema is this server's bug, never the caller's: logged,
        // and answered as an outage, not as "check your information". Nothing of it is sent.
        if (error instanceof ValidationError && error.type === 'response') {
            // Where it failed (a JSON pointer such as /identity/kem/signature), never the value.
            const first = (
                error.all as Array<{ path?: string; instancePath?: string }> | undefined
            )?.[0];
            useLogger().set({
                api: {
                    failure: 'response-schema',
                    at: (first?.instancePath ?? first?.path ?? '').slice(0, 120),
                },
            });
            useLogger().error(new Error('A response did not match its schema.'));
            return status(500, { message: 'Something went wrong. Try again in a moment.' });
        }
        // A route the API does not define is not an outage: nothing is logged as an error. Drive
        // and admin answer 501, never 404: their clients read a 404 as "this item is gone" and drop
        // what they hold, and an unknown route there means a client newer than this server.
        if (error instanceof NotFound)
            return /^\/api\/(drive|admin|groups|invitations|notifications)(\/|$)/.test(
                new URL(request.url).pathname,
            )
                ? status(501, {
                      message: 'This server needs an update first.',
                      code: 'unsupported' as const,
                  })
                : status(404, { message: 'Not found.' });
        if (error instanceof waitingRepository.FilesWaitingError)
            return status(409, {
                message: waitingWords(error),
                code: 'files-waiting' as const,
                data: {
                    waiting: error.waiting,
                    ...(error.planStopped ? { planStopped: true } : {}),
                },
            });
        if (new URL(request.url).pathname.startsWith('/api/auth/')) {
            if (error instanceof auth.AuthError) {
                // A 5xx is an operator problem (mail, database): say what kind, never what it said.
                if (error.status >= 500) {
                    useLogger().set({ auth: { failure: describeFailure(error) } });
                    useLogger().error(new Error('Authentication request failed.'));
                }
                return status(error.status, { message: error.message, code: error.code });
            }
            if (error instanceof ValidationError || error instanceof ParseError)
                return status(400, { message: 'Please check your information and try again.' });
            useLogger().set({ auth: { failure: describeFailure(error) } });
            useLogger().error(new Error('Authentication request failed.'));
            return status(503, {
                message: 'Authentication is temporarily unavailable. Please try again.',
            });
        }
        if (new URL(request.url).pathname.startsWith('/api/billing/')) {
            if (error instanceof billing.BillingError || error instanceof auth.AuthError) {
                if (error.status >= 500) {
                    useLogger().set({ billing: { failure: describeFailure(error) } });
                    useLogger().error(new Error('Billing request failed.'));
                }
                // A refused refresh is told apart, so the page can wait instead of failing.
                if (error.status === 429)
                    return status(429, { message: error.message, code: 'rate-limited' as const });
                // `in-family`: a personal plan refused while the person's storage is a family's.
                return error instanceof billing.BillingError && error.code
                    ? status(error.status, { message: error.message, code: error.code })
                    : status(error.status, { message: error.message });
            }
            if (error instanceof ValidationError || error instanceof ParseError)
                return status(400, { message: 'Please check your information and try again.' });
            useLogger().set({ billing: { failure: describeFailure(error) } });
            useLogger().error(new Error('Billing request failed.'));
            return status(503, {
                message: 'Billing is temporarily unavailable. Please try again.',
            });
        }
        // Notifications: every refusal with a code a client can act on (sign in again, set the
        // device up, drop a gone event, stop asking on a server with them off).
        if (/^\/api\/notifications(\/|$)/.test(new URL(request.url).pathname)) {
            if (error instanceof auth.AuthError) {
                const code =
                    error.status === 401
                        ? ('signed-out' as const)
                        : error.status === 409
                          ? ('no-device' as const)
                          : error.status === 404
                            ? ('gone' as const)
                            : error.status === 501
                              ? ('off' as const)
                              : ('invalid' as const);
                return status(error.status, { message: error.message, code });
            }
            if (error instanceof ValidationError || error instanceof ParseError)
                return status(400, {
                    message: 'Please check your information and try again.',
                    code: 'invalid' as const,
                });
            useLogger().set({ notifications: { failure: describeFailure(error) } });
            useLogger().error(new Error('Notifications request failed.'));
            return status(503, {
                message: 'Notifications are temporarily unavailable. Please try again.',
                code: 'unavailable' as const,
            });
        }
        if (/^\/api\/(groups|invitations)(\/|$)/.test(new URL(request.url).pathname)) {
            // Access ended between the domain's check and the write (requireStillWriter).
            // Never `not-member`, the code a client wipes the group on.
            if (error instanceof driveRepository.AccessEndedError)
                return error.reason === 'held'
                    ? status(409, {
                          message: 'Another manager paused your changes for now.',
                          code: 'held' as const,
                      })
                    : status(409, {
                          message: 'The group’s members changed. Reload and try again.',
                          code: 'members-changed' as const,
                      });
            if (error instanceof driveRepository.UpgradedIdentityError) {
                const { message, code, data } = drive.upgraded();
                return status(400, { message, code, data });
            }
            if (error instanceof groups.GroupError)
                return status(error.status, {
                    message: error.message,
                    code: error.code,
                    data: error.data,
                });
            if (error instanceof drive.DriveError)
                return status(error.status, {
                    message: error.message,
                    code: error.code,
                    data: error.data,
                });
            if (error instanceof auth.AuthError)
                return status(error.status, {
                    message: error.message,
                    code: error.status === 401 ? ('signed-out' as const) : ('forbidden' as const),
                });
            if (error instanceof ValidationError || error instanceof ParseError)
                return status(400, {
                    message: 'Please check your information and try again.',
                    code: 'invalid' as const,
                });
            useLogger().set({ group: { outcome: 'unavailable' }, failure: describeFailure(error) });
            useLogger().error(new Error('Group request failed.'));
            return status(503, {
                message: 'Groups are temporarily unavailable. Please try again.',
                code: 'unavailable' as const,
            });
        }
        if (/^\/api\/(drive|admin)\//.test(new URL(request.url).pathname)) {
            // A signed write from an identity still on version 1: an outdated build (see signedBy).
            // Access to a group area ended between the domain's check and the write.
            if (error instanceof driveRepository.AccessEndedError)
                return error.reason === 'held'
                    ? status(403, {
                          message: 'A group manager has paused changes to this folder.',
                          // Not `forbidden`: a hold lifts, and nothing about access ended.
                          code: 'held' as const,
                      })
                    : status(404, {
                          // Clients compare this whole sentence (iPhone's Files): keep it.
                          message: 'This item no longer exists.',
                          code: 'not-found' as const,
                      });
            if (error instanceof driveRepository.UpgradedIdentityError) {
                const { message, code, data } = drive.upgraded();
                return status(400, { message, code, data });
            }
            if (error instanceof driveRepository.NeedsIdentityV3Error) {
                const { message, code } = drive.needsIdentityV3();
                return status(400, { message, code });
            }
            if (error instanceof driveRepository.OutdatedIdentityError)
                return status(409, {
                    message: 'Update HushOS to save changes.',
                    code: 'unsupported' as const,
                });
            if (error instanceof drive.DriveError)
                return status(error.status, {
                    message: error.message,
                    code: error.code,
                    data: error.data,
                });
            if (error instanceof auth.AuthError)
                // The phones read this code: a 401 with it, or `signed-out`, tells them the server serves their version.
                return status(error.status, { message: error.message, code: 'forbidden' as const });
            if (error instanceof ValidationError || error instanceof ParseError)
                return status(400, {
                    message: 'Please check your information and try again.',
                    code: 'invalid' as const,
                });
            useLogger().set({ drive: { failure: describeFailure(error) } });
            useLogger().error(new Error('Drive request failed.'));
            return status(503, {
                message: 'Drive is temporarily unavailable. Please try again.',
                code: 'unavailable' as const,
            });
        }
        if (!(error instanceof EvlogError)) {
            useLogger().set({ failure: sanitizeFailure(error) });
            useLogger().error(new Error('Request failed.'));
        } else {
            useLogger().error(error);
            const parsed = parseError(error);
            return status(errorStatus(parsed.status), {
                message: parsed.message,
                why: parsed.why,
                fix: parsed.fix,
                link: parsed.link,
            });
        }
    })
    .as('global');

/* An app that says nothing of what waits has asked nobody about it, and can't: it needs an update. */
function waitingWords({ told, planStopped, waiting }: waitingRepository.FilesWaitingError) {
    if (planStopped === 'account')
        return 'Your plan was stopped, but your account wasn’t deleted: more files came in.';
    if (planStopped === 'leave')
        return 'Your plan was stopped, but you didn’t leave the family: more files came in.';
    // Of several drives, since no one drive has more (MAX_ADD_LINKS_PER_DRIVE): a family's folders.
    if (told && waiting.length > MAX_WAITING_LINKS)
        return `Files sent through more than ${MAX_WAITING_LINKS} links are waiting here. Delete the family’s folders one by one first.`;
    if (told) return 'More files came in.';
    const files = waiting.reduce((sum, one) => sum + one.files, 0);
    return files === 1
        ? '1 file sent through links is waiting here. Update HushOS to delete it.'
        : `${files} files sent through links are waiting here. Update HushOS to delete them.`;
}

/*
 * A device security notice, sent after the action and never awaited: the action
 * already happened, and a mail problem is the operator's. Logged by class and
 * code only, on the auth failure field the redaction allows.
 */
export function notifyDevices(
    log: ReturnType<typeof useLogger>,
    userId: string,
    kind: 'new-device' | 'device-removed' | 'devices-removed',
    count?: number,
    /* How a new device signed in, when it passed a second step. */
    signedInWith?: string,
) {
    auth.afterReply(
        auth.notifyDevices(userId, kind, count, undefined, signedInWith),
        (error: unknown) => {
            log.set({ auth: { failure: describeFailure(error) } });
            log.error(new Error('Security notice failed.'));
        },
    );
}

/* What the operator gets to see about a failure: the class, the machine code and where it was thrown. */
export function describeFailure(error: unknown) {
    const source =
        (error instanceof auth.AuthError || error instanceof billing.BillingError) &&
        error.cause instanceof Error
            ? error.cause
            : error;
    if (!(source instanceof Error)) return sanitizeFailure({ name: 'unknown' });
    const failure = sanitizeFailure(source)!;
    if (failure.kind !== 'unknown') return failure;
    return { ...failure, ...sanitizeFailure({ name: source.constructor.name }) };
}
/*
 * Who a request counts as, for every limit keyed on where it came from: its IPv4 address, or
 * its whole IPv6 /64, since one host can take any address in one.
 */
export function requestAddress(request: Request) {
    return clientNetwork(requestIp(request));
}
/*
 * The exact address, for what needs it and no limit does: Polar works out tax and currency from
 * it, and an anonymous report is told from another person's on the same network by it.
 */
export function requestIp(request: Request) {
    return clientAddress(request, useRequest().ip);
}

/* A creator's email as the operator typed it, held to the sign-up rule so a pending one can match. */
export function affiliateEmail(email: string | null | undefined) {
    return email?.trim() ? auth.normalizeEmail(email) : null;
}

export function requestCountry(request: Request) {
    const header = appEnv.TRUSTED_COUNTRY_HEADER;
    return header ? request.headers.get(header) : null;
}

/*
 * Every Drive request names its client; one below the minimum for that client (the
 * operator's, or what is turned on needs: client-floors.ts) is refused with 426 and
 * told how to update, before any work.
 */
const configuredMinimums = parseMinimums(storageEnv.DRIVE_CLIENT_MINIMUMS);
export const clientMinimums = servedMinimums(
    configuredMinimums,
    { pastKeys: storageEnv.DRIVE_PAST_KEYS_ENABLED },
    HUSHOS_VERSION,
);
export const legacyClientMinimums = legacyMinimums(configuredMinimums);
if (legacyClientMinimums.length > 0)
    serverLog.warn({
        message:
            'DRIVE_CLIENT_MINIMUMS has pre-1.0 protocol floors; they hold only clients from before 1.0.0. Use product versions such as web/1.0.0.',
        drive: { legacyClientMinimums },
    });
export function requireClient(
    request: Request,
    minimums: ReadonlyMap<string, string> = clientMinimums,
) {
    const check = checkClient(request.headers.get(CLIENT_HEADER), minimums);
    if (!check.ok)
        throw new drive.DriveError(
            check.status === 426 ? 'unsupported' : 'invalid',
            check.message,
            check.status,
        );
    return check.client;
}

/*
 * The same for the account's routes that hand out or take keys: signing in or up, recovery, a new password,
 * this account's identity, its contacts' and the settings that keep those. An app too old for the keys served
 * here would say that a contact's account changed, or that its own keys don't work, so it is told to update
 * instead. Asked only where there is a minimum, the operator's or that of something turned on: without one these
 * routes serve a request that names no client, as they always did.
 *
 * Never on a route somebody on an old app needs to get out or stay safe: the session check, signing out,
 * devices, approving a sign-in elsewhere, deleting the account.
 */
export function requireCurrentClient(
    request: Request,
    minimums: ReadonlyMap<string, string> = clientMinimums,
) {
    if (minimums.size === 0) return;
    const check = checkClient(request.headers.get(CLIENT_HEADER), minimums);
    if (check.ok) return;
    throw new auth.AuthError(check.status === 426 ? check.message : UPDATE_WORDS, 426, {
        code: 'unsupported',
    });
}

export const uuidSchema = t.String({
    pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
});
/* What the person was told waits in what they delete, link by link (@hushos/drive/api, WaitingTold). */
export const waitingSchema = t.Optional(
    t.Array(
        t.Object({
            linkId: uuidSchema,
            files: t.Integer({ minimum: 0, maximum: 2147483647 }),
            until: t.String({
                pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{6}Z$',
            }),
        }),
        { maxItems: MAX_WAITING_LINKS },
    ),
);
/* For what ends a family or an account. `endLinks`: turn the links there off first. */
export const endingFields = { waiting: waitingSchema, endLinks: t.Optional(t.Boolean()) };
export const epochSchema = t.Integer({ minimum: 1, maximum: 2147483646 });
/* The items of a batch trash or restore: drive.trashNodes checks the same again. */
export const nodeBatchSchema = t.Array(uuidSchema, {
    minItems: 1,
    maxItems: MAX_TRASH_BATCH,
    uniqueItems: true,
});
/* A clean-up's items, each with what it made (@hushos/crypto/made). */
export const madeBatchSchema = t.Array(
    t.Object({
        id: uuidSchema,
        // As the trash route answered it (toISOString).
        trashedAt: t.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$' }),
        key: t.String({ pattern: '^[0-9a-f]{64}$' }),
        count: t.Integer({ minimum: 1, maximum: 1_000_000 }),
        digest: t.String({ pattern: '^[0-9a-f]{64}$' }),
    }),
    { minItems: 1, maxItems: MAX_TRASH_BATCH },
);
/*
 * An item a key change set aside, at the change number the caller found that nothing opens it. One at a
 * time: a folder named with something in it would take that along, refused or not.
 */
export const frozenBatchSchema = t.Array(
    t.Object({ id: uuidSchema, changeSeq: t.Integer({ minimum: 1 }) }),
    { minItems: 1, maxItems: 1 },
);
/* Items a key change could not re-key, to look at; and the folders whose keys an earlier look gave. */
export const lookSchema = t.Object({
    items: t.Array(uuidSchema, { minItems: 1, maxItems: MAX_KEPT_CONFIRM }),
    had: t.Optional(
        t.Array(
            t.Object({
                nodeId: uuidSchema,
                keyEpoch: epochSchema,
                changeSeq: t.Integer({ minimum: 1 }),
            }),
            { maxItems: MAX_KEPT_CONFIRM },
        ),
    ),
});
/* Files to ask about, each at the version the device knows (drive.checkCopies checks the same again). */
export const copiesCheckSchema = t.Object({
    within: t.Optional(uuidSchema),
    items: t.Array(t.Object({ id: uuidSchema, versionId: uuidSchema }), {
        minItems: 1,
        maxItems: MAX_COPIES_CHECK,
    }),
});
/* Files somebody is about to move out of a drive (drive.checkMoveOut checks the same again). */
export const moveOutCheckSchema = t.Object({
    nodeIds: t.Array(uuidSchema, { minItems: 1, maxItems: MAX_MOVE_OUT_CHECK }),
});
/* Items the owner's device checked against every key kept for them, each at its change number. */
export const keptConfirmationsSchema = t.Array(
    t.Object({
        id: uuidSchema,
        changeSeq: t.Integer({ minimum: 1 }),
        everyKeptKeyIsThePresentOne: t.Literal(true),
    }),
    { minItems: 1, maxItems: MAX_KEPT_CONFIRM },
);
/* Items whose replaced records a manager's device compared, each at its change number. */
export const replacedConfirmationsSchema = t.Array(
    t.Object({ id: uuidSchema, changeSeq: t.Integer({ minimum: 1 }) }),
    { minItems: 1, maxItems: MAX_KEPT_CONFIRM },
);
/*
 * The seed a client-made id was derived from. Optional and loose here on
 * purpose: the domain derives the id again and answers a missing, malformed
 * or wrong seed alike, "This id was not made for this workspace".
 */
export const idSeedSchema = t.Optional(t.String({ maxLength: 64 }));
export const b64Schema = (length: number) =>
    t.String({ minLength: length, maxLength: length, pattern: '^[A-Za-z0-9_-]+$' });
/* Exactly `bytes` in Base64url: every length below that belongs to a suite is read from the table of sizes. */
export const bytesSchema = (bytes: number) => b64Schema(base64urlLength(bytes));
/* nonce || wrapped key; metadata is bounded by its column. */
export const keyEnvelopeSchema = bytesSchema(SIZES.keyEnvelope);
export const MAX_REPORT_OPERATORS = 500;
/* A report key envelope: hybrid, of either size, or the retired suite's, which the domain answers with 409. */
export const reportEnvelopeSchema = t.Union([
    bytesSchema(SIZES.report[1]),
    bytesSchema(SIZES.report[2]),
    bytesSchema(SIZES.reportV3),
]);
/* What a person of either identity version signs in a family, and an ML-DSA key of either set. */
export const personSignatureSchema = t.Union([
    bytesSchema(SIZES.identity[2].hybridSignature),
    bytesSchema(SIZES.identity[3].hybridSignature),
]);
export const mlDsaPublicKeySchema = t.Union([
    bytesSchema(SIZES.mlDsa[65].publicKey),
    bytesSchema(SIZES.mlDsa[87].publicKey),
]);
/*
 * A family share's or link's record (docs/family-sharing-design.md 2): its statement (at most
 * 1024 bytes), the maker's hybrid signature and ML-DSA key, Base64url.
 */
export const shareRecordSchema = t.Object({
    statement: t.String({ minLength: 1, maxLength: 1366, pattern: '^[A-Za-z0-9_-]+$' }),
    signature: personSignatureSchema,
    granterMlDsaPublicKey: mlDsaPublicKeySchema,
});
/*
 * A share envelope of any suite by length, so a client still sealing an older
 * suite hears 409 "Update HushOS to share" from the domain rather than a bare
 * 400.
 */
export const shareEnvelopeSchema = t.Union([
    bytesSchema(SIZES.share[1]),
    bytesSchema(SIZES.share[2]),
    bytesSchema(SIZES.share[3]),
    bytesSchema(SIZES.share[4]),
    bytesSchema(SIZES.shareV5['87-1024']),
    bytesSchema(SIZES.shareV5['87-768']),
    bytesSchema(SIZES.shareV5['65-1024']),
]);
/* An address with the list of the file's hashes (AddressView in packages/drive/src/api.ts). */
export const askedForHashes = t.Optional(t.Literal('1'));
/* A version envelope of suites 2 and 3: the content key sealed with the sizes. */
export const versionEnvelopeSchema = bytesSchema(SIZES.versionEnvelope[3]);
/* One of a suite that uploads are taken in: suite 4's is longer, and the domain holds each to its own. */
export const sealedVersionSchema = t.Union([
    versionEnvelopeSchema,
    bytesSchema(SIZES.versionEnvelopeV4),
]);
/* A version envelope of any suite; the domain holds it to the object's. */
export const anyVersionEnvelopeSchema = t.String({
    minLength: base64urlLength(SIZES.versionEnvelope[1]),
    maxLength: base64urlLength(SIZES.versionEnvelopeV4),
    pattern: '^[A-Za-z0-9_-]+$',
});
export const metadataEnvelopeSchema = t.String({
    minLength: 56,
    maxLength: 5515,
    pattern: '^[A-Za-z0-9_-]+$',
});
/* A workspace document envelope: 42 bytes at least, 1 MiB and its framing at most, Base64url. */
export const documentEnvelopeSchema = t.String({
    minLength: 56,
    maxLength: 1398155,
    pattern: '^[A-Za-z0-9_-]+$',
});
export const documentKindSchema = t.String({ pattern: '^[a-z][a-z0-9-]{0,31}$' });
/* An Ed25519 signature; the domain checks it against the signer's current key. */
export const signatureSchema = bytesSchema(SIZES.writerSignature[1]);
/* An account's signature over a record it writes, in version 1 or 2 of the statements. */
export const recordSignatureSchema = t.Union([
    signatureSchema,
    bytesSchema(SIZES.writerSignature[2]),
]);
/* The lattice halves of at most `records` records (SignatureHalves in packages/drive/src/api.ts). */
export const halvesSchema = (records: number) =>
    t.Optional(
        t.Object({
            batches: t.Array(
                t.Object({
                    count: t.Integer({ minimum: 1, maximum: 256 }),
                    signature: bytesSchema(SIZES.mlDsa[87].signature),
                }),
                { minItems: 1, maxItems: Math.min(records, MAX_SIGNATURE_BATCHES) },
            ),
            records: t.Array(
                t.Object({
                    id: bytesSchema(32),
                    batch: t.Integer({ minimum: 0, maximum: MAX_SIGNATURE_BATCHES - 1 }),
                    index: t.Integer({ minimum: 0, maximum: 255 }),
                    // Eight digests at the most; none for a record alone in its batch.
                    path: t.String({
                        maxLength: base64urlLength(256),
                        pattern: '^[A-Za-z0-9_-]*$',
                    }),
                }),
                { minItems: 1, maxItems: records },
            ),
        }),
    );
/* A person's hybrid signature: Ed25519 then ML-DSA-65. */
export const hybridSignatureSchema = bytesSchema(SIZES.identity[2].hybridSignature);
export const nodeEnvelopesSchema = {
    keyEpoch: epochSchema,
    parentKeyEpoch: epochSchema,
    keyEnvelope: keyEnvelopeSchema,
    metadataEnvelope: metadataEnvelopeSchema,
    metadataSignature: recordSignatureSchema,
};
export const cursorSchema = t.Optional(uuidSchema);
/* The trash pages on its own order, so its cursor is the last row's place in it, not an id. */
export const trashCursorSchema = t.Optional(
    t.String({ maxLength: 64, pattern: driveRepository.TRASH_CURSOR_PATTERN }),
);
/* What comes through a link may take this many bytes, as a decimal string; null for no limit of its own. */
export const linkSpaceSchema = t.Nullable(t.String({ pattern: '^[0-9]{1,16}$' }));
export const visitTicketSchema = t.String({
    minLength: VISIT_TICKET_LENGTH,
    maxLength: VISIT_TICKET_LENGTH,
    pattern: '^[A-Za-z0-9_-]+$',
});
export const linkTokenSchema = t.String({
    minLength: 43,
    maxLength: 43,
    pattern: '^[A-Za-z0-9_-]+$',
});
/* A link visitor's token travels in a header, never the path: proxies log paths. */
export const linkHeadersSchema = t.Object({ [LINK_TOKEN_HEADER]: linkTokenSchema });
export const linkSaltSchema = t.String({
    minLength: 22,
    maxLength: 22,
    pattern: '^[A-Za-z0-9_-]+$',
});
// 104 or 136 bytes: 139 or 182 Base64url characters; the server checks the exact lengths.
export const linkSecretSchema = t.String({
    minLength: 139,
    maxLength: 182,
    pattern: '^[A-Za-z0-9_-]+$',
});
export const uploadNodeSchema = t.Union([
    t.Object({
        existing: t.Literal(false),
        id: uuidSchema,
        idSeed: idSeedSchema,
        parentId: uuidSchema,
        ...nodeEnvelopesSchema,
    }),
    t.Object({
        existing: t.Literal(true),
        id: uuidSchema,
        keyEpoch: epochSchema,
        expectedVersionId: t.Nullable(uuidSchema),
        // An editor's save: the folder the file was in when it was checked (begin and complete refuse a move).
        expectedParentId: t.Optional(t.Nullable(uuidSchema)),
        // A save from an editing session, and the session's own version it amends (docs/editing-design.md section 6).
        editSessionId: t.Optional(t.Nullable(uuidSchema)),
        amends: t.Optional(t.Nullable(uuidSchema)),
    }),
]);
/* The name of a file's key (@hushos/crypto/history): which one a record is sealed under. */
export const keyNameSchema = bytesSchema(16);
/* An earlier version restored as a new one: its record under the file's present key, in the suite its bytes have. */
export const restoredVersionSchema = t.Object({
    nodeId: uuidSchema,
    keyEnvelope: keyEnvelopeSchema,
    fromVersionId: uuidSchema,
    expectedVersionId: uuidSchema,
    versionId: uuidSchema,
    versionIdSeed: idSeedSchema,
    contentKeyEnvelope: anyVersionEnvelopeSchema,
    keyId: t.Optional(keyNameSchema),
    versionSignature: recordSignatureSchema,
});
/* What every begun upload says of its version and its object. */
export const uploadFieldsSchema = {
    versionId: uuidSchema,
    versionIdSeed: idSeedSchema,
    objectId: uuidSchema,
    objectIdSeed: idSeedSchema,
    contentKeyEnvelope: versionEnvelopeSchema,
    keyId: t.Optional(keyNameSchema),
    versionSignature: recordSignatureSchema,
    contentNonce: t.String({
        minLength: 22,
        maxLength: 22,
        pattern: '^[A-Za-z0-9_-]+$',
    }),
    contentSuite: t.Integer({ minimum: 1, maximum: 255 }),
    // One past MAX_PARTS is refused by its handler, which says how large a file may be.
    chunkCount: t.Integer({ minimum: 1, maximum: 2147483647 }),
    ciphertextSize: t.String({ pattern: '^[0-9]{1,16}$' }),
};
/* In suite 4: a part, by the hash of its bytes as they will be sent (HashedPart in packages/drive/src/api.ts). */
export const hashedPartSchema = t.Object({
    partNumber: t.Integer({ minimum: 1, maximum: 10_000 }),
    sha256: bytesSchema(32),
    md5: t.Optional(bytesSchema(16)),
});
/* A begin in any suite that is taken: the domain holds it to its own. */
export const beginFieldsSchema = {
    ...uploadFieldsSchema,
    contentKeyEnvelope: sealedVersionSchema,
    versionSignature: t.Optional(recordSignatureSchema),
    parts: t.Optional(t.Array(hashedPartSchema, { maxItems: MAX_PART_URLS_PER_REQUEST })),
};
/* The same in a batch, with fewer parts of each file. */
export const batchFieldsSchema = {
    ...beginFieldsSchema,
    parts: t.Optional(t.Array(hashedPartSchema, { maxItems: BATCH_PART_URLS })),
};
/* A file of a batch: the folder is the batch's, and nothing of an editor's save is taken. */
export const batchNodeSchema = t.Union([
    t.Object({
        existing: t.Literal(false),
        id: uuidSchema,
        idSeed: idSeedSchema,
        ...nodeEnvelopesSchema,
    }),
    t.Object({
        existing: t.Literal(true),
        id: uuidSchema,
        keyEpoch: epochSchema,
        expectedVersionId: uuidSchema,
    }),
]);
export const uploadBatchSize = { minItems: 1, maxItems: MAX_UPLOAD_BATCH };
/* Who may open the folder, as a digest (AudienceDigest in packages/drive/src/api.ts). */
export const audienceSchema = bytesSchema(32);
/* A file's name record, sealed again as its upload ends (completeUpload). */
export const completedNameSchema = t.Object({
    metadataVersion: epochSchema,
    keyEpoch: epochSchema,
    metadataEnvelope: metadataEnvelopeSchema,
    metadataSignature: recordSignatureSchema,
    changeSeq: t.Optional(t.Integer({ minimum: 1 })),
});
export const uploadAttachSchema = t.Union([
    t.Object({
        mode: t.Literal('same-node'),
        keyEpoch: epochSchema,
        contentKeyEnvelope: sealedVersionSchema,
        keyId: t.Optional(keyNameSchema),
        versionSignature: recordSignatureSchema,
    }),
    t.Object({
        mode: t.Literal('sibling'),
        node: t.Object({
            id: uuidSchema,
            idSeed: idSeedSchema,
            parentId: uuidSchema,
            ...nodeEnvelopesSchema,
        }),
        contentKeyEnvelope: sealedVersionSchema,
        keyId: t.Optional(keyNameSchema),
        versionSignature: recordSignatureSchema,
    }),
]);
export const partSchema = t.Object({
    partNumber: t.Integer({ minimum: 1, maximum: 10_000 }),
    etag: t.String({ minLength: 1, maxLength: 256 }),
});

export const cancellationSchema = t.Object({
    reason: t.Optional(t.UnionEnum(CANCELLATION_REASONS)),
    comment: t.Optional(t.String({ maxLength: 500 })),
});

export const emailSchema = t.String({
    minLength: 3,
    maxLength: 254,
    pattern: auth.EMAIL_ADDRESS_PATTERN.source,
});
/* What every report says, whatever it is about. */
export const reportFieldsSchema = {
    id: uuidSchema,
    reportIdSeed: idSeedSchema,
    category: t.UnionEnum(REPORT_CATEGORIES),
    reason: t.String({ minLength: 1, maxLength: 2000 }),
    reporterEmail: t.Nullable(emailSchema),
    keys: t.Array(
        t.Object({ operatorUserId: uuidSchema, keyEnvelope: reportEnvelopeSchema }),
        // One envelope per current operator; an instance with more operators than this cannot take reports.
        { minItems: 1, maxItems: MAX_REPORT_OPERATORS },
    ),
};
export const opaqueMessage = t.String({ minLength: 1, maxLength: 4096 });
export const tokenSchema = t.String({ minLength: 43, maxLength: 43, pattern: '^[A-Za-z0-9_-]+$' });
export const envelopeSchema = t.Object({
    envelopeVersion: t.Literal(1),
    keyVersion: t.Integer({ minimum: 1, maximum: 2147483646 }),
    credentialVersion: t.Integer({ minimum: 1, maximum: 2147483646 }),
    wrappingSalt: tokenSchema,
    wrappingNonce: t.String({ minLength: 32, maxLength: 32 }),
    encryptedKey: t.String({ minLength: 64, maxLength: 64 }),
});

export const recoverySchema = t.Object({
    version: t.Literal(1),
    keyVersion: t.Integer({ minimum: 1, maximum: 2147483646 }),
    recoveryVersion: t.Integer({ minimum: 1, maximum: 2147483646 }),
    wrappingSalt: tokenSchema,
    wrappingNonce: t.String({ minLength: 32, maxLength: 32 }),
    encryptedKey: t.String({ minLength: 64, maxLength: 64 }),
    backupNonce: t.String({ minLength: 32, maxLength: 32 }),
    encryptedRecoveryKey: t.String({ minLength: 64, maxLength: 64 }),
    publicKey: tokenSchema,
});

/* The fields every identity version shares: the X25519 and Ed25519 halves under the root. */
export const identityCommon = {
    keyVersion: t.Integer({ minimum: 1, maximum: 2147483646 }),
    wrappingSalt: tokenSchema,
    encryptionPublicKey: tokenSchema,
    encryptionPrivateKeyNonce: t.String({ minLength: 32, maxLength: 32 }),
    encryptedEncryptionPrivateKey: t.String({ minLength: 64, maxLength: 64 }),
    signingPublicKey: tokenSchema,
    signingSeedNonce: t.String({ minLength: 32, maxLength: 32 }),
    encryptedSigningSeed: t.String({ minLength: 64, maxLength: 64 }),
};
const wrappedKemSeed = base64urlLength(SIZES.mlKem[768].wrappedSeed);
const ed25519Signature = base64urlLength(SIZES.ed25519.signature);
/* An ML-KEM-768 public key and its wrapped seed. */
export const kemHalf = {
    publicKey: bytesSchema(SIZES.mlKem[768].publicKey),
    seedNonce: t.String({ minLength: 32, maxLength: 32 }),
    encryptedSeed: t.String({ minLength: wrappedKemSeed, maxLength: wrappedKemSeed }),
};
/* A half kept as its seed: the public key, and the seed wrapped with its nonce apart. */
const seedHalf = (sizes: { publicKey: number; wrappedSeed: number }) =>
    t.Object({
        publicKey: bytesSchema(sizes.publicKey),
        seedNonce: t.String({ minLength: 32, maxLength: 32 }),
        encryptedSeed: bytesSchema(sizes.wrappedSeed),
    });
/* Version 3 (docs/identity-v3-design.md): version 2's fields with the larger keys. */
export const identityV3Schema = t.Object({
    version: t.Literal(3),
    ...identityCommon,
    kem: seedHalf(SIZES.mlKem[1024]),
    mlDsa: seedHalf(SIZES.mlDsa[87]),
    keysSignature: bytesSchema(SIZES.identity[3].hybridSignature),
});
/*
 * Version 2 (docs/identity-pq-design.md): all four halves and the keys
 * statement, a hybrid signature. The domain takes version 3 for a new identity
 * only with the server's switch on. Version 1 is accepted only where an
 * existing one is rewrapped (master-key rotation, its history); the domain
 * refuses it anywhere a new identity is stored.
 */
export const identitySchema = t.Union([
    t.Object({
        version: t.Literal(2),
        ...identityCommon,
        kem: t.Object(kemHalf),
        mlDsa: seedHalf(SIZES.mlDsa[65]),
        keysSignature: hybridSignatureSchema,
    }),
    identityV3Schema,
    t.Object({
        version: t.Literal(1),
        ...identityCommon,
        kem: t.Optional(
            t.Nullable(
                t.Object({
                    ...kemHalf,
                    signature: t.Optional(
                        t.Nullable(
                            t.String({ minLength: ed25519Signature, maxLength: ed25519Signature }),
                        ),
                    ),
                }),
            ),
        ),
    }),
]);

/* Of the account key that what a request brings is sealed under. */
export const accountKeyVersionSchema = t.Integer({ minimum: 1, maximum: 2147483646 });

/* The settings key wrapped under the account root: a 24-byte nonce and the 48-byte sealed key. */
export const settingsKeySchema = t.Object({
    nonce: t.String({ minLength: 32, maxLength: 32, pattern: '^[A-Za-z0-9_-]+$' }),
    ciphertext: t.String({ minLength: 64, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' }),
});

export const workspaceIdSchema = t.String({
    pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
});
export const workspaceKeySchema = t.Object({
    version: t.Literal(1),
    workspaceId: workspaceIdSchema,
    keyVersion: t.Integer({ minimum: 1, maximum: 2147483646 }),
    workspaceKeyVersion: t.Integer({ minimum: 1, maximum: 2147483646 }),
    wrappingSalt: tokenSchema,
    wrappingNonce: t.String({ minLength: 32, maxLength: 32 }),
    encryptedKey: t.String({ minLength: 64, maxLength: 64 }),
});
export const workspaceSetupSchema = t.Object({ id: workspaceIdSchema, grant: workspaceKeySchema });

/* A re-keyed record's part of a rotation: the origin's wrapped key and the rekeyed statement's signature. */
export const rekeySchema = t.Object({
    originKeyEnvelope: keyEnvelopeSchema,
    signature: recordSignatureSchema,
});
/*
 * The kinds of link the asking device knows, `viewer,editor`. A device that names none knows view
 * links only, and a kind this server doesn't know is no error (packages/db rotations.ts).
 */
export const linkRolesQuery = t.Optional(t.String({ maxLength: 128 }));
/* That the asking app carries files' past keys through a key change (packages/drive server.ts, pastKeysFor). */
export const pastKeysQuery = t.Optional(t.Literal('1'));
/* As many past keys as a file may come with: one for each key change its versions cover. */
const pastKeys = { maxItems: 1000 };
const ringSchema = t.Object({
    keyId: keyNameSchema,
    entries: t.Array(
        t.Object({
            keyId: keyNameSchema,
            keyEnvelope: t.Nullable(bytesSchema(SIZES.historyEntry)),
        }),
        pastKeys,
    ),
    closes: t.Array(t.Object({ keyId: keyNameSchema, signature: recordSignatureSchema }), pastKeys),
    named: t.Array(
        t.Object({
            versionId: uuidSchema,
            key: t.Nullable(t.Object({ id: keyNameSchema, epoch: epochSchema })),
        }),
        { maxItems: 1000 },
    ),
    fromBefore: t.Optional(t.Literal(true)),
});
/* An edit link sealed again (ResealedLink in @hushos/drive/api): in a key change, and outside one. */
export const resealedFields = {
    linkEnvelope: t.Optional(keyEnvelopeSchema),
    word: t.Optional(bytesSchema(SIZES.linkWriter.word)),
    writerRecord: t.Optional(
        t.Object({
            envelope: bytesSchema(SIZES.linkWriter.record),
            keyVersion: t.Nullable(epochSchema),
        }),
    ),
};
/* A node of a rotation batch, and a group area root's rotation. */
export const rotatedNodeSchema = t.Object({
    id: uuidSchema,
    changeSeq: t.Integer({ minimum: 0 }),
    parentKeyEpoch: epochSchema,
    keyEnvelope: keyEnvelopeSchema,
    rotated: t.Nullable(
        t.Object({
            // Null or absent: carried as it is.
            metadataEnvelope: t.Optional(t.Nullable(metadataEnvelopeSchema)),
            metadataFromKept: t.Optional(t.Nullable(t.Integer({ minimum: 1 }))),
            metadataFromReplaced: t.Optional(t.Nullable(t.Integer({ minimum: 1 }))),
            hold: t.Optional(t.Boolean()),
            againAt: t.Optional(t.Nullable(epochSchema)),
            // Its key wrapped as it should have been before: a holder's, for a child put right.
            prevKeyEnvelope: t.Optional(keyEnvelopeSchema),
            // Optional beside a re-key (docs/integrity-design.md, "Re-keyed records").
            metadataSignature: t.Optional(t.Nullable(recordSignatureSchema)),
            metadataRekey: t.Optional(t.Nullable(rekeySchema)),
            metadataDropOrigin: t.Optional(t.Boolean()),
            versions: t.Array(
                t.Object({
                    id: uuidSchema,
                    contentKeyEnvelope: t.Optional(t.Nullable(anyVersionEnvelopeSchema)),
                    signature: t.Optional(t.Nullable(recordSignatureSchema)),
                    rekey: t.Optional(t.Nullable(rekeySchema)),
                    dropOrigin: t.Optional(t.Boolean()),
                    fromReplaced: t.Optional(t.Boolean()),
                }),
                { maxItems: 1000 },
            ),
            // As many as an item may have (packages/db drive.ts), so its key change fits one node.
            shares: t.Array(
                t.Object({
                    id: uuidSchema,
                    shareEnvelope: shareEnvelopeSchema,
                    // In a family folder: the node's current key sealed again by the walker, which
                    // packages/db rotations.ts keeps where the walker isn't the share's granter.
                    prevShareEnvelope: t.Optional(shareEnvelopeSchema),
                }),
                { maxItems: driveRepository.MAX_SHARES_PER_NODE },
            ),
            links: t.Array(
                t.Object({
                    id: uuidSchema,
                    linkEnvelope: keyEnvelopeSchema,
                    secretEnvelope: linkSecretSchema,
                }),
                { maxItems: driveRepository.MAX_LINKS_PER_NODE },
            ),
            // The edit links, whose secret is not under the item's key.
            editLinks: t.Optional(
                t.Array(
                    t.Object({
                        ...resealedFields,
                        id: uuidSchema,
                        generation: epochSchema,
                        linkEnvelope: keyEnvelopeSchema,
                    }),
                    { maxItems: editLinksRepository.MAX_EDIT_LINKS_PER_NODE },
                ),
            ),
            unsealableLinks: t.Array(uuidSchema, {
                maxItems: driveRepository.MAX_LINKS_PER_NODE,
            }),
            // The kinds of link the device knows, as `linkRolesQuery`: it ends no other.
            linkRoles: t.Optional(t.Array(t.String({ maxLength: 16 }), { maxItems: 8 })),
            // A file's past keys, in a change that carries them.
            ring: t.Optional(t.Nullable(ringSchema)),
        }),
    ),
});

/*
 * Groups (docs/groups-server.md 4). Every field has its exact Base64url length;
 * a statement is at most 4 MiB (5,592,406 characters).
 */
export const versionSchema = t.Integer({ minimum: 1, maximum: 9007199254740991 });
export const revisionSchema = t.Integer({ minimum: 1, maximum: 9007199254740991 });
export const digestSchema = b64Schema(43);
export const signedStatementSchema = t.Object({
    statement: t.String({ minLength: 1, maxLength: 5592406, pattern: '^[A-Za-z0-9_-]+$' }),
    signature: t.Object({
        ed25519: bytesSchema(SIZES.ed25519.signature),
        mlDsa: t.Union([
            bytesSchema(SIZES.mlDsa[65].signature),
            bytesSchema(SIZES.mlDsa[87].signature),
        ]),
    }),
    signerSignature: personSignatureSchema,
});
export const groupRoleSchema = t.Union([
    t.Literal('billing'),
    t.Literal('guardian'),
    t.Literal('members'),
]);
/* A family's seals, in each form two people's keys may ask for; the domain holds each to its two people. */
export const keySealSchema = t.Union([
    bytesSchema(SIZES.group[1].keySeal),
    bytesSchema(SIZES.groupV2.keySeal['87-1024']),
    bytesSchema(SIZES.groupV2.keySeal['87-768']),
    bytesSchema(SIZES.groupV2.keySeal['65-1024']),
]);
export const areaGrantSchema = t.Union([
    bytesSchema(SIZES.group[1].areaGrant),
    bytesSchema(SIZES.groupV2.areaGrant['87-1024']),
    bytesSchema(SIZES.groupV2.areaGrant['87-768']),
    bytesSchema(SIZES.groupV2.areaGrant['65-1024']),
]);
export const sealSchema = t.Object({
    groupKeyVersion: versionSchema,
    holderUserId: uuidSchema,
    holderKeyVersion: versionSchema,
    rosterVersion: versionSchema,
    rosterDigest: digestSchema,
    envelope: keySealSchema,
});
export const grantSchema = t.Object({
    workspaceId: uuidSchema,
    workspaceKeyVersion: versionSchema,
    granteeUserId: uuidSchema,
    granteeKeyVersion: versionSchema,
    rosterVersion: versionSchema,
    rosterDigest: digestSchema,
    envelope: areaGrantSchema,
});
export const areaRootSchema = t.Object({
    id: uuidSchema,
    idSeed: t.String({ maxLength: 64 }),
    ...nodeEnvelopesSchema,
});
export const areaSchema = t.Object({
    workspaceId: uuidSchema,
    idSeed: t.String({ maxLength: 64 }),
    root: areaRootSchema,
    halves: halvesSchema(1),
    selfGrant: workspaceKeySchema,
});
export const rotationSchema = t.Object({
    workspaceId: uuidSchema,
    fromVersion: versionSchema,
    toVersion: versionSchema,
    targetEpoch: epochSchema,
    root: rotatedNodeSchema,
    halves: halvesSchema(1),
    // The root's old key under the new area key (docs/groups-server.md 8).
    previousRootKeyEnvelope: keyEnvelopeSchema,
    selfGrant: workspaceKeySchema,
    /*
     * The area's workspace documents re-sealed under the new key, one per document it holds
     * (docs/groups-server.md 8). No item cap of their own: the body cap counts what the
     * group's areas store, and the repository refuses any kind the area does not hold.
     */
    documents: t.Array(
        t.Object({
            kind: documentKindSchema,
            version: t.Integer({ minimum: 1, maximum: 2147483646 }),
            envelope: documentEnvelopeSchema,
        }),
    ),
});
export const rosterCallFields = {
    expectedRevision: revisionSchema,
    roster: signedStatementSchema,
    succession: t.Optional(signedStatementSchema),
    seals: t.Optional(t.Array(sealSchema, { maxItems: MAX_SEALS_PER_CALL })),
    grants: t.Optional(t.Array(grantSchema, { maxItems: MAX_GRANTS_PER_CALL })),
    rotations: t.Optional(t.Array(rotationSchema, { maxItems: MAX_ROTATIONS_PER_CALL })),
};
export const groupParams = t.Object({ id: uuidSchema });
/* The lapsed plans (subscription ids) a leave or a removal was confirmed to end. */
export const endsLapsedSchema = t.Optional(t.Array(t.String({ maxLength: 100 }), { maxItems: 10 }));
export const memberParams = t.Object({ id: uuidSchema, userId: uuidSchema });
export const areaParams = t.Object({ id: uuidSchema, workspaceId: uuidSchema });

/*
 * A family's scheduled cut that Polar lost to a raise and could not be put back
 * at once goes to the worker's retry queue (pg-boss, with backoff).
 */
billing.setCutRetryQueue((groupId, startAfterSeconds) =>
    enqueue(
        queues.billingReissuePending,
        { groupId },
        { startAfterSeconds, singletonKey: groupId },
    ),
);

/*
 * A pooled member's personal plan is ended by the worker (docs/families-shared-pool.md 5.1):
 * an admission, a webhook or a family's plan going live queues it, one job per person.
 */
billing.setEndPersonalPlanQueue((data) =>
    enqueue(queues.billingEndPersonalPlan, data, { singletonKey: data.userId }),
);

/*
 * A family dissolved with a plan that can still charge has it set to end by the worker
 * (docs/groups-design.md 3.3): the leave route and every reconcile queue it, one job per family.
 */
billing.setDissolveCancelQueue((groupId) =>
    enqueue(queues.billingCancelDissolved, { groupId }, { singletonKey: groupId }),
);

/* The routes' own GROUPS_ENABLED check, behind the edge's. */
export function groupsGate() {
    if (!groups.groupsEnabled())
        throw new groups.GroupError('unsupported', 'This server does not offer groups yet.', 501);
}

/*
 * The routes that let people in, change roles or seal family keys
 * (docs/optional-verification.md 7.3): a client below the family-change floor
 * is refused with 426 before the handler reads or stores anything of the group,
 * so a tab still running code from before the family-write rules changed
 * can't change a family. Every other route keeps serving it
 * (lib/groups/group-write-floor.ts).
 */
export const groupWriteFloor = groupWriteMinimums(
    clientMinimums,
    parseMinimums(storageEnv.GROUP_WRITE_CLIENT_MINIMUMS),
);

/* What a signed-out request to each feature is told. Clients read "Sign in" in Drive's (Android): keep it. */
const SIGN_IN = {
    drive: 'Sign in to open Drive.',
    billing: 'Sign in to manage billing.',
    groups: 'Sign in to open your groups.',
    notifications: 'Sign in to manage notifications.',
} as const;

/*
 * Each route's checks, declared once on its feature's guard (Elysia macros), not called in every
 * handler. A guard's checks run in the order its options list them, after the body is parsed and
 * validated and before the handler; a route's own options (`groupWrite`) run after its guard's.
 * A route can't be reached without them, and a handler gets what they found (`user`, `operator`,
 * `client`) from its context.
 *
 * - groups: the server offers groups (GROUPS_ENABLED), or 501.
 * - mutation: a write (POST, PUT, PATCH, DELETE) carries this app's Origin and JSON, or 403/400.
 * - client: a named client at or above the server's minimums, or 426.
 * - currentClient: on the account's routes that hand out or take keys, what `client` asks, once a minimum is set.
 * - groupWrite: a client at or above the family-change floor (docs/optional-verification.md 7.3),
 *   or 426, before the handler reads or stores anything.
 * - session: a signed-in account, as `user`, or 401 in the feature's words.
 * - admin: an operator, as `operator`: 401 signed out, 404 to anyone else.
 */
export const guards = new Elysia({ name: 'hushos-api-guards' }).use(requestContext).macro({
    groups: {
        derive: function groupsOffered() {
            groupsGate();
            return {};
        },
    },
    mutation: {
        derive: function sameOrigin({ request }) {
            if (!SAFE_METHODS.has(request.method)) guardAuthMutation(request);
            return {};
        },
    },
    client: {
        derive: function namedClient({ request }) {
            return { client: requireClient(request) };
        },
    },
    currentClient: {
        derive: function servedClient({ request }) {
            requireCurrentClient(request);
            return {};
        },
    },
    groupWrite: {
        derive: function familyChangeFloor({ request }) {
            const client = requireClient(request, groupWriteFloor);
            if (!followsGroupWrites(client.name, request.headers.get(GROUP_WRITE_HEADER)))
                throw new drive.DriveError('unsupported', 'Reload the page to update HushOS.', 426);
            return {};
        },
    },
    session: (area: keyof typeof SIGN_IN) => ({
        derive: async function signedIn({ sessionToken }) {
            const user = await auth.getSessionUser(sessionToken);
            if (!user) throw new auth.AuthError(SIGN_IN[area], 401);
            return { user };
        },
    }),
    admin: {
        derive: async function operatorOnly({ sessionToken }) {
            return { operator: await auth.requireAdmin(sessionToken) };
        },
    },
});

/*
 * The second half of the password exchange that removing devices and showing the phrase ask for
 * (POST /auth/devices/reauth).
 */
export const deviceRemovalSchema = t.Object({
    attemptToken: tokenSchema,
    finishLoginRequest: opaqueMessage,
});

/* Bytes as WebAuthn's JSON carries them: Base64url without padding, up to `maxLength` characters. */
const webauthnBytes = (maxLength: number) =>
    t.String({ minLength: 1, maxLength, pattern: '^[A-Za-z0-9_-]+$' });
/* A credential id is 1 to 1023 bytes. */
const credentialIdSchema = webauthnBytes(1364);

/*
 * A key's assertion, as `PublicKeyCredential.toJSON()` and the phone apps send it
 * (AuthenticationResponseJSON). Only what the server checks is taken: the credential id, the
 * client data, the authenticator data and the signature. Everything else a client adds
 * (extension results, the attachment) is dropped here.
 */
export const keyAssertionSchema = t.Object({
    id: credentialIdSchema,
    rawId: credentialIdSchema,
    type: t.Literal('public-key'),
    response: t.Object({
        clientDataJSON: webauthnBytes(4096),
        authenticatorData: webauthnBytes(2048),
        signature: webauthnBytes(2048),
    }),
});

/*
 * A key's registration (RegistrationResponseJSON): the credential id, the client data, the
 * attestation object (format `none`: the authenticator data and nothing that names a maker)
 * and the transports the client reported.
 */
export const keyRegistrationSchema = t.Object({
    id: credentialIdSchema,
    rawId: credentialIdSchema,
    type: t.Literal('public-key'),
    response: t.Object({
        clientDataJSON: webauthnBytes(4096),
        attestationObject: webauthnBytes(16_384),
        transports: t.Optional(t.Array(t.String({ maxLength: 32 }), { maxItems: 8 })),
    }),
});

/*
 * An answer to a second step (docs/two-step-design.md 4): the step token and one of a code
 * from an authenticator app, a backup code, the recovery phrase's signature (64 bytes), or a
 * passkey's or security key's assertion.
 */
export const stepAnswerSchema = t.Object({
    token: tokenSchema,
    proof: t.Union([
        t.Object({ kind: t.Literal('totp'), code: t.String({ minLength: 6, maxLength: 16 }) }),
        t.Object({ kind: t.Literal('backup'), code: t.String({ minLength: 10, maxLength: 32 }) }),
        t.Object({
            kind: t.Literal('phrase'),
            signature: t.String({ minLength: 86, maxLength: 86, pattern: '^[A-Za-z0-9_-]+$' }),
        }),
        t.Object({ kind: t.Literal('webauthn'), response: keyAssertionSchema }),
        // The request another device approved (docs/two-step-design.md 12).
        t.Object({ kind: t.Literal('device'), requestId: uuidSchema }),
    ]),
});

/* 32 bytes, base64url without padding: a commitment, a device key, a nonce, a fresh key. */
export const bytes32Schema = t.String({
    minLength: 43,
    maxLength: 43,
    pattern: '^[A-Za-z0-9_-]+$',
});

/*
 * The kinds of method a client says it can answer beyond a code and the phrase
 * (`twoStepMethods`, docs/two-step-design.md 12): short names, a few of them. A name this
 * server does not know is accepted and ignored, so a newer client need not ask twice.
 */
export const clientMethodsSchema = t.Array(
    t.String({ minLength: 1, maxLength: 24, pattern: '^[a-z][a-z0-9-]*$' }),
    { maxItems: 8 },
);

/* What changing the step itself carries: the password proved again, and the step once it is on. */
export const twoStepChangeSchema = t.Object({
    attemptToken: tokenSchema,
    finishLoginRequest: opaqueMessage,
    twoStep: t.Optional(stepAnswerSchema),
});
/* `stepStays`: the person was told the step stays on; refused when this is the last method. */
export const twoStepRemovalSchema = t.Object({
    ...twoStepChangeSchema.properties,
    stepStays: t.Optional(t.Boolean()),
});

export const securityActionSchema = t.Union([
    t.Literal('password'),
    t.Literal('master-key'),
    t.Literal('recovery-key'),
]);
