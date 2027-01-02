import type { FileAddress } from '@hushos/crypto/stored-pieces';
import type { AddressView } from './api';

/* Where the worker reads a file, out of an answer that has more. One of a form this app doesn't know has no pieces, and nothing is read by it. */
export function addressOf(answer: AddressView): FileAddress {
    const { url, pieces } = answer as { url?: string } & Partial<
        Extract<AddressView, { pieces: unknown }>
    >;
    return !pieces && url !== undefined ? { url } : { pieces: pieces ?? [] };
}
