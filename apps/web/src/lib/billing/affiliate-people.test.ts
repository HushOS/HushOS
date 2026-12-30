import type { AffiliateOpenInvitation, AffiliatePerson, AffiliatePlace } from '@hushos/billing/api';
import { expect, test } from 'vitest';
import {
    codeWords,
    commissionWords,
    earnedLines,
    findPerson,
    inviteWords,
    linesOf,
    pausedWords,
    removalWords,
    unsure,
} from './affiliate-people';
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
    earns: true,
    keepBps: 1000,
    mayBringIn: true,
    state,
    canChange: true,
    canLetAdd: true,
    canPause: true,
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
    canLetAdd: true,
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
    const people = [
        person('ben', 'me', 'held'),
        person('eve', 'me', 'removed'),
        { ...person('dan', 'me', 'removed'), earns: false },
    ];
    const lines = linesOf(place(people, { state: 'paused', earns: false }));
    expect(lines.map((one) => [one.name, one.works, one.commissionBps, one.keepBps])).toEqual([
        ['You', false, null, null],
        ['ben', false, 1000, 1000],
        // Removed, and still paid for whom they brought; the other isn't.
        ['eve', false, 1000, 1000],
        ['dan', false, null, null],
    ]);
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

test('a new commission says what is kept and who goes down with it, and what can’t be is said first', () => {
    const at = (id: string, parentId: string, commissionBps: number, state?: 'removed') => ({
        ...person(id, parentId, state),
        commissionBps,
    });
    const ben = at('ben', 'me', 2000);
    const says = (typed: string, below: AffiliatePerson[] = []) => {
        const { bps, same, does, problem } = commissionWords(typed, ben, place([ben, ...below]));
        return problem ?? [bps, same, does];
    };
    expect(says('12,5')).toEqual([1250, false, 'You keep 17.5%.']);
    expect(says('20')).toEqual([2000, true, 'You keep 10%.']);
    const cleo = at('cleo', 'ben', 1500);
    const gone = { ...at('finn', 'ben', 1500, 'removed'), earns: false };
    const below = [cleo, at('dana', 'cleo', 800), gone];
    expect(says('10', below)).toEqual([1000, false, 'You keep 20%. cleo goes down to 10% too.']);
    expect(says('5', below)).toEqual([500, false, 'You keep 25%. 2 below them go down to 5% too.']);
    // Whoever was removed and still earns gets less from now on too.
    expect(says('10', [at('eve', 'ben', 1500, 'removed'), gone])).toEqual([
        1000,
        false,
        'You keep 20%. eve goes down to 10% too.',
    ]);
    expect(says('30.01')).toBe('You get 30%, so they can’t get more.');
    expect(says('0.99')).toBe('They get at least 1%.');
    expect(says('')).toBe('Enter a percentage, with up to two decimals.');
});

test('a new code says that the old one stops', () => {
    const ben = person('BEN', 'me');
    expect(codeWords(' ben30 ', ben)).toEqual({ does: 'BEN stops working. Their link stays.' });
    expect(codeWords('ben', ben)).toEqual({ same: true });
    expect(codeWords('be', ben)).toEqual({ problem: 'A code is 3 to 32 letters and digits.' });
});

test('a pause and a removal say what becomes of those below', () => {
    const ben = person('ben', 'me');
    const people = [ben, person('cleo', 'ben'), person('dana', 'cleo'), person('elif', 'me')];
    expect(pausedWords(ben, people)).toBe('ben paused, with 2 below');
    expect(pausedWords(people[3]!, people)).toBe('elif paused');
    const stops = 'Their code stops for good. They keep earning from people they brought.';
    // Dana stays below Cleo.
    expect(removalWords(ben, people)).toBe(`${stops} cleo moves up to you.`);
    expect(removalWords(ben, [...people, person('finn', 'ben')])).toBe(
        `${stops} 2 people move up to you.`,
    );
    expect(removalWords(people[3]!, people)).toBe(stops);
});

test('a change without an answer isn’t said to have failed', () => {
    const no = Object.assign(new Error('That code is taken.'), { answered: true });
    expect(unsure(no)).toBe('That code is taken.');
    expect(unsure(new Error('Failed to fetch'))).toMatch(/^No answer came back/);
});

const maya: AffiliateOpenInvitation = {
    id: 'maya-invite',
    email: 'maya@hushos.test',
    code: 'MAYA20',
    commissionBps: 1200,
    keepBps: 1800,
    mayBringIn: false,
    expiresAt: '2027-01-14T12:00:00.000Z',
};
test('whoever is invited comes right below the reader, with no link to pass on and nothing brought', () => {
    const one = place([person('ben', 'me'), person('cleo', 'ben')], { invitations: [maya] });
    expect(drawn(one)).toEqual(['You', '- maya@hushos.test (Invited)', '- ben', '- - cleo']);
    expect(linesOf(one)[1]).toMatchObject({ works: false, url: null, figures: null, person: null });
});

test('an invitation is sent as it was typed, and not before every field can be', () => {
    const typed = {
        email: ' Maya@HushOS.test ',
        code: ' maya20 ',
        commission: '12.5',
        mayBringIn: true,
    };
    const says = (more: Partial<typeof typed>, one = place([])) =>
        inviteWords({ ...typed, ...more }, one);
    expect(says({})).toMatchObject({
        does: 'They earn 12.5%, you keep 17.5%.',
        input: { email: 'Maya@HushOS.test', code: 'MAYA20', commissionBps: 1250, mayBringIn: true },
    });
    // From the last level but one nobody is let add people, whatever the form had.
    expect(says({}, place([], { canLetAdd: false })).input).toMatchObject({ mayBringIn: false });
    for (const [more, field, problem] of [
        [{ email: 'maya' }, 'email', 'Enter an email address.'],
        [{ code: 'MA' }, 'code', 'A code is 3 to 32 letters and digits.'],
        [{ commission: '30.01' }, 'commission', 'You get 30%, so they can’t get more.'],
        [{ commission: '0.5' }, 'commission', 'They get at least 1%.'],
    ] as const) {
        const { problems, input } = says(more);
        expect([problems[field], input]).toEqual([problem, null]);
    }
});
