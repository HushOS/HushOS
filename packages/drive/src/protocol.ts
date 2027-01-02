/*
 * Constants shared by the server, the browser client and native clients. Anything
 * a client could hardcode is also reported by `GET /api/drive/capabilities`, so a
 * client built against one release can notice when the server moved.
 */
export {
    CHUNK_SIZE,
    CHUNK_TAG_BYTES,
    CONTENT_SUITE,
    LEGACY_CONTENT_SUITE,
    READABLE_CONTENT_SUITES,
    DRIVE_ENVELOPE_SUITE,
    KEY_ENVELOPE_BYTES,
    VERSION_ENVELOPE_BYTES,
    THUMBNAIL_MAX_BYTES,
    NAME_MAX_CODE_POINTS,
    nameKey,
    DOCUMENT_ENVELOPE_MAX_BYTES,
    DOCUMENT_MAX_BYTES,
    METADATA_MAX_BYTES,
} from '@hushos/crypto/drive';
export { LINK_KDF_VERSION, LINK_PASSWORD_MIN_LENGTH } from '@hushos/crypto/links';
import { DOCUMENT_ENVELOPE_MAX_BYTES } from '@hushos/crypto/drive';
import { SIZES } from '@hushos/crypto/sizes';

/*
 * What one workspace may keep in sealed documents (docs/drive-design.md,
 * "Sealed workspace documents"), personal or group area alike: at most 8
 * kinds, and stored envelopes of at most two documents at the largest size
 * (2 MiB and 80 bytes) between them. Clients write two kinds today, the tags
 * registry and, in a family folder, its list of shares (docs/family-sharing-design.md 3),
 * so this is room to grow, not a squeeze. The bound matters in
 * a group area: every rotation of the area carries all its documents again,
 * re-sealed, in the roster call, so whatever members may store here is what a
 * roster body must make room for (docs/groups-server.md 4, "Body caps"), ten
 * areas over.
 */
export const WORKSPACE_DOCUMENT_KINDS = 8;
/*
 * The document kinds the server stores: what shipped clients write, and
 * nothing else, so no member can plant a kind other clients do not know (a
 * group area's rotation must carry every kind the area holds). Widen this when
 * a client ships a new kind, before that client is released; never narrow it
 * while any workspace holds the kind. The limits above stay as the backstop.
 */
export const DOCUMENT_KINDS: readonly string[] = ['tags', 'family-shares'];
/*
 * Kinds kept only in someone's own drive, never in a family folder, where every key change would
 * have to carry them and any member could read or replace them. `backup`: which of the person's
 * devices back photos up, to which folders, and whom they agreed may see them
 * (docs/photos-design.md 3.3). No client writes it yet.
 */
export const PERSONAL_DOCUMENT_KINDS: readonly string[] = ['backup'];
/*
 * Kinds kept only in a family's folder. `add-links`: what opens the files sent through its links for adding
 * files (docs/editable-links-design.md 19). Written only while a server has those links on
 * (DRIVE_ADD_LINKS_ENABLED), since an app from before them can't carry it through a key change; a key change
 * brings it whenever the folder has one, so turning them off again stops none.
 */
export const FAMILY_DOCUMENT_KINDS: readonly string[] = ['add-links'];
export const WORKSPACE_DOCUMENT_BYTES = 2 * DOCUMENT_ENVELOPE_MAX_BYTES;

/*
 * 2: the thumbnail is a trailer of the object and the version envelope carries the sizes.
 * 3: objects are padded to a Padmé bucket (content suite 3), and every metadata and
 *    content-key envelope carries its writer's signature.
 */
export const DRIVE_PROTOCOL_VERSION = 3;
export const MAX_DEPTH = 64;
export const ANCESTOR_WALK_CAP = 128;
export const TOMBSTONE_DAYS = 90;
export const TRASH_RETENTION_DAYS = 30;
/* How long the row of a deleted version stays, of a file that keeps more than one. */
export const EMPTIED_VERSION_DAYS = 90;
/*
 * How long an upload has. Each time its sender asks for more part addresses it has these hours again,
 * up to UPLOAD_MOST_HOURS after it began. The store drops an unfinished upload 8 days after it began
 * (scripts/garage-init.ts), a day later than that: the parts must not go while we call it open.
 */
