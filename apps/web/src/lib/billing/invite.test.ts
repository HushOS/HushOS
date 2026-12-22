import { beforeEach, describe, expect, test, vi } from 'vitest';
import { readInvitesSeen, rewardProgress, rewardStanding, seatsOf, seeInvites } from './invite';

/*
 * What the page promises follows the server's settings, which a self-hosted server sets as it
 * likes: it never offers space a friend can no longer bring, nor a seat nobody can take.
 */
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const reward = (bytes: number, bonusBytes: number, capBytes: number) =>
    rewardStanding({
        count: 0,
        bytes: String(bytes),
        bonusBytes: String(bonusBytes),
        capBytes: String(capBytes),
    });
const line = (joined: number, standing: ReturnType<typeof reward>) =>
    rewardProgress(joined, 'joined', standing);

describe('an invite’s reward', () => {
    test('says how much can be earned, then how far it has come, then that it is all earned', () => {
        expect(line(0, reward(0, GIB, 5 * GIB))).toBe('Up to 5 GB');
        expect(line(2, reward(2 * GIB, GIB, 5 * GIB))).toBe('2 joined · 2 of 5 GB');
        expect(line(12, reward(5 * GIB, GIB, 5 * GIB))).toBe('12 joined · all 5 GB');
        expect(line(1, reward(512 * MIB, 512 * MIB, GIB))).toBe('1 joined · 512 MB of 1 GB');
    });

    test('is full once another whole bonus doesn’t fit under the limit', () => {
        // 2 GB a friend under a limit of 5 GB: the server gives 4 GB and no more.
        expect(reward(2 * GIB, 2 * GIB, 5 * GIB).full).toBe(false);
        expect(line(2, reward(4 * GIB, 2 * GIB, 5 * GIB))).toBe('2 joined · all 4 GB');
        expect(reward(4 * GIB, 2 * GIB, 5 * GIB).full).toBe(true);
    });

    test('keeps saying what someone has when the limit was lowered under it', () => {
        expect(line(5, reward(5 * GIB, GIB, 3 * GIB))).toBe('5 joined · all 5 GB');
    });

    test('promises nothing where the limit is nothing', () => {
        expect(line(0, reward(0, GIB, 0))).toBe('');
        expect(line(3, reward(0, GIB, 0))).toBe('3 joined');
    });

    test('keeps a seat for each friend who can bring space, between 2 and 10 of them', () => {
        expect(seatsOf(reward(0, GIB, 5 * GIB), 0)).toEqual({ taken: 0, total: 5 });
        expect(seatsOf(reward(4 * GIB, 2 * GIB, 5 * GIB), 2)).toEqual({ taken: 2, total: 2 });
        expect(seatsOf(reward(0, GIB, 10 * GIB), 0)).toEqual({ taken: 0, total: 10 });
        expect(seatsOf(reward(0, GIB, 11 * GIB), 0)).toBeNull();
        expect(seatsOf(reward(0, GIB, GIB), 0)).toBeNull();
        expect(seatsOf(reward(2 * GIB, 0, 5 * GIB), 2)).toBeNull();
    });

    test('never seats more or fewer friends than joined after the server changed its bonus', () => {
        // One friend at 2 GB, then a bonus of 1 GB: not two friends.
        expect(seatsOf(reward(2 * GIB, GIB, 5 * GIB), 1)).toBeNull();
        // Two friends at 1 GB, then a bonus of 2 GB: not one.
        expect(seatsOf(reward(2 * GIB, 2 * GIB, 10 * GIB), 2)).toBeNull();
        expect(seatsOf(reward(3 * GIB, 2 * GIB, 9 * GIB), 3)).toBeNull();
    });
});

describe('the figures seen last', () => {
    const figures = (joined: number, at: number) => ({
        joined,
        signupCount: joined,
        signupBytes: String(joined * GIB),
        paidCount: 0,
        paidBytes: '0',
        at,
    });
    beforeEach(() => {
        localStorage.clear();
        vi.useFakeTimers({ now: 10_000 });
        return () => vi.useRealTimers();
    });

    test('an older tab neither shows nor keeps fewer friends than a newer one did', () => {
        seeInvites('ines', figures(3, 9_000));
        expect(seeInvites('ines', figures(2, 5_000)).joined).toBe(3);
        expect(readInvitesSeen('ines')?.joined).toBe(3);
        // Its next answer is newer, so a friend who joined since is new once.
        expect(seeInvites('ines', figures(4, 9_500)).joined).toBe(4);
        expect(readInvitesSeen('ines')?.joined).toBe(4);
    });

    test('a clock set back doesn’t hold old figures on screen', () => {
        seeInvites('ines', figures(1, 900_000));
        expect(seeInvites('ines', figures(2, 9_000)).joined).toBe(2);
        expect(readInvitesSeen('ines')?.joined).toBe(2);
    });
});
