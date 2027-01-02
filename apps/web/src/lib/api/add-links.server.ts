import '@/lib/server-only';
import * as auth from '@hushos/auth/server';
import { SIZES } from '@hushos/crypto/sizes';
import * as addLinks from '@hushos/drive/add-links';
import { LINK_TOKEN_HEADER, MAX_UPLOAD_BATCH } from '@hushos/drive/protocol';
import * as sentFiles from '@hushos/drive/sent-files';
import * as takingIn from '@hushos/drive/take-in';
import { storageEnv } from '@hushos/env/storage';
import { log as serverLog } from '@hushos/logging';
import { Elysia, t } from 'elysia';
import {
    addLinkResponse,
    addLinksResponse,
    addVisitResponse,
    beginSentFileResponse,
    cancelledResponse,
    closedResponse,
    deletedWaitingResponse,
    driveAddLinksResponse,
    fileReportResponse,
    madeAddLinkResponse,
    myAddLinksResponse,
    openAddLinkResponse,
    partUrlsResponse,
    receivedResponse,
    revokedResponse,
    takenInResponse,
    undoneResponse,
    waitingCountsResponse,
    waitingFilesResponse,
} from '@/lib/api/drive-responses.server';
import {
    audienceSchema,
    bytesSchema,
    cursorSchema,
    askedForHashes,
    describeFailure,
    documentEnvelopeSchema,
    epochSchema,
    guards,
    idSeedSchema,
    keyEnvelopeSchema,
    keyNameSchema,
    linkHeadersSchema,
    linkSpaceSchema,
    linkTokenSchema,
    nodeEnvelopesSchema,
    partSchema,
    reportFieldsSchema,
    requestAddress,
    requestIp,
    requireClient,
    recordSignatureSchema,
    halvesSchema,
    uploadBatchSize,
    uuidSchema,
    anyVersionEnvelopeSchema,
    visitTicketSchema,
} from '@/lib/api/shared.server';

const sealFields = {
    salt: bytesSchema(16),
    box: bytesSchema(SIZES.addFiles.box),
    title: bytesSchema(SIZES.addFiles.title),
    makerRecord: bytesSchema(SIZES.addFiles.makerRecord),
    passHash: bytesSchema(32),
    hasPassword: t.Boolean(),
};
const endSchema = t.String({ format: 'date-time' });
/* The choice a link was shown with. Left out, as by an app that doesn't know of them, it is null: shown with none. */
const shownWith = t.Optional(t.Nullable(endSchema));
/* 0 for a document that isn't there. */
const documentVersionSchema = t.Integer({ minimum: 0, maximum: 2147483646 });
/* 296 to 4,392 bytes in steps; the service checks the steps (DROP_BODY). */
const dropBodySchema = t.String({ minLength: 395, maxLength: 5856, pattern: '^[A-Za-z0-9_-]+$' });

/*
 * Once `sent` is over, taken or refused, the maker hears of what it gave rise to, after the reply. A
 * push that fails is the operator's to see.
 */
async function thenNotices<T>(sent: Promise<T>) {
    try {
        return await sent;
    } finally {
        auth.afterReply(auth.notifyAboutLinks(), (error: unknown) =>
            serverLog.error({
                message: 'A notice about a link failed.',
                link: { failure: describeFailure(error) },
            }),
        );
    }
}

