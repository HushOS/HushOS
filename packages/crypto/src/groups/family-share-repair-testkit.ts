import { CryptoError } from '../primitives/errors';
import { decode } from '../primitives/keys';
import { acceptRosters, type AcceptedRosters } from './group-trust';
import type { SignedGroupStatement } from './groups';
import { READER, person } from './group-testkit';
import {
    GAP_WRITER_LEFT,
    OLDER_LIST,
    ONLY_MANAGERS_REPAIR,
    UNLINKED_LIST,
    checkMark,
    endsFamilyEntry,
    markAfterRead,
    repairFamilyShares,
    replaceFamilyShares,
    rostersOnChain,
    verifyFamilyShares,
    writeFamilyShares,
    type FamilyEnd,
    type FamilyListEntry,
    type FamilyShareEntry,
    type FamilySharesDocument,
    type FamilySharesMark,
    type VerifiedFamilyShares,
} from './family-shares';

/*
 * The cases of crates/hushos-core/fixtures/family-share-repair.json and how each is judged: by the
 * script that writes them (scripts/family-share-repair-fixtures.ts) before it does, and by
 * family-share-repair.test.ts from the file. The phones' Rust core runs the same file. Test-only.
 */

type Served = {
    statement: string;
    signature: { ed25519: string; mlDsa: string };
    signerSignature: string;
};
type Refusal = 'older' | 'unlinked' | 'gap-writer-left' | 'only-managers' | 'unchecked';
export type RepairCase = { name: string } & (
    | {
          kind: 'check';
          document: FamilySharesDocument | null;
          documentVersion: number | null;
          mark: FamilySharesMark | null;
          expected: { refused: Refusal } | { listVersion: number; documentVersion: number };
      }
    | {
          kind: 'repair';
          /* The writer: 1 manages the family, 2 doesn't. */
          writer: 1 | 2;
          document: FamilySharesDocument;
          documentVersion: number;
          mark: FamilySharesMark | null;
          live: string[];
          ended: FamilyEnd[];
          expected:
              | { refused: Refusal }
              | { none: true }
              /* `ended`: of the served list, what the repairing device's own ends take off. */
              | {
                    entries: string[];
                    listVersion: number;
                    previous: 'served';
                    ended: FamilyShareEntry[];
                };
      }
    | {
          kind: 'replace';
          servedVersion: number;
          mark: FamilySharesMark | null;
          expected: { listVersion: number; previous: 'newest' | 'other'; marked: number };
      }
);
export type RepairFixtures = {
    area: string;
    chain: {
        groupId: string;
        firstKeys: { ed25519PublicKey: string; mlDsaPublicKey: string };
        rosters: Served[];
        successions: Served[];
        mlDsaKeys: Record<string, string>;
    };
    head: number;
    cases: RepairCase[];
    /* Whether an end takes an entry off (endsFamilyEntry), which the edit, a later try and the repair go by. */
    ends: { name: string; end: FamilyEnd; entry: FamilyListEntry; taken: boolean }[];
    sequences: ListSequence[];
};
/*
 * One list, edited one after another, each by any client: `ends` off the entries as read and `add`
 * on, signed as the next version, or nothing written where that changes nothing. After each, the
 * entries with the version each was added at, and the statement's digest, the same in both languages.
 */
export type ListSequence = {
    name: string;
    steps: {
        by: string;
        ends: FamilyEnd[];
        add: FamilyListEntry | null;
        expected: { listVersion: number; digest: string; entries: [string, number][] };
    }[];
};

const REFUSALS: Record<string, Refusal> = {
    [OLDER_LIST]: 'older',
    [UNLINKED_LIST]: 'unlinked',
    [GAP_WRITER_LEFT]: 'gap-writer-left',
    [ONLY_MANAGERS_REPAIR]: 'only-managers',
    'This folder’s list of shares could not be checked.': 'unchecked',
};
const signed = (value: Served): SignedGroupStatement => ({
    statement: decode(value.statement),
    signature: { ed25519: decode(value.signature.ed25519), mlDsa: decode(value.signature.mlDsa) },
    signerSignature: decode(value.signerSignature),
});

const accepted = new Map<string, AcceptedRosters>();
async function headOf(fixtures: RepairFixtures) {
    const held = accepted.get(fixtures.chain.groupId);
    if (held) return held;
    const chain = await acceptRosters({
        groupId: fixtures.chain.groupId,
        firstKeys: fixtures.chain.firstKeys,
        rosters: fixtures.chain.rosters.slice(0, fixtures.head).map(signed),
        successions: fixtures.chain.successions.map(signed),
        ...READER,
        mlDsaKeys: fixtures.chain.mlDsaKeys,
    });
    if (chain.status !== 'accepted') throw new Error('the fixtures’ chain was refused');
    accepted.set(fixtures.chain.groupId, chain as AcceptedRosters);
    return chain as AcceptedRosters;
}

