import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { decode } from '../primitives/keys';
import { signedOf, type SignedJson } from './family-v3-fixture-testkit';
import { GROUP, READER } from './group-testkit';
import { acceptKept, acceptRosters, nextRoster, type GroupChainCache } from './group-trust';
import type { GroupKind, GroupPublicKey, GroupRole, MemberStatus } from './groups';
import { parseRoster } from './groups';
import { policyParts, standInOf, type RosterPolicy } from './policies';

/*
 * What a family's list may say of its stand-in (docs/groups-design.md 3.7), from the cases both
 * languages are held to (scripts/stand-in-cases.ts writes them, with every answer stated by hand;
 * `crates/hushos-core/src/groups/stand_in_cases_tests.rs` reads the same file).
 */
const cases = JSON.parse(
    readFileSync(
        new URL('../../../../crates/hushos-core/fixtures/stand-in-cases.json', import.meta.url),
        'utf8',
    ),
) as {
    signer: string;
    firstKeys: GroupPublicKey;
    mlDsaKeys: Record<string, string>;
    values: { name: string; kind: GroupKind; value: string; holds: boolean }[];
    rosters: Record<string, SignedJson>;
    lists: { name: string; rosters: string[]; standIn?: string | null; refused?: string }[];
    caches: {
        name: string;
        rosters: string[];
        cache: GroupChainCache;
        standIn?: string;
        refused?: string;
        whole?: string;
    }[];
    next: {
        name: string;
        after: string[];
        entry?: { userId: string; roles?: GroupRole[]; status?: MemberStatus };
        asks?: Record<string, string>;
        drop?: true;
        policies?: RosterPolicy[];
        refused?: string;
    }[];
};
const called = <T extends { name: string }>(list: T[]) =>
    list.map((one) => [one.name, one] as const);

async function accepted(names: string[]) {
    const chain = await acceptRosters({
        ...READER,
        groupId: GROUP,
        firstKeys: cases.firstKeys,
        rosters: names.map((name) => signedOf(cases.rosters[name]!)),
        successions: [],
        mlDsaKeys: cases.mlDsaKeys,
    });
    if (chain.status !== 'accepted') throw new Error('a fork');
    return chain;
}

test.each(called(cases.values))('the policy says %s', (_, { kind, value, holds }) => {
    const parts = () => policyParts([{ name: 'standIn', value }], kind);
    if (holds) expect(parts()).toEqual([['standIn', value]]);
    else expect(parts).toThrow('Invalid group policy.');
});

test.each(called(cases.lists))('a list that names %s', async (_, given) => {
    if (given.refused) {
        // The list before the last one holds: it is the last one that is refused.
        const before = given.rosters.slice(0, -1);
        if (before.length > 0) await accepted(before);
        parseRoster(decode(cases.rosters[given.rosters.at(-1)!]!.statement));
        await expect(accepted(given.rosters)).rejects.toThrow(given.refused);
    } else expect(standInOf((await accepted(given.rosters)).roster)).toBe(given.standIn);
});

test.each(called(cases.caches))('a kept chain whose last list names %s', async (_, given) => {
    const { cache } = given;
    const opened = [
        () => acceptKept({ groupId: GROUP, cache, pins: [] }),
        // The same as the server's lists go on from it.
        () =>
            acceptRosters({
                ...READER,
                groupId: GROUP,
                firstKeys: cases.firstKeys,
                rosters: [],
                successions: [],
                mlDsaKeys: cases.mlDsaKeys,
                cache,
            }),
    ];
    for (const open of opened)
        if (given.refused) await expect(open()).rejects.toThrow(given.refused);
        else expect(await open()).toMatchObject({ status: 'accepted' });
    if (given.refused) await expect(accepted(given.rosters)).rejects.toThrow(given.whole);
    else expect(standInOf((await accepted(given.rosters)).roster)).toBe(given.standIn);
});

test.each(called(cases.next))('the next list, when %s', async (_, given) => {
    const chain = await accepted(given.after);
    const members = chain.roster.members.map((member) =>
        member.userId === given.entry?.userId ? { ...member, ...given.entry } : member,
    );
    const built = nextRoster(chain, members, {
        signerUserId: cases.signer,
        policies: given.asks,
        dropStandIn: given.drop,
    });
    if (given.refused) await expect(built).rejects.toThrow(given.refused);
    else expect((await built).policies).toEqual(given.policies);
});
