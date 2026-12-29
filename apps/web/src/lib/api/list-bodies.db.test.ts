import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type * as groupKit from '../../../../../packages/groups/test/kit';
import { GROUP_WRITE_HEADER, GROUP_WRITE_PROTOCOL } from '@hushos/groups/protocol';
import { HUSHOS_VERSION } from '@/lib/platform/version';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * The bodies of a family's list are the largest one account can make the server hold, so at most two of its
 * calls are read or handled at once (docs/groups-server.md 4). Asked of the server as it is put together: each
 * request comes in by itself, and what the others hold has to count.
 */
let edge: Edge;
let kit: typeof groupKit;
let handleApiRequest: (request: Request) => Promise<Response>;
beforeAll(async () => {
    edge = await loadEdge({ GROUPS_ENABLED: 'true' });
    // After loadEdge: it opens the database that chose.
    kit = await import('../../../../../packages/groups/test/kit');
    ({ handleApiRequest } = await import('@/lib/api.server'));
});
beforeEach(() => edge.resetDatabase());
afterAll(() => edge.closeDatabase());

/* Somebody who manages a family, sending a list whose body stays open until `end`. */
async function manager() {
    const who = await edge.account();
    const cookie = (await edge.signIn(who)).session!;
    await edge.db.$client.query('delete from account_identities where user_id = $1', [who.userId]);
    const fam = await kit.family(await kit.member({ ...who, workspaceId: '' }));
    return () => {
        const sent = { read: false, end: () => {} };
        const body = new ReadableStream<Uint8Array>(
            {
                pull(controller) {
                    if (sent.read) return;
                    sent.read = true;
                    controller.enqueue(new TextEncoder().encode('{'));
                    sent.end = () => {
                        controller.enqueue(new TextEncoder().encode('}'));
                        controller.close();
                    };
                },
            },
            // Nothing is taken from it before somebody reads.
            { highWaterMark: 0 },
        );
        const answer = handleApiRequest(
            new Request(`http://localhost:5173/api/groups/${fam.groupId}/rosters`, {
                method: 'POST',
                headers: {
                    'hushos-client': `web/${HUSHOS_VERSION}`,
                    [GROUP_WRITE_HEADER]: String(GROUP_WRITE_PROTOCOL),
                    'content-type': 'application/json',
                    origin: 'http://localhost:5173',
                    cookie: `hushos-session=${cookie}`,
                },
                body,
                // @ts-expect-error Node needs this for a streamed body; the DOM types lack it.
                duplex: 'half',
            }),
        );
        return Object.assign(sent, { answer });
    };
}
const reading = (sent: { read: boolean }) => vi.waitFor(() => expect(sent.read).toBe(true));

test('a third list at once is turned away unread, somebody else’s isn’t, and one that ends makes room', async () => {
    const [maya, rita] = [await manager(), await manager()];
    const [first, second] = [maya(), maya()];
    await Promise.all([reading(first), reading(second)]);
    const third = maya();
    // Whichever comes first: its answer, or somebody reading it.
    await Promise.race([third.answer, reading(third)]);
    expect(third.read).toBe(false);
    const refused = await third.answer;
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ code: 'rate-limited' });
    const other = rita();
    await reading(other);
    first.end();
    // Read and handled: no list at all, so it is turned down for that.
    expect((await first.answer).status).toBe(400);
    const fourth = maya();
    await reading(fourth);
    for (const sent of [second, other, fourth]) sent.end();
    const answers = await Promise.all([second.answer, other.answer, fourth.answer]);
    expect(answers.map((answer) => answer.status)).toEqual([400, 400, 400]);
});
