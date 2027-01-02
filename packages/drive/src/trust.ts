import type { DriveSigners, GroupIntegrity, NodeAttributes } from '@hushos/crypto';
import type { ContactPin } from '@hushos/crypto/contacts';
import { linkEnds } from '@hushos/crypto/identity-links';
import type { MemberLink } from '@hushos/crypto/identity-v3';
import {
    allOnlyVersion2,
    onlyVersion2Keys,
    pinKeysOfServed,
    pinTrust,
    servedKeyDigest,
    withOnlyVersion2,
    withReplacedKeys,
    type ReplacedKeys,
} from '@hushos/crypto/pins';
import type { Integrity, SignatureForm } from '@hushos/crypto/signatures';
import type { NodeView, ServedIdentity, Signer, VersionView } from './api';
import { isLongerText } from './named-records';

/*
 * What a person trusts, as the Drive client needs it: who may have written a
 * record (the signers driveVerify checks against), how a pin follows a
 * contact's signed succession, and what an item's checks come to on screen.
 * Pure, Web Crypto only, so it runs on the main thread and in tests alike.
 */

export type { Integrity, SignatureForm };
/*
 * A record's verdict wherever it is read: a personal one, or inside a
 * family's folders one of those only a member list gives (design 2.8):
 * `key-conflict`, the writer's keys are not the ones this person checked and
 * no signed chain joins them, worse than Unverified; `former-member`, a valid
 * signature by someone the member list marks as having left, drawn as
 * Unverified; `untold`, by somebody whose account is gone and whose keys can't be told. `newer-app`: signed in a
 * way that came after this app, so nobody is blamed and it reads as a check that could not run.
 */
export type RecordIntegrity = GroupIntegrity | 'newer-app';

/*
 * A verdict on the person a share would be sealed to (their account changed, they're not in Contacts, they can't be
 * sealed to yet, a succession nobody followed): the one refusal that may leave them out of a rotation, which makes the
 * server revoke their share. Anything else a check throws (a guard that can't be read or written, settings refused, no
 * network) says nothing about them and stops the rotation before it sends anything.
 */
export class GranteeRefusedError extends Error {
    override name = 'GranteeRefusedError';
}

/*
 * The statement a record written again is signed with, from what the original
 * checked as (docs/integrity-design.md, "Saved copies, by where they came
 * from"). A copy saved from a link is `saved`, whatever the original was: a
 * visitor has nothing to check it against. Otherwise, for a copy, a rename or
 * a folder recreated by a copy: a verified original stays ordinary, one that
 * verified as saved from a link stays saved, and anything else (Unverified,
 * Couldn't check, re-sealed, retired keys, never checked) is re-sealed, so
 * writing it again never turns it into a record this person vouches for. A
 * first-seen writer's record (`seen`) is written again as the copier's own,
 * as uploading a file they downloaded would be
 * (docs/optional-verification.md 2.6).
 */
export function signatureFormFor(
    prior: RecordIntegrity | null | undefined,
    source: 'link' | 'drive' = 'drive',
): SignatureForm {
    if (source === 'link') return 'saved';
    if (prior === 'verified' || prior === 'seen') return 'ordinary';
    if (prior === 'saved-from-link') return 'saved';
    return 'resealed';
}

/* A record as its row has it, with the one it keeps where a key change sealed it again. */
type SignedRow = {
    signature?: string | null;
    rekey?: { signature: string; origin: { signature: string | null } } | null;
};
/*
 * The same for what a person asks for: a rename, a copy, an earlier version put back. Refused where the record is
 * signed in version 2, or after it, and can't be checked now: re-sealed, it would keep the mark for good. A key change
 * never comes here, for it ends somebody's access and no record may hold it up.
 */
