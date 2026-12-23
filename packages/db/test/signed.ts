import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/client';
import * as drive from '../src/drive';
import * as rotations from '../src/rotations';
import { takeInSentFile } from '../src/take-in';
import {
    driveNodes,
    driveObjects,
    driveReplacedParts,
    driveUploads,
    fileVersions,
    workspaces,
} from '../src/schema';
import {
    metadataRekeyedStatement,
    metadataStatement,
    versionRekeyedStatement,
    versionStatement,
    type StatementForm,
} from '../src/signatures';
import { signerFor } from './helpers';

/*
 * The repository's writes as a client makes them: every metadata and
 * content-key envelope signed by the writing account's test identity (see
 * createTestIdentity), with the statement built from the values the write will
 * store. Suites that are not about signatures write through these; the suites
 * that are call the repository directly with the signatures they mean to test.
 */

type Unsigned = Omit<drive.NodeEnvelopes, 'metadataSignature'>;

function sealNode(
    userId: string,
    workspaceId: string,
    nodeId: string,
    kind: 'folder' | 'file',
    envelopes: Unsigned,
    metadataVersion = 1,
    form: StatementForm = 'ordinary',
): drive.NodeEnvelopes {
    return {
        ...envelopes,
        metadataSignature: signerFor(userId).sign(
            metadataStatement(
                {
                    workspaceId,
                    nodeId,
                    kind,
                    metadataVersion,
                    metadataEnvelope: envelopes.metadataEnvelope,
                },
                form,
            ),
        ),
    };
}

/* Which statement each record is signed over: as the writer's own, unless a test says otherwise. */
export type Forms = { name?: StatementForm; version?: StatementForm };
/* As every app signs what is made of a file that was saved from a link or sent through one. */
export const SAVED = { name: 'saved', version: 'saved' } satisfies Forms;

function sealVersion(
    userId: string,
    input: Parameters<typeof versionStatement>[0],
    form: StatementForm = 'ordinary',
) {
    return signerFor(userId).sign(versionStatement(input, form));
}

async function objectOfVersion(versionId: string) {
    const [row] = await db
        .select({ objectId: fileVersions.objectId, contentSuite: driveObjects.contentSuite })
        .from(fileVersions)
        .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
        .where(eq(fileVersions.id, versionId));
    return row;
}

export function createRoot(
    input: Omit<Parameters<typeof drive.createRoot>[0], 'envelopes'> & { envelopes: Unsigned },
) {
    return drive.createRoot({
        ...input,
        envelopes: sealNode(input.userId, input.workspaceId, input.id, 'folder', input.envelopes),
    });
}

export function createFolders(input: {
    workspaceId: string;
    userId: string;
    folders: { id: string; parentId: string; envelopes: Unsigned }[];
}) {
    return drive.createFolders({
        ...input,
        folders: input.folders.map((folder) => ({
            ...folder,
            envelopes: sealNode(
                input.userId,
                input.workspaceId,
                folder.id,
                'folder',
                folder.envelopes,
            ),
        })),
    });
}

export async function renameNode(
    input: Omit<Parameters<typeof drive.renameNode>[0], 'metadataSignature'>,
    forms: Forms = {},
) {
    const [node] = await db
        .select({ kind: driveNodes.kind })
        .from(driveNodes)
        .where(eq(driveNodes.id, input.nodeId));
    return drive.renameNode({
        ...input,
        metadataSignature: signerFor(input.userId).sign(
            metadataStatement(
                {
                    workspaceId: input.workspaceId,
                    nodeId: input.nodeId,
                    kind: node?.kind ?? 'folder',
                    metadataVersion: input.metadataVersion + 1,
                    metadataEnvelope: input.metadataEnvelope,
                },
                forms.name,
            ),
        ),
    });
}

export function beginUpload(
    input: Omit<drive.UploadBegin, 'node' | 'version'> & {
        node:
            | { existing: false; id: string; parentId: string; envelopes: Unsigned }
            | {
                  existing: true;
                  id: string;
                  keyEpoch: number;
                  expectedVersionId: string | null;
                  expectedParentId?: string | null;
                  editSession?: { id: string; amends: string | null } | null;
              };
        version: { id: string; contentKeyEnvelope: Buffer; keyId?: Buffer };
    },
    forms: Forms = {},
) {
    const node = input.node.existing
        ? input.node
        : {
              ...input.node,
              envelopes: sealNode(
                  input.userId,
                  input.workspaceId,
                  input.node.id,
                  'file',
                  input.node.envelopes,
                  1,
                  forms.name,
              ),
          };
    return drive.beginUpload({
        ...input,
        node,
        version: {
            ...input.version,
            signature: sealVersion(
                input.userId,
                {
                    workspaceId: input.workspaceId,
                    nodeId: input.node.id,
                    versionId: input.version.id,
                    objectId: input.object.id,
                    contentSuite: input.object.contentSuite,
                    contentKeyEnvelope: input.version.contentKeyEnvelope,
                },
                forms.version,
            ),
        },
    });
}

