import { base64urlLength, SIZES } from '@hushos/crypto/sizes';
import {
    MAX_TOP_LINKS,
    MAX_TOP_SHARES,
    MAX_SHARE_ENVELOPE_BYTES,
    WORKSPACE_DOCUMENT_BYTES,
    WORKSPACE_DOCUMENT_KINDS,
} from '@hushos/drive/protocol';
import { GROUP_AREA_LIMIT_MAX } from '@hushos/env/group-limits';

/*
 * The group routes' limits and answer codes (docs/groups-server.md 4), shared
 * by the server, the web wrapper that caps bodies before they are read, and
 * any client.
 */

/* Why a group route refused, as `code` on its error body. */
export type GroupErrorCode =
    | 'invalid'
    | 'succession-due'
    | 'left-due'
    | 'members-changed'
    | 'stale'
    /* The family's payer departs while a change to its plan holds the plan's claim: try again. */
    | 'busy'
    | 'seats'
    | 'organizer'
    | 'payer'
    | 'ends-lapsed'
    | 'no-plan'
    /* One family per account: the caller, or the person being let in, is in another family. */
    | 'in-family'
    /* The person being let in has more of their own files than the family's pool has free. */
    | 'pool-full'
    | 'last-holder'
    | 'unsupported'
    | 'forbidden'
    | 'email-mismatch'
    | 'not-member'
    | 'not-pending'
    | 'rotating'
    | 'held'
    | 'epoch-stale'
    | 'root-moved'
    | 'root-mid-rotation'
    | 'document-stale'
    | 'not-rotating'
    | 'area-moved'
    | 'no-seal'
    | 'area-limit'
    | 'group-limit'
    | 'grants-due'
    | 'exists'
    | 'already-member'
    | 'gone'
    /* The family's stand-in asked less than 30 days ago. */
    | 'takeover-wait'
    /* Taking over: the 30 days aren't over, or nothing runs. */
    | 'takeover-not-due'
    /* As Drive's code of that name (@hushos/drive/protocol). */
    | 'files-waiting'
    | 'too-large'
    | 'rate-limited'
    | 'unavailable';

export type GroupErrorStatus = 400 | 402 | 403 | 404 | 409 | 410 | 413 | 426 | 429 | 501 | 503;

/* Seals and grants one call may carry. */
export const MAX_SEALS_PER_CALL = 100;
export const MAX_GRANTS_PER_CALL = 256;
/* Rotations one roster may carry: a family's left-marking roster rotates every area. */
export const MAX_ROTATIONS_PER_CALL = 1024;
/* Roster pages: at most this many rosters, or about this many bytes of statements. */
export const ROSTER_PAGE = 200;
export const ROSTER_PAGE_BYTES = 8 * 1024 * 1024;
/* Identities per page of route 6. */
export const IDENTITY_PAGE = 100;
/* How long an invitation stays open. */
export const INVITATION_DAYS = 7;

/* Body caps, before anything is parsed (docs/groups-server.md 4, "Body caps"). */
export const SMALL_BODY_BYTES = 16 * 1024;
export const CREATE_BODY_BYTES = 96 * 1024;
/* The last one leaving names every link with files that wait (Drive's MAX_WAITING_LINKS): about 54 KB. */
export const LEAVE_BODY_BYTES = 64 * 1024;
/*
 * A full call of seals and one of grants, in their largest form (both people on identity version 3): each
 * as base64, with the ids and versions around it. The calls carry little else: with a new group key's seals
 * comes its succession, under 32 KiB.
 */
const ALL_SEALS_BYTES =
    MAX_SEALS_PER_CALL * (base64urlLength(SIZES.groupV2.keySeal['87-1024']) + 512);
const ALL_GRANTS_BYTES =
    MAX_GRANTS_PER_CALL * (base64urlLength(SIZES.groupV2.areaGrant['87-1024']) + 512);
export const SEALS_BODY_BYTES = ALL_SEALS_BYTES + 64 * 1024;
export const GRANTS_BODY_BYTES = ALL_GRANTS_BYTES + 64 * 1024;
export const MAX_ROSTER_BODY_BYTES = 10 * 1024 * 1024;
/*
 * What one area's re-sealed workspace documents can add to a roster call, at
 * Drive's limits: every byte a workspace may store, as base64, and for each
 * kind its name, version and the JSON around them (well under 256 bytes).
 */
export const ROTATION_DOCUMENTS_BODY_BYTES =
    Math.ceil((WORKSPACE_DOCUMENT_BYTES * 4) / 3) + WORKSPACE_DOCUMENT_KINDS * 256;

/*
 * What one share on a folder at the top of an area adds to a rotation: sealed again for the new
 * key and once more for the old one, each as base64, with its id and the JSON around them. And
 * one link: its envelope (96), its secret (at most 182), its id and the JSON.
 */
export const ROTATION_SHARE_BODY_BYTES = 2 * Math.ceil((MAX_SHARE_ENVELOPE_BYTES * 4) / 3) + 256;
export const ROTATION_LINK_BODY_BYTES = 512;
/*
 * Room for the shares and links on all of a group's top folders together, which a roster's
 * rotations seal again in the call: as many as Drive lets them hold (MAX_TOP_SHARES,
 * MAX_TOP_LINKS), and one more of each per area, since two folders' limits may be checked at the
 * same moment. About 17.8 MiB.
 */
export const ROTATION_GRANTS_BODY_BYTES =
    (MAX_TOP_SHARES + GROUP_AREA_LIMIT_MAX) * ROTATION_SHARE_BODY_BYTES +
    (MAX_TOP_LINKS + GROUP_AREA_LIMIT_MAX) * ROTATION_LINK_BODY_BYTES;

