import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { CryptoError } from '../primitives/errors';
import { decode, encode } from '../primitives/keys';
import type { GroupPin } from '../trust/pins';
import { signedOf, type SignedJson } from './family-v3-fixture-testkit';
import { GROUP, READER } from './group-testkit';
import {
    acceptKept,
    acceptRosters,
    checkNextTakeover,
    nextRoster,
    pinAfter,
    type AcceptedRosters,
    type GroupChainCache,
    type StoredChain,
} from './group-trust';
import type { GroupKind, GroupPublicKey, GroupRole, MemberStatus } from './groups';
import {
    groupSuccessionStatement,
    groupTakeoverStatement,
    parseGroupSuccession,
    parseGroupTakeover,
    parseRoster,
    parseSuccessionOrTakeover,
} from './groups';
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
    successions: Record<string, SignedJson>;
    takeovers: {
        name: string;
        rosters: string[];
        successions: string[];
        also?: { rosters?: string[]; successions?: string[] };
        pin?: GroupPin;
        managers?: string[];
        organizers?: string[];
        keyVersion?: number;
        standIn?: string | null;
        refused?: string;
        fork?: { of: 'roster' | 'group-key'; version: number };
    }[];
    checks: { name: string; after: string[]; takeover: string; roster: string; refused: string }[];
    statements: { name: string; bytes: string; as: 'takeover' | 'succession' | null }[];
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

const NAMED = called(cases.takeovers);
const taken = (given: (typeof cases.takeovers)[number], order = (list: string[]) => list) =>
    acceptRosters({
        ...READER,
        // A person with a pin has checked the family: the pin decides.
        ...(given.pin ? { anchor: null, pins: [given.pin] } : {}),
        groupId: GROUP,
        firstKeys: cases.firstKeys,
        rosters: order([...(given.also?.rosters ?? []), ...given.rosters]).map((name) =>
            signedOf(cases.rosters[name]!),
        ),
        successions: order([...(given.also?.successions ?? []), ...given.successions]).map((name) =>
            signedOf(cases.successions[name]!),
        ),
        mlDsaKeys: cases.mlDsaKeys,
    });
const holding = (chain: AcceptedRosters | StoredChain, role: GroupRole) =>
    chain.roster.members
        .filter((entry) => entry.status === 'active' && entry.roles.includes(role))
        .map((entry) => entry.userId);

test.each(NAMED)('taking over: %s', async (_, given) => {
    if (given.refused) return expect(taken(given)).rejects.toThrow(given.refused);
    const chain = await taken(given);
    if (given.fork) return expect(chain).toMatchObject({ status: 'fork', ...given.fork });
    if (chain.status !== 'accepted') throw new Error('a fork');
    expect(holding(chain, 'members')).toEqual(given.managers);
    expect(holding(chain, 'billing')).toEqual(given.organizers);
    expect(chain.groupKeyVersion).toBe(given.keyVersion);
    expect(standInOf(chain.roster)).toBe(given.standIn);
    // Whatever order it was served in, and read again from what this device kept of it.
    const again = await taken(given, (list) => [...list].reverse());
    if (again.status !== 'accepted') throw new Error('a fork');
    expect(again.rosterDigest).toBe(chain.rosterDigest);
    const pin = await pinAfter([], chain, '2026-12-01T00:00:00.000Z');
    const kept = await acceptKept({ groupId: GROUP, cache: chain.cache, pins: [pin] });
    expect(kept.groupKeyDigest).toBe(chain.groupKeyDigest);
});

/*
 * The server's check of the two before it stores them, and a device's before it sends them: what
 * acceptance says of the whole chain, whatever the list and the statement are.
 */
// Those that end with a take-over and the list it comes with.
const NEXT = NAMED.filter(([, { fork, successions, rosters, standIn }]) => {
    const last = successions.at(-1);
    if (fork || !last || (standIn ?? null) !== null) return false;
    const read = parseSuccessionOrTakeover(decode(cases.successions[last]!.statement));
    return read.takeover && rosters.length > 1;
});
test.each(NEXT)('the next take-over: %s', async (_, given) => {
    const [last, takeover] = [given.rosters.at(-1)!, given.successions.at(-1)!];
    const before = await acceptRosters({
        ...READER,
        groupId: GROUP,
        firstKeys: cases.firstKeys,
        rosters: given.rosters.slice(0, -1).map((name) => signedOf(cases.rosters[name]!)),
        successions: given.successions
            .slice(0, -1)
            .map((name) => signedOf(cases.successions[name]!)),
        mlDsaKeys: cases.mlDsaKeys,
    });
    if (before.status !== 'accepted') throw new Error('a fork');
    const checked = checkNextTakeover(
        before,
        signedOf(cases.successions[takeover]!),
        signedOf(cases.rosters[last]!),
        cases.mlDsaKeys,
        null,
    );
    if (given.refused) await expect(checked).rejects.toThrow(CryptoError);
    else expect(holding(await checked, 'members')).toEqual(given.managers);
});

test.each(called(cases.checks))('the check of the next take-over refuses %s', async (_, given) => {
    const checked = checkNextTakeover(
        await accepted(given.after),
        signedOf(cases.successions[given.takeover]!),
        signedOf(cases.rosters[given.roster]!),
        cases.mlDsaKeys,
        null,
    );
    await expect(checked).rejects.toThrow(given.refused);
});

test.each(called(cases.statements))('the statement of %s', (_, { bytes, as }) => {
    const statement = decode(bytes);
    const read = (parse: (statement: Uint8Array) => unknown) => {
        try {
            parse(statement);
            return true;
        } catch {
            return false;
        }
    };
    expect(read(parseGroupTakeover)).toBe(as === 'takeover');
    // The server's routes for successions read one, never the other.
    expect(read(parseGroupSuccession)).toBe(as === 'succession');
    expect(read(parseSuccessionOrTakeover)).toBe(as !== null);
    if (as === null) return;
    const { takeover, ...parsed } = parseSuccessionOrTakeover(statement);
    expect(takeover).toBe(as === 'takeover');
    const encoded = takeover ? groupTakeoverStatement(parsed) : groupSuccessionStatement(parsed);
    expect(encode(encoded)).toBe(bytes);
});
