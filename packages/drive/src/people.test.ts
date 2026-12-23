import { expect, test } from 'vitest';
import {
    givenShares,
    receivedShares,
    type GivenList,
    type Person,
    type ReceivedList,
} from './people';

const person = (id: string, more: object = {}) =>
    ({
        id,
        name: `${id}’s name`,
        email: `${id}@example.com`,
        keyVersion: 1,
        identityVersion: 2,
        kemPublicKey: `kem of ${id}`,
        ...more,
    }) as unknown as Person;
const upgrade = { kind: 'upgrade' };
const people = [person('maya', { upgrade }), person('jonas'), person('sam')];

test('each share received has who granted it, and who added it to a family’s folder', () => {
    const list = {
        people,
        shares: [
            { id: 'one', granterId: 'jonas', family: null },
            {
                id: 'two',
                granterId: 'maya',
                family: { name: 'Home', sharedById: 'sam', record: 'r' },
            },
            { id: 'three', granterId: 'maya', family: { name: 'Home', sharedById: null } },
        ],
    } as unknown as ReceivedList;
    expect(receivedShares(list).shares).toEqual([
        { id: 'one', granter: people[1], family: null },
        {
            id: 'two',
            granter: people[0],
            family: { name: 'Home', sharedBy: people[2], record: 'r' },
        },
        { id: 'three', granter: people[0], family: { name: 'Home', sharedBy: null } },
    ]);
});

test('each share given has who holds it, with their keys and the link of their upgrade', () => {
    const { shares, links } = givenShares({
        people,
        shares: [{ id: 'one', granteeId: 'maya' }],
        links: [{ id: 'link' }],
    } as unknown as GivenList);
    expect(shares).toEqual([
        {
            id: 'one',
            grantee: { id: 'maya', name: 'maya’s name', email: 'maya@example.com' },
            granteeIdentity: {
                keyVersion: 1,
                identityVersion: 2,
                kemPublicKey: 'kem of maya',
                upgrade,
            },
        },
    ]);
    expect(links).toEqual([{ id: 'link' }]);
});

// Left out, a share would look as if it had ended; under somebody else's keys it would say it was changed.
test('a list naming somebody it doesn’t have is refused whole', () => {
    const received = (family: object | null, granterId = 'maya') =>
        receivedShares({ people, shares: [{ granterId, family }] } as unknown as ReceivedList);
    expect(() => received(null, 'nobody')).toThrow('couldn’t be read');
    expect(() => received({ sharedById: 'nobody' })).toThrow('couldn’t be read');
    expect(() =>
        givenShares({
            people,
            shares: [{ granteeId: 'nobody' }],
            links: [],
        } as unknown as GivenList),
    ).toThrow('couldn’t be read');
});
