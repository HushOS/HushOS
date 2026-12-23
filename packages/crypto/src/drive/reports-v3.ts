import { verifyIdentityKeysV3 } from '../account/identity-v3';
import { CryptoError } from '../primitives/errors';
import { decode } from '../primitives/keys';
import {
    openAnonymousV3,
    sealAnonymousV3,
    type AnonymousKind,
    type SealOpener,
} from '../primitives/sealing-v3';
import { count, statement, text } from '../primitives/signatures';
import { SIZES } from '../primitives/sizes';
import type { AnyReportContext } from './reports';

/*
 * Report suite 3 (docs/identity-v3-design.md 3): the node key sealed to an
 * operator on version 3, unsigned like suite 2, because a reporter needs no
 * account. An operator still on version 2 gets suite 2 as before: sealed with
 * ML-KEM-768, suite 3 would have suite 2's length, and the length is what tells
 * them apart. Which version of the operator's keys it is sealed to comes with
 * those keys.
 */

/*
 * ["hushos/drive/report",3,"ml-kem-1024",workspaceId,nodeId,keyEpoch,reportId,operatorUserId,operatorKeyVersion]
 * ["hushos/drive/page-report",3,"ml-kem-1024",workspaceId,linkId,reportId,operatorUserId,operatorKeyVersion]
 */
function reportKind(ctx: AnyReportContext, operatorKeyVersion: number): AnonymousKind {
    const page = 'linkId' in ctx;
    return {
        info: page ? 'hushos/drive/page-report-key/v3' : 'hushos/drive/report-key/v3',
        fields: statement([
            page ? 'hushos/drive/page-report' : 'hushos/drive/report',
            3,
            'ml-kem-1024',
            text(ctx.workspaceId, 'workspace id'),
            ...(page
                ? [text(ctx.linkId, 'link id')]
                : [text(ctx.nodeId, 'node id'), count(ctx.keyEpoch, 'key epoch')]),
            text(ctx.reportId, 'report id'),
            text(ctx.operatorUserId, 'user id'),
            count(operatorKeyVersion, 'key version'),
        ]),
        invalid: 'Invalid report envelope.',
        other: 'This report envelope belongs to a different report.',
    };
}

/*
 * The operator's keys come from the server and nobody pins them; they are used
 * only once their keys statement holds, both halves.
 */
export async function sealReportKeyV3(
    nodeKey: Uint8Array,
    operator: Parameters<typeof verifyIdentityKeysV3>[1],
    ctx: AnyReportContext,
) {
    if (nodeKey.length !== 32) throw new CryptoError('Invalid node key.');
    if (!(await verifyIdentityKeysV3(ctx.operatorUserId, operator)))
        throw new CryptoError("An operator's key does not match their identity.");
    const recipient = {
        encryptionPublicKey: decode(operator.encryptionPublicKey, 32),
        kemPublicKey: decode(operator.kemPublicKey, SIZES.mlKem[1024].publicKey),
    };
    return sealAnonymousV3(nodeKey, recipient, reportKind(ctx, operator.keyVersion));
}

export async function openReportKeyV3(
    envelope: Uint8Array,
    operator: SealOpener & { keyVersion: number },
    ctx: AnyReportContext,
) {
    return openAnonymousV3(envelope, operator, reportKind(ctx, operator.keyVersion));
}
