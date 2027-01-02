/*
 * What `work` comes to, or what `stop` was aborted with, the moment it is. The work itself goes on, and nobody hears
 * how it ends.
 */
export async function orStopped<T>(work: Promise<T>, stop?: AbortSignal): Promise<T> {
    if (!stop) return work;
    let end = () => {};
    const stopped = new Promise<never>((_, reject) => {
        end = () => reject(stop.reason as Error);
        if (stop.aborted) end();
        stop.addEventListener('abort', end);
    });
    try {
        return await Promise.race([stopped, work]);
    } finally {
        stop.removeEventListener('abort', end);
    }
}
