import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/drive/drive', () => ({
    driveKeys: { all: ['drive'] },
    formatDay: () => '22 Jan',
}));
vi.mock('@/lib/families/families-shell', () => ({ capabilitiesQueryOptions: {} }));
vi.mock('@/lib/billing/queries', () => ({ storageQueryOptions: {} }));
vi.mock('@/lib/auth/session', () => ({ sessionQueryOptions: {} }));
vi.mock('@/components/drive/drive-shell', () => ({
    useDrive: () => ({ userId: 'm', workspaceId: 'w1' }),
}));

const { firstSpace, spaceBytes, spaceChoice } = await import('@/components/drive/sharing/add-link');
const { describeAddLink, describeUndo, headingOf } =
    await import('@/components/drive/sharing/add-link-words');

const GB = 1024n ** 3n;
const custom = (typed: string) => spaceBytes({ value: 'custom', custom: typed });

describe('the space a link may use', () => {
    it('sends what was chosen, and null only for No limit', () => {
        expect(spaceBytes({ value: '20', custom: '3' })).toBe(20n * GB);
        expect(spaceBytes({ value: 'none', custom: '3' })).toBeNull();
    });
    it('reads an amount with either decimal sign', () => {
        expect(custom('2.5')).toBe((5n * GB) / 2n);
        expect(custom(' 2,5 ')).toBe((5n * GB) / 2n);
    });
    it('takes nothing for no amount, so that it never stands for No limit', () => {
        for (const typed of ['', '0', '-1', '1e9', '1.234,5', '5 GB', '0.05'])
            expect(custom(typed), typed).toBeUndefined();
    });
    it('takes the least the server does', () => {
        expect(custom('0.1')).toBeGreaterThanOrEqual(100n * 1024n * 1024n);
    });
    it('opens for a change on the amount it is, and sends the same back', () => {
        for (const bytes of [GB, 100n * GB, custom('2.5')!, custom('0.1')!])
            expect(spaceBytes(spaceChoice(bytes.toString()))).toBe(bytes);
        expect(spaceBytes(spaceChoice(null))).toBeNull();
    });
    it('starts at 5 GB, and at 1 GB where 5 would be more than a tenth of the storage or that isn’t known', () => {
        expect(firstSpace(undefined).value).toBe('1');
        expect(firstSpace((50n * GB).toString()).value).toBe('5');
        expect(firstSpace((50n * GB - 1n).toString()).value).toBe('1');
    });
});

describe('what a link’s row says', () => {
    const link = {
        id: 'l',
        nodeId: 'n',
        madeById: 'a',
        hasPassword: false,
        spaceLimit: null,
        expiresAt: '2027-01-22T12:00:00.000Z',
        useCount: 0,
        lastUsedAt: null,
        createdAt: '2026-12-22T12:00:00.000Z',
        maker: null,
    };
    const since = '2027-01-02T12:00:00.000Z';
    it('says of one that waits for a manager that nothing can be sent, and not of one that goes on', () => {
        for (const after of ['removed', 'lost'] as const)
            for (const titled of [true, false]) {
                const line = describeAddLink({ ...link, choice: { after, since } }, titled);
                expect(line).toMatch(/^Not taking files/);
                expect(line).not.toMatch(/can add files/i);
                const heading = headingOf({
                    link: { ...link, choice: { after, since } },
                    title: titled ? 'Photos' : '',
                });
                expect(heading).toBe(titled ? 'Photos' : 'Link for adding files');
            }
        for (const other of [link, { ...link, choice: { after: 'left' as const, since } }]) {
            expect(describeAddLink(other, false)).not.toMatch(/not taking/i);
            expect(headingOf({ link: other, title: null })).toBe(
                'Anyone with the link can add files',
            );
        }
    });
});

describe('what undoing a link does, in words', () => {
    const undo = {
        linkId: 'l',
        madeById: 'm',
        endedAt: null,
        since: null,
        waitingUntil: null,
    };
    it('names what goes to the Trash, what is deleted and what stays', () => {
        expect(describeUndo({ ...undo, files: 3, changed: 2, waiting: 1 })).toBe(
            'Undo moves 3 files it brought to the Trash for 30 days and deletes 1 file not added yet. 2 files stay, because they were renamed, moved, shared or saved since.',
        );
        expect(describeUndo({ ...undo, files: 0, changed: 0, waiting: 2 })).toBe(
            'Undo deletes 2 files not added yet.',
        );
    });
});
