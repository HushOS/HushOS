import type { DroppedView, Signer } from '@hushos/drive/api';
import {
    integrityIssues,
    shownIntegrity,
    type IntegrityIssue,
    type NodeIntegrity,
    type Pending,
    type RecordIntegrity,
    type RekeyNote,
} from '@hushos/drive/trust';
import { pinName } from '@/lib/families/family-pin';
import { shownAddress, shownName } from '@/lib/trust/shown-name';

/*
 * The words behind an Unverified or Couldn't check mark, one verdict at a
 * time (docs/integrity-design.md, "Reading" and "Round 3"). Pure, so the
 * wording a server could steer by what it serves is tested on its own.
 */

/*
 * Who wrote a record, as this person can say it: the server names a signer by
 * account id alone, so a name comes only from their own pins. `you` for this
 * account, a checked contact's name, or null for anyone else.
 *
 * Inside a family's folders (`family`) the verdicts are the member list's
 * (design 2.8), and a member nobody checked personally is named as the server
 * names them, with their address beside the name where the server gives it
 * (decision D10): the member list vouches for their keys, never for the name.
 */
export type SignerNames = {
    userId: string | null;
    checked: Record<string, string>;
    /* Families whose word this person took for someone, by group id: their names. */
    vouchers?: Record<string, string>;
    /*
     * Pins taken on a family's word, by user id: the server's name and address,
     * and the family that vouched for the keys (never this person's own check).
     */
    vouched?: Record<string, { name: string; email: string; family: string }>;
    family?: {
        name: string;
        members: Record<string, { name: string; email: string | null }>;
    };
};
type Named =
    | { kind: 'you' }
    | {
          kind: 'contact';
          name: string;
          /* Set for a pin taken on a family's word. */
          vouched?: { name: string; email: string; family: string };
      }
    | { kind: 'member'; name: string; email: string | null }
    | { kind: 'unknown' };

/*
 * What is said of an item that got its key or its name back after a change (lib/drive/restored.ts). `by`:
 * the one account whose change that was, or null for several or nobody known; a first name only where
 * this person can name them. One's own, from an app too old to tell: nobody is blamed.
 */
export function restoredWords(
    by: string | null,
    names: SignerNames,
    first: (name: string) => string,
    /* A tile's width: with nobody to name, it ends before it would be cut. */
    short = false,
) {
    const who = nameSigner(by ? { id: by } : null, names);
    if (who.kind === 'you') return 'Restored after a change';
    const name =
        who.kind === 'contact'
            ? (who.vouched?.name ?? who.name)
            : who.kind === 'member' && who.name;
    return name && name !== 'Someone' && !name.includes('@')
        ? `Restored after ${first(name)}’s change`
        : `Restored after a change${short ? '' : ' by someone else'}`;
}

/* Their own words are cleaned here, for every line that names them (shown-name.ts). */
export function nameSigner(signer: Signer | null, names: SignerNames): Named {
    if (!signer) return { kind: 'unknown' };
    const id = signer.id.toLowerCase();
    if (names.userId && id === names.userId.toLowerCase()) return { kind: 'you' };
    const name = names.checked[id];
    const pin = names.vouched?.[id];
    if (name && pin) {
        const vouched = {
            name: shownName(pin.name) ?? 'Someone',
            email: shownAddress(pin.email) ?? '',
            family: pin.family,
        };
        // The label as `checked` has it, of what is shown.
        const label = pinName({ ...vouched, trustedVia: id, trustedViaFamily: pin.family });
        return { kind: 'contact', name: label, vouched };
    }
    if (name) return { kind: 'contact', name: shownName(name) ?? 'Someone' };
    const member = names.family?.members[id];
    if (!member) return { kind: 'unknown' };
    const shown = shownName(member.name);
    const email = member.email && shownAddress(member.email);
    // By their address where nothing of the name can be shown.
    return { kind: 'member', name: shown ?? (email || 'Someone'), email: shown ? email : null };
}

/*
 * A checked contact as a line about a record that did not verify names them:
 * the pin's name, and for a pin taken on a family's word the server's name
 * and address, never the pin's label with "whom … vouches for", which beside
 * Unverified would claim a word nobody gave for that record.
 */
