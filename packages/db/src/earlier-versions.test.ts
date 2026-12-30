import { describe, expect, test } from 'vitest';
import {
    asReplaced,
    MAX_EARLIER_VERSIONS,
    pastCount,
    pastSize,
    settingNow,
    spaceKept,
    timeOf,
    type DrivePlan,
    type EarlierVersion,
    letGoAt,
    owesNotice,
} from './earlier-versions';

/* The rule where it needs no database: whose a version is, which go first at a limit, and how long a drive keeps them. */

const DAY = 24 * 60 * 60 * 1000;
const HOUR = DAY / 24;
const NOW = Date.UTC(2026, 5, 15, 12);

const earlier = (id: string, over: Partial<EarlierVersion> = {}): EarlierVersion => {
    const supersededAt = over.supersededAt ?? NOW - 3 * DAY;
    return {
        id,
        objectId: `object of ${id}`,
        bytes: 10n,
        readyAt: supersededAt - HOUR,
        supersededAt,
        guarded: false,
        waits: false,
        linkOwn: false,
        linkReplaced: false,
        ...over,
    };
};
/* As many as a file may have, each the file for two days, and none of them the newest. */
const full = (guarded = false) =>
    Array.from({ length: MAX_EARLIER_VERSIONS }, (_, index) =>
        earlier(`full ${index}`, {
            supersededAt: NOW - 10 * DAY - index,
            readyAt: NOW - 12 * DAY - index,
            guarded,
        }),
    );
const newest = earlier('newest', { supersededAt: NOW, readyAt: NOW - 1000 });

describe('whose a version is as somebody saves over it', () => {
    const at = new Date(NOW);
    const version = {
        readyAt: new Date(NOW - HOUR),
        writtenBy: 'maya' as string | null,
        writerLink: null as string | null,
        restoredFrom: null as string | null,
        restoredBy: null as string | null,
    };
    const file = { createdLink: null as string | null, othersSeq: null as number | null };
    const days = (
        over: Partial<typeof version>,
        by: string | null | { linkId: string },
        its = {},
    ) => {
        const saver = by !== null && typeof by === 'object' ? by : { userId: by };
        const { guardUntil } = asReplaced({ ...version, ...over }, { ...file, ...its }, saver, at);
        return guardUntil && (guardUntil.getTime() - NOW) / DAY;
    };
    const day = { readyAt: new Date(NOW - DAY) };

    test('their own is guarded for a week if it was the file for a day, and somebody else’s for 30', () => {
        expect(days({}, 'maya')).toBeNull();
        expect(days({ readyAt: new Date(NOW - DAY + 1) }, 'maya')).toBeNull();
        expect(days(day, 'maya')).toBe(7);
        expect(days({}, 'liam')).toBe(30);
        expect(days(day, 'liam')).toBe(30);
    });
    test('one whose writer isn’t known is somebody else’s, also to a saver who isn’t', () => {
        expect(days({ writtenBy: null }, 'maya')).toBe(30);
        expect(days({ writtenBy: null }, null)).toBe(30);
    });
    test('a restored one is whoever’s restored it, and nobody’s once that isn’t known any more', () => {
        const restored = { restoredFrom: 'before', restoredBy: 'liam' };
        expect(days(restored, 'maya')).toBe(30);
        expect(days(restored, 'liam')).toBeNull();
        expect(days({ ...restored, restoredBy: null }, 'maya')).toBe(30);
    });
    test('a link’s own is nobody’s for as long as nobody has touched the file, and a link’s save is nobody’s', () => {
        const sent = { writerLink: 'link', writtenBy: 'maya' };
        const its = { createdLink: 'link' };
        expect(days(sent, 'liam', its)).toBeNull();
        expect(days({ ...sent, ...day }, 'liam', its)).toBe(7);
        expect(days(sent, 'liam', { ...its, othersSeq: 4 })).toBe(30);
        // Of a file the link didn't make, nothing says whether somebody made it theirs.
        expect(days(sent, 'liam')).toBe(30);
        expect(days({ ...sent, restoredFrom: 'before', restoredBy: 'maya' }, 'liam', its)).toBe(30);
        expect(days({}, { linkId: 'link' })).toBe(30);
        expect(days(sent, { linkId: 'link' }, its)).toBeNull();
    });
});

