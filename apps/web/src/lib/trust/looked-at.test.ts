import type { DriveNode } from '@hushos/drive/client';
import {
    integrityIssues,
    PENDING,
    type NodeIntegrity,
    type Pending,
    type RekeyNote,
} from '@hushos/drive/trust';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { rekeyedLines } from './integrity-lines';
import {
    createLookedAt,
    isLookedAt,
    shownAs,
    versionIssues,
    versionVerdict,
    withLook,
    type Look,
    type VersionRow,
} from './looked-at';

const LONG = 'A'.repeat(102);
const signer = { id: 'maya', name: 'Maya' };
const unasked: NodeIntegrity = {
    metadata: 'verified',
    version: 'unchecked',
    waits: { metadata: null, version: 'unasked' },
};
const file = (over: Partial<DriveNode> = {}) =>
    ({
        id: 'file',
        workspaceId: 'drive',
        metadataSignature: 'v1',
        metadataSigner: signer,
        currentVersion: { id: 'one', signature: LONG, signer },
        integrity: unasked,
        ...over,
    }) as DriveNode;
const good: NodeIntegrity = { metadata: 'verified', version: 'verified' };
const wrong: NodeIntegrity = { metadata: 'verified', version: 'bad-signature' };
const failed: NodeIntegrity = { metadata: 'unchecked', version: 'unchecked' };
const none: NodeIntegrity = { ...unasked, waits: { metadata: null, version: 'unanswered' } };
const found = (checks: NodeIntegrity, whole = true): Look => ({
    asked: null,
    answer: { checks, whole },
});
const settle = () => vi.advanceTimersByTimeAsync(0);
const waits = (at: ReturnType<typeof setUp>['at'], node = file()) =>
    shownAs(node, at.look(node), Date.now()).waiting;
/* What a row of the file says, by what was found. */
const said = (at: ReturnType<typeof setUp>['at'], node = file()) =>
    integrityIssues(withLook(node, at.look(node))).map(({ integrity, unanswered }) =>
        unanswered ? 'not checked' : integrity,
    );

function setUp() {
    /* `arrives`: it is here, and what asked for it isn’t over yet. */
    const asked: { arrives: () => void; came: () => void; signal: AbortSignal }[] = [];
    /* What each item is with all that belongs to it, by those trusted now. */
    const is = new Map<string, NodeIntegrity>();
    /* What holds a check up, once. */
    let held: Promise<void> | null = null;
    /* While no check can be made. */
    let failing = false;
    const at = createLookedAt(({ id }) => {
        let whole = false;
        return {
            ask: (signal) =>
                new Promise<void>((done) => {
                    signal.addEventListener('abort', () => done());
                    const arrives = () => void (whole = true);
                    asked.push({ arrives, came: () => (arrives(), done()), signal });
                }),
            judge: async () => {
                const now = { checks: whole ? (is.get(id) ?? good) : none, whole };
                const [before, fails] = [held, failing];
                held = null;
                await before;
                return fails ? { checks: failed, whole: false } : now;
            },
            whole: () => whole,
        };
    });
    return {
        at,
        asked,
        is,
        fail: (on: boolean) => void (failing = on),
        hold: (until: Promise<void>) => void (held = until),
        answer: async (which = asked.length - 1) => {
            asked[which]!.came();
            await settle();
        },
    };
}
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

test('an earlier version is asked about for the list that closed its key alone', () => {
    const row = file({ currentVersion: { id: 'now', signature: 'v1', signer } } as never);
    const version = (signature: string) =>
        ({
            id: 'one',
            keyEpoch: 1,
            signature: 'v1',
            signer,
            pastKey: { signature, signerId: 'maya' },
        }) as unknown as VersionRow;
    expect(isLookedAt(row, version(LONG))).toBe(true);
    expect(isLookedAt(row, version('v1'))).toBe(false);
    expect(isLookedAt(row)).toBe(false);
});

