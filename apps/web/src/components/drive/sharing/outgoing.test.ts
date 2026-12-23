import type { DriveNode } from '@hushos/drive/client';
import { describe, expect, test, vi } from 'vitest';
import type { OutgoingAddLink, OutgoingLink, OutgoingShare } from './outgoing';

/*
 * Shared's By me, one row per item: nobody it is shared with may be left out of its row or its
 * words, since the row is where a person looks to see whom they gave it to and to stop them; and
 * the words never say more than that, since a folder above it, or someone else in the family, may
 * open it to more people than this person's own shares do.
 */
vi.mock('@/lib/drive/drive', () => ({
    formatDay: (iso: string) => iso.slice(0, 10),
}));
const { outgoingItems, outgoingWords, sharedWith, shortNames } = await import('./outgoing');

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
const link = (
    of: string,
    day: number,
    expiresAt: string | null = null,
    hasPassword = false,
): OutgoingLink =>
    ({
        id: `${of}-link-${day}`,
        createdAt: `2026-12-${String(day).padStart(2, '0')}T10:00:00Z`,
        expiresAt,
        useCount: 0,
        hasPassword,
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
            // Shared first of all three, and shared again last: at the top, still since the first.
            ['trip', ['Sam Ek', 'Lee Park'], ['trip-link-2', 'trip-link-7'], '2026-12-02'],
            ['home', [], ['home-link-8'], '2026-12-08'],
            ['plan', ['Sam Ek'], [], '2026-12-03'],
        ]);
    });
});

const NOW = Date.parse('2026-12-22T12:00:00Z');
const said = (shares: OutgoingShare[], links: OutgoingLink[], most?: number) =>
    sharedWith({ shares, links }, { now: NOW, ...(most ? { most } : {}) });
const JAN = '2027-01-31T00:00:00Z';
const MARCH = '2027-03-01T00:00:00Z';
const ENDED = '2026-12-22T11:59:00Z';

