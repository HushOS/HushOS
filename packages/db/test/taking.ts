import { randomBytes, randomUUID } from 'node:crypto';
import * as links from '../src/add-links';
import * as drive from '../src/drive';
import * as sent from '../src/sent-files';
import {
    addLinkInput,
    createTestAccount,
    createTestIdentity,
    holdOwnWorkspace,
    sentFileInput,
} from './helpers';
import * as signed from './signed';

export const MB = 1n << 20n;
export type Folder = { id: string; keyEpoch: number };
export const envelopes = (keyEpoch: number, parentKeyEpoch: number) => ({
    keyEpoch,
    parentKeyEpoch,
    keyEnvelope: randomBytes(72),
    metadataEnvelope: randomBytes(100),
});

/* A drive with a folder `inbox` that links can be made to, and what is sent through one of them. */
export async function driveWithInbox() {
    const owner = await createTestAccount({ quotaBytes: 100n << 30n });
    await holdOwnWorkspace(owner);
    return { owner, ...(await inboxOf(owner)) };
}
/* The same in the drive of an account that holds its key. */
export async function inboxOf({ workspaceId, userId }: { workspaceId: string; userId: string }) {
    await createTestIdentity(userId);
    const epoch = async () => (await drive.allocateKeyEpochs(workspaceId, 1))!.from;
    const root = await signed.createRoot({
        workspaceId,
        userId,
        id: randomUUID(),
        envelopes: envelopes(await epoch(), 1),
    });
    if (root.status !== 'created') throw new Error(root.status);
    const top: Folder = root.root;
    async function folder(parent: Folder): Promise<Folder> {
        const made = await signed.createFolders({
            workspaceId,
            userId,
            folders: [
                {
                    id: randomUUID(),
                    parentId: parent.id,
                    envelopes: envelopes(await epoch(), parent.keyEpoch),
                },
            ],
        });
        if (made.status !== 'created') throw new Error(made.status);
        return made.nodes[0]!;
    }
    const inbox = await folder(top);
    async function link(over: Partial<links.CreateAddLink> = {}) {
        const given = addLinkInput({ workspaceId, nodeId: inbox.id, makerUserId: userId }, over);
        const made = await links.createAddLink(given);
        if (made.status !== 'ok') throw new Error(made.status);
        return given;
    }
    async function waiting(on: links.CreateAddLink, size = MB) {
        const input = sentFileInput(on, { size });
        const begun = await sent.beginSentFile(input);
        if (begun.status !== 'ok') throw new Error(begun.status);
        const started = await sent.startReceiving(
            input.visit,
            input.id,
            input.object.id,
            input.box,
        );
        if (started.status !== 'ok') throw new Error(started.status);
        const { status } = await sent.finishReceiving(started.row, size);
        if (status !== 'received') throw new Error(status);
        return input;
    }
    /* What a device asks for one: into `into`, as it sees that folder and who may open it. */
    async function asked(file: sent.BeginSentFile, into: Folder = inbox) {
        const audience = await drive.audienceOf(workspaceId, into.id);
        return {
            workspaceId,
            userId,
            linkId: file.visit.linkId,
            sentId: file.id,
            objectId: file.object.id,
            audience: drive.audienceDigest(audience ?? []),
            node: {
                id: randomUUID(),
                parentId: into.id,
                envelopes: envelopes(await epoch(), into.keyEpoch),
            },
            version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
        };
    }
    async function takenIn(file: sent.BeginSentFile, into?: Folder) {
        const result = await signed.takeIn(await asked(file, into));
        if (result.status !== 'ok') throw new Error(result.status);
        return result.node;
    }
    const storage = async () => {
        const { used, reserved } = (await drive.getStorage(workspaceId))!;
        return { used, reserved };
    };
    return { top, inbox, epoch, folder, link, waiting, asked, takenIn, storage };
}
