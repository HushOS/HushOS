import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { shareRecordStatement } from '@hushos/crypto/family-shares';
import { signIdentity } from '@hushos/crypto/identity-signatures';
import {
    invitationEmailDigest,
    invitationWire,
    signInvitation,
    type GroupInvitation,
} from '@hushos/crypto/invitation';
import { groupKeyPair, rosterDigest, signGroup } from '@hushos/crypto/groups';
import { scopedId } from '@hushos/db';
import * as driveServer from '@hushos/drive/server';
import { db } from '../../db/src/client';
import {
    areaGrants,
    driveLinks,
    driveNodes,
    groupKeySeals,
    groupKeySuccessions,
    groupRosters,
} from '../../db/src/schema';
import { closeDatabase, resetDatabase } from '../../db/test/helpers';
import {
    ORGANIZER,
    accepted,
    admitted,
    b64,
    entries,
    family,
    familyBody,
    forgedRoster,
    grantWire,
    head,
    member,
    nextRoster,
    replaceIdentityV3,
    sealWire,
    succeedIdentity,
    upgradeIdentity,
    wire,
    withEntry,
    type Family,
    type Member,
    type SealForm,
} from '../test/kit';
import type { SignedStatementWire } from './api';
import { INVITATION_DAYS } from './protocol';
import * as groups from './server';

/*
 * A family some of whose members are on identity version 3
 * (docs/identity-v3-design.md 3): what the server takes from them, what it
 * goes on taking from the rest, and what it refuses because no app could read
 * it. Every upgrade, link, seal and signature is made by the real crypto core.
 */
beforeEach(resetDatabase);
afterAll(closeDatabase);

async function refusal(promise: Promise<unknown>) {
    try {
        await promise;
    } catch (error) {
        if (error instanceof groups.GroupError)
            return {
                code: error.code,
                reason: (error.data as { reason?: string } | undefined)?.reason,
            };
        throw error;
    }
    throw new Error('Expected a refusal.');
}
async function upgraded() {
    const m = await member();
    await upgradeIdentity(m);
    return m;
}
const position = async (fam: Family) => {
    const { rosterVersion, rosterDigest } = await head(fam.groupId);
    return { rosterVersion, rosterDigest };
};
/* A grant of the family's first area from one member to another, on its own. */
const grant = async (fam: Family, by: Member, to: Member, form?: SealForm) =>
    groups.postGrants(by.userId, fam.groupId, fam.areaId, {
        grants: [
            await grantWire(fam.groupId, fam.areaId, 1, by.who, to.who, await position(fam), form),
        ],
    });
const seal = async (fam: Family, by: Member, to: Member, form?: SealForm) =>
    groups.putKeySeals(by.userId, fam.groupId, {
        seals: [await sealWire(fam.groupId, by.who, to.who, await position(fam), 1, form)],
    });

