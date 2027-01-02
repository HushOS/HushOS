import type { WorkspaceKeyEnvelope } from '@hushos/crypto';
import type { ServedLink, UpgradeLink } from '@hushos/crypto/identity-v3';
import type { Made } from '@hushos/crypto/made';
import type { Ring } from '@hushos/crypto/ring';
import type { Capabilities, DriveErrorCode, VersionTime } from './protocol';

/*
 * What the Drive client needs from the server. The web app implements it over the
 * shared Treaty client; a native client implements it over plain HTTP. Envelopes
 * are Base64url strings, byte counts decimal strings, dates ISO strings.
 */

/*
 * Who wrote a record: the account id alone. A client names a signer from its
 * own pins ("you", a checked contact's name) or says "someone you haven't
 * checked"; the signature is what it checks.
 */
export type Signer = { id: string };

export type VersionView = {
    id: string;
    objectId: string;
    /* 72 bytes under suite 1, 84 under suites 2 and 3, where it also seals the sizes, 120 under suite 4. */
    contentKeyEnvelope: string;
    status: 'pending' | 'ready' | 'purged';
    objectStatus: 'pending' | 'ready' | 'missing';
    contentSuite: number;
    /*
     * Suite 4 only: the root over the stored file (@hushos/crypto/content-root), as the server says it. What counts is
     * that the signature holds with it.
     */
    contentRoot?: string;
    chunkSize: number;
    chunkCount: number;
    contentNonce: string;
    /* Suite 1 only; null under suite 2, where the client reads it from the envelope. */
    plaintextSize: string | null;
    ciphertextSize: string;
    /*
     * When its upload began: the file's own `createdAt` for the version it was made with. Absent from
     * servers before it, and on what a link visitor receives.
     */
    createdAt?: string;
    readyAt: string | null;
    /*
     * The account that sealed the content-key envelope and its Ed25519 signature
     * over the version statement (docs/integrity-design.md); null before
     * signatures. Absent, not null, on what a link visitor receives: a visitor
     * has nothing to check them against.
     */
    signer?: Signer | null;
    signature?: string | null;
    /*
     * What a rotation kept of the version's writer (see RekeyView); null when no
     * rotation did, absent on what a link visitor receives and from servers
     * before re-keyed records.
     */
    rekey?: RekeyView | null;
    /*
     * A rotation dropped the version's kept origin (its client found it did not
     * bind, or said so): who the server says dropped it. Kept until the version
     * is purged, so it may stand beside a later `rekey` (a re-key of the record
     * the drop left). Unsigned: a reader names the dropper only where a
     * signature it checked agrees. Absent on what a link visitor receives.
     */
    originDropped?: DroppedView | null;
    /*
     * No key of the file opened this envelope when its keys last changed: it doesn't open, and no key
     * is tried on it, whatever key the file has by now.
     */
    unopened?: true;
    /* It was sent through a link that lets people add files: whose drive it is in may report it. */
    byLink?: true;
};

/* A dropped origin, as served: who dropped it, as the server says (see originDropped). */
export type DroppedView = { by: Signer };

/*
 * A re-keyed record (docs/integrity-design.md, "Re-keyed records"): the
 * envelope its writer signed (its origin), who the server says that writer is
 * and their signature, the key that opens the origin alone wrapped under the
 * node key at the node's key epoch, and the re-keyer's signature over the
 * binding. The re-keyer is the record's own signer (`metadataSigner`,
 * `signer`): whoever sealed the current envelope.
 */
export type RekeyView = {
    origin: { envelope: string; signer: Signer | null; signature: string; keyEnvelope: string };
    signature: string;
};
/*
 * The name a family member's batch replaced in a running key change, as it was: where that batch
 * gave a key that opens for nobody, a key given again is sealed from this one. Older servers omit it.
 */
export type NameBeforeView = {
    metadataVersion: number;
    metadataEnvelope: string;
    metadataSigner: Signer | null;
    metadataSignature: string | null;
    metadataRekey: RekeyView | null;
};

export type NodeView = {
    id: string;
    workspaceId: string;
    parentId: string | null;
    kind: 'folder' | 'file';
    keyEpoch: number;
    parentKeyEpoch: number;
    keyEnvelope: string;
    prevKeyEnvelope: string | null;
    prevKeyEpoch: number | null;
    prevParentKeyEpoch: number | null;
    metadataVersion: number;
    metadataEnvelope: string;
    currentVersion: VersionView | null;
    trashedAt: string | null;
    changeSeq: number | null;
    createdAt: string;
    updatedAt: string;
    /*
     * How the node's key and metadata envelopes are sealed. 1 today; a reader
     * refuses any other value rather than guess, so a later suite can sit
     * beside this one while a workspace is re-wrapped.
     */
    envelopeSuite: number;
    /*
     * The account that wrote the metadata envelope and its signature; null
     * before signatures. Absent, not null, on what a link visitor receives.
     */
    metadataSigner?: Signer | null;
    metadataSignature?: string | null;
    /* What a rotation kept of the metadata's writer, as on versions. */
    metadataRekey?: RekeyView | null;
    metadataOriginDropped?: DroppedView | null;
    /* The same of its name, as `unopened` on a version. */
    metadataUnopened?: true;
    /*
     * Set aside as the keys around it changed, since nothing opened its own: it and all in it keep the
     * ones they had, and nothing in it is written (409 `frozen`) until it has new ones. Never in what a
     * grantee or a link visitor is served. Said to a person only where this device can't open it either.
     */
    frozen?: true;
};

/*
 * The lattice halves of records signed in version 2 (docs/identity-v3-design.md 4), beside a write or as the server
 * hands them out: one ML-DSA-87 signature over records written together, and each record's place under it. `id` is
 * the SHA-256 of the record's Ed25519 half, `batch` its batch's place in `batches`. A write brings those of its own
 * records and at most MAX_SIGNATURE_BATCHES batches; in version 1 it brings none, and says nothing of them.
 * The server is believed in nothing about them: what one covers is for the reader to check.
 */
export type SignatureHalves = {
    batches: { count: number; signature: string }[];
    records: { id: string; batch: number; index: number; path: string }[];
};

export type NodeEnvelopes = {
    keyEpoch: number;
    parentKeyEpoch: number;
    keyEnvelope: string;
    metadataEnvelope: string;
    /* The writer's Ed25519 signature over the metadata statement, at metadata version 1. */
    metadataSignature: string;
};

export type WorkspaceView = {
    workspaceId: string;
    changeSeq: number;
    grant: WorkspaceKeyEnvelope | null;
    root: NodeView | null;
    /* A key rotation the owner's device has not finished; it resumes on the next open. */
    rotation: RotationView | null;
};

/* ------------------------------------------------------------------------- */
/* Rotation                                                                   */
/* ------------------------------------------------------------------------- */

/* `id` is served since 1c; servers before it sent only the node and the target. */
export type RotationView = {
    id?: string;
    nodeId: string;
    targetEpoch: number;
    /* In a family folder's view (route 25): who started it, null for a roster's own. */
    startedBy?: string | null;
    /*
     * A manager's device started it to put something back, for ten minutes the managers' alone, and
     * those have passed without a batch: anybody's to finish.
     */
    left?: boolean;
};

/* ------------------------------------------------------------------------- */
/* Change feeds                                                               */
/* ------------------------------------------------------------------------- */

/*
 * A feed is state, not a log: a node changed since the cursor appears once, as
 * it is now; a purged one appears as a tombstone naming its parent; a share's
 * feed adds the moves across its boundary. The cursor is the last sequence
 * examined, so a quiet poll costs one row.
 */
export type NodeChange =
    | { kind: 'node'; changeSeq: number; node: NodeView }
    | { kind: 'tombstone'; changeSeq: number; nodeId: string; parentId: string | null }
    | { kind: 'entered' | 'left'; changeSeq: number; nodeId: string };
/*
 * `resync`: the cursor predates a deletion the server no longer keeps a tombstone for; start from zero.
 * `head`: the workspace's last change, and `droppedThrough`: the newest deletion no longer in the feed,
 * both as of this page. A fill from nothing that began at a `head` at or above `droppedThrough` has
 * missed no deletion, whatever `resync` says.
 */
export type ChangeFeed = {
    changes: NodeChange[];
    nextCursor: number;
    hasMore: boolean;
    resync: boolean;
    head: number;
    droppedThrough: number;
    /*
     * Something a move or a rename replaced waits for this account's device to check (KeptPage):
     * only ever true for the owner, or a family's manager. Absent from a server from before it.
     */
    kept?: boolean;
    /*
     * Something a member's batch of a key change replaced waits for this account's device to compare
     * (ReplacedPage): only ever true for someone who manages the family.
     */
    replaced?: boolean;
};
/*
 * The change number (`changeSeq`) of the item a move, a rename or a restore to the top folder is made
 * from: 409 `stale`, with the item as it is, once it has another. Only a member may name one (400
 * from anyone else, who is served none).
 *
 * It says the owner's device (or a family manager's) knows what it replaces, so on an item with
 * nothing kept the server keeps nothing (KeptPage). So it must be the number of the very row whose
 * key envelope this device opened to get the key it wraps, or, putting a kept key back, the row it
 * found the present key wrong in. Never a number just read beside a key opened earlier: that key may
 * be one that was swapped in and has been put right since, and naming the newer number would throw
 * away the only wrap of the right one. The key's epoch doesn't tell the two apart. A device that
 * isn't sure names none, and what it replaces is kept.
 */
export type SeenChange = number;
/*
 * What checkCopies says of one file. A photo may be left out only for `there` with `placed`; only
 * `missing` is a reason to send one again that this device sent before. `set-aside` is not backed up
 * either, and sending it again there would be refused: say so instead.
 */
export type CopyCheck = {
    id: string;
    state: 'there' | 'missing' | 'set-aside' | 'replaced' | 'trashed' | 'gone';
    placed: boolean;
};
/*
 * `sameKey`, beside SeenChange in a move or a restore to the top folder: the key being wrapped is the
 * item's present one, as in any ordinary move. Without it, on an item with a kept key, the write is
 * taken to put a kept one back, and the item then needs new keys.
 */
/*
 * What moves, restores to the top folder and renames replaced (GET /drive/workspaces/:id/kept, by
 * page; `?item=` for one alone), until the owner's device, or a family manager's, settles each item.
 * The server can't tell an envelope that opens from one that doesn't, nor the right key from another:
 * the device opens things to find out.
 *
 * A page ends at 200 items, or sooner once it has about 1,000 rows or 10,000 around them. An item is
 * always whole.
 *
 * - `keys`: an item's former wrapped keys: every one that someone other than the owner replaced since
 *   the item was last confirmed or given new keys. Their order means nothing: a swapped key has the
 *   epoch of the one it replaced, so a device tries each by opening what it needs.
 * - `above`: every folder above the items as it is now, with what is kept for it, so the page and the
 *   workspace's key decide everything with nothing else asked for. Also the folders the items' kept keys
 *   are under, while they still have the key they had then, and those above them. One that is an item
 *   itself is only among the items.
 * - A key opens under its folder's key (`parentId` at `parentKeyEpoch`), and `steps` lead up from
 *   there to the workspace's key: every row with that `nodeId` and `keyEpoch` is tried, again in no
 *   order, and one of them opens. The top folder's has a null `parentId`, and its `parentKeyEpoch` is
 *   the workspace key's version. `previous` says a step was copied from the folder's previous
 *   envelope during a key change: a family's top folder seals that one as openPreviousRootKey reads.
 *   Folders named by steps may be deleted since.
 * - `cut`: an item asked for alone, or alone on its page, had more than 20,000 rows around it, and the
 *   farthest were left out. Nothing is confirmed from such a page, and nothing kept goes.
 * - In a family whose own key changed since, a step of the top folder under the old one opens for
 *   nobody who has only the new. While that key change runs, the top folder's own previous envelope
 *   holds the same key.
 * - `names`: former metadata envelopes, each under a key of the item at `keyEpoch`.
 * - `replacedBy`: whose write replaced that key. The keys of one item may name several people, and
 *   then nobody is to be named for a repair. The id stays when that account is deleted.
 *
 * What a device makes of a page is judgeKept's (packages/crypto/src/drive/kept.ts, and its twin in the
 * core), by the rules in crates/hushos-core/fixtures/kept-cases.md. In short, every kept key is opened
 * under each key its folder has had, and compared with the item's present key as opened:
 *
 * 1. The present key and the name open, and EVERY kept key that opens is the present key: confirm.
 *    Not only the first, and not only the newest: someone can swap a key and put the right one back,
 *    and a device that saw the other may still write under it. A kept key that opens under none of
 *    its folder's keys is garbage and stands in nobody's way. One whose folder's key could not be
 *    opened at all is not known to be garbage, and the item is not confirmed.
 * 2. Only the name is lost, every key being the same: the newest name that opens goes back by the
 *    ordinary rename, and the item is confirmed. No key is at risk, so none is changed.
 * 3. Anything else: the item gets new keys by an ordinary key change, whose finish drops the kept
 *    keys. If its present key is not the right one, or opens for nobody, the right one (the one its
 *    oldest name at this epoch is under) goes back first, by the ordinary move, naming `keyEpoch`
 *    (the kept key's) and `changeSeq` (SeenChange) and no `sameKey`. 409 `stale` when the item
 *    changed, or was given new keys: a key from before a key change is never put back. From then until
 *    the key change the item can't be confirmed, and `needsNewKeys` says so. A device that stops
 *    halfway leaves the kept rows, which tell the next one the same.
 *
 * Whatever is in an item is opened with every kept key before it is called broken. Up to the key
 * change, a device that still has a swapped key writes under it with the right epoch: such a child or
 * version opens only with the kept copy of that key, and is wrapped again under the new one, never
 * passed over. The key change isn't finished by the server while any of it is left.
 *
 * A confirm refused `stale` again and again, because someone keeps uploading versions of the item or
 * renaming it: the device reads the item and its kept keys again and tries a few times, then leaves it
 * for its next look. Waiting loses nothing: the kept rows stay, and more come only with more moves.
 * An upload into a folder isn't a change of the folder and refuses nothing.
 *
 * At 100 keys and names left by other people's writes, only the owner (or a manager) may move or
 * rename the item, until it is settled: anyone else gets 409 `owner-first`.
 *
 * What the clients' tests must prove:
 *
 * - `changeSeq` is that of the row whose key envelope was opened, not of a row read later;
 * - the cases of kept-cases.json;
 * - `sameKey` is never said when a kept key is put back;
 * - a key change tries the kept keys of an item before it calls anything inside broken.
 */