function plainContact(named: Extract<Named, { kind: 'contact' }>) {
    return named.vouched ? `${named.vouched.name} (${named.vouched.email})` : named.name;
}

/* Somebody as the middle of a sentence names them; null for a person nobody can name. */
export function plainNamed(named: Named): string | null {
    if (named.kind === 'you') return 'you';
    if (named.kind === 'contact')
        return named.vouched ? plainContact(named) : firstName(named.name);
    return named.kind === 'member' ? memberWords(named, named.name) : null;
}

/* A member as a sentence names them: a checked contact by their pin, anyone else as the server does. */
function memberWords(named: Named, fallback: string) {
    if (named.kind === 'contact') return firstName(named.name);
    if (named.kind === 'member') return named.email ? `${named.name} (${named.email})` : named.name;
    return fallback;
}

/* "Maya" from "Maya Lindqvist": what a sentence calls someone the second time. */
function firstName(name: string) {
    return name.trim().split(/\s+/)[0] || name;
}

/*
 * The label Info gives the worst issue's writer: "Changed by", except for a
 * former member's record, which Info says as the row's mark does ("Written
 * by Sam, who has left Lindqvist family."), the label and changedByWords
 * read together.
 */
export function changedByLabel(issue: IntegrityIssue) {
    if (issue.integrity !== 'former-member' || issue.rekey) return 'Changed by';
    return issue.record === 'version' ? 'Added by' : 'Written by';
}

/*
 * Who Info's "Changed by" names for the worst issue: from this person's own
 * pins and the family's list, as everywhere. A re-key cause names someone
 * only for a mismatch under the re-keyer's verified signature; any other is
 * "Not confirmed", whatever the server says. A former member is named as the
 * row's mark names them, after changedByLabel: never with the family's word
 * for their keys, which it no longer gives. Nobody is named for a record whose
 * line says that HushOS can't tell who wrote it.
 */
export function changedByWords(issue: IntegrityIssue, names: SignerNames) {
    if (issue.rekey && !(issue.rekey.cause === 'mismatch' && issue.rekey.rekeyer === 'verified'))
        return 'Not confirmed';
    if (COULDNT.includes(issue.integrity)) return 'Not checked';
    const named = nameSigner(issue.signer, names);
    if (NOBODY.includes(issue.integrity) && named.kind !== 'unknown') return 'Unknown';
    if (issue.integrity === 'former-member') {
        const who = memberWords(named, 'someone you haven’t checked');
        return `${who.charAt(0).toUpperCase()}${who.slice(1)}, who has left ${names.family?.name ?? 'the family'}.`;
    }
    if (named.kind === 'you') return 'You';
    if (named.kind === 'contact') return plainContact(named);
    if (named.kind === 'member') return named.email ? `${named.name} (${named.email})` : named.name;
    return issue.signer ? 'Someone you haven’t checked' : 'Unknown';
}

export type IssueLine = {
    text: string;
    /*
     * The way out, where there is one: `check`, compare words with a writer
     * nobody has checked (their account id, to look them up against); `again`,
     * look up a checked contact's keys once more, since a bad signature may be
     * keys they replaced that this device has not followed; `retry`, run a
     * check that could not run.
     */
    action:
        | { kind: 'check'; signer: Signer }
        | { kind: 'again'; signer: Signer; name: string }
        | { kind: 'retry' }
        | null;
};

/*
 * A re-keyed record (docs/integrity-design.md, "Re-keyed records"): what a
 * server alone could cause is said as unconfirmed, never as anyone's fault.
 */
export const REKEY_UNCONFIRMED = 'HushOS couldn’t confirm this item since its keys were replaced.';
const REKEY_UNCONFIRMED_VERSION =
    'HushOS couldn’t confirm this version since its keys were replaced.';
export const REKEY_UNATTESTED = 'HushOS can’t confirm who replaced this item’s keys.';