/* What the case comes to here, in the fixtures' terms. */
async function outcome(fixtures: RepairFixtures, each: RepairCase): Promise<unknown> {
    const chain = await headOf(fixtures);
    const rosters = await rostersOnChain(
        chain,
        fixtures.chain.rosters.map((r) => r.statement),
    );
    const mark = each.mark ? checkMark(each.mark) : null;
    try {
        if (each.kind === 'replace') {
            const who = await person(1);
            const { verified, mark: after } = await replaceFamilyShares({
                chain,
                workspaceId: fixtures.area,
                mark,
                served: { version: each.servedVersion, envelope: new Uint8Array(8) },
                writerUserId: who.userId,
                signer: who.signer,
                signerMlDsaPublicKey: who.mlDsaPublicKey,
            });
            const newest = mark!.seen.reduce((a, b) => (b[1] > a[1] ? b : a));
            return {
                listVersion: verified.list.listVersion,
                previous: verified.list.previousDigest === newest[2] ? 'newest' : 'other',
                // The newest list its own mark holds: this one, whatever the mark held before.
                marked: after.seen.reduce((a, b) => (b[1] > a[1] ? b : a))[1],
            };
        }
        // As familySharesCheck and familySharesRepair read it: a document opened to nothing is no list.
        const served =
            each.documentVersion === null
                ? null
                : await verifyFamilyShares({
                      chain,
                      rosters,
                      workspaceId: fixtures.area,
                      document: each.document,
                      documentVersion: each.documentVersion,
                  });
        if (each.kind === 'check') {
            const moved = markAfterRead(mark, chain.roster, served);
            return {
                listVersion: served!.list.listVersion,
                documentVersion: moved.documentVersion,
            };
        }
        const who = await person(each.writer);
        const repaired = await repairFamilyShares({
            chain,
            workspaceId: fixtures.area,
            served: served!,
            mark,
            live: new Set(each.live),
            ended: each.ended,
            writerUserId: who.userId,
            signer: who.signer,
            signerMlDsaPublicKey: who.mlDsaPublicKey,
        });
        if (!repaired) return { none: true };
        // As every device reads it: signed by its writer, for this family and folder.
        const read = await verifyFamilyShares({
            chain,
            rosters,
            workspaceId: fixtures.area,
            document: repaired.document,
            documentVersion: repaired.verified.documentVersion,
        });
        const list = read.list;
        // Taken by the device that made it (its own mark from it), and by one that took the served
        // list (where a device could: not one out of reach).
        markAfterRead(repaired.mark, chain.roster, read);
        let took: FamilySharesMark | null = null;
        try {
            took = markAfterRead(null, chain.roster, served);
        } catch {
            // Never taken.
        }
        if (took) markAfterRead(took, chain.roster, read);
        return {
            entries: list.entries.map((at) => at.digest),
            listVersion: list.listVersion,
            previous: list.previousDigest === served!.digest ? 'served' : 'other',
            ended: repaired.ended,
        };
    } catch (error) {
        if (!(error instanceof CryptoError) || !REFUSALS[error.message]) throw error;
        return { refused: REFUSALS[error.message] };
    }
}

/* Throws when the case doesn't come to what it declares. */
export async function judgeCase(fixtures: RepairFixtures, each: RepairCase) {
    const got = JSON.stringify(await outcome(fixtures, each));
    if (got !== JSON.stringify(each.expected))
        throw new Error(`${each.name}: expected ${JSON.stringify(each.expected)}, got ${got}`);
}

/* The list after each step of `sequence`, in the fixtures' terms. */
export async function listAfter(
    fixtures: RepairFixtures,
    steps: Omit<ListSequence['steps'][number], 'expected'>[],
) {
    const chain = await headOf(fixtures);
    const who = await person(1);
    let current: VerifiedFamilyShares | null = null;
    const after: ListSequence['steps'][number]['expected'][] = [];
    for (const { ends, add } of steps) {
        const read: FamilyListEntry[] = current?.list.entries ?? [];
        const kept = read.filter(
            (at) => at.digest !== add?.digest && !ends.some((end) => endsFamilyEntry(end, at)),
        );
        if (add || kept.length < read.length)
            current = (
                await writeFamilyShares({
                    chain,
                    workspaceId: fixtures.area,
                    current,
                    entries: add ? [...kept, add] : kept,
                    writerUserId: who.userId,
                    signer: who.signer,
                    signerMlDsaPublicKey: who.mlDsaPublicKey,
                })
            ).verified;
        after.push({
            listVersion: current?.list.listVersion ?? 0,
            digest: current?.digest ?? '',
            entries: (current?.list.entries ?? []).map((at) => [at.digest, at.addedAt]),
        });
    }
    return after;
}