export type KeptItemView = {
    /* The item, or the folder, as it is now. */
    node: NodeView;
    needsNewKeys: boolean;
    keys: {
        keyEpoch: number;
        keyEnvelope: string;
        parentId: string;
        parentKeyEpoch: number;
        replacedBy: Signer | null;
    }[];
    names: {
        keyEpoch: number;
        metadataVersion: number;
        metadataEnvelope: string;
        metadataSigner: Signer | null;
        metadataSignature: string | null;
        metadataRekey: RekeyView | null;
        unopened?: true;
    }[];
};
/*
 * POST /drive/workspaces/:id/kept/look: named items, whether or not anything is kept for them, each with
 * its versions and what else decides about it, for the same people (judgeLook in @hushos/crypto). `had`
 * names folders whose keys an earlier look in the same walk gave, at the newest change number among each
 * and the folders above it then: while that holds, what is kept for them is left out, though the
 * folders above an item always come, as they are now. `left` are items to ask for again, since there was
 * too much around all of them. Past that, `cut`.
 */
export type LookPage = Omit<KeptPage, 'items' | 'nextCursor'> & {
    items: (KeptItemView & {
        versions: {
            id: string;
            objectId: string;
            contentSuite: number;
            contentRoot?: string;
            contentKeyEnvelope: string;
            origin: string | null;
            unopened?: true;
        }[];
        nameBefore?: NameBeforeView;
    })[];
    left: string[];
};
export type HadPath = { nodeId: string; keyEpoch: number; changeSeq: number };
/* `forbidden`: not this account's to set aside (a member who doesn't manage the family). */
export type FreezeOutcome = 'ok' | 'stale' | 'not-found' | 'parent-not-ready' | 'forbidden';
export type KeptPage = {
    items: KeptItemView[];
    above: KeptItemView[];
    cut: boolean;
    steps: {
        nodeId: string;
        keyEpoch: number;
        keyEnvelope: string;
        parentId: string | null;
        parentKeyEpoch: number;
        previous: boolean;
    }[];
    nextCursor: string | null;
};
/*
 * POST /drive/workspaces/:id/kept/confirm: the item's present key and name open, and every kept key
 * that opens is that same key (1 above), which the device says in so many words: the server can't
 * tell, and what it drops is gone. `changeSeq` is the item's change number on the page that was
 * checked (`stale` once it has another). `needs-new-keys`: a key was put back (3 above). `rotating`: a
 * key change re-keyed it and hasn't finished, which drops the kept keys itself.
 */
export type KeptConfirmation = {
    id: string;
    changeSeq: number;
    everyKeptKeyIsThePresentOne: true;
};
export type KeptConfirmResult =
    | { id: string; status: 'confirmed' }
    | {
          id: string;
          status: 'refused';
          reason: 'not-found' | 'stale' | 'needs-new-keys' | 'rotating';
      };
/*
 * GET /drive/workspaces/:id/replaced?after=: what a batch of a key change replaced in a family folder,
 * sent by someone who doesn't manage the family, until the device of someone who does has compared it
 * (judgeReplaced in @hushos/crypto, by the rules in crates/hushos-core/fixtures/replaced-cases.md).
 * POST /drive/workspaces/:id/replaced/look, body `{ items }`: named items, in a running key change. A
 * member is refused with 403, and nobody is told of what their own batch replaced while somebody else
 * manages the family too.
 *
 * Each item is as KeptPage has it, with `versions`, its versions' records as they are now, and
 * `replaced`: the records there were, each under a key of the item at `keyEpoch`, and those keys, with
 * `replacedSteps` leading up from them. `grants`: the reader's own grants of the folder's earlier keys
 * those steps end at, by whoever made them, for one look. `cut` as there.
 */
export type SignedRecordView = {
    signer: Signer | null;
    signature: string | null;
    rekey: RekeyView | null;
};
export type ReplacedPage = Omit<KeptPage, 'items'> & {
    items: (KeptItemView & {
        versions: ({
            id: string;
            objectId: string;
            contentSuite: number;
            contentRoot?: string;
            contentKeyEnvelope: string;
            /* Suite 1 only, as VersionView has it. */
            plaintextSize: string | null;
            contentNonce: string;
            unopened?: true;
            /* Not the file's present one. */
            earlier?: true;
        } & SignedRecordView)[];
        replaced: {
            keys: {
                keyEpoch: number;
                keyEnvelope: string;
                parentId: string;
                parentKeyEpoch: number;
            }[];
            /* A name, by its metadata version, or a file version's record, by its id. */
            parts: ({
                metadataVersion: number | null;
                versionId: string | null;
                keyEpoch: number;
                envelope: string;
                replacedBy: Signer[];
            } & SignedRecordView)[];
        };
        /*
         * A file's past keys, where it has any (docs/drive-design.md, "What a member's batch replaced"): each entry
         * with its list and who signed that, `kept`, the first of each a batch replaced (`since`: made since the file
         * was last confirmed as well), and which of `versions` are earlier ones whose key such a batch named, or
         * nobody has. `rest`, of an entry that waits: the lines of the versions under it that aren't among those.
         */
        past?: {
            entries: {
                keyId: string;
                keyEnvelope: string | null;
                keyEpoch: number;
                ofEpoch: number | null;
                waits: boolean;
                listed: string;
                signerId: string;
                signerKeyVersion: number;
                signature: string;
                rest: string | null;
            }[];
            kept: { keyId: string; keyEnvelope: string; keyEpoch: number; since?: true }[];
            versions: { id: string; keyId: string | null }[];
        };
    })[];
    replacedSteps: KeptPage['steps'];
    grants: {
        workspaceKeyVersion: number;
        granteeKeyVersion: number;
        granterUserId: string;
        rosterVersion: number;
        rosterDigest: string;
        envelope: string;
    }[];
};
/*
 * POST /drive/workspaces/:id/replaced/confirm: compared at `changeSeq`, and nothing of the item is lost.
 * `yours`: this account's own batch replaced some of it, and somebody else is to look. `unnamed`: an
 * earlier version's key isn't known since, and what was replaced may open it. `past-keys`: what was
 * replaced of a file's past keys is still to be compared, which this app didn't do.
 */
export type ReplacedConfirmResult =
    | { id: string; status: 'confirmed' }
    | {
          id: string;
          status: 'refused';
          reason: 'not-found' | 'stale' | 'yours' | 'unnamed' | 'past-keys';
      };
/*
 * A share's feed, as a grantee sees it: only changes inside the share (a
 * tombstone only for what was inside when it was purged), in order, with no
 * sequence numbers of the owner's anywhere, nodes included (`changeSeq` is
 * null). `cursor` is opaque and sealed by the server for this share: pass it
 * back as it came; none starts from the beginning, and one the server did not
 * seal for this share is refused with 400, after which the feed starts over.
 */
export type ShareChange =
    | { kind: 'node'; node: NodeView }
    | { kind: 'tombstone'; nodeId: string; parentId: string | null }
    | { kind: 'entered' | 'left'; nodeId: string };
export type ShareChangeFeed = {
    changes: ShareChange[];
    cursor: string;
    hasMore: boolean;
    /* As on the workspace feed: deletions were dropped since the cursor; start from none. */
    resync: boolean;
};
/* A sealed workspace document as the server holds it: kind, the version it is at, bytes. */
export type DocumentView = {
    kind: string;
    version: number;
    envelope: string;
    updatedAt: string;
    /* As on nodes: 1 today, and anything else is refused. */
    envelopeSuite: number;
    /* Read of a kind that only a family's folder has (FAMILY_DOCUMENT_KINDS): the folder's key version it is under. */
    workspaceKeyVersion?: number;
};
/* A node the rotation still has to visit, with everything sealed under its key. */
export type RotationWorkNode = NodeView & {
    depth: number;
    nameBefore?: NameBeforeView;
    versions: {
        id: string;
        objectId: string;
        contentKeyEnvelope: string;
        contentSuite: number;
        contentRoot?: string;
        plaintextSize: string | null;
        /* Who signed the envelope being replaced. */
        signer: Signer | null;
        signature: string | null;
        /* The origin an earlier rotation kept, which this one carries. */
        rekey?: RekeyView | null;
        unopened?: true;
    }[];
    /*
     * A file's past, in a change that leaves its earlier versions as they are and carries its past keys: of every
     * file then, and `versions` has the present one and the ones whose key isn't named. Absent, all are sealed again.
     */
    history?: PastWork & {
        /*
         * The version of a list that the lines and digests of `open` are of (listedVersion), here and in `before`: 2
         * for an account on version 3 keys, whose lists are. Absent: 1. One that is there says its own by its signature.
         */
        list?: 2;
        unnamed: string[];
        /* Of a file this change gave a key already: what it had before, and the epoch its key had. */
        before?: PastWork & { keyEpoch: number };
    };
    /*
     * Each live share with the grantee's served identity, for the owner's pin check before
     * re-sealing; in a family folder, with the record its maker signed (null for none), which
     * the walk checks instead (docs/family-sharing-design.md 3).
     */
    shares: {
        id: string;
        granteeUserId: string;
        grantee: ServedIdentity;
        record?: ShareRecordView | null;
    }[];
    links: {
        id: string;
        hasPassword: boolean;
        secretEnvelope: string | null;
        kdfVersion: number;
        record?: ShareRecordView | null;
    }[];
};
/* A file's past keys in a key change (`history`), and those that no list closes yet. */
type PastWork = {
    /* `keyEpoch`: of the key it is sealed under; `ofEpoch`: the past key's own, where a version says it. */
    entries: {
        keyId: string;
        keyEnvelope: string | null;
        keyEpoch: number;
        ofEpoch: number | null;
        /* Without an envelope: the list that closes it, which the key is sealed with. */
        closed: {
            listed: string;
            signerId: string;
            signerKeyVersion: number;
            signature: string;
        } | null;
    }[];
    open: { keyId: string; count: number; digest: string; listed: string | null }[];
};
/* A family share's or link's record as stored beside it: the statement, its signature and the maker's ML-DSA key, Base64url. */
/* Who can open each item of a workspace beyond its members (GET /drive/workspaces/:id/grants). */
export type WorkspaceGrants = {
    shares: { nodeId: string; grantee: { id: string; name: string } }[];
    links: { nodeId: string; expiresAt: string | null }[];
};
export type ShareRecordView = {
    statement: string;
    signature: string;
    granterMlDsaPublicKey: string;
};
export type RotationWork = {
    rotation: RotationView;
    nodes: RotationWorkNode[];
    nextCursor: string | null;
    /* True once nothing is left and the rotation has been closed. */
    done: boolean;
};
export type RotateNodeWire = {
    id: string;
    changeSeq: number;
    parentKeyEpoch: number;
    keyEnvelope: string;
    rotated: {
        /*
         * Null or absent: no key of the item opens the one it has, which goes along as it is and is
         * marked. Of one not marked yet only the owner (a manager) says so.
         */
        metadataEnvelope?: string | null;
        /* The kept name of this metadata version in its place, sealed and signed at the next version as a rename is. */
        metadataFromKept?: number | null;
        /*
         * The name a member's batch replaced, in its place, by its metadata version: at the item's own
         * version kept re-keyed as any name is, at an earlier one sealed and signed as a rename.
         */
        metadataFromReplaced?: number | null;
        /*
         * The rotating account's legacy signature over the node's unchanged metadata
         * version: optional beside `metadataRekey`, required without it.
         */
        metadataSignature?: string | null;
        metadataRekey?: RekeyWire | null;
        /* A legacy re-seal meant to drop the origin the record carries (it did not bind, or names nobody). */
        metadataDropOrigin?: boolean;
        versions: RotatedVersionWire[];
        shares: { id: string; shareEnvelope: string; prevShareEnvelope?: string }[];
        links: { id: string; linkEnvelope: string; secretEnvelope: string }[];
        unsealableLinks: string[];
        /* Something goes along that a kept key out of reach may open: what is kept for the item stays. */
        hold?: boolean;
        /*
         * A fresh epoch (allocateEpochs) for an item that has the target's, with a key that opens for
         * nobody: sealed again from its previous envelope. In a family folder, by a manager.
         */
        againAt?: number | null;
        /* A file's past keys, where the work gives its `history`. */
        ring?: Ring | null;
    } | null;
};
/*
 * A re-keyed record's part of a rotation: the origin's opening key wrapped
 * under the new node key, and the rekeyed statement's signature. The server
 * copies the origin itself from the record as it stands.
 */
