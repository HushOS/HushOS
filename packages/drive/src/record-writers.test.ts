import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { newWait } from './act-wait';
import type { RecordWriters } from './api';
import type { NamedRecord } from './named-records';
import { createRecordWriters } from './record-writers';

/*
 * How often the server is asked for the keys of people whom records name, by which records, and what is said of
 * somebody no keys came of: that there is nothing, or, where the request failed or its answer can't be read, that
 * some may come yet.
 */
const [GONE, OTHER, GUEST] = ['gone', 'other', 'guest'];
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
const record = (id: string, named: string[], kind: 'node' | 'version' = 'node'): NamedRecord => ({
    kind,
    id,
    people: named.map((each) => ({ id: each, longer: true })),
});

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
let writers: ReturnType<typeof createRecordWriters>;
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    has = [GONE, OTHER, GUEST];
    ask.mockReset();
    writers = createRecordWriters(ask);
});
afterEach(() => void vi.useRealTimers());
const seconds = (count: number) => vi.setSystemTime(Date.now() + count * 1000);
/* Everybody whom these records name. */
const look = (records: NamedRecord[], wait?: ReturnType<typeof newWait>) => {
    const wanted = new Map<string, NamedRecord[]>();
    for (const each of records)
        for (const { id } of each.people) wanted.set(id, [...(wanted.get(id) ?? []), each]);
    return writers.know(WS, wanted, wait);
};
const good = (id: string) => ({ served: keys(id), links: [] });

test('somebody is asked about once, by one record of theirs, and again after some minutes', async () => {
    const records = [
        record('one', [GONE]),
        record('two', [GONE]),
        record('three', [OTHER], 'version'),
    ];
    const [first, second] = await Promise.all([look(records), look(records)]);
    for (const known of [first!, second!, await look(records)])
        for (const id of [GONE, OTHER]) expect(known.get(id)).toEqual(good(id));
    expect(ask.mock.calls).toEqual([[WS, { nodeIds: ['one'], versionIds: ['three'] }]]);
    // Their links may have grown since.
    seconds(600);
    await look(records);
    expect(ask).toHaveBeenCalledTimes(2);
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
        for (const known of [await look(records), await look(records)])
            expect(known.get(GONE)).toBe('no answer');
        expect(ask).toHaveBeenCalledTimes(1);
        seconds(10);
        expect((await look(records)).get(GONE)).toEqual(good(GONE));
        expect(ask).toHaveBeenCalledTimes(2);
    },
);

test('an answer that leaves somebody out says that there is nothing of them, for a while', async () => {
    has = [OTHER];
    const records = [record('one', [GONE]), record('two', [GUEST])];
    for (let at = 0; at < 3; at++) {
        const known = await look(records);
        for (const id of [GONE, GUEST]) expect(known.get(id)).toBe('nothing');
        seconds(60);
    }
    expect(ask).toHaveBeenCalledTimes(1);
    // It is only the server’s word, so it isn’t kept for good.
    seconds(600);
    has = [GONE, GUEST];
    expect((await look(records)).get(GONE)).toEqual(good(GONE));
});

test('there is nothing of somebody whose keys never were a pair', async () => {
    const without = { mlDsaPublicKey: null, kemPublicKey: null, keysSignature: null };
    ask.mockImplementationOnce(garbled({ ...without, identityVersion: 1 }));
    const records = Array.from({ length: 100 }, (_, at) => record(`r${at}`, [GONE]));
    expect((await look(records)).get(GONE)).toBe('nothing');
    // It is about them and not about a record.
    expect(ask).toHaveBeenCalledTimes(1);
});

test('somebody left out for a record that was changed meanwhile is asked about with the others', async () => {
    // The first names somebody else by now.
    ask.mockImplementation(async (_ws, { nodeIds }) => ({
        people: nodeIds.includes('other') ? [person(GONE)] : [],
    }));
    const [renamed, other] = [record('renamed', [GONE]), record('other', [GONE])];
    expect((await look([renamed])).get(GONE)).toBe('nothing');
    expect((await look([other])).get(GONE)).toEqual(good(GONE));
    writers.clear();
    // So is somebody who has changed since a record that was asked with for another.
    await look([record('others', [OTHER]), renamed]);
    ask.mockImplementationOnce(async () => ({ people: [person(GONE)] }));
    expect((await look([record('others', [GONE])])).get(GONE)).toEqual(good(GONE));
    writers.clear();
    // On one screen as well.
    expect((await look([renamed, other])).get(GONE)).toEqual(good(GONE));
});

