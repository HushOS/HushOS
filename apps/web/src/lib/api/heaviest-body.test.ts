// @vitest-environment node
import { ROTATION_REQUEST_BYTES } from '@hushos/drive/protocol';
import { Elysia, type AnySchema } from 'elysia';
import { expect, test, vi } from 'vitest';
import { ROTATION_BODY_BYTES, bodyCap } from '@/lib/platform/server/body-caps';
import { loadApi, type ApiRoute } from '@/test/api-app';

/*
 * The heaviest body a route's own schema accepts, against its cap.
 *
 * Clients send a rotation page in parts of at most ROTATION_REQUEST_BYTES, but a node is never
 * cut, so one heavy node is a request of its own. If the server's cap were below the heaviest node
 * its own schema accepts, that node could never be re-keyed and the rotation would stall for good.
 * The heaviest node is built from the route's schema itself: every optional field present, every
 * array at its maxItems, every string at its maxLength, so a raised bound fails here first.
 */

type Schema = {
    anyOf?: Schema[];
    const?: unknown;
    enum?: string[];
    type?: string;
    properties?: Record<string, Schema>;
    items?: Schema;
    maxItems?: number;
    uniqueItems?: boolean;
    maxLength?: number;
    pattern?: string;
    maximum?: number;
};

const UUID = '00000000-0000-4000-8000-000000000000';

function heaviest(schema: Schema, at: string): unknown {
    if ('const' in schema) return schema.const;
    if (schema.enum) return schema.enum.reduce((a, b) => (b.length > a.length ? b : a));
    if (schema.anyOf)
        return schema.anyOf
            .map((variant) => heaviest(variant, at))
            .reduce((a, b) => (JSON.stringify(b).length > JSON.stringify(a).length ? b : a));
    switch (schema.type) {
        case 'object':
            return Object.fromEntries(
                Object.entries(schema.properties ?? {}).map(([key, field]) => [
                    key,
                    heaviest(field, `${at}.${key}`),
                ]),
            );
        case 'array': {
            if (schema.maxItems === undefined) throw new Error(`${at} has no maxItems`);
            if (schema.uniqueItems) throw new Error(`${at} needs distinct items`);
            const item = heaviest(schema.items!, `${at}[]`);
            return Array.from({ length: schema.maxItems }, () => item);
        }
        case 'string':
            // Only an address's pattern has one.
            if (schema.pattern?.includes('@')) return `${'a'.repeat(64)}@${'a.'.repeat(94)}a`;
            if (schema.maxLength !== undefined) return 'A'.repeat(schema.maxLength);
            if (schema.pattern?.startsWith('^[0-9a-f]{8}-')) return UUID;
            if (schema.pattern === '^[0-9]{1,16}$') return '9'.repeat(16);
            throw new Error(`${at} has no maxLength`);
        case 'integer':
        case 'number':
            return schema.maximum ?? Number.MAX_SAFE_INTEGER;
        case 'boolean':
            return false;
        case 'null':
            return null;
        default:
            throw new Error(`${at} has a type this test does not size: ${schema.type}`);
    }
}

async function bodySchema(path: string) {
    // Off by default; on here, for the route and the longer bodies that come with it.
    vi.stubEnv('DRIVE_PAST_KEYS_ENABLED', 'true');
    const app = await loadApi();
    const route = (app.routes as unknown as (ApiRoute & { hooks: { body?: Schema } })[]).find(
        (r) => r.method === 'POST' && r.path === path,
    );
    return route!.hooks.body!;
}
/* What a body weighs, once the route's own schema has taken it: one a client may really send. */
async function weightOf(body: unknown, schema: Schema) {
    const json = JSON.stringify(body);
    const check = new Elysia().post('/', { body: schema as AnySchema }, () => 'ok');
    const reply = await check.handle(
        new Request('http://localhost/', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: json,
        }),
    );
    expect(reply.status).toBe(200);
    return new TextEncoder().encode(json).length;
}

test('the heaviest node the rotation route accepts fits under its body cap', async () => {
    const body = await bodySchema('/api/drive/nodes/:id/rotation/nodes');
    const size = await weightOf(
        {
            workspaceId: heaviest(body.properties!.workspaceId!, 'workspaceId'),
            nodes: [heaviest(body.properties!.nodes!.items!, 'nodes[]')],
            // The lattice halves of all its records and lists, as many as one request brings.
            halves: heaviest(body.properties!.halves!, 'halves'),
        },
        body,
    );
    // Nearly all of it a thousand hybrid shares.
    expect(size).toBeGreaterThan(ROTATION_REQUEST_BYTES);
    // And any part a client makes of lighter nodes fits too.
    expect(ROTATION_REQUEST_BYTES).toBeLessThanOrEqual(ROTATION_BODY_BYTES);
    expect(size).toBeLessThanOrEqual(ROTATION_BODY_BYTES);
});

/*
 * Every operator's key in one call: refused for its weight, nobody could report anything here. And every
 * write that brings the lattice halves of its signatures, as many as its records may need.
 */
test.each([
    '/drive/reports',
    '/drive/add-links/reports',
    '/admin/reports/:id/keys',
    '/drive/workspaces/:id/root',
    '/drive/folders',
    '/drive/nodes/:id/metadata',
    '/drive/nodes/:id/copy',
    '/drive/uploads',
    '/drive/uploads/:id/parts',
    '/drive/uploads/begin-batch',
    '/drive/uploads/attach-batch',
    '/drive/uploads/:id/attach',
    '/drive/add-links/waiting/take-in',
    '/drive/workspaces/:id/versions/restore',
])('the heaviest body of %s fits under its cap', async (path) => {
    const body = await bodySchema(`/api${path}`);
    const size = await weightOf({ ...(heaviest(body, 'body') as object) }, body);
    expect(size).toBeLessThanOrEqual(bodyCap('POST', path.replace(':id', UUID)).bytes);
});
