import { partLength } from '@hushos/crypto/drive';

/*
 * The parts of an upload that aren't at the store as they should be, by their numbers in order: those it doesn't list,
 * and those it has with another length. None: it can be made one object there. For whoever finishes an upload whose
 * app sends no list of its parts (content suite 4).
 */
export function missingParts(
    { chunkCount, ciphertextSize }: { chunkCount: number; ciphertextSize: bigint },
    stored: readonly { partNumber: number; size: number }[],
) {
    const sizes = new Map(stored.map(({ partNumber, size }) => [partNumber, size]));
    const all = Array.from({ length: chunkCount }, (_, at) => at + 1);
    return all.filter(
        (part) => sizes.get(part) !== partLength(Number(ciphertextSize), chunkCount, part),
    );
}
