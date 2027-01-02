import type {
    CryptoRequests,
    CryptoResults,
    DriveContentInfo,
    DriveSignedNode,
    DriveSignedVersion,
    Listed,
    PastKey,
    DriveSigners,
    DriveNodeEnvelopes,
    DriveVersionEnvelope,
    FamilyEnd,
    FamilyListEntry,
    FamilySharesMark,
    GroupRotationTrust,
    NodeAttributes,
    NodeMetadata,
    ServedRekey,
    PhotoDetails,
} from '@hushos/crypto';
import { checkName, DRIVE_ENVELOPE_SUITE, PHOTO_ATTRIBUTE } from '@hushos/crypto/drive';
import { newId } from '@hushos/crypto/ids';
import type { OpenedPhoto } from '@hushos/crypto/photo';
import {
    OLDER_LIST,
    MAX_FAMILY_SHARES,
    REPAIRABLE_LISTS,
    UNREADABLE_LIST,
    byPair,
    endedEntries,
    endsFamilyEntry,
    pairOf,
    rowsInReach,
    type CarryReason,
} from '@hushos/crypto/family-shares';
import { LINK_KDF_VERSION } from '@hushos/crypto/links';
import type { Ring } from '@hushos/crypto/ring';
import {
    ITEM_CHANGED,
    KEY_CHANGE_PENDING,
    KEY_UNOPENED,
    NOT_CARRIED,
    COMPARE_AGAIN,
    KEYS_MOVED,
    SHARED_IN_FAMILY,
} from '@hushos/crypto/protocol';
import {
    Catalogue,
    collapseRecent,
    parentsBefore,
    parentsFirst,
    recentWanted,
    type NodeKind,
} from './catalogue';
import { CREATED_METADATA_VERSION } from '@hushos/crypto/made';
import { chosenCover, COVER_ATTRIBUTE, withCover } from './album';
import { COLOUR_ATTRIBUTE, toColour } from './colour';
import { createMakersLinks, type LinksSeen } from './add-links-client';
import type { DatabaseId, TreeMirror } from './mirror';
import type { OwedPhoto } from './transfers';
import { foldersOver, openersOf, type Noted, type Opener } from './openers';
import {
    TAGS_DOCUMENT,
    assign,
    emptyRegistry,
    mergeRegistries,
    parseRegistry,
    serialiseRegistry,
    tagsOf as registryTagsOf,
    type TagRegistry,
} from './tags';
import {
    type RotationWork,
    type WaitingTold,
    waitingNow,
    DriveApiError,
    servedDocument,
    type DriveApi,
    type LinkApi,
    type LinkView,
    type OpenedLink,
    type ShareView,
    type NodeView,
    type ReportApi,
    type ReportCategory,
    type ServedIdentity,
    type SharedWithMeView,
    type CompletedNameInput,
    type ShareRecordView,
    type ShareRole,
    type MadeNode,
    type HistoryPage,
    type VersionView,
    type WorkspaceView,
    type ChangeFeed,
    type NodeChange,
    type RekeyView,
    type HadPath,
    type KeptPage,
    type LookPage,
    type ReplacedPage,
    type SignedRecordView,
    type RotationWorkNode,
} from './api';
import { MAX_FOLDER_BATCH, MAX_KEPT_CONFIRM, ROOT_NAME, type VersionTime } from './protocol';
import { createKeptPass } from './kept';
import {
    LOOKED_FOR_MS,
    moreWait,
    newWait,
    stillIn,
    type ActWait,
    type LookCheck,
    type LookEvidence,
} from './act-wait';
import { createEvidence, hasAllOf, unanswered, type Evidence } from './evidence';
import {
    namedInNodes,
    namedInReplaced,
    namedToKeep,
    signaturesInReplaced,
    signsLonger,
    type NamedRecord,
} from './named-records';
import { createReplacedPass, passesByItself } from './replaced';
import { rotationParts } from './rotation-parts';
import { checkedAsShown, fromRowNow } from './row-now';
import { notCancelled, onceRoom, type RoomWait } from './making-room';
import { holdFolder, takeFolders } from './walk-holds';
import { createWalkPages, updateFinishes, type UnopenedItem } from './walk-pages';
import {
    isBehind,
    isUnsent,
    markUnsent,
    DRIVE_CLOSED,
    KEY_CHANGE_GIVE_UP_MS,
    NOT_CAUGHT_UP,
    ROW_UNSETTLED,
    STILL_CATCHING_UP,
    WriteRefused,
    type Naming,
    type WriteGate,
} from './write-gate';
import { isUpgraded, KeysMovedError, signatureTaken } from './signed-writes';
import {
    GranteeRefusedError,
    PENDING,
    RECORD_UNSURE,
    RecordShort,
    formToSignAgain,
    nameRow,
    refusals,
    refuseUntold,
    signatureFormFor,
    type NodeIntegrity,
    type Pending,
    type RecordIntegrity,
    type RekeyNote,
    type SignatureForm,
    type Waits,
} from './trust';

export type { UnopenedItem } from './walk-pages';
export type { KeptOptions, KeptPass, RestoredItem } from './kept';
export type { ReplacedOptions, ReplacedPass } from './replaced';

/*
 * Browser orchestration for Drive. Keys live in the crypto worker and are reached
 * through the auth client's RPC, so this module never sees one; it turns server
 * rows into nodes with names by asking the worker to open them, parents first,
 * and turns a person's intent into the envelopes the server stores.
 */

export type RpcOptions = {
    onProgress?: (progress: unknown) => void;
    idleTimeoutMs?: number;
    /* Buffers moved to the worker rather than copied (an in-memory upload's bytes). */
    transfer?: Transferable[];
    /* The tree's own opens and checks, batch after batch: they needn't wait for one another. */
    build?: boolean;
};
export type Rpc = <K extends keyof CryptoRequests>(
    operation: K,
    input: CryptoRequests[K],
    options?: RpcOptions,
) => Promise<CryptoResults[K]>;

export type DriveNode = NodeView & {
    metadata: NodeMetadata | null;
    name: string;
    /*
     * What the current version's envelope says about its bytes: the file's size
     * and the length of its thumbnail trailer. Null for a folder, a file with no
     * version, or a version whose envelope would not open here.
     */
    content: DriveContentInfo | null;
    /* Set when the item could not be opened on this device; the row still renders. */
    openError: string | null;
    /*
     * Who wrote the metadata and the current version, checked against the keys
     * this person trusts (see docs/integrity-design.md). Null only where there
     * is nothing to check: a link visitor's view, or an item that would not
     * open. A check that could not run is `unchecked`, never null. PENDING on
     * a catalogue row filed before its check ran (`settleVerdicts`): no mark,
     * and no action until it is in (`rowSettled`).
     */
    integrity: NodeIntegrity | Pending | null;
};

/* Of a file in suite 4: the root its version's signature is over, and its stored bytes are held to. */
const rootOf = ({ contentRoot }: { contentRoot?: string }) =>
    contentRoot === undefined ? {} : { contentRoot };
/* A version as Versions lists it: an earlier one with the past key it is under, where the server names one. */
type ListedVersion = VersionView & { pastKey?: PastKey };
/* The version as the worker wants it: envelope, suite, and suite 1's row size. */
export function versionEnvelopeOf(version: ListedVersion): DriveVersionEnvelope {
    return {
        id: version.id,
        objectId: version.objectId,
        contentKeyEnvelope: version.contentKeyEnvelope,
        contentSuite: version.contentSuite,
        ...rootOf(version),
        plaintextSize: version.plaintextSize === null ? null : Number(version.plaintextSize),
        // A key change carried it as it was: the worker tries no key on it.
        ...(version.unopened ? { unopened: true } : {}),
        ...(version.pastKey ? { pastKey: version.pastKey } : {}),
    };
}

/*
 * The versions a key change's work has of an item, as the worker takes them. Where a change leaves earlier
 * ones as they are, those of them whose key isn't named go with the file's past instead (`history`).
 */
export function versionsOfWork(node: Pick<RotationWorkNode, 'versions' | 'history'>) {
    const unnamed = new Set(node.history?.unnamed);
    const versions = node.versions.map((v) => ({
        id: v.id,
        objectId: v.objectId,
        contentKeyEnvelope: v.contentKeyEnvelope,
        contentSuite: v.contentSuite,
        ...rootOf(v),
        plaintextSize: v.plaintextSize === null ? null : Number(v.plaintextSize),
        signer: v.signer?.id ?? null,
        signature: v.signature ?? null,
        rekey: servedRekeyOf(v.rekey),
        ...(v.unopened ? { unopened: true } : {}),
    }));
    return {
        versions: versions.filter(({ id }) => !unnamed.has(id)),
        ...(node.history
            ? {
                  history: {
                      ...node.history,
                      unnamed: versions.filter(({ id }) => unnamed.has(id)),
                  },
              }
            : {}),
    };
}
/* What became of each item of a batch whose answer is a refusal. */
const resultsIn = (error: unknown) => {
    const { data } = error as { data?: { results?: { id: string; status: string }[] } };
    return data?.results ?? [];
};
/* The signatures of the lists a key change may seal a past key with that was closed by a device without it. */
const listsOfWork = (work: readonly Pick<RotationWorkNode, 'history'>[]) =>
    work.flatMap(({ history }) =>
        [...(history?.entries ?? []), ...(history?.before?.entries ?? [])].flatMap(({ closed }) =>
            closed ? [closed.signature] : [],
        ),
    );
/* Whether every past key opened, and the key of every version was found. */
const isWhole = (ring: Ring) =>
    ring.entries.every((entry) => entry.keyEnvelope) && ring.named.every((each) => each.key);

/*
 * Folders a member's batch gave a dead key, each with a fresh epoch and as the change's work has it:
 * the epochs drawn in one request, the folders asked for 200 at a time.
 */
export async function givenAgain(
    api: Pick<DriveApi, 'allocateEpochs' | 'rotationItems'>,
    ws: string,
    rootId: string,
    ids: readonly string[],
) {
    const { from } = await api.allocateEpochs(ws, ids.length);
    const epochs = new Map(ids.map((id, at) => [id, from + at]));
    const nodes: RotationWorkNode[] = [];
    for (let at = 0; at < ids.length; at += MAX_LOOK)
        nodes.push(...(await api.rotationItems(ws, rootId, ids.slice(at, at + MAX_LOOK))).nodes);
    return { epochs, nodes };
}
/* How long a walk rests when the server has had too many looks from this account (429). */
export let LOOK_REST_MS = 10_000;
/* For tests: a shorter rest. */
export function restBetweenLooks(ms: number) {
    LOOK_REST_MS = ms;
}
/*
 * All of a key change's work, as the first page is, asked for as a page after one: with none left the
 * server says so and leaves the change open (`rotationWork` in server.ts).
 */
const FROM_THE_TOP = '0:00000000-0000-0000-0000-000000000000';
/* The most items a look asks about at once (MAX_KEPT_CONFIRM on the server's side too). */
let MAX_LOOK = 200;
/* For tests: fewer. */
export function looksOfAtMost(items: number) {
    MAX_LOOK = items;
}
/* The server's look as the worker judges it: an item's kept origins, where it has them, beside its envelopes. */
export function lookInput(page: LookPage): CryptoRequests['driveLookNodes']['page'] {
    return {
        ...page,
        items: page.items.map(({ nameBefore, ...item }) => ({
            ...item,
            node: { ...item.node, origin: item.node.metadataRekey?.origin.envelope ?? null },
            ...(nameBefore
                ? {
                      nameBefore: {
                          metadataVersion: nameBefore.metadataVersion,
                          metadataEnvelope: nameBefore.metadataEnvelope,
                      },
                  }
                : {}),
        })),
    };
}

/* A re-keyed record's origin as the worker takes it: the writer by id. */
export function servedRekeyOf(view: RekeyView | null | undefined): ServedRekey | null {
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

/* What a member's batch replaced, as the worker compares it (driveJudgeReplaced). */
export function replacedInput(page: ReplacedPage): CryptoRequests['driveJudgeReplaced']['page'] {
    const signed = (record: SignedRecordView) => ({
        signer: record.signer?.id ?? null,
        signature: record.signature,
        rekey: servedRekeyOf(record.rekey),
    });
    const recordOf = (version: ReplacedPage['items'][number]['versions'][number]) => ({
        id: version.id,
        objectId: version.objectId,
        contentSuite: version.contentSuite,
        ...rootOf(version),
        contentKeyEnvelope: version.contentKeyEnvelope,
        plaintextSize: version.plaintextSize === null ? null : Number(version.plaintextSize),
        ...(version.unopened ? { unopened: true } : {}),
    });
    return {
        ...page,
        items: page.items.map(({ node, versions, replaced, past, ...item }) => ({
            ...item,
            node,
            past: past && {
                ...past,
                versions: past.versions.flatMap(({ id, keyId }) => {
                    const version = versions.find((each) => each.id === id);
                    return version ? [{ ...recordOf(version), ...signed(version), keyId }] : [];
                }),
            },
            kind: node.kind,
            name: {
                signer: node.metadataSigner?.id ?? null,
                signature: node.metadataSignature ?? null,
                rekey: servedRekeyOf(node.metadataRekey),
            },
            versions: versions.map((version) => ({
                ...recordOf(version),
                ...signed(version),
                ...(version.earlier ? { earlier: true as const } : {}),
            })),
            replaced: {
                keys: replaced.keys,
                parts: replaced.parts.map((part) => ({
                    metadataVersion: part.metadataVersion,
                    versionId: part.versionId,
                    keyEpoch: part.keyEpoch,
                    envelope: part.envelope,
                    replacedBy: part.replacedBy.map(({ id }) => id),
                    ...signed(part),
                })),
            },
        })),
    };
}
/* Whether a version is on the list its past key was closed with, as far as it is under one. */
const onItsList = (version: { listed?: Listed } | undefined) =>
    (version?.listed ?? 'listed') === 'listed';
/* A node's signed records as driveVerify takes them; `versions` are the ones to check. */
export type SignedRow = Pick<
    NodeView,
    | 'id'
    | 'kind'
    | 'metadataVersion'
    | 'metadataEnvelope'
    | 'metadataSigner'
    | 'metadataSignature'
    | 'metadataRekey'
    | 'keyEpoch'
>;
export function signedNodeOf(node: SignedRow, versions: VersionView[]): DriveSignedNode {
    return {
        id: node.id,
        kind: node.kind,
        metadataVersion: node.metadataVersion,
        metadataEnvelope: node.metadataEnvelope,
        // Rows a device mirrored before signatures carry neither field.
        metadataSigner: node.metadataSigner?.id ?? null,
        metadataSignature: node.metadataSignature ?? null,
        keyEpoch: node.keyEpoch,
        metadataRekey: servedRekeyOf(node.metadataRekey),
        versions: versions.map(signedVersionOf),
    };
}
export function signedVersionOf(version: ListedVersion): DriveSignedVersion {
    return {
        id: version.id,
        objectId: version.objectId,
        contentSuite: version.contentSuite,
        ...rootOf(version),
        contentKeyEnvelope: version.contentKeyEnvelope,
        signer: version.signer?.id ?? null,
        signature: version.signature ?? null,
        rekey: servedRekeyOf(version.rekey),
        ...(version.pastKey ? { pastKey: version.pastKey } : {}),
    };
}

/* A re-keyed record's note, from its served origin and the verifier's second verdict. */
function rekeyNoteOf(
    view: RekeyView | null | undefined,
    by: VersionView['signer'],
    check: RekeyChecked | null | undefined,
    waits: Waits | null,
): RekeyNote | null {
    // The verifier says whether it read the origin: a family folder's always does (its verdict
    // fails closed itself), and a personal workspace's only where one of the two signatures is in
    // version 2. In version 1 (rekeyedFor) a served origin there is read as shipped apps read the
    // row, by its legacy columns.
    if (!view || !check) return null;
    return {
        writer: view.origin.signer,
        by: by ?? null,
        integrity: check.rekeyer,
        via: check.via ?? null,
        bound: check.bound,
        ...(check.waits && waits ? { waits } : {}),
    };
}

/* A file's size in bytes: the envelope's word where it opened, else suite 1's row. */
export function contentSize(node: Pick<DriveNode, 'content' | 'currentVersion'>) {
    if (node.content) return node.content.plaintextSize;
    const size = node.currentVersion?.plaintextSize;
    return size == null ? null : Number(size);
}

/*
 * Whether a file's sealed size and date are those of another version than the current one: an earlier
 * version was restored, or somebody whose word doesn't go into the record (`saysPhoto`) saved one.
 */
function detailsAreStale(node: Pick<DriveNode, 'content' | 'currentVersion' | 'metadata'>) {
    const size = contentSize(node);
    const sealed = node.metadata?.size ?? null;
    return size !== null && sealed !== null && size !== sealed;
}

/*
 * When an item last changed, as every list, sort and Info says it: the file's own date, sealed with its
 * name, unless that one is another version's; then the server's, which is the restore's or the save's.
 * The phones have the same rule (Vault.swift and Vault.kt, `modified`).
 */
export function lastChanged(
    node: Pick<DriveNode, 'content' | 'currentVersion' | 'metadata' | 'updatedAt'>,
) {
    const own = node.metadata?.modified;
    return detailsAreStale(node) ? node.updatedAt : (own ?? node.updatedAt);
}

export type FolderListing = {
    folder: DriveNode;
    ancestors: DriveNode[];
    children: DriveNode[];
};

export type TrashItem = {
    node: DriveNode;
    ancestors: DriveNode[];
    parentTrashed: boolean;
    /* Whether this person may delete it for good, everything in it included, as the server says. */
    mayDelete: boolean;
};

/* Where the catalogue build is: pulling the feed into the mirror, opening rows, or done. */
export type CatalogueState = {
    phase: 'idle' | 'pulling' | 'opening' | 'ready' | 'failed';
    pulled: number;
    opened: number;
    error: string | null;
};

export { checkName };
/* The catalogue's parts, reachable from the client entry the app already imports. */
export {
    createIndexedDbMirror,
    createMemoryMirror,
    type MirrorKeeper,
    type TreeMirror,
} from './mirror';
export {
    Catalogue,
    compareHits,
    mergeHits,
    recentAcross,
    tokenize,
    type CatalogueHit,
    type NodeKind,
    type RecentNode,
} from './catalogue';
export * from './tags';
export { grantRefused } from './write-gate';
export * from './colour';

export function splitPath(input: string) {
    return input
        .split('/')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
}

export type Granter = SharedWithMeView['granter'];
/*
 * The granter's current Ed25519 and ML-DSA keys, as the person's version 3 pin
 * vouches for them (the ML-DSA key by its digest): the only keys a received
 * share opens with. A share signed with keys the granter has since replaced
 * stays shut until they seal it again.
 */
export type TrustedGranter = {
    /* The version those keys are, which a share to or from version 3 keys names. */
    keyVersion: number;
    signingPublicKey: string;
    mlDsaPublicKey: string;
    /*
     * The link of their own upgrade, as served: the worker checks it, and a share
     * signed before that upgrade then opens too (docs/identity-v3-design.md 3).
     */
    upgrade?: ServedIdentity['upgrade'];
    /*
     * Set when the pin followed keys the granter has since replaced: a share
     * that will not open under the current key is then most likely one sealed
     * before, waiting for their re-seal, and is said so, by the pin's name.
     */
    replaced?: { name: string };
};
/* A grantee's keys as a pin vouches for them, and the version they are: a share needs the KEM key. */
export type TrustedGrantee = {
    keyVersion: number;
    encryptionPublicKey: string;
    kemPublicKey: string | null;
};
/*
 * Records checked by a verifier other than driveVerify (a family folder's,
 * groupVerify): each node's metadata and versions, with the group whose
 * member list vouched for a verified one (`via`), null otherwise.
 */
export type VerifiedRecords = {
    id: string;
    metadata: RecordIntegrity;
    via: string | null;
    /* `unchecked` for want of what the server keeps beside a record in version 2, and for that alone. */
    waits?: true;
    /* A re-keyed record's re-keyer and binding; its own verdict above is its origin's. */
    metadataRekey?: RekeyChecked | null;
    versions: {
        id: string;
        integrity: RecordIntegrity;
        via: string | null;
        waits?: true;
        rekey?: RekeyChecked | null;
        /* Of one under a past key: whether it is on the list that closed the key. */
        listed?: Listed;
    }[];
}[];
export type RekeyChecked = {
    rekeyer: RecordIntegrity;
    via: string | null;
    bound: boolean | null;
    waits?: true;
};
/* The page of an "add files" link as an operator opened it: its title ('' for none), and what it came from. */
export type ReportedPage = {
    linkId: string;
    title: string;
    sealed: Omit<CryptoRequests['driveOpenPageReport'], 'sealTo'>;
};

export type DriveClientOptions = {
    /*
     * A workspace whose key the caller has already opened in the worker, and
     * how to read it: a family folder, opened by the family's sync (route
     * 25's area view, groupOpenArea, its root listed). `open` then neither
     * opens a workspace grant nor makes a root: a folder without one cannot
     * be opened here. Without it, `open` loads this account's own workspace.
     */
    view?: () => Promise<WorkspaceView>;
    /*
     * Checks who wrote what is listed, in place of driveVerify against the
     * personal trust set: a family folder's records are judged by the
     * family's member list (groupVerify). It must fail closed, as driveVerify
     * does: a check that throws reads `unchecked`. `sure`: a record is signed again by the answer,
     * so it must throw as well where what it judges by isn't loaded. `halves`: of records in version 2.
     * `wait`: something a person asked for waits for this, and no longer than that lasts. `whole`: it throws where
     * no answer came about somebody these name in version 2, whatever is known of them (Evidence's `short`).
     */
    verify?: (
        workspaceId: string,
        nodes: DriveSignedNode[],
        sure?: boolean,
        given?: Pick<Evidence, 'halves'> & { wait?: ActWait; whole?: NamedRecord[] },
    ) => Promise<VerifiedRecords>;
    /*
     * The workspace `open` loads is this account's personal drive: there the server hands out 1
     * to n to anyone who asks, whatever its counter, and takes any epoch up to its cap on a
     * write, raising the counter to cover it (allocateKeyEpochs, epochWasAllocated). A new folder
     * there takes 1 to n without asking. Not for a family folder's client (`view`), nor for
     * folders others share, which may be in a family folder: theirs are drawn from the server
     * for each create, just before it.
     */
    lowEpochs?: boolean;
    /*
     * For a family folder's client (`view`): whether this account manages the family, by its member
     * list as last accepted here. Unsaid, it doesn't.
     */
    manages?: () => boolean;
    /*
     * For a family folder's client (`view`): whether the family's latest check on this device was
     * accepted and settled, and opened this folder's current key and top folder. Only the rows of a
     * pull that began while it was are marked so in the mirror (`TreeMirror.confirmed`), which is
     * all a later launch draws before its own check.
     */
    confirms?: () => boolean;
    /*
     * Where this device keeps the workspace's tree as the server serves it, so
     * the catalogue (names, tags, search) rebuilds without the network and an
     * interrupted build resumes. Without it there is no catalogue.
     */
    mirror?: TreeMirror;
    /* The no-session surface for link visitors; without it, links cannot be opened here. */
    linkApi?: LinkApi;
    /*
     * The link a workspace is being read through right now, or null. Asked once, as a listing
     * begins: it goes with every request of the listing (`DriveApi.children`) and with its rows,
     * which are not checked, for the server names no writers there. What the feed and the tree
     * bring never comes through a link, and is always checked.
     */
    viaLink?: (workspaceId: string) => string | null;
    /* The operator's surface for reports; without it, reports cannot be opened here. */
    reportApi?: ReportApi;
    /*
     * Opens this account's settings key in the worker, which links for adding files are kept under:
     * with `create`, making a first one where the account has none. Without it there are no such links here.
     */
    openSettingsKey?: (userId: string, create: boolean) => Promise<unknown>;
    /*
     * What this device keeps of the lists of links in the family folders it reads, so that none older is taken
     * for the present one. Without it, only for as long as it is unlocked.
     */
    linksSeen?: LinksSeen;
    /*
     * Decides which keys the granters of a listing's shares are trusted with, each on
     * their own and answered in the order asked: the pinned ones
     * (followed through a signed succession when the served keys moved on), and
     * only when the served keys match, or why not (no pin, an unchecked one, or
     * keys that changed). Without it, shares received cannot be opened.
     * `explicit` is the person opening that one share (openShare): only then
     * may it follow a succession or add back someone the person removed;
     * listing what was shared (mountShares) opens only what needs neither.
     */
    trustGranters?: (
        asked: { granter: Granter; explicit: boolean }[],
    ) => Promise<({ keys: TrustedGranter } | { error: unknown })[]>;
    /*
     * Decides which keys a share is sealed to when the server, not the person,
     * names the grantee: on rotation and when re-sealing older shares. Returns
     * the pinned X25519 key and the KEM key the pin vouches for, or null for
     * none; throws GranteeRefusedError to refuse the person (a served key that
     * differs from the pin, nobody pinned), anything else when it couldn't check.
     */
    trustGrantee?: (granteeUserId: string, served: ServedIdentity) => Promise<TrustedGrantee>;
    /*
     * The signing keys this person trusts for other accounts, for checking who
     * wrote what is listed (the worker adds this account's own). When it is
     * missing, or fails to load, every item is `unchecked`; a rotation or copy
     * refuses to run without it.
     */
    signers?: () => Promise<DriveSigners>;
    /*
     * A family folder's trust (groups 1c step 7): every record a rotation or a
     * copy re-signs is judged as the family's member list says, over the
     * committed chain, so a former member's record is re-sealed and never
     * signed as this person's own. The worker refuses either in a family
     * folder without it. It must throw rather than answer with less.
     * `judging`: for a copy, and for what a member's batch replaced, whose records are judged by the
     * members' keys, so it throws without those too. A key change by itself keeps every record as
     * its writer signed it and judges none. `records`: those that are judged, for whose writers' keys to ask,
     * and `wait` how long for. Whoever of them no answer came about is `unanswered`.
     */
    rotationTrust?: (
        judging?: boolean,
        records?: NamedRecord[],
        wait?: ActWait,
    ) => Promise<GroupRotationTrust>;
    /* The most a rotation request's body weighs (`rotationParts`); tests lower it to send each node alone. */
    rotationPartBytes?: number;
    /*
     * The write gate every Drive request this browser sends goes through (write-gate.ts): the
     * client answers it for the workspace whose rows it draws (`writeRefusal`, rule 9).
     */
    writeGate?: Pick<WriteGate, 'register' | 'gates' | 'dispatch'>;
    /*
     * How long queued work waits for this client's feed to catch up before it is refused
     * (`admitWrite`); 15 s without it. Tests set 0 to see the refusal at once.
     */
    writeGraceMs?: number;
    /*
     * Says what a write is held back for, once that is more than a moment (`aloud`); what it
     * returns takes that back, as the write goes on or is refused.
     */
    onWait?: (why: string) => () => void;
    /* Moves on whenever others are trusted than before: every check says at which it began (NodeIntegrity.trust). */
    trustAt?: () => number;
    /*
     * Called with each reply of the workspace's own feed: whether moves and renames left something
     * for this account's device to check (`settleKept`), and the drive's change number then.
     */
    onKept?: (
        workspaceId: string,
        kept: { waiting: boolean; replaced: boolean; head: number },
    ) => void;
    /*
     * Opens this account's identity in the worker: every write is signed with
     * it, and every check and share needs it. Started by `open`, and waited for
     * by everything but drawing (`ready`).
     */
    openIdentity?: (userId: string) => Promise<unknown>;
    /*
     * The identity asked for again, and opened where another device replaced or upgraded it since: an
     * upgrade keeps the signing key, so nothing else says that what is sealed here goes by keys the
     * account no longer has. True if it was another one.
     */
    renewIdentity?: (userId: string) => Promise<boolean>;
    /* Which identity the worker has open now, for telling whether what was sealed or opened went by another. */
    identityInUse?: (userId: string) => string | undefined;
    /* Whether that identity is on version 3 keys: a key change then names whoever wrote each record (kept-writer.ts). */
    signsVersion2?: (userId: string) => boolean;
    /* Grantees whose pin followed a succession: what was shared with them waits to be sealed to their new keys. */
    resealPending?: () => Promise<string[]>;
    /* Called once every share to them was sealed again, so the pin can stop asking for it. */
    resealedTo?: (granteeUserIds: string[]) => Promise<void>;
    /*
     * Whether this account replaced its own keys and has not yet sealed every
     * share again under them (an interrupted Replace sharing keys), and the
     * call that says it is done. The upgrade pass finishes it.
     */
    resealAll?: () => Promise<boolean>;
    resealedAll?: () => Promise<void>;
    /*
     * The owner's own record of what they shared. Without it nothing is ever
     * re-sealed: not on rotation, not when older shares are upgraded.
     */
    ledger?: SharingLedger;
    /*
     * A family folder's sharing (docs/family-sharing-design.md): every member
     * list statement of the family as served (Base64url), which the records
     * and the folder's list of shares name; this device's mark of each
     * folder's list, which guards a key change against a list the server
     * replays; and where a key change reports what it carried. Without it a
     * family folder makes no share or link, and its walk carries none.
     */
    familyShares?: FamilySharing;
};

export type FamilySharing = {
    rosters(): Promise<string[]>;
    /* Syncs the folder's family, so a key change this device has not taken yet is opened here. */
    refresh?(): Promise<void>;
    readMark(workspaceId: string): FamilySharesMark | null;
    /*
     * Moves this device's mark. `seen`: the list was read while nobody who left was still on the
     * member list, so what it holds counts as listed while its makers were here (`seenFamilyShares`).
     * Any other mark (an edit's, a walk's) only moves what version is the newest: it never adds to the
     * shares that count as seen.
     */
    writeMark(workspaceId: string, mark: FamilySharesMark, seen?: true): void;
    onCarried?(change: FamilyKeyChange): void;
    /*
     * What this device ended and the folder's list may still hold (FamilyEnd), per folder, kept
     * where the mark is from the moment the server ended it until a list without it is read or
     * written. Without these a failed write forgets them, and the ended share stays listed.
     */
    readPending?(workspaceId: string): FamilyEnd[];
    writePending?(workspaceId: string, ends: FamilyEnd[]): void;
    /*
     * The folder's shares and links as the server lists them for someone who manages the family:
     * what a repaired list may still hold (`repairList`). Refused to anyone else, whose device
     * leaves the repair to a manager's.
     */
    live?(workspaceId: string): Promise<FamilyLive[]>;
    /* This device repaired the folder's list, and these, still live, are not on it: a key change will end them. */
    onRepaired?(workspaceId: string, ending: FamilyPair[]): void;
};
/* A share a repair left off the list, still live, by its record's digest (null: none that reads). */
type LeftOff = { pair: FamilyPair; digest: string | null };
/* A live share or link: the record it was made with, null for one that has none. */
export type FamilyLive = FamilyPair & { statement: string | null };
/* A share's or link's item and recipient (a user id, or `link:<linkId>`). */
export type FamilyPair = { nodeId: string; grantee: string };
/* What a key change did with a family folder's shares and links: kept, ended, and kept but made by people now removed. */
/* `listUnchecked`: some of `ended` ended because the folder's list of shares did not read or check. */
export type FamilyCarried = {
    carried: number;
    ended: number;
    fromRemoved: number;
    listUnchecked?: true;
};
/*
 * What a key change did in a family folder, by item: each item that took its new key, with what
 * became of its shares and links, all zeros where it had none. A walk that stops part way reports
 * the items it reached, and the one that goes on the rest, at the same epoch. `whole`: everything
 * in the folder has new keys now, with nothing set aside, so an item last reported at an older epoch
 * keeps nothing.
 */
export type FamilyKeyChange = {
    workspaceId: string;
    epoch: number;
    whole: boolean;
    items: ReadonlyMap<string, FamilyCarried>;
};
/*
 * What a walk fills in as it goes: what became of the shares of each family-folder item the server
 * took, and whether it set any item aside, frozen with its old key.
 */
type WalkReport = { items: Map<string, FamilyCarried>; setAside: boolean };
export const FAMILY_SHARES_DOCUMENT = 'family-shares';
/* A list is repaired, read again, or edited once more for what the server no longer serves (`compared`), this often. */
const LIST_TRIES = 3;
const LIST_CHANGING = 'This is changing somewhere else. Try again.';
/* What is owed a list couldn't be kept first: nothing is sent, and it stays owed. */
const NOT_KEPT = 'This browser has no room left. Free some space, then try again.';
/* A list refused against this device's mark as one a manager's device repairs (@hushos/crypto family-shares.ts). */
const repairable = (error: unknown) =>
    error instanceof Error && REPAIRABLE_LISTS.has(error.message);
/* A family folder's share reached through this account's own client: its folder isn't open here. */
const FAMILY_FOLDER_CLOSED = 'This family folder isn’t open here any more. Open the family again.';
/* What a walk's batch hands over of a family folder's list: the mark after reading it, or an empty list to put back. */
type FamilyListAfter = NonNullable<CryptoResults['driveRotateNodes']['familyShares']>;
/* How long an end waits to read the folder's list first (`endOf`): never held up by it for longer. */
const END_LOOK_MS = 3_000;
/*
 * An edit of a family folder's list: what is owed off it, and `add` on. `ends` are its own only where
 * the browser's storage took them not: whatever it holds goes by what it says then, which another
 * tab may have changed. `closed` keeps each open end with the version it was closed at, at the first
 * list read for it: an edit made again goes by that, never by a later list, also where the storage
 * took neither. `looks`: those it pays once it is through (`compared`).
 */
type ListChange = {
    add?: FamilyListEntry;
    ends: FamilyEnd[];
    closed: Map<string, FamilyEnd>;
    looks: FamilyEnd[];
};
/* A list as this device read or stored it, and the version of its document. */
type ListNow = { version: number; entries: FamilyListEntry[] };
/*
 * An end at no version takes nothing off. It is owed beside what an end or a share takes off: a look
 * at its item and recipient, paid once the list was compared with what the server serves for them
 * (`compared`). Each has a name of its own, and stays the same one in however many tabs it is tried
 * again. A share's, once its list is sent, says which version of the document that is (`from`): only
 * a list read or stored at that version or later pays it.
 */
const lookAt = (end: FamilyEnd): FamilyEnd => ({
    ...end,
    addedAt: 0,
    look: crypto.randomUUID(),
});
const isLook = (end: FamilyEnd) => end.look !== undefined;
/*
 * A look is kept before the share or end it is for goes out (`sent`), so that a page closed meanwhile
 * still owes it, and stays unless the server refuses. While that request may be under way it waits:
 * the server's word would be from before it landed. No client waits this long for an answer; a clock
 * that was set since counts as over.
 */
const UNDER_WAY_MS = 120_000;
const underWay = ({ sent }: FamilyEnd) =>
    sent !== undefined && Math.abs(Date.now() - sent) < UNDER_WAY_MS;
/*
 * Whether a request that failed may have landed all the same: it was sent, and no word of HushOS's own
 * came back. As the app has it (`noAnswer`, apps/web/src/lib/platform/no-answer.ts): no connection, a
 * server in trouble or asking for a rest, a timeout, a page in place of an answer. Every refusal of a
 * Drive route carries a code.
 */
const noAnswer = (error: unknown) => {
    if (isUnsent(error)) return false;
    if (!(error instanceof DriveApiError) || error.status < 400 || error.status >= 500) return true;
    const own = error.code !== 'unavailable' || error.status === 401;
    return !own || error.status === 408 || error.status === 429;
};
/* An answer's rows, and what each has to name: with anything else it isn't one. */
function whole<T>(rows: T[]) {
    if (Array.isArray(rows)) return rows;
    throw new Error('This answer can’t be read.');
}
function named(value: unknown) {
    if (typeof value === 'string' && value !== '') return value;
    throw new Error('This answer can’t be read.');
}

/*
 * The owner's own record of what they shared, kept sealed in their settings:
 * the people each node was shared with, and the links they made. The server
 * lists shares and links on every rotation and re-seal, and its list is only a
 * claim: sealing again what it names would hand a node key to anyone it added
 * or revive a share or link the owner stopped. So only what the ledger holds is
 * ever sealed again, and a stop leaves the ledger before it reaches the server.
 */
export type SharingLedger = {
    /*
     * `fresh`: read now, never a copy an earlier read left for the readers that only look. A rotation and a
     * re-seal after a key replacement (whose marker is cleared at the end) ask it.
     */
    read(options?: {
        fresh?: boolean;
    }): Promise<{ shares: Record<string, string[]>; links: Record<string, string> }>;
    addShare(nodeId: string, granteeUserId: string): Promise<void>;
    removeShare(nodeId: string, granteeUserId: string): Promise<void>;
    addLink(linkId: string, nodeId: string): Promise<void>;
    removeLink(linkId: string): Promise<void>;
};

/*
 * `unverified`: the share stays shut until its granter can be pinned.
 * `waiting`: it opens when the person opens it (openShare), which may add its
 * granter back or follow their succession; listing never does.
 */
export type ShareMount = SharedWithMeView & {
    node: DriveNode;
    error: string | null;
    unverified: boolean;
    waiting: boolean;
    /*
     * A share from a family folder (docs/family-sharing-design.md 5): who made it, in which
     * family, and whether their record checked here under their keys as this person trusts
     * them, whoever sealed the share last (a key change seals it again under a manager's keys).
     */
    fromFamily: { family: string; sharer: string; verified: boolean } | null;
};

/*
 * What a family folder's walk carried and ended on each node of a batch: every share and link
 * sent with a node is one or the other. The worker names those it ended; a link it carried but
 * could not seal again (`unsealable`) is closed by the server too, so it is ended, not kept.
 */
export function carriedPerNode(
    nodes: readonly {
        id: string;
        shares: readonly { id: string }[];
        links: readonly { id: string }[];
    }[],
    ended: readonly { id: string; reason: CarryReason }[],
    unsealable: ReadonlySet<string> = new Set(),
    fromRemoved: Readonly<Record<string, number>> = {},
) {
    const gone = new Map<string, CarryReason | 'unsealable'>(
        ended.map((entry) => [entry.id, entry.reason]),
    );
    for (const id of unsealable) if (!gone.has(id)) gone.set(id, 'unsealable');
    const out = new Map<string, FamilyCarried>();
    for (const node of nodes) {
        const grants = [...node.shares, ...node.links];
        const reasons = grants.flatMap((grant) => {
            const reason = gone.get(grant.id);
            return reason ? [reason] : [];
        });
        const carried = grants.length - reasons.length;
        out.set(node.id, {
            carried,
            ended: reasons.length,
            // Never more than were carried: one of theirs may be a link that could not be sealed again.
            fromRemoved: Math.min(fromRemoved[node.id] ?? 0, carried),
            // Ended because the folder's list did not read or check, not by a rule of its own.
            ...(reasons.some((reason) => reason === 'list-unreadable' || reason === 'list-mismatch')
                ? { listUnchecked: true as const }
                : {}),
        });
    }
    return out;
}

/*
 * The nodes of a rotation's work that may be sealed now: none whose parent is
 * in the same work. The server applies each node of a batch on its own, so
 * another device walking the same rotation can win the parent (this one comes
 * back stale, and its fresh key is dropped) while this device wins the child,
 * which would then be wrapped under a key nobody kept. Both devices pick the
 * same target epoch, so the server cannot tell the two keys apart. The work is
 * listed parents first, so each child held back comes in a later batch, once
 * its parent's key is the server's: committed here, or opened as the other
 * device's. Siblings still go together.
 */
/* Whether a family folder's write was refused for a key change this device has not taken yet. */
function keyChangedOn(error: unknown) {
    if (error instanceof DriveApiError) return error.code === 'key-changed';
    return (
        error instanceof Error &&
        (error.message === KEY_CHANGE_PENDING ||
            error.message === 'This document is not sealed under the folder’s current key.')
    );
}

/* A share or link a family folder's list holds a record of: one the server serves a record or digest for. */
function familyGrant(grant: { record?: ShareRecordView | null; recordDigest?: string | null }) {
    return Boolean(grant.record || grant.recordDigest);
}

/*
 * All that a check of a version goes by, and whom it can name, as one digest: what was said of one is never said of
 * a record the server words differently later.
 */
async function checkedOf(keyEpoch: number, version: ListedVersion) {
    const all = JSON.stringify([keyEpoch, signedVersionOf(version), version.signer, version.rekey]);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(all));
    return btoa(String.fromCharCode(...new Uint8Array(hash)));
}
/* SHA-256 of a record's statement (Base64url in, Base64url out): what a family folder's list holds. */
async function recordDigest(statement: string) {
    const bytes = Uint8Array.from(
        atob(
            statement
                .replace(/-/g, '+')
                .replace(/_/g, '/')
                .padEnd(Math.ceil(statement.length / 4) * 4, '='),
        ),
        (char) => char.charCodeAt(0),
    );
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return btoa(String.fromCharCode(...hash))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}
const holdsGrants = (node: { shares: readonly unknown[]; links: readonly unknown[] }) =>
    node.shares.length > 0 || node.links.length > 0;
/* Whose device puts a family folder's list right, while items wait for it. */
type ListWaits = 'here' | 'manager' | null;
/*
 * `endUnvouched`: a share or link the family folder's list can't be asked about ends, instead of
 * its item waiting for the list: only for a removal, which can't start until the change is over.
 */
export type WalkOptions = { endUnvouched?: boolean };
const samePair = (a: FamilyPair, b: FamilyPair) => a.nodeId === b.nodeId && a.grantee === b.grantee;
/*
 * What tells one thing owed from another: a look its name, for the list it waits for changes; an end
 * all it says, for two at one pair may take off different records.
 */
const endKey = (at: FamilyEnd) =>
    at.look ?? JSON.stringify([at.nodeId, at.grantee, at.digest, at.addedAt, at.except]);
const endKeys = (ends: FamilyEnd[]) => new Set(ends.map(endKey));
const waitsFor = ({ from = 0 }: FamilyEnd) => from;
/* Each once, a look at the latest list it waits for. */
function eachOnce(ends: FamilyEnd[]) {
    const once = new Map<string, FamilyEnd>();
    for (const end of ends) {
        const held = once.get(endKey(end));
        if (!held || waitsFor(end) > waitsFor(held)) once.set(endKey(end), end);
    }
    return [...once.values()];
}

/* A folder that isn't listed for being in the Trash, or gone. Anything else is thrown on. */
function unlisted(error: unknown) {
    if (error instanceof DriveApiError && [404, 409].includes(error.status)) return false;
    throw error;
}
export function deferChildren<T extends { id: string; parentId: string | null }>(nodes: T[]): T[] {
    const inWork = new Set(nodes.map((n) => n.id));
    return nodes.filter((n) => n.parentId === null || !inWork.has(n.parentId));
}

/*
 * How a share or link is held: `versionId` makes it for that version of the file alone (a cleaned
 * photo, refused unless it is the file's current and only readable version, and refused outright
 * by a server from before); `signal` stops it up to the moment the request is sent, never after.
 */
export type GrantOptions = {
    versionId?: string;
    signal?: AbortSignal;
    /* Told as the request goes out: from then on only its answer says whether anything was granted. */
    onSend?: () => void;
    /*
     * A share's: the person's keys as the server has them now, checked against their pin. Asked when
     * the server says something changed and the item didn't, and the share goes once more if they moved.
     */
    keysAgain?: () => Promise<TrustedGrantee>;
};

/*
 * The server won't start a key change of this item, and asking again won't change that: it is deleted
 * forever, or no longer this person's. Never a bare 404 of something in between.
 */
export class RotationRefusedError extends Error {
    override name = 'RotationRefusedError';
    constructor(cause: Error) {
        super(cause.message, { cause });
    }
}

/*
 * A key change that gave new keys to everything it could, but for items with a share or link: those
 * wait for the family folder's list of shares, which only a manager's device can put right. `here`:
 * this device can, but someone else's writes kept coming first. Nothing failed, and nothing of it
 * ended: the change goes on from here the next time it is walked. Elsewhere the words hold whether
 * a manager's device repairs the list or, having read it as fine, just finishes the change: this
 * device goes on refusing the list until it is written again, and lists nothing meanwhile.
 */
export class RotationWaitsError extends Error {
    override name = 'RotationWaitsError';
    constructor(readonly here: boolean) {
        super(
            here
                ? 'HushOS tries again by itself.'
                : 'A manager’s device needs to update this folder’s sharing first. Until then it can’t be shared, or a share ended, from here.',
        );
    }
}

/*
 * A key change that gave new keys to everything it could open, and stopped at `items`, which don't
 * open. Nor does it reach what is inside them, which may be many good files. The change stays open
 * on the server, and trying again finds the same until those items change or are deleted forever.
 */
export class RotationUnopenedError extends Error {
    override name = 'RotationUnopenedError';
    constructor(
        readonly items: readonly UnopenedItem[],
        /* The item whose keys the change is of: not always the one somebody was stopped on (`rotateSince`). */
        readonly nodeId: string,
    ) {
        super('Some items don’t open, so this can’t finish yet.');
    }
}

/*
 * A key change that gave new keys to everything but what the server doesn't take from this version of
 * the app. It stays open on the server for a newer one: trying again from here finds the same.
 */
export class RotationOutdatedError extends Error {
    override name = 'RotationOutdatedError';
    constructor(
        /* The change it is of: not always the one asked for (`rotateSince`). */
        readonly nodeId: string,
        readonly targetEpoch: number,
    ) {
        super('Some keys haven’t changed yet. Reload the page to update HushOS.');
    }
}

/*
 * A share or link the server made whose note in the owner's sharing ledger then failed: it opens
 * now, but a later rotation won't seal it again, so it closes then. Carries what was made, which a
 * caller must treat as granted (a cleaned copy shared this way is never deleted again).
 */
export class GrantUnrecordedError<T = unknown> extends Error {
    constructor(
        readonly granted: T,
        readonly reason: unknown,
    ) {
        super('Shared, but HushOS couldn’t note it. Share it again or it may stop opening.');
        this.name = 'GrantUnrecordedError';
    }
}
/* The most pages of kept items a key change opens the keys of, 200 items each (`openKept`). */
const KEPT_PAGES_FOR_WALK = 50;
/* How long a wait to write lasts before it is said (`aloud`): less is nothing to say. */
const WAIT_SAID_MS = 2_000;
/*
 * How long what someone pressed waits out a key change: as long as the app gives a request, so one
 * that hangs is told, not left looking dead. Queued work has KEY_CHANGE_GIVE_UP_MS.
 */
const PRESSED_WAIT_MS = 30_000;
/*
 * How long it waits for the feed (`awaitFeed`): a page just opened is at the head within a second or
 * two. Past this the feed is out of reach, or there is much to take in, and the person is told.
 */
const PRESSED_CATCH_UP_MS = 5_000;
const isKeysPending = (error: unknown) =>
    error instanceof Error && error.message === KEY_CHANGE_PENDING;
/* Refused by the gate, unsent, for a key change of this tab's own alone. */
const heldByKeys = (error: unknown) => isBehind(error) && isKeysPending(error);
const FILE_CHANGED = 'This file changed. Try again.';
/* Whether a seal or its write was refused for what a fresh look at the item may settle: its key moved. */
function keyMoved(error: unknown) {
    if (error instanceof DriveApiError) return error.code === 'stale';
    return isKeysPending(error) || (error instanceof Error && error.message === ITEM_CHANGED);
}
/* Whether `now` is still what a person was shown as `seen`: the same name, over the same contents. */
export function sameAsShown(seen: DriveNode, now: DriveNode) {
    return now.name === seen.name && now.currentVersion?.id === seen.currentVersion?.id;
}
async function recorded<T>(granted: T, note: () => Promise<void> | undefined) {
    try {
        await note();
    } catch (reason) {
        throw new GrantUnrecordedError(granted, reason);
    }
}

/*
 * What a row of the device's copy reads as while its key is older than the worker's: placed in
 * the tree, never shown (`shown`) until the feed or a listing brings it as it now is.
 */
const NOT_OPEN_YET = 'This item’s keys changed. It opens once Drive catches up.';
const shown = (node: DriveNode) => node.openError !== NOT_OPEN_YET;

/*
 * The server's own refusal of the drive, on the workspace or its feed: this account can't reach it (any more), said with a
 * 404 `not-found`, or is signed out (401). A 403 there is about the session, a second step that is due, and an answer
 * without the server's code is a proxy's page or a hotel's sign-in page: neither says anything of the drive, and neither
 * takes the device's copy away.
 */
function accessRefused(error: unknown) {
    if (!(error instanceof DriveApiError)) return false;
    return error.status === 401 || (error.status === 404 && error.code === 'not-found');
}
/*
 * Whether a key change goes on without what it asked the server to see: a look, or what batches, moves or
 * renames replaced. It does where it is told that this isn't the account's to see (what anyone who doesn't
 * manage the family is told, and their device finishes a change too), that there is nothing of that name, or
 * that it has no such route. Each only in the server's own words. After anything else, a proxy's page with
 * the same status included, the walk stops and is tried again. A server that says one of these falsely gains
 * delay and nothing more: what was replaced stays until a manager's device has compared it.
 */
const NOT_SERVED: Partial<Record<DriveApiError['code'], number>> = {
    forbidden: 403,
    'not-found': 404,
    unsupported: 501,
};
const notServed = ({ code, status }: DriveApiError) => NOT_SERVED[code] === status;
const noSuchRoute = (error: DriveApiError) => error.code === 'unsupported' && notServed(error);

/* What `open` answers: the workspace drawn, its top folder, and the change it stands at. */
export type OpenedDrive = { workspaceId: string; root: NodeView; changeSeq: number };

/*
 * What the worker is asked without waiting for `ready`: drawing (the workspace's grant and the
 * rows), and cleaning up after a walk's batch (its fresh keys committed or dropped), which must
 * run whatever became of the workspace meanwhile, or the worker keeps keys the server never took.
 */
const NEVER_WAITS: ReadonlySet<string> = new Set([
    'driveOpenWorkspace',
    'driveOpenNodes',
    'driveRotateCommit',
    'driveRotateDrop',
]);
/*
 * What each of the worker's operations for a drive is to the client. Each has to be here, and as what it takes and
 * gives says (`KindOf`), so that a new one doesn't come without what the others like it have.
 *
 * - `seals`: wraps a key or signs for a write. Asked of the write gate first, as the request it prepares will be
 *   (`writeRefusal`), so nothing is sealed while the feed is behind and then sent once it has caught up
 *   (docs/fast-open-design.md, rule 9). What signs somebody's record again (`signAs`) is asked only after a check
 *   that could run (`checkToSign`, `lastBeforeSeal`).
 * - `seals-row`: and its write names the item's change number: it takes that row's envelope (`seenRow`), and the
 *   number is named only where the key it seals under is the one in there.
 * - `upload`: only the uploads', which wait for the drive themselves (transfers.ts, `Sealing`).
 * - `own`: seals what only this account reads, or somebody with no account sends: nothing under an item's key.
 * - `reads`: opens, checks or compares, or lets go.
 *
 * A refusal for a signature opens the account's keys again wherever the server says it (`unwrapDrive` in the web
 * app's drive-api.ts), so an operation has nothing of its own to do for that.
 */
type DriveOperation = Extract<keyof CryptoRequests, `drive${string}` | `familyShare${string}`>;
type Sealed =
    | 'contentKeyEnvelope'
    | 'linkEnvelope'
    | 'metadataEnvelope'
    | 'metadataSignature'
    | 'secretEnvelope'
    | 'shareEnvelope'
    | 'versionSignature';
type NamesRow<K extends DriveOperation> = 'row' extends keyof CryptoRequests[K]
    ? CryptoRequests[K] extends { row?: { parentKeyEpoch: number } }
        ? true
        : false
    : false;
type KindOf<K extends DriveOperation> =
    NamesRow<K> extends true
        ? 'seals-row'
        : 'signAs' extends keyof CryptoRequests[K]
          ? 'seals' | 'upload'
          : Extract<keyof CryptoResults[K], Sealed> extends never
            ? 'seals' | 'upload' | 'own' | 'reads'
            : 'seals' | 'upload';
const OPERATIONS: { [K in DriveOperation]: KindOf<K> } = {
    driveRestoreVersion: 'seals-row',
    driveRewrapNode: 'seals-row',
    driveSealMetadata: 'seals-row',
    driveCopyFile: 'seals',
    driveCreateNodes: 'seals',
    driveResealLink: 'seals',
    driveRotateNodes: 'seals',
    driveSealDocument: 'seals',
    driveSealLink: 'seals',
    driveSealReport: 'seals',
    driveSealShare: 'seals',
    driveAddLinksWrite: 'seals',
    driveSentTakeIn: 'seals',
    familySharesRepair: 'seals',
    familySharesSign: 'seals',
    driveUploadDigest: 'upload',
    driveUploadEncrypt: 'upload',
    driveUploadHash: 'upload',
    driveUploadPhoto: 'upload',
    driveUploadPrepare: 'upload',
    driveUploadReopen: 'upload',
    driveUploadRewrap: 'upload',
    driveUploadSign: 'upload',
    driveUploadLanded: 'upload',
    driveAddLinkChange: 'own',
    driveAddLinkChangeByList: 'own',
    driveAddLinkMake: 'own',
    driveChangeBackup: 'own',
    driveDraftSeal: 'own',
    driveLinkNoteSeal: 'own',
    drivePhotoIndexSeal: 'own',
    driveSealPageReport: 'own',
    driveSentPrepare: 'own',
    driveSignatures: 'own',
    driveSignaturesKeep: 'own',
    driveStashSeal: 'own',
    driveAddLinkAddress: 'reads',
    driveAddLinkSecret: 'reads',
    driveAddLinksRead: 'reads',
    driveAddLinksSeen: 'reads',
    driveAddLinkTitles: 'reads',
    driveAddLinkTitlesByList: 'reads',
    driveAddPageOpen: 'reads',
    driveDownloadChunk: 'reads',
    driveDownloadClose: 'reads',
    driveDownloadOpen: 'reads',
    driveDraftOpen: 'reads',
    driveDraftSlot: 'reads',
    driveDraftWorkspaceTag: 'reads',
    driveExportKeys: 'reads',
    driveJudgeKept: 'reads',
    driveJudgeReplaced: 'reads',
    driveLinkNotesOpen: 'reads',
    driveLinkSecret: 'reads',
    driveLookNodes: 'reads',
    driveOpenDocument: 'reads',
    driveOpenLink: 'reads',
    driveOpenNodes: 'reads',
    driveOpenPageReport: 'reads',
    driveOpenPhotos: 'reads',
    driveOpenReport: 'reads',
    driveOpenShare: 'reads',
    driveOpenVersions: 'reads',
    driveOpenWorkspace: 'reads',
    driveOwnSigner: 'reads',
    drivePhotoIndexOpen: 'reads',
    driveReadBackup: 'reads',
    driveReplacedReach: 'reads',
    driveRotateCommit: 'reads',
    driveRotateHalves: 'reads',
    driveRotateDrop: 'reads',
    driveSentForget: 'reads',
    driveSentCheck: 'reads',
    driveSentOpen: 'reads',
    driveSentRead: 'reads',
    driveSettleReplaced: 'reads',
    driveSourceAppend: 'reads',
    driveSourceAttach: 'reads',
    driveSourceRelease: 'reads',
    driveSourceTrim: 'reads',
    driveStashOpen: 'reads',
    driveThumbnailFetch: 'reads',
    driveUploadCancel: 'reads',
    driveUploadForget: 'reads',
    driveUploadSend: 'reads',
    driveVerify: 'reads',
    driveVerifyAs: 'reads',
    familyShareRecordCheck: 'reads',
    familySharesCheck: 'reads',
};
const SEALS: ReadonlySet<string> = new Set(
    Object.entries(OPERATIONS).flatMap(([operation, kind]) =>
        kind === 'seals' || kind === 'seals-row' ? [operation] : [],
    ),
);
/*
 * The server's answers that only read: everything else the client asks of the server changes
 * something, and waits for `ready` (a request this list doesn't know of waits too).
 */
const READS: ReadonlySet<string> = new Set([
    'addLinks',
    'capabilities',
    'changes',
    'children',
    'document',
    'driveAddLinks',
    'nodeLinks',
    'nodeShares',
    'kept',
    'myAddLinks',
    'rekeysDue',
    'reportOperators',
    'shareChanges',
    'sharedByMe',
    'sharedWithMe',
    'signatureHalves',
    'storageBreakdown',
    'trashListing',
    'versions',
    'waitingCounts',
    'waitingFiles',
    'workspace',
    'workspaceGrants',
    'writers',
]);

export function createDriveClient(worker: Rpc, server: DriveApi, options: DriveClientOptions = {}) {
    /*
     * The workspace as the server serves it this session: the only one anything but the first draw
     * uses (docs/fast-open-design.md, rule 9). `kept` is the copy this device kept, drawn from
     * until the server's answers (`confirm`); it may hold a grant the server has replaced.
     */
    let workspace: WorkspaceView | undefined;
    let kept: WorkspaceView | undefined;
    /* The open asked for, with its answer once it has one: in one value, so whatever drops the open drops both. */
    type Opening = { attempt: Promise<OpenedDrive>; answer?: OpenedDrive };
    let opening: Opening | undefined;
    let confirming: Promise<WorkspaceView> | undefined;
    let identity: Promise<unknown> | undefined;
    /*
     * Whether this client opened this account's own drive (`open`, not a family folder's view): then
     * nothing but drawing goes before the server's workspace is confirmed, whatever became of the
     * copy drawn from. A client never opened (a link visitor's) waits for none.
     */
    let ownDrive = false;
    /* Bumped by close(): an answer that lands after a lock is nobody's. */
    let session = 0;
    /* The same for what a person began with several clients (act-wait.ts). */
    let sitting = {};
    /* Aborted as it closes: what a copy waits by (making-room.ts). */
    let closed = new AbortController();
    /* Throws once the client was closed since: nothing more is sent for whoever asked then. */
    const whileOpen = () => {
        const startedIn = session;
        return () => {
            if (session !== startedIn) throw new Error('Unlock your account first.');
        };
    };
    /*
     * Drives drawn this session that the server refused or replaced: nothing asked of one goes
     * through, whatever is confirmed later.
     */
    const retired = new Set<string>();
    /* What `ready` refused: a check that waited on it says so, never Couldn't check (`verify`). */
    const notReady = new WeakSet<object>();
    /*
     * Bumped when this account's own drive is withdrawn (a refused feed, a refused workspace): a
     * confirmation asked before then is nobody's either, and writes wait for a fresh one.
     */
    let confirmations = 0;
    /*
     * Every call to the worker but drawing waits until the server's workspace is open in it and the
     * identity is too (`ready`): a write wraps and signs only under what the server confirmed this
     * session, and a check or a share needs the identity. Drawing never waits for either.
     */
    const rpc: Rpc = async (operation, input, rpcOptions) => {
        const startedIn = session;
        if (!NEVER_WAITS.has(operation)) await ready(targetOf(input));
        if (SEALS.has(operation)) {
            const target = targetOf(input);
            // A batch of this tab's own key change is let settle before anything is wrapped; the
            // caller's last checks come at the send. Behind, it is refused at once, and so is another
            // key change's own seal, which is asked for again (`rotate`).
            if (target !== undefined && operation !== 'driveRotateNodes')
                await pastKeyChange(target, startedIn);
            const refused = target === undefined ? null : refuseWrite(target);
            if (refused) throw new WriteRefused(refused);
        }
        return worker(operation, input, rpcOptions);
    };
    /* The workspace a request names, by the field or the first argument every one of them names it by. */
    function targetOf(input: unknown) {
        if (typeof input === 'string') return input;
        const named = (input as { workspaceId?: unknown } | null)?.workspaceId;
        return typeof named === 'string' ? named : undefined;
    }
    /*
     * The same for what is asked of the server: a change (a trash, a restore, a move, a share)
     * waits for `ready` whatever went before it, so no verdict, failed or not, and no row drawn
     * from the device can make a drive the server hasn't confirmed writable.
     */
    const api = new Proxy(server, {
        get(target, property, receiver) {
            const value: unknown = Reflect.get(target, property, receiver);
            if (typeof value !== 'function') return value;
            if (typeof property === 'string' && READS.has(property)) return value.bind(target);
            return async (...args: unknown[]) => {
                await ready(targetOf(args[0]));
                return (value as (...args: unknown[]) => unknown).apply(target, args);
            };
        },
    });
    const gathered = createEvidence(api);
    /*
     * Nodes whose keys the worker holds since the workspace was last opened, at the epoch each was
     * opened at and, mid-rotation, the previous one: a key from the device's copy may be older
     * than the one an operation needs (`holdsKey`).
     */
    const openedNodes = new Map<string, { epoch: number; previous: number | null }>();
    /* Rows whose own key failed its authentication as they were opened (`Unopened`): a key change tries nothing under one. */
    const unopenedKeys = new WeakSet<DriveNode>();
    function holdsKey(nodeId: string, epoch: number) {
        const held = openedNodes.get(nodeId);
        return held !== undefined && (held.epoch === epoch || held.previous === epoch);
    }
    /* Which workspace each node seen so far belongs to: one's own, or a share's owner's. */
    const workspaceOf = new Map<string, string>();
    let mounts: Promise<ShareMount[]> | undefined;
    let currentUserId: string | null = null;
    /* The workspace behind the link or report opened last: what a node this client has not listed resolves to. */
    let guestWorkspaceId: string | null = null;
    /* Read through a link: its writers are not this visitor's business, and the server names none. */
    const viaLink = (workspaceId: string) => options.viaLink?.(workspaceId) ?? null;

    /* The workspace a node lives in, as far as this client has seen; one's own by default. */
    function workspaceFor(nodeId: string) {
        const known = workspaceOf.get(nodeId);
        if (known) return known;
        const own = workspace ?? kept;
        if (!own && guestWorkspaceId) return guestWorkspaceId;
        if (!own) throw new Error('Open Drive first.');
        return own.workspaceId;
    }
    /* This account's own workspace's id, from the server's view or the copy drawn from: for telling one's own from a share. */
    function ownWorkspaceId() {
        return (workspace ?? kept)?.workspaceId;
    }
    function remember(nodes: { id: string; workspaceId: string }[]) {
        for (const node of nodes) workspaceOf.set(node.id, node.workspaceId);
    }
    /* The parent the worker wraps under: the workspace itself for the root. */
    function parentRef(node: Pick<NodeView, 'parentId' | 'workspaceId'>) {
        return node.parentId ?? node.workspaceId;
    }

    /*
     * The newest key epoch of each node sent to the worker, to open or to commit (a rotation's).
     * The worker keeps one key per node and replaces it with whatever epoch a row opens at, so a
     * row of the device's copy at an older epoch (re-keyed since) must not be sent after it: it
     * would put back the key the rotation replaced, and what is wrapped under the new one would
     * stop opening (`isCurrent`).
     */
    const newestEpoch = new Map<string, number>();
    /* The key each node was given by a key change of this tab's own, this session. */
    const rekeyedHere = new Map<string, number>();
    function sentEpoch(nodeId: string, epoch: number) {
        if ((newestEpoch.get(nodeId) ?? -Infinity) < epoch) newestEpoch.set(nodeId, epoch);
    }
    /* Whether a row of the device's copy may be sent to the worker: none newer of its key was. */
    function isCurrent(row: NodeView) {
        return row.keyEpoch >= (newestEpoch.get(row.id) ?? -Infinity);
    }
    /*
     * Rows of the device's copy, opened for the catalogue. Every row is filed where it says, so
     * the tree is one moment's whole; one at an older key epoch than the worker was sent is not
     * sent to it, and is filed unopened, not shown, until the feed brings it as it now is. `defer`
     * (a build's first draw): each is filed as soon as it opens, its check to follow (PENDING,
     * `settleVerdicts`).
     */
    async function openCurrent(rows: NodeView[], defer = false) {
        const opened = new Map(
            (await decorate(rows.filter(isCurrent), { defer })).map((node) => [node.id, node]),
        );
        return rows.map(
            (row): DriveNode =>
                opened.get(row.id) ?? {
                    ...row,
                    metadata: null,
                    content: null,
                    name: row.parentId === null ? ROOT_NAME : 'Unreadable item',
                    openError: NOT_OPEN_YET,
                    integrity: null,
                },
        );
    }

    /* A row as the worker opens it, with that version of it. */
    const envelopesOf = (node: NodeView, version: ListedVersion | null): DriveNodeEnvelopes => ({
        id: node.id,
        parentId: parentRef(node),
        parentKeyEpoch: node.parentKeyEpoch,
        keyEpoch: node.keyEpoch,
        keyEnvelope: node.keyEnvelope,
        metadataVersion: node.metadataVersion,
        metadataEnvelope: node.metadataEnvelope,
        ...(node.metadataUnopened ? { metadataUnopened: true } : {}),
        prevKeyEnvelope: node.prevKeyEnvelope,
        prevKeyEpoch: node.prevKeyEpoch,
        prevParentKeyEpoch: node.prevParentKeyEpoch,
        version: version ? versionEnvelopeOf(version) : null,
    });
    /* The same with the form it is sealed in, for what is to tell a later version's from one that doesn't open. */
    const servedRowOf = (node: NodeView, version: ListedVersion | null) => ({
        ...envelopesOf(node, version),
        envelopeSuite: node.envelopeSuite ?? DRIVE_ENVELOPE_SUITE,
    });
    /*
     * Opens node keys and metadata in the worker. Callers pass parents before children. `defer`:
     * the rows come back as soon as they open, their checks PENDING, for the caller to settle once
     * filed (`settleVerdicts`). `linked`: they were asked for through a link, as the caller knows
     * from when it asked; the link may have been left by the time they open. `wait`: they are listed for something a
     * person does (CheckOptions `listing`).
     */
    async function decorate(
        nodes: NodeView[],
        {
            defer = false,
            linked = false,
            wait,
        }: { defer?: boolean; linked?: boolean; wait?: ActWait } = {},
    ): Promise<DriveNode[]> {
        if (!nodes.length) return [];
        const startedIn = generation;
        remember(nodes);
        // A row at an older key epoch than one the worker was already sent (a late reply, a
        // listing that crossed the feed) never reaches it: it would put back the key a newer row
        // replaced. It is answered as not open yet, as the device's older rows are (`openCurrent`).
        const stale = new Set(nodes.filter((node) => !isCurrent(node)));
        // A listing or reply of this catalogue's place says where the server stood: changes past
        // what is filed are news until filed, whoever fetched them.
        if (nodes[0]!.workspaceId === catalogueWorkspace)
            owe(Math.max(...nodes.map((node) => node.changeSeq ?? 0)));
        for (const node of nodes) if (!stale.has(node)) sentEpoch(node.id, node.keyEpoch);
        // A suite this client does not know never reaches the worker: the node stays shut.
        // Rows the device mirrored before nodes carried a suite are suite 1.
        const known = nodes.filter(
            (node) =>
                !stale.has(node) &&
                (node.envelopeSuite ?? DRIVE_ENVELOPE_SUITE) === DRIVE_ENVELOPE_SUITE,
        );
        // Sent, not yet answered: the worker installs these keys whatever is filed meanwhile.
        const sent = known.map((node) => ({ id: node.id, epoch: node.keyEpoch }));
        inFlight.push(...sent);
        const { nodes: opened } = await (
            known.length
                ? rpc(
                      'driveOpenNodes',
                      {
                          workspaceId: nodes[0]!.workspaceId,
                          nodes: known.map((node) => envelopesOf(node, node.currentVersion)),
                      },
                      { build: defer },
                  )
                : Promise.resolve({ nodes: [] })
        ).finally(() => {
            for (const entry of sent) inFlight.splice(inFlight.indexOf(entry), 1);
        });
        const results = new Map(known.map((node, index) => [node, opened[index]!]));
        // The worker holds these now, however long their check takes. Not after a lock: it forgot every key then.
        if (generation === startedIn)
            for (const node of known)
                if (!results.get(node)!.error)
                    openedNodes.set(node.id, {
                        epoch: node.keyEpoch,
                        previous: node.prevKeyEnvelope ? (node.prevKeyEpoch ?? null) : null,
                    });
        const open = nodes.filter((node) => !results.get(node)?.error);
        // A link's rows are never checked: nothing is pending there.
        const pending = defer && open.length > 0 && !linked;
        const checked =
            pending || linked
                ? new Map<string, NodeIntegrity>()
                : await verify(open, wait ? { wait, listing: true } : {});
        return nodes.map((node) => {
            const result = results.get(node) ?? {
                error: stale.has(node)
                    ? NOT_OPEN_YET
                    : 'Made by a newer HushOS. Update to open it.',
            };
            const metadata = 'metadata' in result ? (result.metadata ?? null) : null;
            const row: DriveNode = {
                ...node,
                metadata,
                content: 'content' in result ? (result.content ?? null) : null,
                name: metadata?.name ?? (node.parentId === null ? ROOT_NAME : 'Unreadable item'),
                openError: result.error ?? null,
                integrity: pending && !result.error ? PENDING : (checked.get(node.id) ?? null),
            };
            if ('unopened' in result && result.unopened === 'key') unopenedKeys.add(row);
            return row;
        });
    }

    /*
     * The checks of rows the catalogue filed before them (PENDING), once the people this person
     * trusts are loaded: each verdict goes onto the row as it was checked (one the feed changed
     * since was filed again, and is checked on its own), never over one filed meanwhile
     * (recheckIntegrity's). A check that can't run reads `unchecked`, as anywhere else.
     */
    async function settleVerdicts(nodes: DriveNode[], startedIn: number) {
        const due = nodes.filter((node) => node.integrity === PENDING);
        if (!due.length) return;
        let checked: Map<string, NodeIntegrity>;
        try {
            checked = await verify(due, { build: true });
        } catch {
            // Refused with the drive (`ready`): the rows stay pending, so they take no action, until
            // the drive is confirmed and they are checked again (`settleStranded`).
            stranded = true;
            return;
        }
        if (generation !== startedIn) return;
        let changed = false;
        for (const node of due) {
            const held = catalogue.get(node.id);
            if (held?.changeSeq !== node.changeSeq || held.integrity !== PENDING) continue;
            catalogue.upsert({ ...held, integrity: checked.get(node.id) ?? null });
            changed = true;
        }
        if (changed) setCatalogueState({});
    }

    /*
     * Who wrote each node's metadata and current version, checked in the worker
     * against the keys this person trusts. Rows asked for through a link never
     * come here (`decorate`). Checking fails closed: without signers, or when
     * loading them or the check fails, every record is `unchecked`, never left
     * unmarked. `sure`: throws instead where the check couldn't run or left a
     * record out, for one signed again by what it says. `unchecked` is then
     * what the check itself found, and would find again. `wait`, `whole`: as checkRecords.
     */
    const asOfTrust = () => (options.trustAt ? { trust: options.trustAt() } : {});
    async function verify(
        nodes: NodeView[],
        { sure = false, build = false, wait, whole, listing }: Omit<CheckOptions, 'of'> = {},
    ) {
        const out = new Map<string, NodeIntegrity>();
        if (!nodes.length) return out;
        const at = asOfTrust();
        const signed = nodes.map((node) =>
            signedNodeOf(node, node.currentVersion ? [node.currentVersion] : []),
        );
        try {
            const verified = await checkRecords(nodes[0]!.workspaceId, signed, {
                sure,
                build,
                ...(wait ? { wait, whole, listing } : {}),
            });
            const look = wait?.look;
            if (wait?.check) wait.check.made = true;
            for (const [index, node] of nodes.entries()) {
                // Matched by id as well as place: a verifier that answers out of order checks nothing.
                const result = verified[index]?.id === node.id ? verified[index] : undefined;
                const version = node.currentVersion
                    ? result?.versions.find((v) => v.id === node.currentVersion!.id)
                    : undefined;
                if (sure && (!result || (node.currentVersion && !version)))
                    throw new Error(RECORD_UNSURE);
                // Nobody asked; or, of an item somebody looks at, no answer came. What was left out is one.
                const why = (
                    record: 'metadata' | 'version',
                    who: 'writer' | 'rekeyer',
                ): Waits | null =>
                    !look
                        ? 'unasked'
                        : unanswered(signed[index]!, look, { record, who })
                          ? 'unanswered'
                          : null;
                const waits = {
                    metadata: result?.waits ? why('metadata', 'writer') : null,
                    version: version?.waits ? why('version', 'writer') : null,
                };
                const rekeyed = {
                    metadata: rekeyNoteOf(
                        node.metadataRekey,
                        node.metadataSigner ?? null,
                        result?.metadataRekey,
                        why('metadata', 'rekeyer'),
                    ),
                    version: node.currentVersion
                        ? rekeyNoteOf(
                              node.currentVersion.rekey,
                              node.currentVersion.signer ?? null,
                              version?.rekey,
                              why('version', 'rekeyer'),
                          )
                        : null,
                };
                out.set(node.id, {
                    metadata: result?.metadata ?? 'unchecked',
                    // As in versions(): one that isn't on the list its past key was closed with is nobody's for certain.
                    version: node.currentVersion
                        ? (onItsList(version) && version?.integrity) || 'unchecked'
                        : null,
                    ...(waits.metadata || waits.version ? { waits } : {}),
                    ...(options.verify
                        ? {
                              via: {
                                  metadata: result?.via ?? null,
                                  version: version?.via ?? null,
                              },
                          }
                        : {}),
                    ...(rekeyed.metadata || rekeyed.version ? { rekeyed } : {}),
                    ...at,
                });
            }
        } catch (error) {
            // Not a check that failed: the drive it was asked of isn't confirmed (`ready`).
            if (error instanceof Object && notReady.has(error)) throw error;
            if (sure) throw error;
            for (const node of nodes)
                out.set(node.id, {
                    metadata: 'unchecked',
                    version: node.currentVersion ? 'unchecked' : null,
                    ...at,
                });
        }
        return out;
    }
    /* Whether a check of pending rows was refused for want of a confirmed drive (`settleVerdicts`). */
    let stranded = false;
    /* Once the drive is confirmed: every row still pending is checked, in batches, as it would have been. */
    function settleStranded() {
        if (!stranded) return;
        stranded = false;
        const startedIn = generation;
        const due = catalogue.values().filter((node) => node.integrity === PENDING);
        for (let index = 0; index < due.length; index += OPEN_BATCH)
            void settleVerdicts(due.slice(index, index + OPEN_BATCH), startedIn);
    }
    /*
     * The checks of the tree being built that are with the workers: one under way and one to follow it,
     * so that they never stand still, a lock drops little, and what is asked meanwhile waits for little.
     * The people trusted are read as each goes, never before its wait.
     */
    const BUILD_CHECKS = 2;
    /* Each session's own: what a lock left with the workers, or waiting, holds up nothing after it. */
    let checking = { of: -1, held: 0, waiting: [] as (() => void)[] };
    async function inBuild<T>(startedIn: number, check: () => Promise<T>) {
        if (generation !== startedIn) throw new Error('Your account was locked.');
        if (checking.of !== startedIn) {
            const left = checking.waiting;
            checking = { of: startedIn, held: 0, waiting: [] };
            for (const drop of left) drop();
        }
        const places = checking;
        if (places.held >= BUILD_CHECKS)
            await new Promise<void>((resolve) => places.waiting.push(resolve));
        else places.held++;
        try {
            // Locked meanwhile: the next session checks its own.
            if (generation !== startedIn) throw new Error('Your account was locked.');
            return await check();
        } finally {
            // The place goes on to the next that waits.
            const next = places.waiting.shift();
            if (next) next();
            else places.held--;
        }
    }
    /* Whose records need no keys of anybody asked for: this account's. In a family folder nobody's do. */
    const meHere = () => (options.verify ? null : (currentUserId ?? null));
    type CheckOptions = {
        sure?: boolean;
        build?: boolean;
        /* For something a person asked for: how long it waits for what a record in version 2 is checked with. */
        wait?: ActWait;
        /*
         * It goes on by what the check says, so it ends where anything to check with is missing, before a check is
         * made: what goes on or not by a verdict tells the server whom this person knows.
         */
        whole?: boolean;
        /* The one version it is about, of all that are checked. */
        of?: string;
        /* Rows listed for that: the people they name are waited for no longer, and nothing more is asked for yet. */
        listing?: boolean;
    };
    /*
     * Records checked by the client's verifier: the family's member list, or the personal trust set. A listing asks
     * for nothing more and waits for nothing. With `wait`, the records in version 2 are checked with what the server
     * brings of them (evidence.ts), and by whom this person trusts by then.
     */
    async function checkRecords(
        workspaceId: string,
        nodes: DriveSignedNode[],
        { wait, of, listing, whole, ...how }: CheckOptions = {},
    ): Promise<VerifiedRecords> {
        if (!wait) return checkWith(workspaceId, nodes, how);
        if (listing)
            return inAct(wait, workspaceId, () => checkWith(workspaceId, nodes, { ...how, wait }));
        const about =
            of === undefined
                ? nodes
                : nodes.map((node) => ({
                      ...node,
                      metadataSigner: null,
                      metadataSignature: null,
                      metadataRekey: null,
                      versions: node.versions?.filter(({ id }) => id === of) ?? [],
                  }));
        return inAct(wait, workspaceId, async () => {
            const evidence = await evidenceOf(workspaceId, about, wait);
            if (whole && evidence.short) throw new RecordShort();
            return checkWith(workspaceId, nodes, {
                ...how,
                wait,
                evidence,
                ...(whole ? { whole: namedInNodes(about) } : {}),
            });
        });
    }
    /*
     * What `work` finds for an act, and the lock where the session it began in is over, before or by the end of it:
     * what comes of it then, a failure included, would read as if nothing could be checked, and be signed so.
     */
    async function inAct<T>(wait: ActWait, workspaceId: string, work: () => Promise<T>) {
        stillIn(wait, workspaceId, sitting);
        try {
            return await work();
        } finally {
            stillIn(wait, workspaceId, sitting);
        }
    }
    /* What `nodes` are checked with, for as long as `wait` lasts. Nothing for records in version 1. */
    const evidenceOf = (workspaceId: string, nodes: DriveSignedNode[], wait: ActWait) =>
        inAct(wait, workspaceId, () => gathered.gather(workspaceId, nodes, meHere(), wait));
    async function checkWith(
        workspaceId: string,
        nodes: DriveSignedNode[],
        {
            sure = false,
            build = false,
            wait,
            evidence,
            whole,
        }: Omit<CheckOptions, 'of' | 'listing' | 'whole'> & {
            evidence?: Evidence;
            whole?: NamedRecord[];
        } = {},
    ): Promise<VerifiedRecords> {
        const halves = evidence?.halves ? { halves: evidence.halves } : {};
        if (options.verify)
            return wait
                ? options.verify(workspaceId, nodes, sure, {
                      ...halves,
                      wait,
                      ...(whole ? { whole } : {}),
                  })
                : options.verify(workspaceId, nodes, sure);
        const startedIn = generation;
        // Whom this person trusts: a failure is said at once, whatever the drive waits for, and they
        // are asked for again once nothing is left to wait for. Someone removed while the drive was
        // still being confirmed would otherwise vouch for what they wrote.
        await trustedSigners();
        await ready(workspaceId);
        const closed = nodes.some((node) => node.versions?.some((version) => version.pastKey));
        const owner = closed ? await ownerOf(workspaceId) : undefined;
        const check = async () => {
            const signers = await trustedSigners();
            // Locked while they were asked for: it would go ahead of the next session's own.
            if (build && generation !== startedIn) throw new Error('Your account was locked.');
            const writers = currentUserId
                ? gathered.known(workspaceId, nodes, currentUserId, wait?.look)
                : undefined;
            return rpc(
                'driveVerify',
                {
                    workspaceId,
                    signers,
                    nodes,
                    ...(owner ? { owner } : {}),
                    ...writers,
                    ...halves,
                },
                { build },
            );
        };
        const { nodes: verified } = await (build ? inBuild(startedIn, check) : check());
        return verified.map((node) => ({
            id: node.id,
            metadata: node.metadata,
            via: null,
            ...(node.waits ? { waits: true } : {}),
            metadataRekey: node.metadataRekey ? { ...node.metadataRekey, via: null } : null,
            versions: node.versions.map((version) => ({
                id: version.id,
                integrity: version.integrity,
                via: null,
                ...(version.waits ? { waits: true } : {}),
                rekey: version.rekey ? { ...version.rekey, via: null } : null,
                ...(version.listed ? { listed: version.listed } : {}),
            })),
        }));
    }
    /* Whose drive a shared item is in, who closes its files' past keys: undefined for one's own. */
    async function ownerOf(workspaceId: string) {
        if (workspaceId === ownWorkspaceId()) return undefined;
        const mount = (await mountShares()).find(({ node }) => node.workspaceId === workspaceId);
        return mount?.granter.id;
    }
    /* Neither this account's own drive nor a family folder: what is open there, somebody shared. */
    const inOthersDrive = (workspaceId: string) => {
        const own = ownWorkspaceId();
        return !options.view && own !== undefined && workspaceId !== own;
    };
    /* Whether somebody shared this very item, not a folder it is in. */
    const sharedAlone = async (nodeId: string) =>
        (await mountShares()).some(({ node }) => node.id === nodeId);
    /* The trust set, or a refusal: nothing is checked or re-signed against a guess. */
    async function trustedSigners() {
        if (!options.signers) throw new Error('HushOS couldn’t load the people you trust.');
        return options.signers();
    }

    /*
     * Whom this person trusts (`ask`), for what re-signs a record as their own, asked last, once
     * everything the seal would wait for is over: what someone wrote who is removed during a wait
     * would otherwise be vouched for, under this person's name, for good.
     */
    async function lastBeforeSeal<T>(
        workspaceId: string,
        startedIn: number,
        ask: () => Promise<T>,
    ): Promise<T> {
        for (;;) {
            await ready(workspaceId);
            await pastKeyChange(workspaceId, startedIn);
            const answer = await ask();
            if (keyChanges === 0 || workspaceId !== catalogueWorkspace) return answer;
        }
    }

    /*
     * Opens the workspace for drawing (docs/fast-open-design.md, rules 1 and 3): from the copy this
     * device kept when it has one, its grant opened in the worker with no round trip, while the
     * server is asked behind it (`confirm`); otherwise from the server. The identity opens beside
     * it, and nothing waits for it but what needs it (`ready`). A first open makes the root, in the
     * request that stores its envelope; a race with another tab is settled by the server, which
     * returns the root that won.
     */
    function open(userId: string) {
        currentUserId = userId;
        // Back on the write gate after a lock let it go.
        joinGate();
        if (opening) return opening.attempt;
        const startedIn = session;
        // Locked meanwhile: what this one read is the last session's, and the next has an open of its own.
        const ended = () => {
            if (session !== startedIn) throw new Error('Unlock your account first.');
        };
        const attempt = (async (): Promise<OpenedDrive> => {
            if (options.view) {
                // Opened elsewhere (a family folder's sync): its key is in the worker already, and
                // its root is made with the folder itself, never here.
                const view = await options.view();
                ended();
                if (!view.root) throw new Error('This folder isn’t ready yet. Try again later.');
                workspace = view;
                await openIdentity();
                ended();
                return opened(view, view.root);
            }
            ownDrive = true;
            void openIdentity().catch(() => {});
            const saved = await savedWorkspace(userId, ended);
            if (saved) {
                kept = saved;
                void confirm().catch(() => {});
                return opened(saved, saved.root!);
            }
            const view = await confirm();
            return opened(view, view.root!);
        })().catch((error: unknown) => {
            if (opening === held) opening = undefined;
            throw error;
        });
        const held: Opening = { attempt };
        opening = held;
        void attempt.then(
            (answer) => (held.answer = answer),
            () => {},
        );
        return attempt;
    }
    /*
     * What `open` answered, for who can't wait for it: only while that drive stands. A family
     * folder's client keeps its open through a refusal on its feed, so what was withdrawn is asked
     * after too.
     */
    function openedHere() {
        return withdrawn || !(workspace ?? kept) ? undefined : opening?.answer;
    }
    function opened(view: WorkspaceView, root: NodeView): OpenedDrive {
        return { workspaceId: view.workspaceId, root, changeSeq: view.changeSeq };
    }
    /* This account's identity in the worker, once per session; tried again after a failure. */
    function openIdentity() {
        if (!currentUserId || !options.openIdentity) return Promise.resolve();
        if (!identity) {
            const attempt = options.openIdentity(currentUserId).catch((error: unknown) => {
                if (identity === attempt) identity = undefined;
                throw error;
            });
            identity = attempt;
        }
        return identity;
    }
    const identityUsed = () => (currentUserId ? options.identityInUse?.(currentUserId) : undefined);
    /*
     * Whether this account's identity is another one by now than the one `used`: opened again if so
     * (`renewIdentity`), unless something else here did that since.
     */
    async function identityMoved(used = identityUsed()) {
        if (!currentUserId || !options.renewIdentity) return false;
        return (await options.renewIdentity(currentUserId)) || identityUsed() !== used;
    }
    /*
     * The copy this device kept, its grant opened in the worker; null without one, or when it won't
     * open. `ended` throws once the session it is opened for is over.
     */
    async function savedWorkspace(userId: string, ended: () => void) {
        const saved = await options.mirror?.savedWorkspace?.(userId).catch(() => null);
        ended();
        if (!saved?.grant || !saved.root) return null;
        try {
            await worker('driveOpenWorkspace', {
                userId,
                workspaceId: saved.workspaceId,
                grant: saved.grant,
            });
        } catch {
            ended();
            // Sealed under an account key this account has since replaced: the server's opens.
            return null;
        }
        ended();
        return saved;
    }
    /*
     * The workspace as the server serves it, opened in the worker, its root made on a first open:
     * what writes, documents, rotations and shares use (rule 9), asked once per session and again
     * after a failure, or before a key change is taken up again. Kept on the device for the next
     * load. When it differs from the copy drawn from, what was drawn is drawn again (`redraw`); when
     * the server refuses it, the copy and everything drawn from it are withdrawn.
     */
    function confirm() {
        if (workspace) return Promise.resolve(workspace);
        if (!confirming) {
            const attempt = confirmNow().finally(() => {
                if (confirming === attempt) confirming = undefined;
            });
            confirming = attempt;
        }
        return confirming;
    }
    async function confirmNow(): Promise<WorkspaceView> {
        const userId = currentUserId;
        if (!userId) throw new Error('Open Drive first.');
        const startedIn = session;
        const round = confirmations;
        // Asked before the server is, so its answer is kept only where no sign-out came between.
        const database = options.mirror?.database();
        database?.catch(() => {});
        let view: WorkspaceView;
        try {
            view = await server.workspace();
        } catch (error) {
            // Only this attempt's own: one a withdrawal voided may be followed by one that stood.
            if (session === startedIn && confirmations === round && accessRefused(error))
                await refused(userId, error);
            throw error;
        }
        const ended = () => {
            if (session !== startedIn) throw new Error('Unlock your account first.');
            if (confirmations !== round)
                throw new Error('This drive was withdrawn while it opened. Try again.');
        };
        ended();
        // An account's own workspace never changes: another one served in place of the one drawn is
        // a reset (another account's copy left here, or a server that misbehaves), never a
        // confirmation. Everything drawn is withdrawn, and the drive opens again from the server.
        const held = workspace ?? kept;
        if (held && view.workspaceId !== held.workspaceId) {
            const error = new Error('This isn’t the drive this browser kept. Opening it again.');
            await refused(userId, error);
            throw error;
        }
        if (!view.grant) {
            const error = new Error('This account has no workspace key yet. Finish account setup.');
            await refused(userId, error);
            throw error;
        }
        try {
            // Opened, so authenticated, also at a version the copy drawn from already opened: one
            // that opens to another key than the copy's, or not at all, or that is sealed for
            // another workspace than the one served, is refused (the worker).
            await worker('driveOpenWorkspace', {
                userId,
                workspaceId: view.workspaceId,
                grant: view.grant,
            });
        } catch (error) {
            if (session === startedIn && confirmations === round) await refused(userId, error);
            throw error;
        }
        let root = view.root;
        if (!root) {
            // Signed by the identity: the only part of opening that waits for it.
            await openIdentity();
            ended();
            const { from } = await server.allocateEpochs(view.workspaceId, 1);
            const { id, seed } = await newId('node', view.workspaceId);
            const { nodes } = await worker('driveCreateNodes', {
                workspaceId: view.workspaceId,
                nodes: [
                    {
                        id,
                        kind: 'folder',
                        parentId: view.workspaceId,
                        parentKeyEpoch: view.grant.workspaceKeyVersion,
                        keyEpoch: from,
                        metadata: { name: ROOT_NAME, mime: null, size: null, modified: null },
                    },
                ],
            });
            const result = await server.createRoot(view.workspaceId, {
                id,
                idSeed: seed,
                keyEpoch: from,
                parentKeyEpoch: view.grant.workspaceKeyVersion,
                keyEnvelope: nodes[0]!.keyEnvelope,
                metadataEnvelope: nodes[0]!.metadataEnvelope,
                metadataSignature: nodes[0]!.metadataSignature,
            });
            root = result.root;
        }
        ended();
        const confirmed = { ...view, root };
        const drawn = workspace ?? kept;
        workspace = confirmed;
        // Where the server's feed stood as it answered: writes wait until this catalogue has filed it.
        if (confirmed.workspaceId === catalogueWorkspace) owe(confirmed.changeSeq);
        kept = undefined;
        void database
            ?.then((at) => options.mirror?.keepWorkspace?.(userId, confirmed, at))
            .catch(() => {});
        if (drawn && !sameDrive(drawn, confirmed)) redraw(confirmed);
        return confirmed;
    }
    /*
     * The server refused this account the workspace (signed out, no longer its own) or serves it
     * without a grant: the copy kept here goes, and so does everything drawn from it, as a refused
     * feed withdraws the catalogue. The next open asks the server.
     */
    async function refused(userId: string, error: unknown) {
        // Whatever is waiting for a confirmation (`ready`) is refused with this one; and what was
        // asked of the drive drawn is never let through to whichever is confirmed next.
        confirmations++;
        const drawn = workspace ?? kept;
        workspace = undefined;
        kept = undefined;
        if (drawn) retired.add(drawn.workspaceId);
        const startedIn = session;
        await options.mirror?.forgetWorkspace?.(userId).catch(() => {});
        // Locked meanwhile: the drive open now, if any, is the next session's, and this is not its refusal.
        if (!drawn || session !== startedIn) return;
        opening = undefined;
        await withdraw(drawn.workspaceId, error);
        tellWorkspace({ error });
    }
    /* Whether the server's view draws as the copy did: the same drive, top folder and grant. */
    function sameDrive(drawn: WorkspaceView, served: WorkspaceView) {
        return (
            drawn.workspaceId === served.workspaceId &&
            drawn.root?.id === served.root?.id &&
            JSON.stringify(drawn.grant) === JSON.stringify(served.grant)
        );
    }
    /*
     * The server's view of the drive drawn isn't the device's copy (another grant version, or top
     * folder): what was drawn under the copy answers for nothing now. The catalogue is built again
     * from the device's rows, and the app is told, so it draws the server's (`subscribeWorkspace`).
     */
    function redraw(served: WorkspaceView) {
        // A later open answers with the server's, never the copy's again.
        const answer = opened(served, served.root!);
        opening = { attempt: Promise.resolve(answer), answer };
        const building = catalogueWorkspace === served.workspaceId;
        resetCatalogue({ phase: 'idle', pulled: 0, opened: 0, error: null });
        if (building) void buildCatalogue(served.workspaceId);
        tellWorkspace({ opened: answer });
    }
    type WorkspaceNews = { opened: OpenedDrive } | { error: unknown };
    const workspaceListeners = new Set<(news: WorkspaceNews) => void>();
    function tellWorkspace(news: WorkspaceNews) {
        for (const listener of workspaceListeners) listener(news);
    }
    /* Told when what `open` answered no longer stands: the server's workspace to draw instead, or its refusal. */
    function subscribeWorkspace(listener: (news: WorkspaceNews) => void) {
        workspaceListeners.add(listener);
        return () => {
            workspaceListeners.delete(listener);
        };
    }
    /*
     * What anything but drawing waits for: the identity, and for this account's own drive the
     * server's workspace confirmed and open in the worker this session, asked again while it isn't
     * (refused, out of reach). At once for a client never opened (a link visitor's).
     */
    async function ready(target?: string) {
        try {
            await readyNow(target);
            // Ready again, whichever of the drive and the identity came back last: rows whose checks
            // were refused meanwhile are checked now.
            settleStranded();
        } catch (error) {
            if (error instanceof Object) notReady.add(error);
            throw error;
        }
    }
    async function readyNow(target?: string) {
        const startedIn = session;
        const own = ownDrive;
        const drawn = (workspace ?? kept)?.workspaceId;
        await openIdentity();
        if (own && !workspace) await confirm();
        // Asked for before a lock: never sent for the next session, nor as a visitor's.
        if (session !== startedIn) throw new Error('Unlock your account first.');
        // Asked of the drive drawn then, or of one refused since: only that drive, as the server
        // confirmed it, never the one it answered with in its place.
        if (
            own &&
            target !== undefined &&
            (target === drawn || retired.has(target)) &&
            workspace?.workspaceId !== target
        )
            throw new Error('Your drive changed, so nothing was done. Try again.');
    }
    /*
     * The drive an operation on this account's own drive is for, as it starts: what it asks of the
     * worker or the server then waits for that very drive to be confirmed (`ready`), and is refused
     * if the server answers with another.
     */
    function ownDriveNow() {
        const own = (workspace ?? kept)?.workspaceId;
        if (!own) throw new Error('Open Drive first.');
        return own;
    }

    /*
     * The catalogue: the whole workspace opened in memory, built from the mirror.
     * Building is two passes that each resume: the feed is pulled from the
     * mirror's cursor a page at a time, each page committed with its cursor, and
     * then every row is opened parents-first from the mirror. A page the network
     * dropped is fetched again next time; a row the worker could not open renders
     * as unreadable, like anywhere else.
     */
    const FEED_PAGE = 500;
    const OPEN_BATCH = 400;
    /* A catch-up that kept finding the mirror elsewhere than its pull. */
    const MIRROR_MOVED = 'This is changing somewhere else. Try again.';
    const catalogue = new Catalogue();
    let catalogueWorkspace: string | null = null;
    let catalogueState: CatalogueState = { phase: 'idle', pulled: 0, opened: 0, error: null };
    const catalogueListeners = new Set<(state: CatalogueState) => void>();
    let building: Promise<void> | undefined;
    let feedChain: Promise<unknown> = Promise.resolve();
    let ingesting: Promise<unknown> = Promise.resolve();
    /* The newest catch-up asked for, until it starts (`ingest`). */
    let nextIngest: {
        workspaceId: string;
        startedIn: number;
        refile: boolean;
        work: Promise<CatchUp>;
    } | null = null;
    /*
     * The last change this tab's catalogue holds. The mirror's cursor is the device's, shared
     * by every tab, so it says only what reached the disk: a change another tab pulled is
     * past it, and this catalogue would never hear of it from the mirror's cursor alone.
     */
    let catalogueCursor = 0;
    /*
     * Rows the mirror held that the catalogue could not place when it was last filed from it: what
     * was inside a folder deleted forever, or what waits for a folder on a later page, where
     * another tab's pull had got only partway. When one of them, or the folder it waits for, comes
     * through the feed, what is below it did not change and does not come with it: the catalogue
     * is filed again from the mirror, which kept it.
     */
    let heldBack = new Set<string>();
    let rebuiltOnce = false;
    /* Bumped by close(): work started before a lock must not touch the catalogue after it. */
    let generation = 0;

    function setCatalogueState(patch: Partial<CatalogueState>) {
        catalogueState = { ...catalogueState, ...patch };
        for (const listener of catalogueListeners) listener(catalogueState);
    }
    function subscribeCatalogue(listener: (state: CatalogueState) => void) {
        catalogueListeners.add(listener);
        return () => {
            catalogueListeners.delete(listener);
        };
    }

    /*
     * Pulls the feed until the head, committing each page to the mirror; returns what arrived
     * and the cursor it reached. It starts at the mirror's cursor, or earlier at `from` (where
     * a catalogue stands that another tab's pull left behind); the mirror keeps only what is
     * past its own cursor, and refuses a page from past it (another tab cleared it meanwhile),
     * after which the pull goes on from the mirror's cursor or its own, whichever is earlier:
     * the clearing tab may have pulled past this one's start by then, and this catalogue still
     * needs what lies in between.
     *
     * A start so old the server dropped tombstones since (`resync`, said of the first page)
     * means deletions went by unnamed: when the start was this tab's own, the mirror may still
     * be current and is asked from its own cursor; when the mirror is stale too, it starts over
     * from nothing. Either way, and whenever the pull for a catalogue starts from nothing (the
     * mirror was cleared), `refile` tells the catalogue to refile from the mirror's rows.
     *
     * A close() in between stops it before the next write: signing out clears the mirror, and
     * a pull still on its way must not write the tree back. Where another tab signed out and this
     * one hasn't heard, the write is refused and the pull fails (TreeMirror.apply).
     */
    /* The first page of a pull from nothing and the next, on its way, while that pull goes on (`newestFiles`). */
    let firstPages: { of: number; page: ChangeFeed; next: Promise<ChangeFeed> } | null = null;
    /* The mirror's database the last pull wrote to. */
    let pulledInto: DatabaseId | undefined;
    /* What the workspace's own feed last said of it; unset until it did. */
    let keptWaiting: boolean | undefined;
    function saidKept(workspaceId: string, page: ChangeFeed) {
        keptWaiting = page.kept;
        // Absent from a server from before it, and 0 from one that says no head: nothing to go by.
        if (page.kept !== undefined && page.head)
            options.onKept?.(workspaceId, {
                waiting: page.kept || page.replaced === true,
                replaced: page.replaced === true,
                head: page.head,
            });
    }
    function pullFeed(workspaceId: string, from?: number) {
        const mirror = options.mirror!;
        const startedIn = generation;
        /*
         * Listen at once, believe in order. What an answer says of the server (its head, the changes of
         * others, a refusal) counts as it arrives, whether or not its page is ever filed; its rows and
         * its cursor wait for the page before it to be written.
         */
        const ask = async (since: number) => {
            const page = await api.changes(workspaceId, since, FEED_PAGE);
            if (generation !== startedIn) return page;
            saidKept(workspaceId, page);
            // Where the server stands, as each page says it: writes wait from the first page, before
            // the next is awaited or this one reaches the mirror, until it is filed.
            owe(newsOf(page));
            heardChanges(workspaceId, page.changes);
            return page;
        };
        // The next page's refusal, once what the device holds is withdrawn: it ends the pull, whatever
        // became of the page before. One that comes after the pull has ended withdraws all the same.
        let refused: Promise<never> | null = null;
        let refuse!: (error: unknown) => void;
        const refusal = new Promise<never>((_, reject) => (refuse = reject));
        const askAhead = (since: number) => {
            const page = ask(since);
            page.catch((error: unknown) => {
                if (!accessRefused(error)) return;
                if (generation !== startedIn || catalogueWorkspace !== workspaceId) return;
                refused = refusal;
                void withdraw(workspaceId, error).finally(() => refuse(error));
            });
            return page;
        };
        const work = feedChain.then(async () => {
            const arrived: NodeChange[] = [];
            let refile = false;
            if (generation !== startedIn) return { arrived, cursor: 0, refile };
            // Asked now and again as the head is written: a check that failed in between is heard.
            const confirming = options.confirms?.() === true;
            // The one mirror this whole pull is for: deleted meanwhile, the pull ends there.
            const database = await mirror.database();
            pulledInto = database;
            let mirrored = await mirror.cursor(workspaceId);
            // Another tab's pull put the device's copy past what this catalogue filed: what it
            // brought may re-key what this tab's worker holds, so writes wait until it is filed.
            owe(mirrored);
            let cursor = from === undefined ? mirrored : Math.min(from, mirrored);
            // A fill from nothing holds no older deletion: a resync said partway through it names
            // nothing it lacks (the first page's head bounds what it fetches), and is let be.
            let fromNothing = cursor === 0;
            // The first page's head, for a fill from nothing: deletions dropped up to there were
            // never its to file; one dropped past it (while it filled) was, and starts it over.
            let firstHead: number | null = null;
            // From nothing, a pull names no deletion: a catalogue that stood anywhere refiles.
            if (cursor === 0 && from) refile = true;
            // The page after the one being written, asked for meanwhile: one, never more. Nothing of it
            // is filed until the pull stands where it was asked from, which only the write brings
            // about; a pull that goes on from elsewhere, or ends, never files it.
            let ahead: { from: number; page: Promise<ChangeFeed> } | null = null;
            for (;;) {
                const page: ChangeFeed = await (ahead?.from === cursor ? ahead.page : ask(cursor));
                ahead = null;
                if (generation !== startedIn) break;
                // Deletions went by unnamed, on whichever page of an incremental pull it is said:
                // the mirror may still be current when this pull started from behind it, else it
                // starts over from nothing.
                if (fromNothing) firstHead ??= page.head ?? null;
                const missed =
                    !fromNothing || (firstHead !== null && (page.droppedThrough ?? 0) > firstHead);
                if (page.resync && cursor > 0 && missed) {
                    refile = true;
                    arrived.length = 0;
                    if (cursor < mirrored) cursor = mirrored;
                    else {
                        await mirror.clear(workspaceId);
                        cursor = mirrored = 0;
                        fromNothing = true;
                        firstHead = null;
                    }
                    continue;
                }
                for (const change of page.changes)
                    if (change.kind === 'node') remember([change.node]);
                if (page.hasMore)
                    ahead = { from: page.nextCursor, page: askAhead(page.nextCursor) };
                if (cursor === 0 && ahead) firstPages = { of: startedIn, page, next: ahead.page };
                const written = await mirror.apply(
                    workspaceId,
                    cursor,
                    page.changes,
                    page.nextCursor,
                    database,
                    !page.hasMore && confirming && options.confirms?.() === true,
                );
                if (generation !== startedIn) break;
                if (!written) {
                    cursor = Math.min(cursor, await mirror.cursor(workspaceId));
                    if (cursor === 0 && from) refile = true;
                    continue;
                }
                arrived.push(...page.changes);
                cursor = page.nextCursor;
                // A poll that brought nothing redraws nothing.
                if (page.changes.length)
                    setCatalogueState({ pulled: catalogueState.pulled + page.changes.length });
                if (!page.hasMore) break;
            }
            return { arrived, cursor, refile };
        });
        feedChain = work.catch(() => {});
        const ended = work.then(
            (pulled) => refused ?? pulled,
            (error: unknown) => refused ?? Promise.reject(error),
        );
        return Promise.race([ended, refusal]);
    }

    /*
     * What a device that holds nothing yet can show of a space before its whole feed is in (photos.ts):
     * the files its newest changes name, with their folder and the ids of all above, none of them in the Trash.
     * Opened and checked as a listing's rows are, and filed nowhere: the feed brings them again, in order.
     * `early`: whether it still is, asked before each step: no more once that pull has ended, or a lock.
     * Null where it isn't, or there is nothing to be early for.
     */
    async function newestFiles(workspaceId: string, wanted: () => boolean) {
        const startedIn = generation;
        const pulling = firstPages;
        if (pulling?.of !== startedIn || catalogueWorkspace !== workspaceId) return null;
        const { page: first, next } = pulling;
        if (!first.head) return null;
        const early = () => wanted() && generation === startedIn && firstPages === pulling;
        const since = first.head - FEED_PAGE;
        let newest: ChangeFeed;
        try {
            // The pull's own next page, where that is the last: it is on its way already.
            newest = await (since <= first.nextCursor
                ? next
                : api.changes(workspaceId, since, FEED_PAGE));
        } catch (error) {
            // Refused, as a page of the pull may be: what this device holds of it is withdrawn.
            if (
                accessRefused(error) &&
                generation === startedIn &&
                catalogueWorkspace === workspaceId
            )
                await withdraw(workspaceId, error);
            throw error;
        }
        if (!early()) return null;
        const rows = new Map<string, NodeView>();
        for (const change of [...first.changes, ...newest.changes])
            if (change.kind === 'node') rows.set(change.node.id, change.node);
        const files = newest.changes.flatMap((change) =>
            change.kind === 'node' && change.node.kind === 'file' && change.node.currentVersion
                ? [change.node]
                : [],
        );
        // A folder made between those two pages is in neither: the two that hold most are asked for.
        const unknown = new Map<string, number>();
        for (const { parentId } of files) {
            let at = parentId;
            // The pages are of two moments: a folder moved between them may stand in one of its own.
            const passed = new Set<string>();
            for (let row = at && rows.get(at); row; row = at && rows.get(at)) {
                passed.add(row.id);
                at = row.parentId;
                if (at && passed.has(at)) at = null;
            }
            if (at) unknown.set(at, (unknown.get(at) ?? 0) + 1);
        }
        const most = [...unknown].sort(([, a], [, b]) => b - a).slice(0, 2);
        const found = await Promise.allSettled(
            most.map(([folderId]) => api.children(workspaceId, folderId)),
        );
        if (!early()) return null;
        for (const listing of found) {
            if (listing.status === 'rejected') continue;
            for (const row of [...listing.value.ancestors, listing.value.folder])
                if (!rows.has(row.id)) rows.set(row.id, row);
        }
        const above = new Map<string, string[]>();
        const { ordered } = parentsFirst([...rows.values()]);
        for (const { id, parentId, trashedAt } of ordered) {
            const over = parentId === null ? [] : above.get(parentId);
            if (over && !trashedAt) above.set(id, parentId === null ? [] : [parentId, ...over]);
        }
        const shown = new Set(files.map(({ id }) => id).filter((id) => above.has(id)));
        const needed = new Set([...shown].flatMap((id) => [id, ...above.get(id)!]));
        const opened = await decorate(ordered.filter(({ id }) => needed.has(id)));
        const byId = new Map(opened.map((node) => [node.id, node]));
        const newestOpen = opened.flatMap((node) =>
            shown.has(node.id) && node.openError === null
                ? [{ node, folder: byId.get(node.parentId!), above: above.get(node.id)! }]
                : [],
        );
        return early() ? { files: newestOpen, early } : null;
    }

    function holdBack(rows: NodeView[]) {
        heldBack = new Set(rows.flatMap((row) => (row.parentId ? [row.id, row.parentId] : row.id)));
    }

    /*
     * Opens rows in batches, parents first, and files them, checked; keys stay in the worker. What
     * the feed brings once the tree stands: a row already shown is never put back to a check still
     * to run, which would hold it back from every action again.
     */
    async function fileRows(rows: NodeView[], startedIn: number) {
        for (let index = 0; index < rows.length; index += OPEN_BATCH) {
            const opened = await openCurrent(rows.slice(index, index + OPEN_BATCH));
            if (generation !== startedIn) return;
            for (const node of opened) catalogue.upsert(node);
            setCatalogueState({ opened: catalogueState.opened + opened.length });
        }
    }

    /*
     * What the screen shows, so a build opens it ahead of the rest (docs/fast-open-design.md, rules
     * 2 and 8): a folder (the folders above it, then its children), Home's Recent (`limit` rows), or
     * the photos on screen (`items`, each with the folders above it).
     * The latest call wins; a folder this device doesn't hold changes nothing.
     */
    type Want = { folder: string } | { recent: number } | { items: readonly string[] } | null;
    let wanted: Want = null;
    function want(target: Want) {
        wanted = target;
    }
    /*
     * The rows of the device's copy a build has still to open: parents first, the background
     * pass's order, with `todo` what is left and, per folder, how many of its children are.
     * Null outside a build.
     */
    type Plan = {
        rows: NodeView[];
        byId: Map<string, NodeView>;
        children: Map<string, NodeView[]>;
        todo: Set<string>;
        todoIn: Map<string, number>;
        next: number;
        /* What Recent needs opened for each limit asked (`recentWanted`), parents first. */
        recent: Map<number, NodeView[]>;
    };
    let plan: Plan | null = null;
    /*
     * Folders whose listing the device has answered during this build, and whether Recent has:
     * they go on answering while a refile reopens what the feed changed, rather than drop back
     * to the server's answer for a moment.
     */
    const answered = new Set<string>();
    /* The most rows Recent has answered for during this build. */
    let recentAnswered = 0;
    /* Rows of the device's copy whose folder it doesn't hold: a pull that broke off, or a missed page. */
    let orphaned = 0;
    /*
     * Whether the catalogue holds the whole tree as the mirror stood at `catalogueCursor`: built,
     * or opened from the device when the pull after it failed. The feed then brings it up to date.
     */
    let standing = false;
    function planFrom(rows: NodeView[], open: (row: NodeView) => boolean): Plan {
        const byId = new Map<string, NodeView>();
        const children = new Map<string, NodeView[]>();
        const todo = new Set<string>();
        const todoIn = new Map<string, number>();
        for (const row of rows) {
            byId.set(row.id, row);
            if (row.parentId !== null) {
                const siblings = children.get(row.parentId) ?? [];
                siblings.push(row);
                children.set(row.parentId, siblings);
            }
            if (!open(row)) continue;
            todo.add(row.id);
            if (row.parentId !== null)
                todoIn.set(row.parentId, (todoIn.get(row.parentId) ?? 0) + 1);
        }
        return { rows, byId, children, todo, todoIn, next: 0, recent: new Map() };
    }
    function recentRows(current: Plan, limit: number) {
        let rows = current.recent.get(limit);
        if (!rows) {
            const ids = recentWanted(current.rows, limit);
            rows = current.rows.filter((row) => ids.has(row.id));
            current.recent.set(limit, rows);
        }
        return rows;
    }
    /* What the screen wants of the plan, parents first: those of it still to open go first. */
    function wantedRows(current: Plan): NodeView[] {
        if (!wanted) return [];
        if ('recent' in wanted) return recentRows(current, wanted.recent);
        const chainTo = (id: string) => {
            const chain: NodeView[] = [];
            for (
                let row = current.byId.get(id);
                row && !chain.includes(row);
                row = row.parentId === null ? undefined : current.byId.get(row.parentId)
            )
                chain.unshift(row);
            return chain;
        };
        if ('items' in wanted) return [...new Set(wanted.items.flatMap(chainTo))];
        return [...chainTo(wanted.folder), ...(current.children.get(wanted.folder) ?? [])];
    }
    /* The next rows to open: what is wanted, alone, while any of it is left; else the next in order. */
    function nextBatch(current: Plan) {
        const batch: NodeView[] = [];
        for (const row of wantedRows(current)) {
            if (batch.length >= OPEN_BATCH) break;
            if (current.todo.has(row.id)) batch.push(row);
        }
        if (batch.length) return batch;
        const taken = new Set<string>();
        while (batch.length < OPEN_BATCH && current.next < current.rows.length) {
            const row = current.rows[current.next++]!;
            if (current.todo.has(row.id) && !taken.has(row.id)) {
                taken.add(row.id);
                batch.push(row);
            }
        }
        return batch;
    }
    /*
     * Whether the device holds a folder's listing: the folder and every folder above it open and
     * none of them trashed (the server lists nothing in the trash), and during a build its
     * children open too.
     */
    function answers(folderId: string) {
        let node = catalogue.get(folderId);
        if (!node) return false;
        for (;;) {
            if (node.trashedAt) return false;
            if (node.parentId === null) break;
            const parent = catalogue.get(node.parentId);
            if (!parent) return false;
            node = parent;
        }
        if (catalogueState.phase === 'ready' || answered.has(folderId)) return true;
        if (!plan || plan.todoIn.has(folderId)) return false;
        answered.add(folderId);
        return true;
    }
    /* Whether Recent can answer for `limit` rows from what is open: every row it could reach is. */
    function recentAnswers(limit: number) {
        if (recentAnswered >= limit) return true;
        if (!plan || !recentRows(plan, limit).every((row) => !plan!.todo.has(row.id))) return false;
        recentAnswered = limit;
        return true;
    }

    /*
     * Opens the plan's rows a batch at a time, what is wanted first, while the feed is pulled
     * (`pull`): when the pull lands, what it brought is taken in from the mirror (`refileFrom`)
     * before the next batch. Throws the pull's failure once every row the device held is open.
     * Each pull's pages raise what is owed as they come (`owe`); once what it brought is filed, the
     * failures and resyncs owed when it started are cleared (`caughtUp`); a pull that fails or whose
     * refile gives up leaves writes behind. A rebuild lets writes through once every row is open again.
     *
     * The rows are open long before the last of their checks is in. What a poll hears meanwhile is taken
     * in at once (`draining`), its rows checked after those that wait already: a save or a new folder
     * would otherwise wait for every check, and be refused for it.
     */
    async function openPlanned(
        workspaceId: string,
        startedIn: number,
        pull: ReturnType<typeof pullFeed> | undefined,
        rebuild: boolean,
        /* A rebuild's pull that is in already. */
        pulledFirst: CatchUpStart | null,
    ): Promise<void> {
        // A rebuild's pulls let writes go only once every row is open again (`buildCatalogue`).
        let deferred = pulledFirst;
        type Pulled = Awaited<ReturnType<typeof pullFeed>>;
        // The pull on its way, and how it ended once it has.
        const feed: {
            settled: Promise<void> | null;
            outcome: { pulled: Pulled; from: CatchUpStart } | { error: unknown } | null;
        } = { settled: null, outcome: null };
        let failure: { error: unknown } | null = null;
        // The rows' checks, each batch's running while the next opens: the tree is whole once they are in.
        const checks: Promise<void>[] = [];
        // A pull just started (`refile`: again through the mirror, whose rows are filed whatever it
        // brought), and the failures and resyncs it answers for.
        const follow = (work: Promise<Pulled>, refile = false) => {
            const from = startCatchUp();
            feed.settled = work.then(
                (pulled) =>
                    void (feed.outcome = {
                        pulled: { ...pulled, refile: pulled.refile || refile },
                        from,
                    }),
                (error: unknown) => void (feed.outcome = { error }),
            );
        };
        if (pull) follow(pull);
        for (let attempt = 0; ;) {
            if (generation !== startedIn) return;
            // News a poll heard meanwhile: pulled now, and the rows shown wait for it.
            if (heardDuringBuild && !feed.settled && !feed.outcome) {
                heardDuringBuild = false;
                const refile = resyncHeard;
                resyncHeard = false;
                attempt = 0;
                follow(pullFeed(workspaceId, catalogueCursor), refile);
            }
            const done = feed.outcome;
            if (done) {
                feed.outcome = null;
                feed.settled = null;
                if ('error' in done) {
                    // Refused (no longer a member, the folder retired, signed out): nothing more
                    // of the device's copy is shown (the build's failure withdraws it).
                    if (accessRefused(done.error)) throw done.error;
                    // The pages it committed before it broke off are in the mirror, deletions and
                    // all: what the device shows stands where the mirror does.
                    // Writes stay behind until a later pull is filed.
                    failure = done;
                    failed();
                    const committed = { arrived: [], cursor: catalogueCursor, refile: true };
                    await refileFrom(workspaceId, committed, startedIn, false);
                    continue;
                }
                const resume = await refileFrom(workspaceId, done.pulled, startedIn, true);
                if (generation !== startedIn) return;
                if (resume !== null) {
                    // The mirror stood elsewhere than the pull (another tab's pull, or its
                    // clearing): pulled again from where the mirror is, a few times at most.
                    // Then nothing of it was filed, and as after a pull that failed, the rows
                    // shown stay unsettled and writes behind until the feed's next news is in.
                    if (attempt++ < 2) follow(pullFeed(workspaceId, resume), true);
                    else {
                        failed();
                        // The tree is the server's as of an earlier pull: whole, and behind it until
                        // the next poll, as after a catch-up that gives up (`ingest`).
                        if (shownAtHead) refileOwed = true;
                        else failure = { error: new Error(MIRROR_MOVED) };
                    }
                    continue;
                }
                // An earlier pull's failure is behind this one, which is in.
                failure = null;
                if (rebuild) deferred = done.from;
                else {
                    buildPending = false;
                    caughtUp(done.from, done.pulled.refile);
                }
                // Not past news a poll heard meanwhile: the head waits for that pull too.
                if (!heardDuringBuild) reachHead();
                continue;
            }
            const ongoing = plan!;
            const batch = nextBatch(ongoing);
            if (!batch.length) {
                if (feed.settled) {
                    await feed.settled;
                    continue;
                }
                // Every row is open again as the feed has it: writes needn't wait for the checks.
                if (deferred && !failure) {
                    buildPending = false;
                    caughtUp(deferred, true);
                    deferred = null;
                }
                const heard = new Promise<void>((resolve) => (draining = resolve));
                const wake = draining;
                await Promise.race([Promise.all(checks), heard]);
                if (draining === wake) draining = null;
                if (heardDuringBuild) continue;
                if (failure) throw failure.error;
                return;
            }
            const opened = await openCurrent(batch, true);
            if (generation !== startedIn) return;
            // Refused while the batch opened: nothing of it is shown.
            const meanwhile = feed.outcome as { error: unknown } | { pulled: Pulled } | null;
            if (meanwhile && 'error' in meanwhile && accessRefused(meanwhile.error))
                throw meanwhile.error;
            for (const node of opened) catalogue.upsert(node);
            checks.push(settleVerdicts(opened, startedIn));
            for (const row of batch) {
                if (!ongoing.todo.delete(row.id) || row.parentId === null) continue;
                const left = ongoing.todoIn.get(row.parentId)! - 1;
                if (left) ongoing.todoIn.set(row.parentId, left);
                else ongoing.todoIn.delete(row.parentId);
            }
            // Opened as it now is, unless a refile meanwhile planned it again: then the record
            // just opened is already old, and it waits to reopen like any row a pull changed.
            for (const row of batch)
                if (plan?.todo.has(row.id)) reopening.add(row.id);
                else reopening.delete(row.id);
            wakeAtHead();
            setCatalogueState({ opened: catalogueState.opened + opened.length });
        }
    }

    /* What a pull changed, parents first; null when it takes the mirror's rows to say what is left, and where. */
    function placed(arrived: NodeChange[]) {
        const rows = arrived.flatMap((change) => (change.kind === 'node' ? [change.node] : []));
        if (rows.length < arrived.length || rows.some((row) => heldBack.has(row.id))) return null;
        const here = new Set(rows.map((row) => row.id));
        const known = (id: string) => here.has(id) || Boolean(catalogue.get(id));
        return rows.every((row) => row.parentId === null || known(row.parentId))
            ? parentsBefore(rows)
            : null;
    }
    /*
     * What a pull during the build brought, taken in from the mirror, as `ingestNow` refiles: what
     * is gone leaves at once, and so does a row moved or trashed since (it comes back where it
     * now stands when it opens); what changed or is new joins the plan, and a row shown that the
     * pull changed waits to reopen (`reopening`). `throughPull`: filed only from a mirror that
     * stands exactly where the pull ended; otherwise nothing is filed and the cursor to pull again
     * from is answered: the mirror's when it is ahead (another tab's pull, maybe partway, whose
     * next page may hold what its last one waits on), the catalogue's when it is behind (another
     * tab cleared it). Without it (a pull that broke off), whatever the mirror holds past the
     * catalogue is filed. Null once filed, or when there was nothing to file.
     *
     * With every row open as the server had it, news that names all it changed (`placed`) is taken in by
     * itself, as once the tree stands: writes wait for it, and the whole copy may be 50,000 rows to read again.
     */
    async function refileFrom(
        workspaceId: string,
        { arrived, cursor, refile }: Awaited<ReturnType<typeof pullFeed>>,
        startedIn: number,
        throughPull: boolean,
    ): Promise<number | null> {
        if (!arrived.length && !refile) {
            filedThrough(Math.max(catalogueCursor, cursor));
            return null;
        }
        const reopens = (row: NodeView) => {
            const held = catalogue.get(row.id);
            return !held || held.changeSeq !== row.changeSeq || held.openError !== null;
        };
        const makesWay = (node: DriveNode, row: NodeView) => {
            if (row.changeSeq === node.changeSeq) return false;
            // Drawn as it was: written against only once it has opened again as it now is.
            reopening.add(node.id);
            if (row.parentId === node.parentId && !row.trashedAt) return false;
            return catalogue.remove(node.id);
        };
        const whole = shownAtHead && plan?.todo.size === 0;
        const named = whole && throughPull && !refile ? placed(arrived) : null;
        if (named) {
            let removed = false;
            for (const row of named) {
                const node = catalogue.get(row.id);
                if (node) removed = makesWay(node, row) || removed;
            }
            plan = planFrom(named, reopens);
            waitForStaleKeys(plan);
            filedThrough(Math.max(catalogueCursor, cursor));
            if (removed) setCatalogueState({});
            return null;
        }
        const snapshot = await options.mirror!.snapshot(workspaceId);
        if (generation !== startedIn) return null;
        // A part of the tree: what is missing from it is not gone.
        if (snapshot.cursor < cursor) return throughPull ? catalogueCursor : null;
        if (throughPull && snapshot.cursor > cursor) return snapshot.cursor;
        const { ordered, hidden, orphans } = parentsFirst(snapshot.rows, snapshot.purged);
        const now = new Map(ordered.map((row) => [row.id, row]));
        let removed = false;
        for (const node of catalogue.values()) {
            const row = now.get(node.id);
            removed = (row ? makesWay(node, row) : catalogue.remove(node.id)) || removed;
        }
        plan = planFrom(ordered, reopens);
        // A row purged, or no longer changed, waits for nothing.
        pruneReopening(plan.todo);
        waitForStaleKeys(plan);
        heardRows(workspaceId, ordered);
        filedThrough(snapshot.cursor);
        holdBack([...hidden, ...orphans]);
        orphaned = orphans.length;
        if (removed) setCatalogueState({});
        return null;
    }

    /*
     * Builds the catalogue. A device that holds the tree opens it first, what the screen wants
     * ahead of the rest, while the feed is pulled; what the pull brings is taken in as it lands
     * (docs/fast-open-design.md, rule 1). A first open, with nothing held, pulls the tree and then
     * opens it.
     */
    /*
     * Every answer the catalogue gives, and the device's copy it came from, taken back: the
     * server refused this account the workspace (no longer a member, the folder retired, signed
     * out). Kept on disk, the copy would be shown again at the next load before the server is
     * asked. It is pulled again from nothing when access comes back.
     */
    function withdraw(workspaceId: string, error: unknown) {
        const work = withdrawNow(workspaceId, error);
        // A build asked for meanwhile (Search's Try again) starts once the copy is gone, from
        // nothing: never again from the refused copy (`buildCatalogue`).
        withdrawing = work.finally(() => {
            if (withdrawing === settled) withdrawing = null;
        });
        const settled = withdrawing;
        return work;
    }
    async function withdrawNow(workspaceId: string, error: unknown) {
        const pulling = feedChain;
        withdrawn = true;
        // This account's own drive: neither its confirmation nor one on its way stands any more.
        if (ownDrive && (workspace ?? kept)?.workspaceId === workspaceId) {
            retired.add(workspaceId);
            confirmations++;
            workspace = undefined;
            kept = undefined;
            confirming = undefined;
            // Nor does the next open answer with it: the app is told, and opens it from the server.
            opening = undefined;
            tellWorkspace({ error });
        }
        resetCatalogue({
            phase: 'failed',
            error: error instanceof Error ? error.message : 'Please try again.',
        });
        // Nor is the workspace drawn from the copy kept here again (`savedWorkspace`), when the copy
        // is of this one: not another the server has answered with since (`redraw`).
        const userId = currentUserId;
        const saved = userId
            ? await options.mirror?.savedWorkspace?.(userId).catch(() => null)
            : null;
        if (userId && saved?.workspaceId === workspaceId)
            await options.mirror?.forgetWorkspace?.(userId).catch(() => {});
        // Cleared once a pull on its way has stopped, so none of it is written back after.
        await pulling;
        await options.mirror?.clear(workspaceId).catch(() => {});
    }
    /* Every answer of the catalogue taken back; every pull, batch and poll under way stops where it is, as a lock stops them. */
    function resetCatalogue(state: Partial<CatalogueState>) {
        generation++;
        shownAtHead = false;
        reopening.clear();
        // Taken back: behind until a build's pull is filed again.
        buildPending = true;
        building = undefined;
        catalogue.clearNodes();
        plan = null;
        standing = false;
        answered.clear();
        recentAnswered = 0;
        setCatalogueState(state);
    }

    /* The server refused this account the workspace: nothing builds it again until a page asks. */
    let withdrawn = false;
    /* A withdrawal still clearing the device's copy: a build waits for it. */
    let withdrawing: Promise<void> | null = null;
    /* A poll's news that came while a build ran: taken in before the build says it is ready. */
    let heardDuringBuild = false;
    /* The tree is open and its last checks are awaited: called with such news, for the build to take it in. */
    let draining: (() => void) | null = null;
    /* That news was a `resync`: the pull that takes it in refiles from the mirror. */
    let resyncHeard = false;
    /*
     * Whether this build's rows are shown as the server's: false from a build's start until a pull
     * of it is filed, then true until the next build, a refusal or a lock. Only for what is shown
     * (`rowSettled`): a row once settled stays settled, so a poll that fails or a catch-up that
     * gives up changes nothing on screen, and only what the feed says changed or removed a row
     * moves it (rule 9's first draw). Writes go by `writeRefusal`.
     */
    let shownAtHead = false;
    function reachHead() {
        shownAtHead = true;
        setCatalogueState({});
    }
    /*
     * Whether a row the catalogue shows may be acted on: a pull is filed, the row isn't waiting to
     * open again for a change the pull brought (its old record still shown), and its check is in
     * (never PENDING: what is signed, shared or copied from a row goes by its verdict).
     */
    function rowSettled(nodeId: string) {
        return (
            shownAtHead && !plan?.todo.has(nodeId) && catalogue.get(nodeId)?.integrity !== PENDING
        );
    }

    /*
     * Rule 9's write gate, as Android's requireAtHead (docs/fast-open-design.md). Once this client
     * has drawn rows from the device's copy, or filed its catalogue's first pull (`gating`), a write
     * to its workspace goes only while its feed is at the server's head with what it brought filed,
     * and is refused at once otherwise: nothing waits inside an operation (write-gate.ts).
     *
     * At the head compares change numbers: every one up to the newest this client has heard of
     * (`owedThrough`) is filed here, or is this session's own (`knownThrough`). Besides, no build is
     * pending (from its start until its pull is filed, or for a rebuild until every row has opened
     * again); no failure is owed (a poll, pull, refile or retry that failed or gave up: cleared by a
     * catch-up filed that started after it); no resync is owed (cleared by a refile filed that
     * started after it); and no drawn row waits to reopen after a pull changed it (`reopening`: the
     * worker holds its old key until it does).
     */
    let gating = false;
    /* A catch-up failed or gave up: the next one refiles from the mirror, whatever it pulls. */
    let refileOwed = false;
    let owedThrough = 0;
    let buildPending = false;
    let failSeq = 0;
    let clearedFail = 0;
    let resyncSeq = 0;
    let clearedResync = 0;
    const reopening = new Set<string>();
    /*
     * What this session did itself, per workspace, as the gate learns it from the server's answers;
     * forgotten at a lock.
     *
     * `seqs`: the numbers of its own changes past what is filed. The server takes one for each item a
     * write changes, under the workspace's lock, and none for a write that changes none, and a reply
     * names those it took. So a run of them from what is filed here holds nothing anyone else did (a
     * hole is another's change, or an answer not in yet), and this session's own writes, however many
     * at once, never leave it behind.
     *
     * `made`: the items it made (new folders, copies, uploads' new files), each with how many of the
     * changes the feed named of it are none of its own (`others`, by number, until a late answer
     * explains one). No copy on the device ever drew them, so a save run's clean-up may remove them
     * while behind, as long as there are none.
     *
     * `uploads`: the uploads it began, which it may complete while behind.
     */
    type Own = {
        seqs: Set<number>;
        made: Map<string, number>;
        others: Map<number, string>;
        uploads: Set<string>;
        /* Filed here: numbers up to it were heard, and are judged no more. */
        filed: number;
    };
    const own = new Map<string, Own>();
    function ownIn(workspaceId: string) {
        let here = own.get(workspaceId);
        if (!here) {
            here = {
                seqs: new Set(),
                made: new Map(),
                others: new Map(),
                uploads: new Set(),
                filed: 0,
            };
            own.set(workspaceId, here);
        }
        return here;
    }
    /* Everything up to `cursor` is filed: this session's own numbers up to it are done with. */
    function filedThrough(cursor: number) {
        catalogueCursor = cursor;
        const here = own.get(catalogueWorkspace ?? '');
        if (!here) return;
        here.filed = Math.max(here.filed, cursor);
        for (const seq of here.seqs) if (seq <= here.filed) here.seqs.delete(seq);
    }
    /* The last change number up to which everything is filed here or is this session's own. */
    function knownThrough() {
        const seqs = own.get(catalogueWorkspace ?? '')?.seqs;
        let at = catalogueCursor;
        while (seqs?.has(at + 1)) at++;
        return at;
    }
    /* The server holds changes up to `seq`, heard of before they are filed. */
    function owe(seq: number) {
        if (seq > owedThrough) owedThrough = seq;
    }
    /* Where the server stands, as a page says it: its head, else the newest change it brings. */
    function newsOf(page: Pick<ChangeFeed, 'changes' | 'resync' | 'head'>) {
        let newest = page.head ?? 0;
        for (const change of page.changes) newest = Math.max(newest, change.changeSeq);
        return newest;
    }
    /* A poll, pull, refile or retry that failed or gave up: behind until a later catch-up is filed. */
    function failed() {
        failSeq++;
    }
    type CatchUpStart = { fail: number; resync: number };
    /* What a catch-up starting now answers for, once filed (`caughtUp`). */
    function startCatchUp(): CatchUpStart {
        return { fail: failSeq, resync: resyncSeq };
    }
    /* A catch-up that started at `from` filed what it pulled (`refiled`: from the mirror's rows). */
    function caughtUp(from: { fail: number; resync: number }, refiled: boolean) {
        clearedFail = Math.max(clearedFail, from.fail);
        if (refiled) clearedResync = Math.max(clearedResync, from.resync);
        wakeAtHead();
    }
    function atHeadNow() {
        return settledNow() && keyChanges === 0;
    }
    /* At the head but for a key change in flight. */
    function settledNow() {
        return (
            !buildPending &&
            clearedFail >= failSeq &&
            clearedResync >= resyncSeq &&
            knownThrough() >= owedThrough &&
            reopening.size === 0
        );
    }
    /*
     * Key-changing writes in flight (a rotation's batches): from the first part sent until the
     * worker's keys are committed or dropped and the feed filed, no other write to the place goes,
     * since one would seal under the key the rotation is replacing. The batch's own later parts go,
     * whatever is heard meanwhile (`sendingRotation`, set for the synchronous call only): they were
     * sealed with the first, at the head, and the server refuses any node changed since.
     */
    let keyChanges = 0;
    let sendingRotation = false;
    /* Why a write to `workspaceId` may not go now, or null (write-gate.ts `WriteGateSource`). */
    function writeRefusal(workspaceId: string, naming: Naming = null) {
        if (!gating || workspaceId !== catalogueWorkspace) return null;
        if (atHeadNow() || sendingRotation) return null;
        const here = own.get(workspaceId);
        if (here && naming && 'upload' in naming && here.uploads.has(naming.upload)) return null;
        if (here && naming && 'items' in naming && naming.items.length)
            if (naming.items.every((id) => here.made.get(id) === 0)) return null;
        // At the head, and held back by a key change of this tab's alone.
        if (settledNow()) return KEY_CHANGE_PENDING;
        // Another device is blamed only for what was heard of it, never for a feed out of reach.
        if (clearedFail < failSeq) return NOT_CAUGHT_UP;
        return buildPending ? STILL_CATCHING_UP : ROW_UNSETTLED;
    }
    /*
     * `writeRefusal` for a write about to be sealed or sent: one refused for being behind brings the
     * feed in at once, so trying it again works, rather than after the app's next poll.
     */
    function refuseWrite(workspaceId: string, naming: Naming = null) {
        const refused = writeRefusal(workspaceId, naming);
        if (refused && standing && !settledNow()) void ingest(workspaceId).catch(() => {});
        return refused;
    }
    function noteMade(workspaceId: string, made: { items: readonly string[]; upload?: string }) {
        const here = ownIn(workspaceId);
        for (const id of made.items) if (!here.made.has(id)) here.made.set(id, 0);
        if (made.upload) here.uploads.add(made.upload);
    }
    /*
     * A write's reply: the server stands at least at these numbers. `mine`: it named exactly what the
     * write changed, so they are this session's own.
     */
    function noteChanged(workspaceId: string, seqs: readonly number[], mine: boolean) {
        if (mine) {
            const here = ownIn(workspaceId);
            for (const seq of seqs) {
                if (seq > here.filed) here.seqs.add(seq);
                // The feed named it first: this session's own after all.
                const id = here.others.get(seq);
                if (id === undefined) continue;
                here.others.delete(seq);
                here.made.set(id, here.made.get(id)! - 1);
            }
        }
        if (workspaceId !== catalogueWorkspace) return;
        owe(Math.max(...seqs));
        wakeAtHead();
    }
    /* What the feed names of items made here (`Own.made`). */
    function heardChanges(workspaceId: string, changes: readonly NodeChange[]) {
        const here = own.get(workspaceId);
        if (!here?.made.size) return;
        for (const change of changes) {
            const id = change.kind === 'node' ? change.node.id : change.nodeId;
            const { changeSeq } = change;
            if (!here.made.has(id) || changeSeq <= here.filed) continue;
            if (here.seqs.has(changeSeq) || here.others.has(changeSeq)) continue;
            here.others.set(changeSeq, id);
            here.made.set(id, here.made.get(id)! + 1);
        }
    }
    /* Queued work waiting for the head (`admitWrite`): woken once it is reached, refused at a lock. */
    const headWaiters = new Set<{ resolve: () => void; reject: (error: unknown) => void }>();
    function wakeAtHead() {
        if (!atHeadNow()) return;
        for (const waiter of headWaiters) waiter.resolve();
    }
    /*
     * Lets queued work start now, or once the feed has caught up: the transfer manager's `writable`,
     * before it mints or seals, and a rotation between two batches. Never asked inside an operation,
     * whose own checks would go stale meanwhile. It brings the feed in itself, at once and then at
     * longer and longer intervals: the app's own poll stops while its tab is hidden. One that can't catch up within the grace (the feed
     * out of reach, a catch-up that keeps failing) is refused, with nothing sealed or sent. Closed
     * meanwhile (a lock, a family folder let go of): refused as this place's, never as a lock of
     * everything (`DRIVE_CLOSED`).
     *
     * Held back by this tab's own key change alone, it is refused at once (KEY_CHANGE_PENDING): one
     * batch may take minutes on a slow line, which no grace can tell from a feed out of reach. The
     * caller waits for `keysSettled`, as long as it takes, and says what it waits for.
     */
    async function admitWrite(
        workspaceId: string,
        graceMs = options.writeGraceMs ?? 15_000,
        naming: Naming = null,
    ) {
        const startedIn = session;
        const deadline = Date.now() + graceMs;
        for (let refused; (refused = writeRefusal(workspaceId, naming));) {
            const left = deadline - Date.now();
            if (left <= 0 || refused === KEY_CHANGE_PENDING) throw new WriteRefused(refused);
            // One registration and one timer per wait, both gone on every way out, so a long outage
            // leaves no waiters behind.
            let waiter!: { resolve: () => void; reject: (error: unknown) => void };
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await new Promise<void>((resolve, reject) => {
                    headWaiters.add((waiter = { resolve, reject }));
                    timer = setTimeout(resolve, left);
                    void bringIn(workspaceId);
                });
            } finally {
                clearTimeout(timer);
                headWaiters.delete(waiter);
            }
            // Closed meanwhile: refused, whatever the gate says of the next session.
            if (session !== startedIn) throw new WriteRefused(DRIVE_CLOSED);
        }
    }
    /* Resolves once no key change of this tab's holds writes back, however it ended (or a lock came). */
    const keyWaiters = new Set<() => void>();
    function keysSettled(workspaceId: string) {
        if (keyChanges === 0 || workspaceId !== catalogueWorkspace) return Promise.resolve();
        return new Promise<void>((resolve) => keyWaiters.add(resolve));
    }
    function wakeAtKeys() {
        for (const wake of keyWaiters) wake();
        keyWaiters.clear();
    }
    /* `keysSettled`, refused once `deadline` is past with the keys still held, or once Drive locks. */
    async function keysBy(workspaceId: string, startedIn: number, deadline: number) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<true>((resolve) => {
            timer = setTimeout(() => resolve(true), Math.max(0, deadline - Date.now()));
        });
        const gaveUp = await Promise.race([keysSettled(workspaceId), late]);
        clearTimeout(timer);
        if (session !== startedIn) throw new WriteRefused(DRIVE_CLOSED);
        if (gaveUp) throw new WriteRefused(KEY_CHANGE_PENDING);
    }
    /* A wait for `workspaceId` to take writes, said by `onWait` while it lasts if it is more than a moment. */
    async function aloud<T>(
        workspaceId: string,
        onWait: DriveClientOptions['onWait'],
        wait: () => Promise<T>,
    ) {
        const startedIn = session;
        let over: (() => void) | undefined;
        const moment = setTimeout(() => {
            const why = session === startedIn && writeRefusal(workspaceId);
            if (why) over = onWait?.(why);
        }, WAIT_SAID_MS);
        try {
            return await wait();
        } finally {
            clearTimeout(moment);
            over?.();
        }
    }
    /*
     * What someone pressed, held back by a key change of this tab's own: waited out until `deadline`,
     * then refused as that, for them to try again. Refused too once Drive locked since `startedIn`,
     * whatever it waited for: what was asked of one session is never sent in the next.
     */
    async function pastKeyChange(
        workspaceId: string,
        startedIn: number,
        deadline = Date.now() + PRESSED_WAIT_MS,
    ) {
        await aloud(workspaceId, options.onWait, () => keysBy(workspaceId, startedIn, deadline));
    }
    /*
     * For what someone pressed, before anything is read or planned for it: a page just opened is still
     * taking the feed in, so this waits for that a few seconds. Never asked inside an operation, as
     * `admitWrite`. Still behind by then, or Drive locked meanwhile, it throws: the press is over, whatever
     * comes in a moment later. A key change of this tab's own is no part of it: what is pressed waits
     * that out itself. Whether it waited.
     */
    async function awaitFeed(workspaceId: string, naming: Naming = null) {
        const startedIn = session;
        if (!writeRefusal(workspaceId, naming)) return false;
        const graceMs = Math.min(options.writeGraceMs ?? PRESSED_CATCH_UP_MS, PRESSED_CATCH_UP_MS);
        try {
            await aloud(workspaceId, options.onWait, () =>
                admitWrite(workspaceId, graceMs, naming),
            );
        } catch (error) {
            if (session === startedIn && !isKeysPending(error)) throw error;
        }
        if (session !== startedIn) throw new WriteRefused(DRIVE_CLOSED);
        return true;
    }
    /*
     * After such a wait, right before anything is sent: which of `shown` have changed since they were
     * drawn, whoever changed them. A change of this session's own counts too: it may lie over another
     * device's. Throws where the feed is behind again, since nobody can say then.
     */
    function changedSince(
        workspaceId: string,
        shown: readonly Pick<DriveNode, 'id' | 'changeSeq'>[],
    ): ReadonlySet<string> {
        const refused = writeRefusal(workspaceId, { items: shown.map(({ id }) => id) });
        if (refused && refused !== KEY_CHANGE_PENDING) throw new WriteRefused(refused);
        const changed = new Set<string>();
        for (const { id, changeSeq } of shown) {
            // As it was filed, whether or not it has opened yet.
            const now = Math.max(
                catalogue.get(id)?.changeSeq ?? 0,
                plan?.byId.get(id)?.changeSeq ?? 0,
            );
            if (changeSeq !== null && now > changeSeq) changed.add(id);
        }
        return changed;
    }
    /*
     * `admitWrite` for work with no row of its own to wait in: a rotation's next batch, the folders a
     * drop or a save run makes, an earlier version deleted after a save. Waits out a key change of this
     * tab's too, for as long as an upload does, then refuses it. Silent without `onWait`.
     */
    async function admitQueued(workspaceId: string, onWait?: DriveClientOptions['onWait']) {
        const startedIn = session;
        const deadline = Date.now() + KEY_CHANGE_GIVE_UP_MS;
        await aloud(workspaceId, onWait, async () => {
            for (;;) {
                await keysBy(workspaceId, startedIn, deadline);
                try {
                    return await admitWrite(workspaceId);
                } catch (error) {
                    if (!isKeysPending(error)) throw error;
                }
            }
        });
    }
    /*
     * One loop for everything that waits, so six uploads don't each ask the server again; a lock ends
     * it, and what waits in the next session asks at once (`bringing`: the session it runs for).
     */
    let bringing: number | null = null;
    async function bringIn(workspaceId: string) {
        const startedIn = session;
        if (bringing === startedIn) return;
        bringing = startedIn;
        for (let pause = 1_000; ; pause = Math.min(2 * pause, 4_000)) {
            // Not while a build runs, which catches up itself until its tree is open, nor for a key change alone.
            if ((!building || draining) && !settledNow())
                await (
                    standing || withdrawn || draining
                        ? ingest(workspaceId)
                        : buildCatalogue(workspaceId)
                ).catch(() => {});
            if (session === startedIn && !settledNow())
                await new Promise((resolve) => setTimeout(resolve, pause));
            if (session !== startedIn) return;
            if (settledNow() || !headWaiters.size) break;
        }
        bringing = null;
    }
    /*
     * Rows of the device's copy as a build or refile files them: each one's key epoch is the
     * floor any later answer must reach before it goes to the worker (`isCurrent`), so a listing
     * that crossed this pull never puts an older key back; and the last change of an item made here
     * is heard from them too (`heardChanges`).
     */
    function heardRows(workspaceId: string, rows: readonly NodeView[]) {
        for (const row of rows) sentEpoch(row.id, row.keyEpoch);
        heardChanges(
            workspaceId,
            rows.flatMap((row) =>
                row.changeSeq === null
                    ? []
                    : [{ kind: 'node' as const, changeSeq: row.changeSeq, node: row }],
            ),
        );
    }
    function waitForStaleKeys(current: Plan) {
        for (const id of current.todo) {
            const row = current.byId.get(id);
            if (row && heldElsewhere(row)) reopening.add(id);
        }
    }
    /*
     * The worker holds, or is about to install (an open sent and not yet answered, which no floor
     * stops), this row's key at another epoch than the row's: it must open again as it now is,
     * after those (the worker answers in order), before anything is written under it.
     */
    function heldElsewhere(row: NodeView) {
        const held = openedNodes.get(row.id);
        if (held && held.epoch !== row.keyEpoch) return true;
        return inFlight.some((entry) => entry.id === row.id && entry.epoch !== row.keyEpoch);
    }
    /* Opens sent to the worker and not yet answered (`decorate`). */
    const inFlight: { id: string; epoch: number }[] = [];
    /* Drawn rows the pull changed wait to reopen, those the refile dropped or reopened don't (`reopening`). */
    function pruneReopening(todo: ReadonlySet<string> | null) {
        for (const id of reopening) if (!todo?.has(id)) reopening.delete(id);
        wakeAtHead();
    }
    /*
     * Registered with the write gate while this client may draw rows: from its making, and again when
     * it is opened after a lock. Closed (a lock, a family folder forgotten or pruned, which closes
     * its client), it leaves, so the gate holds no client a page has let go of.
     */
    let leaveGate: (() => void) | null = null;
    /*
     * A write of this session landed. `named`: its reply named every change it made (`Own.seqs`), so
     * when nothing else lies between those and what is filed here, it leaves this client at the head
     * and there is nothing to wait for. Otherwise (another device's change came first, or a reply that
     * names none: the Trash emptied) the feed is filed before the write resolves, so the
     * operation's next step isn't refused for it. Never during a build, which takes it in itself.
     */
    async function fileOwn(workspaceId: string, named = false) {
        if (workspaceId !== catalogueWorkspace || !gating) return;
        if (named && knownThrough() >= owedThrough) return;
        await ingest(workspaceId);
    }
    function joinGate() {
        leaveGate ??=
            options.writeGate?.register({
                writeRefusal: refuseWrite,
                noteMade,
                noteChanged,
                session: () => session,
                fileOwn,
            }) ?? null;
    }
    /*
     * Sends a write with the caller's local side effects (`beforeSend`) and its last checks
     * (`how.check`) made only once the write gate has admitted it, right where it leaves
     * (`WriteGate.dispatch`). The drive is confirmed first (`ready`); `send` calls one write of
     * `server` (gated), synchronously. What either throws leaves the request unsent (`isUnsent`).
     * `waits` (an item named and nothing sealed: one removed, a share or link stopped) waits out a
     * batch of this tab's own key change first: stopping a second share goes right after the first.
     * What carries a key never waits here, sealed: it would leave under the key the batch replaced.
     * Nor does what empties a place whole: it would take what came there during the wait, unseen.
     */
    async function sendAdmitted<T>(
        workspaceId: string,
        beforeSend: (() => void | Promise<void>) | undefined,
        send: () => Promise<T>,
        how: { commits?: boolean; check?: () => void; waits?: boolean } = {},
    ): Promise<T> {
        const startedIn = session;
        await ready(workspaceId);
        if (how.waits) await pastKeyChange(workspaceId, startedIn);
        const gate = options.writeGate;
        // Through the gate's dispatch boundary, so the final checks come after admission.
        if ((beforeSend || how.check) && gate?.gates(server))
            return gate.dispatch(beforeSend, send, how);
        try {
            await beforeSend?.();
            // The final throwing checks with the send, synchronously: nothing changes between them.
            how.check?.();
        } catch (error) {
            throw markUnsent(error);
        }
        return send();
    }
    /* A write's last check (`sendAdmitted`): the session it was asked for in, and whether it is still wanted. */
    const wantedIn = (startedIn: number, stillWanted?: () => void) => () => {
        if (session !== startedIn) throw new WriteRefused(DRIVE_CLOSED);
        stillWanted?.();
    };
    /*
     * A grant with its stop and its notice (`GrantOptions`) where the request really leaves, and
     * only in the session it was asked for in (`startedIn`).
     */
    function atDispatch<T>(
        ws: string,
        bound: GrantOptions,
        startedIn: number,
        send: () => Promise<T>,
        /* Done as it goes out, after every check that could still stop it. */
        going?: () => void,
    ): Promise<T> {
        return sendAdmitted(ws, undefined, send, {
            check: () => {
                if (session !== startedIn) throw new WriteRefused(DRIVE_CLOSED);
                bound.signal?.throwIfAborted();
                bound.onSend?.();
                going?.();
            },
        });
    }
    function retire() {
        leaveGate?.();
        leaveGate = null;
    }
    joinGate();

    function buildCatalogue(workspaceId: string): Promise<void> {
        const mirror = options.mirror;
        if (!mirror) return Promise.resolve();
        if (building) return building;
        if (withdrawing) {
            // Not if Drive locks meanwhile: the next session builds its own.
            const asked = generation;
            return withdrawing.then(() =>
                generation === asked ? buildCatalogue(workspaceId) : undefined,
            );
        }
        // Every Drive page asks on mount; once built for this workspace the feed keeps it current.
        if (catalogueWorkspace === workspaceId && catalogueState.phase === 'ready')
            return Promise.resolve();
        const startedIn = generation;
        withdrawn = false;
        building = (async () => {
            try {
                // One workspace per device: another account's tree is not kept beside this one.
                for (const other of await mirror.workspaces())
                    if (other !== workspaceId) await mirror.clear(other);
                await mirror.clearOld(workspaceId);
                // Closed meanwhile: a pull started now would be the next session's, and write.
                if (generation !== startedIn) return;
                if (catalogueWorkspace !== workspaceId) catalogue.clearNodes();
                catalogueWorkspace = workspaceId;
                plan = null;
                standing = false;
                heardDuringBuild = false;
                resyncHeard = false;
                shownAtHead = false;
                reopening.clear();
                // Drawn or built before this session (a refusal's withdrawal, a redraw, a failed
                // build tried again): the worker may still hold keys from then, whatever the device
                // holds now, so writes wait until every row is open again as it now is.
                const rebuild = gating;
                let rebuilt: CatchUpStart | null = null;
                // Behind until a pull of this build is filed.
                buildPending = true;
                const held = (await mirror.cursor(workspaceId)) > 0;
                if (generation !== startedIn) return;
                if (held) {
                    // Rows are drawn from the device's copy from here: writes wait for the head.
                    gating = true;
                    setCatalogueState({ phase: 'opening', pulled: 0, opened: 0, error: null });
                }
                // From nothing: the tree is pulled first, then opened from the mirror.
                let cold: { from: CatchUpStart; cursor: number } | null = null;
                if (!held) {
                    setCatalogueState({ phase: 'pulling', pulled: 0, opened: 0, error: null });
                    const from = startCatchUp();
                    const pulled = await pullFeed(workspaceId).finally(() => (firstPages = null));
                    if (generation !== startedIn) return;
                    // The feed keeps what opens from here current: writes go by it from now on.
                    gating = true;
                    cold = { from, cursor: pulled.cursor };
                    setCatalogueState({ phase: 'opening' });
                }
                const snapshot = await mirror.snapshot(workspaceId);
                if (generation !== startedIn) return;
                // What opens is the server's as of the cold pull only when the mirror still stands where
                // it ended: another tab may have cleared it or pulled on meanwhile. Then it is pulled
                // again from where the mirror stands, as beside the device's own rows.
                const pullAgain = !cold || snapshot.cursor !== cold.cursor;
                catalogueCursor = snapshot.cursor;
                if (cold && !pullAgain) {
                    if (rebuild) rebuilt = cold.from;
                    else {
                        buildPending = false;
                        caughtUp(cold.from, true);
                    }
                    shownAtHead = true;
                }
                const { ordered, hidden, orphans } = parentsFirst(snapshot.rows, snapshot.purged);
                // A row without its parent is a page this device missed, or one a pull that broke
                // off has yet to bring: that pull resumes first, and the tree is started over
                // once only when the parent is still missing at the head.
                const restart = async () => {
                    rebuiltOnce = true;
                    await mirror.clear(workspaceId);
                    if (generation !== startedIn) return;
                    building = undefined;
                    return buildCatalogue(workspaceId);
                };
                if (!held && orphans.length && !rebuiltOnce) return restart();
                catalogue.clearNodes();
                answered.clear();
                recentAnswered = 0;
                orphaned = orphans.length;
                holdBack([...hidden, ...orphans]);
                plan = planFrom(ordered, () => true);
                waitForStaleKeys(plan);
                heardRows(workspaceId, ordered);
                await openPlanned(
                    workspaceId,
                    startedIn,
                    pullAgain ? pullFeed(workspaceId, snapshot.cursor) : undefined,
                    rebuild,
                    rebuilt,
                );
                if (generation !== startedIn) return;
                if (orphaned && !rebuiltOnce) return restart();
                plan = null;
                standing = true;
                // Every row the plan held has opened: none waits to reopen.
                pruneReopening(null);
                // News a poll brought while the tree opened, past what the build's pull reached.
                // Whether it reached the head is the catch-up's to say (`ingest`), never assumed:
                // one that gave up leaves writes behind, and a tree none of whose rows a pull
                // settled is no answer yet (the next poll catches it up).
                if (heardDuringBuild) {
                    heardDuringBuild = false;
                    const refile = resyncHeard;
                    resyncHeard = false;
                    const outcome = await ingest(workspaceId, refile);
                    if (generation !== startedIn) return;
                    if (outcome !== 'filed' && !shownAtHead) throw new Error(MIRROR_MOVED);
                }
                setCatalogueState({ phase: 'ready' });
                // The own drive's whole tree open (docs/fast-open-design.md): a User Timing mark, first build of the page
                // only. A family folder's client (`view`) builds a catalogue of its own, which is not this.
                if (
                    !options.view &&
                    typeof performance !== 'undefined' &&
                    !performance.getEntriesByName?.('open:catalogue-ready').length
                )
                    performance.mark?.('open:catalogue-ready');
            } catch (error) {
                // Every row the device held opened, the pull after it failed: the feed can bring
                // it up to date from where it stands (`ingest`). Unless the server refused this
                // account the workspace: then what the device held is withdrawn until a build is
                // let through again.
                if (generation !== startedIn) return;
                if (accessRefused(error)) return withdraw(workspaceId, error);
                failed();
                standing ||= plan !== null && plan.todo.size === 0;
                setCatalogueState({
                    phase: 'failed',
                    error: error instanceof Error ? error.message : 'Please try again.',
                });
            } finally {
                if (generation === startedIn) building = undefined;
            }
        })();
        return building;
    }

    /*
     * After a page of changes reached the app, bring the mirror and this tab's catalogue up to
     * the head: from wherever the catalogue stands, whichever tab moved the mirror on. One at a
     * time, so a slower pull never files an older state over a newer one. `refile`: the feed
     * said deletions went by unnamed (`resync`), so the mirror's rows say what is left.
     *
     * How it ended: 'filed' (what it pulled is in: writes may go up to the news it started at,
     * and the rows shown are the server's), 'deferred' (a build is under way and takes the news
     * in), 'behind' (it gave up: writes stay behind, and the next poll tries again), or 'none'
     * (no catalogue here to take it in). A throw leaves writes behind too.
     */
    type CatchUp = 'filed' | 'deferred' | 'behind' | 'none';
    function ingest(workspaceId: string, refile = false): Promise<CatchUp> {
        const startedIn = generation;
        // One asked for and not started yet answers this too: its pull starts after both.
        if (
            nextIngest?.workspaceId === workspaceId &&
            nextIngest.startedIn === startedIn &&
            (nextIngest.refile || !refile)
        )
            return nextIngest.work;
        const work = ingesting
            .then(() => {
                if (nextIngest?.work === work) nextIngest = null;
                return ingestNow(workspaceId, refile);
            })
            .then(
                ({ outcome, from, refiled }) => {
                    if (generation !== startedIn || catalogueWorkspace !== workspaceId)
                        return outcome;
                    if (outcome === 'behind') {
                        failed();
                        refileOwed = true;
                    }
                    if (outcome !== 'filed') return outcome;
                    caughtUp(from, refiled);
                    // Every row of the device's copy filed and opened as it now is, with no build
                    // under way: whatever a build that failed still owed is answered.
                    if (refiled && building === undefined) {
                        buildPending = false;
                        wakeAtHead();
                    }
                    // A build whose pull failed, or whose catch-up gave up, caught up now.
                    if (catalogueState.phase === 'failed') {
                        plan = null;
                        shownAtHead = true;
                        setCatalogueState({ phase: 'ready', error: null });
                    } else if (!shownAtHead) reachHead();
                    return outcome;
                },
                async (error: unknown) => {
                    // A pull, refile or retry that failed: behind the server until a later poll
                    // reaches its head.
                    if (generation === startedIn && catalogueWorkspace === workspaceId) {
                        failed();
                        refileOwed = true;
                    }
                    // Refused now (removed, retired, signed out): withdrawn as a build's refusal is,
                    // and said, so a family's follower checks the family again.
                    if (
                        accessRefused(error) &&
                        generation === startedIn &&
                        catalogueWorkspace === workspaceId
                    )
                        await withdraw(workspaceId, error);
                    throw error;
                },
            );
        ingesting = work.catch(() => {});
        nextIngest = { workspaceId, startedIn, refile, work };
        return work;
    }
    async function ingestNow(
        workspaceId: string,
        forceRefile: boolean,
    ): Promise<{ outcome: CatchUp; from: CatchUpStart; refiled: boolean }> {
        // The failures and resyncs this catch-up answers for: anything after this waits for the next.
        const from = startCatchUp();
        const ended = (outcome: CatchUp, refiled = false) => ({ outcome, from, refiled });
        if (options.mirror && !standing && building && catalogueWorkspace === workspaceId) {
            // The build takes it in (`openPlanned`) before it says it is ready.
            heardDuringBuild = true;
            if (forceRefile) resyncHeard = true;
            draining?.();
            return ended('deferred');
        }
        if (!options.mirror || !standing || catalogueWorkspace !== workspaceId)
            return ended('none');
        const startedIn = generation;
        // After a build whose pull broke off, a row may have failed to open for want of its
        // folder's key, which this pull brings with the folder and not with the row: it is
        // opened again from the mirror, as a refile does. So is what a catch-up that gave up
        // never filed (behind on a standing catalogue), and what a resync says may be gone.
        let refiling = forceRefile || catalogueState.phase === 'failed' || refileOwed;
        // A refile that met a mirror standing elsewhere than its pull pulls again at once, from
        // where the mirror stands when it is ahead, a few times at most: the app pulls next only
        // when the feed has news, which may be long.
        let at = catalogueCursor;
        for (let attempt = 0; ; attempt++) {
            // What the pull brings holds writes back from its first page until it is filed.
            const { arrived, cursor, refile } = await pullFeed(workspaceId, at);
            if (generation !== startedIn) return ended('none');
            const cameBack = arrived.some(
                (change) => change.kind === 'node' && heldBack.has(change.node.id),
            );
            refiling ||= refile || cameBack;
            if (!refiling) {
                await fileArrived(arrived, cursor, startedIn);
                return ended(generation === startedIn ? 'filed' : 'none');
            }
            // Deletions went by that no change names, or something held back has a place now: the
            // mirror's rows say what is left, and where. Only rows that stand exactly where the
            // pull ended. Behind it: another tab cleared the mirror meanwhile, and what is missing
            // from a part is not gone. Past it: another tab's later pull, maybe partway, and what it
            // committed may wait on a page it hasn't (files wrapped again under a folder's new key,
            // the folder's own row on the next page): pulled on from there before anything is filed.
            const snapshot = await options.mirror.snapshot(workspaceId);
            if (generation !== startedIn) return ended('none');
            if (snapshot.cursor !== cursor) {
                if (attempt >= 2) return ended('behind');
                at = snapshot.cursor > cursor ? snapshot.cursor : catalogueCursor;
                continue;
            }
            const { ordered, hidden, orphans } = parentsFirst(snapshot.rows, snapshot.purged);
            heardRows(workspaceId, ordered);
            // What changed is filed over what was held, so answers stay whole meanwhile; so is
            // what would not open before, which may have been for want of its folder's key.
            const left = new Set(ordered.map((row) => row.id));
            let removed = false;
            for (const node of catalogue.values())
                if (!left.has(node.id)) removed = catalogue.remove(node.id) || removed;
            await fileRows(
                ordered.filter((row) => {
                    const held = catalogue.get(row.id);
                    return (
                        !held ||
                        held.changeSeq !== row.changeSeq ||
                        held.openError !== null ||
                        heldElsewhere(row)
                    );
                }),
                startedIn,
            );
            if (generation !== startedIn) return ended('none');
            filedThrough(snapshot.cursor);
            holdBack([...hidden, ...orphans]);
            // Every row the mirror holds is filed as it now is: none waits to reopen.
            pruneReopening(null);
            refileOwed = false;
            // What was filed was heard as it opened; a removal alone is heard here.
            if (removed) setCatalogueState({});
            return ended('filed', true);
        }
    }
    async function fileArrived(arrived: NodeChange[], cursor: number, startedIn: number) {
        const changed: NodeView[] = [];
        const purged: string[] = [];
        for (const change of arrived)
            if (change.kind === 'node') changed.push(change.node);
            else if (change.kind === 'tombstone') purged.push(change.nodeId);
        // The feed holds each node once, at its latest change: a folder made, filled and then
        // renamed comes after what is inside it, and the worker opens a child only under a
        // parent it has opened. Folders made together share one change, in no set order.
        await fileRows(parentsBefore(changed), startedIn);
        if (generation !== startedIn) return;
        // What was inside a purged folder goes with it: its own tombstones come minutes later.
        // The mirror keeps it until then (TreeMirror.apply); here the whole pull is in hand, and
        // the server lets nothing out of a folder once it is purged.
        // After the changes are filed, so a child changed before its folder went goes too.
        let removed = 0;
        for (const id of purged) removed += catalogue.removeTree(id);
        filedThrough(Math.max(catalogueCursor, cursor));
        // What was filed was heard as it opened; a removal alone is heard here.
        if (removed) setCatalogueState({});
    }

    /*
     * After a change made here: pull the feed into the catalogue now rather than at the app's
     * next poll, so Recent, search and tags show it at once. A no-op until the catalogue is built.
     */
    function catchUp() {
        return catalogueWorkspace
            ? ingest(catalogueWorkspace).then(() => undefined)
            : Promise.resolve();
    }

    /*
     * The catalogue's answers: instant, or null while it can't give them. A folder's listing
     * answers during the build once the folder, those above it and its children are open
     * (`answers`); the rest wait for the whole tree.
     */
    function localListing(folderId: string): FolderListing | null {
        const listing = answers(folderId) ? catalogue.listing(folderId) : null;
        // A row not open yet (an older key than the worker's) isn't shown: the server lists it.
        if (!listing || ![listing.folder, ...listing.ancestors, ...listing.children].every(shown))
            return null;
        return listing;
    }
    /*
     * A folder's listing as the server has it as of this session (`rowSettled`): the device's,
     * once the pull is in and none of its rows, nor a child the pull brought, waits to open.
     * What every reader but the folder page's own list gets (`localListing` is that one's).
     */
    function settledListing(folderId: string): FolderListing | null {
        const listing = localListing(folderId);
        if (!listing || plan?.todoIn.has(folderId)) return null;
        const rows = [listing.folder, ...listing.ancestors, ...listing.children];
        return rows.every((node) => rowSettled(node.id)) ? listing : null;
    }
    /*
     * Tags answer as search does: from the rows settled for showing (`rowSettled`), while the
     * build opens rows and once it is ready. A poll that fails changes nothing here; a row the
     * feed removed leaves as it leaves the catalogue.
     */
    function answersTags() {
        return catalogueState.phase === 'ready' || catalogueState.phase === 'opening';
    }
    const tagged = (node: DriveNode) => shown(node) && rowSettled(node.id);
    function byTags(tagIds: string[]) {
        return answersTags() ? catalogue.byTags(tagIds).filter(tagged) : [];
    }
    /*
     * Whether search and tags can't give their last word: the catalogue isn't built (not begun,
     * pulling or opening rows, or failed: `catalogueState` says which), or holds rows not settled for
     * showing yet (no pull has settled them, or their checks are still out). An empty answer is then
     * "not yet", never "no matches".
     */
    function settling() {
        if (catalogueState.phase !== 'ready') return true;
        // Rows whose checks are still out (or wait for the drive to be confirmed to run again,
        // `settleStranded`) are left out of both until their verdicts are in.
        return !shownAtHead || plan !== null || catalogue.pendingChecks > 0;
    }
    /*
     * Search answers while the build is still opening rows, since a partial answer beats none.
     * `kindOf` says what each node is for the kind words; without it they find folders only.
     */
    function search(
        query: string,
        limit?: number,
        kindOf?: (node: DriveNode) => NodeKind | null,
        /* The top folder's name in paths, and searched with them (a family folder's; `CatalogueQuery.top`). */
        top?: (root: DriveNode) => string[],
    ) {
        return catalogueState.phase === 'ready' || catalogueState.phase === 'opening'
            ? catalogue
                  .search({ query, limit, kindOf, top })
                  .filter((hit) => shown(hit.node) && rowSettled(hit.node.id))
            : [];
    }
    /*
     * Home's Recent: during a build, once every row it could reach for `limit` is open (they open
     * first when wanted), so it never shows a window of what happened to open; from `fresher`
     * (rows ahead of the catalogue) alone before that.
     */
    function recent(
        limit: number,
        keep: (node: DriveNode) => boolean = () => true,
        fresher: DriveNode[] = [],
    ) {
        return collapseRecent(recentNodes(keep, fresher, limit), limit, parentOf);
    }
    /*
     * What `recent` picks from, for Recent across workspaces (`recentAcross`), held back as
     * `recent` is for `limit` rows. Without a limit it answers from whatever is open.
     */
    function recentNodes(
        keep: (node: DriveNode) => boolean = () => true,
        fresher: DriveNode[] = [],
        limit?: number,
    ) {
        const answering =
            catalogueState.phase === 'ready' ||
            (limit === undefined ? catalogueState.phase === 'opening' : recentAnswers(limit));
        return answering
            ? catalogue.recentNodes((node) => shown(node) && keep(node), fresher)
            : fresher.filter((node) => node.parentId && !node.trashedAt && keep(node));
    }
    /* A node's parent as the catalogue holds it, whatever its phase; undefined for one not held. */
    function parentOf(id: string) {
        return catalogue.parentOf(id);
    }
    /* Root first, the node's parent last, as far as the catalogue knows. */
    function ancestorsOf(nodeId: string) {
        return catalogue.ancestors(nodeId);
    }
    function tagCounts() {
        return answersTags() ? catalogue.tagCounts(tagged) : new Map<string, number>();
    }
    /*
     * Checks again who wrote every item the catalogue holds, after the people
     * this person trusts changed (a contact checked, removed, or followed to new
     * keys). Listings are the query layer's to refetch.
     */
    async function recheckIntegrity() {
        const startedIn = generation;
        const nodes = catalogue.values().filter((node) => !node.openError);
        for (let index = 0; index < nodes.length; index += OPEN_BATCH) {
            const batch = nodes.slice(index, index + OPEN_BATCH);
            const checked = await verify(batch);
            if (generation !== startedIn) return;
            // Only onto the row as it was checked: one purged meanwhile stays gone, and one the
            // feed changed meanwhile (trashed, renamed) was checked when it was filed.
            for (const node of batch)
                if (catalogue.get(node.id)?.changeSeq === node.changeSeq)
                    catalogue.upsert({
                        ...catalogue.get(node.id)!,
                        integrity: checked.get(node.id) ?? null,
                    });
        }
        setCatalogueState({});
    }

    /*
     * The tag registry: the workspace's sealed document, read when first needed
     * and merged on a refused write so two devices editing tags cannot drop each
     * other's. `base` is what this device last saw the server hold, which is what
     * makes a three-way merge possible.
     */
    let registry: { value: TagRegistry; base: TagRegistry; version: number } | null = null;
    async function readRegistry(ws: string) {
        const document = servedDocument(await api.document(ws, TAGS_DOCUMENT));
        if (!document) return { value: emptyRegistry(), base: emptyRegistry(), version: 0 };
        if (document.envelopeSuite !== DRIVE_ENVELOPE_SUITE)
            throw new Error('Your tags were saved by a newer HushOS. Update to see them.');
        const opened = await rpc('driveOpenDocument', {
            workspaceId: ws,
            kind: TAGS_DOCUMENT,
            version: document.version,
            envelope: document.envelope,
        });
        const value = parseRegistry(opened.document);
        return { value, base: value, version: document.version };
    }
    async function tags(fresh = false) {
        const ws = ownDriveNow();
        if (!registry || fresh) {
            registry = await readRegistry(ws);
            catalogue.setTags(registry.value);
        }
        return registry.value;
    }
    /* What this device last read of a node's tags, without a request; ids, in the registry's order. */
    function tagsOf(nodeId: string) {
        return registry ? registryTagsOf(registry.value, nodeId) : [];
    }
    async function saveTags(next: TagRegistry) {
        const ws = ownDriveNow();
        const current = registry ?? (await readRegistry(ws));
        let attempt = { value: next, base: current.base, version: current.version };
        for (let tries = 0; tries < 3; tries++) {
            const { envelope, workspaceKeyVersion } = await rpc('driveSealDocument', {
                workspaceId: ws,
                kind: TAGS_DOCUMENT,
                version: attempt.version + 1,
                document: serialiseRegistry(attempt.value),
            });
            try {
                const { document } = await api.putDocument(ws, TAGS_DOCUMENT, {
                    version: attempt.version,
                    envelope,
                    keyVersion: workspaceKeyVersion,
                });
                registry = { value: attempt.value, base: attempt.value, version: document.version };
                catalogue.setTags(registry.value);
                return registry.value;
            } catch (error) {
                if (!(error instanceof DriveApiError) || error.code !== 'stale') throw error;
                // Another device saved first: take theirs, keep what we changed, try again.
                const theirs = await readRegistry(ws);
                attempt = {
                    value: mergeRegistries(attempt.base, attempt.value, theirs.value),
                    base: theirs.value,
                    version: theirs.version,
                };
            }
        }
        throw new Error('This is changing somewhere else. Try again.');
    }
    /* Sets the tags one node carries: a change to the registry alone; the node is not touched. */
    async function setTags(node: DriveNode, tagIds: string[]) {
        const current = await tags();
        return saveTags(assign(current, node.id, tagIds));
    }

    /*
     * A page of a folder, with every ancestor opened so the chain of keys is complete. `wait`: as decorate. `wanted` is
     * asked after each page, and throws once nobody wants it any more.
     */
    async function listFolder(
        folderId: string,
        wait?: ActWait,
        wanted?: () => void,
    ): Promise<FolderListing> {
        let ws = workspaceFor(folderId);
        let link = viaLink(ws);
        const children: NodeView[] = [];
        let first: Awaited<ReturnType<DriveApi['children']>> | undefined;
        let cursor: string | undefined;
        try {
            do {
                const page = await api.children(ws, folderId, cursor, link);
                wanted?.();
                first ??= page;
                children.push(...page.children);
                cursor = page.nextCursor ?? undefined;
            } while (cursor);
        } catch (error) {
            // A folder this client has not seen (a deep link into a share): mount the
            // shares, which opens their keys, and try each owner's workspace. A family
            // folder's client holds no shares: its folders are its own workspace's.
            if (options.view || !(error instanceof DriveApiError) || error.status !== 404 || first)
                throw error;
            const candidates = new Set(
                (await mountShares()).map((mount) => mount.workspaceId).filter((id) => id !== ws),
            );
            let found: Awaited<ReturnType<DriveApi['children']>> | undefined;
            for (const candidate of candidates) {
                const through = viaLink(candidate);
                found = await api
                    .children(candidate, folderId, undefined, through)
                    .catch(() => undefined);
                if (found) {
                    ws = candidate;
                    link = through;
                    break;
                }
            }
            if (!found) throw error;
            wanted?.();
            first = found;
            children.push(...found.children);
            cursor = found.nextCursor ?? undefined;
            while (cursor) {
                const page = await api.children(ws, folderId, cursor, link);
                wanted?.();
                children.push(...page.children);
                cursor = page.nextCursor ?? undefined;
            }
        }
        const linked = link !== null;
        let chain = await decorate([...first!.ancestors, first!.folder], { linked, wait });
        // Someone else's folder whose owner changed its key since the share was mounted: its top opens
        // only by the share's own envelope, which the owner sealed again to this account with it.
        const own = ownWorkspaceId();
        if (chain[0]!.openError && own !== undefined && !options.view && ws !== own && !linked) {
            await mountShares(true);
            chain = await decorate([...first!.ancestors, first!.folder], { wait });
        }
        const folder = chain.at(-1)!;
        const opened = await decorate(children, { linked, wait });
        return { folder, ancestors: chain.slice(0, -1), children: opened };
    }

    /*
     * A folder's children a page at a time, each page opened before the next is asked for, with
     * the folder the server says it listed: a walk that counts as it goes (Compress) stops between
     * pages, at a cap or when it is closed, rather than after every page of a folder far past them.
     * `folder` is a node this client listed, its workspace known, so no share is mounted to find it.
     */
    async function* folderPages(
        folder: Pick<DriveNode, 'id' | 'workspaceId'>,
        signal?: AbortSignal,
    ): AsyncGenerator<{ folder: NodeView; children: DriveNode[] }> {
        const link = viaLink(folder.workspaceId);
        const linked = link !== null;
        let cursor: string | undefined;
        let chained = false;
        do {
            signal?.throwIfAborted();
            const page = await api.children(folder.workspaceId, folder.id, cursor, link);
            signal?.throwIfAborted();
            if (!chained) await decorate([...page.ancestors, page.folder], { linked });
            chained = true;
            yield { folder: page.folder, children: await decorate(page.children, { linked }) };
            cursor = page.nextCursor ?? undefined;
        } while (cursor);
    }

    /*
     * Key epochs for `count` new folders in `ws`, consecutive (a chain takes from + index). In this
     * account's own drive (`lowEpochs`) 1 to count, which is what the server would answer to
     * anyone, so nothing is asked. Anywhere else (a family folder, a share, which may be in one)
     * drawn from the server for this create, just before it: an epoch drawn earlier could be older
     * than a key change another device has started since, and leave the new folder under an older
     * key.
     */
    const lowEpochsIn = (ws: string) =>
        Boolean(options.lowEpochs && !options.view && ws === ownWorkspaceId());
    async function folderEpochs(ws: string, count: number): Promise<number> {
        if (lowEpochsIn(ws)) return 1;
        return (await api.allocateEpochs(ws, count)).from;
    }
    function warmTrust() {
        if (!options.verify) void trustedSigners().catch(() => {});
    }
    /*
     * What making folders needs before the person presses Create (the New folder dialog asks as
     * it opens): the people they trust, which the new folders are checked against as they come
     * back. A failure here is left for the create to meet and report.
     */
    function prepareFolders() {
        warmTrust();
    }

    /*
     * Creates a chain of folders under `parent`: ["one", "two", "three"] becomes
     * one/two/three in a single request, each wrapped under the one before it.
     * `signAs` is the statement their names are signed with (see
     * signatureFormFor): ordinary for folders this person makes, `saved` for
     * those a save from a link recreates, `resealed` for names taken from
     * something this person did not verify, which they re-lock, nothing more. One that rests on
     * whom they trust is worked out as it is sealed (`lastBeforeSeal`), never as it was asked for.
     * `attributes` go on the last folder, the one the path names: a copy
     * passes its source's, so a copied folder keeps its colour and every key
     * this client does not know.
     */
    async function createFolderPath(
        parent: DriveNode,
        path: string[],
        options: {
            signAs?: SignatureForm | (() => Promise<SignatureForm>);
            attributes?: NodeAttributes;
            /*
             * The ids minted for the folders, before their creation is sent: a caller that must be
             * able to remove them (a save run) records them first. A throw sends nothing.
             */
            onMinted?: (ids: string[]) => Promise<void> | void;
            /* Asked with the send, with nothing in between: throws where nobody wants them any more. */
            stillWanted?: () => void;
        } = {},
    ) {
        const ws = parent.workspaceId;
        const startedIn = session;
        const names = path.map((name) => checkName(name));
        if (names.length < 1) throw new Error('Enter a folder name.');
        if (names.length > MAX_FOLDER_BATCH)
            throw new Error(`Create at most ${MAX_FOLDER_BATCH} folders at a time.`);
        // The people this person trusts, loaded beside the request rather than after it: the new
        // folders are checked against them as they come back (decorate), as before.
        warmTrust();
        const from = await folderEpochs(ws, names.length);
        const specs = await Promise.all(
            names.map(async (name, index) => ({
                ...(await newId('node', ws)),
                keyEpoch: from + index,
                name,
            })),
        );
        // Never under a key a walk's batch holds pending in `parent` (walk-holds.ts).
        // Confirmed before the hold is taken: nothing waits on the server holding a walk up.
        await ready(ws);
        const { nodes } = await holdFolder(worker, ws, parent, async () => {
            const signAs =
                typeof options.signAs === 'function'
                    ? await lastBeforeSeal(ws, startedIn, options.signAs)
                    : (options.signAs ?? 'ordinary');
            return rpc('driveCreateNodes', {
                workspaceId: ws,
                nodes: specs.map((spec, index) => ({
                    id: spec.id,
                    kind: 'folder' as const,
                    parentId: index === 0 ? parent.id : specs[index - 1]!.id,
                    parentKeyEpoch: index === 0 ? parent.keyEpoch : specs[index - 1]!.keyEpoch,
                    keyEpoch: spec.keyEpoch,
                    metadata: {
                        name: spec.name,
                        mime: null,
                        size: null,
                        modified: null,
                        ...(index === specs.length - 1 && options.attributes
                            ? { attributes: options.attributes }
                            : {}),
                    },
                    signAs,
                })),
            });
        });
        await options.onMinted?.(specs.map((spec) => spec.id));
        const sent = specs.map((spec, index) => ({
            id: spec.id,
            idSeed: spec.seed,
            parentId: index === 0 ? parent.id : specs[index - 1]!.id,
            parentKeyEpoch: index === 0 ? parent.keyEpoch : specs[index - 1]!.keyEpoch,
            keyEpoch: spec.keyEpoch,
            keyEnvelope: nodes[index]!.keyEnvelope,
            metadataEnvelope: nodes[index]!.metadataEnvelope,
            metadataSignature: nodes[index]!.metadataSignature,
        }));
        const created = await sendAdmitted(ws, undefined, () => server.createFolders(ws, sent), {
            check: wantedIn(startedIn, options.stillWanted),
        });
        // Built from what was sent (its place, key epochs, envelopes and signature): the reply gives
        // only what the server assigns (its change number, times, the signer it recorded). A reply
        // naming another folder, or none, is no answer: nothing is filed under its key.
        return decorate(
            sent.map((folder) => {
                const served = created.nodes.find((node) => node.id === folder.id);
                if (!served || served.workspaceId !== ws)
                    throw new Error(
                        'HushOS answered with a different item. Refresh to see what was saved.',
                    );
                const { idSeed: _seed, metadataSignature, ...own } = folder;
                return {
                    ...served,
                    ...own,
                    metadataSignature: signatureTaken(metadataSignature, served.metadataSignature),
                    workspaceId: ws,
                    kind: 'folder' as const,
                    prevKeyEnvelope: null,
                    prevKeyEpoch: null,
                    prevParentKeyEpoch: null,
                    metadataVersion: CREATED_METADATA_VERSION,
                    currentVersion: null,
                    trashedAt: null,
                    envelopeSuite: DRIVE_ENVELOPE_SUITE,
                } satisfies NodeView;
            }),
        );
    }

    /*
     * A rename re-signs the whole record, type, size and date carried over, so
     * it is checked first, as a reading would: only metadata that verifies is
     * signed again with the ordinary statement, and only metadata that
     * verified as saved from a link keeps the saved one. Anything else
     * (planted, unchecked, signed by someone not checked) is re-locked with
     * the re-sealed one and stays Unverified, rather than turning into a
     * record this person vouches for.
     */
    async function rename(node: DriveNode, name: string) {
        const clean = checkName(name);
        return reseal(node, (metadata) => ({ ...metadata, name: clean }));
    }

    /*
     * Renames the workspace's top folder: a family folder's name, which its members see as the
     * folder's. `root` is the row as the latest sync served it (its version is the write's
     * precondition), and is refused unless it is this workspace's top folder. Sealed again as
     * rename seals any folder; the server lets only those who manage the family do it.
     */
    async function renameTop(root: NodeView, name: string) {
        if (!workspace) throw new Error('This folder isn’t ready yet. Try again later.');
        // As the phones' isAreaRoot: served with no parent, or with the workspace as its parent.
        const ws = workspace.workspaceId.toLowerCase();
        if (
            root.workspaceId.toLowerCase() !== ws ||
            root.kind !== 'folder' ||
            (root.parentId !== null && root.parentId.toLowerCase() !== ws)
        )
            throw new Error('This isn’t the folder’s top folder.');
        const [top] = await decorate([root]);
        // A record this client couldn't open is never rebuilt over: its other attributes would go.
        if (!top?.metadata)
            throw new Error('This folder couldn’t be opened, so it can’t be renamed.');
        return rename(top, name);
    }

    /*
     * Sets a folder's colour (see colour.ts), or with null takes it back to the plain
     * folder colour: the record is sealed again as a rename seals it, the name and every other attribute carried over, so it is checked and
     * signed by the same rules and the server sees only a new envelope.
     */
    async function recolour(node: DriveNode, colour: string | null) {
        if (node.kind !== 'folder') throw new Error('Only a folder has a colour.');
        // Its name would be lost: a folder whose record did not open is renamed first.
        if (!node.metadata)
            throw new Error('This folder could not be opened, so it cannot be changed.');
        const clean = colour === null ? null : toColour(colour);
        if (colour !== null && !clean) throw new Error('Choose a colour.');
        const { name } = node.metadata;
        return reseal(node, ({ attributes, ...metadata }) => {
            const { [COLOUR_ATTRIBUTE]: _, ...others } = attributes ?? {};
            const next = clean ? { ...others, [COLOUR_ATTRIBUTE]: clean } : others;
            // Back to the plain colour with nothing else set leaves no attributes at all.
            return { ...metadata, name, ...(Object.keys(next).length ? { attributes: next } : {}) };
        });
    }

    /*
     * Puts a photo on an album's front (album.ts), or with null whichever is the newest. The change says
     * nothing about a file, so the album doesn't rise in Recent for it. Where somebody else changed the
     * album meanwhile, the choice goes over what is there now, its new name or colour kept: the last one to
     * choose has it. In somebody else's drive the owner is always told, so there it isn't quiet.
     * `unlessChosen`: nobody's choice, but the cover an album's copy starts with, which never goes over one
     * that somebody has chosen there since.
     */
    async function chooseCover(
        album: DriveNode,
        photo: string | null,
        { unlessChosen = false } = {},
    ) {
        const quiet = !inOthersDrive(album.workspaceId);
        for (let now = album, left = 2; ; left--) {
            const { metadata } = now;
            if (now.kind !== 'folder' || !metadata)
                throw new Error('This album could not be opened, so it cannot be changed.');
            if (unlessChosen && chosenCover(now) !== null) return now;
            const attributes = withCover(metadata.attributes, photo);
            if (attributes[COVER_ATTRIBUTE] === metadata.attributes?.[COVER_ATTRIBUTE]) return now;
            const change = () => ({ ...metadata, attributes });
            try {
                return await resealOnce(now, change, quiet);
            } catch (error) {
                const there = left && keyMoved(error) ? await lookAgain(now) : undefined;
                if (!there) throw error;
                now = there;
            }
        }
    }

    /*
     * Seals a node's record again with `change` applied: the path a rename and a colour
     * share. A record that did not open starts from no type, size or date, which is how a
     * rename repairs it. Sealed only under the key epoch the write names: when the worker holds
     * another, reached the item only through a replaced key, or the server has it under another,
     * the item is looked up and sealed once more from what is there now. A record someone else
     * wrote meanwhile is never written over, nor one this client read when the edit began and can't
     * read now: its type, size, date and attributes would go.
     *
     * A size and date that are another version's go in as the current one's (lastChanged), or a new name
     * would read as a change of the file: the server's date moves with it.
     */
    async function reseal(
        node: DriveNode,
        change: (metadata: Omit<NodeMetadata, 'name'> & { name?: string }) => NodeMetadata,
    ) {
        try {
            return await resealOnce(node, change);
        } catch (error) {
            if (!keyMoved(error)) throw error;
            const now = await lookAgain(node).catch(() => undefined);
            if (now?.metadataVersion !== node.metadataVersion) throw error;
            if (node.metadata && !now.metadata) throw error;
            return resealOnce(now, change);
        }
    }
    async function resealOnce(
        node: DriveNode,
        change: Parameters<typeof reseal>[1],
        quiet = false,
    ) {
        const before = node.metadata ?? { mime: null, size: null, modified: null };
        const metadata = change(
            detailsAreStale(node)
                ? { ...before, size: contentSize(node), modified: lastChanged(node) }
                : before,
        );
        const result = await api.rename(node.workspaceId, node.id, {
            ...(await sealRecord(node, metadata)),
            ...(quiet ? { quiet } : {}),
        });
        return (await decorate([result.node]))[0]!;
    }
    /*
     * What a record verifies as, before it is signed again by that. Refused where the check couldn't run
     * just now (whom this person trusts, or the family's member list, didn't load): signed as re-sealed
     * for that, it would keep the mark for good. One the check itself can't settle is signed so.
     * `wait`: of everything one act is about. Null where nothing may be waited for: a folder is held.
     */
    const checkToSign = async (
        node: NodeView,
        wait?: ActWait | null,
    ): Promise<NodeIntegrity | null> => (await checkAllToSign([node], wait)).get(node.id) ?? null;
    const checkAllToSign = (nodes: NodeView[], wait: ActWait | null = newWait()) =>
        surely(() => verify(nodes, { sure: true, ...(wait ? { wait, whole: true } : {}) }));
    /*
     * How a name that goes back in a key change, or in the pass after one, is signed: by what it checks as, and never
     * refused as a person's own rename is (formToSignAgain), for no record may hold that up. Where anything to check it
     * with is missing, of whoever changed its keys too, it is signed as re-sealed. `node`: without its version.
     */
    async function putBackForm(node: NodeView, wait: ActWait) {
        try {
            return signatureFormFor((await checkToSign(node, wait))?.metadata);
        } catch (error) {
            if (error instanceof RecordShort) return 'resealed';
            throw error;
        }
    }
    async function surely<T>(check: () => Promise<T>) {
        try {
            return await check();
        } catch (error) {
            // A lock and a refusal worded already are said as they are.
            const plain =
                error instanceof RecordShort ||
                error instanceof DriveApiError ||
                (error instanceof Error && /locked/i.test(error.message)) ||
                (error instanceof Object && notReady.has(error));
            throw plain ? error : new Error(RECORD_UNSURE);
        }
    }
    /*
     * A file, or a folder, that somebody looks at: what its records in version 2 are checked with is asked for of that
     * one item, and kept with this (LookEvidence). `version`: this one of the file in place of the present one, as
     * `versions` lists it.
     *
     * `ask` alone asks the server, for all of it, and nothing for an item in version 1. It never throws, and ends with
     * `signal`: nobody looks any more. `judge` says what the item checks as by what came until then and by whom this
     * person trusts now, and asks for nothing: a request made as they trust somebody else would tell the server whom. A
     * verdict that still waits in it is `unanswered`: none came, late, refused or offline alike; with an answer that
     * left something out it is `unchecked`. It throws once the session is over. `whole` beside it: that check could be made
     * and had all it asked for, by its own word. What came while it ran isn't in it.
     *
     * `whole`: there is nothing left to ask. A check has to have been made once for that, as only one knows whom a family
     * has to ask about; that a later one fails takes nothing away from what is here.
     */
    function lookAtItem(node: DriveNode, version?: ListedVersion & { keyEpoch: number }) {
        const row = version
            ? { ...node, keyEpoch: version.keyEpoch, currentVersion: version }
            : node;
        const look: LookEvidence = {
            halves: new Map(),
            leftOut: new Set(),
            people: new Map(),
        };
        const signed = signedNodeOf(row, row.currentVersion ? [row.currentVersion] : []);
        const begunIn = new Map<string, object>();
        let everMade = false;
        const check = async (longest: number, signal?: AbortSignal) => {
            const how: LookCheck = { made: false, without: new Set() };
            const wait: ActWait = { ...newWait(longest), begunIn, look, check: how, signal };
            const found = await inAct(wait, node.workspaceId, () => verify([row], { wait }));
            everMade ||= how.made;
            return { checks: found.get(node.id)!, whole: how.made && !how.without.size };
        };
        return {
            ask: (signal: AbortSignal) =>
                check(LOOKED_FOR_MS, signal).then(
                    () => {},
                    () => {},
                ),
            judge: () => check(0),
            whole: () => everMade && hasAllOf(signed, look),
        };
    }
    /* The record as a rename sends it, or a new version's completion: checked, sealed and signed alike. */
    async function sealRecord(
        node: DriveNode,
        metadata: NodeMetadata,
    ): Promise<CompletedNameInput> {
        const ws = node.workspaceId;
        const checked = await checkToSign(node);
        // Its name has to have opened too: one that didn't may be under another key than this one.
        const row = node.metadata ? seenRow(node) : undefined;
        const { metadataEnvelope, metadataSignature, seen } = await rpc('driveSealMetadata', {
            workspaceId: ws,
            nodeId: node.id,
            kind: node.kind,
            keyEpoch: node.keyEpoch,
            metadataVersion: node.metadataVersion + 1,
            metadata,
            signAs: formToSignAgain(checked?.metadata, nameRow(node)),
            row,
        });
        return {
            metadataVersion: node.metadataVersion,
            keyEpoch: node.keyEpoch,
            metadataEnvelope,
            metadataSignature,
            ...(seen ? { changeSeq: node.changeSeq! } : {}),
        };
    }
    /*
     * Whether this account's word on a file's photo goes into its record: it owns the drive, manages the
     * family, or sealed the name there now. The server ignores anyone else's with a new version
     * (nameToPublish in packages/db/src/drive.ts). It keeps each name they would replace, for the owner's
     * device to look into, and a hundred at most: two people taking turns at one file would use them up,
     * and then neither could rename it. Decided by who saves and who sealed the name, so that it says
     * nothing of what the file is.
     */
    function saysPhoto(node: DriveNode) {
        const holder = options.view
            ? options.manages?.() === true
            : node.workspaceId === ownWorkspaceId();
        return holder || (currentUserId !== undefined && node.metadataSigner?.id === currentUserId);
    }
    /*
     * A replaced file's record with the `photo` value, size and date of the version that replaces it,
     * everything else as it is: goes in with that version (CompletedNameInput). None for a record that
     * did not open, whose name would be lost.
     *
     * None either where it isn't this person's to say (`saysPhoto`).
     */
    async function sealPhotoRecord(
        node: DriveNode,
        photo: string,
        { size, modified }: Pick<NodeMetadata, 'size' | 'modified'>,
    ) {
        if (!saysPhoto(node) || !node.metadata) return undefined;
        const attributes = { ...node.metadata.attributes, [PHOTO_ATTRIBUTE]: photo };
        return sealRecord(node, { ...node.metadata, size, modified, attributes });
    }
    /*
     * An item's envelope for the worker to open again as a write is prepared, which then names the
     * item's change number (SeenChange in api.ts) only if the key it wraps or seals under is the one
     * in there: not one opened earlier, from a row that has been replaced since. Undefined for an item
     * with no number (someone else's share), which names none.
     */
    function seenRow(node: NodeView) {
        return node.changeSeq === null ? undefined : keyOfRow(node);
    }
    function keyOfRow(node: NodeView) {
        const { parentKeyEpoch, keyEnvelope } = node;
        return { parentId: parentRef(node), parentKeyEpoch, keyEnvelope };
    }
    /*
     * One item as the server has it now, its key opened again; undefined when it isn't there. With
     * `listings`, a folder already listed for it is taken from there (one listing for a download's files).
     */
    async function lookAgain(
        node: Pick<DriveNode, 'workspaceId' | 'id' | 'parentId' | 'kind'>,
        listings?: Map<string, Promise<FolderListing>>,
    ): Promise<DriveNode | undefined> {
        // A file shared on its own has no folder here to list: its share says what it is now.
        if (inOthersDrive(node.workspaceId)) {
            const mount = (await mountShares(true)).find((each) => each.node.id === node.id);
            if (mount) return mount.node;
        }
        if (node.kind === 'folder') return (await listFolder(node.id)).folder;
        const parent = node.parentId!;
        let listing = listings?.get(parent);
        if (!listing) {
            listing = listFolder(parent);
            listings?.set(parent, listing);
            listing.catch(() => listings?.delete(parent));
        }
        return (await listing).children.find((child) => child.id === node.id);
    }

    /*
     * The version of a file a row names as the server has it now, checked, for one whose content key
     * didn't open (row-now.ts): often the file's current one still, or an earlier one picked, or one
     * replaced since. An earlier one only as Versions lists and checks it. Undefined when it isn't
     * there, or may not stand for the row (checkedAsShown).
     */
    async function versionNow(
        node: DriveNode,
        listings?: Map<string, Promise<FolderListing>>,
    ): Promise<DriveNode | undefined> {
        const id = node.currentVersion?.id;
        let now = await lookAgain(node, listings);
        if (!now) return undefined;
        if (now.currentVersion?.id !== id) {
            const version = (await versions(now)).find((each) => each.id === id);
            if (!version) return undefined;
            const metadata = now.integrity === PENDING ? null : (now.integrity?.metadata ?? null);
            const integrity = metadata && { metadata, version: version.integrity };
            now = { ...now, currentVersion: version, content: node.content, integrity };
        } else if (now.integrity === PENDING)
            now = { ...now, integrity: (await verify([now])).get(now.id) ?? null };
        return checkedAsShown(node, now, currentUserId) ? now : undefined;
    }

    /*
     * Moves one node under `destination`, whose key must already be open. The node's key goes
     * wrapped under the destination's, naming its epoch, which the server checks (moveNode): a
     * key from before a rotation never replaces the node's current one. Where this tab's own key
     * change re-keyed either since the person let go, both are looked up and it goes again, from
     * where they saw it only; re-keyed by another device, it is refused, and they look again.
     */
    async function move(node: DriveNode, destination: DriveNode) {
        const startedIn = session;
        const deadline = Date.now() + PRESSED_WAIT_MS;
        for (let item = node, into = destination, again = 4; ;) {
            try {
                return await moveOnce(item, into);
            } catch (error) {
                // As for a share (`grantSeen`): caught by the next batch, it goes again.
                const held = heldByKeys(error) && Date.now() < deadline;
                if (!keyMoved(error) || (!held && again-- === 0)) throw error;
                await pastKeyChange(node.workspaceId, startedIn, deadline);
                const now = await lookAgain(item).catch(() => undefined);
                const there = await lookAgain(into).catch(() => undefined);
                if (session !== startedIn) throw new WriteRefused(DRIVE_CLOSED);
                if (!there || now?.parentId !== node.parentId) throw error;
                const ours = [
                    [item, now],
                    [into, there],
                ].every(
                    ([was, is]) =>
                        was!.keyEpoch === is!.keyEpoch || rekeyedHere.get(is!.id) === is!.keyEpoch,
                );
                // Renamed, or given a new version, where it was: the same item, at its new number.
                const moved =
                    now.keyEpoch !== item.keyEpoch ||
                    there.keyEpoch !== into.keyEpoch ||
                    now.changeSeq !== item.changeSeq;
                if (!ours || !(moved || held)) throw error;
                item = now;
                into = there;
            }
        }
    }
    async function moveOnce(node: DriveNode, destination: DriveNode) {
        const ws = node.workspaceId;
        // Never under a key a walk's batch holds pending in `destination` (walk-holds.ts).
        // Confirmed before the hold is taken: nothing waits on the server holding a walk up.
        await ready(ws);
        const { keyEnvelope, seen } = await holdFolder(worker, ws, destination, () =>
            rpc('driveRewrapNode', {
                workspaceId: ws,
                nodeId: node.id,
                parentId: destination.id,
                parentKeyEpoch: destination.keyEpoch,
                keyEpoch: node.keyEpoch,
                row: seenRow(node),
            }),
        );
        const result = await api.move(ws, node.id, {
            parentId: destination.id,
            parentKeyEpoch: destination.keyEpoch,
            keyEnvelope,
            keyEpoch: node.keyEpoch,
            ...(seen ? { changeSeq: node.changeSeq!, sameKey: true } : {}),
        });
        return (await decorate([result.node]))[0]!;
    }

    /*
     * What the server kept when someone else's move or rename replaced it (kept.ts), one bounded pass:
     * honest moves confirmed, a lost key or name put back, and new keys for the item after that. Only
     * for the owner, or a manager in a family folder; the server refuses anyone else.
     */
    let keptWait = newWait();
    const keptPass = createKeptPass({
        api,
        judge: (workspaceId, page) => rpc('driveJudgeKept', { workspaceId, page }),
        open: (folders) => decorate(folders),
        async putBack(node, to) {
            const ws = node.workspaceId;
            await ready(ws);
            // The page said where the server stands: what else changed is filed first (rule 9).
            await admitQueued(ws);
            const { keyEnvelope } = await holdFolder(worker, ws, to, () =>
                rpc('driveRewrapNode', {
                    workspaceId: ws,
                    nodeId: node.id,
                    parentId: to.id,
                    parentKeyEpoch: to.keyEpoch,
                    keyEpoch: node.keyEpoch,
                    kept: true,
                }),
            );
            // The number of the row the key was found wrong in, and never `sameKey`.
            const result = await api.move(ws, node.id, {
                parentId: to.id,
                parentKeyEpoch: to.keyEpoch,
                keyEnvelope,
                keyEpoch: node.keyEpoch,
                changeSeq: node.changeSeq!,
            });
            remember([result.node]);
            return result.node;
        },
        async rename(node, was, metadata) {
            const ws = node.workspaceId;
            await admitQueued(ws);
            // Signed by what the record it comes from verifies as. Not refused as a person's rename is: nobody asked
            // for it, and the item has no name that opens until then.
            const signAs = await putBackForm({ ...node, ...was, currentVersion: null }, keptWait);
            const { metadataEnvelope, metadataSignature } = await rpc('driveSealMetadata', {
                workspaceId: ws,
                nodeId: node.id,
                kind: node.kind,
                keyEpoch: node.keyEpoch,
                metadataVersion: node.metadataVersion + 1,
                metadata,
                signAs,
                kept: true,
            });
            const result = await api.rename(ws, node.id, {
                metadataVersion: node.metadataVersion,
                keyEpoch: node.keyEpoch,
                metadataEnvelope,
                metadataSignature,
                changeSeq: node.changeSeq!,
            });
            return result.node;
        },
    });
    // One for a whole pass: once the server didn't answer in time, no other item of it waits.
    const settleKept: typeof keptPass = (...asked) => {
        keptWait = newWait();
        return keptPass(...asked);
    };
    /*
     * What a member's batch of a key change replaced in this family folder (replaced.ts), one bounded
     * pass: what is the same confirmed, and the rest put back in a key change. For a manager.
     */
    const replacedTrust = (judging = false, records?: NamedRecord[], wait?: ActWait) => {
        if (!options.rotationTrust) throw new Error('Only a family folder has any of this.');
        return options.rotationTrust(judging, records, wait);
    };
    const judgeReplaced = (
        workspaceId: string,
        page: ReplacedPage,
        wait: ActWait,
        changing = false,
    ) =>
        inAct(wait, workspaceId, async () => {
            const halves = await gathered.halvesFor(workspaceId, signaturesInReplaced(page), wait);
            return rpc('driveJudgeReplaced', {
                workspaceId,
                page: replacedInput(page),
                grants: page.grants,
                // What goes back, and how it is signed, is judged by who wrote it.
                group: { ...(await replacedTrust(true, namedInReplaced(page), wait)), ...halves },
                changing,
            });
        });
    /* What this device can open there (ReplacedPass `reach`). */
    const replacedReach = async (workspaceId: string) =>
        (await rpc('driveReplacedReach', { workspaceId, group: await replacedTrust() })).reach;
    let replacedWait = newWait();
    const replacedPass = createReplacedPass({
        api,
        reach: replacedReach,
        judge: (workspaceId, page) => judgeReplaced(workspaceId, page, replacedWait),
        settle: (workspaceId, item) => rpc('driveSettleReplaced', { workspaceId, ...item }),
    });
    const settleReplaced: typeof replacedPass = (...asked) => {
        replacedWait = newWait();
        return replacedPass(...asked);
    };
    /*
     * New keys for an item a pass put right (`settleKept`): `rotate`, after finishing the key change
     * this drive already had running, which the very item may have held up. `busy` when that one
     * can't finish, and `unopened` when this one can't: either holds up every other. In a family
     * folder a running change is the family's to walk (lib/families/family-work.ts). `waited`: another
     * walk of the drive came first, and may have been of something the item is in. `already`: it was, or
     * another tab or device came first, and nothing was walked here.
     */
    async function changeKeptKeys(
        node: NodeView,
        waited = false,
    ): Promise<'rekeyed' | 'already' | 'busy' | 'unopened' | 'outdated' | 'refused'> {
        const ws = node.workspaceId;
        const stillOpen = whileOpen();
        /* What a walk that stopped says of it: that it can't finish, unless something passing stopped it. */
        const stopped = (error: unknown) => {
            stillOpen();
            if (
                error instanceof DriveApiError ||
                error instanceof TypeError ||
                isUnsent(error) ||
                passesByItself(error)
            )
                throw error;
            return error instanceof RotationOutdatedError ? 'outdated' : 'unopened';
        };
        const settled = async () => {
            const { items } = await api.kept(ws, { item: node.id });
            stillOpen();
            return !items.length;
        };
        if (waited && (await settled())) return 'already';
        if (options.view) {
            const result = await rekeyItem(ws, node.id, {
                ...(node.frozen ? { frozen: true } : {}),
                repair: true,
            }).catch(stopped);
            return result === 'top' ? 'refused' : result;
        }
        try {
            await rotate(node, undefined, undefined, node.frozen);
            return 'rekeyed';
        } catch (error) {
            if (error instanceof RotationRefusedError) return 'refused';
            if (!(error instanceof DriveApiError) || error.code !== 'rotating')
                return stopped(error);
        }
        try {
            stillOpen();
            const { rotation } = await api.workspace();
            stillOpen();
            if (rotation) await walkRotation(rotation);
            stillOpen();
            // It may have been in that one.
            if (await settled()) return rotation ? 'rekeyed' : 'already';
            await rotate(node, undefined, undefined, node.frozen);
            return 'rekeyed';
        } catch (error) {
            if (error instanceof RotationRefusedError) return 'refused';
            if (error instanceof DriveApiError && error.code === 'rotating') return 'busy';
            return stopped(error) === 'outdated' ? 'outdated' : 'busy';
        }
    }
    /*
     * Frozen items a look on this device found nothing opens, at the change number each had then: only
     * those may be deleted forever from where they are said not to open. A server's word is not enough.
     */
    const shutHere = new Map<string, number>();
    /* Whether this device found that nothing opens the item as it is now. */
    const opensNowhere = (node: Pick<NodeView, 'id' | 'changeSeq' | 'frozen'>) =>
        node.frozen === true && node.changeSeq !== null && shutHere.get(node.id) === node.changeSeq;
    /*
     * One frozen item, looked at with everything kept for it: the row as the server has it, in the Trash
     * too, and what was found. Null when the server has it no more.
     */
    async function lookAtOne({ workspaceId: ws, id }: NodeView) {
        const look = () => api.lookAt(ws, { items: [id], had: [] });
        // Too many looks in a minute: a rest, and once more.
        const page = await look().catch(async (error: unknown) => {
            if (!(error instanceof DriveApiError) || error.status !== 429) throw error;
            await new Promise((done) => setTimeout(done, LOOK_REST_MS));
            return look();
        });
        const { looks } = await rpc('driveLookNodes', {
            workspaceId: ws,
            page: lookInput(page),
            fresh: true,
        });
        const [verdict] = looks;
        const row = page.items[0]?.node;
        if (!verdict || !row) return null;
        const shut = verdict.do === 'freeze' && verdict.sure;
        if (shut) shutHere.set(id, verdict.changeSeq);
        return { row, changeSeq: verdict.changeSeq, opens: verdict.do === 'rekey', shut };
    }
    /*
     * Delete forever, for a frozen item a look here found nothing opens. Another device may have given it
     * a key that opens since it was listed, so it is looked at again in the Trash, and goes only as that
     * look found it. `opens`: nothing was deleted, and it is where it was; `in-trash`: the same, but it
     * is in the Trash. With more waiting in it than `waiting`, sent through links, it is where it was too,
     * the server's refusal is thrown, and `back` hears of it as it is now, for the next answer to be about.
     */
    async function deleteShut(
        node: DriveNode,
        waiting?: WaitingTold[],
        back: (node: DriveNode) => void = () => {},
    ): Promise<'deleted' | 'opens' | 'in-trash'> {
        const ws = node.workspaceId;
        const changed = () =>
            new DriveApiError('This item changed since you last saw it.', 'stale', 409);
        if (!opensNowhere(node)) throw changed();
        const trashedAt = node.trashedAt ? null : (await api.trash(ws, node.id)).node.trashedAt;
        let trashed = true;
        // Changed as it goes, it is looked at once more.
        for (let tries = 0; tries < 2; tries++) {
            const now = await lookAtOne(node);
            if (!now) throw changed();
            trashed = now.row.trashedAt !== null;
            if (now.opens) {
                if (!trashed) return 'opens';
                // Put in the Trash by someone else since: theirs to take out.
                if (now.row.trashedAt !== trashedAt) return 'in-trash';
                return restore(withPlace(node, now.row)).then(
                    () => 'opens' as const,
                    () => 'in-trash' as const,
                );
            }
            if (!now.shut) break;
            const [answer] = (
                await sendAdmitted(
                    ws,
                    undefined,
                    () =>
                        server.purgeFrozen(ws, { id: node.id, changeSeq: now.changeSeq }, waiting),
                    { waits: true },
                ).catch(async (error: unknown) => {
                    // Put in the Trash for this alone, so taken out again before they are asked again, and
                    // looked at where it is, or they couldn't answer.
                    if (waitingNow(error)) {
                        if (trashedAt && now.row.trashedAt === trashedAt)
                            await restore(withPlace(node, now.row)).catch(() => {
                                throw new DriveApiError('It’s in the Trash.', 'stale', 409);
                            });
                        const again = await lookAtOne(node).catch(() => null);
                        if (again) back(withPlace(node, again.row));
                    }
                    throw error;
                })
            ).results;
            if (answer?.status === 'purged') {
                shutHere.delete(node.id);
                return 'deleted';
            }
            if (answer?.status !== 'refused') throw changed();
            // Put back by someone else as it went, or changed: another look says which.
            if (answer.reason !== 'changed' && answer.reason !== 'not-trashed')
                throw new DriveApiError(answer.message, 'conflict', 409);
        }
        throw trashed ? new DriveApiError('It’s in the Trash.', 'stale', 409) : changed();
    }
    /* The item with that one of its kept names. */
    function withName(item: LookPage['items'][number], version: number) {
        const name = item.names.find((each) => each.metadataVersion === version)!;
        return {
            ...item.node,
            metadataVersion: name.metadataVersion,
            metadataEnvelope: name.metadataEnvelope,
            metadataSigner: name.metadataSigner,
            metadataSignature: name.metadataSignature,
            metadataRekey: name.metadataRekey,
            currentVersion: null,
        };
    }
    /*
     * Try again, for a frozen item: a look first, and new keys only if it opens now. `opened`, `shut`
     * (nothing opens it, for certain), or `unsure` (something was out of reach, or isn't this app's to
     * read).
     */
    async function tryAgain(
        node: NodeView,
    ): Promise<'opened' | 'shut' | 'unsure' | 'busy' | 'outdated'> {
        const ws = node.workspaceId;
        const stillOpen = whileOpen();
        await ready(ws);
        const now = await lookAtOne(node);
        stillOpen();
        if (!now?.opens) return now?.shut ? 'shut' : 'unsure';
        // Not frozen any more: another tab or device came first, and may have given it its new keys.
        const outcome = await changeKeptKeys(now.row, !now.row.frozen);
        if (outcome === 'rekeyed' || outcome === 'already') return 'opened';
        return outcome === 'busy' || outcome === 'outdated' ? outcome : 'unsure';
    }
    /*
     * The keys kept for this workspace's items, opened in the worker for a key change that met
     * something it can't open: what a device that had a swapped key sealed opens with nothing else.
     * False when there are none, or this account may not read them.
     */
    async function openKept(ws: string) {
        let any = false;
        try {
            let after: string | undefined;
            for (let pages = 0; pages < KEPT_PAGES_FOR_WALK; pages++) {
                const page = await api
                    .kept(ws, after ? { after } : {})
                    .catch(async (error: unknown) => {
                        // Too many questions in a minute: a rest, and the same page again.
                        if (!(error instanceof DriveApiError) || error.status !== 429) throw error;
                        await new Promise((done) => setTimeout(done, LOOK_REST_MS));
                        return null;
                    });
                if (!page) continue;
                // One that can't be judged opens nothing more: the walk ends as it would have.
                const judged =
                    page.items.length > 0 &&
                    (await rpc('driveJudgeKept', { workspaceId: ws, page }).catch(() => null));
                if (judged) any = true;
                if (!page.nextCursor) break;
                after = page.nextCursor;
            }
        } catch (error) {
            // A member who doesn't manage the family, or a server from before this, is told of none.
            // Nor is it a reason to call the change failed where the feed says nothing is kept. Where
            // something is, what didn't open may be fine, and must not be said to be beyond help.
            const told = error instanceof DriveApiError && notServed(error);
            if (!told && keptWaiting !== false) throw error;
        }
        return any;
    }

    /*
     * What a file's sealed `photo` value says of its bytes, when this account sealed it itself; null for
     * any other, one that can't be read included. It goes into a new value under this account's tag, and
     * whoever may write to the file could have written anything into theirs (@hushos/crypto/photo).
     */
    async function photoOf(node: DriveNode) {
        const photo = await openPhotoOf(node);
        return photo?.state === 'open' && photo.own ? photo.details : null;
    }
    async function openPhotoOf(node: DriveNode) {
        return (await openPhotos([node]))[0] ?? null;
    }
    /*
     * What the files' `photo` values say, whoever sealed them, in the order given: null for a file
     * without one, and for one that couldn't be asked about here. All of one workspace.
     */
    async function openPhotos(nodes: readonly DriveNode[]): Promise<(OpenedPhoto | null)[]> {
        const asked = nodes.flatMap((node) => {
            const photo = node.metadata?.attributes?.[PHOTO_ATTRIBUTE];
            const version = node.currentVersion;
            return photo && version
                ? [{ nodeId: node.id, version: versionEnvelopeOf(version), photo }]
                : [];
        });
        if (!asked.length) return nodes.map(() => null);
        // Photos asks batch by batch as the tree opens, which would otherwise wait at each.
        const { photos } = await rpc(
            'driveOpenPhotos',
            { workspaceId: nodes[0]!.workspaceId, files: asked },
            { build: true },
        );
        const opened = new Map(asked.map(({ nodeId }, index) => [nodeId, photos[index] ?? null]));
        return nodes.map(({ id }) => opened.get(id) ?? null);
    }
    /*
     * This device's sealed copy of what Photos draws (photos.ts), beside the rows it is of: a family
     * folder's is answered only where the folder itself may be drawn before the server is asked.
     */
    async function keptPhotoIndex(workspaceId: string) {
        return (await options.mirror?.photoIndex?.(workspaceId, Boolean(options.view))) ?? null;
    }
    async function keepPhotoIndex(workspaceId: string, sealed: Uint8Array) {
        if (catalogueWorkspace === workspaceId && pulledInto !== undefined)
            await options.mirror?.keepPhotoIndex?.(workspaceId, sealed, pulledInto);
    }
    /*
     * Whether a file's record says when or where its photo was taken and `said`, of the bytes that are to
     * replace it, doesn't: "Remove location and camera details". The record's value may be one that
     * doesn't open, of a version before (payPhoto): then it is for any photo or video that has neither.
     */
    async function takesOut(node: DriveNode, said: Pick<PhotoDetails, 'kind' | 'taken' | 'place'>) {
        if (node.metadata && !node.metadata.attributes?.[PHOTO_ATTRIBUTE]) return false;
        const old = await openPhotoOf(node);
        const where = ({ place }: Pick<PhotoDetails, 'place'>) =>
            place.state === 'at' ? `${place.latitudeE6},${place.longitudeE6}` : null;
        const when = ({ taken }: Pick<PhotoDetails, 'taken'>) =>
            'at' in taken
                ? [taken.state, taken.at, 'offsetMinutes' in taken && taken.offsetMinutes].join()
                : null;
        const [place, time] = [where(said), when(said)];
        if (old?.state !== 'open')
            return (said.kind === 'picture' || said.kind === 'video') && !place && !time;
        const [placeThen, timeThen] = [where(old.details), when(old.details)];
        return (
            (placeThen !== null && placeThen !== place) || (timeThen !== null && timeThen !== time)
        );
    }
    /*
     * The record a new version was owed (OwedPhoto in ./transfers.ts), sealed over the file as the server
     * has it now. `other`: that version isn't there. The file has another one, or is no longer in its
     * folder, so it owes nothing; or the one that is owed is still on its way. `refused`: the record isn't
     * this person's to write (`saysPhoto`).
     */
    async function payPhoto(owed: OwedPhoto): Promise<'paid' | 'other' | 'refused' | 'waits'> {
        await ready(owed.workspaceId);
        const now = await lookAgain({ ...owed, id: owed.nodeId, kind: 'file' }).catch(
            (error: unknown) => {
                // Its folder, or the share it came from, is gone.
                if (error instanceof DriveApiError && error.status === 404) return undefined;
                throw error;
            },
        );
        if (now?.currentVersion?.id !== owed.versionId) return 'other';
        if (!saysPhoto(now)) return 'refused';
        const { metadata } = now;
        if (!metadata) return 'waits';
        if (metadata.attributes?.[PHOTO_ATTRIBUTE] === owed.photo) return 'paid';
        const { name } = metadata;
        await reseal(now, ({ attributes, ...others }) => ({
            ...others,
            name,
            attributes: { ...attributes, [PHOTO_ATTRIBUTE]: owed.photo },
        }));
        return 'paid';
    }

    /*
     * Copies one file into `destination` (whose key is open) under `name`: the
     * worker rewraps the content key under a fresh node key, and the server
     * shares the object. Nothing is downloaded or re-uploaded.
     */
    async function copyFile(
        node: DriveNode,
        destination: DriveNode,
        name: string,
        wait: ActWait = newWait(),
        /* Whoever waits where the drive has no room yet (making-room.ts); without, that is an error like others. */
        room?: RoomWait,
    ) {
        const startedIn = session;
        const ws = destination.workspaceId;
        stillIn(wait, ws, sitting);
        const version = node.currentVersion;
        if (node.kind !== 'file' || !version) throw new Error(`“${node.name}” has no content yet.`);
        const { from } = await api.allocateEpochs(ws, 1);
        const { id, seed } = await newId('node', ws);
        const { id: versionId, seed: versionIdSeed } = await newId('version', ws);
        // A failure to load them is said here, before anything waits; who they are is asked again below.
        await trustedSigners();
        // Never under a key a walk's batch holds pending in `destination` (walk-holds.ts).
        // Confirmed before the hold is taken: nothing waits on the server holding a walk up.
        await ready(ws);
        /* As checkRecords has `whole`: the worker would go on by whom this person knows. */
        const checkedBy = (row: DriveNode) =>
            inAct(wait, ws, async () => {
                const of = [signedToCopy(row)];
                const evidence = await evidenceOf(ws, of, wait);
                if (evidence.short) throw new RecordShort();
                const group = await options.rotationTrust?.(true, namedInNodes(of), wait);
                if (group?.unanswered?.length) throw new RecordShort();
                return { ...evidence, group };
            });
        type Checked = Awaited<ReturnType<typeof checkedBy>>;
        const sealFrom = async (row: DriveNode, { halves, writers, group }: Checked) => {
            const signed = signedNodeOf(row, [row.currentVersion!]);
            return rpc('driveCopyFile', {
                workspaceId: ws,
                // The source's records are checked in the worker before anything is re-signed.
                signers: await lastBeforeSeal(ws, startedIn, trustedSigners),
                source: {
                    nodeId: node.id,
                    ...versionEnvelopeOf(row.currentVersion!),
                    metadataVersion: signed.metadataVersion,
                    metadataEnvelope: signed.metadataEnvelope,
                    metadataSigner: signed.metadataSigner,
                    metadataSignature: signed.metadataSignature,
                    signer: signed.versions?.[0]?.signer ?? null,
                    signature: signed.versions?.[0]?.signature ?? null,
                    // A re-keyed source is judged on its writer's record (family folders, rekeyedFor).
                    keyEpoch: signed.keyEpoch,
                    metadataRekey: signed.metadataRekey ?? null,
                    rekey: signed.versions?.[0]?.rekey ?? null,
                },
                node: {
                    id,
                    parentId: destination.id,
                    parentKeyEpoch: destination.keyEpoch,
                    keyEpoch: from,
                    metadata: {
                        ...(node.metadata ?? { mime: null, size: null, modified: null }),
                        name: checkName(name),
                    },
                },
                versionId,
                ...(group
                    ? { group: { ...group, ...(halves ? { halves } : {}) } }
                    : { ...(halves ? { halves } : {}), ...(writers ? { writers } : {}) }),
            });
        };
        // The source's row is read again with no hold taken: a walk may be waiting for it.
        const sealed = await fromRowNow(
            node,
            (row) => versionNow(row),
            async (row) => {
                // Before the hold: what the server may never bring keeps no walk waiting. Of this row, which may
                // name others than the one that was asked for.
                const checked = await checkedBy(row);
                return holdFolder(worker, ws, destination, () => sealFrom(row, checked));
            },
        );
        if (session !== startedIn) throw new Error('Unlock your account first.');
        const { signal } = closed;
        const check = wantedIn(startedIn, () => notCancelled(room));
        const copy: DriveApi['copy'] = (...it) =>
            onceRoom(room, signal, () =>
                sendAdmitted(ws, undefined, () => server.copy(...it), { check }),
            );
        const result = await copy(ws, node.id, {
            sourceVersionId: version.id,
            node: {
                id,
                idSeed: seed,
                parentId: destination.id,
                parentKeyEpoch: destination.keyEpoch,
                keyEpoch: from,
                keyEnvelope: sealed.keyEnvelope,
                metadataEnvelope: sealed.metadataEnvelope,
                metadataSignature: sealed.metadataSignature,
            },
            versionId,
            versionIdSeed,
            contentKeyEnvelope: sealed.contentKeyEnvelope,
            versionSignature: sealed.versionSignature,
            keyId: sealed.keyId,
        });
        return (await decorate([result.node]))[0]!;
    }

    /* What a copy of it is checked by: its name, and a file's present version. */
    const signedToCopy = (node: DriveNode) =>
        signedNodeOf(node, node.currentVersion ? [node.currentVersion] : []);
    /* As many as mostly takes the server one round of requests (evidence.ts), so whether it answers is soon known. */
    const AHEAD_BATCH = 128;
    /*
     * Every record in version 2 of `nodes` and of all that is in them, checked before the first of them is made again:
     * a copy that stopped at one halfway would leave a part of itself. Each batch has a wait of its own, and notes what
     * it asked for together, for what is made to ask by the same batches (act-wait.ts): they are in the order copyTree
     * goes. Throws RECORD_UNSURE where something is missing, and looks no further; where one can't be told with
     * everything here, only once the rest were asked about too (`refusals`).
     *
     * The server is asked for nothing but halves and keys that the copy itself wouldn't ask for: a folder this device
     * has is looked through here, and one it hasn't is listed once, for this and for the copy (`children`).
     * `wanted` is asked before each folder, page and batch, and throws once nobody wants it any more.
     */
    async function checkAhead(
        nodes: readonly DriveNode[],
        wait: ActWait = newWait(),
        wanted: () => void = () => {},
    ) {
        // Also of records in version 1, of which nothing is asked.
        for (const { workspaceId } of nodes) stillIn(wait, workspaceId, sitting);
        const inside = new Map<string, DriveNode[]>();
        const childrenOf = async (folder: DriveNode) => {
            const here =
                catalogueState.phase === 'ready' ? settledListing(folder.id)?.children : undefined;
            if (here) return here;
            moreWait(wait);
            return (await listFolder(folder.id, wait, wanted)).children;
        };
        const byDrive = new Map<string, DriveNode[]>();
        const note = (node: DriveNode) => {
            if (!signsLonger(signedToCopy(node))) return;
            const rows = byDrive.get(node.workspaceId);
            if (rows) rows.push(node);
            else byDrive.set(node.workspaceId, [node]);
        };
        for (const node of nodes) {
            note(node);
            const stack = node.kind === 'folder' ? [node] : [];
            while (stack.length) {
                const folder = stack.pop()!;
                wanted();
                const children = await childrenOf(folder);
                inside.set(folder.id, children);
                for (const child of children) {
                    note(child);
                    if (child.kind === 'folder') stack.push(child);
                }
            }
        }
        const untold = refusals();
        for (const rows of byDrive.values())
            for (let at = 0; at < rows.length; at += AHEAD_BATCH) {
                wanted();
                const some = rows.slice(at, at + AHEAD_BATCH);
                gathered.together(some.map(signedToCopy), wait);
                const checked = await checkAllToSign(some, wait);
                for (const node of some)
                    await untold.of(() => refuseUntold(node, checked.get(node.id) ?? null));
            }
        untold.over();
        return {
            wait,
            /* How many there are of them, all that is in them included. */
            items: nodes.length + [...inside.values()].flat().length,
            /* What was checked, and nothing that came into the folder since. */
            children: async (folder: DriveNode) =>
                inside.get(folder.id) ?? (await listFolder(folder.id)).children,
        };
    }

    type CheckedAhead = Awaited<ReturnType<typeof checkAhead>>;
    /*
     * Copies a file or a whole folder into `destination`, node by node: the
     * server has no key to rewrap a subtree with, so a folder copy is the
     * client walking it, creating each folder and copying each file, reporting
     * progress as it goes. `name` is what the top item is called at the
     * destination. Returns how many items were made.
     */
    async function copyTree(
        node: DriveNode,
        destination: DriveNode,
        name: string,
        onProgress?: (done: number) => void,
        /* Checked with others of the same act. */
        checked?: CheckedAhead,
        room?: RoomWait,
    ) {
        let done = 0;
        const tick = () => onProgress?.(++done);
        const ahead = checked ?? (await checkAhead([node], undefined, () => notCancelled(room)));
        if (node.kind === 'file') {
            await copyFile(node, destination, name, ahead.wait, room);
            tick();
            return done;
        }
        // A folder's name is re-signed as this person's only when the source's verified
        // (and stays saved only when it verified as saved from a link), checked now: never the
        // verdict its row was listed with.
        const signAs = (folder: DriveNode) => async () =>
            formToSignAgain((await checkToSign(folder, null))?.metadata, nameRow(folder));
        // An album's cover names a photo of this one: its copy's is chosen once that is there.
        const copyFolder = async (source: DriveNode, into: DriveNode, called: string) => {
            stillIn(ahead.wait, into.workspaceId, sitting);
            // Waited for here, since `signAs` runs with the folder held. The worker remembers what held.
            if (signsLonger(signedNodeOf(source, []))) await checkToSign(source, ahead.wait);
            const [target] = await createFolderPath(into, [called], {
                signAs: signAs(source),
                attributes:
                    source.metadata?.attributes && withCover(source.metadata.attributes, null),
                // Cancel may have been pressed while it was sealed, or signed.
                stillWanted: () => notCancelled(room),
            });
            return { source, target: target! };
        };
        const top = await copyFolder(node, destination, name);
        tick();
        const stack = [top];
        while (stack.length) {
            const { source, target } = stack.pop()!;
            for (const child of await ahead.children(source)) {
                notCancelled(room);
                if (child.kind === 'folder')
                    stack.push(await copyFolder(child, target, child.name));
                else if (child.currentVersion) {
                    const copy = await copyFile(child, target, child.name, ahead.wait, room);
                    // The album is whole without it: the newest is on its front.
                    if (child.id === chosenCover(source))
                        await chooseCover(target, copy.id, { unlessChosen: true }).catch(
                            () => undefined,
                        );
                }
                tick();
            }
        }
        return done;
    }

    /*
     * What `read` lists of a file, and each version opened. This device may hold the file's key from before a key
     * change, or the list be from before it: then both again.
     */
    async function openedVersions<Page extends { listed: HistoryRow[] }>(
        asked: DriveNode,
        read: (node: DriveNode) => Promise<Page>,
    ) {
        let node = asked;
        let page = await read(node);
        if (!page.listed.length) return { node, page, keyEpoch: node.keyEpoch, opened: [] };
        const open = () =>
            rpc('driveOpenVersions', {
                workspaceId: node.workspaceId,
                nodeId: node.id,
                versions: page.listed.map(versionEnvelopeOf),
            });
        let { keyEpoch, versions: opened } = await open();
        if (opened.some(({ error }) => error === KEY_UNOPENED)) {
            const now = await lookAgain(node).catch(() => undefined);
            if (now) {
                node = now;
                page = await read(node);
                ({ keyEpoch, versions: opened } = await open());
            }
        }
        return { node, page, keyEpoch, opened };
    }
    type OpenedVersion = Awaited<ReturnType<typeof openedVersions>>['opened'][number];
    const contentOf = (opened: OpenedVersion): DriveContentInfo | null =>
        opened.error !== undefined
            ? null
            : { plaintextSize: opened.plaintextSize, thumbnailBytes: opened.thumbnailBytes };
    /* What a check says of a version; `checked` null for a link's visitor, who has nothing to check it by. */
    function judged(
        version: HistoryRow,
        checked: { its?: VerifiedRecords[number]['versions'][number] } | null,
    ): {
        integrity: RecordIntegrity | null;
        rekeyed: RekeyNote | null;
        waits?: true;
        listed?: Listed;
    } {
        if (!checked) return { integrity: null, rekeyed: null };
        const { its } = checked;
        return {
            ...(its?.listed ? { listed: its.listed } : {}),
            // One under a past key is what its writer signed, and there when the key ended: with only
            // the first known, nobody can say that it is as old as it says.
            integrity: (onItsList(its) && its?.integrity) || 'unchecked',
            ...(its?.waits ? { waits: true } : {}),
            rekeyed: rekeyNoteOf(version.rekey, version.signer ?? null, its?.rekey, 'unasked'),
        };
    }
    /*
     * A file's versions, current first, with sizes and dates. The sizes come
     * from each version's envelope, opened here; a version that will not open
     * lists without one.
     */
    async function versions(
        asked: DriveNode,
        /* For what is signed by it: a check that can't run is thrown, and never read as one that settled nothing. */
        sure = false,
        /* For something done with version `of`: how long it waits (checkRecords). */
        act: Pick<CheckOptions, 'wait' | 'of'> = {},
    ) {
        const link = viaLink(asked.workspaceId);
        const { node, page, keyEpoch, opened } = await openedVersions(asked, listVersions);
        const { listed } = page;
        if (!listed.length) return [];
        // Each version on its own: an earlier one may have been added by someone else.
        const checked = new Map<string, VerifiedRecords[number]['versions'][number]>();
        const at = asOfTrust();
        if (!link) {
            // Under the key that opened them, which may be a later one than the row's: a record a key change sealed
            // again names the epoch it is under, and with another key a past one would pass for the present one.
            const signed = signedNodeOf({ ...node, keyEpoch }, listed);
            const check = (whole = false) =>
                checkRecords(node.workspaceId, [signed], { sure, whole, ...act });
            const forSure = async () => {
                try {
                    return await surely(() => check(true));
                } catch (error) {
                    // One that isn't on the list its key was closed with goes back whoever wrote it, so what is
                    // missing of that is no matter.
                    const past = listed.some(({ id, pastKey }) => id === act.of && pastKey);
                    if (!past || !(error instanceof RecordShort)) throw error;
                    const nodes = await surely(check);
                    const its = nodes[0]?.versions.find(({ id }) => id === act.of);
                    if (its?.listed !== 'unlisted') throw error;
                    return nodes;
                }
            };
            // Not known now: every version below says so.
            const nodes = await (sure ? forSure() : check().catch(() => []));
            for (const version of nodes[0]?.id === node.id ? nodes[0].versions : [])
                checked.set(version.id, version);
        }
        return listed.map((version, index) => ({
            ...version,
            // The file's, that opened them: a look at one of them goes by it (lookAtItem).
            keyEpoch,
            ...judged(version, link ? null : { its: checked.get(version.id) }),
            ...at,
            content: contentOf(opened[index]!),
        }));
    }
    /*
     * One page of them, newest first, for a list that goes on as it is scrolled: opened, and with nothing said yet of
     * who wrote them, which `checkVersions` says of the same page.
     */
    async function versionsPage(asked: DriveNode, after?: string) {
        const { node, page, keyEpoch, opened } = await openedVersions(asked, async (now) => {
            const read = await api.history(now.workspaceId, now.id, after, false);
            return { ...read, listed: withPastKeys(read, new Map()) };
        });
        const { nextCursor, whole, versionChanges, earlier, listed } = page;
        return {
            node,
            keyEpoch,
            nextCursor,
            whole,
            versionChanges,
            earlier,
            versions: await Promise.all(
                listed.map(async (version, index) => ({
                    ...version,
                    keyEpoch,
                    content: contentOf(opened[index]!),
                    checkedOf: await checkedOf(keyEpoch, version),
                })),
            ),
        };
    }
    /* By each version's id. One that couldn't be checked says so. As any listing it asks for nothing (checkRecords). */
    async function checkVersions({
        node,
        keyEpoch,
        versions: listed,
    }: Pick<Awaited<ReturnType<typeof versionsPage>>, 'node' | 'keyEpoch' | 'versions'>) {
        const link = viaLink(node.workspaceId);
        const at = asOfTrust();
        const [its] =
            link || !listed.length
                ? []
                : await checkRecords(node.workspaceId, [
                      signedNodeOf({ ...node, keyEpoch }, listed),
                  ]).catch(() => []);
        const found = new Map(
            its?.id === node.id ? its.versions.map((version) => [version.id, version]) : [],
        );
        return new Map(
            listed.map((version) => [
                version.id,
                { ...judged(version, link ? null : { its: found.get(version.id) }), ...at },
            ]),
        );
    }
    /*
     * An earlier version as a new one on top (docs/version-history-design.md 5): the same stored bytes, its record
     * sealed again under the file's present key. After a key change that came between, the file is read again and it
     * goes once more, as long as the version it takes the place of is the one the person saw.
     */
    async function restoreVersion(
        node: DriveNode,
        versionId: string,
        /* The version that was the file when they looked: refused as `stale` once another is. */
        over = node.currentVersion?.id,
        stillWanted?: () => void,
    ) {
        const startedIn = session;
        const { id, seed } = await newId('version', node.workspaceId);
        const wait = newWait();
        for (let again = true; ; again = false) {
            await pastKeyChange(node.workspaceId, startedIn);
            try {
                return await restoreOnce(
                    node,
                    versionId,
                    over,
                    { id, seed },
                    startedIn,
                    wait,
                    stillWanted,
                );
            } catch (error) {
                if (!again || !keyMoved(error)) throw error;
            }
        }
    }
    async function restoreOnce(
        node: DriveNode,
        versionId: string,
        over: string | undefined,
        made: { id: string; seed: string },
        startedIn: number,
        wait: ActWait,
        stillWanted?: () => void,
    ) {
        const ws = node.workspaceId;
        await ready(ws);
        const now = await lookAgain(node);
        const present = now?.currentVersion?.id;
        if (!present || present !== over) throw new DriveApiError(FILE_CHANGED, 'stale', 409);
        // One shared by itself opens by its share: no folder's key here opens the row's.
        const alone = inOthersDrive(ws) && (await sharedAlone(now.id));
        const from = await lastBeforeSeal(ws, startedIn, async () =>
            (await versions(now, true, { wait, of: versionId })).find(
                (version) => version.id === versionId,
            ),
        );
        if (!from) {
            // Somebody who may only read by now isn't told of it, which doesn't mean that it is gone.
            if (!(await versionsNow(now)))
                throw new DriveApiError(
                    'You do not have permission to do that here.',
                    'forbidden',
                    403,
                );
            throw new DriveApiError('This version no longer exists.', 'not-found', 404);
        }
        // Who closed its key can't be told now: signed so, it would keep the mark for good.
        if (from.listed === 'unchecked') throw new Error(RECORD_UNSURE);
        const sealed = await rpc('driveRestoreVersion', {
            workspaceId: ws,
            nodeId: now.id,
            keyEpoch: now.keyEpoch,
            row: alone ? undefined : keyOfRow(now),
            version: versionEnvelopeOf(from),
            versionId: made.id,
            // One that isn't on the list its key was closed with is known not to be: that is no check that failed.
            signAs:
                from.listed === 'unlisted'
                    ? signatureFormFor(from.integrity)
                    : formToSignAgain(from.integrity, from),
        });
        const file = {
            nodeId: now.id,
            keyEnvelope: now.keyEnvelope,
            fromVersionId: versionId,
            expectedVersionId: present,
            versionId: made.id,
            versionIdSeed: made.seed,
            ...sealed,
        };
        const check = wantedIn(startedIn, stillWanted);
        const send = () => server.restoreVersions(ws, [file]);
        let results;
        try {
            ({ results } = await sendAdmitted(ws, undefined, send, { check }));
        } catch (error) {
            // A server that keeps no past keys hasn't got it: there the version itself takes the present one's place.
            if (!(error instanceof DriveApiError) || !noSuchRoute(error)) throw error;
            const put = () => server.restoreVersion(ws, versionId);
            const { node: back } = await sendAdmitted(ws, undefined, put, { check });
            return (await decorate([back]))[0]!;
        }
        const [result] = results;
        if (result?.status === 'restored') return (await decorate([result.node]))[0]!;
        if (!result) throw new DriveApiError(FILE_CHANGED, 'stale', 409);
        if (result.status === 'unanswered') throw result.error;
        // Read again and sent once more, as one a key change came between (keyMoved).
        const code = result.reason === 'rotating' ? 'stale' : result.code;
        throw new DriveApiError(result.message, code, 409, result.data);
    }
    /*
     * A copy this device made and didn't share, gone only while `versionId`, the version it saved, is
     * still the copy's only one, it is where and as it was made and nobody has it: `gone` (deleted, in
     * its owner's Trash, or not there any more), `changed` (someone saved over it, moved or renamed it,
     * or shared it, so it stays), or `left` (no
     * answer, refused, or a server without the route). Never the plain trash or purge, which would
     * take what someone else saved.
     */
    async function removeUnsharedCopy(
        copy: Pick<DriveNode, 'id' | 'workspaceId'>,
        versionId: string,
        /* The folder it was saved into, never the one a listing shows it in since. */
        parentId: string,
    ): Promise<'gone' | 'changed' | 'left'> {
        try {
            await sendAdmitted(
                copy.workspaceId,
                undefined,
                () =>
                    server.removeUnsharedCopy(copy.workspaceId, copy.id, versionId, {
                        parentId,
                        metadataVersion: CREATED_METADATA_VERSION,
                    }),
                { waits: true },
            );
            return 'gone';
        } catch (error) {
            if (!(error instanceof DriveApiError)) return 'left';
            if (error.code === 'stale') return 'changed';
            return error.status === 404 && error.code === 'not-found' ? 'gone' : 'left';
        }
    }
    /* Every earlier version of it, or none: refused as `stale` once the file isn't as `seen` any more. */
    async function discardHistory(
        node: Pick<DriveNode, 'id' | 'workspaceId'>,
        currentId: string,
        seen: { versionChanges: number; versions?: number },
        stillWanted?: () => void,
    ) {
        return sendAdmitted(
            node.workspaceId,
            undefined,
            () => server.discardHistory(node.workspaceId, node.id, currentId, seen),
            { waits: true, check: stillWanted },
        );
    }
    async function discardVersion(
        node: DriveNode,
        versionId: string,
        whileCurrent?: string,
        stillWanted?: () => void,
    ) {
        await sendAdmitted(
            node.workspaceId,
            undefined,
            () => server.discardVersion(node.workspaceId, versionId, whileCurrent),
            { waits: true, check: stillWanted },
        );
    }

    /*
     * Shares. Owners seal a node's key to a contact's identity key with a role;
     * grantees mount what was shared with them as roots of their own, opening
     * each envelope with the granter's key the app has decided to trust.
     */
    async function share(
        node: DriveNode,
        contact: { userId: string } & TrustedGrantee,
        role: ShareRole,
        bound: GrantOptions = {},
    ) {
        let used: string | undefined;
        const grant = (to: TrustedGrantee) =>
            grantSeen(node, (now, startedIn) => {
                used = identityUsed();
                return shareOnce(now, { ...to, userId: contact.userId }, role, bound, startedIn);
            });
        try {
            return await grant(contact);
        } catch (error) {
            // The item is as it was shown: then the keys may be what moved, by an upgrade just now,
            // this account's own or theirs. Both are asked for before anything is sealed again: the
            // server tells only the forms apart, so a share to keys they replaced would be taken.
            // Without theirs asked again, or an answer about this account's own, the refusal stands.
            if (!bound.keysAgain || !(error instanceof Error) || !stillAsShown.has(error))
                throw error;
            const moved = await identityMoved(used).catch(() => null);
            if (moved === null) throw error;
            const now = await bound.keysAgain().catch((cause: unknown) => {
                throw markUnsent(cause);
            });
            if (!moved && now.kemPublicKey === contact.kemPublicKey) throw error;
            return grant(now);
        }
    }
    /*
     * A share or a link of `node` as it was shown. The server refuses one that names a row it has
     * moved past. The item is then looked up, and sealed and sent again only while its name and
     * contents are still the ones shown: someone else sharing it, or a key change, moves the number
     * too. A key change of this tab's own is waited out first (`pastKeyChange`), so what is sealed
     * and what is named are the row it left. A refusal that looking again doesn't explain is the
     * answer (`stillAsShown`).
     */
    const stillAsShown = new WeakSet<Error>();
    async function grantSeen<T>(
        node: DriveNode,
        send: (node: DriveNode, startedIn: number) => Promise<T>,
    ) {
        const startedIn = session;
        const deadline = Date.now() + PRESSED_WAIT_MS;
        let now = node;
        for (let again = 3; ;) {
            try {
                return await send(now, startedIn);
            } catch (error) {
                // Caught by the change's next batch between the seal and the send: nothing was sent,
                // and it goes again however many batches there are, until `deadline`.
                const held = heldByKeys(error) && Date.now() < deadline;
                if (!keyMoved(error) || (!held && again-- === 0)) throw error;
                await pastKeyChange(node.workspaceId, startedIn, deadline);
                const found = await lookAgain(now).catch(() => undefined);
                if (!found || !sameAsShown(node, found)) throw error;
                const same = found.changeSeq === now.changeSeq && found.keyEpoch === now.keyEpoch;
                if (same && !held) {
                    if (error instanceof DriveApiError) stillAsShown.add(error);
                    throw error;
                }
                now = found;
            }
        }
    }
    /*
     * The change numbers this client's own shares and links took an item through: `to` is the item
     * as it was at `from`, shared. A sheet keeps the row it was opened on, so its next grant names
     * `to` (seenSeq). Anything else that changes the item gives it a number outside these.
     */
    const ownGrants = new Map<string, { from: number; to: number }>();
    const grantKey = (node: DriveNode) => `${node.workspaceId}/${node.id}`;
    function seenSeq(node: DriveNode) {
        const own = ownGrants.get(grantKey(node));
        const seq = node.changeSeq;
        if (!seq) return undefined;
        return own && own.from <= seq && seq < own.to ? own.to : seq;
    }
    function grantMoved(node: DriveNode, named: number | undefined, to: number | null | undefined) {
        if (!named || !to) return;
        const own = ownGrants.get(grantKey(node));
        ownGrants.set(grantKey(node), { from: own?.to === named ? own.from : named, to });
    }
    async function shareOnce(
        node: DriveNode,
        contact: Parameters<typeof share>[1],
        role: ShareRole,
        bound: GrantOptions,
        startedIn: number,
    ) {
        if (!currentUserId) throw new Error('Open Drive first.');
        // A share is sealed to the KEM key too; there is no sealing to X25519 alone any more.
        if (!contact.kemPublicKey)
            throw new Error('Nothing was shared. They need to sign in to HushOS once more first.');
        const ws = node.workspaceId;
        const { shareEnvelope, record } = await rpc('driveSealShare', {
            workspaceId: ws,
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            granterUserId: currentUserId,
            granteeUserId: contact.userId,
            granteePublicKey: contact.encryptionPublicKey,
            granteeKemPublicKey: contact.kemPublicKey,
            granteeKeyVersion: contact.keyVersion,
            role,
        });
        const changeSeq = seenSeq(node);
        const input = {
            granteeUserId: contact.userId,
            role,
            keyEpoch: node.keyEpoch,
            ...(changeSeq ? { changeSeq } : {}),
            shareEnvelope,
            ...(record ? { record } : {}),
        };
        const add = record && {
            digest: await recordDigest(record.statement),
            nodeId: node.id,
            grantee: contact.userId,
        };
        // The last moment a stop can still mean nothing was granted: after the drive is confirmed,
        // straight before the request goes, with nothing to wait for between. Once sent, what the
        // server did is what this resolves with.
        await ready(ws);
        const [before] = newestSeen(ws);
        // It may replace one the list still holds: a look at the two, kept as it goes out.
        const look = add ? [lookAt({ nodeId: node.id, grantee: contact.userId })] : [];
        let [sent, kept]: [FamilyEnd[], boolean] = [[], true];
        const { share, changeSeq: moved } = await atDispatch(
            ws,
            bound,
            startedIn,
            () =>
                bound.versionId
                    ? server.shareVersion(ws, node.id, bound.versionId, input)
                    : server.share(ws, node.id, input),
            () => void ({ sent, kept } = sending(ws, look)),
        ).catch((error: unknown) => {
            if (!noAnswer(error)) lookRefused(ws, sent);
            // There was no room for it as it went out.
            else if (!kept) pend(ws, (owed) => [...owed, ...sent]);
            throw error;
        });
        // Kept before anything else is asked.
        const change = add && replacing(ws, add, before, sent);
        grantMoved(node, changeSeq, moved);
        // A family share goes on the folder's list, which every key change carries it by, in place
        // of whatever the list held for this item and person (the share it replaces, a new role).
        // The grant changed its item: its news, where the reply doesn't explain it all, is brought in
        // before the list is written, which the write gate would otherwise refuse as behind, and
        // after the ledger, which nothing delays.
        if (change) {
            await fileOwn(ws, moved !== undefined).catch(() => {});
            return { share, listed: await list(ws, change) };
        }
        const made = { share, listed: true };
        await recorded(made, () => options.ledger?.addShare(node.id, contact.userId));
        await fileOwn(ws, moved !== undefined).catch(() => {});
        return made;
    }
    async function nodeShares(node: DriveNode) {
        return (await api.nodeShares(node.workspaceId, node.id)).shares;
    }
    /* Every live share and link in a workspace, by item: a family folder's Who can open column. */
    function workspaceGrants(ws: string) {
        return api.workspaceGrants(ws);
    }
    /*
     * Seals shares again, signed by this account's current keys: any
     * share in a suite that no longer opens (1 to 3), any whose grantee's pin followed a succession
     * (their new keys), and with `all`, every share in the ledger (after this
     * account replaced its own keys). Runs in the background after Drive opens;
     * a grantee whose served keys the pin refuses is skipped and counted, never
     * sealed to. Returns how many were re-sealed and how many were refused.
     */
    async function upgradeShares(input: { all?: boolean } = {}) {
        if (!currentUserId || !options.trustGrantee || !options.ledger)
            return { resealed: 0, refused: 0 };
        // This account's own drive as the server confirmed it: a pass asked for (Replace sharing
        // keys) waits for it, and says so when it can't be had, never that nothing was owed.
        if (ownDrive) await ready();
        // Read once: a lock mid-pass clears `workspace`, and a share must then count as failed
        // (owed again later), never as refused, which would mark its grantee done.
        const ownWorkspace = workspace?.workspaceId;
        if (!ownWorkspace) return { resealed: 0, refused: 0 };
        // Owed work (after this account replaced its keys every share is sealed again and the reminder cleared at
        // the end; grantees whose pin followed a succession are acknowledged) is judged over what is shared and
        // recorded now, so a share another device made since an earlier read is never skipped by a pass that then
        // says it is done. Otherwise what was just read will do: a share missed is found next time.
        const all = input.all || ((await options.resealAll?.()) ?? false);
        const waiting = new Set((await options.resealPending?.()) ?? []);
        const now = all || waiting.size > 0;
        const [mine, ledger] = await Promise.all([
            sharedByMe(!now),
            options.ledger.read(now ? { fresh: true } : undefined),
        ]);
        // Each grantee the owner shared with, checked against their pin once: a pin that
        // follows a succession here asks for what was shared to be sealed to the new keys.
        const trusted = new Map<string, Promise<TrustedGrantee>>();
        const trust = (share: (typeof mine.shares)[number]) => {
            let keys = trusted.get(share.grantee.id);
            if (!keys) {
                keys = options.trustGrantee!(share.grantee.id, share.granteeIdentity);
                keys.catch(() => {});
                trusted.set(share.grantee.id, keys);
            }
            return keys;
        };
        for (const share of mine.shares)
            if (ledger.shares[share.node.id]?.includes(share.grantee.id))
                await trust(share).catch(() => {});
        let failed = 0;
        // Grantees whose pin asked for this, and whether every share to them went through.
        const owed = new Map<string, boolean>();
        let resealed = 0;
        let refused = 0;
        // Sealed by the keys this account has now, or the server takes none of them.
        let current: Promise<boolean> | undefined;
        for (const share of mine.shares) {
            const grantee = share.grantee.id;
            if (waiting.has(grantee) && !owed.has(grantee)) owed.set(grantee, true);
            if (share.suite >= 4 && !all && !waiting.has(grantee)) continue;
            // Only a share in this account's own Drive: one it made elsewhere is in a family folder,
            // where sharing is not offered (design 3.4) and the worker and server refuse to seal.
            if (options.view || share.node.workspaceId !== ownWorkspace) {
                refused++;
                continue;
            }
            // Only a share the owner made: the server's list alone is no reason to seal.
            if (!ledger.shares[share.node.id]?.includes(grantee)) {
                refused++;
                continue;
            }
            let keys: TrustedGrantee;
            try {
                keys = await trust(share);
            } catch {
                owed.set(grantee, false);
                refused++;
                continue;
            }
            if (!keys.kemPublicKey) {
                owed.set(grantee, false);
                continue;
            }
            try {
                const node = share.node;
                if (node.parentId && !holdsKey(node.parentId, node.parentKeyEpoch))
                    await listFolder(node.parentId);
                await decorate([node]);
                await (current ??= identityMoved());
                const { shareEnvelope } = await rpc('driveSealShare', {
                    workspaceId: node.workspaceId,
                    nodeId: node.id,
                    keyEpoch: node.keyEpoch,
                    granterUserId: currentUserId,
                    granteeUserId: grantee,
                    granteePublicKey: keys.encryptionPublicKey,
                    granteeKemPublicKey: keys.kemPublicKey,
                    granteeKeyVersion: keys.keyVersion,
                });
                await api.resealShare(node.workspaceId, share.id, {
                    keyEpoch: node.keyEpoch,
                    shareEnvelope,
                });
                resealed++;
            } catch (error) {
                owed.set(grantee, false);
                failed++;
                if (input.all) throw error;
            }
        }
        const done = [...owed].flatMap(([id, ok]) => (ok ? [id] : []));
        if (done.length) await options.resealedTo?.(done);
        if (all && !failed) await options.resealedAll?.();
        return { resealed, refused };
    }
    /* `share`: the row the person ended, whose recipient a retry still knows once the server serves it no more. */
    async function revokeShare(
        node: DriveNode,
        share: Pick<ShareView, 'id' | 'record' | 'recordDigest'> & { grantee: { id: string } },
    ) {
        // The drive confirmed before the ledger is touched: a stop that can't be sent leaves it.
        await ready(node.workspaceId);
        requireFamilyClient(node.workspaceId, share);
        // Out of the ledger first, so the rotation that follows never seals to them again.
        const person = share.grantee.id;
        const held =
            !familyGrant(share) &&
            ((await options.ledger?.read())?.shares[node.id] ?? []).includes(person);
        const ends = await endOf(node.workspaceId, { nodeId: node.id, grantee: person }, share);
        // Taken off the ledger only once the write gate has admitted the stop.
        let removed = false;
        let change: ListChange;
        try {
            change = await endOnServer(
                node.workspaceId,
                ends,
                () => server.revokeShare(node.workspaceId, share.id),
                async () => {
                    if (familyGrant(share)) return;
                    await options.ledger?.removeShare(node.id, person);
                    removed = true;
                    await ready(node.workspaceId);
                },
                // Once off the ledger, sent: the stop the person asked for.
                { commits: true, waits: true },
            );
        } catch (error) {
            // Never sent (refused before it went): the share stands, and so does its ledger entry.
            // Nor shared with them again since, on another device: that share stands, and so does
            // what this account recorded for it, or the next key change would end it.
            if (
                held &&
                removed &&
                (isUnsent(error) || (error instanceof DriveApiError && error.code === 'conflict'))
            )
                await options.ledger?.addShare(node.id, person);
            throw error;
        }
        // Off the family folder's list too, or owed (unlist).
        return { listed: await unlist(node.workspaceId, change) };
    }
    /*
     * A family folder's shares end through that folder's own client, which keeps the folder's list.
     * This account's client can be handed one while the family is still being opened here: it would
     * end it on the server and leave its entry listed, with nothing owed.
     */
    function requireFamilyClient(
        ws: string,
        grant: { record?: ShareRecordView | null; recordDigest?: string | null },
    ) {
        if (options.familyShares) return;
        const own = ownWorkspaceId();
        if (familyGrant(grant) || (own !== undefined && own !== ws))
            throw new Error(FAMILY_FOLDER_CLOSED);
    }
    /*
     * What ending the share or link in `row` takes off the family folder's list: what the list
     * holds for its item and recipient now, before the end is sent, and the row's own record where
     * the list doesn't show it yet. One listed later is a share made since, and stays
     * (endsFamilyEntry). An end is never held up by the list: one that isn't read and checked in
     * END_LOOK_MS is judged by the newest this device has seen, and by its item and recipient alone
     * where the row has no record either. With a look at the two, whatever is known. None outside a
     * family's folders.
     */
    async function endOf(
        ws: string,
        pair: FamilyPair,
        row: { record?: ShareRecordView | null },
    ): Promise<FamilyEnd[]> {
        const family = options.familyShares;
        if (!family) return [];
        const startedIn = session;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), END_LOOK_MS);
        });
        // Only looked at: a list to repair is repaired by the edit, once what this ends is owed.
        const read = readList(ws, { repair: false }).then(
            ({ checked }) => checked ?? null,
            () => null,
        );
        const [checked, digest] = await Promise.all([
            Promise.race([read, late]).finally(() => clearTimeout(timer)),
            row.record ? recordDigest(row.record.statement).catch(() => '') : '',
        ]);
        // Closed meanwhile: nothing is sent for the session that comes after.
        if (session !== startedIn) throw new WriteRefused(DRIVE_CLOSED);
        // Seen now: an older list served to the edit is refused, not taken for one without these.
        if (checked) family.writeMark(ws, checked.mark);
        const [through, held] = checked
            ? [checked.list?.listVersion ?? 0, checked.list?.entries.map((at) => at.digest) ?? []]
            : newestSeen(ws);
        const look = lookAt(digest ? { ...pair, digest } : pair);
        if (!checked && !digest) return [look, pair];
        return [
            look,
            ...(through ? [{ ...pair, addedAt: through }] : []),
            ...(digest && !held.includes(digest) ? [{ ...pair, digest }] : []),
        ];
    }
    /*
     * The newest list version this device has seen, of those a list could have, and the records on
     * it. A mark that can't be read counts as none.
     */
    function newestSeen(ws: string): [number, string[]] {
        try {
            const rows = rowsInReach(options.familyShares?.readMark(ws) ?? null, undefined);
            const newest = Math.max(0, ...rows.map((row) => row[1]));
            return [newest, rows.flatMap((row) => (row[1] === newest ? (row[3] ?? []) : []))];
        } catch {
            return [0, []];
        }
    }
    /*
     * Ends a share or link on the server. `ended` is the answer to one that has ended already (a
     * try whose answer was lost), so it is done. What it takes off a family folder's list is owed
     * from here, before the list is asked, so a page closed in between still takes it off later; its
     * look from before it is sent, for a page closed before the answer. With no definite answer
     * (`noAnswer`) it may have landed, and the row may never be shown again to end it once more: owed
     * too, before the failure is said. One that never went out ended nothing, whatever kept it back,
     * and leaves the list alone; so does a refusal, and a 429, given before anything is ended. `end`,
     * `beforeSend` and `how` as for `sendAdmitted`.
     */
    async function endOnServer(
        ws: string,
        off: FamilyEnd[],
        end: () => Promise<unknown>,
        beforeSend?: () => Promise<void>,
        how: { commits?: boolean; waits?: boolean } = {},
    ) {
        let sent: FamilyEnd[] = [];
        const check = () => void ({ sent } = sending(ws, off.filter(isLook)));
        try {
            await sendAdmitted(ws, beforeSend, end, { ...how, check });
        } catch (error) {
            if (!(error instanceof DriveApiError && error.code === 'ended')) {
                const early = error instanceof DriveApiError && error.status === 429;
                if (noAnswer(error) && !early) {
                    if (sent.length > 0)
                        owing(ws, [...off.filter((at) => !isLook(at)), ...sent], sent);
                } else lookRefused(ws, sent);
                throw error;
            }
        }
        return owing(ws, off, sent);
    }

    /*
     * Ends a family folder's share or link from its managers' list (design 4,
     * 5): the server ends it, then its entries leave the folder's list, or
     * are kept to leave it later (unlist): `listed` is false until then.
     */
    async function endFamilyGrant(
        ws: string,
        grant: {
            kind: 'share' | 'link';
            id: string;
            nodeId: string;
            /* A share's recipient; a link's is `link:<id>`. */
            granteeUserId?: string | null;
            record: ShareRecordView | null;
            recordDigest?: string | null;
        },
    ) {
        // Only the family's own client keeps the list: refused here before anything ends.
        if (!options.familyShares) throw new Error(FAMILY_FOLDER_CLOSED);
        const grantee = grant.kind === 'link' ? `link:${grant.id}` : (grant.granteeUserId ?? '');
        const ends = grantee ? await endOf(ws, { nodeId: grant.nodeId, grantee }, grant) : [];
        const change = await endOnServer(ws, ends, () =>
            grant.kind === 'share'
                ? server.revokeShare(ws, grant.id)
                : server.revokeLink(ws, grant.id),
        );
        const off = await unlist(ws, change);
        // New keys for the item, as Stop sharing gives in My files (design 4, as built).
        return { rekey: await rekeyItem(ws, grant.nodeId), listed: off };
    }

    /*
     * What a new family share's or link's record (`add`) replaces, owed from the server's answer on:
     * what the list held for its item and recipient up to `before`, the newest version this device had
     * seen as it was sent, and a look at the rest: one listed later may be a newer share, and only the
     * server can say which of the two stands. Nothing owed for the pair takes the record itself off.
     */
    function replacing(
        ws: string,
        add: FamilyListEntry,
        before: number,
        sent: FamilyEnd[] = [],
    ): ListChange {
        const { digest, nodeId, grantee } = add;
        const others: FamilyEnd = { nodeId, grantee, except: digest };
        pend(ws, (owed) =>
            owed.flatMap((at) => {
                if (isLook(at) || !samePair(at, add)) return [at];
                return at.digest === digest ? [] : [{ ...at, except: digest }];
            }),
        );
        const replaced = before > 0 ? [{ ...others, addedAt: before }] : [];
        return { ...owing(ws, [lookAt(others), ...replaced], sent), add };
    }
    /*
     * A new family share's or link's record onto the folder's list, in place of what it replaces
     * (`replacing`). The server has granted it already, so a failed write is no failed share: the
     * recipient can open it, but the next key change ends what the list does not hold, so the caller
     * says so (`false`) and sharing again fixes it.
     */
    async function list(ws: string, change: ListChange) {
        try {
            await listed(ws, change);
            return true;
        } catch {
            return false;
        }
    }
    /*
     * An ended share's or link's entries off the folder's list (`endOf`). The server ended it, but
     * the list is what every key change carries shares by: an entry left on it would let a server
     * that still served the ended row as live have it sealed again. It is owed already
     * (`endOnServer`), so a failed write is tried again at the next write or check of the folder's
     * list; `false` until then, and where nobody could say whether what the list still holds for the
     * two is live.
     */
    async function unlist(ws: string, change: ListChange) {
        if (!options.familyShares) return true;
        try {
            await listed(ws, change);
            return true;
        } catch {
            return false;
        }
    }
    /* Changes what is owed in one step, each thing kept once; whether it is kept so now. */
    function pend(ws: string, change: (ends: FamilyEnd[]) => FamilyEnd[]) {
        const next = eachOnce(change(owedTo(ws)));
        options.familyShares?.writePending?.(ws, next);
        const kept = endKeys(owedTo(ws));
        return kept.size === next.length && next.every((at) => kept.has(endKey(at)));
    }
    /*
     * What is owed from here on, in place of the looks `than`, and the edit that takes it off. A look
     * that came to wait for a later list since `than` were read stays as it is.
     */
    function owing(ws: string, ends: FamilyEnd[], than: FamilyEnd[] = []): ListChange {
        const paid = new Map(eachOnce(than).map((at) => [at.look, waitsFor(at)]));
        pend(ws, (owed) => [
            ...owed.filter((at) => !isLook(at) || waitsFor(at) > (paid.get(at.look) ?? -1)),
            ...ends,
        ]);
        const kept = endKeys(owedTo(ws));
        return {
            ends: ends.filter((at) => !isLook(at) && !kept.has(endKey(at))),
            closed: new Map(),
            looks: ends.filter(isLook),
        };
    }
    /* These looks kept as the share or end they are for goes out, and let go of again once it is refused. */
    function sending(ws: string, looks: FamilyEnd[]) {
        const sent = looks.map((at) => ({ ...at, sent: Date.now() }));
        const kept = sent.length === 0 || pend(ws, (owed) => [...owed, ...sent]);
        return { sent, kept };
    }
    function lookRefused(ws: string, sent: FamilyEnd[]) {
        const names = new Set(sent.map(({ look }) => look));
        if (sent.length > 0)
            pend(ws, (owed) => owed.filter((at) => !isLook(at) || !names.has(at.look)));
    }
    const owedTo = (ws: string) => options.familyShares?.readPending?.(ws) ?? [];
    /* Of what was owed as a list was read, what still is, unchanged. */
    function stillOwed(ws: string, asked: FamilyEnd[]) {
        const was = endKeys(asked);
        return owedTo(ws).filter((at) => was.has(endKey(at)));
    }
    /*
     * Whether this browser shared a record again since it owed `before`: what is owed for that share
     * excepts it. One owed longer says nothing of it.
     */
    function sharedSince(ws: string, before: Set<string>) {
        const since = byPair(owedTo(ws).filter((at) => !before.has(endKey(at))));
        return (at: FamilyEnd) =>
            since.get(pairOf(at))?.some(({ except }) => except === at.digest) ?? false;
    }
    /*
     * Changes the ends in `asked` to what `into` makes of each, and leaves alone what came to be owed
     * since they were read. The keys, as they are kept now, of those a write that lands settles
     * (where the storage took no more, that is an end as it was), and whether the change is kept.
     */
    function turn(ws: string, asked: FamilyEnd[], into: (end: FamilyEnd) => FamilyEnd[]) {
        const was = endKeys(asked);
        const kept = pend(ws, (now) =>
            now.flatMap((at) => (was.has(endKey(at)) ? into(at) : [at])),
        );
        const own = endKeys(asked.flatMap((at) => [at, ...into(at)]));
        const given = new Set([...endKeys(owedTo(ws))].filter((key) => own.has(key)));
        return { given, kept };
    }
    /*
     * What is still owed the folder's list, tried again, with every look at it: an edit in between
     * pays only its own. How many are still kept.
     */
    async function retryFamilyRemovals(ws: string) {
        const owed = owedTo(ws);
        const looks = owed.filter((at) => isLook(at) && !underWay(at));
        if (looks.length > 0 || owed.some((at) => !isLook(at)))
            await listed(ws, { ends: [], closed: new Map(), looks }).catch(() => {});
        return owedTo(ws).length;
    }
    /*
     * New keys for a family folder's item whose share or link ended: a Drive key
     * change of the item and everything under it, which carries the family's
     * other listed shares and seals them again (runRotation). The folder's own
     * top folder changes keys only with the member list ("Replace keys"), so it
     * stays due for a manager's device (`top`). While another key change runs in
     * the folder (`busy`), the item stays due and is taken up after it.
     */
    async function rekeyItem(
        ws: string,
        nodeId: string,
        /* `frozen`: a look found that it opens (rotate's). `repair`: to put back what a key change replaced. */
        started: { frozen?: true; repair?: true } = {},
    ): Promise<'rekeyed' | 'top' | 'busy'> {
        let rotation: Awaited<ReturnType<DriveApi['startRotation']>>['rotation'];
        await identityMoved(); // As in `rotate`.
        try {
            ({ rotation } = await api.startRotation(ws, nodeId, started));
        } catch (error) {
            if (error instanceof DriveApiError && error.code === 'forbidden') return 'top';
            if (error instanceof DriveApiError && error.status === 409) return 'busy';
            throw error;
        }
        if (rotation.nodeId !== nodeId) return 'busy';
        // Started: a client without the folder open leaves the walk to the family's next check,
        // where any member's device walks a running key change (lib/groups/walks.ts).
        if (workspace?.workspaceId !== ws) return 'busy';
        try {
            await walkStarted({ nodeId, targetEpoch: rotation.targetEpoch });
        } catch (error) {
            // Still running, and taken up again as any key change left part way is.
            if (error instanceof RotationWaitsError) return 'busy';
            throw error;
        }
        return 'rekeyed';
    }
    /* Every item of a family folder still due for new keys, in turn (a manager's device). */
    async function rekeyDue(ws: string) {
        const { nodes } = await api.rekeysDue(ws);
        const out: { nodeId: string; result: 'rekeyed' | 'top' | 'busy' }[] = [];
        for (const { nodeId } of nodes) {
            const result = await rekeyItem(ws, nodeId);
            out.push({ nodeId, result });
            if (result === 'busy') break;
        }
        return out;
    }

    /*
     * A family folder's list of shares (docs/family-sharing-design.md 3): read, opened under the
     * folder's key and checked against the family's member list and this device's mark. One that
     * doesn't follow what this device saw is repaired first where this person manages the family
     * (`repairList`), and read again. `refused` is why it isn't to be gone by, when it isn't;
     * a list that doesn't open says so there too, and `keyChanged` the key change a repair met.
     * What a repair leaves off is told at once, or kept in `leftOff` for a caller about to write.
     * `repair: false` only looks.
     */
    async function readList(
        ws: string,
        { leftOff, repair = true }: { leftOff?: LeftOff[]; repair?: boolean } = {},
    ) {
        const family = options.familyShares;
        if (!family) throw new Error('Sharing isn’t available here.');
        // Whether this device repaired it, or could have but for a write or a key change that came first.
        let here = false;
        for (let tries = 1; ; tries++) {
            const rosters = await family.rosters();
            // What this device owes the list as this read of it begins: a repair before it had its say.
            const owed = owedTo(ws);
            const document = servedDocument(await api.document(ws, FAMILY_SHARES_DOCUMENT));
            const read = {
                rosters,
                owed,
                document,
                opened: null as unknown,
                /* The number it opened under, which the envelope is sealed to: never the server's word. */
                documentVersion: null as number | null,
            };
            let checked: CryptoResults['familySharesCheck'] | undefined;
            let refused: unknown;
            try {
                if (document) {
                    const opened = await rpc('driveOpenDocument', {
                        workspaceId: ws,
                        kind: FAMILY_SHARES_DOCUMENT,
                        version: document.version,
                        envelope: document.envelope,
                    });
                    read.opened = opened.document;
                    read.documentVersion = opened.version;
                }
                checked = await rpc('familySharesCheck', {
                    workspaceId: ws,
                    document: read.opened,
                    documentVersion: read.documentVersion,
                    rosters,
                    mark: family.readMark(ws),
                });
            } catch (error) {
                refused = error;
            }
            const done = { ...read, checked, refused, here, keyChanged: undefined as unknown };
            if (checked || !repair || !repairable(refused) || tries > LIST_TRIES) return done;
            try {
                if (!(await repairList(ws, read, leftOff))) return done;
            } catch (error) {
                return { ...done, here: true, keyChanged: error };
            }
            here = true;
        }
    }
    /*
     * The next version of a list someone wrote out of turn, by a manager's device: the entries on it
     * that this device also saw before and that the server still lists as live, less what this device
     * ended itself (`familySharesRepair` in the worker). True once it is stored, or another write
     * came first; false where this device can't: the person doesn't manage the family, the mark
     * holds nothing to go by, or a request failed. A key change this device hasn't taken is thrown.
     */
    async function repairList(
        ws: string,
        read: {
            rosters: string[];
            owed: FamilyEnd[];
            opened: unknown;
            documentVersion: number | null;
        },
        leftOff?: LeftOff[],
    ): Promise<boolean> {
        const family = options.familyShares!;
        if (!family.live || read.documentVersion === null) return false;
        try {
            // After the list: a share made since is live and not on it, never the other way round.
            const live = await Promise.all(
                (await family.live(ws)).map(async ({ statement, ...pair }) => ({
                    pair,
                    digest: statement === null ? null : await recordDigest(statement),
                })),
            );
            const ended = stillOwed(ws, read.owed).filter((at) => !isLook(at));
            const repaired = await rpc('familySharesRepair', {
                workspaceId: ws,
                current: read.opened,
                documentVersion: read.documentVersion,
                rosters: read.rosters,
                mark: family.readMark(ws),
                live: live.flatMap(({ digest }) => (digest === null ? [] : [digest])),
                ended,
            });
            if (!repaired) return false;
            // An open end goes by the records it takes off this list from here on, kept so before
            // the repair is sent: whoever writes the next one, and under whatever version, those
            // come off, and a share made since stays. One that takes none stays open. Not kept so,
            // no repair is sent: the next check tries again.
            const off = byPair(repaired.ended);
            const { given, kept } = turn(ws, ended, (end) => {
                if (end.digest !== undefined || end.addedAt !== undefined) return [end];
                const on = (off.get(pairOf(end)) ?? []).filter((at) => endsFamilyEntry(end, at));
                return on.length > 0 ? on.map(({ digest }) => ({ ...end, digest })) : [end];
            });
            if (!kept) return false;
            const { envelope, workspaceKeyVersion } = await rpc('driveSealDocument', {
                workspaceId: ws,
                kind: FAMILY_SHARES_DOCUMENT,
                version: read.documentVersion + 1,
                document: repaired.document,
            });
            await api.putDocument(ws, FAMILY_SHARES_DOCUMENT, {
                version: read.documentVersion,
                envelope,
                keyVersion: workspaceKeyVersion,
            });
            family.writeMark(ws, repaired.mark);
            // None of it is on the list any more. What came to be owed or changed meanwhile stays.
            pend(ws, (now) => now.filter((at) => !given.has(endKey(at))));
            // Nor is anybody told of what this device ended itself.
            const said = new Set([...repaired.kept, ...repaired.ended.map((at) => at.digest)]);
            for (const at of endedEntries(
                ended,
                live.flatMap(({ pair, digest }) => (digest === null ? [] : [{ ...pair, digest }])),
            ))
                said.add(at.digest);
            const ending = live.filter(({ digest }) => digest === null || !said.has(digest));
            if (leftOff) leftOff.push(...ending);
            else tellEnding(ws, ending);
            return true;
        } catch (error) {
            if (keyChangedOn(error)) throw error;
            return error instanceof DriveApiError && error.code === 'stale';
        }
    }
    function tellEnding(ws: string, ending: LeftOff[]) {
        if (ending.length > 0)
            options.familyShares!.onRepaired?.(
                ws,
                ending.map(({ pair }) => pair),
            );
    }
    /*
     * The list as an edit goes by it: one refused, or that doesn't open, throws. Checking it moves
     * this device's mark.
     */
    async function familyList(ws: string, keep = true, leftOff?: LeftOff[]) {
        const { checked, refused, keyChanged, rosters, owed, opened, documentVersion } =
            await readList(ws, { leftOff });
        if (!checked) throw keyChanged ?? refused;
        if (keep) options.familyShares!.writeMark(ws, checked.mark);
        return {
            checked,
            rosters,
            owed,
            opened,
            documentVersion,
            version: documentVersion ?? 0,
            listVersion: checked.list?.listVersion ?? 0,
            entries: checked.list?.entries ?? [],
        };
    }
    /*
     * The folder's list read, checked and, where this person manages the family, repaired, with
     * this device's mark moved to it: before a member list change seals it again with the folder's
     * new key, so that change can vouch for the top folder's shares by it. What fails is left to
     * that change, which ends what it can't vouch for, never refused for it.
     */
    async function settleFamilyList(ws: string) {
        await familyList(ws).catch(() => {});
    }
    /*
     * The folder's list read and checked, and this device's mark as it would be having seen it, kept
     * by nobody yet: the caller keeps it (`keep`) only once it knows that nobody had left the family
     * when the list was read (the families layer's seeFamilyShares).
     */
    async function seenFamilyShares(ws: string) {
        const { mark, list } = (await familyList(ws, false)).checked;
        // The list may be a version the mark already moved to, with less counted as seen on it.
        const seen = mark.seen.map((row, index): typeof row =>
            list && index === mark.seen.length - 1 && row[1] === list.listVersion
                ? [row[0], row[1], row[2], list.entries.map((at) => at.digest).sort()]
                : row,
        );
        return {
            /* The member list version it was checked under: null with no list, and so nothing seen. */
            rosterVersion: list ? (seen.at(-1)?.[0] ?? null) : null,
            // With the document's number it was read at: the rows and the number go together.
            keep: () => options.familyShares!.writeMark(ws, { ...mark, seen }, true),
        };
    }
    /*
     * A family folder's list write that met a key change: the server takes a document only
     * sealed under the folder's current key (409 `key-changed`), and the worker seals under
     * none it has replaced. Syncing the family opens the new key; the write is then tried once
     * more, from a fresh read, as the tag list does (lib/drive/tag-writes.ts on the web).
     */
    async function listed(ws: string, change: ListChange, times = 0): Promise<void> {
        // What a repair on the way left off, told once the edit is through: a share this edit lists
        // is live and not on the list yet, and doesn't end.
        const leftOff: LeftOff[] = [];
        let list: ListNow = { version: 0, entries: [] };
        try {
            list = await listedAgain(ws, change, leftOff);
        } finally {
            const on = new Set(list.entries.map((at) => at.digest));
            tellEnding(
                ws,
                leftOff.filter(({ digest }) => digest === null || !on.has(digest)),
            );
        }
        const before = endKeys(owedTo(ws));
        const { found, unpaid } = await compared(ws, list, change.looks);
        const again = sharedSince(ws, before);
        const gone = found.filter((at) => !again(at));
        const next = owing(ws, [...unpaid, ...gone], change.looks);
        if (unpaid.length === 0) return;
        try {
            // No answer, or listed again behind every edit: owed to the family's next check from here.
            if (gone.length === 0 || times === LIST_TRIES) throw new Error(LIST_CHANGING);
            await listed(ws, next, times + 1);
        } catch (error) {
            // A share is listed whatever else is still owed; an end is through only without the rest.
            if (!change.add) throw error;
        }
    }
    /*
     * What looks at the list find, `found`: what it, read or stored by this device just now, still
     * holds for their items and recipients and
     * the server, asked after that, doesn't serve. A share is listed after the server made it, and
     * off the list after the server ended it, so the two can cross: whoever ended or replaced one
     * read a list that didn't have it yet, or had it listed again since. The one who listed looks as
     * the one who ended does, so whichever comes last finds the entry. It is owed from here, up to
     * the version it was listed at: one listed since stays. A look is paid once it finds nothing;
     * `unpaid` are the others, those the server gave no whole answer to, and those owed for a later
     * list than this (`from`). The server's word only ever takes off more: what this device ended
     * itself comes off without it.
     */
    async function compared(ws: string, { version, entries }: ListNow, looks: FamilyEnd[]) {
        const found: FamilyEnd[] = [];
        const unpaid: FamilyEnd[] = [];
        for (const nodeId of new Set(looks.map((at) => at.nodeId))) {
            const owed = looks.filter((at) => at.nodeId === nodeId);
            const pairs = new Set(owed.map(pairOf));
            const left = entries.filter((at) => pairs.has(pairOf(at)));
            const serves = left.length > 0 ? await servedOn(ws, nodeId, left) : () => true;
            const off = serves ? left.filter((at) => !serves(at)) : [];
            unpaid.push(
                ...owed.filter(({ from = 0 }) => !serves || off.length > 0 || from > version),
            );
            for (const { grantee, digest, addedAt } of off)
                found.push({ nodeId, grantee, digest, addedAt });
        }
        return { found, unpaid };
    }
    /*
     * Which entries of an item the server serves as live. One it serves without its record stands for
     * whatever is listed for its recipient. Null for an answer that isn't whole.
     */
    async function servedOn(ws: string, nodeId: string, left: FamilyListEntry[]) {
        const records = new Set<string>();
        const bare = new Set<string>();
        try {
            const rows: { to: string; record?: ShareRecordView | null }[] = [];
            if (left.some((at) => at.grantee.startsWith('link:')))
                for (const { id, record } of whole((await api.nodeLinks(ws, nodeId)).links))
                    rows.push({ to: `link:${named(id)}`, record });
            if (left.some((at) => !at.grantee.startsWith('link:')))
                for (const { grantee, record } of whole((await api.nodeShares(ws, nodeId)).shares))
                    rows.push({ to: named(grantee.id), record });
            for (const { to, record } of rows)
                if (record) records.add(await recordDigest(named(record.statement)));
                else bare.add(to);
        } catch {
            return null;
        }
        return (at: FamilyListEntry) => records.has(at.digest) || bare.has(at.grantee);
    }
    async function listedAgain(ws: string, change: ListChange, leftOff: LeftOff[]) {
        try {
            return await listedOnce(ws, change, leftOff);
        } catch (error) {
            const family = options.familyShares;
            if (!family?.refresh || !keyChangedOn(error)) throw error;
            await family.refresh();
            return listedOnce(ws, change, leftOff);
        }
    }
    /*
     * One edit of the list: what this device ended or replaced and still owes it off, and `add` on;
     * what the list holds then. What is owed is taken before the list is read (after a repair
     * on the way), and only that is settled by it: what another tab owes meanwhile may follow a
     * later list. Read, each end is closed at that version, kept so before anything is written, and
     * dropped if it takes nothing off. So neither a failed write, nor one whose answer was lost, nor
     * one another member beat, takes off what is listed later: this change is made again over
     * theirs, by the same versions. A look is settled by none of it (`compared`).
     */
    async function listedOnce(
        ws: string,
        change: ListChange,
        leftOff: LeftOff[],
    ): Promise<ListNow> {
        const family = options.familyShares!;
        // Listed now, at the version written, also where the list holds the very same record.
        const add = change.add && { ...change.add, addedAt: 0 };
        for (let tries = 0; tries < 3; tries++) {
            const current = await familyList(ws, true, leftOff);
            const close = (open: FamilyEnd) => {
                if (open.addedAt !== undefined) return open;
                const before = change.closed.get(endKey(open));
                if (before) return before;
                const end = { ...open, addedAt: current.listVersion };
                change.closed.set(endKey(open), end);
                return end;
            };
            const listed = byPair(current.entries);
            const closing = (ends: FamilyEnd[]) =>
                ends
                    .map(close)
                    .filter((end) =>
                        listed.get(pairOf(end))?.some((at) => endsFamilyEntry(end, at)),
                    );
            change.ends = closing(change.ends);
            // Of what was owed before the read, only what still stands: a tab that settled one, or
            // shared its record again, since then has the say.
            const owed = stillOwed(ws, current.owed).filter((at) => !isLook(at));
            const ends = eachOnce([...closing(owed), ...change.ends]);
            const { given, kept } = turn(ws, owed, (at) => closing([at]));
            // Not kept, an end would be closed again at a later list, and take off what is listed by then.
            if (!kept && owed.some((at) => at.addedAt === undefined)) throw new Error(NOT_KEPT);
            const off = new Set(endedEntries(ends, current.entries).map((at) => at.digest));
            let entries = current.entries.filter(
                (at) => at.digest !== add?.digest && !off.has(at.digest),
            );
            if (!add && off.size === 0) return { version: current.version, entries };
            if (add && entries.length >= MAX_FAMILY_SHARES) {
                // No room for what it replaces beside it: looked at before, not after.
                const same = entries.filter((at) => samePair(at, add));
                const before = endKeys(owedTo(ws));
                const serves = same.length > 0 && (await servedOn(ws, add.nodeId, same));
                const again = sharedSince(ws, before);
                if (serves)
                    entries = entries.filter((at) => !samePair(at, add) || serves(at) || again(at));
            }
            if (add) entries.push(add);
            const signed = await rpc('familySharesSign', {
                workspaceId: ws,
                current: current.opened,
                documentVersion: current.documentVersion,
                rosters: current.rosters,
                entries,
                mark: family.readMark(ws),
            });
            const { document } = signed;
            const version = signed.mark.seen.at(-1)![1];
            const from = current.version + 1;
            const { envelope, workspaceKeyVersion } = await rpc('driveSealDocument', {
                workspaceId: ws,
                kind: FAMILY_SHARES_DOCUMENT,
                version: from,
                document,
            });
            // From here on the look is owed for the list sent now.
            if (add) {
                const looks = change.looks.map((at) => ({ ...at, from }));
                change.looks = owing(ws, looks, change.looks).looks;
            }
            try {
                // The key version it is sealed under: a family folder takes it only under its current key.
                await api.putDocument(ws, FAMILY_SHARES_DOCUMENT, {
                    version: current.version,
                    envelope,
                    keyVersion: workspaceKeyVersion,
                });
                // The version this device just wrote is the newest it has seen: kept now, the list
                // before this edit cannot be replayed to the next key change here.
                family.writeMark(ws, signed.mark);
                pend(ws, (now) => now.filter((at) => !given.has(endKey(at))));
                // `add` is listed at the version written, any other stays as it was.
                return {
                    version: from,
                    entries: entries.map((at) => ({ ...at, addedAt: at.addedAt || version })),
                };
            } catch (error) {
                if (!(error instanceof DriveApiError) || error.code !== 'stale') throw error;
                // Another member wrote first: this change over theirs, tried again.
            }
        }
        throw new Error(LIST_CHANGING);
    }

    /*
     * Links. Owners mint them (the secret and token are shown once, never
     * stored in the clear anywhere); a visitor opens one with the fragment
     * secret and, when set, the password, with no account at all. The linked
     * node becomes this client's root of that workspace.
     */
    function createLink(
        node: DriveNode,
        input: {
            password: string | null;
            expiresAt: string | null;
        },
        bound: GrantOptions = {},
    ) {
        return grantSeen(node, (now, startedIn) => createLinkOnce(now, input, bound, startedIn));
    }
    async function createLinkOnce(
        node: DriveNode,
        input: Parameters<typeof createLink>[1],
        bound: GrantOptions,
        startedIn: number,
    ) {
        const { id: linkId, seed: linkIdSeed } = await newId('link', node.workspaceId);
        const sealed = await rpc('driveSealLink', {
            workspaceId: node.workspaceId,
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            linkId,
            password: input.password,
        });
        const changeSeq = seenSeq(node);
        // The id, secret and token are sealed on this device; the server stores the
        // token only as a hash and the sealed copy it cannot open.
        const body = {
            linkId,
            linkIdSeed,
            token: sealed.token,
            keyEpoch: node.keyEpoch,
            ...(changeSeq ? { changeSeq } : {}),
            linkEnvelope: sealed.linkEnvelope,
            linkSalt: sealed.salt,
            secretEnvelope: sealed.secretEnvelope,
            hasPassword: input.password !== null,
            expiresAt: input.expiresAt,
            ...(sealed.record ? { record: sealed.record } : {}),
        };
        const add = sealed.record && {
            digest: await recordDigest(sealed.record.statement),
            nodeId: node.id,
            grantee: `link:${linkId}`,
        };
        // As for a share: the stop checked after the drive is confirmed, straight before sending.
        await ready(node.workspaceId);
        const { link, changeSeq: moved } = await atDispatch(
            node.workspaceId,
            bound,
            startedIn,
            () =>
                bound.versionId
                    ? server.createVersionLink(node.workspaceId, node.id, bound.versionId, body)
                    : server.createLink(node.workspaceId, node.id, body),
        );
        // As for a share. A link's id is new, so it replaces nothing.
        const change = add && replacing(node.workspaceId, add, 0);
        grantMoved(node, changeSeq, moved);
        const made = { link, token: sealed.token, secret: sealed.secret };
        // As for a share: filed before a family list is written, after the ledger otherwise.
        if (change) {
            await fileOwn(node.workspaceId, moved !== undefined).catch(() => {});
            return { ...made, listed: await list(node.workspaceId, change) };
        }
        const granted = { ...made, listed: true };
        await recorded(granted, () => options.ledger?.addLink(linkId, node.id));
        await fileOwn(node.workspaceId, moved !== undefined).catch(() => {});
        return granted;
    }
    /* The full URL of a link the owner made, from the sealed copy; null for links made before it existed. */
    async function linkUrl(node: DriveNode, link: LinkView, origin: string) {
        if (!link.secretEnvelope) return null;
        const { secret, token } = await rpc('driveLinkSecret', {
            workspaceId: node.workspaceId,
            nodeId: node.id,
            keyEpoch: link.keyEpoch,
            linkId: link.id,
            secretEnvelope: link.secretEnvelope,
        });
        return `${origin}/s/${token}#${secret}`;
    }
    /*
     * Changes a link's password (a fresh seal of the same secret), its expiry or its maker's private
     * note, sealed already (it is under the account's key, not the drive's); the URL stays the same.
     */
    async function updateLink(
        node: DriveNode,
        link: LinkView,
        input: {
            password?: string | null;
            expiresAt?: string | null;
            noteEnvelope?: string | null;
        },
    ) {
        let seal:
            | {
                  linkEnvelope: string;
                  linkSalt: string;
                  hasPassword: boolean;
                  secretEnvelope: string;
              }
            | undefined;
        if (input.password !== undefined) {
            if (!link.secretEnvelope)
                throw new Error('This link cannot be changed. Make a new one.');
            const resealed = await rpc('driveResealLink', {
                workspaceId: node.workspaceId,
                nodeId: node.id,
                keyEpoch: link.keyEpoch,
                linkId: link.id,
                secretEnvelope: link.secretEnvelope,
                password: input.password,
            });
            seal = {
                linkEnvelope: resealed.linkEnvelope,
                linkSalt: resealed.salt,
                hasPassword: input.password !== null,
                secretEnvelope: resealed.secretEnvelope,
            };
        }
        return (
            await sendAdmitted(
                node.workspaceId,
                undefined,
                () =>
                    server.updateLink(node.workspaceId, link.id, {
                        keyEpoch: link.keyEpoch,
                        seal,
                        expiresAt: input.expiresAt,
                        ...(input.noteEnvelope === undefined
                            ? {}
                            : { noteEnvelope: input.noteEnvelope }),
                    }),
                { waits: !seal },
            )
        ).link;
    }
    async function nodeLinks(node: DriveNode) {
        return (await api.nodeLinks(node.workspaceId, node.id)).links;
    }
    async function revokeLink(
        node: DriveNode,
        link: Pick<LinkView, 'id' | 'record' | 'recordDigest'>,
    ) {
        // The drive confirmed before the ledger is touched: a stop that can't be sent leaves it.
        await ready(node.workspaceId);
        requireFamilyClient(node.workspaceId, link);
        const held =
            !familyGrant(link) && (await options.ledger?.read())?.links[link.id] === node.id;
        const pair = { nodeId: node.id, grantee: `link:${link.id}` };
        const ends = await endOf(node.workspaceId, pair, link);
        // As for a share: off the ledger only once admitted, and back on it if never sent.
        let removed = false;
        let change: ListChange;
        try {
            change = await endOnServer(
                node.workspaceId,
                ends,
                () => server.revokeLink(node.workspaceId, link.id),
                async () => {
                    if (familyGrant(link)) return;
                    await options.ledger?.removeLink(link.id);
                    removed = true;
                    await ready(node.workspaceId);
                },
                { commits: true, waits: true },
            );
        } catch (error) {
            if (held && removed && isUnsent(error)) await options.ledger?.addLink(link.id, node.id);
            throw error;
        }
        return { listed: await unlist(node.workspaceId, change) };
    }
    /* `served`: the server's answer to this very opening, if the caller has just asked for it. */
    async function openLink(
        token: string,
        secret: string,
        password: string | null,
        served?: OpenedLink,
    ) {
        if (!options.linkApi) throw new Error('Links cannot be opened on this client.');
        const opened = served ?? (await options.linkApi.open(token));
        if (opened.link.kdfVersion !== LINK_KDF_VERSION)
            throw new Error('This link is too old. Ask for a new one.');
        remember([opened.node]);
        guestWorkspaceId = opened.link.workspaceId;
        await rpc('driveOpenLink', {
            workspaceId: opened.link.workspaceId,
            nodeId: opened.node.id,
            keyEpoch: opened.link.keyEpoch,
            linkId: opened.link.id,
            secret,
            password,
            salt: opened.link.linkSalt,
            linkEnvelope: opened.link.linkEnvelope,
        });
        const [node] = await decorate([opened.node], { linked: true });
        return { link: opened.link, node: node! };
    }

    /*
     * Reports. Anyone who can see a node seals its key to every operator of the
     * instance on this device and files the report; the server never sees the
     * key. An operator opens a report under their own identity, which must be
     * open in the worker, and the reported subtree then reads like any other.
     */
    async function fileReport(
        node: DriveNode,
        input: {
            category: ReportCategory;
            reason: string;
            via: { link: string } | { share: true };
            reporterEmail: string | null;
        },
    ) {
        const { operators } = await api.reportOperators();
        if (!operators.length) throw new Error('Nobody here can take reports yet.');
        // Made in the reported item's workspace, which is the one the server derives it in.
        const { id, seed } = await newId('report', node.workspaceId);
        const { envelopes } = await rpc('driveSealReport', {
            workspaceId: node.workspaceId,
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            reportId: id,
            operators,
        });
        return api.report({
            id,
            reportIdSeed: seed,
            workspaceId: node.workspaceId,
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            ...input,
            keys: envelopes.map((e) => ({ operatorUserId: e.userId, keyEnvelope: e.keyEnvelope })),
        });
    }
    async function openReport(reportId: string) {
        if (!options.reportApi) throw new Error('Reports cannot be opened on this client.');
        if (!currentUserId) throw new Error('Open Drive first.');
        const {
            report,
            node: reported,
            page,
            keyEnvelope,
        } = await options.reportApi.open(reportId);
        const { workspaceId } = report;
        if (reported) {
            remember([reported]);
            guestWorkspaceId = workspaceId;
        }
        if (!keyEnvelope)
            throw new Error(
                'This report was filed before you became an operator, so it was not sealed to you. Another operator can open it.',
            );
        const sealed = { workspaceId, reportId, operatorUserId: currentUserId, keyEnvelope };
        if (page) {
            const sealedPage = { ...sealed, linkId: page.linkId, title: page.title };
            const { title } = await rpc('driveOpenPageReport', { ...sealedPage, sealTo: [] });
            return { report, page: { linkId: page.linkId, title, sealed: sealedPage } };
        }
        if (!reported) throw new Error('This report has nothing to open.');
        await rpc('driveOpenReport', {
            ...sealed,
            nodeId: reported.id,
            keyEpoch: reported.keyEpoch,
        });
        const [node] = await decorate([reported]);
        return { report, node: node! };
    }

    /* Seals an opened report's key to the operators who cannot open it yet. */
    async function resealReport(
        reportId: string,
        opened: { node: DriveNode } | { page: ReportedPage },
    ) {
        if (!options.reportApi) throw new Error('Reports cannot be opened on this client.');
        const holders = await options.reportApi.keyHolders(reportId);
        const missing = holders.operators
            .filter((operator) => !operator.sealed)
            .map(({ sealed: _sealed, ...operator }) => operator);
        if (!missing.length) return { added: 0 };
        const { envelopes } =
            'page' in opened
                ? await rpc('driveOpenPageReport', { ...opened.page.sealed, sealTo: missing })
                : await rpc('driveSealReport', {
                      workspaceId: opened.node.workspaceId,
                      nodeId: opened.node.id,
                      keyEpoch: opened.node.keyEpoch,
                      reportId,
                      operators: missing,
                  });
        return options.reportApi.reseal(
            reportId,
            envelopes.map((e) => ({ operatorUserId: e.userId, keyEnvelope: e.keyEnvelope })),
        );
    }

    /*
     * Rotation: after a revocation, fresh keys for the node and everything
     * beneath it, in server-sized batches parents first, every version, share
     * and link re-sealed on this device. Survives a reload: the server keeps the
     * work list and previous envelopes, and `resumeRotation` picks it up. A
     * batch never holds a node beside its parent (deferChildren): children go
     * once the parent's new key is the server's.
     */
    /* `onStarted`: the server holds it from here, so it can be resumed (`pendingRotation`) whatever becomes of this walk. */
    async function rotate(
        node: Pick<DriveNode, 'id' | 'workspaceId' | 'kind' | 'parentId'>,
        onProgress?: (done: number) => void,
        onStarted?: () => void,
        /* A frozen item a look found opens: it is this change's work, frozen as it is (a holder's alone). */
        frozen = false,
    ) {
        const ws = node.workspaceId;
        // Confirmed first, so a refusal after it is of this item, never of a drive out of reach.
        await ready(ws);
        // By the identity this account has now, which another device may have upgraded. Known before
        // the server holds a change: one that can't go on would keep others out of these items.
        await identityMoved();
        const started = frozen
            ? api.startRotation(ws, node.id, { frozen })
            : api.startRotation(ws, node.id);
        const { rotation } = await started.catch((error: unknown) => {
            const refused =
                error instanceof DriveApiError &&
                ((error.status === 404 && error.code === 'not-found') ||
                    (error.status === 403 && error.code === 'forbidden'));
            throw refused ? new RotationRefusedError(error) : error;
        });
        onStarted?.();
        return runRotation(ws, node.id, rotation.targetEpoch, node.kind, node.parentId, onProgress);
    }
    async function runRotation(
        ws: string,
        rootId: string,
        targetEpoch: number,
        kind: 'folder' | 'file',
        rootParentId: string | null,
        onProgress?: (done: number) => void,
        walk: WalkOptions = {},
    ) {
        const told: WalkReport = { items: new Map(), setAside: false };
        let finished = false;
        try {
            const result = await walkItems(
                ws,
                rootId,
                targetEpoch,
                kind,
                rootParentId,
                told,
                onProgress,
                walk,
            );
            finished = true;
            return result;
        } finally {
            // Also when it stopped part way: the shares it ended until then are gone for good, and
            // the walk that goes on never sees those items. A whole folder's is told even when it
            // kept and ended nothing, since that is what the folder keeps now, unless an item was
            // set aside: its shares stay as they are, and so does what was told of them.
            const whole = finished && !told.setAside && rootId === workspace?.root?.id;
            if (whole || told.items.size)
                options.familyShares?.onCarried?.({
                    workspaceId: ws,
                    epoch: targetEpoch,
                    whole,
                    items: told.items,
                });
        }
    }
    /* The records of a page of a walk, its kept names included. */
    const signedOfWork = (work: RotationWorkNode[]) =>
        work.flatMap((n) => {
            const { versions } = versionsOfWork(n);
            const own = { ...signedNodeOf(n, []), versions };
            return n.nameBefore
                ? [own, { ...signedNodeOf({ ...n, ...n.nameBefore }, []), versions: [] }]
                : [own];
        });
    /*
     * What those are locked again by. Nothing where that can't be had, which is never said of a session that is over: the
     * rest would be signed as if nobody were known for good.
     */
    async function evidenceOfWork(ws: string, work: RotationWorkNode[], wait: ActWait) {
        try {
            const [me, nodes, lists] = [currentUserId!, signedOfWork(work), listsOfWork(work)];
            const named = (options.signsVersion2?.(me) ? namedToKeep : namedInNodes)(nodes);
            return await inAct(wait, ws, () => gathered.forKeyChange(ws, named, lists, me, wait));
        } catch {
            stillIn(wait, ws, sitting);
            return {};
        }
    }
    async function halvesOfLists(ws: string, work: RotationWorkNode[], wait: ActWait) {
        try {
            return await inAct(wait, ws, () => gathered.halvesFor(ws, listsOfWork(work), wait));
        } catch {
            stillIn(wait, ws, sitting);
            return {};
        }
    }
    async function walkItems(
        ws: string,
        rootId: string,
        targetEpoch: number,
        kind: 'folder' | 'file',
        rootParentId: string | null,
        told: WalkReport,
        onProgress?: (done: number) => void,
        walk: WalkOptions = {},
    ) {
        // How long this walk waits for what its records in version 2 are checked with. No record holds a key change up,
        // so one nothing came of is signed as before; and since that lasts, a server that answers has the time for each
        // batch, where one that once didn't isn't waited for again. It is of this session from here on.
        const wait = newWait();
        stillIn(wait, ws, sitting);
        // The root's own chain must be open: its parent key is what the new root key wraps under.
        const from = kind === 'folder' ? rootId : rootParentId;
        const there = from !== null && (await listFolder(from).then(() => true, unlisted));
        // In the Trash with the folder it is in: a look opens those above it. In a family's folder
        // nothing is written before its top folder has opened.
        if (!there && options.view && workspace?.root) await listFolder(workspace.root.id);
        // What may be sealed again: the owner's ledger, never the server's list alone.
        // What the owner recorded as it stands now: a rotation seals again only what the ledger holds.
        let ledger = (await options.ledger?.read({ fresh: true })) ?? { shares: {}, links: {} };
        /*
         * Read again before a batch that names a share or link it doesn't hold: one made in another
         * tab or on another device since the walk began. Else that batch would leave it out, and
         * the server ends what a change doesn't carry: the person shared with loses it silently.
         */
        const unknownTo = (nodes: readonly RotationWorkNode[]) =>
            nodes.some(
                (n) =>
                    n.shares.some((share) => !ledger.shares[n.id]?.includes(share.granteeUserId)) ||
                    n.links.some((link) => ledger.links[link.id] !== n.id),
            );
        // Who this person trusts: every record is checked before it is signed again, and without the
        // trust set the rotation stops here and is retried, never run unchecked. Asked again for each
        // batch, right before it is sealed: what it verifies is signed as this person's own for good.
        await trustedSigners();
        // A family folder's walk is checked against its member list (the worker requires it).
        const group = options.rotationTrust ? await options.rotationTrust() : null;
        /*
         * The same with the keys of whoever wrote these, for a change signed in version 2: it says under which of them
         * a record is. Without them it goes by the member list alone, for no record holds a key change up.
         */
        const groupFor = async (work: RotationWorkNode[]) => {
            if (!group || !currentUserId || !options.signsVersion2?.(currentUserId)) return group;
            const records = namedToKeep(signedOfWork(work));
            return inAct(wait, ws, () => options.rotationTrust!(true, records, wait)).catch(() => {
                stillIn(wait, ws, sitting);
                return group;
            });
        };
        // The identity this walk's work was asked for with: what it has of lists is of the version that one signs.
        let asked = identityUsed();
        // And carries the shares and links whose record verifies and whose digest is on the
        // folder's list (docs/family-sharing-design.md 3), read after every page of work, so a share
        // or link the page holds that was listed while the walk runs is carried, not ended. Every
        // batch judges by this device's mark as the walk began: each read moves the stored mark to
        // the list just read, and judged by that, a list that skipped versions this device never
        // saw would look unbroken from the second batch on, and carry what the first one refused.
        const mark = group && options.familyShares ? options.familyShares.readMark(ws) : null;
        let family: NonNullable<Awaited<ReturnType<typeof familyCarryInput>>['carry']> | null =
            null;
        // Items with a share or link that wait for the folder's list to be put right, and by whom.
        let waits: ListWaits = null;
        // Whether this walk already put back the empty list a batch made for an unreadable one.
        let listPutBack = false;
        let done = 0;
        // Which page of the work is next, and what doesn't open and is passed (walk-pages.ts).
        let pages = createWalkPages(rootId);
        let keptOpened = false;
        // The round each parent was last listed in: one that stays shut isn't listed again for every page.
        const listed = new Map<string, number>();
        // A node the worker would not carry into the new tree (design 2.10): only a manager clears it.
        let notCarried = false;
        // A family-folder node with shares or links, which family folders do not take (design 3.4).
        let shared = false;
        /*
         * At the end of a walk that leaves something: once more from the top, with every key the server
         * kept for this workspace's items, before anything is called broken.
         */
        /*
         * Items a key change could not re-key, looked at with everything kept for them
         * (docs/drive-design.md, "Items that don't open in a key change"). An item whose key opens is
         * re-keyed, carrying what opens with nothing; one whose key opens with nothing is frozen, and
         * the change closes around it. Only the owner, or a family's manager, is sent a look: anyone
         * else's walk goes past such items as before, for theirs to finish.
         */
        let canLook = true;
        /* And what members' batches replaced: false once the server said it isn't this account's to see. */
        let canCompare = true;
        /* Items put back from it, at the change number of each: not tried again as they are. */
        const triedBack = new Set<string>();
        /* Those of them the server didn't take so: they go on as if nothing were kept, which a later look finds. */
        const refusedBack = new Set<string>();
        /* Those compared once more, by the keys this account has now. */
        const comparedAgain = new Set<string>();
        /* Those of them that go in the batches after this look: what is in them goes back with them. */
        const goingBack = new Set<string>();
        /* Whether the server has served this walk a look: it does only for the drive's holder. */
        let holder = false;
        let firstLook = true;
        let had: HadPath[] = [];
        /* Each item at the change number it was looked at: not looked at again unless it changes. */
        const lookedAt = new Set<string>();
        /*
         * Fresh epochs for items at the target already whose envelope opens for nobody: `before` for one
         * a batch gave a dead key, which goes from its previous envelope; else its key is a kept one.
         */
        const againAt = new Map<string, { epoch: number; before: boolean; changeSeq: number }>();
        /* Those the server took none for, each as the look had it: not given one again unless it changed. */
        const notGiven = new Map<string, number>();
        /* What the server last answered `unsupported`, at the change number it was sent at (updateFinishes). */
        const unsupported = new Map<string, number>();
        /* How a kept name put back is signed. */
        const putBackAs = new Map<string, SignatureForm>();
        /* Folders to give a key again: no work, so asked for by themselves and sent first. */
        let extra: RotationWorkNode[] = [];
        /*
         * Items that open, with a link that doesn't, or a past key or the key of an earlier version not
         * found, at their change numbers: looked at for the keys kept
         * for them alone. Nothing such a look says of the item itself counts, so it never freezes one or
         * keeps it waiting: after one with others, and one by itself where that wasn't enough, the item
         * goes on with what opened it. Apart from `lookedAt`: one that stops opening is looked at as any.
         */
        const lookedForLinks = new Set<string>();
        /* Those whose links were tried with every key a look gives: only then does a link end. */
        const linksTried = new Set<string>();
        /* Items to look at, by id: at which change number, and whether for their links alone. */
        const toLook = new Map<string, { changeSeq: number; links: boolean }>();
        /* A folder above the change's own item opens for nobody as it is, and no ordinary move puts it right. */
        let shutAbove = false;
        const wants = (n: { id: string; changeSeq?: number | null }, links = false) =>
            toLook.set(n.id, { changeSeq: n.changeSeq ?? 0, links });
        /*
         * Folders in a family's change, at its epoch already, whose key opens for nobody and that have no
         * other yet, as the last look had each, with the folders above it. No work names them, so they are
         * seen to before the change ends: while there are any, the work is asked for from `FROM_THE_TOP`.
         * `waits`: the look couldn't say, or it isn't this app's to read. Never set aside.
         */
        const owed = new Map<
            string,
            { changeSeq: number; within: readonly string[]; waits: boolean }
        >();
        /* How often each was looked at once more, with nothing else left to do. */
        const lastTries = new Map<string, number>();
        /* Set aside, or in something that was: its keys stay as they are, with those before. */
        const isAside = (id: string) => {
            for (const [each, { within }] of owed)
                if (each === id || within.includes(id)) owed.delete(each);
        };
        async function look() {
            const items: string[] = [];
            const forLinks: string[] = [];
            const alone: string[] = [];
            const at = new Map(
                [...toLook].map(([id, { changeSeq }]) => [id, `${id}:${changeSeq}`]),
            );
            for (const [id, { links }] of toLook) {
                const before = lookedAt.has(at.get(id)!);
                if (!links && !before) items.push(id);
                if (links) (before || lookedForLinks.has(at.get(id)!) ? alone : forLinks).push(id);
            }
            toLook.clear();
            if (!canLook) return false;
            goingBack.clear();
            let moved = false;
            const undecided: string[] = [];
            while (items.length || forLinks.length || alone.length) {
                const asking = items.length ? items : forLinks.length ? forLinks : alone;
                const single = asking === alone;
                const links = asking !== items;
                let batch = asking.splice(0, single ? 1 : MAX_LOOK);
                // What a member's batch replaced goes back first: with it, nothing is given up on.
                if (!links && group !== null) {
                    const back = await replacedFirst(batch);
                    if (back.size) {
                        moved = true;
                        for (const id of batch) if (back.has(id)) lookedAt.add(at.get(id) ?? '');
                        batch = batch.filter((id) => !back.has(id));
                        if (!batch.length) continue;
                    }
                }
                let page: LookPage;
                try {
                    // By itself, with all that is kept for the folders above it too.
                    page = await api.lookAt(ws, { items: batch, had: single ? [] : had });
                } catch (error) {
                    // Not this account's to look at (a member of a family), or a server from before.
                    if (error instanceof DriveApiError && notServed(error)) {
                        canLook = false;
                        return moved;
                    }
                    // Too many looks in a minute: a rest, and the same ones again.
                    if (error instanceof DriveApiError && error.status === 429) {
                        await new Promise((done) => setTimeout(done, LOOK_REST_MS));
                        asking.unshift(...batch);
                        continue;
                    }
                    throw error;
                }
                asking.unshift(...page.left);
                // Served a look: this account holds the drive (its owner, or a manager of the family).
                holder = true;
                if (links) {
                    const judged = await rpc('driveLookNodes', {
                        workspaceId: ws,
                        page: lookInput(page),
                        fresh: firstLook || single,
                        forLinks: true,
                    });
                    firstLook = false;
                    had = judged.had;
                    for (const id of batch) {
                        if (page.left.includes(id)) continue;
                        moved = true;
                        lookedForLinks.add(at.get(id)!);
                        if (single || !judged.cut.includes(id)) linksTried.add(at.get(id)!);
                    }
                    continue;
                }
                // The folders above, as they are now, opened here as a listing would: one in the
                // Trash is listed by nothing, and what is in it takes its key from it all the same.
                // So one that opens for nobody itself is found here, and looked at next.
                for (const folder of await decorate(page.above.map(({ node }) => node)))
                    if (
                        unopenedKeys.has(folder) &&
                        !asking.includes(folder.id) &&
                        !lookedAt.has(`${folder.id}:${folder.changeSeq ?? 0}`)
                    )
                        asking.push(folder.id);
                const judged = await rpc('driveLookNodes', {
                    workspaceId: ws,
                    page: lookInput(page),
                    fresh: firstLook,
                });
                firstLook = false;
                had = judged.had;
                const freezing: { id: string; changeSeq: number }[] = [];
                const sure = new Set<string>();
                const again = new Map<string, { before: boolean; changeSeq: number }>();
                // Asked for and not there any more: owed nothing.
                for (const id of batch)
                    if (!page.left.includes(id) && !page.items.some(({ node }) => node.id === id))
                        owed.delete(id);
                for (const verdict of judged.looks) {
                    const looked = `${verdict.id}:${verdict.changeSeq}`;
                    lookedAt.add(looked);
                    const item = page.items.find(({ node }) => node.id === verdict.id)!;
                    const within = foldersAbove(page, verdict.id);
                    const inChange = verdict.id === rootId || within.includes(rootId);
                    const atTarget = group !== null && item.node.keyEpoch >= targetEpoch;
                    owed.delete(verdict.id);
                    const { changeSeq } = verdict;
                    if (inChange && atTarget && judged.shut.includes(verdict.id))
                        owed.set(verdict.id, { changeSeq, within, waits: verdict.do === 'wait' });
                    if (!inChange) {
                        // Not this change's to give new keys, whatever opens it: see setAside.
                        shutAbove ||= verdict.do !== 'wait' && judged.shut.includes(verdict.id);
                        continue;
                    }
                    if (verdict.do === 'freeze') {
                        freezing.push({ id: verdict.id, changeSeq: verdict.changeSeq });
                        if (verdict.sure) sure.add(verdict.id);
                        continue;
                    }
                    if (verdict.do === 'wait') undecided.push(looked);
                    if (verdict.do !== 'rekey') continue;
                    // At the target already, and moved with noise since it was made: a family's
                    // change carries no key but one its folder's present key leads to (NOT_CARRIED),
                    // so it gets another from the kept one.
                    const kept =
                        atTarget &&
                        item.keys.some(({ keyEpoch }) => keyEpoch === item.node.keyEpoch);
                    if (atTarget && (verdict.again || kept))
                        owed.set(verdict.id, { changeSeq, within, waits: false });
                    if ((verdict.again || kept) && notGiven.get(verdict.id) === verdict.changeSeq) {
                        undecided.push(looked);
                        continue;
                    }
                    moved = true;
                    if (!judged.cut.includes(verdict.id)) linksTried.add(looked);
                    if (typeof verdict.name === 'number')
                        putBackAs.set(
                            verdict.id,
                            await putBackForm(withName(item, verdict.name), wait),
                        );
                    if (verdict.again || kept)
                        again.set(verdict.id, {
                            before: verdict.again,
                            changeSeq: verdict.changeSeq,
                        });
                }
                if (again.size) {
                    const fresh = await givenAgain(api, ws, rootId, [...again.keys()]);
                    for (const [id, epoch] of fresh.epochs)
                        againAt.set(id, { epoch, ...again.get(id)! });
                    extra.push(...fresh.nodes);
                }
                if (freezing.length) {
                    const { results } = await api.freezeNodes(ws, rootId, freezing);
                    const frozen = results.some(({ status }) => status === 'ok');
                    told.setAside ||= frozen;
                    moved ||= frozen;
                    // At the change number the freeze gave it: anything since, and this look says nothing.
                    for (const { id, status, changeSeq } of results) {
                        if (status !== 'ok') continue;
                        isAside(id);
                        if (changeSeq !== undefined && sure.has(id)) shutHere.set(id, changeSeq);
                    }
                }
            }
            // What was waited for may be there by now: a folder given a key, say.
            if (moved) for (const looked of undecided) lookedAt.delete(looked);
            return moved;
        }
        /*
         * `back`: those of `ids`, and of the folders above them that don't open, that will again with what
         * a member's batch replaced, which the worker has ready by now (driveJudgeReplaced). What is the
         * same is confirmed. One whose stored file has to be asked first goes on as any other, and a
         * later look puts it back (replaced.ts): a key change waits for no download. Each at the change
         * number it had: one that changed is no item of this look any more.
         */
        async function replacedFirst(ids: readonly string[]) {
            const due = new Map<
                string,
                { changeSeq: number; within: string[]; shut: string[]; again: boolean }
            >();
            const fine: { id: string; changeSeq: number }[] = [];
            const asked = new Set(ids);
            for (let from = [...asked].sort(); from.length && canCompare;) {
                let page: ReplacedPage;
                try {
                    page = await api.replaced(ws, { items: from.slice(0, MAX_LOOK) });
                } catch (error) {
                    if (!(error instanceof DriveApiError)) throw error;
                    if (error.status === 429) {
                        await new Promise((done) => setTimeout(done, LOOK_REST_MS));
                        continue;
                    }
                    if (!notServed(error)) throw error;
                    canCompare = false;
                    break;
                }
                const last = page.nextCursor ?? from.slice(0, MAX_LOOK).at(-1)!;
                from = from.filter((id) => id > last);
                if (!page.items.length) continue;
                holder = true;
                const above = await decorate(page.above.map(({ node }) => node));
                const shut = new Set(
                    above.filter((each) => unopenedKeys.has(each)).map(({ id }) => id),
                );
                const more = [...shut].filter((id) => !asked.has(id));
                for (const id of more) asked.add(id);
                from = [...from, ...more].sort();
                let looks: Awaited<ReturnType<typeof judgeReplaced>>;
                try {
                    looks = await judgeReplaced(ws, page, wait, true);
                } catch (error) {
                    // Not after a lock: with nothing to put back, the look would give the item up.
                    stillIn(wait, ws, sitting);
                    if (
                        error instanceof DriveApiError ||
                        error instanceof TypeError ||
                        isUnsent(error) ||
                        passesByItself(error)
                    )
                        throw error;
                    // Nothing on it can be compared here, and a key change doesn't wait for that.
                    canCompare = false;
                    break;
                }
                for (const each of looks) {
                    if (!('verdict' in each)) continue;
                    const { id, changeSeq, verdict } = each;
                    if (verdict.do === 'confirm') fine.push({ id, changeSeq });
                    if (verdict.do !== 'put-back') continue;
                    const { node } = page.items.find((item) => item.node.id === id)!;
                    const within = foldersAbove(page, id);
                    // Only what this change is of. One it has re-keyed already, whose key opens for
                    // nobody, gets another, as a look's do.
                    if (id !== rootId && !within.includes(rootId)) continue;
                    if (triedBack.has(`${id}:${changeSeq}`)) continue;
                    const again = node.keyEpoch >= targetEpoch;
                    if (again && (!verdict.key || notGiven.get(id) === changeSeq)) continue;
                    due.set(id, {
                        changeSeq,
                        within,
                        shut: within.filter((folder) => shut.has(folder)),
                        again,
                    });
                }
            }
            // One in a folder that stays shut goes on to the look, which finds what else puts that right.
            for (let before = -1; before !== due.size;) {
                before = due.size;
                for (const [id, { shut }] of due)
                    if (shut.some((folder) => !due.has(folder) && !goingBack.has(folder)))
                        due.delete(id);
            }
            const again = [...due].filter(([, each]) => each.again);
            if (again.length) {
                const fresh = await givenAgain(
                    api,
                    ws,
                    rootId,
                    again.map(([id]) => id),
                );
                for (const [id, { changeSeq, within }] of again) {
                    owed.set(id, { changeSeq, within, waits: false });
                    againAt.set(id, { epoch: fresh.epochs.get(id)!, before: false, changeSeq });
                }
                extra.push(...fresh.nodes);
            }
            for (const [id, { changeSeq }] of due) {
                triedBack.add(`${id}:${changeSeq}`);
                goingBack.add(id);
            }
            for (let at = 0; at < fine.length; at += MAX_KEPT_CONFIRM)
                await api.confirmReplaced(ws, fine.slice(at, at + MAX_KEPT_CONFIRM));
            return new Set(due.keys());
        }
        /* The folders an item on a look's page is in, the nearest first. */
        function foldersAbove(page: Pick<KeptPage, 'items' | 'above'>, id: string) {
            const nodes = new Map(
                [...page.above, ...page.items].map(({ node }) => [node.id, node]),
            );
            const above: string[] = [];
            for (let at = nodes.get(id)?.parentId; at && !above.includes(at);) {
                above.push(at);
                at = nodes.get(at)?.parentId;
            }
            return above;
        }
        /*
         * With nothing else left to do, what becomes of the folders still owed a key. Each is looked at once
         * more, and given another if that can be done now. Else it is set aside as that look had it, which
         * puts the key it had before back, and it is given new ones at a later look, as anything set aside.
         * Nothing here says that it opens for nobody, so nothing offers to delete it. False when the server
         * takes that for one of them neither: the walk stops, and the change stays open.
         */
        async function lastTry() {
            if (!canLook) return false;
            const again = (ids: string[], tries: number) => {
                for (const id of ids) {
                    const { changeSeq } = owed.get(id)!;
                    lastTries.set(id, tries);
                    notGiven.delete(id);
                    lookedAt.delete(`${id}:${changeSeq}`);
                    wants({ id, changeSeq });
                }
                return lookedAgain();
            };
            const untried = [...owed.keys()].filter((id) => !lastTries.has(id));
            if (untried.length) {
                await again(untried, 1);
                return true;
            }
            // One in another of them goes with it.
            const tops = [...owed].filter(([, { within }]) => !within.some((id) => owed.has(id)));
            if (tops.some(([, { waits }]) => waits)) return false;
            const { results } = await api.freezeNodes(
                ws,
                rootId,
                tops.map(([id, { changeSeq }]) => ({ id, changeSeq })),
            );
            const changed: string[] = [];
            for (const [id] of tops) {
                const status = results.find((each) => each.id === id)?.status;
                if (status === 'ok') {
                    isAside(id);
                    told.setAside = true;
                } else if (status === 'stale' && lastTries.get(id)! < 2) changed.push(id);
                else return false;
            }
            if (changed.length) await again(changed, 2);
            return true;
        }
        /*
         * At the end of a walk that leaves something, where a folder above the change's own item is why:
         * the item set aside, frozen as it is. That folder opens for nobody, or only new keys of its own
         * put it right, and those wait for this change to end. Only while the item has its old key, so
         * that nothing can have been sealed under a new one.
         */
        async function setAside() {
            if (!shutAbove) return false;
            shutAbove = false;
            const { nodes } = await api.rotationItems(ws, rootId, [rootId]);
            const [own] = nodes;
            if (!own || own.keyEpoch >= targetEpoch) return false;
            const { results } = await api.freezeNodes(ws, rootId, [
                { id: rootId, changeSeq: own.changeSeq ?? 0 },
            ]);
            if (results[0]?.status !== 'ok') return false;
            told.setAside = true;
            pages = createWalkPages(rootId);
            return true;
        }
        /* An item's envelope to take its key from: its own, or the one before a batch gave it a dead key. */
        const wrappedNow = (n: RotationWorkNode) =>
            againAt.get(n.id)?.before
                ? {
                      keyEpoch: n.prevKeyEpoch!,
                      wrappedParentKeyEpoch: n.prevParentKeyEpoch!,
                      keyEnvelope: n.prevKeyEnvelope!,
                  }
                : {
                      keyEpoch: n.keyEpoch,
                      wrappedParentKeyEpoch: n.parentKeyEpoch,
                      keyEnvelope: n.keyEnvelope,
                  };
        /* The epoch an item's new key takes: the target, or a fresh one for one given a dead key. */
        const epochOf = (id: string) => againAt.get(id)?.epoch ?? targetEpoch;
        /*
         * What a child is wrapped under: its folder's key as it is now, at the target, or above it for
         * one given a key again, or made at a higher epoch while the change ran.
         */
        function parentEpoch(n: { parentId: string | null }) {
            const held = n.parentId === null ? undefined : openedNodes.get(n.parentId)?.epoch;
            return held !== undefined && held > targetEpoch ? held : targetEpoch;
        }
        /*
         * What the root's new key is wrapped under: its folder's key as this device holds it, which is
         * the one it names unless that folder has had new keys since (a frozen item given new keys).
         */
        function rootWrap(n: { parentId: string | null; parentKeyEpoch: number }) {
            const held = n.parentId === null ? undefined : openedNodes.get(n.parentId)?.epoch;
            return held ?? n.parentKeyEpoch;
        }
        /* Of folders to be given a key again, those the server has none for: no work, so looked at again. */
        function letGo(giving: RotationWorkNode[]) {
            for (const n of giving) {
                const given = againAt.get(n.id);
                if (!given) continue;
                // Held back for its links alone: sent again once they had their look.
                if (toLook.get(n.id)?.links) {
                    extra.push(n);
                    continue;
                }
                againAt.delete(n.id);
                notGiven.set(n.id, given.changeSeq);
                lookedAt.delete(`${n.id}:${given.changeSeq}`);
                wants(n);
            }
        }
        /* After a look found a way through: the work read again from the top, those items tried again. */
        async function lookedAgain() {
            const asked = [...toLook.keys()];
            if (!(await look())) return false;
            pages = createWalkPages(rootId);
            pages.reopen(asked);
            listed.clear();
            return true;
        }
        /* All that is still to be done, read once more; nothing where another device finished it meanwhile. */
        async function left() {
            const nodes: RotationWork['nodes'] = [];
            let after: string | null = null;
            do {
                const page: RotationWork = await api.rotationWork(ws, rootId, after);
                if (page.done) return [];
                nodes.push(...page.nodes);
                after = page.nextCursor;
            } while (after);
            return nodes;
        }
        async function withKept() {
            if (keptOpened) return false;
            keptOpened = true;
            if (!(await openKept(ws))) return false;
            pages = createWalkPages(rootId);
            listed.clear();
            notCarried = shared = false;
            waits = null;
            return true;
        }
        for (;;) {
            // News heard since the last batch is filed first, with nothing held here: a walk that
            // stopped for it would leave someone removed with the old keys for longer.
            await admitQueued(ws);
            // Folders given a key again go by themselves, the one above first: until the server has
            // it, whatever is further down is listed through a folder that opens for nobody. And before
            // the work is asked for: such a folder has its key before the change may end.
            const giving = deferChildren(extra);
            extra = extra.filter((n) => !giving.includes(n));
            const work: Pick<RotationWork, 'nodes' | 'nextCursor' | 'done'> | null = giving.length
                ? { nodes: giving, nextCursor: null, done: false }
                : await api
                      .rotationWork(ws, rootId, pages.cursor() ?? (owed.size ? FROM_THE_TOP : null))
                      .catch((error: unknown) => {
                          if (isBehind(error)) return null;
                          throw error;
                      });
            if (!work) continue;
            if (work.done) break;
            if (!work.nodes.length && !pages.cursor() && owed.size) {
                if (await lastTry()) continue;
                break;
            }
            remember(work.nodes);
            // Never sent in a format this client doesn't read, which would look like one that doesn't open.
            const tried = new Set(
                pages
                    .worthTrying(work.nodes)
                    .filter(
                        (n) => (n.envelopeSuite ?? DRIVE_ENVELOPE_SUITE) === DRIVE_ENVELOPE_SUITE,
                    ),
            );
            let open = deferChildren(work.nodes).filter((n) => tried.has(n));
            // Parents not opened on this device at the epochs their children need (a resumed
            // rotation, a deep subtree, one another device re-keyed first, one opened from the
            // device's older copy): listing a parent opens it under the key the server holds and,
            // mid-rotation, its previous key too. A child opens under the epoch it is wrapped
            // under and is wrapped again under the target.
            const parents = new Set<string>();
            for (const n of open) {
                if (n.parentId === null || listed.get(n.parentId) === pages.round()) continue;
                const needs =
                    n.id === rootId
                        ? [n.parentKeyEpoch]
                        : againAt.has(n.id)
                          ? [wrappedNow(n).wrappedParentKeyEpoch, parentEpoch(n)]
                          : [n.parentKeyEpoch, parentEpoch(n)];
                if (!needs.every((epoch) => holdsKey(n.parentId!, epoch))) parents.add(n.parentId);
            }
            for (const parentId of parents) {
                listed.set(parentId, pages.round());
                const chain = await listFolder(parentId).then(
                    ({ ancestors, folder }) => [...ancestors, folder],
                    (error: unknown) => {
                        // In the Trash, or gone: what is in it waits, and the rest goes on. A look
                        // has the keys of a folder in the Trash all the same.
                        unlisted(error);
                        for (const n of open) if (n.parentId === parentId) wants(n);
                        return [];
                    },
                );
                // The highest one that doesn't open, if its own key is why: nothing below it opens either.
                const at = chain.findIndex((folder) => folder.openError);
                if (at >= 0 && unopenedKeys.has(chain[at]!)) {
                    pages.shut(chain[at]!, 'key', { below: chain.slice(at + 1) });
                    wants(chain[at]!);
                    // Known here, whether or not this account is served a look at it.
                    const top = chain.findIndex(({ id }) => id === rootId);
                    if (group && top >= 0 && at >= top && chain[at]!.keyEpoch >= targetEpoch)
                        owed.set(chain[at]!.id, {
                            changeSeq: chain[at]!.changeSeq ?? 0,
                            within: chain
                                .slice(0, at)
                                .map(({ id }) => id)
                                .reverse(),
                            waits: true,
                        });
                }
            }
            if (parents.size) open = pages.worthTrying(open);
            // Nothing here can take a new key: on to the next page, with nothing more asked for it.
            if (!open.length) {
                letGo(giving);
                if ((await lookedAgain()) || giving.length) continue;
                pages.walked(work, new Set());
                if (pages.end() && !(await withKept()) && !(await setAside())) break;
                continue;
            }
            let held: ListWaits = null;
            let unvouched = false;
            if (group && options.familyShares) {
                const list = await familyCarryInput(ws, mark, walk.endUnvouched === true);
                family = list.carry ?? null;
                held = list.waits ?? null;
                unvouched = list.unvouched === true;
            }
            if (!group && options.ledger && unknownTo(open))
                ledger = (await options.ledger.read({ fresh: true })) ?? ledger;
            // A family folder's walk refuses any share or link the server lists on a node, the
            // walker's own included (design 3.4): none is made there, so none is sealed again or
            // filtered down to the ledger's and the rest left to close. The worker and the core
            // refuse such a node alike; this one never reaches the worker.
            // Without the family's sharing at hand, or while its list waits to be put right, a node
            // with any stays as it is.
            const sending = group && !family ? open.filter((n) => !holdsGrants(n)) : open;
            if (sending.length < open.length) {
                if (held) waits = held;
                else shared = true;
            } else if (family) waits = null;
            const input = {
                workspaceId: ws,
                targetEpoch,
                granterUserId: currentUserId,
                ...(group ? { group } : {}),
                ...(family ? { familyShares: family } : {}),
                nodes: await Promise.all(
                    sending.map(async (n) => ({
                        id: n.id,
                        kind: n.kind,
                        parentId: parentRef(n),
                        parentKeyEpoch: n.id === rootId ? rootWrap(n) : parentEpoch(n),
                        // One the change gave a dead key goes from its previous one, to a fresh epoch.
                        ...wrappedNow(n),
                        ...(againAt.has(n.id)
                            ? {
                                  againAt: epochOf(n.id),
                                  ...(againAt.get(n.id)!.before ? { fromBefore: true } : {}),
                                  ...(n.nameBefore && againAt.get(n.id)!.before
                                      ? {
                                            nameBefore: {
                                                metadataVersion: n.nameBefore.metadataVersion,
                                                metadataEnvelope: n.nameBefore.metadataEnvelope,
                                                metadataSigner:
                                                    n.nameBefore.metadataSigner?.id ?? null,
                                                metadataSignature: n.nameBefore.metadataSignature,
                                                metadataRekey: servedRekeyOf(
                                                    n.nameBefore.metadataRekey,
                                                ),
                                            },
                                        }
                                      : {}),
                              }
                            : {}),
                        changeSeq: n.changeSeq ?? 0,
                        ...(n.metadataUnopened ? { metadataUnopened: true } : {}),
                        ...(putBackAs.has(n.id) ? { putBackAs: putBackAs.get(n.id)! } : {}),
                        ...(refusedBack.has(`${n.id}:${n.changeSeq ?? 0}`)
                            ? { nothingBack: true }
                            : {}),
                        metadataVersion: n.metadataVersion,
                        metadataEnvelope: n.metadataEnvelope,
                        metadataSigner: n.metadataSigner?.id ?? null,
                        metadataSignature: n.metadataSignature ?? null,
                        // The origin an earlier rotation kept: carried on, never sent back.
                        metadataRekey: servedRekeyOf(n.metadataRekey),
                        ...versionsOfWork(n),
                        shares: (
                            await Promise.all(
                                n.shares.map(async (share) => {
                                    // A family share: sealed to the keys its record names, which
                                    // the worker checks against the served ones (design 2).
                                    if (family)
                                        return {
                                            id: share.id,
                                            granteeUserId: share.granteeUserId,
                                            granteePublicKey: share.grantee.encryptionPublicKey,
                                            granteeKemPublicKey: share.grantee.kemPublicKey,
                                            granteeKeyVersion: share.grantee.keyVersion,
                                            record: share.record ?? null,
                                        };
                                    // The server names the grantee; the ledger says whether the
                                    // owner shared with them and the pin which keys are sealed to.
                                    // A share either refuses keeps its old envelope, which the
                                    // rotation leaves unopenable: closed, never re-sealed to someone
                                    // the person did not share with or a key they did not vouch for.
                                    // Only a verdict on the grantee leaves them out (the server then
                                    // revokes their share); any other failure stops the rotation
                                    // before this batch is sent, and its retry takes over.
                                    if (!ledger.shares[n.id]?.includes(share.granteeUserId))
                                        return null;
                                    if (!options.trustGrantee) return null;
                                    let keys: TrustedGrantee;
                                    try {
                                        keys = await options.trustGrantee(
                                            share.granteeUserId,
                                            share.grantee,
                                        );
                                    } catch (error) {
                                        if (error instanceof GranteeRefusedError) return null;
                                        throw error;
                                    }
                                    return {
                                        id: share.id,
                                        granteeUserId: share.granteeUserId,
                                        granteePublicKey: keys.encryptionPublicKey,
                                        granteeKemPublicKey: keys.kemPublicKey,
                                        granteeKeyVersion: keys.keyVersion,
                                    };
                                }),
                            )
                        ).filter((share) => share !== null),
                        // A link the owner did not make, or stopped, is left to the rotation to close;
                        // in a family folder, one whose record the worker does not carry.
                        links: family
                            ? n.links.map((link) => ({ ...link, record: link.record ?? null }))
                            : n.links.filter((link) => ledger.links[link.id] === n.id),
                    })),
                ),
            };
            let applied = 0;
            // A family's walk keeps every record as its writer signed it, and judges none: only whose a list of
            // past versions is that it may seal a key with.
            const evidence = group
                ? {
                      group: {
                          ...(await groupFor(sending))!,
                          ...(await halvesOfLists(ws, sending, wait)),
                      },
                  }
                : await evidenceOfWork(ws, sending, wait);
            await trustedSigners();
            // The keys the worker made become the nodes' own only for what the server applied:
            // whatever stops this batch, every other key it made is dropped, so a retry in this
            // tab walks those nodes again instead of finding them pending.
            const kept = new Set<string>();
            const refused = new Set<string>();
            // Whether a share of this batch may have been sealed by keys somebody has replaced.
            let outdated = false;
            // Whether this account's own were, which nothing is sent or taken for.
            let moved: unknown = null;
            // Those of this batch that something goes back of.
            const putting = new Set<string>();
            // From the first fresh key to the last one committed or dropped, no write in this tab
            // derives a key under these nodes (walk-holds.ts): the worker hands their pending keys
            // to whatever it wraps under them at the target, and the server may refuse them yet.
            const release = await takeFolders(
                worker,
                ws,
                sending.map((n) => ({ id: n.id, keyEpoch: epochOf(n.id) })),
            );
            // What the worker carried and ended, per node, reported only for the nodes the server
            // takes below: a node it refuses is walked again, and reported then.
            let carry: Map<string, FamilyCarried> | null = null;
            // The mark, or the list to put back, this batch hands over: kept only if the server
            // takes a node of it.
            let listAfter: FamilyListAfter | undefined;
            // Whether this batch holds other writes back (`keyChanges`), until its keys settle.
            let heldKeys = false;
            // News came while the batch was made, and nothing of it was sent: made again after it.
            let behind = false;
            try {
                const sealed = await rpc('driveRotateNodes', {
                    ...input,
                    ...evidence,
                    signers: await trustedSigners(),
                    // Only once the server has served this account a look, which it does for a holder
                    // alone: see CryptoRequests.
                    ...(holder ? { relabel: true } : {}),
                });
                listAfter = sealed.familyShares;
                if (sealed.familyShares) {
                    const unsealable = new Set(
                        sealed.nodes.flatMap((result) =>
                            result.error === undefined
                                ? result.links.flatMap((link) =>
                                      'unsealable' in link ? [link.id] : [],
                                  )
                                : [],
                        ),
                    );
                    carry = carriedPerNode(
                        input.nodes,
                        sealed.familyShares.ended,
                        unsealable,
                        sealed.familyShares.fromRemoved,
                    );
                }
                const batch = [];
                for (const [index, result] of sealed.nodes.entries()) {
                    const source = sending[index]!;
                    if (result.error !== undefined) {
                        if (result.error === NOT_CARRIED) notCarried = true;
                        if (result.error === SHARED_IN_FAMILY) shared = true;
                        if (result.error === KEYS_MOVED) moved ??= new KeysMovedError();
                        if (result.error === COMPARE_AGAIN) {
                            const at = `${source.id}:${source.changeSeq ?? 0}`;
                            // What can't be compared in this walk goes on without, and a later look puts it back.
                            if (comparedAgain.has(at)) refusedBack.add(at);
                            else {
                                comparedAgain.add(at);
                                for (const before of [lookedAt, triedBack]) before.delete(at);
                                wants(source);
                            }
                        }
                        if (result.unopened) {
                            pages.shut(source, result.unopened, result);
                            wants(source);
                        }
                        continue;
                    }
                    // A link's secret that opens with no key here may open with one kept for the item,
                    // healthy otherwise: made on a device that had a swapped key, say. Sent as it is,
                    // the server would end the link for good, so the item waits until every key kept
                    // for it was tried: in a look with others, and by itself where that wasn't enough.
                    const at = `${source.id}:${source.changeSeq ?? 0}`;
                    // As the past key, or the key of an earlier version, that isn't found.
                    if (
                        canLook &&
                        (result.links.some((link) => 'unopened' in link) ||
                            (result.ring && !isWhole(result.ring))) &&
                        !linksTried.has(at)
                    ) {
                        wants(source, true);
                        continue;
                    }
                    if (
                        result.metadataFromReplaced ||
                        result.versions.some((version) => version.fromReplaced) ||
                        result.pastFromReplaced
                    )
                        putting.add(source.id);
                    const signed = result.metadataSignature || result.metadataRekey;
                    if (!result.rewrap && !signed && !result.metadataCarried)
                        throw new Error('The rotation could not sign what it sealed. Try again.');
                    batch.push({
                        id: source.id,
                        changeSeq: source.changeSeq ?? 0,
                        parentKeyEpoch:
                            source.id === rootId ? rootWrap(source) : parentEpoch(source),
                        keyEnvelope: result.keyEnvelope,
                        rotated: result.rewrap
                            ? null
                            : {
                                  // Carried as it is: the server keeps it, with its writer's signature.
                                  metadataEnvelope: result.metadataCarried
                                      ? null
                                      : result.metadataEnvelope,
                                  ...(result.metadataFromKept
                                      ? { metadataFromKept: result.metadataFromKept }
                                      : {}),
                                  ...(result.metadataFromReplaced
                                      ? { metadataFromReplaced: result.metadataFromReplaced }
                                      : {}),
                                  ...(result.hold ? { hold: true } : {}),
                                  ...(againAt.has(source.id)
                                      ? { againAt: epochOf(source.id) }
                                      : {}),
                                  ...(result.prevKeyEnvelope
                                      ? { prevKeyEnvelope: result.prevKeyEnvelope }
                                      : {}),
                                  metadataSignature: result.metadataSignature,
                                  metadataRekey: result.metadataRekey ?? null,
                                  ...(result.metadataDropOrigin
                                      ? { metadataDropOrigin: true }
                                      : {}),
                                  versions: result.versions.map(({ carried, ...version }) =>
                                      carried ? { ...version, contentKeyEnvelope: null } : version,
                                  ),
                                  ...(result.ring ? { ring: result.ring } : {}),
                                  shares: result.shares,
                                  links: result.links.flatMap((link) =>
                                      'unsealable' in link
                                          ? []
                                          : [
                                                {
                                                    id: link.id,
                                                    linkEnvelope: link.linkEnvelope,
                                                    secretEnvelope: link.secretEnvelope,
                                                },
                                            ],
                                  ),
                                  unsealableLinks: result.links.flatMap((link) =>
                                      'unsealable' in link ? [link.id] : [],
                                  ),
                              },
                    });
                }
                // Sent in parts by size, in order: what one part applied is kept even if a later
                // part fails, since the server applies each node on its own.
                for (const part of rotationParts(ws, batch, options.rotationPartBytes)) {
                    await ready(ws);
                    sendingRotation = heldKeys;
                    const send = () => server.rotateNodes(ws, rootId, part);
                    // Once more as it leaves, since it is signed first: news that came meanwhile keeps the first
                    // part back, as it does before that. Never the hold on other writes, which is this change's own,
                    // so this stands for the gate's second look (`commits`).
                    const first = !heldKeys;
                    const check = () => {
                        const refused = first ? writeRefusal(ws) : null;
                        if (refused && refused !== KEY_CHANGE_PENDING)
                            throw new WriteRefused(refused);
                    };
                    let rotating: ReturnType<DriveApi['rotateNodes']>;
                    try {
                        rotating = options.writeGate?.gates(server)
                            ? options.writeGate.dispatch(undefined, send, { commits: true, check })
                            : send();
                    } finally {
                        sendingRotation = false;
                    }
                    if (!heldKeys) {
                        heldKeys = true;
                        keyChanges++;
                    }
                    let results;
                    try {
                        ({ results } = await rotating);
                    } catch (error) {
                        if (!(error instanceof KeysMovedError) && !isUpgraded(error)) throw error;
                        // Those before the refused one are in: the error says which.
                        moved = error;
                        results = resultsIn(error);
                    }
                    for (const r of results)
                        if (r.status === 'ok' || r.status === 'already') kept.add(r.id);
                        // Of these nothing was looked at.
                        else if (!moved) refused.add(r.id);
                    for (const { id, status } of results) {
                        const source = sending.find((each) => each.id === id);
                        if (status === 'stale' && source?.shares.length) outdated = true;
                        const { ring } = batch.find((each) => each.id === id)?.rotated ?? {};
                        // A past key or an earlier version it couldn't open: a manager's device can go on.
                        const missing = ring && !isWhole(ring);
                        if (status === 'unsupported' && source && missing)
                            pages.shut(source, 'version');
                        // Else it is the form this version sends. What only a manager's device may send comes from
                        // a look, which the server gives no other, and a version is named only if none has been.
                        // One that something was to go back of is sent again without that first.
                        if (status === 'unsupported' && !missing && !putting.has(id))
                            unsupported.set(id, part.find((n) => n.id === id)!.changeSeq);
                        else unsupported.delete(id);
                    }
                    applied = kept.size;
                    // The other parts are signed by the same keys.
                    if (moved) break;
                }
            } catch (error) {
                if (!isBehind(error) || applied) throw error;
                behind = true;
            } finally {
                for (const [id, counts] of carry ?? [])
                    if (kept.has(id)) told.items.set(id, counts);
                const ids = work.nodes.map((n) => n.id);
                // The worker holds the target key of each node kept from now on: nothing older from
                // the device's copy is opened over it (`isCurrent`).
                for (const n of work.nodes)
                    if (kept.has(n.id)) {
                        sentEpoch(n.id, epochOf(n.id));
                        rekeyedHere.set(n.id, epochOf(n.id));
                    }
                try {
                    await rpc('driveRotateCommit', {
                        workspaceId: ws,
                        nodeIds: ids.filter((id) => kept.has(id)),
                    });
                    await rpc('driveRotateDrop', {
                        workspaceId: ws,
                        nodeIds: ids.filter((id) => !kept.has(id)),
                    });
                } finally {
                    release();
                    // The worker's keys settled: its news filed, then other writes may go.
                    if (heldKeys) {
                        heldKeys = false;
                        await fileOwn(ws).catch(() => {});
                        keyChanges--;
                        if (keyChanges === 0) wakeAtKeys();
                        wakeAtHead();
                    }
                }
                // What the server refused may be another device's now, under a key this worker
                // never held: opened again from the server before anything is wrapped under it.
                for (const n of sending)
                    if (!kept.has(n.id)) {
                        openedNodes.delete(n.id);
                        listed.delete(n.id);
                    }
                for (const n of work.nodes)
                    if (kept.has(n.id))
                        openedNodes.set(n.id, {
                            epoch: epochOf(n.id),
                            previous: againAt.has(n.id)
                                ? wrappedNow(n).keyEpoch
                                : n.keyEpoch !== targetEpoch
                                  ? n.keyEpoch
                                  : (n.prevKeyEpoch ?? null),
                        });
                for (const n of work.nodes)
                    if (kept.has(n.id)) {
                        againAt.delete(n.id);
                        owed.delete(n.id);
                    }
            }
            if (behind) {
                // Nothing went: these are in no page of the work, and would be asked for by nothing.
                extra.unshift(...giving);
                continue;
            }
            // The mark moves after every batch the server took; an empty list is put back once only.
            if (listAfter && kept.size > 0 && !unvouched)
                listPutBack = (await keepListAfter(ws, listAfter, listPutBack)) || listPutBack;
            done += applied;
            onProgress?.(done);
            // One that was to go back and wasn't taken has its look now, as any other: tried so again,
            // it would be refused again, and the change would never end.
            for (const n of sending) {
                if (!refused.has(n.id) || !putting.has(n.id)) continue;
                const at = `${n.id}:${n.changeSeq ?? 0}`;
                if (refusedBack.has(at)) continue;
                triedBack.add(at);
                refusedBack.add(at);
                if (againAt.has(n.id)) continue;
                lookedAt.delete(at);
                wants(n);
            }
            letGo(giving);
            // This account's own, upgraded since the walk began: read again from the top, by the new ones.
            if (outdated || moved) {
                if (await identityMoved(moved ? asked : undefined)) {
                    asked = identityUsed();
                    pages = createWalkPages(rootId);
                    listed.clear();
                    continue;
                }
                // The same keys there were: made with them again, it would be refused again.
                if (moved) throw moved;
            }
            if ((await lookedAgain()) || giving.length) continue;
            pages.walked(work, kept);
            if (pages.end() && !(await withKept()) && !(await setAside())) break;
        }
        // Or a shared folder given a key again waits, and what is in it was passed over as shut.
        if (pages.end() && waits && !shared && !notCarried)
            throw new RotationWaitsError(waits === 'here');
        if (
            pages.end() === 'late' &&
            unsupported.size &&
            !owed.size &&
            updateFinishes(await left(), unsupported)
        )
            throw new RotationOutdatedError(rootId, targetEpoch);
        if (pages.end() === 'late')
            throw new Error(
                shared
                    ? 'An item in this family folder has a share or link this device couldn’t check, so its keys weren’t changed. End it in Shared outside the family, then the key change finishes.'
                    : notCarried
                      ? 'One item in this folder can’t take the new keys. A manager can move it to Trash and delete it forever, then the key change finishes.'
                      : 'Some items couldn’t get new keys yet.',
            );
        // Envelopes changed under every folder: what this client listed is stale.
        openedNodes.clear();
        if (pages.end()) throw new RotationUnopenedError(pages.unopened(), rootId);
        if (owed.size)
            throw new RotationUnopenedError(
                [...owed].map(([id, { within }]) => ({
                    id,
                    parentId: within[0] ?? null,
                    what: 'key',
                })),
                rootId,
            );
        return { rotated: done };
    }
    /*
     * What a family folder's walk carries shares by: the folder's list as it opens under the
     * folder's key now (the roster that started the walk carried it), the family's member lists,
     * and the mark the walk judges by. The list is checked against the newest mark too, which this
     * walk's earlier batches or an edit here may have moved since. One that doesn't follow it is
     * repaired (`readList`) before anything is judged by it: until a list that does is stored, an
     * item with a share or link waits (`waits`), since a share sealed again by a list nobody else
     * has could be missing from the next one. One older than the mark stops the walk with nothing
     * ended, unless the mark is from before it kept the document's number, and so can't tell an
     * older copy from a list written out of turn: then those items wait for another device.
     * `endUnvouched`: nothing waits and nothing stops, for a removal that has to finish this change
     * first. What the list can't vouch for ends instead, and the list is left as it is.
     */
    async function familyCarryInput(
        ws: string,
        mark: FamilySharesMark | null,
        endUnvouched: boolean,
    ) {
        const family = options.familyShares!;
        const newest = family.readMark(ws);
        const { checked, refused, here, rosters, document, opened, documentVersion } =
            await readList(ws);
        const served = document ? { version: document.version, envelope: document.envelope } : null;
        const older = refused instanceof Error && refused.message === OLDER_LIST;
        if (endUnvouched && (older || repairable(refused)))
            return {
                carry: { document: UNREADABLE_LIST, served, rosters, mark: newest },
                unvouched: true,
            };
        if (repairable(refused)) return { waits: here ? ('here' as const) : ('manager' as const) };
        if (older) {
            if (newest && newest.documentVersion === undefined)
                return { waits: 'manager' as const };
            throw refused;
        }
        return {
            carry: {
                // A list that does not open goes to the worker as such: the walk then carries no share
                // or link, and puts an empty list back (keepListAfter), rather than stopping every time.
                document: document && documentVersion === null ? UNREADABLE_LIST : opened,
                served,
                rosters,
                // The mark the walk began with, less the rows no list at this number could have: the
                // newest mark took this list, so a repair here let go of them, and they would refuse it.
                // One that does not read or verify is the worker's to answer: it ends what it judges,
                // whatever the mark, and the empty list it makes must follow the newest this device
                // saw, or this device would refuse it as older.
                mark: checked
                    ? mark && { ...mark, seen: rowsInReach(mark, documentVersion ?? undefined) }
                    : newest,
            },
        };
    }
    /*
     * After a batch the server took: this device's mark moves to the list the walk read (it
     * judged by the one it had), or the empty list the worker made in place of an unreadable one
     * is put back at the version served, and its mark kept once it is stored. A list another
     * member wrote meanwhile stands, and is read at the next key change. True once put back;
     * never twice in a walk (`putBack`).
     */
    async function keepListAfter(ws: string, after: FamilyListAfter, putBack: boolean) {
        const family = options.familyShares!;
        if (after.mark) family.writeMark(ws, after.mark);
        const replacement = after.replacement;
        if (!replacement || putBack) return false;
        try {
            await admitQueued(ws);
            const { envelope, workspaceKeyVersion } = await rpc('driveSealDocument', {
                workspaceId: ws,
                kind: FAMILY_SHARES_DOCUMENT,
                version: replacement.version + 1,
                document: replacement.document,
            });
            await api.putDocument(ws, FAMILY_SHARES_DOCUMENT, {
                version: replacement.version,
                envelope,
                keyVersion: workspaceKeyVersion,
            });
        } catch {
            // Not put back now (another write won, or the request failed): the next walk or key
            // change reads what is there and tries again.
            return false;
        }
        family.writeMark(ws, replacement.mark);
        return true;
    }
    /*
     * Feeds. The workspace feed and each mounted share's feed are polled by the
     * app; this client only turns a page into the folders whose listings are
     * stale and remembers which workspace a changed node belongs to.
     */
    async function changesSince(workspaceId: string, since: number) {
        const startedIn = generation;
        let page: Awaited<ReturnType<DriveApi['changes']>>;
        try {
            page = await api.changes(workspaceId, since);
        } catch (error) {
            // Not heard from: the server may be ahead, so writes wait for a catch-up that
            // reaches it (the next poll asks again, even if it brings nothing).
            if (generation === startedIn && catalogueWorkspace === workspaceId) failed();
            // Refused (removed, retired, signed out): what this device holds of it is withdrawn,
            // as a build's or a catch-up's refusal withdraws it.
            if (
                accessRefused(error) &&
                generation === startedIn &&
                catalogueWorkspace === workspaceId
            )
                await withdraw(workspaceId, error);
            throw error;
        }
        // Locked or withdrawn meanwhile: nothing of the page is taken in.
        if (generation !== startedIn) return page;
        saidKept(workspaceId, page);
        for (const change of page.changes) if (change.kind === 'node') remember([change.node]);
        const mine = catalogueWorkspace === workspaceId;
        if (mine) heardChanges(workspaceId, page.changes);
        // News: changes past what this catalogue has filed (its own writes', filed as they landed,
        // are not), or deletions gone by unnamed (`resync`, maybe on an empty page). Writes wait
        // from now until a catch-up has filed it (`ingest`).
        const newest = newsOf(page);
        const news = page.resync || (mine ? newest > catalogueCursor : page.changes.length > 0);
        if (mine && news) {
            owe(newest);
            if (page.resync) resyncSeq++;
        }
        // Checks refused while the drive wasn't confirmed: asked again now the server answers, or
        // search and tags would leave those rows out until something else is pressed.
        if (mine && stranded) void ready(workspaceId).catch(() => {});
        // The feed answers again after a build that failed before it held anything: built now.
        if (mine && catalogueState.phase === 'failed' && !standing && !building)
            void buildCatalogue(workspaceId).catch(() => {});
        // A build whose pull failed, or a catch-up that failed or gave up, is caught up from where
        // it stands: the poll's cursor is the app's, so even an empty page says to try again.
        else if (news || (mine && standing && (catalogueState.phase === 'failed' || !atHeadNow())))
            void ingest(workspaceId, page.resync).catch(() => {});
        return page;
    }
    async function shareChangesSince(shareId: string, cursor?: string) {
        const page = await api.shareChanges(shareId, cursor);
        for (const change of page.changes) if (change.kind === 'node') remember([change.node]);
        return page;
    }
    /* A rotation this account left unfinished, from any device; null when none. */
    function pendingRotation() {
        return workspace?.rotation ?? null;
    }
    async function resumeRotation(onProgress?: (done: number) => void) {
        const pending = workspace?.rotation;
        if (!pending || !workspace) return null;
        const result = await walkRotation(pending, onProgress);
        // Not if the drive was confirmed anew meanwhile (a lock and an unlock, say): that answer stands.
        if (workspace?.rotation === pending) workspace = { ...workspace, rotation: null };
        return result;
    }
    /*
     * This item's key change, taken up again as the server names it now. Null when it runs no more:
     * another tab or device finished it, and starting over would re-key everything once more.
     */
    async function resumeRotationOf(workspaceId: string, nodeId: string) {
        const running = await runningNow(workspaceId);
        return running?.nodeId === nodeId ? resumeRotation() : null;
    }
    /*
     * The change of an item's keys that a stop of someone's access owes. Only one that started after
     * the stop landed is it: one running by then may have given the item's new key to them already,
     * so that one is finished first and a new one follows, as on the phones. So is another item's,
     * left half-way by a tab that closed: the server starts none beside it. `started` is set once the
     * server has the one of this stop, and kept by the caller until it is through. Null when that one
     * runs no more: another tab or device finished it.
     */
    async function rotateSince(
        node: Pick<DriveNode, 'id' | 'workspaceId' | 'kind' | 'parentId'>,
        stop: { started: boolean },
    ) {
        const startedIn = session;
        const running = await runningNow(node.workspaceId);
        // One change runs at a time: of this item, it is the stop's own by now, or a later one.
        if (stop.started) return running?.nodeId === node.id ? resumeRotation() : null;
        if (running) await resumeRotation();
        // Locked meanwhile: nothing is started for whoever comes next.
        if (session !== startedIn) throw new Error('Unlock your account first.');
        // What the server named of the drive just now is filed first: the write gate starts nothing before.
        await admitQueued(node.workspaceId);
        return rotate(node, undefined, () => (stop.started = true));
    }
    /*
     * The key change running in this account's own drive, asked now, as the drive was first confirmed:
     * a refusal withdraws it, and writes wait for the changes it names. An item of another drive, a
     * family folder's say, is refused: this one's answer would call its change finished.
     */
    async function runningNow(workspaceId: string) {
        await ready();
        if (!ownDrive || workspace?.workspaceId !== workspaceId)
            throw new Error('Open Drive first.');
        return (await confirmNow()).rotation;
    }
    /*
     * Walks a rotation running in this workspace to its end, from what the
     * server names (a family folder's, from route 25 or a 409 rotating): the
     * same walk as `rotate`, from wherever it got to.
     */
    async function walkRotation(
        pending: { nodeId: string; targetEpoch: number },
        onProgress?: (done: number) => void,
        walk: WalkOptions = {},
    ) {
        if (!workspace) throw new Error('Open Drive first.');
        await identityMoved(); // As in `rotate`.
        return walkStarted(pending, onProgress, walk);
    }
    /* The same for one this device started just now, its identity asked for before. */
    async function walkStarted(
        pending: { nodeId: string; targetEpoch: number },
        onProgress?: (done: number) => void,
        walk: WalkOptions = {},
    ) {
        if (!workspace) throw new Error('Open Drive first.');
        const root = await api
            .children(workspace.workspaceId, pending.nodeId)
            .then((listing) => listing.folder)
            .catch(() => null);
        // A file root has no listing; its parent's listing names it.
        const kind = root ? ('folder' as const) : ('file' as const);
        let parentId: string | null = root?.parentId ?? null;
        if (!root) {
            const trash = await api.trashListing(workspace.workspaceId).catch(() => null);
            parentId =
                trash?.items.find((item) => item.node.id === pending.nodeId)?.node.parentId ?? null;
        }
        return runRotation(
            workspace.workspaceId,
            pending.nodeId,
            pending.targetEpoch,
            kind,
            parentId,
            onProgress,
            walk,
        );
    }

    /*
     * What this account shares out. Shared by me always asks afresh, since it is fetched again
     * right after a change and must show it. The upgrade pass, which runs as Drive opens beside
     * Shared by me and re-seals only what was there already (a share it misses is found next
     * time), `join`s a request already on its way instead of sending its own.
     */
    let sharedByMeRequest: ReturnType<DriveApi['sharedByMe']> | undefined;
    function sharedByMe(join = false) {
        if (join && sharedByMeRequest) return sharedByMeRequest;
        const request = api.sharedByMe();
        sharedByMeRequest = request;
        const done = () => {
            if (sharedByMeRequest === request) sharedByMeRequest = undefined;
        };
        request.then(done, done);
        return request;
    }

    /*
     * The folders above a file of this person's own drive, from the one it is in up, and everything they
     * share, as the server says now: for a decision that can't rest on what was heard before. So its
     * requests are its own, never one already on its way, and no name is opened: ids are all it needs.
     */
    async function sharingNow(file: Pick<DriveNode, 'workspaceId' | 'parentId'>) {
        const [page, mine] = await Promise.all([
            file.parentId === null ? null : api.children(file.workspaceId, file.parentId),
            api.sharedByMe(),
        ]);
        return { above: page ? [...page.ancestors, page.folder].reverse() : [], mine };
    }

    /* Who can open what arrives in a folder of one's own drive or a family's (openers.ts), asked for now. */
    async function whoCanOpen(folder: Pick<DriveNode, 'id' | 'workspaceId'>): Promise<Opener[]> {
        const ws = folder.workspaceId;
        const page = await api.children(ws, folder.id);
        const chain = await decorate([...page.ancestors, page.folder]);
        const folders = foldersOver(folder.id, chain, ancestorsOf(folder.id));
        // A folder that is above it on this device alone, and there no more, has none.
        const unlessGone = <T>(asked: Promise<T[]>) =>
            asked.catch((error: unknown) => {
                if (error instanceof DriveApiError && error.status === 404) return [];
                throw error;
            });
        return openersOf(folders, {
            shares: (id) => unlessGone(api.nodeShares(ws, id).then(({ shares }) => shares)),
            links: (id) => unlessGone(api.nodeLinks(ws, id).then(({ links }) => links)),
            noted: () => notedShares(ws),
        });
    }
    /* Whom the device's own sealed list has a drive's items shared with: the settings' ledger, or the family's. */
    async function notedShares(ws: string): Promise<Noted[]> {
        if (options.familyShares) {
            const { checked, refused } = await readList(ws);
            if (!checked) throw refused;
            return checked.list?.entries ?? [];
        }
        if (!options.ledger || ws !== ownWorkspaceId())
            throw new Error('Who can open this folder can’t be told.');
        const { shares, links } = await options.ledger.read({ fresh: true });
        return [
            ...Object.entries(shares).flatMap(([nodeId, people]) =>
                people.map((grantee) => ({ nodeId, grantee })),
            ),
            ...Object.entries(links).map(([id, nodeId]) => ({ nodeId, grantee: `link:${id}` })),
        ];
    }

    type HistoryRow = Omit<HistoryPage['versions'][number], 'keyId' | 'keyEpoch'> & {
        pastKey?: PastKey;
    };
    /* A past key's list, by its signature, which says if it is that one. */
    const listAt = (key: { keyId: string; signature: string }) => `${key.keyId}.${key.signature}`;
    /* The versions of a page, each with the past key it is under. `lists`: what the pages before it brought. */
    function withPastKeys(page: HistoryPage, lists: ReadonlyMap<string, string>) {
        return page.versions.map(({ keyId, keyEpoch: ofEpoch, ...version }): HistoryRow => {
            const past = page.pastKeys.find((each) => each.keyId === keyId);
            if (!past) return version;
            // None at all is what no honest server sends: such a list is signed by nobody.
            const listed = past.listed ?? lists.get(listAt(past)) ?? '';
            const { signer, ...entry } = { ...past, listed };
            const by = { signerId: signer.id, signerKeyVersion: signer.keyVersion };
            return { ...version, pastKey: { ...entry, ...by, ofEpoch } };
        });
    }
    /* A file's versions as the server lists them now, newest first, none opened: whether it is the same list as before. */
    async function listVersions(node: Pick<DriveNode, 'id' | 'workspaceId'>) {
        const listed: HistoryRow[] = [];
        let whole = true;
        // Each list is served once, on the first page that needs it.
        const lists = new Map<string, string>();
        for (let after: string | undefined; ;) {
            const ask = (listsOnce: boolean) =>
                api.history(node.workspaceId, node.id, after, listsOnce);
            let page = await ask(true);
            // Signed again since the page that had it: this one whole, then.
            if (page.pastKeys.some((key) => key.listed === null && !lists.has(listAt(key))))
                page = await ask(false);
            for (const key of page.pastKeys)
                if (key.listed !== null) lists.set(listAt(key), key.listed);
            whole &&= page.whole === true;
            listed.push(...withPastKeys(page, lists));
            if (!page.nextCursor) return { listed, whole };
            after = page.nextCursor;
        }
    }
    /*
     * Every version a file has now, none opened; null where the server doesn't tell this account of all of them.
     * What is decided by a version not being there any more is decided from this alone, never from `versions`.
     */
    async function versionsNow(node: Pick<DriveNode, 'id' | 'workspaceId'>) {
        const { listed, whole } = await listVersions(node);
        return whole ? listed : null;
    }

    /*
     * What stands at the top of a file's history, for whoever deletes the rest at once (`discardHistory`): the version
     * that is the file, the number the server holds that to, and whether it is alone. Null as `versionsNow`.
     */
    async function historyNow(node: Pick<DriveNode, 'id' | 'workspaceId'>) {
        const page = await api.history(node.workspaceId, node.id, undefined, true);
        const { whole, versionChanges, versions, earlier } = page;
        if (!whole || typeof versionChanges !== 'number') return null;
        return {
            currentVersionId:
                earlier?.currentVersionId ?? versions.find(({ current }) => current)?.id ?? null,
            versionChanges,
            alone: versions.length === 1 && !page.nextCursor,
        };
    }

    /*
     * An item this person shares out: its name and what it is. The catalogue's row where that is the
     * very row the server served, settled this session and its key at hand; else opened through its
     * folder chain, which may ask the server for it.
     */
    async function openShared(node: NodeView) {
        const held = catalogue.get(node.id);
        if (
            held &&
            !held.openError &&
            held.changeSeq !== null &&
            held.changeSeq === node.changeSeq &&
            rowSettled(node.id) &&
            holdsKey(node.id, node.keyEpoch)
        )
            return held;
        if (node.parentId && !holdsKey(node.parentId, node.parentKeyEpoch))
            await listFolder(node.parentId);
        const [opened] = await decorate([node]);
        return opened!;
    }
    /* How many folders `mySharing` asks for at once, of those whose keys aren't open yet. */
    const FOLDERS_AT_ONCE = 4;
    /* What this person shares out, nodes named, for managing in one place. */
    async function mySharing() {
        const mine = await sharedByMe();
        const named = await nameShared([...mine.shares, ...mine.links].map(({ node }) => node));
        return {
            shares: mine.shares.map((share) => ({ ...share, node: named.get(share.node.id)! })),
            links: mine.links.map((link) => ({ ...link, node: named.get(link.node.id)! })),
        };
    }
    /* The live links this person made that let people add files, their folders named. They open nothing. */
    async function myAddLinks() {
        const { links } = await api.myAddLinks();
        const named = await nameShared(links.map(({ node }) => node));
        return links.map((link) => ({ ...link, node: named.get(link.node.id)! }));
    }
    async function nameShared(listed: NodeView[]) {
        const own = ownWorkspaceId();
        const nodes = new Map<string, NodeView>();
        for (const node of listed) nodes.set(node.id, node);
        // By the folder each is in: the first of a folder opens it, and the rest go by its keys.
        const folders = new Map<string, NodeView[]>();
        for (const node of nodes.values()) {
            const folder = folders.get(node.parentId ?? node.id);
            if (folder) folder.push(node);
            else folders.set(node.parentId ?? node.id, [node]);
        }
        const named = new Map<string, DriveNode>();
        const nameOf = async (node: NodeView) => {
            try {
                // A family folder's keys are its own client's (`openOutgoing` in the app): asking the
                // server for its folders here opens nothing.
                if (node.workspaceId !== own) throw new Error('This item could not be opened.');
                named.set(node.id, await openShared(node));
            } catch (cause) {
                // One item that cannot be named must not take the whole page with it.
                named.set(node.id, {
                    ...node,
                    metadata: null,
                    name: node.kind === 'folder' ? 'Shared folder' : 'Shared file',
                    content: null,
                    openError:
                        cause instanceof Error ? cause.message : 'This item could not be opened.',
                    integrity: null,
                });
            }
        };
        const left = [...folders.values()];
        await Promise.all(
            Array.from({ length: FOLDERS_AT_ONCE }, async () => {
                for (let folder = left.shift(); folder; folder = left.shift())
                    for (const node of folder) await nameOf(node);
            }),
        );
        return named;
    }

    /* `trustGranters` for the shares of one listing: each answer gives its keys, or throws why not. */
    async function granterKeys(asked: { granter: Granter; explicit: boolean }[]) {
        const trust = options.trustGranters;
        const answers = await (async () => {
            if (!trust) throw new Error('Shares cannot be opened on this client.');
            return asked.length ? await trust(asked) : [];
        })().catch((error: unknown) => asked.map(() => ({ error })));
        return asked.map((_, at) => () => {
            const answer = answers[at];
            if (answer && 'keys' in answer) return answer.keys;
            throw answer?.error ?? new Error('This share could not be opened.');
        });
    }

    /*
     * Everything shared with this person, keys opened; a share whose granter is
     * not trusted is reported, not opened. `explicit`, the one share the person
     * is opening now (openShare): its granter may be added back or followed.
     */
    function mountShares(refresh = false, explicit?: string) {
        // Before Drive is open there is no identity to open a share with; a failure
        // this early must not be remembered as the answer.
        if (!currentUserId) return Promise.reject(new Error('Open Drive first.'));
        if (refresh || explicit !== undefined) mounts = undefined;
        mounts ??= (async () => {
            // Asked for beside what `ready` waits for, and looked at only after it: opening a share
            // may pin its granter (trustGranters), never for a drive the server hasn't confirmed,
            // and never for the session after the one that asked.
            const listing = api.sharedWithMe();
            listing.catch(() => {});
            await ready();
            const { shares } = await listing;
            const granteeUserId = currentUserId;
            // Everybody's granter first, together: the settings are read once for the whole list.
            const trusted = await granterKeys(
                shares.map(({ id, granter }) => ({ granter, explicit: id === explicit })),
            );
            const out: ShareMount[] = [];
            // Once a listing: one sealed to keys this account got on another device opens only with those.
            let moved: Promise<boolean> | undefined;
            const openedBy = async <T>(open: () => Promise<T>) => {
                const used = identityUsed();
                try {
                    return await open();
                } catch (error) {
                    const renewed = await (moved ??= identityMoved().catch(() => false));
                    if (!renewed && identityUsed() === used) throw error;
                    return open();
                }
            };
            for (const [at, received] of shares.entries()) {
                remember([received.node]);
                let error: string | null = null;
                let unverified = false;
                let waiting = false;
                try {
                    if (!granteeUserId) throw new Error('Shares cannot be opened on this client.');
                    // The granter's current keys, or those their own upgrade replaced: a share
                    // signed before they replaced their keys waits for them to seal it again.
                    const { replaced, ...keys } = trusted[at]!();
                    try {
                        await openedBy(() =>
                            rpc('driveOpenShare', {
                                workspaceId: received.workspaceId,
                                nodeId: received.node.id,
                                keyEpoch: received.keyEpoch,
                                granterUserId: received.granter.id,
                                granterKeyVersion: keys.keyVersion,
                                granterSigningPublicKey: keys.signingPublicKey,
                                granterMlDsaPublicKey: keys.mlDsaPublicKey,
                                granterUpgrade: keys.upgrade,
                                granteeUserId,
                                // Not recorded on the share: the worker tries this account's identities in turn.
                                granteeKeyVersion: null,
                                shareEnvelope: received.shareEnvelope,
                                prevShareEnvelope: received.prevShareEnvelope,
                                prevKeyEpoch: received.prevKeyEpoch,
                            }),
                        );
                    } catch (cause) {
                        if (!replaced) throw cause;
                        throw new Error(
                            `${replaced.name}’s account changed. Ask them to share it again.`,
                            { cause },
                        );
                    }
                } catch (cause) {
                    error =
                        cause instanceof Error ? cause.message : 'This share could not be opened.';
                    unverified = cause instanceof Error && cause.name === 'UnverifiedGranterError';
                    waiting = cause instanceof Error && cause.name === 'GranterWaitingError';
                }
                const node: DriveNode = error
                    ? {
                          ...received.node,
                          metadata: null,
                          name: 'Shared folder',
                          content: null,
                          openError: error,
                          integrity: null,
                      }
                    : (await decorate([received.node]))[0]!;
                const fromFamily = received.family
                    ? {
                          family: received.family.name,
                          sharer: received.family.sharedBy?.name ?? 'Someone',
                          verified: false,
                      }
                    : null;
                out.push({ ...received, node, error, unverified, waiting, fromFamily });
            }
            // Who made a family's share, only of those that opened: looking may pin them too.
            const made = out.filter((mount) => !mount.error && mount.family?.sharedBy);
            const makers = await granterKeys(
                made.map(({ family }) => ({ granter: family!.sharedBy!, explicit: false })),
            );
            for (const [at, mount] of made.entries())
                mount.fromFamily!.verified = await familyRecordHolds(
                    mount,
                    granteeUserId,
                    makers[at]!,
                );
            return out;
        })().catch((error: unknown) => {
            mounts = undefined;
            throw error;
        });
        return mounts;
    }

    /*
     * A family share's record, checked as its recipient can (design 5): under the
     * maker's keys as this person trusts them (first sight pins them, as a share
     * does), naming this item and this account's keys. False whenever it can't be
     * checked: the Shared page then says Unverified.
     */
    async function familyRecordHolds(
        received: SharedWithMeView,
        granteeUserId: string | null,
        makerKeys: () => TrustedGranter,
    ) {
        const maker = received.family?.sharedBy;
        if (!received.family || !maker || !granteeUserId) return false;
        try {
            const keys = makerKeys();
            const { verified } = await rpc('familyShareRecordCheck', {
                record: received.family.record,
                sharer: {
                    userId: maker.id,
                    keyVersion: keys.keyVersion,
                    upgrade: keys.upgrade,
                    signingPublicKey: keys.signingPublicKey,
                    mlDsaPublicKey: keys.mlDsaPublicKey,
                },
                workspaceId: received.workspaceId,
                nodeId: received.node.id,
                granteeUserId,
            });
            return verified;
        } catch {
            return false;
        }
    }

    /* The person opening one share: its granter may be added back or followed, and it opens. */
    async function openShare(shareId: string) {
        const mounted = await mountShares(true, shareId);
        const share = mounted.find((each) => each.id === shareId);
        if (!share) throw new Error('This share no longer exists.');
        if (share.error) throw new Error(share.error);
        return share;
    }

    /*
     * Trashing and restoring in place change only `trashedAt` and `changeSeq`
     * (packages/db drive.ts): no key, envelope or signature moves. So the node
     * the caller already opened is the answer, with those two fields from the
     * server; nothing goes back through the worker. Any other field the
     * response carries is ignored, so a server cannot slip an envelope in
     * beside metadata this client decrypted from another.
     */
    function withPlace(node: DriveNode, served: NodeView): DriveNode {
        return { ...node, trashedAt: served.trashedAt, changeSeq: served.changeSeq };
    }

    async function trash(node: DriveNode) {
        const result = await api.trash(node.workspaceId, node.id);
        return withPlace(node, result.node);
    }

    /*
     * Restores in place, or to the root when the original parent is itself in
     * the trash. Only the second re-wraps the node key under a new parent, and
     * only it is opened again, so the worker holds the node under its new
     * parent. `beforeSend` throws to send nothing: asked again after the wrap, which
     * takes a while a sign-out or a family sync can land in.
     */
    async function restore(node: DriveNode, toRoot?: DriveNode, beforeSend?: () => void) {
        const ws = node.workspaceId;
        beforeSend?.();
        // Asked again where the request leaves (`sendAdmitted`).
        if (!toRoot)
            return withPlace(
                node,
                (
                    await sendAdmitted(ws, undefined, () => server.restore(ws, node.id), {
                        check: beforeSend,
                        waits: true,
                    })
                ).node,
            );
        // Confirmed before the hold is taken: nothing waits on the server holding a walk up.
        await ready(ws);
        const { keyEnvelope, seen } = await holdFolder(worker, ws, toRoot, () =>
            rpc('driveRewrapNode', {
                workspaceId: ws,
                nodeId: node.id,
                parentId: toRoot.id,
                parentKeyEpoch: toRoot.keyEpoch,
                keyEpoch: node.keyEpoch,
                row: seenRow(node),
            }),
        );
        const send = (named: boolean) =>
            sendAdmitted(
                ws,
                undefined,
                () =>
                    server.restore(ws, node.id, {
                        parentKeyEpoch: toRoot.keyEpoch,
                        keyEnvelope,
                        keyEpoch: node.keyEpoch,
                        ...(named ? { changeSeq: node.changeSeq!, sameKey: true } : {}),
                    }),
                { check: beforeSend },
            );
        // Changed since it was listed, and still the same item in the Trash: restored as before this
        // was asked, naming no number, and what it replaces is kept.
        const result = await send(seen).catch((error: unknown) => {
            if (!seen || !keyMoved(error)) throw error;
            return send(false);
        });
        return (await decorate([result.node]))[0]!;
    }

    /*
     * A selection in this workspace to the trash, or back in place, in one
     * request of at most MAX_TRASH_BATCH ids (api.ts trashBatch): the server's
     * answer for each, in the order sent. The caller merges what moved into
     * the nodes it holds, as `withPlace` does for one.
     */
    /* `beforeSend`: the caller's checks, asked where the request leaves (`sendAdmitted`). */
    function trashMany(workspaceId: string, nodeIds: string[], beforeSend?: () => void) {
        return sendAdmitted(workspaceId, undefined, () => server.trashBatch(workspaceId, nodeIds), {
            check: beforeSend,
            waits: true,
        });
    }
    function restoreMany(workspaceId: string, nodeIds: string[], beforeSend?: () => void) {
        return sendAdmitted(
            workspaceId,
            undefined,
            () => server.restoreBatch(workspaceId, nodeIds),
            { check: beforeSend, waits: true },
        );
    }
    /* Delete forever for a selection in this workspace's trash, in one request (api.ts purgeBatch). */
    function purgeMany(
        workspaceId: string,
        nodeIds: string[],
        beforeSend?: () => void,
        waiting?: WaitingTold[],
    ) {
        return sendAdmitted(
            workspaceId,
            undefined,
            () => server.purgeBatch(workspaceId, nodeIds, waiting),
            { check: beforeSend, waits: true },
        );
    }

    /* A clean-up's: each item only while it is still what was made (api.ts purgeMade). */
    function purgeMade(workspaceId: string, made: MadeNode[], beforeSend?: () => void) {
        return sendAdmitted(workspaceId, undefined, () => server.purgeMade(workspaceId, made), {
            check: beforeSend,
            waits: true,
        });
    }

    /* Delete forever. The server refuses anything not itself in the trash. */
    async function purge(node: DriveNode) {
        await sendAdmitted(
            node.workspaceId,
            undefined,
            () => server.purge(node.workspaceId, node.id),
            { waits: true },
        );
    }
    /* One batch of the trash; returns how many roots are still waiting. */
    /*
     * `beforeSend`: the caller's checks, asked where the request leaves (`sendAdmitted`). `upTo`: only what was
     * counted at that reading goes, and only that is counted as waiting (StorageBreakdown's `trashUpTo`).
     */
    async function emptyTrash(
        beforeSend?: () => void,
        counted: { upTo?: string; waiting?: WaitingTold[] } = {},
    ) {
        const ws = ownDriveNow();
        return sendAdmitted(ws, undefined, () => server.emptyTrash(ws, counted), {
            check: beforeSend,
        });
    }
    /* What could be freed without losing anything current. */
    async function storageBreakdown() {
        return api.storageBreakdown(ownDriveNow());
    }
    /*
     * One batch of earlier versions removed, only those replaced by `upTo` where it is given; returns how many remain.
     * This one and the time they are kept are of a whole drive and need no key: `ws` may be a family's folder, for
     * somebody who manages it.
     */
    async function discardSupersededVersions(
        beforeSend?: () => void,
        upTo?: string,
        ws = ownDriveNow(),
    ) {
        return sendAdmitted(ws, undefined, () => server.discardSupersededVersions(ws, upTo), {
            check: beforeSend,
        });
    }
    async function chooseVersionTime(ws: string, keep: VersionTime, beforeSend?: () => void) {
        return sendAdmitted(ws, undefined, () => server.chooseVersionTime(ws, keep), {
            check: beforeSend,
        });
    }

    async function listTrash(): Promise<TrashItem[]> {
        const ws = ownDriveNow();
        const items: Awaited<ReturnType<DriveApi['trashListing']>>['items'] = [];
        let cursor: string | undefined;
        do {
            const page = await api.trashListing(ws, cursor);
            items.push(...page.items);
            cursor = page.nextCursor ?? undefined;
        } while (cursor);
        const out: TrashItem[] = [];
        for (const item of items) {
            // Another workspace's row is none of this Trash's, whatever the server lists: deleting here
            // would delete there (a family's file from My files' Trash).
            if ([item.node, ...item.ancestors].some((node) => node.workspaceId !== ws)) continue;
            const chain = await decorate([...item.ancestors, item.node]);
            out.push({
                node: chain.at(-1)!,
                ancestors: chain.slice(0, -1),
                parentTrashed: item.parentTrashed,
                mayDelete: item.mayDelete,
            });
        }
        return out;
    }

    /*
     * The keys behind an item, for its owner to see or save: the node key and,
     * for a file, the current version's content key and nonce, as the worker
     * holds them. The folder must be open on this device, which it is for
     * anything listed.
     */
    async function exportKeys(node: DriveNode) {
        const version = node.kind === 'file' ? node.currentVersion : null;
        return rpc('driveExportKeys', {
            workspaceId: node.workspaceId,
            nodeId: node.id,
            version: version
                ? { ...versionEnvelopeOf(version), contentNonce: version.contentNonce }
                : null,
        });
    }

    /* Opens one node from envelopes the caller kept (the upload journal); parents must be open. */
    async function openNode(node: {
        id: string;
        workspaceId: string;
        parentId: string;
        parentKeyEpoch: number;
        keyEpoch: number;
        keyEnvelope: string;
        metadataVersion: number;
        metadataEnvelope: string;
        /* As served: a key change carried the name, and no key is tried on it. */
        metadataUnopened?: true;
    }) {
        const { nodes } = await rpc('driveOpenNodes', {
            workspaceId: node.workspaceId,
            nodes: [
                {
                    id: node.id,
                    parentId: node.parentId,
                    parentKeyEpoch: node.parentKeyEpoch,
                    keyEpoch: node.keyEpoch,
                    keyEnvelope: node.keyEnvelope,
                    metadataVersion: node.metadataVersion,
                    metadataEnvelope: node.metadataEnvelope,
                    ...(node.metadataUnopened ? { metadataUnopened: true } : {}),
                },
            ],
        });
        const opened = nodes[0]!;
        if (opened.error) throw new Error(opened.error);
        return opened.metadata;
    }

    /*
     * Forgets the open workspace, after a lock: the worker has dropped every key,
     * so the next `open` must unwrap them again and every node counts as closed.
     */
    function close() {
        workspace = undefined;
        kept = undefined;
        // A link opened after a lock or a sign-out is a visitor's: it waits for no account.
        currentUserId = null;
        ownDrive = false;
        retired.clear();
        opening = undefined;
        confirming = undefined;
        identity = undefined;
        session++;
        sitting = {};
        gathered.clear();
        closed.abort();
        closed = new AbortController();
        rekeyedHere.clear();
        openedNodes.clear();
        newestEpoch.clear();
        workspaceOf.clear();
        mounts = undefined;
        // A Shared by me request still out belongs to the account that locked: never joined by the next one's pass.
        sharedByMeRequest = undefined;
        forgetAsked();
        // Names die with the keys; the mirror on disk is ciphertext and stays.
        generation++;
        building = undefined;
        catalogue.clear();
        plan = null;
        answered.clear();
        recentAnswered = 0;
        standing = false;
        shownAtHead = false;
        // Nothing drawn now: writes wait for nothing until the next build draws again.
        gating = false;
        refileOwed = false;
        owedThrough = 0;
        buildPending = false;
        clearedFail = failSeq;
        clearedResync = resyncSeq;
        reopening.clear();
        own.clear();
        // Work still waiting for the feed is refused, unsent: never let through by the lock.
        for (const waiter of headWaiters) waiter.reject(new WriteRefused(DRIVE_CLOSED));
        wakeAtKeys();
        retire();
        heldBack.clear();
        catalogueWorkspace = null;
        catalogueCursor = 0;
        pulledInto = undefined;
        registry = null;
        setCatalogueState({ phase: 'idle', pulled: 0, opened: 0, error: null });
    }

    const { forgetAsked, ...makersLinks } = createMakersLinks({
        worker,
        rpc,
        api,
        send: (ws, send, check) =>
            sendAdmitted(ws, undefined, () => send(server), { waits: true, check }),
        async keyholder(create) {
            if (!currentUserId || !options.openSettingsKey) throw new Error('Open Drive first.');
            const userId = currentUserId;
            await options.openSettingsKey(userId, create);
            return userId;
        },
        epochs: folderEpochs,
        ready,
        async filed(workspaceId) {
            await buildCatalogue(workspaceId);
            if (catalogueWorkspace !== workspaceId || catalogueState.phase !== 'ready')
                throw new Error('Your files aren’t all here yet. Try again.');
            return new Map(
                catalogue
                    .values()
                    .flatMap(({ id, currentVersion }) =>
                        currentVersion ? [[currentVersion.objectId, id] as const] : [],
                    ),
            );
        },
        async rows(workspaceId) {
            await ready(workspaceId);
            // Anything but the whole news: what it holds may be from before.
            if ((await ingest(workspaceId)) !== 'filed')
                throw new Error('Your files aren’t all here yet. Try again.');
            return async (nodeId, versionId) => {
                const node = catalogue.get(nodeId);
                if (!node || node.workspaceId !== workspaceId || node.changeSeq === null)
                    return null;
                const version =
                    node.currentVersion?.id === versionId
                        ? node.currentVersion
                        : (await listVersions(node)).listed.find(({ id }) => id === versionId);
                return version
                    ? { changeSeq: node.changeSeq, row: servedRowOf(node, version) }
                    : null;
            };
        },
        async rowNow(workspaceId, nodeId, changeSeq) {
            const { changes } = await api.changes(workspaceId, changeSeq - 1, 1);
            const [first] = changes;
            if (first?.kind !== 'node' || first.changeSeq !== changeSeq || first.node.id !== nodeId)
                return null;
            const { node } = first;
            return { parentId: node.parentId, row: servedRowOf(node, node.currentVersion) };
        },
        account() {
            if (!currentUserId) throw new Error('Open Drive first.');
            return currentUserId;
        },
        own: () => (options.view ? undefined : ownWorkspaceId()),
        seen: options.linksSeen,
    });

    return {
        ...makersLinks,
        /* Whether this account manages the family whose folder this is, by its member list as last accepted here. */
        manages: () => options.manages?.() === true,
        open,
        /* What `open` answered, at once, while this client is open: for a page's first frame. */
        openedHere,
        close,
        ready,
        subscribeWorkspace,
        /* Whether the worker holds this node's key, so a caller can skip re-listing its folder. */
        isOpen: (nodeId: string, keyEpoch?: number) =>
            keyEpoch === undefined ? openedNodes.has(nodeId) : holdsKey(nodeId, keyEpoch),
        /* Whether this client has seen the node listed (which workspace holds it is known). */
        knows: (nodeId: string) => workspaceOf.has(nodeId),
        /* The same of this device's copy of the workspace, which may not have been read yet. */
        keeps: async (workspaceId: string, nodeId: string) =>
            (await options.mirror?.holds?.(workspaceId, nodeId).catch(() => false)) ?? false,
        /* The node as this client's catalogue holds it, opened; null when it has not seen it. */
        catalogued: (nodeId: string) => catalogue.get(nodeId) ?? null,
        endFamilyGrant,
        retryFamilyRemovals,
        seenFamilyShares,
        settleFamilyList,
        rekeyItem,
        rekeyDue,
        /* The server's workspace this session: what writes and documents go by. Unset until it answers. */
        get workspace() {
            return workspace;
        },
        /* The workspace drawn: the server's, or until it answers the copy this device kept. For drawing only. */
        get drawnWorkspace() {
            return workspace ?? kept;
        },
        openNode,
        exportKeys,
        listFolder: (folderId: string) => listFolder(folderId),
        folderPages,
        /*
         * Who wrote these rows' records, checked now against the trust (or the family's members) as
         * it is at this moment, never the verdict a row carried from when it was listed: what a copy
         * written from them is signed as (a tool's result, an editor's Save as a copy). Throws as
         * checkToSign does; the editors then sign as re-sealed, and save what was typed all the same.
         */
        checkNow: checkAllToSign,
        lookAt: lookAtItem,
        checkToSign,
        checkAhead,
        /* Rows the server answered a write with, opened and checked as a listing's are. */
        openRows: (nodes: NodeView[]) => decorate(nodes),
        nodeNow: lookAgain,
        createFolderPath,
        prepareFolders,
        rename,
        renameTop,
        recolour,
        chooseCover,
        sealPhotoRecord,
        move,
        settleKept,
        settleReplaced,
        replacedReach,
        changeKeptKeys,
        tryAgain,
        deleteShut,
        opensNowhere,
        copyFile,
        photoOf,
        openPhotos,
        newestFiles,
        keptPhotoIndex,
        keepPhotoIndex,
        takesOut,
        payPhoto,
        copyTree,
        versions,
        versionsPage,
        checkVersions,
        historyNow,
        restoreVersion,
        discardHistory,
        removeUnsharedCopy,
        discardVersion,
        share,
        nodeShares,
        workspaceGrants,
        upgradeShares,
        revokeShare,
        mountShares,
        openShare,
        mySharing,
        myAddLinks,
        sharingNow,
        whoCanOpen,
        versionsNow,
        versionNow,
        openShared,
        createLink,
        linkUrl,
        updateLink,
        nodeLinks,
        revokeLink,
        openLink,
        fileReport,
        openReport,
        resealReport,
        rotate,
        resumeRotation,
        resumeRotationOf,
        rotateSince,
        walkRotation,
        pendingRotation,
        changesSince,
        shareChangesSince,
        buildCatalogue,
        want,
        rowSettled,
        settling,
        /* Rule 9's write gate for this client's workspace (write-gate.ts); `admitWrite` waits for it to open. */
        writeRefusal,
        admitWrite,
        /* For a press, before it starts: waits for the feed; then names those of its items that changed. */
        awaitFeed,
        changedSince,
        admitQueued,
        keysSettled,
        recentNodes,
        parentOf,
        recheckIntegrity,
        catchUp,
        subscribeCatalogue,
        get catalogueState() {
            return catalogueState;
        },
        /* Whether the catalogue, once it has begun, is this workspace's: the client may go on to another account. */
        catalogues: (workspaceId: string) => catalogueWorkspace === workspaceId,
        /* Whether the server refused this account the workspace: nothing of it may stay on screen. */
        get withdrawn() {
            return withdrawn;
        },
        localListing,
        settledListing,
        byTags,
        search,
        recent,
        ancestorsOf,
        tagCounts,
        tags,
        tagsOf,
        saveTags,
        setTags,
        /* Forgets the mirror on this device entirely, for a device being handed on. */
        forgetMirror: () => options.mirror?.clear() ?? Promise.resolve(),
        workspaceFor,
        trash,
        restore,
        trashMany,
        restoreMany,
        purgeMany,
        purgeMade,
        purge,
        emptyTrash,
        storageBreakdown,
        discardSupersededVersions,
        chooseVersionTime,
        listTrash,
        capabilities: () => api.capabilities(),
    };
}

export type DriveClient = ReturnType<typeof createDriveClient>;
