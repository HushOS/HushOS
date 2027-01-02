import { linkResponse as identityLink, upgradeLink } from '@/lib/api/auth-responses.server';
import '@/lib/server-only';
import type { UploadRefusedView } from '@hushos/drive/api';
import type * as drive from '@hushos/drive/server';
import { t } from 'elysia';

/*
 * What every Drive route answers (drive.server.ts), field for field: the reads that carry keys and
 * the tree, then the writes, uploads, URLs, storage, trash and reports. Elysia checks a reply
 * against its schema and drops every field the schema does not name, so a column added to a row
 * later stays on the server. Each mirrors what @hushos/drive/server returns (nodeView,
 * versionView, shareView, linkView, uploadView, publicIdentity, rotationWorkView): a field
 * the schema misses is silently dropped, and one it requires that the view leaves out fails the
 * request. Envelopes, signatures and salts are Base64url, kept as plain strings; byte counts are
 * decimal strings and dates ISO strings, as the views make them. Suites and key-derivation
 * versions stay plain integers: a reader refuses one it does not know, so the server must not.
 */

const signer = t.Object({ id: t.String() });

/* RekeyView: what a rotation kept of a record's writer, and the re-keyer's signature; or null. */
const rekey = t.Nullable(
    t.Object({
        origin: t.Object({
            envelope: t.String(),
            signer: t.Nullable(signer),
            signature: t.String(),
            keyEnvelope: t.String(),
        }),
        signature: t.String(),
    }),
);
/* NameBeforeView: the name a member's batch replaced in a running key change, as it was. */
const nameBefore = t.Object({
    metadataVersion: t.Integer(),
    metadataEnvelope: t.String(),
    metadataSigner: t.Nullable(signer),
    metadataSignature: t.Nullable(t.String()),
    metadataRekey: rekey,
});
/* DroppedView: who the server says dropped a kept origin; or null. */
const dropped = t.Nullable(t.Object({ by: signer }));

/* A version as a link visitor sees it (VisitorVersionView): no signer, signature or origin. */
const visitorVersionFields = {
    id: t.String(),
    objectId: t.String(),
    contentKeyEnvelope: t.String(),
    status: t.Union([t.Literal('pending'), t.Literal('ready'), t.Literal('purged')]),
    objectStatus: t.Union([t.Literal('pending'), t.Literal('ready'), t.Literal('missing')]),
    contentSuite: t.Integer(),
    // Suite 4 only: the root its writer signed.
    contentRoot: t.Optional(t.String()),
    chunkSize: t.Integer(),
    chunkCount: t.Integer(),
    contentNonce: t.String(),
    // Suite 1 only; null under suites 2 and 3.
    plaintextSize: t.Nullable(t.String()),
    ciphertextSize: t.String(),
    readyAt: t.Nullable(t.String()),
    // Only where a key change carried the record as it was, for every reader: it doesn't open.
    unopened: t.Optional(t.Literal(true)),
};
/* VersionView: null signer and signature before signatures, null rekey unless a rotation kept one. */
const versionFields = {
    ...visitorVersionFields,
    // Not in a report's snapshot.
    createdAt: t.Optional(t.String()),
    signer: t.Nullable(signer),
    signature: t.Nullable(t.String()),
    rekey,
    originDropped: dropped,
    byLink: t.Optional(t.Literal(true)),
};
const version = t.Object(versionFields);
const visitorVersion = t.Object(visitorVersionFields);

/*
 * A node as a link visitor sees it (VisitorNodeView): no metadata signer, signature or origin,
 * and changeSeq null. A grantee's (granteeView) is a member's with changeSeq null.
 */
const visitorNodeFields = {
    id: t.String(),
    workspaceId: t.String(),
    parentId: t.Nullable(t.String()),
    kind: t.Union([t.Literal('folder'), t.Literal('file')]),
    keyEpoch: t.Integer(),
    parentKeyEpoch: t.Integer(),
    keyEnvelope: t.String(),
    // Set together while a rotation runs, null otherwise.
    prevKeyEnvelope: t.Nullable(t.String()),
    prevKeyEpoch: t.Nullable(t.Integer()),
    prevParentKeyEpoch: t.Nullable(t.Integer()),
    metadataVersion: t.Integer(),
    metadataEnvelope: t.String(),
    trashedAt: t.Nullable(t.String()),
    changeSeq: t.Nullable(t.Integer()),
    createdAt: t.String(),
    updatedAt: t.String(),
    envelopeSuite: t.Integer(),
    // As `unopened` on a version, of the name.
    metadataUnopened: t.Optional(t.Literal(true)),
};
const nodeFields = {
    ...visitorNodeFields,
    currentVersion: t.Nullable(version),
    metadataSigner: t.Nullable(signer),
    metadataSignature: t.Nullable(t.String()),
    metadataRekey: rekey,
    metadataOriginDropped: dropped,
    // Set aside as the keys around it changed. Never to a grantee (granteeView) or a visitor.
    frozen: t.Optional(t.Literal(true)),
};
export const node = t.Object(nodeFields);
const visitorNode = t.Object({ ...visitorNodeFields, currentVersion: t.Nullable(visitorVersion) });

/* Someone's public identity (publicIdentity): a version 1 identity has no ML-DSA key or statement. */
export const servedIdentityFields = {
    keyVersion: t.Integer(),
    identityVersion: t.Union([t.Literal(1), t.Literal(2), t.Literal(3)]),
    encryptionPublicKey: t.String(),
    signingPublicKey: t.String(),
    mlDsaPublicKey: t.Nullable(t.String()),
    kemPublicKey: t.Nullable(t.String()),
    keysSignature: t.Nullable(t.String()),
};
const servedIdentity = t.Object(servedIdentityFields);

/* The member's own wrapped workspace key (WorkspaceKeyEnvelope), served as version 1. */
const workspaceGrant = t.Object({
    version: t.Literal(1),
    workspaceId: t.String(),
    keyVersion: t.Integer(),
    workspaceKeyVersion: t.Integer(),
    wrappingSalt: t.String(),
    wrappingNonce: t.String(),
    encryptedKey: t.String(),
});
/* A rotation the owner's device has not finished. */
const rotation = t.Object({
    id: t.String(),
    nodeId: t.String(),
    targetEpoch: t.Integer(),
    // A family folder's (route 25): who started it, null for a roster's own.
    startedBy: t.Optional(t.Nullable(t.String())),
    left: t.Optional(t.Boolean()),
});

