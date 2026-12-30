import { SIGNED_CONTENT_SUITE } from '@hushos/crypto/content-v4';
import { driveRepository } from '@hushos/db';
import type { AddressView } from './api';
import { isSigned } from './signed-bytes';
import { primaryStore } from './storage';

/*
 * Where stored files are, as every answer with an address says it (AddressView in api.ts): one's own, shared, through
 * a link, in a report or waiting to be taken in. The caller has asked who may read them, right before.
 */
export type StoredFile = {
    objectId: string;
    objectKey: string;
    contentSuite: number;
    ciphertextSize: bigint;
    /* What its writer signed, and what that is over beside the list (@hushos/crypto/content-root). */
    contentRoot: Buffer | null;
    contentNonce: Buffer | null;
};

/* The most an answer about several files has of lists, as bytes: those of about 1 TB. */
export const HASHES_PER_ANSWER = 4 * 1024 * 1024;

/* How long each file's list is, of those that have one. */
async function listLengths(files: readonly StoredFile[]) {
    const signed = files.filter((file) => file.contentSuite === SIGNED_CONTENT_SUITE);
    return driveRepository.hashListLengths(signed.map((file) => file.objectId));
}

/* `files` up to where their lists would be more than an answer has, and always the first: for an answer in pages. */
export async function untilFull<T extends StoredFile>(files: readonly T[]) {
    const lengths = await listLengths(files);
    let sum = 0;
    const end = files.findIndex(
        ({ objectId }, at) => (sum += lengths.get(objectId) ?? 0) > HASHES_PER_ANSWER && at > 0,
    );
    return end < 0 ? [...files] : files.slice(0, end);
}

/*
 * The addresses of `files`, in their order, good for `ttl` seconds. With `hashes` those of suite 4 bring the list
 * their root is over: one file always, of several the shortest, as many as fit. A list that isn't the signed one is none:
 * a reader that got it would refuse a file whose bytes are whole, and without any it makes the list itself.
 */
export async function addressesOf(
    files: readonly StoredFile[],
    ttl: number,
    { hashes }: { hashes: boolean },
): Promise<{ addresses: AddressView[]; urlExpiresAt: string }> {
    const lengths = hashes ? await listLengths(files) : new Map<string, number>();
    let room = files.length > 1 ? HASHES_PER_ANSWER : Infinity;
    // By place, as two versions may be of the same stored file: each brings the list.
    const fits = new Set<number>();
    const shortest = files
        .flatMap(({ objectId }, at) => (lengths.has(objectId) ? [{ at, objectId }] : []))
        .sort((a, b) => lengths.get(a.objectId)! - lengths.get(b.objectId)!);
    for (const { at, objectId } of shortest) {
        room -= lengths.get(objectId)!;
        if (room < 0) break;
        fits.add(at);
    }
    const lists = await driveRepository.hashLists([...fits].map((at) => files[at]!.objectId));
    const store = primaryStore();
    const addresses = await Promise.all(
        files.map(async (file, at): Promise<AddressView> => {
            const url = await store.presignGet(file.objectKey, ttl);
            if (file.contentSuite !== SIGNED_CONTENT_SUITE) return { url };
            // Every file is one stored object so far.
            const pieces = [{ url, from: '0', bytes: file.ciphertextSize.toString() }];
            if (!hashes) return { pieces };
            if (lengths.has(file.objectId) && !fits.has(at))
                return { pieces, hashesLeftOut: 'ask-alone' };
            const list = lists.get(file.objectId);
            const stored = {
                objectId: file.objectId,
                contentNonce: file.contentNonce!,
                objectBytes: Number(file.ciphertextSize),
            };
            return list && file.contentRoot && (await isSigned(list, stored, file.contentRoot))
                ? { pieces, hashes: list.toString('base64url') }
                : { pieces, hashesLeftOut: 'none' };
        }),
    );
    return { addresses, urlExpiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
}