export type RekeyWire = { originKeyEnvelope: string; signature: string };
export type RotatedVersionWire = {
    id: string;
    /* Null or absent: it goes along as it is, as a name may. */
    contentKeyEnvelope?: string | null;
    signature?: string | null;
    rekey?: RekeyWire | null;
    dropOrigin?: boolean;
    /* Sealed from the record a member's batch replaced, in place of the one it has. */
    fromReplaced?: boolean;
};
/* `unsupported`: a record signed in a form the server does not take there (see docs/integrity-design.md). */
export type RotateOutcome =
    | 'ok'
    | 'stale'
    | 'not-found'
    | 'parent-not-ready'
    | 'already'
    | 'bad-signature'
    | 'unsupported'
    /* A group area's top folder, which only its roster re-keys (docs/groups-design.md 2.10). */
    | 'forbidden'
    | 'repair';

export type Listing = {
    folder: NodeView;
    ancestors: NodeView[];
    children: NodeView[];
    nextCursor: string | null;
};

export type TrashListing = {
    items: { node: NodeView; ancestors: NodeView[]; parentTrashed: boolean; mayDelete: boolean }[];
    nextCursor: string | null;
};

/*
 * POST /api/drive/workspaces/:id/trash-batch, body `{ nodeIds }` (1 to
 * MAX_TRASH_BATCH ids, none twice): one transaction, one answer per id in the
 * order sent. `trashed` is exactly what moved: its own trashedAt and change
 * number, which the client merges into the node it holds. `covered` moved
 * only because `by`, a folder of the same request, did: Undo restores `by`,
 * never it. `refused` did not move, with the single route's words for why; one
 * refusal keeps none of the rest back, and an item inside a refused folder of
 * the request is judged on its own. Refusals: `not-found` (or no access),
 * `forbidden` (viewer), `root`, `trashed` (already, itself or through a
 * folder). A whole-request failure is an error as for any route, and moves
 * nothing: signed out, a family manager's hold, 404 for someone with nothing
 * to write here, 400 over MAX_TRASH_BATCH, 413 over the body cap, 429 over
 * TRASH_BATCHES_PER_MINUTE, and 409 `conflict` when the workspace was too busy
 * to lock, or keep locked, in time (try again).
 */
export type TrashRefusal = 'not-found' | 'forbidden' | 'root' | 'trashed';
export type TrashBatchItem =
    // `changeSeq` null for an editor through a share: the owner's change count is a member's.
    | { id: string; status: 'trashed'; trashedAt: string; changeSeq: number | null }
    | { id: string; status: 'covered'; by: string }
    | { id: string; status: 'refused'; reason: TrashRefusal; message: string };
/*
 * POST /api/drive/workspaces/:id/restore-batch, the same body: Undo for a
 * batch, in place only (restoring to the top folder re-wraps a key, so it
 * stays the single route's). A node whose folder is still in the trash is
 * refused as `parent-trashed`, unless that folder comes back in the same
 * request. Refusals: `not-found`, `not-trashed`, `removed` (by the operator),
 * `parent-trashed`.
 */
export type RestoreRefusal = 'not-found' | 'not-trashed' | 'removed' | 'parent-trashed';
export type RestoreBatchItem =
    | { id: string; status: 'restored'; changeSeq: number }
    | { id: string; status: 'refused'; reason: RestoreRefusal; message: string };
/*
 * POST /api/drive/workspaces/:id/purge-batch, the same body: Delete forever for
 * a selection, for a member, as the single route does it (the node's versions
 * go, their objects to the outbox once nothing else references them, and the
 * row stays as a tombstone). Only an item with its own trashedAt goes, never a
 * top folder. `purged` went, with its change number; `covered` goes with `by`,
 * a folder of the same request that was purged, as anything inside a purged
 * folder does; `refused` stayed. Refusals: `not-found` (or not a member),
 * `root`, `not-trashed`, `forbidden` (a family member who doesn't manage it, for what isn't theirs
 * alone), and `busy`: the request ran out of its share of the
 * workspace's lock before it reached this one (or the folder covering it),
 * so send it again. Whole-request failures as for trash-batch.
 *
 * Or, instead of `nodeIds`, `{ made: [{ id, trashedAt, key, count, digest }] }`: a delete nobody asked
 * for (a save run's clean-up), each item only while it and everything below it are still what the
 * caller made (@hushos/crypto/made), in the Trash since the caller's own trash answered `trashedAt`,
 * decided in the purge's own transaction. One that isn't is refused `changed` and stays in the Trash
 * whole; `not-trashed` is one someone put back. `nodeIds` is left out so that a server from before
 * this refuses the request (422) rather than delete without looking.
 *
 * Or `{ frozen: [{ id, changeSeq }] }`: Delete forever for one item a key change set aside, which the
 * caller found nothing opens at that change number. One that isn't set aside any more, or has changed
 * since, is refused `changed` and stays in the Trash. Alone in the body too, for the same reason.
 */
export type FrozenNode = { id: string; changeSeq: number };
export type MadeNode = { id: string; trashedAt: string } & Made;
export type PurgeRefusal = 'not-found' | 'root' | 'not-trashed' | 'forbidden' | 'busy' | 'changed';
export type PurgeBatchItem =
    | { id: string; status: 'purged'; changeSeq: number }
    | { id: string; status: 'covered'; by: string }
    | { id: string; status: 'refused'; reason: PurgeRefusal; message: string };

/* A server refusal the client can act on. */
/*
 * A family manager's pause: 403 `held`, or, from a server before the code, 403 `forbidden` with
 * these words (as the legacy abort answers are read by their words).
 */
export const LEGACY_HELD = 'A group manager has paused changes to this folder.';
export function heldCode(code: string | null | undefined, message: string) {
    return code === 'held' || message === LEGACY_HELD;
}

export class DriveApiError extends Error {
    constructor(
        message: string,
        readonly code: DriveErrorCode | 'unavailable',
        readonly status: number,
        readonly data?: unknown,
        /* No answer of HushOS's came at all, whatever `status` stands for that; or how long it said to wait. */
        readonly line: { unanswered?: boolean; retryAfterMs?: number } = {},
    ) {
        super(message);
        this.name = 'DriveApiError';
    }
}

/* Longer than this, what a server asks to be left alone for is a refusal. */
const MOST_WAIT_MS = 15 * 60_000;
/*
 * A request that may go through unchanged when it is sent again: one that had no answer (`unanswered`),
 * or a server in trouble, or asking for a rest (`waitMs`, where it said how long). Null for a refusal,
 * and for whatever isn't about the line.
 */
export function passing(error: unknown): { unanswered: boolean; waitMs: number } | null {
    // The other clients' errors (groups, accounts) say it by a mark or by a status of 0.
    const { unanswered, status } = (error ?? {}) as { unanswered?: unknown; status?: unknown };
    if (!(error instanceof DriveApiError))
        return unanswered === true || status === 0 ? { unanswered: true, waitMs: 0 } : null;
    if (error.line.unanswered) return { unanswered: true, waitMs: 0 };
    const trouble = error.status >= 500 && error.status !== 501;
    if (!trouble && error.status !== 408 && error.status !== 429) return null;
    const seconds = (error.data as { retryInSeconds?: unknown } | undefined)?.retryInSeconds;
    const waitMs = error.line.retryAfterMs ?? (typeof seconds === 'number' ? seconds * 1000 : 0);
    return waitMs > MOST_WAIT_MS ? null : { unanswered: false, waitMs };
}

/*
 * This person may no longer write where an upload goes, as looking its folder up found (the share
 * ended, or is a viewer's now), in the words they are shown: what it reserved there can be let go.
 */
export class LostAccessError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'LostAccessError';
    }
}

/*
 * Every id a client makes travels with the seed it was derived from
 * (`newId` in @hushos/crypto): the server derives it again with the kind and
 * the workspace of the request and refuses anything else with one answer, 400
 * "This id was not made for this workspace" (docs/integrity-design.md, "Ids
 * derived from a seed and a scope"). Seeds are 16 bytes, Base64url.
 */
export type UploadNodeInput =
    | ({ existing: false; id: string; idSeed: string; parentId: string } & NodeEnvelopes)
    | {
          existing: true;
          id: string;
          keyEpoch: number;
          expectedVersionId: string | null;
          /* An editor's save: the folder it checked the file in. The server refuses the version once the file moved. */
          expectedParentId?: string | null;
          /*
           * A save from an editing session (docs/editing-design.md section 6): the session's random
           * id, and the session's own version this save amends (`expectedVersionId`). The server
           * refuses an amend `stale` unless that version is current, this account's, made in this
           * session within the hour.
           */
          editSessionId?: string | null;
          amends?: string | null;
      };

/*
 * A file's name record as it is once its upload lands, sealed by whoever began it: a rename's
 * fields, the envelope signed over `metadataVersion + 1`. `changeSeq`: a replaced file's, never in a share.
 */
export type CompletedNameInput = {
    metadataVersion: number;
    keyEpoch: number;
    metadataEnvelope: string;
    metadataSignature: string;
    changeSeq?: number;
};
/* Either way a fresh envelope, signed over the version where it lands (the sibling's id, if so). */
export type UploadAttachInput = { keyId?: string } & (
    | { mode: 'same-node'; keyEpoch: number; contentKeyEnvelope: string; versionSignature: string }
    | {
          mode: 'sibling';
          node: { id: string; idSeed: string; parentId: string } & NodeEnvelopes;
          contentKeyEnvelope: string;
          versionSignature: string;
      }
);

/*
 * Who may open a folder as the person agreed to it, for uploads in a batch: 32 bytes, Base64url, the
 * SHA-256 of `hushos/upload-audience/v1` and a line for each, sorted, joined by line feeds. The lines:
 * `person:<account id>` for each share and `link:<link id>` for each link of the folder or one above
 * it that hasn't ended or passed its end date, and `family:<group id>` in a family's folder. Ids in
 * lower case. Never the owner of a personal drive (packages/db/src/drive.ts, audienceDigest).
 */
