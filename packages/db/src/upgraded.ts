import { and, eq, inArray, sql } from 'drizzle-orm';
import { SIZES } from '@hushos/crypto/sizes';
import type { Tx } from './drive';
import { accountIdentities, accountIdentityHistory } from './schema';

/* Of the replaced identities, the ones an upgrade to version 3 replaced, by the length of the link that says so. */
export const isUpgradeLink = and(
    eq(accountIdentityHistory.version, 2),
    sql`octet_length(${accountIdentityHistory.successionSignature}) = ${SIZES.identity[3].upgrade}`,
);

/* The version 2 identity each of these people upgraded from, of whoever still has the keys the upgrade gave them. */
export function upgradedFrom(tx: Tx, userIds: string[]) {
    return tx
        .select({
            userId: accountIdentityHistory.userId,
            version: accountIdentityHistory.version,
            keyVersion: accountIdentityHistory.keyVersion,
            encryptionPublicKey: accountIdentityHistory.encryptionPublicKey,
            signingPublicKey: accountIdentityHistory.signingPublicKey,
            mlDsaPublicKey: accountIdentityHistory.mlDsaPublicKey,
            kemPublicKey: accountIdentityHistory.kemPublicKey,
            keysSignature: accountIdentityHistory.keysSignature,
        })
        .from(accountIdentityHistory)
        .innerJoin(accountIdentities, eq(accountIdentities.userId, accountIdentityHistory.userId))
        .where(
            and(
                inArray(accountIdentityHistory.userId, userIds),
                eq(accountIdentityHistory.replacedByKeyVersion, accountIdentities.keyVersion),
                isUpgradeLink,
            ),
        );
}