const role = t.Union([t.Literal('viewer'), t.Literal('editor')]);
/* A family share's or link's record (ShareRecordView). */
const shareRecord = t.Object({
    statement: t.String(),
    signature: t.String(),
    granterMlDsaPublicKey: t.String(),
});
/* ShareView: the owner's view of a live share; suite told apart by the envelope's length. */
const shareFields = {
    id: t.String(),
    role,
    keyEpoch: t.Integer(),
    createdAt: t.String(),
    suite: t.Union([t.Literal(1), t.Literal(2), t.Literal(3), t.Literal(4), t.Literal(5)]),
    grantee: t.Object({ id: t.String(), name: t.String(), email: t.String() }),
    // In a family folder: who made it (docs/family-sharing-design.md 5).
    sharedById: t.Optional(t.Nullable(t.String())),
    recordDigest: t.Optional(t.Nullable(t.String())),
    record: t.Optional(t.Nullable(shareRecord)),
};
/* LinkView: the owner's view of a live link, never its token. Null secret on links made before it. */
/* What a family's managers have to choose for a link since somebody went. */
export const linkChoice = t.Optional(
    t.Object({ after: t.Union([t.Literal('left'), t.Literal('removed')]), since: t.String() }),
);
const linkFields = {
    id: t.String(),
    keyEpoch: t.Integer(),
    secretEnvelope: t.Nullable(t.String()),
    hasPassword: t.Boolean(),
    kdfVersion: t.Integer(),
    expiresAt: t.Nullable(t.String()),
    ended: t.Optional(t.Literal(true)),
    useCount: t.Integer(),
    lastUsedAt: t.Nullable(t.String()),
    createdAt: t.String(),
    /* The maker's private note, sealed, or null for none; served to its maker alone. */
    noteEnvelope: t.Optional(t.Nullable(t.String())),
    sharedById: t.Optional(t.Nullable(t.String())),
    recordDigest: t.Optional(t.Nullable(t.String())),
    record: t.Optional(t.Nullable(shareRecord)),
    generation: t.Optional(t.Integer()),
    edit: t.Optional(
        t.Object({
            writerRecord: t.String(),
            writerRecordKeyVersion: t.Nullable(t.Integer()),
            spaceLimit: t.Nullable(t.String()),
            choice: linkChoice,
        }),
    ),
};

/* GET /drive/workspace: the personal workspace, the member's grant, its root and any rotation. */
export const workspaceResponse = t.Object({
    workspaceId: t.String(),
    changeSeq: t.Integer(),
    grant: t.Nullable(workspaceGrant),
    root: t.Nullable(node),
    rotation: t.Nullable(rotation),
});

/*
 * GET /drive/spaces: the personal space first, then each group's areas while groups are on. A
 * personal area has no id seed and no area grant, only the member's own; told apart by
 * `space.kind`, so no reply matches both variants.
 */
const areaFields = {
    workspaceId: t.String(),
    workspaceKeyVersion: t.Integer(),
    changeSeq: t.Integer(),
    root: t.Nullable(node),
    rotation: t.Nullable(rotation),
    selfGrant: t.Nullable(workspaceGrant),
};
export const spacesResponse = t.Object({
    spaces: t.Array(
        t.Union([
            t.Object({
                space: t.Object({ kind: t.Literal('personal') }),
                areas: t.Array(t.Object(areaFields)),
            }),
            t.Object({
                space: t.Object({
                    kind: t.Literal('group'),
                    groupId: t.String(),
                    name: t.String(),
                }),
                areas: t.Array(
                    t.Object({
                        ...areaFields,
                        idSeed: t.String(),
                        grant: t.Nullable(
                            t.Object({
                                workspaceKeyVersion: t.Integer(),
                                granteeKeyVersion: t.Integer(),
                                granterUserId: t.String(),
                                rosterVersion: t.Integer(),
                                rosterDigest: t.String(),
                                envelope: t.String(),
                            }),
                        ),
                    }),
                ),
            }),
        ]),
    ),
});

const receivedShareFields = {
    id: t.String(),
    workspaceId: t.String(),
    role,
    keyEpoch: t.Integer(),
    shareEnvelope: t.String(),
    // Set together while a rotation in flight replaced an envelope that still opens, null otherwise.
    prevShareEnvelope: t.Nullable(t.String()),
    prevKeyEpoch: t.Nullable(t.Integer()),
    createdAt: t.String(),
    cursor: t.String(),
    node,
};
/* GET /drive/shares: each share received, its node a root of its own seen as a grantee. */
export const sharedWithMeResponse = t.Object({
    shares: t.Array(
        t.Object({
            ...receivedShareFields,
            granter: t.Object({
                id: t.String(),
                name: t.String(),
                email: t.String(),
                ...servedIdentityFields,
            }),
            // A family share: the family's name, its maker and their record (family sharing, 5).
            family: t.Optional(
                t.Nullable(
                    t.Object({
                        name: t.String(),
                        sharedBy: t.Nullable(
                            t.Object({
                                id: t.String(),
                                name: t.String(),
                                email: t.String(),
                                ...servedIdentityFields,
                            }),
                        ),
                        record: shareRecord,
                    }),
                ),
            ),
        }),
    ),
});

/* GET /drive/shares/mine: what the caller shares out, by account and by link, with the nodes. */
export const sharedByMeResponse = t.Object({
    shares: t.Array(t.Object({ ...shareFields, node, granteeIdentity: servedIdentity })),
    links: t.Array(t.Object({ ...linkFields, node })),
});

/* Everybody in one of the two lists below, once, with their keys and the link that brought them there. */
const people = t.Array(
    t.Object({
        id: t.String(),
        name: t.String(),
        email: t.String(),
        ...servedIdentityFields,
        // Only for somebody whose keys now came by the upgrade to version 3.
        upgrade: t.Optional(upgradeLink),
    }),
);
/* GET /drive/shares/received: GET /drive/shares, with everybody listed once and named by id. */
export const sharesReceivedResponse = t.Object({
    shares: t.Array(
        t.Object({
            ...receivedShareFields,
            granterId: t.String(),
            family: t.Nullable(
                t.Object({
                    name: t.String(),
                    sharedById: t.Nullable(t.String()),
                    record: shareRecord,
                }),
            ),
        }),
    ),
    people,
});
/* GET /drive/shares/given: GET /drive/shares/mine, the same way. */
const { grantee: _grantee, ...givenShareFields } = shareFields;
export const sharesGivenResponse = t.Object({
    shares: t.Array(t.Object({ ...givenShareFields, node, granteeId: t.String() })),
    links: t.Array(t.Object({ ...linkFields, node })),
    people,
});

/* GET /drive/nodes/:id/children: a page of a folder; nodes as a grantee sees them through a share. */
export const listingResponse = t.Object({
    folder: node,
    ancestors: t.Array(node),
    children: t.Array(node),
    nextCursor: t.Nullable(t.String()),
});

/* GET /drive/nodes/:id/versions: the ready versions, newest first. */
export const versionsResponse = t.Object({
    versions: t.Array(
        t.Object({
            ...versionFields,
            current: t.Boolean(),
            supersededAt: t.Nullable(t.String()),
            createdAt: t.String(),
            mayDelete: t.Boolean(),
        }),
    ),
});