describe('a group key of either size', () => {
    test('someone on version 3 keys makes a family with the larger one, and its next one', async () => {
        const fam = await family(await upgraded());
        expect(fam.created.replayed).toBe(false);
        expect(Buffer.from(fam.body.groupKey.mlDsaPublicKey, 'base64url')).toHaveLength(2592);
        expect((await groups.createGroup(fam.organizer.userId, fam.body)).replayed).toBe(true);
        const [{ revision }, at] = [await head(fam.groupId), await position(fam)];
        const succession = wire(await fam.h.succession(fam.organizer.who));
        const seals = [await sealWire(fam.groupId, fam.organizer.who, fam.organizer.who, at, 2)];
        await groups.postSuccession(fam.organizer.userId, fam.groupId, {
            expectedRevision: revision,
            succession,
            seals,
        });
        const [stored] = await db
            .select()
            .from(groupKeySuccessions)
            .where(eq(groupKeySuccessions.groupId, fam.groupId));
        expect(stored!.newMlDsaPublicKey).toHaveLength(2592);
        expect(stored!.mlDsaSignature).toHaveLength(4627);
    });

    test('someone on version 2 keys can’t: their own app couldn’t read what it signs', async () => {
        const organizer = await member();
        const larger = await familyBody(organizer, { groupKeySet: 'ml-dsa-87' });
        expect(await refusal(groups.createGroup(organizer.userId, larger.body))).toEqual({
            code: 'invalid',
            reason: 'group-key',
        });
        const fam = await family(organizer);
        const [{ revision }, at] = [await head(fam.groupId), await position(fam)];
        const seals = [await sealWire(fam.groupId, organizer.who, organizer.who, at, 2)];
        fam.h.groupKeySet = 'ml-dsa-87';
        const succession = wire(await fam.h.succession(organizer.who));
        expect(
            await refusal(
                groups.postSuccession(organizer.userId, fam.groupId, {
                    expectedRevision: revision,
                    succession,
                    seals,
                }),
            ),
        ).toEqual({ code: 'invalid', reason: 'group-key' });
    });

    test('a manager still on version 2 keys can replace a larger one, by another as large and never by a smaller', async () => {
        const fam = await family(await upgraded());
        const older = await member();
        await admitted(fam, older, ['members']);
        const [{ revision }, at] = [await head(fam.groupId), await position(fam)];
        const post = async (succession: SignedStatementWire) =>
            groups.postSuccession(older.userId, fam.groupId, {
                expectedRevision: revision,
                succession,
                seals: [
                    await sealWire(fam.groupId, older.who, older.who, at, 2),
                    await sealWire(fam.groupId, older.who, fam.organizer.who, at, 2),
                ],
            });
        const old = fam.h.keys[0]!;
        const larger = await fam.h.succession(older.who);
        // No app makes this statement, so it is written by hand, in the form a key of the smaller size has.
        const parts = JSON.parse(new TextDecoder().decode(larger.statement)) as unknown[];
        const small = (await groupKeyPair(randomBytes(64), 'ml-dsa-65')).publicKey;
        parts.splice(5, 2);
        parts[1] = 1;
        parts[7] = small.ed25519PublicKey;
        parts[8] = small.mlDsaPublicKey;
        const statement = new TextEncoder().encode(JSON.stringify(parts));
        const smaller = wire({
            statement,
            signature: await signGroup(statement, old),
            signerSignature: await signIdentity(statement, older.who.signer),
        });
        expect(await refusal(post(smaller))).toEqual({ code: 'invalid', reason: 'succession' });
        expect(await post(wire(larger))).toMatchObject({ groupKeyVersion: 2 });
        const next = await nextRoster(fam, older, entries(fam.h));
        await groups.postRoster(older.userId, fam.groupId, next.call);
    });

    test('a family made before the upgrade moves to the larger key once its manager has the larger keys', async () => {
        const fam = await family();
        const before = fam.organizer.who;
        await upgradeIdentity(fam.organizer);
        // The list that takes their new keys in is signed with the ones it still names.
        const foldIn = await nextRoster(
            fam,
            { ...fam.organizer, who: before },
            withEntry(fam.h, fam.organizer.who.entry(ORGANIZER)),
        );
        await groups.postRoster(fam.organizer.userId, fam.groupId, foldIn.call);
        const [{ revision }, at] = [await head(fam.groupId), await position(fam)];
        fam.h.groupKeySet = 'ml-dsa-87';
        const succession = wire(await fam.h.succession(fam.organizer.who));
        const seals = [await sealWire(fam.groupId, fam.organizer.who, fam.organizer.who, at, 2)];
        expect(
            await groups.postSuccession(fam.organizer.userId, fam.groupId, {
                expectedRevision: revision,
                succession,
                seals,
            }),
        ).toMatchObject({ groupKeyVersion: 2 });
        // And the next list is signed with it: the larger signatures are stored as they are.
        const next = await nextRoster(fam, fam.organizer, entries(fam.h));
        await groups.postRoster(fam.organizer.userId, fam.groupId, next.call);
        const rosters = await db
            .select()
            .from(groupRosters)
            .where(eq(groupRosters.groupId, fam.groupId))
            .orderBy(groupRosters.version);
        expect(
            rosters.map((row) => [row.mlDsaSignature.length, row.signerSignature.length]),
        ).toEqual([
            [3309, 3373],
            [3309, 3373],
            [4627, 4691],
        ]);
    });
});

