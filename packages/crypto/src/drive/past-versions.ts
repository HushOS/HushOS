import { sameBytes } from '../primitives/canonical';
import { CryptoError } from '../primitives/errors';
import { decode } from '../primitives/keys';
import type { DriveSignedVersion } from '../session';
import {
    historyListBy,
    isListed,
    KEY_ID_BYTES,
    openHistoryEntry,
    type HistoryEntry,
    type ListSigner,
} from './history';
import { lineOf, listedBytes, opensUnder } from './ring';

/*
 * An earlier version under one of its file's past keys, as a reader opens and checks it
 * (docs/version-history-design.md 4): the file's present key opens the entry, the entry holds the past key, and the
 * key that opens a version says which list it has to be on.
 */

/* A past key as the server has it: its entry, the epoch the file had with it, and the list that closed it. */
export type PastKey = {
    keyId: string;
    /* Null where the device that closed it didn't have it. */
    keyEnvelope: string | null;
    /* The epoch of the key the entry is sealed under. */
    keyEpoch: number;
    ofEpoch: number | null;
    listed: string;
    signerId: string;
    signerKeyVersion: number;
    signature: string;
};
/* `unchecked`: whose signature it is, or the version itself, can't be told now. */
export type Listed = 'listed' | 'unlisted' | 'unchecked';

type At = { workspaceId: string; nodeId: string };

/* The past key, by the file's present one. The caller lets go of its key. */
export async function openPastKey(
    { workspaceId, nodeId }: At,
    presentKey: Uint8Array,
    past: PastKey,
): Promise<HistoryEntry | null> {
    if (!past.keyEnvelope) return null;
    const ctx = {
        workspaceId,
        nodeId,
        keyId: decode(past.keyId, KEY_ID_BYTES),
        keyEpoch: past.keyEpoch,
    };
    return openHistoryEntry(ctx, presentKey, decode(past.keyEnvelope)).catch((error: unknown) => {
        if (error instanceof CryptoError) return null;
        throw error;
    });
}

/*
 * For what `underPastKey` refuses, in a suite this app doesn't know or a row no honest server sends: it can't be told
 * now, and the versions served beside it are read all the same.
 */
export function pastUntold(error: unknown) {
    if (!(error instanceof CryptoError)) throw error;
    return { key: null, epoch: null, listed: 'unchecked' as const };
}

/*
 * What a version served with a past key is under: null for the file's present key, which needs no list. `key` is null
 * where neither opens it; the caller lets go of one that isn't. `signerOf`: whose signature may close a key here.
 */
export async function underPastKey(
    at: At,
    /* Null where this device doesn't have it: nobody can say then what the version is under. */
    presentKey: Uint8Array | null,
    version: DriveSignedVersion & { pastKey: PastKey },
    signerOf: (userId: string) => Promise<ListSigner> | ListSigner,
): Promise<{ key: Uint8Array | null; epoch: number | null; listed: Listed } | null> {
    const envelope = { ...version, plaintextSize: null };
    const unknown = { key: null, epoch: null, listed: 'unchecked' } as const;
    if (!presentKey) return unknown;
    if (await opensUnder(at, envelope, presentKey)) return null;
    const { pastKey } = version;
    const entry = await openPastKey(at, presentKey, pastKey);
    if (!entry || !(await opensUnder(at, envelope, entry.key))) {
        entry?.key.fill(0);
        return unknown;
    }
    const found = (listed: Listed) => ({ key: entry.key, epoch: pastKey.ofEpoch, listed });
    try {
        const { signerId: userId, signerKeyVersion: keyVersion } = pastKey;
        // An entry that names no list: whoever sealed it could say nothing of its versions.
        if (!entry.list) return found('unlisted');
        const listed = listedBytes(pastKey.listed);
        const digest = await historyListBy(
            {
                version: 1,
                ...at,
                closes: { key: decode(pastKey.keyId, KEY_ID_BYTES) },
                signer: { userId, keyVersion },
            },
            listed,
            decode(pastKey.signature),
            await signerOf(userId),
        );
        if (digest === 'unchecked') return found('unchecked');
        const line = await lineOf(envelope);
        const on = digest && sameBytes(digest, entry.list) && line && isListed(listed, line);
        return found(on ? 'listed' : 'unlisted');
    } catch (error) {
        if (error instanceof CryptoError) return found('unlisted');
        entry.key.fill(0);
        throw error;
    }
}
