import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, expect, test, vi } from 'vitest';
import { judgeKept } from '../../crypto/src/drive/kept';
import { rotationsRepository as rotations } from '@hushos/db';
import { closeDatabase, resetDatabase } from '../../db/test/helpers';
import { account, driveOf, garbage, holdKey, nameless, rowOf } from '../../db/test/kept-device';
import * as server from './server';

/*
 * What this server really answers for what it kept, byte for byte, beside the key it opens under:
 * crates/hushos-core/fixtures/kept-reply.json. The phones' tests serve it to their own apps, which
 * must hand it to the core as it came. UPDATE_KEPT_REPLY=1 writes it again.
 */

vi.mock('./storage', () => ({ objectKey: () => 'none', primaryStore: () => ({}) }));

const FIXTURE = new URL('../../../crates/hushos-core/fixtures/kept-reply.json', import.meta.url);

afterAll(closeDatabase);

/* Every field an answer has, at any depth, and what kind of value it holds. */
function shape(value: unknown, at = '', found = new Set<string>()) {
    if (Array.isArray(value)) for (const entry of value) shape(entry, `${at}[]`, found);
    else if (value !== null && typeof value === 'object')
        for (const [name, entry] of Object.entries(value)) shape(entry, `${at}.${name}`, found);
    else found.add(`${at}: ${value === null ? 'null' : typeof value}`);
    return [...found].sort();
}

test('what is kept is answered in the shape the phones were tested with', async () => {
    await resetDatabase();
    const owner = await account();
    const carol = await account();
    await holdKey(owner.workspaceId, owner.userId);
    const drive = driveOf(owner.workspaceId, owner.userId);
    const top = await drive.root();
    const from = await drive.folder(top, 'From');
    const to = await drive.folder(top, 'To');
    const honest = await drive.file(from, 'honest.txt');
    const lost = await drive.file(from, 'lost.txt');
    const renamed = await drive.file(from, 'renamed.txt');
    await drive.move(honest, to, carol.userId);
    await drive.move(lost, to, carol.userId, { envelope: garbage() });
    await drive.rename(renamed, carol.userId, garbage(300));
    // Names nothing ever opened, one of them taken along by a key change.
    const unnamed = await drive.file(from, 'unnamed.txt');
    const marked = await drive.file(from, 'marked.txt');
    await nameless(unnamed.id);
    await nameless(marked.id, true);
    for (const item of [unnamed, marked]) await drive.move(item, to, carol.userId);
    // And an item set aside as a key change went by.
    const frozen = await drive.file(from, 'frozen.txt');
    await drive.move(frozen, to, carol.userId, { envelope: garbage() });
    const change = { workspaceId: owner.workspaceId, rootId: frozen.id, userId: owner.userId };
    const started = await rotations.startRotation({
        workspaceId: owner.workspaceId,
        nodeId: frozen.id,
        startedBy: owner.userId,
    });
    if (started.status !== 'ok') throw new Error(started.status);
    const { targetEpoch } = started.rotation;
    const [done] = await rotations.freezeNodes({
        ...change,
        targetEpoch,
        nodes: [{ id: frozen.id, changeSeq: Number((await rowOf(frozen.id)).changeSeq) }],
    });
    if (done!.status !== 'ok') throw new Error(done!.status);
    expect(await rotations.finishRotation({ ...change, targetEpoch })).toBe(true);

    const reply = JSON.stringify(await server.kept(owner.userId, owner.workspaceId));
    if (process.env.UPDATE_KEPT_REPLY)
        writeFileSync(
            FIXTURE,
            `${JSON.stringify(
                {
                    workspaceId: owner.workspaceId,
                    workspaceKey: Buffer.from(drive.workspaceKey).toString('base64url'),
                    items: {
                        honest: honest.id,
                        lost: lost.id,
                        renamed: renamed.id,
                        unnamed: unnamed.id,
                        marked: marked.id,
                        frozen: frozen.id,
                        from: from.id,
                        by: carol.userId,
                    },
                    reply,
                },
                null,
                4,
            )}\n`,
        );
    expect(shape(JSON.parse(reply))).toEqual(
        shape(JSON.parse((JSON.parse(readFileSync(FIXTURE, 'utf8')) as { reply: string }).reply)),
    );
    const { verdicts } = await judgeKept({
        workspaceId: owner.workspaceId,
        workspaceKeys: [{ version: 1, key: drive.workspaceKey }],
        family: null,
        page: JSON.parse(reply),
    });
    expect(Object.fromEntries(verdicts.map((verdict) => [verdict.id, verdict.do]))).toEqual({
        [honest.id]: 'confirm',
        [lost.id]: 'repair',
        [renamed.id]: 'repair',
        [unnamed.id]: 'repair',
        [marked.id]: 'confirm',
        [frozen.id]: 'repair',
    });
});
