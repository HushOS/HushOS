import sodium from 'libsodium-wrappers';
import { CryptoError } from '../primitives/errors';
import { encode } from '../primitives/keys';

/*
 * The server's own seal over a stored password-wrapped account key (docs/opaque-auth-design.md,
 * "The password envelope at rest"). The client's envelope is unchanged and says nothing of it:
 * the server seals the 48 bytes before storing them and opens them before answering. What it
 * adds is protection at rest, against a copy of the database taken without the OPAQUE server
 * setup. With the setup kept in that same database it adds nothing.
 */

const text = new TextEncoder();
const bytes = (value: Uint8Array) => new Uint8Array(value);

const SEAL_VERSION = 1;
const KEY_INFO = 'hushos/account-key/server-seal/v1';
const KEY_BYTES = 32;
const KEY_ID_BYTES = 8;
const NONCE_BYTES = 24;
const TAG_BYTES = 16;

/* What a client sends and gets back: the 32-byte account key and its tag. */
export const WRAPPED_ACCOUNT_KEY_BYTES = 48;
/*
 * The same, sealed: version (1), key id (8), nonce (24), ciphertext and tag (64). One value, so
 * whoever overwrites the ciphertext overwrites all of the seal, and the length alone says which
 * of the two a row holds.
 */
export const SEALED_ACCOUNT_KEY_BYTES =
    1 + KEY_ID_BYTES + NONCE_BYTES + WRAPPED_ACCOUNT_KEY_BYTES + TAG_BYTES;

export type AccountKeySealKey = { key: Uint8Array; id: Uint8Array };

/*
 * HKDF-SHA-256 of the OPAQUE server setup, with its own `info`: independent of the two-step key
 * and the server hash key, which come from the same setup. A key's id is the first 8 bytes of
 * its SHA-256.
 */
export async function deriveAccountKeySealKey(serverSetup: Uint8Array): Promise<AccountKeySealKey> {
    const material = await crypto.subtle.importKey('raw', bytes(serverSetup), 'HKDF', false, [
        'deriveBits',
    ]);
    const key = new Uint8Array(
        await crypto.subtle.deriveBits(
            { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: text.encode(KEY_INFO) },
            material,
            KEY_BYTES * 8,
        ),
    );
    const digest = await crypto.subtle.digest('SHA-256', key);
    return { key, id: new Uint8Array(digest).slice(0, KEY_ID_BYTES) };
}

/* What a seal is made for: a row copied onto another account, or kept past a password change, does not open. */
type SealedFor = { userId: string; credentialVersion: number };
function sealContext(row: SealedFor, keyId: Uint8Array) {
    return text.encode(
        JSON.stringify([
            'hushos/account-key/server-seal',
            SEAL_VERSION,
            row.userId.toLowerCase(),
            row.credentialVersion,
            encode(keyId),
        ]),
    );
}

export async function sealWrappedAccountKey(
    input: SealedFor & { wrapped: Uint8Array; with: AccountKeySealKey },
) {
    await sodium.ready;
    if (input.wrapped.length !== WRAPPED_ACCOUNT_KEY_BYTES)
        throw new CryptoError('Invalid account-key envelope.');
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    const sealed = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
        input.wrapped,
        sealContext(input, input.with.id),
        null,
        nonce,
        input.with.key,
    );
    const stored = new Uint8Array(SEALED_ACCOUNT_KEY_BYTES);
    stored[0] = SEAL_VERSION;
    stored.set(input.with.id, 1);
    stored.set(nonce, 1 + KEY_ID_BYTES);
    stored.set(sealed, 1 + KEY_ID_BYTES + NONCE_BYTES);
    return stored;
}

/*
 * The client's 48 bytes, or why they could not be had: `other-key`, sealed under a key this
 * server does not hold; `damaged`, not a seal of this version, or one that does not open for
 * this account, at this credential version, under the key it names.
 */
export async function openSealedAccountKey(
    input: SealedFor & { stored: Uint8Array; with: AccountKeySealKey },
): Promise<{ wrapped: Uint8Array } | { refused: 'other-key' | 'damaged' }> {
    await sodium.ready;
    if (input.stored.length !== SEALED_ACCOUNT_KEY_BYTES || input.stored[0] !== SEAL_VERSION)
        return { refused: 'damaged' };
    const id = input.stored.subarray(1, 1 + KEY_ID_BYTES);
    if (id.some((byte, index) => byte !== input.with.id[index])) return { refused: 'other-key' };
    try {
        return {
            wrapped: new Uint8Array(
                sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
                    null,
                    input.stored.subarray(1 + KEY_ID_BYTES + NONCE_BYTES),
                    sealContext(input, input.with.id),
                    input.stored.subarray(1 + KEY_ID_BYTES, 1 + KEY_ID_BYTES + NONCE_BYTES),
                    input.with.key,
                ),
            ),
        };
    } catch {
        return { refused: 'damaged' };
    }
}