/* A name record to send with an upload's completion: over `metadataVersion`, by `userId`. */
export async function completedName(
    userId: string,
    uploadId: string,
    name: Omit<drive.CompletedName, 'metadataSignature'>,
    form?: StatementForm,
): Promise<drive.CompletedName> {
    const [upload] = await db
        .select({ workspaceId: driveUploads.workspaceId, nodeId: driveUploads.nodeId })
        .from(driveUploads)
        .where(eq(driveUploads.id, uploadId));
    return {
        ...name,
        metadataSignature: signerFor(userId).sign(
            metadataStatement(
                {
                    workspaceId: upload!.workspaceId,
                    nodeId: upload!.nodeId,
                    kind: 'file',
                    metadataVersion: name.metadataVersion + 1,
                    metadataEnvelope: name.metadataEnvelope,
                },
                form,
            ),
        ),
    };
}

export async function copyFile(
    input: Omit<drive.CopyFile, 'node' | 'version'> & {
        node: { id: string; parentId: string; envelopes: Unsigned };
        version: { id: string; contentKeyEnvelope: Buffer };
    },
    forms: Forms = {},
) {
    const source = await objectOfVersion(input.sourceVersionId);
    return drive.copyFile({
        ...input,
        node: {
            ...input.node,
            envelopes: sealNode(
                input.userId,
                input.workspaceId,
                input.node.id,
                'file',
                input.node.envelopes,
                1,
                forms.name,
            ),
        },
        version: {
            ...input.version,
            signature: sealVersion(
                input.userId,
                {
                    workspaceId: input.workspaceId,
                    nodeId: input.node.id,
                    versionId: input.version.id,
                    objectId: source?.objectId ?? input.version.id,
                    contentSuite: source?.contentSuite ?? 0,
                    contentKeyEnvelope: input.version.contentKeyEnvelope,
                },
                forms.version,
            ),
        },
    });
}

/* A file sent through a link, taken in as its maker's device does. */
export function takeIn(
    input: Omit<Parameters<typeof takeInSentFile>[0], 'node' | 'version'> & {
        objectId: string;
        node: { id: string; parentId: string; envelopes: Unsigned };
        version: { id: string; contentKeyEnvelope: Buffer };
    },
    forms: Forms = {},
) {
    const { objectId, node, version, ...rest } = input;
    const { userId, workspaceId } = input;
    return takeInSentFile({
        ...rest,
        node: {
            ...node,
            envelopes: sealNode(
                userId,
                workspaceId,
                node.id,
                'file',
                node.envelopes,
                1,
                forms.name ?? 'saved',
            ),
        },
        version: {
            ...version,
            signature: sealVersion(
                userId,
                {
                    workspaceId,
                    nodeId: node.id,
                    versionId: version.id,
                    objectId,
                    contentSuite: 3,
                    contentKeyEnvelope: version.contentKeyEnvelope,
                },
                forms.version ?? 'saved',
            ),
        },
    });
}

type UnsignedAttach = { userId: string; contentKeyEnvelope: Buffer; keyId?: Buffer } & (
    | { mode: 'same-node'; keyEpoch: number }
    | {
          mode: 'sibling';
          node: {
              id: string;
              parentId: string;
              keyEpoch: number;
              parentKeyEpoch: number;
              keyEnvelope: Buffer;
              metadataEnvelope: Buffer;
          };
      }
);