/* Someone as a sentence names them, or null for nobody this person can name. */
function personWords(named: Named) {
    if (named.kind === 'you') return 'you';
    if (named.kind === 'unknown') return null;
    return memberWords(named, '');
}

/*
 * The words for a re-keyed record's own cause. "Doesn't match" is said only
 * when the plaintexts showed it (`bound` false), and a person is named only
 * when their verified re-key signature covers what failed; a mismatch nobody
 * attested to names nobody.
 */
function rekeyLine(
    issue: IntegrityIssue & { rekey: NonNullable<IntegrityIssue['rekey']> },
    named: Named,
): IssueLine {
    const version = issue.record === 'version';
    switch (issue.rekey.cause) {
        case 'mismatch': {
            const who = issue.rekey.rekeyer === 'verified' ? personWords(named) : null;
            return {
                text: version
                    ? `This version as ${who ? `${who} locked it` : 'it was locked'} again doesn’t match what was added.`
                    : `What ${who ? `${who} locked` : 'was locked'} again doesn’t match what was written.`,
                action: null,
            };
        }
        case 'unconfirmed':
            return {
                text: version ? REKEY_UNCONFIRMED_VERSION : REKEY_UNCONFIRMED,
                action: { kind: 'retry' },
            };
        case 'unattested':
            return { text: REKEY_UNATTESTED, action: null };
    }
}

/*
 * The words of the marks (docs/optional-verification.md 6.12): calm, and only
 * for what can't be confirmed. A stripped signature reads exactly as a writer
 * nobody can name: a server that strips one gets no milder words than one it
 * cannot forge.
 */
const CANT_TELL = 'HushOS can’t tell who wrote this.';
const CANT_TELL_VERSION = 'HushOS can’t tell who added this version.';
export const COULDNT_CHECK = 'HushOS couldn’t check this right now.';
/* Signed in a way that came after the app this page runs: a reload brings the one that knows it. */
export const NEWER_APP = 'Reload the page to see who changed this.';
/* The verdicts whose line is CANT_TELL: the row names somebody there, and nothing bears the row out. */
const NOBODY: readonly IntegrityIssue['integrity'][] = ['untold', 'unknown-signer', 'unsigned'];
/* The verdicts that say nothing of a record or its writer. */
const COULDNT: readonly IntegrityIssue['integrity'][] = ['unchecked', 'newer-app'];

function line(issue: IntegrityIssue, names: SignerNames): IssueLine {
    const { signer, record, integrity } = issue;
    const version = record === 'version';
    const named = nameSigner(signer, names);
    const plain = version ? CANT_TELL_VERSION : CANT_TELL;
    if (issue.rekey) return rekeyLine({ ...issue, rekey: issue.rekey }, named);
    switch (integrity) {
        // Never an accusation: the keys differ from the ones in this person's contacts, and no
        // signed chain joins them (family folders only). Checking it's them is the way out.
        case 'key-conflict': {
            const who =
                named.kind === 'contact'
                    ? named.vouched
                        ? plainContact(named)
                        : firstName(named.name)
                    : memberWords(named, 'Its writer');
            return {
                text: `${who}’s account looks different here than in your contacts.`,
                action: signer ? { kind: 'check', signer } : null,
            };
        }
        case 'former-member': {
            // Unnamed as Info's "Changed by" leaves them: nobody this person checked, nor on the list.
            const who = memberWords(named, 'someone you haven’t checked');
            return {
                text: `${version ? 'Added' : 'Written'} by ${who}, who has left ${names.family?.name ?? 'the family'}.`,
                action: null,
            };
        }
        case 'unchecked':
            return { text: COULDNT_CHECK, action: { kind: 'retry' } };
        case 'newer-app':
            return { text: NEWER_APP, action: null };
        // Their account is gone and nothing joins the two sets of keys known as theirs: nobody is accused.
        case 'untold':
        case 'unsigned':
            return { text: plain, action: null };
        case 'unknown-signer':
            return {
                text: plain,
                // Adding and checking them clears it only for someone not already in contacts.
                action: signer && named.kind === 'unknown' ? { kind: 'check', signer } : null,
            };
        case 'bad-signature': {
            // Inside a family's folders a server withholding a member's links makes their genuine
            // records read this way (design 2.8, "Withholding links"): said as what is not
            // confirmed, never as anyone's doing.
            const who =
                named.kind === 'you'
                    ? 'you'
                    : named.kind === 'contact'
                      ? named.vouched
                          ? plainContact(named)
                          : firstName(named.name)
                      : named.kind === 'member'
                        ? memberWords(named, '')
                        : null;
            return {
                text: who
                    ? version
                        ? `HushOS couldn’t confirm this version was added by ${who}.`
                        : `HushOS couldn’t confirm this was written by ${who}.`
                    : version
                      ? 'HushOS couldn’t confirm who added this version.'
                      : 'HushOS couldn’t confirm who wrote this.',
                action:
                    signer && named.kind === 'contact'
                        ? { kind: 'again', signer, name: plainContact(named) }
                        : null,
            };
        }
        case 'retired-key': {
            const who =
                named.kind === 'you'
                    ? 'you have'
                    : named.kind === 'contact'
                      ? `${plainContact(named)} has`
                      : 'its writer has';
            return {
                text: `${version ? 'This version was signed' : 'Signed'} with keys ${who} since replaced.`,
                action: null,
            };
        }
        case 'resealed': {
            const by =
                named.kind === 'you'
                    ? 'you'
                    : named.kind === 'contact'
                      ? plainContact(named)
                      : 'someone you haven’t checked';
            return {
                text: `${version ? 'This version was re-locked' : 'Re-locked'} by ${by}; HushOS couldn’t confirm who wrote it before.`,
                action: null,
            };
        }
    }
}

