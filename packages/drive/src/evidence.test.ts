import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DriveSignedNode } from '@hushos/crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { newWait, type LookEvidence } from './act-wait';
import type { SignatureHalves } from './api';
import { createEvidence, halfIdsIn, hasAllOf, unanswered } from './evidence';
import { signatureFormFor, type RecordIntegrity } from './trust';

/* What is asked of the server for records signed in version 2, how often, and what of its answers is handed on. */
const WS = 'drive';
const ME = 'me';
/* A signature of version 2 as a row has it: twelve bytes that say who and how, and the 64 of its Ed25519 half. */
const longer = () =>
    Buffer.concat([Buffer.from([2, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0]), randomBytes(64)]).toString(
        'base64url',
    );
const older = () => randomBytes(64).toString('base64url');
const idOf = (signature: string) =>
    createHash('sha256')
        .update(Buffer.from(signature, 'base64url').subarray(-64))
        .digest('base64url');
const node = (id: string, signature: string | null, over: object = {}) =>
    ({
        id,
        metadataSigner: ME,
        metadataSignature: signature,
        versions: [],
        ...over,
    }) as unknown as DriveSignedNode;
const many = (count: number) => Array.from({ length: count }, (_, at) => node(`n${at}`, longer()));

/* As long as a lattice half is, and as the path of one record among 256. Neither holds, which isn't asked here. */
const [BATCH, PATH] = [4627, 8 * 32].map((bytes) => randomBytes(bytes).toString('base64url')) as [
    string,
    string,
];
const answerFor = (ids: string[], path = PATH): SignatureHalves => ({
    batches: [{ count: 256, signature: BATCH }],
    records: ids.map((id, index) => ({ id, batch: 0, index, path })),
});
const signatureHalves = vi.fn(async (_ws: string, ids: string[]) => answerFor(ids));
const writers = vi.fn(async () => ({ people: [] }));
let evidence: ReturnType<typeof createEvidence>;
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    signatureHalves.mockReset();
    writers.mockClear();
    evidence = createEvidence({ signatureHalves, writers });
});
afterEach(() => void vi.useRealTimers());
const gather = (nodes: DriveSignedNode[], wait = newWait()) => evidence.gather(WS, nodes, ME, wait);

test('every signature of version 2 a record carries has its half asked for: its own, the key change’s, the one before it and its list’s', () => {
    const all = Array.from({ length: 7 }, longer) as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
    ];
    const [name, change, before, version, versionChange, versionBefore, list] = all;
    const rekey = (signature: string, origin: string) => ({
        signature,
        origin: { signature: origin, signerId: ME },
    });
    const both = node('file', name, {
        metadataRekey: rekey(change, before),
        versions: [
            { id: 'v', signer: ME, signature: version, rekey: rekey(versionChange, versionBefore) },
            { id: 'old', signer: ME, signature: older(), pastKey: { signature: list } },
            { id: 'older', signer: ME, signature: older(), pastKey: { signature: older() } },
        ],
    });
    expect(new Set(halfIdsIn([both, both, node('one', older()), node('none', null)]))).toEqual(
        new Set(all.map(idOf)),
    );
    expect(halfIdsIn([both, both])).toHaveLength(7);
});

test('records in version 1 ask for nothing', async () => {
    expect(await gather([node('one', older()), node('none', null)])).toEqual({});
    expect(signatureHalves).not.toHaveBeenCalled();
    expect(writers).not.toHaveBeenCalled();
});

test('it asks 64 at a time, each once, and hands a batch on once', async () => {
    const nodes = many(65);
    signatureHalves.mockImplementation(async (_ws, ids) => answerFor(ids));
    const { halves } = await gather([...nodes, ...nodes]);
    expect(signatureHalves.mock.calls.map(([, ids]) => ids.length)).toEqual([64, 1]);
    expect(new Set(halves!.records.map(({ id }) => id))).toEqual(
        new Set(nodes.map((each) => idOf(each.metadataSignature!))),
    );
    expect(halves!.batches).toEqual([{ count: 256, signature: BATCH }]);
});

