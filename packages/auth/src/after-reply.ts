/*
 * Work a request starts and does not wait for: the notices, pushes and sweeps that go out after
 * its reply, since the action already happened and their failures are the operator's to see.
 * Each is kept here until it ends, so whatever must not overlap it can wait for it: a test that
 * truncates the tables (a write still running would deadlock with the truncate), and a process
 * shutting down (a push still running would be lost, and the database pools close after).
 *
 * The web server bundles this module twice, once with Nitro's plugins and once with the app, as
 * it does the database client: the set is kept process-wide, so the shutdown plugin waits for
 * the work the app's routes started and not only its own copy's.
 */
const registry: unique symbol = Symbol.for('hushos.auth.after-reply');
const shared = globalThis as typeof globalThis & { [registry]?: Set<Promise<void>> };
const pending = (shared[registry] ??= new Set());

/* Runs `work` past the reply. `onError` logs a failure; it is never raised to anyone. */
export function afterReply(work: Promise<unknown>, onError: (error: unknown) => void = () => {}) {
    const tracked: Promise<void> = work
        .then(
            () => {},
            (error: unknown) => {
                try {
                    onError(error);
                } catch {
                    // A logger that throws must not leave the work counted as pending.
                }
            },
        )
        .finally(() => pending.delete(tracked));
    pending.add(tracked);
}

/*
 * Promise.all that raises only once every part has ended. Promise.all rejects at the first
 * failure while the rest still run, and tracked work would then end with parts of it still
 * writing.
 */
export async function allEnded<T extends readonly unknown[]>(
    work: readonly [...{ [K in keyof T]: Promise<T[K]> }],
): Promise<T>;
export async function allEnded<T>(work: readonly Promise<T>[]): Promise<T[]>;
export async function allEnded(work: readonly Promise<unknown>[]) {
    const results = await Promise.allSettled(work);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    return results.map((result) => (result as PromiseFulfilledResult<unknown>).value);
}

/*
 * Resolves once nothing started with `afterReply` is still running, including work that
 * running work started meanwhile. With `withinMs`, it stops waiting then and says whether
 * everything ended.
 */
export async function afterReplySettled(withinMs?: number) {
    const deadline = withinMs === undefined ? null : performance.now() + withinMs;
    while (pending.size) {
        const all = Promise.all(pending).then(() => true);
        if (deadline === null) {
            await all;
            continue;
        }
        const left = deadline - performance.now();
        if (left <= 0) return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const ended = await Promise.race([
            all,
            new Promise<false>((resolve) => {
                timer = setTimeout(() => resolve(false), left);
            }),
        ]);
        clearTimeout(timer);
        if (!ended) return false;
    }
    return true;
}
