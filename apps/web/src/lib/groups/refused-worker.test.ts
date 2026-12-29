// @vitest-environment node
import type * as Crypto from '@hushos/crypto';
import { createBrowserCryptoTransport } from '@hushos/auth/crypto-transport';
import { afterAll, expect, test, vi } from 'vitest';
import type { GroupContext } from './context';
import { drawable, keepAreas } from './kept-state';
import { createFamily, stageChange } from './outbox';
import { closesFamily, type FailedSync } from './refused';
import { familyServer } from './server-testkit';
import { createMemoryGroupStore } from './store';
import { syncAll, syncGroup } from './sync';

/*
 * A member list the server served that doesn't hold, all the way from the server to the page: the
 * crypto session judges it, the browser's worker and transport carry the verdict, and the family's
 * check acts on it. Any step that made another error of it would leave a refused family on screen.
 */
const inside = vi.hoisted(() => ({ session: null as unknown }));
vi.mock('@hushos/crypto', async (actual) => {
    const real = await actual<typeof Crypto>();
    // The worker's own session is the test's: a real one, unlocked.
    return {
        ...real,
        createCryptoSession: () =>
            (inside.session as ReturnType<typeof real.createCryptoSession>) ??
            real.createCryptoSession(),
    };
});
vi.setConfig({ testTimeout: 30_000 });
afterAll(() => vi.unstubAllGlobals());

/* The same device, asked through the worker's own message handler and the page's transport. */
async function throughTheWorker(ctx: GroupContext): Promise<GroupContext> {
    inside.session = {
        handle: ({ operation, input }: { operation: never; input: never }) =>
            ctx.rpc(operation, input),
        reset: () => {},
    };
    const page = { onmessage: null as ((event: MessageEvent) => void) | null };
    const worker = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        postMessage: (data: unknown) =>
            page.onmessage?.({ data: structuredClone(data) } as MessageEvent),
    };
    vi.stubGlobal('self', worker);
    await import('@hushos/auth/worker');
    inside.session = null;
    const transport = createBrowserCryptoTransport(
        () =>
            Object.assign(page, {
                postMessage: (data: unknown) =>
                    worker.onmessage!({ data: structuredClone(data) } as MessageEvent),
                terminate: () => {},
            }) as unknown as Worker,
    );
    return {
        ...ctx,
        rpc: ((operation: never, input: never) =>
            transport.request(operation, input)) as unknown as GroupContext['rpc'],
    };
}

test('a member list with a broken signature withdraws the family, and what a launch would have drawn of it', async () => {
    const server = await familyServer();
    const store = createMemoryGroupStore();
    const ctx = await throughTheWorker(await server.device(store));
    const { groupId } = await createFamily(ctx, 'Lindqvist');
    const listed = [{ id: groupId, state: 'active' }] as never;

    const checked = (await syncAll(ctx, listed)).get(groupId);
    if (checked?.status !== 'accepted') throw new Error(checked?.status);
    await keepAreas(ctx, groupId, 'Lindqvist', checked.areas);
    const [drawn] = await drawable(ctx);
    const guard = await ctx.guard.read(groupId);
    await expect(
        ctx.rpc('groupOpenDevice', { userId: ctx.userId, ...drawn!, guard: guard! }),
    ).resolves.toEqual({ areas: [{ workspaceId: server.workspaceId(), family: 'Lindqvist' }] });

    // The next list, from another of her devices, with junk where its signature goes.
    const other = await server.device();
    expect((await syncGroup(other, groupId)).status).toBe('accepted');
    await stageChange(other, groupId, { kind: 'area', name: 'Photos' });
    const { rosters } = ctx.api;
    ctx.api.rosters = async (...asked) => {
        const page = await rosters(...asked);
        const last = page.rosters.at(-1);
        if (last) last.signature = { ...last.signature, ed25519: 'A'.repeat(86) };
        return page;
    };
    const refused = (await syncAll(ctx, listed)).get(groupId);
    expect(refused).toMatchObject({ error: expect.stringMatching(/not signed by the group key/) });
    expect(closesFamily(refused as FailedSync)).toBe(true);
    expect(await drawable(ctx)).toEqual([]);
});
