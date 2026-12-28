import '@/lib/server-only';
import * as drive from '@hushos/drive/server';
import { storageEnv } from '@hushos/env/storage';
import { Elysia, t } from 'elysia';
import { restoreVersionsResponse } from '@/lib/api/drive-responses.server';
import { guards, halvesSchema, restoredVersionSchema, uuidSchema } from '@/lib/api/shared.server';

/* Earlier versions as new ones on top, of the same stored bytes: per-file results, in order. */
const routes = new Elysia()
    .use(guards)
    .guard({ mutation: true, client: true, session: 'drive' }, (app) =>
        app.post(
            '/drive/workspaces/:id/versions/restore',
            {
                params: t.Object({ id: uuidSchema }),
                body: t.Object({
                    files: t.Array(restoredVersionSchema, { minItems: 1, maxItems: 200 }),
                    halves: halvesSchema(200),
                }),
                response: { 200: restoreVersionsResponse },
            },
            async ({ user, params, body }) =>
                drive.restoreVersions(user.id, params.id, body.files, body.halves),
        ),
    );

/*
 * Not there while DRIVE_PAST_KEYS_ENABLED is off, its default: it answers as any route this server doesn't
 * have, so no two versions of a file come to share their bytes. The type says what is there when it is on.
 */
export const restoreVersionsApi = (
    storageEnv.DRIVE_PAST_KEYS_ENABLED ? routes : new Elysia()
) as typeof routes;