/* GET /drive/nodes/:id/history: a page of versions, and the past keys they are under. */
export const historyResponse = t.Object({
    versions: t.Array(
        t.Object({
            ...versionFields,
            current: t.Boolean(),
            supersededAt: t.Nullable(t.String()),
            createdAt: t.String(),
            mayDelete: t.Boolean(),
            keyId: t.Nullable(t.String()),
            keyEpoch: t.Nullable(t.Integer()),
            restoredFromAt: t.Optional(t.Nullable(t.String())),
            stays: t.Optional(t.Nullable(t.Object({ until: t.String(), atLeast: t.Boolean() }))),
        }),
    ),
    pastKeys: t.Array(
        t.Object({
            keyId: t.String(),
            keyEnvelope: t.Nullable(t.String()),
            keyEpoch: t.Integer(),
            listed: t.Nullable(t.String()),
            // The list's signature covers which of their keys it was made with.
            signer: t.Object({ id: t.String(), keyVersion: t.Integer() }),
            signature: t.String(),
        }),
    ),
    nextCursor: t.Nullable(t.String()),
    whole: t.Boolean(),
    versionChanges: t.Nullable(t.Integer()),
    earlier: t.Optional(
        t.Object({ versions: t.Integer(), mayDelete: t.Boolean(), currentVersionId: t.String() }),
    ),
});

/* GET /drive/nodes/:id/shares. */
export const nodeSharesResponse = t.Object({ shares: t.Array(t.Object(shareFields)) });

/* GET /drive/nodes/:id/links. */
export const nodeLinksResponse = t.Object({ links: t.Array(t.Object(linkFields)) });

/* GET /drive/workspaces/:id/documents/:kind: the sealed document, or null before the first write. */
const document = t.Object({
    kind: t.String(),
    version: t.Integer(),
    envelope: t.String(),
    updatedAt: t.String(),
    envelopeSuite: t.Integer(),
    workspaceKeyVersion: t.Optional(t.Integer()),
});
export const documentResponse = t.Object({ document: t.Nullable(document) });

/*
 * GET /drive/workspaces/:id/changes. Each change is told apart by `kind`, so no change matches
 * two variants. The workspace feed never holds `entered` or `left` today; the type allows them.
 */
const membershipKind = t.Union([t.Literal('entered'), t.Literal('left')]);
export const changesResponse = t.Object({
    changes: t.Array(
        t.Union([
            t.Object({ kind: t.Literal('node'), changeSeq: t.Integer(), node }),
            t.Object({
                kind: t.Literal('tombstone'),
                changeSeq: t.Integer(),
                nodeId: t.String(),
                parentId: t.Nullable(t.String()),
            }),
            t.Object({ kind: membershipKind, changeSeq: t.Integer(), nodeId: t.String() }),
        ]),
    ),
    resync: t.Boolean(),
    nextCursor: t.Integer(),
    hasMore: t.Boolean(),
    head: t.Integer(),
    droppedThrough: t.Integer(),
    // True only for who may read GET /drive/workspaces/:id/kept, while it has anything.
    kept: t.Boolean(),
    // And GET /drive/workspaces/:id/replaced.
    replaced: t.Boolean(),
});

/*
 * GET /drive/workspaces/:id/kept: what moves and renames replaced, with the wrapped keys above each
 * kept key (KeptPage). Its own reply, for the owner or a family's manager: nothing of it is on a node.
 */
const keptItemFields = {
    node,
    needsNewKeys: t.Boolean(),
    keys: t.Array(
        t.Object({
            keyEpoch: t.Integer(),
            keyEnvelope: t.String(),
            parentId: t.String(),
            parentKeyEpoch: t.Integer(),
            replacedBy: t.Nullable(signer),
        }),
    ),
    names: t.Array(
        t.Object({
            keyEpoch: t.Integer(),
            metadataVersion: t.Integer(),
            metadataEnvelope: t.String(),
            metadataSigner: t.Nullable(signer),
            metadataSignature: t.Nullable(t.String()),
            metadataRekey: rekey,
            unopened: t.Optional(t.Literal(true)),
        }),
    ),
};
const keptItem = t.Object(keptItemFields);
const keptAround = {
    above: t.Array(keptItem),
    cut: t.Boolean(),
    steps: t.Array(
        t.Object({
            nodeId: t.String(),
            keyEpoch: t.Integer(),
            keyEnvelope: t.String(),
            parentId: t.Nullable(t.String()),
            parentKeyEpoch: t.Integer(),
            previous: t.Boolean(),
        }),
    ),
};
export const keptResponse = t.Object({
    items: t.Array(keptItem),
    ...keptAround,
    nextCursor: t.Nullable(t.String()),
});
/* POST /drive/workspaces/:id/kept/look: items a key change could not re-key (LookPage). */
export const lookResponse = t.Object({
    items: t.Array(
        t.Object({
            ...keptItemFields,
            versions: t.Array(
                t.Object({
                    id: t.String(),
                    objectId: t.String(),
                    contentSuite: t.Integer(),
                    contentRoot: t.Optional(t.String()),
                    contentKeyEnvelope: t.String(),
                    origin: t.Nullable(t.String()),
                    unopened: t.Optional(t.Literal(true)),
                }),
            ),
            nameBefore: t.Optional(nameBefore),
        }),
    ),
    ...keptAround,
    left: t.Array(t.String()),
});

/* POST /drive/workspaces/:id/move-out/check: those that may not go. */
export const moveOutCheckedResponse = t.Object({ stays: t.Array(t.String()) });

/* POST /drive/workspaces/:id/copies/check: each file's answer, in order. */
export const copiesCheckedResponse = t.Object({
    results: t.Array(
        t.Object({
            id: t.String(),
            state: t.Union([
                t.Literal('there'),
                t.Literal('missing'),
                t.Literal('set-aside'),
                t.Literal('replaced'),
                t.Literal('trashed'),
                t.Literal('gone'),
            ]),
            placed: t.Boolean(),
        }),
    ),
});

/* POST /drive/workspaces/:id/kept/confirm: each item's outcome, in order. */
export const keptConfirmedResponse = t.Object({
    results: t.Array(
        t.Union([
            t.Object({ id: t.String(), status: t.Literal('confirmed') }),
            t.Object({
                id: t.String(),
                status: t.Literal('refused'),
                reason: t.Union([
                    t.Literal('not-found'),
                    t.Literal('stale'),
                    t.Literal('needs-new-keys'),
                    t.Literal('rotating'),
                ]),
            }),
        ]),
    ),
});

/*
 * GET /drive/workspaces/:id/replaced and POST .../replaced/look: what members' batches replaced, for
 * someone who manages the family (ReplacedPage).
 */
