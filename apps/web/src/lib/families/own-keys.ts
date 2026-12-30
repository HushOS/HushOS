import { useQuery } from '@tanstack/react-query';
import { useWord, wordNow } from '@/lib/families/families-keys';
import { familyKeys } from '@/lib/families/families-shell';

/*
 * Whether this account can still sign for a family, the one answer both ways of stopping a take-over go by:
 * the app's own (here.ts) and the family page's menu (members.tsx).
 *
 * - `held`: it holds a key its entry on the member list names, its earlier identities included. A family
 *   this device refuses is no doubt about the keys.
 * - `none`: it holds none (it started over), so it stops nothing.
 * - `unknown`: this device hasn't checked the family yet, or got no answer.
 */
export type OwnKeys = 'held' | 'none' | 'unknown';

/* Asked once for each check of the family: every click into the window comes by here. */
const answers = new WeakMap<object, OwnKeys>();

export async function ownKeys(userId: string, groupId: string): Promise<OwnKeys> {
    const word = wordNow(groupId);
    if (word?.status === 'failed' || word?.status === 'fork') return 'held';
    if (word?.status !== 'accepted') return 'unknown';
    const { view } = word;
    if (!view.ownEntryWrongAt.includes(view.rosterVersion)) return 'held';
    const known = answers.get(word);
    if (known) return known;
    const entry = view.members.find((member) => member.userId === userId);
    if (!entry) return 'unknown';
    try {
        const { holdsEntry } = await import('@/lib/families/own-entry');
        const answer = (await holdsEntry(entry)) ? 'held' : 'none';
        answers.set(word, answer);
        return answer;
    } catch {
        return 'unknown';
    }
}

/* The same for a page, asked again with each check of the family and while nothing is known. */
export function useOwnKeys(userId: string, groupId: string, enabled: boolean): OwnKeys {
    const word = useWord(groupId);
    const { data } = useQuery({
        queryKey: [...familyKeys.family(userId, groupId), 'own-keys', word?.told ?? 0] as const,
        queryFn: () => ownKeys(userId, groupId),
        enabled: enabled && word !== undefined,
        staleTime: Infinity,
        refetchInterval: (query) => (query.state.data === 'unknown' ? 30_000 : false),
        retry: false,
    });
    return (word && data) ?? 'unknown';
}