export type AudienceDigest = string;
/*
 * One file of a batch that didn't go through; the others did what their own answers say.
 * `audience-changed`: `audience` is who can open the folder now. `keptUntil`: its bytes are here and
 * wait, nothing has to be sent again. With `conflicted` it needs new keys (attachUploads); without, it
 * goes through completeUploads again once the person said yes, the folder is back from the Trash or
 * the pause is over. `unavailable`: this server failed; the same request may be sent again.
 */
export type UploadRefusedView = {
    id: string;
    status: 'refused';
    code: DriveErrorCode | 'unavailable';
    message: string;
    data?: {
        audience?: string[];
        keptUntil?: string;
        conflicted?: boolean;
        currentVersionId?: string | null;
        /* Of the upload, which takes no new keys now: one that is `completing` still may, and is kept. */
        status?: string;
        freeBytes?: string;
        /* `unavailable`, and when to ask again: earlier versions are making room. */
        retryInSeconds?: number;
        /* `bad-signature`, because the account has moved to version 3 keys: sign again with those. */
        identity?: 'upgraded';
        /* Suite 4's codes (DriveErrorCode): the parts they are about, at most 64, and how many there are in all. */
        parts?: number[];
        count?: number;
        /* `bad-signature` in suite 4: the root that the server makes of the hashes, Base64url. */
        contentRoot?: string;
    };
};
/*
 * A file of a batch, begun: `id` is its version's. Begun before, `upload.status` says how far it got;
 * one that is `aborted` takes a new begin, under new ids.
 */
export type UploadBegunView = { id: string; status: 'begun'; upload: UploadView } & PartUrls;
/* A file of a batch that landed, or had: `id` is its upload's. */
export type UploadLandedView = {
    id: string;
    status: 'completed';
    published: boolean;
    node: NodeView | null;
};

export type UploadView = {
    id: string;
    nodeId: string;
    versionId: string;
    objectId: string | null;
    status: 'open' | 'completing' | 'conflicted' | 'completed' | 'aborted';
    chunkCount: number;
    ciphertextSize: string;
    expiresAt: string;
    /* Each part needs its MD5 beside its hash (HashedPart): as this upload was begun, whatever Capabilities says since. */
    partMd5?: true;
};

export type VersionListView = VersionView & {
    current: boolean;
    supersededAt: string | null;
    createdAt: string;
    /*
     * Whether this person may delete it: theirs, or they own the drive or manage the family. The
     * current one only once it's replaced.
     */
    mayDelete: boolean;
};

/* A page of a file's versions, newest first, and the past keys they are under. */
export type HistoryPage = {
    versions: (VersionListView & {
        /* Which of the file's keys its record is under, as the server has it: the key that opens it decides. */
        keyId: string | null;
        keyEpoch: number | null;
        /* When the version it was restored from was the file. Null for any other; left out as `earlier` is. */
        restoredFromAt?: string | null;
        /*
         * Until when it stays, by its age: a file's limits or a full drive can take it sooner. `atLeast`: it may
         * stay longer. Null for the present version, and where nobody can say; left out as `earlier` is.
         */
        stays?: { until: string; atLeast: boolean } | null;
    })[];
    pastKeys: {
        keyId: string;
        keyEnvelope: string | null;
        keyEpoch: number;
        /*
         * The digests of the versions there were when the key ended, and who signed for them. Null where an earlier
         * page had it, for whoever asks for each list once: the same one, by the same signature.
         */
        listed: string | null;
        signer: Signer & { keyVersion: number };
        signature: string;
    }[];
    nextCursor: string | null;
    /* False where this account isn't told of every version: that one isn't listed says nothing then. */
    whole: boolean;
    /*
     * How often its present version has changed: deleting the earlier ones all at once names it, as the first page
     * read has it, so that none saved since goes. Null where this account isn't told of them.
     */
    versionChanges: number | null;
    /*
     * How many earlier versions there are on all pages, as this one was read, and whether this account may delete
     * them all at once; and which version is the file, whose own row a legacy restore may have put on a later page.
     * Left out by a server that keeps one, and where this account isn't told of them.
     */
    earlier?: { versions: number; mayDelete: boolean; currentVersionId: string };
};
/* An earlier version restored as a new one on top: its content key under the file's present key, signed. */
export type RestoreVersionInput = {
    nodeId: string;
    /* The file's key as the row had it (NodeView keyEnvelope), which the record is sealed under. */
    keyEnvelope: string;
    fromVersionId: string;
    expectedVersionId: string;
    versionId: string;
    versionIdSeed: string;
    contentKeyEnvelope: string;
    keyId?: string;
    versionSignature: string;
};
export type RestoreVersionRefusal =
    | 'not-found'
    | 'gone'
    | 'forbidden'
    | 'held'
    | 'trashed'
    | 'frozen'
    | 'rotating'
    | 'stale'
    | 'not-superseded'
    | 'unavailable'
    | 'invalid'
    | 'bad-signature'
    | 'conflict'
    /* It is bigger than the file is now, and the drive's files have no room for that. */
    | 'over-quota';
/* Said by this device alone, of an item that was sent and may have landed: no answer came for it (signed-writes.ts). */
export type Unanswered = { id: string; status: 'unanswered'; error: unknown };
export type RestoreVersionResult =
    | { id: string; status: 'restored'; node: NodeView }
    | {
          id: string;
          status: 'refused';
          reason: RestoreVersionRefusal;
          code: UploadRefusedView['code'];
          message: string;
          /* As on UploadRefusedView: why a signature was refused. */
          data?: Pick<NonNullable<UploadRefusedView['data']>, 'identity'>;
      };

export type CopyInput = {
    sourceVersionId: string;
    node: { id: string; idSeed: string; parentId: string } & NodeEnvelopes;
    versionId: string;
    versionIdSeed: string;
    contentKeyEnvelope: string;
    /* The name of the copy's key (@hushos/crypto/history). */
    keyId?: string;
    /* Over the copy's node and version, the source version's object and its content suite. */
    versionSignature: string;
};

export type ShareRole = 'viewer' | 'editor';
export type ShareView = {
    id: string;
    role: ShareRole;
    keyEpoch: number;
    createdAt: string;
    /*
     * 1: sealed under X25519 alone; 2: hybrid, with ML-KEM-768 beside it; 3: an
     * ephemeral X25519 key and ML-KEM-768, signed by the granter with Ed25519; 4:
     * the same with the granter's hybrid signature. Only 4 is written or opened.
     */
    suite: 1 | 2 | 3 | 4 | 5;
    grantee: { id: string; name: string; email: string };
    /* Who made the share. A family's outlives them: null once they have no account. */
    sharedById?: string | null;
    /* In a family folder: the SHA-256 of its record, as the folder's list holds it. */
    recordDigest?: string | null;
    /* In a family folder, the record itself: what a client takes it off the folder's list by. */
    record?: ShareRecordView | null;
};
/* The grantee's identity as the server serves it, for the owner to check against a pin. */
/*
 * Someone's public identity as the server serves it (docs/identity-pq-design.md):
 * all four public keys and a version 2 identity's keys statement. A version 1
 * identity (not yet upgraded) has no ML-DSA key and no statement and is
 * trusted with nothing; only a version 3 pin vouches for any of these.
 */
export type ServedIdentity = {
    /* The identity's generation: a succession raises it, and a contact asks for the chain from a pin's. */
    keyVersion: number;
    identityVersion: 1 | 2 | 3;
    encryptionPublicKey: string;
    signingPublicKey: string;
    mlDsaPublicKey: string | null;
    kemPublicKey: string | null;
    keysSignature: string | null;
    /* The link that brought them to these keys, while an upgrade did (docs/identity-v3-design.md 2). */
    upgrade?: { kind: 'upgrade' } & UpgradeLink;
};
/*
 * The public keys of people whom some records name, each person once, with every link between the keys they had
 * (docs/identity-v3-design.md 4). Asked by the records, up to MAX_WRITER_RECORDS: of `writers`, everybody but whoever
 * asks; of `former-writers`, those alone who deleted their account. The server vouches for none of it: a reader holds
 * the keys to the family's member list, or to a pin of their own.
 */
export type RecordWriters = {
    people: (Omit<ServedIdentity, 'upgrade'> & { id: string; links: ServedLink[] })[];
};
/* A share received: the node as a root of its own, and the granter's key to check against a pin. */
export type SharedWithMeView = {
    id: string;
    workspaceId: string;
    role: ShareRole;
    keyEpoch: number;
    shareEnvelope: string;
    prevShareEnvelope: string | null;
    prevKeyEpoch: number | null;
    createdAt: string;
    /* Where the share's feed starts: opaque and sealed, as the feed's own cursor. */
    cursor: string;
    /* The granter's current identity: the Ed25519 and ML-DSA keys the share is checked against. */
    granter: { id: string; name: string; email: string } & ServedIdentity;
    node: NodeView;
    /*
     * A share from a family folder (docs/family-sharing-design.md 5): the family's name, who
     * made the share (null when their account is gone) with the identity its record is checked
     * under, and the record. A key change seals the share again under a manager's keys
     * (`granter`); the record still says who shared it, and with whom.
     */
    family?: {
        name: string;
        sharedBy: ({ id: string; name: string; email: string } & ServedIdentity) | null;
        record: ShareRecordView;
    } | null;
};

export type LinkView = {
    id: string;
    keyEpoch: number;
    /* The owner's sealed copy of the secret and token; null for links made before it existed. */
    secretEnvelope: string | null;
    hasPassword: boolean;
    /* How the link's key is derived (see @hushos/crypto/links); a reader refuses any version it does not know. */
    kdfVersion: number;
    expiresAt: string | null;
    /* That is past, by the server's clock: it opens nothing any more. */
    ended?: true;
    useCount: number;
    lastUsedAt: string | null;
    createdAt: string;
    /*
     * What its maker noted about it for themselves, sealed under their settings key; null for none.
     * Served to its maker alone, so there only where they may write one.
     */
    noteEnvelope?: string | null;
    /* Who made the link. A family's outlives them: null once they have no account. */
    sharedById?: string | null;
    recordDigest?: string | null;
    /* In a family folder, the record itself: what a client takes it off the folder's list by. */
    record?: ShareRecordView | null;
    /* How many pairs of keys it has written with; absent on a link that never let anybody edit. */
    generation?: number;
    /* Only of one that lets people edit now. */
    edit?: {
        /* What opens the link again (@hushos/crypto/link-writer): the maker's in My files, the family's there. */
        writerRecord: string;
        /* The version of the folder's key the family's is under; null in My files. */
        writerRecordKeyVersion: number | null;
        /* Bytes, as a decimal string; null for no limit of the link's own. */
        spaceLimit: string | null;
        choice?: LinkChoiceView;
    };
};
/*
 * What a family's managers have to choose for a link because somebody who knew its address went: a new
 * address, to keep it, or to turn it off. After a removal it only shows until then. `since` names the
 * choice when a manager keeps the link. A refusal to let a view link edit may say 'old' (DriveErrorCode
 * 'choice-owed'): it is from before departures were noted, and takes a new address.
 */
export type LinkChoiceView = { after: 'left' | 'removed'; since: string };
/* In a family folder: the link's record, and the folder's list with it on, sealed under `keyVersion` of its key. */
export type FamilyLinkInput = {
    record: ShareRecordView;
    list: { version: number; envelope: string };
    keyVersion: number;
};
/*
 * One generation of a link that lets people edit (docs/editable-links-design.md 18): its public keys, who
 * says they are the link's (`word` in My files, `family` in a family folder), what opens the link again,
 * and the link itself sealed for them.
 */
export type LinkGenerationInput = {
    signingPublicKey: string;
    mlDsaPublicKey: string;
    word?: string;
    family?: FamilyLinkInput;
    writerRecord: string;
    linkEnvelope: string;
    linkSalt: string;
    hasPassword: boolean;
};
export type EditLinkInput = LinkGenerationInput & {
    linkId: string;
    linkIdSeed: string;
    token: string;
    keyEpoch: number;
    changeSeq?: number;
    expectedVersionId?: string;
    expiresAt: string;
    spaceLimit: string | null;
};
/* The next generation: with `token` at a new address, which only a family's manager gives. */
export type EditLinkChange = LinkGenerationInput & {
    /* What the link was when this was made for it: `viewer` lets people edit from now on. Another by now: `stale`. */
    from: 'viewer' | 'editor';
    /* The one it was changed from, 0 for a link that never let anybody edit. */
    generation: number;
    keyEpoch: number;
    token?: string;
    expiresAt?: string;
    spaceLimit?: string | null;
};
export type ViewLinkChange = {
    generation: number;
    keyEpoch: number;
    /* The secret under the item's key, as every view link's. */
    secretEnvelope: string;
    family?: FamilyLinkInput;
};
/*
 * An edit link sealed again at the generation it is at, for its item's present key: `linkEnvelope` for one a
 * key change left behind, `word` in My files, `writerRecord` with the version of the folder's key it is
 * under, null in My files.
 */