export const UPLOAD_TTL_HOURS = 24;
export const UPLOAD_MOST_HOURS = 7 * 24;
export const PART_URL_TTL_SECONDS = 60 * 60;
/*
 * The same for uploads begun in a batch, which a phone's system sends when it likes, in several lots.
 */
export const QUEUED_UPLOAD_TTL_HOURS = 60;
export const QUEUED_PART_URL_TTL_SECONDS = 12 * 60 * 60;
export const DOWNLOAD_URL_TTL_SECONDS = 60 * 60;
export const SHARE_URL_TTL_SECONDS = 15 * 60;
export const LISTING_PAGE_SIZE = 500;
export const MAX_PART_URLS_PER_REQUEST = 64;
/* The most parts one object may have, at every store (R2 and S3 say so). */
export const MAX_PARTS = 10_000;
export const MAX_FOLDER_BATCH = 64;
/*
 * The most items one trash-batch or restore-batch request names. The server
 * walks each one under the workspace's lock, which every other write there
 * waits for, so this bounds how long a request holds it; a client chunks a
 * larger selection.
 */
export const MAX_TRASH_BATCH = 200;
/* Batch trash and restore requests one account may make a minute, both together. */
export const TRASH_BATCHES_PER_MINUTE = 60;
/*
 * The most uploads one begin, complete or attach batch names, and how many of each an account makes a
 * minute. `MAX_BATCH_PARTS`: over all of a complete batch, as many as one file may have.
 * `BATCH_PART_URLS`: how many part addresses begin answers with for each file (32 MiB of it); a longer
 * one asks for the rest.
 */
export const MAX_UPLOAD_BATCH = 50;
export const UPLOAD_BATCHES_PER_MINUTE = 60;
export const MAX_BATCH_PARTS = MAX_PARTS;
export const BATCH_PART_URLS = 4;
/*
 * The most files one copies/check request asks about, and how many of them an account makes a
 * minute: a library of 50,000 photos is 250 requests.
 */
export const MAX_COPIES_CHECK = 200;
export const COPIES_CHECKS_PER_MINUTE = 120;
/* The same of move-out/check. */
export const MAX_MOVE_OUT_CHECK = 200;
export const MOVE_OUT_CHECKS_PER_MINUTE = 120;
/* The most lattice halves one signature-halves request asks for. */
export const MAX_HALVES_ASKED = 64;
/* The most records one writers or former-writers request asks about, and how many of each an account makes a minute. */
export const MAX_WRITER_RECORDS = 64;
export const WRITERS_PER_MINUTE = 120;
export const FORMER_WRITERS_PER_MINUTE = 120;
/* The most items one kept/confirm request names, for the same reason, and how many an account makes a minute. */
export const MAX_KEPT_CONFIRM = 200;
export const KEPT_CONFIRMS_PER_MINUTE = 60;
/* Pages of kept items one account reads a minute: 24,000 items. One page may weigh megabytes, so a device that asks in a loop is stopped. */
export const KEPT_READS_PER_MINUTE = 120;
/*
 * The most a rotation request's body may weigh as a client sends it. A work page is sent in parts
 * up to this size, each node whole: a page of widely shared files runs to megabytes (a hybrid share
 * is about 6 KB), and the server applies each node on its own, so nothing ties a page to one
 * request. A node heavier than this goes alone; the server's cap (body-caps.ts) takes the heaviest
 * node its schema allows.
 */
export const ROTATION_REQUEST_BYTES = 4 * 1024 * 1024;

/*
 * A share envelope is suite 4 (an ephemeral X25519 key, ML-KEM-768 and the
 * granter's hybrid signature, docs/identity-pq-design.md) or, where one of the two
 * people is on version 3 keys, suite 5 in the length their keys give it
 * (docs/identity-v3-design.md 3); nothing else is written or served. Suites 1, 2 and 3
 * no longer open on any client; their lengths are kept only so the server can tell an
 * outdated client to update rather than call its envelope malformed.
 */
