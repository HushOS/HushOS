import type {
    AreaRotationInput,
    FamilySharesMark,
    GroupWriter,
    RotatedDocumentWire,
} from '@hushos/crypto';
import type { LinksSeen } from '@hushos/drive/add-links-client';
import { servedDocument, type DriveApi, type RekeyView } from '@hushos/drive/api';
import { DOCUMENT_KINDS } from '@hushos/drive/protocol';
import type { GroupsApi } from './api';
import type { RotationSource } from './context';

/*
 * What a roster call's rotations are built from (the 1c plan, sections 2 and
 * 4; docs/groups-server.md 8): for each family folder, its top folder as
 * route 29 serves it to a holder, a target epoch drawn fresh from the
 * folder's own epochs route, and every workspace document the folder holds,
 * of each kind this client knows and of any kind a 409 document-stale named.
 * Read again on every rebuild (rotating, epoch-stale, root-moved,
 * document-stale), never kept, since each answer says the folder moved.
 *
 * The worker does the rest: it opens each document under the key being
 * replaced and seals it again for its next version under the new key (a
 * document it cannot open goes on empty, with the documents-cleared notice),
 * re-keys the top folder, and refuses to build anything it cannot open again
 * with the new key.
 *
 * Shares and links on a family folder's top folder go to the worker with the
 * records their makers signed (docs/family-sharing-design.md 2), the family's
 * member lists and this device's mark of the folder's list: it seals the new
 * key again only to those whose record verifies and whose digest is on the
 * list, and the rest end with the old key.
 */

export type AreaRoot = Awaited<ReturnType<GroupsApi['areaRoot']>>;

export type RotationDeps = {
    areaRoot: GroupsApi['areaRoot'];
    allocateEpochs: DriveApi['allocateEpochs'];
    document: DriveApi['document'];
    /* The highest version of each folder's list of its links read on this device, kept there. */
    linksSeen?: LinksSeen;
    /* Who wrote what the rotations re-sign, as group verdicts take them. */
    writers(groupId: string): Promise<GroupWriter[]>;
    /* Walks a running Drive rotation in a family folder to its end, with the family's trust. */
    walk(
        groupId: string,
        rotation: {
            workspaceId: string;
            rotationId: string;
            nodeId: string;
            targetEpoch: number;
            endUnvouched?: boolean;
        },
    ): Promise<void>;
    /*
     * The family's member list statements as served, this device's mark of a folder's list, and
     * the folder's list read (and repaired, by a manager's device) before it is sealed again.
     */
    familyShares?: {
        rosters(groupId: string): Promise<string[]>;
        readMark(workspaceId: string): FamilySharesMark | null;
        settle?(workspaceId: string): Promise<void>;
    };
};

/*
 * The top folder as a roster rotation re-keys it (AreaRootRotationInput in
 * the worker): as served, with the area key version its envelope is under now
 * (`wrappedParentKeyEpoch`) and the one it goes under (`parentKeyEpoch`, one
 * more). The worker checks that against the staged member list's own version.
 */
/* A served origin as the worker takes it, the writer by id (as servedRekeyOf in @hushos/drive/client). */
function servedRekeyOf(view: RekeyView | null | undefined) {
    if (!view) return null;
    return {
        origin: {
            envelope: view.origin.envelope,
            signerId: view.origin.signer?.id ?? null,
            signature: view.origin.signature,
            keyEnvelope: view.origin.keyEnvelope,
        },
        signature: view.signature,
    };
}

export function rootInput(workspaceId: string, served: AreaRoot): AreaRotationInput['root'] {
    return {
        id: served.id,
        kind: 'folder',
        parentId: workspaceId,
        parentKeyEpoch: served.parentKeyEpoch + 1,
        keyEpoch: served.keyEpoch,
        wrappedParentKeyEpoch: served.parentKeyEpoch,
        keyEnvelope: served.keyEnvelope,
        metadataVersion: served.metadataVersion,
        metadataEnvelope: served.metadataEnvelope,
        metadataSigner: served.metadataSigner?.id ?? null,
        metadataSignature: served.metadataSignature ?? null,
        // The origin an earlier rotation kept: the worker carries it, the server copies it.
        metadataRekey: servedRekeyOf(served.metadataRekey),
        versions: served.versions.map((version) => ({
            id: version.id,
            objectId: version.objectId,
            contentKeyEnvelope: version.contentKeyEnvelope,
            contentSuite: version.contentSuite,
            ...(version.contentRoot !== undefined && { contentRoot: version.contentRoot }),
            plaintextSize: version.plaintextSize === null ? null : Number(version.plaintextSize),
            signer: version.signer?.id ?? null,
            signature: version.signature ?? null,
            rekey: servedRekeyOf(version.rekey),
        })),
        // As served, each with its record: the worker carries only those it can check.
        shares: served.shares.map((share) => ({
            id: share.id,
            granteeUserId: share.granteeUserId,
            granteePublicKey: share.grantee.encryptionPublicKey,
            granteeKemPublicKey: share.grantee.kemPublicKey,
            granteeKeyVersion: share.grantee.keyVersion,
            record: share.record ?? null,
        })),
        links: served.links.map((link) => ({ ...link, record: link.record ?? null })),
        changeSeq: served.changeSeq ?? 0,
    };
}

export function createRotationSource(deps: RotationDeps): RotationSource {
    async function readOne(
        groupId: string,
        workspaceId: string,
        named: readonly string[],
    ): Promise<AreaRotationInput> {
        // The list first: one written out of turn is put right now, so the change can vouch for the
        // top folder's shares by it, and its mark is read after.
        await deps.familyShares?.settle?.(workspaceId).catch(() => {});
        const served = await deps.areaRoot(groupId, workspaceId);
        // Drawn after the root is read: the target must be above every epoch the folder carries.
        const { from } = await deps.allocateEpochs(workspaceId, 1);
        const documents: RotatedDocumentWire[] = [];
        for (const kind of [...new Set([...DOCUMENT_KINDS, ...named])].sort()) {
            const document = servedDocument(await deps.document(workspaceId, kind));
            if (document)
                documents.push({
                    kind: document.kind,
                    version: document.version,
                    envelope: document.envelope,
                });
        }
        const root = rootInput(workspaceId, served);
        const shared = root.shares.length > 0 || root.links.length > 0;
        return {
            workspaceId,
            targetEpoch: from,
            root,
            documents,
            linksSeen: deps.linksSeen?.read(workspaceId) ?? 0,
            ...(shared && deps.familyShares
                ? {
                      familyShares: {
                          rosters: await deps.familyShares.rosters(groupId),
                          mark: deps.familyShares.readMark(workspaceId),
                      },
                  }
                : {}),
        };
    }
    return {
        async read(groupId, areas) {
            const out: AreaRotationInput[] = [];
            for (const area of areas)
                out.push(await readOne(groupId, area.workspaceId, area.kinds));
            return out;
        },
        linksRead: (workspaceId, version) => deps.linksSeen?.raise(workspaceId, version),
        writers: (groupId) => deps.writers(groupId),
        // A member list change can't land before the walk is over: what the folder's list of
        // shares can't vouch for ends, rather than wait for it.
        finish: (groupId, rotation) => deps.walk(groupId, { ...rotation, endUnvouched: true }),
    };
}