export function formToSignAgain(
    prior: RecordIntegrity | null | undefined,
    { signature, rekey }: SignedRow,
): SignatureForm {
    const longer = (rekey ? [rekey.signature, rekey.origin.signature] : [signature]).some(
        isLongerText,
    );
    const untold = prior === 'unchecked' || prior === 'newer-app' || prior === 'untold';
    if (longer && untold) throw new RecordUntold();
    return signatureFormFor(prior);
}
/* For one record of an item, or two of a file, that is written again as they are: before anything is made of it. */
export function refuseUntold(
    node: Pick<NodeView, 'metadataSignature' | 'metadataRekey' | 'currentVersion'>,
    integrity: NodeIntegrity | null,
) {
    formToSignAgain(integrity?.metadata, nameRow(node));
    if (node.currentVersion) formToSignAgain(integrity?.version, node.currentVersion);
}
export const nameRow = (
    node: Pick<NodeView, 'metadataSignature' | 'metadataRekey'>,
): SignedRow => ({ signature: node.metadataSignature, rekey: node.metadataRekey });

/* Said when something would be written from a row whose check has not run yet: never a guess at its verdict. */
export const STILL_CHECKING = 'HushOS is still checking who made this. Try again soon.';
/*
 * A record that would be signed again (a rename, a move to another drive, a photo's new bytes) while who
 * wrote it can't be checked: as the phones say it. A save that takes the time or the place out says it too, for any reason its record can't go in.
 */
export const RECORD_UNSURE = 'HushOS couldn’t check who wrote this. Try again later.';
/*
 * That, of a record everything is here to check with, so that it hangs on whom this person knows. Whatever looks at
 * several first asks the server about every one of them, and then refuses (`refusals`): what it asks next would
 * otherwise say whom they know. Where something is missing all is refused at once, whoever wrote it (evidence.ts).
 */
export class RecordUntold extends Error {
    constructor() {
        super(RECORD_UNSURE);
    }
}
/*
 * That, where something it is checked with was left out, failed or never came (`Evidence.short`): refused whoever wrote
 * it, before anything is said of it.
 */
export class RecordShort extends Error {
    constructor() {
        super(RECORD_UNSURE);
    }
}
export function refusals() {
    let first: RecordUntold | null = null;
    return {
        async of(check: () => unknown) {
            try {
                await check();
            } catch (error) {
                if (!(error instanceof RecordUntold)) throw error;
                first ??= error;
            }
        },
        /* Once nothing more is asked. */
        over() {
            if (first) throw first;
        },
    };
}

/* Both records of a file written again from `node` (see signatureFormFor): its metadata and its current version. */
export function copySignatureForms(
    node: { kind: 'folder' | 'file'; integrity: NodeIntegrity | Pending | null },
    source: 'link' | 'drive',
): { metadata: SignatureForm; version: SignatureForm } {
    if (node.integrity === PENDING) throw new Error(STILL_CHECKING);
    return {
        metadata: signatureFormFor(node.integrity?.metadata, source),
        version: signatureFormFor(
            node.kind === 'file' ? node.integrity?.version : node.integrity?.metadata,
            source,
        ),
    };
}

/* Weakest first: a re-sealed record shows Unverified, a saved one "Saved from a link", an ordinary one nothing. */
const FORM_STRENGTH: Record<SignatureForm, number> = { resealed: 0, saved: 1, ordinary: 2 };
function weakestForm(forms: SignatureForm[]): SignatureForm {
    let weakest: SignatureForm = 'ordinary';
    for (const form of forms) if (FORM_STRENGTH[form] < FORM_STRENGTH[weakest]) weakest = form;
    return weakest;
}

/*
 * A source a result was made from: a file, or a folder with what was read from
 * inside it (`within`), since a result made from a folder carries its contents'
 * marks as well as the folder's own name record.
 */
export type ResultSource = {
    node: {
        kind: 'folder' | 'file';
        integrity: NodeIntegrity | Pending | null;
        metadata: { attributes?: NodeAttributes } | null;
    };
    source: 'link' | 'drive';
    /* For a folder: the files and folders inside it the result was made from (empty: none). */
    within?: readonly ResultSource[];
};