describe('the most a file has', () => {
    test('at the limit nothing goes, and one past it takes the one that was the file for the shortest time', () => {
        const burst = earlier('burst', { readyAt: NOW - 3 * DAY - 1000 });
        expect(pastCount([...full().slice(2), burst, newest], NOW)).toEqual([]);
        expect(pastCount([...full().slice(1), burst, newest], NOW)).toEqual(['burst']);
    });
    test('a link’s own go first, those of the last day after the others, guarded ones last', () => {
        const link = earlier('a link’s', { linkOwn: true, supersededAt: NOW - HOUR, readyAt: 0 });
        const short = earlier('short');
        const today = earlier('today', { supersededAt: NOW - HOUR, readyAt: NOW - HOUR - 1 });
        const held = earlier('held', { guarded: true, readyAt: NOW - 3 * DAY - 1 });
        const those = [newest, today, held, short, link];
        const kept = full(true).map((v) => ({ ...v, readyAt: 0 }));
        const gone = (over: number) =>
            pastCount([...kept.slice(those.length - over), ...those], NOW);
        expect(gone(1)).toEqual(['a link’s']);
        expect(gone(2)).toEqual(['a link’s', 'short']);
        expect(gone(3)).toEqual(['a link’s', 'short', 'today']);
        expect(gone(4)).toEqual(['a link’s', 'short', 'today', 'held']);
    });
    test('a thousand saves today leave last week’s version', () => {
        const last = earlier('last week’s', {
            readyAt: NOW - 7 * DAY,
            supersededAt: NOW - 5 * HOUR,
            guarded: true,
        });
        const today = Array.from({ length: MAX_EARLIER_VERSIONS + 20 }, (_, index) =>
            earlier(`today ${index}`, {
                readyAt: NOW - 4 * HOUR + index * 1000,
                supersededAt: NOW - 4 * HOUR + (index + 1) * 1000,
            }),
        );
        const gone = pastCount([last, ...today], NOW);
        expect(gone).toHaveLength(21);
        expect(gone).not.toContain('last week’s');
    });
    test('never the newest, the one just restored, what a link replaced, or what waits for a manager', () => {
        const those = [
            newest,
            earlier('restored', { linkOwn: true }),
            earlier('a link’s save replaced it', { guarded: true, linkReplaced: true }),
            earlier('waits', { waits: true, linkOwn: true }),
        ];
        const stays = full().map((v) => ({ ...v, waits: true }));
        expect(pastCount([...stays, ...those], NOW, 'restored')).toEqual([]);
        // Once the 30 days are over, one that a link replaced is as any other.
        const over = { ...those[2]!, guarded: false };
        expect(pastCount([...stays, newest, over], NOW)).toEqual([over.id]);
    });
});

describe('what a file’s earlier versions may take', () => {
    const four = ['a', 'b', 'c', 'd'].map((id, index) =>
        earlier(id, { readyAt: NOW - 3 * DAY - (index + 1) * 1000 }),
    );
    test('as many go as are over, the order the same as at the count', () => {
        expect(pastSize([...four, newest], NOW, 50n, null)).toEqual([]);
        expect(pastSize([...four, newest], NOW, 49n, null)).toEqual(['a']);
        expect(pastSize([...four, newest], NOW, 25n, null)).toEqual(['a', 'b', 'c']);
    });
    test('never the newest or a guarded one, however large', () => {
        const large = { bytes: 1000n };
        const those = [
            { ...newest, ...large },
            earlier('guarded', { ...large, guarded: true }),
            earlier('waits', { ...large, waits: true }),
        ];
        expect(pastSize(those, NOW, 1n, null)).toEqual([]);
        expect(pastSize([...those, four[0]!], NOW, 1n, null)).toEqual(['a']);
    });
    test('bytes several of them have count once and go with the last of them, or not at all', () => {
        const twin = { objectId: 'shared' };
        const long = earlier('long', { ...twin, readyAt: 0 });
        const short = earlier('short', { ...twin, readyAt: NOW - 3 * DAY - 1 });
        // 50 bytes in five objects: one of the two alone gives nothing back.
        expect(pastSize([...four.slice(1), long, short, newest], NOW, 40n, null)).toEqual(['b']);
        expect(new Set(pastSize([long, short, newest], NOW, 10n, null))).toEqual(
            new Set(['long', 'short']),
        );
        expect(pastSize([{ ...long, guarded: true }, short, newest], NOW, 10n, null)).toEqual([]);
        // The present version has them too: as earlier ones they take nothing.
        expect(pastSize([...four, long, short, newest], NOW, 50n, 'shared')).toEqual([]);
        expect(pastSize([...four, long, short, newest], NOW, 40n, 'shared')).toEqual(['a']);
    });
});