/*
 * Which of a roster route's requests carry area rotations, and so their
 * workspace documents: routes 7, 18 and 19 every area (a family roster that
 * marks someone left rotates them all), route 24 the one area it names, and
 * routes 17 and 21 none of the room for them (a departure is marked left on
 * route 7 first, docs/groups-server.md 4).
 */
export type RosterDocuments = 'all' | 'one' | 'none';

/* Roster bodies one account may have in flight at once, across its groups. */
export const MAX_ROSTER_BODIES_IN_FLIGHT = 2;

/*
 * A roster route's cap for a group whose head roster is `headStatementBytes`
 * long and which has `areas` areas: the head's base64 with room for the next
 * one to grow by 256 KiB, the signatures and fields, and the seals, grants and
 * rotations a call carries, never more than 10 MiB; then, on top, room for the
 * workspace documents the route's rotations re-seal at Drive's limits (every
 * area, one, or none). Derived from the limits, never from what is stored, and
 * the area count clamped to the most an operator may allow, so it is a hard
 * ceiling: about 54 MiB at the default of ten areas, about 161 MiB at 50 (Bun's
 * own limit, 128 MiB, comes first past 40 areas full of documents).
 * Kept outside the 10 MiB on purpose: documents any member may write must never
 * be able to crowd out the roster that removes them, nor may the shares and
 * links on the areas' top folders, which those rotations seal again.
 */
export function rosterBodyLimit(
    headStatementBytes: number,
    areas: number,
    documents: RosterDocuments,
) {
    const counted = Math.min(Math.max(areas, 0), GROUP_AREA_LIMIT_MAX);
    const statement = Math.ceil(((headStatementBytes + 256 * 1024) * 4) / 3);
    // Each with the halves of its folder’s record, which are most of it.
    const rotations = counted * 16 * 1024;
    const resealed = documents === 'all' ? counted : documents === 'one' ? 1 : 0;
    return (
        Math.min(
            MAX_ROSTER_BODY_BYTES,
            statement + 64 * 1024 + rotations + ALL_SEALS_BYTES + ALL_GRANTS_BYTES,
        ) +
        resealed * ROTATION_DOCUMENTS_BODY_BYTES +
        (resealed > 0 ? ROTATION_GRANTS_BODY_BYTES : 0)
    );
}

/* The longest family name, in characters (code points, as `Array.from` counts them). */
export const GROUP_NAME_MAX = 100;

/*
 * A family's name as the server stores it, or null when the server refuses it: trimmed, NFC,
 * 1 to GROUP_NAME_MAX characters, and printable text only (no `\p{C}`: no controls, no
 * invisible format marks), since the name goes into invitation emails. The one rule, used by
 * the server's create and rename and by the name the web suggests.
 */
export function checkGroupName(name: string): string | null {
    const trimmed = name.trim().normalize('NFC');
    const length = Array.from(trimmed).length;
    if (length < 1 || length > GROUP_NAME_MAX || /\p{C}/u.test(trimmed)) return null;
    return trimmed;
}

/*
 * The family-write protocol (docs/optional-verification.md 7.3): the rules a
 * client follows when it changes a family, as a number it sends on every
 * request in GROUP_WRITE_HEADER. The routes that let people in, change roles
 * or seal family keys refuse a web client below GROUP_WRITE_CHANGES with
 * 426, so a tab still running code from before a change to those rules (a
 * newcomer let in over words, no manager rule) can't change a family, however
 * the deploy was versioned; every other route serves it. A web client that
 * sends none is from before the number existed: 1.
 *
 * Two numbers, which move apart. GROUP_WRITE_PROTOCOL is what a client sends: it
 * goes up with everything the server must know a tab can do. GROUP_WRITE_CHANGES
 * is the lowest that may change a family: it goes up only when an older tab would
 * change one wrongly, since every tab open at the deploy is then refused until it
 * is reloaded. Raising the first is no reason to raise the second.
 *
 * 2: newcomers let in over a first-seen pin, the manager rule, Continue.
 * 3: admissions apply the roles of the inviter's signed invitation statement
 *    (docs/groups-design.md 3.2), and no role waits for a check. A tab from
 *    before would let a manager-invitee in as a plain member, so it is sent
 *    the reload answer instead. Unsigned invitations stay supported.
 * 4: member lists may name a stand-in, and a take-over is read
 *    (docs/groups-design.md 3.7). A tab from before would leave the name in
 *    when it removes that person, and can't read the list a take-over made.
 * 5: says "I'm here" while a stand-in takes over (GROUP_WRITE_HERE). It changes
 *    a family as 4 does, so 4 stays the lowest that may.
 */
export const GROUP_WRITE_HEADER = 'HushOS-Group-Write';
/* What the web app of this version sends: what it can do, so never a number without what that names. */
export const GROUP_WRITE_PROTOCOL = 5;
/* The lowest number a web tab may change a family with. */
export const GROUP_WRITE_CHANGES = 4;
/* From here on a client applies the roles of a signed invitation: `admit` asks it of phones too. */
export const GROUP_WRITE_INVITED_ROLES = 3;
/* From here on a client reads a take-over: a web tab below it isn't served a list that holds one. */
export const GROUP_WRITE_TAKEOVER = 4;
/*
 * From here on a client says "I'm here" while a stand-in takes over (docs/groups-design.md 3.7). A web tab
 * below it can't, so its requests count as that by themselves (tooOldToSayHere). Judged by the number the
 * tab sent, never by what this server's own version sends or asks for.
 */
export const GROUP_WRITE_HERE = 5;