/*
 * What a result made from several sources is signed with (docs/file-tools-design.md,
 * "Signatures by source"): each record as the weakest of its sources' (copySignatureForms),
 * so a zip holding one Unverified file is Unverified, and one holding a file saved from a link
 * is saved from a link. A folder counts with everything read from inside it. A tool never
 * launders a mark. Nothing to take it from is refused: a result's signature is never chosen by
 * default, and a folder that does not say what was read from it is refused too.
 */
export function sourcesSignatureForms(sources: readonly ResultSource[]): {
    metadata: SignatureForm;
    version: SignatureForm;
} {
    if (!sources.length) throw new Error('A result is signed by its sources, and there are none.');
    const forms: { metadata: SignatureForm; version: SignatureForm }[] = [];
    const visit = (each: readonly ResultSource[]) => {
        for (const { node, source, within } of each) {
            forms.push(copySignatureForms(node, source));
            if (node.kind !== 'folder') continue;
            if (!within)
                throw new Error(
                    'A folder source must say what the result was made from inside it.',
                );
            visit(within);
        }
    };
    visit(sources);
    return {
        metadata: weakestForm(forms.map((form) => form.metadata)),
        version: weakestForm(forms.map((form) => form.version)),
    };
}

/*
 * What a new file made from these carries of a link its sources came through (docs/editable-links-design.md 4):
 * the link where every file it was made from came through that one, with the sender's name where that is the same
 * too, and that it was made, not sent. A zip can hold a program, so one file that came through any link is enough.
 */
export function sentThrough(
    sources: readonly ResultSource[],
    mime: string | null,
): NodeAttributes | undefined {
    const files: NodeAttributes[] = [];
    const visit = (each: readonly ResultSource[]) => {
        for (const { node, within } of each)
            if (node.kind === 'folder') visit(within ?? []);
            else files.push(node.metadata?.attributes ?? {});
    };
    visit(sources);
    const first = files.find((file) => file['sent-link']);
    if (!first) return undefined;
    const { 'sent-link': link, 'sent-name': name } = first;
    const oneLink = files.every((file) => file['sent-link'] === link);
    if (!oneLink && mime !== 'application/zip') return undefined;
    const oneName = oneLink && files.every((file) => file['sent-name'] === name);
    return { 'sent-link': link!, ...(oneName && name && { 'sent-name': name }), 'sent-made': '1' };
}

/*
 * A pin after a followed succession, as every client keeps it:
 * `previousSigningKeys`, the signing keys it held before, oldest first
 * (records signed with them read as `retired-key`, never verified, and a
 * share signed with them does not open), and `keysReplacedAt`, when it followed.
 * Both survive every rewrite of the pin but a words check of brand-new keys.
 * The web adds two fields of its own: `replacementSeen`, the `keysReplacedAt`
 * the person dismissed or compared words after, and `resealShares`, set while
 * what this person shared with the contact waits to be sealed to the new
 * keys. Every client keeps fields it does not know when it saves.
 *
 * `keysUpgradedAt` is when it followed the contact's own upgrade to larger keys
 * (docs/identity-v3-design.md 2). That is no replacement: nobody is told, and
 * only the contact's details say it. `replacedKeys` notes each identity it moved
 * on from, by key version (keysAt). `onlyVersion2` names those of their Ed25519
 * keys that never signed version 1 (onlyVersion2Keys), and is only ever added to:
 * such a record isn't theirs, on every screen and with nobody asked.
 */
export type Pin = ContactPin & {
    previousSigningKeys?: string[];
    keysReplacedAt?: string | null;
    keysUpgradedAt?: string | null;
    replacedKeys?: ReplacedKeys[];
    onlyVersion2?: string[];
    replacementSeen?: string | null;
    resealShares?: boolean;
    /*
     * The web's own, beside `trustedVia`: the name of the family whose member
     * list the pin was taken from ("Trust as Lindqvist family does"), so it is
     * shown as that family's word wherever the pin appears.
     */
    trustedViaFamily?: string;
};

