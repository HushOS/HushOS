import '@/lib/server-only';
import * as drive from '@hushos/drive/server';
import { versionsEnv } from '@hushos/env/versions';
import { Elysia, t } from 'elysia';
import {
    shorterTimeResponse,
    versionTimeResponse,
    versionTimeSchema,
} from '@/lib/api/drive-responses.server';
import { guards, uuidSchema } from '@/lib/api/shared.server';

/* How long earlier versions are kept: of somebody's own files, or of a family's folders by any of them. */
const routes = new Elysia()
    .use(guards)
    .guard({ mutation: true, client: true, session: 'drive' }, (app) =>
        app
            .get(
                '/drive/workspaces/:id/version-time',
                { params: t.Object({ id: uuidSchema }), response: { 200: versionTimeResponse } },
                async ({ user, params }) => drive.versionTime(user.id, params.id),
            )
            .get(
                '/drive/workspaces/:id/version-time/shorter',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({ keep: versionTimeSchema }),
                    response: { 200: shorterTimeResponse },
                },
                async ({ user, params, query }) =>
                    drive.shorterVersionTime(user.id, params.id, query.keep),
            )
            .put(
                '/drive/workspaces/:id/version-time',
                {
                    params: t.Object({ id: uuidSchema }),
                    // `shown`: the time that was chosen as they were asked. Apps up to 1.16.0 don't say.
                    body: t.Object({
                        keep: versionTimeSchema,
                        shown: t.Optional(versionTimeSchema),
                    }),
                    response: { 200: versionTimeResponse },
                },
                async ({ user, params, body }) =>
                    drive.chooseVersionTime(user.id, params.id, body.keep, body.shown),
            ),
    );

/*
 * Not there while DRIVE_KEEP_VERSIONS_ENABLED is off, its default: it answers as any route this server doesn't
 * have. The type says what is there when it is on.
 */
export const versionTimeApi = (
    versionsEnv.DRIVE_KEEP_VERSIONS_ENABLED ? routes : new Elysia()
) as typeof routes;
