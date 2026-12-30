import '@/lib/server-only';
import { Elysia, t } from 'elysia';
import * as auth from '@hushos/auth/server';
import { log as serverLog } from '@hushos/logging';
import { CLIENT_HEADER, parseClientHeader } from '@hushos/drive/protocol';
import * as groups from '@hushos/groups/server';
import {
    GROUP_WRITE_HEADER,
    GROUP_WRITE_TAKEOVER,
    MAX_GRANTS_PER_CALL,
    MAX_SEALS_PER_CALL,
} from '@hushos/groups/protocol';
import { followsGroupWrites, groupWriteNumber } from '@/lib/groups/group-write-floor';
import {
    areaParams,
    areaSchema,
    b64Schema,
    describeFailure,
    emailSchema,
    endsLapsedSchema,
    grantSchema,
    groupParams,
    groupRoleSchema,
    guards,
    areaGrantSchema,
    keySealSchema,
    mlDsaPublicKeySchema,
    personSignatureSchema,
    keyEnvelopeSchema,
    linkRolesQuery,
    memberParams,
    requestAddress,
    revisionSchema,
    rosterCallFields,
    rotationSchema,
    sealSchema,
    signedStatementSchema,
    tokenSchema,
    uuidSchema,
    waitingInFields,
    waitingSchema,
    workspaceKeySchema,
} from '@/lib/api/shared.server';
import {
    acceptedResponse,
    areaRootResponse,
    chainHeadResponse,
    declinedResponse,
    groupDetailResponse,
    groupResponse,
    groupsResponse,
    heldResponse,
    identitiesResponse,
    invitationsResponse,
    invitedResponse,
    keySealResponse,
    leftResponse,
    myInvitationsResponse,
    openedInvitationResponse,
    pendingResponse,
    previousRootResponse,
    removalPreviewResponse,
    revokedResponse,
    rostersResponse,
    selfGrantResponse,
    storedResponse,
    takeoverResponse,
    takeoverStoppedResponse,
    familySharesResponse,
} from '@/lib/api/groups-responses.server';

/* Ids of links, which a removal answers for. Any it has no room for is shut, and answered after. */
const linkAnswersSchema = t.Array(uuidSchema, { maxItems: 500 });