/* When this contact last changed their keys, by a replacement or an upgrade: for their details. */
export function keysChangedAt(pin: Pin) {
    return [pin.keysReplacedAt, pin.keysUpgradedAt].reduce<string | null>(
        (last, at) => (at && (!last || Date.parse(at) > Date.parse(last)) ? at : last),
        null,
    );
}

/* Whether People should still say this contact replaced their keys. */
export function replacementUnseen(pin: Pin) {
    return Boolean(pin.keysReplacedAt) && pin.keysReplacedAt !== pin.replacementSeen;
}

/*
 * The signing keys driveVerify may accept for each account other than this
 * one: a pin's current key, which alone can make a record `verified` (a
 * verified pin) or `seen` (a first-seen pin, marked `seen`), and the earlier
 * ones it followed a chain from, which only say `retired-key`. A pin from
 * before post-quantum identities, or a malformed one, vouches for nothing.
 * `pin`: what it says of the keys' versions and ML-DSA keys, for what they
 * sign in version 2.
 */
export type { DriveSigners };
export async function signersFromPins(contacts: Record<string, Pin>): Promise<DriveSigners> {
    const signers: DriveSigners = {};
    for (const pin of Object.values(contacts)) {
        const trust = await pinTrust(pin);
        if (trust !== 'verified' && trust !== 'seen') continue;
        const onlyVersion2 = allOnlyVersion2(pin.onlyVersion2);
        signers[pin.userId] = {
            current: pin.signingPublicKey,
            retired: [...(pin.previousSigningKeys ?? [])],
            ...(trust === 'seen' ? { seen: true } : {}),
            ...(onlyVersion2.length ? { onlyVersion2 } : {}),
            pin: {
                keyVersion: pin.keyVersion ?? null,
                encryptionPublicKey: pin.encryptionPublicKey,
                signingPublicKey: pin.signingPublicKey,
                mlDsaPublicKeyHash: pin.mlDsaPublicKeyHash ?? null,
                replacedKeys: pin.replacedKeys ?? [],
            },
        };
    }
    return signers;
}

/*
 * What a pin says about the keys the server serves for that person now
 * (docs/identity-pq-design.md 2):
 * - same: a verified or first-seen pin (pinTrust), and the served X25519 and
 *   Ed25519 keys are the pinned ones and the served ML-DSA and ML-KEM keys
 *   match its digests;
 * - recheck: a pin from before the release (no ML-DSA digest), or a malformed
 *   one, over the same X25519 and Ed25519 keys: nothing is trusted through it
 *   until it is pinned again (firstSeenOfLegacy, or a words check);
 * - succession: other keys at a higher key version, so a signed chain from a
 *   verified or first-seen pin may explain it (a followed first-seen pin stays
 *   first-seen, pinAfterSuccession);
 * - changed: anything else, including a served identity with no ML-DSA key, or
 *   one whose ML-DSA or ML-KEM key differs, beside the pinned classical keys.
 */
export type PinComparison = 'same' | 'recheck' | 'succession' | 'changed';
export type ServedKeys = Pick<
    ServedIdentity,
    'keyVersion' | 'encryptionPublicKey' | 'signingPublicKey' | 'mlDsaPublicKey' | 'kemPublicKey'
>;
export async function comparePin(pin: Pin, served: ServedKeys): Promise<PinComparison> {
    const sameKeys =
        pin.encryptionPublicKey === served.encryptionPublicKey &&
        pin.signingPublicKey === served.signingPublicKey;
    const trust = await pinTrust(pin);
    const held = trust === 'verified' || trust === 'seen';
    if (sameKeys) {
        if (!held) return 'recheck';
        if (!served.mlDsaPublicKey || !served.kemPublicKey) return 'changed';
        const [mlDsa, kem] = await Promise.all([
            digestOf(served.mlDsaPublicKey),
            digestOf(served.kemPublicKey),
        ]);
        return mlDsa === pin.mlDsaPublicKeyHash && kem === pin.kemPublicKeyHash
            ? 'same'
            : 'changed';
    }
    // A succession or an upgrade is always to an identity with all four keys, and only a
    // verified or first-seen pin is followed along one.
    if (!served.mlDsaPublicKey || !served.kemPublicKey) return 'changed';
    // A pin with no version: the chain is then looked for from 1.
    if (served.keyVersion > (pin.keyVersion ?? 1) && held) return 'succession';
    return 'changed';
}

