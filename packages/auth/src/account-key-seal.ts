import { ENVELOPE_VERSION, type AccountKeyEnvelope } from '@hushos/crypto';
import {
    deriveAccountKeySealKey,
    openSealedAccountKey,
    SEALED_ACCOUNT_KEY_BYTES,
    sealWrappedAccountKey,
    WRAPPED_ACCOUNT_KEY_BYTES,
} from '@hushos/crypto/account-key-seal/server';
import { accountKeysRepository, authRepository } from '@hushos/db';
import type { accountKeys } from '@hushos/db/schema';
import { authEnv } from '@hushos/env/auth';
import { log } from '@hushos/logging';
import { serverSetup, setupSecretName } from './internal';
import { AuthError } from './tokens';

/*
 * The password-wrapped account key at rest (docs/opaque-auth-design.md, "The password envelope
 * at rest"): sealed under a key derived from the OPAQUE server setup before it is stored, opened
 * before it is sent. No client sees a difference. A row may be plain or sealed, and stays
 * readable either way.
 *
 * An account's key is sealed only beside a password record of that account that this very setup
 * made or has just accepted: where a device stores a new password, and at a password sign-in for
 * a row that is still plain. So a wrong OPAQUE_SERVER_SETUP can't take a key from someone the
 * right one would let in. No other account's row is ever touched.
 *
 * Each of these is two requests, and with two processes the second may reach one with another
 * setup, which OPAQUE's finish doesn't notice. So the start keeps its seal key's id with the
 * attempt, and a finish seals only under that same key.
 */

type StoredKey = typeof accountKeys.$inferSelect;

/*
 * Nor by a process up for less than this: a rolling update then has no process of a release that
 * can't read a sealed row left when the first one is written, and one taken back in its first
 * half hour leaves nothing behind. The process's own steady clock, whatever the wall clock does.
 */
const SETTLED_MS = 30 * 60_000;
const settled = () => performance.now() >= SETTLED_MS;

let sealKey: Promise<{ key: Uint8Array; id: Buffer }> | undefined;
function ownKey() {
    sealKey ??= (async () => {
        const { key, id } = await deriveAccountKeySealKey(
            new Uint8Array(Buffer.from(await serverSetup(), 'base64url')),
        );
        return { key, id: Buffer.from(id) };
    })().catch((error: unknown) => {
        sealKey = undefined;
        throw error;
    });
    return sealKey;
}

/* What a start keeps with its attempt: which setup it answered under. No secret. */
export const sealKeyId = async () => (await ownKey()).id;

/* This server's key, if it may seal what an attempt started under `startedUnder` ends in. */
async function keyToSeal(startedUnder: Buffer | null) {
    if (!settled() || !startedUnder) return null;
    const own = await ownKey();
    return own.id.equals(startedUnder) ? own : null;
}

/* The columns a checked envelope is stored as, beside the password record that came with it. */
export async function envelopeToStore(
    startedUnder: Buffer | null,
    userId: string,
    credentialVersion: number,
    envelope: { wrappingSalt: Buffer; wrappingNonce: Buffer; encryptedKey: Buffer },
) {
    const own = await keyToSeal(startedUnder);
    if (!own) return { ...envelope, envelopeVersion: 1 };
    const sealed = await sealWrappedAccountKey({
        wrapped: envelope.encryptedKey,
        userId,
        credentialVersion,
        with: own,
    });
    return { ...envelope, envelopeVersion: 2, encryptedKey: Buffer.from(sealed) };
}

/* Seals a row that is still plain. Only for an account whose password OPAQUE has just accepted. */
export async function sealAfterSignIn(startedUnder: Buffer | null, key: StoredKey) {
    if (key.encryptedKey.length !== WRAPPED_ACCOUNT_KEY_BYTES) return;
    const { envelopeVersion, encryptedKey } = await envelopeToStore(
        startedUnder,
        key.userId,
        key.credentialVersion,
        key,
    );
    if (envelopeVersion === 2) await accountKeysRepository.storeSealedAccountKey(key, encryptedKey);
}

const REFUSALS = {
    'other-key':
        'An account key is sealed under another OPAQUE_SERVER_SETUP than this server has. Put back the setup it was sealed under (see docs/self-hosting.md).',
    damaged: 'A stored account key is damaged: it does not open for its account.',
    unknown: 'A stored account key is in a form this release does not read.',
} as const;

/* A row as the client's envelope. Never a guess: what does not open is a 503, and the row stays as it is. */
export async function envelopeFromStore(key: StoredKey): Promise<AccountKeyEnvelope> {
    const refuse = (why: keyof typeof REFUSALS): never => {
        log.error({ message: REFUSALS[why] });
        throw new AuthError(
            'Sign-in is unavailable until the server configuration is fixed.',
            503,
            {
                cause: Object.assign(new Error('Stored account key unreadable'), {
                    name: 'ConfigurationError',
                    code: 'ACCOUNT_KEY_UNREADABLE',
                }),
            },
        );
    };
    let wrapped: Uint8Array = key.encryptedKey;
    if (key.envelopeVersion !== 1 && key.envelopeVersion !== 2) refuse('unknown');
    if (wrapped.length === SEALED_ACCOUNT_KEY_BYTES) {
        const opened = await openSealedAccountKey({
            stored: wrapped,
            userId: key.userId,
            credentialVersion: key.credentialVersion,
            with: await ownKey(),
        });
        wrapped = 'wrapped' in opened ? opened.wrapped : refuse(opened.refused);
    } else if (wrapped.length !== WRAPPED_ACCOUNT_KEY_BYTES) refuse('unknown');
    return {
        envelopeVersion: ENVELOPE_VERSION,
        keyVersion: key.keyVersion,
        credentialVersion: key.credentialVersion,
        wrappingSalt: key.wrappingSalt.toString('base64url'),
        wrappingNonce: key.wrappingNonce.toString('base64url'),
        encryptedKey: Buffer.from(wrapped).toString('base64url'),
    };
}

const REPORT_MS = 60_000;
let reported = false;
let nextReportAt = 0;

/*
 * What the operator should know of the setup, said once in a process's life: at its first
 * readiness check, since the database may not answer yet when it starts. A look that fails is
 * made again a minute later, not at every check: anyone may ask for one.
 */
export async function reportServerSetup() {
    if (reported || performance.now() < nextReportAt) return;
    nextReportAt = performance.now() + REPORT_MS;
    const { id } = await ownKey();
    const accounts = await accountKeysRepository.countSealedOutside(id);
    const kept =
        authEnv.OPAQUE_SERVER_SETUP !== undefined &&
        (await authRepository.getServerSecret(setupSecretName())) !== null;
    reported = true;
    if (accounts)
        log.error({
            message:
                'Accounts cannot sign in: their keys are sealed under another OPAQUE_SERVER_SETUP than this server has. Put that setup back (see docs/self-hosting.md).',
            accounts,
        });
    if (kept)
        log.warn({
            message:
                'OPAQUE_SERVER_SETUP is set, but the database still holds a server setup, so a copy of the database may be enough to guess passwords and to open account keys. Remove it once signing in works (see docs/self-hosting.md, "The OPAQUE server setup").',
        });
}
