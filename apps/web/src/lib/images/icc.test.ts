// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { declaredProfile } from './icc';

const profile = new Uint8Array(
    readFileSync(join(__dirname, '../../../../../e2e/fixtures/images/edit/details/profile.icc')),
);
/* The profile with `value` as the 32 bits at `at`, and bytes of something else after it. */
const changed = (at: number, value: number) => {
    const bytes = new Uint8Array([...profile, ...new Uint8Array(64).fill(7)]);
    new DataView(bytes.buffer).setUint32(at, value);
    return bytes;
};

/* A profile cut by its own length is broken for every reader, so it is never written as one. */
it('takes a profile as long as it says, when its table and every tag are inside that', () => {
    const whole = declaredProfile(changed(0, profile.length));
    expect(whole && Buffer.from(whole).equals(Buffer.from(profile))).toBe(true);
    const tags = new DataView(profile.buffer, profile.byteOffset).getUint32(128);
    for (const [what, bytes] of Object.entries({
        'a length through the last tag': changed(0, profile.length - 16),
        'a length through the table': changed(0, 132 + 12 * tags - 1),
        'a length through the header': changed(0, 100),
        'no length': changed(0, 0),
        'a length past the file': changed(0, profile.length + 65),
        'more tags than it can hold': changed(128, 0xffffffff),
        'a tag past its end': changed(132 + 4, profile.length),
        'a tag that starts in the table': changed(132 + 4, 132 + 12 * tags - 1),
        'a tag longer than it': changed(132 + 8, 0xfffffff0),
        'another kind of file': changed(36, 0),
        'less than a header': profile.subarray(0, 131),
    }))
        expect(declaredProfile(bytes), what).toBeNull();
});
