import { encryptKey } from './primitives/aead';
import { encode, wrappingKey } from './primitives/keys';
import { accountKeyContext, ENVELOPE_VERSION } from './protocol';

/* The seal of the photo index, for a test to make a damaged or a foreign one. */
export { openPhotoIndex, sealPhotoIndex } from './drive/photo-index-seal';

/*
 * For tests only: a new account's envelope over `root`, sealed under the export key of a password
 * registered outside a session, such as one longer than a new password may be.
 */
export async function sealedAccountKey(root: Uint8Array, userId: string, exportKey: string) {
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const nonce = crypto.getRandomValues(new Uint8Array(24));
    const key = await wrappingKey(exportKey, salt);
    return {
        envelopeVersion: ENVELOPE_VERSION as typeof ENVELOPE_VERSION,
        keyVersion: 1,
        credentialVersion: 1,
        wrappingSalt: encode(salt),
        wrappingNonce: encode(nonce),
        encryptedKey: encode(await encryptKey(root, key, nonce, accountKeyContext(userId, 1, 1))),
    };
}