/*
 * One line per thing to say, worst first. The name and the version with the
 * same verdict from the same writer say it once; a check that could not run
 * says so once, whatever it could not check.
 */
export function issueLines(issues: IntegrityIssue[], names: SignerNames): IssueLine[] {
    const [a, b] = issues;
    const sameSigner = (a?.signer?.id ?? null) === (b?.signer?.id ?? null);
    // The same re-key cause on both records, by the same re-keyer, is said once (the item's words).
    if (a?.rekey && b?.rekey && a.rekey.cause === b.rekey.cause && sameSigner)
        return [line(a.record === 'metadata' ? a : b, names)];
    if (
        a &&
        b &&
        !a.rekey &&
        !b.rekey &&
        a.integrity === b.integrity &&
        a.integrity !== 'bad-signature' &&
        (COULDNT.includes(a.integrity) || sameSigner)
    )
        return [line(a.record === 'metadata' ? a : b, names)];
    return issues.map((issue) => line(issue, names));
}

/*
 * What the mark says on its face: Couldn't check when nothing could be, Not checked when that is only
 * for want of an answer, else Unverified.
 */
export function markLabel(issues: IntegrityIssue[]) {
    if (issues.length > 0 && issues.every((issue) => issue.unanswered)) return 'Not checked';
    if (issues.length > 0 && issues.every((issue) => COULDNT.includes(issue.integrity)))
        return 'Couldn’t check';
    // Keys that look different are said calmly in the mark's own words (6.12), under the same
    // label as anything else that can't be confirmed.
    return 'Unverified';
}

/*
 * Who wrote a re-keyed item and who locked it again, as Info says them
 * (decision D5: the re-keyer is said in Info, never as a mark). Only for
 * records whose bytes bound to their writer's; a mismatch or an unconfirmed
 * re-key is the mark's to say. `writtenBy` only when every record verified
 * (an item that did not says who wrote it beside its mark): the name's writer
 * and the content's, each once, labelled when they differ; `replacedBy` one
 * line per re-keyer verdict, labelled the same way, none where the mark says
 * it instead.
 */
