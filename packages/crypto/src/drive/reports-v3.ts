import { CryptoError } from '../primitives/errors';
import {
    openAnonymousV3,
    sealAnonymousV3,
    type AnonymousKind,
    type SealOpener,
    type SealRecipient,
} from '../primitives/sealing-v3';
import { count, statement, text } from '../primitives/signatures';
import type { ReportContext } from './reports';

/*
 * Report suite 3 (docs/identity-v3-design.md 3): the node key sealed to an
 * operator on version 3, unsigned like suite 2, because a reporter needs no
 * account. An operator still on version 2 gets suite 2 as before: sealed with
 * ML-KEM-768, suite 3 would have suite 2's length, and the length is what tells
 * them apart.
 */
export type ReportContextV3 = ReportContext & { operatorKeyVersion: number };

/* ["hushos/drive/report",3,"ml-kem-1024",workspaceId,nodeId,keyEpoch,reportId,operatorUserId,operatorKeyVersion] */
function reportKind(ctx: ReportContextV3): AnonymousKind {
    return {
        info: 'hushos/drive/report-key/v3',
        fields: statement([
            'hushos/drive/report',
            3,
            'ml-kem-1024',
            text(ctx.workspaceId, 'workspace id'),
            text(ctx.nodeId, 'node id'),
            count(ctx.keyEpoch, 'key epoch'),
            text(ctx.reportId, 'report id'),
            text(ctx.operatorUserId, 'user id'),
            count(ctx.operatorKeyVersion, 'key version'),
        ]),
        invalid: 'Invalid report envelope.',
        other: 'This report envelope belongs to a different report.',
    };
}

export async function sealReportKeyV3(
    nodeKey: Uint8Array,
    operator: SealRecipient,
    ctx: ReportContextV3,
) {
    if (nodeKey.length !== 32) throw new CryptoError('Invalid node key.');
    return sealAnonymousV3(nodeKey, operator, reportKind(ctx));
}

export async function openReportKeyV3(
    envelope: Uint8Array,
    operator: SealOpener,
    ctx: ReportContextV3,
) {
    return openAnonymousV3(envelope, operator, reportKind(ctx));
}
