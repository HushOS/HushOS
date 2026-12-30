import { DriveApiError } from '@hushos/drive/api';
import { makingRoom } from '@hushos/drive/making-room';
import type { VersionTime } from '@hushos/drive/protocol';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removableVersions, removeWords, storageParts } from '@/lib/billing/storage';
import { formatBytes, formatDay, formatTime } from '@/lib/drive/drive';
import {
    deleteAllWords,
    goesWords,
    keptWords,
    losesVersions,
    shorterWords,
    staysWords,
    whenListed,
} from '@/lib/drive/version-words';
import { filesIn, roomTaken } from '@/lib/platform/format';
import cases from '../../../../../e2e/fixtures/versions/cases.json';

// It asks the server, which nothing here does.
vi.mock('@/lib/billing/queries', () => ({ storageQueryOptions: { queryKey: ['storage'] } }));

/*
 * What is said and reckoned of earlier versions, on the web, the iPhone and Android alike: each holds itself to the same
 * file, so that a figure or a promise can't differ between two devices of one person.
 */
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());
/* The day a client writes has a year in it unless it is this one's. */
const at = (now: string) => vi.setSystemTime(new Date(now)).getMockedSystemTime()!.getTime();
const iso = (local: string) => new Date(local).toISOString();
const isoOrNull = (local: string | undefined) => (local ? iso(local) : null);
const filled = (
    words: string | null | undefined,
    { day, size }: { day?: string | undefined; size?: string | number | undefined },
) =>
    words
        ?.replace('{day}', formatDay(day))
        .replace('{time}', formatTime(day))
        .replace('{size}', formatBytes(size ?? 0)) ?? null;

test.each(cases.kept)('how long they are kept: $says', ({ time, day, says }) => {
    at('2026-12-30T21:00');
    const words = keptWords({
        chosen: time.chosen as VersionTime,
        now: time.now as VersionTime | null,
        changesAt: isoOrNull(time.changesAt),
        goesAt: isoOrNull(time.goesAt),
        mayChoose: true,
    });
    expect(words).toBe(filled(says, { day }));
});

test.each(cases.asksFirst)('$now ($chosen) to $keep asks: $asks', ({ chosen, now, keep, asks }) => {
    const time = { chosen: chosen as VersionTime, now: now as VersionTime | null };
    expect(losesVersions(time, keep as VersionTime)).toBe(asks);
});

test.each(cases.shorter)('$says', ({ keep, goes, says }) => {
    expect(shorterWords(keep as VersionTime, goes)).toBe(filled(says, { size: goes?.bytes }));
});

test.each(cases.stays)('until $until, at least: $atLeast', (stays) => {
    const now = at(stays.now);
    const until = { until: iso(stays.until), atLeast: stays.atLeast };
    expect(staysWords(until)).toBe(filled(stays.details, { day: stays.until }));
    expect(goesWords(until, now)).toBe(stays.row);
});

test.each(cases.listed)('$at on $now stands under $under', ({ now, at: saved, under, says }) => {
    expect(whenListed(iso(saved), at(now))).toEqual({
        under: filled(under, { day: saved }),
        at: filled(says, { day: saved }),
    });
});

test.each(cases.deleteAll)('$asks', ({ versions, asks }) => {
    expect(deleteAllWords(versions)).toBe(asks);
});

test.each(cases.storage)('storage: $name', ({ account, drive, ...is }) => {
    const breakdown = { trashItems: 1, supersededVersions: 1, ...drive };
    const makeRoom = account.versionsMakeRoom === true;
    const own = 'own' in account && account.own ? account.own : account;
    const mine = Number(makeRoom ? filesIn(own) : own.usedBytes);
    expect([Number(roomTaken(account)), mine]).toEqual([is.used, is.own]);
    const parts = storageParts(breakdown, mine, makeRoom);
    expect(parts).toEqual({ files: is.files, versions: is.versions, trash: is.trash });
    const removable = removableVersions(breakdown);
    expect(removable.any).toBe(is.any);
    expect(breakdown.removableUpTo ?? null).toBe(is.upTo);
    if (is.says) {
        const words = removeWords(removable, { shown: parts.versions });
        expect(words).toBe(filled(is.says, { size: is.size }));
    }
});

test.each(cases.makingRoom)('$status with $data waits $waitsMs', ({ status, data, waitsMs }) => {
    expect(makingRoom(new DriveApiError('', 'unavailable', status, data))).toBe(waitsMs);
});