const signedRecord = {
    signer: t.Nullable(signer),
    signature: t.Nullable(t.String()),
    rekey,
};
export const replacedResponse = t.Object({
    items: t.Array(
        t.Object({
            ...keptItemFields,
            versions: t.Array(
                t.Object({
                    id: t.String(),
                    objectId: t.String(),
                    contentSuite: t.Integer(),
                    contentRoot: t.Optional(t.String()),
                    contentKeyEnvelope: t.String(),
                    plaintextSize: t.Nullable(t.String()),
                    contentNonce: t.String(),
                    ...signedRecord,
                    unopened: t.Optional(t.Literal(true)),
                    earlier: t.Optional(t.Literal(true)),
                }),
            ),
            replaced: t.Object({
                keys: t.Array(
                    t.Object({
                        keyEpoch: t.Integer(),
                        keyEnvelope: t.String(),
                        parentId: t.String(),
                        parentKeyEpoch: t.Integer(),
                    }),
                ),
                parts: t.Array(
                    t.Object({
                        metadataVersion: t.Nullable(t.Integer()),
                        versionId: t.Nullable(t.String()),
                        keyEpoch: t.Integer(),
                        envelope: t.String(),
                        replacedBy: t.Array(signer),
                        ...signedRecord,
                    }),
                ),
            }),
            past: t.Optional(
                t.Object({
                    entries: t.Array(
                        t.Object({
                            keyId: t.String(),
                            keyEnvelope: t.Nullable(t.String()),
                            keyEpoch: t.Integer(),
                            ofEpoch: t.Nullable(t.Integer()),
                            waits: t.Boolean(),
                            listed: t.String(),
                            signerId: t.String(),
                            signerKeyVersion: t.Integer(),
                            signature: t.String(),
                            rest: t.Nullable(t.String()),
                        }),
                    ),
                    kept: t.Array(
                        t.Object({
                            keyId: t.String(),
                            keyEnvelope: t.String(),
                            keyEpoch: t.Integer(),
                            since: t.Optional(t.Literal(true)),
                        }),
                    ),
                    versions: t.Array(t.Object({ id: t.String(), keyId: t.Nullable(t.String()) })),
                }),
            ),
        }),
    ),
    ...keptAround,
    replacedSteps: keptAround.steps,
    grants: t.Array(
        t.Object({
            workspaceKeyVersion: t.Integer(),
            granteeKeyVersion: t.Integer(),
            granterUserId: t.String(),
            rosterVersion: t.Integer(),
            rosterDigest: t.String(),
            envelope: t.String(),
        }),
    ),
    nextCursor: t.Nullable(t.String()),
});
/* POST /drive/workspaces/:id/replaced/confirm: each item's outcome, in order. */
export const replacedConfirmedResponse = t.Object({
    results: t.Array(
        t.Union([
            t.Object({ id: t.String(), status: t.Literal('confirmed') }),
            t.Object({
                id: t.String(),
                status: t.Literal('refused'),
                reason: t.Union([
                    t.Literal('not-found'),
                    t.Literal('stale'),
                    t.Literal('yours'),
                    t.Literal('unnamed'),
                    t.Literal('past-keys'),
                ]),
            }),
        ]),
    ),
});

/* GET /drive/shares/:id/changes: as the workspace feed, without the owner's sequence numbers. */
export const shareChangesResponse = t.Object({
    changes: t.Array(
        t.Union([
            t.Object({ kind: t.Literal('node'), node }),
            t.Object({
                kind: t.Literal('tombstone'),
                nodeId: t.String(),
                parentId: t.Nullable(t.String()),
            }),
            t.Object({ kind: membershipKind, nodeId: t.String() }),
        ]),
    ),
    cursor: t.String(),
    hasMore: t.Boolean(),
    resync: t.Boolean(),
});

/* A file's past keys in a key change, and those that no list closes yet. */
const pastWork = {
    entries: t.Array(
        t.Object({
            keyId: t.String(),
            keyEnvelope: t.Nullable(t.String()),
            keyEpoch: t.Integer(),
            ofEpoch: t.Nullable(t.Integer()),
            closed: t.Nullable(
                t.Object({
                    listed: t.String(),
                    signerId: t.String(),
                    signerKeyVersion: t.Integer(),
                    signature: t.String(),
                }),
            ),
        }),
    ),
    open: t.Array(
        t.Object({
            keyId: t.String(),
            count: t.Integer(),
            digest: t.String(),
            listed: t.Nullable(t.String()),
        }),
    ),
};
/*
 * A node of a rotation's work (rotationWorkView): the node, its versions, its live shares with
 * their grantees' identities and its live links. Also what a family folder's root is served as
 * (groups route 29).
 */
export const rotationWorkNode = t.Object({
    ...nodeFields,
    depth: t.Integer(),
    nameBefore: t.Optional(nameBefore),
    versions: t.Array(
        t.Object({
            id: t.String(),
            objectId: t.String(),
            contentKeyEnvelope: t.String(),
            contentSuite: t.Integer(),
            contentRoot: t.Optional(t.String()),
            plaintextSize: t.Nullable(t.String()),
            signer: t.Nullable(signer),
            signature: t.Nullable(t.String()),
            rekey,
            unopened: t.Optional(t.Literal(true)),
        }),
    ),
    // A file's past keys, in a change that carries them.
    history: t.Optional(
        t.Object({
            // The version of the lists `open` has the lines of: 2 for an asker on version 3 keys, else 1.
            list: t.Optional(t.Literal(2)),
            ...pastWork,
            unnamed: t.Array(t.String()),
            before: t.Optional(t.Object({ ...pastWork, keyEpoch: t.Integer() })),
        }),
    ),
    // In a family folder each carries the record its maker signed, null for none.
    shares: t.Array(
        t.Object({
            id: t.String(),
            granteeUserId: t.String(),
            grantee: servedIdentity,
            record: t.Optional(t.Nullable(shareRecord)),
        }),
    ),
    links: t.Array(
        t.Object({
            id: t.String(),
            hasPassword: t.Boolean(),
            secretEnvelope: t.Nullable(t.String()),
            kdfVersion: t.Integer(),
            record: t.Optional(t.Nullable(shareRecord)),
        }),
    ),
    // The edit links, to a device that names the kind.
    editLinks: t.Optional(
        t.Array(
            t.Object({
                id: t.String(),
                kdfVersion: t.Integer(),
                generation: t.Integer(),
                writerRecord: t.String(),
                writerRecordKeyVersion: t.Nullable(t.Integer()),
                signingPublicKey: t.String(),
                mlDsaPublicKey: t.String(),
                record: t.Nullable(shareRecord),
            }),
        ),
    ),
});

/*
 * GET /drive/nodes/:id/rotation/work: a batch of nodes with everything sealed under their keys.
 * The rotation is served without its id here. Each link carries its derivation version (`kdfVersion`),
 * so a client ends a link of an older one rather than re-sealing it.
 */