export type ResealedLink = {
    linkEnvelope?: string;
    word?: string;
    writerRecord?: { envelope: string; keyVersion: number | null };
};
export type LinkSealInput = ResealedLink & { generation: number; keyEpoch: number };
export type LinkWritersInput = {
    workspaceId: string;
    /* An item the caller can open, of the drive the links are in. */
    nodeId: string;
    writers: { linkId: string; generation: number }[];
};
export type LinkWriterView = {
    linkId: string;
    generation: number;
    /* What the link is on, or was. */
    nodeId: string;
    signingPublicKey: string;
    mlDsaPublicKey: string;
    word: {
        keyEpoch: number;
        granterUserId: string;
        granterKeyVersion: number;
        signature: string;
    } | null;
    record: ShareRecordView | null;
    /* The last key of the linked item the generation went with, so far while it goes on. */
    lastKeyEpoch: number | null;
};
/*
 * A link that lets whoever has it add files to a folder (docs/editable-links-design.md 3 and 19). Every
 * member of the drive sees that it is there; `maker` is only for whoever made it, and `manage` for the
 * managers of a family, of a link that somebody else made.
 */
export type AddLinkView = {
    id: string;
    nodeId: string;
    /* Once its maker has no account, the link's own id: no person has it, and no two such links share it. */
    madeById: string;
    /*
     * In a family's folder, what its managers have still to choose, and since when, which an answer names. Its
     * maker 'left', and it goes on; or they were 'removed', and it takes nothing; or the folder's document
     * 'lost' it, and it takes nothing until it has a new address.
     */
    choice?: { after: 'left' | 'removed' | 'lost'; since: string };
    hasPassword: boolean;
    /* Bytes, as a decimal string; null for no limit of its own. */
    spaceLimit: string | null;
    expiresAt: string;
    useCount: number;
    lastUsedAt: string | null;
    createdAt: string;
    maker: {
        /* The password it is on, from 1: bound into `record`, and named by every change. */
        generation: number;
        salt: string;
        title: string;
        record: string;
        /*
         * The password the record is of, where a manager gave the link another since: it is good for putting the
         * link's entry back into the folder's document, and for nothing else.
         */
        recordGeneration?: number;
        /* Files that wait to be taken in (WaitingFilesView). */
        waiting: number;
        /* All it brought that is still here, those included; bytes as a decimal string. */
        files: number;
        bytes: string;
    } | null;
    /* As `maker` has them. */
    manage?: {
        generation: number;
        salt: string;
        title: string;
        waiting: number;
        files: number;
        bytes: string;
    };
};
/*
 * Every link of a drive whose entry in its document is still needed: the live ones, and those that ended
 * with files that wait or that nobody has read back yet. Any other may be left out of the document, so this
 * is always all of them, in one answer and from one look: never a page, and never cut off at a number.
 */
export type DriveAddLinksView = { links: AddLinkView[]; ended: { id: string; nodeId: string }[] };

/*
 * A folder's live links, and what can be undone of any it has or had, for whoever may turn that
 * link off. Counted at that moment, and looked at again as it is done.
 */
export type AddLinksView = {
    links: AddLinkView[];
    undo: {
        linkId: string;
        /* As AddLinkView has it. */
        madeById: string;
        /* Null while it is live, and past its date until the server has ended it. */
        endedAt: string | null;
        /* The choice it waits for, as AddLinkView has it, which an undo names; null for none. */
        since: string | null;
        /* Files that would go to the Trash, */
        files: number;
        /* that somebody has changed since, which stay (a tag is no change here: the server can't read it), */
        changed: number;
        /* and that wait to be taken in, which are deleted: */
        waiting: number;
        /* when the last of those came. Sent back with an undo, it deletes none that came after. */
        waitingUntil: string | null;
    }[];
};

/*
 * What came through links that let people add files and waits for this account, wherever it is: each link
 * that has something, live or ended, and the files. `after` asks for more, null when there is none.
 *
 * Asked for `everyone`, what came through any link of the families this account is in, and what was taken in
 * and never read back; without it, what came through links it made.
 */
export type WaitingFilesView = {
    links: {
        id: string;
        workspaceId: string;
        /* The folder it was sent to. */
        nodeId: string;
        /* Only of `everyone`, as AddLinkView has it. */
        madeById?: string;
        /*
         * The maker's record, sealed under a key of their settings key, and the password it is of: for the maker
         * alone. Always there without `everyone`.
         */
        generation?: number;
        record?: string;
        ended: boolean;
        /* That folder and those above it, the outermost first. */
        path: string[];
        /* The same, as far as they are in the Trash: nothing goes in meanwhile. */
        trashed: string[];
    }[];
    files: WaitingFileView[];
    after: string | null;
};
/*
 * How many files wait that were sent through one link, anybody's, for the question before its folder is deleted
 * for good. `path` is that folder and those above it, and `trashed` those of them in the Trash.
 */
export type WaitingLinkView = {
    workspaceId: string;
    nodeId: string;
    path: string[];
    trashed: string[];
} & WaitingTold;
/*
 * What a person was told of one link, sent with the delete: how many wait, and when the last came, the server's own
 * text, to the microsecond, never made into a date and back. They are told the sum; the delete carries every link of
 * it, MAX_WAITING_LINKS at most, and every request of one answer carries all of them. None: an empty list.
 */
export type WaitingTold = { linkId: string; files: number; until: string };
/*
 * The data of a refusal `files-waiting`: what waits now, by link, in what was to be deleted. `planStopped`: of a leave or an
 * account's deletion that had stopped its plan by then, as its words say.
 */
export type WaitingNow = { waiting: WaitingTold[]; planStopped?: true };
/* That data, of any client's error; null for every other error. */
export function waitingNow(error: unknown): WaitingTold[] | null {
    const { code, data } = (error ?? {}) as { code?: unknown; data?: Partial<WaitingNow> | null };
    return code === 'files-waiting' && Array.isArray(data?.waiting) ? data.waiting : null;
}
export type WaitingFileView = {
    id: string;
    linkId: string;
    objectId: string;
    /* The drop's two parts, as the sender's device sealed them. */
    keyEnvelope: string;
    body: string;
    contentSuite: number;
    contentRoot?: string;
    chunkSize: number;
    chunkCount: number;
    contentNonce: string;
    ciphertextSize: string;
    receivedAt: string;
    /* It was taken in as this file a while ago, and nobody has said since that the file opens. */
    taken?: { nodeId: string; versionId: string; takenSeq: number };
    /* Where the object itself is, for a while: its last chunk proves the sizes the drop gives. */
    urlExpiresAt: string;
} & AddressView;
export type TakeInInput = {
    linkId: string;
    id: string;
    audience: AudienceDigest;
    node: { id: string; idSeed: string; parentId: string } & NodeEnvelopes;
    versionId: string;
    versionIdSeed: string;
    contentKeyEnvelope: string;
    /* The name of the file's key (@hushos/crypto/history). */
    keyId?: string;
    versionSignature: string;
    /*
     * It was taken in already and the file doesn't open: sealed anew, under the same ids and in its place, with
     * another key epoch. This is the file's key envelope as this device read it. Refused with `conflict` once
     * anything has changed the file, new keys of its folder included: it then stays as it is.
     */
    mends?: string;
};
/*
 * What became of one, `id` the drop's, in the order asked: a file (another device's, maybe), nothing
 * (`gone`: it was deleted), or refused, and it waits on. `takenSeq` only with `readBack` in a family's folder,
 * and until somebody has closed it: what this device then closes it with.
 */
export type TakenInView =
    | { id: string; status: 'taken'; node: NodeView; takenSeq?: number }
    | { id: string; status: 'gone' }
    | UploadRefusedView;
/*
 * One that a device read back and that opens, as it was given to that device: `takenSeq` from the answer to
 * taking it in, or from the list. One sealed anew since, or another under the same `id`, stays, and nothing says
 * so but the number that closed.
 */
export type ClosedInput = { linkId: string; id: string; objectId: string; takenSeq: number };

/* What its token opens, for anyone: sealed, but for whether there is a password. */
export type OpenAddLinkView = {
    link: {
        id: string;
        workspaceId: string;
        hasPassword: boolean;
        salt: string;
        box: string;
        title: string;
    };
};

/*
 * What everything a link's password goes into is, sealed on its maker's device (@hushos/crypto,
 * session-add-links.ts). `passHash` is SHA-256 of what a visitor's page shows for a ticket.
 */
export type AddLinkSealInput = {
    salt: string;
    box: string;
    title: string;
    makerRecord: string;
    passHash: string;
    hasPassword: boolean;
};
/* A family folder's document of links as the crypto worker made it, over the version it read. */
export type AddLinksDocument = { over: number; envelope: string; workspaceKeyVersion: number };
export type AddLinkInput = AddLinkSealInput & {
    linkId: string;
    linkIdSeed: string;
    token: string;
    /* Bytes, as a decimal string; null for no limit of its own. */
    spaceLimit: string | null;
    expiresAt: string;
    /* With the link in it: always on a family's folder, and never in My files. */
    document?: AddLinksDocument;
    /* A new address: the link on the same folder that ends for this one. */
    replaces?: ReplacedLink;
};
/* A link as this person was shown it: `link-changed` if another device has changed or settled it since. */
export type ReplacedLink = {
    id: string;
    generation: number;
    /* As it was sealed. */
    title: string;
    spaceLimit: string | null;
    expiresAt: string;
    /* Its choice's time; null where it waited for none. */
    since: string | null;
};
export type AddLinkChange = {
    /* The link's as this device last had it: `stale` when its password was changed since. */
    generation: number;
    /*
     * A new password, with the title sealed under it; `title` alone otherwise. A manager who changes somebody
     * else's link has no record to send, and the maker always one.
     */
    seal?: Omit<AddLinkSealInput, 'makerRecord'> & { makerRecord?: string };
    title?: string;
    /*
     * With `seal`, when its title is only the one the link had: that one, as it was sealed. `stale`
     * when the title was changed since, which the seal would put back.
     */
    titleWas?: string;
    spaceLimit?: string | null;
    expiresAt?: string;
};
/* One file as a visitor's page begins it. */
export type SendFileInput = {
    ticket: string;
    /* Made by the page, and bound into what it sealed. */
    id: string;
    objectId: string;
    objectIdSeed: string;
    contentSuite: number;
    chunkCount: number;
    contentNonce: string;
    ciphertextSize: string;
};
/* What its page sealed for whoever holds the drive: sent once all of its bytes were. */
export type SentFileBox = { keyEnvelope: string; body: string };
/*
 * What a visitor's page asks of a link that lets people add files. No session is sent but with a
 * report, which is somebody's where they are signed in; the token goes in a header, the ticket in the
 * body, and neither in a path.
 */
export interface AddPageApi {
    open(token: string): Promise<OpenAddLinkView>;
    /* `ticket`: the last one of a page open longer than one lasts, whose uploads go on. */
    visit(
        token: string,
        input: { pass: string; ticket?: string },
    ): Promise<{ ticket: string; endsAt: string }>;
    begin(token: string, input: SendFileInput): Promise<SentFileBegun>;
    partUrls(
        token: string,
        id: string,
        input: { ticket: string; from: number; count: number },
    ): Promise<PartUrls>;
    complete(
        token: string,
        id: string,
        input: SentFileBox & {
            ticket: string;
            objectId: string;
            parts: { partNumber: number; etag: string }[];
        },
    ): Promise<{ received: boolean }>;
    cancel(token: string, id: string, input: { ticket: string }): Promise<{ cancelled: boolean }>;
    report(
        token: string,
        input: Omit<ReportInput, 'workspaceId' | 'nodeId' | 'keyEpoch' | 'via'> & {
            ticket: string;
            title: string;
        },
    ): Promise<{ report: { id: string }; duplicate: boolean }>;
}