test('a half that was left out, or that nobody asked for, isn’t there; the next one asks for it anew', async () => {
    const nodes = many(2);
    const [here, out] = nodes.map((each) => idOf(each.metadataSignature!));
    signatureHalves.mockImplementationOnce(async () => answerFor([here!, 'somebody else’s']));
    const first = await gather(nodes);
    expect(first.halves!.records.map(({ id }) => id)).toEqual([here]);
    expect(first.short).toBe(true);
    const { halves, short } = await gather(nodes);
    expect(halves!.records.map(({ id }) => id)).toContain(out);
    expect(short).toBeUndefined();
});

test.each([
    ['that failed', () => Promise.reject(new Error('Offline.'))],
    ['without records', async () => ({ batches: [] }) as unknown as SignatureHalves],
    ['of nothing', async () => null as unknown as SignatureHalves],
])(
    'an answer %s is none after a second try, and nothing more is asked in that act',
    async (_name, answer) => {
        signatureHalves.mockImplementation(answer);
        const wait = newWait();
        const asking = gather(many(1000), wait);
        await vi.advanceTimersByTimeAsync(1000);
        expect(await asking).toEqual({ short: true });
        // Four go at once, and the first of them once more: that one says it for all. Nor does the act ask for the next.
        expect(signatureHalves).toHaveBeenCalledTimes(5);
        const next = gather(many(1), wait);
        await vi.advanceTimersByTimeAsync(1000);
        expect((await next).short).toBe(true);
        expect(signatureHalves).toHaveBeenCalledTimes(5);
    },
);

test('what came before the wait was over counts, and nothing is asked once it is', async () => {
    const nodes = many(640);
    let calls = 0;
    signatureHalves.mockImplementation(async (_ws, ids) => {
        if (++calls > 1) await new Promise(() => {});
        return answerFor(ids);
    });
    const wait = newWait();
    const asking = gather(nodes, wait);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await asking).halves!.records).toHaveLength(64);
    expect(wait.left).toBe(0);
    const asked = calls;
    expect(await gather(nodes, wait)).toEqual({ short: true });
    expect(signatureHalves).toHaveBeenCalledTimes(asked);
    // The next thing a person does waits for none that hangs.
    signatureHalves.mockImplementation(async (_ws, ids) => answerFor(ids));
    expect((await gather(nodes)).halves!.records).toHaveLength(640);
});

test('people are asked about for what they signed in version 2, and never this account', async () => {
    const version = {
        id: 'v',
        signer: 'femi',
        signature: longer(),
        // Closed by somebody in version 1, which the worker checks as it always did.
        pastKey: { signerId: 'sam', signature: older() },
    };
    await gather([
        node('file', null, { versions: [version] }),
        node('mine', longer(), { metadataSigner: ME.toUpperCase() }),
    ]);
    expect(writers.mock.calls).toEqual([[WS, { nodeIds: [], versionIds: ['v'] }]]);
});

test('after a lock what was asked for before it is nobody’s, and no more of it is asked', async () => {
    const answers: (() => void)[] = [];
    signatureHalves.mockImplementation(async (_ws, ids) => {
        await new Promise<void>((done) => answers.push(done));
        return answerFor(ids);
    });
    const asking = gather(many(1000));
    const refused = expect(asking).rejects.toThrow('locked');
    evidence.clear();
    for (const answer of answers) answer();
    await refused;
    expect(signatureHalves).toHaveBeenCalledTimes(4);
});

test('one request that fails goes once more, and takes nothing from what another brings', async () => {
    const nodes = many(128);
    const last = idOf(nodes[127]!.metadataSignature!);
    let fails = 1;
    signatureHalves.mockImplementation(async (_ws, ids) => {
        if (ids.includes(last) && fails-- > 0) throw new Error('Offline.');
        return answerFor(ids);
    });
    for (const [failing, records, short] of [
        [1, 128, undefined],
        [2, 64, true],
    ] as const) {
        fails = failing;
        signatureHalves.mockClear();
        const asking = gather(nodes);
        await vi.advanceTimersByTimeAsync(1000);
        const evidence = await asking;
        expect(evidence.halves!.records).toHaveLength(records);
        expect(evidence.short).toBe(short);
        expect(signatureHalves).toHaveBeenCalledTimes(3);
    }
});

