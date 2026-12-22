import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { verifyServedIdentity, type MemberLink, type UpgradeLink } from '../account/identity-v3';
import type { ServedKeys } from '../account/identity';
import { decode } from '../primitives/keys';
import { digest } from '../primitives/signatures';
import { digestHex } from '../primitives/fingerprint';
import { signedOf, type SignedJson } from './family-v3-fixture-testkit';
import { GROUP, READER } from './group-testkit';
import { acceptRosters } from './group-trust';
import { parseGroupSuccession, parseRoster, type GroupPublicKey } from './groups';
import { invitedRolesOn, type InvitationExpectation } from './invitation';
import { commitmentBeforeUpgrade } from './outbox-upgrade';
import { successionPath } from './succession-path';

/*
 * The cases both languages are held to (scripts/family-v3-cases.ts writes them, with every answer stated
 * by hand; `crates/hushos-core/src/groups/family_v3_cases_tests.rs` reads the same file). An answer that
 * differs between the two would leave a family open on one device and shut on another.
 */
type Served = ServedKeys & { keysSignature: string };
const cases = JSON.parse(
    readFileSync(
        new URL('../../../../crates/hushos-core/fixtures/family-v3-cases.json', import.meta.url),
        'utf8',
    ),
) as {
    people: Record<string, { userId: string; served: Served }>;
    links: Record<string, MemberLink>;
    paths: {
        name: string;
        start: string;
        startVersion: number | null;
        served: string;
        links: string[];
        consentUntil: string | null;
        expected: { status: string; along?: string[] };
    }[];
    firstKeys: GroupPublicKey;
    rosters: Record<string, SignedJson>;
    lists: { name: string; rosters: string[]; holds: boolean }[];
    invitationExpected: InvitationExpectation;
    invitations: {
        name: string;
        roster: string;
        statement: string;
        signature: string;
        inviterMlDsaPublicKey: string;
        upgrade: string | null;
        roles: string[] | null;
    }[];
    admissions: {
        name: string;
        userId: string;
        admits: { keys: string };
        body: unknown;
        pin: object;
        upgrade: string;
        goes: boolean;
    }[];
    identities: { name: string; userId: string; served: Served; holds: boolean }[];
    successions: { name: string; statement: string; holds: boolean }[];
};
const named = <T extends { name: string }>(list: T[]) =>
    list.map((one) => [one.name, one] as const);
const upgradeCalled = (name: string) => cases.links[name] as UpgradeLink & { kind: 'upgrade' };
const pinned = async (name: string, keyVersion: number | null) => {
    const { served } = cases.people[name]!;
    return {
        keyVersion,
        encryptionPublicKey: served.encryptionPublicKey,
        signingPublicKey: served.signingPublicKey,
        mlDsaPublicKeyHash: digestHex(await digest(decode(served.mlDsaPublicKey))),
    };
};

describe('along the links', () => {
    test.each(named(cases.paths))('%s', async (_, at) => {
        const start = await pinned(at.start, at.startVersion);
        const { userId, served } = cases.people[at.served]!;
        const links = at.links.map((name) => cases.links[name]!);
        const consentUntil = at.consentUntil === null ? null : await pinned(at.consentUntil, null);
        const found = await successionPath(userId, start, served, links, { consentUntil });
        expect(found).toEqual(
            at.expected.along
                ? { status: 'path', links: at.expected.along.map((name) => cases.links[name]) }
                : at.expected,
        );
    });
});

test.each(named(cases.lists))('a list signed by %s', async (_, { rosters, holds }) => {
    const signers = Object.values(cases.people).map(({ served }) => served.mlDsaPublicKey);
    const mlDsaKeys = Object.fromEntries(
        await Promise.all(signers.map(async (key) => [await digest(decode(key)), key] as const)),
    );
    const accepted = acceptRosters({
        groupId: GROUP,
        firstKeys: cases.firstKeys,
        rosters: rosters.map((name) => signedOf(cases.rosters[name]!)),
        successions: [],
        mlDsaKeys,
        ...READER,
    });
    if (holds) expect((await accepted).status).toBe('accepted');
    else await expect(accepted).rejects.toThrow('not signed by the member it names');
});

test.each(named(cases.invitations))('an invitation, %s', async (_, given) => {
    const roles = await invitedRolesOn(
        parseRoster(decode(given.roster)),
        { statement: decode(given.statement), signature: decode(given.signature) },
        decode(given.inviterMlDsaPublicKey),
        cases.invitationExpected,
        given.upgrade === null ? null : upgradeCalled(given.upgrade),
    );
    expect(roles).toEqual(given.roles);
});

test.each(named(cases.admissions))('an admission, %s', async (_, given) => {
    const { userId, admits, body } = given;
    const pin = { ...given.pin, userId } as Parameters<typeof commitmentBeforeUpgrade>[1];
    const commitment = await commitmentBeforeUpgrade(
        { admits, body },
        pin,
        upgradeCalled(given.upgrade),
    );
    expect(commitment).toBe(given.goes ? admits.keys : null);
});

test.each(named(cases.identities))('an identity, %s', async (_, { userId, served, holds }) => {
    expect(await verifyServedIdentity(userId, served)).toBe(holds);
});

test.each(named(cases.successions))('a new family key, %s', (_, { statement, holds }) => {
    if (holds) parseGroupSuccession(decode(statement));
    else expect(() => parseGroupSuccession(decode(statement))).toThrow();
});
