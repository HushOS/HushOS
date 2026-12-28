import '@/lib/server-only';
import * as auth from '@hushos/auth/server';
import { SIZES } from '@hushos/crypto/sizes';
import { ADD_TICKET_LENGTH } from '@hushos/db';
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
    deletedWaitingResponse,
    fileReportResponse,
    myAddLinksResponse,
    openAddLinkResponse,
    partUrlsResponse,
    receivedResponse,
    revokedResponse,
    takenInResponse,
    undoneResponse,
    waitingFilesResponse,
} from '@/lib/api/drive-responses.server';
import {
    audienceSchema,
    bytesSchema,
    cursorSchema,
    describeFailure,
    epochSchema,
    guards,
    idSeedSchema,
    linkHeadersSchema,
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
    versionEnvelopeSchema,
} from '@/lib/api/shared.server';

const sealFields = {
    salt: bytesSchema(16),
    box: bytesSchema(SIZES.addFiles.box),
    title: bytesSchema(SIZES.addFiles.title),
    makerRecord: bytesSchema(SIZES.addFiles.makerRecord),
    passHash: bytesSchema(32),
    hasPassword: t.Boolean(),
};
/* Bytes, as a decimal string; null for no limit of the link's own. */
const spaceSchema = t.Nullable(t.String({ pattern: '^[0-9]{1,16}$' }));
const endSchema = t.String({ format: 'date-time' });
const ticketSchema = t.String({
    minLength: ADD_TICKET_LENGTH,
    maxLength: ADD_TICKET_LENGTH,
    pattern: '^[A-Za-z0-9_-]+$',
});
/* 340 to 4,180 bytes in steps; the service checks the steps (DROP_BODY). */
const dropBodySchema = t.String({ minLength: 454, maxLength: 5574, pattern: '^[A-Za-z0-9_-]+$' });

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
            body: t.Object({ pass: bytesSchema(32), ticket: t.Optional(ticketSchema) }),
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
                ticket: ticketSchema,
                id: uuidSchema,
                objectId: uuidSchema,
                objectIdSeed: idSeedSchema,
                keyEnvelope: bytesSchema(SIZES.addFiles.dropKey),
                body: dropBodySchema,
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
                ticket: ticketSchema,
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
                ticket: ticketSchema,
                objectId: uuidSchema,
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
            body: t.Object({ ticket: ticketSchema }),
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
                ticket: ticketSchema,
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
                        spaceLimit: spaceSchema,
                        expiresAt: endSchema,
                    }),
                    response: { 200: addLinkResponse },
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
                        seal: t.Optional(t.Object(sealFields)),
                        title: t.Optional(sealFields.title),
                        titleWas: t.Optional(sealFields.title),
                        spaceLimit: t.Optional(spaceSchema),
                        expiresAt: t.Optional(endSchema),
                    }),
                    response: { 200: addLinkResponse },
                },
                async ({ user, params, body }) =>
                    addLinks.updateAddLink(user.id, body.workspaceId, params.id, body),
            )
            .delete(
                '/drive/add-links/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ workspaceId: uuidSchema }),
                    response: { 200: revokedResponse },
                },
                async ({ user, params, body }) =>
                    addLinks.stopAddLink(user.id, body.workspaceId, params.id),
            )
            .post(
                '/drive/add-links/:id/undo',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        waitingUntil: t.Nullable(endSchema),
                    }),
                    response: { 200: undoneResponse },
                },
                async ({ user, params, body }) =>
                    addLinks.undoAddLink(user.id, body.workspaceId, params.id, body.waitingUntil),
            )
            // What was sent, for the link's maker: to take in, or to delete.
            .get(
                '/drive/add-links/waiting',
                {
                    query: t.Object({ after: cursorSchema }),
                    response: { 200: waitingFilesResponse },
                },
                async ({ user, query }) => takingIn.waitingFiles(user.id, query.after),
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
                                contentKeyEnvelope: versionEnvelopeSchema,
                                versionSignature: recordSignatureSchema,
                            }),
                            uploadBatchSize,
                        ),
                        halves: halvesSchema(2 * MAX_UPLOAD_BATCH),
                    }),
                    response: { 200: takenInResponse },
                },
                async ({ user, body }) =>
                    takingIn.takeIn(user.id, body.workspaceId, body.files, body.halves),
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