test('a request that was given up on is nothing to wait for: the next one asks at once', async () => {
    const nodes = many(1);
    signatureHalves.mockImplementationOnce(() => new Promise(() => {}));
    const asking = gather(nodes);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await asking).toEqual({ short: true });
    signatureHalves.mockImplementation(async (_ws, ids) => answerFor(ids));
    const next = gather(nodes);
    await vi.advanceTimersByTimeAsync(0);
    expect(signatureHalves).toHaveBeenCalledTimes(2);
    expect((await next).halves!.records).toHaveLength(1);
});

test.each<[string, (whole: SignatureHalves) => SignatureHalves]>([
    ['whose signature is cut short', (whole) => garbled(whole, { signature: BATCH.slice(4) })],
    ['whose signature is no text of bytes', (whole) => garbled(whole, { signature: `${BATCH}!` })],
    ['whose signature is missing', (whole) => garbled(whole, { signature: undefined })],
    ['over no number of records', (whole) => garbled(whole, { count: 0 })],
    ['over more than there can be', (whole) => garbled(whole, { count: 257 })],
    ['outside its batch', (whole) => misplaced(whole, { index: 256 })],
    ['without its path', (whole) => misplaced(whole, { path: '' })],
    ['with another place’s path', (whole) => misplaced(whole, { path: PATH.slice(0, 43) })],
    ['with a path that is no text of bytes', (whole) => misplaced(whole, { path: '?' })],
])('a half %s isn’t here, and the next one asks for it anew', async (_name, over) => {
    signatureHalves.mockImplementationOnce(async (_ws, ids) => over(answerFor(ids)));
    const nodes = many(1);
    expect(await gather(nodes)).toEqual({ short: true });
    signatureHalves.mockImplementation(async (_ws, ids) => answerFor(ids));
    expect((await gather(nodes)).halves!.records).toHaveLength(1);
});
const garbled = (whole: SignatureHalves, over: object) => ({
    ...whole,
    batches: whole.batches.map((batch) => ({ ...batch, ...over })),
});
const misplaced = (whole: SignatureHalves, over: object) => ({
    ...whole,
    records: whole.records.map((each) => ({ ...each, ...over })),
});

test('one alone in its batch has no path, and the last of an odd number a shorter one', async () => {
    const [alone, odd] = many(2);
    signatureHalves.mockImplementationOnce(async (_ws, ids) => ({
        batches: [1, 3].map((count) => ({ count, signature: BATCH })),
        records: [
            { id: ids[0]!, batch: 0, index: 0, path: '' },
            { id: ids[1]!, batch: 1, index: 2, path: PATH.slice(0, 42) + 'A' },
        ],
    }));
    expect((await gather([alone!, odd!])).halves!.records).toHaveLength(2);
});

describe('an act that checks everything and then makes it', () => {
    /* As checkAhead has them: 128 files at a time, each with a name and a version. */
    const files = (count: number) =>
        Array.from({ length: count }, (_, at) =>
            node(`f${at}`, longer(), {
                versions: [{ id: `v${at}`, signer: ME, signature: longer() }],
            }),
        );
    async function ahead(all: DriveSignedNode[], wait = newWait()) {
        for (let at = 0; at < all.length; at += 128) {
            const some = all.slice(at, at + 128);
            evidence.together(some, wait);
            expect((await gather(some, wait)).short).toBeUndefined();
        }
        return wait;
    }
    const asked = () => signatureHalves.mock.calls.map(([, ids]) => ids);
    beforeEach(() => {
        signatureHalves.mockImplementation(async (_ws, ids) => answerFor(ids));
    });

    test('asks for a few files once, and for more than it holds twice, by the same requests', async () => {
        const [few, more] = [files(1024), files(1100)];
        const held = await ahead(few);
        // Every tenth: each batch comes up all the same.
        const tenth = (_: unknown, at: number) => at % 10 === 0;
        for (const file of few.filter(tenth))
            expect((await gather([file], held)).short).toBeUndefined();
        expect(asked()).toHaveLength(32);
        signatureHalves.mockClear();
        const wait = await ahead(more);
        const first = asked();
        expect(first).toHaveLength(35);
        signatureHalves.mockClear();
        for (const file of more.filter(tenth)) {
            const { halves, short } = await gather([file], wait);
            expect(short).toBeUndefined();
            expect(halves!.records).toHaveLength(2);
        }
        expect(asked()).toEqual(first);
    });

    test('asks alone for one that is another by now, and holds on to the rest', async () => {
        const some = files(10);
        const wait = await ahead(some);
        signatureHalves.mockClear();
        const other = files(1);
        await gather(other, wait);
        await gather(some, wait);
        expect(asked().map((ids) => ids.length)).toEqual([2]);
    });

    test('never holds a batch that didn’t come whole, and asks no more once one ran out of time', async () => {
        const all = files(1100);
        const wait = await ahead(all);
        signatureHalves.mockClear();
        // Of the first batch again, three of its four requests are answered.
        let calls = 0;
        signatureHalves.mockImplementation(async (_ws, ids) => {
            if (++calls === 4) await new Promise(() => {});
            return answerFor(ids);
        });
        const first = gather([all[0]!], wait);
        await vi.advanceTimersByTimeAsync(10_000);
        expect((await first).short).toBeUndefined();
        expect((await gather([all[1]!], wait)).short).toBe(true);
        expect(calls).toBe(4);
    });
});