/* Families (docs/groups-server.md 4): groups and invitations, served only with GROUPS_ENABLED. */
export const groupsApi = new Elysia()
    .use(guards)
    // Groups (docs/groups-server.md 4): served only with GROUPS_ENABLED. The edge
    // (handleGroupRequest) refuses first; this gate holds if a route is ever
    // reached some other way, such as a test or a future mount that skips it.
    .guard({ groups: true, mutation: true, client: true, session: 'groups' }, (app) =>
        app
            .post(
                '/groups',
                {
                    body: t.Object({
                        id: uuidSchema,
                        idSeed: t.String({ maxLength: 64 }),
                        kind: t.Union([t.Literal('family'), t.Literal('org')]),
                        name: t.String({ minLength: 1, maxLength: 400 }),
                        groupKey: t.Object({
                            ed25519PublicKey: b64Schema(43),
                            mlDsaPublicKey: mlDsaPublicKeySchema,
                        }),
                        roster: signedStatementSchema,
                        keySeal: t.Object({ envelope: keySealSchema }),
                        area: t.Object({
                            ...areaSchema.properties,
                            grant: t.Object({ envelope: areaGrantSchema }),
                        }),
                    }),
                    // 201, or 200 for a replay: each status is checked only against its own schema.
                    response: { 200: groupResponse, 201: groupResponse },
                },
                async ({ user, body, set }) => {
                    const result = await groups.createGroup(user.id, body);
                    set.status = result.replayed ? 200 : 201;
                    return { group: result.group };
                },
            )
            .get('/groups', { response: { 200: groupsResponse } }, async ({ user }) =>
                groups.listGroups(user.id),
            )
            .get(
                '/groups/:id',
                { params: groupParams, response: { 200: groupDetailResponse } },
                async ({ user, params }) => groups.getGroup(user.id, params.id),
            )
            .patch(
                '/groups/:id',
                {
                    params: groupParams,
                    body: t.Object({ name: t.String({ minLength: 1, maxLength: 400 }) }),
                    response: { 200: groupResponse },
                },
                async ({ user, params, body }) => groups.renameGroup(user.id, params.id, body),
            )
            .get(
                '/groups/:id/rosters',
                {
                    params: groupParams,
                    query: t.Object({
                        after: t.Optional(t.Numeric({ minimum: 0, maximum: 9007199254740991 })),
                        limit: t.Optional(t.Numeric({ minimum: 1, maximum: 200 })),
                    }),
                    response: { 200: rostersResponse },
                },
                async ({ user, client, request, params, query }) =>
                    groups.getRosters(user.id, params.id, query, {
                        readsTakeovers: followsGroupWrites(
                            client.name,
                            request.headers.get(GROUP_WRITE_HEADER),
                            GROUP_WRITE_TAKEOVER,
                        ),
                    }),
            )
            .get(
                '/groups/:id/identities',
                {
                    params: groupParams,
                    query: t.Object({ after: t.Optional(uuidSchema) }),
                    response: { 200: identitiesResponse },
                },
                async ({ user, params, query }) =>
                    groups.getIdentities(user.id, params.id, query.after ?? null),
            )
            .post(
                '/groups/:id/rosters',
                {
                    groupWrite: true,
                    params: groupParams,
                    body: t.Object(rosterCallFields),
                    response: { 200: chainHeadResponse },
                },
                async ({ user, params, body }) => groups.postRoster(user.id, params.id, body),
            )
            .get(
                '/groups/:id/shares',
                { params: groupParams, response: { 200: familySharesResponse } },
                async ({ user, params }) => groups.familyShares(user.id, params.id),
            )
            .get(
                '/groups/:id/key-seal',
                { params: groupParams, response: { 200: keySealResponse } },
                async ({ user, params }) => groups.getKeySeal(user.id, params.id),
            )
            .put(
                '/groups/:id/key-seals',
                {
                    groupWrite: true,
                    params: groupParams,
                    body: t.Object({
                        seals: t.Array(sealSchema, { minItems: 1, maxItems: MAX_SEALS_PER_CALL }),
                    }),
                    response: { 200: storedResponse },
                },
                async ({ user, params, body }) => groups.putKeySeals(user.id, params.id, body),
            )
            .post(
                '/groups/:id/key-successions',
                {
                    groupWrite: true,
                    params: groupParams,
                    body: t.Object({
                        expectedRevision: revisionSchema,
                        succession: signedStatementSchema,
                        seals: t.Array(sealSchema, { maxItems: MAX_SEALS_PER_CALL }),
                    }),
                    response: { 200: chainHeadResponse },
                },
                async ({ user, params, body }) => groups.postSuccession(user.id, params.id, body),
            )
            .post(
                '/groups/:id/invitations',
                {
                    params: groupParams,
                    body: t.Object({
                        email: emailSchema,
                        roles: t.Array(groupRoleSchema, { maxItems: 3 }),
                        // The inviter's signed invitation statement and the id it names
                        // (docs/groups-design.md 3.2): all three, or none from older clients.
                        id: t.Optional(uuidSchema),
                        statement: t.Optional(
                            t.String({
                                minLength: 1,
                                maxLength: 1366,
                                pattern: '^[A-Za-z0-9_-]+$',
                            }),
                        ),
                        signature: t.Optional(personSignatureSchema),
                    }),
                    // Always 201: a 200 schema alone would leave the reply unchecked.
                    response: { 201: invitedResponse },
                },
                async ({ user, params, body, set }) => {
                    const result = await groups.invite(user.id, params.id, body);
                    // An account at that address is told on its devices too; never raised.
                    auth.afterReply(
                        auth.notifyFamilyInvitation(body.email, params.id, result.id),
                        (error: unknown) =>
                            serverLog.error({
                                message: 'Invitation push failed.',
                                notifications: { failure: describeFailure(error) },
                            }),
                    );
                    set.status = 201;
                    return result;
                },
            )
            .get(
                '/groups/:id/invitations',
                { params: groupParams, response: { 200: invitationsResponse } },
                async ({ user, params }) => groups.listInvitations(user.id, params.id),
            )
            .delete(
                '/groups/:id/invitations/:invitationId',
                // A JSON body ({}), as every mutation here: the request guard refuses one without.
                {
                    params: t.Object({ id: uuidSchema, invitationId: uuidSchema }),
                    body: t.Object({}),
                    response: { 200: revokedResponse },
                },
                async ({ user, params }) =>
                    groups.revokeInvitation(user.id, params.id, params.invitationId),
            )
            .get('/invitations', { response: { 200: myInvitationsResponse } }, async ({ user }) =>
                groups.listMyInvitations(user.id),
            )
            .post(
                '/invitations/open',
                {
                    body: t.Object({ token: tokenSchema }),
                    response: { 200: openedInvitationResponse },
                },
                async ({ user, request, body }) =>
                    groups.openInvitation(user.id, body.token, requestAddress(request)),
            )
            .post(
                '/invitations/accept',
                { body: t.Object({ token: tokenSchema }), response: { 200: acceptedResponse } },
                async ({ user, request, body }) => {
                    const accepted = await groups.acceptInvitation(
                        user.id,
                        body.token,
                        requestAddress(request),
                    );
                    // Whoever can let them in is told someone waits; never raised.
                    auth.afterReply(
                        auth.notifyFamilyWaiting(accepted.groupId, user.id),
                        (error: unknown) =>
                            serverLog.error({
                                message: 'Waiting-to-join push failed.',
                                notifications: { failure: describeFailure(error) },
                            }),
                    );
                    return accepted;
                },
            )
            .get(
                '/groups/:id/pending',
                { params: groupParams, response: { 200: pendingResponse } },
                async ({ user, params }) => groups.listPending(user.id, params.id),
            )
            .post(
                '/groups/:id/members/:userId/admit',
                {
                    groupWrite: true,
                    params: memberParams,
                    body: t.Object({ ...rosterCallFields, keySeal: t.Optional(sealSchema) }),
                    response: { 200: chainHeadResponse },
                },
                async ({ user, request, params, body }) =>
                    groups.admit(
                        user.id,
                        params.id,
                        params.userId,
                        body,
                        // Only the web buys a place for a full plan (it says the cost first); the
                        // phone apps never do, resends of their kept calls included.
                        {
                            mayBuy: groups.mayBuySeatFrom(
                                parseClientHeader(request.headers.get(CLIENT_HEADER))?.name,
                            ),
                            // Every client's family-write number: an invited manager is let in
                            // only by a client that applies the invitation's roles.
                            groupWrites: groupWriteNumber(request.headers.get(GROUP_WRITE_HEADER)),
                        },
                    ),
            )
            .patch(
                '/groups/:id/members/:userId',
                {
                    groupWrite: true,
                    params: memberParams,
                    body: t.Object({ ...rosterCallFields, keySeal: t.Optional(sealSchema) }),
                    response: { 200: chainHeadResponse },
                },
                async ({ user, params, body }) =>
                    groups.patchMember(user.id, params.id, params.userId, body),
            )
            .post(
                '/groups/:id/members/:userId/remove',
                {
                    groupWrite: true,
                    params: memberParams,
                    body: t.Object({
                        ...rosterCallFields,
                        endsLapsed: endsLapsedSchema,
                        // The links for adding files this person made. An app that names none shuts them all.
                        addLinks: t.Optional(
                            t.Object({
                                keep: t.Optional(linkAnswersSchema),
                                stop: t.Optional(linkAnswersSchema),
                            }),
                        ),
                    }),
                    response: { 200: chainHeadResponse },
                },
                async ({ user, params, body }) =>
                    groups.removeMember(user.id, params.id, params.userId, body),
            )
            .post(
                '/groups/:id/members/:userId/remove-preview',
                {
                    params: memberParams,
                    body: t.Object({}),
                    response: { 200: removalPreviewResponse },
                },
                async ({ user, params }) =>
                    groups.removalPreview(user.id, params.id, params.userId),
            )
            .post(
                '/groups/:id/members/:userId/decline',
                { params: memberParams, body: t.Object({}), response: { 200: declinedResponse } },
                async ({ user, params }) =>
                    groups.declinePending(user.id, params.id, params.userId),
            )
            .post(
                '/groups/:id/members/:userId/hold',
                { params: memberParams, body: t.Object({}), response: { 200: heldResponse } },
                async ({ user, params }) => groups.hold(user.id, params.id, params.userId),
            )
            .post(
                '/groups/:id/leave',
                {
                    params: groupParams,
                    body: t.Object({
                        endsLapsed: endsLapsedSchema,
                        expect: t.Optional(t.Literal('accepted')),
                        ...waitingInFields,
                    }),
                    response: { 200: leftResponse },
                },
                async ({ user, params, body }) => groups.leave(user.id, params.id, body),
            )
            // The stand-in asks, somebody stops it, the stand-in takes over (groups design 3.7).
            .post(
                '/groups/:id/takeover',
                { params: groupParams, body: t.Object({}), response: { 200: takeoverResponse } },
                async ({ user, params }) => groups.askTakeover(user.id, params.id),
            )
            .post(
                '/groups/:id/takeover/stop',
                {
                    params: groupParams,
                    body: t.Object({}),
                    response: { 200: takeoverStoppedResponse },
                },
                async ({ user, params }) => groups.stopTakeover(user.id, params.id),
            )
            .post(
                '/groups/:id/takeover/finish',
                {
                    groupWrite: true,
                    params: groupParams,
                    body: t.Object({
                        expectedRevision: revisionSchema,
                        takeover: signedStatementSchema,
                        roster: signedStatementSchema,
                        seals: t.Array(sealSchema, { maxItems: MAX_SEALS_PER_CALL }),
                    }),
                    response: { 200: chainHeadResponse },
                },
                async ({ user, params, body }) => groups.finishTakeover(user.id, params.id, body),
            )
            .post(
                '/groups/:id/areas',
                {
                    groupWrite: true,
                    params: groupParams,
                    body: t.Object({ ...rosterCallFields, area: areaSchema }),
                    response: { 200: chainHeadResponse },
                },
                async ({ user, params, body }) => groups.createArea(user.id, params.id, body),
            )
            .post(
                '/groups/:id/areas/:workspaceId/grants',
                {
                    groupWrite: true,
                    params: areaParams,
                    body: t.Object({
                        grants: t.Array(grantSchema, {
                            minItems: 1,
                            maxItems: MAX_GRANTS_PER_CALL,
                        }),
                    }),
                    response: { 200: storedResponse },
                },
                async ({ user, params, body }) =>
                    groups.postGrants(user.id, params.id, params.workspaceId, body),
            )
            .put(
                '/groups/:id/areas/:workspaceId/self-grant',
                {
                    params: areaParams,
                    body: t.Object({ grant: workspaceKeySchema }),
                    response: { 200: selfGrantResponse },
                },
                async ({ user, params, body }) =>
                    groups.putSelfGrant(user.id, params.id, params.workspaceId, body),
            )
            // Route 28: a holder repairs the root's previous envelope while the area's rotation runs.
            .put(
                '/groups/:id/areas/:workspaceId/previous-root',
                {
                    groupWrite: true,
                    params: areaParams,
                    body: t.Object({
                        rotationId: uuidSchema,
                        previousRootKeyEnvelope: keyEnvelopeSchema,
                    }),
                    response: { 200: previousRootResponse },
                },
                async ({ user, params, body }) =>
                    groups.putPreviousRoot(user.id, params.id, params.workspaceId, body),
            )
            // Route 29: what a holder's device re-keys when a roster rotates the area.
            .get(
                '/groups/:id/areas/:workspaceId/root',
                {
                    params: areaParams,
                    query: t.Object({ linkRoles: linkRolesQuery }),
                    response: { 200: areaRootResponse },
                },
                async ({ user, params, query }) =>
                    groups.areaRoot(
                        user.id,
                        params.id,
                        params.workspaceId,
                        query.linkRoles?.split(','),
                    ),
            )
            // Deleting a family folder: its tombstone on the next roster (groups design 2.10).
            .post(
                '/groups/:id/areas/:workspaceId/delete',
                {
                    groupWrite: true,
                    params: areaParams,
                    body: t.Object({ ...rosterCallFields, waiting: waitingSchema }),
                    response: { 200: chainHeadResponse },
                },
                async ({ user, params, body }) =>
                    groups.deleteArea(user.id, params.id, params.workspaceId, body),
            )
            .post(
                '/groups/:id/areas/:workspaceId/rotations',
                {
                    groupWrite: true,
                    params: areaParams,
                    body: t.Object({ ...rosterCallFields, rotation: rotationSchema }),
                    response: { 200: chainHeadResponse },
                },
                async ({ user, params, body }) =>
                    groups.rotateArea(user.id, params.id, params.workspaceId, body),
            ),
    );
