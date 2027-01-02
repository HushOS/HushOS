// @vitest-environment node
import { Elysia, t } from 'elysia';
import { expect, test } from 'vitest';
import { loadApi } from '@/test/api-app';

/*
 * A response that fails its own schema is the server's bug. Before, the auth and billing error
 * mapping took every ValidationError for the caller's ("Please check your information"), so a
 * broken response read as the person's mistake and was never logged. On a groups route it must
 * carry no code either: the outbox sends an unknown outcome again, but takes a coded refusal
 * (`invalid`) as final and drops the signed call.
 */
test('a response that fails its schema is a 500 on every feature, never a refusal', async () => {
    await loadApi();
    const { requestContext } = await import('@/lib/api/shared.server');
    for (const feature of ['auth', 'billing', 'drive', 'groups', 'invitations']) {
        const app = new Elysia({ prefix: '/api' })
            .use(requestContext)
            .get(
                `/${feature}/probe`,
                { response: { 200: t.Object({ right: t.String() }) } },
                () => ({ wrong: 1 }) as unknown as { right: string },
            );
        const response = await app.handle(new Request(`http://localhost/api/${feature}/probe`));
        expect(response.status, feature).toBe(500);
        const said = await response.text();
        expect(said, feature).not.toContain('check your information');
        expect(JSON.parse(said), feature).not.toHaveProperty('code');
    }
});
