import { describe, expect, test, vi } from 'vitest';
import cases from '../../../crates/hushos-core/fixtures/own-identity-cases.json';
import { DriveApiError, type DriveApi, type SignatureHalves } from './api';
import {
    KeysMovedError,
    SignedTooLongAgo,
    signatureTaken,
    signing,
    type OwnSignatures,
} from './signed-writes';
import { createWriteGate, isUnsent, ROW_UNSETTLED } from './write-gate';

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
        keep: vi.fn<OwnSignatures['keep']>(async () => {}),
        ofKeyChange: vi.fn<OwnSignatures['ofKeyChange']>(async (signatures) =>
            whole ? halvesOf(signatures) : null,
        ),
    };
    return { own, onVersion3: () => void (whole = true) };
}
const through = (api: Partial<DriveApi>, own: OwnSignatures | null) =>
    createWriteGate().wrap(
        api as DriveApi,
        signing(() => own),
    );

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

    test('an upload refused for its form isn’t sent again, and the next one is by the new keys', async () => {
        const { own } = worker();
        const refusal = new DriveApiError('Update HushOS to upload.', 'unsupported', 409, {
            identity: 'upgraded',
        });
        const beginUpload = vi.fn<DriveApi['beginUpload']>().mockRejectedValue(refusal);
        const begun = through({ beginUpload }, own).beginUpload('drive', {
            versionSignature: old(1),
        } as never);
        await expect(begun).rejects.toBe(refusal);
        expect(beginUpload).toHaveBeenCalledOnce();
        expect(await own.asNow([old(1)])).toEqual({
            signatures: [now(1)],
            halves: halvesOf([now(1)]),
        });
        // Locked meanwhile: the refusal is still what is said.
        const locked = () => {
            throw new Error('Unlock your keys.');
        };
        const late = through({ beginUpload }, { ...own, renew: locked }).beginUpload('drive', {
            versionSignature: old(1),
        } as never);
        await expect(late).rejects.toBe(refusal);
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

    describe('and the second request fails', () => {
        const refused = (id: string) => ({
            id,
            status: 'refused',
            code: 'bad-signature',
            data: { identity: 'upgraded' },
        });
        const landed = { id: 'file 1', status: 'restored' };
        const sendThree = async (error: unknown, results: unknown[]) => {
            const { own } = worker();
            const restoreVersions = vi
                .fn<DriveApi['restoreVersions']>()
                .mockResolvedValueOnce({ results } as never)
                .mockRejectedValueOnce(error);
            const files = [1, 2, 3].map((at) => restored(at, old(at)));
            const answer = await through({ restoreVersions }, own).restoreVersions('drive', files);
            return { results: answer.results, kept: own.keep.mock.calls };
        };

        test('what landed stays landed, and what was refused both times is refused', async () => {
            const first = [landed, refused('file 2'), refused('file 3')];
            const error = new DriveApiError('Try again in a minute.', 'conflict', 429);
            expect((await sendThree(error, first)).results).toEqual(first);
        });

        test('without an answer it may have landed: those are never said to be refused', async () => {
            const first = [landed, refused('file 2'), refused('file 3')];
            for (const error of [
                new TypeError('Failed to fetch'),
                new DriveApiError('Please try again.', 'unavailable', 503),
            ]) {
                const { results, kept } = await sendThree(error, first);
                expect(results).toEqual([
                    landed,
                    { id: 'file 2', status: 'unanswered', error },
                    { id: 'file 3', status: 'unanswered', error },
                ]);
                expect(kept.at(-1)).toEqual([[old(2), old(3), now(2), now(3)]]);
            }
            // With nothing beside them, no answer came at all.
            const error = new TypeError('Failed to fetch');
            const all = ['file 1', 'file 2', 'file 3'].map(refused);
            await expect(sendThree(error, all)).rejects.toBe(error);
        });
    });
});

/*
 * Between the last look at whether a request may still leave and its leaving there is no wait, though it is signed,
 * and maybe signed again, on its way.
 */