describe('seals and grants between the two versions', () => {
    /* A manager on version 2 keys, and one person of each version who holds everything too. */
    async function mixed() {
        const fam = await family();
        const [older, newer, another] = [await member(), await upgraded(), await upgraded()];
        await admitted(fam, older, ['members']);
        await admitted(fam, newer, ['members']);
        await admitted(fam, another, ['members']);
        return { fam, older, newer, another };
    }

    test('each pair of people gets its own form, whoever of them seals', async () => {
        const { fam, older, newer, another } = await mixed();
        for (const [by, to] of [
            [fam.organizer, older],
            [older, newer],
            [newer, older],
            [newer, another],
        ] as const) {
            expect(await seal(fam, by, to)).toEqual({ stored: 1 });
            await grant(fam, by, to);
        }
    });

    test('no other form is taken, however well it is signed: the other person’s app would refuse it', async () => {
        const { fam, older, newer, another } = await mixed();
        const wrong: [by: Member, to: Member, form: SealForm][] = [
            // The old form to somebody on version 3, and the new one to somebody who isn't.
            [older, newer, { recipient: older.who }],
            [older, fam.organizer, { recipient: newer.who }],
            // Between two people on version 3, for the smaller key.
            [newer, another, { recipient: older.who }],
            // Somebody else's signature, of either size.
            [newer, another, { signer: another.who }],
            [newer, another, { signer: older.who }],
            [older, newer, { signer: fam.organizer.who }],
            // Their own, with as much more in it as makes it the length of a larger key's.
            [fam.organizer, older, { extra: 480 }],
            [newer, older, { extra: 480 }],
        ];
        for (const [by, to, form] of wrong) {
            expect(await refusal(seal(fam, by, to, form))).toEqual({
                code: 'invalid',
                reason: 'seal-signature',
            });
            expect(await refusal(grant(fam, by, to, form))).toEqual({
                code: 'invalid',
                reason: 'grant-signature',
            });
        }
    });

    test('until the list names a member’s new keys, what is sealed to them is for the old ones', async () => {
        const { fam, older, newer } = await mixed();
        const before = older.who;
        await upgradeIdentity(older);
        // Their entry still names the keys from before: the form is that entry's, and so is the version.
        const old = { ...older, who: before };
        expect(await seal(fam, fam.organizer, old)).toEqual({ stored: 1 });
        await grant(fam, newer, old);
        expect(await refusal(seal(fam, fam.organizer, old, { recipient: older.who }))).toEqual({
            code: 'invalid',
            reason: 'seal-signature',
        });
        // They seal with the keys the list names too.
        expect(await seal(fam, old, newer)).toEqual({ stored: 1 });
        expect(await refusal(seal(fam, old, newer, { signer: older.who }))).toEqual({
            code: 'invalid',
            reason: 'seal-signature',
        });
    });
});

