import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql, TransactionRollbackError } from 'drizzle-orm';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { registered, registration, sha256, signedIn } from '../test/accounts';
import {
    addLinkInput,
    closeDatabase,
    createTestAccount,
    createTestFamily,
    createTestIdentity,
    holdOwnWorkspace,
    resetDatabase,
    sentFileInput,
} from '../test/helpers';
import { letEdit } from '../test/edit-link';
import * as signed from '../test/signed';
import * as auth from './auth';
import { db } from './client';
import * as drive from './drive';
import * as growth from './growth';
import {
    accountDevices,
    accountEnrollments,
    accountIdentities,
    accountIntents,
    accountSecurityEvents,
    affiliateEarnings,
    affiliates,
    driveAddLinks,
    driveLinkGenerations,
    driveLinks,
    driveNodes,
    driveObjectDeletions,
    driveSentFiles,
    driveShares,
    driveUploads,
    groupBillingCustomers,
    groupHolds,
    groupInvitations,
    groupMemberships,
    groupTakeoverNotices,
    groupTakeovers,
    referrals,
    storageEntitlements,
    users,
    workspaceKeys,
    workspaces,
} from './schema';
import { beginSentFile, finishReceiving, startReceiving } from './sent-files';
import { waitingCounts } from './waiting';

/*
 * Deleting an account someone else's rows still name. Those rows stay, so every key they name the
 * account by must be able to go null: `referrals` demanded an inviter, and nobody who had invited
 * a friend could delete their account.
 */

const GIB = 1_073_741_824n;
const MIB = 1_048_576n;
const DAY = 24 * 60 * 60 * 1000;

beforeEach(resetDatabase);
afterAll(closeDatabase);

/* An account that can be deleted (a credential and a live session) and can sign what it writes. */
async function leaving() {
    const { user, workspaceId } = await registered();
    await db.delete(accountIdentities).where(eq(accountIdentities.userId, user.id));
    await createTestIdentity(user.id);
    const sessionTokenHash = await signedIn(user.id);
    return {
        userId: user.id,
        email: user.email,
        workspaceId,
        remove: (
            options: Pick<Parameters<typeof auth.deleteAccount>[0], 'rehearse' | 'waiting'> = {},
        ) =>
            auth.deleteAccount({
                userId: user.id,
                credentialVersion: 1,
                sessionTokenHash,
                ...options,
            }),
    };
}

/* Someone who signed up with the code in the link, as typed. */
async function invitedBy(code: string) {
    const friend = await createTestAccount();
    await db.insert(accountIntents).values({ userId: friend.userId, referralCode: code });
    const referral = await growth.attributeSignup({ userId: friend.userId, code });
    await growth.grantReferralRewards({
        referralId: referral!.id,
        bonusBytes: GIB,
        signupCapBytes: 5n * GIB,
    });
    return friend;
}

const quotaOf = async (userId: string) =>
    BigInt((await auth.getStorageAllowance(userId))!.quotaBytes);

/* Every table with a row holding `text` anywhere. */
async function tablesHolding(text: string) {
    const { rows } = await db.execute<{ name: string }>(
        sql`select tablename as name from pg_tables where schemaname = 'public' order by 1`,
    );
    const found: string[] = [];
    for (const { name } of rows) {
        const hit = await db.execute<{ hit: number }>(
            sql`select 1 as hit from ${sql.identifier(name)} t where strpos(lower(t::text), ${text.toLowerCase()}) > 0 limit 1`,
        );
        if (hit.rows.length) found.push(name);
    }
    return found;
}

