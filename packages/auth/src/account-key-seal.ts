import { ENVELOPE_VERSION, type AccountKeyEnvelope } from '@hushos/crypto';
import {
    deriveAccountKeySealKey,
    openSealedAccountKey,
    SEALED_ACCOUNT_KEY_BYTES,
    sealWrappedAccountKey,
    WRAPPED_ACCOUNT_KEY_BYTES,
} from '@hushos/crypto/account-key-seal/server';
import { accountKeysRepository } from '@hushos/db';
import type { accountKeys } from '@hushos/db/schema';
import { log } from '@hushos/logging';
import { serverSetup } from './internal';
import { AuthError } from './tokens';

/*
 * The password-wrapped account key at rest (docs/opaque-auth-design.md, "The password envelope
 * at rest"): sealed under a key derived from the OPAQUE server setup before it is stored, opened
 * before it is sent. No client sees a difference. A row may be plain or sealed, and stays
 * readable either way.
 *
 * Nothing is sealed until a password sign-in has proved the setup, on a process that has been up
 * for SETTLED_MS (`sealingAllowed`). So a rolling update has no process of a release that can't
 * read a sealed row left when the first one is written, one taken back in its first half hour
 * leaves nothing behind, and a wrong OPAQUE_SERVER_SETUP seals nobody's key.
 */

type StoredKey = typeof accountKeys.$inferSelect;

const SETTLED_MS = 30 * 60_000;
/* Old rows: a small page a minute, and a look once an hour after none is left. */
const PAGE = 100;
const PAGE_MS = 60_000;
const IDLE_MS = 60 * 60_000;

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

/* Kept once true: a proof is never taken back. */
let proved = false;
async function sealingAllowed(id: Buffer) {
    proved ||= await accountKeysRepository.sealKeyProved(id);
    return proved;
}

/*
 * Called when OPAQUE has accepted a password: the account's record was made under this server's
 * setup. The first such word that counts opens sealing for every process.
 */
export async function proveSetup(userId: string, credentialVersion: number) {
    // The process's own steady clock: how long it has run, whatever the wall clock does.
    if (proved || performance.now() < SETTLED_MS) return;
    const { id } = await ownKey();
    if (await sealingAllowed(id)) return;
    proved = await accountKeysRepository.proveSealKey({ keyId: id, userId, credentialVersion });
}

/* The columns a checked envelope is stored as. */
export async function envelopeToStore(
    userId: string,
    envelope: { wrappingSalt: Buffer; wrappingNonce: Buffer; encryptedKey: Buffer },
) {
    const own = await ownKey();
    if (!(await sealingAllowed(own.id))) return { ...envelope, envelopeVersion: 1 };
    const sealed = await sealWrappedAccountKey({
        wrapped: envelope.encryptedKey,
        userId,
        with: own,
    });
    return { ...envelope, envelopeVersion: 2, encryptedKey: Buffer.from(sealed) };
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

let checked = false;
let nextPageAt = 0;
let tending = false;

/*
 * Run by the web service at its readiness checks, for as long as it runs: says once, at start,
 * when accounts are sealed under a setup this process does not have, and seals the rows from
 * before the seal a page at a time. The worker does neither: it does not need the setup.
 */
export async function tendAccountKeys() {
    if (tending || performance.now() < nextPageAt) return;
    tending = true;
    // Whatever becomes of this run, the next is a minute away: a failure is not retried at every check.
    nextPageAt = performance.now() + PAGE_MS;
    try {
        const own = await ownKey();
        if (!checked) {
            const accounts = await accountKeysRepository.countSealedOutside(own.id);
            checked = true;
            if (accounts)
                log.error({
                    message:
                        'Accounts cannot sign in: their keys are sealed under another OPAQUE_SERVER_SETUP than this server has. Put that setup back (see docs/self-hosting.md).',
                    accounts,
                });
        }
        if (!(await sealingAllowed(own.id))) return;
        const page = await accountKeysRepository.sealPlainAccountKeys(PAGE, async (row) =>
            Buffer.from(
                await sealWrappedAccountKey({
                    wrapped: row.encryptedKey,
                    userId: row.userId,
                    with: own,
                }),
            ),
        );
        if (page?.moved) log.info({ message: 'Sealed stored account keys.', accounts: page.moved });
        if (page && page.read < PAGE) nextPageAt = performance.now() + IDLE_MS;
    } finally {
        tending = false;
    }
}
