import { describe, expect, test } from 'vitest';
import { rewardProgress, rewardStanding, seatsOf } from './invite';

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
        expect(seatsOf(reward(0, GIB, 5 * GIB))).toEqual({ taken: 0, total: 5 });
        expect(seatsOf(reward(4 * GIB, 2 * GIB, 5 * GIB))).toEqual({ taken: 2, total: 2 });
        expect(seatsOf(reward(0, GIB, 10 * GIB))).toEqual({ taken: 0, total: 10 });
        expect(seatsOf(reward(0, GIB, 11 * GIB))).toBeNull();
        expect(seatsOf(reward(0, GIB, GIB))).toBeNull();
        // Off, and earned at a bonus the server has changed since: no whole seat to show.
        expect(seatsOf(reward(2 * GIB, 0, 5 * GIB))).toBeNull();
        expect(seatsOf(reward(3 * GIB, 2 * GIB, 9 * GIB))).toBeNull();
    });
});
