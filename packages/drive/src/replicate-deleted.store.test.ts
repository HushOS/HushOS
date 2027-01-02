import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { driveRepository } from '@hushos/db';
import { describe, expect, test } from 'vitest';
import {
    answer,
    betweenTwoBuckets,
    both,
    CLOSE,
    copy,
    expectNoCopy,
    later,
    PART,
    primary,
    purge,
    replica,
    rows,
    store,
    stored,
    uploadsOpen,
    watched,
    type Stored,
} from '../test/replica';
import { deleteObjects, sweepCopies, sweepOrphans } from './jobs';
import type { ObjectStore } from './storage';

/*
 * What the two stores hold of a file that was deleted, whenever that was. The copies themselves are in
 * replicate.store.test.ts; this is a file of its own so that it runs beside them.
 */

betweenTwoBuckets();

/*
 * Whatever a worker was at when it was killed, and whenever the file was deleted: once every deletion
 * has run its course nothing of the file is at either store. Each request to the replica is a step, and
 * the worker is killed before it was sent, or after it was answered and before the worker knew.
 */
describe('nothing of a deleted file stays', () => {
    const DELETED = {
        deleted: purge,
        'lost at the primary, then deleted': async (object: Stored) => {
            await driveRepository.recordObjectAudit(object.objectId, 'missing');
            await primary.store.delete(object.key);
            await purge(object);
        },
        'deleted while no replica was configured': async (object: Stored) => {
            await purge(object);
            await deleteObjects({ primary: primary.store, replica: null });
        },
    };
    const killed = (
        at: number,
        when: 'before' | 'after',
        meanwhile?: () => Promise<void>,
    ): { to: ObjectStore; steps: () => number } => {
        let step = 0;
        let dead = false;
        // Several parts are under way at once, so each request keeps its own number.
        const steps = new WeakMap<object, number>();
        const tell = (now: 'before' | 'after') => async (command: unknown) => {
            if (now === 'before' && !dead) steps.set(command as object, ++step);
            if (!dead && steps.get(command as object) === at && now === when) {
                dead = true;
                await meanwhile?.();
            }
            if (dead) throw new Error('Killed.');
        };
        const to = watched(replica.store, { before: tell('before'), after: tell('after') });
        return { to, steps: () => step };
    };
    async function everythingRun() {
        for (let round = 0; round < 2; round++) {
            await deleteObjects(both());
            for (const which of ['small', 'large'] as const) await copy(which);
        }
        await later();
        await deleteObjects(both());
        await sweepCopies(
            { replica: replica.store },
            { now: new Date(Date.now() + 1.1 * 24 * 3600 * 1000) },
        );
    }

    const cases = Object.entries(DELETED).flatMap(([how, remove]) =>
        (['before', 'between', 'after'] as const).flatMap((moment) =>
            (['small', 'large'] as const).map((which) => ({ how, remove, moment, which })),
        ),
    );
    test.each(cases)(
        '$how $moment a $which copy that is killed at any step',
        { timeout: 180_000 },
        async ({ remove, moment, which }) => {
            // A small one of one part goes over whole.
            const parts = which === 'large' ? 3 : 1;
            await stored(parts);
            const whole = killed(Infinity, 'before');
            await copy(which, { to: whole.to });
            // Else nothing below was tried.
            expect(whole.steps()).toBeGreaterThanOrEqual(which === 'large' ? 8 : 1);
            for (let at = 1; at <= whole.steps(); at++)
                for (const when of ['before', 'after'] as const) {
                    const object = await stored(parts);
                    const step = `step ${at}, ${when}`;
                    if (moment === 'before') await remove(object);
                    const { to } = killed(
                        at,
                        when,
                        moment === 'between' ? () => remove(object) : undefined,
                    );
                    await copy(which, { to });
                    if (moment === 'after') await remove(object);
                    await everythingRun();
                    expect(await replica.store.head(object.key), step).toBeNull();
                    expect(await primary.store.head(object.key), step).toBeNull();
                    expect(await uploadsOpen(object.key), step).toEqual([]);
                    expect(
                        await rows(
                            'select object_id from drive_object_deletions where done_at is null',
                        ),
                        step,
                    ).toEqual([]);
                }
        },
    );

    test('nor of one whose only copy was gone before it could be copied', async () => {
        const object = await stored(4);
        await purge(object);
        await primary.store.delete(object.key);
        expect(await copy('large')).toMatchObject({ dropped: 1, failed: 0 });
        expect(await deleteObjects(both())).toMatchObject({ primaries: 1, waiting: 0 });
    });

    test('nor of one whose primary is not what was stored, which is said', async () => {
        const object = await stored(4);
        await store(primary.store, object.key, object.bytes.subarray(0, 3 * PART));
        // While a file has it, it is a fault, and stays one.
        const live = await copy('large');
        expect(live).toMatchObject({ copied: 0, dropped: 0, failed: 1, wrongSize: 0 });
        expect(live.failures[0]!.error).toContain(`${3 * PART} bytes of ${object.bytes.length}`);

        await purge(object);
        // Not on a store's word that it can't say.
        const silent = watched(primary.store, {
            before(command) {
                if (command instanceof HeadObjectCommand) throw answer(500);
            },
        });
        expect(await copy('large', { from: silent })).toMatchObject({ failed: 1, dropped: 0 });
        expect(await deleteObjects(both())).toMatchObject({ primaries: 0, waiting: 1 });

        expect(await copy('large')).toMatchObject({
            copied: 0,
            failed: 0,
            dropped: 1,
            wrongSizes: [
                {
                    object: object.objectId,
                    bytes: 3 * PART,
                    expected: object.bytes.length,
                },
            ],
        });
        expect(await deleteObjects(both())).toMatchObject({ primaries: 1, waiting: 0 });
        expect(await primary.store.head(object.key)).toBeNull();
        await expectNoCopy(object);
    });

    test('nor what a version from before copied and did not say, deleted while there was no replica', async () => {
        const object = await stored(4);
        await store(replica.store, object.key, object.bytes);
        await purge(object);
        await rows('update drive_object_deletions set copy_begun = null');
        expect(await deleteObjects({ ...both(), replica: null })).toMatchObject({ primaries: 1 });
        expect(await deleteObjects(both())).toMatchObject({ reopened: 1 });
        await later();
        expect(await deleteObjects(both())).toMatchObject({ replicas: 1 });
        await expectNoCopy(object);
    });

    test('nor what comes to the primary after its deletion was over', async () => {
        const [over, open] = [await stored(1), await stored(1)];
        for (const object of [over, open]) await purge(object);
        await rows(CLOSE, over.objectId);
        await store(primary.store, over.key, over.bytes);
        // The other waits for its copy: what the primary has is the only one.
        const now = new Date(Date.now() + 8 * 24 * 3600 * 1000);
        await sweepOrphans({ primary: primary.store, replica: null }, { now });
        expect(await primary.store.head(over.key)).toBeNull();
        expect(await primary.store.head(open.key)).not.toBeNull();
    });

    test('nor what a version from before wrote or closed', async () => {
        const [closed, written] = [await stored(4), await stored(4)];
        for (const { key, bytes } of [closed, written]) await store(replica.store, key, bytes);
        for (const object of [closed, written]) {
            await driveRepository.recordObjectAudit(object.objectId, 'missing');
            await purge(object);
        }
        // As its web app wrote the rows: without the new columns.
        await rows('update drive_object_deletions set copy_begun = null, ciphertext_size = null');
        await rows(CLOSE, closed.objectId);
        expect(await deleteObjects(both())).toMatchObject({ primaries: 1, reopened: 1 });
        // The undo window is kept, and the rows are opened once.
        expect(await deleteObjects(both())).toMatchObject({ replicas: 0, reopened: 0 });
        await later();
        expect(await deleteObjects(both())).toMatchObject({ replicas: 2, reopened: 0 });
        for (const object of [closed, written]) await expectNoCopy(object);
    });
});
