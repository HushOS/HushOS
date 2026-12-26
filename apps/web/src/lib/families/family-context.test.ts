import { expect, test } from 'vitest';
import { groupContext, provideRotations } from '@/lib/groups/client';
import { familyContext } from './families';

type Source = Parameters<typeof provideRotations>[0];

/*
 * What gives a folder new keys comes with the family's folders, loaded after its first check. Fails if
 * a family checked before that can't remove anybody, or go on with Continue, until the page is loaded
 * again.
 */
test('a family’s context finds what gives folders new keys once that is loaded', () => {
    const ctx = familyContext('someone');
    expect(ctx.rotations).toBe(groupContext('someone').rotations);
    const source = {} as Source;
    provideRotations(source);
    expect(ctx.rotations).toBe(source);
    provideRotations(null);
});
