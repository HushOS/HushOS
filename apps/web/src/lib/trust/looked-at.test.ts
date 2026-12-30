import type { DriveNode } from '@hushos/drive/client';
import { integrityIssues, PENDING, type NodeIntegrity, type RekeyNote } from '@hushos/drive/trust';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { rekeyedLines } from './integrity-lines';
import {
    createLookedAt,
    versionIssues,
    versionVerdict,
    waitsStill,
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
const none: NodeIntegrity = { ...unasked, waits: { metadata: null, version: 'unanswered' } };
const found = (verdict: NodeIntegrity): Look => ({ waiting: false, verdict });
const settle = () => vi.advanceTimersByTimeAsync(0);
/* What a row of the file says, by what was found. */
const said = (at: ReturnType<typeof setUp>['at'], node = file()) =>
    integrityIssues({ ...node, integrity: withLook(node.integrity, at.look(node)) }).map(
        ({ integrity, unanswered }) => (unanswered ? 'not checked' : integrity),
    );

function setUp() {
    const asked: { came: () => void; signal: AbortSignal }[] = [];
    /* What each item is with all that belongs to it, by those trusted now. */
    const is = new Map<string, NodeIntegrity>();
    /* What holds a check up, once. */
    let held: Promise<void> | null = null;
    const at = createLookedAt(({ id }) => {
        let whole = false;
        return {
            ask: (signal) =>
                new Promise<void>((done) => {
                    signal.addEventListener('abort', () => done());
                    asked.push({ came: () => ((whole = true), done()), signal });
                }),
            judge: async () => {
                const now = whole ? (is.get(id) ?? good) : none;
                const before = held;
                held = null;
                await before;
                return now;
            },
            whole: () => whole,
        };
    });
    return {
        at,
        asked,
        is,
        hold: (until: Promise<void>) => void (held = until),
        answer: async (which = asked.length - 1) => {
            asked[which]!.came();
            await settle();
        },
    };
}
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('an item somebody looks at', () => {
    test('is said to be unchecked after ten seconds, and what comes later still counts', async () => {
        const { at, is, answer } = setUp();
        is.set('file', wrong);
        at.show(file());
        expect(at.look(file())?.waiting).toBe(true);
        await vi.advanceTimersByTimeAsync(9_999);
        expect([said(at), at.look(file())?.waiting]).toEqual([[], true]);
        await vi.advanceTimersByTimeAsync(1);
        expect([said(at), at.look(file())?.waiting]).toEqual([['not checked'], false]);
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
        expect(at.look(whole, { ...row })?.verdict).toEqual(good);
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
        expect(at.look(other)?.waiting).toBe(true);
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
        expect(at.look(file())).toEqual({ waiting: false, verdict: null });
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

test('a row whose own check lacks nothing says that, and one that isn’t checked yet what was found', () => {
    expect(withLook(wrong, found(good))).toBe(wrong);
    expect(withLook(PENDING, found(wrong))).toBe(wrong);
    expect(withLook(null, found(wrong))).toBeNull();
    const shut: NodeIntegrity = { ...unasked, metadata: 'bad-signature' };
    expect(withLook(shut, undefined)).toBe(shut);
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
    expect(waitsStill(node.integrity)).toBe(true);
    expect([integrityIssues(node), rekeyedLines(node, names).replacedBy]).toEqual([[], []]);
    const integrity = withLook(node.integrity, found(by({ integrity: 'bad-signature' })));
    expect(integrityIssues({ ...node, integrity })).toMatchObject([
        { integrity: 'bad-signature', signer: null, rekey: { cause: 'unattested' } },
    ]);
    // Left out, or without an answer: said in Info, as of any change nobody could check.
    for (const over of [{}, { waits: 'unanswered' as const }]) {
        const without = { ...node, integrity: withLook(node.integrity, found(by(over))) };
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
