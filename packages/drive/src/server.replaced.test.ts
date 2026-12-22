import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { closeDatabase, createTestAccount, resetDatabase } from '../../db/test/helpers';
import { partsOf } from '../../db/test/kept-device';
import { family, type Family } from '../test/family';
import type { NodeView } from './api';
import { KEPT_CONFIRMS_PER_MINUTE, KEPT_READS_PER_MINUTE } from './protocol';
import * as server from './server';

/*
 * What is kept of a member's batch of a key change is for those who manage the family: nobody else is
 * told of it, by the feed or by a refusal, nor may say it was compared.
 */

vi.mock('./storage', () => ({ objectKey: () => '', primaryStore: () => ({}) }));

let f: Family;
let plans: NodeView;
beforeEach(async () => {
    await resetDatabase();
    f = await family();
    plans = await f.folder(f.top, 'Plans');
    await server.startRotation(f.manager.userId, f.ws, plans.id);
    await f.theirs.rotates(plans.id);
});
afterAll(closeDatabase);

const said = async (userId: string) => (await server.changes(userId, f.ws, 0)).replaced;
const confirm = (userId: string, id = plans.id, changeSeq = 1) =>
    server.confirmReplaced(userId, f.ws, [{ id, changeSeq }]);

test('a manager is told of it and shown whose it was; a member isn’t, and a stranger finds no folder', async () => {
    expect(await said(f.manager.userId)).toBe(true);
    const page = await server.replaced(f.manager.userId, f.ws);
    expect(page.items.map(({ node, replaced }) => [node.id, replaced.parts.length])).toEqual([
        [plans.id, 1],
    ]);
    // The name as it was, with its writer's signature, and who took its place.
    expect(page.items[0]!.replaced.parts[0]).toMatchObject({
        envelope: plans.metadataEnvelope,
        signature: plans.metadataSignature,
        signer: { id: f.manager.userId },
        replacedBy: [{ id: f.member.userId }],
    });
    expect(page.items[0]!.replaced.keys).toMatchObject([{ keyEnvelope: plans.keyEnvelope }]);

    expect(await said(f.member.userId)).toBe(false);
    const no = { status: 403 };
    await expect(server.replaced(f.member.userId, f.ws)).rejects.toMatchObject(no);
    await expect(
        server.replaced(f.member.userId, f.ws, { items: [plans.id] }),
    ).rejects.toMatchObject(no);
    await expect(confirm(f.member.userId)).rejects.toMatchObject(no);
    const stranger = await createTestAccount();
    const none = { code: 'not-found', status: 404 };
    await expect(server.replaced(stranger.userId, f.ws)).rejects.toMatchObject(none);
    await expect(confirm(stranger.userId)).rejects.toMatchObject(none);
    expect(await partsOf(plans.id)).toHaveLength(1);
});

test('one account reads and confirms only so many times a minute', async () => {
    for (let sent = 0; sent < KEPT_READS_PER_MINUTE; sent++)
        await server.replaced(f.manager.userId, f.ws);
    await expect(server.replaced(f.manager.userId, f.ws)).rejects.toMatchObject({ status: 429 });
    // At a change number it doesn't have: refused, and counted all the same.
    for (let sent = 0; sent < KEPT_CONFIRMS_PER_MINUTE; sent++)
        expect((await confirm(f.manager.userId)).results[0]).toMatchObject({ status: 'refused' });
    await expect(confirm(f.manager.userId)).rejects.toMatchObject({ status: 429 });
    expect(await partsOf(plans.id)).toHaveLength(1);
});

test('a confirmation names each item once, and not too many', async () => {
    const { userId } = f.manager;
    const item = { id: plans.id, changeSeq: 1 };
    for (const items of [[], [item, item], Array.from({ length: 201 }, () => item)])
        await expect(server.confirmReplaced(userId, f.ws, items)).rejects.toMatchObject({
            code: 'invalid',
        });
});
