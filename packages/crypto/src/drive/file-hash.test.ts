import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { createSentHash } from './file-hash';

/* The rest of it is held by session.photo.test.ts, over real chunks. */

const file = Uint8Array.from({ length: 12 }, (_, i) => i * 7);
const hashOf = async (order: number[]) => {
    const hash = await createSentHash(file.length);
    for (const index of order) hash.add(file.slice(index, index + 1), index, `check-${index}`);
    return hash.fingerprint();
};

test('chunks ahead of their turn are held up to eight, and more end the hash instead of filling memory', async () => {
    const whole = createHash('sha256').update(file).digest('base64url');
    const eightAhead = [1, 2, 3, 4, 5, 6, 7, 8, 0, 9, 10, 11];
    expect(await hashOf(eightAhead)).toBe(whole);
    const nineAhead = [1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 10, 11];
    expect(await hashOf(nineAhead)).toBeNull();
});
