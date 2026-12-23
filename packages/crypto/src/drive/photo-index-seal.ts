import { deriveStoreKey } from '../account/device-store';
import { decryptKey, encryptKey } from '../primitives/aead';
import { CryptoError } from '../primitives/errors';
import { PHOTO_INDEX_STEP } from './photo-index';

/*
 * A photo index as a device keeps it (photo-index.ts; the format is stated for both twins in
 * crates/hushos-core/fixtures/photo-index-cases.md): [1][24-byte nonce][XChaCha20-Poly1305]. The key is
 * HKDF-SHA-256 of the account root, salt 32 zero bytes, info the compact JSON
 * ["hushos/photo-index/v1",userId,workspaceId], and ["hushos/photo-index",1,userId,workspaceId] is
 * authenticated with it: another account's index, or another space's, opens for nobody here. Under the
 * root: once the account's keys are replaced it is built again, as it is whenever it doesn't open.
 *
 * Runs in the crypto worker: neither the root nor the key reaches the page.
 */
export const PHOTO_INDEX_SEAL = 1;
const NONCE_BYTES = 24;
const HEAD_BYTES = 1 + NONCE_BYTES;

export type PhotoIndexPlace = { userId: string; workspaceId: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const context = ({ userId, workspaceId }: PhotoIndexPlace) =>
    new TextEncoder().encode(
        JSON.stringify(['hushos/photo-index', PHOTO_INDEX_SEAL, userId, workspaceId]),
    );

async function keyFor(root: Uint8Array<ArrayBuffer>, { userId, workspaceId }: PhotoIndexPlace) {
    if (!UUID.test(userId) || !UUID.test(workspaceId))
        throw new CryptoError('Invalid photo index.');
    return deriveStoreKey(root, JSON.stringify(['hushos/photo-index/v1', userId, workspaceId]));
}

/* `nonce` is random but in the cases both twins are held to. */
export async function sealPhotoIndex(
    root: Uint8Array<ArrayBuffer>,
    place: PhotoIndexPlace,
    body: Uint8Array,
    nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES)),
) {
    if (!body.length || body.length % PHOTO_INDEX_STEP)
        throw new CryptoError('Invalid photo index.');
    const key = await keyFor(root, place);
    try {
        const sealed = await encryptKey(body, key, nonce, context(place));
        const out = new Uint8Array(HEAD_BYTES + sealed.length);
        out[0] = PHOTO_INDEX_SEAL;
        out.set(nonce, 1);
        out.set(sealed, HEAD_BYTES);
        return out;
    } finally {
        key.fill(0);
    }
}

/* What an index holds, or null for one that doesn't open here: it is thrown away and built again. */
export async function openPhotoIndex(
    root: Uint8Array<ArrayBuffer>,
    place: PhotoIndexPlace,
    sealed: Uint8Array,
) {
    if (sealed.length <= HEAD_BYTES || sealed[0] !== PHOTO_INDEX_SEAL) return null;
    const key = await keyFor(root, place);
    try {
        return await decryptKey(
            sealed.subarray(HEAD_BYTES),
            key,
            sealed.subarray(1, HEAD_BYTES),
            context(place),
        );
    } catch (error) {
        if (error instanceof CryptoError) return null;
        throw error;
    } finally {
        key.fill(0);
    }
}
