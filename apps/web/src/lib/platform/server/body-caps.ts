import { readCapped } from '@/lib/platform/server/read-capped';

/*
 * Every write to the API outside /api/auth (its own caps, in api.server.ts) and /api/groups and
 * /api/invitations (lib/groups/group-requests.ts) is read whole under a cap at the edge, before anything
 * parses it: Elysia parses and validates a body before any sign-in check runs, so without this an
 * anonymous client could make the server buffer whatever it sends (Bun's default is 128 MiB).
 *
 * Each cap sits well above the largest body a client sends, worked out from the route's schema
 * and from what the web, iOS and Android clients batch.
 */
const KiB = 1024;
const MiB = 1024 * KiB;

/* Every other body: the largest is about 15 KB (an affiliate's notes, every character escaped). */
export const DEFAULT_BODY_BYTES = 64 * KiB;

/*
 * MAX_TRASH_BATCH ids are about 7.8 KB of JSON (`{"nodeIds":[...]}`, 39 bytes an id). A purge has the default: with
 * MAX_WAITING_LINKS links (107 bytes each) it is about 62 KB, and a clean-up's, with what it made of each, 51 KB.
 */
export const TRASH_BATCH_BODY_BYTES = 56 * KiB;

/*
 * A rotation request: clients send a work page in parts of at most 4 MiB (ROTATION_REQUEST_BYTES
 * in @hushos/drive/protocol), each node whole, so the cap must take the heaviest single node the
 * route's schema allows, about 18.8 MiB: a thousand hybrid shares in the longest form, each in a
 * family folder with the walker's previous envelope beside it, and the lattice halves of the node's signatures.
 * heaviest-body.test.ts holds the two together. Read only for a signed-in account, rate limited (`signedIn` below).
 */
export const ROTATION_BODY_BYTES = 20 * MiB;

/*
 * Every part of a file sent through a link that lets people add files, listed by a visitor with no
 * session: 10,000 parts at most, each with the longest ETag the schema takes, about 2.9 MB. An S3
 * store's are 32 to 45 characters, but nothing holds every store to that.
 */
export const SENT_FILE_BODY_BYTES = 3 * MiB;

type Cap = {
    method: string;
    path: RegExp;
    bytes: number;
    signedInFirst?: boolean;
    /* Its routes are there only while this is on (add-links.server.ts, edit-links.server.ts, restore-versions.server.ts). */
    only?: 'addLinks' | 'editLinks' | 'pastKeys';
};

/* One key envelope per operator, up to 500, to version 3 keys all of them: about 1.2 MiB. */
const REPORT_KEYS_BODY_BYTES = 1.5 * MiB;