export function rekeyedLines(
    node: {
        integrity: NodeIntegrity | Pending | null;
        metadataSigner?: Signer | null;
        currentVersion?: { signer?: Signer | null } | null;
    },
    names: SignerNames,
): { writtenBy: string | null; replacedBy: string[] } {
    const integrity = shownIntegrity(node.integrity);
    const none = { writtenBy: null, replacedBy: [] };
    if (!integrity?.rekeyed) return none;
    const records: {
        label: 'name' | 'content';
        verdict: NodeIntegrity['metadata'];
        note: RekeyNote | null;
        signer: Signer | null;
    }[] = [
        {
            label: 'name',
            verdict: integrity.metadata,
            note: integrity.rekeyed.metadata,
            signer: node.metadataSigner ?? null,
        },
        ...(integrity.version === null
            ? []
            : [
                  {
                      label: 'content' as const,
                      verdict: integrity.version,
                      note: integrity.rekeyed.version,
                      signer: node.currentVersion?.signer ?? null,
                  },
              ]),
    ];
    const bound = records.filter((record) => record.note?.bound === true);
    if (!bound.length) return none;
    const words = (signer: Signer | null, you: string) => {
        const who = nameSigner(signer, names);
        return who.kind === 'you' ? you : who.kind === 'unknown' ? null : memberWords(who, '');
    };
    /* One phrase per record, or once when they agree; labelled by what each record holds. */
    const labelled = (phrases: { label: string; phrase: string | null }[]) => {
        const present = phrases.filter((entry): entry is { label: string; phrase: string } =>
            Boolean(entry.phrase),
        );
        if (new Set(present.map((entry) => entry.phrase)).size <= 1)
            return present.slice(0, 1).map((entry) => entry.phrase);
        return present.map((entry) => `${entry.phrase} (${entry.label})`);
    };
    const trusted = (verdict: NodeIntegrity['metadata']) =>
        verdict === 'verified' || verdict === 'saved-from-link';
    // A record no rotation re-keyed is written by its own signer.
    const writers = records.every((record) => trusted(record.verdict))
        ? labelled(
              records.map((record) => ({
                  label: record.label,
                  phrase: words(record.note ? record.note.writer : record.signer, 'You'),
              })),
          )
        : [];
    const replacedBy = labelled(
        bound.map(({ label, note }) => {
            const by = words(note!.by, 'you');
            const phrase: Partial<Record<RekeyNote['integrity'], string | null>> = {
                verified: by ? `Keys replaced by ${by}` : null,
                'retired-key': `Keys replaced by ${by ?? 'someone you haven’t checked'}, with keys since replaced`,
                'former-member': `Keys replaced by ${by ?? 'someone you haven’t checked'}, who has left ${names.family?.name ?? 'the family'}`,
                'unknown-signer': 'Keys replaced by someone you haven’t checked',
                unchecked: 'HushOS couldn’t check who replaced its keys',
            };
            // Nobody asked the server about them yet.
            const said = note!.waits !== 'unasked';
            return { label, phrase: (said && phrase[note!.integrity]) || null };
        }),
    );
    return { writtenBy: writers.length ? writers.join(', ') : null, replacedBy };
}

/*
 * A dropped origin, as Info says it: a rotation dropped the signature a
 * record's writer made (its client found the origin did not bind, or said so).
 * The server says who dropped it, unsigned. The dropper is named only where a
 * signature this person checked agrees: the record's own re-sealed signature
 * by them, which is what a drop writes, or, once a later rotation re-keyed the
 * record, the same re-sealed signature as the bound origin. Anyone else, and
 * the dropped origin's writer always, goes unnamed: nothing here proves them,
 * and a server could otherwise blame an innocent member.
 */
