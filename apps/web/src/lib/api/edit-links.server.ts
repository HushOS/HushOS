import '@/lib/server-only';
import { SIZES } from '@hushos/crypto/sizes';
import { EDIT_CHALLENGE_LENGTH } from '@hushos/db';
import * as editLinks from '@hushos/drive/edit-links';
import { LINK_TOKEN_HEADER } from '@hushos/drive/protocol';
import { storageEnv } from '@hushos/env/storage';
import { Elysia, t } from 'elysia';
import {
    editChallengeResponse,
    editLinkResponse,
    editVisitResponse,
    linkResponse,
    linkWritersResponse,
} from '@/lib/api/drive-responses.server';
import {
    bytesSchema,
    documentEnvelopeSchema,
    epochSchema,
    guards,
    idSeedSchema,
    keyEnvelopeSchema,
    linkHeadersSchema,
    linkSaltSchema,
    linkSecretSchema,
    linkSpaceSchema,
    linkTokenSchema,
    requestAddress,
    requireClient,
    resealedFields,
    shareRecordSchema,
    uuidSchema,
    visitTicketSchema,
} from '@/lib/api/shared.server';

const endSchema = t.String({ format: 'date-time' });
/* In a family folder: the link's record, and the folder's list that goes with it. */
const familyField = {
    family: t.Optional(
        t.Object({
            record: shareRecordSchema,
            list: t.Object({
                version: t.Integer({ minimum: 0, maximum: 2147483646 }),
                envelope: documentEnvelopeSchema,
            }),
            keyVersion: epochSchema,
        }),
    ),
};
/* One generation (LinkGenerationInput in @hushos/drive/api). */
const generationFields = {
    signingPublicKey: bytesSchema(SIZES.ed25519.publicKey),
    mlDsaPublicKey: bytesSchema(SIZES.mlDsa[87].publicKey),
    word: t.Optional(bytesSchema(SIZES.linkWriter.word)),
    ...familyField,
    writerRecord: bytesSchema(SIZES.linkWriter.record),
    linkEnvelope: keyEnvelopeSchema,
    linkSalt: linkSaltSchema,
    hasPassword: t.Boolean(),
};
/* The generation a change starts from: 0 for a link that never let anybody edit. */
const fromSchema = t.Integer({ minimum: 0, maximum: 2147483646 });

/* Links that let people edit what they are on (/api/drive/edit-links, @hushos/drive/edit-links). */
const routes = new Elysia()
    .use(guards)
    // Whoever has the link: no session, and the token in a header, as for a view link's visitor.
    .post(
        '/drive/edit-links/challenge',
        { headers: linkHeadersSchema, response: { 200: editChallengeResponse } },
        ({ request, headers }) => {
            requireClient(request);
            return editLinks.askEditor(headers[LINK_TOKEN_HEADER], requestAddress(request));
        },
    )
    .post(
        '/drive/edit-links/visits',
        {
            headers: linkHeadersSchema,
            body: t.Object({
                sealed: t.String({
                    minLength: EDIT_CHALLENGE_LENGTH,
                    maxLength: EDIT_CHALLENGE_LENGTH,
                    pattern: '^[A-Za-z0-9_-]+$',
                }),
                signature: bytesSchema(SIZES.linkWriter.ticket),
                earlier: t.Optional(visitTicketSchema),
            }),
            response: { 200: editVisitResponse },
        },
        ({ request, headers, body }) => {
            requireClient(request);
            return editLinks.startEditVisit(
                headers[LINK_TOKEN_HEADER],
                requestAddress(request),
                body,
            );
        },
    )
    .guard({ mutation: true, client: true, session: 'drive' }, (app) =>
        app
            .post(
                '/drive/nodes/:id/edit-links',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        ...generationFields,
                        workspaceId: uuidSchema,
                        linkId: uuidSchema,
                        linkIdSeed: idSeedSchema,
                        token: linkTokenSchema,
                        keyEpoch: epochSchema,
                        changeSeq: t.Optional(t.Integer({ minimum: 1 })),
                        expectedVersionId: t.Optional(uuidSchema),
                        expiresAt: endSchema,
                        spaceLimit: linkSpaceSchema,
                    }),
                    response: { 200: editLinkResponse },
                },
                async ({ user, params, body }) =>
                    editLinks.createEditLink(user.id, body.workspaceId, params.id, body),
            )
            .post(
                '/drive/edit-links/:id/generation',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        ...generationFields,
                        workspaceId: uuidSchema,
                        from: t.Union([t.Literal('viewer'), t.Literal('editor')]),
                        generation: fromSchema,
                        keyEpoch: epochSchema,
                        token: t.Optional(linkTokenSchema),
                        expiresAt: t.Optional(endSchema),
                        spaceLimit: t.Optional(linkSpaceSchema),
                    }),
                    response: { 200: editLinkResponse },
                },
                async ({ user, params, body }) =>
                    editLinks.changeEditLink(user.id, body.workspaceId, params.id, body),
            )
            .post(
                '/drive/edit-links/:id/view',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        ...familyField,
                        workspaceId: uuidSchema,
                        generation: epochSchema,
                        keyEpoch: epochSchema,
                        secretEnvelope: linkSecretSchema,
                    }),
                    response: { 200: editLinkResponse },
                },
                async ({ user, params, body }) =>
                    editLinks.makeViewLink(user.id, body.workspaceId, params.id, body),
            )
            .post(
                '/drive/edit-links/:id/keep',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ workspaceId: uuidSchema, since: endSchema }),
                    response: { 200: linkResponse },
                },
                async ({ user, params, body }) =>
                    editLinks.keepLink(user.id, body.workspaceId, params.id, body.since),
            )
            .post(
                '/drive/edit-links/:id/seal',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        ...resealedFields,
                        workspaceId: uuidSchema,
                        generation: epochSchema,
                        keyEpoch: epochSchema,
                    }),
                    response: { 200: editLinkResponse },
                },
                async ({ user, params, body }) =>
                    editLinks.sealEditLink(user.id, body.workspaceId, params.id, body),
            )
            // Who wrote what came through a link: for whoever can open the item, a share's grantee too.
            .post(
                '/drive/link-writers',
                {
                    body: t.Object({
                        workspaceId: uuidSchema,
                        nodeId: uuidSchema,
                        writers: t.Array(
                            t.Object({ linkId: uuidSchema, generation: epochSchema }),
                            { minItems: 1, maxItems: 100 },
                        ),
                    }),
                    response: { 200: linkWritersResponse },
                },
                async ({ user, body }) => editLinks.linkWriters(user.id, body),
            ),
    );

/*
 * Not there at all while DRIVE_EDIT_LINKS_ENABLED is off, its default: asked for, they answer as any
 * route this server doesn't have, whatever is sent. The type says what is there when it is on.
 */
export const editLinksApi = (
    storageEnv.DRIVE_EDIT_LINKS_ENABLED ? routes : new Elysia()
) as typeof routes;