/* What a visitor holding the token receives; the fragment secret opens the envelope on their device. */
export type OpenedLink = {
    link: {
        id: string;
        workspaceId: string;
        keyEpoch: number;
        hasPassword: boolean;
        kdfVersion: number;
        linkSalt: string;
        linkEnvelope: string;
        expiresAt: string | null;
    };
    node: NodeView;
};

/*
 * The no-session surface a link visitor uses: the token names the link (sent in
 * the `x-link-token` header, never the path, so proxy logs do not keep it), and
 * every node or version asked for must lie beneath the linked node. Nodes and
 * versions come without signers or signatures, and without the owner's change
 * sequence.
 */
export interface LinkApi {
    open(token: string): Promise<OpenedLink>;
    children(token: string, parentId: string, after?: string): Promise<Listing>;
    downloadUrl(
        token: string,
        versionId: string,
        /* With the list of its hashes, which only a file in suite 4 has (AddressView); with several likewise. */
        hashes?: boolean,
    ): Promise<FileAddressView>;
    downloadUrls(token: string, versionIds: string[], hashes?: boolean): Promise<AddressViews>;
    thumbnailUrls(token: string, versionIds: string[]): Promise<AddressViews>;
}

export type StorageBreakdown = {
    trashBytes: string;
    trashItems: number;
    /*
     * What these figures were read at, null with nothing in the Trash: for the server only, and nothing to read
     * from it here. Sent back as `upTo` when the Trash is emptied, it leaves alone what came in or changed after
     * this answer. Left out by a server from before it, which empties all there is whatever `upTo` says.
     */
    trashUpTo?: string | null;
    /* Earlier versions, but for those of files in the Trash: `trashBytes` has them. */
    supersededBytes: string;
    supersededVersions: number;
    /*
     * What discarding every earlier version frees, those of files in the Trash too. Left out by a server
     * from before it.
     */
    removableBytes?: string;
    /*
     * When the last of those was replaced, null where there are none. Sent back as `upTo` when they are
     * discarded, it leaves alone what is saved over after this answer. Left out by a server from before it, which
     * refuses nothing and heeds no `upTo` either.
     */
    removableUpTo?: string | null;
};

/* How long a drive keeps its earlier versions: somebody's own files, or all of a family's folders. Dates as ISO. */
export type VersionTimeView = {
    /* What was chosen, or a year where nobody has. It stays when a plan ends and counts again with the next. */
    chosen: VersionTime;
    /* What counts: '30 days' without a plan. Null where the family's plan can't be read just now. */
    now: VersionTime | null;
    /* When `chosen` begins to count, a day after a shorter time was chosen. Null where it does already. */
    changesAt: string | null;
    /*
     * With the plan gone: when versions older than 30 days begin to be deleted. Null with a plan, until everybody who
     * is to know has been sent the email about it, and once they are being deleted.
     */
    goesAt: string | null;
    /* Whether this person may choose another now: on a plan, for their own files or a family they manage. */
    mayChoose: boolean;
};
/*
 * What choosing a shorter time deletes a day later, when it begins to count: how many versions, and what that gives
 * back. Null where it isn't known or couldn't be counted in time, never an older or a guessed one.
 */
export type ShorterTimeView = { goes: { versions: number; bytes: string } | null };

/*
 * Where a stored file is, in every answer that has an address: of one version, of several, of a report's, a link's
 * and of what waits to be taken in. The same answer has `urlExpiresAt`, good for all of it.
 *
 * Suites 1 to 3: `url`, the whole file, and nothing else.
 *
 * Suite 4: `pieces`, and never `url`. In the file's order, from 0 to `ciphertextSize` without a gap, bytes as decimal
 * strings, and no chunk across two. A reader holds an answer to exactly that and refuses any other. It takes nothing
 * for granted of how large a piece is, that all are equal, or how many there are, and passes over fields it doesn't
 * know, in a piece as well.
 *
 * `hashes` only where it was asked for (`hashes=1`, or `hashes: true` in a body): SHA-256 of each sealed chunk, one
 * after the other, as Base64url. It is held to the root the version's signature holds with before the first chunk is
 * opened, never the other way round. Asked for and not there, `hashesLeftOut` says why: `ask-alone`, the answer was
 * full, and the file asked for by itself brings it; `none`, the server has none, and it can be made from the whole
 * file. Any other word is read as `none`. Never with thumbnails: the version's envelope has the thumbnail's own hash.
 */
export type PieceView = { url: string; from: string; bytes: string };
export type AddressView =
    | { url: string }
    | { pieces: PieceView[]; hashes?: string; hashesLeftOut?: 'ask-alone' | 'none' };

/*
 * Presigned GETs for the objects of ready versions. The server does not know
 * which have a thumbnail trailer; the client asks only for the ones whose
 * envelope says so, and fetches the trailer's range from the same URL.
 */
export type AddressViews = {
    urls: ({ versionId: string } & AddressView)[];
    urlExpiresAt: string;
};
export type FileAddressView = AddressView & {
    urlExpiresAt: string;
    node: NodeView;
    version: VersionView;
};

/*
 * A move between two of a person's workspaces that draw from one storage pool (My files and
 * their family's folders; docs/families-shared-pool.md 3.8): the file being moved, at the
 * version the device read and re-encrypted. Completing the upload deletes it. `changeSeq`:
 * the file as this device's listing had it; renamed, moved or otherwise changed since, the
 * move is refused at begin. Absent on uploads queued before it was sent.
 */
export type MoveOf = { workspaceId: string; nodeId: string; versionId: string; changeSeq?: number };

export type PartUrl = {
    partNumber: number;
    length: number;
    url: string;
    /* In suite 4: what the PUT has to say, name and value as they are here. An app refuses a name it doesn't know. */
    headers?: PartHeader[];
};
/* By which the store can check a part against the hash it was asked for with, whichever of them it knows. */
export type PartHeader = {
    name: 'x-amz-checksum-sha256' | 'x-amz-content-sha256' | 'content-md5';
    value: string;
};
/*
 * A part in suite 4 as its address is asked for: the SHA-256 of its bytes as they will be sent, Base64url. Their MD5
 * too where the upload asks for it (`partMd5` in UploadView, and in Capabilities before there is one).
 */
export type HashedPart = { partNumber: number; sha256: string; md5?: string };
/* `uploadExpiresAt`: when the upload itself ends, with more of them only; a server from before it says nothing. */
export type PartUrls = { parts: PartUrl[]; urlExpiresAt: string; uploadExpiresAt?: string };
/* A file begun through a link that lets people add files. */
export type SentFileBegun = PartUrls & { id: string; expiresAt: string };
export type StoredPart = { partNumber: number; etag: string; size: number };
/*
 * An upload as it is now: `parts` are those the store has, and none unless it is open.
 *
 * In suite 4 `contentSuite` says so in every status, and while it is open there are, as of one moment, `signed` and
 * `hashes`: which hashes were written down, in runs of parts without a gap. `from` is the first part's number, counted
 * from 1, and `hashes` Base64url of 32 bytes for each. None yet: an empty list. Whoever goes on with it asks for
 * addresses of the parts that aren't in `parts`, with the same hashes for those that are in `hashes`.
 */
export type UploadState = {
    upload: UploadView;
    parts: StoredPart[];
    contentSuite?: number;
    signed?: boolean;
    hashes?: { from: number; hashes: string }[];
};

/*
 * A write that brings records takes their lattice halves last, where they are signed in version 2. Nobody who
 * seals passes any: `signing` (signed-writes.ts) adds them as the request leaves.
 */