export async function attachUpload(
    workspaceId: string,
    uploadId: string,
    input: UnsignedAttach,
    forms: Forms = {},
) {
    const [upload] = await db
        .select({ nodeId: driveUploads.nodeId, versionId: driveUploads.versionId })
        .from(driveUploads)
        .where(eq(driveUploads.id, uploadId));
    const object = upload ? await objectOfVersion(upload.versionId) : undefined;
    const nodeId = input.mode === 'same-node' ? (upload?.nodeId ?? uploadId) : input.node.id;
    const versionSignature = sealVersion(
        input.userId,
        {
            workspaceId,
            nodeId,
            versionId: upload?.versionId ?? uploadId,
            objectId: object?.objectId ?? uploadId,
            contentSuite: object?.contentSuite ?? 0,
            contentKeyEnvelope: input.contentKeyEnvelope,
        },
        forms.version,
    );
    return drive.attachUpload(
        workspaceId,
        uploadId,
        input.mode === 'same-node'
            ? { ...input, versionSignature }
            : {
                  ...input,
                  versionSignature,
                  node: {
                      ...input.node,
                      metadataSignature: sealNode(
                          input.userId,
                          workspaceId,
                          nodeId,
                          'file',
                          {
                              ...input.node,
                          },
                          1,
                          forms.name,
                      ).metadataSignature,
                  },
              },
    );
}

type UnsignedRotated = Omit<rotations.RotatedNodeInput, 'rotated'> & {
    rotated:
        | (Omit<
              NonNullable<rotations.RotatedNodeInput['rotated']>,
              'metadataSignature' | 'versions'
          > & {
              versions: { id: string; contentKeyEnvelope: Buffer | null; fromReplaced?: boolean }[];
          })
        | null;
};

/*
 * A record's origin as the server will copy it: the one the row already
 * carries, else its current envelope, signer and signature; null when there
 * is nothing to keep (unsigned, or the signer is gone).
 */
export function originOf(row: {
    envelope: Buffer | null;
    signerId: string | null;
    signature: Buffer | null;
    originEnvelope: Buffer | null;
    originSignerId: string | null;
    originSignature: Buffer | null;
}) {
    if (row.originEnvelope && row.originSignature)
        return row.originSignerId
            ? {
                  envelope: row.originEnvelope,
                  signerId: row.originSignerId,
                  signature: row.originSignature,
              }
            : null;
    return row.envelope && row.signature && row.signerId
        ? { envelope: row.envelope, signerId: row.signerId, signature: row.signature }
        : null;
}

/* The record a member's batch replaced (kept.ts, keepReplaced): a name's by its version, a version's by its id. */
export async function replacedPart(
    nodeId: string,
    of: { metadataVersion: number } | { versionId: string },
) {
    const [part] = await db
        .select()
        .from(driveReplacedParts)
        .where(
            and(
                eq(driveReplacedParts.nodeId, nodeId),
                'versionId' in of
                    ? eq(driveReplacedParts.versionId, of.versionId)
                    : eq(driveReplacedParts.metadataVersion, of.metadataVersion),
            ),
        );
    return part ?? null;
}

/* A node's metadata re-keyed by `userId` at `keyEpoch`, over the origin the server will copy. */
export async function metadataRekey(
    userId: string,
    workspaceId: string,
    nodeId: string,
    keyEpoch: number,
    metadataEnvelope: Buffer,
    originKeyEnvelope: Buffer = randomBytes(72),
    /* From the name kept at this version, not the one the item has. */
    fromReplaced: number | null = null,
) {
    const [node] = await db.select().from(driveNodes).where(eq(driveNodes.id, nodeId));
    const part = fromReplaced && (await replacedPart(nodeId, { metadataVersion: fromReplaced }));
    const origin = part
        ? originOf(part)
        : node
          ? originOf({
                envelope: node.metadataEnvelope,
                signerId: node.metadataSignerId,
                signature: node.metadataSignature,
                originEnvelope: node.metadataOriginEnvelope,
                originSignerId: node.metadataOriginSignerId,
                originSignature: node.metadataOriginSignature,
            })
          : null;
    if (!node || !origin) return null;
    return {
        originKeyEnvelope,
        signature: signerFor(userId).sign(
            metadataRekeyedStatement(
                {
                    workspaceId,
                    nodeId,
                    kind: node.kind,
                    metadataVersion: node.metadataVersion,
                    metadataEnvelope,
                    keyEpoch,
                },
                { ...origin, keyEnvelope: originKeyEnvelope },
            ),
        ),
    };
}

