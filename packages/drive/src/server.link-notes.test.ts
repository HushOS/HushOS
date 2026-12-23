import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { familySharesRepository } from '@hushos/db';
import { db } from '../../db/src/client';
import { closeDatabase, resetDatabase } from '../../db/test/helpers';
import { family, type Family } from '../test/family';
import { folder, link, member, root } from '../test/fixtures';
import type { NodeView } from './api';
import * as server from './server';

/*
 * A link's private note is its maker's: they alone are served it and may write it. Not whoever opens
 * the link, not the others in a family, not its managers, and not the one whose key change sealed the
 * link again. It is sealed, so what leaks is that there is one; that is theirs to know too.
 */

vi.mock('./storage', () => ({ objectKey: () => '', primaryStore: () => ({}) }));

const ADDRESS = '203.0.113.7';
const sealed = () => randomBytes(442).toString('base64url');
/* That an answer has the note nowhere: neither a field for one nor the note itself. */
function withoutNote(answer: unknown, note: string) {
    const said = JSON.stringify(answer);
    expect(said).not.toContain(note);
    // Field names alone: what else is sealed is random, and may spell anything.
    expect(said.match(/"\w+":/g)?.filter((name) => /note/i.test(name))).toEqual([]);
}
beforeEach(resetDatabase);
afterAll(closeDatabase);

async function refusal(promise: Promise<unknown>) {
    const error = await promise.then(
        () => null,
        (caught: unknown) => caught,
    );
    if (!(error instanceof server.DriveError)) throw new Error('expected a DriveError');
    return { status: error.status, code: error.code };
}
async function stored(id: string) {
    const { rows } = await db.$client.query<{ note_envelope: Buffer | null }>(
        'select note_envelope from drive_links where id = $1',
        [id],
    );
    return rows[0]!.note_envelope?.toString('base64url') ?? null;
}

