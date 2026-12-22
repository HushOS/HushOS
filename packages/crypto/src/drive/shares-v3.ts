import { CryptoError } from '../primitives/errors';
import {
    openV3,
    sealV3,
    type SealKindV3,
    type SealOpener,
    type SealRecipient,
} from '../primitives/sealing-v3';
import { count, text, type HybridPublicKey, type HybridSigningKey } from '../primitives/signatures';
import type { ShareContext } from './shares';

/*
 * Share suite 5 (docs/identity-v3-design.md 3): one node's key sealed between
 * two people of whom at least one is on identity version 3. 6,363 bytes when both
 * are, 5,883 to somebody on version 2, 5,045 by somebody on version 2. Both people's
 * key versions are named, so a seal says which of somebody's identities opens it
 * and which one made it. The granter's comes with the keys that sign or check it:
 * told apart from them, a wrong one would make a share that opens for nobody.
 */
export type ShareContextV5 = ShareContext & { granteeKeyVersion: number };
type OfVersion = { keyVersion: number };

/*
 * ["hushos/drive/share",5,signer,kem,workspaceId,nodeId,keyEpoch,
 *  granteeUserId,granteeKeyVersion,granterUserId,granterKeyVersion]
 */
function shareKind(ctx: ShareContextV5, granter: OfVersion): SealKindV3 {
    return {
        info: 'hushos/drive/share-key/v5',
        fields: (signer, kem) => [
            'hushos/drive/share',
            5,
            signer,
            kem,
            text(ctx.workspaceId, 'workspace id'),
            text(ctx.nodeId, 'node id'),
            count(ctx.keyEpoch, 'key epoch'),
            text(ctx.granteeUserId, 'user id'),
            count(ctx.granteeKeyVersion, 'key version'),
            text(ctx.granterUserId, 'user id'),
            count(granter.keyVersion, 'key version'),
        ],
        invalid: 'Invalid share envelope.',
        unsigned: 'This share is not signed by the person who shared it.',
    };
}

/* The grantee's keys must be the pinned ones: sealing to an unchecked key is sealing to a stranger. */
export async function sealShareKeyV5(
    nodeKey: Uint8Array,
    grantee: SealRecipient,
    granter: HybridSigningKey & OfVersion,
    ctx: ShareContextV5,
) {
    if (nodeKey.length !== 32) throw new CryptoError('Invalid node key.');
    return sealV3(nodeKey, grantee, granter, shareKind(ctx, granter));
}

/* `granter` is the granter's keys at the version the share names, as a pin vouches for them. */
export async function openShareKeyV5(
    envelope: Uint8Array,
    granter: HybridPublicKey & OfVersion,
    grantee: SealOpener,
    ctx: ShareContextV5,
) {
    return openV3(envelope, 32, [granter], grantee, shareKind(ctx, granter));
}