test('a long list of somebody there is nothing of is asked about in batches, each record once', async () => {
    has = [];
    const records = Array.from({ length: 200 }, (_, at) => record(`r${at}`, [GONE]));
    const [known] = await Promise.all([look(records), look(records)]);
    expect(known!.get(GONE)).toBe('nothing');
    const asked = ask.mock.calls.map(([, { nodeIds }]) => nodeIds);
    expect(asked.map(({ length }) => length)).toEqual([1, 64, 64, 64, 7]);
    expect(new Set(asked.flat()).size).toBe(200);
    // Drawn again, and as it grows by one.
    await look(records);
    expect(ask).toHaveBeenCalledTimes(5);
    await look([...records, record('new', [GONE])]);
    expect(ask.mock.calls.slice(5)).toEqual([[WS, { nodeIds: ['new'], versionIds: [] }]]);
    // Without an answer for a new one, it can't be said of them that there is nothing.
    has = null;
    const later = await look([...records, record('newer', [GONE])]);
    expect(later.get(GONE)).toBe('no answer');
});

test('of more records than one request takes the rest are asked in turn, until one fails', async () => {
    const many = Array.from({ length: 100 }, (_, at) => `member-${at}`);
    const records = many.map((id, at) => record(`r${at}`, [id]));
    has = many;
    const all = async () => [...(await look(records)).values()];
    // The first answer had them all.
    expect((await all()).every((each) => typeof each === 'object')).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);

    writers.clear();
    ask.mockClear();
    ask.mockImplementation(async (_ws, { nodeIds }) => ({
        people: nodeIds.map((id) => person(`member-${id.slice(1)}`)),
    }));
    expect((await all()).every((each) => typeof each === 'object')).toBe(true);
    expect(ask.mock.calls.map(([, { nodeIds }]) => nodeIds.length)).toEqual([64, 36]);

    writers.clear();
    ask.mockClear();
    ask.mockRejectedValueOnce(new Error('Too many requests.'));
    expect((await all()).every((each) => each === 'no answer')).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
});

test('what was answered before a lock isn’t held after it', async () => {
    let answer = () => {};
    ask.mockImplementationOnce(async () => {
        await new Promise<void>((done) => (answer = done));
        return { people: [person(GONE)] };
    });
    const before = look([record('one', [GONE])]);
    writers.clear();
    answer();
    await before;
    expect(writers.held(WS, GONE)).toBeNull();
    has = [];
    expect((await look([record('one', [GONE])])).get(GONE)).toBe('nothing');
});

test('something a person does asks anew what a listing had no word of, and once itself', async () => {
    const page = [record('one', [GONE])];
    for (const before of [null, []]) {
        writers.clear();
        has = before;
        await look(page);
        ask.mockClear();
        seconds(1);
        const wait = newWait();
        expect((await look(page, wait)).get(GONE)).toBe(before ? 'nothing' : 'no answer');
        await look(page, wait);
        // An act may last longer than what is known of them stands for others.
        if (before) seconds(11 * 60);
        if (before) await look(page, wait);
        expect(ask).toHaveBeenCalledTimes(1);
        seconds(1);
        has = [GONE];
        expect((await look(page, newWait())).get(GONE)).toEqual(good(GONE));
    }
    // What there is of them stands, whoever asks.
    ask.mockClear();
    seconds(1);
    await look(page, newWait());
    expect(ask).not.toHaveBeenCalled();
});

test('it waits no longer than the wait lasts, and the next one asks by itself', async () => {
    ask.mockImplementationOnce(() => new Promise(() => {}));
    const page = [record('one', [GONE])];
    const wait = newWait();
    const first = look(page, wait);
    await vi.advanceTimersByTimeAsync(9999);
    const early = vi.fn();
    void first.then(early);
    await vi.advanceTimersByTimeAsync(0);
    expect(early).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await first).get(GONE)).toBe('no answer');
    expect(wait.left).toBe(0);
    // Nothing is left to wait, so nothing is asked.
    expect((await look(page, wait)).get(GONE)).toBe('no answer');
    expect(ask).toHaveBeenCalledTimes(1);
    expect((await look(page, newWait())).get(GONE)).toEqual(good(GONE));
});

test('a request that was given up on is nothing to wait for, and what fails of it later says nothing', async () => {
    let fail: (error: Error) => void;
    ask.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    const page = [record('one', [GONE])];
    const first = look(page, { ...newWait(), left: 2000 });
    await vi.advanceTimersByTimeAsync(2000);
    expect((await first).get(GONE)).toBe('no answer');
    let answer = () => {};
    ask.mockImplementationOnce(async () => {
        await new Promise<void>((done) => (answer = done));
        return { people: [person(GONE)] };
    });
    const next = look(page, newWait());
    expect(ask).toHaveBeenCalledTimes(2);
    fail!(new Error('Offline.'));
    await vi.advanceTimersByTimeAsync(0);
    const third = look(page, newWait());
    answer();
    for (const known of [await next, await third]) expect(known.get(GONE)).toEqual(good(GONE));
    expect(ask).toHaveBeenCalledTimes(2);
});

