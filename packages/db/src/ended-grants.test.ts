import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { letEdit } from '../test/edit-link';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    resetDatabase,
} from '../test/helpers';
import * as signed from '../test/signed';
import { db } from './client';
import * as drive from './drive';
import * as rotations from './rotations';
import {
    driveLinkGenerations,
    driveLinks,
    driveNodes,
    driveShareEvents,
    driveShares,
    notificationEvents,
    workspaces,
} from './schema';

/*
 * A share or link that ended keeps its ids, who, and when it was made and ended. Its sealed keys, salt, password mark and use
 * count go in the write that ends it, whichever path that is, and never come back.
 */

let owner: Awaited<ReturnType<typeof createTestAccount>>;
let guest: Awaited<ReturnType<typeof createTestAccount>>;
let root: { id: string; keyEpoch: number };

const envelopes = async (parentKeyEpoch: number) => ({
    keyEpoch: (await drive.allocateKeyEpochs(owner.workspaceId, 1))!.from,
    parentKeyEpoch,
    keyEnvelope: randomBytes(72),
    metadataEnvelope: randomBytes(100),
});
async function folder() {
    const created = await signed.createFolders({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        folders: [
            { id: randomUUID(), parentId: root.id, envelopes: await envelopes(root.keyEpoch) },
        ],
    });
    if (created.status !== 'created') throw new Error(created.status);
    return created.nodes[0]!;
}

/*
 * A share, a view link and one that lets people edit on `node`, with every column that can hold
 * something filled.
 */
async function grantsOn(node: { id: string; keyEpoch: number }) {
    const on = {
        workspaceId: owner.workspaceId,
        nodeId: node.id,
        granterUserId: owner.userId,
        keyEpoch: node.keyEpoch,
    };
    const made = {
        sharedBy: owner.userId,
        record: randomBytes(200),
        recordSignature: randomBytes(3373),
        recordMlDsaKey: randomBytes(1952),
        createdAt: new Date('2026-12-01T10:00:00Z'),
    };
    const [share] = await db
        .insert(driveShares)
        .values({
            ...on,
            ...made,
            granteeUserId: guest.userId,
            role: 'editor',
            shareEnvelope: randomBytes(4565),
            prevShareEnvelope: randomBytes(4565),
            prevKeyEpoch: 1,
            formerSealerId: randomUUID(),
        })
        .returning();
    const linked = () => ({
        ...on,
        ...made,
        tokenHash: randomBytes(32),
        linkEnvelope: randomBytes(72),
        linkSalt: randomBytes(16),
        secretEnvelope: randomBytes(104),
        noteEnvelope: randomBytes(442),
        hasPassword: true,
        kdfVersion: 1,
        expiresAt: new Date(Date.now() + 86_400_000),
        useCount: 7,
        lastUsedAt: new Date(),
        choice: 'left' as const,
        choiceSince: new Date(),
    });
    const [link, plain] = await db.insert(driveLinks).values([linked(), linked()]).returning();
    const edit = await letEdit(plain!.id, { spaceLimit: 5_000_000_000n });
    await db
        .insert(driveShareEvents)
        .values({ shareId: share!.id, changeSeq: 1, nodeId: node.id, kind: 'entered' });
    return { node, share: share!, link: link!, edit };
}
/* `edit`: null for those from before there were any. */
type Made = Awaited<ReturnType<typeof grantsOn>>;
type Grants = Omit<Made, 'edit'> & { edit: Made['edit'] | null };

const shareRow = async (id: string) =>
    (await db.select().from(driveShares).where(eq(driveShares.id, id)))[0]!;
const linkRow = async (id: string) =>
    (await db.select().from(driveLinks).where(eq(driveLinks.id, id)))[0]!;
const generationOf = async (id: string) =>
    (await db.select().from(driveLinkGenerations).where(eq(driveLinkGenerations.linkId, id)))[0]!;
const eventsOf = (id: string) => db.$count(driveShareEvents, eq(driveShareEvents.shareId, id));

