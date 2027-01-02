import type { FamilySharesMark } from '@hushos/crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * This browser's mark of a family folder's list (docs/family-sharing-design.md
 * 3) only moves forward. Two tabs each read the list and write their marks: one
 * that read an older version must not put its mark over the newer one, or the
 * next key change here would take a list the server replayed. Rows are kept per
 * member list version, the newer list version of each.
 */

vi.mock('@/lib/groups/api', () => ({ groupsApi: {} }));
// Another tab's sign-out, as this one hears of it (device-data.ts).
const heard: (() => unknown)[] = [];
vi.mock('@/lib/account/device-data', async (original) => ({
    ...(await original<object>()),
    onSignedOutElsewhere: (listener: () => unknown) => void heard.push(listener),
}));
const signedOutElsewhere = () => {
    for (const listener of heard) listener();
};
const { deviceSession } = await import('@/lib/account/device-session');
const { authClient } = await import('@/lib/auth/auth-client');
const {
    carriedWords,
    endingWords,
    mergeMarks,
    familySharing,
    lastCarried,
    liveOf,
    LIST_UNCHECKED_WORDS,
    readMark,
    readPending,
    writeMark,
    writePending,
} = await import('./family-sharing');

const USER = 'u1';
const WS = 'w1';
const stored = () =>
    JSON.parse(
        localStorage.getItem(`hushos.family-shares-mark:${USER}:${WS}`) ?? 'null',
    ) as FamilySharesMark | null;
const row = (roster: number, list: number) =>
    [roster, list, `digest-${roster}-${list}`, []] as FamilySharesMark['seen'][number];

/* Signed in again: only an account unlocking anew opens the session (device-session.ts). */
function signedInAgain() {
    authClient.store.setState({ unlockedUserId: null });
    authClient.store.setState({ unlockedUserId: USER });
}
/* The folder's lock held by another tab until let go of. */
function heldLock() {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const done: Promise<unknown>[] = [];
    vi.stubGlobal('navigator', {
        locks: {
            request: (_name: string, work: () => void) => {
                const written = held.then(work);
                done.push(written);
                return written;
            },
        },
    });
    return async () => {
        release();
        await Promise.all(done);
    };
}

beforeEach(() => {
    localStorage.clear();
    signedInAgain();
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    // Nothing one test kept in memory reaches the next.
    signedOutElsewhere();
});

describe('a family folder’s mark', () => {
    test('is never put back by a tab that read an older list', () => {
        writeMark(USER, WS, { seen: [row(2, 5)] }, true);
        // The other tab read version 3 before this one wrote 5, and writes after it.
        writeMark(USER, WS, { seen: [row(2, 3)] }, true);
        expect(stored()?.seen).toEqual([row(2, 5)]);
        expect(readMark(USER, WS)?.seen).toEqual([row(2, 5)]);
    });

    test('keeps each member list version’s row from whichever tab saw it', () => {
        writeMark(USER, WS, { seen: [row(1, 2), row(2, 5)] }, true);
        writeMark(USER, WS, { seen: [row(1, 4)] }, true);
        expect(stored()?.seen).toEqual([row(1, 4), row(2, 5)]);
    });

    test('reads what this tab wrote while the write waits for another tab’s lock', async () => {
        // Another tab holds the folder's lock: this write lands only once it lets go.
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        vi.stubGlobal('navigator', {
            locks: {
                request: async (_name: string, work: () => void) => {
                    await held;
                    return work();
                },
            },
        });
        localStorage.setItem(
            `hushos.family-shares-mark:${USER}:${WS}`,
            JSON.stringify({ seen: [row(1, 1)] }),
        );
        writeMark(USER, WS, { seen: [row(2, 5)] }, true);
        expect(stored()?.seen).toEqual([row(1, 1)]);
        expect(readMark(USER, WS)?.seen).toEqual([row(1, 1), row(2, 5)]);
        // Meanwhile the other tab stored a newer row for version 1: kept beside this one.
        localStorage.setItem(
            `hushos.family-shares-mark:${USER}:${WS}`,
            JSON.stringify({ seen: [row(1, 3)] }),
        );
        release();
        await vi.waitFor(() => expect(stored()?.seen).toEqual([row(1, 3), row(2, 5)]));
    });
});