test('an account that invited someone is deleted; the friend keeps their account, their row and their storage, and nothing names the inviter', async () => {
    const inviter = await leaving();
    const code = await growth.ensureReferralCode(inviter.userId);
    const friend = await invitedBy(code.toUpperCase());
    // Someone else still between the email and the password, through the same link.
    await auth.createEnrollment({
        purpose: 'register',
        email: 'pending@hushos.test',
        normalizedEmail: 'pending@hushos.test',
        verificationTokenHash: sha256('pending'),
        expiresAt: new Date(Date.now() + DAY),
        intent: { plan: 'prod_1', referral: code },
    });
    const before = await quotaOf(friend.userId);
    const [row] = await db.select().from(referrals);

    expect(await inviter.remove()).toBe(true);

    expect((await db.select({ id: users.id }).from(users)).map((user) => user.id)).toEqual([
        friend.userId,
    ]);
    expect(await db.select().from(referrals)).toEqual([
        { ...row!, referrerUserId: null, code: null },
    ]);
    expect(await quotaOf(friend.userId)).toBe(before);
    for (const trace of [inviter.userId, inviter.email, code])
        expect(await tablesHolding(trace)).toEqual([]);
    // The plan the unfinished sign-up chose is not the inviter's, and stays.
    expect((await db.select().from(accountEnrollments))[0]!.intent).toEqual({ plan: 'prod_1' });
    // The friend paying later owes nobody storage, and fails nothing.
    expect(
        await growth.grantPaidReferralReward({
            referredUserId: friend.userId,
            bonusBytes: 5n * GIB,
            paidCapBytes: 50n * GIB,
        }),
    ).toBe(false);
});