/* SHA-256 (hex) of a canonical base64url public key, or null for anything else (servedKeyDigest). */
function digestOf(publicKey: string) {
    return servedKeyDigest(publicKey);
}

/*
 * A version 3 pin of the served keys: the X25519 and Ed25519 keys, the
 * digests of the ML-DSA and ML-KEM keys, and the fingerprint. `verified`, as
 * comparing words writes it, holds the version 3 fingerprint over all four
 * (docs/identity-pq-design.md 2); `seen`, a first-seen pin, holds `""`
 * (docs/optional-verification.md 2.2). It notes the signing key where they
 * began on version 3 with it. Only call it with an identity whose keys
 * statement holds, and over a pin with notes of its own join them
 * (withOnlyVersion2).
 */
export async function pinOfServed(
    served: ServedKeys & { mlDsaPublicKey: string; kemPublicKey: string },
    form: 'verified' | 'seen' = 'verified',
) {
    const onlyVersion2 = onlyVersion2Keys([served]);
    return {
        ...(await pinKeysOfServed(served, form)),
        ...(onlyVersion2.length ? { onlyVersion2 } : {}),
    };
}

type PinnedKeys = Pick<Pin, 'encryptionPublicKey' | 'signingPublicKey' | 'mlDsaPublicKeyHash'>;
/*
 * The identities a chain that held passed through, oldest first: the keys
 * before every link from where the chain starts. It starts as the core's
 * followIdentityLinks does, at the first link whose old X25519, Ed25519 and
 * ML-DSA keys (by digest) are the pin's, so a decoy link served in front of
 * the real chain adds nothing. Only call it with a chain that held.
 */
export async function keysPassedThrough(
    pin: PinnedKeys,
    links: readonly MemberLink[],
): Promise<ReplacedKeys[]> {
    const passed = await Promise.all(
        links.map(async (link) => {
            const { old } = linkEnds(link);
            return { ...old, mlDsaPublicKeyHash: (await digestOf(old.mlDsaPublicKey)) ?? '' };
        }),
    );
    const start = passed.findIndex(
        (old) =>
            old.encryptionPublicKey === pin.encryptionPublicKey &&
            old.signingPublicKey === pin.signingPublicKey &&
            old.mlDsaPublicKeyHash === pin.mlDsaPublicKeyHash,
    );
    if (start < 0) return [];
    return passed.slice(start);
}

/*
 * Those of their signing keys that a chain that held shows never signed version 1 (onlyVersion2Keys), the last
 * one's among them. It starts where keysPassedThrough does.
 */
export async function onlyVersion2Along(pin: PinnedKeys, links: readonly MemberLink[]) {
    const { length } = await keysPassedThrough(pin, links);
    if (!length) return [];
    const chain = links.slice(-length).map(linkEnds);
    return onlyVersion2Keys([...chain.map(({ old }) => old), chain.at(-1)!.next]);
}

/* The identity a pin or a guard entry holds, as replacedKeys notes it; none without its version or ML-DSA key. */
export function identityOf(held: {
    keyVersion?: number | null;
    signingPublicKey: string;
    mlDsaPublicKeyHash?: string | null;
}): ReplacedKeys[] {
    const { keyVersion, signingPublicKey, mlDsaPublicKeyHash } = held;
    return keyVersion && mlDsaPublicKeyHash
        ? [{ keyVersion, signingPublicKey, mlDsaPublicKeyHash }]
        : [];
}