/* A version re-keyed by `userId` at `keyEpoch`, over the origin the server will copy. */
export async function versionRekey(
    userId: string,
    workspaceId: string,
    nodeId: string,
    versionId: string,
    keyEpoch: number,
    contentKeyEnvelope: Buffer,
    originKeyEnvelope: Buffer = randomBytes(72),
    fromReplaced = false,
) {
    const [row] = await db.select().from(fileVersions).where(eq(fileVersions.id, versionId));
    const object = await objectOfVersion(versionId);
    const part = fromReplaced && (await replacedPart(nodeId, { versionId }));
    const origin = part
        ? originOf(part)
        : row
          ? originOf({
                envelope: row.contentKeyEnvelope,
                signerId: row.signerId,
                signature: row.signature,
                originEnvelope: row.originEnvelope,
                originSignerId: row.originSignerId,
                originSignature: row.originSignature,
            })
          : null;
    if (!row || !object || !origin) return null;
    return {
        originKeyEnvelope,
        signature: signerFor(userId).sign(
            versionRekeyedStatement(
                {
                    workspaceId,
                    nodeId,
                    versionId,
                    objectId: object.objectId!,
                    contentSuite: object.contentSuite,
                    contentKeyEnvelope,
                    keyEpoch,
                },
                { ...origin, keyEnvelope: originKeyEnvelope },
            ),
        ),
    };
}

/*
 * A batch signed as a current client signs it. In a personal workspace each
 * record carries the rotating account's ordinary signature, as before re-keyed
 * records (and as shipped apps still send). In a group's area, where nothing a
 * rotation signs may claim authorship, a record with a writer's signature to
 * keep is re-keyed over it, and anything else is signed re-sealed.
 */
export async function rotateNodes(
    input: Omit<Parameters<typeof rotations.rotateNodes>[0], 'nodes'> & {
        nodes: UnsignedRotated[];
    },
    /* A personal drive's: a family's are signed re-sealed. */
    forms: Forms = {},
) {
    const [workspace] = await db
        .select({ ownerKind: workspaces.ownerKind })
        .from(workspaces)
        .where(eq(workspaces.id, input.workspaceId));
    const group = workspace?.ownerKind === 'group';
    const nodes: rotations.RotatedNodeInput[] = [];
    for (const item of input.nodes) {
        if (!item.rotated) {
            nodes.push({ ...item, rotated: null });
            continue;
        }
        const [node] = await db
            .select({ kind: driveNodes.kind, metadataVersion: driveNodes.metadataVersion })
            .from(driveNodes)
            .where(eq(driveNodes.id, item.id));
        const versions = [];
        // A version, or the name, carried as it is: nothing is signed over it.
        const epoch = item.rotated.againAt ?? input.targetEpoch;
        for (const version of item.rotated.versions) {
            if (!version.contentKeyEnvelope) {
                versions.push({ ...version, rekey: null, signature: null });
                continue;
            }
            const { contentKeyEnvelope } = version;
            const rekey = group
                ? await versionRekey(
                      input.userId,
                      input.workspaceId,
                      item.id,
                      version.id,
                      epoch,
                      contentKeyEnvelope,
                      undefined,
                      version.fromReplaced,
                  )
                : null;
            const object = await objectOfVersion(version.id);
            versions.push({
                ...version,
                rekey,
                signature: rekey
                    ? null
                    : signerFor(input.userId).sign(
                          versionStatement(
                              {
                                  workspaceId: input.workspaceId,
                                  nodeId: item.id,
                                  versionId: version.id,
                                  objectId: object?.objectId ?? version.id,
                                  contentSuite: object?.contentSuite ?? 0,
                                  contentKeyEnvelope,
                              },
                              group ? 'resealed' : forms.version,
                          ),
                      ),
            });
        }
        const { metadataEnvelope, metadataFromKept, metadataFromReplaced } = item.rotated;
        const renames =
            !!metadataFromKept ||
            (!!metadataFromReplaced && metadataFromReplaced !== node?.metadataVersion);
        const rekeyed =
            group && metadataEnvelope && !renames
                ? await metadataRekey(
                      input.userId,
                      input.workspaceId,
                      item.id,
                      epoch,
                      metadataEnvelope,
                      undefined,
                      metadataFromReplaced,
                  )
                : null;
        nodes.push({
            ...item,
            rotated: {
                ...item.rotated,
                versions,
                metadataRekey: rekeyed,
                metadataSignature:
                    rekeyed || !metadataEnvelope
                        ? null
                        : signerFor(input.userId).sign(
                              metadataStatement(
                                  {
                                      workspaceId: input.workspaceId,
                                      nodeId: item.id,
                                      kind: node?.kind ?? 'folder',
                                      metadataVersion:
                                          (node?.metadataVersion ?? 1) + (renames ? 1 : 0),
                                      metadataEnvelope,
                                  },
                                  group ? 'resealed' : forms.name,
                              ),
                          ),
            },
        });
    }
    return rotations.rotateNodes({ ...input, nodes });
}