export const rotationWorkResponse = t.Object({
    rotation: t.Object({ nodeId: t.String(), targetEpoch: t.Integer() }),
    nodes: t.Array(rotationWorkNode),
    nextCursor: t.Nullable(t.String()),
    done: t.Boolean(),
});

/* POST /drive/nodes/:id/rotation/items: items of the running change, as its work has them. */
export const rotationItemsResponse = t.Object({
    nodes: t.Array(rotationWorkNode),
});

/* GET /drive/links/open: the link a visitor's token names, and its node as a visitor sees it. */
export const openLinkResponse = t.Object({
    link: t.Object({
        id: t.String(),
        workspaceId: t.String(),
        keyEpoch: t.Integer(),
        hasPassword: t.Boolean(),
        kdfVersion: t.Integer(),
        linkSalt: t.String(),
        linkEnvelope: t.String(),
        expiresAt: t.Nullable(t.String()),
        edit: t.Optional(
            t.Object({ generation: t.Integer(), paused: t.Optional(t.Literal(true)) }),
        ),
    }),
    node: visitorNode,
});

/* GET /drive/links/nodes/:nodeId/children: a page of a folder beneath the link, as a visitor sees it. */
export const linkListingResponse = t.Object({
    folder: visitorNode,
    ancestors: t.Array(visitorNode),
    children: t.Array(visitorNode),
    nextCursor: t.Nullable(t.String()),
});

/* ------------------------------------------------------------------------- */
/* The rest of Drive: writes, uploads, URLs, storage, trash and reports       */
/* ------------------------------------------------------------------------- */

/*
 * GET /drive/capabilities. `groups` is always sent by this server; the type keeps it optional for
 * servers from before families, so the schema does too.
 */
export const capabilitiesResponse = t.Object({
    protocolVersion: t.Integer(),
    contentSuites: t.Array(t.Integer()),
    envelopeSuites: t.Array(t.Integer()),
    chunkSize: t.Integer(),
    maxFileBytes: t.String(),
    maxDepth: t.Integer(),
    nameMaxCodePoints: t.Integer(),
    tombstoneDays: t.Integer(),
    trashRetentionDays: t.Integer(),
    groups: t.Optional(t.Boolean()),
    // Absent while off, so that an app from before them is told nothing new.
    identityV3: t.Optional(t.Literal(true)),
    addLinks: t.Optional(t.Literal(true)),
    editLinks: t.Optional(t.Literal(true)),
    photos: t.Optional(t.Literal(true)),
    keepVersions: t.Optional(t.Literal(true)),
    partMd5: t.Optional(t.Literal(true)),
});

/* POST /drive/workspaces/:id/epochs: the epochs reserved, both ends included. */
export const epochsResponse = t.Object({ from: t.Integer(), to: t.Integer() });

/* GET /drive/workspaces/:id/grants: every live share and link in a workspace, by item. */
export const workspaceGrantsResponse = t.Object({
    shares: t.Array(
        t.Object({
            nodeId: t.String(),
            grantee: t.Object({ id: t.String(), name: t.String() }),
        }),
    ),
    links: t.Array(t.Object({ nodeId: t.String(), expiresAt: t.Nullable(t.String()) })),
});
/* POST /drive/workspaces/:id/signature-halves: those of the signatures asked for that the server has. */
export const signatureHalvesResponse = t.Object({
    batches: t.Array(t.Object({ count: t.Integer(), signature: t.String() })),
    records: t.Array(
        t.Object({ id: t.String(), batch: t.Integer(), index: t.Integer(), path: t.String() }),
    ),
});
/* POST /drive/workspaces/:id/writers and /former-writers: the keys of people the records name (RecordWriters). */
export const recordWritersResponse = t.Object({
    people: t.Array(
        t.Object({ id: t.String(), ...servedIdentityFields, links: t.Array(identityLink) }),
    ),
});
/* GET /drive/workspaces/:id/rekeys: a family folder's items still due for new keys. */
export const rekeysDueResponse = t.Object({ nodes: t.Array(t.Object({ nodeId: t.String() })) });

/* POST /drive/workspaces/:id/root: false when the root was there already (a retry). */
export const rootResponse = t.Object({ created: t.Boolean(), root: node });

/*
 * POST /drive/folders: the folders in the order sent, and the last change number they took; null,
 * with each folder a grantee's, when they were made through a share.
 */
export const foldersResponse = t.Object({
    nodes: t.Array(node),
    changeSeq: t.Nullable(t.Integer()),
});

/*
 * One node as it is now: rename, move, trash, restore, copy and a version restored. A member gets
 * the member's view; an editor working through a share the grantee's, without the owner's changeSeq.
 */
export const nodeResponse = t.Object({ node });

/*
 * The batches: one result per id, in order, told apart by `status`, so no result matches two
 * variants. A refusal carries the single route's words for it.
 */
const trashRefusal = t.Union([
    t.Literal('not-found'),
    t.Literal('forbidden'),
    t.Literal('root'),
    t.Literal('trashed'),
]);
const restoreRefusal = t.Union([
    t.Literal('not-found'),
    t.Literal('not-trashed'),
    t.Literal('removed'),
    t.Literal('parent-trashed'),
]);
const purgeRefusal = t.Union([
    t.Literal('not-found'),
    t.Literal('root'),
    t.Literal('not-trashed'),
    t.Literal('forbidden'),
    t.Literal('busy'),
    t.Literal('changed'),
]);
/* Inside `by`, a folder of the same request that went: it went with it. */
const covered = t.Object({ id: t.String(), status: t.Literal('covered'), by: t.String() });
const refusedFields = { id: t.String(), status: t.Literal('refused'), message: t.String() };

/* POST /drive/workspaces/:id/trash-batch. */
export const trashBatchResponse = t.Object({
    results: t.Array(
        t.Union([
            t.Object({
                id: t.String(),
                status: t.Literal('trashed'),
                trashedAt: t.String(),
                // Null for an editor through a share: the owner's change count is a member's.
                changeSeq: t.Nullable(t.Integer()),
            }),
            covered,
            t.Object({ ...refusedFields, reason: trashRefusal }),
        ]),
    ),
});
/* POST /drive/workspaces/:id/restore-batch: in place only, so nothing is covered. */
export const restoreBatchResponse = t.Object({
    results: t.Array(
        t.Union([
            t.Object({ id: t.String(), status: t.Literal('restored'), changeSeq: t.Integer() }),
            t.Object({ ...refusedFields, reason: restoreRefusal }),
        ]),
    ),
});
/* POST /drive/workspaces/:id/versions/restore. */
export const restoreVersionsResponse = t.Object({
    results: t.Array(
        t.Union([
            t.Object({ id: t.String(), status: t.Literal('restored'), node }),
            t.Object({
                ...refusedFields,
                code: t.Unsafe<UploadRefusedView['code']>(t.String()),
                data: t.Optional(t.Object({ identity: t.Optional(t.Literal('upgraded')) })),
                reason: t.Union([
                    t.Literal('not-found'),
                    t.Literal('gone'),
                    t.Literal('forbidden'),
                    t.Literal('held'),
                    t.Literal('trashed'),
                    t.Literal('frozen'),
                    t.Literal('rotating'),
                    t.Literal('stale'),
                    t.Literal('not-superseded'),
                    t.Literal('unavailable'),
                    t.Literal('invalid'),
                    t.Literal('bad-signature'),
                    t.Literal('conflict'),
                    t.Literal('over-quota'),
                ]),
            }),
        ]),
    ),
});
/* POST /drive/workspaces/:id/purge-batch. */
export const purgeBatchResponse = t.Object({
    results: t.Array(
        t.Union([
            t.Object({ id: t.String(), status: t.Literal('purged'), changeSeq: t.Integer() }),
            covered,
            t.Object({ ...refusedFields, reason: purgeRefusal }),
        ]),
    ),
});