describe('a member’s keys on the list', () => {
    test('the upgrade is taken in, and the entry never goes back to the smaller keys', async () => {
        const fam = await family();
        const other = await member();
        await admitted(fam, other, ['members']);
        const before = other.who;
        await upgradeIdentity(other);
        const foldIn = await nextRoster(
            fam,
            fam.organizer,
            withEntry(fam.h, other.who.entry(['members'])),
        );
        await groups.postRoster(fam.organizer.userId, fam.groupId, foldIn.call);
        const { revision } = await head(fam.groupId);
        const back = await forgedRoster(fam, fam.organizer, (roster) => ({
            ...roster,
            members: roster.members.map((entry) =>
                entry.userId === other.userId
                    ? { ...before.entry(['members']), sinceVersion: roster.rosterVersion }
                    : entry,
            ),
        }));
        expect(
            await refusal(
                groups.postRoster(fam.organizer.userId, fam.groupId, {
                    expectedRevision: revision,
                    roster: wire(back),
                }),
            ),
        ).toEqual({ code: 'invalid', reason: 'rollback' });
    });

    test('an entry that names keys its member never had is refused, and the seal and grant sent with it aren’t stored', async () => {
        const fam = await family();
        const other = await member();
        await admitted(fam, other, ['members']);
        const before = other.who;
        await upgradeIdentity(other);
        const [now, old] = [other.who.entry(['members']), before.entry(['members'])];
        const strangers = (await member()).who.entry(['members']);
        const stored = async () => ({
            head: await head(fam.groupId),
            seals: await db.select().from(groupKeySeals).orderBy(groupKeySeals.holderUserId),
            grants: await db.select().from(areaGrants).orderBy(areaGrants.granteeUserId),
        });
        const first = await stored();
        for (const entry of [
            // Their own two sets mixed, either way round, and somebody else's.
            { ...now, kemPublicKeyDigest: old.kemPublicKeyDigest },
            { ...now, mlDsaPublicKeyDigest: old.mlDsaPublicKeyDigest },
            { ...strangers, userId: other.userId, keyVersion: now.keyVersion },
        ]) {
            const signed = await forgedRoster(fam, fam.organizer, (roster) => ({
                ...roster,
                members: roster.members.map((at) =>
                    at.userId === other.userId
                        ? { ...entry, sinceVersion: roster.rosterVersion }
                        : at,
                ),
            }));
            const at = {
                rosterVersion: first.head.rosterVersion + 1,
                rosterDigest: await rosterDigest(signed.statement),
            };
            // Of the smaller form, which is what `kemSizes` asks for when it finds no such keys.
            const to = [fam.organizer.who, other.who, at] as const;
            const form = { recipient: before };
            expect(
                await refusal(
                    groups.postRoster(fam.organizer.userId, fam.groupId, {
                        expectedRevision: first.head.revision,
                        roster: wire(signed),
                        seals: [await sealWire(fam.groupId, ...to, 1, form)],
                        grants: [await grantWire(fam.groupId, fam.areaId, 1, ...to, form)],
                    }),
                ),
            ).toEqual({ code: 'invalid', reason: 'roster-chain' });
        }
        expect(await stored()).toEqual(first);
    });

    test('a family made just before the upgrade still lands after it, as the same bytes', async () => {
        const organizer = await member();
        const made = await familyBody(organizer);
        await upgradeIdentity(organizer);
        expect((await groups.createGroup(organizer.userId, made.body)).replayed).toBe(false);
    });

    test('so does an admission made before the newcomer’s upgrade', async () => {
        const fam = await family();
        const newcomer = await member();
        await accepted(fam, newcomer);
        const compared = newcomer.who;
        const { at, call } = await nextRoster(fam, fam.organizer, [
            ...entries(fam.h),
            compared.entry([]),
        ]);
        const grants = [
            await grantWire(fam.groupId, fam.areaId, 1, fam.organizer.who, compared, at),
        ];
        await upgradeIdentity(newcomer);
        await groups.admit(fam.organizer.userId, fam.groupId, newcomer.userId, { ...call, grants });
        expect((await head(fam.groupId)).rosterVersion).toBe(2);
    });

    test('keys replaced by hand are never let in: whoever compared them compared others', async () => {
        for (const replace of [
            // A version 2 pair by another, a version 3 pair by another, and an upgrade's pair two back.
            { before: member, by: [succeedIdentity] },
            { before: upgraded, by: [replaceIdentityV3] },
            { before: member, by: [upgradeIdentity, replaceIdentityV3] },
        ]) {
            const organizer = await replace.before();
            const made = await familyBody(organizer);
            const fam = await family();
            const newcomer = await replace.before();
            await accepted(fam, newcomer);
            const compared = newcomer.who;
            const { at, call } = await nextRoster(fam, fam.organizer, [
                ...entries(fam.h),
                compared.entry([]),
            ]);
            const grants = [
                await grantWire(fam.groupId, fam.areaId, 1, fam.organizer.who, compared, at),
            ];
            for (const change of replace.by) {
                await change(organizer);
                await change(newcomer);
            }
            expect(await refusal(groups.createGroup(organizer.userId, made.body))).toEqual({
                code: 'invalid',
                reason: 'creator-identity',
            });
            expect(
                await refusal(
                    groups.admit(fam.organizer.userId, fam.groupId, newcomer.userId, {
                        ...call,
                        grants,
                    }),
                ),
            ).toEqual({ code: 'invalid', reason: 'admit-identity' });
        }
    });
});

