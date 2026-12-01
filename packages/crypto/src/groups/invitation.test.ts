import { describe, expect, it } from 'vitest';
import core from '../__fixtures__/core-invitations.json';
import { decode, encode } from '../primitives/keys';
import { GROUP, person } from './group-testkit';
import { parseRoster } from './groups';
import {
    checkInvitationForServer,
    invitationEmailDigest,
    invitationStatement,
    invitedRolesOn,
    parseInvitation,
    signInvitation,
    type GroupInvitation,
} from './invitation';

/*
 * The invitation statement (docs/groups-design.md 3.2): the Rust core's
 * statements judged here as there (core-invitations.json, written by
 * crates/hushos-core/examples/invitation_fixtures.rs; the other direction is
 * crates/hushos-core/tests/web_invitation_fixtures.rs), and the server's
 * check of what route 11 is given.
 */

const INVITATION = '1b1b1b1b-1b1b-4b1b-8b1b-1b1b1b1b1b1b';
const EXPIRES = 1_800_000_000;

describe('the core’s invitations', () => {
    it('give here exactly the roles they give in the core, and rebuild to the bytes it signed', async () => {
        const roster = parseRoster(decode(core.roster));
        for (const c of core.cases) {
            const roles = await invitedRolesOn(
                roster,
                { statement: decode(c.statement), signature: decode(c.signature) },
                decode(c.inviterMlDsaPublicKey),
                { email: c.email, invitationId: c.invitationId, now: c.now },
            );
            expect(roles, c.name).toEqual(c.expected);
            expect(encode(invitationStatement(parseInvitation(decode(c.statement))))).toBe(
                c.statement,
            );
        }
        expect(core.cases.filter((c) => c.expected !== null).map((c) => c.name)).toEqual([
            'manager-asks-to-manage',
            'manager-asks-for-nothing',
            'a-second-before-expiry',
        ]);
        // Past its expiry (let in the second it expires), or asking a family role other than
        // managing it: nothing, here as in the core.
        for (const name of [
            'expired-at-the-second',
            'organizer-asked-for-too',
            'guardian-asked-for',
        ])
            expect(core.cases.find((c) => c.name === name)?.expected, name).toBeNull();
    });
});

describe('the server’s check of route 11', () => {
    async function made(roles: GroupInvitation['roles'] = ['members']) {
        const organizer = await person(1);
        const invitation: GroupInvitation = {
            groupId: GROUP,
            invitationId: INVITATION,
            emailDigest: await invitationEmailDigest('sam@example.com'),
            roles,
            inviterUserId: organizer.userId,
            inviterKeyVersion: 1,
            expiresAt: EXPIRES,
        };
        const signed = await signInvitation(invitation, organizer.signer);
        return {
            organizer,
            wire: { statement: encode(signed.statement), signature: encode(signed.signature) },
            expected: {
                groupId: GROUP,
                invitationId: INVITATION,
                email: ' Sam@example.com',
                roles: [...roles],
                inviterUserId: organizer.userId,
                expiresAt: EXPIRES,
            },
            identities: [
                {
                    keyVersion: 1,
                    signingPublicKey: organizer.served.signingPublicKey,
                    mlDsaPublicKey: organizer.served.mlDsaPublicKey,
                },
            ],
        };
    }

    it('takes a statement of exactly this invitation, signed by the caller', async () => {
        const f = await made();
        await expect(
            checkInvitationForServer(f.wire, f.expected, f.identities),
        ).resolves.toMatchObject({ roles: ['members'] });
    });

    it('refuses one whose expiry is not the invitation’s, a second either way', async () => {
        const f = await made();
        for (const expiresAt of [EXPIRES - 1, EXPIRES + 1, EXPIRES + 86_400])
            await expect(
                checkInvitationForServer(f.wire, { ...f.expected, expiresAt }, f.identities),
            ).rejects.toThrow('Invalid invitation.');
    });

    it('refuses one whose roles are not the ones the invitation is sent with', async () => {
        const f = await made(['members']);
        await expect(
            checkInvitationForServer(f.wire, { ...f.expected, roles: [] }, f.identities),
        ).rejects.toThrow('Invalid invitation.');
        const plain = await made([]);
        await expect(
            checkInvitationForServer(
                plain.wire,
                { ...plain.expected, roles: ['members'] },
                plain.identities,
            ),
        ).rejects.toThrow('Invalid invitation.');
    });

    it('refuses another invitation, family, address or inviter, and a signature that does not hold', async () => {
        const f = await made();
        const other = await person(2);
        for (const expected of [
            { ...f.expected, invitationId: '2c2c2c2c-2c2c-4c2c-8c2c-2c2c2c2c2c2c' },
            { ...f.expected, groupId: '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b' },
            { ...f.expected, email: 'someone@example.com' },
            { ...f.expected, inviterUserId: other.userId },
        ])
            await expect(checkInvitationForServer(f.wire, expected, f.identities)).rejects.toThrow(
                'Invalid invitation.',
            );
        // Another account's keys, or none at the version the statement names.
        await expect(
            checkInvitationForServer(f.wire, f.expected, [
                {
                    keyVersion: 1,
                    signingPublicKey: other.served.signingPublicKey,
                    mlDsaPublicKey: other.served.mlDsaPublicKey,
                },
            ]),
        ).rejects.toThrow('Invalid invitation.');
        await expect(
            checkInvitationForServer(f.wire, f.expected, [{ ...f.identities[0]!, keyVersion: 2 }]),
        ).rejects.toThrow('Invalid invitation.');
        const signature = decode(f.wire.signature);
        signature[3]! ^= 1;
        await expect(
            checkInvitationForServer(
                { ...f.wire, signature: encode(signature) },
                f.expected,
                f.identities,
            ),
        ).rejects.toThrow('Invalid invitation.');
    });
});