describe('what counts as seen on a list', () => {
    const list = (roster: number, version: number, records: string[] | null) =>
        [roster, version, `digest-${version}`, records] as FamilySharesMark['seen'][number];

    test('an edit or a walk moves the version this browser refuses to go behind, never adding to what it saw', () => {
        writeMark(USER, WS, { seen: [list(2, 5, ['ana', 'lee'])] }, true);
        // Someone who left and isn't marked so yet listed 'late', and this browser edits the list: it
        // takes 'lee' off. Were 'late' taken as seen, the next key change would hand its recipient the key.
        writeMark(USER, WS, { seen: [list(2, 7, ['ana', 'late'])] });
        expect(stored()?.seen).toEqual([list(2, 7, ['ana'])]);
        // And a walk under the member list that marks them left.
        writeMark(USER, WS, { seen: [list(2, 7, ['ana', 'late']), list(3, 8, ['ana', 'late'])] });
        expect(stored()?.seen).toEqual([list(2, 7, ['ana']), list(3, 8, ['ana'])]);
    });

    test('a list read while everyone was here counts whole, also at a version already moved to', () => {
        writeMark(USER, WS, { seen: [list(2, 5, ['ana'])] }, true);
        writeMark(USER, WS, { seen: [list(2, 6, ['ana', 'sam'])] });
        writeMark(USER, WS, { seen: [list(2, 6, ['ana', 'sam'])] }, true);
        expect(stored()?.seen).toEqual([list(2, 6, ['ana', 'sam'])]);
    });

    test('an edit’s mark goes by what another tab stored while it waited for the lock', async () => {
        writeMark(USER, WS, { seen: [list(2, 5, ['ana'])] }, true);
        const release = heldLock();
        // This tab lists Sam's share and waits: it has seen Ana's only.
        writeMark(USER, WS, { seen: [list(2, 6, ['ana', 'sam'])] });
        expect(readMark(USER, WS)?.seen).toEqual([list(2, 6, ['ana'])]);
        // The other tab's family check saw that very version whole, and stored it first.
        localStorage.setItem(
            `hushos.family-shares-mark:${USER}:${WS}`,
            JSON.stringify({ seen: [list(2, 6, ['ana', 'sam'])] }),
        );
        await release();
        // Back at Ana's alone, the next key change would end Sam's if he had left by then.
        expect(stored()?.seen).toEqual([list(2, 6, ['ana', 'sam'])]);
    });

    test('a check’s mark counts whole only where it read the list, never an older row as this tab had it', async () => {
        writeMark(USER, WS, { seen: [list(2, 5, ['ana'])] }, true);
        const release = heldLock();
        writeMark(USER, WS, { seen: [list(2, 5, ['ana']), list(3, 6, ['ana', 'sam'])] }, true);
        localStorage.setItem(
            `hushos.family-shares-mark:${USER}:${WS}`,
            JSON.stringify({ seen: [list(2, 5, ['ana', 'sam'])] }),
        );
        await release();
        expect(stored()?.seen).toEqual([list(2, 5, ['ana', 'sam']), list(3, 6, ['ana', 'sam'])]);
    });

    test('with nothing seen before, the first list read counts and nothing listed after it does', () => {
        // The folder's first share, made here before any check found a list to see.
        writeMark(USER, WS, { seen: [list(2, 1, ['mine'])] });
        // With no records at all, the next key change would carry whatever someone who left listed since.
        writeMark(USER, WS, { seen: [list(2, 2, ['late', 'mine'])] });
        expect(stored()?.seen).toEqual([list(2, 2, ['mine'])]);
    });
});

describe('a mark this browser’s storage refuses', () => {
    test('still holds in this tab, and is stored with the next one that fits', () => {
        writeMark(USER, WS, { seen: [row(2, 5)] }, true);
        const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('Full.', 'QuotaExceededError');
        });
        writeMark(USER, WS, { seen: [row(2, 6)] }, true);
        // A key change in this tab judges by version 6: back at 5, it would end what 6 added.
        expect(readMark(USER, WS)?.seen).toEqual([row(2, 6)]);
        full.mockRestore();
        expect(stored()?.seen).toEqual([row(2, 5)]);
        writeMark(USER, WS, { seen: [row(1, 1)] }, true);
        expect(stored()?.seen).toEqual([row(1, 1), row(2, 6)]);
    });

    test('goes with the sign-out', () => {
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('Full.', 'QuotaExceededError');
        });
        writeMark(USER, WS, { seen: [row(2, 6)] }, true);
        deviceSession.signedOut();
        expect(readMark(USER, WS)).toBeNull();
        signedInAgain();
        expect(readMark(USER, WS)).toBeNull();
    });
});

