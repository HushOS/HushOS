import { keyDigest } from '../primitives/fingerprint';
import { verifySuccessionConsent, type PinnedKeys, type ServedKeys } from '../account/identity';
import { linkEnds, verifyLink, type MemberLink } from '../account/identity-v3';
import { decodeMlDsaPublicKey } from '../primitives/identity-signatures';

/*
 * The group core's own way along a member's succession links (group-trust.ts
 * and the seal openers in groups.ts use it; personal pins keep the shipped
 * strict verifier, verifySuccessionChain, whose callers rely on its chain
 * being contiguous in the order served, and which must never reuse this
 * walk's `verified` map: the two accept links on different proofs).
 *
 * Each link is verified once, under its proof:
 * - by default its version 2 signature under the old keys it names (what every
 *   shipped client signs): the roster-lag walk, the personal-pin walk and
 *   foldInEntry, where a holder's planted keys never start;
 * - with `consentUntil`, its successor consent (both the old keys and the new
 *   keys it names sign `hushos/identity/succession-consent`) for every link
 *   until the walk reaches those keys, and its version 2 signature after: the
 *   walk from a member's first keys to their entry's, which a holder who
 *   planted the first keys could otherwise bridge to the real identity with a
 *   link signed from the planted keys alone. The group walk never checks a
 *   consented link's version 2 signature, so it and the personal verifier can
 *   disagree on one link.
 * An upgrade and a replacement (docs/identity-v3-design.md 2) are one statement
 * the old and the new identity both sign, so each is its own consent and holds
 * wherever a consented link does: keys planted before it can't sign for the new
 * ones. Two devices that upgrade at once make the same keys, which is no fork.
 * The verified links form a graph between sets of keys. From `start` (matched
 * by X25519, Ed25519 and the ML-DSA key's digest) the reachable part must be a
 * single line:
 * - a set of keys with two verified links leaving it, to different keys, is an
 *   identity fork of the member (two of their devices succeeded at once, or a
 *   retried upload made a second successor): 'fork', whatever order the links
 *   were served in, since nothing tells which identity is theirs now;
 * - otherwise the line is followed to the served keys ('path', the links in
 *   order), or it ends, or loops, short of them ('none');
 * - a verified link leaving the served keys means the served identity is not
 *   the member's latest (the server rolled it back): 'stale', which readers
 *   treat as unchecked, never as a verdict on the member's records. That holds
 *   when the start itself is the served identity (its three keys match): a
 *   rollback to the entry's own keys is stale too;
 * - more than MAX_SUCCESSION_LINKS links that could join the member's chain
 *   (from the start, from one of `memberKeys`, or from a link the walk
 *   followed): 'too-many', checked no further (each costs two hybrid
 *   verifications). Links with other old keys are never verified and never
 *   counted. The member's own keys are public, so a server can always make a
 *   walk overflow; readers treat 'too-many' as links that did not load
 *   (group-trust.ts), which costs retirement and leaves unknown keys
 *   unchecked, never a verdict on the member.
 * The served identity's key version is not signed, so it decides nothing: the
 * served keys are matched by their four keys alone.
 * Junk, links out of order and duplicates of one link change nothing. The
 * work is at most one verification per link and proof and one step per link.
 * `verified`, which a caller may share across calls for a session, is keyed
 * by the SHA-256 of the member, the proof and the link's fields named one by
 * one, and holds at most MAX_VERIFIED_LINKS results, the least recently used
 * dropped first.
 */
export type SuccessionPath =
    | { status: 'path'; links: MemberLink[] }
    | { status: 'fork' }
    | { status: 'stale' }
    | { status: 'too-many' }
    | { status: 'none' };

/* The most succession links one identity may carry: far beyond any honest history. */
export const MAX_SUCCESSION_LINKS = 64;

/* The most verification results a shared `verified` map keeps. */
export const MAX_VERIFIED_LINKS = 4096;

/* The SHA-256 of a base64url ML-DSA public key, as hex; null when it is not one. */
async function mlDsaHash(publicKey: string) {
    try {
        return await keyDigest(decodeMlDsaPublicKey(publicKey));
    } catch {
        return null;
    }
}

/*
 * What `check` says of `said`, kept in `verified` by the SHA-256 of `said`: the most recently used last, and the
 * oldest go once the map is full.
 */
export async function remembered(
    verified: Map<string, boolean>,
    said: unknown[],
    check: () => Promise<boolean>,
) {
    const bytes = new TextEncoder().encode(JSON.stringify(said));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const key = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    let held = verified.get(key);
    if (held === undefined) held = await check();
    else verified.delete(key);
    verified.set(key, held);
    for (const oldest of verified.keys()) {
        if (verified.size <= MAX_VERIFIED_LINKS) break;
        verified.delete(oldest);
    }
    return held;
}

