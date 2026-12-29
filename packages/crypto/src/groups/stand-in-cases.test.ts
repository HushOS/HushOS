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
    checkNextSuccession,
    checkNextTakeover,
    nextRoster,
    pairCodeAt,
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
        alone?: true;
        pin?: GroupPin;
        managers?: string[];
        organizers?: string[];
        keyVersion?: number;
        standIn?: string | null;
        folders?: Record<string, number>;
        refused?: string;
        fork?: { of: 'roster' | 'group-key'; version: number };
    }[];
    checks: { name: string; after: string[]; takeover: string; roster: string; refused: string }[];
    nextKeys: { name: string; succession: string; refused?: string }[];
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

type Takeover = (typeof cases.takeovers)[number];
const NAMED = called(cases.takeovers);
const served = (given: Takeover) => ({
    rosters: [...(given.also?.rosters ?? []), ...given.rosters],
    successions: [...(given.also?.successions ?? []), ...given.successions],
});
/* What a device takes of those lists and keys: with the case's pin the person's own mark, else as a newcomer. */
const read = (
    names: { rosters: string[]; successions: string[] },
    pin?: GroupPin,
    cache: GroupChainCache | null = null,
) =>
    acceptRosters({
        ...READER,
        // A person with a pin has checked the family: the pin decides.
        ...(pin ? { anchor: null, pins: [pin] } : {}),
        groupId: GROUP,
        firstKeys: cases.firstKeys,
        rosters: names.rosters.map((name) => signedOf(cases.rosters[name]!)),
        successions: names.successions.map((name) => signedOf(cases.successions[name]!)),
        mlDsaKeys: cases.mlDsaKeys,
        cache,
    });
const holding = (chain: AcceptedRosters | StoredChain, role: GroupRole) =>
    chain.roster.members
        .filter((entry) => entry.status === 'active' && entry.roles.includes(role))
        .map((entry) => entry.userId);

/* What it comes to, in one line that can be compared: the same for the same family, key and warning. */
async function comesTo(reading: ReturnType<typeof read>) {
    try {
        const chain = await reading;
        if (chain.status === 'fork') {
            const { of, version, sides } = chain;
            return { fork: { of, version, keys: sides.map((side) => side.digest) } };
        }
        return { list: chain.rosterDigest, key: chain.groupKeyDigest, at: chain.groupKeyVersion };
    } catch (error) {
        if (!(error instanceof CryptoError)) throw error;
        return { refused: error.message };
    }
}

/* Every other order of up to three; of more, each one first, forwards and backwards. */
function orders(list: string[]): string[][] {
    const turned = list.map((_, at) => [...list.slice(at), ...list.slice(0, at)]);
    if (list.length < 3) return turned.slice(1);
    return turned.flatMap((one) => [one, [...one].reverse()]).slice(1);
}

test.each(NAMED)('taking over: %s', async (_, given) => {
    const names = served(given);
    if (given.refused) return expect(read(names, given.pin)).rejects.toThrow(given.refused);
    const chain = await read(names, given.pin);
    if (given.fork) return expect(chain).toMatchObject({ status: 'fork', ...given.fork });
    if (chain.status !== 'accepted') throw new Error('a fork');
    expect(holding(chain, 'members')).toEqual(given.managers);
    expect(holding(chain, 'billing')).toEqual(given.organizers);
    expect(chain.groupKeyVersion).toBe(given.keyVersion);
    if (given.pin) expect(chain.groupKeyDigest).toBe(given.pin.groupKeyDigest);
    expect(standInOf(chain.roster)).toBe(given.standIn);
    for (const [area, keys] of Object.entries(given.folders ?? {}))
        expect(chain.cache.areaKeys[area]).toHaveLength(keys);
    // Read again from what this device kept of it.
    const pin = await pinAfter([], chain, '2026-12-01T00:00:00.000Z');
    const kept = await acceptKept({ groupId: GROUP, cache: chain.cache, pins: [pin] });
    expect(kept.groupKeyDigest).toBe(chain.groupKeyDigest);
});

