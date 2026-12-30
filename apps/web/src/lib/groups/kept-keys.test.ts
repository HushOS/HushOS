import type { GroupWriter } from '@hushos/crypto';
import type { RecordWriters } from '@hushos/drive/api';
import type { NamedRecord } from '@hushos/drive/named-records';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createKeptKeys } from './kept-keys';

/*
 * Whose keys are asked for beside the family's own route, and what a check is told of somebody no keys came of: that
 * nothing is kept, or that there was no answer. How often it asks, and by what, is tested beside record-writers.ts.
 */
const [ME, GONE, OTHER, HERE, GUEST, STRANGER] = [
    'me',
    'gone',
    'other',
    'here',
    'guest',
    'stranger',
];
const WS = 'photos';

/* Text as long as a key of that many bytes. */
const key = (name: string, bytes: number) => name.padEnd(Math.ceil((bytes * 4) / 3), '_');
const keys = (id: string) => ({
    keyVersion: 2,
    encryptionPublicKey: key(`${id}-x`, 32),
    signingPublicKey: key(`${id}-ed`, 32),
    mlDsaPublicKey: key(`${id}-ml`, 1952),
    kemPublicKey: key(`${id}-kem`, 1184),
    keysSignature: `${id}-statement`,
});
const person = (id: string) =>
    ({ id, identityVersion: 2, ...keys(id), links: [] }) as unknown as RecordWriters['people'][0];
const writer = (userId: string, more: Partial<GroupWriter> = {}): GroupWriter => ({
    userId,
    pinned: null,
    served: null,
    links: null,
    personal: null,
    ...more,
});
const people = [
    writer(GONE.toUpperCase(), { gone: true }),
    writer(OTHER, { gone: true }),
    writer(HERE, { served: keys(HERE), links: [], gone: false }),
    writer(GUEST, { personal: { current: 'guest-ed', retired: [] } }),
    writer(ME, { gone: true }),
];
const record = (
    id: string,
    named: string[],
    { longer = false, kind = 'node' }: { longer?: boolean; kind?: 'node' | 'version' } = {},
): NamedRecord => ({ kind, id, people: named.map((each) => ({ id: each, longer })) });

/* What the server has, by person; null while it doesn't answer. */
let has: string[] | null;
const ask = vi.fn(
    async (
        _ws: string,
        { nodeIds, versionIds }: { nodeIds: string[]; versionIds: string[] },
    ): Promise<RecordWriters> => {
        if (!has) throw new Error('No answer.');
        if (!nodeIds.length && !versionIds.length) throw new Error('Asked about nothing.');
        return { people: has.map(person) };
    },
);
let kept: ReturnType<typeof createKeptKeys>;
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    has = [GONE, OTHER, GUEST];
    ask.mockReset();
    kept = createKeptKeys(ask);
});
afterEach(() => void vi.useRealTimers());
const seconds = (count: number) => vi.setSystemTime(Date.now() + count * 1000);
const add = (records: NamedRecord[], signs = false) =>
    kept.add(people, WS, records, { me: ME, signs });
const look = async (records: NamedRecord[], signs = false) => (await add(records, signs)).writers;
const of = (writers: GroupWriter[], id: string) =>
    writers.find(({ userId }) => userId.toLowerCase() === id)!;

test('somebody gone is judged by the keys the server kept, asked for once by one record of theirs', async () => {
    const records = [
        record('one', [GONE, HERE]),
        record('two', [GONE.toUpperCase()]),
        record('three', [OTHER], { kind: 'version' }),
    ];
    const [first, second] = await Promise.all([look(records), look(records)]);
    for (const writers of [first!, second!, await look(records)])
        for (const id of [GONE, OTHER])
            expect(of(writers, id)).toMatchObject({ served: keys(id), links: [], gone: true });
    expect(ask.mock.calls).toEqual([[WS, { nodeIds: ['one'], versionIds: ['three'] }]]);
    // Their links may have grown since.
    seconds(600);
    await look(records);
    expect(ask).toHaveBeenCalledTimes(2);
    // Everybody else is as they were.
    expect(of(first!, HERE)).toBe(people[2]);
    expect(first).toHaveLength(people.length);
});

test('nobody is asked about whose keys are here, nor a guest over a record in version 1', async () => {
    await look([
        record('mine', [ME], { longer: true }),
        record('theirs', [HERE], { longer: true }),
        // A guest’s name in version 1 goes by the pin alone.
        record('guests', [GUEST]),
    ]);
    expect(ask).not.toHaveBeenCalled();
    const [guest] = (await look([record('v2', [GUEST], { longer: true })])).filter(
        ({ userId }) => userId === GUEST,
    );
    expect(guest).toMatchObject({ served: keys(GUEST), links: [] });
});

test('what is asked is the same whether or not this person has a pin of whom a record names', async () => {
    const pinned = [record('v2', [GUEST], { longer: true })];
    const unknown = [record('v2', [STRANGER], { longer: true })];
    await look(pinned);
    has = [STRANGER];
    // Keys that nothing here could be held to make nobody a writer who is known.
    expect(await look(unknown)).toEqual(people);
    expect(ask.mock.calls[1]).toEqual(ask.mock.calls[0]);
    expect(ask).toHaveBeenCalledTimes(2);
});

test('what signs asks only for records in version 2: one in version 1 is signed again as ever', async () => {
    expect(await look([record('one', [GONE])], true)).toEqual(people);
    expect(ask).not.toHaveBeenCalled();
    const writers = await look([record('two', [GONE], { longer: true })], true);
    expect(of(writers, GONE)).toMatchObject({ served: keys(GONE) });
});

test('somebody left out of an answer is one of whom nothing is kept, and everybody else is as before', async () => {
    has = [OTHER];
    const writers = await look([record('one', [GONE, OTHER])]);
    expect(of(writers, GONE)).toEqual({ ...of(people, GONE), kept: 'nothing' });
    expect(of(writers, OTHER)).toEqual({ ...of(people, OTHER), served: keys(OTHER), links: [] });
    expect(of(writers, HERE)).toBe(people[2]);
});

test('what signs is told where there was no answer, and a long pass asks about somebody once', async () => {
    has = [];
    const page = [record('one', [GONE], { longer: true })];
    for (let at = 0; at < 20; at++) {
        expect(of(await look(page, true), GONE)).toMatchObject({ gone: true, served: null });
        seconds(20);
    }
    expect(ask).toHaveBeenCalledTimes(1);
    // One that failed isn't an answer: the pass's next page asks again.
    kept.clear();
    ask.mockClear();
    has = null;
    expect(of(await look(page, true), GONE)).toMatchObject({ served: null, kept: 'no answer' });
    seconds(20);
    await look(page, true);
    expect(ask).toHaveBeenCalledTimes(2);
});

test('of whom no answer came is said, whether or not anybody here knows them, and only of version 2', async () => {
    const both = [
        record('one', [GUEST, STRANGER.toUpperCase()], { longer: true }),
        record('two', [GONE]),
        record('three', [HERE], { longer: true }),
    ];
    has = null;
    expect((await add(both)).unanswered).toEqual([GUEST, STRANGER]);
    kept.clear();
    // That there is nothing of them is an answer.
    has = [];
    expect((await add(both)).unanswered).toEqual([]);
});