export interface DriveApi {
    beginUpload(
        workspaceId: string,
        input: {
            node: UploadNodeInput;
            versionId: string;
            versionIdSeed: string;
            objectId: string;
            objectIdSeed: string;
            contentKeyEnvelope: string;
            /* The name of the key it is sealed under (@hushos/crypto/history). */
            keyId?: string;
            /*
             * The writer's signature over the version statement. In suite 4 only where `parts` are all the parts there
             * are: it is over the hash of every one.
             */
            versionSignature?: string;
            /* In suite 4: the first parts, up to MAX_PART_URLS_PER_REQUEST. Their addresses are answered. */
            parts?: HashedPart[];
            contentNonce: string;
            contentSuite: number;
            chunkCount: number;
            /* The whole object, trailer included; the store must confirm it at complete. */
            ciphertextSize: string;
            /* The file this one moves here, in another workspace of the same pool (MoveOf). */
            moveOf?: MoveOf;
        },
        halves?: SignatureHalves,
    ): Promise<{ upload: UploadView } & PartUrls>;
    uploadState(workspaceId: string, uploadId: string): Promise<UploadState>;
    uploadPartUrls(
        workspaceId: string,
        uploadId: string,
        from: number,
        count?: number,
    ): Promise<PartUrls>;
    /*
     * In suite 4: the addresses of up to MAX_PART_URLS_PER_REQUEST parts, by their hashes. The one that brings the last
     * hash the upload lacks brings its signature too, which is over the hash of every part. Sent again as it was, it is
     * answered again.
     */
    uploadParts(
        workspaceId: string,
        uploadId: string,
        input: { parts: HashedPart[]; versionSignature?: string },
        halves?: SignatureHalves,
    ): Promise<PartUrls & { signed: boolean }>;
    /*
     * `published`: this request put the file there. False when it was there already (a completion sent
     * again after its answer was lost): the node is then as it is by now, maybe changed since by
     * someone else. Absent from a server older than it.
     */
    completeUpload(
        workspaceId: string,
        uploadId: string,
        /* Not in suite 4, whose parts the server asks the store for. */
        parts: { partNumber: number; etag: string }[] | undefined,
        /*
         * The file's name record sealed again, now that all its bytes were read. A server that takes
         * none ignores it, and one that takes it leaves it out when the name or the keys changed
         * meanwhile: only the answered node's `metadataVersion` says that it landed.
         */
        name?: CompletedNameInput,
        halves?: SignatureHalves,
    ): Promise<{ status: 'completed'; published?: boolean; node: NodeView | null }>;
    attachUpload(
        workspaceId: string,
        uploadId: string,
        input: UploadAttachInput,
        halves?: SignatureHalves,
    ): Promise<{ status: 'completed'; published?: boolean; node: NodeView | null }>;
    abortUpload(workspaceId: string, uploadId: string): Promise<{ aborted: boolean }>;
    /*
     * Up to MAX_UPLOAD_BATCH uploads at once, for a phone's backup, by a member of the drive. Each is
     * answered for itself, in order, and a batch may be sent again. What single uploads don't do: they
     * name who may open the folder (AudienceDigest), which is asked again as each is published, and
     * one refused then is kept 72 hours. A server from before them answers 501: wait for its update,
     * and never send the same files one by one, which would publish them with nobody asked.
     */
    beginUploads(
        workspaceId: string,
        input: {
            /* The folder they all go in, or, for a new version, are in. */
            parentId: string;
            audience: AudienceDigest;
            files: {
                node:
                    | ({ existing: false; id: string; idSeed: string } & NodeEnvelopes)
                    | { existing: true; id: string; keyEpoch: number; expectedVersionId: string };
                versionId: string;
                versionIdSeed: string;
                objectId: string;
                objectIdSeed: string;
                contentKeyEnvelope: string;
                /* As beginUpload has these two, with at most BATCH_PART_URLS parts. */
                versionSignature?: string;
                parts?: HashedPart[];
                contentNonce: string;
                contentSuite: number;
                chunkCount: number;
                ciphertextSize: string;
            }[];
        },
    ): Promise<{ results: (UploadBegunView | UploadRefusedView)[] }>;
    completeUploads(
        workspaceId: string,
        /* At most MAX_BATCH_PARTS parts in all, those of suite 4 too, which aren't listed. */
        uploads: {
            id: string;
            audience: AudienceDigest;
            parts?: { partNumber: number; etag: string }[];
            name?: CompletedNameInput;
        }[],
    ): Promise<{ results: (UploadLandedView | UploadRefusedView)[] }>;
    attachUploads(
        workspaceId: string,
        uploads: { id: string; audience: AudienceDigest; attach: UploadAttachInput }[],
    ): Promise<{ results: (UploadLandedView | UploadRefusedView)[] }>;
    downloadUrl(
        workspaceId: string,
        versionId: string,
        /* With the list of its hashes, which only a file in suite 4 has (AddressView); with several likewise. */
        hashes?: boolean,
    ): Promise<FileAddressView>;
    downloadUrls(
        workspaceId: string,
        versionIds: string[],
        hashes?: boolean,
    ): Promise<AddressViews>;
    thumbnailUrls(workspaceId: string, versionIds: string[]): Promise<AddressViews>;
    capabilities(): Promise<Capabilities>;
    workspace(): Promise<WorkspaceView>;
    allocateEpochs(workspaceId: string, count: number): Promise<{ from: number; to: number }>;
    createRoot(
        workspaceId: string,
        input: { id: string; idSeed: string } & NodeEnvelopes,
        halves?: SignatureHalves,
    ): Promise<{ created: boolean; root: NodeView }>;
    /*
     * `link`: the link this listing is read through, or null for none, as it was when the listing
     * began, whatever has been opened or left since; left out, whichever is open now.
     */
    children(
        workspaceId: string,
        parentId: string,
        after?: string,
        link?: string | null,
    ): Promise<Listing>;
    createFolders(
        workspaceId: string,
        folders: ({ id: string; idSeed: string; parentId: string } & NodeEnvelopes)[],
        halves?: SignatureHalves,
    ): Promise<{ nodes: NodeView[]; changeSeq: number | null }>;
    rename(
        workspaceId: string,
        nodeId: string,
        input: {
            metadataVersion: number;
            keyEpoch: number;
            metadataEnvelope: string;
            /* Signed over `metadataVersion + 1`, the version the server stores. */
            metadataSignature: string;
            changeSeq?: SeenChange;
            /*
             * Leaves the item's changed date alone, so it doesn't rise in Recent: for details no one
             * typed, a photo's time and place or an album's cover. Never for a name. Members only
             * (400 from anyone else); an older server ignores it and moves the date.
             */
            quiet?: boolean;
        },
        halves?: SignatureHalves,
    ): Promise<{ node: NodeView }>;
    move(
        workspaceId: string,
        nodeId: string,
        input: {
            parentId: string;
            parentKeyEpoch: number;
            keyEnvelope: string;
            /* The node key epoch the envelope wraps: refused as stale when the node is at another. */
            keyEpoch: number;
            changeSeq?: SeenChange;
            sameKey?: boolean;
        },
    ): Promise<{ node: NodeView }>;
    trash(workspaceId: string, nodeId: string): Promise<{ node: NodeView }>;
    restore(
        workspaceId: string,
        nodeId: string,
        /* `keyEpoch` as move's: the node key epoch the envelope wraps. */
        toRoot?: {
            parentKeyEpoch: number;
            keyEnvelope: string;
            keyEpoch: number;
            changeSeq?: SeenChange;
            sameKey?: boolean;
        },
    ): Promise<{ node: NodeView }>;
    trashBatch(workspaceId: string, nodeIds: string[]): Promise<{ results: TrashBatchItem[] }>;
    restoreBatch(workspaceId: string, nodeIds: string[]): Promise<{ results: RestoreBatchItem[] }>;
    /* `waiting`: with more than that in them, none goes, 409 `files-waiting`. The same of the three below. */
    purgeBatch(
        workspaceId: string,
        nodeIds: string[],
        waiting?: WaitingTold[],
    ): Promise<{ results: PurgeBatchItem[] }>;
    purgeMade(workspaceId: string, made: MadeNode[]): Promise<{ results: PurgeBatchItem[] }>;
    purgeFrozen(
        workspaceId: string,
        frozen: FrozenNode,
        waiting?: WaitingTold[],
    ): Promise<{ results: PurgeBatchItem[] }>;
    trashListing(workspaceId: string, after?: string): Promise<TrashListing>;
    purge(
        workspaceId: string,
        nodeId: string,
        waiting?: WaitingTold[],
    ): Promise<{ purged: boolean }>;
    /* `upTo`: only what was counted at that reading (StorageBreakdown's `trashUpTo`), `remaining` too. */
    emptyTrash(
        workspaceId: string,
        counted: { upTo?: string; waiting?: WaitingTold[] },
    ): Promise<{ purged: number; remaining: number }>;
    storageBreakdown(workspaceId: string): Promise<StorageBreakdown>;
    /*
     * `remaining` leaves out those of files in the Trash: the released phone apps stop at 0, and show a size
     * without them. `removable` is all that are left; a server from before it leaves it out. `upTo`: only those
     * replaced by then (StorageBreakdown's `removableUpTo`).
     */
    discardSupersededVersions(
        workspaceId: string,
        upTo?: string,
    ): Promise<{ purged: number; remaining: number; removable?: number }>;
    /* These three only where the server keeps more versions (`keepVersions` in its capabilities). */
    versionTime(workspaceId: string): Promise<VersionTimeView>;
    shorterVersionTime(workspaceId: string, keep: VersionTime): Promise<ShorterTimeView>;
    chooseVersionTime(workspaceId: string, keep: VersionTime): Promise<VersionTimeView>;
    copy(
        workspaceId: string,
        sourceNodeId: string,
        input: CopyInput,
        halves?: SignatureHalves,
    ): Promise<{ node: NodeView }>;
    versions(workspaceId: string, nodeId: string): Promise<{ versions: VersionListView[] }>;
    restoreVersion(workspaceId: string, versionId: string): Promise<{ node: NodeView }>;
    /* `listsOnce`: a past key's list only on the first page that has a version under it. */
    history(
        workspaceId: string,
        nodeId: string,
        after?: string | null,
        listsOnce?: boolean,
    ): Promise<HistoryPage>;
    /*
     * Every earlier version of a file, or none: 409 `stale` once `seen` isn't how the file is any more, as the first
     * page of its history had it (`versionChanges`, and `versions`, how many somebody was asked about).
     */
    discardHistory(
        workspaceId: string,
        nodeId: string,
        currentId: string,
        seen: { versionChanges: number; versions?: number },
    ): Promise<{ discarded: number }>;
    /* Up to 200 files, each answered for itself; a file at most once. */
    restoreVersions(
        workspaceId: string,
        files: RestoreVersionInput[],
        halves?: SignatureHalves,
    ): Promise<{ results: (RestoreVersionResult | Unanswered)[] }>;
    /*
     * Removes a copy this device made and didn't share, only while `versionId`, the version it
     * saved, is the copy's only one, nobody has a share or link on it, and it is still in the folder
     * and at the metadata version it was created with (409 `stale` otherwise).
     * Its own route (`/nodes/:id/while-only/:versionId`): a server from before has none, and
     * nothing falls back to the plain trash and purge.
     */
    removeUnsharedCopy(
        workspaceId: string,
        nodeId: string,
        versionId: string,
        created: { parentId: string; metadataVersion: number },
    ): Promise<{ removed: 'deleted' | 'trashed' }>;
    /*
     * `whileCurrent`: only while that version is the file's current one (409 `stale` otherwise), on
     * its own route (`/versions/:id/beneath/:currentId`), which a server from before answers 404.
     */
    discardVersion(
        workspaceId: string,
        versionId: string,
        whileCurrent?: string,
    ): Promise<{ discarded: boolean }>;
    share(
        workspaceId: string,
        nodeId: string,
        input: {
            granteeUserId: string;
            role: ShareRole;
            keyEpoch: number;
            /* The item as its maker saw it: refused (409 stale) once it has another change number. */
            changeSeq?: number;
            shareEnvelope: string;
            /* In a family folder, the record its maker signed. */
            record?: ShareRecordView;
        },
    ): Promise<{ share: ShareView; changeSeq?: number }>;
    /*
     * The same share, for one version of a file (a cleaned photo): refused (409 stale) unless that
     * version is the file's current and only readable one. Its own route, so a server from before
     * answers 404 and grants nothing.
     */
    shareVersion(
        workspaceId: string,
        nodeId: string,
        versionId: string,
        input: {
            granteeUserId: string;
            role: ShareRole;
            keyEpoch: number;
            /* The item as its maker saw it: refused (409 stale) once it has another change number. */
            changeSeq?: number;
            shareEnvelope: string;
            /* In a family folder, the record its maker signed. */
            record?: ShareRecordView;
        },
    ): Promise<{ share: ShareView; changeSeq?: number }>;
    nodeShares(workspaceId: string, nodeId: string): Promise<{ shares: ShareView[] }>;
    /* Replaces a live share's envelope at the current epoch; 409 `stale` for one the two people's keys no longer ask for, or an older suite's. */
    resealShare(
        workspaceId: string,
        shareId: string,
        input: { keyEpoch: number; shareEnvelope: string },
    ): Promise<{ resealed: true; changeSeq?: number }>;
    revokeShare(workspaceId: string, shareId: string): Promise<{ revoked: boolean }>;
    sharedWithMe(): Promise<{ shares: SharedWithMeView[] }>;
    createLink(
        workspaceId: string,
        nodeId: string,
        input: {
            linkId: string;
            linkIdSeed: string;
            token: string;
            keyEpoch: number;
            /* As a share's. */
            changeSeq?: number;
            linkEnvelope: string;
            linkSalt: string;
            secretEnvelope: string;
            hasPassword: boolean;
            expiresAt: string | null;
            record?: ShareRecordView;
        },
    ): Promise<{ link: LinkView; changeSeq?: number | null }>;
    /* The same link, for one version of a file, as shareVersion. */
    createVersionLink(
        workspaceId: string,
        nodeId: string,
        versionId: string,
        input: {
            linkId: string;
            linkIdSeed: string;
            token: string;
            keyEpoch: number;
            /* As a share's. */
            changeSeq?: number;
            linkEnvelope: string;
            linkSalt: string;
            secretEnvelope: string;
            hasPassword: boolean;
            expiresAt: string | null;
            record?: ShareRecordView;
        },
    ): Promise<{ link: LinkView; changeSeq?: number | null }>;
    updateLink(
        workspaceId: string,
        linkId: string,
        input: {
            keyEpoch: number;
            seal?: {
                linkEnvelope: string;
                linkSalt: string;
                hasPassword: boolean;
                secretEnvelope?: string;
            };
            expiresAt?: string | null;
            noteEnvelope?: string | null;
        },
    ): Promise<{ link: LinkView; changeSeq?: number | null }>;
    /* Change feeds: the caller's workspace, and each share received (410 once it is revoked). */
    changes(workspaceId: string, since: number, limit?: number): Promise<ChangeFeed>;
    kept(workspaceId: string, ask: { after?: string; item?: string }): Promise<KeptPage>;
    /*
     * Whether these files are really here, each at the version this device knows, asked before a photo
     * is left out of a backup because a fingerprint matched, or once a month of photos it sent
     * (docs/photos-design.md 3.5). At most MAX_COPIES_CHECK, none twice. `within`: the folder others
     * can open that the photo is meant for. Left out, `placed` asks whether nobody else can open the
     * file, which only a member may ask. In a folder someone shared with this person, to edit, it has
     * to be named, and what isn't in it is `gone`. No answer, or an older server (501), is a no.
     */
    checkCopies(
        workspaceId: string,
        input: { within?: string; items: { id: string; versionId: string }[] },
    ): Promise<{ results: CopyCheck[] }>;
    /*
     * Which of these files this person may not move out of the drive, at most MAX_MOVE_OUT_CHECK. Only a hint,
     * asked before any is read: no answer, or an older server (404), is a yes, and begin decides.
     */
    checkMoveOut(workspaceId: string, nodeIds: string[]): Promise<{ stays: string[] }>;
    confirmKept(
        workspaceId: string,
        items: KeptConfirmation[],
    ): Promise<{ results: KeptConfirmResult[] }>;
    /* A page of what members' batches replaced, or named items of it. */
    replaced(
        workspaceId: string,
        ask: { after?: string } | { items: string[] },
    ): Promise<ReplacedPage>;
    confirmReplaced(
        workspaceId: string,
        items: { id: string; changeSeq: number }[],
    ): Promise<{ results: ReplacedConfirmResult[] }>;
    /* Sealed workspace documents, replaced whole; a write names the version it saw (0 for none) and is refused stale. */
    document(workspaceId: string, kind: string): Promise<{ document: DocumentView | null }>;
    putDocument(
        workspaceId: string,
        kind: string,
        /* `keyVersion`: the area key version it was sealed under, which a family folder checks. */
        input: { version: number; envelope: string; keyVersion?: number },
    ): Promise<{ document: DocumentView }>;
    shareChanges(shareId: string, cursor?: string): Promise<ShareChangeFeed>;
    /* Rotation: start (or learn of the one running), fetch a batch of work, apply it. */
    /*
     * `frozen`: this device opened that frozen item, which is the change's work then. `repair`: to put back
     * what a key change replaced. Both a holder's alone (StartRotationInput in packages/db/src/rotations.ts).
     */
    startRotation(
        workspaceId: string,
        nodeId: string,
        options?: { frozen?: boolean; repair?: boolean },
    ): Promise<{ rotation: RotationView }>;
    /* The lattice halves by these ids, up to MAX_HALVES_ASKED: one it hasn't got is left out. */
    signatureHalves(
        workspaceId: string,
        ids: string[],
        signal?: AbortSignal,
    ): Promise<SignatureHalves>;
    /* Whom these records name, up to MAX_WRITER_RECORDS of both kinds together. */
    writers(
        workspaceId: string,
        records: { nodeIds: string[]; versionIds: string[] },
        signal?: AbortSignal,
    ): Promise<RecordWriters>;
    /* A family folder's items whose share or link ended and that still need new keys. */
    rekeysDue(workspaceId: string): Promise<{ nodes: { nodeId: string }[] }>;
    /* Every live share (to whom) and link (its end date) in a workspace, by item. */
    workspaceGrants(workspaceId: string): Promise<WorkspaceGrants>;
    rotationWork(workspaceId: string, nodeId: string, after?: string | null): Promise<RotationWork>;
    rotateNodes(
        workspaceId: string,
        nodeId: string,
        nodes: RotateNodeWire[],
        /* Of what an account on version 3 keys signs: every signature of it in `nodes`. */
        halves?: SignatureHalves,
    ): Promise<{ results: { id: string; status: RotateOutcome }[] }>;
    /* Sets aside items of the running change that nothing opens, each at its change number as it was looked at. */
    freezeNodes(
        workspaceId: string,
        nodeId: string,
        nodes: { id: string; changeSeq: number }[],
    ): Promise<{ results: { id: string; status: FreezeOutcome; changeSeq?: number }[] }>;
    /*
     * Items of the running change in the shape of its work, whether or not they are work (up to 200).
     * One that isn't in the change, or is frozen, is left out.
     */
    rotationItems(
        workspaceId: string,
        nodeId: string,
        items: string[],
    ): Promise<{ nodes: RotationWorkNode[] }>;
    lookAt(workspaceId: string, ask: { items: string[]; had: HadPath[] }): Promise<LookPage>;
    nodeLinks(workspaceId: string, nodeId: string): Promise<{ links: LinkView[] }>;
    revokeLink(workspaceId: string, linkId: string): Promise<{ revoked: boolean }>;
    /* Links that let people add files to a folder (AddLinkView), where `capabilities` says `addLinks`. */
    createAddLink(
        workspaceId: string,
        nodeId: string,
        input: AddLinkInput,
    ): Promise<{ link: AddLinkView }>;
    addLinks(workspaceId: string, nodeId: string): Promise<AddLinksView>;
    /* Every one of a drive, for keeping its document. */
    driveAddLinks(workspaceId: string): Promise<DriveAddLinksView>;
    /*
     * A manager's: this live link has no entry in the folder's document, read at `documentVersion`, and whoever
     * made it is in the family no more. It takes nothing from then on. `stale` where either has changed.
     */
    loseAddLink(
        workspaceId: string,
        linkId: string,
        documentVersion: number,
    ): Promise<{ link: AddLinkView }>;
    /*
     * A manager's: a link whose maker has gone goes on as it is. `since`: the choice they were shown
     * (AddLinkView); `stale` where that is another or answered by now.
     */
    keepAddLink(workspaceId: string, linkId: string, since: string): Promise<{ link: AddLinkView }>;
    /* Every one the caller made that is live, with its folder to name it. */
    myAddLinks(): Promise<{ links: (AddLinkView & { node: NodeView })[] }>;
    updateAddLink(
        workspaceId: string,
        linkId: string,
        input: AddLinkChange,
    ): Promise<{ link: AddLinkView }>;
    /*
     * `since`: the choice the link was shown with (AddLinkView), null for none. `stale` where it waits for another
     * by now, or for none any more: whoever asked is shown it as it is.
     */
    stopAddLink(
        workspaceId: string,
        linkId: string,
        since: string | null,
    ): Promise<{ revoked: boolean }>;
    /*
     * Turns it off too, if it is on, with `since` as there. Cut off part way, asking again goes on.
     * `waitingUntil` is AddLinksView's.
     */
    undoAddLink(
        workspaceId: string,
        linkId: string,
        waitingUntil: string | null,
        since: string | null,
    ): Promise<{ trashed: number; deleted: number }>;
    /* What waits for this account in every drive, and taking it in, up to MAX_UPLOAD_BATCH at once. */
    waitingFiles(after?: string, everyone?: boolean): Promise<WaitingFilesView>;
    /*
     * In every drive this account holds: the links with some on folders it may delete for good. `trash`: only what
     * emptying that drive's Trash takes, with the `upTo` the emptying is to have.
     */
    waitingCounts(trash?: {
        workspaceId: string;
        upTo?: string;
    }): Promise<{ links: WaitingLinkView[] }>;
    /*
     * `readBack`: in a family's folder what was sent stays until this or another device says that the file opens.
     * The files come last but for their halves: that is where `signing` looks for them.
     */
    takeIn(
        workspaceId: string,
        readBack: boolean,
        files: TakeInInput[],
        halves?: SignatureHalves,
    ): Promise<{ results: (TakenInView | Unanswered)[] }>;
    /* They were read back and open, so what was sent goes. How many there still were. */
    closeTaken(workspaceId: string, files: ClosedInput[]): Promise<{ closed: number }>;
    deleteWaiting(workspaceId: string, linkId: string, id: string): Promise<{ deleted: boolean }>;
    /* Everything the caller shares out, by account and by link, with the nodes to name them. */
    sharedByMe(): Promise<{
        shares: (ShareView & { node: NodeView; granteeIdentity: ServedIdentity })[];
        links: (LinkView & { node: NodeView })[];
    }>;
    /* Who a report is sealed to, and filing one; neither needs a session. */
    reportOperators(): Promise<{ operators: ReportOperator[] }>;
    report(input: ReportInput): Promise<{ report: { id: string }; duplicate: boolean }>;
}

