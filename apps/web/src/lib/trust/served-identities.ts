import type { AuthApi } from '@hushos/auth/api';
import { OFFLINE_WORDS } from '@/lib/platform/network';

type Identity = Awaited<ReturnType<AuthApi['identity']>>['identity'];
type Pair = { identity: Identity; history: Identity[] };

/* Oldest first, each older than the one after and than the current one: what the worker takes. */
const inOrder = ({ identity, history }: Pair) =>
    history.every((earlier, at) => earlier.keyVersion < (history[at + 1] ?? identity).keyVersion);

/*
 * This account's identity and the ones before it, which the server gives in two answers. Keys
 * replaced on another device between them make a pair that doesn't fit: an earlier identity
 * missing, or the current one among them, at which the worker would lock the account. Such a pair
 * is asked for once more, the current identity first, so a later replacement can only show in the
 * history; still out of order, it is no answer. (An account that began before version 2 may have a
 * gap right before its keys: that pair stands.)
 */
export async function servedIdentities(
    from: Pick<AuthApi, 'identity' | 'identityHistory'>,
): Promise<Pair> {
    const [{ identity }, { identities: history }] = await Promise.all([
        from.identity(),
        from.identityHistory(),
    ]);
    const first = { identity, history };
    const before = history.at(-1)?.keyVersion ?? 0;
    if (inOrder(first) && before === identity.keyVersion - 1) return first;
    const again = {
        identity: (await from.identity()).identity,
        history: (await from.identityHistory()).identities,
    };
    if (!inOrder(again)) throw Object.assign(new Error(OFFLINE_WORDS), { status: 0 });
    return again;
}