/*
 * An upload as uploadView makes it. The object's framing is gone once an aborted upload's object
 * row is retired: objectId null, chunkCount 0 and ciphertextSize '0' then.
 */
const upload = t.Object({
    id: t.String(),
    nodeId: t.String(),
    versionId: t.String(),
    objectId: t.Nullable(t.String()),
    status: t.Union([
        t.Literal('open'),
        t.Literal('completing'),
        t.Literal('conflicted'),
        t.Literal('completed'),
        t.Literal('aborted'),
    ]),
    chunkCount: t.Integer(),
    ciphertextSize: t.String(),
    expiresAt: t.String(),
    // In suite 4 alone, and only where its store checks parts that way.
    partMd5: t.Optional(t.Literal(true)),
});
/* Presigned part URLs, each with the exact length its part must have. */
const partUrl = { partNumber: t.Integer(), length: t.Integer(), url: t.String() };
const partHeaders = t.Array(
    t.Object({
        name: t.Union([
            t.Literal('x-amz-checksum-sha256'),
            t.Literal('x-amz-content-sha256'),
            t.Literal('content-md5'),
        ]),
        value: t.String(),
    }),
);
const partUrlsFields = {
    // `headers` in suite 4 alone.
    parts: t.Array(t.Object({ ...partUrl, headers: t.Optional(partHeaders) })),
    urlExpiresAt: t.String(),
};

/* POST /drive/uploads: the upload and its first part URLs. */
export const beginUploadResponse = t.Object({ upload, ...partUrlsFields });

/* GET /drive/uploads/:id/parts. */
export const partUrlsResponse = t.Object({
    ...partUrlsFields,
    uploadExpiresAt: t.Optional(t.String()),
});

/* POST /drive/uploads/:id/parts. `signed`: the version's signature was there already, or came with these. */
export const partAddressesResponse = t.Object({
    parts: t.Array(t.Object({ ...partUrl, headers: partHeaders })),
    urlExpiresAt: t.String(),
    uploadExpiresAt: t.String(),
    signed: t.Boolean(),
});

/* GET /drive/uploads/:id: the upload and the parts the store holds (none unless it is open). */
export const uploadStateResponse = t.Object({
    upload,
    parts: t.Array(t.Object({ partNumber: t.Integer(), etag: t.String(), size: t.Integer() })),
    // In suite 4 alone; the last two only while it is open.
    contentSuite: t.Optional(t.Integer()),
    signed: t.Optional(t.Boolean()),
    hashes: t.Optional(t.Array(t.Object({ from: t.Integer(), hashes: t.String() }))),
});

/*
 * POST /drive/uploads/:id/complete and /attach: the published node, or null when a retry finds
 * the upload completed and its node gone since. `published` is false for any such retry.
 */
export const completedUploadResponse = t.Object({
    status: t.Literal('completed'),
    published: t.Boolean(),
    node: t.Nullable(node),
});

/* One file of a batch that didn't go through, and what its client goes by (UploadRefusedView). */
const uploadRefused = t.Object({
    ...refusedFields,
    code: t.Unsafe<UploadRefusedView['code']>(t.String()),
    data: t.Optional(
        t.Object({
            audience: t.Optional(t.Array(t.String())),
            keptUntil: t.Optional(t.String()),
            conflicted: t.Optional(t.Boolean()),
            currentVersionId: t.Optional(t.Nullable(t.String())),
            status: t.Optional(t.String()),
            freeBytes: t.Optional(t.String()),
            retryInSeconds: t.Optional(t.Integer()),
            identity: t.Optional(t.Literal('upgraded')),
            // Suite 4's, as a single upload's error has them.
            parts: t.Optional(t.Array(t.Integer())),
            count: t.Optional(t.Integer()),
            contentRoot: t.Optional(t.String()),
        }),
    ),
});
/* POST /drive/uploads/begin-batch: each file's outcome, in order. */
export const begunUploadsResponse = t.Object({
    results: t.Array(
        t.Union([
            t.Object({ id: t.String(), status: t.Literal('begun'), upload, ...partUrlsFields }),
            uploadRefused,
        ]),
    ),
});
/* POST /drive/uploads/complete-batch and /attach-batch: the same. */
export const landedUploadsResponse = t.Object({
    results: t.Array(
        t.Union([
            t.Object({
                id: t.String(),
                status: t.Literal('completed'),
                published: t.Boolean(),
                node: t.Nullable(node),
            }),
            uploadRefused,
        ]),
    ),
});

/* POST /drive/uploads/:id/abort. */
export const abortedUploadResponse = t.Object({ aborted: t.Boolean() });

/*
 * Where a stored file is (AddressView in packages/drive/src/api.ts): `url` for suites 1 to 3 and nothing else, for
 * suite 4 the pieces, and the list of its hashes or why it isn't there, if it was asked for.
 */
const address = {
    url: t.Optional(t.String()),
    pieces: t.Optional(t.Array(t.Object({ url: t.String(), from: t.String(), bytes: t.String() }))),
    hashes: t.Optional(t.String()),
    hashesLeftOut: t.Optional(t.Union([t.Literal('ask-alone'), t.Literal('none')])),
};

/*
 * Presigned GETs by version (GET /drive/thumbnails, POST /drive/versions/urls and the link
 * visitor's two): versions not readable or not ready are left out, so the list may be shorter.
 */
export const objectUrlsResponse = t.Object({
    urls: t.Array(t.Object({ versionId: t.String(), ...address })),
    urlExpiresAt: t.String(),
});

/*
 * GET /drive/versions/:id/url: one version's GET, with its node and the version's framing. A
 * grantee's node has changeSeq null.
 */
export const downloadUrlResponse = t.Object({
    ...address,
    urlExpiresAt: t.String(),
    node,
    version,
});

