import { guardRowId, openGuardRow, sealGuardRow, type GuardRowKind } from './trust/contact-guard';
import { CryptoError, RefusedError, UnopenedError, wrongPassword } from './primitives/errors';
import { sameBytes } from './primitives/canonical';
import { recoveryStepKey, signTwoStepPhrase } from './account/two-step';
import { checkPassword, normalizePassword } from './primitives/password';
import {
    createSecurityChange,
    type SecurityAction,
    type SecurityChallenge,
    type SecurityUpdate,
} from './trust/security';
import {
    createIdentity,
    createSuccessor,
    type PinnedKeys,
    type ServedKeys,
    openIdentityEncryptionKey,
    openIdentityKemKey,
    openIdentitySigningKey,
    verifyIdentityKeys,
    openIdentityMlDsaKey,
    publicIdentity,
    type IdentityEnvelope,
} from './account/identity';
import {
    completeIdentity,
    createIdentityV3,
    followIdentityLinks,
    openIdentityV3,
    openOwnIdentityKeys,
    publicIdentityV3,
    replaceIdentityV3,
    upgradeToV3,
    verifyServedContact,
    type AnyIdentityEnvelope,
    type IdentityEnvelopeV3,
    type MemberLink,
} from './account/identity-v3';
import {
    createGroupSession,
    isGroupMessage,
    readRekeyedRecord,
    type GroupRequests,
    type GroupResults,
    type GroupRotationTrust,
    type GroupWriter,
    type ListedSigner,
    type RecordJudge,
} from './groups/session-groups';
import type { GroupIntegrity, ServedIdentity, Vouched } from './groups/group-trust';
import {
    createSettingsKey,
    openSettingsKey,
    sealSettings,
    type Settings,
    type SettingsEnvelope,
    type SettingsKeyEnvelope,
} from './trust/contacts';
import { settingsOpenFor } from './trust/settings-marks';
import {
    judgeKept,
    keptRef,
    readName,
    type KeptInput,
    type KeptOpened,
    type KeptVerdict,
} from './drive/kept';
import {
    createReplacedSession,
    type JudgeReplaced,
    type ReplacedLook,
    type ReplacedReach,
    type SettleReplaced,
} from './groups/replaced-session';
import type { ReplacedVerdict } from './drive/replaced';
import type { NewId } from './primitives/ids';
import { judgeLook, type Looked, type LookInput, type LookVerdict } from './drive/look';
import {
    chunkCheck,
    chunkHash,
    createFileHash,
    createSentHash,
    type FileHash,
    type SentHash,
} from './drive/file-hash';
import { openPhoto, sealPhoto, type OpenedPhoto, type PhotoDetails } from './drive/photo';
import { openPhotoIndex, sealPhotoIndex, type PhotoIndexPlace } from './drive/photo-index-seal';
import {
    BACKUP_DOCUMENT,
    backupSeen,
    changeBackupRecord,
    readBackupRecord,
    type BackupChange,
    type BackupMark,
    type BackupSeen,
} from './drive/backup-record';
import {
    granterKeysFor,
    openShareWithAny,
    sealShareTo,
    type ServedGranter,
} from './drive/share-form';
import {
    copyForm,
    integrityOf,
    metadataStatements,
    rekeyedIntegrityOf,
    resealForm,
    versionStatements,
    type Integrity,
    type MetadataStatement,
    type NodeKind,
    type RekeyedRecord,
    type SignatureForm,
    type StatementForms,
    type TrustedSigner,
    type VersionStatement,
} from './primitives/signatures';
import {
    openReportWithAny,
    sealToOperators,
    type AnyReportContext,
    type ServedOperator,
} from './drive/reports';
import { openTitleWithKey } from './drive/add-files';
import { ADD_LINKS_DOCUMENT } from './drive/add-links-document';
import {
    createAddLinksSession,
    type AddLinkRequests,
    type AddLinkResults,
} from './drive/session-add-links';
import { rekeyedFor } from './groups/rekeyed-scope';
import {
    carryNode,
    openVersionUnder,
    rekeyNode as rekeyNodeRecords,
    type CarriedParts,
    type PutBackRecords,
    type RotateNodeInput,
    type RotatedNode,
    type ServedRekey,
    type Unopened,
} from './groups/rotation-records';
import type { AcceptedRosters } from './groups/group-trust';
import { rosterEntry } from './groups/groups';
import { FAMILY_FOLDER, createAreaLedger, type AreaLedger } from './groups/area-ledger';
import {
    checkMark,
    checkRecordAsGrantee,
    granteeKeysDigest,
    linkGrantee,
    markAfterRead,
    readFamilyShares,
    repairFamilyShares,
    UNREADABLE_LIST,
    replaceFamilyShares,
    rostersOnChain,
    servedEnvelopeBytes,
    signShareRecord,
    verifyFamilyShares,
    writeFamilyShares,
    type CarryReason,
    type FamilySharesDocument,
    type FamilyEnd,
    type FamilyListEntry,
    type FamilySharesMark,
    type SignedShareRecord,
} from './groups/family-shares';
import {
    decodeKemPublicKey,
    decodeMlDsaPublicKey,
    isMlDsa87PublicKey,
} from './primitives/identity-signatures';
import {
    checkLinkPassword,
    generateLinkSalt,
    generateLinkSecret,
    openLinkKey,
    openLinkSecret,
    passwordKey,
    sealLinkKeyWith,
    sealLinkSecret,
} from './drive/links';
import {
    createRecovery,
    openRecovery,
    readPhrase,
    readRecoveryPhrase,
    signRecoveryReset,
    type PhraseReading,
    type RecoveryEnvelope,
} from './account/recovery';
import { rememberAccountKey, restoreAccountKey, type RememberedAccount } from './account/device';
import {
    createWorkspaceGrant,
    openWorkspaceKey,
    type WorkspaceKeyEnvelope,
} from './drive/workspace';
import {
    CHUNK_SIZE,
    CONTENT_SUITE,
    KEY_ENVELOPE_BYTES,
    NODE_ENVELOPE_SUITE,
    READABLE_CONTENT_SUITES,
    chunkCount,
    chunkPlaintextLength,
    contentLength,
    fileBytesOf,
    chunkDigest,
    ciphertextSize,
    encryptChunk,
    encryptThumbnail,
    generateContentNonce,
    generateKey,
    openMetadata,
    openNodeKey,
    sealMetadata,
    sealVersion,
    PHOTO_ATTRIBUTE,
    SENT_LINK_ATTRIBUTE,
    SENT_NAME_ATTRIBUTE,
    THUMBNAIL_MAX_BYTES,
    trailerLength,
    wrapNodeKey,
    SIGNED_CONTENT_SUITE,
    type NodeMetadata,
    sealDocument,
    openDocument,
    openDocumentText,
} from './drive/drive';
import { historyKeyId, listSignerOf, type ListCheck, type ListSigner } from './drive/history';
import { listsInVersion2 } from './drive/list-signers';
import { groupKeptIntegrity, isKeptInVersion2 } from './groups/kept-records';
import { halvesIn } from './drive/half-id';
import { createHeldHalves } from './drive/held-halves';
import {
    createOwnSignatures,
    type OwnSigner,
    type RequestHalves,
    type SignedNow,
} from './drive/own-signatures';
import {
    pastUntold,
    underPastKey,
    waitsStill,
    type Listed,
    type PastKey,
} from './drive/past-versions';
import {
    edAlone,
    edHalf,
    longerSignature,
    proofsIn,
    versionTwoIntegrity,
    type ProofOf,
    type RowVerdict,
    type ServedHalves,
} from './drive/row-verdict';
import { isKeyChange, namedVersion } from './drive/record-signature';
import { recordOfRow, type SignedRecord, type TrustedWriter } from './drive/signed-records';
import { READ_HEARTBEAT_MS, readRange, slots } from './drive/store-read';
import { chunkHash as partHash, type CheckedHashes } from './drive/content-root';
import { ChangedChunkError, encryptSignedThumbnail } from './drive/content-v4';
import {
    createSignedUpload,
    isOwnRow,
    PART_HEADERS,
    type PartHeaders,
    type SignedUpload,
} from './drive/signed-upload';
import {
    chunksOf,
    createHashMaker,
    createMadeLists,
    hashesOf,
    openChunk,
    openThumbnail,
    openVersionRecord,
    sealVersionRecord,
    type HashMaker,
    type StoredContent,
} from './drive/stored-content';
import { placeOf, type FileAddress } from './drive/stored-pieces';
import { client, ready } from '@serenity-kit/opaque';
import { encryptKey, decryptKey } from './primitives/aead';
import { deriveStashKey, openStash, sealStash } from './account/stash';
import {
    type Draft,
    type DraftPlace,
    draftSlot,
    draftWorkspaceTag,
    openDraft,
    sealDraft,
} from './account/drafts';
import { openLinkNote, sealLinkNote, type LinkNoteContext } from './drive/link-note';
import {
    openRollbackMarks,
    RollbackMarksError,
    sealRollbackMarks,
    updateRollbackMarks,
    type RollbackMarks,
} from './trust/rollback-marks';
import {
    keysOfPin,
    onlyVersion2,
    pairsOf,
    versionOnePair,
    withAnyLarger,
    writerOf,
    type PersonKeys,
    type ServedWriter,
    type SignerPairs,
    type SignerPin,
} from './trust/writer-keys';
import { copyOf, encode, decode, wrappingKey, checkProfile } from './primitives/keys';
import {
    accountKeyContext,
    ENVELOPE_VERSION,
    ITEM_CHANGED,
    KEY_STRETCHING,
    OPAQUE_IDENTIFIERS,
    type AccountKeyEnvelope,
    KEYS_MOVED,
} from './protocol';

/* The `backup` record as the server gave it, and what this browser knows of it. `me`: this device's id. */
type BackupAt = {
    workspaceId: string;
    row: { version: number; envelope: string } | null;
    mark: BackupMark | null;
    me: string;
};
type BaseRequests = {
    securityStart: { password: string; newPassword?: string; action: SecurityAction };
    securityFinish: SecurityChallenge;
    initialize: {
        userId: string;
        recovery: boolean;
        identity: boolean;
        /* Made with version 3 keys, where the server takes them (docs/identity-v3-design.md 8). */
        identityV3?: boolean;
        workspace?: { id: string };
    };
    remember: {
        deviceKey: CryptoKey;
        identity: Omit<RememberedAccount, 'nonce' | 'encryptedKey' | 'version'>;
    };
    restore: { deviceKey: CryptoKey; bundle: RememberedAccount };
    backup: { userId: string; recovery: RecoveryEnvelope };
    registerStart: { password: string };
    recoverFinish: {
        registrationResponse: string;
        userId: string;
        profileVersion: number;
        credentialVersion: number;
        attemptToken: string;
        recovery: RecoveryEnvelope;
        phrase: string;
    };
    /*
     * The recovery phrase a reset (`recoverFinish`) or a rotation (`securityFinish` for a new
     * recovery key or a new master key) just made, taken once. Each replaces the phrase, and
     * the old one stops working the moment the server accepts the change: the new words must
     * reach the person whatever happens to the sign-in that follows, and they are what
     * answers that sign-in's second step (docs/two-step-design.md 5).
     */
    recoveredPhrase: Record<string, never>;
    /* A phrase being typed, word by word, against the list (`readPhrase`). Touches nothing held here. */
    phraseRead: { words: string[] };
    registerFinish: {
        registrationResponse: string;
        userId: string;
        profileVersion: number;
        /* As for `initialize`. */
        identityV3?: boolean;
    };
    loginStart: { password: string };
    loginFinish: { loginResponse: string; profileVersion: number };
    /*
     * Proving the password again while unlocked (removing a device): an OPAQUE login
     * kept apart from sign-in's, so the open account stays open, and a wrong password
     * is a refusal that keeps the session, not a reset.
     */
    reauthStart: { password: string };
    reauthFinish: { loginResponse: string; profileVersion: number };
    /* Forgets a re-authentication's password and state, finished or not. */
    reauthCancel: Record<string, never>;
    /*
     * The recovery phrase's answer to a second step (docs/two-step-design.md 5): its signature
     * over the step's statement, made from what the step's reply carries. It reads and
     * changes nothing the session holds, so a sign-in waiting at its step keeps its place,
     * and a mistyped phrase is a refusal, never a reset.
     */
    twoStepPhrase: { phrase: string; userId: string; wrappingSalt: string; stepToken: string };
    unlock: { userId: string; envelope: AccountKeyEnvelope };
    /*
     * Identity: opens the X25519 private key under the unlocked account and keeps
     * it for the session (it dies with a lock). Settings are sealed under a key
     * derived from it, so every device that unlocks reads the same pins.
     */
    /*
     * `refresh` re-reads an envelope already open, after the KEM key was added
     * or a succession was accepted on the server. `history` is the account's
     * earlier identities (GET /api/auth/identity/history), oldest first: their
     * private keys stay open beside the current ones, since shares sealed to
     * them open only with them, and their signing keys vouch for what they signed.
     */
    identityOpen: {
        userId: string;
        identity: AnyIdentityEnvelope;
        history?: AnyIdentityEnvelope[];
        refresh?: boolean;
    };
    /*
     * A new identity at the next key version, vouched for by the open one (see
     * docs/integrity-design.md, identity succession). Nothing is installed:
     * send it to the server, and once it is accepted open it with identityOpen
     * (refresh, the old identity appended to the history).
     */
    identitySucceed: { userId: string; identity: AnyIdentityEnvelope };
    /*
     * Whether a contact's served keys follow from their pinned keys through
     * the links the server returned, and whether they replaced their keys on
     * the way or only upgraded them. Pure; needs no unlock.
     */
    identityVerifyChain: {
        userId: string;
        pinned: PinnedKeys;
        served: ServedKeys;
        links: MemberLink[];
    };
    /*
     * A version 1 identity upgraded to version 2 (docs/identity-pq-design.md 2):
     * the same keys and key version plus an ML-DSA key and the keys statement.
     * Nothing is installed: send it with POST /api/auth/identity/upgrade, then
     * open whatever the server answers with (refresh).
     */
    identityUpgrade: { userId: string; identity: IdentityEnvelope };
    /*
     * The upgrade of a version 2 identity to version 3 (docs/identity-v3-design.md 2), for POST
     * /api/auth/identity/upgrade/v3. Nothing is installed, and one that fails is refused, so the
     * session goes on with the keys it has; then open whatever the server serves (refresh).
     */
    identityUpgradeV3: { userId: string; identity: IdentityEnvelope };
    /* Whether the keys statement of a served identity of version 2 or 3 holds; pure, needs no unlock. Not a reason to trust. */
    identityVerifyKeys: {
        userId: string;
        /* As the server says it; version 1, or none, holds for nobody. */
        identityVersion: number | null;
        identity: {
            keyVersion: number;
            encryptionPublicKey: string;
            signingPublicKey: string;
            mlDsaPublicKey: string;
            kemPublicKey: string;
            keysSignature: string;
        };
    };
    /*
     * Settings. The settings key is created once per account (store it with
     * PUT /api/auth/settings-key; on 409 open the one stored) or opened from
     * GET /api/auth/settings, and stays in the worker until a lock. Open reads
     * version 2 with it, and answers null for version 1, which no longer
     * opens; seal writes version 2 only.
     */
    settingsKeyCreate: { userId: string };
    settingsKeyOpen: { userId: string; settingsKey: SettingsKeyEnvelope };
    /* `envelope` null: the account has no settings stored yet (a new account), read as none. */
    settingsOpen: { userId: string; envelope: SettingsEnvelope | null };
    settingsSeal: { userId: string; settingsVersion: number; settings: Settings };
    /*
     * This device's rollback marks for the account (rollback-marks.ts), sealed
     * and opened here under a key derived from the settings key, which must be
     * open for `userId`, so a locked browser keeps only ciphertext. Open
     * answers null for a record that does not open, which the page refuses,
     * never reads as no marks.
     */
    rollbackMarksSeal: { userId: string; marks: RollbackMarks };
    rollbackMarksOpen: { userId: string; envelope: string };
    /*
     * Opens the record `envelope` holds (none for a first one), raises it to at least `marks`
     * and seals it again, in one step under the one settings key open now: a record that does
     * not open under it is refused, never sealed over under another.
     */
    rollbackMarksUpdate: {
        userId: string;
        envelope: string | null;
        marks: Partial<RollbackMarks>;
    };
    /*
     * Opens the settings key from the envelope kept beside the marks, for when the server did
     * not answer or served none: false, the session untouched, when it does not open under
     * this root (it was re-wrapped by a rotation since, or it is not this account's).
     */
    rollbackMarksKey: { userId: string; settingsKey: SettingsKeyEnvelope };
    /*
     * The private notes this account wrote on its own links (drive/link-note.ts), under the settings
     * key, which must be open for `userId`. Open answers null for a note that does not open: the
     * link still stands, and is listed without it. Named as Drive's, so a note refused for its text
     * locks nothing (@hushos/auth ordinary-failure.ts).
     */
    driveLinkNoteSeal: LinkNoteContext & { note: string };
    driveLinkNotesOpen: {
        userId: string;
        links: (Omit<LinkNoteContext, 'userId'> & { envelope: string })[];
    };
    /*
     * Shares. Seal wraps an open node key to a contact's identity keys in share
     * suite 4 or 5, as the two people's keys ask for (share-form.ts), with the granter's hybrid signature;
     * open unwraps a share received, with the granter's keys the caller has
     * checked against its pin, and keeps the node key so the subtree opens like
     * any other.
     */
    driveSealShare: {
        workspaceId: string;
        nodeId: string;
        keyEpoch: number;
        granterUserId: string;
        granteeUserId: string;
        /* The grantee's X25519 and KEM keys, both checked against their pin by the caller. */
        granteePublicKey: string;
        granteeKemPublicKey: string;
        /* The version those keys are, which a share to or from version 3 keys names. */
        granteeKeyVersion: number;
        /*
         * In a family folder (docs/family-sharing-design.md 2): the share's role, which its
         * record names; the record is signed here, as the family's member list allows.
         */
        role?: 'viewer' | 'editor';
    };
    driveOpenShare: {
        workspaceId: string;
        nodeId: string;
        keyEpoch: number;
        granterUserId: string;
        /*
         * The granter's current Ed25519 and ML-DSA keys, as the grantee's
         * version 3 pin vouches for them (followed through a signed succession
         * when they moved on), and the link of their own upgrade where the server
         * serves one. A share opens only if both signed it: never one the granter
         * has since replaced, but for the ML-DSA key that link replaced.
         */
        granterKeyVersion: number;
        granterSigningPublicKey: string;
        granterMlDsaPublicKey: string;
        granterUpgrade?: ServedGranter['upgrade'];
        granteeUserId: string;
        /*
         * Which of this account's identities the share was sealed to, when the
         * caller knows; otherwise the current one is tried, then the earlier
         * ones (see identityOpen's history).
         */
        granteeKeyVersion?: number | null;
        shareEnvelope: string;
        /* During the owner's rotation: the previous node key too, to reach children not yet rotated. */
        prevShareEnvelope?: string | null;
        prevKeyEpoch?: number | null;
    };
    /*
     * Links. Seal mints the secret that goes in the URL fragment and, with an
     * optional password, seals an open node key for anyone holding the link;
     * open does the reverse for a visitor, with no account unlocked, and keeps
     * the node key so the subtree opens like any other.
     */
    driveSealLink: {
        workspaceId: string;
        nodeId: string;
        keyEpoch: number;
        linkId: string;
        password: string | null;
    };
    /*
     * A family folder's list of shares (docs/family-sharing-design.md 3), as
     * driveOpenDocument opened it (null when the folder has none), checked
     * against the family's member list: the rosters its writer and records
     * name are served statements, kept only on the chain. Check also moves
     * this device's mark (`mark` in, the next one out) and refuses a list
     * older than it. Sign writes the next version with `entries` as the live
     * records, by this account, for driveSealDocument to seal.
     */
    /*
     * A family share's record, as its recipient checks it
     * (docs/family-sharing-design.md 5, as built): made by the sharer whose
     * keys the caller trusts (a pin, or one pinned on first sight), for this
     * item and this account, to keys of one of this account's identities.
     */
    familyShareRecordCheck: {
        record: SignedShareRecord;
        sharer: { userId: string } & ServedGranter;
        workspaceId: string;
        nodeId: string;
        granteeUserId: string;
    };
    /*
     * `documentVersion`: the number driveOpenDocument opened the list under, null with none. What
     * was opened and holds nothing is no list at all, and reads as one that doesn't check.
     */
    familySharesCheck: {
        workspaceId: string;
        document: unknown;
        documentVersion: number | null;
        rosters: string[];
        mark: FamilySharesMark | null;
    };
    familySharesSign: {
        workspaceId: string;
        current: unknown;
        documentVersion: number | null;
        rosters: string[];
        /*
         * The live shares and links: each record's digest, the item and recipient it is for, and
         * the version it was added at, as read (left out for one listed now).
         */
        entries: FamilyListEntry[];
        /* This device's mark of the folder's list, which `current` must not be older than. */
        mark: FamilySharesMark | null;
    };
    /*
     * The next version of a list familySharesCheck refused as one to repair, by someone who manages
     * the family (repairFamilyShares): what is on it, on the list this device last saw, and live
     * (`live`: the record digests of the folder's shares and links the server lists now), less what
     * this device ended and still owes it (`ended`).
     */
    familySharesRepair: {
        workspaceId: string;
        current: unknown;
        documentVersion: number;
        rosters: string[];
        mark: FamilySharesMark | null;
        live: string[];
        ended: FamilyEnd[];
    };
    driveOpenLink: {
        workspaceId: string;
        nodeId: string;
        keyEpoch: number;
        linkId: string;
        secret: string;
        password: string | null;
        salt: string;
        linkEnvelope: string;
    };
    /*
     * Reports. Seal wraps an open node key to every current operator's identity
     * key, with no account of the reporter's involved; open is the operator
     * unwrapping it under their own identity and keeping the node key so the
     * reported subtree opens like any other.
     */
    driveSealReport: {
        workspaceId: string;
        nodeId: string;
        keyEpoch: number;
        reportId: string;
        operators: ServedOperator[];
    };
    driveOpenReport: {
        workspaceId: string;
        nodeId: string;
        keyEpoch: number;
        reportId: string;
        operatorUserId: string;
        keyEnvelope: string;
    };
    /*
     * The page of an "add files" link, reported by itself: its title, opened by the key the reporter
     * sealed to this operator, and that key sealed to the operators in `sealTo` as well.
     */
    driveOpenPageReport: {
        workspaceId: string;
        linkId: string;
        reportId: string;
        operatorUserId: string;
        keyEnvelope: string;
        title: string;
        sealTo: ServedOperator[];
    };
    /* The owner reads a link's secret and token back from the envelope sealed under the node key. */
    driveLinkSecret: {
        workspaceId: string;
        nodeId: string;
        keyEpoch: number;
        linkId: string;
        secretEnvelope: string;
    };
    /* Seals the same secret again with another password (or none): the link itself does not change. */
    driveResealLink: {
        workspaceId: string;
        nodeId: string;
        keyEpoch: number;
        linkId: string;
        secretEnvelope: string;
        password: string | null;
    };
    /*
     * Rotation: a fresh key for each node in the batch (parents before children,
     * the parent already at the target epoch or outside the rotation), the old key
     * kept beside it so unrotated children still open; metadata, every version's
     * content key, every live share and every link re-sealed under the new key.
     * Objects are not touched.
     */
    driveRotateNodes: {
        workspaceId: string;
        targetEpoch: number;
        granterUserId: string | null;
        /*
         * Who this person trusts, as for driveVerify. Required: each record is
         * checked before it is signed again, a verified one with the ordinary
         * statement and anything else re-sealed. Without it nothing is rotated.
         */
        signers: DriveSigners;
        nodes: RotateNodeInput[];
        /* As for driveVerify; in a group's area `group` brings its own. */
        writers?: ServedWriter[];
        halves?: ServedHalves;
        /*
         * In a group's area: each record is checked as the group's roster
         * says (groupVerify), over the staged chain of the roster call named
         * (a removal's own rotation, judged as the roster marking someone
         * `left` does) or else the committed one, and a former member's or a
         * key conflict's record is re-sealed, never re-signed as ordinary.
         * `signers` still gives the personal keys for writers the roster does
         * not speak for.
         */
        group?: GroupRotationTrust | null;
        /*
         * In a family folder: what carries its shares and links
         * (docs/family-sharing-design.md 3): the folder's list as
         * driveOpenDocument opened it (null when none, UNREADABLE_LIST when it
         * did not open), the document as served (its version and envelope,
         * null when none), the rosters the records name, and this device's
         * mark. Without it a node with any share or link is refused
         * (SHARED_IN_FAMILY).
         */
        familyShares?: {
            document: unknown;
            served?: { version: number; envelope: string } | null;
            rosters: string[];
            mark: FamilySharesMark | null;
        };
        /*
         * Sent by the owner's walk (a manager's): a child that doesn't open under its folder's key at
         * its label is tried with the folder's present key at that label, and counts only if all of it
         * opens with what that gives. A released app once wrapped children that way.
         */
        relabel?: boolean;
    };
    /*
     * Drive: opens the workspace key from the member's grant and keeps it in
     * the worker. Never a group's area: those open through groupOpenArea,
     * which checks their version against the group's member list.
     * `workspaceId`: the workspace the caller takes the grant for; a grant
     * bound to another (its id is sealed into it) is refused.
     */
    driveOpenWorkspace: { userId: string; workspaceId: string; grant: WorkspaceKeyEnvelope };
    /*
     * A workspace document (the tag registry) sealed under the workspace key
     * the workspace is written under (a group area's latest version on its
     * member list), bound to the version it becomes. Open says which key
     * version opened it: a personal workspace's tries every version held,
     * newest first; a group area's only its write version, since a roster
     * rotation carries the area's documents sealed again (groupStage).
     */
    driveSealDocument: { workspaceId: string; kind: string; version: number; document: unknown };
    driveOpenDocument: { workspaceId: string; kind: string; version: number; envelope: string };
    /*
     * The `backup` record (drive/backup-record.ts) is read and changed here, never by the two above: the
     * earlier keys of the photo tags are in it. `row`: as the server gave it, null when there is none.
     * `mark`: what this browser kept of the record. A change is made on the row given, sealed as the
     * version after it.
     */
    driveReadBackup: BackupAt;
    driveChangeBackup: BackupAt & {
        changes: readonly Exclude<BackupChange, { do: 'old-key' }>[];
    };
    /*
     * After the server answers a rotation batch: the nodes it applied (ok or
     * already) take the keys driveRotateNodes made as their own, the old ones
     * kept as previous for their unrotated children; drop forgets the rest.
     */
    driveRotateCommit: { workspaceId: string; nodeIds: string[] };
    /*
     * The lattice halves of one request of a key change, by every signature of version 2 that driveRotateNodes made for
     * its items. Null where they can't be made any more: they are locked again then, and nothing of them is sent.
     */
    driveRotateHalves: { signatures: string[] };
    driveRotateDrop: { workspaceId: string; nodeIds: string[] };
    /*
     * Creates nodes in order: a fresh key each, wrapped under the parent's key, and
     * the metadata sealed under the new key. A parent is the workspace id (the root),
     * a node opened earlier, or an earlier node in the same batch.
     */
    driveCreateNodes: { workspaceId: string; nodes: DriveNodeInput[] };
    /* Opens node keys and metadata, parents before children; keys stay cached. */
    driveOpenNodes: { workspaceId: string; nodes: DriveNodeEnvelopes[] };
    /*
     * A rename: the metadata sealed at its next version, and signed. `keyEpoch`
     * is the node's the write names: refused (ITEM_CHANGED) when this session
     * holds another, so it is never sealed under a key others don't read it with. `signAs`
     * is the statement (ordinary by default): `resealed` for a record whose
     * current metadata did not verify, since the rest of it (type, size, date)
     * is carried over from something this person cannot vouch for, and `saved`
     * for one that verified as saved from a link.
     */
    driveSealMetadata: {
        workspaceId: string;
        nodeId: string;
        kind: NodeKind;
        keyEpoch: number;
        metadataVersion: number;
        metadata: NodeMetadata;
        signAs?: SignatureForm;
        /* As driveRewrapNode's. */
        row?: SeenRow;
        kept?: boolean;
    };
    /*
     * Who wrote each record, checked against keys the caller trusts: `signers`
     * maps an account id to the signing keys the caller verified (a pinned
     * contact's current key, and the earlier ones a succession chain vouched
     * for, which only ever yield `retired-key`). The worker adds this
     * account's own, current and earlier, so the identity must be open. A
     * signer who is not there is an unknown signer, never a verified one; a
     * record whose check throws is `unchecked`.
     */
    driveVerify: {
        workspaceId: string;
        signers: DriveSigners;
        nodes: DriveSignedNode[];
        /* Whose drive it is, when it isn't this account's: they close its files' past keys. */
        owner?: string;
        /*
         * The public keys of the people these records name, as the server answered: whoever signs in version 2
         * is checked by them, once the pin in `signers` or a link from it bears them out.
         */
        writers?: ServedWriter[];
        /* The lattice halves of these records, as the server hands them out: without its own, one is unchecked. */
        halves?: ServedHalves;
    };
    /*
     * The same check in a helper worker of the page's pool (docs/fast-open-design.md, rule 6),
     * which holds no keys: it is told this account's own signing keys (`self`, read from the
     * session that opened the identity with driveOwnSigner), and refuses a re-keyed record,
     * whose origin opens only with the node's key.
     */
    driveVerifyAs: {
        workspaceId: string;
        signers: DriveSigners;
        self: DriveOwnSigner;
        nodes: DriveSignedNode[];
    };
    /*
     * This account's own signing keys, current and earlier, public: what driveVerifyAs is told,
     * answered only after every check driveVerify makes before the signatures (`verifyPreflight`)
     * passed here, where the keys and the family ledger are: a helper knows neither. `writers` as there.
     */
    driveOwnSigner: { workspaceId: string; signers: DriveSigners; writers?: ServedWriter[] };
    /*
     * All the signatures of one request, which this session made, as the open identity signs now and
     * with the lattice halves that go along (own-signatures.ts). Asked right before it leaves.
     */
    driveSignatures: { signatures: string[] };
    /* Of a request that failed and may be sent again as it was. */
    driveSignaturesKeep: { signatures: string[] };
    /*
     * The same node key rewrapped under another parent's key, for a move. `row`: the item as the
     * caller's write will name it, whose envelope is opened now to say whether it holds this very key
     * (`seen`). `kept`: the key judgeKept called right goes instead, and is the node's from here.
     */
    driveRewrapNode: {
        workspaceId: string;
        nodeId: string;
        parentId: string;
        parentKeyEpoch: number;
        keyEpoch: number;
        row?: SeenRow;
        kept?: boolean;
    };
    /*
     * What to make of a page of what moves and renames replaced (drive/kept.ts). The keys it opened
     * stay here: a key change tries each of an item's, and a put-back or a name sealed again
     * (`kept`, above and on driveSealMetadata) uses the one it named.
     */
    driveJudgeKept: {
        workspaceId: string;
        page: KeptInput['page'];
    };
    /*
     * Items a key change could not re-key, as the server's look at them has them (judgeLook), and what
     * becomes of each. The keys found stay here, and what was decided of an item: driveRotateNodes goes
     * by it while the item has the same change number. `fresh`: the first of a walk, which keeps no
     * folder's keys of an earlier one. `forLinks`: the items open, and only the keys kept for them are
     * wanted, for their links: nothing decided of them is gone by, and the keys they have stay.
     */
    driveLookNodes: {
        workspaceId: string;
        page: LookInput['page'];
        fresh?: boolean;
        forLinks?: boolean;
    };
    /*
     * What a member's batch replaced in a family folder, for the device of someone who manages it
     * (judgeReplaced). Each item comes back settled, or with the files to ask first, whose addresses
     * go to driveSettleReplaced, one item at a time. What is to go back stays here, for
     * driveRotateNodes while the item has the same change number.
     */
    driveJudgeReplaced: JudgeReplaced;
    driveSettleReplaced: SettleReplaced;
    driveReplacedReach: ReplacedReach;
    /*
     * Uploads. Prepare mints the content key and nonce for one object and wraps the
     * key under the file's node key (opened or created earlier); the key stays here.
     * Each part is read from the File, encrypted and PUT from this worker, with
     * progress posted as it goes; the main thread never sees a byte of it.
     */
    driveUploadPrepare: {
        workspaceId: string;
        nodeId: string;
        versionId: string;
        objectId: string;
        /* The node's key epoch begin will name: refused (ITEM_CHANGED) when this session holds another. */
        keyEpoch: number;
        plaintextSize: number;
        /* The rendered thumbnail, sealed here as the object's trailer; null or empty for none. */
        thumbnail?: Uint8Array | null;
        /* Hash the file as it is encrypted, where driveUploadHash did not read it before. */
        hash?: boolean;
        /* The version statement to sign (see DriveNodeInput): a saved copy signs `saved` or `resealed`. */
        signAs?: SignatureForm;
        /* 4 where its stored parts are to be signed too: then it is, if these keys can (version 3). Else it is suite 3. */
        contentSuite?: number;
    };
    /* The version's signature in suite 4, over every part: once all of them were sealed, here or before (reopen). */
    driveUploadSign: { workspaceId: string; objectId: string; signAs?: SignatureForm };
    /* A version in suite 4 this account just published, by its row in the answer (isOwnRow). */
    driveUploadLanded: {
        workspaceId: string;
        nodeId: string;
        keyEpoch: number;
        version: DriveSignedVersion;
        plaintextSize: number;
    };
    /*
     * One chunk of a new file, read and hashed before anything is sealed for it: its record is made
     * at begin, and says the SHA-256 of what will be sent (./drive/photo). In order from 0, which
     * starts afresh; a file of no bytes has the one empty chunk. What each chunk held is kept here,
     * so prepare can say what each must be when it is encrypted. `bytes`: the chunk itself, where the
     * page read the file whole and its details are of those very bytes.
     */
    driveUploadHash: {
        objectId: string;
        file: UploadBytes;
        size: number;
        index: number;
        bytes?: Uint8Array;
    };
    /*
     * The sealed `photo` value for an upload's object. `new` mints the object's content key, which the
     * next prepare for it takes up, and names the file's hash once all of it was read
     * (driveUploadHash); `held` is under the key of the upload open here, for a record sealed when
     * its bytes are in, and names the hash of what was encrypted (prepare's `hash`), if it is known.
     */
    driveUploadPhoto: {
        workspaceId: string;
        objectId: string;
        key: 'new' | 'held';
        details: Omit<PhotoDetails, 'fingerprint'>;
    };
    /* What files' `photo` values say, each under its version's content key: null where one can't be read. */
    driveOpenPhotos: {
        workspaceId: string;
        files: { nodeId: string; version: DriveVersionEnvelope; photo: string }[];
    };
    /*
     * Reopen reinstates an upload after a reload or a lock from what the journal
     * kept: the content-key envelope opens under the file's node key (opened first),
     * and the nonce comes back with it. Nothing new is minted, which is the point:
     * the missing chunks are re-encrypted under the same key and nonce and come out
     * byte for byte the same.
     */
    driveUploadReopen: {
        workspaceId: string;
        nodeId: string;
        versionId: string;
        objectId: string;
        contentSuite: number;
        contentKeyEnvelope: string;
        contentNonce: string;
        plaintextSize: number;
        /* The sealed trailer the journal kept from prepare; must match what the envelope promises. */
        thumbnail: Uint8Array | null;
        /* In suite 4: what each part sealed before came out as (`digest` of driveUploadEncrypt), null for the others. */
        hashes?: (string | null)[];
    };
    /*
     * Rewrap wraps a prepared or reopened upload's content key under another node
     * key (opened or created first), for attaching a conflicted upload to a fresh
     * sibling or to the same node after a key rotation. Nothing new is minted.
     */
    /*
     * An earlier version's record sealed again as a new version's, `versionId`, under the file's present
     * key, whose name goes with it. `signAs`: what its check says this person may vouch for.
     */
    driveRestoreVersion: {
        workspaceId: string;
        nodeId: string;
        keyEpoch: number;
        /* As for driveSealMetadata, but refused (ITEM_CHANGED) where that isn't the key the session holds. */
        row: SeenRow | undefined;
        version: DriveVersionEnvelope;
        versionId: string;
        signAs: SignatureForm;
    };
    driveUploadRewrap: {
        workspaceId: string;
        objectId: string;
        nodeId: string;
        versionId: string;
        /* As for prepare. */
        keyEpoch: number;
        signAs?: SignatureForm;
    };
    /* The plaintext digest of one chunk, to prove a re-read file is the one that was journaled. */
    driveUploadDigest: { objectId: string; file: UploadBytes; index: number };
    /*
     * Copy within a workspace: a new file node with a fresh key under the
     * destination, its metadata sealed, and the source version's content key
     * (opened under the source node's key, which must be open) wrapped again
     * under the new node key for the new version. The object is shared, so the
     * key it was encrypted under is the one thing that must not change.
     *
     * The source's records are checked first, as a reading would: the copy's
     * metadata is signed with the ordinary statement only when the source's
     * metadata verified, and its version only when the source's version
     * verified; anything else is signed re-sealed. `signers` is required: a
     * copy never re-signs what it could not check.
     */
    driveCopyFile: {
        workspaceId: string;
        signers: DriveSigners;
        /* As for driveVerify; in a group's area `group` brings its own. */
        writers?: ServedWriter[];
        halves?: ServedHalves;
        source: {
            nodeId: string;
            /* The source node's metadata record as served, signature included. */
            metadataVersion: number;
            metadataEnvelope: string;
            metadataSigner: string | null;
            metadataSignature: string | null;
            /* Who signed the source version's envelope. */
            signer: string | null;
            signature: string | null;
            /*
             * A re-keyed source (family folders, rekeyedFor): the node's key epoch and
             * each record's origin, so the copy is judged on its writer's record (the
             * origin's verdict, when its bytes bind), not on the re-keyer's columns.
             */
            keyEpoch?: number;
            metadataRekey?: ServedRekey | null;
            rekey?: ServedRekey | null;
        } & DriveVersionEnvelope;
        node: {
            id: string;
            parentId: string;
            parentKeyEpoch: number;
            keyEpoch: number;
            metadata: NodeMetadata;
        };
        versionId: string;
        /*
         * In a family folder: the source's records are checked as the family's
         * member list says (groupVerify, over the committed chain), never by
         * personal pins alone, and a former member's or a key conflict's record
         * is copied re-sealed. Required there; refused anywhere else.
         */
        group?: GroupRotationTrust | null;
    };
    /*
     * A thumbnail is the trailer of its version's object. Fetch opens the version
     * envelope to learn where the trailer is and how long, fetches that range from
     * the object's URL, derives the thumbnail key and decrypts it here.
     */
    driveThumbnailFetch: {
        workspaceId: string;
        nodeId: string;
        version: DriveVersionEnvelope;
        contentNonce: string;
        /* The bytes as they came are handed back too, still sealed, for this device to keep. */
        keep?: true;
        /* Where it is, or the bytes as they came from there before. */
    } & (FileAddress | { url: Uint8Array });
    /* The sizes sealed in versions of one open node, for a versions list. */
    driveOpenVersions: { workspaceId: string; nodeId: string; versions: DriveVersionEnvelope[] };
    /*
     * Encrypts one chunk and keeps the ciphertext here until it is sent or dropped. In suite 4 only where it came out as
     * the one before did, if there was one. `md5`: the store checks parts by theirs.
     */
    driveUploadEncrypt: { objectId: string; file: UploadBytes; index: number; md5?: boolean };
    /*
     * An in-memory upload's bytes (a saved copy), moved here once rather than
     * read from a Blob: they stay in this worker under `sourceId` until
     * released or the session resets, and `{ source }` names them in reads.
     */
    /*
     * With `size`, a streamed source (a result made as it uploads, an extracted file too large
     * to hold): `parts` are its first bytes, `driveSourceAppend` adds the rest in order up to
     * `size`, and `driveSourceTrim` lets go of what the store has. A chunk is read only while
     * its bytes are here: one let go of, or not come yet, is refused.
     */
    driveSourceAttach: { sourceId: string; parts: Uint8Array[]; size?: number };
    driveSourceAppend: { sourceId: string; bytes: Uint8Array };
    driveSourceTrim: { sourceId: string; before: number };
    driveSourceRelease: { sourceId: string };
    /* PUTs a chunk encrypted earlier; progress is posted as it goes. `headers`: in suite 4, as its address came with. */
    driveUploadSend: { objectId: string; index: number; url: string; headers?: PartHeaders };
    driveUploadCancel: { objectId: string; index?: number };
    /* `sealedOnly`: it is prepared again at once, and what was read of its file for its record stays. */
    driveUploadForget: { objectId: string; sealedOnly?: boolean };
    /*
     * Downloads. Open unwraps a version's content key under the file's node key
     * (opened by listing its folder); each chunk is fetched by range from the
     * presigned URL and decrypted here, and the plaintext goes back to the caller,
     * which is the only place a file can be written or shown. Each reader names
     * itself (`reader`, an id it chose), so readers of the same object open, read
     * and close only their own key: a preview reopened for the same file closes
     * its old reader while the new one is still opening.
     */
    driveDownloadOpen: {
        reader: string;
        workspaceId: string;
        nodeId: string;
        version: DriveVersionEnvelope;
        contentNonce: string;
        /* Of a file in suite 4: the list the server has of its stored chunks (content-root.ts). */
        hashes?: string;
    };
    /*
     * `hash`: the chunk is read for the list alone, which a server that has none leaves to be made of the whole file.
     * Nothing of it is opened, and nothing is read until every chunk was asked for so.
     */
    driveDownloadChunk: { reader: string; index: number; hash?: true } & FileAddress;
    driveDownloadClose: { reader: string };
    /*
     * A file sent through a link that lets people add files, held here since driveSentOpen, as a new
     * file of a folder that is open: under a key of its own, both records signed as saved, with the link
     * it came through and the name its sender typed beside its name. Refused until its last chunk was
     * opened (driveSentRead), which proves its sizes. `name`: its own, or with a number where that is
     * taken. Its ids aren't asked for: they follow from the link and the object (sentFileIds), so that
     * whichever device takes it in makes the same file.
     */
    driveSentTakeIn: {
        workspaceId: string;
        objectId: string;
        node: { parentId: string; parentKeyEpoch: number; keyEpoch: number };
        name: string;
        photo: Omit<PhotoDetails, 'fingerprint'>;
    };
    /*
     * Whether the file made of one held here is what was sent, by `node` alone, its row as the server has it,
     * `version` the one that was made of it: opened under its folder's key, never with a key held for the file.
     * `name`: what this device called it, where it has that name still. `envelopeSuite` is the row's, which is
     * opened in no form but this version's own. Nothing is kept.
     */
    driveSentCheck: {
        workspaceId: string;
        objectId: string;
        node: DriveNodeEnvelopes & { envelopeSuite: number };
        name?: string;
    };
    /*
     * The raw keys of one node, for the person who owns them: the node key and,
     * for a file version, its content key and nonce. Nothing is cached or
     * changed; the caller asked to see what protects an item, and gets exactly
     * that, encoded, to show or to save as a key file.
     */
    driveExportKeys: {
        workspaceId: string;
        nodeId: string;
        version: (DriveVersionEnvelope & { contentNonce: string }) | null;
    };
    /*
     * Stashed upload bytes, sealed and opened here under a key derived from the
     * account key (stash.ts), so the key never leaves the worker. The page
     * writes what driveStashSeal returns and hands back what it stored.
     */
    driveStashSeal: { userId: string; name: string; bytes: Uint8Array };
    driveStashOpen: { userId: string; name: string; stored: Blob };
    /*
     * An editor's unsaved text (drafts.ts), sealed and opened here under a key derived from the
     * account root for this account and file, so neither the root nor the key reaches the page.
     * The slot names where the page keeps the record. Each needs this account unlocked; open
     * answers null for a record that does not open here, which the page drops.
     */
    driveDraftSlot: DraftPlace;
    driveDraftSeal: DraftPlace & { draft: Draft };
    driveDraftOpen: DraftPlace & { record: string };
    /* What a workspace's drafts are filed under, so a family's removal finds them unopened. */
    driveDraftWorkspaceTag: Omit<DraftPlace, 'nodeId'>;
    /*
     * A space's photo index (photo-index.ts) as this device keeps it, sealed and opened here under a
     * key derived from the account root. Open answers null for one that doesn't open: it is built again.
     */
    drivePhotoIndexSeal: PhotoIndexPlace & { body: Uint8Array };
    drivePhotoIndexOpen: PhotoIndexPlace & { sealed: Uint8Array };
    /*
     * The contact guard (contact-guard.ts), sealed and opened here under a key
     * derived from the settings key, so a locked browser holds only
     * ciphertext. Each needs the settings key open for `userId`. Ids find a
     * row without saying whom it is about; open answers null for a row that
     * does not open, which the page treats as unreadable, never as none.
     */
    contactGuardIds: { userId: string; contactIds: string[] };
    contactGuardSeal: {
        userId: string;
        rows: { contactId: string; kind: GuardRowKind; value: unknown }[];
    };
    contactGuardOpen: {
        userId: string;
        kind: GuardRowKind;
        rows: { id: string; envelope: string }[];
    };
};
export type CryptoRequests = BaseRequests & GroupRequests & AddLinkRequests;
/* What an upload reads its plaintext from: a file the person chose, or bytes attached to the worker. */
export type UploadBytes = Blob | { source: string };
export type DriveNodeInput = {
    id: string;
    /* Signed with the metadata: a folder's name cannot be passed off as a file's. */
    kind: NodeKind;
    /*
     * The statement the metadata is signed with, ordinary by default: `saved`
     * for what a save from a link creates (its files and folders), `resealed`
     * for metadata taken from a record this person did not verify (a copy of
     * an unverified item), which they re-lock without vouching for who wrote
     * it. See copyForm in ./signatures.
     */
    signAs?: SignatureForm;
    parentId: string;
    parentKeyEpoch: number;
    keyEpoch: number;
    metadata: NodeMetadata;
};
/*
 * The signing keys a caller trusts, per account id, base64url: the account's
 * current key, and the keys it replaced (a succession chain vouched for them),
 * which only ever yield `retired-key`; `seen` for a first-seen pin's keys, so
 * what they sign reads `seen`, never `verified`. See TrustedSigner.
 */