describe('after a sign-out', () => {
    test('a mark that waited for another tab’s lock is not written, not even once signed in again', async () => {
        const release = heldLock();
        writeMark(USER, WS, { seen: [row(2, 5)] }, true);
        deviceSession.signedOut();
        signedInAgain();
        await release();
        expect(stored()).toBeNull();
        expect(readMark(USER, WS)).toBeNull();
    });

    test('a late answer from before it doesn’t take the place of a mark this sign-in is storing', async () => {
        const before = familySharing(USER, 'g1');
        deviceSession.signedOut();
        signedInAgain();
        const release = heldLock();
        writeMark(USER, WS, { seen: [row(2, 5)] }, true);
        before.writeMark!(WS, { seen: [row(1, 1)] }, true);
        expect(readMark(USER, WS)?.seen).toEqual([row(2, 5)]);
        await release();
        expect(stored()?.seen).toEqual([row(2, 5)]);
    });

    test('a list read for a folder that was open before writes nothing when its answer comes', () => {
        const sharing = familySharing(USER, 'g1');
        deviceSession.signedOut();
        sharing.writeMark!(WS, { seen: [row(2, 5)] }, true);
        sharing.writePending!(WS, [{ nodeId: 'n1', grantee: 'grace', digest: 'd', addedAt: 2 }]);
        signedInAgain();
        sharing.writeMark!(WS, { seen: [row(2, 5)] }, true);
        sharing.writePending!(WS, [{ nodeId: 'n1', grantee: 'grace', digest: 'd', addedAt: 2 }]);
        expect(localStorage.length).toBe(0);
    });

    test('in another tab, what this one wrote since the storage was cleared goes too', () => {
        // The other tab cleared the storage, and this one wrote before it heard.
        writeMark(USER, WS, { seen: [row(2, 5)] }, true);
        writePending(USER, WS, [{ nodeId: 'n1', grantee: 'grace', digest: 'd', addedAt: 2 }]);
        localStorage.setItem('theme', 'dark');
        signedOutElsewhere();
        expect(stored()).toBeNull();
        expect(readPending(USER, WS)).toEqual([]);
        expect(localStorage.getItem('theme')).toBe('dark');
    });
});

describe('what this browser still owes a folder’s list', () => {
    const keep = (rows: unknown) =>
        localStorage.setItem(`hushos.family-shares-pending:${USER}:${WS}`, JSON.stringify(rows));
    const at = { nodeId: 'n1', grantee: 'grace' };

    test('is read back as it was kept', () => {
        const ends = [
            { ...at, digest: 'd' },
            { ...at, addedAt: 7, except: 'e' },
            { ...at, addedAt: 0, look: 'one' },
            { ...at, addedAt: 0, look: 'two', from: 7 },
            { ...at, addedAt: 0, look: 'three', sent: 1_800_000_000_000 },
        ];
        writePending(USER, WS, ends);
        expect(readPending(USER, WS)).toEqual(ends);
    });

    test('is by item and person where an earlier release kept it, also once written back beside another', () => {
        keep([at]);
        const other = { nodeId: 'n2', grantee: 'grace', addedAt: 2 };
        writePending(USER, WS, [...readPending(USER, WS), other]);
        expect(readPending(USER, WS)).toEqual([at, other]);
    });

    test('is never by item and person because a field doesn’t read', () => {
        const other = { ...at, addedAt: 2 };
        for (const damaged of [
            { digest: 5 },
            { digest: '' },
            { digest: null },
            { addedAt: 0 },
            { addedAt: 1.5 },
            { digest: 'd', addedAt: 'x' },
            { addedAt: 2, except: 5 },
            { addedAt: 0, look: 5 },
            { look: 'one' },
            { addedAt: 0, look: 'one', from: 'x' },
            { addedAt: 0, look: 'one', sent: 'x' },
            { addedAt: 2, from: 7 },
        ]) {
            keep([{ ...at, ...damaged }, other]);
            expect(readPending(USER, WS)).toEqual([other]);
        }
    });
});