/* GET /drive/links/versions/:versionId/url: as above, as a visitor sees it (no signer anywhere). */
export const linkDownloadUrlResponse = t.Object({
    ...address,
    urlExpiresAt: t.String(),
    node: visitorNode,
    version: visitorVersion,
});

/* DELETE /drive/nodes/:id. */
export const purgedResponse = t.Object({ purged: t.Boolean() });

/* DELETE /drive/versions/:id. */
export const discardedResponse = t.Object({ discarded: t.Boolean() });

/* DELETE /drive/nodes/:id/history/beneath/:currentId: how many earlier versions went. */
export const historyDiscardedResponse = t.Object({ discarded: t.Integer() });

/* DELETE /drive/nodes/:id/while-only/:versionId: gone for good, or in the folder owner's Trash. */
export const copyRemovedResponse = t.Object({
    removed: t.Union([t.Literal('deleted'), t.Literal('trashed')]),
});

/* POST /drive/nodes/:id/shares: the new share as the owner lists it. */
export const shareResponse = t.Object({ share: t.Object(shareFields), changeSeq: t.Integer() });

/* PUT /drive/shares/:id/envelope. */
export const resealedResponse = t.Object({
    resealed: t.Literal(true),
    changeSeq: t.Integer(),
});

/* DELETE /drive/shares/:id and DELETE /drive/links/:id. */
export const revokedResponse = t.Object({ revoked: t.Boolean() });

/* POST /drive/nodes/:id/links, PATCH /drive/links/:id and POST /drive/edit-links/:id/keep: the link as listed. */
export const linkResponse = t.Object({
    link: t.Object(linkFields),
    /* Null when only its end date changed or it was kept, which changes nothing of the item. */
    changeSeq: t.Nullable(t.Integer()),
});

/* A link that lets people edit, made or changed; in a family folder with its list as it is now. */
export const editLinkResponse = t.Object({
    link: t.Object(linkFields),
    changeSeq: t.Integer(),
    document: t.Optional(document),
});
/* POST /drive/link-writers: the keys some generations write with, and who vouches for them. */
export const linkWritersResponse = t.Object({
    writers: t.Array(
        t.Object({
            linkId: t.String(),
            generation: t.Integer(),
            nodeId: t.String(),
            signingPublicKey: t.String(),
            mlDsaPublicKey: t.String(),
            word: t.Nullable(
                t.Object({
                    keyEpoch: t.Integer(),
                    granterUserId: t.String(),
                    granterKeyVersion: t.Integer(),
                    signature: t.String(),
                }),
            ),
            record: t.Nullable(shareRecord),
            lastKeyEpoch: t.Nullable(t.Integer()),
        }),
    ),
});
/* What an edit link's visitor signs, and the ticket they get for it. */
export const editChallengeResponse = t.Object({
    challenge: t.String(),
    generation: t.Integer(),
    sealed: t.String(),
});
export const editVisitResponse = t.Object({ ticket: t.String(), endsAt: t.String() });

/* A link that lets people add files, as a member of the drive sees it (AddLinkView in api.ts). */
const addLinkCounts = {
    generation: t.Integer(),
    salt: t.String(),
    title: t.String(),
    waiting: t.Integer(),
    files: t.Integer(),
    bytes: t.String(),
};
const addLinkFields = {
    id: t.String(),
    nodeId: t.String(),
    madeById: t.String(),
    choice: t.Optional(
        t.Object({
            after: t.Union([t.Literal('left'), t.Literal('removed'), t.Literal('lost')]),
            since: t.String(),
        }),
    ),
    hasPassword: t.Boolean(),
    spaceLimit: t.Nullable(t.String()),
    expiresAt: t.String(),
    useCount: t.Integer(),
    lastUsedAt: t.Nullable(t.String()),
    createdAt: t.String(),
    /* Null to everyone but its maker. */
    maker: t.Nullable(
        t.Object({
            ...addLinkCounts,
            record: t.String(),
            recordGeneration: t.Optional(t.Integer()),
        }),
    ),
    /* A family's managers', of one somebody else made. */
    manage: t.Optional(t.Object(addLinkCounts)),
};
const addLink = t.Object(addLinkFields);
/* PATCH /drive/add-links/:id, and its keep and lost. */
export const addLinkResponse = t.Object({ link: addLink });
/* POST /drive/nodes/:id/add-links: in a family's folder with its document as it is now. */
export const madeAddLinkResponse = t.Object({ link: addLink, document: t.Optional(document) });
/* GET /drive/workspaces/:id/add-links (DriveAddLinksView in api.ts). */
export const driveAddLinksResponse = t.Object({
    links: t.Array(addLink),
    ended: t.Array(t.Object({ id: t.String(), nodeId: t.String() })),
});
/* GET /drive/nodes/:id/add-links. */
export const addLinksResponse = t.Object({
    links: t.Array(addLink),
    undo: t.Array(
        t.Object({
            linkId: t.String(),
            madeById: t.String(),
            endedAt: t.Nullable(t.String()),
            since: t.Nullable(t.String()),
            files: t.Integer(),
            changed: t.Integer(),
            waiting: t.Integer(),
            waitingUntil: t.Nullable(t.String()),
        }),
    ),
});
/* GET /drive/add-links/mine: the caller's own, each with its folder. */
export const myAddLinksResponse = t.Object({
    links: t.Array(t.Object({ ...addLinkFields, node })),
});
/* POST /drive/add-links/:id/undo. */
export const undoneResponse = t.Object({ trashed: t.Integer(), deleted: t.Integer() });

