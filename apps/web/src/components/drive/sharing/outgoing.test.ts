import type { DriveNode } from '@hushos/drive/client';
import { describe, expect, test, vi } from 'vitest';
import type { OutgoingLink, OutgoingShare } from './outgoing';

/*
 * Shared's By me, one row per item: nobody who can open something may be left out of its row or
 * its sentence, since the row is where a person looks to see who has it and to stop them.
 */
vi.mock('@/lib/drive/drive', () => ({
    formatDay: (iso: string) => iso.slice(0, 10),
}));
const { outgoingItems, whoCanOpen } = await import('./outgoing');

const node = (id: string) => ({ id, name: id, kind: 'file' }) as unknown as DriveNode;
const share = (
    of: string,
    name: string,
    day: number,
    role: 'viewer' | 'editor' = 'viewer',
): OutgoingShare =>
    ({
        id: `${of}-${name}`,
        role,
        createdAt: `2026-12-${String(day).padStart(2, '0')}T10:00:00Z`,
        grantee: { id: name, name, email: `${name}@example.com` },
        node: node(of),
    }) as unknown as OutgoingShare;
const link = (of: string, day: number, expiresAt: string | null = null): OutgoingLink =>
    ({
        id: `${of}-link-${day}`,
        createdAt: `2026-12-${String(day).padStart(2, '0')}T10:00:00Z`,
        expiresAt,
        useCount: 0,
        hasPassword: false,
        node: node(of),
    }) as unknown as OutgoingLink;

describe('outgoingItems', () => {
    test('one entry per item, with every person and every link it has', () => {
        const items = outgoingItems({
            shares: [
                share('trip', 'Lee Park', 9),
                share('plan', 'Sam Ek', 3),
                share('trip', 'Sam Ek', 5),
            ],
            links: [link('trip', 7), link('home', 8), link('trip', 2)],
        });
        expect(
            items.map((item) => [
                item.node.id,
                item.shares.map((at) => at.grantee.name),
                item.links.map((at) => at.id),
                item.since.slice(0, 10),
            ]),
        ).toEqual([
            ['home', [], ['home-link-8'], '2026-12-08'],
            ['plan', ['Sam Ek'], [], '2026-12-03'],
            ['trip', ['Sam Ek', 'Lee Park'], ['trip-link-2', 'trip-link-7'], '2026-12-02'],
        ]);
    });
});

describe('whoCanOpen', () => {
    test.each([
        [[share('a', 'Sam Ek', 1)], [], 'Sam can view'],
        [[share('a', 'Sam Ek', 1)], [link('a', 1)], 'Sam can view, and anyone with the link'],
        [
            [
                share('a', 'Sam Ek', 1),
                share('a', 'Ana Ruiz', 1),
                share('a', 'Mia Berg', 1),
                share('a', 'Lee Park', 1, 'editor'),
            ],
            [],
            'Sam, Ana and Mia can view, and Lee can edit',
        ],
        [
            [share('a', 'Sam Ek', 1), share('a', 'Lee Park', 1, 'editor')],
            [link('a', 1, '2027-01-31T00:00:00Z')],
            'Sam can view, Lee can edit, and anyone with the link until 2027-01-31',
        ],
        [[], [link('a', 1)], 'Anyone with the link'],
        [[], [link('a', 1, '2027-01-31T00:00:00Z')], 'Anyone with the link, until 2027-01-31'],
    ])('says everyone, by what they can do (%#)', (shares, links, said) => {
        expect(whoCanOpen({ shares, links })).toBe(said);
    });

    test('several links: open until the last ends, and with no end while one has none', () => {
        const early = link('a', 1, '2027-01-31T00:00:00Z');
        const late = link('a', 2, '2027-03-01T00:00:00Z');
        expect(whoCanOpen({ shares: [], links: [late, early] })).toBe(
            'Anyone with the link, until 2027-03-01',
        );
        expect(whoCanOpen({ shares: [], links: [early, link('a', 3)] })).toBe(
            'Anyone with the link',
        );
    });

    test('past four people it counts the rest, and still says there is a link', () => {
        const shares = ['Sam Ek', 'Ana Ruiz', 'Mia Berg', 'Lee Park', 'Bo Lind'].map((name) =>
            share('a', name, 1),
        );
        const links = [link('a', 1)];
        expect(whoCanOpen({ shares, links })).toBe(
            'Sam, Ana and 3 others can open it, and anyone with the link',
        );
        expect(whoCanOpen({ shares: shares.slice(1), links })).toBe(
            'Ana, Mia, Lee and Bo can view, and anyone with the link',
        );
        // The whole of it, for whoever asks.
        expect(whoCanOpen({ shares, links: [] }, Infinity)).toBe(
            'Sam, Ana, Mia, Lee and Bo can view',
        );
    });

    test('two people with one first name are told apart', () => {
        expect(
            whoCanOpen({
                shares: [
                    share('a', 'Sam Ek', 1),
                    share('a', 'Sam Berg', 1),
                    share('a', 'Lee Park', 1),
                ],
                links: [],
            }),
        ).toBe('Sam Ek, Sam Berg and Lee can view');
    });
});
