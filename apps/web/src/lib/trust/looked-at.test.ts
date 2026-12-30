import type { DriveNode } from '@hushos/drive/client';
import { integrityIssues, PENDING, type NodeIntegrity } from '@hushos/drive/trust';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createLookedAt, versionIssues, withLook, type VersionRow } from './looked-at';

const LONG = 'A'.repeat(102);
const signer = { id: 'maya', name: 'Maya' };
const unasked: NodeIntegrity = {
    metadata: 'verified',
    version: 'unchecked',
    waits: { metadata: false, version: true },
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
const none: NodeIntegrity = { ...unasked, waits: { ...unasked.waits!, asked: true } };
/* What a row of the file says, by what was found. */
const said = (at: ReturnType<typeof setUp>['at'], node = file()) =>
    integrityIssues({ ...node, integrity: withLook(node.integrity, at.look(node)?.found) }).map(
        ({ integrity, unanswered }) => (unanswered ? 'not checked' : integrity),
    );

function setUp() {
    const asked: { answer: (found: NodeIntegrity) => void; signal: AbortSignal }[] = [];
    const at = createLookedAt(
        (_node, _version, signal) =>
            new Promise((answer) => void asked.push({ answer, signal: signal! })),
    );
    const answer = async (found: NodeIntegrity, which = asked.length - 1) => {
        asked[which]!.answer(found);
        await vi.advanceTimersByTimeAsync(0);
    };
    return { at, asked, answer };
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

    test('found wrong stays marked while it is asked about anew, and good is not taken for good any more', async () => {
        const { at, asked, answer } = setUp();
        const [bad, fine] = [file(), file({ id: 'fine' })];
        for (const [node, found] of [
            [bad, wrong],
            [fine, good],
        ] as const) {
            at.show(node);
            await answer(found);
        }
        at.judgeAgain();
        expect(asked).toHaveLength(4);
        expect(at.look(fine)?.found).toBeNull();
        // Nor does an answer that never comes, or leaves something out, take that back.
        await vi.advanceTimersByTimeAsync(10_000);
        await answer({ metadata: 'verified', version: 'unchecked' }, 2);
        expect(said(at, bad)).toEqual(['bad-signature']);
        expect(said(at, fine)).toEqual(['not checked']);
        // An answer by the people trusted before doesn't count: only the one asked for since.
        at.judgeAgain();
        await answer(good, 3);
        expect(said(at, fine)).toEqual(['not checked']);
        await answer(good, asked.length - 1);
        expect(said(at, fine)).toEqual([]);
    });
});

test('a row found wrong is asked about anew once other people are trusted, though nobody shows it', async () => {
    const { at, asked, answer } = setUp();
    const close = at.show(file());
    await answer(wrong);
    close();
    at.judgeAgain();
    expect(said(at)).toEqual(['bad-signature']);
    await answer(good, 1);
    expect(said(at)).toEqual([]);
    // Once, and it is over with that.
    expect(asked).toHaveLength(2);
    at.judgeAgain();
    expect(asked).toHaveLength(2);
});

test('what a row knows by itself stands, whatever was found', () => {
    const shut: NodeIntegrity = { ...unasked, metadata: 'bad-signature' };
    expect(withLook(shut, good)).toMatchObject({ metadata: 'bad-signature', version: 'verified' });
    expect(withLook(wrong, good)).toBe(wrong);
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