/* Resolves once `count` statements in this database wait for a lock. */
const waiting = (count: number) =>
    expect
        .poll(
            async () =>
                (
                    await db.execute<{ pid: number }>(
                        sql`select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
                    )
                ).rows.length,
            { timeout: 10_000 },
        )
        .toBe(count);

test('a sign-up finishing while its inviter’s account goes keeps no trace of the invite code', async () => {
    const inviter = await leaving();
    const code = await growth.ensureReferralCode(inviter.userId);
    await auth.createEnrollment({
        purpose: 'register',
        email: 'friend@hushos.test',
        normalizedEmail: 'friend@hushos.test',
        verificationTokenHash: sha256('verification'),
        expiresAt: new Date(Date.now() + DAY),
        intent: { referral: code },
    });
    await auth.verifyEnrollment(
        sha256('verification'),
        sha256('enrollment'),
        new Date(Date.now() + DAY),
    );
    const workspaceId = randomUUID();
    let signUp!: ReturnType<typeof auth.registerAccount>;
    let removal!: ReturnType<typeof inviter.remove>;
    await db
        .transaction(async (tx) => {
            // Holds the sign-up after it has copied the code to its intent, before it commits.
            await tx.insert(workspaces).values({ id: workspaceId, ownerKind: 'personal' });
            signUp = auth.registerAccount({
                enrollmentTokenHash: sha256('enrollment'),
                ...registration(workspaceId),
            });
            await waiting(1);
            removal = inviter.remove();
            await waiting(2);
            tx.rollback();
        })
        .catch((error: unknown) => {
            if (!(error instanceof TransactionRollbackError)) throw error;
        });
    expect((await signUp).status).toBe('created');
    expect(await removal).toBe(true);
    expect(await db.select().from(accountIntents)).toMatchObject([{ referralCode: null }]);
    expect(await tablesHolding(code)).toEqual([]);
});

test('a friend whose inviter’s account goes between being counted and being rewarded still gets their storage', async () => {
    const inviter = await leaving();
    const code = await growth.ensureReferralCode(inviter.userId);
    const friend = await createTestAccount();
    const before = await quotaOf(friend.userId);
    const referral = await growth.attributeSignup({ userId: friend.userId, code });
    expect(await inviter.remove()).toBe(true);
    const grant = () =>
        growth.grantReferralRewards({
            referralId: referral!.id,
            bonusBytes: GIB,
            signupCapBytes: 5n * GIB,
        });
    expect(await grant()).toEqual({ referrer: false, referred: true });
    expect(await quotaOf(friend.userId)).toBe(before + GIB);
    // Once, however often it is asked for.
    expect(await grant()).toEqual({ referrer: false, referred: false });
    expect(await quotaOf(friend.userId)).toBe(before + GIB);
});

test('an affiliate’s row deleted by hand leaves the people who signed up through it', async () => {
    const buyer = await createTestAccount();
    const [affiliate] = await db
        .insert(affiliates)
        .values({
            name: 'Creator',
            slug: 'creator',
            code: 'CREATOR20',
            percentOff: 20,
            duration: 'forever',
            commissionBps: 2500,
        })
        .returning();
    await growth.attributeSignup({ userId: buyer.userId, code: 'CREATOR20' });
    await db.delete(affiliates).where(eq(affiliates.id, affiliate!.id));
    expect(await db.select().from(referrals)).toMatchObject([
        { referredUserId: buyer.userId, kind: 'affiliate', affiliateId: null },
    ]);
});

test('a rehearsal answers as the deletion would and changes nothing', async () => {
    const inviter = await leaving();
    const code = await growth.ensureReferralCode(inviter.userId);
    await invitedBy(code);
    const holding = await tablesHolding(inviter.userId);
    expect(await inviter.remove({ rehearse: 'all' })).toBe(true);
    expect(await tablesHolding(inviter.userId)).toEqual(holding);
    expect((await db.select().from(referrals))[0]).toMatchObject({
        referrerUserId: inviter.userId,
        code,
    });
    expect(await inviter.remove()).toBe(true);
});

test('what they sent into a family stays there, and no record of an upload names them', async () => {
    const leaver = await leaving();
    const organizer = await createTestAccount();
    await createTestIdentity(organizer.userId);
    const { areaIds } = await createTestFamily({
        organizerId: organizer.userId,
        members: [{ userId: leaver.userId }],
    });
    const workspaceId = areaIds[0]!;
    await db.insert(workspaceKeys).values(
        [organizer.userId, leaver.userId].map((userId) => ({
            workspaceId,
            userId,
            keyVersion: 1,
            wrappingSalt: randomBytes(32),
            wrappingNonce: randomBytes(24),
            encryptedKey: randomBytes(48),
        })),
    );
    const envelopes = async (parentKeyEpoch: number) => ({
        keyEpoch: (await drive.allocateKeyEpochs(workspaceId, 1))!.from,
        parentKeyEpoch,
        keyEnvelope: randomBytes(72),
        metadataEnvelope: randomBytes(100),
    });
    const rootId = randomUUID();
    const rootEnvelopes = await envelopes(1);
    const root = await signed.createRoot({
        workspaceId,
        userId: organizer.userId,
        id: rootId,
        envelopes: rootEnvelopes,
    });
    if (root.status !== 'created') throw new Error(`createRoot ${root.status}`);
    const audience = (await drive.audienceOf(workspaceId, rootId))!;
    // A photo as a phone backs it up, and a save of it from an editor.
    async function send(userId: string) {
        const nodeId = randomUUID();
        const node = {
            existing: false as const,
            id: nodeId,
            parentId: rootId,
            envelopes: await envelopes(rootEnvelopes.keyEpoch),
        };
        const first = randomUUID();
        for (const versionId of [first, randomUUID()]) {
            const objectId = randomUUID();
            const upload = await signed.beginUpload({
                workspaceId,
                userId,
                ...(versionId === first
                    ? { node, audience: drive.audienceDigest(audience) }
                    : {
                          node: {
                              existing: true as const,
                              id: nodeId,
                              keyEpoch: node.envelopes.keyEpoch,
                              expectedVersionId: first,
                              editSession: { id: randomUUID(), amends: null },
                          },
                      }),
                version: { id: versionId, contentKeyEnvelope: randomBytes(84) },
                object: {
                    id: objectId,
                    objectKey: `ws/${workspaceId}/${objectId}`,
                    contentSuite: 2,
                    chunkSize: 8 * 1024 * 1024,
                    chunkCount: 1,
                    contentNonce: randomBytes(16),
                    ciphertextSize: 1000n,
                },
                multipartId: `mp-${objectId}`,
                expiresAt: new Date(Date.now() + DAY),
            });
            if (upload.status !== 'ok') throw new Error(`beginUpload ${upload.status}`);
            await drive.startCompleting(workspaceId, upload.uploadId);
            const done = await drive.finishCompleting(workspaceId, upload.uploadId, 1000n);
            if (done.status !== 'published') throw new Error(`finishCompleting ${done.status}`);
        }
        return nodeId;
    }
    const names = async (nodeId: string) => {
        const rows = await db
            .select({ begunBy: driveUploads.begunBy, editedBy: driveUploads.editedBy })
            .from(driveUploads)
            .where(eq(driveUploads.nodeId, nodeId));
        expect(rows).toHaveLength(2);
        return rows.flatMap((row) => [row.begunBy, row.editedBy]).filter((id) => id !== null);
    };
    const [theirs, other] = [await send(leaver.userId), await send(organizer.userId)];
    expect(await names(theirs)).toEqual([leaver.userId, leaver.userId]);

    expect(await leaver.remove()).toBe(true);
    expect(await names(theirs)).toEqual([]);
    expect(await names(other)).toEqual([organizer.userId, organizer.userId]);
    const [kept] = await db.select().from(driveNodes).where(eq(driveNodes.id, theirs));
    expect(kept?.currentVersionId).not.toBeNull();
});

test('what was sent through their links to My files goes with them, and to a family’s folder it stays', async () => {
    const maker = await leaving();
    const organizer = await createTestAccount();
    const { areaIds } = await createTestFamily({
        organizerId: organizer.userId,
        members: [{ userId: maker.userId }],
    });
    await holdOwnWorkspace(maker);
    await db.insert(workspaceKeys).values({
        workspaceId: areaIds[0]!,
        userId: maker.userId,
        keyVersion: 1,
        wrappingSalt: randomBytes(32),
        wrappingNonce: randomBytes(24),
        encryptedKey: randomBytes(48),
    });
    const sentTo = async (workspaceId: string) => {
        const nodeId = randomUUID();
        await db.insert(driveNodes).values({
            id: nodeId,
            workspaceId,
            kind: 'folder',
            keyEpoch: 1,
            parentKeyEpoch: 1,
            keyEnvelope: randomBytes(72),
            metadataEnvelope: randomBytes(100),
            changeSeq: 1,
        });
        const link = addLinkInput({ workspaceId, nodeId, makerUserId: maker.userId });
        await db.insert(driveAddLinks).values(link);
        const files = [sentFileInput(link), sentFileInput(link)];
        for (const file of files) expect(await beginSentFile(file)).toEqual({ status: 'ok' });
        // One is whole, the other still on its way.
        const started = await startReceiving(
            files[0]!.visit,
            files[0]!.id,
            files[0]!.object.id,
            files[0]!.box,
        );
        if (started.status !== 'ok') throw new Error(started.status);
        await finishReceiving(started.row, started.row.ciphertextSize);
        return files.map(({ object }) => object.id);
    };
    const family = await sentTo(areaIds[0]!);
    const own = await sentTo(maker.workspaceId);
    expect(await drive.getStorage(areaIds[0]!)).toMatchObject({ used: MIB, reserved: MIB });

    // Told of their own alone: the family's stays, with somebody else in it.
    const waiting = (await waitingCounts(maker.userId)).filter(
        ({ workspaceId }) => workspaceId === maker.workspaceId,
    );
    expect(await maker.remove({ waiting })).toBe(true);

    const ids = (rows: { objectId: string }[]) => rows.map(({ objectId }) => objectId).sort();
    expect(ids(await db.select().from(driveSentFiles))).toEqual([...family].sort());
    expect(await drive.getStorage(areaIds[0]!)).toMatchObject({ used: MIB, reserved: MIB });
    // The store hears of the person's own: once its rows are gone, nothing else knows of its objects.
    expect(ids(await db.select().from(driveObjectDeletions))).toEqual([...own].sort());
    // The family's link goes on, for its managers to decide about, and names nobody.
    expect(await db.select().from(driveAddLinks)).toMatchObject([
        {
            workspaceId: areaIds[0],
            makerUserId: null,
            makerRecord: null,
            choice: 'left',
            revokedAt: null,
        },
    ]);
});

/*
 * Every foreign key that leaves its row behind (anything but ON DELETE CASCADE) and points at what
 * a deletion takes: the account, its workspace, and whatever goes with those.
 */
async function keysLeftBehind() {
    const { rows } = await db.execute<{ table: string; column: string; target: string }>(sql`
        with recursive keys as (
            select conrelid, confrelid, confdeltype, conkey, confkey
            from pg_constraint where contype = 'f' and connamespace = 'public'::regnamespace
        ), gone(id) as (
            select unnest(array['public.users'::regclass::oid, 'public.workspaces'::regclass::oid])
            union
            select keys.conrelid from keys join gone on gone.id = keys.confrelid
            where keys.confdeltype = 'c'
        )
        select k.conrelid::regclass::text as table, a.attname as column,
               k.confrelid::regclass::text as target
        from keys k
        join gone on gone.id = k.confrelid
        join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
        where k.confdeltype <> 'c'
        order by 1, 2
    `);
    return rows.map((row) => ({ ...row, name: `${row.table}.${row.column}` }));
}

/* What each key names now. */
async function named(key: { table: string; column: string }) {
    const { rows } = await db.execute<{ id: string }>(
        sql`select distinct ${sql.identifier(key.column)} as id from ${sql.identifier(key.table)} where ${sql.identifier(key.column)} is not null`,
    );
    return rows.map((row) => row.id);
}

/*
 * The account below is named by a row behind every such key. A key added later has no row here, and
 * fails this test until someone adds one: give it the state its checks are strictest in, then see
 * whether the account can still be deleted.
 */
test('is deleted however it is named: every key that leaves a row behind can lose the account', async () => {
    const leaver = await leaving();
    const organizer = await createTestAccount();
    const friend = await createTestAccount();
    await createTestIdentity(organizer.userId);
    const { groupId, areaIds } = await createTestFamily({
        organizerId: organizer.userId,
        members: [{ userId: leaver.userId }],
    });
    const areaId = areaIds[0]!;
    await db.insert(workspaceKeys).values(
        [organizer.userId, leaver.userId].map((userId) => ({
            workspaceId: areaId,
            userId,
            keyVersion: 1,
            wrappingSalt: randomBytes(32),
            wrappingNonce: randomBytes(24),
            encryptedKey: randomBytes(48),
        })),
    );
    await holdOwnWorkspace(friend);

    // Files: a finished one and one still uploading, in their own space and in the family's folder.
    const envelopes = (parentKeyEpoch: number, keyEpoch: number) => ({
        keyEpoch,
        parentKeyEpoch,
        keyEnvelope: randomBytes(72),
        metadataEnvelope: randomBytes(100),
    });
    const epochIn = async (workspaceId: string) =>
        (await drive.allocateKeyEpochs(workspaceId, 1))!.from;
    async function filesIn(workspaceId: string) {
        const rootId = randomUUID();
        const rootEpoch = await epochIn(workspaceId);
        const root = await signed.createRoot({
            workspaceId,
            userId: leaver.userId,
            id: rootId,
            envelopes: envelopes(1, rootEpoch),
        });
        if (root.status !== 'created') throw new Error(`createRoot ${root.status}`);
        for (const finished of [true, false]) {
            const objectId = randomUUID();
            const upload = await signed.beginUpload({
                workspaceId,
                userId: leaver.userId,
                node: {
                    existing: false,
                    id: randomUUID(),
                    parentId: rootId,
                    envelopes: envelopes(rootEpoch, await epochIn(workspaceId)),
                },
                version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
                object: {
                    id: objectId,
                    objectKey: `ws/${workspaceId}/${objectId}`,
                    contentSuite: 2,
                    chunkSize: 8 * 1024 * 1024,
                    chunkCount: 1,
                    contentNonce: randomBytes(16),
                    ciphertextSize: 1000n,
                },
                multipartId: `mp-${objectId}`,
                expiresAt: new Date(Date.now() + DAY),
            });
            if (upload.status !== 'ok') throw new Error(`beginUpload ${upload.status}`);
            if (!finished) continue;
            await drive.startCompleting(workspaceId, upload.uploadId);
            const done = await drive.finishCompleting(workspaceId, upload.uploadId, 1000n);
            if (done.status !== 'published') throw new Error(`finishCompleting ${done.status}`);
        }
        return rootId;
    }
    await filesIn(leaver.workspaceId);
    const familyRoot = await filesIn(areaId);

    // Shared from the family's folder by them, since re-sealed by the organizer.
    const record = {
        sharedBy: leaver.userId,
        record: randomBytes(100),
        recordSignature: randomBytes(3373),
        recordMlDsaKey: randomBytes(1952),
    };
    await db.insert(driveShares).values({
        workspaceId: areaId,
        nodeId: familyRoot,
        granterUserId: organizer.userId,
        granteeUserId: friend.userId,
        role: 'viewer',
        keyEpoch: 1,
        shareEnvelope: randomBytes(4565),
        ...record,
    });
    await db.insert(driveLinks).values({
        workspaceId: areaId,
        nodeId: familyRoot,
        granterUserId: organizer.userId,
        tokenHash: randomBytes(32),
        keyEpoch: 1,
        linkEnvelope: randomBytes(72),
        linkSalt: randomBytes(16),
        ...record,
    });
    // And sealed by them, the last to do so.
    await db.insert(driveShares).values({
        workspaceId: areaId,
        nodeId: familyRoot,
        granterUserId: leaver.userId,
        granteeUserId: (await createTestAccount()).userId,
        role: 'viewer',
        keyEpoch: 1,
        shareEnvelope: randomBytes(4565),
        ...record,
    });
    const [link] = await db
        .insert(driveLinks)
        .values({
            workspaceId: areaId,
            nodeId: familyRoot,
            granterUserId: leaver.userId,
            tokenHash: randomBytes(32),
            keyEpoch: 1,
            linkEnvelope: randomBytes(72),
            linkSalt: randomBytes(16),
            ...record,
        })
        .returning({ id: driveLinks.id });
    await letEdit(link!.id);
    const { document: _, ...adding } = addLinkInput({
        workspaceId: areaId,
        nodeId: familyRoot,
        makerUserId: leaver.userId,
    });
    await db.insert(driveAddLinks).values({ ...adding, titleBy: leaver.userId });

    // The family: they invited, joined, admitted and held people back, and once paid.
    const invitation = {
        groupId,
        email: 'someone@hushos.test',
        normalizedEmail: 'someone@hushos.test',
        expiresAt: new Date(Date.now() + DAY),
    };
    await db.insert(groupInvitations).values([
        { ...invitation, tokenHash: randomBytes(32), invitedBy: leaver.userId, state: 'open' },
        {
            ...invitation,
            tokenHash: randomBytes(32),
            acceptedBy: leaver.userId,
            state: 'accepted',
        },
    ]);
    await db
        .update(groupMemberships)
        .set({ admittedBy: leaver.userId })
        .where(eq(groupMemberships.userId, organizer.userId));
    await db.insert(groupHolds).values({
        groupId,
        userId: organizer.userId,
        heldBy: leaver.userId,
        expiresAt: new Date(Date.now() + DAY),
    });
    // They asked to take over as the family's stand-in.
    await db.insert(groupTakeovers).values({
        groupId,
        standInUserId: leaver.userId,
        beganAt: new Date(),
        readyAt: new Date(Date.now() + 30 * DAY),
    });
    // What they are still owed about it, and what somebody else is about them.
    await db.insert(groupTakeoverNotices).values(
        [leaver, organizer].map(({ userId }) => ({
            groupId,
            userId,
            standInUserId: leaver.userId,
            kind: 'named' as const,
            channel: 'push' as const,
        })),
    );
    await db.insert(groupBillingCustomers).values({
        groupId,
        provider: 'polar',
        providerCustomerId: 'cus_family',
        payerUserId: leaver.userId,
    });

    // Growth: they invited a friend, were invited themselves, and are an affiliate who also bought.
    await invitedBy(await growth.ensureReferralCode(leaver.userId));
    const arrived = await growth.attributeSignup({
        userId: leaver.userId,
        code: await growth.ensureReferralCode(organizer.userId),
    });
    await growth.grantReferralRewards({
        referralId: arrived!.id,
        bonusBytes: GIB,
        signupCapBytes: 5n * GIB,
    });
    const [affiliate] = await db
        .insert(affiliates)
        .values({
            userId: leaver.userId,
            name: 'Creator',
            slug: 'creator',
            code: 'CREATOR20',
            percentOff: 20,
            duration: 'forever',
            commissionBps: 2500,
        })
        .returning();
    await growth.updateAffiliate(affiliate!.id, { commissionBps: 2400 }, undefined, {
        role: 'self',
        userId: leaver.userId,
    });
    await db.insert(affiliateEarnings).values({
        affiliateId: affiliate!.id,
        orderId: 'order_1',
        userId: leaver.userId,
        currency: 'usd',
        netAmount: 1000,
        commissionAmount: 250,
    });
    await db.insert(storageEntitlements).values({
        workspaceId: friend.workspaceId,
        source: 'admin',
        sourceReference: 'admin:1',
        quotaBytes: GIB,
        grantedBy: leaver.userId,
    });

    // Their devices, one approved by another, and the log line of one.
    const [device] = await db
        .select()
        .from(accountDevices)
        .where(eq(accountDevices.userId, leaver.userId));
    await db.insert(accountDevices).values({
        userId: leaver.userId,
        approvedBy: 'device',
        approvedByDeviceId: device!.id,
        approvedAt: new Date(),
    });
    await db
        .insert(accountSecurityEvents)
        .values({ userId: leaver.userId, kind: 'test', deviceId: device!.id });

    const keys = await keysLeftBehind();
    const before = await Promise.all(keys.map(named));

    expect(await leaver.remove()).toBe(true);

    const untested: string[] = [];
    for (const [index, key] of keys.entries()) {
        const target = sql.identifier(key.target);
        const { rows } = await db.execute<{ id: string }>(sql`select id from ${target}`);
        const left = new Set(rows.map((row) => row.id));
        if (before[index]!.every((id) => left.has(id))) untested.push(key.name);
    }
    expect(untested, 'keys no row named the deleted account by').toEqual([]);
    expect(await db.select().from(users).where(eq(users.id, leaver.userId))).toEqual([]);
    // The keys their link wrote with stay, without them: what it wrote in the family's folder does.
    expect(await db.select().from(driveLinkGenerations)).toMatchObject([
        { linkId: link!.id, granterUserId: null, record: record.record, endedAt: null },
    ]);
    // What was other people's is still theirs.
    expect(await db.select().from(affiliateEarnings)).toHaveLength(1);
    expect(await db.select().from(groupInvitations)).toHaveLength(2);
    expect(await quotaOf(friend.userId)).toBe(2n * GIB);
});
