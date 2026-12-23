import { verifyUpgradeLink, type UpgradeLink } from '../account/identity-v3';
import { CryptoError } from '../primitives/errors';
import { decodeMlDsaPublicKey } from '../primitives/identity-signatures';
import { decode } from '../primitives/keys';
import type { HybridPublicKey, HybridSigningKey } from '../primitives/signatures';
import { SIZES } from '../primitives/sizes';
import { openShareKey, sealShareKey, type GranteeKeys, type ShareContext } from './shares';
import { openShareKeyV5, sealShareKeyV5 } from './shares-v3';

/*
 * Which form a share takes between two people (docs/identity-v3-design.md 3): suite 4 while both
 * are on identity version 2, suite 5 once one of them isn't. Their keys say which, by length, and
 * an envelope's length says which it is.
 */
type OfVersion = { keyVersion: number };

/* The grantee's keys as a pin vouches for them, and the version they are. */
export async function sealShareTo(
    nodeKey: Uint8Array,
    grantee: GranteeKeys & OfVersion,
    granter: HybridSigningKey & OfVersion,
    ctx: ShareContext,
) {
    const { encryptionPublicKey, kemPublicKey } = grantee;
    if (
        !kemPublicKey ||
        (kemPublicKey.length === SIZES.mlKem[768].publicKey &&
            granter.mlDsaSecretKey.length === SIZES.mlDsa[65].secretKey)
    )
        return sealShareKey(nodeKey, grantee, granter, ctx);
    return sealShareKeyV5(nodeKey, { encryptionPublicKey, kemPublicKey }, granter, {
        ...ctx,
        granteeKeyVersion: grantee.keyVersion,
    });
}

/* A granter's present keys as the reader's pin vouches for them, and the link served beside them. */
export type ServedGranter = OfVersion & {
    signingPublicKey: string;
    mlDsaPublicKey: string;
    upgrade?: UpgradeLink | null;
};
export type GranterKeys = HybridPublicKey & OfVersion;

/*
 * The keys a granter's shares may be signed with: the present ones, and the ones their own upgrade
 * replaced. Those are in no pin. They count because the link names them and both of the keys that
 * are pinned signed it, so they stop counting once the person replaces their keys: the link doesn't
 * lead to the present ones then.
 */
export async function granterKeysFor(userId: string, granter: ServedGranter) {
    const present: GranterKeys = {
        keyVersion: granter.keyVersion,
        signingPublicKey: decode(granter.signingPublicKey, 32),
        mlDsaPublicKey: decodeMlDsaPublicKey(granter.mlDsaPublicKey),
    };
    const link = granter.upgrade;
    if (
        !link ||
        link.newMlDsaPublicKey !== granter.mlDsaPublicKey ||
        !(await verifyUpgradeLink(userId, link, {
            signingPublicKey: granter.signingPublicKey,
            mlDsaPublicKey: link.oldMlDsaPublicKey,
        }))
    )
        return [present];
    const before: GranterKeys = {
        keyVersion: link.oldKeyVersion,
        signingPublicKey: present.signingPublicKey,
        mlDsaPublicKey: decode(link.oldMlDsaPublicKey, SIZES.mlDsa[65].publicKey),
    };
    return [present, before];
}

/* By an envelope's length, the ML-DSA key it is signed with; a length no share has is refused. */
const SIGNED_WITH = new Map<number, number>([
    [SIZES.share[4], SIZES.mlDsa[65].publicKey],
    [SIZES.shareV5['65-1024'], SIZES.mlDsa[65].publicKey],
    [SIZES.shareV5['87-768'], SIZES.mlDsa[87].publicKey],
    [SIZES.shareV5['87-1024'], SIZES.mlDsa[87].publicKey],
]);

/* This account's private halves, of one of its identities. */
export type ShareOpener = OfVersion & {
    privateKey: Uint8Array;
    kemSecretKey: Uint8Array | null;
};

/*
 * A share opened with the first of `openers` it was sealed to. The granter's signature is checked
 * before anything is decapsulated. In suite 5 it names the version of the grantee's keys, so it holds
 * for the identity the share was sealed to and for no other; in suite 4 it holds for all alike.
 */
export async function openShareWithAny(
    envelope: Uint8Array,
    granters: readonly GranterKeys[],
    openers: readonly ShareOpener[],
    ctx: ShareContext,
) {
    const signedWith = SIGNED_WITH.get(envelope.length);
    if (!signedWith) throw new CryptoError('Invalid share envelope.');
    const granter = granters.find((keys) => keys.mlDsaPublicKey.length === signedWith);
    if (!granter) throw new CryptoError('This share is not signed by the person who shared it.');
    const four = envelope.length === SIZES.share[4];
    let failure: unknown;
    for (const opener of openers)
        try {
            if (four) return await openShareKey(envelope, granter, opener, ctx);
            const { privateKey, kemSecretKey, keyVersion } = opener;
            if (!kemSecretKey) continue;
            return await openShareKeyV5(
                envelope,
                granter,
                { privateKey, kemSecretKey },
                { ...ctx, granteeKeyVersion: keyVersion },
            );
        } catch (error) {
            failure ??= error;
        }
    throw failure ?? new CryptoError('This share could not be opened.');
}