export const SHARE_ENVELOPE_LENGTHS: readonly number[] = [
    SIZES.share[4],
    ...Object.values(SIZES.shareV5),
];
/* The longest of them, which every limit of a request makes room for. */
export const MAX_SHARE_ENVELOPE_BYTES = SIZES.shareV5['87-1024'];

/*
 * The most shares, and links, not yet ended on all the top folders of one family together: a
 * change to its member list that gives them new keys seals every one again in a single request
 * (rosterBodyLimit in @hushos/groups/protocol), so this bounds that request.
 */
export const MAX_TOP_SHARES = 1000;
export const MAX_TOP_LINKS = 1000;
/*
 * The links one delete for good may name with files that wait (WaitingTold), about 54 KB of JSON. No drive has more
 * (MAX_ADD_LINKS_PER_DRIVE). Several together may, where somebody leaves a family alone or deletes their account:
 * then nothing goes, and they are asked to delete the family's folders one by one first.
 */
export const MAX_WAITING_LINKS = 500;
export const RETIRED_SHARE_ENVELOPE_BYTES: readonly number[] = [
    SIZES.share[1],
    SIZES.share[2],
    SIZES.share[3],
];
export const THUMBNAIL_BATCH = 100;

/* The name a client shows for the root; never stored, the root's metadata names it. */
export const ROOT_NAME = 'Drive';
/* What people see for the top folder, wherever it is named: lists, paths, crumbs. */
export const ROOT_LABEL = 'My files';

export type Capabilities = {
    protocolVersion: number;
    /* Suites the server accepts uploads in; older ones it stores are still served. */
    contentSuites: number[];
    envelopeSuites: number[];
    chunkSize: number;
    maxFileBytes: string; // decimal string, bigint on both sides
    maxDepth: number;
    nameMaxCodePoints: number;
    tombstoneDays: number;
    trashRetentionDays: number;
    /* Whether the server serves groups (families) at all; absent from servers before 1c. */
    groups?: boolean;
    /* Accounts may take the larger keys, and sign files with them (docs/identity-v3-design.md 8). Absent while off. */
    identityV3?: true;
    /* Links that let people add files (docs/editable-links-design.md 3) are offered. Absent while off. */
    addLinks?: true;
    /* So are links that let people edit (sections 4 to 6). Absent while off. */
    editLinks?: true;
    /* The Photos page is offered (docs/photos-design.md). Absent while off. */
    photos?: true;
    /* Files keep more earlier versions, for a time that can be chosen (docs/version-history-design.md 1). Absent while off. */
    keepVersions?: true;
    /* An upload in suite 4 that begins now needs the MD5 of each part beside its hash. Absent where it doesn't. */
    partMd5?: true;
};

/* How long a drive may keep its earlier versions. */
export type VersionTime = '30 days' | '1 year' | '10 years';

/* Signatures over records written together that one request may bring: each takes the server a moment to check. */
export const MAX_SIGNATURE_BATCHES = 8;

