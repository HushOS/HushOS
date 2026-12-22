import { CryptoError } from '../primitives/errors';

/*
 * How an identity's private halves are kept: each wrapped under the account
 * root for its purpose, with its public key in the associated data. The
 * wrapping is one for every identity version (identity.ts, identity-halves.ts).
 */

/* The key a private half is wrapped under: the account root's, by the identity's salt and the half's purpose. */
export async function identityWrappingKey(
    root: Uint8Array<ArrayBuffer>,
    salt: Uint8Array<ArrayBuffer>,
    purpose: string,
) {
    // The account root is 32 bytes, as the Rust core requires: an identity wrapped under any other
    // length would open on the web and nowhere else.
    if (!(root instanceof Uint8Array) || root.length !== 32)
        throw new CryptoError('Invalid account key.');
    const key = await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(
        await crypto.subtle.deriveBits(
            {
                name: 'HKDF',
                hash: 'SHA-256',
                salt,
                info: new TextEncoder().encode(`hushos/identity/${purpose}/v1`),
            },
            key,
            256,
        ),
    );
}

export function identityContext(
    userId: string,
    keyVersion: number,
    purpose: string,
    publicKey: string,
) {
    return new TextEncoder().encode(
        JSON.stringify([
            'hushos/identity',
            1,
            userId.toLowerCase(),
            keyVersion,
            purpose,
            publicKey,
        ]),
    );
}
