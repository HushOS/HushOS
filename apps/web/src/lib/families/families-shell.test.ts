import { describe, expect, it } from 'vitest';
import { familyItemActive, waitingOn } from '@/lib/families/families-shell';

describe('familyItemActive', () => {
    it('marks the family item on its folders and a folder in them', () => {
        expect(familyItemActive('/app/family/folders')).toBe(true);
        expect(familyItemActive('/app/family/folders/9d2a')).toBe(true);
    });

    it('marks it on the family page, which its folders lead to', () => {
        expect(familyItemActive('/app/family')).toBe(true);
        expect(familyItemActive('/app/family/')).toBe(true);
    });

    it('leaves it alone on a path it only prefixes, My files and Trash', () => {
        expect(familyItemActive('/app/familyx')).toBe(false);
        expect(familyItemActive('/app/families')).toBe(false);
        expect(familyItemActive('/app/drive')).toBe(false);
        expect(familyItemActive('/app/trash')).toBe(false);
    });
});

describe('waitingOn', () => {
    const me = 'maya';
    const members = [
        { userId: 'maya', state: 'active' },
        { userId: 'sam', state: 'active' },
        { userId: 'ana', state: 'active' },
        { userId: 'lee', state: 'left' },
    ];

    it('counts each person waiting to be let in, not one let back in who is still in', () => {
        expect(
            waitingOn({
                userId: me,
                manager: true,
                pending: [{ inFamily: false }, { inFamily: false }, { inFamily: true }],
                members,
                needsCheck: [],
            }),
        ).toBe(2);
    });

    it('adds the other active members a manager must check, never themselves or someone gone', () => {
        expect(
            waitingOn({
                userId: me,
                manager: true,
                pending: [{ inFamily: false }],
                members,
                needsCheck: ['maya', 'sam', 'lee', 'nobody'],
            }),
        ).toBe(2);
    });

    it('asks nothing of a member who does not manage the family', () => {
        expect(
            waitingOn({
                userId: me,
                manager: false,
                pending: [],
                members,
                needsCheck: ['sam', 'ana'],
            }),
        ).toBe(0);
    });

    it('is nothing once nobody waits', () => {
        expect(
            waitingOn({
                userId: me,
                manager: true,
                pending: [{ inFamily: true }],
                members,
                needsCheck: [],
            }),
        ).toBe(0);
    });
});