export function droppedLines(
    node: {
        integrity: NodeIntegrity | Pending | null;
        metadataSigner?: Signer | null;
        metadataOriginDropped?: DroppedView | null;
        currentVersion?: { signer?: Signer | null; originDropped?: DroppedView | null } | null;
    },
    names: SignerNames,
): string[] {
    const integrity = shownIntegrity(node.integrity);
    const confirmed = (
        dropped: DroppedView,
        verdict: NodeIntegrity['metadata'] | null | undefined,
        signer: Signer | null,
        note: RekeyNote | null | undefined,
    ) => {
        if (verdict !== 'resealed') return false;
        const who = note ? (note.bound === true ? note.writer : null) : signer;
        return who !== null && who.id.toLowerCase() === dropped.by.id.toLowerCase();
    };
    /* What follows "Its original signature" or "This version's original signature". */
    const tail = (dropped: DroppedView, named: boolean) => {
        if (!named) return 'was dropped when its keys were replaced.';
        const by = nameSigner(dropped.by, names);
        const who =
            by.kind === 'you'
                ? 'you'
                : by.kind === 'unknown'
                  ? 'someone you haven’t checked'
                  : memberWords(by, '');
        return `was dropped by ${who} when its keys were replaced.`;
    };
    const metadata = node.metadataOriginDropped ?? null;
    const version = node.currentVersion?.originDropped ?? null;
    const metadataTail = metadata
        ? tail(
              metadata,
              confirmed(
                  metadata,
                  integrity?.metadata,
                  node.metadataSigner ?? null,
                  integrity?.rekeyed?.metadata,
              ),
          )
        : null;
    const versionTail = version
        ? tail(
              version,
              confirmed(
                  version,
                  integrity?.version,
                  node.currentVersion?.signer ?? null,
                  integrity?.rekeyed?.version,
              ),
          )
        : null;
    // The same words for both records are said once.
    if (metadataTail && metadataTail === versionTail)
        return [`Its original signature ${metadataTail}`];
    return [
        ...(metadataTail ? [`Its original signature ${metadataTail}`] : []),
        ...(versionTail ? [`This version’s original signature ${versionTail}`] : []),
    ];
}

/*
 * Whose signature a record's verdict is about. A re-keyed record's verdict is
 * its origin's, so that is the origin's writer, and only once the bytes bound.
 * The record's own signer column is then the re-keyer, whose signature may
 * never have verified (an unchecked re-key carries no mark), so a server
 * could put any pinned member's id there. Null when nobody can be named.
 */
export function verdictSigner(current: Signer | null, note: RekeyNote | null | undefined) {
    return note ? (note.bound === true ? note.writer : null) : current;
}

/*
 * Who wrote an item's name, where its signature checked (or is of keys this person's devices
 * first saw): null while that isn't known, or when it did not check. At the first metadata
 * version that is who made the item.
 */
export function nameWriter(node: {
    integrity: NodeIntegrity | Pending | null;
    metadataSigner?: Signer | null;
}): Signer | null {
    const integrity = shownIntegrity(node.integrity);
    if (!integrity || !['verified', 'seen'].includes(integrity.metadata)) return null;
    return verdictSigner(node.metadataSigner ?? null, integrity.rekeyed?.metadata);
}

/* The name this person knows a writer by (their own pin, else the family's list), or null. */
export function writerName(signer: Signer, names: SignerNames): string | null {
    const named = nameSigner(signer, names);
    if (named.kind === 'contact') return named.vouched?.name ?? named.name;
    return named.kind === 'member' ? named.name : null;
}

/*
 * Outside family folders, the same line for an item whose verified records
 * were written by someone this person trusts on a family's word ("Trust as
 * Lindqvist family does"): the verdict rests on that family's member list,
 * not on words this person compared, and Info says so. Null when every
 * record did not verify, or no verified record's writer is pinned that way.
 */
export function vouchedByLine(
    node: {
        integrity: NodeIntegrity | Pending | null;
        metadataSigner?: Signer | null;
        currentVersion: { signer?: Signer | null } | null;
    },
    names: SignerNames,
) {
    const integrity = shownIntegrity(node.integrity);
    if (!integrity) return null;
    const records = [
        {
            verdict: integrity.metadata,
            signer: verdictSigner(node.metadataSigner ?? null, integrity.rekeyed?.metadata),
        },
        ...(integrity.version === null
            ? []
            : [
                  {
                      verdict: integrity.version,
                      signer: verdictSigner(
                          node.currentVersion?.signer ?? null,
                          integrity.rekeyed?.version,
                      ),
                  },
              ]),
    ];
    if (!records.every((record) => record.verdict === 'verified')) return null;
    for (const { signer } of records) {
        const vouched = signer ? names.vouched?.[signer.id.toLowerCase()] : undefined;
        if (vouched) return `Verified by ${vouched.family}`;
    }
    return null;
}

