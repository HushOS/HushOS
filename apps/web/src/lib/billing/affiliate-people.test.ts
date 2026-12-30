import type { AffiliatePerson, AffiliatePlace } from '@hushos/billing/api';
import { expect, test } from 'vitest';
import { earnedLines, findPerson, linesOf } from './affiliate-people';
import { treeRows } from './affiliate-tree';

/* The people on an affiliate's own page as they are drawn: in what order, below whom, and what is said of each. */

const nothing = { brought: 0, orders: 0, earned: {} };
const none = { week: nothing, month: nothing, all: nothing };
const person = (
    id: string,
    parentId: string,
    state: AffiliatePerson['state'] = 'working',
    name: string | null = id,
): AffiliatePerson => ({
    id,
    parentId,
    name,
    code: name,
    url: name && `https://hushos.test/go/${id}`,
    commissionBps: 1000,
    keepBps: 1000,
    mayBringIn: true,
    state,
    canChange: true,
    canLetAdd: true,
    figures: none,
});
const place = (people: AffiliatePerson[], more: Partial<AffiliatePlace> = {}): AffiliatePlace => ({
    id: 'me',
    name: 'Ada',
    code: 'ADA',
    url: 'https://hushos.test/go/ada',
    percentOff: 20,
    duration: 'forever',
    durationMonths: null,
    hasDiscount: true,
    commissionBps: 3000,
    earns: true,
    state: 'working',
    mayBringIn: true,
    canAdd: true,
    addedBy: null,
    earnings: {},
    own: none,
    elsewhere: null,
    total: none,
    people,
    invitations: [],
    ...more,
});
const drawn = (one: AffiliatePlace) =>
    treeRows(linesOf(one)).map(
        ({ affiliate, depth }) =>
            `${'- '.repeat(depth)}${affiliate.name}${affiliate.state ? ` (${affiliate.state})` : ''}`,
    );

test('the removed come last among those beside them, and what came by nobody below at the end', () => {
    const people = [
        person('ben', 'me', 'removed'),
        person('gone', 'me', 'removed', null),
        person('cleo', 'me'),
        person('finn', 'cleo', 'removed'),
        person('dana', 'cleo', 'paused'),
    ];
    expect(drawn(place(people, { elsewhere: none }))).toEqual([
        'You',
        '- cleo',
        '- - dana (Paused)',
        '- - finn (Removed)',
        '- ben (Removed)',
        '- Deleted affiliate (Removed)',
        'No longer below you',
    ]);
});

test('whoever is held is paused with the nearest one above who was', () => {
    const people = [
        person('ben', 'me', 'paused'),
        person('cleo', 'ben', 'held'),
        person('dana', 'cleo', 'paused'),
        person('elif', 'dana', 'held'),
    ];
    expect(drawn(place(people))).toEqual([
        'You',
        '- ben (Paused)',
        '- - cleo (Paused with ben)',
        '- - - dana (Paused)',
        '- - - - elif (Paused with dana)',
    ]);
    // Nobody between was: it is the reader's own pause.
    expect(drawn(place([person('ben', 'me', 'held')], { state: 'paused' }))).toEqual([
        'You',
        '- ben (Paused with you)',
    ]);
});

test('no code is offered to copy that doesn’t work, nor a rate that earns nothing', () => {
    const [you, ben] = linesOf(
        place([person('ben', 'me', 'held')], { state: 'paused', earns: false }),
    );
    expect([you!.works, you!.commissionBps, ben!.works]).toEqual([false, null, false]);
});

test('somebody is found in the place they are below, and one who isn’t is nowhere', () => {
    const second = place([person('cleo', 'other')], { id: 'other' });
    const places = [place([person('ben', 'me')]), second];
    expect(findPerson(places, 'cleo')?.place).toBe(second);
    expect(findPerson(places, 'me')).toBeNull();
});

test('currencies keep one order whichever was earned first, and nothing earned is a dash', () => {
    expect(earnedLines({ usd: 100, eur: 250 })).toEqual(['€2.50', '$1']);
    expect(earnedLines({ usd: 0 })).toEqual(['–']);
});