describe('at the dispatch boundary', () => {
    function leaving() {
        const { own, onVersion3 } = worker();
        const state = { behind: false, cancelled: false, filed: 0 };
        const gate = createWriteGate();
        gate.register({
            writeRefusal: () => (state.behind ? ROW_UNSETTLED : null),
            noteMade: () => {},
            fileOwn: async () => {
                state.filed++;
            },
        });
        const createFolders = vi.fn<DriveApi['createFolders']>(async () => ({
            nodes: [],
            changeSeq: null,
        }));
        const api = gate.wrap(
            { createFolders } as Partial<DriveApi> as DriveApi,
            signing(() => own),
        );
        const run = vi.fn(async () => {});
        const send = (signature: string) =>
            gate.dispatch(run, () => api.createFolders('drive', [folder(1, signature)]), {
                check: () => {
                    if (state.cancelled) throw new Error('Cancelled.');
                },
            });
        return { own, onVersion3, state, createFolders, run, send };
    }
    const CASES = [
        ['a cancel', 'cancelled', 'Cancelled.'],
        ['a folder that falls behind', 'behind', ROW_UNSETTLED],
    ] as const;

    test.each(CASES)(
        '%s while it is signed: nothing leaves, and it says so',
        async (_, what, says) => {
            const { own, onVersion3, state, createFolders, send } = leaving();
            onVersion3();
            const original = own.asNow.getMockImplementation()!;
            own.asNow.mockImplementationOnce(async (signatures) => {
                const signed = await original(signatures);
                state[what] = true;
                return signed;
            });
            const error = await send(now(1)).catch((reason: unknown) => reason);
            expect(error).toMatchObject({ message: says });
            expect(isUnsent(error)).toBe(true);
            expect(createFolders).not.toHaveBeenCalled();
        },
    );

    test.each(CASES)('%s while the keys are read again: the refusal stands', async (_, what) => {
        const { own, state, createFolders, run, send } = leaving();
        const refusal = upgraded();
        createFolders.mockRejectedValueOnce(refusal);
        const original = own.renew.getMockImplementation()!;
        own.renew.mockImplementationOnce(async () => {
            await original();
            state[what] = true;
        });
        await expect(send(old(1))).rejects.toBe(refusal);
        expect(isUnsent(refusal)).toBe(false);
        expect(createFolders).toHaveBeenCalledOnce();
        expect(run).toHaveBeenCalledOnce();
    });

    test('what the caller does first is done once, and only when it is signed', async () => {
        const { own, onVersion3, state, createFolders, run, send } = leaving();
        createFolders.mockRejectedValueOnce(upgraded());
        await send(old(1));
        expect(createFolders).toHaveBeenCalledTimes(2);
        expect(run).toHaveBeenCalledOnce();
        expect(state.filed).toBe(1);

        onVersion3();
        own.asNow.mockRejectedValueOnce(new Error('Your account was locked.'));
        await expect(send(now(1))).rejects.toThrow('Your account was locked.');
        expect(run).toHaveBeenCalledOnce();
    });
});

test('the records of a request that failed are kept, as they were and as they went', async () => {
    const { own } = worker();
    const copy = vi
        .fn<DriveApi['copy']>()
        .mockRejectedValueOnce(upgraded())
        .mockRejectedValueOnce(new DriveApiError('Your storage is full.', 'over-quota', 413))
        .mockResolvedValue({ node: { id: 'copy' } } as never);
    const input = {
        node: { id: 'copy', metadataSignature: old(1) },
        versionSignature: old(2),
    } as never;
    const api = through({ copy }, own);
    await expect(api.copy('drive', 'file', input)).rejects.toMatchObject({ status: 413 });
    expect(new Set(own.keep.mock.calls.flat(2))).toEqual(new Set([old(1), old(2), now(1), now(2)]));
    own.keep.mockClear();
    await api.copy('drive', 'file', input);
    expect(own.keep).not.toHaveBeenCalled();
});

