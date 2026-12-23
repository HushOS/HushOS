import { AsyncLocalStorage } from 'node:async_hooks';
import { NodePgSession } from 'drizzle-orm/node-postgres';
import pg from 'pg';

/*
 * What runs inside a transaction asks nothing of the pool that gave it its connection: it would hold
 * one and wait for a second, and with every connection held so, each request waits for good. No test
 * sees that by itself, so the pool refuses it in every suite on Postgres. The way out is to pass the
 * transaction on. A transaction a test opens itself, to hold a lock, may have the app called from it.
 */
const inside = new AsyncLocalStorage<{ pool: unknown; opened: string }>();

/*
 * `run` as another request's, from a hook that the app calls in the middle of a transaction: what a
 * test lets land there has a connection of its own.
 */
export const elsewhere = <T>(run: () => T) => inside.exit(run);

type Work = (tx: unknown) => Promise<unknown>;
const sessions = NodePgSession.prototype as unknown as {
    transaction: (this: { client: unknown }, work: Work, config?: unknown) => Promise<unknown>;
};
const { transaction } = sessions;
sessions.transaction = function (work, config) {
    const lines = new Error().stack!.split('\n');
    const opened = lines.find(
        (line) =>
            /\/(packages|apps)\/[a-z]+\/(src|test)\//.test(line) &&
            !/node_modules|one-connection\.ts/.test(line),
    );
    if (!opened || /\.test\.ts|\/(packages|apps)\/[a-z]+\/(src\/)?test\//.test(opened))
        return transaction.call(this, work, config);
    const at = { pool: this.client, opened: opened.trim() };
    return transaction.call(this, (tx) => inside.run(at, () => work(tx)), config);
};

type Asked = (this: unknown, ...args: unknown[]) => unknown;
const pools = pg.Pool.prototype as unknown as Record<'connect' | 'query', Asked>;
for (const name of ['connect', 'query'] as const) {
    const real = pools[name];
    pools[name] = function (...args) {
        const at = inside.getStore();
        if (!at || at.pool !== this) return real.apply(this, args);
        const [query] = args as [string | { text: string } | undefined];
        const text = typeof query === 'object' ? query.text : (query ?? 'another transaction');
        throw new Error(
            `A second connection inside a transaction: pass the transaction on, not \`db\`.\n  opened ${at.opened}\n  asked for ${text.slice(0, 300)}`,
        );
    };
}
