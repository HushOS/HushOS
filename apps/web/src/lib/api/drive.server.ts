import '@/lib/server-only';
import { storageEnv } from '@hushos/env/storage';
import { log as serverLog } from '@hushos/logging';
import { Elysia, t } from 'elysia';
import * as auth from '@hushos/auth/server';
import { SIZES } from '@hushos/crypto/sizes';
import {
    LINK_TOKEN_HEADER,
    MAX_BATCH_PARTS,
    MAX_HALVES_ASKED,
    MAX_KEPT_CONFIRM,
    MAX_PART_URLS_PER_REQUEST,
    MAX_SIGNATURE_BATCHES,
    MAX_UPLOAD_BATCH,
} from '@hushos/drive/protocol';
import * as drive from '@hushos/drive/server';
import * as groups from '@hushos/groups/server';
import {
    anyVersionEnvelopeSchema,
    askedForHashes,
    cursorSchema,
    describeFailure,
    documentEnvelopeSchema,
    documentKindSchema,
    epochSchema,
    guards,
    halvesSchema,
    idSeedSchema,
    audienceSchema,
    batchNodeSchema,
    bytesSchema,
    completedNameSchema,
    copiesCheckSchema,
    moveOutCheckSchema,
    keptConfirmationsSchema,
    replacedConfirmationsSchema,
    lookSchema,
    keyEnvelopeSchema,
    linkHeadersSchema,
    linkSaltSchema,
    linkSecretSchema,
    linkSpaceSchema,
    linkTokenSchema,
    metadataEnvelopeSchema,
    frozenBatchSchema,
    madeBatchSchema,
    nodeBatchSchema,
    nodeEnvelopesSchema,
    hashedPartSchema,
    partSchema,
    uploadAttachSchema,
    uploadBatchSize,
    beginFieldsSchema,
    batchFieldsSchema,
    reportFieldsSchema,
    requestAddress,
    requestIp,
    requireClient,
    keyNameSchema,
    linkRolesQuery,
    pastKeysQuery,
    rotatedNodeSchema,
    shareEnvelopeSchema,
    shareRecordSchema,
    recordSignatureSchema,
    trashCursorSchema,
    uploadNodeSchema,
    uuidSchema,
    waitingSchema,
} from '@/lib/api/shared.server';
import {
    abortedUploadResponse,
    beginUploadResponse,
    begunUploadsResponse,
    landedUploadsResponse,
    capabilitiesResponse,
    changesResponse,
    completedUploadResponse,
    copyRemovedResponse,
    discardedResponse,
    documentResponse,
    downloadUrlResponse,
    drainResponse,
    versionsDiscardedResponse,
    epochsResponse,
    rekeysDueResponse,
    workspaceGrantsResponse,
    fileReportResponse,
    foldersResponse,
    copiesCheckedResponse,
    moveOutCheckedResponse,
    keptConfirmedResponse,
    replacedConfirmedResponse,
    replacedResponse,
    keptResponse,
    lookResponse,
    freezeNodesResponse,
    rotationItemsResponse,
    linkDownloadUrlResponse,
    linkListingResponse,
    linkResponse,
    listingResponse,
    nodeLinksResponse,
    nodeResponse,
    nodeSharesResponse,
    objectUrlsResponse,
    openLinkResponse,
    partAddressesResponse,
    partUrlsResponse,
    personalSpace,
    purgeBatchResponse,
    purgedResponse,
    putDocumentResponse,
    reportOperatorsResponse,
    resealedResponse,
    restoreBatchResponse,
    revokedResponse,
    rootResponse,
    rotateNodesResponse,
    rotationWorkResponse,
    shareChangesResponse,
    shareResponse,
    sharedByMeResponse,
    sharedWithMeResponse,
    sharesGivenResponse,
    sharesReceivedResponse,
    spacesResponse,
    startRotationResponse,
    storageResponse,
    trashBatchResponse,
    trashResponse,
    uploadStateResponse,
    versionsResponse,
    historyDiscardedResponse,
    historyResponse,
    recordWritersResponse,
    signatureHalvesResponse,
    workspaceResponse,
} from '@/lib/api/drive-responses.server';

/*
 * The person is told by mail and on their devices, within the same limits (asked now, while the
 * request's log is open), so sharing and unsharing in a loop cannot spend their devices' push
 * budget. A mail or push problem is the operator's, not the sharer's.
 */
async function noticeShare(
    user: { id: string },
    body: { granteeUserId: string; role: 'viewer' | 'editor' },
    result: { share: { id: string } },
    log: { set: (fields: { share: { notify: 'limited' } }) => void },
) {
    if (await auth.shareNoticeAllowed(user.id, body.granteeUserId)) {
        auth.afterReply(
            auth.notifyShare(user.id, body.granteeUserId, body.role),
            (error: unknown) =>
                // After the response: the request's log is closed, so the server's.
                // The class and code only: a mail error's message often names the recipient.
                serverLog.error({
                    message: 'Share notification failed.',
                    share: { failure: describeFailure(error) },
                }),
        );
        // The device names the sender from its own pins and the item from the
        // share's keys. Off with the grantee's Shared toggle.
        auth.afterReply(
            auth.notify(body.granteeUserId, 'shared', {
                granterUserId: user.id,
                shareId: result.share.id,
                role: body.role,
            }),
            (error: unknown) =>
                serverLog.error({
                    message: 'Share push failed.',
                    share: { failure: describeFailure(error) },
                }),
        );
    } else log.set({ share: { notify: 'limited' } });
}

/*
 * The item's change number as the person sharing it saw it, or moving, renaming or restoring it.
 * Shares and links will require it once the released phone apps send it: up to 1.15.0 they send
 * none. The others never do: what a write without it replaces is kept (packages/db/src/kept.ts).
 */
