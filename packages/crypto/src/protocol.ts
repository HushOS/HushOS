import type { RowVerdict } from './drive/row-verdict';
export const OPAQUE_PROFILE_VERSION = 1;
export const ENVELOPE_VERSION = 1;
export const OPAQUE_IDENTIFIERS = { server: 'hushos/opaque/profile/1' };
export const KEY_STRETCHING = {
    'argon2id-custom': { memory: 65_536, iterations: 3, parallelism: 4 },
};

export type AccountKeyEnvelope = {
    envelopeVersion: typeof ENVELOPE_VERSION;
    keyVersion: number;
    credentialVersion: number;
    wrappingSalt: string;
    wrappingNonce: string;
    encryptedKey: string;
};

export function accountKeyContext(userId: string, keyVersion: number, credentialVersion: number) {
    return new TextEncoder().encode(
        JSON.stringify([
            'hushos/account-key/password-wrap',
            ENVELOPE_VERSION,
            userId.toLowerCase(),
            keyVersion,
            credentialVersion,
        ]),
    );
}

export const PASSWORD_WRAPPING_CONTEXT = 'hushos/account-key/password-wrap/v1';
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

/*
 * The crypto worker's family operations (session-groups.ts, which checks this
 * list against its own requests at compile time). Their failures leave the
 * session as it was (packages/auth/src/ordinary-failure.ts).
 */
export const GROUP_OPERATIONS = [
    'groupCreate',
    'groupWords',
    'groupAccept',
    'groupJoinPreview',
    'groupJoinCheck',
    'groupJoinFirstUse',
    'groupPairCode',
    'groupPairMatch',
    'groupInviteSign',
    'groupInvitedRoles',
    'groupOpenSeal',
    'groupOpenArea',
    'groupStage',
    'groupRestage',
    'groupDrop',
    'groupGrants',
    'groupReseal',
    'groupLargerKey',
    'groupTakeover',
    'groupVerify',
    'groupJoinCode',
    'groupTrustAs',
    'identityConsent',
    'groupForget',
    'groupStoreSeal',
    'groupStoreOpen',
    'groupPreviousRoot',
    'groupForeignListings',
    'groupGuardKept',
    'groupKeepArea',
    'groupOpenDevice',
    'groupReadDevice',
    'groupCloseDevice',
] as const;

/*
 * What the crypto worker answers a write in a family folder under a key whose
 * path is not rooted at the folder's current key (design 2.10, F14): a key
 * change has not reached it yet. Uploads wait it out, as for a server's 409
 * `rotating`, instead of failing; everything else shows it.
 */
export const KEY_CHANGE_PENDING =
    'This folder’s keys changed: the key change has not reached it yet.';
/* The same change met while opening: a folder or an item served under a key this device doesn't hold yet. */
export const OLDER_WORKSPACE_KEY = 'This folder was wrapped under an older workspace key.';
export const OLDER_FOLDER_KEY = 'This item was wrapped under an older folder key.';
/*
 * What the crypto worker answers a write that names a key epoch other than the one it holds for the
 * item: a listing opened another since. Nothing is sealed; an upload looks the item up again.
 */
export const ITEM_CHANGED = 'This item changed since it was opened. Refresh and retry.';
/*
 * What the worker says of a wrapped key that doesn't open under the key it holds: damaged, or a row
 * from before a key change read with the key from after it (packages/drive/src/row-now.ts).
 */
export const KEY_UNOPENED =
    'This encrypted key could not be opened. It may belong to a different account or version, or it may be damaged.';
/* Why a file in suite 4 isn't read where nobody has its list of hashes, and nobody asked for it to be made. */
export const NO_HASHES = 'This file isn’t available here right now.';
/*
 * What the worker answers a walk handed a key it reached only through one the
 * rotation replaces (design 2.10, F14): the item is not carried into the new
 * tree, and the walk cannot finish while it is there.
 */
export const NOT_CARRIED =
    'This item was added under a key the key change replaces, so it is not carried over.';
/* A key change was asked for with other keys than this account signs with now: it is asked for again. */
export const KEYS_MOVED = 'Your keys changed. Try again.';
/* What goes back of an item in its key change was compared with other keys than this account signs with now. */
export const COMPARE_AGAIN = 'Your keys changed, so this is compared once more.';
/*
 * What the worker (and the Rust core) answers a walk handed a family-folder
 * node with a share or link it was not told to carry
 * (docs/family-sharing-design.md 3): only shares whose record verifies and
 * whose digest is on the folder's list are re-sealed, since re-sealing one the
 * server alone lists would hand the fresh node key to whoever it names.
 */
