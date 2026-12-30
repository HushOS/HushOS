import type { DriveNode } from '@hushos/drive/client';
import { integrityIssues, PENDING, type NodeIntegrity, type RekeyNote } from '@hushos/drive/trust';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { rekeyedLines } from './integrity-lines';
import { createLookedAt, versionIssues, waitsStill, withLook, type VersionRow } from './looked-at';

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
/* What a row of the file says, by what was found. */
const said = (at: ReturnType<typeof setUp>['at'], node = file()) =>
    integrityIssues({ ...node, integrity: withLook(node.integrity, at.look(node)?.found) }).map(
        ({ integrity, unanswered }) => (unanswered ? 'not checked' : integrity),
    );

function setUp() {
    const asked: { answer: (found: NodeIntegrity) => void; signal: AbortSignal }[] = [];
    /* What each item is by those trusted now, judged by what came: nothing where that can't be told. */
    const now = new Map<string, NodeIntegrity>();
    const at = createLookedAt(
        ({ id }, _version, signal) =>
            new Promise((done) => {
                const judge = async () => now.get(id) ?? none;
                const answer = (integrity: NodeIntegrity) => done({ integrity, judge });
                asked.push({ answer, signal: signal! });
            }),
    );
    const trustsOthers = async () => {
        at.judgeAgain();
        await vi.advanceTimersByTimeAsync(0);
    };
    const answer = async (found: NodeIntegrity, which = asked.length - 1) => {
        asked[which]!.answer(found);
        await vi.advanceTimersByTimeAsync(0);
    };
    return { at, asked, answer, now, trustsOthers };
}
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('an item somebody looks at', () => {
    test('is said to be unchecked after ten seconds, and what comes later still counts', async () => {
        const { at, answer } = setUp();
        at.show(file());
        expect(at.look(file())?.is).toBe('asked');
        expect(said(at)).toEqual([]);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(at.look(file())?.is).toBe('late');
        expect(said(at)).toEqual(['not checked']);
        await answer(wrong);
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
        await answer(wrong);
        expect(at.look(whole, { ...row })?.found).toEqual(wrong);
        // The list its past key was closed with, the key that opened it, and what is sealed with it.
        for (const over of [
            { pastKey: { listed: 'another list' } },
            { keyEpoch: 2 },
            { contentKeyEnvelope: 'other' },
        ])
            expect(at.look(whole, { ...row, ...over } as VersionRow)).toBeUndefined();
    });

    test('has no answer where the list hadn’t checked it either, nor for an earlier version, and says so', async () => {
        const { at } = setUp();
        const pending = file({ integrity: PENDING });
        // The name of this one is good, as is the version the file has now.
        const past = { id: 'past', signature: LONG, signer, integrity: 'unchecked', waits: true };
        const [row, whole] = [past as unknown as VersionRow, file({ integrity: good })];
        at.show(pending);
        at.show(whole, row);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(said(at, pending)).toContain('not checked');
        // The list's own check came in: only what it waits for is said.
        expect(said(at)).toEqual(['not checked']);
        expect(versionIssues(row, at.look(whole, row)?.found)).toMatchObject([
            { record: 'version', unanswered: true },
        ]);
    });

    test('is asked about once, and not again with an answer; without one it is at the next look', async () => {
        const { at, asked, answer } = setUp();
        const [viewer, info] = [at.show(file()), at.show(file())];
        await answer(good);
        viewer();
        info();
        at.show(file())();
        expect(asked).toHaveLength(1);
        const other = file({ id: 'other' });
        const done = at.show(other);
        await answer(none);
        expect(said(at, other)).toEqual(['not checked']);
        done();
        expect(said(at, other)).toEqual(['not checked']);
        at.show(other);
        expect(asked).toHaveLength(3);
        expect(at.look(other)?.is).toBe('asked');
    });

    test('is let go of as the last who shows it closes, and nothing of a quick look stays', async () => {
        const { at, asked, answer } = setUp();
        const [viewer, info] = [at.show(file()), at.show(file())];
        viewer();
        expect(asked[0]!.signal.aborted).toBe(false);
        info();
        expect(asked[0]!.signal.aborted).toBe(true);
        await answer(wrong);
        expect(at.look(file())).toBeUndefined();
    });

    test('goes with the session or the drive, and an answer from before is nobody’s', async () => {
        const { at, asked, answer } = setUp();
        at.show(file());
        await answer(wrong);
        const late = file({ id: 'late' });
        at.show(late);
        at.clear('another drive');
        expect(asked[1]!.signal.aborted).toBe(false);
        at.clear();
        expect(asked[1]!.signal.aborted).toBe(true);
        await answer(wrong);
        expect([at.look(file()), at.look(late)]).toEqual([undefined, undefined]);
    });

    test('that a press asks about once more keeps what is known until there is an answer about that', async () => {
        const { at, answer } = setUp();
        at.show(file());
        await answer(wrong);
        at.again(file());
        await vi.advanceTimersByTimeAsync(10_000);
        expect(said(at)).toEqual(['bad-signature']);
        await answer({ metadata: 'verified', version: 'unchecked' });
        expect(said(at)).toEqual(['bad-signature']);
        at.again(file());
        await answer(good);
        expect(said(at)).toEqual([]);
    });
});