describe('how long a drive keeps the monthly ones', () => {
    test('a shorter time counts after a day, a longer one at once, and two changes in a day keep the longest', () => {
        const at = (keep: '30 days' | '1 year' | '10 years', before: typeof keep, hours: number) =>
            settingNow({ keep, before, changedAt: NOW - hours * HOUR }, NOW);
        expect(at('30 days', '10 years', 23)).toBe('10 years');
        expect(at('30 days', '10 years', 24)).toBe('30 days');
        expect(at('10 years', '30 days', 0)).toBe('10 years');
        expect(at('1 year', '10 years', 1)).toBe('10 years');
        expect(settingNow({ keep: '30 days', before: null, changedAt: null }, NOW)).toBe('30 days');
    });

    const drive: DrivePlan = {
        now: NOW,
        known: true,
        live: false,
        endedAt: null,
        open: false,
        space: null,
        ended: [],
        goneAt: null,
        toldAt: null,
        monthly: false,
        keep: '10 years',
        before: null,
        changedAt: null,
    };
    const time = (over: Partial<DrivePlan>) => timeOf({ ...drive, ...over });

    test('its setting on a plan, 30 days without one, and nothing said of one that isn’t known', () => {
        expect(time({ live: true, goneAt: NOW - DAY })).toEqual({ keep: '10 years', goneAt: null });
        expect(time({})).toEqual({ keep: '30 days', goneAt: null });
        expect(time({ known: false, monthly: true })).toEqual({ keep: null, goneAt: null });
    });
    test('a plan that ended goes on counting until 30 days after everybody was told, or after its end', () => {
        const gone = (goneAt: number | null, ended: number | null, toldAt: number | null = null) =>
            time({ goneAt, endedAt: ended, toldAt, monthly: true });
        expect(gone(null, NOW - 5 * DAY)).toEqual({ keep: '10 years', goneAt: NOW });
        // Nothing says when it ended, but it kept monthly ones.
        expect(gone(null, null)).toEqual({ keep: '10 years', goneAt: NOW });
        // However long ago.
        expect(gone(NOW - 300 * DAY, NOW - 300 * DAY).keep).toBe('10 years');
        const told = (days: number) => NOW - days * DAY;
        expect(gone(told(300), told(300), told(30) + 1).keep).toBe('10 years');
        expect(gone(told(300), told(300), told(30)).keep).toBe('30 days');
        expect(gone(told(300), null, told(30)).keep).toBe('30 days');
        // Told of an end before this one.
        expect(gone(told(100), told(300), told(101)).keep).toBe('10 years');
    });
    test('a plan again since, and that one ended too: nobody was told of that', () => {
        const again = { goneAt: NOW - 300 * DAY, toldAt: NOW - 300 * DAY, monthly: true };
        expect(time({ ...again, endedAt: NOW - 40 * DAY })).toEqual({
            keep: '10 years',
            goneAt: NOW,
        });
        // Told, and somebody pays late for the one that ended: nothing goes until it is known what comes of it.
        const told = { ...drive, ...again, endedAt: NOW - 300 * DAY };
        expect(timeOf(told).keep).toBe('30 days');
        expect(letGoAt({ ...told, open: true })).toBeNull();
        // One that billing says runs a while yet, though it gives nothing: 30 days from there.
        expect(letGoAt({ ...drive, ...again, endedAt: NOW + DAY })).toBe(NOW + 31 * DAY);
    });
    test('somebody is owed an email from when a plan ended until everybody was told', () => {
        const owes = (over: Partial<DrivePlan>) => owesNotice({ ...drive, ...over });
        const ended = { endedAt: NOW - 5 * DAY };
        expect(owes({})).toBe(false);
        expect(owes(ended)).toBe(true);
        expect(owes({ ...ended, goneAt: NOW - 4 * DAY })).toBe(true);
        expect(owes({ ...ended, goneAt: NOW - 4 * DAY, toldAt: NOW - 3 * DAY })).toBe(false);
        expect(owes({ ...ended, live: true })).toBe(false);
        // It ran out, and its subscription isn't over.
        expect(owes({ ...ended, open: true })).toBe(false);
        expect(owes({ ...ended, goneAt: NOW - 4 * DAY, known: false })).toBe(false);
    });

    const kept = (over: Partial<DrivePlan>) => spaceKept({ ...drive, ...over }, 10n);
    test('the most space an ended plan gave, beside a new one for 30 days or until that gives any', () => {
        const ended = [
            { at: NOW - 30 * DAY - 1, space: 50n },
            { at: NOW - 30 * DAY, space: 20n },
        ];
        expect(kept({ ended })).toBe(50n);
        expect(kept({ ended, live: true, space: 10n })).toBe(20n);
        // A family's, without its first payment.
        expect(kept({ ended, live: true, space: null })).toBe(50n);
    });
    test('once it has let go what it gave is no matter, known or not, and only what there is now is', () => {
        const over = { goneAt: NOW - 90 * DAY, toldAt: NOW - 30 * DAY };
        const ended = [{ at: NOW - 90 * DAY, space: 50n }];
        expect(kept({ ...over, ended })).toBe(10n);
        expect(kept({ ...over, ended, toldAt: NOW - 30 * DAY + 1 })).toBe(50n);
        expect(kept({ ...over, ended: [{ at: NOW - 90 * DAY, space: null }] })).toBe(10n);
        expect(kept({ ...over, monthly: true })).toBe(10n);
        expect(spaceKept({ ...drive, ...over, ended }, 0n)).toBeNull();
        expect(kept({ ...over, ended, known: false })).toBeNull();
    });
    test('and nothing to go by where that isn’t known, or there is none', () => {
        expect(kept({ known: false })).toBeNull();
        expect(kept({ ended: [{ at: NOW - DAY, space: null }] })).toBeNull();
        // It had a plan of which nothing is left to read.
        expect(kept({ monthly: true })).toBeNull();
        expect(kept({ goneAt: NOW - 400 * DAY })).toBeNull();
        expect(spaceKept(drive, 0n)).toBeNull();
        expect(kept({})).toBe(10n);
    });
});
