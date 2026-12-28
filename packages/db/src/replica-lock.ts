import { dbEnv } from '@hushos/env/db';
import { Client } from 'pg';

/*
 * One worker at a time copies a class of objects to the replica, however many run and whatever the
 * job queue believes of a worker it lost sight of. A lock in a transaction on a connection of its
 * own, held for as long as the copying takes: it writes nothing and reads no table, so it holds back
 * neither a row nor a vacuum, and unlike a lock on the session it holds behind a transaction pooler.
 *
 * `run` gets a signal that ends it when the lock may be gone. The database lets go of it two minutes
 * after it last heard from this process, so a worker whose machine is gone holds up no other.
 */
const REPLICA_LOCK_SPACE = 0x72_65_70_6c;
const ASK_EVERY_MS = 20_000;
const LET_GO_AFTER_MS = 120_000;

export async function withReplicaLock<T>(
    name: string,
    run: (signal: AbortSignal) => Promise<T>,
): Promise<{ held: false } | { held: true; result: T }> {
    const lost = new AbortController();
    const client = new Client({
        connectionString: dbEnv.DATABASE_URL,
        // Longer than this without an answer, and the lock may be another's.
        query_timeout: LET_GO_AFTER_MS / 2,
    });
    client.on('error', (error) => lost.abort(error));
    client.on('end', () => lost.abort(new Error('The connection that held the lock ended.')));
    await client.connect();
    let asking: ReturnType<typeof setInterval> | undefined;
    try {
        await client.query('begin');
        await client.query(`set local idle_in_transaction_session_timeout = ${LET_GO_AFTER_MS}`);
        const { rows } = await client.query<{ held: boolean }>(
            'select pg_try_advisory_xact_lock($1::int, hashtext($2)) as held',
            [REPLICA_LOCK_SPACE, name],
        );
        if (!rows[0]?.held) return { held: false };
        asking = setInterval(() => {
            client.query('select 1').catch((error: unknown) => lost.abort(error));
        }, ASK_EVERY_MS);
        return { held: true, result: await run(lost.signal) };
    } finally {
        clearInterval(asking);
        // Ends the transaction, and the lock with it.
        await client.end().catch(() => undefined);
    }
}
