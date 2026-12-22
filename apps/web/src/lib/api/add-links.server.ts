import '@/lib/server-only';
import { SIZES } from '@hushos/crypto/sizes';
import * as addLinks from '@hushos/drive/add-links';
import { LINK_TOKEN_HEADER } from '@hushos/drive/protocol';
import { storageEnv } from '@hushos/env/storage';
import { Elysia, t } from 'elysia';
import {
    addLinkResponse,
    addLinksResponse,
    addVisitResponse,
    openAddLinkResponse,
    revokedResponse,
} from '@/lib/api/drive-responses.server';
import {
    bytesSchema,
    epochSchema,
    guards,
    idSeedSchema,
    linkHeadersSchema,
    linkTokenSchema,
    requestAddress,
    requireClient,
    uuidSchema,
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
            body: t.Object({ pass: bytesSchema(32) }),
            response: { 200: addVisitResponse },
        },
        ({ request, headers, body }) => {
            requireClient(request);
            return addLinks.startAddVisit(
                headers[LINK_TOKEN_HEADER],
                requestAddress(request),
                body.pass,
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
            .patch(
                '/drive/add-links/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        workspaceId: uuidSchema,
                        generation: epochSchema,
                        seal: t.Optional(t.Object(sealFields)),
                        title: t.Optional(sealFields.title),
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
            ),
    );

/*
 * Not there at all while DRIVE_ADD_LINKS_ENABLED is off, its default: asked for, they answer as any
 * route this server doesn't have, whatever is sent. The type says what is there when it is on.
 */
export const addLinksApi = (
    storageEnv.DRIVE_ADD_LINKS_ENABLED ? routes : new Elysia()
) as typeof routes;