/* The whole rows, so that a column added later is either cleared or argued for here. `madeAt`: when they say they were made. */
async function expectEmptied({ node, share, link, edit }: Grants, madeAt = share.createdAt) {
    const who = {
        workspaceId: owner.workspaceId,
        nodeId: node.id,
        granterUserId: owner.userId,
        sharedBy: owner.userId,
    };
    const nothing = { record: null, recordSignature: null, recordMlDsaKey: null };
    const shareNow = await shareRow(share.id);
    expect(shareNow.revokedAt).toBeInstanceOf(Date);
    expect(shareNow).toEqual({
        ...who,
        ...nothing,
        id: share.id,
        granteeUserId: guest.userId,
        role: 'viewer',
        keyEpoch: 1,
        shareEnvelope: Buffer.alloc(0),
        prevShareEnvelope: null,
        prevKeyEpoch: null,
        formerSealerId: null,
        createdAt: madeAt,
        updatedAt: shareNow.revokedAt,
        revokedAt: shareNow.revokedAt,
    });
    expect(await eventsOf(share.id)).toBe(0);
    for (const id of edit ? [link.id, edit.id] : [link.id]) {
        const linkNow = await linkRow(id);
        expect(linkNow.revokedAt).toBeInstanceOf(Date);
        expect(linkNow).toEqual({
            ...who,
            ...nothing,
            id,
            role: 'viewer',
            tokenHash: null,
            keyEpoch: 1,
            linkEnvelope: Buffer.alloc(0),
            linkSalt: Buffer.alloc(0),
            secretEnvelope: null,
            noteEnvelope: null,
            hasPassword: false,
            kdfVersion: 2,
            expiresAt: null,
            useCount: 0,
            lastUsedAt: null,
            createdAt: madeAt,
            revokedAt: linkNow.revokedAt,
            generation: 0,
            writerRecord: null,
            writerRecordKeyVersion: null,
            spaceLimit: null,
            choice: null,
            choiceSince: null,
        });
    }
    if (!edit) return;
    // Its keys and who vouched for them stay, with the last key of the item it went with.
    const { keyEpoch } = node;
    expect(await generationOf(edit.id)).toMatchObject({
        endedAt: (await linkRow(edit.id)).revokedAt,
        lastKeyEpoch: keyEpoch,
        nodeId: node.id,
        record: edit.record,
    });
}
/* Nothing about them moved. */
async function expectUntouched({ share, link, edit }: Grants) {
    expect(await shareRow(share.id)).toEqual(share);
    expect(await linkRow(link.id)).toEqual(link);
    expect(await eventsOf(share.id)).toBe(1);
    if (!edit) return;
    expect(await linkRow(edit.id)).toEqual(edit);
    expect(await generationOf(edit.id)).toMatchObject({ endedAt: null, lastKeyEpoch: null });
}

beforeEach(async () => {
    await resetDatabase();
    owner = await createTestAccount();
    guest = await createTestAccount();
    await createTestIdentity(owner.userId);
    await createTestIdentity(guest.userId);
    const created = await signed.createRoot({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        id: randomUUID(),
        envelopes: await envelopes(1),
    });
    if (created.status !== 'created') throw new Error(created.status);
    root = created.root;
});
afterAll(closeDatabase);

const stop = async ({ share, link, edit }: Made) => {
    expect(await drive.revokeShare(owner.workspaceId, share.id, owner.userId)).toMatchObject({
        id: share.id,
    });
    for (const { id } of [link, edit])
        expect(await drive.revokeLink(owner.workspaceId, id, owner.userId)).toMatchObject({ id });
};