const seenSchema = t.Optional(t.Integer({ minimum: 1 }));
/* The items and versions whose writers are asked for. */
const writersOfSchema = t.Object({
    nodeIds: t.Array(uuidSchema, { maxItems: 64 }),
    versionIds: t.Array(uuidSchema, { maxItems: 64 }),
});
const shareBody = {
    workspaceId: uuidSchema,
    changeSeq: seenSchema,
    granteeUserId: uuidSchema,
    role: t.Union([t.Literal('viewer'), t.Literal('editor')]),
    keyEpoch: epochSchema,
    shareEnvelope: shareEnvelopeSchema,
    /* In a family folder, the record its maker signed (docs/family-sharing-design.md 2). */
    record: t.Optional(t.Nullable(shareRecordSchema)),
};
const linkBody = {
    workspaceId: uuidSchema,
    changeSeq: seenSchema,
    linkId: uuidSchema,
    linkIdSeed: idSeedSchema,
    token: linkTokenSchema,
    keyEpoch: epochSchema,
    linkEnvelope: keyEnvelopeSchema,
    linkSalt: linkSaltSchema,
    secretEnvelope: linkSecretSchema,
    hasPassword: t.Boolean(),
    expiresAt: t.Union([t.String({ format: 'date-time' }), t.Null()]),
    record: t.Optional(t.Nullable(shareRecordSchema)),
};

