import { type Query, QueryCache, QueryClient } from '@tanstack/react-query';
import { noAnswer } from '@/lib/platform/no-answer';

/* The server has answered now, against it (`neverAnswered`): nothing it held stays. */
export const dropRefused = (query: Pick<Query, 'setState'> | undefined) =>
    query?.setState({ data: undefined, dataUpdatedAt: Date.now() });

/* The app's query cache. What a refused query held goes at once, where the query says so (`goesWhenRefused`). */
export function appQueryClient() {
    return new QueryClient({
        defaultOptions: { queries: { staleTime: 30_000, retry: 1 } },
        queryCache: new QueryCache({
            onError: (error, query) => {
                if (query.meta?.goesWhenRefused && !noAnswer(error)) dropRefused(query);
            },
        }),
    });
}