/*
 * The pin after a succession chain from it to the served keys verified: the
 * served keys as a version 3 pin of the same kind (a verified pin stays
 * verified, a first-seen one stays first-seen: following a chain signed by
 * keys nobody checked checks nothing), and every signing key it held or the
 * chain passed through kept beside them (`passed`, from keysPassedThrough),
 * but never the served one, which is current, not previous. The pinned key is
 * kept whatever `passed` holds, so a start keysPassedThrough failed to find
 * cannot drop it. Only call it with a chain that held, from a pin comparePin
 * said `succession` of.
 *
 * `replaced`, as the core says of the chain: whether they replaced their keys
 * somewhere on it. An upgrade alone is noted for their details and told to
 * nobody, and its Ed25519 key is the one they keep. `noted`, from
 * onlyVersion2Along, joins what the pin notes already.
 */
export async function pinAfterSuccession(
    pin: Pin,
    served: ServedKeys & { mlDsaPublicKey: string; kemPublicKey: string },
    now: Date,
    passed: readonly ReplacedKeys[],
    replaced: boolean,
    noted: readonly string[] = [],
): Promise<Pin> {
    const previous = (pin.previousSigningKeys ?? []).filter(
        (key) => key !== served.signingPublicKey,
    );
    for (const key of [pin.signingPublicKey, ...passed.map((one) => one.signingPublicKey)])
        if (key !== served.signingPublicKey && !previous.includes(key)) previous.push(key);
    const trust = await pinTrust(pin);
    if (trust !== 'verified' && trust !== 'seen')
        throw new Error('Only a verified or first-seen pin follows a succession.');
    const onlyVersion2 = withOnlyVersion2(pin.onlyVersion2, noted);
    return {
        ...pin,
        ...(await pinOfServed(served, trust === 'verified' ? 'verified' : 'seen')),
        previousSigningKeys: previous,
        replacedKeys: withReplacedKeys(pin.replacedKeys, ...identityOf(pin), ...passed),
        ...(onlyVersion2.length ? { onlyVersion2 } : {}),
        [replaced ? 'keysReplacedAt' : 'keysUpgradedAt']: now.toISOString(),
        resealShares: true,
    };
}

/*
 * The keys a granter's share must be signed with: the pin's current Ed25519
 * key, and the served ML-DSA key only if its digest is the pin's. Keys the pin
 * followed a succession from were replaced because they may be exposed, so a
 * share signed with one waits for the granter to seal it again ("Ask them to
 * share it again"). The link of their own upgrade goes along for the worker to check: a share
 * signed with the keys that one replaced still opens. Null when the served ML-DSA key is not
 * the pinned one.
 */
export async function granterKeysOf(
    pin: Pin,
    served: Pick<ServedIdentity, 'keyVersion' | 'mlDsaPublicKey' | 'upgrade'>,
) {
    if (!pin.mlDsaPublicKeyHash || !served.mlDsaPublicKey) return null;
    if ((await digestOf(served.mlDsaPublicKey)) !== pin.mlDsaPublicKeyHash) return null;
    return {
        keyVersion: pin.keyVersion ?? served.keyVersion,
        signingPublicKey: pin.signingPublicKey,
        mlDsaPublicKey: served.mlDsaPublicKey,
        ...(served.upgrade ? { upgrade: served.upgrade } : {}),
    };
}

/*
 * A re-keyed record's second verdict (docs/integrity-design.md, "Re-keyed
 * records"): the record's own verdict is its origin's, named after `writer`,
 * the origin's signer; `by` is the re-keyer (the record's signer) and
 * `integrity` their verdict over the re-key; `bound` what the plaintexts
 * showed: true when they match, false when they differ (or the re-keyer's own
 * verified signature covers what failed to open), null when it could not be
 * confirmed. `via` as on NodeIntegrity, for the re-keyer.
 */
export type RekeyNote = {
    writer: Signer | null;
    by: Signer | null;
    integrity: RecordIntegrity;
    via?: string | null;
    bound: boolean | null;
    /* As on NodeIntegrity, for the re-keyer. */
    waits?: Waits;
};
/*
 * Why a verdict of a record in version 2 is `unchecked`, where it lacks only what the server keeps beside it: nobody
 * asked for that, and a list says nothing of it; or somebody did, and no answer came.
 */