/* Whether a link's new keys are `keys` (X25519, Ed25519 and the ML-DSA key's digest). */
async function leadsTo({ next }: Step, keys: PinnedKeys) {
    return (
        next.encryptionPublicKey === keys.encryptionPublicKey &&
        next.signingPublicKey === keys.signingPublicKey &&
        (await mlDsaHash(next.mlDsaPublicKey)) === keys.mlDsaPublicKeyHash
    );
}

const sameKeys = (a: PinnedKeys, b: PinnedKeys) =>
    a.encryptionPublicKey === b.encryptionPublicKey &&
    a.signingPublicKey === b.signingPublicKey &&
    a.mlDsaPublicKeyHash === b.mlDsaPublicKeyHash;

/*
 * A link's fields as plain values, or null when one is not the type a link of
 * its kind carries: what the walk verifies and what it remembers the
 * verification by, so no serialization hook or field order can make two links
 * share one.
 */
function snapshot(link: MemberLink): MemberLink | null {
    const text = (value: unknown) => typeof value === 'string';
    const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value);
    if (
        typeof link !== 'object' ||
        link === null ||
        !count(link.oldKeyVersion) ||
        !count(link.newKeyVersion) ||
        ![
            link.oldEncryptionPublicKey,
            link.oldMlDsaPublicKey,
            link.newEncryptionPublicKey,
            link.newMlDsaPublicKey,
            link.newKemPublicKey,
            link.signature,
        ].every(text)
    )
        return null;
    const both = {
        oldKeyVersion: link.oldKeyVersion,
        newKeyVersion: link.newKeyVersion,
        oldEncryptionPublicKey: link.oldEncryptionPublicKey,
        oldMlDsaPublicKey: link.oldMlDsaPublicKey,
        newEncryptionPublicKey: link.newEncryptionPublicKey,
        newMlDsaPublicKey: link.newMlDsaPublicKey,
        newKemPublicKey: link.newKemPublicKey,
        signature: link.signature,
    };
    if (link.kind === 'upgrade')
        return text(link.signingPublicKey)
            ? { kind: 'upgrade', ...both, signingPublicKey: link.signingPublicKey }
            : null;
    if (!text(link.oldSigningPublicKey) || !text(link.newSigningPublicKey)) return null;
    const signing = {
        oldSigningPublicKey: link.oldSigningPublicKey,
        newSigningPublicKey: link.newSigningPublicKey,
    };
    if (link.kind === 'replacement') return { kind: 'replacement', ...both, ...signing };
    if (link.kind !== undefined && link.kind !== 'succession') return null;
    if (!(link.consent === undefined || link.consent === null || text(link.consent))) return null;
    return { kind: 'succession', ...both, ...signing, consent: link.consent ?? null };
}

/* Those of the served links that can be read, copied: one that isn't a link changes nothing about the others. */
export const linkSnapshots = (links: readonly MemberLink[]) =>
    links.map(snapshot).filter((link) => link !== null);

/*
 * Whether a link can start at keys of version `known`: a version 2 identity's
 * version may have risen without new keys, a version 3 one's never does.
 */
const follows = (link: MemberLink, known: number | null) =>
    known === null ||
    (link.kind === 'replacement' ? link.oldKeyVersion === known : link.oldKeyVersion >= known);

/* A link the walk can take: what it verifies, and the keys on each side of it. */
type Step = ReturnType<typeof linkEnds> & { link: MemberLink };
function stepOf(link: MemberLink): Step | null {
    const plain = snapshot(link);
    return plain && { link: plain, ...linkEnds(plain) };
}

const linkHolds = (
    userId: string,
    link: MemberLink,
    consent: boolean,
    verified: Map<string, boolean>,
) =>
    remembered(verified, [userId, consent, ...Object.values(link)], () =>
        consent && link.kind === 'succession'
            ? verifySuccessionConsent(userId, link)
            : verifyLink(userId, link, linkEnds(link).old),
    );

/*
 * The replacements of version 3 keys among `links` that lead from or to one of these Ed25519 keys and hold, wherever
 * they are on the way: both identities signed each, so what it says of either is its owner's own word.
 */
export async function replacementsOf(
    userId: string,
    keys: readonly string[],
    links: readonly MemberLink[],
    verified: Map<string, boolean>,
) {
    const steps = links
        .map(stepOf)
        .filter(
            (step): step is Step =>
                step?.link.kind === 'replacement' &&
                (keys.includes(step.old.signingPublicKey) ||
                    keys.includes(step.next.signingPublicKey)),
        )
        .slice(0, MAX_SUCCESSION_LINKS);
    const held = [];
    for (const step of steps)
        if (await linkHolds(userId, step.link, false, verified)) held.push(step);
    return held;
}

