import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { db } from '../../db/src/client';
import {
    closeDatabase,
    createTestFamily,
    holdOwnWorkspace,
    resetDatabase,
} from '../../db/test/helpers';
import { folder, member, root, type Account } from '../test/fixtures';
import * as server from './server';

let owner: Account;
let carol: Account;
let area: string;

beforeEach(async () => {
    await resetDatabase();
    owner = await member();
    carol = await member();
    const family = await createTestFamily({
        organizerId: owner.userId,
        members: [{ userId: carol.userId }],
    });
    area = family.areaIds[0]!;
    for (const { userId } of [owner, carol]) await holdOwnWorkspace({ userId, workspaceId: area });
});
afterEach(() => void vi.restoreAllMocks());
afterAll(closeDatabase);

const gone = { code: 'not-found', status: 404 };
const removeCarol = () =>
    db.$client.query(
        `update group_memberships set state = 'removed', left_at = now() where user_id = $1`,
        [carol.userId],
    );

test('a member removed as they ask for a family folder’s changes isn’t handed what came after', async () => {
    const held = { ...owner, workspaceId: area };
    const top = await root(held);
    const { head } = await server.changes(carol.userId, area, 0);

    // The removal, and a new folder after it, land just before the page is read.
    const read = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementationOnce((async (
        ...page: Parameters<typeof read>
    ) => {
        await removeCarol();
        await folder(held, top);
        return read(...page);
    }) as typeof db.transaction);
    await expect(server.changes(carol.userId, area, head)).rejects.toMatchObject(gone);

    expect((await server.changes(owner.userId, area, head)).changes).toHaveLength(1);
});
