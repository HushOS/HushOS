import { takeInRepository, waitingRepository, type RequestHalves } from '@hushos/db';
import type {
    AddressView,
    ClosedInput,
    SignatureHalves,
    TakeInInput,
    WaitingFilesView,
    WaitingFileView,
    WaitingLinkView,
} from './api';
import { DOWNLOAD_URL_TTL_SECONDS } from './protocol';
import { addressesOf, untilFull } from './addresses';
import {
    anyVersionEnvelope,
    audienceChanged,
    b64,
    badSignature,
    changeNumber,
    decodeEnvelope,
    DriveError,
    envelopes,
    forbidden,
    frozen,
    inTurn,
    keyEnvelope,
    givenKeyName,
    nodeView,
    notFound,
    notYours,
    parentTrashed,
    requestHalves,
    requireMadeFor,
    requireMember,
    requireUploadBatch,
    rootView,
    rotating,
    signature,
    stale,
    tooDeep,
    tried,
    unavailable,
    type Unproven,
    uploadRefused,
} from './server';

/*
 * What was sent through a link, for whoever holds the drive (docs/editable-links-design.md 3 and 19): what
 * waits, taking it in, saying that it was read back, and deleting it instead. The server can open none of it. It moves
 * no bytes and takes the device's word for nothing but what is inside: who asks, where it goes and
 * under which keys are asked again as each file goes in (@hushos/db, take-in.ts).
 */

type ServedWaiting = Omit<WaitingFilesView, 'files'> & {
    files: (Omit<WaitingFileView, 'url'> & AddressView)[];
};
/* What waits for this account, in every drive, a page at a time; `everyone` as WaitingFilesView says. */
export async function waitingFiles(
    userId: string,
    after?: string,
    { everyone = false, hashes = false } = {},
): Promise<ServedWaiting> {
    const found = await takeInRepository.listWaitingFiles(userId, after, everyone);
    // The page ends where its lists would be too much, so none is left out for that.
    const rows = hashes ? await untilFull(found.rows) : found.rows;
    const more = found.more || rows.length < found.rows.length;
    const { addresses, urlExpiresAt } = await addressesOf(rows, DOWNLOAD_URL_TTL_SECONDS, {
        hashes,
    });
    const links = new Map(
        rows.map((row) => [
            row.linkId,
            {
                id: row.linkId,
                workspaceId: row.workspaceId,
                nodeId: row.nodeId,
                ...(everyone ? { madeById: row.makerUserId ?? row.linkId } : {}),
                ...(row.record && {
                    generation: row.record.generation,
                    record: b64(row.record.makerRecord),
                }),
                ended: row.endedAt !== null,
                path: row.path,
                trashed: row.trashed,
            },
        ]),
    );
    const files = rows.map((row, at) => ({
        id: row.id,
        linkId: row.linkId,
        objectId: row.objectId,
        keyEnvelope: b64(row.keyEnvelope),
        body: b64(row.body),
        contentSuite: row.contentSuite,
        ...rootView(row.contentRoot),
        chunkSize: row.chunkSize,
        chunkCount: row.chunkCount,
        contentNonce: b64(row.contentNonce),
        ciphertextSize: row.ciphertextSize.toString(),
        receivedAt: row.receivedAt.toISOString(),
        ...(row.takenNodeId && row.takenVersionId && row.takenSeq !== null
            ? {
                  taken: {
                      nodeId: row.takenNodeId,
                      versionId: row.takenVersionId,
                      takenSeq: row.takenSeq,
                  },
              }
            : {}),
        ...addresses[at]!,
        urlExpiresAt,
    }));
    return { links: [...links.values()], files, after: more ? rows.at(-1)!.objectId : null };
}

/* How many wait, by link: DriveApi's `waitingCounts`. */
export async function waitingCounts(
    userId: string,
    trash?: { workspaceId: string; upTo?: string },
): Promise<{ links: WaitingLinkView[] }> {
    const which = trash && { workspaceId: trash.workspaceId, upTo: changeNumber(trash.upTo) };
    return { links: await waitingRepository.waitingCounts(userId, which) };
}