export async function successionPath(
    userId: string,
    start: PinnedKeys,
    served: ServedKeys,
    links: MemberLink[],
    options: {
        verified?: Map<string, boolean>;
        consentUntil?: PinnedKeys | null;
        /* The member's key sets on the chain: links from them count toward the cap. */
        memberKeys?: PinnedKeys[];
    } = {},
): Promise<SuccessionPath> {
    const verified = options.verified ?? new Map<string, boolean>();
    const consentUntil = options.consentUntil ?? null;
    const steps = links.map(stepOf);
    const holds = async (index: number, consent: boolean) => {
        const step = steps[index];
        if (!step) return false;
        const { link } = step;
        return linkHolds(userId, link, consent, verified);
    };
    const keysOf = ({ next }: Step) =>
        JSON.stringify([
            next.encryptionPublicKey,
            next.signingPublicKey,
            next.mlDsaPublicKey,
            next.kemPublicKey,
        ]);
    const oldHashes = await Promise.all(
        steps.map((step) => (step ? mlDsaHash(step.old.mlDsaPublicKey) : Promise.resolve(null))),
    );
    const leavesSet = (index: number, keys: PinnedKeys) =>
        steps[index] !== null &&
        steps[index]!.old.encryptionPublicKey === keys.encryptionPublicKey &&
        steps[index]!.old.signingPublicKey === keys.signingPublicKey &&
        oldHashes[index] === keys.mlDsaPublicKeyHash;
    // The cap counts only links that could join the member's chain: from the start, from one of
    // their key sets on the chain, or from a link the walk followed. Junk with other old keys is
    // free (it is never verified), so serving it suppresses no verdict.
    const counted = new Set<number>();
    links.forEach((_, index) => {
        if ([start, ...(options.memberKeys ?? [])].some((keys) => leavesSet(index, keys)))
            counted.add(index);
    });
    if (counted.size > MAX_SUCCESSION_LINKS) return { status: 'too-many' };
    const servedHash = await mlDsaHash(served.mlDsaPublicKey);
    // Where the walk is: the start (its ML-DSA key known by digest only), then a link's new keys.
    let at: Step['next'] | null = null;
    // Consent is asked of every link until the walk has reached `consentUntil`.
    let consenting = consentUntil !== null && !sameKeys(start, consentUntil);
    const seen = new Set<string>();
    const path: MemberLink[] = [];
    for (let step = 0; step <= links.length; step++) {
        const atServed =
            at === null
                ? start.encryptionPublicKey === served.encryptionPublicKey &&
                  start.signingPublicKey === served.signingPublicKey &&
                  servedHash !== null &&
                  start.mlDsaPublicKeyHash === servedHash
                : at.encryptionPublicKey === served.encryptionPublicKey &&
                  at.signingPublicKey === served.signingPublicKey &&
                  at.mlDsaPublicKey === served.mlDsaPublicKey &&
                  at.kemPublicKey === served.kemPublicKey;
        const continuing: number[] = [];
        links.forEach((_, index) => {
            const step = steps[index];
            if (!step) return;
            const { old, link } = step;
            const continues = at
                ? old.encryptionPublicKey === at.encryptionPublicKey &&
                  old.signingPublicKey === at.signingPublicKey &&
                  old.mlDsaPublicKey === at.mlDsaPublicKey &&
                  follows(link, at.keyVersion)
                : leavesSet(index, start) && follows(link, start.keyVersion);
            if (continues) continuing.push(index);
        });
        for (const index of continuing) counted.add(index);
        if (counted.size > MAX_SUCCESSION_LINKS) return { status: 'too-many' };
        const leaving: number[] = [];
        for (const index of continuing) if (await holds(index, consenting)) leaving.push(index);
        // At the served identity: done, unless a verified link leaves it (a rollback). A start
        // that is the served identity with nothing leaving it is no path: there was no change.
        if (atServed)
            return leaving.length
                ? { status: 'stale' }
                : at === null
                  ? { status: 'none' }
                  : { status: 'path', links: path };
        const targets = new Set(leaving.map((index) => keysOf(steps[index]!)));
        if (targets.size > 1) return { status: 'fork' };
        if (leaving.length === 0) return { status: 'none' };
        const step = steps[leaving[0]!]!;
        if (seen.has(keysOf(step))) return { status: 'none' };
        seen.add(keysOf(step));
        path.push(links[leaving[0]!]!);
        at = step.next;
        if (consenting && (await leadsTo(step, consentUntil!))) consenting = false;
    }
    return { status: 'none' };
}