export type Waits = 'unasked' | 'unanswered';

/*
 * An item's checks: its metadata, and its current version when it has one;
 * null when not checked. `via`, only inside a family's folders: the group
 * whose member list vouched for each verified record ("Verified by Lindqvist
 * family"), null for one this person's own words check vouched for.
 * `rekeyed`, per record a rotation re-keyed: who wrote it and who locked it
 * again (RekeyNote); absent or null for a record no rotation kept.
 * `trust`: how often whom this person trusts had changed as the check began
 * (DriveClientOptions.trustAt), so that of two the later is known.
 */
export type NodeIntegrity = {
    metadata: RecordIntegrity;
    version: RecordIntegrity | null;
    via?: { metadata: string | null; version: string | null };
    /* Whatever goes by the verdict itself takes one that waits as `unchecked`. */
    waits?: { metadata: Waits | null; version: Waits | null };
    rekeyed?: { metadata: RekeyNote | null; version: RekeyNote | null };
    trust?: number;
};

/*
 * A row's checks before they have run (docs/fast-open-design.md, rule 3): the row is drawn as soon
 * as it opens, and its verdict follows once the people this person trusts are loaded. It shows no
 * mark, never "Couldn't check", and it is no verdict: nothing is signed, shared or copied from it
 * (the client holds such a row back from every action until its check is in).
 */
export const PENDING = 'pending';
export type Pending = typeof PENDING;
/* What a row's checks show: a pending one shows nothing, as a row with nothing to check does. */
export function shownIntegrity(integrity: NodeIntegrity | Pending | null): NodeIntegrity | null {
    return integrity === PENDING ? null : integrity;
}

/*
 * Why a re-keyed record carries a mark of its own making: `mismatch`, what was
 * locked again does not match what was written (`bound` false, said as the
 * re-keyer's fault only when their verified signature covers it); `unconfirmed`,
 * that could not be confirmed (`bound` null: a server can cause it alone);
 * `unattested`, the bytes match but the re-key is unsigned, badly signed, or
 * by someone whose keys conflict ("HushOS can't confirm who replaced the keys").
 */
export type RekeyCause = 'mismatch' | 'unconfirmed' | 'unattested';

/*
 * One record that did not verify, who the server says wrote it, and what it
 * is. A re-keyed record's issue names its writer (the origin's signer); one
 * with a re-key cause (`rekey`, saying why and how the re-keyer checked) names
 * the re-keyer only for a mismatch their verified signature covers, and
 * nobody (null) otherwise.
 */
export type IntegrityIssue = {
    record: 'metadata' | 'version';
    integrity: Exclude<RecordIntegrity, 'verified' | 'seen' | 'saved-from-link'>;
    signer: Signer | null;
    rekey?: { cause: RekeyCause; rekeyer: RecordIntegrity };
    /* No answer came to check it with: it isn't checked, rather than something that couldn't be. */
    unanswered?: true;
};

/*
 * The verdicts that are no issue at all: a verified record, a first-seen
 * writer's (no row mark; Info says "Added by Maya" and "Not verified",
 * docs/optional-verification.md 2.6), and a copy saved from a link.
 */
const UNMARKED: RecordIntegrity[] = ['verified', 'seen', 'saved-from-link'];

/* The re-keyer verdicts that leave the record unmarked: said in Info, never as a mark (decision D5). */
const INFO_ONLY: RecordIntegrity[] = [
    'verified',
    'seen',
    'saved-from-link',
    'retired-key',
    'unknown-signer',
    'unchecked',
    'newer-app',
    'former-member',
    'resealed',
];

/*
 * One record's issues: its own verdict, named after whoever it is about (the
 * origin's writer for a re-keyed record whose bytes bound, the re-keyer when
 * they did not), and for a re-keyed record whose bytes bound but whose re-key
 * is not attested, a mark of its own.
 */