describe('what a key change tells the manager who ran it', () => {
    const item = (carried: number, ended: number, fromRemoved = 0) => ({
        carried,
        ended,
        fromRemoved,
    });
    type Item = ReturnType<typeof item> & { listUnchecked?: true };
    const change = (
        workspaceId: string,
        epoch: number,
        items: Record<string, Item>,
        whole = false,
    ) => ({ workspaceId, epoch, whole, items: new Map(Object.entries(items)) });

    test('waits for whoever opens the page after it, until the next one or the sign-out', () => {
        const shares = familySharing(USER, 'g1');
        // Nobody listens: the manager is on People, and the shares are on another tab.
        shares.onCarried!(change(WS, 2, { a: item(1, 0, 1) }, true));
        expect(lastCarried('g1')).toEqual(item(1, 0, 1));
        expect(lastCarried('g2')).toBeNull();
        shares.onCarried!(change(WS, 3, { a: item(0, 2) }, true));
        expect(lastCarried('g1')).toEqual(item(0, 2));
        deviceSession.signedOut();
        signedInAgain();
        expect(lastCarried('g1')).toBeNull();
        familySharing(USER, 'g1').onCarried!(change(WS, 2, { a: item(4, 0) }, true));
        // A key change that was running when the account signed out ends after it.
        shares.onCarried!(change(WS, 3, { a: item(1, 0) }, true));
        expect(lastCarried('g1')).toEqual(item(4, 0));
    });

    test('every folder a removal re-keys counts: shares one of them ended aren’t covered by what another kept', () => {
        // Each folder's client reports for itself, one after the other.
        familySharing(USER, 'g3').onCarried!(
            change('w1', 5, { a: { ...item(1, 2), listUnchecked: true } }, true),
        );
        familySharing(USER, 'g3').onCarried!(change('w2', 8, { b: item(3, 0, 1) }));
        const both = lastCarried('g3')!;
        expect(both).toEqual({ ...item(4, 2, 1), listUnchecked: true });
        expect(carriedWords(both)).toContain('2 shares ended.');
        // The same object until something is reported, or the page showing it renders for ever.
        expect(lastCarried('g3')).toBe(both);

        const shares = familySharing(USER, 'g3');
        // The walk of the second folder had stopped part way: the rest of the same change.
        shares.onCarried!(change('w2', 8, { c: item(2, 1) }, true));
        expect(lastCarried('g3')).toMatchObject(item(6, 3, 1));
        // The folder's next change says what is kept now, and what ended before still did.
        shares.onCarried!(change('w2', 11, { b: item(3, 0) }, true));
        expect(lastCarried('g3')).toMatchObject(item(4, 3, 0));
        expect(lastCarried('g2')).toBeNull();
    });

    test('warns of a removed person’s share on every item re-keyed by itself, and counts none twice', () => {
        const shares = familySharing(USER, 'g4');
        // Two files, one after the other, with no key change of their whole folder before.
        shares.onCarried!(change('w1', 3, { a: item(1, 0) }));
        shares.onCarried!(change('w1', 4, { b: item(1, 0, 1) }));
        expect(lastCarried('g4')).toEqual(item(2, 0, 1));
        expect(carriedWords(lastCarried('g4')!)).toContain('no longer in the family');
        // The same file again: its share is the one counted already.
        shares.onCarried!(change('w1', 5, { b: item(1, 1, 1) }));
        expect(lastCarried('g4')).toEqual(item(2, 1, 1));
        // And once its share was stopped, nothing of it is kept.
        shares.onCarried!(change('w1', 6, { b: item(0, 0) }));
        expect(lastCarried('g4')).toEqual(item(1, 1));
    });

    test('a whole folder’s key change that kept nothing takes back what the folder kept before', () => {
        const shares = familySharing(USER, 'g5');
        shares.onCarried!(change('w1', 3, { a: item(3, 0, 2) }, true));
        shares.onCarried!(change('w2', 4, { b: item(1, 0) }, true));
        // Its shares were stopped since, and the item that had them deleted.
        shares.onCarried!(change('w1', 5, { c: item(0, 0) }, true));
        expect(lastCarried('g5')).toEqual(item(1, 0));
    });

    test('says the list could not be checked only when that is why shares ended', () => {
        const unchecked = carriedWords({
            carried: 0,
            ended: 2,
            fromRemoved: 0,
            listUnchecked: true,
        });
        expect(unchecked).toBe(
            '0 shares kept. 2 shares ended. This folder’s sharing couldn’t be checked, so some shares ended.',
        );
        expect(LIST_UNCHECKED_WORDS).toBe(
            'This folder’s sharing couldn’t be checked, so some shares ended.',
        );
        expect(carriedWords({ carried: 1, ended: 1, fromRemoved: 0 })).toBe(
            '1 share kept. 1 share ended.',
        );
    });
});