export const SHARED_IN_FAMILY =
    'This item has a share or link this device couldn’t check, so it was not re-keyed.';

/*
 * What the server answers a share or link made or changed in a family folder
 * that the family's sharing setting does not allow this person (code
 * `family-sharing`, docs/family-sharing-design.md 1).
 */
export const FAMILY_SHARING = 'Your family’s managers haven’t turned on sharing for you.';

/*
 * What the crypto worker answers an acceptance that lost a race with a later
 * one this session already committed (a background sync finishing after the
 * foreground's): nothing of it is kept. The data layer reads the device
 * record again and accepts once more, quietly (lib/groups/sync.ts).
 */
export const OLDER_CHAIN =
    'This device already holds a later member list for this family. Sync again.';
/*
 * What the ledger answers a chain at the very roster version it holds with
 * another digest: never committed. Acceptance with the session's committed
 * chain as a mark reports it as a fork (the hard warning) before this.
 */
export const SPLIT_CHAIN = 'This family’s member list was shown differently to this device.';
/* What acceptance answers for a list signed by a kind of key that came after this app. */
export const LATER_KIND = 'Update HushOS to open this family.';

/*
 * An acceptance whose session was forgotten (a lock, a sign-out) or whose
 * account changed before it ended, or one run before the account was unlocked
 * or its settings opened: nothing of it is kept, and the order of attempts
 * (record-acceptance.ts) passes it straight to the caller. The core's
 * NOT_THIS_ACCOUNT, NO_ACCOUNT and its settings refusal say the same.
 */
export const NOT_THIS_ACCOUNT = "These keys are not this account's. Unlock again and retry.";
export const NO_ACCOUNT = 'Unlock your account first.';
/* An acceptance before the account's settings were opened in this session. */
export const OPEN_SETTINGS = 'Open your settings first.';
/*
 * An acceptance of a family this session let go of (groupForget) after the
 * acceptance began: what it verified was against what the wipe dropped, so
 * nothing of it is committed, uncommitted or kept, and the order of attempts
 * passes it straight to the caller, as an account error. The core's
 * FAMILY_FORGOTTEN says the same.
 */
export const FAMILY_FORGOTTEN =
    'This family was removed from this device while it was being checked. Sync again.';
/*
 * A wipe (groupForget) whose held guard disagrees with the session's floor
 * (other first keys, or another roster or group key at one version): two
 * histories this device accepted. Nothing is dropped, so the floor stays a mark
 * and the next acceptance of either says what it is. The core's
 * GUARD_CONFLICT says the same.
 */
export const GUARD_CONFLICT =
    'This family looks different from what this device already checked, so nothing of it was removed.';
/*
 * A wipe (groupForget) whose held guard is past the session's floor (a later
 * roster or group key, as another tab or an earlier session accepted): the
 * guard holds digests only at its own versions, so it cannot show the floor is
 * on its history, and dropping the floor could erase a fork's only evidence.
 * Nothing is dropped; the caller brings the floor up to the guard through
 * acceptance (which checks the history between them, and reports a fork),
 * then wipes again. The core's GUARD_AHEAD says the same.
 */
export const GUARD_AHEAD =
    'This device already checked a later member list for this family. Sync it first, then remove it.';

/*
 * A write into a family, or under its folders' keys, while the family guard
 * an acceptance handed back is not stored on this device
 * (docs/optional-verification.md 2.8): nothing is written under that
 * acceptance until it is (groupGuardKept), reading goes on. The same words
 * as a guard write that failed.
 */
export const GUARD_NOT_KEPT = 'This couldn’t be saved here. Free up some space, then try again.';
/* The same where the guard is only late: nothing says this device is full. */
export const GUARD_LATE = 'This family is still being checked. Try again in a moment.';

/*
 * Every verdict a check may give (RowVerdict), for a page to hold an answer to: a pool helper's
 * that names anything else is no answer (the transport's answersFor). Kept whole by the check below.
 */
export const INTEGRITIES = [
    'verified',
    'seen',
    'saved-from-link',
    'resealed',
    'retired-key',
    'unknown-signer',
    'bad-signature',
    'unsigned',
    'unchecked',
    'newer-app',
] as const satisfies readonly RowVerdict[];
type MissingIntegrity = Exclude<RowVerdict, (typeof INTEGRITIES)[number]>;
// A verdict added to RowVerdict and not here fails to compile.
export const INTEGRITIES_WHOLE: MissingIntegrity extends never ? true : never = true;