/*
 * The line Info shows for an item a family's member list vouched for, and
 * nothing for anything else: every record verified, at least one of them by
 * a family's word rather than this person's own check (design 2.8): this
 * folder's family, or another whose word this person took for the writer
 * ("Trust as … does", `vouchers`).
 */
export function verifiedByLine(
    node: { integrity: NodeIntegrity | Pending | null },
    family: { groupId: string; name: string } | null,
    vouchers: Record<string, string> = {},
) {
    const integrity = shownIntegrity(node.integrity);
    if (!family || !integrity?.via) return null;
    const records = [
        { verdict: integrity.metadata, via: integrity.via.metadata },
        ...(integrity.version === null
            ? []
            : [{ verdict: integrity.version, via: integrity.via.version }]),
    ];
    if (!records.every((record) => record.verdict === 'verified')) return null;
    if (records.some((record) => record.via === family.groupId))
        return `Verified by ${family.name}`;
    const other = records.find((record) => record.via && vouchers[record.via]);
    return other ? `Verified by ${vouchers[other.via!]}` : null;
}

/*
 * The neutral line for a copy saved from a link (docs/integrity-design.md,
 * "Saved copies"): no mark, only who saved it, named from this person's own
 * pins, and that the original's writer is unknown. Null when there is a mark
 * to show instead (any record that did not verify), or nothing was saved.
 */
export function savedLine(
    node: {
        integrity: NodeIntegrity | Pending | null;
        metadataSigner?: Signer | null;
        currentVersion: { signer?: Signer | null } | null;
    },
    names: SignerNames,
): string | null {
    const integrity = shownIntegrity(node.integrity);
    if (!integrity) return null;
    const issues = integrityIssues({
        metadataSigner: node.metadataSigner ?? null,
        currentVersion: node.currentVersion ? { signer: node.currentVersion.signer ?? null } : null,
        integrity,
    });
    if (issues.length) return null;
    // Whose saved signature verified: for a re-keyed record the origin's writer, never the re-keyer.
    const signer =
        integrity.metadata === 'saved-from-link'
            ? verdictSigner(node.metadataSigner ?? null, integrity.rekeyed?.metadata)
            : integrity.version === 'saved-from-link'
              ? verdictSigner(node.currentVersion?.signer ?? null, integrity.rekeyed?.version)
              : undefined;
    if (signer === undefined) return null;
    const named = nameSigner(signer, names);
    // A saved signature reads as saved only from someone trusted; anyone else is never named.
    const by = named.kind === 'you' ? 'you' : named.kind === 'contact' ? named.name : null;
    if (!by) return null;
    return `Saved from a link by ${by}. HushOS can’t confirm who made the original.`;
}

/*
 * Info's line for an item whose records hold under keys this person's devices
 * first saw for the writer, which nobody checked (verdict `seen`,
 * docs/optional-verification.md 2.6): no mark anywhere, and here "Added by
 * Maya" with "Not verified" and the way to check. Null when a mark speaks
 * instead, when every record verified, or when the writer can't be named.
 */
export function seenLine(
    node: {
        integrity: NodeIntegrity | Pending | null;
        metadataSigner?: Signer | null;
        currentVersion: { signer?: Signer | null } | null;
    },
    names: SignerNames,
): { name: string; signer: Signer } | null {
    const integrity = shownIntegrity(node.integrity);
    if (!integrity) return null;
    const issues = integrityIssues({
        metadataSigner: node.metadataSigner ?? null,
        currentVersion: node.currentVersion ? { signer: node.currentVersion.signer ?? null } : null,
        integrity,
    });
    if (issues.length) return null;
    const records = [
        {
            verdict: integrity.metadata,
            signer: verdictSigner(node.metadataSigner ?? null, integrity.rekeyed?.metadata),
        },
        ...(integrity.version === null
            ? []
            : [
                  {
                      verdict: integrity.version,
                      signer: verdictSigner(
                          node.currentVersion?.signer ?? null,
                          integrity.rekeyed?.version,
                      ),
                  },
              ]),
    ];
    // The content's writer first: who added what is there now.
    for (const { verdict, signer } of [...records].reverse()) {
        if (verdict !== 'seen' || !signer) continue;
        const named = nameSigner(signer, names);
        if (named.kind === 'contact') return { name: plainContact(named), signer };
        if (named.kind === 'member') return { name: memberWords(named, ''), signer };
    }
    return null;
}

