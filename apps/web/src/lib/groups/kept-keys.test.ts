import type { GroupWriter } from '@hushos/crypto';
import type { RecordWriters } from '@hushos/drive/api';
import type { NamedRecord } from '@hushos/drive/named-records';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createKeptKeys } from './kept-keys';

/*
 * Whose keys are asked for beside the family's own route, how often, and what
 * a check is told of somebody no keys came of: that nothing is kept, or, where
 * the request failed or its answer can't be read, that one may come yet.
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
const look = (records: NamedRecord[], signs = false) =>
    kept.add(people, WS, records, { me: ME, signs });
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

const garbled = (over: object) => async () =>
    ({ people: [{ ...person(GONE), ...over }] }) as unknown as RecordWriters;
test.each<[string, () => Promise<RecordWriters>]>([
    ['one that failed', () => Promise.reject(new Error('Too many requests.'))],
    ['one without people', async () => ({}) as RecordWriters],
    ['one of nobody', async () => ({ people: [null] }) as unknown as RecordWriters],
    ['one without an id', garbled({ id: undefined })],
    ['keys that are none', garbled({ mlDsaPublicKey: 7 })],
    ['keys left out', garbled({ kemPublicKey: undefined })],
    ['a key that is empty', garbled({ mlDsaPublicKey: '' })],
    ['a key that is cut short', garbled({ signingPublicKey: 'gone-ed' })],
    ['a key of the older kind', garbled({ identityVersion: 3 })],
    ['half of the pair', garbled({ kemPublicKey: null })],
    ['the other half', garbled({ mlDsaPublicKey: null })],
    ['a statement that is empty', garbled({ keysSignature: '' })],
    ['no key version', garbled({ keyVersion: null })],
    ['no links', garbled({ links: undefined })],
    ['a link that is none', garbled({ links: [null] })],
])(
    '%s is no answer: theirs may come yet, and it is asked again after some seconds',
    async (_name, answer) => {
        const records = [record('one', [GONE])];
        ask.mockImplementationOnce(answer);
        for (const writers of [await look(records), await look(records)])
            expect(of(writers, GONE)).toEqual({ ...of(people, GONE), kept: 'no answer' });
        expect(ask).toHaveBeenCalledTimes(1);
        seconds(10);
        expect(of(await look(records), GONE)).toMatchObject({ served: keys(GONE), gone: true });
        expect(ask).toHaveBeenCalledTimes(2);
    },
);

test('an answer that leaves somebody out says that nothing is kept of them, for a while', async () => {
    has = [OTHER];
    const records = [record('one', [GONE]), record('two', [GUEST], { longer: true })];
    for (let at = 0; at < 3; at++) {
        const writers = await look(records);
        for (const id of [GONE, GUEST])
            expect(of(writers, id)).toEqual({ ...of(people, id), kept: 'nothing' });
        seconds(60);
    }
    expect(ask).toHaveBeenCalledTimes(1);
    // It is only the server’s word, so it isn’t kept for good.
    seconds(600);
    has = [GONE, GUEST];
    expect(of(await look(records), GONE)).toMatchObject({ served: keys(GONE) });
});

test('nothing is kept of somebody whose keys there never were a pair of', async () => {
    const without = { mlDsaPublicKey: null, kemPublicKey: null, keysSignature: null };
    ask.mockImplementationOnce(garbled({ ...without, identityVersion: 1 }));
    const records = Array.from({ length: 100 }, (_, at) => record(`r${at}`, [GONE]));
    const writers = await look(records);
    expect(of(writers, GONE)).toEqual({ ...of(people, GONE), kept: 'nothing' });
    // It is about them and not about a record.
    expect(ask).toHaveBeenCalledTimes(1);
});

test('somebody left out for a record that was changed meanwhile is asked about with the others', async () => {
    // The first names somebody else by now.
    ask.mockImplementation(async (_ws, { nodeIds }) => ({
        people: nodeIds.includes('other') ? [person(GONE)] : [],
    }));
    const [renamed, other] = [record('renamed', [GONE]), record('other', [GONE])];
    expect(of(await look([renamed]), GONE)).toMatchObject({ kept: 'nothing' });
    expect(of(await look([other]), GONE)).toMatchObject({ served: keys(GONE) });
    kept.clear();
    // So is somebody who has changed since a record that was asked with for another.
    await look([record('others', [OTHER]), renamed]);
    ask.mockImplementationOnce(async () => ({ people: [person(GONE)] }));
    expect(of(await look([record('others', [GONE])]), GONE)).toMatchObject({ served: keys(GONE) });
    kept.clear();
    // On one screen as well.
    expect(of(await look([renamed, other]), GONE)).toMatchObject({ served: keys(GONE) });
});

test('a long list of somebody nothing is kept of is asked about in batches, each record once', async () => {
    has = [];
    const records = Array.from({ length: 200 }, (_, at) => record(`r${at}`, [GONE]));
    const [writers] = await Promise.all([look(records), look(records)]);
    expect(of(writers!, GONE)).toMatchObject({ kept: 'nothing' });
    const asked = ask.mock.calls.map(([, { nodeIds }]) => nodeIds);
    expect(asked.map(({ length }) => length)).toEqual([1, 64, 64, 64, 7]);
    expect(new Set(asked.flat()).size).toBe(200);
    // Drawn again, and as it grows by one.
    await look(records);
    expect(ask).toHaveBeenCalledTimes(5);
    await look([...records, record('new', [GONE])]);
    expect(ask.mock.calls.slice(5)).toEqual([[WS, { nodeIds: ['new'], versionIds: [] }]]);
    // Without an answer for a new one, it can't be said of them that nothing is kept.
    has = null;
    const later = await look([...records, record('newer', [GONE])]);
    expect(of(later, GONE)).toMatchObject({ kept: 'no answer' });
});

test('what was answered before a lock isn’t held after it', async () => {
    has = [];
    let answer = () => {};
    ask.mockImplementationOnce(async () => {
        await new Promise<void>((done) => (answer = done));
        return { people: [] };
    });
    const before = look([record('one', [GONE])]);
    kept.clear();
    answer();
    await before;
    has = [GONE];
    expect(of(await look([record('one', [GONE])]), GONE)).toMatchObject({ served: keys(GONE) });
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

test('of more records than one request takes the rest are asked in turn, until one fails', async () => {
    const many = Array.from({ length: 100 }, (_, at) => `member-${at}`);
    const members = many.map((id) => writer(id, { gone: true }));
    const records = many.map((id, at) => record(`r${at}`, [id]));
    has = many;
    const all = () => kept.add(members, WS, records, { me: ME, signs: false });
    // The first answer had them all.
    expect((await all()).every(({ served }) => served)).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);

    kept.clear();
    ask.mockClear();
    ask.mockImplementation(async (_ws, { nodeIds }) => ({
        people: nodeIds.map((id) => person(`member-${id.slice(1)}`)),
    }));
    expect((await all()).every(({ served }) => served)).toBe(true);
    expect(ask.mock.calls.map(([, { nodeIds }]) => nodeIds.length)).toEqual([64, 36]);

    kept.clear();
    ask.mockClear();
    ask.mockRejectedValueOnce(new Error('Too many requests.'));
    expect((await all()).every(({ kept: said }) => said === 'no answer')).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
});