export type DriveSigners = Record<
    string,
    {
        current: string;
        retired: string[];
        seen?: boolean;
        /* Those of their keys noted as never having signed version 1 (withOnlyVersion2 in trust/pins.ts). */
        onlyVersion2?: string[];
        /* What the pin says of the keys, for what they sign in version 2 (trust/writer-keys.ts). */
        pin?: SignerPin;
    }
>;
/*
 * This account's own signing keys, as driveOwnSigner reads them from the open identity. `onlyVersion2`, per
 * account and this one's among them: the keys that never signed version 1.
 */
export type DriveOwnSigner = {
    userId: string;
    current: string;
    retired: string[];
    onlyVersion2?: Record<string, string[]>;
};
/* A node's signed records as the server serves them, for driveVerify. */
export type DriveSignedNode = {
    id: string;
    kind: NodeKind;
    metadataVersion: number;
    metadataEnvelope: string;
    /* The account the server says wrote the metadata, and its signature; null before signatures. */
    metadataSigner: string | null;
    metadataSignature: string | null;
    /*
     * The node's key epoch, which a re-keyed record's origin key is wrapped at:
     * its key at that epoch is what opens both envelopes. Rows mirrored before
     * re-keyed records carry neither field.
     */
    keyEpoch?: number;
    /* What a rotation kept of the metadata's writer; the signer above is then the re-keyer. */
    metadataRekey?: ServedRekey | null;
    /* The versions to check: the current one for a listing, all of them for a versions list. */
    versions?: DriveSignedVersion[];
};
export type DriveSignedVersion = {
    id: string;
    objectId: string;
    contentSuite: number;
    contentKeyEnvelope: string;
    /* As on DriveVersionEnvelope. */
    contentRoot?: string | null;
    signer: string | null;
    signature: string | null;
    rekey?: ServedRekey | null;
    /* The past key an earlier version is under, which the node's key opens. */
    pastKey?: PastKey | null;
};
/*
 * A re-keyed record's second verdict: the re-keyer's over the rekeyed
 * statement, and what the plaintexts showed (RekeyedVerdict). The record's
 * own verdict is its origin's.
 */
export type RekeyCheck = {
    rekeyer: RowVerdict;
    bound: boolean | null;
    /* The same of this verdict as `waits` beside the record's own. */
    waits?: true;
};
/*
 * `waits`: a record in version 2 that reads `unchecked` for one reason alone, that its lattice half, or its writer's
 * key for it, isn't here. The server may still bring those. Not said where anything else is missing too.
 */
export type DriveVerifiedNode = {
    id: string;
    metadata: RowVerdict;
    waits?: true;
    metadataRekey?: RekeyCheck | null;
    versions: {
        id: string;
        integrity: RowVerdict;
        waits?: true;
        rekey?: RekeyCheck | null;
        /* Of one under a past key: whether it is on the list that closed the key. */
        listed?: Listed;
    }[];
};
/* A version as the server hands it over: the envelope, its object's suite, and suite 1's size on the row. */
export type DriveVersionEnvelope = {
    id: string;
    objectId: string;
    contentKeyEnvelope: string;
    contentSuite: number;
    /* Suite 4 only: what its writer signed of the stored bytes (content-root.ts), as the row has it. */
    contentRoot?: string | null;
    /* Suite 1 only; null under suite 2, where the envelope carries it. */
    plaintextSize: number | null;
    /* A key change carried it as it was: it doesn't open, whatever key the file has since. */
    unopened?: boolean;
    /* The past key an earlier version is under (drive/past-versions.ts). */
    pastKey?: PastKey | null;
};
/* What the version envelope told us: the size of the file and of its thumbnail trailer. */
export type DriveContentInfo = { plaintextSize: number; thumbnailBytes: number };
export type DriveNodeEnvelopes = {
    id: string;
    parentId: string;
    parentKeyEpoch: number;
    keyEpoch: number;
    keyEnvelope: string;
    metadataVersion: number;
    metadataEnvelope: string;
    /* As `unopened` on a version, of the name. */
    metadataUnopened?: boolean;
    /* Present while a rotation runs: the previous key, at its epoch, under the previous parent key. */
    prevKeyEnvelope?: string | null;
    prevKeyEpoch?: number | null;
    prevParentKeyEpoch?: number | null;
    /* The current version, when the caller wants its sizes opened along with the name. */
    version?: DriveVersionEnvelope | null;
};
export type {
    RekeyOut,
    RotateNodeInput,
    RotatedNode,
    RotatedRecord,
    ServedRekey,
    Unopened,
} from './groups/rotation-records';
export type DriveOpenedNode =
    | { id: string; metadata: NodeMetadata; content?: DriveContentInfo | null; error?: undefined }
    | {
          id: string;
          metadata?: undefined;
          content?: undefined;
          error: string;
          unopened?: Unopened;
      };
export type DriveOpenedVersion =
    | ({ id: string; error?: undefined } & DriveContentInfo)
    | { id: string; error: string };
type BaseResults = {
    securityStart: { startLoginRequest: string; registrationRequest: string };
    securityFinish: SecurityUpdate;
    initialize: {
        recovery?: RecoveryEnvelope;
        identity?: AnyIdentityEnvelope;
        workspace?: WorkspaceSetup;
    };
    backup: { phrase: string };
    recoverFinish: {
        registrationRecord: string;
        envelope: AccountKeyEnvelope;
        recovery: RecoveryEnvelope;
        signature: string;
    };
    recoveredPhrase: { phrase: string };
    phraseRead: PhraseReading;
    remember: RememberedAccount;
    restore: { userId: string };
    registerStart: { registrationRequest: string };
    registerFinish: {
        registrationRecord: string;
        envelope: AccountKeyEnvelope;
        recovery: RecoveryEnvelope;
        identity: AnyIdentityEnvelope;
        workspace: WorkspaceSetup;
    };
    loginStart: { startLoginRequest: string };
    loginFinish: { finishLoginRequest: string };
    reauthStart: { startLoginRequest: string };
    reauthFinish: { finishLoginRequest: string };
    reauthCancel: { ok: true };
    twoStepPhrase: { signature: string };
    unlock: { userId: string };
    identityOpen: {
        keyVersion: number;
        identityVersion: 1 | 2 | 3;
        encryptionPublicKey: string;
        signingPublicKey: string;
        mlDsaPublicKey: string | null;
        kemPublicKey: string | null;
        /* The earlier identities opened beside it, oldest first. */
        history: { keyVersion: number; encryptionPublicKey: string; signingPublicKey: string }[];
    };
    /* The new version 3 identity signs the statement too, so it has no consent of its own. */
    /* `accountKeyVersion`: of the account key the new keys are sealed under, which the request names. */
    identitySucceed: {
        identity: AnyIdentityEnvelope;
        signature: string;
        consent?: string;
        accountKeyVersion: number;
    };
    identityVerifyChain: { valid: boolean; replaced: boolean };
    identityUpgrade: { identity: IdentityEnvelope };
    /* `accountKeyVersion`: of the account key it is sealed under, which the server holds it to. */
    identityUpgradeV3: {
        identity: IdentityEnvelopeV3;
        signature: string;
        accountKeyVersion: number;
    };
    identityVerifyKeys: { valid: boolean };
    /* As for `identitySucceed`. */
    settingsKeyCreate: { settingsKey: SettingsKeyEnvelope; accountKeyVersion: number };
    settingsKeyOpen: { opened: true };
    /* Null for a version 1 document, which no longer opens: treat it as no settings. */
    settingsOpen: { settings: Settings | null };
    settingsSeal: { envelope: SettingsEnvelope };
    rollbackMarksSeal: { slot: string; envelope: string };
    rollbackMarksOpen: { marks: RollbackMarks | null };
    rollbackMarksUpdate:
        | { refused: true }
        | { refused: false; marks: RollbackMarks; envelope: string; changed: boolean };
    rollbackMarksKey: { opened: boolean };
    driveLinkNoteSeal: { envelope: string };
    driveLinkNotesOpen: { notes: (string | null)[] };
    /* `record`: in a family folder, the share's record its granter signed (design 2). */
    driveSealShare: { shareEnvelope: string; record?: SignedShareRecord };
    driveOpenShare: { opened: true };
    driveSealLink: {
        linkEnvelope: string;
        secret: string;
        token: string;
        salt: string;
        secretEnvelope: string;
        record?: SignedShareRecord;
    };
    familyShareRecordCheck: { verified: boolean };
    familySharesCheck: {
        list: { listVersion: number; entries: FamilyListEntry[]; digest: string } | null;
        mark: FamilySharesMark;
    };
    /* `mark`: this device's mark once the signed version is stored, to keep only after the write succeeds. */
    familySharesSign: { document: FamilySharesDocument; mark: FamilySharesMark };
    /* Null when there is nothing to repair it by. `kept`: the record digests still on it. `mark` as familySharesSign's. */
    familySharesRepair: {
        document: FamilySharesDocument;
        mark: FamilySharesMark;
        kept: string[];
        /* The entries on the served list that what this device owes it (`ended`) takes off. */
        ended: FamilyListEntry[];
    } | null;
    driveOpenLink: { opened: true };
    driveSealReport: { envelopes: { userId: string; keyEnvelope: string }[] };
    driveOpenReport: { opened: true };
    driveOpenPageReport: { title: string; envelopes: { userId: string; keyEnvelope: string }[] };
    driveLinkSecret: { secret: string; token: string };
    driveResealLink: { linkEnvelope: string; salt: string; secretEnvelope: string };
    /* `familyShares`: in a family folder, what the batch carried and ended (design 3, "What the walker reports"). */
    driveRotateNodes: {
        nodes: RotatedNode[];
        familyShares?: {
            carried: number;
            ended: { id: string; reason: CarryReason }[];
            /* Of an item's carried ones, those made by people now removed (CarryReport `fromRemoved`); by item, none left out. */
            fromRemoved: Record<string, number>;
            /*
             * This device's mark once it has read the list this batch judged by
             * (the batch judged with the mark it was given): kept only after the
             * server takes a node of the batch. Absent when the list was refused.
             */
            mark?: FamilySharesMark;
            /*
             * When the list did not open or verify: a fresh, empty one signed by
             * this account (replaceFamilyShares), to put back at `version` (the
             * served document's, the compare-and-set), and the mark to keep once
             * it is stored. Every share and link of the batch ended
             * (`list-unreadable`).
             */
            replacement?: {
                document: FamilySharesDocument;
                version: number;
                mark: FamilySharesMark;
            };
        };
    };
    driveOpenWorkspace: { workspaceId: string; workspaceKeyVersion: number };
    driveSealDocument: { envelope: string; workspaceKeyVersion: number };
    /* `version`: the number the envelope is sealed to and opened under. */
    driveOpenDocument: { document: unknown; workspaceKeyVersion: number; version: number };
    driveReadBackup: BackupSeen;
    driveChangeBackup: BackupSeen & {
        /* Null without a record to change. */
        write: {
            applied: boolean[];
            /* Null when nothing changes. `over`: the version it was made on. */
            sealed: { over: number; envelope: string; workspaceKeyVersion: number } | null;
            /* To keep once the server took it. */
            mark: BackupMark | null;
        } | null;
    };
    driveRotateCommit: { committed: number };
    driveRotateHalves: { halves: RequestHalves | null };
    driveRotateDrop: { dropped: number };
    driveCreateNodes: {
        nodes: {
            id: string;
            keyEnvelope: string;
            metadataEnvelope: string;
            metadataSignature: string;
        }[];
    };
    driveOpenNodes: { nodes: DriveOpenedNode[] };
    driveSealMetadata: { metadataEnvelope: string; metadataSignature: string; seen: boolean };
    driveJudgeKept: {
        verdicts: KeptVerdict[];
        /* The name of each item whose name is to be sealed again. */
        names: { id: string; metadata: NodeMetadata }[];
    };
    driveLookNodes: {
        looks: LookVerdict[];
        /* The folders whose keys this walk has by now, for the server to leave out of the next look. */
        had: { nodeId: string; keyEpoch: number; changeSeq: number }[];
        /*
         * Those of the items whose envelope opens nothing as the drive is now, and whose key no ordinary
         * move puts back either (judgeKept).
         */
        shut: string[];
        /* Those a key was left out for, or not tried: what one of them doesn't open may open yet. */
        cut: string[];
    };
    driveJudgeReplaced: ReplacedLook[];
    driveSettleReplaced: ReplacedVerdict;
    driveReplacedReach: { reach: string };
    driveVerify: { nodes: DriveVerifiedNode[] };
    driveVerifyAs: { nodes: DriveVerifiedNode[] };
    driveOwnSigner: DriveOwnSigner;
    driveSignatures: SignedNow;
    driveSignaturesKeep: void;
    driveRewrapNode: { keyEnvelope: string; seen: boolean };
    driveUploadPrepare: {
        contentNonce: string;
        contentKeyEnvelope: string;
        /* The version statement signed by this account: send as `versionSignature`. Null in suite 4 (driveUploadSign). */
        versionSignature: string | null;
        /* The name of the file's key it is sealed under, which goes with it. */
        keyId: string;
        contentSuite: number;
        chunkCount: number;
        /* The whole object, trailer included: what begin declares and the store must confirm. */
        ciphertextSize: number;
        /* The sealed trailer, for the journal; null when the file has no thumbnail. */
        thumbnail: Uint8Array | null;
        /*
         * What each chunk with bytes of the file must give as `check` when it is encrypted, or null
         * for a file that wasn't hashed first. Keyed, so the journal can hold them.
         */
        checks: string[] | null;
    };
    driveUploadSign: { versionSignature: string };
    /* `well` null where it can't be told: the file's keys have changed since, or aren't here, or this account's have. */
    driveUploadLanded: { well: boolean | null };
    driveUploadHash: { hashed: boolean };
    /* `hashed`: the value names the file's hash. */
    driveUploadPhoto: { photo: string; hashed: boolean };
    driveOpenPhotos: { photos: (OpenedPhoto | null)[] };
    drivePhotoIndexSeal: { sealed: Uint8Array<ArrayBuffer> };
    drivePhotoIndexOpen: { body: Uint8Array<ArrayBuffer> | null };
    driveUploadReopen: { chunkCount: number; ciphertextSize: number };
    driveSentTakeIn: {
        node: NewId;
        version: NewId;
        keyEnvelope: string;
        metadataEnvelope: string;
        metadataSignature: string;
        contentKeyEnvelope: string;
        versionSignature: string;
        keyId: string;
    };
    /*
     * `shut`: its key, its name or its version doesn't open. `other`: it opens, as something else. `unknown`: that
     * can't be told here, for want of its folder's key or of what was sent, or in a form of a later version.
     */
    driveSentCheck: { is: 'same' | 'other' | 'shut' | 'unknown' };
    driveUploadDigest: { digest: string };
    /* `check`: of the file's own bytes in the chunk (see driveUploadPrepare); null where it is all padding. */
    /*
     * `digest`: what the chunk has to come out as again, should it be sent again. Of its own bytes, keyed; in suite 4 the
     * SHA-256 of the part as the store gets it, which goes with the request for its address, as does `md5`.
     */
    driveUploadEncrypt: { digest: string; bytes: number; check: string | null; md5?: string };
    driveSourceAttach: { size: number };
    /* The bytes it holds now: from `base` (let go of below it) to `end`. */
    driveSourceAppend: { base: number; end: number };
    driveSourceTrim: { base: number; end: number };
    driveSourceRelease: { released: boolean };
    driveUploadSend: UploadPartResult;
    driveUploadCancel: { cancelled: number };
    driveUploadForget: { forgotten: boolean };
    driveUploadRewrap: { contentKeyEnvelope: string; versionSignature: string; keyId: string };
    driveRestoreVersion: { contentKeyEnvelope: string; versionSignature: string; keyId: string };
    driveCopyFile: {
        keyEnvelope: string;
        metadataEnvelope: string;
        metadataSignature: string;
        contentKeyEnvelope: string;
        versionSignature: string;
        keyId: string;
    };
    driveThumbnailFetch: { plaintext: Uint8Array; sealed?: Uint8Array };
    /* `keyEpoch`: of the key they were opened with, which their check goes by. */
    driveOpenVersions: { versions: DriveOpenedVersion[]; keyEpoch: number };
    /* `listed`: its chunks can be read. Not in suite 4 without the list its writer signed. */
    driveDownloadOpen: { chunkCount: number; listed: boolean } & DriveContentInfo;
    driveDownloadChunk: DownloadChunkResult;
    driveDownloadClose: { closed: boolean };
    driveExportKeys: {
        nodeKey: string;
        keyEpoch: number;
        content: ({ key: string; nonce: string } & DriveContentInfo) | null;
    };
    driveStashSeal: { parts: Uint8Array<ArrayBuffer>[] };
    driveStashOpen: { parts: Uint8Array<ArrayBuffer>[] };
    driveDraftSlot: { slot: string };
    /* `workspace`: the tag of its workspace (driveDraftWorkspaceTag). */
    driveDraftSeal: { slot: string; record: string; workspace: string };
    driveDraftOpen: { draft: Draft | null };
    driveDraftWorkspaceTag: { tag: string };
    contactGuardIds: { ids: string[] };
    contactGuardSeal: { rows: { id: string; envelope: string }[] };
    contactGuardOpen: { rows: ({ contactId: string; value: unknown } | null)[] };
};
export type CryptoResults = BaseResults & GroupResults & AddLinkResults;
export type DownloadChunkResult =
    | { ok: true; plaintext: Uint8Array; index: number }
    | {
          ok: false;
          status: number;
          retryable: boolean;
          message: string;
          /*
           * It came and isn't the file's: a sent file's last chunk that doesn't open (driveSentRead), or in suite 4
           * one that isn't the chunk its writer signed for.
           */
          damaged?: true;
      };