describe('a share and a link that end', () => {
    test.each<[string, (grants: Made) => Promise<unknown>]>([
        ['stopped', stop],
        [
            'deleted forever with their item',
            async ({ node }) => {
                const at = { workspaceId: owner.workspaceId, nodeId: node.id };
                await drive.trashNode(at);
                await drive.purgeNode(at);
            },
        ],
        [
            'removed with their item by an operator',
            ({ node }) => drive.removeNode({ workspaceId: owner.workspaceId, nodeId: node.id }),
        ],
        [
            'left out of a key change',
            async ({ node, edit }) => {
                const started = await rotations.startRotation({
                    workspaceId: owner.workspaceId,
                    nodeId: node.id,
                    startedBy: null,
                });
                if (started.status !== 'ok') throw new Error(started.status);
                const run = {
                    workspaceId: owner.workspaceId,
                    rootId: node.id,
                    targetEpoch: started.rotation.targetEpoch,
                    userId: owner.userId,
                };
                const work = (await rotations.listRotationWork(run)).nodes[0]!;
                const [sent] = await signed.rotateNodes({
                    ...run,
                    nodes: [
                        {
                            id: node.id,
                            changeSeq: work.changeSeq!,
                            parentKeyEpoch: root.keyEpoch,
                            keyEnvelope: randomBytes(72),
                            rotated: {
                                metadataEnvelope: randomBytes(100),
                                versions: [],
                                shares: [],
                                links: [],
                                // Left out, an edit link waits; a device that knows the kind can say it has ended.
                                unsealableLinks: [edit.id],
                                linkRoles: ['editor'],
                            },
                        },
                    ],
                });
                expect(sent?.status).toBe('ok');
            },
        ],
        [
            // What a server of the release before this one writes, beside the new ones in a rollout.
            'ended by a write that sets the time alone',
            async ({ share, link, edit }) => {
                await db.execute(
                    sql`update drive_shares set revoked_at = now() where id = ${share.id}`,
                );
                await db.execute(
                    sql`update drive_links set revoked_at = now() where id in (${link.id}, ${edit.id})`,
                );
            },
        ],
    ])('keep only ids, who and when: %s', async (_how, end) => {
        const ending = await grantsOn(await folder());
        const beside = await grantsOn(await folder());
        await end(ending);
        await expectEmptied(ending);
        await expectUntouched(beside);
    });

    test('are told apart from ones that never were, and to the recipient as over', async () => {
        const grants = await grantsOn(await folder());
        await stop(grants);
        const { share, link } = grants;
        const ws = owner.workspaceId;
        expect(await drive.revokeShare(ws, share.id, owner.userId)).toBe('ended');
        expect(await drive.revokeLink(ws, link.id, owner.userId)).toBe('ended');
        expect(await drive.revokeLink(ws, randomUUID(), owner.userId)).toBeNull();
        const feed = (granteeUserId: string) =>
            drive.listShareChanges({ shareId: share.id, granteeUserId });
        expect((await feed(guest.userId)).status).toBe('revoked');
        expect((await feed(owner.userId)).status).toBe('not-found');
    });

    test('take no key again: a late write leaves them empty, and neither can be brought back', async () => {
        const grants = await grantsOn(await folder());
        await stop(grants);
        const { share, link, edit } = grants;
        // An older server's key change re-seals a link by its id, ended or not.
        await db
            .update(driveLinks)
            .set({
                keyEpoch: 9,
                linkEnvelope: randomBytes(72),
                secretEnvelope: randomBytes(104),
                noteEnvelope: randomBytes(442),
                useCount: sql`${driveLinks.useCount} + 1`,
            })
            .where(inArray(driveLinks.id, [link.id, edit.id]));
        await db
            .update(driveShares)
            .set({ keyEpoch: 9, shareEnvelope: randomBytes(4565) })
            .where(eq(driveShares.id, share.id));
        await expectEmptied(grants);
        await expect(
            db.update(driveShares).set({ revokedAt: null }).where(eq(driveShares.id, share.id)),
        ).rejects.toMatchObject({ cause: { constraint: 'drive_shares_envelopes_valid' } });
        await expect(
            db.update(driveLinks).set({ revokedAt: null }).where(eq(driveLinks.id, link.id)),
        ).rejects.toMatchObject({ cause: { constraint: 'drive_links_valid' } });
    });

    test('a link past its end date has not ended: it keeps what its maker needs to extend it', async () => {
        const grants = await grantsOn(await folder());
        const past = new Date(Date.now() - 60_000);
        await db
            .update(driveLinks)
            .set({ expiresAt: past })
            .where(eq(driveLinks.id, grants.link.id));
        await expectUntouched({ ...grants, link: { ...grants.link, expiresAt: past } });
    });
});

