/*
 * A query's answer for a question about to delete something for good (Replace and delete): only one
 * from `since` on counts, however recent the one kept from before. `loading` while it is on its way,
 * and `missing` when it failed or is waiting offline: what it would have said is unknown, never nobody.
 */
export function answerSince(
    query: { data: unknown; dataUpdatedAt: number; fetchStatus: string; isError: boolean },
    since: number,
): 'answered' | 'loading' | 'missing' {
    if (query.fetchStatus === 'fetching')
        return query.data !== undefined && query.dataUpdatedAt >= since ? 'answered' : 'loading';
    if (query.isError || query.data === undefined || query.dataUpdatedAt < since) return 'missing';
    return 'answered';
}

/* What a query answered `since` then; undefined for anything older it kept, which may name people who are gone. */
export function dataSince<T>(
    query: Parameters<typeof answerSince>[0] & { data: T | undefined },
    since: number,
): T | undefined {
    return answerSince(query, since) === 'answered' ? query.data : undefined;
}

/* Asked for again as it mounts, however recent the answer kept. */
export const ASK_AGAIN = { staleTime: 0, refetchOnMount: 'always' } as const;