describe('what a member on version 3 signs', () => {
    test('an invitation', async () => {
        const fam = await family(await upgraded());
        const id = randomUUID();
        const invitation: GroupInvitation = {
            groupId: fam.groupId,
            invitationId: id,
            emailDigest: await invitationEmailDigest('new@hushos.test'),
            roles: [],
            inviterUserId: fam.organizer.userId,
            inviterKeyVersion: fam.organizer.who.keyVersion,
            expiresAt: Math.floor(Date.now() / 1000) + INVITATION_DAYS * 86_400,
        };
        const signed = invitationWire(await signInvitation(invitation, fam.organizer.who.signer));
        expect(Buffer.from(signed.signature, 'base64url')).toHaveLength(4691);
        const sent = await groups.invite(fam.organizer.userId, fam.groupId, {
            email: 'new@hushos.test',
            roles: [],
            id,
            ...signed,
        });
        expect(sent.id).toBe(id);
    });

    test('a link out of a family folder, whose record comes with their key and signature or not at all', async () => {
        const fam = await family(await upgraded());
        fam.h.format = 3;
        fam.h.policies = [{ name: 'sharing', value: 'everyone' }];
        const open = await nextRoster(fam, fam.organizer, entries(fam.h));
        await groups.postRoster(fam.organizer.userId, fam.groupId, open.call);
        const [root] = await db
            .select()
            .from(driveNodes)
            .where(eq(driveNodes.workspaceId, fam.areaId));
        const linkIdSeed = b64(randomBytes(16));
        const linkId = scopedId('link', fam.areaId, linkIdSeed)!;
        const statement = shareRecordStatement({
            groupId: fam.groupId,
            workspaceId: fam.areaId,
            nodeId: root!.id,
            grantee: `link:${linkId}`,
            granteeKeyDigest: '',
            role: 'viewer',
            granterUserId: fam.organizer.userId,
            granterKeyVersion: fam.organizer.who.keyVersion,
            rosterVersion: 2,
        });
        const record = {
            statement: b64(statement),
            signature: b64(await signIdentity(statement, fam.organizer.who.signer)),
            granterMlDsaPublicKey: fam.organizer.who.served.mlDsaPublicKey,
        };
        const make = (over: Partial<typeof record>) =>
            driveServer.createLink(fam.organizer.userId, fam.areaId, root!.id, {
                linkId,
                linkIdSeed,
                token: randomBytes(32).toString('base64url'),
                keyEpoch: root!.keyEpoch,
                linkEnvelope: b64(randomBytes(72)),
                linkSalt: b64(randomBytes(16)),
                secretEnvelope: b64(randomBytes(136)),
                hasPassword: false,
                expiresAt: null,
                record: { ...record, ...over },
            });
        const older = await member();
        for (const over of [
            { signature: b64(await signIdentity(statement, older.who.signer)) },
            { granterMlDsaPublicKey: older.who.served.mlDsaPublicKey },
        ])
            await expect(make(over)).rejects.toBeInstanceOf(driveServer.DriveError);
        await make({});
        const [stored] = await db.select().from(driveLinks).where(eq(driveLinks.id, linkId));
        expect(b64(stored!.recordSignature!)).toBe(record.signature);
    });
});

describe('the links between a member’s keys (route 6)', () => {
    test('each kind is served as it was signed, and one between version 2 keys as it always was', async () => {
        const fam = await family();
        const other = await member();
        await admitted(fam, other);
        await succeedIdentity(other);
        // With the ML-KEM key it replaced and the statement that key was published with.
        const { kemPublicKey, keysSignature } = other.who.served;
        const replaced = { kemPublicKey, keysSignature };
        const upgrade = { ...(await upgradeIdentity(other)), replaced };
        const replacement = await replaceIdentityV3(other);
        const served = await groups.getIdentities(fam.organizer.userId, fam.groupId, null);
        const theirs = served.identities.find((entry) => entry.userId === other.userId)!;
        const [first, ...rest] = theirs.links;
        expect(first).toMatchObject({ oldKeyVersion: 1, newKeyVersion: 2, consent: null });
        expect(first).not.toHaveProperty('kind');
        expect(rest).toEqual([upgrade, replacement]);
        expect(theirs.identity).toMatchObject({
            keyVersion: 4,
            mlDsaPublicKey: other.who.served.mlDsaPublicKey,
        });
    });
});