describe('sharedWith', () => {
    test.each([
        [[share('a', 'Sam Ek', 1)], [], 'Sam to view'],
        [[share('a', 'Sam Ek', 1)], [link('a', 1)], 'Sam to view, and anyone with the link'],
        [
            [
                share('a', 'Sam Ek', 1),
                share('a', 'Ana Ruiz', 1),
                share('a', 'Mia Berg', 1),
                share('a', 'Lee Park', 1, 'editor'),
            ],
            [],
            'Sam, Ana and Mia to view, and Lee to edit',
        ],
        [
            [share('a', 'Sam Ek', 1), share('a', 'Lee Park', 1, 'editor')],
            [link('a', 1, JAN)],
            'Sam to view, Lee to edit, and anyone with the link until 2027-01-31',
        ],
        [[], [link('a', 1)], 'anyone with the link'],
        [[], [link('a', 1, JAN)], 'anyone with the link until 2027-01-31'],
    ])('says everyone, by what they may do (%#)', (shares, links, words) => {
        expect(said(shares, links)).toBe(words);
    });

    test('never says who can open it: a folder above, or another member, may let in more', () => {
        const shares = ['Sam Ek', 'Ana Ruiz', 'Mia Berg', 'Lee Park', 'Bo Lind'].map((name) =>
            share('a', name, 1),
        );
        for (const most of [4, Infinity])
            expect(said(shares, [link('a', 1)], most)).not.toMatch(/\b(can|only)\b/i);
    });

    test('several links: until the last ends, and with no end while one has none', () => {
        expect(said([], [link('a', 2, MARCH), link('a', 1, JAN)])).toBe(
            'anyone with the link until 2027-03-01',
        );
        expect(said([], [link('a', 1, JAN), link('a', 3)])).toBe('anyone with the link');
    });

    test('a link past its end opens for nobody, and doesn’t stretch or shorten another’s', () => {
        expect(said([], [link('a', 1, ENDED)])).toBeNull();
        expect(said([share('a', 'Sam Ek', 1)], [link('a', 1, ENDED)])).toBe('Sam to view');
        expect(said([], [link('a', 1, ENDED), link('a', 2, JAN)])).toBe(
            'anyone with the link until 2027-01-31',
        );
        // At its end it is over; a moment before, it still opens.
        expect(said([], [link('a', 1, new Date(NOW).toISOString())])).toBeNull();
        expect(said([], [link('a', 1, new Date(NOW + 1).toISOString())])).not.toBeNull();
    });

    test('a link with a password isn’t open to anyone, nor does it hide one that is', () => {
        expect(said([], [link('a', 1, null, true)])).toBe('anyone with the link and its password');
        expect(said([], [link('a', 1, JAN, true)])).toBe(
            'anyone with the link and its password until 2027-01-31',
        );
        // The open one ends in January, whatever the other does.
        expect(said([], [link('a', 1, null, true), link('a', 2, JAN)])).toBe(
            'anyone with the link until 2027-01-31, and anyone with the password for another link',
        );
        expect(said([], [link('a', 1, ENDED), link('a', 2, null, true)])).toBe(
            'anyone with the link and its password',
        );
    });

    test('past four people it counts the rest, and still says there is a link', () => {
        const shares = ['Sam Ek', 'Ana Ruiz', 'Mia Berg', 'Lee Park', 'Bo Lind'].map((name) =>
            share('a', name, 1),
        );
        const links = [link('a', 1)];
        expect(said(shares, links)).toBe('Sam, Ana and 3 others, and anyone with the link');
        expect(said(shares.slice(1), links)).toBe(
            'Ana, Mia, Lee and Bo to view, and anyone with the link',
        );
        // The whole of it, for whoever asks.
        expect(said(shares, [], Infinity)).toBe('Sam, Ana, Mia, Lee and Bo to view');
    });

    test('two people with one first name are told apart, wherever they are named', () => {
        const shares = [
            share('a', 'Sam Ek', 1),
            share('a', 'Sam Berg', 1),
            share('a', 'Lee Park', 1),
        ];
        expect(said(shares, [])).toBe('Sam Ek, Sam Berg and Lee to view');
        expect(shares.map(shortNames(shares))).toEqual(['Sam Ek', 'Sam Berg', 'Lee']);
    });
});

test('a folder people can only add to is listed, and is never said to be shared with anyone', () => {
    const now = Date.parse('2026-12-20T00:00:00Z');
    const adding = [
        link('inbox', 3, '2027-01-22T00:00:00Z'),
        link('inbox', 4, '2026-12-19T00:00:00Z'),
    ] as unknown as OutgoingAddLink[];
    const [item] = outgoingItems({ shares: [], links: [], adding });
    expect(item).toMatchObject({ node: { id: 'inbox' }, since: '2026-12-03T10:00:00Z' });
    expect(outgoingWords(item!, { now })).toEqual({
        shared: null,
        links: 'Anyone with the link can add files until 2027-01-22',
    });
    expect(outgoingWords({ ...item!, adding: adding.slice(1) }, { now })).toEqual({
        shared: null,
        links: null,
    });
    // Beside links to view, both in one sentence, apart from the people. One that ended isn't said.
    const links = [link('inbox', 1, '2026-12-19T00:00:00Z'), link('inbox', 2, null, true)];
    expect(
        outgoingWords({ shares: [share('inbox', 'Sam Ek', 2)], links, adding }, { now }),
    ).toEqual({
        shared: 'Sam to view',
        links: 'Links to view with a password, and to add files until 2027-01-22',
    });
    // One that asks for a password is never said to take files from anyone, nor for longer.
    const locked = link('inbox', 5, '2027-03-01T00:00:00Z', true) as unknown as OutgoingAddLink;
    expect(outgoingWords({ shares: [], links: [], adding: [locked] }, { now }).links).toBe(
        'Anyone with the link and its password can add files until 2027-03-01',
    );
    expect(outgoingWords({ shares: [], links, adding: [...adding, locked] }, { now }).links).toBe(
        'Links to view with a password, to add files until 2027-01-22, and to add files with a password until 2027-03-01',
    );
});
