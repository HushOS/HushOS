import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import {
    ADD_LINKS_DOCUMENT,
    createAddLink,
    listAddLinks,
    type CreateAddLink,
    type LinksDocument,
} from '../src/add-links';
import { db } from '../src/client';
import * as drive from '../src/drive';
import {
    driveAddLinks,
    groupDepartures,
    groupHolds,
    groupMemberships,
    workspaceDocuments,
    workspaceKeys,
    workspaces,
    type GroupRole,
} from '../src/schema';
import {
    beginSentFile,
    finishReceiving,
    startReceiving,
    type BeginSentFile,
} from '../src/sent-files';
import { addLinkInput, createTestAccount, createTestIdentity, sentFileInput } from './helpers';
import { selfGrant, type Family } from './sharing-family';
import * as signed from './signed';

/* Links that let people add files to a family's folder, as its members' devices make and use them. */

type Who = { userId: string };
export type Given = Pick<CreateAddLink, 'id' | 'workspaceId' | 'tokenHash'>;

export const documentVersion = async (workspaceId: string) => {
    const [row] = await db
        .select({ version: workspaceDocuments.version })
        .from(workspaceDocuments)
        .where(
            and(
                eq(workspaceDocuments.workspaceId, workspaceId),
                eq(workspaceDocuments.kind, ADD_LINKS_DOCUMENT),
            ),
        );
    return row?.version ?? 0;
};
export const linksDocument = (over: number): LinksDocument => ({
    version: over,
    envelope: randomBytes(1064),
    keyVersion: 1,
    limits: { kinds: 8, bytes: 1 << 20 },
});

export function linksOf(f: Family) {
    const given = async (who: Who, over: Partial<CreateAddLink> = {}) =>
        addLinkInput(
            { workspaceId: f.areaId, nodeId: f.root.id, makerUserId: who.userId },
            { document: linksDocument(await documentVersion(f.areaId)), ...over },
        );
    async function made(who: Who, over?: Partial<CreateAddLink>) {
        const input = await given(who, over);
        const result = await createAddLink(input);
        if (result.status !== 'ok') throw new Error(result.status);
        return input;
    }
    /* A file on its way through one, its parts all there and the store at work. */
    async function sending(on: Given, over: Parameters<typeof sentFileInput>[1] = {}) {
        const input = sentFileInput(on, over);
        const begun = await beginSentFile(input);
        if (begun.status !== 'ok') throw new Error(begun.status);
        const started = await startReceiving(input.visit, input.id, input.object.id, input.box);
        if (started.status !== 'ok') throw new Error(started.status);
        return {
            input,
            finish: () => finishReceiving(started.row, started.row.ciphertextSize),
        };
    }
    async function sent(on: Given, over?: Parameters<typeof sentFileInput>[1]) {
        const { input, finish } = await sending(on, over);
        const { status } = await finish();
        if (status !== 'received') throw new Error(status);
        return input;
    }
    /* What `who`'s device asks to take one in, into the link's folder unless said. */
    const asked = async (
        who: Who,
        file: BeginSentFile,
        into: { id: string; keyEpoch: number } = f.root,
    ) => ({
        workspaceId: f.areaId,
        userId: who.userId,
        linkId: file.visit.linkId,
        sentId: file.id,
        objectId: file.object.id,
        audience: drive.audienceDigest([`family:${f.groupId}`]),
        node: {
            id: randomUUID(),
            parentId: into.id,
            envelopes: {
                keyEpoch: (await drive.allocateKeyEpochs(f.areaId, 1))!.from,
                parentKeyEpoch: into.keyEpoch,
                keyEnvelope: randomBytes(72),
                metadataEnvelope: randomBytes(100),
            },
        },
        version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
    });
    async function takenIn(who: Who, file: BeginSentFile, readBack = false) {
        const input = await asked(who, file);
        const result = await signed.takeIn({ ...input, readBack });
        if (result.status !== 'ok') throw new Error(result.status);
        return { input, node: result.node, read: readBack ? readOf(file, result) : null };
    }
    /* What a device says once it has read back the file it was told of. */
    const readOf = (file: BeginSentFile, told: { takenSeq: number | null }) => ({
        linkId: file.visit.linkId,
        id: file.id,
        objectId: file.object.id,
        takenSeq: told.takenSeq!,
    });
    const seenBy = async (who: Who, id: string) =>
        (await listAddLinks(f.areaId, f.root.id, who.userId)).find((link) => link.id === id);
    /* Another member, whom no member list names: enough for what a folder's key and membership decide. */
    async function joined(roles: GroupRole[] = []) {
        const account = await createTestAccount();
        await createTestIdentity(account.userId);
        await db.insert(groupMemberships).values({
            groupId: f.groupId,
            userId: account.userId,
            state: 'active',
            roles,
            admittedAt: new Date(),
        });
        await db
            .insert(workspaceKeys)
            .values({ ...selfGrant(), workspaceId: f.areaId, userId: account.userId });
        return account;
    }
    /* Who left is in the family again. */
    async function cameBack(who: Who) {
        const { groupId } = f;
        await db.delete(groupDepartures).where(eq(groupDepartures.groupId, groupId));
        await db
            .update(groupMemberships)
            .set({ state: 'active', leftAt: null })
            .where(
                and(eq(groupMemberships.groupId, groupId), eq(groupMemberships.userId, who.userId)),
            );
        await db
            .insert(workspaceKeys)
            .values({ ...selfGrant(), workspaceId: f.areaId, userId: who.userId });
    }
    const paused = (who: Who, by: Who = f.creator) =>
        db.insert(groupHolds).values({
            groupId: f.groupId,
            userId: who.userId,
            heldBy: by.userId,
            expiresAt: new Date(Date.now() + 60_000),
        });
    /* The folder has the new keys that somebody's going made due. */
    const newKeys = () =>
        db.update(workspaces).set({ rotationDueAt: null }).where(eq(workspaces.id, f.areaId));
    const row = async (id: string) =>
        (await db.select().from(driveAddLinks).where(eq(driveAddLinks.id, id)))[0]!;
    return {
        given,
        made,
        sending,
        sent,
        asked,
        takenIn,
        readOf,
        seenBy,
        joined,
        cameBack,
        paused,
        newKeys,
        row,
    };
}
