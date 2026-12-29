import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { serverHashKey } from './hash-key';

/*
 * Something the server hands out and reads back later, which nobody else may read or change: a
 * grantee's feed cursor (share-cursor.ts), a visitor's ticket (visit-ticket.ts). AES-256-GCM with a
 * fresh nonce every time, under a key of its own for each `label`, derived from the server hash key
 * (hash-key.ts): shared by every process when OPAQUE_SERVER_SETUP is set, otherwise one process's,
 * and refused by another like a changed one. `about` is bound in as associated data.
 */
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export function serverSeal(label: string, bodyBytes: number) {
    let key: Buffer | undefined;
    const sealingKey = () =>
        (key ??= Buffer.from(hkdfSync('sha256', serverHashKey(), Buffer.alloc(0), label, 32)));
    const length = NONCE_BYTES + bodyBytes + TAG_BYTES;
    return {
        /* As Base64url. */
        seal(body: Buffer, about: Buffer) {
            const nonce = randomBytes(NONCE_BYTES);
            const cipher = createCipheriv('aes-256-gcm', sealingKey(), nonce, {
                authTagLength: TAG_BYTES,
            });
            cipher.setAAD(about);
            return Buffer.concat([
                nonce,
                cipher.update(body),
                cipher.final(),
                cipher.getAuthTag(),
            ]).toString('base64url');
        },
        /* What was sealed, or null for anything this server didn't seal under this label about this. */
        open(sealed: string, about: Buffer): Buffer | null {
            const bytes = Buffer.from(sealed, 'base64url');
            if (bytes.length !== length || bytes.toString('base64url') !== sealed) return null;
            try {
                const decipher = createDecipheriv(
                    'aes-256-gcm',
                    sealingKey(),
                    bytes.subarray(0, NONCE_BYTES),
                    { authTagLength: TAG_BYTES },
                );
                decipher.setAAD(about);
                decipher.setAuthTag(bytes.subarray(NONCE_BYTES + bodyBytes));
                return Buffer.concat([
                    decipher.update(bytes.subarray(NONCE_BYTES, NONCE_BYTES + bodyBytes)),
                    decipher.final(),
                ]);
            } catch {
                return null;
            }
        },
    };
}