type Arriving = Unproven<Omit<TakeInInput, 'node'>, 'versionIdSeed'> & {
    node: Unproven<TakeInInput['node'], 'idSeed'>;
};
/*
 * Up to MAX_UPLOAD_BATCH at once, each in a transaction of its own: one refused stops none beside it.
 * Answers as TakenInView (api.ts) says. `readBack`: in a family's folder each is kept, as sent, until a
 * device has read the file back (closeTaken).
 */
export async function takeIn(
    userId: string,
    workspaceId: string,
    files: Arriving[],
    sent?: SignatureHalves,
    readBack = false,
) {
    // A drop's id is its sender's choice, and one's own only within its link.
    const ids = files.map((file) => `${file.linkId}:${file.id}`);
    await requireUploadBatch('take-in', userId, workspaceId, ids);
    const halves = requestHalves(sent);
    const results = await inTurn(files, (file) =>
        tried(() => takeInOne(userId, workspaceId, file, readBack, halves)),
    );
    return {
        results: results.map((result, at) =>
            'error' in result ? uploadRefused(files[at]!.id, result.error) : result.value,
        ),
    };
}

async function takeInOne(
    userId: string,
    workspaceId: string,
    { id, linkId, node, ...file }: Arriving,
    readBack: boolean,
    halves?: RequestHalves,
) {
    requireMadeFor(workspaceId, [
        { kind: 'node', id: node.id, seed: node.idSeed },
        { kind: 'version', id: file.versionId, seed: file.versionIdSeed },
    ]);
    const result = await takeInRepository.takeInSentFile({
        workspaceId,
        userId,
        linkId,
        sentId: id,
        audience: decodeEnvelope(file.audience, 32),
        node: { id: node.id, parentId: node.parentId, envelopes: envelopes(node) },
        version: {
            id: file.versionId,
            contentKeyEnvelope: anyVersionEnvelope(file.contentKeyEnvelope),
            keyId: givenKeyName(file),
            signature: signature(file.versionSignature),
        },
        halves,
        readBack,
        mends: file.mends === undefined ? undefined : keyEnvelope(file.mends),
    });
    switch (result.status) {
        case 'ok':
        case 'taken':
            return {
                id,
                status: 'taken' as const,
                node: nodeView(result.node),
                ...(result.takenSeq === null ? {} : { takenSeq: result.takenSeq }),
            };
        case 'gone':
            return { id, status: 'gone' as const };
        case 'forbidden':
            throw forbidden(
                'Only whoever made the link, or a family manager, can choose another folder.',
            );
        case 'changed':
            throw new DriveError('conflict', 'This file has changed since.', 409);
        case 'not-found':
            throw notFound();
        case 'parent-trashed':
            throw parentTrashed();
        case 'rotating':
            throw rotating();
        case 'frozen':
            throw frozen();
        case 'too-deep':
            throw tooDeep();
        case 'stale':
            throw stale();
        case 'audience-changed':
            throw audienceChanged(result.audience);
        case 'bad-signature':
            throw badSignature();
        case 'unavailable':
            throw unavailable();
        case 'invalid':
            throw new DriveError('invalid', 'The envelope does not match how this file is stored.');
        case 'conflict':
            throw new DriveError('conflict', 'An item with this id already exists.', 409);
    }
}

/* These were read back and open: what was sent of them goes. One that has gone, or isn't what was read, is no matter. */
export async function closeTaken(userId: string, workspaceId: string, files: ClosedInput[]) {
    await requireMember(userId, workspaceId);
    return { closed: await takeInRepository.closeTaken(userId, workspaceId, files) };
}

/* Deletes one that waits, for good. One that is gone already is deleted as asked. */
export async function deleteWaiting(
    userId: string,
    workspaceId: string,
    at: { linkId: string; id: string },
) {
    await requireMember(userId, workspaceId);
    const what = await takeInRepository.deleteWaitingFile(userId, { workspaceId, ...at });
    if (what === 'forbidden') throw notYours();
    return { deleted: what === 'deleted' };
}
