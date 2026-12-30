import { S3ServiceException } from '@aws-sdk/client-s3';
import { partLength } from '@hushos/crypto/drive';

type Upload = { chunkCount: number; ciphertextSize: bigint };
/* Those the store has as they should be. One of another length is as good as none, and is sent again. */
export function wholeParts<Part extends { partNumber: number; size?: number }>(
    { chunkCount, ciphertextSize }: Upload,
    stored: readonly Part[],
) {
    return stored.filter(
        ({ partNumber, size }) =>
            partNumber <= chunkCount &&
            size === partLength(Number(ciphertextSize), chunkCount, partNumber),
    );
}
/*
 * The parts of an upload that aren't, by their numbers in order: those the store doesn't list, and those it has with
 * another length. None: it can be made one object there. For whoever finishes an upload whose app sends no list of its
 * parts (content suite 4).
 */
export function missingParts(
    upload: Upload,
    stored: readonly { partNumber: number; size?: number }[],
) {
    const there = new Set(wholeParts(upload, stored).map(({ partNumber }) => partNumber));
    const all = Array.from({ length: upload.chunkCount }, (_, at) => at + 1);
    return all.filter((part) => !there.has(part));
}

/* Whether this is the store's word that it doesn't have a part of an upload it was told to finish, as it was listed. */
export const lacksPart = (error: unknown) =>
    error instanceof S3ServiceException && error.name === 'InvalidPart';
