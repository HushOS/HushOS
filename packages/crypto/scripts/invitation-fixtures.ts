import { mkdir, writeFile } from 'node:fs/promises';
import { rosterStatement, type GroupRole, type Roster } from '../src/groups/groups';
import { GROUP, person, type Person } from '../src/groups/group-testkit';
import {
    invitationEmailDigest,
    invitationStatement,
    invitedRolesOn,
    signInvitation,
    type GroupInvitation,
} from '../src/groups/invitation';
import { decode, encode } from '../src/primitives/keys';

/*
 * Invitation statements as the web signs them, and what an admitting device
 * makes of each, for the Rust core to rebuild byte for byte and judge the same
 * way (crates/hushos-core/tests/web_invitation_fixtures.rs). The other
 * direction is crates/hushos-core/examples/invitation_fixtures.rs, read by
 * src/groups/invitation.test.ts. Keys come from the shared fixed seeds
 * (group-testkit.ts, tests/common/groups.rs); signatures differ on every run.
 * Regenerate with `bun run fixtures:groups` at the repository root.
 */

const [organizer, adult, holder] = (await Promise.all([1, 2, 3].map((n) => person(n)))) as [
    Person,
    Person,
    Person,
];
const INVITATION = '1b1b1b1b-1b1b-4b1b-8b1b-1b1b1b1b1b1b';
const OTHER_INVITATION = '2c2c2c2c-2c2c-4c2c-8c2c-2c2c2c2c2c2c';
const OTHER_GROUP = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const EMAIL = 'sam@example.com';
/* The invitation's expiry and the admitting device's clock, whole seconds: a day before it. */
const EXPIRES = 1_800_000_000;
const NOW = EXPIRES - 86_400;

/* The member list an admitting device committed: the organizer manages, the adult doesn't, the holder left. */
const roster: Roster = {
    groupId: GROUP,
    kind: 'family',
    rosterVersion: 1,
    previousRosterDigest: '',
    groupKeyVersion: 1,
    signerUserId: organizer.userId,
    members: [
        organizer.entry(['billing', 'guardian', 'members']),
        adult.entry([]),
        holder.entry(['members'], 1, 'left'),
    ].sort((a, b) => (a.userId < b.userId ? -1 : 1)),
    areas: [],
};

async function invitation(
    by: Person,
    overrides: Partial<GroupInvitation> = {},
): Promise<GroupInvitation> {
    return {
        groupId: GROUP,
        invitationId: INVITATION,
        emailDigest: await invitationEmailDigest(EMAIL),
        roles: ['members'],
        inviterUserId: by.userId,
        inviterKeyVersion: by.keyVersion,
        expiresAt: EXPIRES,
        ...overrides,
    };
}

type Case = {
    name: string;
    statement: Uint8Array;
    signature: Uint8Array;
    inviter: Person;
    invitationId?: string;
    email?: string;
    now?: number;
};

async function signed(name: string, by: Person, overrides: Partial<GroupInvitation> = {}) {
    const made = await signInvitation(await invitation(by, overrides), by.signer);
    return { name, ...made, inviter: by };
}

const asked = await signed('manager-asks-to-manage', organizer);
const raised = await signed('roles-raised-after-signing', organizer, { roles: [] });
const cases: Case[] = [
    asked,
    await signed('manager-asks-for-nothing', organizer, { roles: [] }),
    {
        ...raised,
        statement: invitationStatement(await invitation(organizer, { roles: ['members'] })),
    },
    {
        ...asked,
        name: 'roles-dropped-after-signing',
        statement: invitationStatement(await invitation(organizer, { roles: [] })),
    },
    await signed('another-family', organizer, { groupId: OTHER_GROUP }),
    { ...asked, name: 'another-invitation', invitationId: OTHER_INVITATION },
    { ...asked, name: 'another-address', email: 'someone@example.com' },
    { ...asked, name: 'address-as-typed', email: '  Sam@Example.COM ' },
    await signed('a-member-without-the-role-signed', adult),
    await signed('a-former-manager-signed', holder),
    await signed('another-key-version', organizer, { inviterKeyVersion: 2 }),
    await signed('a-role-no-family-has', organizer, { roles: ['members', 'recovery'] }),
    {
        ...asked,
        name: 'ml-dsa-key-of-someone-else',
        inviter: { ...organizer, served: adult.served },
    },
    // A family role other than managing it: the dialog never says so, so it gives nothing.
    await signed('organizer-asked-for-too', organizer, { roles: ['billing', 'members'] }),
    await signed('guardian-asked-for', organizer, { roles: ['guardian'] }),
    // Admitted the second it expires, and later: past its expiry, it gives nothing.
    { ...asked, name: 'expired-at-the-second', now: EXPIRES },
    { ...asked, name: 'expired-long-ago', now: EXPIRES + 30 * 86_400 },
    { ...asked, name: 'a-second-before-expiry', now: EXPIRES - 1 },
];

const out = [];
for (const c of cases) {
    const expected = await invitedRolesOn(roster, c, decode(c.inviter.served.mlDsaPublicKey), {
        email: c.email ?? EMAIL,
        invitationId: c.invitationId ?? INVITATION,
        now: c.now ?? NOW,
    });
    out.push({
        name: c.name,
        statement: encode(c.statement),
        signature: encode(c.signature),
        inviterMlDsaPublicKey: c.inviter.served.mlDsaPublicKey,
        invitationId: c.invitationId ?? INVITATION,
        email: c.email ?? EMAIL,
        now: c.now ?? NOW,
        expected: expected as GroupRole[] | null,
    });
}
const applied = out.filter((c) => c.expected !== null).map((c) => c.name);
const want = [
    'manager-asks-to-manage',
    'manager-asks-for-nothing',
    'address-as-typed',
    'a-second-before-expiry',
];
if (applied.join() !== want.join()) throw new Error(`unexpected verdicts: ${applied.join()}`);

const dir = new URL('../../../crates/hushos-core/fixtures/', import.meta.url);
await mkdir(dir, { recursive: true });
await writeFile(
    new URL('web-invitations.json', dir),
    JSON.stringify(
        {
            generatedBy: 'packages/crypto/scripts/invitation-fixtures.ts',
            roster: encode(rosterStatement(roster)),
            emailDigest: { email: EMAIL, digest: await invitationEmailDigest(EMAIL) },
            cases: out,
        },
        null,
        2,
    ) + '\n',
);
console.log('wrote crates/hushos-core/fixtures/web-invitations.json');