/* GET /drive/add-links/open: what a token names, to whoever has it. Nothing of the folder or its maker. */
export const openAddLinkResponse = t.Object({
    link: t.Object({
        id: t.String(),
        workspaceId: t.String(),
        hasPassword: t.Boolean(),
        salt: t.String(),
        box: t.String(),
        title: t.String(),
    }),
});
/* POST /drive/add-links/visits. */
export const addVisitResponse = t.Object({ ticket: t.String(), endsAt: t.String() });
/* POST /drive/add-links/files: an upload and its first part URLs. */
export const beginSentFileResponse = t.Object({
    id: t.String(),
    expiresAt: t.String(),
    ...partUrlsFields,
});
/* POST /drive/add-links/files/:id/complete. */
export const receivedResponse = t.Object({ received: t.Boolean() });
/* DELETE /drive/add-links/files/:id. */
export const cancelledResponse = t.Object({ cancelled: t.Boolean() });
/* GET /drive/add-links/waiting: what waits for this account, with what opens it. */
export const waitingFilesResponse = t.Object({
    links: t.Array(
        t.Object({
            id: t.String(),
            workspaceId: t.String(),
            nodeId: t.String(),
            madeById: t.Optional(t.String()),
            /* The maker's alone. */
            generation: t.Optional(t.Integer()),
            record: t.Optional(t.String()),
            ended: t.Boolean(),
            path: t.Array(t.String()),
            trashed: t.Array(t.String()),
        }),
    ),
    files: t.Array(
        t.Object({
            id: t.String(),
            linkId: t.String(),
            objectId: t.String(),
            keyEnvelope: t.String(),
            body: t.String(),
            contentSuite: t.Integer(),
            contentRoot: t.Optional(t.String()),
            chunkSize: t.Integer(),
            chunkCount: t.Integer(),
            contentNonce: t.String(),
            ciphertextSize: t.String(),
            receivedAt: t.String(),
            taken: t.Optional(
                t.Object({ nodeId: t.String(), versionId: t.String(), takenSeq: t.Integer() }),
            ),
            ...address,
            urlExpiresAt: t.String(),
        }),
    ),
    after: t.Nullable(t.String()),
});
/* GET /drive/add-links/waiting/counts: how many wait, by link. */
export const waitingCountsResponse = t.Object({
    links: t.Array(
        t.Object({
            linkId: t.String(),
            workspaceId: t.String(),
            nodeId: t.String(),
            path: t.Array(t.String()),
            trashed: t.Array(t.String()),
            files: t.Integer(),
            until: t.String(),
        }),
    ),
});
/* POST /drive/add-links/waiting/take-in: what became of each, in order. */
export const takenInResponse = t.Object({
    results: t.Array(
        t.Union([
            t.Object({
                id: t.String(),
                status: t.Literal('taken'),
                node,
                takenSeq: t.Optional(t.Integer()),
            }),
            t.Object({ id: t.String(), status: t.Literal('gone') }),
            uploadRefused,
        ]),
    ),
});
/* POST /drive/add-links/waiting/close. */
export const closedResponse = t.Object({ closed: t.Integer() });
/* DELETE /drive/add-links/:id/waiting/:fileId. */
export const deletedWaitingResponse = t.Object({ deleted: t.Boolean() });

/* PUT /drive/workspaces/:id/documents/:kind: the document as written. */
export const putDocumentResponse = t.Object({ document });

/* POST /drive/nodes/:id/rotation: the rotation started, or the one already running there. */
export const startRotationResponse = t.Object({ rotation });

/*
 * POST /drive/nodes/:id/rotation/nodes: each node's outcome, in order. An `unsupported` one keeps
 * the key it had and the others go on, but for one sent another new key (`againAt`). That,
 * `bad-signature` and `repair` are an error for the whole request, whose data has the same list.
 */
export const rotateNodesResponse = t.Object({
    results: t.Array(
        t.Object({
            id: t.String(),
            status: t.Union([
                t.Literal('ok'),
                t.Literal('stale'),
                t.Literal('not-found'),
                t.Literal('parent-not-ready'),
                t.Literal('already'),
                t.Literal('bad-signature'),
                t.Literal('unsupported'),
                t.Literal('forbidden'),
                t.Literal('repair'),
            ]),
        }),
    ),
});

/* POST /drive/nodes/:id/rotation/freeze: each item's outcome, in order. */
export const freezeNodesResponse = t.Object({
    results: t.Array(
        t.Object({
            id: t.String(),
            status: t.Union([
                t.Literal('ok'),
                t.Literal('stale'),
                t.Literal('not-found'),
                t.Literal('parent-not-ready'),
                t.Literal('forbidden'),
            ]),
            // The item's change number once frozen.
            changeSeq: t.Optional(t.Integer()),
        }),
    ),
});

/* GET /drive/workspaces/:id/storage: bytes as decimal strings, counts as numbers. */
export const storageResponse = t.Object({
    trashBytes: t.String(),
    trashItems: t.Integer(),
    // The drive's change number, as text: nothing for an app to read.
    trashUpTo: t.Nullable(t.String()),
    supersededBytes: t.String(),
    supersededVersions: t.Integer(),
    removableBytes: t.String(),
    // To the microsecond, as the database has it: a Date would lose what comes after the milliseconds.
    removableUpTo: t.Nullable(t.String()),
});

/* GET and PUT /drive/workspaces/:id/version-time: how long earlier versions are kept there. */
export const versionTimeSchema = t.Union([
    t.Literal('30 days'),
    t.Literal('1 year'),
    t.Literal('10 years'),
]);
export const versionTimeResponse = t.Object({
    chosen: versionTimeSchema,
    now: t.Nullable(versionTimeSchema),
    changesAt: t.Nullable(t.String()),
    goesAt: t.Nullable(t.String()),
    mayChoose: t.Boolean(),
});

/* GET /drive/workspaces/:id/version-time/shorter: what choosing a shorter time deletes, null where nobody can say. */
export const shorterTimeResponse = t.Object({
    goes: t.Nullable(t.Object({ versions: t.Integer(), bytes: t.String() })),
});

/*
 * POST /drive/workspaces/:id/trash/empty: how many went in this step, and how many remain
 * (bounded: the client needs only zero or not).
 */
export const drainResponse = t.Object({ purged: t.Integer(), remaining: t.Integer() });

/* POST /drive/workspaces/:id/versions/discard-superseded: the same, `removable` with those of files in the Trash. */
export const versionsDiscardedResponse = t.Object({
    purged: t.Integer(),
    remaining: t.Integer(),
    removable: t.Integer(),
});

/* GET /drive/workspaces/:id/trash: each trash root with the folders above it. */
export const trashResponse = t.Object({
    items: t.Array(
        t.Object({
            node,
            ancestors: t.Array(node),
            parentTrashed: t.Boolean(),
            mayDelete: t.Boolean(),
        }),
    ),
    nextCursor: t.Nullable(t.String()),
});

/* GET /drive/reports/operators: who a report is sealed to; empty when nobody takes reports. */
export const reportOperatorsResponse = t.Object({
    operators: t.Array(t.Object({ ...servedIdentityFields, userId: t.String() })),
});

/* POST /drive/reports: the report's id; duplicate when one was already open for this item. */
export const fileReportResponse = t.Object({
    report: t.Object({ id: t.String() }),
    duplicate: t.Boolean(),
});

/*
 * The account's own space in /drive/spaces, built from its workspace. A function, not inline in
 * the route, so the test's sample is typed by what the route really sends: a field added here and
 * not to `spacesResponse` fails typecheck there instead of being stripped unseen.
 */
export function personalSpace(personal: Awaited<ReturnType<typeof drive.getWorkspace>>) {
    return {
        space: { kind: 'personal' as const },
        areas: [
            {
                workspaceId: personal.workspaceId,
                workspaceKeyVersion: personal.grant?.workspaceKeyVersion ?? 1,
                changeSeq: personal.changeSeq,
                root: personal.root,
                rotation: personal.rotation,
                selfGrant: personal.grant,
            },
        ],
    };
}