describe('with others trusted than before', () => {
    test('all that was looked at is judged again, shown or not, and the server is asked for nothing', async () => {
        const { at, asked, answer, now, trustsOthers } = setUp();
        const files = ['wrong', 'good', 'wrong and open', 'good and open', 'nothing'].map((id) =>
            file({ id }),
        );
        for (const node of files) {
            const close = at.show(node);
            await answer(node.id === 'nothing' ? none : node.id.startsWith('good') ? good : wrong);
            if (!node.id.endsWith('open')) close();
        }
        for (const { id } of files.slice(0, 4)) now.set(id, id.startsWith('good') ? wrong : good);
        await trustsOthers();
        expect(files.map((node) => said(at, node))).toEqual([
            [],
            ['bad-signature'],
            [],
            ['bad-signature'],
            ['not checked'],
        ]);
        expect(asked).toHaveLength(files.length);
    });

    test('what can’t be judged any more stays marked, or says nothing and is asked about as it is next opened', async () => {
        const { at, asked, answer, trustsOthers } = setUp();
        const [bad, fine] = [file(), file({ id: 'fine' })];
        for (const node of [bad, fine]) {
            const close = at.show(node);
            await answer(node === bad ? wrong : good);
            close();
        }
        await trustsOthers();
        expect([said(at, bad), said(at, fine)]).toEqual([['bad-signature'], []]);
        expect(at.look(fine)?.found).toEqual(unasked);
        expect(asked).toHaveLength(2);
        at.show(fine);
        expect(asked).toHaveLength(3);
    });

    test('an answer on its way is said by those trusted as it is said', async () => {
        const { at, asked, answer, now, trustsOthers } = setUp();
        at.show(file());
        await trustsOthers();
        now.set('file', wrong);
        await answer(good);
        expect(said(at)).toEqual(['bad-signature']);
        expect(asked).toHaveLength(1);
    });
});

test('what a row knows by itself stands, whatever was found', () => {
    const shut: NodeIntegrity = { ...unasked, metadata: 'bad-signature' };
    expect(withLook(shut, good)).toMatchObject({ metadata: 'bad-signature', version: 'verified' });
    expect(withLook(wrong, good)).toMatchObject(wrong);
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
    const at = setUp();
    const node = file({
        metadataRekey: rekey as never,
        currentVersion: { id: 'one', signature: 'v1', signer } as never,
        integrity: by({ waits: 'unasked' }),
    });
    const names = { userId: null, checked: {} };
    expect(waitsStill(node.integrity)).toBe(true);
    expect([said(at.at, node), rekeyedLines(node, names).replacedBy]).toEqual([[], []]);
    const integrity = withLook(node.integrity, by({ integrity: 'bad-signature' }));
    expect(integrityIssues({ ...node, integrity })).toMatchObject([
        { integrity: 'bad-signature', signer: null, rekey: { cause: 'unattested' } },
    ]);
    // Left out, or without an answer: said in Info, as of any change nobody could check.
    for (const over of [{}, { waits: 'unanswered' as const }]) {
        const without = { ...node, integrity: withLook(node.integrity, by(over)) };
        expect(rekeyedLines(without, names).replacedBy).toHaveLength(1);
        expect(integrityIssues(without)).toEqual([]);
    }
});

test('one version of a file is marked by what was found of that one, and never for the file’s name', () => {
    const row = (integrity: VersionRow['integrity'], waits?: true) =>
        ({ id: 'one', signer, integrity, rekeyed: null, waits }) as unknown as VersionRow;
    expect(versionIssues(row('unchecked', true))).toEqual([]);
    expect(versionIssues(row('unchecked'))).toHaveLength(1);
    expect(versionIssues(row('unchecked', true), { ...wrong, metadata: 'unsigned' })).toMatchObject(
        [{ record: 'version', integrity: 'bad-signature', signer }],
    );
});