describe('the managers’ list a repair goes by', () => {
    const record = { statement: 's', signature: 's', granterMlDsaPublicKey: 'k' };
    const share = { id: 's1', workspaceId: WS, nodeId: 'n1', grantee: { id: 'grace' }, record };
    const link = { id: 'l1', workspaceId: WS, nodeId: 'n1', record: null };
    const of = (listing: unknown) => liveOf(listing as Parameters<typeof liveOf>[0], WS);
    test('is each live share and link of the folder, one without a record included', () => {
        expect(of({ shares: [share, { ...share, workspaceId: 'w2' }], links: [link] })).toEqual([
            { nodeId: 'n1', grantee: 'grace', statement: 's' },
            { nodeId: 'n1', grantee: 'link:l1', statement: null },
        ]);
    });

    test('with anything missing is no answer: never “nothing shared”, which would take live shares off', () => {
        const { record: _record, ...noRecord } = share;
        const { nodeId: _nodeId, ...noItem } = share;
        const { workspaceId: _workspaceId, ...noFolder } = share;
        for (const listing of [
            {},
            { shares: [share] },
            { links: [link] },
            { shares: [noRecord], links: [] },
            { shares: [{ ...share, record: {} }], links: [] },
            { shares: [], links: [{ ...link, record: { ...record, statement: '' } }] },
            { shares: [noItem], links: [] },
            { shares: [noFolder], links: [] },
        ])
            expect(() => of(listing)).toThrow();
    });
});

describe('a mark and the document’s number', () => {
    test('is written in one value with its rows, and a row no list could have goes', () => {
        // Taken by a release that let a list through at a version made up to leave no next one.
        const took = { seen: [row(2, 2 ** 52 - 1)] } as FamilySharesMark;
        const now = { seen: [row(2, 4)], documentVersion: 4 } as FamilySharesMark;
        expect(mergeMarks(took, now)).toEqual({ seen: [row(2, 4)], documentVersion: 4 });
        expect(mergeMarks(now, took)).toEqual({ seen: [row(2, 4)], documentVersion: 4 });
        // The number only ever goes up, whichever tab wrote last.
        expect(mergeMarks(now, { seen: [row(2, 3)], documentVersion: 3 })).toEqual(now);
        writeMark(USER, WS, now, true);
        writeMark(USER, WS, { seen: [row(2, 4)], documentVersion: 3 }, true);
        expect(stored()?.documentVersion).toBe(4);
    });

    test('keeps its number through a tab of an earlier release writing the mark back without it', () => {
        writeMark(USER, WS, { seen: [row(2, 4)], documentVersion: 4 }, true);
        // What such a tab writes: the rows alone.
        localStorage.setItem(
            `hushos.family-shares-mark:${USER}:${WS}`,
            JSON.stringify({ seen: [row(2, 5)] }),
        );
        expect(readMark(USER, WS)).toEqual({ seen: [row(2, 5)], documentVersion: 4 });
        // And it goes at a sign-out like the rest.
        signedOutElsewhere();
        expect(localStorage.getItem(`hushos.family-shares-number:${USER}:${WS}`)).toBeNull();
    });
});

describe('what a repair of the list tells the manager whose device made it', () => {
    test('names the items whose shares will end, and nothing when none will', () => {
        expect(endingWords('Family', [])).toBeNull();
        expect(endingWords('Family', ['Beach'])).toBe(
            'Some shares of “Beach” in “Family” will end. If someone loses access, share with them again.',
        );
        expect(endingWords('Family', ['Beach', 'Tax', 'Beach'])).toBe(
            'Some shares of “Beach” and “Tax” in “Family” will end. If someone loses access, share with them again.',
        );
        // One this device can't name, or too many to list: said without names.
        expect(endingWords('Family', ['Beach', null])).toBe(
            'Some shares in “Family” will end. If someone loses access, share with them again.',
        );
        expect(endingWords(null, ['A', 'B', 'C', 'D'])).toBe(
            'Some shares will end. If someone loses access, share with them again.',
        );
    });
});
