import { expect, test } from 'vitest';
import { missingParts, wholeParts } from './stored-parts';

const PART = 8 * 1024 * 1024 + 16;
const upload = { chunkCount: 3, ciphertextSize: BigInt(2 * PART + 100) };
const whole = [
    { partNumber: 1, size: PART },
    { partNumber: 2, size: PART },
    { partNumber: 3, size: 100 },
];

test('a part that isn’t there, is cut short, or is too long is missing; in any order, the others aren’t', () => {
    expect(missingParts(upload, [...whole].reverse())).toEqual([]);
    expect(missingParts(upload, [])).toEqual([1, 2, 3]);
    expect(missingParts(upload, whole.slice(1))).toEqual([1]);
    const damaged = [{ partNumber: 1, size: PART - 1 }, whole[1]!, { partNumber: 3, size: PART }];
    expect(missingParts(upload, damaged)).toEqual([1, 3]);
    expect(wholeParts(upload, damaged)).toEqual([whole[1]]);
});
