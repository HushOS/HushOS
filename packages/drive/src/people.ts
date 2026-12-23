import type { DriveApi, ServedIdentity, SharedWithMeView } from './api';

/*
 * What is shared, given or received, as the server lists it now: everybody once beside the rows, with
 * their keys and the link of their own upgrade (docs/identity-v3-design.md 3), and an id in each row.
 * Here every row gets its people back, which is how the client reads them.
 */
export type Person = { id: string; name: string; email: string } & ServedIdentity;
export type ReceivedList = {
    shares: (Omit<SharedWithMeView, 'granter' | 'family'> & {
        granterId: string;
        family: {
            name: string;
            sharedById: string | null;
            record: NonNullable<SharedWithMeView['family']>['record'];
        } | null;
    })[];
    people: Person[];
};
type SharedByMe = Awaited<ReturnType<DriveApi['sharedByMe']>>;
export type GivenList = {
    shares: (Omit<SharedByMe['shares'][number], 'grantee' | 'granteeIdentity'> & {
        granteeId: string;
    })[];
    links: SharedByMe['links'];
    people: Person[];
};

/* A list that names somebody it doesn't have is no list: nobody's share is left out unsaid. */
function among(people: Person[]) {
    const byId = new Map(people.map((person) => [person.id, person]));
    return (id: string) => {
        const person = byId.get(id);
        if (!person) throw new Error('What’s shared couldn’t be read. Try again.');
        return person;
    };
}

export function receivedShares({ shares, people }: ReceivedList) {
    const person = among(people);
    return {
        shares: shares.map(({ granterId, family, ...share }): SharedWithMeView => ({
            ...share,
            granter: person(granterId),
            family: family && {
                name: family.name,
                sharedBy: family.sharedById === null ? null : person(family.sharedById),
                record: family.record,
            },
        })),
    };
}

export function givenShares({ shares, links, people }: GivenList): SharedByMe {
    const person = among(people);
    return {
        shares: shares.map(({ granteeId, ...share }) => {
            const { id, name, email, ...granteeIdentity } = person(granteeId);
            return { ...share, grantee: { id, name, email }, granteeIdentity };
        }),
        links,
    };
}