/* The routes whose bodies run past the default, each with why. Paths without /api; first match wins. */
export const BODY_CAPS: readonly Cap[] = [
    {
        method: 'POST',
        path: /^\/drive\/workspaces\/[^/]+\/(trash|restore)-batch$/,
        bytes: TRASH_BATCH_BODY_BYTES,
    },
    // 64 folders of a folder upload, about 1.2 KB each; the schema allows about 404 KB.
    { method: 'POST', path: /^\/drive\/folders$/, bytes: 512 * KiB, signedInFirst: true },
    // A few KB in practice. Filing a report needs no session (a link holder may), so its cap stays open to anyone.
    { method: 'POST', path: /^\/drive\/reports$/, bytes: REPORT_KEYS_BODY_BYTES },
    {
        method: 'POST',
        path: /^\/drive\/add-links\/reports$/,
        bytes: REPORT_KEYS_BODY_BYTES,
        only: 'addLinks',
    },
    {
        method: 'POST',
        path: /^\/admin\/reports\/[^/]+\/keys$/,
        bytes: REPORT_KEYS_BODY_BYTES,
        signedInFirst: true,
    },
    // Every part of an upload in one call: 10,000 parts' ETags, about 670 KB for an 80 GiB file.
    {
        method: 'POST',
        path: /^\/drive\/uploads\/[^/]+\/complete$/,
        bytes: 2 * MiB,
        signedInFirst: true,
    },
    {
        method: 'POST',
        path: /^\/drive\/add-links\/files\/[^/]+\/complete$/,
        bytes: SENT_FILE_BODY_BYTES,
        only: 'addLinks',
    },
    // 50 files taken in: about 6.7 KB each at the most, as they are in a backup's batch.
    {
        method: 'POST',
        path: /^\/drive\/add-links\/waiting\/take-in$/,
        bytes: 512 * KiB,
        signedInFirst: true,
        only: 'addLinks',
    },
    // 50 files of a backup: about 6.6 KB each at the most, 330 KB in all; new keys for 50, the same.
    {
        method: 'POST',
        path: /^\/drive\/uploads\/(begin|attach)-batch$/,
        bytes: 512 * KiB,
        signedInFirst: true,
    },
    // 200 files to restore a version of, about 0.7 KB each, and the halves of their signatures (halvesSchema).
    {
        method: 'POST',
        path: /^\/drive\/workspaces\/[^/]+\/versions\/restore$/,
        bytes: 384 * KiB,
        signedInFirst: true,
        only: 'pastKeys',
    },
    // 10,000 parts' ETags over 50 files, as for one, and 50 name records of 5.7 KB.
    {
        method: 'POST',
        path: /^\/drive\/uploads\/complete-batch$/,
        bytes: 2 * MiB,
        signedInFirst: true,
    },
    // A sealed workspace document may be up to 1 MiB of plaintext: 1.33 MiB in Base64url.
    {
        method: 'PUT',
        path: /^\/drive\/workspaces\/[^/]+\/documents\/[^/]+$/,
        bytes: 1.5 * MiB,
        signedInFirst: true,
    },
    // A link for adding files, about 5 KB, with a family folder's sealed document with it in it.
    {
        method: 'POST',
        path: /^\/drive\/nodes\/[^/]+\/add-links$/,
        bytes: 1.5 * MiB,
        signedInFirst: true,
        only: 'addLinks',
    },
    // One generation of an edit link, about 30 KB, with a family folder's sealed list as it is after it.
    {
        method: 'POST',
        path: /^\/drive\/(nodes\/[^/]+\/edit-links|edit-links\/[^/]+\/(generation|view))$/,
        bytes: 1.5 * MiB,
        signedInFirst: true,
        only: 'editLinks',
    },
    // A part of a rotation work page: up to 4 MiB, or one node heavier than that.
    {
        method: 'POST',
        path: /^\/drive\/nodes\/[^/]+\/rotation\/nodes$/,
        bytes: ROTATION_BODY_BYTES,
        signedInFirst: true,
    },
];

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/*
 * Those of a server with `on`: a request for a route of something it has off gets what any route it doesn't
 * have gets, not a word about signing in.
 */
export const bodyCaps = (on: Record<NonNullable<Cap['only']>, boolean>) =>
    BODY_CAPS.filter(({ only }) => !only || on[only]);

/* The cap for a request, by method and path (with or without /api, trailing slashes ignored). */
export function bodyCap(method: string, pathname: string, caps = BODY_CAPS): Cap {
    const path = pathname.replace(/^\/api(?=\/)/, '').replace(/\/+$/, '') || '/';
    return (
        caps.find((cap) => cap.method === method && cap.path.test(path)) ?? {
            method,
            path: /.*/,
            bytes: DEFAULT_BODY_BYTES,
        }
    );
}

const tooLarge = () =>
    Response.json({ message: 'Request is too large.', code: 'too-large' }, { status: 413 });

/*
 * For a write: the request again, its body read under its route's cap; a 413 when the body runs
 * past it (refused before reading when Content-Length already says so); or, for a cap past the
 * default that is only for a signed-in account, whatever `signedIn` answers when it refuses (a 401
 * with no session, a 429 past its rate limit). A read goes on as it came.
 */
export async function boundBody(
    request: Request,
    signedIn: () => Promise<Response | null>,
    caps = BODY_CAPS,
): Promise<Request | Response> {
    if (SAFE_METHODS.has(request.method)) return request;
    const cap = bodyCap(request.method, new URL(request.url).pathname, caps);
    const declared = Number(request.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > cap.bytes) {
        await request.body?.cancel();
        return tooLarge();
    }
    if (cap.signedInFirst) {
        const refusal = await signedIn();
        if (refusal) {
            await request.body?.cancel();
            return refusal;
        }
    }
    const body = await readCapped(request, cap.bytes);
    if (!body) return tooLarge();
    return new Request(request.url, { method: request.method, headers: request.headers, body });
}