export type DownloadChunkProgress = {
    objectId: string;
    index: number;
    loaded: number;
    total: number;
    kind: 'download';
};
export type UploadPartResult =
    | { ok: true; etag: string; bytes: number }
    | { ok: false; status: number; retryable: boolean; message: string; cancelled?: boolean };
export type UploadPartProgress = { objectId: string; index: number; loaded: number; total: number };
/* Hooks a host may pass to `handle`; only transfers use them. */
export type SessionHooks = {
    progress?: (value: UploadPartProgress | DownloadChunkProgress) => void;
    /*
     * The request's turn came: operations run one at a time, so one may wait behind another for
     * as long as that one takes (an 8 MiB chunk encrypted). A part's PUT, a chunk's or a
     * thumbnail's GET hold the line only to start: the queue moves on while the store answers. The
     * transport starts its timer here, and starts it again each time (a GET still out says so).
     */
    started?: () => void;
};
/* A personal workspace chosen by the client: its id and the creator's grant. */
export type WorkspaceSetup = { id: string; grant: WorkspaceKeyEnvelope };
type Message = {
    [K in keyof CryptoRequests]: { id: number; operation: K; input: CryptoRequests[K] };
}[keyof CryptoRequests];

/* A workspace grant sealed for another workspace than the one it is served as: never taken. */
const WORKSPACE_GRANT_ELSEWHERE =
    'This drive’s key belongs to another drive. Nothing was opened. Tell your operator if it keeps happening.';
/* A workspace grant that opens to another key than the one already held at its version: never taken. */
const WORKSPACE_GRANT_CHANGED =
    'Your drive’s key isn’t the one this browser opened. Nothing was changed. Reload, and tell your operator if it keeps happening.';

/* A part's PUT is given up after this long with no byte of it moving (then tried again). */
export const PART_SILENCE_MS = 10 * 60_000;
/* While a PUT is out, the worker tells the page it is still alive this often (under its 120 s watch). */
export const PART_HEARTBEAT_MS = 30_000;
/*
 * Reads from the store at once, each counted until what came is opened. A reader's chunks: its
 * ciphertext in memory stays at 24 MiB however many ranges a viewer asks for together, and however
 * long the queue is. Thumbnails: enough to fill a screen in a few round trips,
 * and few enough that on HTTP/1.1, where a browser opens six connections, a chunk's read is next.
 */
const CHUNKS_OUT = 3;
const THUMBNAILS_OUT = 6;

/* Whom a family folder's records are judged by, as a word that changes when any of it does: a pin, a key, a link. */
async function writersDigest(writers: readonly GroupWriter[]) {
    const sorted = [...writers].sort((a, b) => (a.userId < b.userId ? -1 : 1));
    const bytes = new TextEncoder().encode(JSON.stringify(sorted));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return encode(digest.subarray(0, 16));
}

/* A record as its row is judged (RecordJudge), from the envelope it is served with. */
type RecordToJudge = Omit<Parameters<RecordJudge>[0], 'rekeyed'>;
/* A record as a key change kept it, the key it is under, and who made that change. */
type KeptToJudge = NonNullable<Parameters<RecordJudge>[0]['rekeyed']>;
/* Whether a record's writer, or whoever changed its keys, signed in version 2 (isKeptInVersion2). */
const keptInVersion2 = ({ signature, origin }: ServedRekey) =>
    [signature, origin.signature].some((each) => longerSignature(each) !== null);
/* What is said of somebody outside a family is a listing's own word. */
const ownWord = (integrity: GroupIntegrity): RowVerdict =>
    integrity === 'key-conflict' || integrity === 'former-member' || integrity === 'untold'
        ? 'unchecked'
        : integrity;
const metadataToJudge = (statement: MetadataStatement, envelope: string) => ({
    statements: async () => metadataStatements(statement, decode(envelope)),
    signed: () => recordOfRow('metadata', statement, decode(envelope)),
});
const versionToJudge = (
    statement: VersionStatement,
    envelope: string,
    contentRoot: string | null | undefined,
) => ({
    statements: async () => versionStatements(statement, decode(envelope)),
    signed: () => recordOfRow('version', statement, decode(envelope), contentRoot),
});

/* A new account's identity, in the version the request asks for. */
const newIdentity = ({ identityV3 }: { identityV3?: boolean }) =>
    identityV3 ? createIdentityV3 : createIdentity;

/* An item's key envelope as a row has it (DriveNodeEnvelopes). */
export type SeenRow = { parentId: string; parentKeyEpoch: number; keyEnvelope: string };