describe('on a link in My files', () => {
    async function noted() {
        const owner = await member();
        const shared = await folder(owner, await root(owner));
        const token = await link(owner, shared);
        const at = [owner.userId, owner.workspaceId] as const;
        const { links } = await server.listNodeLinks(...at, shared.id);
        const { id, keyEpoch } = links[0]!;
        const change = (input: Omit<Parameters<typeof server.updateLink>[3], 'keyEpoch'>) =>
            server.updateLink(...at, id, { keyEpoch, ...input });
        return { owner, shared, token, at, id, keyEpoch, change };
    }

    test('its maker finds it wherever they see the link, and clears it', async () => {
        const { owner, shared, at, change } = await noted();
        const note = sealed();
        expect((await change({ noteEnvelope: note })).link.noteEnvelope).toBe(note);
        expect((await server.listNodeLinks(...at, shared.id)).links[0]!.noteEnvelope).toBe(note);
        expect((await server.listSharedByMe(owner.userId)).links[0]!.noteEnvelope).toBe(note);
        expect((await change({ noteEnvelope: null })).link.noteEnvelope).toBeNull();
        expect((await server.listNodeLinks(...at, shared.id)).links[0]!.noteEnvelope).toBeNull();
    });

    test('whoever opens the link is served no trace of it', async () => {
        const { shared, token, change } = await noted();
        const note = sealed();
        await change({ noteEnvelope: note });
        const answers = [
            await server.openLink(token, ADDRESS),
            await server.linkChildren(token, ADDRESS, shared.id),
        ];
        expect(answers[0]).toMatchObject({ node: { id: shared.id } });
        withoutNote(answers, note);
    });

    test('an app that knows no notes changes the password and the end date, and it stays', async () => {
        const { id, change } = await noted();
        const note = sealed();
        await change({ noteEnvelope: note });
        await change({
            seal: {
                linkEnvelope: randomBytes(72).toString('base64url'),
                linkSalt: randomBytes(16).toString('base64url'),
                hasPassword: true,
            },
        });
        await change({ expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
        expect(await stored(id)).toBe(note);
    });

    test('it is written on a link that a key change left behind, whatever epoch the app names', async () => {
        const { at, id, keyEpoch } = await noted();
        const note = sealed();
        await server.updateLink(...at, id, { keyEpoch: keyEpoch + 5, noteEnvelope: note });
        expect(await stored(id)).toBe(note);
        // An end date beside it is still held to the epoch the link was served under.
        expect(
            await refusal(
                server.updateLink(...at, id, {
                    keyEpoch: keyEpoch + 5,
                    expiresAt: null,
                    noteEnvelope: null,
                }),
            ),
        ).toMatchObject({ status: 409 });
        expect(await stored(id)).toBe(note);
    });

    test('a form saved as it was changes nothing, and still says when the link did', async () => {
        const { shared, at, id, keyEpoch, change } = await noted();
        const later = new Date(Date.now() + 86_400_000).toISOString();
        await change({ expiresAt: later, noteEnvelope: sealed() });
        const [before] = (await server.listNodeLinks(...at, shared.id)).links;
        expect((await change({})).link).toEqual(before);
        expect(await refusal(server.updateLink(...at, id, { keyEpoch: keyEpoch + 5 }))).toEqual({
            status: 409,
            code: 'stale',
        });
        // As a key change leaves an item no key opens.
        await db.$client.query(
            `insert into drive_kept_keys
                (node_id, replaced_seq, workspace_id, key_envelope, key_epoch, parent_id,
                 parent_key_epoch, by_other, repaired, frozen)
             values ($1, 1, $2, $3, $4, $5, 1, false, false, true)`,
            [shared.id, at[1], randomBytes(72), shared.keyEpoch, shared.parentId],
        );
        expect(await refusal(change({}))).toMatchObject({ code: 'frozen' });
    });

    test('any other length is refused: it would tell a long note from a short one', async () => {
        const { id, change } = await noted();
        for (const length of [72, 441, 443])
            expect(
                await refusal(change({ noteEnvelope: randomBytes(length).toString('base64url') })),
            ).toMatchObject({ status: 400 });
        expect(await stored(id)).toBeNull();
    });
});

describe('on a link in a family folder', () => {
    let f: Family;
    let plans: NodeView;
    let made: { id: string; keyEpoch: number };
    const note = sealed();

    /* The manager's link, listed by themselves with its note. */
    beforeEach(async () => {
        f = await family();
        plans = await f.folder(f.top, 'Plans');
        await f.letsShare();
        const { client } = await f.browser(await f.device(), { shares: true });
        const { children } = await client.listFolder(f.top.id);
        const row = children.find(({ id }) => id === plans.id)!;
        made = (await client.createLink(row, { password: null, expiresAt: null })).link;
        await write(f.manager.userId, note);
    });
    const write = (userId: string, noteEnvelope: string | null) =>
        server.updateLink(userId, f.ws, made.id, { keyEpoch: made.keyEpoch, noteEnvelope });
    const listed = async (userId: string) =>
        (await server.listNodeLinks(userId, f.ws, plans.id)).links;
    /* As a key change by the manager leaves a member's link: sealed by the manager, still hers. */
    const hersSealedAgain = () =>
        db.$client.query(
            'update drive_links set shared_by = $1, granter_user_id = $2 where id = $3',
            [f.member.userId, f.manager.userId, made.id],
        );

    test('another member is listed the link without it, and can’t write one', async () => {
        expect(await listed(f.manager.userId)).toMatchObject([{ id: made.id, noteEnvelope: note }]);
        const theirs = await listed(f.member.userId);
        expect(theirs).toMatchObject([{ id: made.id }]);
        expect(theirs[0]).not.toHaveProperty('noteEnvelope');
        await refusal(write(f.member.userId, sealed()));
        expect(await stored(made.id)).toBe(note);
    });

    test('a manager who sealed a member’s link again neither sees, writes nor clears hers', async () => {
        await hersSealedAgain();
        const { userId } = f.manager;
        expect(await listed(f.member.userId)).toMatchObject([{ noteEnvelope: note }]);
        for (const noteEnvelope of [sealed(), null])
            expect(await refusal(write(userId, noteEnvelope))).toMatchObject({ status: 403 });

        // What a manager may change answers without it, and leaves it.
        const later = new Date(Date.now() + 86_400_000).toISOString();
        const changed = await server.updateLink(userId, f.ws, made.id, {
            keyEpoch: made.keyEpoch,
            expiresAt: later,
        });
        expect(changed.link).toMatchObject({ expiresAt: later });

        const { rotation } = await server.startRotation(userId, f.ws, plans.id);
        const answers = {
            links: await listed(userId),
            sharedByMe: await server.listSharedByMe(userId),
            grants: await server.workspaceGrants(userId, f.ws),
            family: await familySharesRepository.listFamilyShares(f.groupId, userId),
            work: await server.rotationWork(userId, f.ws, rotation.nodeId),
        };
        expect(answers.links).toHaveLength(1);
        expect(answers.family!.links).toHaveLength(1);
        expect(answers.work.nodes.flatMap(({ links }) => links)).toHaveLength(1);
        withoutNote([changed, answers], note);
        expect(await stored(made.id)).toBe(note);
    });

    test('it is still there after a key change', async () => {
        const { client } = await f.browser(await f.device(), { shares: true });
        await server.startRotation(f.manager.userId, f.ws, plans.id);
        await client.walkRotation((await f.running())!);
        expect(await f.running()).toBeNull();
        const [after] = await listed(f.manager.userId);
        expect(after).toMatchObject({ id: made.id, noteEnvelope: note });
        expect(after!.keyEpoch).toBeGreaterThan(made.keyEpoch);
    });
});