/* Links that let people add files to a folder (/api/drive/add-links, @hushos/drive/add-links). */
const routes = new Elysia()
    .use(guards)
    // Whoever has the link: no session, and the token in a header, as for a view link's visitor.
    .get(
        '/drive/add-links/open',
        { headers: linkHeadersSchema, response: { 200: openAddLinkResponse } },
        ({ request, headers }) => {
            requireClient(request);
            return addLinks.openAddLink(headers[LINK_TOKEN_HEADER], requestAddress(request));
        },
    )
    .post(
        '/drive/add-links/visits',
        {
            headers: linkHeadersSchema,
            body: t.Object({ pass: bytesSchema(32), ticket: t.Optional(visitTicketSchema) }),
            response: { 200: addVisitResponse },
        },
        ({ request, headers, body }) => {
            requireClient(request);
            return addLinks.startAddVisit(
                headers[LINK_TOKEN_HEADER],
                requestAddress(request),
                body.pass,
                body.ticket,
            );
        },
    )
    // What is sent, with the ticket of the visit in the body: neither it nor the token is in a path.
    .post(
        '/drive/add-links/files',
        {
            headers: linkHeadersSchema,
            body: t.Object({
                ticket: visitTicketSchema,
                id: uuidSchema,
                objectId: uuidSchema,
                objectIdSeed: idSeedSchema,
                contentSuite: t.Integer({ minimum: 1, maximum: 255 }),
                chunkCount: t.Integer({ minimum: 1, maximum: 10_000 }),
                contentNonce: bytesSchema(16),
                ciphertextSize: t.String({ pattern: '^[0-9]{1,16}$' }),
            }),
            response: { 200: beginSentFileResponse },
        },
        ({ request, headers, body }) => {
            requireClient(request);
            return thenNotices(
                sentFiles.beginSentFile(headers[LINK_TOKEN_HEADER], requestAddress(request), body),
            );
        },
    )
    .post(
        '/drive/add-links/files/:id/parts',
        {
            headers: linkHeadersSchema,
            params: t.Object({ id: uuidSchema }),
            body: t.Object({
                ticket: visitTicketSchema,
                from: t.Integer({ minimum: 1, maximum: 10_000 }),
                count: t.Integer({ minimum: 1, maximum: 64 }),
            }),
            response: { 200: partUrlsResponse },
        },
        ({ request, headers, params, body }) => {
            requireClient(request);
            return sentFiles.sentFilePartUrls(headers[LINK_TOKEN_HEADER], requestAddress(request), {
                ...body,
                id: params.id,
            });
        },
    )
    .post(
        '/drive/add-links/files/:id/complete',
        {
            headers: linkHeadersSchema,
            params: t.Object({ id: uuidSchema }),
            body: t.Object({
                ticket: visitTicketSchema,
                objectId: uuidSchema,
                keyEnvelope: bytesSchema(SIZES.addFiles.dropKey),
                body: dropBodySchema,
                parts: t.Array(partSchema, { minItems: 1, maxItems: 10_000 }),
            }),
            response: { 200: receivedResponse },
        },
        ({ request, headers, params, body }) => {
            requireClient(request);
            return thenNotices(
                sentFiles.completeSentFile(headers[LINK_TOKEN_HEADER], requestAddress(request), {
                    ...body,
                    id: params.id,
                }),
            );
        },
    )
    .delete(
        '/drive/add-links/files/:id',
        {
            headers: linkHeadersSchema,
            params: t.Object({ id: uuidSchema }),
            body: t.Object({ ticket: visitTicketSchema }),
            response: { 200: cancelledResponse },
        },
        ({ request, headers, params, body }) => {
            requireClient(request);
            return sentFiles.cancelSentFile(headers[LINK_TOKEN_HEADER], requestAddress(request), {
                ...body,
                id: params.id,
            });
        },
    )
    // The page itself, reported: by somebody signed in, it is theirs, as a report of an item.
    .post(
        '/drive/add-links/reports',
        {
            mutation: true,
            headers: linkHeadersSchema,
            body: t.Object({
                ...reportFieldsSchema,
                ticket: visitTicketSchema,
                title: sealFields.title,
            }),
            response: { 200: fileReportResponse },
        },
        async ({ request, sessionToken, headers, body }) => {
            requireClient(request);
            const user = await auth.getSessionUser(sessionToken);
            return addLinks.reportAddPage(
                headers[LINK_TOKEN_HEADER],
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
            .post(
                '/drive/nodes/:id/add-links',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        linkId: uuidSchema,
                        linkIdSeed: idSeedSchema,
                        token: linkTokenSchema,
                        ...sealFields,
                        spaceLimit: linkSpaceSchema,
                        expiresAt: endSchema,
                        // In a family's folder: its document with the link in it, over the version it was made from.
                        document: t.Optional(
                            t.Object({
                                over: documentVersionSchema,
                                envelope: documentEnvelopeSchema,
                                workspaceKeyVersion: epochSchema,
                            }),
                        ),
                        // The link whose place it takes, as this person was shown it.
                        replaces: t.Optional(
                            t.Object({
                                id: uuidSchema,
                                generation: epochSchema,
                                title: sealFields.title,
                                spaceLimit: linkSpaceSchema,
                                expiresAt: endSchema,
                                since: t.Nullable(endSchema),
                            }),
                        ),
                    }),
                    response: { 200: madeAddLinkResponse },
                },
                async ({ user, params, body }) =>
                    addLinks.createAddLink(user.id, body.workspaceId, params.id, body),
            )
            .get(
                '/drive/nodes/:id/add-links',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({ workspaceId: uuidSchema }),
                    response: { 200: addLinksResponse },
                },
                async ({ user, params, query }) =>
                    addLinks.listAddLinks(user.id, query.workspaceId, params.id),
            )
            // A whole drive's, with what else its document still needs an entry for.
            .get(
                '/drive/workspaces/:id/add-links',
                {
                    params: t.Object({ id: uuidSchema }),
                    response: { 200: driveAddLinksResponse },
                },
                async ({ user, params }) => addLinks.listDriveAddLinks(user.id, params.id),
            )
            .get(
                '/drive/add-links/mine',
                { response: { 200: myAddLinksResponse } },
                async ({ user }) => addLinks.listMyAddLinks(user.id),
            )
            .patch(
                '/drive/add-links/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        generation: epochSchema,
                        // A manager who changes somebody else's link sends no record.
                        seal: t.Optional(
                            t.Object({
                                ...sealFields,
                                makerRecord: t.Optional(sealFields.makerRecord),
                            }),
                        ),
                        title: t.Optional(sealFields.title),
                        titleWas: t.Optional(sealFields.title),
                        spaceLimit: t.Optional(linkSpaceSchema),
                        expiresAt: t.Optional(endSchema),
                    }),
                    response: { 200: addLinkResponse },
                },
                async ({ user, params, body }) =>
                    addLinks.updateAddLink(user.id, body.workspaceId, params.id, body),
            )
            // A manager's, once whoever made it has gone: it goes on as it is.
            .post(
                '/drive/add-links/:id/keep',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ workspaceId: uuidSchema, since: endSchema }),
                    response: { 200: addLinkResponse },
                },
                async ({ user, params, body }) =>
                    addLinks.keepAddLink(user.id, body.workspaceId, params.id, body.since),
            )
            // Its entry isn't in the folder's document, which this device read at `documentVersion`.
            .post(
                '/drive/add-links/:id/lost',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        documentVersion: documentVersionSchema,
                    }),
                    response: { 200: addLinkResponse },
                },
                async ({ user, params, body }) =>
                    addLinks.loseAddLink(
                        user.id,
                        body.workspaceId,
                        params.id,
                        body.documentVersion,
                    ),
            )
            .delete(
                '/drive/add-links/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ workspaceId: uuidSchema, since: shownWith }),
                    response: { 200: revokedResponse },
                },
                async ({ user, params, body }) =>
                    addLinks.stopAddLink(user.id, body.workspaceId, params.id, body.since ?? null),
            )
            .post(
                '/drive/add-links/:id/undo',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        waitingUntil: t.Nullable(endSchema),
                        since: shownWith,
                    }),
                    response: { 200: undoneResponse },
                },
                async ({ user, params, body }) =>
                    addLinks.undoAddLink(
                        user.id,
                        body.workspaceId,
                        params.id,
                        body.waitingUntil,
                        body.since ?? null,
                    ),
            )
            // What was sent, for whoever holds the drive to take in, and for the maker or a manager to delete.
            .get(
                '/drive/add-links/waiting',
                {
                    // `everyone`: from an app that takes in what others' links brought too.
                    query: t.Object({
                        after: cursorSchema,
                        everyone: t.Optional(t.Literal('1')),
                        hashes: askedForHashes,
                    }),
                    response: { 200: waitingFilesResponse },
                },
                async ({ user, query }) =>
                    takingIn.waitingFiles(user.id, query.after, {
                        everyone: query.everyone === '1',
                        hashes: query.hashes === '1',
                    }),
            )
            // For the question before a delete for good: how many wait, from everybody's links.
            .get(
                '/drive/add-links/waiting/counts',
                {
                    query: t.Object({
                        // The drive whose Trash is to be emptied, and up to when: only what goes with that.
                        trash: t.Optional(uuidSchema),
                        upTo: t.Optional(t.String({ maxLength: 20 })),
                    }),
                    response: { 200: waitingCountsResponse },
                },
                async ({ user, query: { trash, upTo } }) =>
                    takingIn.waitingCounts(
                        user.id,
                        trash ? { workspaceId: trash, upTo } : undefined,
                    ),
            )
            .post(
                '/drive/add-links/waiting/take-in',
                {
                    body: t.Object({
                        workspaceId: uuidSchema,
                        files: t.Array(
                            t.Object({
                                linkId: uuidSchema,
                                id: uuidSchema,
                                audience: audienceSchema,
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
                                mends: t.Optional(keyEnvelopeSchema),
                            }),
                            uploadBatchSize,
                        ),
                        halves: halvesSchema(2 * MAX_UPLOAD_BATCH),
                        // The device reads each file back, and says so (waiting/close).
                        readBack: t.Optional(t.Boolean()),
                    }),
                    response: { 200: takenInResponse },
                },
                async ({ user, body }) =>
                    takingIn.takeIn(
                        user.id,
                        body.workspaceId,
                        body.files,
                        body.halves,
                        body.readBack,
                    ),
            )
            .post(
                '/drive/add-links/waiting/close',
                {
                    body: t.Object({
                        workspaceId: uuidSchema,
                        files: t.Array(
                            t.Object({
                                linkId: uuidSchema,
                                id: uuidSchema,
                                objectId: uuidSchema,
                                takenSeq: t.Integer({ minimum: 0 }),
                            }),
                            uploadBatchSize,
                        ),
                    }),
                    response: { 200: closedResponse },
                },
                async ({ user, body }) =>
                    takingIn.closeTaken(user.id, body.workspaceId, body.files),
            )
            .delete(
                '/drive/add-links/:id/waiting/:fileId',
                {
                    params: t.Object({ id: uuidSchema, fileId: uuidSchema }),
                    body: t.Object({ workspaceId: uuidSchema }),
                    response: { 200: deletedWaitingResponse },
                },
                async ({ user, params, body }) =>
                    takingIn.deleteWaiting(user.id, body.workspaceId, {
                        linkId: params.id,
                        id: params.fileId,
                    }),
            ),
    );

/*
 * Not there at all while DRIVE_ADD_LINKS_ENABLED is off, its default: asked for, they answer as any
 * route this server doesn't have, whatever is sent. The type says what is there when it is on.
 */
export const addLinksApi = (
    storageEnv.DRIVE_ADD_LINKS_ENABLED ? routes : new Elysia()
) as typeof routes;