/* Drive: workspaces, nodes, uploads, versions, shares, links, reports and spaces (/api/drive). */
export const driveApi = new Elysia()
    .use(guards)
    .get('/drive/capabilities', { response: { 200: capabilitiesResponse } }, ({ request, set }) => {
        requireClient(request);
        set.headers['Cache-Control'] = 'public, max-age=300';
        return drive.capabilities();
    })
    /*
     * The visitor's surface: no session, the token in the x-link-token header names
     * the link (never the path, which reverse proxies log), bounded per address and
     * token. The paths that carried the token answer 410 so an old client says why.
     */
    .get(
        '/drive/links/open',
        { headers: linkHeadersSchema, response: { 200: openLinkResponse } },
        ({ request, headers }) => {
            requireClient(request);
            return drive.openLink(headers[LINK_TOKEN_HEADER], requestAddress(request));
        },
    )
    .get(
        '/drive/links/nodes/:nodeId/children',
        {
            headers: linkHeadersSchema,
            params: t.Object({ nodeId: uuidSchema }),
            query: t.Object({ after: cursorSchema }),
            response: { 200: linkListingResponse },
        },
        ({ request, headers, params, query }) => {
            requireClient(request);
            return drive.linkChildren(
                headers[LINK_TOKEN_HEADER],
                requestAddress(request),
                params.nodeId,
                query.after,
            );
        },
    )
    .get(
        '/drive/links/versions/:versionId/url',
        {
            headers: linkHeadersSchema,
            params: t.Object({ versionId: uuidSchema }),
            query: t.Object({ hashes: askedForHashes }),
            response: { 200: linkDownloadUrlResponse },
        },
        ({ request, headers, params, query }) => {
            requireClient(request);
            return drive.linkDownloadUrl(
                headers[LINK_TOKEN_HEADER],
                requestAddress(request),
                params.versionId,
                query.hashes === '1',
            );
        },
    )
    .post(
        '/drive/links/versions/urls',
        {
            headers: linkHeadersSchema,
            body: t.Object({
                versionIds: t.Array(uuidSchema, { minItems: 1, maxItems: 100 }),
                hashes: t.Optional(t.Boolean()),
            }),
            response: { 200: objectUrlsResponse },
        },
        ({ request, headers, body }) => {
            requireClient(request);
            return drive.linkDownloadUrls(
                headers[LINK_TOKEN_HEADER],
                requestAddress(request),
                body.versionIds,
                body.hashes,
            );
        },
    )
    .get(
        '/drive/links/thumbnails',
        {
            headers: linkHeadersSchema,
            query: t.Object({ versions: t.String({ minLength: 36, maxLength: 3700 }) }),
            response: { 200: objectUrlsResponse },
        },
        ({ request, headers, query }) => {
            requireClient(request);
            return drive.linkThumbnailUrls(
                headers[LINK_TOKEN_HEADER],
                requestAddress(request),
                query.versions.split(',').filter((id) => /^[0-9a-f-]{36}$/i.test(id)),
            );
        },
    )
    .get('/drive/links/:id/open', () => drive.linkPathRetired())
    .get('/drive/links/:id/nodes/:nodeId/children', () => drive.linkPathRetired())
    .get('/drive/links/:id/versions/:versionId/url', () => drive.linkPathRetired())
    .post('/drive/links/:id/versions/urls', () => drive.linkPathRetired())
    .get('/drive/links/:id/thumbnails', () => drive.linkPathRetired())
    // Reports: anyone who can see a node through a link or a share may file one, session or not.
    .get(
        '/drive/reports/operators',
        { response: { 200: reportOperatorsResponse } },
        ({ request }) => {
            requireClient(request);
            return drive.reportOperators();
        },
    )
    .post(
        '/drive/reports',
        {
            mutation: true,
            body: t.Object({
                ...reportFieldsSchema,
                workspaceId: uuidSchema,
                nodeId: uuidSchema,
                keyEpoch: epochSchema,
                via: t.Union([
                    t.Object({ link: linkTokenSchema }),
                    t.Object({ share: t.Literal(true) }),
                ]),
            }),
            response: { 200: fileReportResponse },
        },
        async ({ request, sessionToken, body }) => {
            requireClient(request);
            const user = await auth.getSessionUser(sessionToken);
            return drive.fileReport(
                {
                    userId: user?.id ?? null,
                    address: requestIp(request),
                    network: requestAddress(request),
                },
                body,
            );
        },
    )
    .guard({ mutation: true, client: true, session: 'drive' }, (app) =>
        app
            .get('/drive/workspace', { response: { 200: workspaceResponse } }, async ({ user }) =>
                drive.getWorkspace(user.id),
            )
            .post(
                '/drive/workspaces/:id/epochs',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ count: t.Integer({ minimum: 1, maximum: 10_000 }) }),
                    response: { 200: epochsResponse },
                },
                async ({ user, params, body }) =>
                    drive.allocateEpochs(user.id, params.id, body.count),
            )
            .get(
                '/drive/workspaces/:id/rekeys',
                { params: t.Object({ id: uuidSchema }), response: { 200: rekeysDueResponse } },
                async ({ user, params }) => drive.rekeysDue(user.id, params.id),
            )
            .get(
                '/drive/workspaces/:id/grants',
                {
                    params: t.Object({ id: uuidSchema }),
                    response: { 200: workspaceGrantsResponse },
                },
                async ({ user, params }) => drive.workspaceGrants(user.id, params.id),
            )
            // The lattice halves of signatures this account read, up to 64 at a time.
            .post(
                '/drive/workspaces/:id/signature-halves',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        ids: t.Array(bytesSchema(32), {
                            minItems: 1,
                            maxItems: MAX_HALVES_ASKED,
                        }),
                    }),
                    response: { 200: signatureHalvesResponse },
                },
                async ({ user, params, body }) =>
                    drive.signatureHalves(user.id, params.id, body.ids),
            )
            // Whom records this account can open name, up to 64 records at a time: everybody but this account, and
            // below only those whose account is gone.
            .post(
                '/drive/workspaces/:id/writers',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: writersOfSchema,
                    response: { 200: recordWritersResponse },
                },
                async ({ user, params, body }) =>
                    drive.recordWriters(
                        user.id,
                        params.id,
                        body,
                        storageEnv.DRIVE_PAST_KEYS_ENABLED,
                    ),
            )
            .post(
                '/drive/workspaces/:id/former-writers',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: writersOfSchema,
                    response: { 200: recordWritersResponse },
                },
                async ({ user, params, body }) =>
                    drive.formerWriters(
                        user.id,
                        params.id,
                        body,
                        storageEnv.DRIVE_PAST_KEYS_ENABLED,
                    ),
            )
            .post(
                '/drive/workspaces/:id/root',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        id: uuidSchema,
                        idSeed: idSeedSchema,
                        ...nodeEnvelopesSchema,
                        halves: halvesSchema(1),
                    }),
                    response: { 200: rootResponse },
                },
                async ({ user, params, body }) => drive.createRoot(user.id, params.id, body),
            )
            .get(
                '/drive/nodes/:id/children',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({ workspaceId: uuidSchema, after: cursorSchema }),
                    response: { 200: listingResponse },
                },
                async ({ user, params, query }) =>
                    drive.listChildren(user.id, query.workspaceId, params.id, query.after),
            )
            .post(
                '/drive/folders',
                {
                    body: t.Object({
                        workspaceId: uuidSchema,
                        folders: t.Array(
                            t.Object({
                                id: uuidSchema,
                                idSeed: idSeedSchema,
                                parentId: uuidSchema,
                                ...nodeEnvelopesSchema,
                            }),
                            {
                                minItems: 1,
                                maxItems: 64,
                            },
                        ),
                        halves: halvesSchema(64),
                    }),
                    response: { 200: foldersResponse },
                },
                async ({ user, body }) =>
                    drive.createFolders(user.id, body.workspaceId, body.folders, body.halves),
            )
            .post(
                '/drive/nodes/:id/metadata',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        metadataVersion: epochSchema,
                        keyEpoch: epochSchema,
                        metadataEnvelope: metadataEnvelopeSchema,
                        metadataSignature: recordSignatureSchema,
                        halves: halvesSchema(1),
                        changeSeq: seenSchema,
                        // Leaves the changed date alone. Refused from anyone who is not a member.
                        quiet: t.Optional(t.Boolean()),
                    }),
                    response: { 200: nodeResponse },
                },
                async ({ user, params, body }) =>
                    drive.renameNode(user.id, body.workspaceId, params.id, body),
            )
            .post(
                '/drive/nodes/:id/parent',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        parentId: uuidSchema,
                        parentKeyEpoch: epochSchema,
                        keyEnvelope: keyEnvelopeSchema,
                        // The node key epoch the envelope wraps. Required once the released phone
                        // apps send it: up to 1.15.0 they send none.
                        keyEpoch: t.Optional(epochSchema),
                        // Refused from anyone who is not a member, here and in a rename.
                        changeSeq: seenSchema,
                        sameKey: t.Optional(t.Boolean()),
                    }),
                    response: { 200: nodeResponse },
                },
                async ({ user, params, body }) =>
                    drive.moveNode(user.id, body.workspaceId, params.id, body),
            )
            .post(
                '/drive/nodes/:id/trash',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ workspaceId: uuidSchema }),
                    response: { 200: nodeResponse },
                },
                async ({ user, params, body }) =>
                    drive.trashNode(user.id, body.workspaceId, params.id),
            )
            .post(
                '/drive/nodes/:id/restore',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        toRoot: t.Optional(
                            t.Object({
                                parentKeyEpoch: epochSchema,
                                keyEnvelope: keyEnvelopeSchema,
                                // As the move's, and required when the move's is.
                                keyEpoch: t.Optional(epochSchema),
                                changeSeq: seenSchema,
                                sameKey: t.Optional(t.Boolean()),
                            }),
                        ),
                    }),
                    response: { 200: nodeResponse },
                },
                async ({ user, params, body }) =>
                    drive.restoreNode(user.id, body.workspaceId, params.id, body.toRoot),
            )
            // A selection to the trash, or back in place, in one request: per-item results, in order.
            .post(
                '/drive/workspaces/:id/trash-batch',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ nodeIds: nodeBatchSchema }),
                    response: { 200: trashBatchResponse },
                },
                async ({ user, params, body }) =>
                    drive.trashNodes(user.id, params.id, body.nodeIds),
            )
            .post(
                '/drive/workspaces/:id/restore-batch',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ nodeIds: nodeBatchSchema }),
                    response: { 200: restoreBatchResponse },
                },
                async ({ user, params, body }) =>
                    drive.restoreNodes(user.id, params.id, body.nodeIds),
            )
            // Delete forever for a selection in the Trash: per-item results, in order. `made`: a
            // clean-up's, each only while it is still what was made; `frozen`: one, only while it is
            // still set aside in a key change (packages/drive/src/api.ts).
            .post(
                '/drive/workspaces/:id/purge-batch',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Union([
                        t.Object({ made: madeBatchSchema }),
                        t.Object({ frozen: frozenBatchSchema, waiting: waitingSchema }),
                        t.Object({ nodeIds: nodeBatchSchema, waiting: waitingSchema }),
                    ]),
                    response: { 200: purgeBatchResponse },
                },
                async ({ user, params, body }) => {
                    if ('nodeIds' in body)
                        return drive.purgeNodes(user.id, params.id, body.nodeIds, {
                            waiting: body.waiting,
                        });
                    if ('frozen' in body) {
                        const [item] = body.frozen;
                        return drive.purgeNodes(user.id, params.id, [item!.id], {
                            frozen: item!.changeSeq,
                            waiting: body.waiting,
                        });
                    }
                    return drive.purgeNodes(
                        user.id,
                        params.id,
                        body.made.map((item) => item.id),
                        { made: body.made },
                    );
                },
            )
            .post(
                '/drive/uploads',
                {
                    body: t.Object({
                        workspaceId: uuidSchema,
                        node: uploadNodeSchema,
                        ...beginFieldsSchema,
                        halves: halvesSchema(2),
                        moveOf: t.Optional(
                            t.Object({
                                workspaceId: uuidSchema,
                                nodeId: uuidSchema,
                                versionId: uuidSchema,
                                changeSeq: t.Optional(t.Integer({ minimum: 1 })),
                            }),
                        ),
                    }),
                    response: { 200: beginUploadResponse },
                },
                async ({ user, body }) => drive.beginUpload(user.id, body.workspaceId, body),
            )
            // Up to 50 uploads of a phone's backup at once, each answered for itself.
            .post(
                '/drive/uploads/begin-batch',
                {
                    body: t.Object({
                        workspaceId: uuidSchema,
                        parentId: uuidSchema,
                        audience: audienceSchema,
                        files: t.Array(
                            t.Object({ node: batchNodeSchema, ...batchFieldsSchema }),
                            uploadBatchSize,
                        ),
                        halves: halvesSchema(2 * MAX_UPLOAD_BATCH),
                    }),
                    response: { 200: begunUploadsResponse },
                },
                async ({ user, body }) => drive.beginUploads(user.id, body.workspaceId, body),
            )
            .post(
                '/drive/uploads/complete-batch',
                {
                    body: t.Object({
                        workspaceId: uuidSchema,
                        uploads: t.Array(
                            t.Object({
                                id: uuidSchema,
                                audience: audienceSchema,
                                // Left out in suite 4: the server asks the store.
                                parts: t.Optional(
                                    t.Array(partSchema, {
                                        minItems: 1,
                                        maxItems: MAX_BATCH_PARTS,
                                    }),
                                ),
                                name: t.Optional(completedNameSchema),
                            }),
                            uploadBatchSize,
                        ),
                        halves: halvesSchema(MAX_UPLOAD_BATCH),
                    }),
                    response: { 200: landedUploadsResponse },
                },
                async ({ user, body }) =>
                    drive.completeUploads(user.id, body.workspaceId, body.uploads, body.halves),
            )
            .post(
                '/drive/uploads/attach-batch',
                {
                    body: t.Object({
                        workspaceId: uuidSchema,
                        uploads: t.Array(
                            t.Object({
                                id: uuidSchema,
                                audience: audienceSchema,
                                attach: uploadAttachSchema,
                            }),
                            uploadBatchSize,
                        ),
                        halves: halvesSchema(2 * MAX_UPLOAD_BATCH),
                    }),
                    response: { 200: landedUploadsResponse },
                },
                async ({ user, body }) =>
                    drive.attachUploads(user.id, body.workspaceId, body.uploads, body.halves),
            )
            .get(
                '/drive/uploads/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({ workspaceId: uuidSchema }),
                    response: { 200: uploadStateResponse },
                },
                async ({ user, params, query }) =>
                    drive.getUploadState(user.id, query.workspaceId, params.id),
            )
            .get(
                '/drive/uploads/:id/parts',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({
                        workspaceId: uuidSchema,
                        from: t.Integer({ minimum: 1, maximum: 10_000 }),
                        count: t.Optional(t.Integer({ minimum: 1, maximum: 64 })),
                    }),
                    response: { 200: partUrlsResponse },
                },
                async ({ user, params, query }) =>
                    drive.uploadPartUrls(
                        user.id,
                        query.workspaceId,
                        params.id,
                        query.from,
                        query.count ?? 64,
                    ),
            )
            // In suite 4: addresses for parts by their hashes, and the signature with the last of them.
            .post(
                '/drive/uploads/:id/parts',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        parts: t.Array(hashedPartSchema, {
                            minItems: 1,
                            maxItems: MAX_PART_URLS_PER_REQUEST,
                        }),
                        versionSignature: t.Optional(recordSignatureSchema),
                        halves: halvesSchema(1),
                    }),
                    response: { 200: partAddressesResponse },
                },
                async ({ user, params, body }) =>
                    drive.uploadParts(user.id, body.workspaceId, params.id, body),
            )
            .post(
                '/drive/uploads/:id/complete',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        // Left out in suite 4: the server asks the store.
                        parts: t.Optional(t.Array(partSchema, { minItems: 1, maxItems: 10_000 })),
                        // The file's name record, sealed again as its upload ends (completeUpload).
                        name: t.Optional(completedNameSchema),
                        halves: halvesSchema(1),
                    }),
                    response: { 200: completedUploadResponse },
                },
                async ({ user, params, body }) =>
                    drive.completeUpload(
                        user.id,
                        body.workspaceId,
                        params.id,
                        body.parts,
                        body.name,
                        body.halves,
                    ),
            )
            .post(
                '/drive/uploads/:id/attach',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        attach: uploadAttachSchema,
                        halves: halvesSchema(2),
                    }),
                    response: { 200: completedUploadResponse },
                },
                async ({ user, params, body }) =>
                    drive.attachUpload(
                        user.id,
                        body.workspaceId,
                        params.id,
                        body.attach,
                        body.halves,
                    ),
            )
            .post(
                '/drive/uploads/:id/abort',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ workspaceId: uuidSchema }),
                    response: { 200: abortedUploadResponse },
                },
                async ({ user, params, body }) =>
                    drive.abortUpload(user.id, body.workspaceId, params.id),
            )
            .get(
                '/drive/thumbnails',
                {
                    query: t.Object({
                        workspaceId: uuidSchema,
                        versions: t.String({ minLength: 36, maxLength: 3700 }),
                    }),
                    response: { 200: objectUrlsResponse },
                },
                async ({ user, query }) =>
                    drive.thumbnailUrls(
                        user.id,
                        query.workspaceId,
                        query.versions.split(',').filter((id) => /^[0-9a-f-]{36}$/i.test(id)),
                    ),
            )
            .delete(
                '/drive/nodes/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ workspaceId: uuidSchema, waiting: waitingSchema }),
                    response: { 200: purgedResponse },
                },
                async ({ user, params, body }) =>
                    drive.purgeNode(user.id, body.workspaceId, params.id, body.waiting),
            )
            .post(
                '/drive/nodes/:id/copy',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        sourceVersionId: uuidSchema,
                        node: t.Object({
                            id: uuidSchema,
                            idSeed: idSeedSchema,
                            parentId: uuidSchema,
                            ...nodeEnvelopesSchema,
                        }),
                        versionId: uuidSchema,
                        versionIdSeed: idSeedSchema,
                        contentKeyEnvelope: anyVersionEnvelopeSchema,
                        keyId: t.Optional(keyNameSchema),
                        versionSignature: recordSignatureSchema,
                        halves: halvesSchema(2),
                    }),
                    response: { 200: nodeResponse },
                },
                async ({ user, params, body }) =>
                    drive.copyNode(user.id, body.workspaceId, params.id, body),
            )
            .get(
                '/drive/nodes/:id/versions',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({ workspaceId: uuidSchema }),
                    response: { 200: versionsResponse },
                },
                async ({ user, params, query }) =>
                    drive.listVersions(user.id, query.workspaceId, params.id),
            )
            .get(
                '/drive/nodes/:id/history',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({
                        workspaceId: uuidSchema,
                        after: t.Optional(uuidSchema),
                        // An app that keeps each past key's list from the first page that has it.
                        lists: t.Optional(t.Literal('once')),
                    }),
                    response: { 200: historyResponse },
                },
                async ({ user, params, query }) =>
                    drive.listHistory(
                        user.id,
                        query.workspaceId,
                        params.id,
                        query.after,
                        storageEnv.DRIVE_PAST_KEYS_ENABLED,
                        query.lists === 'once',
                    ),
            )
            .post(
                '/drive/versions/:id/restore',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ workspaceId: uuidSchema }),
                    response: { 200: nodeResponse },
                },
                async ({ user, params, body }) =>
                    drive.restoreVersion(user.id, body.workspaceId, params.id),
            )
            .delete(
                '/drive/versions/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    // Only while this version is the file's current one (Replace and delete the original).
                    body: t.Object({
                        workspaceId: uuidSchema,
                        whileCurrent: t.Optional(uuidSchema),
                    }),
                    response: { 200: discardedResponse },
                },
                async ({ user, params, body }) =>
                    drive.discardVersion(user.id, body.workspaceId, params.id, body.whileCurrent),
            )
            /*
             * The same delete, only while `currentId` is the file's current version (Replace and
             * delete's purge, the image editor's and a cleaned share's): 409 `stale` otherwise,
             * asked under the file's lock. A route of its own, the version in its path, so a
             * server from before answers 404 and deletes nothing, where it would have dropped a
             * body field it didn't know and deleted under whatever version is current.
             */
            .delete(
                '/drive/versions/:id/beneath/:currentId',
                {
                    params: t.Object({ id: uuidSchema, currentId: uuidSchema }),
                    body: t.Object({ workspaceId: uuidSchema }),
                    response: { 200: discardedResponse },
                },
                async ({ user, params, body }) =>
                    drive.discardVersion(user.id, body.workspaceId, params.id, params.currentId),
            )
            /*
             * Every earlier version of a file, only while `currentId` is its current one, as above, and nothing was
             * saved or restored since `/history` gave `versionChanges`: 409 `stale` otherwise. All of them or
             * none: 403 where another person saved one that whoever asks may not delete.
             */
            .delete(
                '/drive/nodes/:id/history/beneath/:currentId',
                {
                    params: t.Object({ id: uuidSchema, currentId: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        versionChanges: t.Integer({ minimum: 0 }),
                        // How many the person was asked about: 409 too where there are fewer by now.
                        versions: t.Optional(t.Integer({ minimum: 0 })),
                    }),
                    response: { 200: historyDiscardedResponse },
                },
                async ({ user, params, body }) =>
                    drive.discardHistory(
                        user.id,
                        body.workspaceId,
                        params.id,
                        params.currentId,
                        body.versionChanges,
                        body.versions,
                    ),
            )
            /*
             * A cleaned copy that wasn't shared after all, removed only while the version its maker
             * saved is the only one, it is where and as it was made (the body: its folder, and its
             * metadata's version) and nobody has it. A route of its own so that a server from
             * before answers that it has none, and the copy stays: the plain trash and purge routes
             * would take whatever someone saved over it.
             */
            .delete(
                '/drive/nodes/:id/while-only/:versionId',
                {
                    params: t.Object({ id: uuidSchema, versionId: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        parentId: uuidSchema,
                        metadataVersion: t.Integer({ minimum: 1 }),
                    }),
                    response: { 200: copyRemovedResponse },
                },
                async ({ user, params, body }) =>
                    drive.removeUnsharedCopy(
                        user.id,
                        body.workspaceId,
                        params.id,
                        params.versionId,
                        { parentId: body.parentId, metadataVersion: body.metadataVersion },
                    ),
            )
            .post(
                '/drive/nodes/:id/shares',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object(shareBody),
                    response: { 200: shareResponse },
                },
                async ({ user, params, body, log }) => {
                    const result = await drive.shareNode(
                        user.id,
                        body.workspaceId,
                        params.id,
                        body,
                    );
                    await noticeShare(user, body, result, log);
                    return result;
                },
            )
            /*
             * A share for one version of a file (a photo shared without its location and camera
             * details, docs/editing-design.md "As built: cleaned share copies"): made only while
             * that version is the file's current one and its only readable one. A path of its own,
             * the version in it, so a server from before answers 404 and grants nothing, where it
             * would have dropped a body field it didn't know and shared whatever was current.
             */
            .post(
                '/drive/nodes/:id/versions/:versionId/shares',
                {
                    params: t.Object({ id: uuidSchema, versionId: uuidSchema }),
                    body: t.Object(shareBody),
                    response: { 200: shareResponse },
                },
                async ({ user, params, body, log }) => {
                    const result = await drive.shareNode(user.id, body.workspaceId, params.id, {
                        ...body,
                        expectedVersionId: params.versionId,
                    });
                    await noticeShare(user, body, result, log);
                    return result;
                },
            )
            .get(
                '/drive/nodes/:id/shares',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({ workspaceId: uuidSchema }),
                    response: { 200: nodeSharesResponse },
                },
                async ({ user, params, query }) =>
                    drive.listNodeShares(user.id, query.workspaceId, params.id),
            )
            .put(
                '/drive/shares/:id/envelope',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        keyEpoch: epochSchema,
                        shareEnvelope: shareEnvelopeSchema,
                    }),
                    response: { 200: resealedResponse },
                },
                async ({ user, params, body }) =>
                    drive.resealShare(user.id, body.workspaceId, params.id, body),
            )
            .delete(
                '/drive/shares/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ workspaceId: uuidSchema }),
                    response: { 200: revokedResponse },
                },
                async ({ user, params, body }) =>
                    drive.revokeShare(user.id, body.workspaceId, params.id),
            )
            .get('/drive/shares', { response: { 200: sharedWithMeResponse } }, async ({ user }) =>
                drive.listSharedWithMe(user.id),
            )
            .get(
                '/drive/shares/mine',
                { response: { 200: sharedByMeResponse } },
                async ({ user }) => drive.listSharedByMe(user.id),
            )
            // The same two, with everybody's keys once beside the rows.
            .get(
                '/drive/shares/received',
                { response: { 200: sharesReceivedResponse } },
                async ({ user }) => drive.listSharedWithMeByPerson(user.id),
            )
            .get(
                '/drive/shares/given',
                { response: { 200: sharesGivenResponse } },
                async ({ user }) => drive.listSharedByMeByPerson(user.id),
            )
            .post(
                '/drive/nodes/:id/links',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object(linkBody),
                    response: { 200: linkResponse },
                },
                async ({ user, params, body }) =>
                    drive.createLink(user.id, body.workspaceId, params.id, body),
            )
            // A link for one version of a file, as the share above: 404 on a server from before.
            .post(
                '/drive/nodes/:id/versions/:versionId/links',
                {
                    params: t.Object({ id: uuidSchema, versionId: uuidSchema }),
                    body: t.Object(linkBody),
                    response: { 200: linkResponse },
                },
                async ({ user, params, body }) =>
                    drive.createLink(user.id, body.workspaceId, params.id, {
                        ...body,
                        expectedVersionId: params.versionId,
                    }),
            )
            .get(
                '/drive/nodes/:id/links',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({ workspaceId: uuidSchema }),
                    response: { 200: nodeLinksResponse },
                },
                async ({ user, params, query }) =>
                    drive.listNodeLinks(user.id, query.workspaceId, params.id),
            )
            .patch(
                '/drive/links/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        keyEpoch: epochSchema,
                        seal: t.Optional(
                            t.Object({
                                linkEnvelope: keyEnvelopeSchema,
                                linkSalt: linkSaltSchema,
                                hasPassword: t.Boolean(),
                                secretEnvelope: t.Optional(linkSecretSchema),
                            }),
                        ),
                        expiresAt: t.Optional(
                            t.Union([t.String({ format: 'date-time' }), t.Null()]),
                        ),
                        noteEnvelope: t.Optional(t.Union([bytesSchema(SIZES.linkNote), t.Null()])),
                        // Only an edit link's.
                        spaceLimit: t.Optional(linkSpaceSchema),
                    }),
                    response: { 200: linkResponse },
                },
                async ({ user, params, body }) =>
                    drive.updateLink(user.id, body.workspaceId, params.id, body),
            )
            .delete(
                '/drive/links/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ workspaceId: uuidSchema }),
                    response: { 200: revokedResponse },
                },
                async ({ user, params, body }) =>
                    drive.revokeLink(user.id, body.workspaceId, params.id),
            )
            // Sealed workspace documents: the tag registry, replaced whole under a version precondition.
            .get(
                '/drive/workspaces/:id/documents/:kind',
                {
                    params: t.Object({ id: uuidSchema, kind: documentKindSchema }),
                    response: { 200: documentResponse },
                },
                async ({ user, params }) =>
                    drive.workspaceDocument(user.id, params.id, params.kind),
            )
            .put(
                '/drive/workspaces/:id/documents/:kind',
                {
                    params: t.Object({ id: uuidSchema, kind: documentKindSchema }),
                    body: t.Object({
                        version: t.Integer({ minimum: 0, maximum: 2147483646 }),
                        envelope: documentEnvelopeSchema,
                        // The area key version it was sealed under: a family folder refuses any other.
                        keyVersion: t.Optional(t.Integer({ minimum: 1, maximum: 2147483646 })),
                    }),
                    response: { 200: putDocumentResponse },
                },
                async ({ user, params, body }) =>
                    drive.putWorkspaceDocument(user.id, params.id, params.kind, body),
            )
            /*
             * What moves and renames replaced, until the owner's device (a manager's, in a family
             * folder) confirms the item. Its own routes, never a field of a node: nothing a share
             * or a link is served says that anything is kept.
             */
            .get(
                '/drive/workspaces/:id/kept',
                {
                    params: t.Object({ id: uuidSchema }),
                    // `item`: that one alone, when a page it was on came cut.
                    query: t.Object({ after: cursorSchema, item: t.Optional(uuidSchema) }),
                    response: { 200: keptResponse },
                },
                async ({ user, params, query }) => drive.kept(user.id, params.id, query),
            )
            // Whether a photo's copy is really here, asked before a backup leaves it out.
            .post(
                '/drive/workspaces/:id/copies/check',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: copiesCheckSchema,
                    response: { 200: copiesCheckedResponse },
                },
                async ({ user, params, body }) => drive.checkCopies(user.id, params.id, body),
            )
            // Which files somebody may not move out of a family folder, asked before any is read.
            .post(
                '/drive/workspaces/:id/move-out/check',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: moveOutCheckSchema,
                    response: { 200: moveOutCheckedResponse },
                },
                async ({ user, params, body }) =>
                    drive.checkMoveOut(user.id, params.id, body.nodeIds),
            )
            .post(
                '/drive/workspaces/:id/kept/confirm',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ items: keptConfirmationsSchema }),
                    response: { 200: keptConfirmedResponse },
                },
                async ({ user, params, body }) => drive.confirmKept(user.id, params.id, body.items),
            )
            .post(
                '/drive/workspaces/:id/kept/look',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: lookSchema,
                    response: { 200: lookResponse },
                },
                async ({ user, params, body }) => drive.lookAt(user.id, params.id, body),
            )
            /*
             * What a member's batch of a key change replaced in a family folder, until a manager's
             * device has compared it: a page of it, or named items while a key change runs.
             */
            .get(
                '/drive/workspaces/:id/replaced',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({ after: cursorSchema }),
                    response: { 200: replacedResponse },
                },
                async ({ user, params, query }) => drive.replaced(user.id, params.id, query),
            )
            .post(
                '/drive/workspaces/:id/replaced/look',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        items: t.Array(uuidSchema, { minItems: 1, maxItems: MAX_KEPT_CONFIRM }),
                    }),
                    response: { 200: replacedResponse },
                },
                async ({ user, params, body }) => drive.replaced(user.id, params.id, body),
            )
            .post(
                '/drive/workspaces/:id/replaced/confirm',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        items: replacedConfirmationsSchema,
                        // From an app that compares a file's past keys as well.
                        pastKeys: t.Optional(t.Boolean()),
                    }),
                    response: { 200: replacedConfirmedResponse },
                },
                async ({ user, params, body }) =>
                    drive.confirmReplaced(user.id, params.id, body.items, body.pastKeys),
            )
            // Change feeds: a range over the workspace's sequence; a share's is filtered to its subtree.
            .get(
                '/drive/workspaces/:id/changes',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({
                        since: t.Integer({ minimum: 0 }),
                        limit: t.Optional(t.Integer({ minimum: 1, maximum: 500 })),
                    }),
                    response: { 200: changesResponse },
                },
                async ({ user, params, query }) =>
                    drive.changes(user.id, params.id, query.since, query.limit),
            )
            .get(
                '/drive/shares/:id/changes',
                {
                    params: t.Object({ id: uuidSchema }),
                    // Opaque and sealed by the server; absent means from the start of the share.
                    query: t.Object({ cursor: t.Optional(t.String({ maxLength: 128 })) }),
                    response: { 200: shareChangesResponse },
                },
                async ({ user, params, query }) =>
                    drive.shareChanges(user.id, params.id, query.cursor),
            )
            // Rotation: the owner's device re-keys a subtree after a revocation, in batches.
            .post(
                '/drive/nodes/:id/rotation',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        frozen: t.Optional(t.Boolean()),
                        repair: t.Optional(t.Boolean()),
                    }),
                    response: { 200: startRotationResponse },
                },
                async ({ user, params, body }) =>
                    drive.startRotation(user.id, body.workspaceId, params.id, body),
            )
            .get(
                '/drive/nodes/:id/rotation/work',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({
                        workspaceId: uuidSchema,
                        after: t.Optional(t.String({ minLength: 38, maxLength: 40 })),
                        linkRoles: linkRolesQuery,
                        pastKeys: pastKeysQuery,
                    }),
                    response: { 200: rotationWorkResponse },
                },
                async ({ user, params, query }) =>
                    drive.rotationWork(
                        user.id,
                        query.workspaceId,
                        params.id,
                        query.after ?? null,
                        query.linkRoles?.split(','),
                        query.pastKeys === '1',
                    ),
            )
            .post(
                '/drive/nodes/:id/rotation/nodes',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({ pastKeys: pastKeysQuery }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        nodes: t.Array(rotatedNodeSchema, { minItems: 1, maxItems: 200 }),
                        // One node may need them all: its name, a thousand versions and a thousand lists.
                        halves: halvesSchema(MAX_SIGNATURE_BATCHES * 256),
                    }),
                    response: { 200: rotateNodesResponse },
                },
                async ({ user, params, query, body }) =>
                    drive.rotateNodes(
                        user.id,
                        body.workspaceId,
                        params.id,
                        body.nodes,
                        query.pastKeys === '1',
                        body.halves,
                    ),
            )
            .post(
                '/drive/nodes/:id/rotation/items',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({ pastKeys: pastKeysQuery, linkRoles: linkRolesQuery }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        items: t.Array(uuidSchema, { minItems: 1, maxItems: 200 }),
                    }),
                    response: { 200: rotationItemsResponse },
                },
                async ({ user, params, query, body }) =>
                    drive.rotationItems(
                        user.id,
                        body.workspaceId,
                        params.id,
                        body.items,
                        query.pastKeys === '1',
                        query.linkRoles?.split(','),
                    ),
            )
            .post(
                '/drive/nodes/:id/rotation/freeze',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        nodes: t.Array(
                            t.Object({ id: uuidSchema, changeSeq: t.Integer({ minimum: 1 }) }),
                            { minItems: 1, maxItems: 200 },
                        ),
                    }),
                    response: { 200: freezeNodesResponse },
                },
                async ({ user, params, body }) =>
                    drive.freezeNodes(user.id, body.workspaceId, params.id, body.nodes),
            )
            .get(
                '/drive/workspaces/:id/storage',
                { params: t.Object({ id: uuidSchema }), response: { 200: storageResponse } },
                async ({ user, params }) => drive.storageBreakdown(user.id, params.id),
            )
            .post(
                '/drive/workspaces/:id/versions/discard-superseded',
                {
                    params: t.Object({ id: uuidSchema }),
                    // The `removableUpTo` of the storage somebody was shown, if their app knows it.
                    body: t.Object({ upTo: t.Optional(t.String({ maxLength: 40 })) }),
                    response: { 200: versionsDiscardedResponse },
                },
                async ({ user, params, body }) =>
                    drive.discardSupersededVersions(user.id, params.id, { upTo: body.upTo }),
            )
            .post(
                '/drive/workspaces/:id/trash/empty',
                // A JSON body, empty or not: the mutation guard accepts nothing else.
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        // The `trashUpTo` of the storage somebody was shown, if their app knows it.
                        upTo: t.Optional(t.String({ maxLength: 20 })),
                        waiting: waitingSchema,
                    }),
                    response: { 200: drainResponse },
                },
                async ({ user, params, body }) => drive.emptyTrash(user.id, params.id, body),
            )
            .post(
                '/drive/versions/urls',
                {
                    body: t.Object({
                        workspaceId: uuidSchema,
                        versionIds: t.Array(uuidSchema, { minItems: 1, maxItems: 100 }),
                        hashes: t.Optional(t.Boolean()),
                    }),
                    response: { 200: objectUrlsResponse },
                },
                async ({ user, body }) =>
                    drive.downloadUrls(user.id, body.workspaceId, body.versionIds, body.hashes),
            )
            .get(
                '/drive/versions/:id/url',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({ workspaceId: uuidSchema, hashes: askedForHashes }),
                    response: { 200: downloadUrlResponse },
                },
                async ({ user, params, query }) =>
                    drive.downloadUrl(user.id, query.workspaceId, params.id, query.hashes === '1'),
            )
            .get(
                '/drive/workspaces/:id/trash',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({ after: trashCursorSchema }),
                    response: { 200: trashResponse },
                },
                async ({ user, params, query }) => drive.listTrash(user.id, params.id, query.after),
            )
            // Every space the account can open: their own, and each group's areas once groups are on.
            .get('/drive/spaces', { response: { 200: spacesResponse } }, async ({ user }) => {
                const personal = await drive.getWorkspace(user.id);
                return {
                    spaces: [
                        personalSpace(personal),
                        ...(groups.groupsEnabled() ? await groups.spaces(user.id) : []),
                    ],
                };
            }),
    );
