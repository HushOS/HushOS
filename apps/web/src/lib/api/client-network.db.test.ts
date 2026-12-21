import { client } from '@hushos/crypto/server';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * A host on IPv6 has a whole /64 of addresses to ask from. Every limit keyed on where a request
 * came from has to see one client, or changing address starts it over. Through the HTTP edge,
 * against Postgres, with the limits as they are.
 */
let edge: Edge;
/* The client address each checkout was started with, as the route handed it to billing. */
const checkouts: string[] = [];
beforeAll(async () => {
    vi.doMock('@hushos/billing/server', async (importOriginal) => ({
        ...(await importOriginal<Record<string, unknown>>()),
        startCheckout: async (_user: unknown, _product: string, address: string) => {
            checkouts.push(address);
            return { url: 'https://polar.example/checkout' };
        },
    }));
    edge = await loadEdge();
});
beforeEach(() => edge.resetDatabase());
afterAll(() => edge.closeDatabase());

const HOST = (n: number) => `2001:db8:1:2::${(n + 1).toString(16)}`;
const NEIGHBOUR = '2001:db8:1:3::1';

/* The statuses of `count` requests, each from another address of one /64, then one from the next /64. */
async function rotating(count: number, send: () => Promise<{ status: number }>) {
    const statuses: number[] = [];
    for (let n = 0; n < count; n++) {
        edge.state.address = HOST(n);
        statuses.push((await send()).status);
    }
    edge.state.address = NEIGHBOUR;
    return { statuses, neighbour: (await send()).status };
}

describe('one IPv6 host, changing address with every request', () => {
    test('gets ten password attempts at an account, not ten for each address', async () => {
        const { email } = await edge.account();
        const { statuses, neighbour } = await rotating(11, () =>
            edge.call('POST', '/login/start', {
                email,
                startLoginRequest: client.startLogin({ password: 'a wrong guess' })
                    .startLoginRequest,
            }),
        );
        expect(statuses).toEqual([...Array<number>(10).fill(200), 429]);
        expect(neighbour).toBe(200);
    });

    test('gets 120 account requests a minute', async () => {
        const { statuses, neighbour } = await rotating(121, () =>
            edge.call('POST', '/register/verify', { token: 'a'.repeat(43) }),
        );
        expect(statuses).toEqual([...Array<number>(120).fill(400), 429]);
        expect(neighbour).toBe(400);
    });

    test('gets 120 looks a minute at which addresses have an account, over all its accounts', async () => {
        // Sixty for each account, so three accounts to pass the client's own limit.
        const cookies: string[] = [];
        for (let n = 0; n < 3; n++) {
            edge.state.address = `198.51.100.${n}`;
            cookies.push((await edge.signIn(await edge.account())).session!);
        }
        let sent = 0;
        const { statuses, neighbour } = await rotating(119, () =>
            edge.call(
                'POST',
                '/contacts/lookup',
                { email: 'nobody@hush.example' },
                { cookie: cookies[sent++ % 3]! },
            ),
        );
        // The request limit above is the same 120 a minute: one short of it, both still answer.
        expect(statuses).not.toContain(429);
        expect(neighbour).not.toBe(429);
        const { authRepository } = await import('@hushos/db');
        const { createHash } = await import('node:crypto');
        const bucket = (key: string) => createHash('sha256').update(key).digest();
        // What the lookups' own limit counted: all of them, on the network.
        const lookups = bucket('contacts:lookup:address:2001:db8:1:2::/64');
        expect(await authRepository.rateLimitHasRoom(lookups, 120)).toBe(true);
        expect(await authRepository.rateLimitHasRoom(lookups, 119)).toBe(false);
    }, 60_000);
});

test('a checkout is started with the exact address, which Polar reads tax and currency from', async () => {
    const { session } = await edge.signIn(await edge.account());
    edge.state.address = '2001:db8:1:2::77';
    const reply = await edge.call(
        'POST',
        '/billing/checkout',
        { productId: 'pro' },
        { cookie: session, api: '/api' },
    );
    expect(reply.status).toBe(200);
    expect(checkouts).toEqual(['2001:db8:1:2::77']);
});