test('a new folder’s row has the signature it was sent again with, and no other that is served', () => {
    expect(signatureTaken(old(1), now(1))).toBe(now(1));
    for (const served of [old(2), null, undefined])
        expect(signatureTaken(old(1), served)).toBe(old(1));
    // By later keys, where it was in version 2 already.
    expect(signatureTaken(now(1), now(2))).toBe(now(2));
    expect(signatureTaken(now(1), old(1))).toBe(now(1));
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
    const own = { ...worker().own, asNow: () => Promise.reject(error) };
    const sent = through({ createFolders }, own).createFolders('drive', [folder(1, now(1))]);
    await expect(sent).rejects.toBe(error);
    expect(isUnsent(error)).toBe(true);
    expect(createFolders).not.toHaveBeenCalled();
});

test('one whose records were signed too long ago names them, and never left', async () => {
    const createFolders = vi.fn<DriveApi['createFolders']>();
    const own = { ...worker().own, asNow: async () => ({ tooOld: [now(2)] }) };
    const sent = through({ createFolders }, own).createFolders('drive', [
        folder(1, now(1)),
        folder(2, now(2)),
    ]);
    const error = await sent.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(SignedTooLongAgo);
    expect(error).toMatchObject({ signatures: [now(2)] });
    expect(isUnsent(error)).toBe(true);
    expect(createFolders).not.toHaveBeenCalled();
});

describe('a key change’s request', () => {
    const node = (at: number, signature: string, list?: string) =>
        ({
            id: `item ${at}`,
            rotated: {
                metadataSignature: null,
                metadataRekey: { signature },
                versions: [],
                ring: list ? { closes: [{ signature: list }] } : null,
            },
        }) as never;
    const changing = (answer = vi.fn()) =>
        vi.fn<DriveApi['rotateNodes']>(answer.mockResolvedValue({ results: [] }));

    test('has the halves of all its records and lists, and none where it is in version 1', async () => {
        const { own, onVersion3 } = worker();
        const rotateNodes = changing();
        const api = through({ rotateNodes }, own);
        const before = [node(1, old(1), old(2))];
        await api.rotateNodes('drive', 'folder', before);
        expect(own.ofKeyChange).not.toHaveBeenCalled();
        onVersion3();
        const after = [node(1, now(1), now(2)), node(2, now(3))];
        await api.rotateNodes('drive', 'folder', after);
        expect(rotateNodes.mock.calls).toEqual([
            ['drive', 'folder', before],
            ['drive', 'folder', after, halvesOf([now(1), now(2), now(3)])],
        ]);
    });

    test('signed by keys that were replaced since never leaves, and isn’t signed again by the new ones', async () => {
        const { own } = worker();
        const rotateNodes = changing();
        const sent = through({ rotateNodes }, own).rotateNodes('drive', 'folder', [
            node(1, now(1)),
        ]);
        const error = await sent.catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(KeysMovedError);
        expect(isUnsent(error)).toBe(true);
        expect(rotateNodes).not.toHaveBeenCalled();
        expect(own.asNow).not.toHaveBeenCalled();
    });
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

/* The answers the phones' tests read too (crates/hushos-core/fixtures/own-identity-cases.json). */
test.each(cases.writes)('reads newer keys out of $status $body: $newerKeys', async (row) => {
    const { own } = worker(false);
    const { code, data, results } = row.body as { code?: string; data?: unknown; results?: [] };
    const restoreVersions = vi.fn<DriveApi['restoreVersions']>(async () => {
        if (results) return { results } as never;
        throw new DriveApiError('Refused.', code as never, row.status, data);
    });
    const files = (results ?? [1]).map((_, at) => restored(at, old(at)));
    await through({ restoreVersions }, own)
        .restoreVersions('drive', files)
        .catch(() => {});
    expect(own.renew).toHaveBeenCalledTimes(row.newerKeys ? 1 : 0);
});
