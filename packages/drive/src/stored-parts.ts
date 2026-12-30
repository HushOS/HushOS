import { S3ServiceException } from '@aws-sdk/client-s3';
import { partLength } from '@hushos/crypto/drive';

/*
 * The parts of an upload that aren't at the store as they should be, by their numbers in order: those it doesn't list,
 * and those it has with another length. None: it can be made one object there. For whoever finishes an upload whose
 * app sends no list of its parts (content suite 4).
 */
export function missingParts(
    { chunkCount, ciphertextSize }: { chunkCount: number; ciphertextSize: bigint },
    /* Without a size: as one that isn't there. */
    stored: readonly { partNumber: number; size?: number }[],
) {
    const sizes = new Map(stored.map(({ partNumber, size }) => [partNumber, size]));
    const all = Array.from({ length: chunkCount }, (_, at) => at + 1);
    return all.filter(
        (part) => sizes.get(part) !== partLength(Number(ciphertextSize), chunkCount, part),
    );
}

/* Whether this is the store's word that it doesn't have a part of an upload it was told to finish, as it was listed. */
export const lacksPart = (error: unknown) =>
    error instanceof S3ServiceException && error.name === 'InvalidPart';