export function recordIssues(
    record: 'metadata' | 'version',
    integrity: RecordIntegrity,
    signer: Signer | null,
    note?: RekeyNote | null,
    /*
     * It is `unchecked` only for what the server keeps beside it (NodeIntegrity's `waits`): not asked for yet, or
     * without an answer. What else there is of it is said.
     */
    waits: Waits | null = null,
): IntegrityIssue[] {
    const issues: IntegrityIssue[] = [];
    const marked = waits !== 'unasked' && !UNMARKED.includes(integrity);
    const without = waits ? { unanswered: true as const } : {};
    // Said by itself, and of nobody, whatever else is known of the record.
    if (integrity === 'newer-app') return [{ record, integrity, signer: null }];
    if (note) {
        const rekeyer = note.integrity;
        // A re-key cause names someone only when their own verified signature covers what failed:
        // a mismatch under the re-keyer's verified re-key. Anything else a server could cause alone.
        if (note.bound === false)
            issues.push({
                record,
                integrity: 'bad-signature',
                signer: rekeyer === 'verified' ? note.by : null,
                rekey: { cause: 'mismatch', rekeyer },
            });
        else if (note.bound === null)
            issues.push({
                record,
                integrity: 'unchecked',
                signer: null,
                rekey: { cause: 'unconfirmed', rekeyer },
            });
        else {
            if (marked)
                issues.push({
                    record,
                    integrity: integrity as IntegrityIssue['integrity'],
                    signer: note.writer,
                    ...without,
                });
            if (!INFO_ONLY.includes(rekeyer))
                issues.push({
                    record,
                    integrity: rekeyer as IntegrityIssue['integrity'],
                    signer: null,
                    rekey: { cause: 'unattested', rekeyer },
                });
        }
        return issues;
    }
    if (marked)
        issues.push({
            record,
            integrity: integrity as IntegrityIssue['integrity'],
            signer,
            ...without,
        });
    return issues;
}

/*
 * Why an item is shown as Unverified, worst first: keys that conflict with
 * this person's own check (family folders only), a bad signature, then a
 * retired key, a former member's record (family folders only), an unknown
 * signer, no signature, a re-sealed record, and a check that could not run. `unsigned` is an issue like any other (a stripped
 * signature and one never made read the same). A copy saved from a link
 * (`saved-from-link`) is no issue: it carries no mark, only a neutral line in
 * Info. Empty only when everything verified or was saved, when there was nothing to check (null integrity: a link view,
 * an item that would not open), or while the check is still to run (PENDING). One mark per item, however many records
 * failed.
 */
export function integrityIssues(
    node: Pick<NodeView, 'metadataSigner'> & {
        currentVersion: Pick<VersionView, 'signer'> | null;
        integrity: NodeIntegrity | Pending | null;
    },
): IntegrityIssue[] {
    if (!node.integrity || node.integrity === PENDING) return [];
    const { waits } = node.integrity;
    const issues: IntegrityIssue[] = [
        ...recordIssues(
            'metadata',
            node.integrity.metadata,
            node.metadataSigner ?? null,
            node.integrity.rekeyed?.metadata,
            waits?.metadata,
        ),
        ...(node.integrity.version === null
            ? []
            : recordIssues(
                  'version',
                  node.integrity.version,
                  node.currentVersion?.signer ?? null,
                  node.integrity.rekeyed?.version,
                  waits?.version,
              )),
    ];
    return sortIssues(issues);
}

/* Worst first (see integrityIssues); a re-key that is not attested ranks with a re-sealed record. */
export function sortIssues(issues: IntegrityIssue[]): IntegrityIssue[] {
    const rank: Record<IntegrityIssue['integrity'], number> = {
        'key-conflict': 0,
        'bad-signature': 1,
        'retired-key': 2,
        'former-member': 3,
        'unknown-signer': 4,
        untold: 4,
        unsigned: 5,
        resealed: 6,
        unchecked: 7,
        'newer-app': 8,
    };
    const of = (issue: IntegrityIssue) =>
        issue.rekey?.cause === 'unattested' ? rank.resealed : rank[issue.integrity];
    return [...issues].sort((a, b) => of(a) - of(b));
}