/*
 * Those with something to choose or to go on from. The core reads all of them these ways: a list or a
 * statement refused by itself is refused in any order, and ML-DSA is slow here.
 */
const MANY = NAMED.filter(
    ([, given]) => !given.refused || given.also || given.successions.length > 1,
);

test.each(MANY)('in whatever order it is served: %s', async (_, given) => {
    const names = served(given);
    const expected = await comesTo(read(names, given.pin));
    for (const rosters of orders(names.rosters))
        expect(await comesTo(read({ ...names, rosters }, given.pin))).toEqual(expected);
    for (const successions of orders(names.successions))
        expect(await comesTo(read({ ...names, successions }, given.pin))).toEqual(expected);
});

/* A device that read the first lists before the others were there, and goes on from what it kept. */
const versionOf = (name: string) => parseRoster(decode(cases.rosters[name]!.statement));
const replaced = (name: string) =>
    parseSuccessionOrTakeover(decode(cases.successions[name]!.statement)).oldVersion;
test.each(MANY)('from any list this device kept: %s', async (_, given) => {
    const names = served(given);
    const expected = await comesTo(read(names, given.pin));
    const whole = 'list' in expected ? await read(names, given.pin) : null;
    let went = 0;
    for (const last of given.rosters) {
        const { rosterVersion, groupKeyVersion } = versionOf(last);
        const rosters = names.rosters.filter(
            (name) => versionOf(name).rosterVersion <= rosterVersion,
        );
        // With the family's keys as they were then, and with every key there is by now.
        const then = names.successions.filter((name) => replaced(name) < groupKeyVersion);
        const sets = then.length === names.successions.length ? [then] : [then, names.successions];
        for (const successions of sets) {
            // Read as a newcomer: a pin of a later list would not take the first ones alone.
            const before = await read({ rosters, successions }).catch(() => null);
            if (before?.status !== 'accepted') {
                // What the first lists alone are refused for, the whole is too, unless a mark chooses.
                if (!given.pin) expect(expected).toHaveProperty('refused');
                continue;
            }
            const later = names.rosters.filter(
                (name) => versionOf(name).rosterVersion > rosterVersion,
            );
            const onward = await comesTo(
                read({ ...names, rosters: later }, given.pin, before.cache),
            );
            went++;
            // A device that kept another family key than the person's mark names has the warning.
            const { pin } = given;
            if (
                pin?.keyVersion === before.groupKeyVersion &&
                pin.groupKeyDigest !== before.groupKeyDigest
            ) {
                expect(onward).toMatchObject({ fork: { of: 'group-key', version: 2 } });
                continue;
            }
            // Why it is refused may differ: the lists before are no longer there to look at.
            if ('refused' in expected) expect(onward).toHaveProperty('refused');
            else expect(onward).toEqual(expected);
            // The words of two people over this list are of the key it is under, then and later.
            if (whole?.status !== 'accepted') continue;
            const [one, other] = before.roster.members;
            const words = (chain: AcceptedRosters) =>
                pairCodeAt(chain, rosterVersion, one!.userId, other!.userId);
            expect(await words(whole)).toEqual(await words(before));
        }
    }
    expect(went).toBeGreaterThan(0);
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
    // No list came after the one it brought its key for.
    const [before, list] = rosters.slice(-2).map((name) => versionOf(name).groupKeyVersion);
    return read.takeover && list !== undefined && list > before!;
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
    if (given.refused && !given.alone) await expect(checked).rejects.toThrow(CryptoError);
    else if (given.alone) await checked;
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

test.each(called(cases.nextKeys))('a manager’s next new key, %s', async (_, given) => {
    const chain = await read(served(cases.takeovers[0]!));
    if (chain.status !== 'accepted') throw new Error('a fork');
    const key = signedOf(cases.successions[given.succession]!);
    const checked = checkNextSuccession(chain, key, cases.mlDsaKeys);
    if (given.refused) await expect(checked).rejects.toThrow(given.refused);
    else expect((await checked).groupKeyVersion).toBe(3);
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