/* ------------------------------------------------------------------------- */
/* Reports                                                                    */
/* ------------------------------------------------------------------------- */

export const REPORT_CATEGORIES = [
    'csam',
    'terrorism',
    'ncii',
    'malware',
    'copyright',
    'harassment',
    'other',
] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];
export type ReportStatus = 'open' | 'dismissed' | 'removed' | 'filed';

/* An operator as the server serves them, for the reporter's device to seal to and check. */
export type ReportOperator = ServedIdentity & { userId: string };

export type ReportInput = {
    id: string;
    /* Derived in the reported item's workspace. */
    reportIdSeed: string;
    workspaceId: string;
    nodeId: string;
    keyEpoch: number;
    category: ReportCategory;
    reason: string;
    /* How the reporter can see the node: a link's token, or the share behind their session. */
    via: { link: string } | { share: true };
    reporterEmail: string | null;
    keys: { operatorUserId: string; keyEnvelope: string }[];
};

export type ReportView = {
    id: string;
    workspaceId: string;
    /* Null, with the epoch, for the page of a link that lets people add files: it has no item. */
    nodeId: string | null;
    nodeKind: 'folder' | 'file' | 'page';
    keyEpoch: number | null;
    /* How the reporter could see it: in their own Drive, if neither. Null when a release cleared that. */
    via: 'link' | 'share' | 'drive' | null;
    category: ReportCategory;
    /* The reporter's own words; null once released, when it is cleared with who reported it. */
    reason: string | null;
    reporter: { userId: string | null; email: string | null };
    uploader: { userId: string | null; email: string | null; suspended: boolean };
    status: ReportStatus;
    heldAt: string | null;
    /* Closed without a hold: its keys are gone and it can no longer be opened, held or reopened. */
    releasedAt: string | null;
    evidenceStatus: 'pending' | 'copied' | 'skipped' | 'failed' | 'purged';
    itemCount: number;
    itemsTruncated: boolean;
    filedWith: string | null;
    filedReference: string | null;
    resolvedAt: string | null;
    createdAt: string;
    updatedAt: string;
};

/*
 * An item of a report's snapshot that isn't as every other: one that came through a link people can
 * add to, so that nobody knows who sent it, or one an operator removed. `changedSince`: somebody has
 * renamed, moved or shared it since it came, or shared a folder it is in.
 */
export type ReportItemMark = {
    nodeId: string;
    fromLink: boolean;
    changedSince: boolean;
    removed: boolean;
};

export type ReportEventView = {
    id: string;
    actorUserId: string | null;
    action: string;
    note: string | null;
    createdAt: string;
};

export type ReportResolution =
    | { status: 'dismissed'; hold: boolean }
    /*
     * Which items: the reported one, or some in it. `peoples` and `latest` are what the operator was
     * told of (`removal`); refused when something came or changed since.
     */
    | { status: 'removed'; hold: boolean; nodeIds: string[]; peoples: number; latest: number }
    /* For a page, and only there: its link is turned off, and nothing else. */
    | { status: 'link-ended'; hold: boolean }
    | { status: 'filed'; filedWith: string; filedReference: string | null };

/*
 * The operator's surface: reads answered from the report's snapshot, so they
 * work after the owner has purged the tree, and the node key sealed to this
 * operator, opened on their device under their own identity.
 */
export interface ReportApi {
    list(filter: {
        status?: ReportStatus | 'all' | 'held';
        category?: ReportCategory;
    }): Promise<{ reports: ReportView[]; counts: { open: number; held: number; total: number } }>;
    get(
        reportId: string,
    ): Promise<{ report: ReportView; events: ReportEventView[]; items: ReportItemMark[] }>;
    /*
     * What would go with these: how many items people put there, how many the report doesn't show
     * (files sent there that wait among them), and the newest change in them, to hand back.
     */
    removal(
        reportId: string,
        nodeIds: string[],
    ): Promise<{ peoples: number; unseen: number; latest: number }>;
    /* An item, or a page: then its link and its sealed title. */
    open(reportId: string): Promise<{
        report: ReportView;
        node: NodeView | null;
        page: { linkId: string; title: string } | null;
        keyEnvelope: string | null;
    }>;
    children(reportId: string, parentId: string): Promise<Listing>;
    downloadUrl(
        reportId: string,
        versionId: string,
        /* With the list of its hashes, which only a file in suite 4 has (AddressView); with several likewise. */
        hashes?: boolean,
    ): Promise<FileAddressView>;
    downloadUrls(reportId: string, versionIds: string[], hashes?: boolean): Promise<AddressViews>;
    thumbnailUrls(reportId: string, versionIds: string[]): Promise<AddressViews>;
    resolve(reportId: string, resolution: ReportResolution): Promise<{ report: ReportView }>;
    hold(reportId: string, held: boolean): Promise<{ report: ReportView }>;
    reopen(reportId: string): Promise<{ report: ReportView }>;
    suspendUploader(reportId: string, suspended: boolean): Promise<{ report: ReportView }>;
    note(reportId: string, note: string): Promise<{ event: ReportEventView }>;
    /* Asks the worker, which alone holds the evidence store's credentials, for URLs to the copies. */
    requestEvidence(reportId: string): Promise<{ request: EvidenceRequestView }>;
    evidenceRequest(reportId: string, requestId: string): Promise<{ request: EvidenceRequestView }>;
    /* Puts a packet download on the record. */
    recordPacket(reportId: string): Promise<{ event: ReportEventView }>;
    /* Who can open the report today, and sealing it to operators promoted since it was filed. */
    keyHolders(reportId: string): Promise<{ operators: (ReportOperator & { sealed: boolean })[] }>;
    reseal(
        reportId: string,
        keys: { operatorUserId: string; keyEnvelope: string }[],
    ): Promise<{ added: number }>;
}

export type EvidenceRequestView = {
    id: string;
    status: 'pending' | 'ready' | 'failed';
    /* By version id, once ready. */
    urls: Record<string, string> | null;
    urlExpiresAt: string | null;
    error: string | null;
    createdAt: string;
};

/*
 * The document an answer holds: null when the server says there is none yet. An answer without the
 * field (a body cut short, an empty one) says nothing, and is never taken for that.
 */
export function servedDocument<T>(answer: { document: T | null } | null | undefined): T | null {
    const document = answer?.document;
    if (document === undefined) throw new Error('The server’s answer was incomplete. Try again.');
    return document;
}