test('each time it asks it waits ten seconds, however long it waited before, or the computer slept', async () => {
    const wait = newWait();
    signatureHalves.mockImplementation(async (_ws, ids) => {
        await new Promise((resolve) => setTimeout(resolve, 9000));
        return answerFor(ids);
    });
    for (let time = 0; time < 3; time++) {
        const asking = gather(many(1), wait);
        await vi.advanceTimersByTimeAsync(9000);
        expect((await asking).short).toBeUndefined();
    }
    signatureHalves.mockImplementation(async (_ws, ids) => {
        vi.setSystemTime(Date.now() + 3_600_000);
        return answerFor(ids);
    });
    for (let time = 0; time < 2; time++)
        expect((await gather(many(1), wait)).short).toBeUndefined();
});

test('it is short where no answer came about somebody, and not where the server has nothing of them', async () => {
    signatureHalves.mockImplementation(async (_ws, ids) => answerFor(ids));
    const theirs = [node('theirs', longer(), { metadataSigner: 'femi' })];
    expect((await gather(theirs)).short).toBeUndefined();
    evidence.clear();
    writers.mockRejectedValueOnce(new Error('Offline.'));
    expect((await gather(theirs)).short).toBe(true);
    // Of a record a key change sealed again its own signature is for older apps, and nothing is checked by it.
    const [own, change, before] = [longer(), longer(), longer()];
    const kept = node('kept', own, {
        metadataRekey: { signature: change, origin: { signature: before, signerId: ME } },
    });
    signatureHalves.mockImplementation(async (_ws, ids) =>
        answerFor(ids.filter((id) => id !== idOf(own))),
    );
    expect((await gather([kept])).short).toBeUndefined();
    // Whether what was locked again is what was written may hang on the change, so nothing goes on without it either.
    signatureHalves.mockImplementation(async () => answerFor([idOf(before)]));
    expect((await gather([kept])).short).toBe(true);
    // Nor does the server have a half of what is no signature, or a later app's: its form says all of it.
    signatureHalves.mockImplementation(async () => answerFor([]));
    const later = Buffer.from(longer(), 'base64url').fill(3, 0, 1).toString('base64url');
    for (const signature of [randomBytes(70).toString('base64url'), later])
        expect((await gather([node('odd', signature)])).short).toBeUndefined();
});

test('of a record whose keys were changed, who wrote it and who changed them each wait for what is theirs alone', () => {
    const [change, before] = [longer(), longer()];
    const kept = node('kept', null, {
        metadataSigner: 'Changed',
        metadataRekey: { signature: change, origin: { signature: before, signerId: 'wrote' } },
    });
    const half = { count: 1, signature: '', index: 0, path: '' };
    const wait = (missing: Record<string, 'left out' | 'no answer'>) => {
        const lacks = (why: string) => Object.keys(missing).filter((id) => missing[id] === why);
        const here = [change, before].map(idOf).filter((id) => !(id in missing));
        const look: LookEvidence = {
            halves: new Map(here.map((id) => [id, half])),
            leftOut: new Set(lacks('left out')),
            people: new Map(lacks('no answer').map((id) => [id, 'no answer'])),
        };
        return (['writer', 'rekeyer'] as const).map((who) =>
            unanswered(kept, look, { record: 'metadata', who }),
        );
    };
    expect(wait({ [idOf(before)]: 'no answer', [idOf(change)]: 'left out' })).toEqual([
        true,
        false,
    ]);
    expect(wait({ [idOf(before)]: 'left out', changed: 'no answer' })).toEqual([false, true]);
    // What the server left out of theirs no other answer brings.
    expect(wait({ [idOf(before)]: 'left out', wrote: 'no answer' })).toEqual([false, false]);
    // With all of the writer's here, it is the change that would tell whether that is what was written.
    expect(wait({ [idOf(change)]: 'no answer' })).toEqual([true, true]);
});

