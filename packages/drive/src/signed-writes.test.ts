import { describe, expect, test, vi } from 'vitest';
import { DriveApiError, type DriveApi, type SignatureHalves } from './api';
import { signedWrites, type OwnSignatures } from './signed-writes';
import { isUnsent } from './write-gate';

/*
 * A request's records get their halves as it leaves, and go once more where the account moved to version 3 keys
 * meanwhile. What the worker signs is tested with it (packages/crypto, session.own-signatures.test.ts), and every
 * write against the real server in apps/web (web-writes.db.test.ts).
 */
const old = (at: number) => Buffer.alloc(64, at).toString('base64url');
/* As version 2 packs one: version 2, written, by an account on keys 2. */
const now = (at: number) =>
    Buffer.concat([Buffer.from([2]), Buffer.alloc(11, 1), Buffer.alloc(64, at)]).toString(
        'base64url',
    );
const halvesOf = (signatures: string[]) => ({ of: signatures }) as unknown as SignatureHalves;
const upgraded = () =>
    new DriveApiError('This change was not signed by your keys.', 'bad-signature', 403, {
        identity: 'upgraded',
    });
const folder = (at: number, signature: string) =>
    ({ id: `folder ${at}`, metadataSignature: signature }) as never;
const restored = (at: number, signature: string) =>
    ({ nodeId: `file ${at}`, version: { versionSignature: signature } }) as never;

/* A worker on version 2 keys, or on version 3 ones from `renew` on. */
function worker(upgrades = true) {
    let whole = false;
    const own = {
        asNow: vi.fn<OwnSignatures['asNow']>(async (signatures) => {
            if (!whole) return { signatures, halves: null };
            const next = signatures.map((each) => now(Buffer.from(each, 'base64url').at(-1)!));
            return { signatures: next, halves: halvesOf(next) };
        }),
        renew: vi.fn<OwnSignatures['renew']>(async () => void (whole = upgrades)),
    };
    return { own, onVersion3: () => void (whole = true) };
}
const through = (api: Partial<DriveApi>, own: OwnSignatures | null) =>
    signedWrites(api as DriveApi, () => own);

test('a request in version 1 goes as it is, and the worker isn’t asked', async () => {
    const { own } = worker();
    const createFolders = vi.fn<DriveApi['createFolders']>(async () => ({
        nodes: [],
        changeSeq: null,
    }));
    const folders = [folder(1, old(1))];
    await through({ createFolders }, own).createFolders('drive', folders);
    expect(createFolders.mock.calls).toEqual([['drive', folders]]);
    expect(createFolders.mock.calls[0]![1]).toBe(folders);
    expect(own.asNow).not.toHaveBeenCalled();
});

describe('where the keys were upgraded meanwhile', () => {
    test('a refused request goes once more, signed by the new ones', async () => {
        const { own } = worker();
        const createFolders = vi
            .fn<DriveApi['createFolders']>()
            .mockRejectedValueOnce(upgraded())
            .mockResolvedValueOnce({ nodes: [], changeSeq: null });
        const folders = [folder(1, old(1)), folder(2, old(2))];
        await through({ createFolders }, own).createFolders('drive', folders);
        expect(createFolders.mock.calls[1]).toEqual([
            'drive',
            [folder(1, now(1)), folder(2, now(2))],
            halvesOf([now(1), now(2)]),
        ]);
        // What the caller holds is as it was: it may send the same again.
        expect(folders).toEqual([folder(1, old(1)), folder(2, old(2))]);
    });

    test('never a third time, and not at all where the keys are the same', async () => {
        for (const [upgrades, times] of [
            [true, 2],
            [false, 1],
        ] as const) {
            const { own } = worker(upgrades);
            const refusal = upgraded();
            const rename = vi.fn<DriveApi['rename']>().mockRejectedValue(refusal);
            await expect(
                through({ rename }, own).rename('drive', 'file', {
                    metadataSignature: old(1),
                } as never),
            ).rejects.toBe(refusal);
            expect(rename).toHaveBeenCalledTimes(times);
        }
    });

    test('each request of an act goes once more for itself', async () => {
        const { own } = worker();
        const rename = vi.fn<DriveApi['rename']>(async (_drive, _id, _input, halves) => {
            if (!halves) throw upgraded();
            return {} as never;
        });
        const api = through({ rename }, own);
        // All of these were signed before the first of them was refused.
        await Promise.all(
            [1, 2, 3].map((at) =>
                api.rename('drive', `file ${at}`, { metadataSignature: old(at) } as never),
            ),
        );
        expect(rename).toHaveBeenCalledTimes(6);
    });

    test('of several items only those refused for it go again, and the others’ answers stand', async () => {
        const { own } = worker();
        const refused = { code: 'bad-signature', data: { identity: 'upgraded' } };
        const wrong = { code: 'bad-signature' };
        const restoreVersions = vi
            .fn<DriveApi['restoreVersions']>()
            .mockResolvedValueOnce({ results: ['landed', refused, wrong, refused] } as never)
            .mockResolvedValueOnce({ results: ['later', wrong] } as never);
        const files = [1, 2, 3, 4].map((at) => restored(at, old(at)));
        const { results } = await through({ restoreVersions }, own).restoreVersions('drive', files);
        expect(restoreVersions.mock.calls[1]).toEqual([
            'drive',
            [restored(2, now(2)), restored(4, now(4))],
            halvesOf([now(2), now(4)]),
        ]);
        expect(results).toEqual(['landed', 'later', wrong, wrong]);
    });
});

test('any other refusal, and no answer, is the caller’s', async () => {
    const { own } = worker();
    for (const error of [
        new DriveApiError('This change was not signed by your keys.', 'bad-signature', 403),
        new DriveApiError('Please try again.', 'unavailable', 503, { identity: 'upgraded' }),
        new TypeError('Failed to fetch'),
    ]) {
        const createFolders = vi.fn<DriveApi['createFolders']>().mockRejectedValue(error);
        const sent = through({ createFolders }, own).createFolders('drive', [folder(1, old(1))]);
        await expect(sent).rejects.toBe(error);
        expect(createFolders).toHaveBeenCalledOnce();
        expect(isUnsent(error)).toBe(false);
    }
});

test('a request whose records can’t be signed any more never left, and says so', async () => {
    const error = new Error('Your account was locked. Please try again.');
    const createFolders = vi.fn<DriveApi['createFolders']>();
    const own = { asNow: () => Promise.reject(error), renew: async () => {} };
    const sent = through({ createFolders }, own).createFolders('drive', [folder(1, now(1))]);
    await expect(sent).rejects.toBe(error);
    expect(isUnsent(error)).toBe(true);
    expect(createFolders).not.toHaveBeenCalled();
});

test('a request without a record brings nothing, whatever the keys', async () => {
    const { own, onVersion3 } = worker();
    onVersion3();
    const completeUpload = vi.fn<DriveApi['completeUpload']>(async () => ({}) as never);
    const name = { metadataSignature: now(1) } as never;
    const api = through({ completeUpload }, own);
    await api.completeUpload('drive', 'upload', []);
    await api.completeUpload('drive', 'upload', [], name);
    expect(completeUpload.mock.calls).toEqual([
        ['drive', 'upload', []],
        ['drive', 'upload', [], name, halvesOf([now(1)])],
    ]);
});