test('the migration empties what ended before it and leaves the rest', async () => {
    // Every migration that writes what ending clears, in order.
    const statementsOf = (which: RegExp) =>
        readdirSync(new URL('../drizzle/', import.meta.url))
            .filter((name) => which.test(name))
            .sort()
            .flatMap((name) =>
                readFileSync(new URL(`../drizzle/${name}/migration.sql`, import.meta.url), 'utf8')
                    .split('--> statement-breakpoint')
                    .map((statement) => statement.trim())
                    .filter(Boolean),
            );
    const statements = [
        ...statementsOf(/^\d{14}_(ended_grants|link_note|former_sealers|edit_links)$/),
        // What one of their tables got since, for the tests after this one.
        ...statementsOf(/_statements_v2$/).filter((statement) =>
            statement.startsWith('ALTER TABLE "drive_former_sealers"'),
        ),
        ...statementsOf(/_former_writers$/).filter((statement) =>
            statement.startsWith('CREATE TRIGGER "drive_former_sealers_'),
        ),
    ];
    const ended = { ...(await grantsOn(await folder())), edit: null };
    const live = { ...(await grantsOn(await folder())), edit: null };
    // There was no edit link before the last of them.
    await db.delete(driveLinks).where(eq(driveLinks.role, 'editor'));
    const at = new Date('2026-12-20T09:00:00Z');
    // An item a link brought is marked when somebody makes a share of it, never when one is cleared.
    await db
        .update(driveNodes)
        .set({ createdLink: randomUUID() })
        .where(eq(driveNodes.id, ended.node.id));
    /* What feeds, notices and mail go by. */
    const heard = async () => ({
        items: await db.select().from(driveNodes).orderBy(driveNodes.id),
        drives: await db.select().from(workspaces).orderBy(workspaces.id),
        notices: await db.select().from(notificationEvents),
    });
    const before = await heard();
    await db.transaction(async (tx) => {
        // The tables as they were: no triggers, the token never null, and ended rows held to the
        // same lengths as live ones.
        for (const undo of [
            'drop trigger drive_shares_end on drive_shares',
            'drop trigger drive_links_end on drive_links',
            'drop function drive_shares_end',
            'drop function drive_links_end',
            'alter table drive_shares drop constraint drive_shares_ended_empty',
            'alter table drive_shares drop column former_sealer_id',
            'drop table drive_former_sealers',
            // Its two checks go with it.
            'alter table drive_links drop column note_envelope',
            'alter table drive_links alter column token_hash set not null',
            'drop table drive_link_generations',
            'drop index drive_links_edit_ends_idx',
            ...[
                'generation',
                'writer_record',
                'writer_record_key_version',
                'space_limit',
                'choice',
                'choice_since',
            ].map((column) => `alter table drive_links drop column ${column}`),
        ])
            await tx.execute(sql.raw(undo));
        await tx
            .update(driveShares)
            .set({ revokedAt: at })
            .where(eq(driveShares.id, ended.share.id));
        await tx.update(driveLinks).set({ revokedAt: at }).where(eq(driveLinks.id, ended.link.id));
        for (const statement of statements) await tx.execute(sql.raw(statement));
    });
    // When they were made goes too: what a report asks it for came later.
    await expectEmptied(ended, at);
    expect((await shareRow(ended.share.id)).revokedAt).toEqual(at);
    expect((await linkRow(ended.link.id)).revokedAt).toEqual(at);
    // Some of its fields went with the columns above.
    await expectUntouched({
        ...live,
        share: { ...live.share, formerSealerId: null },
        link: { ...live.link, noteEnvelope: null, choice: null, choiceSince: null },
    });
    expect(await heard()).toEqual(before);
});