test('an earlier version waits for its list’s half as well, and for an answer about whoever closed its key', () => {
    const [own, list] = [longer(), longer()];
    const half = { count: 1, signature: '', index: 0, path: '' };
    const old = node('file', null, {
        versions: [
            {
                id: 'v',
                signer: 'wrote',
                signature: own,
                pastKey: { signature: list, signerId: 'Closed' },
            },
        ],
    });
    const waits = (look: Partial<LookEvidence>) =>
        unanswered(
            old,
            {
                halves: new Map([[idOf(own), half]]),
                leftOut: new Set(),
                people: new Map(),
                ...look,
            },
            { record: 'version', who: 'writer' },
        );
    expect(waits({})).toBe(true);
    expect(waits({ leftOut: new Set([idOf(list)]) })).toBe(false);
    const both = new Map([own, list].map((one) => [idOf(one), half]));
    expect(waits({ halves: both })).toBe(false);
    expect(waits({ halves: both, people: new Map([['closed', 'no answer']]) })).toBe(true);
});

test('there is more to ask about an item while a half or an answer about somebody isn’t here', () => {
    const [change, before] = [longer(), longer()];
    const kept = node('kept', longer(), {
        metadataRekey: { signature: change, origin: { signature: before, signerId: 'wrote' } },
    });
    const half = { count: 1, signature: '', index: 0, path: '' };
    const lacks = (what?: string) =>
        !hasAllOf(kept, {
            halves: new Map(
                [change, before].filter((one) => one !== what).map((one) => [idOf(one), half]),
            ),
            leftOut: new Set(),
            people: new Map([['wrote', what === 'wrote' ? 'no answer' : 'nothing']]),
        });
    // Its own signature beside a key change's is for older apps, and that there are no keys of somebody is an answer.
    expect(lacks()).toBe(false);
    for (const what of [change, before, 'wrote']) expect(lacks(what)).toBe(true);
});

/*
 * What a name that goes back in a key change is signed as (`putBackForm`, client.ts), as both languages are held to it
 * (packages/crypto/scripts/version-two-family-cases.ts states every answer). A device that signed it stronger than
 * another would vouch for a record nobody could check.
 */
const shared = JSON.parse(
    readFileSync(
        new URL(
            '../../../crates/hushos-core/fixtures/version-two-family-cases.json',
            import.meta.url,
        ),
        'utf8',
    ),
) as {
    locked: Record<
        string,
        {
            origin: { signature: string; signerId: string | null };
            change: { signature: string };
        }
    >;
    keptCases: {
        name: string;
        record: string;
        without: ('writer' | 'change')[];
        expected: [RecordIntegrity, string, boolean | null];
        putBack?: string;
    }[];
};
const putBack = shared.keptCases.filter((at) => at.putBack);
test('the shared cases say what is put back with every half, and without either', () => {
    expect(new Set(putBack.map(({ without }) => without.join()))).toEqual(
        new Set(['', 'writer', 'change']),
    );
});
test.each(putBack.map((at) => [at.name, at] as const))(
    'a name put back in a key change is signed as the shared answer: %s',
    async (_, { record, without, expected, putBack }) => {
        const { origin, change } = shared.locked[record]!;
        const whose = { writer: origin.signature, change: change.signature };
        const out = without.map((who) => idOf(whose[who]));
        signatureHalves.mockImplementation(async (_ws, ids) =>
            answerFor(ids.filter((id) => !out.includes(id))),
        );
        const { short } = await gather([
            node('name', null, { metadataRekey: { signature: change.signature, origin } }),
        ]);
        expect(short ? 'resealed' : signatureFormFor(expected[0])).toBe(putBack);
    },
);