test('one that is called off ends at once, and asks no more; whoever waited with it has its answer', async () => {
    ask.mockImplementationOnce(
        (...asked: unknown[]) =>
            new Promise((_, refuse) => {
                const signal = asked[2] as AbortSignal;
                signal.addEventListener('abort', () => refuse(new Error('Aborted.')));
            }),
    );
    const page = [record('one', [GONE])];
    const [closed, other] = [new AbortController(), new AbortController()];
    const first = look(page, { ...newWait(), signal: closed.signal });
    const [listing, beside] = [look(page), look(page, newWait())];
    closed.abort();
    expect((await first).get(GONE)).toBe('no answer');
    expect([await listing, await beside].map((known) => known.get(GONE))).toEqual([
        good(GONE),
        good(GONE),
    ]);
    expect(ask).toHaveBeenCalledTimes(2);

    // Nor does one that only waits for what somebody else asked have that asked again.
    writers.clear();
    let answer = () => {};
    ask.mockImplementationOnce(async () => {
        await new Promise<void>((done) => (answer = done));
        return { people: [person(GONE)] };
    });
    const asks = look(page, newWait());
    const waits = look(page, { ...newWait(), signal: other.signal });
    other.abort();
    expect((await waits).get(GONE)).toBe('no answer');
    const third = look(page, newWait());
    answer();
    expect((await asks).get(GONE)).toEqual(good(GONE));
    expect((await third).get(GONE)).toEqual(good(GONE));
    expect(ask).toHaveBeenCalledTimes(3);
});

test('what came for an item somebody looked at stays with it, whatever becomes of it here', async () => {
    const page = [record('one', [GONE, OTHER])];
    const item = { halves: new Map(), leftOut: new Set<string>(), people: new Map(), made: true };
    has = [GONE];
    await look(page, { ...newWait(), look: item });
    // Too old for anything else by then, and asked about by somebody without an answer.
    seconds(11 * 60);
    has = null;
    await look(page, newWait());
    expect(writers.held(WS, GONE)).toBeNull();
    const asked = ask.mock.calls.length;
    const later = await look(page, { ...newWait(0), look: item });
    expect([later.get(GONE), later.get(OTHER)]).toEqual([good(GONE), 'nothing']);
    expect(ask).toHaveBeenCalledTimes(asked);
    // Once there is a later answer, that counts.
    seconds(1);
    has = [GONE, OTHER];
    const now = await look(page, { ...newWait(), look: item });
    expect(now.get(OTHER)).toEqual(good(OTHER));
    expect(item.people.get(OTHER)).toEqual(good(OTHER));
});

test('a late answer never takes the place of what was asked after it, and counts where nothing was', async () => {
    const answers: ((people: RecordWriters['people']) => void)[] = [];
    ask.mockImplementation(
        () => new Promise((resolve) => answers.push((people) => resolve({ people }))),
    );
    const page = [record('one', [GONE])];
    const short = () => ({ ...newWait(), left: 2000 });
    const newer = { ...person(GONE), keyVersion: 3 } as unknown as RecordWriters['people'][0];
    const first = look(page, short());
    await vi.advanceTimersByTimeAsync(2000);
    await first;
    const second = look(page, newWait());
    answers[1]!([newer]);
    expect((await second).get(GONE)).toMatchObject({ served: { keyVersion: 3 } });
    answers[0]!([person(GONE)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(writers.held(WS, GONE)).toMatchObject({ served: { keyVersion: 3 } });

    writers.clear();
    const third = look(page, short());
    await vi.advanceTimersByTimeAsync(2000);
    expect((await third).get(GONE)).toBe('no answer');
    answers[2]!([person(GONE)]);
    await vi.advanceTimersByTimeAsync(0);
    expect((await look(page, newWait())).get(GONE)).toEqual(good(GONE));
    expect(ask).toHaveBeenCalledTimes(3);
});

test('after a lock no more of a list is asked about', async () => {
    has = [];
    let answer = () => {};
    ask.mockImplementationOnce(async () => {
        await new Promise<void>((done) => (answer = done));
        return { people: [] };
    });
    // Somebody the first answer has nothing of, with more records than it was asked with.
    const looking = look(Array.from({ length: 200 }, (_, at) => record(`r${at}`, [GONE])));
    writers.clear();
    answer();
    expect((await looking).get(GONE)).not.toEqual(good(GONE));
    expect(ask).toHaveBeenCalledTimes(1);
});