/* An error a client can act on; the message is shown to the person as is. */
export type DriveErrorCode =
    | 'not-found'
    | 'conflict'
    | 'stale'
    | 'parent-trashed'
    | 'trashed'
    | 'cycle'
    | 'too-deep'
    | 'over-quota'
    | 'too-large'
    | 'unsupported'
    | 'invalid'
    | 'expired'
    | 'rotating'
    /*
     * A move, restore to the top folder or rename by someone other than the owner (or a family's
     * manager), of an item with as many of other people's waiting as may (KeptPage in api.ts).
     */
    | 'owner-first'
    /* In something set aside as a key change went by, or that itself (NodeView `frozen`). */
    | 'frozen'
    | 'forbidden'
    /*
     * A family manager paused this person's changes for now (a hold): writes are refused until it
     * lifts, membership and access unchanged. Not `forbidden`: nothing has ended. To whoever has a
     * link: it takes nothing for now (423 of one for adding files, 403 of one for editing).
     */
    | 'held'
    /* A workspace document write would pass WORKSPACE_DOCUMENT_KINDS or WORKSPACE_DOCUMENT_BYTES. */
    | 'document-limit'
    /*
     * A family folder's document sealed under a key version other than the folder's current one
     * (a device that has not caught up with a key change): it syncs the family and seals again.
     */
    | 'key-changed'
    /* A write's signature did not verify against the writer's current signing key. */
    | 'bad-signature'
    /*
     * A file in content suite 4, copied, restored or taken in by an account on version 2 keys, whose signature can't
     * name the file's bytes (400). Nothing was written: the app moves the account to version 3 keys and asks again.
     */
    | 'needs-identity-v3'
    /*
     * An upload in content suite 4, whose parts' hashes are written down before their addresses are given (all 409).
     * `hash-changed`: `data.parts` have another hash already, so the file starts over with a new key and nonce.
     * `signature-due`: these are the last hashes, or it is being completed, and the version isn't signed.
     * `parts-due`: signed or completed too early; `data.parts` are the first of the `data.count` still missing.
     * `needs-md5`: a part came without its MD5, and the store checks this upload's parts by that: the same again with it.
     * `start-over`: the store has lost what was sent, and the upload is let go of: the file is sent as a new upload,
     * with a new key and nonce.
     */
    | 'hash-changed'
    | 'signature-due'
    | 'parts-due'
    | 'needs-md5'
    | 'start-over'
    /* A share or link made or changed in a family folder, where sharing is not offered. */
    | 'family-sharing'
    /* A move out of a company's area its policy doesn't allow (docs/families-shared-pool.md 6.4). */
    | 'policy'
    /*
     * More or other people can open the folder than the person said yes to (409): an upload of a batch,
     * as it begins or as it would be published. `data.audience` is who can, now.
     */
    | 'audience-changed'
    /* A new share or link on an item that has as many as it can carry (MAX_SHARES_PER_NODE, MAX_LINKS_PER_NODE). */
    | 'too-many-shares'
    | 'too-many-links'
    /*
     * The share or link to end has ended already (404), said only to someone who may end it: an
     * earlier try whose answer was lost. Never a folder they can't open or an unknown id, which
     * stay `not-found`.
     */
    | 'ended'
    /* A link that lets people edit, on a family folder's top. */
    | 'top-folder'
    /*
     * A family folder is owed new keys, since somebody left or was removed: a link there gets no new
     * password or address until it has them.
     */
    | 'folder-owed-keys'
    /*
     * A view link can't start to edit at an address somebody took with them (LinkChoiceView, in `choice`); or a
     * link for adding files can't be kept, since its files would open for nobody.
     */
    | 'choice-owed'
    | 'link-changed'
    /*
     * More files wait in what was to be deleted for good than its person was told of (409, WaitingNow), from every
     * route that deletes such a folder, a family or an account. Nothing was deleted: they are asked again.
     */
    | 'files-waiting';

/* ------------------------------------------------------------------------- */
/* The client header                                                          */
/* ------------------------------------------------------------------------- */

/*
 * Every request to Drive carries `HushOS-Client: <name>/<version>`, and the
 * server refuses a client below the operator's configured minimum for that
 * name with 426 and a message that names the fix. A native client cannot be
 * redeployed, so this is how an old CLI or file provider learns it must update
 * instead of failing on a shape it no longer understands. Pure functions; the
 * API layer turns a refusal into the response.
 *
 * The version is the HushOS product version (`web/1.0.0`, `ios/1.0.0`), the
 * same for the server, the web app and both phone apps. Clients built before
 * product versioning sent their Drive protocol number instead (`ios/3`); they
 * still parse, and count as older than every product version minimum. Minimums
 * written before 1.0.0 (`web/3`) still hold those old clients to them.
 */

export const CLIENT_HEADER = 'HushOS-Client';
/*
 * How a link visitor names the link to the API: the token in this header, so it
 * never sits in a path that reverse proxies write to their access logs.
 */
export const LINK_TOKEN_HEADER = 'x-link-token';

export type ClientIdentity = { name: string; version: string };

const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const VERSION = /^[0-9]+(\.[0-9]+){0,3}$/;