export function createCryptoSession() {
    const security = createSecurityChange();
    let generation = 0;
    let queue = Promise.resolve();
    const pending = new Set<(error: Error) => void>();
    let accountKeyVersion = 1;
    let password = '';
    let state = '';
    let phase: 'idle' | 'register' | 'login' | 'unlock' = 'idle';
    let exportKey = '';
    // The re-authentication's own OPAQUE state: never the sign-in's, never the root's.
    let reauthPassword = '';
    let reauthState = '';
    // The phrase a reset made, until the client takes it (`recoveredPhrase`). Kept apart from
    // what `clearState` drops: the reset's own tidying-up runs before it can be asked for.
    let resetPhrase = '';
    let accountKey: Uint8Array<ArrayBuffer> | undefined;
    let unlockedUserId: string | null = null;
    /*
     * Drive keys and the family write rules that hold them (area-ledger.ts,
     * the Rust core's twin): every workspace and node key this session opened,
     * which of them a write may use, and each group area's write version. The
     * group session (below) tells it which workspaces are areas.
     */
    const ledger = createAreaLedger();
    const {
        isArea,
        dropWorkspace,
        nodeKey,
        keyAtEpoch,
        refuseOwnWorkspace,
        rootOf,
        writableNodeKey,
        wrapKeyFor,
        requireWritable,
        rememberNodeKey,
        rememberPrevNodeKey,
        currentKeyOf,
    } = ledger;
    /*
     * The open identity: its X25519 and ML-KEM private keys, which open what
     * was sealed to it, and its Ed25519 signing key, which signs every write,
     * share and succession. All of it dies with a lock.
     */
    let identityKey:
        | {
              userId: string;
              keyVersion: number;
              key: Uint8Array<ArrayBuffer>;
              publicKey: string;
              signingPublicKey: string;
              signingKey: Uint8Array<ArrayBuffer>;
              kem: { publicKey: string; secretKey: Uint8Array<ArrayBuffer> } | null;
              identityVersion: 1 | 2 | 3;
              /* From version 2 on: the other half of every hybrid signature. */
              mlDsa: { publicKey: string; secretKey: Uint8Array<ArrayBuffer> } | null;
              /* From version 2 on: the keys statement the identity was opened with. */
              keysSignature: string | null;
          }
        | undefined;
    /* The lattice halves that held in this session: a check still out as it ends adds to the one it began with. */
    let heldHalves = createHeldHalves();
    /* What this account signed in this session: a batch is made of nothing else, and a lock leaves it behind. */
    let ownSignatures = createOwnSignatures(heldHalves);
    /*
     * Earlier identities of the account, oldest first: what shares sealed
     * before a succession open with. `served` is a version 2 or 3 identity's
     * public keys (null for version 1), proven the account's own when it was
     * opened: what a group roster's entry for this account may name.
     */
    let identityHistory: {
        keyVersion: number;
        key: Uint8Array<ArrayBuffer>;
        publicKey: string;
        signingPublicKey: string;
        kem: { publicKey: string; secretKey: Uint8Array<ArrayBuffer> } | null;
        served: ServedIdentity | null;
        /* The keys this account's own upgrade replaced, still sealed: what `asListed` signs with. */
        upgraded?: IdentityEnvelope;
    }[] = [];
    /*
     * An earlier identity's public keys as one of this account's own, for a
     * roster entry to be checked against: only a version 2 identity whose
     * ML-DSA key opens under the root and whose keys statement holds; else
     * none, and no entry naming it is taken as this account's.
     */
    async function ownServed(
        root: Uint8Array<ArrayBuffer>,
        userId: string,
        envelope: IdentityEnvelope,
    ): Promise<ServedIdentity | null> {
        if (envelope.version !== 2) return null;
        try {
            (await openIdentityMlDsaKey(root, userId, envelope))?.secretKey.fill(0);
            const served = publicIdentity(envelope);
            return (await verifyIdentityKeys(userId, served)) ? served : null;
        } catch {
            return null;
        }
    }
    function forgetIdentity() {
        identityKey?.key.fill(0);
        identityKey?.signingKey.fill(0);
        identityKey?.kem?.secretKey.fill(0);
        identityKey?.mlDsa?.secretKey.fill(0);
        identityKey = undefined;
        for (const earlier of identityHistory) {
            earlier.key.fill(0);
            earlier.kem?.secretKey.fill(0);
        }
        identityHistory = [];
    }
    /* The settings key, opened under the root: what settings version 2 is sealed under. */
    let settingsKey: { userId: string; key: Uint8Array<ArrayBuffer> } | undefined;
    function forgetSettingsKey() {
        settingsKey?.key.fill(0);
        settingsKey = undefined;
    }
    /* The stash key, derived once per unlock and dropped with the Drive keys. */
    let stashKey: { userId: string; key: Promise<CryptoKey> } | undefined;
    function ownStashKey(userId: string) {
        if (!accountKey || unlockedUserId !== userId)
            throw new CryptoError('Unlock your account first.');
        if (stashKey?.userId !== userId) {
            const root = accountKey.slice();
            const key = deriveStashKey(root, userId).finally(() => root.fill(0));
            const held = { userId, key };
            stashKey = held;
            // A failed derivation isn't kept for the next call.
            key.catch(() => {
                if (stashKey === held) stashKey = undefined;
            });
        }
        return stashKey.key;
    }
    function openedIdentity() {
        if (!identityKey) throw new CryptoError('Open your identity first.');
        return {
            keyVersion: identityKey.keyVersion,
            identityVersion: identityKey.identityVersion,
            encryptionPublicKey: identityKey.publicKey,
            signingPublicKey: identityKey.signingPublicKey,
            mlDsaPublicKey: identityKey.mlDsa?.publicKey ?? null,
            kemPublicKey: identityKey.kem?.publicKey ?? null,
            history: identityHistory.map((earlier) => ({
                keyVersion: earlier.keyVersion,
                encryptionPublicKey: earlier.publicKey,
                signingPublicKey: earlier.signingPublicKey,
            })),
        };
    }
    /* The open identity's hybrid signing keys: what signs shares and successions. */
    function hybridKeys() {
        if (!identityKey) throw new CryptoError('Open your identity first.');
        if (!identityKey.mlDsa)
            throw new CryptoError('Your keys need upgrading first. Unlock again and retry.');
        return { signingKey: identityKey.signingKey, mlDsaSecretKey: identityKey.mlDsa.secretKey };
    }
    /* The same, with the key version a share to or from version 3 keys names. */
    const granterKeys = () => ({ ...hybridKeys(), keyVersion: identityKey!.keyVersion });
    /*
     * `sign` with the keys this account's entry on the family's member list names. That is the open
     * identity, but for the time between this account's upgrade and the roster that puts its new
     * keys on the list: until then what it signs for the family counts only under the ones the
     * upgrade replaced (docs/identity-v3-design.md 3). Those are opened for this alone and zeroed
     * after it. Keys replaced in any other way sign nothing.
     */
    async function asListed<T>(
        chain: AcceptedRosters,
        sign: (signer: ListedSigner) => Promise<T>,
    ): Promise<T> {
        const present = { keys: hybridKeys(), mlDsaPublicKey: identityMlDsaPublicKey() };
        const { userId } = identityKey!;
        const listed = rosterEntry(chain.roster, userId)?.keyVersion;
        const envelope = identityHistory.find((earlier) => earlier.keyVersion === listed)?.upgraded;
        if (!envelope) return sign(present);
        if (!accountKey || unlockedUserId !== userId)
            throw new CryptoError('Unlock your account first.');
        const root = accountKey.slice();
        const own = await openOwnIdentityKeys(root, userId, envelope).finally(() => root.fill(0));
        try {
            return await sign({
                keys: { signingKey: own.signingKey, mlDsaSecretKey: own.mlDsaSecretKey! },
                mlDsaPublicKey: decodeMlDsaPublicKey(envelope.mlDsa!.publicKey),
            });
        } finally {
            for (const secret of Object.values(own)) secret?.fill(0);
        }
    }
    /* The open identity's ML-DSA public key, which its hybrid signatures verify under. */
    function identityMlDsaPublicKey() {
        if (!identityKey?.mlDsa)
            throw new CryptoError('Your keys need upgrading first. Unlock again and retry.');
        return decodeMlDsaPublicKey(identityKey.mlDsa.publicKey);
    }
    /* The key a reporter sealed to this operator, now or before their own upgrade. */
    async function openReport(keyEnvelope: string, ctx: AnyReportContext) {
        if (!identityKey || identityKey.userId !== ctx.operatorUserId)
            throw new CryptoError('Open your identity first.');
        return openReportWithAny(decode(keyEnvelope), granteeIdentities(), ctx);
    }
    /* The open identity as it signs records (own-signatures.ts). */
    function recordSigner(): OwnSigner {
        if (!identityKey) throw new CryptoError('Open your identity first.');
        const { userId, keyVersion, signingKey, identityVersion, mlDsa } = identityKey;
        if (identityVersion !== 3) return { userId, keyVersion, signingKey, mlDsa: null };
        if (!mlDsa)
            throw new CryptoError('Your keys need upgrading first. Unlock again and retry.');
        return { userId, keyVersion, signingKey, mlDsa };
    }
    /* A record signed by the open identity, in the form and the version it takes, base64url. */
    const signMetadata = (
        statement: MetadataStatement,
        envelope: Uint8Array,
        form?: SignatureForm,
    ) => ownSignatures.sign(recordSigner(), recordOfRow('metadata', statement, envelope), form);
    /* `contentRoot`: of a file in suite 4, whatever it is put down as anew; null for one stored here now. */
    const signVersion = (
        statement: VersionStatement,
        envelope: Uint8Array,
        contentRoot: string | null | undefined,
        form?: SignatureForm,
    ) =>
        ownSignatures.sign(
            recordSigner(),
            recordOfRow('version', statement, envelope, contentRoot),
            form,
        );
    /*
     * The keys a check accepts: the caller's, and this account's own (its
     * current key, and its earlier ones as retired), proven when the identity
     * was opened. No trust set, or one with a key that does not read, is
     * refused outright rather than checked against in part: the caller shows
     * every record as unchecked, and a rotation or copy stops and retries.
     */
    function trustSet(signers: DriveSigners | null | undefined, self?: DriveOwnSigner) {
        if (!signers || typeof signers !== 'object')
            throw new CryptoError(
                'HushOS couldn’t load the people you trust, so nothing was checked. Try again.',
            );
        if (!self && !identityKey) throw new CryptoError('Open your identity first.');
        const trusted = new Map<string, TrustedSigner>();
        for (const [userId, keys] of Object.entries(signers))
            try {
                trusted.set(userId.toLowerCase(), {
                    current: decode(keys.current, 32),
                    retired: keys.retired.map((key) => decode(key, 32)),
                    ...(keys.seen === true ? { seen: true } : {}),
                    onlyVersion2: (keys.onlyVersion2 ?? []).map((key) => decode(key, 32)),
                });
            } catch {
                throw new CryptoError(
                    'HushOS couldn’t read the keys of someone you trust, so nothing was checked.',
                );
            }
        const own = self ?? ownSigner();
        try {
            trusted.set(own.userId.toLowerCase(), {
                current: decode(own.current, 32),
                retired: own.retired.map((key) => decode(key, 32)),
            });
            for (const [userId, keys] of Object.entries(own.onlyVersion2 ?? {})) {
                const known = trusted.get(userId.toLowerCase());
                if (known)
                    known.onlyVersion2 = [
                        ...(known.onlyVersion2 ?? []),
                        ...keys.map((key) => decode(key, 32)),
                    ];
            }
        } catch {
            throw new CryptoError(
                'Your own signing key could not be read, so nothing was checked.',
            );
        }
        return trusted;
    }
    /*
     * What driveVerify checks before any signature: never a family folder, whose records are
     * judged only as its member list says (groupVerify), since by personal pins alone a former
     * member's record could read verified and be signed again as this person's own; and a trust
     * set that reads. A pool helper's ledger is empty, so this runs in the keyed worker before
     * the helpers are told anything (driveOwnSigner), and again wherever it can tell.
     */
    function verifyPreflight(
        workspaceId: string,
        signers: DriveSigners | null | undefined,
        self?: DriveOwnSigner,
    ) {
        if (isArea(workspaceId))
            throw new CryptoError('A family folder is checked only with the family’s member list.');
        return trustSet(signers, self);
    }
    /* This account's own signing keys, public, from the open identity. */
    function ownSigner(): DriveOwnSigner {
        if (!identityKey) throw new CryptoError('Open your identity first.');
        const { userId } = identityKey;
        const never = onlyVersion2(ownPairs());
        return {
            userId,
            current: identityKey.signingPublicKey,
            retired: identityHistory.map((earlier) => earlier.signingPublicKey),
            ...(never.length ? { onlyVersion2: { [userId]: never } } : {}),
        };
    }
    /* Its pairs for version 2: of each identity on version 3, proven its own when it was opened. */
    function ownPairs(): SignerPairs {
        const pair = (keys: {
            keyVersion: number;
            signingPublicKey: string;
            mlDsaPublicKey: string;
        }) =>
            isMlDsa87PublicKey(keys.mlDsaPublicKey)
                ? {
                      keyVersion: keys.keyVersion,
                      signingPublicKey: keys.signingPublicKey,
                      mlDsaPublicKey: keys.mlDsaPublicKey,
                  }
                : null;
        const { mlDsa } = identityKey!;
        return {
            current: mlDsa && pair({ ...identityKey!, mlDsaPublicKey: mlDsa.publicKey }),
            retired: identityHistory.flatMap(({ served }) => (served && pair(served)) ?? []),
        };
    }
    /*
     * The pairs version 2 is checked with, per account: this one's own, and those of the people `writers` brings
     * keys of, as far as the pins bear them out. Somebody without a pin has none, and is an unknown signer.
     */
    async function pairsKnown(signers: DriveSigners, writers: readonly ServedWriter[] = []) {
        const known = new Map<string, { pairs: SignerPairs; seen: boolean }>();
        const pins = new Map(
            Object.entries(signers).map(([userId, keys]) => [userId.toLowerCase(), keys]),
        );
        const me = identityKey!.userId.toLowerCase();
        for (const served of writers) {
            const userId = served.id.toLowerCase();
            const keys = pins.get(userId);
            if (!keys?.pin) continue;
            const pairs = await pairsOf(userId, keys.pin, served);
            known.set(userId, { pairs, seen: keys.seen === true });
        }
        // Over whatever the server says of this account.
        known.set(me, { pairs: ownPairs(), seen: false });
        return known;
    }
    /*
     * Somebody with all that is known of their keys, each under its key version: this account as itself, anybody else
     * by this person's pin of them and what `writers` brings to it. Null for nobody trusted. It is asked only for what
     * is in version 2, and once for all of somebody's records, since links are checked for it.
     */
    function peopleKnown(
        trusted: Map<string, TrustedSigner>,
        signers: DriveSigners,
        writers: readonly ServedWriter[] = [],
    ) {
        const { userId, keyVersion, signingPublicKey, mlDsa } = identityKey!;
        const own: PersonKeys = {
            current: { keyVersion, signingPublicKey, mlDsaPublicKey: mlDsa?.publicKey ?? null },
            retired: identityHistory.map((earlier) => ({
                keyVersion: earlier.keyVersion,
                signingPublicKey: earlier.signingPublicKey,
                mlDsaPublicKey: earlier.served?.mlDsaPublicKey ?? null,
            })),
        };
        const pins = new Map(
            Object.entries(signers).map(([id, { pin }]) => [id.toLowerCase(), pin]),
        );
        const brought = new Map(writers.map((writer) => [writer.id.toLowerCase(), writer]));
        type Known = Vouched & { pinned?: true };
        const found = new Map<string, Promise<Known | null>>();
        const look = async (id: string): Promise<Known | null> => {
            const signer = trusted.get(id);
            if (!signer) return null;
            if (id === userId.toLowerCase()) return { signer, keys: own };
            const pin = pins.get(id);
            if (!pin) return { signer, keys: null };
            const served = brought.get(id) ?? { mlDsaPublicKey: null, links: [] };
            return { signer, keys: await keysOfPin(id, pin, served), pinned: true };
        };
        return async (whose: string | null) => {
            if (!whose) return null;
            const id = whose.toLowerCase();
            const known = found.get(id) ?? look(id);
            found.set(id, known);
            return known;
        };
    }
    /* What a helper is told beside the trust set: this account's keys, and whose never signed version 1. */
    function toldOf(known: Awaited<ReturnType<typeof pairsKnown>>): DriveOwnSigner {
        const { userId, current, retired } = ownSigner();
        const never: Record<string, string[]> = {};
        for (const [whose, { pairs }] of known) {
            const keys = onlyVersion2(pairs);
            if (keys.length) never[whose] = keys;
        }
        return {
            userId,
            current,
            retired,
            ...(Object.keys(never).length ? { onlyVersion2: never } : {}),
        };
    }
    /*
     * One record's verdict, as a reading shows it. A signature present but
     * unreadable is one that cannot hold; a check that throws is `unchecked`.
     */
    async function checkRecord(
        trusted: Map<string, TrustedSigner>,
        statements: () => Promise<StatementForms>,
        signer: string | null,
        signature: string | null,
    ): Promise<Integrity> {
        let bytes: Uint8Array | null = null;
        if (signature)
            try {
                bytes = decode(signature);
            } catch {
                bytes = new Uint8Array(0);
            }
        try {
            return await integrityOf(
                statements,
                bytes,
                signer ? trusted.get(signer.toLowerCase()) : undefined,
            );
        } catch {
            return 'unchecked';
        }
    }
    /*
     * A record's own signature, in whichever version it is, against the people one person trusts: what a listing
     * shows, and what a copy or a key change of one's own goes by. `known` null: in a helper, which has no pairs.
     *
     * `kept` is the same of a record a key change locked again, where one of its two signatures is in version 2: who
     * wrote it is then its origin's to say (docs/identity-v3-design.md 4), here as in a family folder. In version 1 a
     * drive of one's own has no origins (rekeyedFor), and a row is read by its own columns.
     */
    function rowReader(
        trusted: Map<string, TrustedSigner>,
        known: Awaited<ReturnType<typeof pairsKnown>> | null,
        signers: DriveSigners,
        halves?: ServedHalves,
        writers?: readonly ServedWriter[],
    ) {
        const people = known && peopleKnown(trusted, signers, writers);
        const served = proofsIn(halves);
        const held = heldHalves;
        const inVersionTwo = async (
            { signed, signer }: RecordToJudge,
            signature: Uint8Array,
            proofOf: ProofOf,
            writer: TrustedWriter | null,
        ): Promise<RowVerdict> => {
            const id = signer?.toLowerCase();
            let record: SignedRecord;
            try {
                record = signed();
            } catch (error) {
                return error instanceof CryptoError ? 'bad-signature' : 'unchecked';
            }
            return versionTwoIntegrity(
                { signed: record, signerId: signer, signature, proof: proofOf(edHalf(signature)) },
                id !== undefined && trusted.has(id) ? { writer } : null,
                held,
            );
        };
        const pairsAt = (signer: string | null) => {
            const id = signer?.toLowerCase();
            const theirs = id === undefined ? undefined : known?.get(id);
            return theirs ? { writer: writerOf(id!, theirs.pairs, theirs.seen) } : null;
        };
        const read = async (record: RecordToJudge): Promise<RowVerdict> => {
            const { statements, signer, signature } = record;
            const stored = longerSignature(signature);
            if (!stored) return checkRecord(trusted, statements, signer, signature);
            // The keyed worker's to check, which knows the pairs.
            if (!known) throw new CryptoError('A version 2 record is checked where its keys are.');
            return inVersionTwo(record, stored, served, pairsAt(signer)?.writer ?? null);
        };
        /*
         * The same with what `unchecked` leaves open (DriveVerifiedNode's `waits`). Somebody whose lattice key wasn't
         * brought is checked by the Ed25519 key their pin has: one that fails there is wrong whatever comes.
         */
        const readFor = async (
            record: RecordToJudge,
        ): Promise<{ integrity: RowVerdict; waits?: true }> => {
            const integrity = await read(record);
            const stored = longerSignature(record.signature);
            if (integrity !== 'unchecked' || !stored) return { integrity };
            // Whose account is gone from the row: no half that comes says who they were.
            if (!record.signer) return { integrity };
            // It speaks of the change, not of who wrote it, whatever comes.
            if (isKeyChange(stored)) return { integrity };
            let writer = pairsAt(record.signer);
            if (!writer) {
                const id = record.signer.toLowerCase();
                const pin = Object.entries(signers).find(([one]) => one.toLowerCase() === id)?.[1]
                    .pin;
                if (!pin) return { integrity };
                const keys = await keysOfPin(id, pin, { mlDsaPublicKey: null, links: [] });
                const by = {
                    kind: 'account' as const,
                    userId: id,
                    keyVersion: namedVersion(stored),
                };
                const pair =
                    keys &&
                    by.keyVersion &&
                    versionOnePair({ ...by, keyVersion: by.keyVersion }, keys);
                // One the pin hasn't heard of, which a link may lead to.
                if (!pair) return { integrity, waits: true };
                writer = { writer: pair };
            }
            const half = await inVersionTwo(record, stored, edAlone, writer.writer);
            if (half === 'bad-signature') return { integrity: half };
            return half === 'unchecked' ? { integrity } : { integrity, waits: true };
        };
        const keptBy = async ({ record, nodeKey, rekeyer }: KeptToJudge, proofOf: ProofOf) => {
            if (!people) throw new CryptoError('A version 2 record is checked where its keys are.');
            // No member list speaks for anybody here: each is who this person has them for. By the Ed25519 half alone
            // a larger key that isn't here is no matter.
            const named = async (id: string | null) => {
                const known = await people(id);
                const keys = known?.keys && proofOf === edAlone ? withAnyLarger(known.keys) : null;
                return {
                    trust: { trust: 'outside' as const },
                    personal: known && keys ? { ...known, keys } : known,
                };
            };
            const by = {
                origin: await named(record.origin.signerId),
                rekeyer: await named(rekeyer),
            };
            const id = rekeyer?.toLowerCase() ?? null;
            const said = await groupKeptIntegrity(record, nodeKey, id, by, proofOf, held);
            return {
                origin: ownWord(said.origin.integrity),
                rekeyer: ownWord(said.rekeyer.integrity),
                bound: said.bound,
            };
        };
        const kept = (of: KeptToJudge) => keptBy(of, served);
        /* Whether a pin hasn't heard of the keys a signature names, which a link may lead to. */
        const unheardOf = async (whose: string | null, keyVersion: number | null) => {
            const known = await people?.(whose);
            if (!known?.pinned || keyVersion === null) return false;
            const all = known.keys ? [known.keys.current, ...known.keys.retired] : [];
            return !all.some((keys) => keys.keyVersion === keyVersion);
        };
        /* The same with what each of the two leaves open, as `readFor` says it of a record's own signature. */
        const keptFor = async (
            of: KeptToJudge,
        ): Promise<{ integrity: RowVerdict; waits?: true; rekey: RekeyCheck }> => {
            const { origin, rekeyer, bound } = await kept(of);
            const alone = [origin, rekeyer].includes('unchecked')
                ? await keptBy(of, edAlone)
                : null;
            const { rekeySignature, origin: was } = of.record;
            // A change of keys said to be somebody's work, which neither can be told of whatever comes.
            const never = !!was.signature && isKeyChange(was.signature);
            const open = async (
                said: RowVerdict,
                byHalf: RowVerdict | undefined,
                whose: string | null,
                signature: Uint8Array | null,
                wrong: boolean,
            ): Promise<{ integrity: RowVerdict; waits?: true }> => {
                if (said !== 'unchecked') return { integrity: said };
                // Wrong whatever comes.
                if (byHalf === 'bad-signature' && wrong) return { integrity: byHalf };
                const waits =
                    !never &&
                    (byHalf !== 'unchecked' ||
                        (await unheardOf(whose, signature && namedVersion(signature))));
                return { integrity: said, ...(waits ? { waits } : {}) };
            };
            const { integrity: by, ...waits } = await open(
                rekeyer,
                alone?.rekeyer,
                of.rekeyer,
                rekeySignature,
                true,
            );
            // Of a record that isn't bound to the present one it isn't the writer's signature that is wrong: that whoever
            // changed the keys kept it so is for their own half to say.
            const wrong = alone?.bound === true;
            return {
                ...(await open(origin, alone?.origin, was.signerId, was.signature, wrong)),
                rekey: { rekeyer: by, bound, ...waits },
            };
        };
        /* How a list of version 2 is checked that closes a past key. */
        const listsOf = async (userId: string) =>
            listsInVersion2((await people?.(userId))?.keys, served, held);
        /* The same by its Ed25519 half, which says only whether one waits: as `unchecked` where it doesn't. */
        const listsAlone = async (userId: string): Promise<ListCheck> => {
            const keys = (await people?.(userId))?.keys;
            const check = listsInVersion2(keys && withAnyLarger(keys), edAlone);
            return async (list, listed, signature) => {
                if (await unheardOf(userId, list.signer.keyVersion)) return null;
                return check ? check(list, listed, signature) : 'unchecked';
            };
        };
        return { read, readFor, kept, keptFor, listsOf, listsAlone, people };
    }
    /* Whom `signers` trusts and the reader of what they signed, by all that is known of their keys. */
    async function trustedReader(input: {
        signers: DriveSigners;
        writers?: ServedWriter[];
        halves?: ServedHalves;
    }) {
        // Before anything waits: a trust set that doesn't read is refused.
        trustSet(input.signers);
        const known = await pairsKnown(input.signers, input.writers);
        const trusted = trustSet(input.signers, toldOf(known));
        const reader = rowReader(trusted, known, input.signers, input.halves, input.writers);
        return { trusted, ...reader };
    }
    /*
     * The identities a share sealed to this account may have been sealed to:
     * the one named, or the current one and then the earlier ones, newest first.
     */
    function granteeIdentities(keyVersion?: number | null) {
        if (!identityKey) throw new CryptoError('Open your identity first.');
        const all = [identityKey, ...[...identityHistory].reverse()].map((identity) => ({
            keyVersion: identity.keyVersion,
            publicKey: decode(identity.publicKey, 32),
            privateKey: identity.key,
            kemSecretKey: identity.kem?.secretKey ?? null,
        }));
        if (keyVersion === undefined || keyVersion === null) return all;
        const named = all.filter((identity) => identity.keyVersion === keyVersion);
        if (named.length === 0)
            throw new CryptoError('This share was sealed to keys this device does not hold.');
        return named;
    }
    type Upload = {
        workspaceId: string;
        contentKey: Uint8Array<ArrayBuffer>;
        contentNonce: Uint8Array<ArrayBuffer>;
        plaintextSize: number;
        /* The file and, under suite 3, its padding: what the chunks cover. */
        contentLength: number;
        chunkCount: number;
        thumbnailBytes: number;
        /* The sealed trailer, appended to the last chunk when it is encrypted. */
        thumbnail: Uint8Array<ArrayBuffer> | null;
        requests: Map<number, XMLHttpRequest>;
        /* Encrypted, journaled, not yet sent. Bounded by the caller's pool of parts in flight. */
        encrypted: Map<number, Uint8Array<ArrayBuffer>>;
        /* The file's hash as it is encrypted; null where it was read before, or opened again part-way. */
        sent: SentHash | null;
        /* In suite 4: its parts as its version is signed for them, and the record that is signed. */
        signed: SignedFile | null;
    };
    type SignedFile = {
        parts: SignedUpload;
        nodeId: string;
        versionId: string;
        envelope: Uint8Array;
    };
    const uploads = new Map<string, Upload>();
    /*
     * One object's upload as prepare makes it: a nonce of its own, and the trailer sealed now, so the
     * envelope and the declared size are final before a byte leaves; a thumbnail over the cap is
     * simply dropped.
     */
    async function newUpload(
        contentKey: Uint8Array<ArrayBuffer>,
        input: {
            workspaceId: string;
            objectId: string;
            plaintextSize: number;
            thumbnail?: Uint8Array | null;
        },
        suite: number = CONTENT_SUITE,
    ): Promise<Upload & { thumbnailHash: Uint8Array | null }> {
        const { workspaceId, objectId, plaintextSize } = input;
        const contentNonce = generateContentNonce();
        const webp =
            input.thumbnail?.byteLength && input.thumbnail.byteLength <= THUMBNAIL_MAX_BYTES
                ? new Uint8Array(input.thumbnail)
                : null;
        const at = { workspaceId, objectId, plaintextSize };
        const made =
            webp && suite === SIGNED_CONTENT_SUITE
                ? await encryptSignedThumbnail(webp, contentKey, contentNonce, at)
                : null;
        const thumbnail =
            made?.sealed ??
            (webp
                ? ((await encryptThumbnail(webp, contentKey, contentNonce, {
                      ...at,
                      suite,
                  })) as Uint8Array<ArrayBuffer>)
                : null);
        const thumbnailBytes = webp?.byteLength ?? 0;
        webp?.fill(0);
        const length = contentLength(suite, plaintextSize, thumbnailBytes);
        return {
            workspaceId,
            contentKey,
            contentNonce,
            plaintextSize,
            contentLength: length,
            chunkCount: chunkCount(length),
            thumbnailBytes,
            thumbnail,
            thumbnailHash: made?.hash ?? null,
            requests: new Map(),
            encrypted: new Map(),
            sent: null,
            signed: null,
        };
    }
    /* Signed for every part of it. */
    async function signUpload(
        { workspaceId, signed }: Upload,
        objectId: string,
        form: SignatureForm = 'ordinary',
    ) {
        if (!signed) throw new CryptoError('This upload is no longer prepared. Start it again.');
        const { parts, nodeId, versionId, envelope } = signed;
        const contentSuite = SIGNED_CONTENT_SUITE;
        const statement = { workspaceId, nodeId, versionId, objectId, contentSuite };
        return signVersion(statement, envelope, await parts.root(), form);
    }
    /* New files read before begin (driveUploadHash), by object: kept over every begin of an attempt. */
    const hashes = new Map<string, FileHash>();
    /* Content keys driveUploadPhoto minted, by object, until prepare takes them up. */
    const staged = new Map<string, Uint8Array<ArrayBuffer>>();
    function forgetStaged(objectId: string) {
        staged.get(objectId)?.fill(0);
        staged.delete(objectId);
    }
    const photoOwner = () =>
        accountKey && unlockedUserId ? { userId: unlockedUserId, accountKey } : null;
    /* The object the reader opened, which every chunk's decryption is bound to, and its version's record. */
    type Download = StoredContent & {
        chunkCount: number;
        /*
         * Suite 4's list, once it is there and held to the root its row had as it was opened: no chunk opens without.
         * `making`: of a file whose server has none.
         */
        list: { root: string; held: CheckedHashes | null; making: HashMaker | null } | null;
        /* Aborted when the reader closes: its reads from the store, out or waiting for a slot. */
        closed: AbortController;
        /* Its reads from the store, so many at a time (CHUNKS_OUT). */
        slot: ReturnType<typeof slots>;
        /*
         * Told whether its last chunk opened (driveSentRead). A reader with one only proves its file:
         * nothing it reads leaves the worker.
         */
        whole?: (opened: boolean) => void;
    };
    /* By reader, never by object: two readers of one object hold a key each. */
    const downloads = new Map<string, Download>();
    const madeLists = createMadeLists();

    function closeDownload(reader: string) {
        const download = downloads.get(reader);
        if (!download) return false;
        download.closed.abort();
        download.contentKey.fill(0);
        downloads.delete(reader);
        return true;
    }

    /* Thumbnails' reads from the store, all of them stopped together (a lock, another account). */
    let thumbnailReads = new AbortController();
    const thumbnailSlot = slots(THUMBNAILS_OUT);
    function stopThumbnails() {
        thumbnailReads.abort();
        thumbnailReads = new AbortController();
    }

    /*
     * A cancel, by upload: the arrival number it came with, for every part (`all`) or for one.
     * A send that arrived before it finds it on its turn and goes nowhere; one asked for after
     * it (a resume) goes out as usual.
     */
    const cancels = new Map<string, { all: number; parts: Map<number, number> }>();
    function cancelUpload(input: CryptoRequests['driveUploadCancel'], arrival: number) {
        const { objectId, index } = input;
        const mark = cancels.get(objectId) ?? { all: 0, parts: new Map<number, number>() };
        if (index === undefined) mark.all = arrival;
        else mark.parts.set(index, arrival);
        cancels.set(objectId, mark);
        const upload = uploads.get(objectId);
        if (!upload) return { cancelled: 0 };
        let cancelled = 0;
        // One part, sealed and never sent: it goes. The browser has the bytes of one on its way.
        if (index !== undefined && !upload.requests.has(index)) {
            upload.encrypted.get(index)?.fill(0);
            upload.encrypted.delete(index);
        }
        for (const [part, request] of upload.requests) {
            if (index !== undefined && part !== index) continue;
            request.abort();
            cancelled++;
        }
        return { cancelled };
    }
    /*
     * One part's PUT. It throws before anything goes out (no such upload, no such chunk, that
     * part already on its way) and rejects if the browser will not send it; once the request is
     * sent it only ever resolves, with the store's answer or why there was none.
     * The bytes are taken when the request is sent, so zeroing the chunk afterwards (a forget,
     * a lock) cannot change what the store receives.
     */
    function sendPart(
        input: CryptoRequests['driveUploadSend'],
        hooks: SessionHooks,
    ): Promise<UploadPartResult> {
        const { objectId, index, url, headers = [] } = input;
        // One it doesn't know may ask for what the store then does with the file.
        if (headers.some(({ name }) => !PART_HEADERS.has(name)))
            throw new CryptoError('HushOS answered with something this app can’t read.');
        const upload = uploads.get(objectId);
        if (!upload) throw new CryptoError('This upload is no longer prepared. Start it again.');
        const ciphertext = upload.encrypted.get(index);
        if (!ciphertext) throw new CryptoError('This chunk was not encrypted yet.');
        // One PUT a part at a time: a second beside it would be out of reach of a cancel, a forget
        // or a lock, which abort the request they find here.
        if (upload.requests.has(index))
            throw new CryptoError('This part is already on its way to the store.');
        return new Promise<UploadPartResult>((resolve, reject) => {
            const request = new XMLHttpRequest();
            upload.requests.set(index, request);
            const total = ciphertext.byteLength;
            let loaded = 0;
            let stalled = false;
            // Given up only after a long silence: parts share the line, so a slow one that still
            // moves may take far longer than any fixed deadline would allow.
            let quiet: ReturnType<typeof setTimeout> | undefined;
            const moved = () => {
                clearTimeout(quiet);
                quiet = setTimeout(() => {
                    stalled = true;
                    request.abort();
                }, PART_SILENCE_MS);
            };
            // The page watches the worker, not the line: while the PUT is out (or waits in the
            // browser for a connection), the worker says it is still here, with what has gone.
            const beat = setInterval(
                () => hooks.progress?.({ objectId, index, loaded, total }),
                PART_HEARTBEAT_MS,
            );
            const done = (result: UploadPartResult) => {
                clearTimeout(quiet);
                clearInterval(beat);
                // Only its own: the part may have been sealed anew and sent again since.
                if (upload.requests.get(index) === request) upload.requests.delete(index);
                // Sent or given up: the ciphertext is not kept around either way.
                if (result.ok || !result.cancelled) {
                    ciphertext.fill(0);
                    if (upload.encrypted.get(index) === ciphertext) upload.encrypted.delete(index);
                }
                resolve(result);
            };
            request.upload.onprogress = (event) => {
                loaded = event.loaded;
                moved();
                hooks.progress?.({ objectId, index, loaded, total });
            };
            request.onload = () => {
                const etag = request.getResponseHeader('ETag');
                if (request.status >= 200 && request.status < 300 && etag)
                    done({ ok: true, etag, bytes: ciphertext.byteLength });
                else
                    done({
                        ok: false,
                        status: request.status,
                        retryable:
                            request.status === 0 ||
                            request.status === 408 ||
                            request.status === 429 ||
                            request.status >= 500,
                        message:
                            !etag && request.status < 300
                                ? 'The storage server did not return an ETag. Check its CORS settings.'
                                : `The storage server answered ${request.status}.`,
                    });
            };
            request.onerror = () =>
                done({
                    ok: false,
                    status: 0,
                    retryable: true,
                    message: 'The connection dropped.',
                });
            request.ontimeout = () =>
                done({
                    ok: false,
                    status: 0,
                    retryable: true,
                    message: 'The storage server timed out.',
                });
            request.onabort = () =>
                done(
                    stalled
                        ? {
                              ok: false,
                              status: 0,
                              retryable: true,
                              message: 'The storage server timed out.',
                          }
                        : {
                              ok: false,
                              status: 0,
                              retryable: true,
                              message: 'Paused.',
                              cancelled: true,
                          },
                );
            try {
                request.open('PUT', url, true);
                request.setRequestHeader('Content-Type', 'application/octet-stream');
                for (const { name, value } of headers) request.setRequestHeader(name, value);
                request.send(ciphertext);
                moved();
            } catch (error) {
                // Never went out (an address the browser refuses): the caller hears why.
                clearTimeout(quiet);
                clearInterval(beat);
                if (upload.requests.get(index) === request) upload.requests.delete(index);
                reject(
                    error instanceof CryptoError
                        ? error
                        : new CryptoError('This part could not be sent to the store.'),
                );
            }
        });
    }

    /*
     * A turn on the queue for work that left it: the second half of a read from the store. `signal`
     * is what stops the read: a lock, a sign-out and another account stop every one of them
     * (forgetDriveKeys, lockBegins), a close its reader's. Whoever is there now may hold the very
     * same keys (two people of one family, the same folder), so what came for somebody else is
     * refused here, before any key is looked for. Unlike a message's turn it leaves no state to
     * clear, so a late one never touches what a later sign-in opened.
     */
    function turn<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            queue = queue.then(async () => {
                try {
                    if (signal.aborted) throw new CryptoError('Cancelled.');
                    resolve(await work());
                } catch (error) {
                    reject(error);
                }
            });
        });
    }

    /*
     * A chunk and a thumbnail are read in two turns, with the store in between and the queue free.
     * The first turn, in the order it was asked, finds the key and works out the range; the second
     * opens what came. While a read is out the worker holds its ciphertext and nothing more than it
     * held before: a chunk's content key is the open reader's, there from its open to its close, and
     * a thumbnail's is zeroed after the first turn and opened again for the second.
     */
    async function beginChunk(
        input: CryptoRequests['driveDownloadChunk'],
        hooks: SessionHooks,
    ): Promise<{ answer: Promise<DownloadChunkResult> }> {
        const { reader, index, hash, ...address } = input;
        const download = downloads.get(reader);
        if (!download) throw new CryptoError('This download is no longer open. Start it again.');
        const { objectId, list } = download;
        const { url, range } = placeOf(download, address, index);
        const { signal } = download.closed;
        const nothing = { ok: true as const, plaintext: new Uint8Array(0), index };
        const damaged = {
            ok: false as const,
            status: 0,
            retryable: false,
            message: 'This file could not be opened. It may be damaged.',
            damaged: true as const,
        };
        const answer = async (): Promise<DownloadChunkResult> => {
            const read = await readRange(url, range, signal, (loaded, total) =>
                hooks.progress?.({ kind: 'download', objectId, index, loaded, total }),
            );
            if (!read.ok) return read;
            // Without the server's list: made of what is in hand, where that is the whole file.
            if (list && !list.held && (hash || download.chunkCount === 1)) {
                list.making ??= createHashMaker(download);
                await list.making.add(index, read.bytes);
                try {
                    if (list.making.whole() && !list.held) {
                        list.held = await list.making.finish(list.root);
                        // Not past the end of the reader: a session that ended since keeps nothing.
                        if (hash && !signal.aborted) madeLists.keep(download, list.root, list.held);
                    }
                } catch (error) {
                    if (error instanceof CryptoError) return damaged;
                    throw error;
                }
            }
            return turn(signal, async () => {
                if (hash) return nothing;
                const opening = openChunk(download, list?.held ?? null, index, read.bytes);
                if (download.whole) {
                    const opened = await opening.then(
                        (plaintext) => Boolean(plaintext.fill(0)),
                        () => false,
                    );
                    if (index === download.chunkCount - 1) download.whole(opened);
                    return opened ? nothing : damaged;
                }
                let plaintext: Uint8Array;
                try {
                    plaintext = await opening;
                } catch (error) {
                    // One that is as its writer stored it and doesn't open all the same says nothing of anybody else.
                    if (error instanceof ChangedChunkError) return damaged;
                    throw error;
                }
                return {
                    ok: true,
                    plaintext: fileBytesOf(plaintext, download.plaintextSize, index),
                    index,
                };
            });
        };
        return { answer: download.slot(answer) };
    }
    async function beginThumbnail(
        input: CryptoRequests['driveThumbnailFetch'],
    ): Promise<{ answer: Promise<CryptoResults['driveThumbnailFetch']> }> {
        const { workspaceId, nodeId, version, contentNonce, keep, ...address } = input;
        // Before anything is waited for: what stops the reads from here on stops this one.
        const { signal } = thumbnailReads;
        const open = async () => {
            const node = nodeKey(workspaceId, nodeId);
            if (!node) throw new CryptoError('Open the containing folder first.');
            return openVersionUnder(node.key, workspaceId, nodeId, version);
        };
        const record = await open();
        record.contentKey.fill(0);
        if (record.thumbnailBytes < 1) throw new CryptoError('This file has no thumbnail.');
        const kept = 'url' in address && address.url instanceof Uint8Array ? address.url : null;
        const at = kept ? null : placeOf(record, address as FileAddress, 'thumbnail');
        const answer = async () => {
            const read = at
                ? await readRange(at.url, at.range, signal)
                : { ok: true as const, bytes: kept! };
            if (!read.ok)
                throw new CryptoError(`The thumbnail could not be fetched. ${read.message}`);
            return turn(signal, async () => {
                const opened = await open();
                try {
                    const file = {
                        ...opened,
                        workspaceId,
                        objectId: version.objectId,
                        contentNonce: decode(contentNonce, 16),
                    };
                    const plaintext = await openThumbnail(file, read.bytes);
                    return { plaintext, ...(keep && { sealed: read.bytes }) };
                } finally {
                    opened.contentKey.fill(0);
                }
            });
        };
        return { answer: thumbnailSlot(answer) };
    }

    /* A cancel for this part came after the send did (cancelUpload). */
    function cancelledSince(objectId: string, index: number, arrival: number) {
        const mark = cancels.get(objectId);
        if (!mark) return false;
        return mark.all > arrival || (mark.parts.get(index) ?? 0) > arrival;
    }

    /*
     * `arrival`: the forgetting message's place in the order. A cancel's mark goes only once
     * it is older than that message: every send that arrived before the cancel has had its turn
     * by then. A newer one (a cancel that overtook a queued prepare or reopen, out of band)
     * stays for the sends queued behind that prepare.
     */
    function forgetUpload(objectId: string, arrival: number) {
        const mark = cancels.get(objectId);
        if (mark && Math.max(mark.all, ...mark.parts.values()) < arrival) cancels.delete(objectId);
        const upload = uploads.get(objectId);
        if (!upload) return false;
        for (const request of upload.requests.values()) request.abort();
        for (const chunk of upload.encrypted.values()) chunk.fill(0);
        upload.encrypted.clear();
        upload.sent?.end();
        upload.thumbnail?.fill(0);
        upload.contentKey.fill(0);
        upload.signed?.parts.end();
        uploads.delete(objectId);
        return true;
    }
    /*
     * In-memory upload bytes by source id: moved in once (or, streamed, appended in order and let
     * go of from the front as the store takes them), zeroed when released or on lock. `base` is
     * where `parts` start in the file; `size` is the whole file's.
     */
    type HeldSource = { parts: Uint8Array[]; base: number; size: number };
    const sources = new Map<string, HeldSource>();
    function releaseSource(sourceId: string) {
        const source = sources.get(sourceId);
        for (const part of source?.parts ?? []) part.fill(0);
        return sources.delete(sourceId);
    }
    function sourceSize(parts: Uint8Array[]) {
        return parts.reduce((total, part) => total + part.byteLength, 0);
    }
    function heldOf(source: HeldSource) {
        return { base: source.base, end: source.base + sourceSize(source.parts) };
    }
    /* Chunk `index` of the upload: the file's bytes, then zeros where suite 3 pads past its end. */
    function readChunk(upload: Upload, file: UploadBytes, index: number) {
        const length = chunkPlaintextLength(upload.contentLength, index);
        return readBytes(file, upload.plaintextSize, index, length);
    }
    async function readBytes(
        file: UploadBytes,
        plaintextSize: number,
        index: number,
        length: number,
    ) {
        const held = file instanceof Blob ? null : sources.get(file.source);
        if (!(file instanceof Blob) && !held)
            throw new CryptoError('This upload’s bytes are no longer on this device.');
        const size = held ? held.size : (file as Blob).size;
        if (size !== plaintextSize)
            throw new CryptoError('The file changed since the upload started.');
        const start = index * CHUNK_SIZE;
        const chunk = new Uint8Array(length);
        const end = Math.min(plaintextSize, start + chunk.length);
        if (end <= start) return chunk;
        if (!held) {
            chunk.set(new Uint8Array(await (file as Blob).slice(start, end).arrayBuffer()));
            return chunk;
        }
        // A streamed source holds only a window: bytes let go of are gone, bytes not come yet aren't read.
        const { base, end: heldEnd } = heldOf(held);
        if (start < base)
            throw new CryptoError('This upload’s bytes are no longer on this device.');
        if (end > heldEnd) throw new CryptoError('This upload’s bytes haven’t arrived yet.');
        // Copied out of the parts that cover [start, end), whatever their sizes.
        let offset = base;
        for (const part of held.parts) {
            const from = Math.max(start, offset);
            const to = Math.min(end, offset + part.byteLength);
            if (from < to) chunk.set(part.subarray(from - offset, to - offset), from - start);
            offset += part.byteLength;
            if (offset >= end) break;
        }
        return chunk;
    }
    function forgetDriveKeys() {
        forgetIdentity();
        heldHalves = createHeldHalves();
        ownSignatures = createOwnSignatures(heldHalves);
        forgetSettingsKey();
        stashKey = undefined;
        keptRights.clear();
        looked.clear();
        replaced.forget();
        for (const workspaceId of paths.keys()) dropPaths(workspaceId);
        groups.forget();
        ledger.clear();
        addLinks.forget();
        for (const objectId of uploads.keys()) forgetUpload(objectId, Infinity);
        for (const objectId of staged.keys()) forgetStaged(objectId);
        hashes.clear();
        cancels.clear();
        for (const reader of downloads.keys()) closeDownload(reader);
        madeLists.forget();
        stopThumbnails();
        for (const sourceId of sources.keys()) releaseSource(sourceId);
    }
    /*
     * A workspace document. A group area's documents open only under its write
     * version: they travel with every roster rotation (sealed again in the
     * call), so one under an older area key is one nobody re-sealed, which a
     * removed member could have written with the server's help (they are not
     * signed). A personal workspace's open under any key version held, newest
     * first. Either way the caller learns the version.
     */
    /* A folder's list as its document opened, verified: null only where the folder has no document. */
    async function servedList(
        chain: ReturnType<typeof groups.familyChainOf>,
        rosters: Awaited<ReturnType<typeof rostersOnChain>>,
        workspaceId: string,
        document: unknown,
        documentVersion: number | null,
    ) {
        if (documentVersion === null) return null;
        return verifyFamilyShares({ chain, rosters, workspaceId, document, documentVersion });
    }
    async function openDocumentUnderAny(
        workspaceId: string,
        kind: string,
        version: number,
        envelope: string,
    ) {
        const { area, versions } = ledger.documentOpenVersions(workspaceId);
        let failure: unknown = new CryptoError(
            area
                ? 'This document is not sealed under the folder’s current key.'
                : 'This document could not be opened.',
        );
        for (const keyVersion of versions) {
            const key = ledger.workspaceKey(workspaceId, keyVersion);
            if (!key) continue;
            try {
                const document = await openDocument(decode(envelope), key, {
                    workspaceId,
                    kind,
                    version,
                });
                return { document, workspaceKeyVersion: keyVersion, version };
            } catch (error) {
                if (!area) failure = error;
            }
        }
        throw failure;
    }
    async function sealWorkspaceDocument(
        workspaceId: string,
        kind: string,
        version: number,
        document: unknown,
    ) {
        const sealing = ledger.documentSealKey(workspaceId);
        const envelope = await sealDocument(document, sealing.key, { workspaceId, kind, version });
        return { envelope: encode(envelope), workspaceKeyVersion: sealing.version };
    }
    function requirePagesDocument(kind: string) {
        if (kind === BACKUP_DOCUMENT)
            throw new CryptoError('The backup record doesn’t leave the crypto worker.');
        // With a seed a page could open what a stranger sent, for as long as the link lives.
        if (kind === ADD_LINKS_DOCUMENT)
            throw new CryptoError('The keys of a folder’s links don’t leave the crypto worker.');
    }
    async function readBackup({ workspaceId, row, mark, me }: BackupAt) {
        if (!row) return readBackupRecord(null, mark, me);
        const opened = await openDocumentUnderAny(
            workspaceId,
            BACKUP_DOCUMENT,
            row.version,
            row.envelope,
        ).catch(() => null);
        // No age: a browser leaves the clearing up to the phones.
        const served = { version: row.version, document: opened?.document ?? null, age: null };
        return readBackupRecord(served, mark, me);
    }
    /*
     * How a personal rotation re-signs each record, from the record as served,
     * exactly as before re-keyed records (they wait for the shipped apps,
     * rekeyedFor): a verified record ordinary, saved stays saved, anything
     * else re-sealed, and an unchecked one is not re-signed at all. One in
     * version 2 that can't be told is re-sealed too: that may never change, and
     * a key change ends somebody's access, so no record may hold it up. When
     * personal workspaces move to the re-keyed form, this becomes the honest
     * legacy form beside it (compatForm, decision D2).
     */
    function personalJudge(read: ReturnType<typeof rowReader>['read']): RecordJudge {
        return async (record) => {
            const integrity = await read(record);
            const untold = integrity === 'unchecked' || integrity === 'newer-app';
            if (untold && longerSignature(record.signature)) return 'resealed';
            return resealForm(integrity, record.signed());
        };
    }
    /*
     * The same for a copy, which waits for what can't be told. A record a key change kept is its writer's to say, where
     * it holds what they wrote: anything else is never read as theirs.
     */
    function personalCopyJudge(
        read: ReturnType<typeof rowReader>['read'],
        kept: ReturnType<typeof rowReader>['kept'],
    ): RecordJudge {
        return async ({ rekeyed, ...record }) => {
            if (!rekeyed) return copyForm(await read(record), false);
            return copyForm((await kept(rekeyed)).origin, false);
        };
    }
    /*
     * Whose signature is taken for the list of a past key that comes without its entry (ring.ts): of somebody who is
     * on the family's member list now, in a drive of one's own nobody's but the owner's.
     */
    type Closer = (userId: string) => ListSigner | Promise<ListSigner>;
    function personalCloser(
        trusted: Map<string, TrustedSigner>,
        listsOf: ReturnType<typeof rowReader>['listsOf'],
    ): Closer {
        const me = identityKey!.userId.toLowerCase();
        const own = trusted.get(me)!;
        return async (userId) =>
            userId.toLowerCase() === me ? listSignerOf(own, true, await listsOf(me)) : null;
    }
    /* What is known here of whoever wrote a record that a key change locks again (kept-writer.ts). */
    type Writers = (userId: string) => Promise<Vouched | null>;
    function familyWriters(workspaceId: string, group: GroupRotationTrust): Writers {
        let all: ReturnType<typeof groups.writersOf> | null = null;
        return async (userId) => {
            all ??= groups.writersOf(workspaceId, group);
            return all.verdicts.known(userId);
        };
    }
    function familyCloser(workspaceId: string, group: GroupRotationTrust): Closer {
        return (userId) => {
            const { verdicts, active } = groups.writersOf(workspaceId, group);
            return active(userId) ? verdicts.listSigner(userId) : null;
        };
    }
    /*
     * One node re-keyed from `old` to `fresh` (rotation-records.ts), signed by
     * the open identity, in the form its workspace's owner calls for (rekeyedFor).
     */
    function rekeyNode(input: {
        workspaceId: string;
        targetEpoch: number;
        granterUserId: string | null;
        node: RotateNodeInput;
        judge: RecordJudge;
        old: Uint8Array;
        others?: readonly Uint8Array[];
        earlier?: readonly { key: Uint8Array; epoch: number }[];
        parts?: CarriedParts | null;
        replaced?: PutBackRecords | null;
        fresh: Uint8Array;
        parentKey: Uint8Array;
        carried?: ReadonlySet<string>;
        closer: Closer;
        writers: Writers;
        goesBack?: boolean;
    }) {
        return rekeyNodeRecords({
            ...input,
            ownerKind: isArea(input.workspaceId) ? 'group' : 'personal',
            signer: () => rotationSigner(input.node.id),
        });
    }
    /* The open identity, as a rotation signs an item with it: read at each signature, as sign() does. */
    function rotationSigner(nodeId: string) {
        if (!identityKey) throw new CryptoError('Open your identity first.');
        return {
            userId: identityKey.userId,
            signingKey: identityKey.signingKey,
            keyVersion: identityKey.keyVersion,
            hybridKeys,
            inVersion2: ownSignatures.changingKeys(recordSigner(), nodeId),
        };
    }
    /* What of an item failed its authentication, if that is what went wrong (`Unopened`). */
    function unopenedOf(
        error: unknown,
        keyOpened: boolean,
    ): { unopened?: Unopened; versionId?: string } {
        if (!(error instanceof UnopenedError)) return {};
        if (error.versionId) return { unopened: 'version', versionId: error.versionId };
        return { unopened: keyOpened ? 'name' : 'key' };
    }
    /* Items opened as a listing serves them, parents first, under `from`'s keys: the session's, or a device ledger's. */
    async function openListed(
        from: AreaLedger,
        workspaceId: string,
        listed: DriveNodeEnvelopes[],
    ): Promise<DriveOpenedNode[]> {
        const nodes: DriveOpenedNode[] = [];
        for (const node of listed) {
            let keyOpened = false;
            try {
                // The key, held rooted as its path is, and the area made writable
                // only by a root its member list committed to (area-ledger.ts).
                const key = await from.openListedNode(workspaceId, node);
                keyOpened = true;
                if (node.metadataUnopened)
                    throw new UnopenedError('This item could not be opened. It may be damaged.');
                const metadata = await openMetadata(decode(node.metadataEnvelope), key, {
                    workspaceId,
                    nodeId: node.id,
                    metadataVersion: node.metadataVersion,
                });
                // The sizes are sealed with the content key; a version that will
                // not open leaves the row nameable and its download to say why.
                let content: DriveContentInfo | null = null;
                if (node.version)
                    try {
                        const opened = await openVersionUnder(
                            key,
                            workspaceId,
                            node.id,
                            node.version,
                        );
                        opened.contentKey.fill(0);
                        content = {
                            plaintextSize: opened.plaintextSize,
                            thumbnailBytes: opened.thumbnailBytes,
                        };
                    } catch {
                        content = null;
                    }
                nodes.push({ id: node.id, metadata, content });
            } catch (error) {
                nodes.push({
                    id: node.id,
                    error:
                        error instanceof CryptoError
                            ? error.message
                            : 'This item could not be opened.',
                    ...unopenedOf(error, keyOpened),
                });
            }
        }
        return nodes;
    }
    async function checkSent({
        workspaceId,
        objectId,
        node,
        name,
    }: CryptoRequests['driveSentCheck']): Promise<CryptoResults['driveSentCheck']['is']> {
        const sent = addLinks.sentRecord(workspaceId, objectId);
        if (!sent) return 'unknown';
        const wipe: Uint8Array[] = [sent.contentKey];
        try {
            const { version } = node;
            if (node.id !== sent.nodeId || version?.id !== sent.versionId) return 'unknown';
            // A later version's: that it doesn't open here says nothing of it.
            if (
                node.envelopeSuite !== NODE_ENVELOPE_SUITE ||
                !READABLE_CONTENT_SUITES.includes(version.contentSuite)
            )
                return 'unknown';
            // A copy: let go of meanwhile, it would read as a file that doesn't open.
            let parentKey: Uint8Array;
            try {
                parentKey = copyOf(
                    ledger.parentKeyFor(workspaceId, node.parentId, node.parentKeyEpoch),
                );
            } catch (error) {
                if (error instanceof CryptoError) return 'unknown';
                throw error;
            }
            wipe.push(parentKey);
            if (version.objectId !== objectId) return 'other';
            if (node.metadataUnopened) return 'shut';
            const at = { workspaceId, nodeId: node.id };
            const key = await openNodeKey(decode(node.keyEnvelope, KEY_ENVELOPE_BYTES), parentKey, {
                ...node,
                ...at,
            });
            wipe.push(key);
            const metadata = await openMetadata(decode(node.metadataEnvelope), key, {
                ...at,
                metadataVersion: node.metadataVersion,
            });
            // Under a past key that whoever changed the file's keys didn't have, which a device that does may
            // put there; or one whose entry is for another key of the file than this row's, read before or
            // after it. That it doesn't open says nothing of the file then.
            const { pastKey } = version;
            const unsure = pastKey && (!pastKey.keyEnvelope || pastKey.keyEpoch !== node.keyEpoch);
            const opened = await openVersionUnder(key, workspaceId, node.id, version).catch(
                (error: unknown) => {
                    if (unsure && error instanceof CryptoError) return null;
                    throw error;
                },
            );
            if (!opened) return 'unknown';
            wipe.push(opened.contentKey);
            const same =
                opened.suite === sent.suite &&
                opened.plaintextSize === sent.plaintextSize &&
                opened.thumbnailBytes === sent.thumbnailBytes &&
                sameBytes(opened.contentKey, sent.contentKey) &&
                (name === undefined || metadata.name === name);
            return same ? 'same' : 'other';
        } catch (error) {
            if (error instanceof CryptoError) return 'shut';
            throw error;
        } finally {
            for (const key of wipe) key.fill(0);
        }
    }
    /* Items whose first kept key (`holdKept`) is the one judgeKept named to put back or seal a name with. */
    const keptRights = new Set<string>();
    /*
     * What looks in this walk decided of items whose key opens, at the change number each had, with the
     * kept name that goes back; and the keys of the folders they were decided from.
     */
    type Decided = Extract<LookVerdict, { do: 'rekey' }> & { back: string | null };
    const looked = new Map<string, Decided>();
    type FolderPath = Looked['folders'][number] & { changeSeq: number };
    const paths = new Map<string, Map<string, FolderPath>>();
    function dropPaths(workspaceId: string) {
        for (const { keys } of paths.get(workspaceId)?.values() ?? [])
            for (const key of keys) key.fill(0);
        paths.delete(workspaceId);
    }
    function partsOf(workspaceId: string, node: RotateNodeInput): CarriedParts | null {
        const decided = looked.get(`${workspaceId}/${node.id}`);
        if (!decided || decided.changeSeq !== node.changeSeq) return null;
        const { name, back } = decided;
        let named: CarriedParts['name'];
        if (typeof name !== 'number') named = name;
        // Looked at by a walk that ended before it could say how the name goes back (who wrote it couldn't
        // be checked then): nothing is signed by that look, and this walk comes to its own.
        else if (!node.putBackAs) return null;
        else named = { metadataVersion: name, metadataEnvelope: back!, signAs: node.putBackAs };
        return {
            name: named,
            versions: new Set(decided.carried),
            hold: decided.partial,
        };
    }
    /* Nothing of a page is kept after a lock. */
    function zeroOpened(judged: KeptOpened) {
        for (const held of judged.keys.values()) for (const { key } of held) key.fill(0);
    }
    /* What opens a page of kept envelopes here: the drive's key, and in a family its top folder's. */
    function pageKeys(workspaceId: string) {
        const area = isArea(workspaceId);
        const version = area ? ledger.writeVersion(workspaceId)! : null;
        // The family's top folder, opened here as its member list names its key.
        const topKey = area ? ledger.areaRootKey(workspaceId) : null;
        if (area && !topKey) throw new CryptoError('Open the containing folder first.');
        const versions = ledger.workspaceVersions(workspaceId);
        if (!versions) throw new CryptoError('Open Drive first.');
        return {
            version,
            workspaceKeys: versions.map((each) => ({
                version: each,
                key: ledger.workspaceKey(workspaceId, each)!,
            })),
            family: topKey ? { version: version!, topKey } : null,
        };
    }
    /*
     * Every key a page gave of its items and the folders above them, for a key change to try and a
     * put-back to use (ledger.keptAt); any other is let go of. `forLinks`: for the links
     * of items that open, and nothing else is put right by the page.
     */
    function holdOpened(
        workspaceId: string,
        page: Pick<KeptInput['page'], 'items' | 'above'>,
        judged: KeptOpened,
        version: number | null,
        forLinks = false,
    ) {
        const taken = new Set<Uint8Array>();
        const own = new Set(page.items.map(({ node }) => node.id));
        for (const { node, keys } of [...page.above, ...page.items]) {
            const first = judged.right.get(node.id) ?? judged.present.get(node.id);
            for (const epoch of new Set([node.keyEpoch, node.prevKeyEpoch ?? 0])) {
                const held = judged.keys.get(keptRef(node.id, epoch)) ?? [];
                const ordered = [...held].sort((a, b) => Number(b === first) - Number(a === first));
                for (const { key } of held) taken.add(key);
                ledger.holdKept(
                    workspaceId,
                    node.id,
                    epoch,
                    ordered.map(({ key }) => key as Uint8Array<ArrayBuffer>),
                    forLinks,
                );
            }
            // At epochs before: a file's past keys may still be sealed under one (ring.ts).
            if (own.has(node.id))
                for (const epoch of new Set(keys.map((key) => key.keyEpoch))) {
                    if (epoch === node.keyEpoch) continue;
                    const held = judged.keys.get(keptRef(node.id, epoch)) ?? [];
                    ledger.holdEarlier(
                        workspaceId,
                        node.id,
                        epoch,
                        held.map(({ key }) => key.slice()),
                    );
                }
            if (forLinks) continue;
            const now = judged.present.get(node.id);
            if (now)
                ledger.correctNodeKey(
                    workspaceId,
                    node.id,
                    node.keyEpoch,
                    now.key,
                    now.writes ? version : null,
                );
            const seal = judged.right.get(node.id);
            const at = `${workspaceId}/${node.id}:${node.keyEpoch}`;
            if (seal?.writes) keptRights.add(at);
            else keptRights.delete(at);
        }
        for (const held of judged.keys.values())
            for (const { key } of held) if (!taken.has(key)) key.fill(0);
    }
    function keptRight(workspaceId: string, nodeId: string, keyEpoch: number) {
        const [right] = ledger.keptAt(workspaceId, nodeId, keyEpoch);
        if (!right || !keptRights.has(`${workspaceId}/${nodeId}:${keyEpoch}`))
            throw new CryptoError(ITEM_CHANGED);
        return right;
    }
    async function opensWhole(workspaceId: string, node: RotateNodeInput, key: Uint8Array) {
        const at = { workspaceId, nodeId: node.id, metadataVersion: node.metadataVersion };
        if (node.metadataUnopened || !(await readName(at, node.metadataEnvelope, key)))
            throw new UnopenedError('This item could not be opened. It may be damaged.');
        for (const version of node.versions) {
            const opened = await openVersionUnder(key, workspaceId, node.id, version);
            opened.contentKey.fill(0);
        }
    }
    /* What goes back in this change of what a member's batch replaced, with a key of its own to go under. */
    function putBackOf(workspaceId: string, node: RotateNodeInput, targetEpoch: number) {
        if (node.nothingBack || node.keyEpoch >= targetEpoch) return null;
        return replaced.of(workspaceId, node);
    }
    async function rotateOne(
        workspaceId: string,
        targetEpoch: number,
        granterUserId: string | null,
        node: RotateNodeInput,
        judge: RecordJudge,
        closer: Closer,
        writers: Writers,
        keyed: { opened: boolean },
        carried?: ReadonlySet<string>,
        /* A holder's walk: a child is tried with its folder's present key as well (ledger.rotateKey). */
        relabel = false,
    ): Promise<RotatedNode> {
        const nodeId = node.id;
        // Another than the target's, for one the change gave a dead key already.
        const epoch = node.againAt ?? targetEpoch;
        const due = putBackOf(workspaceId, node, epoch);
        const rotated = await ledger.rotateKey(
            workspaceId,
            node,
            epoch,
            async ({ old, others, earlier, fresh, parentKey, relabeled, correctedPrev }) => {
                // Opened only by its folder's present key: it counts only if all of it opens with
                // that, a marked part never does, and nothing is carried for it.
                if (relabeled) {
                    await opensWhole(workspaceId, node, old);
                    keyed.opened = true;
                    const rotated = await rekeyNode({
                        workspaceId,
                        targetEpoch: epoch,
                        granterUserId,
                        node,
                        judge,
                        closer,
                        writers,
                        old,
                        others: [],
                        parts: null,
                        fresh,
                        parentKey,
                    });
                    return correctedPrev ? { ...rotated, prevKeyEnvelope: correctedPrev } : rotated;
                }
                keyed.opened = true;
                // Whatever else of it doesn't open was looked at with the rest, and goes along as it is.
                const looks = partsOf(workspaceId, node);
                const rest: CarriedParts = {
                    name: looks?.name ?? 'carried',
                    versions: new Set(node.versions.map(({ id }) => id)),
                    hold: looks?.hold === true || due?.unsettled === true,
                };
                return rekeyNode({
                    workspaceId,
                    targetEpoch: epoch,
                    granterUserId,
                    node,
                    judge,
                    closer,
                    writers,
                    old,
                    goesBack: !!due?.key,
                    others,
                    earlier,
                    parts: due ? rest : looks,
                    replaced: due,
                    fresh,
                    parentKey,
                    ...(carried ? { carried } : {}),
                });
            },
            relabel && !due,
            due?.key ?? null,
        );
        if (!rotated.rewrap) return rotated.result;
        // Already at the target, only wrapped under an unrotated parent: the same key, rewrapped. One
        // opened only by its folder's present key counts only if its name and every version open.
        try {
            if (rotated.relabeled) await opensWhole(workspaceId, node, rotated.key);
        } catch (error) {
            rotated.key.fill(0);
            throw error;
        }
        rotated.key.fill(0);
        return {
            id: nodeId,
            keyEnvelope: encode(rotated.keyEnvelope),
            metadataEnvelope: node.metadataEnvelope,
            metadataSignature: null,
            versions: [],
            shares: [],
            links: [],
            rewrap: true,
        };
    }
    const addLinks = createAddLinksSession({
        settingsKey(userId) {
            if (!accountKey || unlockedUserId !== userId)
                throw new CryptoError('Unlock your account first.');
            if (settingsKey?.userId !== userId)
                throw new CryptoError('Open your settings key first.');
            return settingsKey.key;
        },
        familyOf(workspaceId) {
            if (isArea(workspaceId)) return groups.familyChainOf(workspaceId);
            // Not known to be anybody's yet: a family's folder must not pass for one's own.
            if (!ledger.workspaceVersions(workspaceId)) throw new CryptoError('Open Drive first.');
            return null;
        },
        async openLinks(workspaceId, row) {
            const [current] = ledger.documentOpenVersions(workspaceId).versions;
            const key =
                current === row.workspaceKeyVersion && ledger.workspaceKey(workspaceId, current);
            if (!key)
                throw new CryptoError(
                    'This document is not sealed under the folder’s current key.',
                );
            try {
                return await openDocumentText(decode(row.envelope), key, {
                    workspaceId,
                    kind: ADD_LINKS_DOCUMENT,
                    version: row.version,
                });
            } catch (error) {
                if (error instanceof CryptoError) return null;
                throw error;
            }
        },
        sealLinks: (workspaceId, version, document) =>
            sealWorkspaceDocument(workspaceId, ADD_LINKS_DOCUMENT, version, document),
    });
    const replaced = createReplacedSession({
        pageKeys(workspaceId) {
            const { workspaceKeys, family } = pageKeys(workspaceId);
            return { workspaceKeys, family };
        },
        earlierKeys: (...input) => groups.earlierKeys(...input),
        writers: (...input) => groups.writersOf(...input),
        signs: () => (recordSigner().mlDsa ? 2 : 1),
    });
    const groups = createGroupSession({
        linksSeen: (workspaceId, read) => addLinks.linksSeen(workspaceId, read),
        unlocked() {
            if (!accountKey || !unlockedUserId) throw new CryptoError('Unlock your account first.');
            return {
                userId: unlockedUserId,
                root: accountKey.slice(),
                keyVersion: accountKeyVersion,
            };
        },
        identity() {
            if (!identityKey) throw new CryptoError('Open your identity first.');
            if (!identityKey.mlDsa || !identityKey.kem || identityKey.identityVersion < 2)
                throw new CryptoError('Your keys need upgrading first. Unlock again and retry.');
            return {
                userId: identityKey.userId,
                served: {
                    keyVersion: identityKey.keyVersion,
                    encryptionPublicKey: identityKey.publicKey,
                    signingPublicKey: identityKey.signingPublicKey,
                    mlDsaPublicKey: identityKey.mlDsa.publicKey,
                    kemPublicKey: identityKey.kem.publicKey,
                    keysSignature: identityKey.keysSignature ?? '',
                },
                history: identityHistory.flatMap((earlier) =>
                    earlier.served ? [earlier.served] : [],
                ),
            };
        },
        hybridKeys,
        async signRecord(record) {
            const signed = await ownSignatures.sign(recordSigner(), record);
            const now = await ownSignatures.asNow(recordSigner(), [signed]);
            // Made right here, unless a lock came between.
            if (now.tooOld) throw new CryptoError('Unlock your account first.');
            return { signature: now.signatures[0]!, halves: now.halves };
        },
        async rekeyedHalves(node) {
            const signatures = halvesIn(node);
            try {
                if (!signatures.length) return null;
                const halves = await ownSignatures.ofKeyChange(recordSigner(), signatures);
                // Made right here, unless this account's keys were replaced or locked in between.
                if (!halves) throw new CryptoError(KEYS_MOVED);
                return halves;
            } finally {
                ownSignatures.keysChanged([node.id]);
            }
        },
        asListed,
        granteeSecrets(keyVersion) {
            const [identity] = granteeIdentities(keyVersion);
            return { privateKey: identity!.privateKey, kemSecretKey: identity!.kemSecretKey };
        },
        ownSigner() {
            if (!identityKey) throw new CryptoError('Open your identity first.');
            return {
                current: decode(identityKey.signingPublicKey, 32),
                retired: identityHistory.map((earlier) => decode(earlier.signingPublicKey, 32)),
            };
        },
        personalSigners: trustSet,
        ledger,
        openNodes: openListed,
        workspaceKey: ledger.workspaceKey,
        dropWorkspace,
        currentKeyOf,
        rekeyNode,
        nodeKeyAt: keyAtEpoch,
        previousNodeKey(workspaceId, nodeId, epoch) {
            // Only the key this device opened as the node's own: never one a served envelope gave.
            const held = ledger.prevNodeKey(workspaceId, nodeId);
            return held && held.own && held.epoch === epoch ? held.key.slice() : undefined;
        },
    });

    function clearState() {
        security.reset();
        accountKeyVersion = 1;
        password = '';
        reauthPassword = '';
        reauthState = '';
        state = '';
        exportKey = '';
        phase = 'idle';
        accountKey?.fill(0);
        accountKey = undefined;
        unlockedUserId = null;
        // Group state goes with the Drive keys (forgetDriveKeys: a lock, another account), never
        // with a password change or a restore of the same account, which keep personal keys too.
    }
    function reset() {
        generation++;
        clearState();
        resetPhrase = '';
        forgetDriveKeys();
        const error = new Error('Your account was locked. Please try again.');
        for (const reject of pending) reject(error);
        pending.clear();
    }
    function checkGeneration(expected: number) {
        if (expected !== generation)
            throw new CryptoError('Your account was locked. Please try again.');
    }
    async function execute(
        message: Message,
        expected: number,
        hooks: SessionHooks,
        /* Its place in the order messages came in (cancelUpload, forgetUpload). */
        arrival: number,
    ): Promise<CryptoResults[keyof CryptoResults]> {
        await ready;
        checkGeneration(expected);
        if (isGroupMessage(message)) return groups.handle(message);
        switch (message.operation) {
            case 'securityStart':
                clearState();
                return security.start(message.input);
            case 'securityFinish': {
                const update = await security.finish(message.input);
                // A rotation's new words, for the client to take: see `recoveredPhrase`.
                resetPhrase = security.takePhrase();
                return update;
            }
            case 'initialize': {
                if (!accountKey || unlockedUserId !== message.input.userId)
                    throw new CryptoError('Unlock your account to finish setup.');
                const root = accountKey.slice();
                const userId = unlockedUserId;
                const keyVersion = accountKeyVersion;
                try {
                    return {
                        recovery: message.input.recovery
                            ? (await createRecovery(root, userId, 1, keyVersion)).recovery
                            : undefined,
                        identity: message.input.identity
                            ? await newIdentity(message.input)(root, userId, keyVersion)
                            : undefined,
                        workspace: message.input.workspace
                            ? {
                                  id: message.input.workspace.id,
                                  grant: await createWorkspaceGrant(
                                      root,
                                      userId,
                                      message.input.workspace.id,
                                      keyVersion,
                                  ),
                              }
                            : undefined,
                    };
                } finally {
                    root.fill(0);
                }
            }
            case 'backup': {
                if (!accountKey || unlockedUserId !== message.input.userId)
                    throw new CryptoError('Unlock your account to view your recovery key.');
                const root = accountKey.slice();
                try {
                    return {
                        phrase: await readRecoveryPhrase(
                            root,
                            unlockedUserId,
                            message.input.recovery,
                        ),
                    };
                } finally {
                    root.fill(0);
                }
            }
            case 'remember': {
                if (!accountKey || unlockedUserId !== message.input.identity.userId)
                    throw new CryptoError('Unlock your account before saving it on this device.');
                const root = accountKey.slice();
                try {
                    return await rememberAccountKey(
                        root,
                        message.input.deviceKey,
                        message.input.identity,
                    );
                } finally {
                    root.fill(0);
                }
            }
            case 'restore': {
                if (unlockedUserId !== message.input.bundle.userId) forgetDriveKeys();
                clearState();
                const root = await restoreAccountKey(message.input.bundle, message.input.deviceKey);
                if (expected !== generation) {
                    root.fill(0);
                    checkGeneration(expected);
                }
                accountKey = root;
                unlockedUserId = message.input.bundle.userId;
                accountKeyVersion = message.input.bundle.keyVersion;
                return { userId: unlockedUserId };
            }

            case 'registerStart': {
                clearState();
                password = checkPassword(message.input.password);
                const result = client.startRegistration({ password });
                state = result.clientRegistrationState;
                phase = 'register';
                return { registrationRequest: result.registrationRequest };
            }
            case 'recoverFinish':
            case 'registerFinish': {
                checkProfile(message.input.profileVersion);
                if (phase !== 'register')
                    throw new CryptoError('Registration expired. Please try again.');
                const result = client.finishRegistration({
                    password,
                    clientRegistrationState: state,
                    registrationResponse: message.input.registrationResponse,
                    identifiers: OPAQUE_IDENTIFIERS,
                    keyStretching: KEY_STRETCHING,
                });
                password = '';
                state = '';
                phase = 'idle';
                const salt = crypto.getRandomValues(new Uint8Array(32));
                const nonce = crypto.getRandomValues(new Uint8Array(24));
                const recovering = message.operation === 'recoverFinish';
                const recovered = recovering
                    ? await openRecovery(
                          message.input.phrase,
                          message.input.userId,
                          message.input.recovery,
                      )
                    : undefined;
                const root = recovered?.accountKey ?? crypto.getRandomValues(new Uint8Array(32));
                const keyVersion = recovering ? message.input.recovery.keyVersion : 1;
                const credentialVersion = recovering ? message.input.credentialVersion + 1 : 1;
                let key: Uint8Array<ArrayBuffer> | undefined;
                try {
                    key = await wrappingKey(result.exportKey, salt);
                    const encrypted = await encryptKey(
                        root,
                        key,
                        nonce,
                        accountKeyContext(message.input.userId, keyVersion, credentialVersion),
                    );
                    const { recovery, phrase: madePhrase } = await createRecovery(
                        root,
                        message.input.userId,
                        recovering ? message.input.recovery.recoveryVersion + 1 : 1,
                        keyVersion,
                    );
                    // A reset's new words, for the client to take: see `recoveredPhrase`.
                    resetPhrase = recovering ? madePhrase : '';
                    const output = {
                        recovery,
                        registrationRecord: result.registrationRecord,
                        envelope: {
                            envelopeVersion: ENVELOPE_VERSION as typeof ENVELOPE_VERSION,
                            keyVersion,
                            credentialVersion,
                            wrappingSalt: encode(salt),
                            wrappingNonce: encode(nonce),
                            encryptedKey: encode(encrypted),
                        },
                    };
                    if (recovering && recovered)
                        return {
                            ...output,
                            signature: await signRecoveryReset(
                                {
                                    ...output,
                                    userId: message.input.userId,
                                    attemptToken: message.input.attemptToken,
                                    credentialVersion: message.input.credentialVersion,
                                },
                                recovered.signingKey,
                            ),
                        };
                    const workspaceId = crypto.randomUUID();
                    return {
                        ...output,
                        identity: await newIdentity(
                            message.operation === 'registerFinish' ? message.input : {},
                        )(root, message.input.userId),
                        workspace: {
                            id: workspaceId,
                            grant: await createWorkspaceGrant(
                                root,
                                message.input.userId,
                                workspaceId,
                                keyVersion,
                            ),
                        },
                    };
                } finally {
                    recovered?.signingKey.fill(0);
                    root.fill(0);
                    key?.fill(0);
                    clearState();
                }
            }
            case 'recoveredPhrase': {
                const phrase = resetPhrase;
                resetPhrase = '';
                if (!phrase) throw new RefusedError('There is no new recovery phrase to show.');
                return { phrase };
            }
            case 'phraseRead':
                return readPhrase(message.input.words);
            case 'loginStart': {
                clearState();
                password = normalizePassword(message.input.password);
                const result = client.startLogin({ password });
                state = result.clientLoginState;
                phase = 'login';
                return { startLoginRequest: result.startLoginRequest };
            }
            case 'loginFinish': {
                checkProfile(message.input.profileVersion);
                if (phase !== 'login') throw new CryptoError('Sign-in expired. Please try again.');
                const result = client.finishLogin({
                    password,
                    clientLoginState: state,
                    loginResponse: message.input.loginResponse,
                    identifiers: OPAQUE_IDENTIFIERS,
                    keyStretching: KEY_STRETCHING,
                });
                password = '';
                state = '';
                if (!result)
                    throw wrongPassword(
                        new CryptoError('Unable to sign in. Check your email and password.'),
                    );
                exportKey = result.exportKey;
                phase = 'unlock';
                return { finishLoginRequest: result.finishLoginRequest };
            }
            case 'reauthStart': {
                try {
                    reauthPassword = normalizePassword(message.input.password);
                } catch (error) {
                    throw new RefusedError(
                        error instanceof Error ? error.message : 'Enter your password.',
                    );
                }
                const result = client.startLogin({ password: reauthPassword });
                reauthState = result.clientLoginState;
                return { startLoginRequest: result.startLoginRequest };
            }
            case 'reauthCancel': {
                reauthPassword = '';
                reauthState = '';
                return { ok: true };
            }
            case 'reauthFinish': {
                checkProfile(message.input.profileVersion);
                const [password, state] = [reauthPassword, reauthState];
                reauthPassword = '';
                reauthState = '';
                if (!state) throw new RefusedError('Enter your password again.');
                const result = client.finishLogin({
                    password,
                    clientLoginState: state,
                    loginResponse: message.input.loginResponse,
                    identifiers: OPAQUE_IDENTIFIERS,
                    keyStretching: KEY_STRETCHING,
                });
                if (!result)
                    throw wrongPassword(
                        new RefusedError('That password isn’t right. Check it and try again.'),
                    );
                // The export key is not needed and not kept: this proves the password, nothing more.
                return { finishLoginRequest: result.finishLoginRequest };
            }
            case 'twoStepPhrase': {
                let key: Uint8Array | undefined;
                try {
                    key = await recoveryStepKey(message.input.phrase, message.input.wrappingSalt);
                    return {
                        signature: await signTwoStepPhrase(key, {
                            userId: message.input.userId,
                            stepToken: message.input.stepToken,
                        }),
                    };
                } catch (error) {
                    throw new RefusedError(
                        error instanceof CryptoError
                            ? error.message
                            : 'That phrase didn’t work. Check each word and try again.',
                    );
                } finally {
                    key?.fill(0);
                }
            }
            case 'identityOpen': {
                const { userId, identity } = message.input;
                const history = message.input.history ?? [];
                if (!accountKey || unlockedUserId !== userId)
                    throw new CryptoError('Unlock your account first.');
                // Never older than the identity already open, whatever the caller checked: opening
                // one makes it the identity everything is signed with, and a replaced identity is
                // still sealed under this root, so it would open. A fresh unlock starts with none.
                if (
                    identityKey &&
                    identityKey.userId === userId &&
                    (identity.keyVersion < identityKey.keyVersion ||
                        identity.version < identityKey.identityVersion)
                )
                    throw new RefusedError(
                        'The server sent older sharing keys than the ones open on this device.',
                    );
                // The identity already open, only if it is the one served: after an upgrade or a
                // succession the served envelope differs, and the cached one must not stand in for it.
                if (
                    identityKey &&
                    identityKey.userId === userId &&
                    !message.input.refresh &&
                    history.length <= identityHistory.length &&
                    identityKey.identityVersion === identity.version &&
                    identityKey.keyVersion === identity.keyVersion &&
                    identityKey.publicKey === identity.encryptionPublicKey &&
                    identityKey.signingPublicKey === identity.signingPublicKey &&
                    (identityKey.mlDsa?.publicKey ?? null) ===
                        (identity.mlDsa?.publicKey ?? null) &&
                    (identityKey.kem?.publicKey ?? null) === (identity.kem?.publicKey ?? null) &&
                    identityKey.keysSignature === (identity.keysSignature ?? null)
                )
                    return openedIdentity();
                // Oldest first, each older than the one after and than the current one.
                for (const [index, earlier] of history.entries())
                    if (
                        earlier.keyVersion >=
                        (history[index + 1]?.keyVersion ?? identity.keyVersion)
                    )
                        throw new CryptoError('Your earlier keys are out of order.');
                const root = accountKey.slice();
                const opened: Uint8Array[] = [];
                try {
                    // From version 2 on, an identity is used only once its keys statement holds.
                    const own = await openOwnIdentityKeys(root, userId, identity);
                    const { encryptionPrivateKey: key, signingKey } = own;
                    opened.push(key, signingKey);
                    const held = (
                        publicKey: string | undefined,
                        secret: typeof own.kemSecretKey,
                    ) => {
                        if (!secret || !publicKey) return null;
                        opened.push(secret);
                        return { publicKey, secretKey: secret };
                    };
                    const kem = held(identity.kem?.publicKey, own.kemSecretKey);
                    const mlDsa = held(identity.mlDsa?.publicKey, own.mlDsaSecretKey);
                    const earlier = [];
                    for (const previous of history) {
                        if (previous.version === 3) {
                            const past = await openIdentityV3(root, userId, previous);
                            past.signingKey.fill(0);
                            past.mlDsaSecretKey.fill(0);
                            opened.push(past.encryptionPrivateKey);
                            earlier.push({
                                keyVersion: previous.keyVersion,
                                key: past.encryptionPrivateKey,
                                publicKey: previous.encryptionPublicKey,
                                signingPublicKey: previous.signingPublicKey,
                                kem: held(previous.kem.publicKey, past.kemSecretKey),
                                served: publicIdentityV3(previous),
                            });
                            continue;
                        }
                        const previousKey = await openIdentityEncryptionKey(root, userId, previous);
                        opened.push(previousKey);
                        // Proves the signing key is the one this account held, as for the current one.
                        (await openIdentitySigningKey(root, userId, previous)).fill(0);
                        const previousKem = await openIdentityKemKey(root, userId, previous);
                        if (previousKem) opened.push(previousKem.secretKey);
                        // Replaced by an upgrade alone: its Ed25519 key goes on in the version after it.
                        const upgraded =
                            previous.version === 2 &&
                            identity.version === 3 &&
                            previous.keyVersion + 1 === identity.keyVersion &&
                            previous.signingPublicKey === identity.signingPublicKey;
                        earlier.push({
                            keyVersion: previous.keyVersion,
                            key: previousKey,
                            publicKey: previous.encryptionPublicKey,
                            signingPublicKey: previous.signingPublicKey,
                            kem: previousKem,
                            served: await ownServed(root, userId, previous),
                            ...(upgraded ? { upgraded: previous } : {}),
                        });
                    }
                    forgetIdentity();
                    identityKey = {
                        userId,
                        keyVersion: identity.keyVersion,
                        key,
                        publicKey: identity.encryptionPublicKey,
                        signingPublicKey: identity.signingPublicKey,
                        signingKey,
                        kem,
                        identityVersion: identity.version,
                        mlDsa,
                        keysSignature: identity.keysSignature ?? null,
                    };
                    identityHistory = earlier;
                    opened.length = 0;
                    return openedIdentity();
                } finally {
                    root.fill(0);
                    for (const secret of opened) secret.fill(0);
                }
            }
            case 'identitySucceed': {
                const { userId, identity } = message.input;
                if (!accountKey || unlockedUserId !== userId)
                    throw new CryptoError('Unlock your account first.');
                // Every public key the succession statement names as the old one must be the open
                // identity's, proven when it was opened: never sign for keys served beside it.
                if (!identityKey || identityKey.userId !== userId)
                    throw new CryptoError('Open your identity first.');
                if (
                    identityKey.keyVersion !== identity.keyVersion ||
                    identity.version === 1 ||
                    identityKey.signingPublicKey !== identity.signingPublicKey ||
                    identityKey.publicKey !== identity.encryptionPublicKey ||
                    identityKey.mlDsa?.publicKey !== identity.mlDsa.publicKey ||
                    identityKey.kem?.publicKey !== identity.kem.publicKey
                )
                    throw new RefusedError('Your keys changed on another device. Try again.');
                const root = accountKey.slice();
                const sealedUnder = { accountKeyVersion };
                try {
                    if (identity.version === 3) {
                        const next = await replaceIdentityV3(root, userId, identity);
                        return {
                            identity: next.identity,
                            signature: next.link.signature,
                            ...sealedUnder,
                        };
                    }
                    return {
                        ...(await createSuccessor(root, userId, identity, hybridKeys())),
                        ...sealedUnder,
                    };
                } finally {
                    root.fill(0);
                }
            }
            case 'identityVerifyChain': {
                const { userId, pinned, served, links } = message.input;
                const followed = await followIdentityLinks(userId, pinned, served, links);
                return { valid: followed !== null, replaced: followed?.replaced ?? false };
            }
            case 'identityUpgrade': {
                const { userId, identity } = message.input;
                if (!accountKey || unlockedUserId !== userId)
                    throw new CryptoError('Unlock your account first.');
                const root = accountKey.slice();
                try {
                    if (identity.version !== 1)
                        throw new RefusedError('This identity is already upgraded.');
                    return { identity: await completeIdentity(root, userId, identity) };
                } finally {
                    root.fill(0);
                }
            }
            case 'identityUpgradeV3': {
                const { userId, identity } = message.input;
                if (!accountKey || unlockedUserId !== userId)
                    throw new CryptoError('Unlock your account first.');
                const root = accountKey.slice();
                const sealedUnder = accountKeyVersion;
                try {
                    if (identity.version !== 2)
                        throw new CryptoError('Only version 2 keys are upgraded.');
                    const { identity: made, link } = await upgradeToV3(root, userId, identity);
                    return {
                        identity: made,
                        signature: link.signature,
                        accountKeyVersion: sealedUnder,
                    };
                } catch {
                    // Whatever it was, nothing here changed. Any other error would start the session
                    // over, and lock the account at every unlock for keys it can do without.
                    throw new RefusedError('Your keys could not be upgraded. Try again.');
                } finally {
                    root.fill(0);
                }
            }
            case 'identityVerifyKeys': {
                const { userId, identity, identityVersion } = message.input;
                return { valid: await verifyServedContact(userId, identity, identityVersion) };
            }
            case 'settingsKeyCreate':
            case 'settingsKeyOpen': {
                const { userId } = message.input;
                if (!accountKey || unlockedUserId !== userId)
                    throw new CryptoError('Unlock your account first.');
                const root = accountKey.slice();
                try {
                    if (message.operation === 'settingsKeyOpen') {
                        const key = await openSettingsKey(root, userId, message.input.settingsKey);
                        forgetSettingsKey();
                        settingsKey = { userId, key };
                        return { opened: true as const };
                    }
                    const sealedUnder = { accountKeyVersion };
                    const created = await createSettingsKey(root, userId);
                    forgetSettingsKey();
                    settingsKey = { userId, key: created.key };
                    return { settingsKey: created.envelope, ...sealedUnder };
                } finally {
                    root.fill(0);
                }
            }
            case 'settingsOpen': {
                const { userId, envelope } = message.input;
                // None stored: this account's settings are empty, so it holds no group pins. Only
                // the unlocked account's own reading says so; acceptance takes them as its marks.
                // The group pins acceptance takes as marks: only from settings this worker opened.
                // A version 1 document (null here) is not a reading of "no settings".
                const settings = await settingsOpenFor(groups, {
                    userId,
                    envelope,
                    settingsKey: settingsKey?.userId === userId ? settingsKey.key : null,
                    unlocked: Boolean(accountKey) && unlockedUserId === userId,
                });
                return { settings };
            }
            case 'settingsSeal': {
                const { userId, settingsVersion, settings } = message.input;
                if (!settingsKey || settingsKey.userId !== userId)
                    throw new CryptoError('Open your settings key first.');
                const envelope = await sealSettings(
                    settingsKey.key,
                    userId,
                    settingsVersion,
                    settings,
                );
                // Not taken as this worker's settings marks: the server has not accepted it yet.
                // Group pins come only from settingsOpen of what the server serves.
                return { envelope };
            }
            case 'rollbackMarksKey': {
                const { userId } = message.input;
                if (!accountKey || unlockedUserId !== userId)
                    throw new CryptoError('Unlock your account first.');
                if (settingsKey?.userId === userId) return { opened: true };
                const root = accountKey.slice();
                try {
                    const key = await openSettingsKey(root, userId, message.input.settingsKey);
                    forgetSettingsKey();
                    settingsKey = { userId, key };
                    return { opened: true };
                } catch {
                    return { opened: false };
                } finally {
                    root.fill(0);
                }
            }
            case 'rollbackMarksUpdate': {
                const { userId, envelope, marks } = message.input;
                if (!accountKey || unlockedUserId !== userId)
                    throw new CryptoError('Unlock your account first.');
                if (!settingsKey || settingsKey.userId !== userId)
                    throw new CryptoError('Open your settings key first.');
                try {
                    return {
                        refused: false as const,
                        ...(await updateRollbackMarks(settingsKey.key, userId, envelope, marks)),
                    };
                } catch (error) {
                    if (error instanceof RollbackMarksError) return { refused: true as const };
                    throw error;
                }
            }
            case 'rollbackMarksSeal':
            case 'rollbackMarksOpen': {
                const { userId } = message.input;
                if (!accountKey || unlockedUserId !== userId)
                    throw new CryptoError('Unlock your account first.');
                if (!settingsKey || settingsKey.userId !== userId)
                    throw new CryptoError('Open your settings key first.');
                const key = settingsKey.key;
                if (message.operation === 'rollbackMarksSeal')
                    return await sealRollbackMarks(key, userId, message.input.marks);
                try {
                    return { marks: await openRollbackMarks(key, userId, message.input.envelope) };
                } catch (error) {
                    if (error instanceof RollbackMarksError) return { marks: null };
                    throw error;
                }
            }
            case 'driveLinkNoteSeal':
            case 'driveLinkNotesOpen': {
                const { userId } = message.input;
                if (!accountKey || unlockedUserId !== userId)
                    throw new CryptoError('Unlock your account first.');
                if (!settingsKey || settingsKey.userId !== userId)
                    throw new CryptoError('Open your settings key first.');
                const key = settingsKey.key;
                if (message.operation === 'driveLinkNoteSeal')
                    return {
                        envelope: encode(
                            await sealLinkNote(message.input.note, key, message.input),
                        ),
                    };
                return {
                    notes: await Promise.all(
                        message.input.links.map(({ envelope, ...link }) =>
                            (async () =>
                                openLinkNote(decode(envelope), key, { userId, ...link }))().catch(
                                () => null,
                            ),
                        ),
                    ),
                };
            }
            case 'driveSealShare': {
                const { workspaceId, nodeId, keyEpoch, granterUserId, granteeUserId } =
                    message.input;
                requireWritable(workspaceId);
                if (!identityKey || identityKey.userId !== granterUserId)
                    throw new CryptoError('Open your identity first.');
                const node = writableNodeKey(workspaceId, nodeId);
                if (!node) throw new CryptoError('Open the containing folder first.');
                if (node.epoch !== keyEpoch)
                    throw new CryptoError(
                        'This item changed since it was opened. Refresh and retry.',
                    );
                const grantee = {
                    encryptionPublicKey: decode(message.input.granteePublicKey, 32),
                    kemPublicKey: message.input.granteeKemPublicKey
                        ? decodeKemPublicKey(message.input.granteeKemPublicKey)
                        : null,
                    keyVersion: message.input.granteeKeyVersion,
                };
                const envelope = await sealShareTo(node.key, grantee, granterKeys(), {
                    workspaceId,
                    nodeId,
                    keyEpoch,
                    granteeUserId,
                    granterUserId,
                });
                if (!isArea(workspaceId)) return { shareEnvelope: encode(envelope) };
                // In a family folder the share carries a record its granter signs, as the family's
                // member list allows them (docs/family-sharing-design.md 2): a key change carries
                // nothing else.
                if (!grantee.kemPublicKey)
                    throw new CryptoError(
                        'Nothing was shared. They need to sign in to HushOS once more first.',
                    );
                const granteeKeyDigest = await granteeKeysDigest({
                    encryptionPublicKey: grantee.encryptionPublicKey,
                    kemPublicKey: grantee.kemPublicKey,
                });
                const chain = groups.familyChainOf(workspaceId);
                const record = await asListed(chain, ({ keys, mlDsaPublicKey }) =>
                    signShareRecord(
                        chain,
                        {
                            workspaceId,
                            nodeId,
                            grantee: granteeUserId,
                            granteeKeyDigest,
                            role: message.input.role ?? 'viewer',
                            granterUserId,
                        },
                        keys,
                        mlDsaPublicKey,
                    ),
                );
                return { shareEnvelope: encode(envelope), record };
            }
            case 'driveOpenShare': {
                const { workspaceId, nodeId, keyEpoch, granterUserId, granteeUserId } =
                    message.input;
                refuseOwnWorkspace(workspaceId);
                if (!identityKey || identityKey.userId !== granteeUserId)
                    throw new CryptoError('Open your identity first.');
                const cached = nodeKey(workspaceId, nodeId);
                if (cached && cached.epoch === keyEpoch) return { opened: true as const };
                if (!message.input.granterSigningPublicKey || !message.input.granterMlDsaPublicKey)
                    throw new CryptoError('This share needs the key of the person who shared it.');
                const granters = await granterKeysFor(granterUserId, {
                    keyVersion: message.input.granterKeyVersion,
                    signingPublicKey: message.input.granterSigningPublicKey,
                    mlDsaPublicKey: message.input.granterMlDsaPublicKey,
                    upgrade: message.input.granterUpgrade,
                });
                const candidates = granteeIdentities(message.input.granteeKeyVersion);
                const key = await openShareWithAny(
                    decode(message.input.shareEnvelope),
                    granters,
                    candidates,
                    { workspaceId, nodeId, keyEpoch, granteeUserId, granterUserId },
                );
                // Neither key is kept unless both open: the one of now alone would answer the next try,
                // with what is still under the key before it shut.
                if (message.input.prevShareEnvelope && message.input.prevKeyEpoch) {
                    const previous = await openShareWithAny(
                        decode(message.input.prevShareEnvelope),
                        granters,
                        candidates,
                        {
                            workspaceId,
                            nodeId,
                            keyEpoch: message.input.prevKeyEpoch,
                            granteeUserId,
                            granterUserId,
                        },
                    );
                    rememberPrevNodeKey(workspaceId, nodeId, previous, message.input.prevKeyEpoch);
                }
                rememberNodeKey(workspaceId, nodeId, key, keyEpoch);
                return { opened: true as const };
            }
            case 'driveSealLink': {
                const { workspaceId, nodeId, keyEpoch, linkId, password } = message.input;
                checkLinkPassword(password);
                requireWritable(workspaceId);
                // In a family folder the link carries its maker's record, signed before anything
                // is minted (docs/family-sharing-design.md 2).
                let record: SignedShareRecord | undefined;
                if (isArea(workspaceId)) {
                    if (!identityKey) throw new CryptoError('Open your identity first.');
                    const granterUserId = identityKey.userId;
                    const chain = groups.familyChainOf(workspaceId);
                    record = await asListed(chain, ({ keys, mlDsaPublicKey }) =>
                        signShareRecord(
                            chain,
                            {
                                workspaceId,
                                nodeId,
                                grantee: linkGrantee(linkId),
                                granteeKeyDigest: '',
                                role: 'viewer',
                                granterUserId,
                            },
                            keys,
                            mlDsaPublicKey,
                        ),
                    );
                }
                const node = writableNodeKey(workspaceId, nodeId);
                if (!node) throw new CryptoError('Open the containing folder first.');
                if (node.epoch !== keyEpoch)
                    throw new CryptoError(
                        'This item changed since it was opened. Refresh and retry.',
                    );
                const secret = generateLinkSecret();
                const token = crypto.getRandomValues(new Uint8Array(32));
                const salt = generateLinkSalt();
                const ctx = { workspaceId, nodeId, keyEpoch, linkId };
                const fromPassword = await passwordKey(password, salt);
                try {
                    const envelope = await sealLinkKeyWith(node.key, secret, fromPassword, ctx);
                    const secretEnvelope = await sealLinkSecret(
                        secret,
                        token,
                        fromPassword,
                        node.key,
                        ctx,
                    );
                    return {
                        linkEnvelope: encode(envelope),
                        secret: encode(secret),
                        token: encode(token),
                        salt: encode(salt),
                        secretEnvelope: encode(secretEnvelope),
                        ...(record ? { record } : {}),
                    };
                } finally {
                    secret.fill(0);
                    fromPassword.fill(0);
                }
            }
            case 'driveSealReport': {
                const { workspaceId, nodeId, keyEpoch, reportId } = message.input;
                const node = nodeKey(workspaceId, nodeId);
                if (!node) throw new CryptoError('Open the containing folder first.');
                if (node.epoch !== keyEpoch)
                    throw new CryptoError(
                        'This item changed since it was opened. Refresh and retry.',
                    );
                const envelopes = await sealToOperators(node.key, message.input.operators, {
                    workspaceId,
                    nodeId,
                    keyEpoch,
                    reportId,
                });
                return { envelopes };
            }
            case 'driveOpenReport': {
                const { workspaceId, nodeId, keyEpoch, reportId, operatorUserId } = message.input;
                refuseOwnWorkspace(workspaceId);
                if (!identityKey || identityKey.userId !== operatorUserId)
                    throw new CryptoError('Open your identity first.');
                const cached = nodeKey(workspaceId, nodeId);
                if (cached && cached.epoch === keyEpoch) return { opened: true as const };
                const key = await openReport(message.input.keyEnvelope, {
                    workspaceId,
                    nodeId,
                    keyEpoch,
                    reportId,
                    operatorUserId,
                });
                rememberNodeKey(workspaceId, nodeId, key, keyEpoch);
                return { opened: true as const };
            }
            case 'driveOpenPageReport': {
                const { workspaceId, linkId, reportId, operatorUserId, sealTo } = message.input;
                const about = { workspaceId, linkId, reportId };
                const key = await openReport(message.input.keyEnvelope, {
                    ...about,
                    operatorUserId,
                });
                try {
                    // The reporter chose the key: one that isn't the title's must not be passed on.
                    const title = await openTitleWithKey(decode(message.input.title), key, {
                        workspaceId,
                        linkId,
                    }).catch(() => {
                        throw new CryptoError('The key the reporter sent doesn’t open the title.');
                    });
                    return { title, envelopes: await sealToOperators(key, sealTo, about) };
                } finally {
                    key.fill(0);
                }
            }
            case 'driveLinkSecret': {
                const { workspaceId, nodeId, keyEpoch, linkId } = message.input;
                const node = nodeKey(workspaceId, nodeId);
                if (!node) throw new CryptoError('Open the containing folder first.');
                const { secret, token, fromPassword } = await openLinkSecret(
                    decode(message.input.secretEnvelope),
                    node.key,
                    { workspaceId, nodeId, keyEpoch, linkId },
                );
                try {
                    return { secret: encode(secret), token: encode(token) };
                } finally {
                    secret.fill(0);
                    fromPassword?.fill(0);
                }
            }
            case 'driveResealLink': {
                const { workspaceId, nodeId, keyEpoch, linkId, password } = message.input;
                checkLinkPassword(password);
                // A family link's record names the link, not its password: a new one keeps it.
                requireWritable(workspaceId);
                const node = writableNodeKey(workspaceId, nodeId);
                if (!node) throw new CryptoError('Open the containing folder first.');
                if (node.epoch !== keyEpoch)
                    throw new CryptoError(
                        'This item changed since it was opened. Refresh and retry.',
                    );
                const ctx = { workspaceId, nodeId, keyEpoch, linkId };
                const {
                    secret,
                    token,
                    fromPassword: previous,
                } = await openLinkSecret(decode(message.input.secretEnvelope), node.key, ctx);
                previous?.fill(0);
                const salt = generateLinkSalt();
                const fromPassword = await passwordKey(password, salt);
                try {
                    const envelope = await sealLinkKeyWith(node.key, secret, fromPassword, ctx);
                    const secretEnvelope = await sealLinkSecret(
                        secret,
                        token,
                        fromPassword,
                        node.key,
                        ctx,
                    );
                    return {
                        linkEnvelope: encode(envelope),
                        salt: encode(salt),
                        secretEnvelope: encode(secretEnvelope),
                    };
                } finally {
                    secret.fill(0);
                    fromPassword.fill(0);
                }
            }
            case 'driveOpenLink': {
                const { workspaceId, nodeId, keyEpoch, linkId, password } = message.input;
                refuseOwnWorkspace(workspaceId);
                const cached = nodeKey(workspaceId, nodeId);
                if (cached && cached.epoch === keyEpoch) return { opened: true as const };
                const secret = decode(message.input.secret, 32);
                try {
                    const key = await openLinkKey(
                        decode(message.input.linkEnvelope, KEY_ENVELOPE_BYTES),
                        secret,
                        password,
                        decode(message.input.salt, 16),
                        { workspaceId, nodeId, keyEpoch, linkId },
                    );
                    rememberNodeKey(workspaceId, nodeId, key, keyEpoch);
                    return { opened: true as const };
                } finally {
                    secret.fill(0);
                }
            }
            case 'driveRotateNodes': {
                const { workspaceId, targetEpoch, granterUserId } = message.input;
                requireWritable(workspaceId);
                // Every record is checked before it is signed again: without the trust
                // set the whole batch stops, rather than re-sealing everything in it.
                const { trusted, read, listsOf, people } = await trustedReader(message.input);
                // A group's area is always judged as its roster says (plan finding 6): never personally.
                if (isArea(workspaceId) && !message.input.group)
                    throw new CryptoError(
                        'A family folder is rotated only with the family’s trust.',
                    );
                const judge = message.input.group
                    ? await groups.rotationJudge(workspaceId, message.input.group)
                    : personalJudge(read);
                const { group } = message.input;
                const closer: Closer = group
                    ? familyCloser(workspaceId, group)
                    : personalCloser(trusted, listsOf);
                const writers: Writers = group
                    ? familyWriters(workspaceId, group)
                    : async (userId) => people?.(userId) ?? null;
                // A family folder's shares and links: carried only when the record verifies and
                // the folder's list names it (docs/family-sharing-design.md 3); the rest are left
                // out, and end when the node moves to its new key.
                const family =
                    message.input.group && message.input.familyShares
                        ? await (async () => {
                              const chain = groups.walkChainOf(workspaceId, message.input.group!);
                              const input = message.input.familyShares!;
                              const rosters = await rostersOnChain(chain, input.rosters);
                              const list = await readFamilyShares({
                                  chain,
                                  rosters,
                                  workspaceId,
                                  // Served and opened to nothing: no list, never "none yet".
                                  document: input.served
                                      ? (input.document ?? UNREADABLE_LIST)
                                      : input.document,
                                  documentVersion: input.served?.version,
                              });
                              const mark = input.mark ? checkMark(input.mark) : null;
                              return { chain, rosters, list, mark, served: input.served ?? null };
                          })()
                        : null;
                const report: NonNullable<CryptoResults['driveRotateNodes']['familyShares']> = {
                    carried: 0,
                    ended: [],
                    fromRemoved: {},
                };
                if (family?.list === 'unreadable') {
                    // Written again, empty, by this account: the batch carries nothing meanwhile.
                    if (!identityKey) throw new CryptoError('Open your identity first.');
                    const served = family.served
                        ? {
                              version: family.served.version,
                              envelope: servedEnvelopeBytes(family.served.envelope),
                          }
                        : null;
                    const { chain, mark } = family;
                    const writerUserId = identityKey.userId;
                    const fresh = await asListed(chain, ({ keys, mlDsaPublicKey }) =>
                        replaceFamilyShares({
                            chain,
                            workspaceId,
                            mark,
                            served,
                            writerUserId,
                            signer: keys,
                            signerMlDsaPublicKey: mlDsaPublicKey,
                        }),
                    );
                    report.replacement = {
                        document: fresh.document,
                        version: family.served?.version ?? 0,
                        mark: fresh.mark,
                    };
                } else if (family) {
                    // The mark after this read; a list it refuses refuses each node below.
                    try {
                        report.mark = markAfterRead(family.mark, family.chain.roster, family.list);
                    } catch (error) {
                        if (!(error instanceof CryptoError)) throw error;
                    }
                }
                const out: RotatedNode[] = [];
                for (const node of message.input.nodes) {
                    // Whether its own key opened: what fails its authentication after it is under it.
                    const keyed = { opened: false };
                    try {
                        let sent = node;
                        let carried: ReadonlySet<string> | undefined;
                        if (family && (node.shares.length > 0 || node.links.length > 0)) {
                            const carry = await carryNode({ ...family, workspaceId, node });
                            carried = carry.carried;
                            sent = {
                                ...node,
                                shares: node.shares.filter((share) => carry.carried.has(share.id)),
                                links: node.links.filter((link) => carry.carried.has(link.id)),
                            };
                            report.carried += carry.carried.size;
                            report.ended.push(...carry.ended);
                            if (carry.fromRemoved > 0)
                                report.fromRemoved[node.id] = carry.fromRemoved;
                        }
                        out.push(
                            await rotateOne(
                                workspaceId,
                                targetEpoch,
                                granterUserId,
                                sent,
                                judge,
                                closer,
                                writers,
                                keyed,
                                carried,
                                message.input.relabel === true,
                            ),
                        );
                    } catch (error) {
                        out.push({
                            id: node.id,
                            error:
                                error instanceof CryptoError
                                    ? error.message
                                    : 'This item could not be rotated.',
                            ...unopenedOf(error, keyed.opened),
                        });
                    }
                }
                return { nodes: out, ...(family ? { familyShares: report } : {}) };
            }
            case 'familyShareRecordCheck': {
                const { record, sharer, workspaceId, nodeId, granteeUserId } = message.input;
                if (!identityKey || identityKey.userId !== granteeUserId)
                    throw new CryptoError('Open your identity first.');
                const granteeKeys = [identityKey, ...identityHistory].flatMap((identity) =>
                    identity.kem
                        ? [
                              {
                                  encryptionPublicKey: decode(identity.publicKey, 32),
                                  kemPublicKey: decodeKemPublicKey(identity.kem.publicKey),
                              },
                          ]
                        : [],
                );
                // Made before the sharer's own upgrade, it is signed with the keys that replaced.
                const sharers = await granterKeysFor(sharer.userId, sharer).catch(() => []);
                for (const keys of sharers)
                    if (
                        await checkRecordAsGrantee({
                            signed: record,
                            sharer: { userId: sharer.userId, ...keys },
                            workspaceId,
                            nodeId,
                            granteeUserId,
                            granteeKeys,
                        })
                    )
                        return { verified: true };
                return { verified: false };
            }
            case 'familySharesCheck': {
                const { workspaceId } = message.input;
                const chain = groups.familyChainOf(workspaceId);
                const rosters = await rostersOnChain(chain, message.input.rosters);
                const verified = await servedList(
                    chain,
                    rosters,
                    workspaceId,
                    message.input.document,
                    message.input.documentVersion,
                );
                const mark = markAfterRead(
                    message.input.mark ? checkMark(message.input.mark) : null,
                    chain.roster,
                    verified,
                );
                return {
                    list: verified
                        ? {
                              listVersion: verified.list.listVersion,
                              entries: verified.list.entries.map((entry) => ({ ...entry })),
                              digest: verified.digest,
                          }
                        : null,
                    mark,
                };
            }
            case 'familySharesSign': {
                const { workspaceId } = message.input;
                requireWritable(workspaceId);
                if (!identityKey) throw new CryptoError('Open your identity first.');
                const chain = groups.familyChainOf(workspaceId);
                const rosters = await rostersOnChain(chain, message.input.rosters);
                const current = await servedList(
                    chain,
                    rosters,
                    workspaceId,
                    message.input.current,
                    message.input.documentVersion,
                );
                // What this device writes on is what it has seen: a replayed or forked `current`
                // is refused here as a key change would refuse it.
                const seen = markAfterRead(
                    message.input.mark ? checkMark(message.input.mark) : null,
                    chain.roster,
                    current,
                );
                const writerUserId = identityKey.userId;
                const { document, verified } = await asListed(chain, ({ keys, mlDsaPublicKey }) =>
                    writeFamilyShares({
                        chain,
                        workspaceId,
                        current,
                        entries: message.input.entries,
                        writerUserId,
                        signer: keys,
                        signerMlDsaPublicKey: mlDsaPublicKey,
                    }),
                );
                // The mark once this version is stored, for the caller to keep only then: the
                // version it signed is the newest it has seen, so the list before the edit cannot
                // be replayed at the next key change.
                return { document, mark: markAfterRead(seen, chain.roster, verified) };
            }
            case 'familySharesRepair': {
                const { workspaceId, documentVersion } = message.input;
                requireWritable(workspaceId);
                if (!identityKey) throw new CryptoError('Open your identity first.');
                const chain = groups.familyChainOf(workspaceId);
                const served = await verifyFamilyShares({
                    chain,
                    rosters: await rostersOnChain(chain, message.input.rosters),
                    workspaceId,
                    document: message.input.current,
                    documentVersion,
                });
                const writerUserId = identityKey.userId;
                const repaired = await asListed(chain, ({ keys, mlDsaPublicKey }) =>
                    repairFamilyShares({
                        chain,
                        workspaceId,
                        served,
                        mark: message.input.mark ? checkMark(message.input.mark) : null,
                        live: new Set(message.input.live),
                        ended: message.input.ended,
                        writerUserId,
                        signer: keys,
                        signerMlDsaPublicKey: mlDsaPublicKey,
                    }),
                );
                return (
                    repaired && {
                        document: repaired.document,
                        mark: repaired.mark,
                        kept: repaired.verified.list.entries.map((entry) => entry.digest),
                        ended: repaired.ended,
                    }
                );
            }
            case 'driveOpenWorkspace': {
                if (!accountKey || unlockedUserId !== message.input.userId)
                    throw new CryptoError('Unlock your account to open Drive.');
                const { grant } = message.input;
                // The grant's workspace is the one it is sealed for (its context): it must be the
                // one asked for, or a grant of another drive would open under that one's name.
                if (grant.workspaceId !== message.input.workspaceId)
                    throw new CryptoError(WORKSPACE_GRANT_ELSEWHERE);
                // A family folder this session opened (its id derived under its family) served as a
                // personal workspace would skip its version checks. A family's roster merely naming
                // the workspace is no reason: a hostile family could name the person's own drive.
                if (ledger.openedByFamily(grant.workspaceId)) throw new CryptoError(FAMILY_FOLDER);
                // Opened under the account root as a personal grant, a context no family's key opens
                // under: the account's own workspace, never an area, whatever a family's roster lists.
                // Opened every time, also at a version already held (a grant kept on the device opens
                // first, the server's after it): an envelope that does not open is refused, and one
                // that opens to another key than the one held at its version is too, never taken.
                const held = ledger.workspaceKey(grant.workspaceId, grant.workspaceKeyVersion);
                const root = accountKey.slice();
                try {
                    const key = await openWorkspaceKey(root, unlockedUserId, grant);
                    if (held) {
                        const same = sameBytes(held, key);
                        key.fill(0);
                        if (!same) throw new CryptoError(WORKSPACE_GRANT_CHANGED);
                        return {
                            workspaceId: grant.workspaceId,
                            workspaceKeyVersion: grant.workspaceKeyVersion,
                        };
                    }
                    ledger.openPersonalWorkspace(
                        grant.workspaceId,
                        grant.workspaceKeyVersion,
                        key as Uint8Array<ArrayBuffer>,
                    );
                    return {
                        workspaceId: grant.workspaceId,
                        workspaceKeyVersion: grant.workspaceKeyVersion,
                    };
                } finally {
                    root.fill(0);
                }
            }
            case 'driveSealDocument': {
                const { workspaceId, kind, version, document } = message.input;
                requirePagesDocument(kind);
                return sealWorkspaceDocument(workspaceId, kind, version, document);
            }
            case 'driveOpenDocument': {
                const { workspaceId, kind, version, envelope } = message.input;
                requirePagesDocument(kind);
                return openDocumentUnderAny(workspaceId, kind, version, envelope);
            }
            case 'driveReadBackup':
                return backupSeen(await readBackup(message.input));
            case 'driveChangeBackup': {
                const { workspaceId, changes } = message.input;
                // The type says so too, but a message can hold anything: one could push the kept keys out.
                if ((changes as readonly BackupChange[]).some((change) => change.do === 'old-key'))
                    throw new CryptoError('A page adds no key to the backup record.');
                const reading = await readBackup(message.input);
                const seen = backupSeen(reading);
                if (!seen.record) return { ...seen, write: null };
                const { document, over, applied, mark } = changeBackupRecord(reading, changes);
                const sealed = document && {
                    over,
                    ...(await sealWorkspaceDocument(
                        workspaceId,
                        BACKUP_DOCUMENT,
                        over + 1,
                        document,
                    )),
                };
                return { ...seen, write: { applied, sealed, mark } };
            }
            case 'driveRotateHalves':
                return {
                    halves: await ownSignatures.ofKeyChange(
                        recordSigner(),
                        message.input.signatures,
                    ),
                };
            case 'driveRotateCommit':
            case 'driveRotateDrop': {
                const { workspaceId, nodeIds } = message.input;
                ownSignatures.keysChanged(nodeIds);
                return message.operation === 'driveRotateDrop'
                    ? { dropped: ledger.dropPending(workspaceId, nodeIds) }
                    : { committed: ledger.commitPending(workspaceId, nodeIds) };
            }
            case 'driveCreateNodes': {
                const { workspaceId } = message.input;
                requireWritable(workspaceId);
                const out: CryptoResults['driveCreateNodes']['nodes'] = [];
                const created: { id: string; key: Uint8Array<ArrayBuffer>; epoch: number }[] = [];
                // Every node is signed by its writer: refuse before minting anything.
                if (!identityKey) throw new CryptoError('Open your identity first.');
                try {
                    for (const node of message.input.nodes) {
                        // Wrapped under its parent by the family write rules, and held rooted
                        // where its parent is: later nodes in the batch may be its children.
                        const { key, keyEnvelope } = await ledger.newNodeKey(workspaceId, node);
                        created.push({ id: node.id, key, epoch: node.keyEpoch });
                        const metadataEnvelope = await sealMetadata(node.metadata, key, {
                            workspaceId,
                            nodeId: node.id,
                            metadataVersion: 1,
                        });
                        out.push({
                            id: node.id,
                            keyEnvelope: encode(keyEnvelope),
                            metadataEnvelope: encode(metadataEnvelope),
                            metadataSignature: await signMetadata(
                                {
                                    workspaceId,
                                    nodeId: node.id,
                                    kind: node.kind,
                                    metadataVersion: 1,
                                },
                                metadataEnvelope,
                                node.signAs ?? 'ordinary',
                            ),
                        });
                    }
                } catch (error) {
                    for (const node of created) {
                        ledger.forgetNodeKey(workspaceId, node.id);
                        node.key.fill(0);
                    }
                    throw error;
                }
                return { nodes: out };
            }
            case 'driveOpenNodes': {
                const { workspaceId, nodes } = message.input;
                return { nodes: await openListed(ledger, workspaceId, nodes) };
            }
            case 'driveSealMetadata': {
                const { workspaceId, nodeId, kind, metadataVersion } = message.input;
                requireWritable(workspaceId);
                const { keyEpoch, row } = message.input;
                const entry = message.input.kept
                    ? { key: keptRight(workspaceId, nodeId, keyEpoch), epoch: keyEpoch }
                    : writableNodeKey(workspaceId, nodeId);
                if (!entry) throw new CryptoError('Open the containing folder first.');
                if (entry.epoch !== keyEpoch) throw new CryptoError(ITEM_CHANGED);
                if (!identityKey) throw new CryptoError('Open your identity first.');
                const metadataEnvelope = await sealMetadata(message.input.metadata, entry.key, {
                    workspaceId,
                    nodeId,
                    metadataVersion,
                });
                return {
                    metadataEnvelope: encode(metadataEnvelope),
                    metadataSignature: await signMetadata(
                        { workspaceId, nodeId, kind, metadataVersion },
                        metadataEnvelope,
                        message.input.signAs ?? 'ordinary',
                    ),
                    seen: row
                        ? await ledger.holdsKeyOf(workspaceId, { id: nodeId, keyEpoch, ...row })
                        : false,
                };
            }
            case 'driveSignatures':
                return ownSignatures.asNow(recordSigner(), message.input.signatures);
            case 'driveSignaturesKeep':
                return ownSignatures.keep(message.input.signatures);
            case 'driveOwnSigner': {
                const { workspaceId, signers, writers } = message.input;
                verifyPreflight(workspaceId, signers);
                return toldOf(await pairsKnown(signers, writers));
            }
            case 'driveVerify':
            case 'driveVerifyAs': {
                const { workspaceId } = message.input;
                // A pool helper holds no keys (rule 6): told whose records are this account's
                // own, and refusing what only a node's key can check, so the page asks the
                // session that holds the keys instead. Never a guess at a re-keyed record.
                const keyless = message.operation === 'driveVerifyAs';
                // Before anything waits: a family folder and a trust set that doesn't read are refused.
                verifyPreflight(
                    workspaceId,
                    message.input.signers,
                    keyless ? message.input.self : undefined,
                );
                const known = keyless
                    ? null
                    : await pairsKnown(message.input.signers, message.input.writers);
                const trusted = trustSet(
                    message.input.signers,
                    message.operation === 'driveVerifyAs' ? message.input.self : toldOf(known!),
                );
                const { readFor, keptFor, listsOf, listsAlone } = rowReader(
                    trusted,
                    known,
                    message.input.signers,
                    keyless ? undefined : message.input.halves,
                    keyless ? undefined : message.input.writers,
                );
                // Never a family folder here. In version 1 origins are read only where rekeyedFor reaches, so a
                // personal row is read as shipped apps read it, by its legacy columns, whatever is served. In
                // version 2 a row has no such columns, and its origin is what there is to read.
                const readsOrigin = (rekey: ServedRekey) =>
                    rekeyedFor({ ownerKind: 'personal' }) || keptInVersion2(rekey);
                const nodes: DriveVerifiedNode[] = [];
                // A personal drive's key changes are its owner's. Somebody else's earlier keys may not all be
                // known here, and a list under one of those is unchecked, never wrong.
                const me = (
                    keyless ? message.input.self.userId : identityKey!.userId
                ).toLowerCase();
                const owner = (keyless ? undefined : message.input.owner)?.toLowerCase() ?? me;
                const closerBy =
                    (lists: (id: string) => Promise<ListCheck | undefined>) =>
                    async (userId: string): Promise<ListSigner> => {
                        const id = userId.toLowerCase();
                        if (id !== owner) return null;
                        const keys = trusted.get(id);
                        if (!keys) return 'unchecked';
                        return listSignerOf(keys, id === me, await lists(id));
                    };
                const [closer, closerAlone] = [closerBy(listsOf), closerBy(listsAlone)];
                for (const node of message.input.nodes) {
                    if (
                        keyless &&
                        (node.metadataRekey ||
                            node.versions?.some((version) => version.rekey || version.pastKey))
                    )
                        throw new CryptoError('A re-keyed record is checked where its key is.');
                    // A re-keyed record reads as its origin, opened with the node's key at its epoch.
                    const key =
                        keyless || node.keyEpoch === undefined
                            ? null
                            : keyAtEpoch(workspaceId, node.id, node.keyEpoch);
                    const rekeyed = async (
                        record: RekeyedRecord | null,
                        rekeyer: string | null,
                        sealedUnder: Uint8Array | null = key,
                    ): Promise<{ integrity: RowVerdict; waits?: true; rekey: RekeyCheck }> => {
                        if (!record)
                            return {
                                integrity: 'unchecked',
                                rekey: { rekeyer: 'unchecked', bound: null },
                            };
                        if (isKeptInVersion2(record))
                            return keptFor({ record, nodeKey: sealedUnder, rekeyer });
                        const origin = record.origin.signerId;
                        const verdict = await rekeyedIntegrityOf(record, sealedUnder, {
                            origin: origin ? (trusted.get(origin.toLowerCase()) ?? null) : null,
                            rekeyer: rekeyer ? (trusted.get(rekeyer.toLowerCase()) ?? null) : null,
                        });
                        return {
                            integrity: verdict.origin,
                            rekey: { rekeyer: verdict.rekeyer, bound: verdict.bound },
                        };
                    };
                    const metadataStatement = {
                        workspaceId,
                        nodeId: node.id,
                        kind: node.kind,
                        metadataVersion: node.metadataVersion,
                    };
                    let metadata: { integrity: RowVerdict; waits?: true };
                    let metadataRekey: RekeyCheck | null = null;
                    if (node.metadataRekey && readsOrigin(node.metadataRekey)) {
                        const checked = await rekeyed(
                            readRekeyedRecord(
                                'metadata',
                                metadataStatement,
                                node.keyEpoch ?? 0,
                                node.metadataEnvelope,
                                node.metadataRekey,
                                null,
                            ),
                            node.metadataSigner,
                        );
                        ({ rekey: metadataRekey, ...metadata } = checked);
                    } else
                        metadata = await readFor({
                            ...metadataToJudge(metadataStatement, node.metadataEnvelope),
                            signer: node.metadataSigner,
                            signature: node.metadataSignature,
                        });
                    const versions: DriveVerifiedNode['versions'] = [];
                    for (const version of node.versions ?? []) {
                        const statement = {
                            workspaceId,
                            nodeId: node.id,
                            versionId: version.id,
                            objectId: version.objectId,
                            contentSuite: version.contentSuite,
                        };
                        // Under a past key: the key the record was sealed at is that one, and it has to be on
                        // the list the owner's device closed the key with, by any key they have had.
                        const past = version.pastKey
                            ? await underPastKey(
                                  { workspaceId, nodeId: node.id },
                                  key,
                                  { ...version, pastKey: version.pastKey },
                                  closer,
                                  closerAlone,
                              ).catch(pastUntold)
                            : null;
                        const under = past ? { listed: past.listed } : {};
                        let its: Omit<DriveVerifiedNode['versions'][number], 'id' | 'listed'>;
                        try {
                            if (version.rekey && readsOrigin(version.rekey))
                                its = await rekeyed(
                                    readRekeyedRecord(
                                        'version',
                                        statement,
                                        past?.epoch ?? node.keyEpoch ?? 0,
                                        version.contentKeyEnvelope,
                                        version.rekey,
                                        version.contentRoot,
                                    ),
                                    version.signer,
                                    past?.key,
                                );
                            else
                                its = await readFor({
                                    ...versionToJudge(
                                        statement,
                                        version.contentKeyEnvelope,
                                        version.contentRoot,
                                    ),
                                    signer: version.signer,
                                    signature: version.signature,
                                });
                        } finally {
                            past?.key?.fill(0);
                        }
                        const open = waitsStill(its, past);
                        const { waits: _own, ...said } = its;
                        versions.push({
                            id: version.id,
                            ...said,
                            ...(open ? { waits: true } : {}),
                            ...under,
                        });
                    }
                    nodes.push({
                        id: node.id,
                        metadata: metadata.integrity,
                        ...(metadata.waits ? { waits: true } : {}),
                        ...(metadataRekey ? { metadataRekey } : {}),
                        versions,
                    });
                }
                return { nodes };
            }
            case 'driveRewrapNode': {
                const { workspaceId, nodeId, parentId, parentKeyEpoch, keyEpoch, row } =
                    message.input;
                const back = message.input.kept
                    ? keptRight(workspaceId, nodeId, keyEpoch)
                    : undefined;
                const node = { id: nodeId, parentId, parentKeyEpoch, keyEpoch };
                const keyEnvelope = await ledger.rewrapNode(workspaceId, node, back);
                if (back)
                    rememberNodeKey(
                        workspaceId,
                        nodeId,
                        back.slice() as Uint8Array<ArrayBuffer>,
                        keyEpoch,
                        rootOf(workspaceId, parentId, parentKeyEpoch),
                    );
                return {
                    keyEnvelope: encode(keyEnvelope),
                    seen: row
                        ? await ledger.holdsKeyOf(workspaceId, { id: nodeId, keyEpoch, ...row })
                        : false,
                };
            }
            case 'driveJudgeKept': {
                const { workspaceId, page } = message.input;
                const { version, ...keys } = pageKeys(workspaceId);
                const judged = await judgeKept({ workspaceId, ...keys, page });
                // Locked while it was working: nothing of it is held.
                if (expected !== generation) zeroOpened(judged);
                checkGeneration(expected);
                holdOpened(workspaceId, page, judged, version);
                return {
                    verdicts: judged.verdicts,
                    names: [...judged.names].map(([id, metadata]) => ({ id, metadata })),
                };
            }
            case 'driveLookNodes': {
                const { workspaceId, page } = message.input;
                const { version, ...keys } = pageKeys(workspaceId);
                if (message.input.fresh) dropPaths(workspaceId);
                const known = paths.get(workspaceId) ?? new Map<string, FolderPath>();
                const nodes = new Map(
                    [...page.above, ...page.items].map(({ node }) => [node.id, node]),
                );
                const judged = await judgeLook({
                    workspaceId,
                    ...keys,
                    page,
                    known: [...known.values()],
                });
                if (expected !== generation) zeroOpened(judged);
                checkGeneration(expected);
                const folders = judged.folders.map((folder) => ({
                    ...folder,
                    keys: folder.keys.map((key) => key.slice()),
                }));
                holdOpened(workspaceId, page, judged, version, message.input.forLinks);
                // A folder's keys are as they were found while nothing at or above it has changed.
                for (const folder of folders) {
                    const at = keptRef(folder.nodeId, folder.keyEpoch);
                    let changeSeq = 0;
                    const seen = new Set<string>();
                    for (let id: string | null = folder.nodeId; id && !seen.has(id);) {
                        seen.add(id);
                        const node = nodes.get(id);
                        // One deleted forever, or not on the page: the server is asked each time.
                        if (!node) changeSeq = Infinity;
                        changeSeq = Math.max(changeSeq, node?.changeSeq ?? 0);
                        id = node?.parentId ?? null;
                    }
                    const before = known.get(at);
                    if (changeSeq === Infinity) {
                        // Left out of this page, then, as the server was told it was had.
                        for (const key of folder.keys) key.fill(0);
                        continue;
                    }
                    for (const key of before?.keys ?? []) key.fill(0);
                    known.set(at, { ...folder, changeSeq });
                }
                paths.set(workspaceId, known);
                for (const [index, look] of judged.looks.entries()) {
                    if (message.input.forLinks) break;
                    const at = `${workspaceId}/${look.id}`;
                    if (look.do !== 'rekey') {
                        looked.delete(at);
                        continue;
                    }
                    const back = page.items[index]!.names.find(
                        (name) => name.metadataVersion === look.name,
                    );
                    looked.set(at, { ...look, back: back?.metadataEnvelope ?? null });
                }
                return {
                    looks: judged.looks,
                    cut: judged.cut,
                    shut: judged.verdicts.flatMap((verdict) =>
                        judged.present.has(verdict.id) ||
                        (verdict.do === 'repair' && verdict.key?.back)
                            ? []
                            : [verdict.id],
                    ),
                    // The newest, as many as a look may name.
                    had: [...known.values()].slice(-200).map(({ nodeId, keyEpoch, changeSeq }) => ({
                        nodeId,
                        keyEpoch,
                        changeSeq,
                    })),
                };
            }
            case 'driveJudgeReplaced':
                return replaced.judge(message.input, () => checkGeneration(expected));
            case 'driveReplacedReach': {
                const { workspaceId, group } = message.input;
                const { roster } = groups.walkChainOf(workspaceId, group);
                const trust = await writersDigest(group.writers);
                return {
                    reach: `${roster.rosterVersion}.${identityKey?.keyVersion ?? 0}.${trust}`,
                };
            }
            case 'driveSettleReplaced':
                return replaced.settleFiles(message.input, () => checkGeneration(expected));
            case 'driveUploadPrepare': {
                const { workspaceId, nodeId, versionId, objectId, plaintextSize } = message.input;
                requireWritable(workspaceId);
                const node = writableNodeKey(workspaceId, nodeId);
                if (!node) throw new CryptoError('Open the containing folder first.');
                if (node.epoch !== message.input.keyEpoch) throw new CryptoError(ITEM_CHANGED);
                if (!identityKey) throw new CryptoError('Open your identity first.');
                const suite =
                    message.input.contentSuite === SIGNED_CONTENT_SUITE &&
                    identityKey.identityVersion === 3
                        ? SIGNED_CONTENT_SUITE
                        : CONTENT_SUITE;
                forgetUpload(objectId, arrival);
                // The key its `photo` value was sealed under, or a fresh one where it has none.
                const contentKey = staged.get(objectId) ?? generateKey();
                staged.delete(objectId);
                const upload = await newUpload(contentKey, message.input, suite);
                const { thumbnailBytes, thumbnailHash, contentNonce } = upload;
                const at = { workspaceId, nodeId, versionId, objectId };
                const record = { suite, contentKey, plaintextSize, thumbnailBytes, thumbnailHash };
                const envelope = await sealVersionRecord(record, node.key, at);
                if (suite === SIGNED_CONTENT_SUITE) {
                    // By the record as it opens, which is all that anybody else will have of the file.
                    const opened = await openVersionRecord(envelope, node.key, { ...at, suite });
                    const of = { suite, workspaceId, objectId, plaintextSize };
                    const file = { ...opened, ...of, contentNonce };
                    upload.signed = {
                        parts: createSignedUpload(file),
                        nodeId,
                        versionId,
                        envelope,
                    };
                    opened.contentKey.fill(0);
                }
                const hash = hashes.get(objectId);
                if (hash && hash.size !== plaintextSize)
                    throw new CryptoError('The file changed since the upload started.');
                const checks = await hash?.checks(contentKey);
                if (message.input.hash && !checks)
                    upload.sent = await createSentHash(plaintextSize);
                uploads.set(objectId, upload);
                return {
                    contentNonce: encode(contentNonce),
                    contentKeyEnvelope: encode(envelope),
                    versionSignature: upload.signed
                        ? null
                        : await signVersion(
                              { ...at, contentSuite: suite },
                              envelope,
                              null,
                              message.input.signAs ?? 'ordinary',
                          ),
                    keyId: encode(await historyKeyId(node.key)),
                    contentSuite: suite,
                    chunkCount: upload.chunkCount,
                    ciphertextSize: ciphertextSize(suite, plaintextSize, thumbnailBytes),
                    thumbnail: upload.thumbnail?.slice() ?? null,
                    checks: checks ?? null,
                };
            }
            case 'driveUploadSign': {
                const { workspaceId, objectId, signAs } = message.input;
                requireWritable(workspaceId);
                const upload = uploads.get(objectId);
                if (upload?.workspaceId !== workspaceId)
                    throw new CryptoError('This upload is no longer prepared. Start it again.');
                return { versionSignature: await signUpload(upload, objectId, signAs) };
            }
            case 'driveUploadLanded': {
                const { workspaceId, nodeId, keyEpoch, version, plaintextSize } = message.input;
                const node = nodeKey(workspaceId, nodeId);
                if (node?.epoch !== keyEpoch || !identityKey?.mlDsa) return { well: null };
                const { userId, keyVersion, signingPublicKey } = identityKey;
                const { signer, signature, contentRoot, objectId, contentSuite } = version;
                if (version.rekey) return { well: null };
                if (!signer || !signature || !contentRoot) return { well: false };
                const row = {
                    statement: {
                        workspaceId,
                        nodeId,
                        versionId: version.id,
                        objectId,
                        contentSuite,
                    },
                    envelope: version.contentKeyEnvelope,
                    contentRoot,
                    signer,
                    signature,
                    plaintextSize,
                };
                const well = await isOwnRow(row, node.key, {
                    writer: { kind: 'account', userId, keyVersion },
                    signingPublicKey: decode(signingPublicKey, 32),
                    mlDsaPublicKey: identityMlDsaPublicKey(),
                });
                return { well };
            }
            case 'driveUploadHash': {
                const { objectId, file, size, index, bytes } = message.input;
                if (index === 0) hashes.set(objectId, await createFileHash(size));
                const hash = hashes.get(objectId);
                if (hash?.size !== size)
                    throw new CryptoError('The file changed since the upload started.');
                const length = Math.max(0, Math.min(CHUNK_SIZE, size - index * CHUNK_SIZE));
                const chunk = bytes ?? (await readBytes(file, size, index, length));
                if (chunk.byteLength !== length)
                    throw new CryptoError('The file changed since the upload started.');
                await hash.add(chunk, index);
                chunk.fill(0);
                return { hashed: hash.hashed() };
            }
            case 'driveUploadPhoto': {
                const { workspaceId, objectId, key, details } = message.input;
                requireWritable(workspaceId);
                const ctx = { workspaceId, objectId };
                if (key === 'held') {
                    const upload = uploads.get(objectId);
                    if (!upload) throw new CryptoError('This upload is not open here.');
                    const fingerprint = upload.sent?.fingerprint() ?? null;
                    const known = { ...details, fingerprint };
                    return {
                        photo: await sealPhoto(known, upload.contentKey, ctx, photoOwner()),
                        hashed: fingerprint !== null,
                    };
                }
                forgetStaged(objectId);
                const contentKey = generateKey();
                staged.set(objectId, contentKey);
                const fingerprint = hashes.get(objectId)?.fingerprint() ?? null;
                const known = { ...details, fingerprint };
                return {
                    photo: await sealPhoto(known, contentKey, ctx, photoOwner()),
                    hashed: fingerprint !== null,
                };
            }
            case 'driveOpenPhotos': {
                const { workspaceId } = message.input;
                const photos: (OpenedPhoto | null)[] = [];
                for (const { nodeId, version, photo } of message.input.files) {
                    const node = nodeKey(workspaceId, nodeId);
                    let contentKey: Uint8Array | null = null;
                    try {
                        if (!node) throw new CryptoError('Open the containing folder first.');
                        const opened = await openVersionUnder(
                            node.key,
                            workspaceId,
                            nodeId,
                            version,
                        );
                        contentKey = opened.contentKey;
                        const ctx = { workspaceId, objectId: version.objectId };
                        photos.push(await openPhoto(photo, contentKey, ctx, photoOwner()));
                    } catch (error) {
                        if (!(error instanceof CryptoError)) throw error;
                        photos.push(null);
                    } finally {
                        contentKey?.fill(0);
                    }
                }
                return { photos };
            }
            case 'driveThumbnailFetch':
            case 'driveDownloadChunk':
                // Begun by handle (beginThumbnail, beginChunk), which takes two turns for each.
                throw new CryptoError('This is read outside the queue.');
            case 'driveOpenVersions': {
                const { workspaceId, nodeId } = message.input;
                const node = nodeKey(workspaceId, nodeId);
                if (!node) throw new CryptoError('Open the containing folder first.');
                const versions: DriveOpenedVersion[] = [];
                for (const version of message.input.versions) {
                    try {
                        const opened = await openVersionUnder(
                            node.key,
                            workspaceId,
                            nodeId,
                            version,
                        );
                        opened.contentKey.fill(0);
                        versions.push({
                            id: version.id,
                            plaintextSize: opened.plaintextSize,
                            thumbnailBytes: opened.thumbnailBytes,
                        });
                    } catch (error) {
                        versions.push({
                            id: version.id,
                            error:
                                error instanceof CryptoError
                                    ? error.message
                                    : 'This version could not be opened.',
                        });
                    }
                }
                return { versions, keyEpoch: node.epoch };
            }
            case 'driveUploadRewrap': {
                const { workspaceId, objectId, nodeId, versionId } = message.input;
                requireWritable(workspaceId);
                const upload = uploads.get(objectId);
                if (!upload) throw new CryptoError('This upload is not open here.');
                const node = writableNodeKey(workspaceId, nodeId);
                if (!node) throw new CryptoError('Open the destination folder first.');
                if (node.epoch !== message.input.keyEpoch) throw new CryptoError(ITEM_CHANGED);
                if (!identityKey) throw new CryptoError('Open your identity first.');
                const { contentKey, plaintextSize, thumbnailBytes, signed } = upload;
                const suite = signed ? SIGNED_CONTENT_SUITE : CONTENT_SUITE;
                const at = { workspaceId, nodeId, versionId, objectId };
                const record = {
                    suite,
                    contentKey,
                    plaintextSize,
                    thumbnailBytes,
                    thumbnailHash: null,
                };
                const envelope = await sealVersionRecord(
                    signed?.parts.record() ?? record,
                    node.key,
                    at,
                );
                return {
                    contentKeyEnvelope: encode(envelope),
                    versionSignature: await signVersion(
                        { ...at, contentSuite: suite },
                        envelope,
                        signed && (await signed.parts.root()),
                        message.input.signAs ?? 'ordinary',
                    ),
                    keyId: encode(await historyKeyId(node.key)),
                };
            }
            case 'driveRestoreVersion': {
                const { workspaceId, nodeId, version, versionId, signAs } = message.input;
                requireWritable(workspaceId);
                const node = writableNodeKey(workspaceId, nodeId);
                if (!node) throw new CryptoError('Open the containing folder first.');
                const { keyEpoch, row } = message.input;
                if (
                    node.epoch !== keyEpoch ||
                    (row &&
                        !(await ledger.holdsKeyOf(workspaceId, { id: nodeId, keyEpoch, ...row })))
                )
                    throw new CryptoError(ITEM_CHANGED);
                if (!identityKey) throw new CryptoError('Open your identity first.');
                const { objectId } = version;
                const opened = await openVersionUnder(node.key, workspaceId, nodeId, version);
                try {
                    const at = { workspaceId, nodeId, versionId, objectId };
                    const envelope = await sealVersion(opened, node.key, {
                        ...at,
                        suite: opened.suite,
                    });
                    return {
                        contentKeyEnvelope: encode(envelope),
                        versionSignature: await signVersion(
                            { ...at, contentSuite: opened.suite },
                            envelope,
                            version.contentRoot,
                            signAs,
                        ),
                        keyId: encode(await historyKeyId(node.key)),
                    };
                } finally {
                    opened.contentKey.fill(0);
                }
            }
            case 'driveCopyFile': {
                const { workspaceId, source, node, versionId } = message.input;
                // A copy re-signs its source: in a family folder only as the family's member list
                // judges it, so a former member's record is never signed as this person's own.
                const group = message.input.group ?? null;
                if (isArea(workspaceId) && !group)
                    throw new CryptoError(
                        'A family folder’s files are copied only with the family’s trust.',
                    );
                if (group && group.staged !== null)
                    throw new CryptoError('A copy is judged by the family as it stands.');
                requireWritable(workspaceId);
                const sourceKey = nodeKey(workspaceId, source.nodeId);
                if (!sourceKey) throw new CryptoError('Open the containing folder first.');
                if (!identityKey) throw new CryptoError('Open your identity first.');
                // The source as a reading would check it: only what verified is vouched for again,
                // and a copy of something saved from a link stays saved.
                const { trusted, read, kept } = await trustedReader(message.input);
                // A re-keyed source served without its key epoch: its signature columns are the
                // walker's, so nothing about its writer can be judged, and it is not copied.
                const origins = [source.metadataRekey, source.rekey].filter((each) => !!each);
                const untold = () =>
                    new CryptoError(
                        'HushOS couldn’t check who wrote this, so it was not locked again. Try again.',
                    );
                if (
                    source.keyEpoch === undefined &&
                    (group !== null ? origins.length > 0 : origins.some(keptInVersion2))
                )
                    throw untold();
                // A re-keyed source is judged on its writer's record, where origins are read.
                const readsOrigin = (rekey: ServedRekey) =>
                    source.keyEpoch !== undefined &&
                    (group !== null
                        ? rekeyedFor({ ownerKind: isArea(workspaceId) ? 'group' : 'personal' })
                        : keptInVersion2(rekey));
                const originKey = origins.some(readsOrigin)
                    ? keyAtEpoch(workspaceId, source.nodeId, source.keyEpoch!)
                    : null;
                const rekeyedOf = (
                    record: 'metadata' | 'version',
                    statement: MetadataStatement | VersionStatement,
                    envelope: string,
                    rekey: ServedRekey | null | undefined,
                    rekeyer: string | null,
                ) => {
                    if (!rekey || !readsOrigin(rekey)) return {};
                    const kept = readRekeyedRecord(
                        record,
                        statement,
                        source.keyEpoch!,
                        envelope,
                        rekey,
                        source.contentRoot,
                    );
                    if (!kept) throw untold();
                    return { rekeyed: { record: kept, nodeKey: originKey, rekeyer } };
                };
                const metadataStatement = {
                    workspaceId,
                    nodeId: source.nodeId,
                    kind: 'file' as const,
                    metadataVersion: source.metadataVersion,
                };
                const versionStatement = {
                    workspaceId,
                    nodeId: source.nodeId,
                    versionId: source.id,
                    objectId: source.objectId,
                    contentSuite: source.contentSuite,
                };
                const metadataRecord = {
                    ...metadataToJudge(metadataStatement, source.metadataEnvelope),
                    signer: source.metadataSigner,
                    signature: source.metadataSignature,
                    ...rekeyedOf(
                        'metadata',
                        metadataStatement,
                        source.metadataEnvelope,
                        source.metadataRekey,
                        source.metadataSigner,
                    ),
                };
                const versionRecord = {
                    ...versionToJudge(
                        versionStatement,
                        source.contentKeyEnvelope,
                        source.contentRoot,
                    ),
                    signer: source.signer,
                    signature: source.signature,
                    ...rekeyedOf(
                        'version',
                        versionStatement,
                        source.contentKeyEnvelope,
                        source.rekey,
                        source.signer,
                    ),
                };
                // In a family folder the family's judge (it refuses another group's or a
                // personal workspace); elsewhere this person's own pins.
                const judge = group
                    ? await groups.copyJudge(workspaceId, group, trusted)
                    : personalCopyJudge(read, kept);
                const metadataForm = (await judge(metadataRecord)) ?? 'resealed';
                const versionForm = (await judge(versionRecord)) ?? 'resealed';
                const parentKey = wrapKeyFor(workspaceId, node.parentId, node.parentKeyEpoch);
                const opened = await openVersionUnder(
                    sourceKey.key,
                    workspaceId,
                    source.nodeId,
                    source,
                );
                const contentKey = opened.contentKey;
                const key = generateKey();
                try {
                    const keyEnvelope = await wrapNodeKey(key, parentKey, {
                        workspaceId,
                        nodeId: node.id,
                        parentId: node.parentId,
                        parentKeyEpoch: node.parentKeyEpoch,
                        keyEpoch: node.keyEpoch,
                    });
                    const metadataEnvelope = await sealMetadata(node.metadata, key, {
                        workspaceId,
                        nodeId: node.id,
                        metadataVersion: 1,
                    });
                    // The same record under the new node key, in the object's own suite:
                    // the object is shared, so nothing about how it opens may change.
                    const contentKeyEnvelope = await sealVersion(
                        {
                            contentKey,
                            plaintextSize: opened.plaintextSize,
                            thumbnailBytes: opened.thumbnailBytes,
                        },
                        key,
                        {
                            workspaceId,
                            nodeId: node.id,
                            versionId,
                            objectId: source.objectId,
                            suite: opened.suite,
                        },
                    );
                    const signatures = {
                        metadataSignature: await signMetadata(
                            { workspaceId, nodeId: node.id, kind: 'file', metadataVersion: 1 },
                            metadataEnvelope,
                            metadataForm,
                        ),
                        versionSignature: await signVersion(
                            {
                                workspaceId,
                                nodeId: node.id,
                                versionId,
                                objectId: source.objectId,
                                contentSuite: opened.suite,
                            },
                            contentKeyEnvelope,
                            source.contentRoot,
                            versionForm,
                        ),
                    };
                    rememberNodeKey(
                        workspaceId,
                        node.id,
                        key,
                        node.keyEpoch,
                        rootOf(workspaceId, node.parentId, node.parentKeyEpoch),
                    );
                    return {
                        keyEnvelope: encode(keyEnvelope),
                        metadataEnvelope: encode(metadataEnvelope),
                        contentKeyEnvelope: encode(contentKeyEnvelope),
                        keyId: encode(await historyKeyId(key)),
                        ...signatures,
                    };
                } catch (error) {
                    key.fill(0);
                    throw error;
                } finally {
                    contentKey.fill(0);
                }
            }
            case 'driveUploadReopen': {
                const { workspaceId, nodeId, versionId, objectId, plaintextSize } = message.input;
                requireWritable(workspaceId);
                // Only opens the version's content key (a read): the write that follows goes
                // through driveUploadRewrap or driveCreateNodes, which ask the key's root.
                const node = nodeKey(workspaceId, nodeId);
                if (!node) throw new CryptoError('Open the containing folder first.');
                const suite = message.input.contentSuite;
                if (suite !== CONTENT_SUITE && suite !== SIGNED_CONTENT_SUITE)
                    throw new CryptoError(
                        'This upload was started by an older version of HushOS. Start it again.',
                    );
                forgetUpload(objectId, arrival);
                const opened = await openVersionUnder(node.key, workspaceId, nodeId, {
                    id: versionId,
                    objectId,
                    contentKeyEnvelope: message.input.contentKeyEnvelope,
                    contentSuite: suite,
                    plaintextSize: null,
                });
                // The journal must agree with the envelope on the size and hold the very
                // trailer that was sealed at begin; otherwise it is uncertain and does not resume.
                const thumbnail = message.input.thumbnail
                    ? (new Uint8Array(message.input.thumbnail) as Uint8Array<ArrayBuffer>)
                    : null;
                if (
                    opened.plaintextSize !== plaintextSize ||
                    (thumbnail?.byteLength ?? 0) !== trailerLength(opened.thumbnailBytes) ||
                    // Readers hold it to the hash in the record, and none would show another.
                    (thumbnail &&
                        opened.thumbnailHash &&
                        !sameBytes(await partHash(thumbnail), opened.thumbnailHash))
                ) {
                    opened.contentKey.fill(0);
                    throw new CryptoError('This upload cannot be resumed on this device.');
                }
                const contentNonce = decode(
                    message.input.contentNonce,
                    16,
                ) as Uint8Array<ArrayBuffer>;
                const length = contentLength(suite, plaintextSize, opened.thumbnailBytes);
                let signed: SignedFile | null = null;
                if (suite === SIGNED_CONTENT_SUITE) {
                    const of = { suite, workspaceId, objectId, plaintextSize };
                    const file = { ...opened, ...of, contentNonce };
                    signed = {
                        parts: createSignedUpload(file, message.input.hashes),
                        nodeId,
                        versionId,
                        envelope: decode(message.input.contentKeyEnvelope),
                    };
                }
                uploads.set(objectId, {
                    workspaceId,
                    contentKey: opened.contentKey,
                    contentNonce,
                    plaintextSize,
                    contentLength: length,
                    chunkCount: chunkCount(length),
                    thumbnailBytes: opened.thumbnailBytes,
                    thumbnail,
                    requests: new Map(),
                    encrypted: new Map(),
                    // The chunks sent before aren't read again, so the file's hash is not known.
                    sent: null,
                    signed,
                });
                return {
                    chunkCount: chunkCount(length),
                    ciphertextSize: ciphertextSize(suite, plaintextSize, opened.thumbnailBytes),
                };
            }
            case 'driveUploadDigest': {
                const upload = uploads.get(message.input.objectId);
                if (!upload)
                    throw new CryptoError('This upload is no longer prepared. Start it again.');
                const plaintext = await readChunk(upload, message.input.file, message.input.index);
                if (upload.signed) {
                    const { index } = message.input;
                    const trailer = upload.thumbnail;
                    const sealed = await upload.signed.parts
                        .seal(index, plaintext, { trailer })
                        .finally(() => plaintext.fill(0));
                    if (sealed.same) sealed.part.fill(0);
                    return { digest: sealed.hash };
                }
                const digest = await chunkDigest(plaintext, upload.contentKey);
                plaintext.fill(0);
                return { digest: encode(digest) };
            }
            case 'driveUploadEncrypt': {
                const { objectId, file, index } = message.input;
                const upload = uploads.get(objectId);
                if (!upload)
                    throw new CryptoError('This upload is no longer prepared. Start it again.');
                const plaintext = await readChunk(upload, file, index);
                // The file's own bytes, without the padding: what driveUploadHash read of it.
                const own = plaintext.subarray(0, upload.plaintextSize - index * CHUNK_SIZE);
                const padding = index > 0 && upload.plaintextSize <= index * CHUNK_SIZE;
                const checked = async () =>
                    padding ? null : chunkCheck(await chunkHash(own), upload.contentKey);
                if (upload.signed) {
                    const { md5 } = message.input;
                    const trailer = upload.thumbnail;
                    const [sealed, check] = await Promise.all([
                        upload.signed.parts.seal(index, plaintext, { trailer, md5 }),
                        checked(),
                    ]).catch((error: unknown) => {
                        plaintext.fill(0);
                        throw error;
                    });
                    if (check !== null) upload.sent?.add(own, index, check);
                    plaintext.fill(0);
                    upload.encrypted.get(index)?.fill(0);
                    upload.encrypted.delete(index);
                    if (!sealed.same) return { digest: sealed.hash, bytes: 0, check };
                    upload.encrypted.set(index, sealed.part);
                    const { hash, part, same: _, ...sums } = sealed;
                    return { digest: hash, bytes: part.byteLength, check, ...sums };
                }
                const [chunk, digest, check] = await Promise.all([
                    encryptChunk(plaintext, upload.contentKey, upload.contentNonce, {
                        workspaceId: upload.workspaceId,
                        objectId,
                        suite: CONTENT_SUITE,
                        index,
                        chunkCount: upload.chunkCount,
                        plaintextSize: upload.plaintextSize,
                        thumbnailBytes: upload.thumbnailBytes,
                    }),
                    chunkDigest(plaintext, upload.contentKey),
                    checked(),
                ]);
                if (check !== null) upload.sent?.add(own, index, check);
                plaintext.fill(0);
                // The last part carries the trailer after the last chunk: one PUT, one range.
                let ciphertext = chunk as Uint8Array<ArrayBuffer>;
                if (index === upload.chunkCount - 1 && upload.thumbnail) {
                    ciphertext = new Uint8Array(chunk.byteLength + upload.thumbnail.byteLength);
                    ciphertext.set(chunk, 0);
                    ciphertext.set(upload.thumbnail, chunk.byteLength);
                    chunk.fill(0);
                }
                upload.encrypted.get(index)?.fill(0);
                upload.encrypted.set(index, ciphertext);
                return { digest: encode(digest), bytes: ciphertext.byteLength, check };
            }
            case 'driveUploadSend':
                // Sent from the queue by handle, which does not wait here for the store's answer.
                return await sendPart(message.input, hooks);
            case 'driveUploadCancel':
                // Handled out of band (handle), never on the queue behind the PUT it stops.
                return cancelUpload(message.input, arrival);
            case 'driveUploadForget':
                if (!message.input.sealedOnly) {
                    hashes.delete(message.input.objectId);
                    forgetStaged(message.input.objectId);
                }
                return { forgotten: forgetUpload(message.input.objectId, arrival) };
            case 'driveDownloadOpen': {
                const { reader, workspaceId, nodeId, version } = message.input;
                if (typeof reader !== 'string' || !reader)
                    throw new CryptoError('A download needs a reader.');
                const node = nodeKey(workspaceId, nodeId);
                if (!node) throw new CryptoError('Open the containing folder first.');
                // This reader's own earlier key only: another reader of the object keeps its own.
                closeDownload(reader);
                const opened = await openVersionUnder(node.key, workspaceId, nodeId, version);
                const file = {
                    ...opened,
                    workspaceId,
                    objectId: version.objectId,
                    contentNonce: decode(message.input.contentNonce, 16),
                };
                let list: Download['list'] = null;
                if (file.suite === SIGNED_CONTENT_SUITE)
                    try {
                        // The root of this very row, whose record is checked with it: never one an address brings.
                        const root = version.contentRoot;
                        if (!root)
                            throw new CryptoError(
                                'HushOS answered with something this app can’t read.',
                            );
                        const { hashes } = message.input;
                        list = { root, held: null, making: null };
                        // One that isn't the signed list is none: the file itself can still be whole.
                        if (hashes) list.held = await hashesOf(file, hashes, root);
                        list.held ??= madeLists.get(file, root);
                    } catch (error) {
                        opened.contentKey.fill(0);
                        throw error;
                    }
                const chunkCount = chunksOf(file);
                downloads.set(reader, {
                    ...file,
                    chunkCount,
                    list,
                    closed: new AbortController(),
                    slot: slots(CHUNKS_OUT),
                });
                // Every chunk, padding included: a reader that stopped at the file's last chunk
                // would show the store where the file ends. Chunks past it come back empty.
                return {
                    chunkCount,
                    plaintextSize: opened.plaintextSize,
                    thumbnailBytes: opened.thumbnailBytes,
                    listed: list === null || list.held !== null || chunkCount === 1,
                };
            }
            case 'driveDownloadClose':
                return { closed: closeDownload(message.input.reader) };
            case 'driveAddLinkMake':
                return addLinks.make(message.input);
            case 'driveAddLinkTitles':
                return addLinks.titles(message.input);
            case 'driveAddLinkSecret':
                return addLinks.secretOf(message.input);
            case 'driveAddLinkChange':
                return addLinks.change(message.input);
            case 'driveAddLinksRead':
                return addLinks.listLinks(message.input);
            case 'driveAddLinksSeen':
                return addLinks.listsSeen();
            case 'driveAddLinksWrite':
                return addLinks.changeLinks(message.input);
            case 'driveAddLinkTitlesByList':
                return addLinks.listedTitles(message.input);
            case 'driveAddLinkChangeByList':
                return addLinks.changeListed(message.input);
            case 'driveAddLinkAddress':
                return addLinks.addressOf(message.input);
            case 'driveAddPageOpen':
                return addLinks.openPage(message.input);
            case 'driveSealPageReport':
                return addLinks.report(message.input);
            case 'driveSentPrepare': {
                const { objectId, plaintextSize, details } = message.input;
                // Refused before anything is made.
                addLinks.pageOf(message.input);
                forgetUpload(objectId, arrival);
                const contentKey = generateKey();
                const upload = await newUpload(contentKey, message.input);
                const { thumbnailBytes } = upload;
                const record = { contentKey, plaintextSize, thumbnailBytes };
                const drop = await addLinks.sealSent(message.input, record, details);
                uploads.set(objectId, upload);
                return {
                    ...drop,
                    contentNonce: encode(upload.contentNonce),
                    chunkCount: upload.chunkCount,
                    ciphertextSize: ciphertextSize(CONTENT_SUITE, plaintextSize, thumbnailBytes),
                };
            }
            case 'driveSentOpen':
                return addLinks.openSent(message.input);
            case 'driveSentForget':
                return addLinks.forgetSent(message.input);
            case 'driveSentRead': {
                const { reader, objectId } = message.input;
                if (typeof reader !== 'string' || !reader)
                    throw new CryptoError('A download needs a reader.');
                const file = addLinks.heldFile(objectId);
                closeDownload(reader);
                const { plaintextSize, thumbnailBytes } = file.record;
                const chunks = chunkCount(
                    contentLength(CONTENT_SUITE, plaintextSize, thumbnailBytes),
                );
                downloads.set(reader, {
                    workspaceId: file.workspaceId,
                    objectId,
                    suite: CONTENT_SUITE,
                    contentKey: file.record.contentKey.slice(),
                    contentNonce: file.contentNonce,
                    plaintextSize,
                    thumbnailBytes,
                    thumbnailHash: null,
                    chunkCount: chunks,
                    list: null,
                    closed: new AbortController(),
                    slot: slots(CHUNKS_OUT),
                    whole: (opened) => addLinks.proved(file, opened),
                });
                return { chunkCount: chunks, proven: file.proven };
            }
            case 'driveSentTakeIn': {
                const { workspaceId, objectId, node, name, photo } = message.input;
                requireWritable(workspaceId);
                const file = addLinks.heldFile(objectId);
                // It goes into the drive its link is in, and nowhere before its sizes are proven.
                if (file.workspaceId !== workspaceId || !file.proven)
                    throw new CryptoError('This file can’t be added yet. Try again.');
                if (!identityKey) throw new CryptoError('Open your identity first.');
                const { contentKey, plaintextSize } = file.record;
                const { mime, modified, from } = file.details;
                const { ids } = file;
                const at = { workspaceId, nodeId: ids.node.id };
                const attributes = {
                    [SENT_LINK_ATTRIBUTE]: file.linkId,
                    ...(from === null ? {} : { [SENT_NAME_ATTRIBUTE]: from }),
                    [PHOTO_ATTRIBUTE]: await sealPhoto(
                        { ...photo, fingerprint: null },
                        contentKey,
                        { workspaceId, objectId },
                        photoOwner(),
                    ),
                };
                const parentKey = wrapKeyFor(workspaceId, node.parentId, node.parentKeyEpoch);
                // Not held for the file, as a new folder's is: under these very ids another device may
                // have been first, with a key of its own. It opens from its row, like anybody's.
                const key = generateKey();
                try {
                    const keyEnvelope = await wrapNodeKey(key, parentKey, { ...node, ...at });
                    const metadata = await sealMetadata(
                        { name, mime, size: plaintextSize, modified, attributes },
                        key,
                        { ...at, metadataVersion: 1 },
                    );
                    const version = { ...at, versionId: ids.version.id, objectId };
                    const envelope = await sealVersion(file.record, key, {
                        ...version,
                        suite: CONTENT_SUITE,
                    });
                    return {
                        ...ids,
                        keyEnvelope: encode(keyEnvelope),
                        metadataEnvelope: encode(metadata),
                        metadataSignature: await signMetadata(
                            { ...at, kind: 'file', metadataVersion: 1 },
                            metadata,
                            'saved',
                        ),
                        contentKeyEnvelope: encode(envelope),
                        versionSignature: await signVersion(
                            { ...version, contentSuite: CONTENT_SUITE },
                            envelope,
                            null,
                            'saved',
                        ),
                        keyId: encode(await historyKeyId(key)),
                    };
                } finally {
                    key.fill(0);
                }
            }
            case 'driveSentCheck':
                return { is: await checkSent(message.input) };
            case 'driveExportKeys': {
                const { workspaceId, nodeId, version } = message.input;
                const node = nodeKey(workspaceId, nodeId);
                if (!node) throw new CryptoError('Open the containing folder first.');
                let content: CryptoResults['driveExportKeys']['content'] = null;
                if (version) {
                    const opened = await openVersionUnder(node.key, workspaceId, nodeId, version);
                    content = {
                        key: encode(opened.contentKey),
                        nonce: version.contentNonce,
                        plaintextSize: opened.plaintextSize,
                        thumbnailBytes: opened.thumbnailBytes,
                    };
                    opened.contentKey.fill(0);
                }
                return { nodeKey: encode(node.key), keyEpoch: node.epoch, content };
            }
            case 'driveSourceAttach': {
                const { sourceId, parts, size } = message.input;
                if (!accountKey) throw new CryptoError('Unlock your account first.');
                releaseSource(sourceId);
                const held = sourceSize(parts);
                if (size !== undefined && (!Number.isSafeInteger(size) || size < held))
                    throw new CryptoError('This upload’s size is not its bytes’.');
                sources.set(sourceId, { parts, base: 0, size: size ?? held });
                return { size: size ?? held };
            }
            case 'driveSourceAppend': {
                const { sourceId, bytes } = message.input;
                const source = sources.get(sourceId);
                if (!source) {
                    bytes.fill(0);
                    throw new CryptoError('This upload’s bytes are no longer on this device.');
                }
                // Never past the size it was attached with: the upload was begun for that many.
                if (heldOf(source).end + bytes.byteLength > source.size) {
                    bytes.fill(0);
                    throw new CryptoError('More bytes came than this upload was begun for.');
                }
                if (bytes.byteLength) source.parts.push(bytes);
                return heldOf(source);
            }
            case 'driveSourceTrim': {
                const { sourceId, before } = message.input;
                const source = sources.get(sourceId);
                if (!source)
                    throw new CryptoError('This upload’s bytes are no longer on this device.');
                // Whole parts only, each wiped as it goes: a chunk not yet stored keeps its bytes.
                while (source.parts.length && source.base + source.parts[0]!.byteLength <= before) {
                    const part = source.parts.shift()!;
                    source.base += part.byteLength;
                    part.fill(0);
                }
                return heldOf(source);
            }
            case 'driveSourceRelease':
                return { released: releaseSource(message.input.sourceId) };
            case 'driveStashSeal': {
                const { userId, name, bytes } = message.input;
                return { parts: await sealStash(await ownStashKey(userId), name, bytes) };
            }
            case 'driveStashOpen': {
                const { userId, name, stored } = message.input;
                return { parts: await openStash(await ownStashKey(userId), name, stored) };
            }
            case 'driveDraftWorkspaceTag': {
                const { userId, workspaceId } = message.input;
                if (!accountKey || unlockedUserId !== userId)
                    throw new CryptoError('Unlock your account first.');
                return { tag: await draftWorkspaceTag(accountKey, userId, workspaceId) };
            }
            case 'driveDraftSlot':
            case 'driveDraftSeal':
            case 'driveDraftOpen': {
                const { userId, workspaceId, nodeId } = message.input;
                if (!accountKey || unlockedUserId !== userId)
                    throw new CryptoError('Unlock your account first.');
                const where = { userId, workspaceId, nodeId };
                const slot = await draftSlot(accountKey, where);
                if (message.operation === 'driveDraftSlot') return { slot };
                if (message.operation === 'driveDraftSeal')
                    return {
                        slot,
                        record: await sealDraft(accountKey, where, message.input.draft),
                        workspace: await draftWorkspaceTag(accountKey, userId, workspaceId),
                    };
                try {
                    return { draft: await openDraft(accountKey, where, message.input.record) };
                } catch {
                    return { draft: null };
                }
            }
            case 'drivePhotoIndexSeal':
            case 'drivePhotoIndexOpen': {
                const { userId, workspaceId } = message.input;
                if (!accountKey || unlockedUserId !== userId)
                    throw new CryptoError('Unlock your account first.');
                const where = { userId, workspaceId };
                return message.operation === 'drivePhotoIndexSeal'
                    ? { sealed: await sealPhotoIndex(accountKey, where, message.input.body) }
                    : { body: await openPhotoIndex(accountKey, where, message.input.sealed) };
            }
            case 'contactGuardIds':
            case 'contactGuardSeal':
            case 'contactGuardOpen': {
                const { userId } = message.input;
                if (!accountKey || unlockedUserId !== userId)
                    throw new CryptoError('Unlock your account first.');
                if (!settingsKey || settingsKey.userId !== userId)
                    throw new CryptoError('Open your settings key first.');
                const key = settingsKey.key;
                if (message.operation === 'contactGuardIds')
                    return {
                        ids: await Promise.all(
                            message.input.contactIds.map((contactId) =>
                                guardRowId(key, userId, contactId),
                            ),
                        ),
                    };
                if (message.operation === 'contactGuardSeal')
                    return {
                        rows: await Promise.all(
                            message.input.rows.map((row) =>
                                sealGuardRow(key, userId, row.contactId, row.kind, row.value),
                            ),
                        ),
                    };
                const { kind, rows } = message.input;
                return {
                    rows: await Promise.all(
                        rows.map((row) =>
                            openGuardRow(key, userId, kind, row.id, row.envelope).catch(
                                (error: unknown) => {
                                    if (error instanceof CryptoError) return null;
                                    throw error;
                                },
                            ),
                        ),
                    ),
                };
            }
            case 'unlock': {
                if (phase !== 'unlock')
                    throw new CryptoError('Sign in again to unlock your account.');
                const { userId, envelope } = message.input;
                if (unlockedUserId !== userId) forgetDriveKeys();
                if (
                    envelope.envelopeVersion !== ENVELOPE_VERSION ||
                    !Number.isSafeInteger(envelope.keyVersion) ||
                    envelope.keyVersion < 1 ||
                    !Number.isSafeInteger(envelope.credentialVersion) ||
                    envelope.credentialVersion < 1
                )
                    throw new CryptoError('This account-key version is not supported.');
                const key = await wrappingKey(exportKey, decode(envelope.wrappingSalt, 32));
                exportKey = '';
                phase = 'idle';
                try {
                    const root = await decryptKey(
                        decode(envelope.encryptedKey, 48),
                        key,
                        decode(envelope.wrappingNonce, 24),
                        accountKeyContext(userId, envelope.keyVersion, envelope.credentialVersion),
                    );
                    if (expected !== generation || root.length !== 32) {
                        root.fill(0);
                        checkGeneration(expected);
                        throw new CryptoError('Invalid account key.');
                    }
                    accountKey = root;
                    unlockedUserId = userId;
                    accountKeyVersion = envelope.keyVersion;
                    return { userId };
                } finally {
                    key.fill(0);
                }
            }
        }
    }

    /*
     * A lock has begun (the page's transport says so before it ends this worker): every
     * operation waiting on the queue is refused when its turn comes, and uploads under way stop
     * now (their requests aborted), except an editor's last draft seal, asked for just before
     * the lock, which the lock lets finish. The worker is ended soon after; nothing here
     * outlives that.
     */
    let locking = false;
    /* Every message's place in the order it came in (cancelUpload). */
    let arrivals = 0;
    function lockBegins() {
        locking = true;
        for (const upload of uploads.values())
            for (const request of upload.requests.values()) request.abort();
        for (const download of downloads.values()) download.closed.abort();
        stopThumbnails();
    }

    function handle(
        message: Message,
        hooks: SessionHooks = {},
    ): Promise<CryptoResults[keyof CryptoResults]> {
        const expected = generation;
        const arrival = ++arrivals;
        // A cancel stops the PUT in flight now: on the queue it would wait for that PUT to end
        // (minutes on a slow line) while the upload kept sending and held its reservation.
        if (message.operation === 'driveUploadCancel') {
            hooks.started?.();
            return Promise.resolve(cancelUpload(message.input, arrival));
        }
        return new Promise((resolve, reject) => {
            pending.add(reject);
            // Keep a cancelled operation on the queue until its local secrets are cleared.
            // Reset rejects callers immediately; later generations cannot share its state.
            queue = queue.then(async () => {
                // A transfer answers after its turn: the queue moves on once its request is out.
                let answered = true;
                try {
                    hooks.started?.();
                    checkGeneration(expected);
                    if (locking && message.operation !== 'driveDraftSeal')
                        throw new CryptoError('Your account was locked. Please try again.');
                    // Queued before a cancel of its upload: answered as the aborted PUT would be.
                    if (
                        message.operation === 'driveUploadSend' &&
                        cancelledSince(message.input.objectId, message.input.index, arrival)
                    ) {
                        resolve({
                            ok: false,
                            status: 0,
                            retryable: true,
                            message: 'Paused.',
                            cancelled: true,
                        });
                        return;
                    }
                    /*
                     * The store is never waited for here: a PUT takes as long as the line does, a
                     * GET as long as the store is far, and everything else (a folder listed, a
                     * name opened, the next part) would wait behind it. Each is started in the
                     * order it was asked for, after the prepare, the open and the encryption ahead
                     * of it and never past a cancel, a forget or a close.
                     */
                    await ready;
                    checkGeneration(expected);
                    const out =
                        message.operation === 'driveUploadSend'
                            ? { answer: sendPart(message.input, hooks) }
                            : message.operation === 'driveDownloadChunk'
                              ? await beginChunk(message.input, hooks)
                              : message.operation === 'driveThumbnailFetch'
                                ? await beginThumbnail(message.input)
                                : null;
                    if (out) {
                        answered = false;
                        // It may wait for a slot, for the store and for its second turn: the page
                        // must not take that for a worker gone silent, and lock.
                        const beat = setInterval(() => hooks.started?.(), READ_HEARTBEAT_MS);
                        void out.answer
                            .finally(() => clearInterval(beat))
                            .then(
                                (result) => {
                                    pending.delete(reject);
                                    // A lock or another account meanwhile: its answer is no one's.
                                    if (expected === generation) resolve(result);
                                    else
                                        reject(
                                            new CryptoError(
                                                'Your account was locked. Please try again.',
                                            ),
                                        );
                                },
                                (error: unknown) => {
                                    pending.delete(reject);
                                    reject(error);
                                },
                            );
                        return;
                    }
                    const result = await execute(message, expected, hooks, arrival);
                    checkGeneration(expected);
                    resolve(result);
                } catch (error) {
                    reject(error);
                } finally {
                    // The session started over while this ran: what it stored since, the account's and
                    // the drive's keys alike, goes before the next session's first operation.
                    if (expected !== generation) {
                        clearState();
                        forgetDriveKeys();
                    }
                    if (answered) pending.delete(reject);
                }
            });
        });
    }

    return { handle, reset, lockBegins };
}