/*
 * Who changed an item since it came through a link, for the line beside whose it was: whoever wrote
 * the version it has now, or while that is still the one that came, whoever named it since. Taking it
 * in signs both, which is no change. Null where a mark speaks, or nobody can be named. `made`: a tool made
 * it from such a file, so this is who made it, whose records say saved as those of its sources do.
 */
export function changedSince(
    node: Parameters<typeof seenLine>[0] & {
        currentVersion: { signer?: Signer | null; byLink?: true } | null;
    },
    names: SignerNames,
    made = false,
): { name: string; signer: Signer; checked: boolean } | null {
    const integrity = shownIntegrity(node.integrity);
    const version = node.currentVersion;
    if (!integrity || !version) return null;
    const metadataSigner = node.metadataSigner ?? null;
    const issues = integrityIssues({
        metadataSigner,
        currentVersion: { signer: version.signer ?? null },
        integrity,
    });
    if (issues.length) return null;
    const writer = verdictSigner(version.signer ?? null, integrity.rekeyed?.version);
    const namer = verdictSigner(metadataSigner, integrity.rekeyed?.metadata);
    const [signer, verdict] = version.byLink
        ? [namer && writer && namer.id !== writer.id ? namer : null, integrity.metadata]
        : [writer, integrity.version];
    const checked = verdict === 'verified' || (made && verdict === 'saved-from-link');
    if (!signer || (!checked && verdict !== 'seen')) return null;
    const named = nameSigner(signer, names);
    if (named.kind === 'unknown') return null;
    const name =
        named.kind === 'you'
            ? 'You'
            : named.kind === 'contact'
              ? plainContact(named)
              : memberWords(named, '');
    return { name, signer, checked };
}

/*
 * Who wrote one of a file's versions that its check found nothing against, as `changedSince` says it of the present
 * one. Null while that is out, of one that came through a link, whose writer nobody knows, and where they can't be named.
 */
export function versionWriter(
    version: { signer?: Signer | null; byLink?: true },
    check: { integrity: RecordIntegrity | null; rekeyed: RekeyNote | null } | undefined,
    names: SignerNames,
): { name: string; checked: boolean } | null {
    const integrity = check?.integrity;
    if (version.byLink || (integrity !== 'verified' && integrity !== 'seen')) return null;
    const named = nameSigner(verdictSigner(version.signer ?? null, check!.rekeyed), names);
    if (named.kind === 'unknown') return null;
    return {
        name:
            named.kind === 'you'
                ? 'You'
                : named.kind === 'contact'
                  ? plainContact(named)
                  : memberWords(named, ''),
        checked: integrity === 'verified',
    };
}

/*
 * A re-keyed record's check as Technical details says it: what the contents
 * showed, then the re-key signature. Plain enough to read, exact enough to
 * report.
 */
export function rekeyTechnical(note: RekeyNote) {
    const contents =
        note.bound === true
            ? 'Contents match what was written'
            : note.bound === false
              ? 'Contents differ from what was written'
              : 'Contents not confirmed';
    const signature: Record<RekeyNote['integrity'], string> = {
        verified: 'key change signed',
        seen: 'key change signed',
        'saved-from-link': 'key change signed',
        resealed: 'key change signed',
        'retired-key': 'key change signed with keys since replaced',
        'former-member': 'key change signed by a former member',
        'unknown-signer': 'key change signed by someone you haven’t checked',
        untold: 'key change not checked',
        'key-conflict': 'key change signed with keys that don’t match',
        'bad-signature': 'key change signature doesn’t hold',
        unsigned: 'key change not signed',
        unchecked: 'key change not checked',
        'newer-app': 'key change not checked',
    };
    return `${contents} · ${signature[note.integrity]}`;
}