/* "web/1.2" -> { name, version }; anything else is null. */
export function parseClientHeader(value: string | null | undefined): ClientIdentity | null {
    if (!value) return null;
    const slash = value.indexOf('/');
    if (slash <= 0) return null;
    const name = value.slice(0, slash).trim().toLowerCase();
    const version = value.slice(slash + 1).trim();
    if (!NAME.test(name) || !VERSION.test(version)) return null;
    return { name, version };
}

/* Dotted numeric versions, segment by segment; "1.10" is newer than "1.9". */
export function compareVersions(a: string, b: string) {
    const left = a.split('.').map(Number);
    const right = b.split('.').map(Number);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const diff = (left[i] ?? 0) - (right[i] ?? 0);
        if (diff !== 0) return diff < 0 ? -1 : 1;
    }
    return 0;
}

/* A product version as clients send it: major.minor.patch, no leading zeros. */
const PRODUCT_VERSION = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;

export function isProductVersion(version: string) {
    return PRODUCT_VERSION.test(version);
}

/*
 * The oldest client release that will understand the protocol changes now
 * being built. Nothing refuses older clients yet: a change that needs it sets
 * this as the minimum for its route or for the operator's defaults.
 */
export const UPCOMING_PROTOCOL_MINIMUM = '1.0.0';

/*
 * Whether a client is at least `minimum`. Two kinds of minimum:
 *
 * - A product version (`1.0.0`): the client must send a product version at
 *   least that high. One that sent anything else (a pre-1.0 protocol number
 *   such as "3") is older than every product version: "3" must not pass for
 *   newer than "1.0.0".
 * - Anything else (`3`): a floor from before 1.0.0, when clients sent their
 *   Drive protocol number. Pre-1.0 clients are compared with it as they always
 *   were; a client sending a product version is past every such floor.
 */
export function meetsMinimum(client: ClientIdentity, minimum: string) {
    if (isProductVersion(minimum))
        return isProductVersion(client.version) && compareVersions(client.version, minimum) >= 0;
    return isProductVersion(client.version) || compareVersions(client.version, minimum) >= 0;
}

/* The client names whose minimum is a pre-1.0 protocol floor, for a deprecation warning. */
export function legacyMinimums(minimums: ReadonlyMap<string, string>) {
    return [...minimums].filter(([, minimum]) => !isProductVersion(minimum)).map(([name]) => name);
}

/* "web/1.0.0,ios/1.0.0" (or the older "web/3") -> Map; the env schema has already checked the shape. */
export function parseMinimums(value: string | null | undefined) {
    const minimums = new Map<string, string>();
    for (const pair of (value ?? '').split(',')) {
        const parsed = parseClientHeader(pair);
        if (parsed) minimums.set(parsed.name, parsed.version);
    }
    return minimums;
}

export const UPDATE_WORDS = 'Update HushOS to keep using it.';
/*
 * The phones say these in their own words for files and families, but 1.16.0 and older show the
 * server's at sign-in, as they come. No version after 1.16.0 installs on Android 10, and a request
 * doesn't say which Android it is from.
 */
const ANDROID_UPDATE_WORDS = `${UPDATE_WORDS} On Android 10, use HushOS in your browser instead.`;

export type ClientCheck =
    | { ok: true; client: ClientIdentity }
    | { ok: false; status: 400 | 426; message: string };

/*
 * What to do with one request. A missing or malformed header is a client bug
 * (400); a version below the minimum is a client that must update (426). A
 * client name with no configured minimum is served whatever its version.
 */
export function checkClient(
    header: string | null | undefined,
    minimums: ReadonlyMap<string, string>,
): ClientCheck {
    const client = parseClientHeader(header);
    if (!client)
        return {
            ok: false,
            status: 400,
            message: `Send a ${CLIENT_HEADER} header of the form name/version.`,
        };
    const minimum = minimums.get(client.name);
    if (minimum !== undefined && !meetsMinimum(client, minimum))
        return {
            ok: false,
            status: 426,
            message:
                client.name === 'web'
                    ? 'Reload the page to update HushOS.'
                    : client.name === 'android'
                      ? ANDROID_UPDATE_WORDS
                      : UPDATE_WORDS,
        };
    return { ok: true, client };
}