describe('an item somebody looks at', () => {
    test('is said to be unchecked after ten seconds, and what comes later still counts', async () => {
        const { at, is, answer } = setUp();
        is.set('file', wrong);
        at.show(file());
        expect(waits(at)).toBe(true);
        await vi.advanceTimersByTimeAsync(9_999);
        expect([said(at), waits(at)]).toEqual([[], true]);
        await vi.advanceTimersByTimeAsync(1);
        expect([said(at), waits(at)]).toEqual([['not checked'], false]);
        await answer();
        expect(said(at)).toEqual(['bad-signature']);
        // It is of what was signed: not of the file with another version, nor with another name.
        const saved = file({
            currentVersion: { id: 'one', signature: `${LONG}B`, signer } as never,
        });
        expect(said(at, saved)).toEqual([]);
        expect(said(at, file({ metadataSignature: 'v1 again' }))).toEqual([]);
    });

    test('is what it was looked at as: of the same signature over other words nothing is said', async () => {
        const { at, answer } = setUp();
        const past = { id: 'past', signature: LONG, signer, keyEpoch: 1, waits: true };
        const row = { ...past, integrity: 'unchecked' } as unknown as VersionRow;
        const whole = file();
        at.show(whole, row);
        await answer();
        expect(at.look(whole, { ...row })?.answer?.checks).toEqual(good);
        // The list its past key was closed with, the key that opened it, and what is sealed with it.
        for (const over of [
            { pastKey: { listed: 'another list' } },
            { keyEpoch: 2 },
            { contentKeyEnvelope: 'other' },
        ])
            expect(at.look(whole, { ...row, ...over } as VersionRow)).toBeUndefined();
    });

    test('is asked about once by all who show it, and again only as it is opened with something missing', async () => {
        const { at, asked, answer } = setUp();
        const [viewer, info] = [at.show(file()), at.show(file())];
        expect(asked).toHaveLength(1);
        await answer();
        expect(at.look(file())).toEqual(found(good));
        viewer();
        info();
        at.show(file())();
        expect(asked).toHaveLength(1);
        const other = file({ id: 'other' });
        const done = at.show(other);
        await vi.advanceTimersByTimeAsync(10_000);
        done();
        expect(asked[1]!.signal.aborted).toBe(true);
        expect(said(at, other)).toEqual(['not checked']);
        expect(asked).toHaveLength(2);
        at.show(other);
        expect(asked).toHaveLength(3);
        // Whoever opens it waits again, and the rows go on saying what they said.
        expect(waits(at, other)).toBe(true);
        expect(said(at, other)).toEqual(['not checked']);
    });

    test('is let go of as the last who shows it closes, and nothing of a quick look stays', async () => {
        const { at, asked } = setUp();
        const [viewer, info] = [at.show(file()), at.show(file())];
        viewer();
        expect(asked[0]!.signal.aborted).toBe(false);
        info();
        expect(asked[0]!.signal.aborted).toBe(true);
        await settle();
        expect(at.look(file())).toBeUndefined();
    });

    test('goes with the session or the drive, and an answer from before is nobody’s', async () => {
        const { at, asked, answer } = setUp();
        at.show(file());
        await answer();
        const late = file({ id: 'late' });
        at.show(late);
        at.clear('another drive');
        expect(asked[1]!.signal.aborted).toBe(false);
        at.clear();
        expect(asked[1]!.signal.aborted).toBe(true);
        await answer();
        expect([at.look(file()), at.look(late)]).toEqual([undefined, undefined]);
    });

    test('is asked about once more by a press, on a row for ten seconds, and says what it said until then', async () => {
        const { at, asked, answer } = setUp();
        at.show(file());
        await vi.advanceTimersByTimeAsync(10_000);
        at.again(file());
        // Pressed twice it is asked about once.
        at.again(file());
        expect(asked.map(({ signal }) => signal.aborted)).toEqual([true, false]);
        expect(said(at)).toEqual(['not checked']);
        await answer();
        expect(said(at)).toEqual([]);

        const row = file({ id: 'row' });
        const close = at.show(row);
        await vi.advanceTimersByTimeAsync(10_000);
        close();
        at.again(row);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(asked[3]!.signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(asked[3]!.signal.aborted).toBe(true);
        expect(said(at, row)).toEqual(['not checked']);
    });

    test('that can’t be judged at all is shown after ten seconds, and said to be unchecked', async () => {
        const { at, hold } = setUp();
        at.show(file());
        hold(new Promise(() => {}));
        await vi.advanceTimersByTimeAsync(10_000);
        expect(waits(at)).toBe(false);
        expect(said(at)).toEqual(['not checked']);
    });
});

describe('with others trusted than before', () => {
    test('all that was looked at is judged again, and closing and opening it asks for nothing', async () => {
        const { at, asked, answer, is } = setUp();
        const files = ['wrong', 'good', 'wrong and open', 'good and open'].map((id) =>
            file({ id }),
        );
        for (const node of files) {
            is.set(node.id, node.id.startsWith('good') ? good : wrong);
            const close = at.show(node);
            await answer();
            if (!node.id.endsWith('open')) close();
        }
        for (const { id } of files) is.set(id, id.startsWith('good') ? wrong : good);
        at.judgeAgain();
        // What was said stays until each is judged.
        expect(said(at, files[0])).toEqual(['bad-signature']);
        await settle();
        const now = [[], ['bad-signature'], [], ['bad-signature']];
        expect(files.map((node) => said(at, node))).toEqual(now);
        for (const node of files) at.show(node)();
        for (const { id } of files) is.set(id, good);
        at.judgeAgain('another drive');
        await settle();
        expect(files.map((node) => said(at, node))).toEqual(now);
        at.judgeAgain('drive');
        await settle();
        for (const node of files) at.show(node);
        expect(files.map((node) => said(at, node))).toEqual([[], [], [], []]);
        expect(asked).toHaveLength(files.length);
    });

    test('one that was closed half asked, and is whole by then, opens at once', async () => {
        const { at, asked } = setUp();
        const close = at.show(file());
        await vi.advanceTimersByTimeAsync(10_000);
        close();
        // What it lacked came with another look, and is there as it is judged again.
        asked[0]!.came();
        at.judgeAgain();
        await settle();
        at.show(file());
        expect([asked.length, waits(at), said(at)]).toEqual([1, false, []]);
    });

    test('one whose last half came while it was judged and closed is judged with it as it is opened again', async () => {
        const { at, asked, hold } = setUp();
        const close = at.show(file());
        await vi.advanceTimersByTimeAsync(10_000);
        let go = () => {};
        hold(new Promise((resolve) => (go = resolve)));
        at.judgeAgain();
        asked[0]!.arrives();
        close();
        go();
        await settle();
        expect(said(at)).not.toEqual([]);
        at.show(file());
        await settle();
        expect([asked.length, waits(at), said(at)]).toEqual([1, false, []]);
    });

    test('a check that can’t be made is none: the next that can counts, and whoever opens it waits for one', async () => {
        const { at, asked, answer, is, fail, hold } = setUp();
        let close = at.show(file());
        await answer();
        close();
        fail(true);
        at.judgeAgain();
        await settle();
        expect(at.look(file())?.answer?.whole).toBe(false);
        fail(false);
        is.set('file', wrong);
        close = at.show(file());
        // All of it is here: nothing is asked for, and it isn't shown as it was said to be before.
        expect([asked.length, waits(at)]).toEqual([1, true]);
        await settle();
        expect([waits(at), at.look(file())]).toEqual([false, found(wrong)]);

        // One that takes longer than that is waited for no more, and counts all the same: no other takes its place.
        fail(true);
        at.judgeAgain();
        await settle();
        close();
        fail(false);
        let go = () => {};
        hold(new Promise((resolve) => (go = resolve)));
        at.show(file());
        fail(true);
        await vi.advanceTimersByTimeAsync(10_000);
        expect([waits(at), at.look(file())?.answer?.whole]).toEqual([false, false]);
        go();
        await settle();
        expect(at.look(file())).toEqual(found(wrong));
    });

    test('a row listed before that says what is found since, and one listed after it speaks for itself', async () => {
        const { at, answer, is } = setUp();
        at.show(file());
        await answer();
        const listed = file({ integrity: { ...good, trust: at.trustAt() } });
        is.set('file', { ...wrong, trust: at.trustAt() + 1 });
        at.judgeAgain();
        await settle();
        expect(said(at, listed)).toEqual(['bad-signature']);
        expect(said(at, file({ integrity: { ...good, trust: at.trustAt() } }))).toEqual([]);
    });

    test('a check that began before that counts no more, however late it is over', async () => {
        const { at, asked, answer, is, hold } = setUp();
        let over = () => {};
        at.show(file());
        hold(new Promise((done) => (over = done)));
        await answer();
        is.set('file', wrong);
        at.judgeAgain();
        await settle();
        over();
        await settle();
        expect(said(at)).toEqual(['bad-signature']);
        expect(asked).toHaveLength(1);
    });

    test('one that is asked about for the first time isn’t said to lack an answer', async () => {
        const { at, answer } = setUp();
        at.show(file());
        at.judgeAgain();
        await settle();
        expect(said(at)).toEqual([]);
        await answer();
        expect(at.look(file())).toEqual(found(good));
    });
});

/*
 * Every state an item can be in, by what it is worked out from: its own check as listed, what is there of a look, when it
 * was asked and what time it is.
 */
describe('what is said of an item, and whether it waits', () => {
    const NOW = 1_000_000;
    const at = (checks: NodeIntegrity, trust: number) => ({ ...checks, trust });
    const partly: NodeIntegrity = {
        ...unasked,
        waits: { metadata: null, version: 'unanswered' },
    };
    const rows: [string, NodeIntegrity | Pending][] = [
        ['whole', at(good, 1)],
        ['lacking', at(unasked, 1)],
        ['pending', PENDING],
    ];
    const answers: [string, Look['answer']][] = [
        ['none', null],
        ['in part', { checks: at(partly, 2), whole: false }],
        ['whole, before', { checks: at(wrong, 0), whole: true }],
        ['whole, at the same trust', { checks: at(wrong, 1), whole: true }],
        ['whole, later', { checks: at(wrong, 2), whole: true }],
    ];
    const times: [string, number | null][] = [
        ['not asked, or over', null],
        ['just now', NOW],
        ['9.999 s ago', NOW - 9_999],
        ['10 s ago', NOW - 10_000],
        ['long ago', 0],
    ];
    const all = rows.flatMap(([row, own]) =>
        answers.flatMap(([has, answer]) =>
            times.map(([when, asked]) => ({ row, own, has, answer, when, asked })),
        ),
    );
    test.each(all)('row $row, answer $has, asked $when', ({ row, own, has, answer, asked }) => {
        const running = asked !== null && NOW - asked < 10_000;
        const now = shownAs({ integrity: own, currentVersion: {} }, { asked, answer }, NOW);
        // Nobody waits without a time that ends it, nor for what is all here.
        expect(now.waiting).toBe(running && row !== 'whole' && !has.startsWith('whole'));
        if (row === 'whole') expect(now.checks).toBe(has === 'whole, later' ? answer!.checks : own);
        else if (answer) expect(now.checks).toBe(answer.checks);
        else if (running) expect(now.checks).toBe(own);
        else {
            const node = file({ integrity: now.checks });
            const said = integrityIssues(node).map(({ unanswered }) => unanswered);
            expect(said.length).toBeGreaterThan(0);
            expect(said).not.toContain(undefined);
        }
    });
    test('one nobody looked at says what its row does, and a visitor’s nothing', () => {
        for (const [, own] of rows)
            expect(shownAs({ integrity: own, currentVersion: {} }, undefined, NOW)).toEqual({
                checks: own,
                waiting: false,
            });
        const look = { asked: NOW, answer: { checks: wrong, whole: true } };
        const visitor = shownAs({ integrity: null, currentVersion: {} }, look, NOW);
        expect(visitor).toEqual({ checks: null, waiting: false });
    });
    test('a folder whose check never came in lacks no version', () => {
        const over = { asked: null, answer: null };
        const { checks } = shownAs({ integrity: PENDING, currentVersion: null }, over, NOW);
        expect(integrityIssues(file({ integrity: checks, currentVersion: null }))).toHaveLength(1);
    });
});

test('a record that is good, and whose change of keys isn’t, is marked by what a look found of the change', () => {
    const by = (over: Partial<RekeyNote>): NodeIntegrity => ({
        metadata: 'verified',
        version: 'verified',
        rekeyed: {
            metadata: { writer: signer, by: signer, integrity: 'unchecked', bound: true, ...over },
            version: null,
        },
    });
    const rekey = { signature: LONG, origin: { signature: 'v1' } };
    const node = file({
        metadataRekey: rekey as never,
        currentVersion: { id: 'one', signature: 'v1', signer } as never,
        integrity: by({ waits: 'unasked' }),
    });
    const names = { userId: null, checked: {} };
    expect([integrityIssues(node), rekeyedLines(node, names).replacedBy]).toEqual([[], []]);
    const wrongly = found(by({ integrity: 'bad-signature' }));
    expect(integrityIssues(withLook(node, wrongly))).toMatchObject([
        { integrity: 'bad-signature', signer: null, rekey: { cause: 'unattested' } },
    ]);
    // Left out, or without an answer: said in Info, as of any change nobody could check.
    const looks = [
        found(by({}), false),
        found(by({ waits: 'unanswered' }), false),
        { asked: null, answer: null },
    ];
    for (const look of looks) {
        const without = withLook(node, look);
        expect(rekeyedLines(without, names).replacedBy).toHaveLength(1);
        expect(integrityIssues(without)).toEqual([]);
    }
});

test('one version of a file is marked by what was found of that one, and never for the file’s name', () => {
    const row = (integrity: VersionRow['integrity'], waits?: true) =>
        ({ id: 'one', signer, integrity, rekeyed: null, waits }) as unknown as VersionRow;
    expect(versionIssues(row('unchecked', true))).toEqual([]);
    expect(versionIssues(row('unchecked'))).toHaveLength(1);
    const name: RekeyNote = { writer: signer, by: signer, integrity: 'bad-signature', bound: true };
    const unlike = { metadata: name, version: null };
    const look = found({ ...wrong, metadata: 'unsigned', rekeyed: unlike });
    expect(versionIssues(row('unchecked', true), look)).toMatchObject([
        { record: 'version', integrity: 'bad-signature', signer },
    ]);
    const fine = found({ ...good, metadata: 'bad-signature', rekeyed: unlike });
    expect(versionIssues(row('unchecked', true), fine)).toEqual([]);
    expect(versionVerdict(row('unchecked', true), fine)).toMatchObject({ rekeyed: null });
    expect(versionIssues(row('unchecked', true), found(none))).toMatchObject([
        { record: 'version', unanswered: true },
    ]);
});
