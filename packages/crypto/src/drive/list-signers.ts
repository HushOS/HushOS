import { copyOf } from '../primitives/keys';
import { pairsIn, type IdentityKeys, type PersonKeys } from '../trust/writer-keys';
import type { HeldHalves } from './held-halves';
import { checkedHistoryListV2, type ListCheck } from './history';
import type { ProofOf } from './row-verdict';

/*
 * How a list of version 2 is checked (history.ts) by all that is known of somebody's keys: under the pair of the very
 * key version its statement names, and with the half `proofOf` has. Keys that aren't here, or that others alone say
 * are theirs (`claimed`), say nothing against a list. Undefined for somebody of whom no key version is known.
 */
export function listsInVersion2(
    known: PersonKeys | null | undefined,
    proofOf: ProofOf,
    held?: HeldHalves,
): ListCheck | undefined {
    if (!known) return undefined;
    const all: IdentityKeys[] = [known.current, ...known.retired].map((keys) => ({ ...keys }));
    return async (given, listed, signature) => {
        const list = { ...given, signer: { ...given.signer } };
        const [bytes, half] = [copyOf(listed), copyOf(signature)];
        const { userId, keyVersion } = list.signer;
        let wrong = false;
        for (const keys of all) {
            if (keys.keyVersion !== keyVersion) continue;
            const pair = pairsIn(userId, { current: keys, retired: [] })?.current;
            if (!pair) return 'unchecked';
            const found = await checkedHistoryListV2(list, bytes, half, proofOf(half), pair, held);
            if (found !== null) return found;
            if (keys.claimed) return 'unchecked';
            wrong = true;
        }
        return wrong ? null : 'unchecked';
    };
}
