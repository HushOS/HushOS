import { servedIsEntry } from '@hushos/crypto/group-trust';
import { publicIdentityOf } from '@hushos/crypto/identity-v3';
import type { RosterMember } from '@hushos/crypto/groups';
import { authClient } from '@/lib/auth/auth-client';
import { servedIdentities } from '@/lib/trust/served-identities';

/*
 * Whether this account has the keys its entry on a family's member list names, its earlier ones included:
 * with any of them it can sign the family's next list (`signerFor`, session-groups.ts). Asked only for an
 * entry the check of the list found wrong, which is also said of one that went back to an earlier identity.
 */
export async function holdsEntry(entry: RosterMember) {
    const { identity, history } = await servedIdentities(authClient);
    for (const envelope of [identity, ...history]) {
        // From before member lists: no entry names it.
        if (envelope.version === 1) continue;
        if (await servedIsEntry(publicIdentityOf(envelope), entry)) return true;
    }
    return false;
}
