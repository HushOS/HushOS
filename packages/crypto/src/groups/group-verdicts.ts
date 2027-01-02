import {
    groupIntegrityOf,
    groupRekeyedIntegrityOf,
    groupVersionTwoIntegrity,
    groupWriterTrust,
    pastKeySigner,
    type GroupIntegrity,
    type GroupReading,
    type GroupWriterTrust,
    type Vouched,
} from './group-trust';
import { groupKeptIntegrity, isKeptInVersion2, keysHeld, type NamedPerson } from './kept-records';
import { edAlone, edHalf, isLonger, type ProofOf } from '../drive/row-verdict';
import type { HeldHalves } from '../drive/held-halves';
import type { SignedRecord } from '../drive/signed-records';
import { keysOfPin, withAnyLarger, type PersonKeys } from '../trust/writer-keys';
import { listSignerOf, type ListSigner } from '../drive/history';
import { listsInVersion2 } from '../drive/list-signers';
import { CryptoError } from '../primitives/errors';
import { decode } from '../primitives/keys';
import type { GroupWriter, RecordJudge } from './session-groups';
import {
    integrityOf,
    resealForm,
    type RekeyedRecord,
    type StatementForms,
    type TrustedSigner,
} from '../primitives/signatures';

/*
 * A record's verdict in a family folder, and how a copy out of one signs it:
 * the glue between the group session's chain and the readers in group-trust.ts
 * (design 2.8). Moved out of session-groups.ts unchanged so the Rust core has
 * a twin to be held to (crates/hushos-core/src/groups/group_verdicts.rs, which
 * AreaLedger::record_verdict and AreaLedger::copy_form run): the shared
 * fixtures read the nodes each twin rotated with the other's verdicts
 * (area-ledger fixtures, `rotations`).
 */

export type VerdictInput = {
    groupId: string;
    workspaceId: string;
    reading: GroupReading;
    writers: GroupWriter[];
    /* The personal keys trusted for each writer, and this account's own (current and retired). */
    trusted: Map<string, TrustedSigner>;
    /* This account's user id: its own records are judged by its own keys. */
    me: string;
    /* The areas the family opened on this device, at the version opened. */
    areas: Record<string, number>;
    /* The session's succession-link verifications (groupWriterTrust's `verified`). */
    verified?: Map<string, boolean>;
    /* This account's identities, for its own version 2 records. */
    own?: PersonKeys;
    /* The lattice halves at hand. None is at hand by itself: a version 2 record is unchecked without. */
    proofOf?: ProofOf;
    /* Those that were good before in this session. */
    held?: HeldHalves;
    /*
     * Something is signed by what this says. A record in version 1 is then signed again as it was before the keys of
     * people who are gone were kept, whatever is said of it on screen since.
     */
    signs?: boolean;
};

/*
 * A record's group verdict (design 2.8): this account's own records by its
 * own keys, anyone else's as the roster says, personal keys where the
 * roster does not speak. A check that throws is `unchecked`.
 */
export function recordVerdicts(input: VerdictInput) {
    const { groupId, workspaceId, reading, writers, trusted, areas, verified, own } = input;
    const { proofOf = () => null, held: halves, signs = false } = input;
    const me = input.me.toLowerCase();
    const byId = new Map(writers.map((writer) => [writer.userId.toLowerCase(), writer]));
    const trust = new Map<string, Promise<GroupWriterTrust | null>>();
    /* `version`: which one the record is signed in (`signs`). `rekeyer`: they are asked for as whoever changed its keys. */
    const trustOf = (userId: string, version: 1 | 2 = 1, rekeyer = false) => {
        const writer = byId.get(userId);
        const without = signs && version === 1 && writer?.gone === true;
        // Their keys may still come. That can't be said of a change of keys, whose mark would go by it (asRekeyer).
        const gone = writer?.gone && (without || rekeyer || writer.kept !== 'no answer');
        const asked = `${without}:${gone}:${userId}`;
        let held = trust.get(asked);
        if (!held) {
            held = groupWriterTrust({
                groupId,
                areas,
                reading,
                workspaceId,
                writerUserId: userId,
                pinned: writer?.pinned ?? null,
                onlyVersion2: trusted.get(userId)?.onlyVersion2,
                served: without ? null : (writer?.served ?? null),
                links: without ? null : (writer?.links ?? null),
                gone,
                verified,
            }).catch(() => null);
            trust.set(asked, held);
        }
        return held;
    };
    /* Whose keys a re-keyed record's signer is judged under: their roster trust, or this account's own. */
    const rekeyedTrustOf = async (
        userId: string | null,
        version: 1 | 2 = 1,
        rekeyer = false,
    ): Promise<{ trust: GroupWriterTrust; personal: TrustedSigner | null }> => {
        const id = userId?.toLowerCase() ?? null;
        if (!id) return { trust: { trust: 'outside' }, personal: null };
        if (id === me) return { trust: { trust: 'outside' }, personal: trusted.get(id) ?? null };
        return {
            trust: (await trustOf(id, version, rekeyer)) ?? { trust: 'unchecked' },
            personal: trusted.get(id) ?? null,
        };
    };
    /* This account as itself, anybody else by this person's own pin of them; null for nobody pinned. */
    const ownWordFor = async (id: string): Promise<Vouched | null> => {
        const signer = trusted.get(id);
        if (!signer) return null;
        if (id === me) return { signer, keys: own ?? null };
        const writer = byId.get(id);
        const pin = writer?.personal?.pin;
        const served = {
            mlDsaPublicKey: writer?.served?.mlDsaPublicKey ?? null,
            links: writer?.links ?? [],
        };
        return { signer, keys: pin ? await keysOfPin(id, pin, served) : null };
    };
    /*
     * Whoever a version 2 signature names, as the family has them, or, outside its word, as this person does. The
     * latter checks links again: only where it counts, and once for all of somebody's records.
     */
    const pinnedKeys = new Map<string, Promise<Vouched | null>>();
    const named = async (userId: string | null, rekeyer = false): Promise<NamedPerson> => {
        const id = userId?.toLowerCase() ?? null;
        const { trust } = await rekeyedTrustOf(id, 2, rekeyer);
        if (!id || trust.trust !== 'outside') return { trust, personal: null };
        let personal = pinnedKeys.get(id);
        if (!personal) {
            personal = ownWordFor(id);
            pinnedKeys.set(id, personal);
        }
        const kept = byId.get(id)?.kept;
        const came = { nothingKept: kept === 'nothing', noAnswer: kept === 'no answer' };
        return { trust: { ...trust, ...came }, personal: await personal };
    };
    /*
     * A re-keyed record's verdicts (design 2.8): its origin's, as its writer's
     * trust says, and the re-keyer's, as theirs does. `nodeKey` is the node's
     * key at the record's epoch, null when not held (unchecked).
     */
    const rekeyed = async (
        record: RekeyedRecord,
        nodeKey: Uint8Array | null,
        rekeyer: string | null,
    ) => {
        try {
            if (isKeptInVersion2(record)) {
                const [origin, by] = [
                    await named(record.origin.signerId),
                    await named(rekeyer, true),
                ];
                return await groupKeptIntegrity(
                    record,
                    nodeKey,
                    rekeyer?.toLowerCase() ?? null,
                    { origin, rekeyer: by },
                    proofOf,
                    halves,
                );
            }
            const origin = await rekeyedTrustOf(record.origin.signerId);
            const by = await rekeyedTrustOf(rekeyer, 1, true);
            return await groupRekeyedIntegrityOf(record, nodeKey, {
                origin: origin.trust,
                originPersonal: origin.personal,
                rekeyer: by.trust,
                rekeyerPersonal: by.personal,
            });
        } catch {
            return {
                origin: { integrity: 'unchecked' as const, via: null },
                rekeyer: { integrity: 'unchecked' as const, via: null },
                bound: null,
            };
        }
    };
    /* `record`: what a version 2 signature is over; without it one is unchecked. */
    const check = async (
        statements: () => Promise<StatementForms>,
        signer: string | null,
        signature: string | null,
        record?: () => SignedRecord,
    ): Promise<{ integrity: GroupIntegrity; via: string | null }> => {
        let bytes: Uint8Array | null = null;
        if (signature)
            try {
                bytes = decode(signature);
            } catch {
                bytes = new Uint8Array(0);
            }
        // No signature is unsigned before any trust is looked up: a lookup that fails (and
        // reads unchecked) must not hide a stripped one.
        if (!bytes) return { integrity: 'unsigned', via: null };
        try {
            const id = signer?.toLowerCase() ?? null;
            if (isLonger(bytes)) {
                if (!record) return { integrity: 'unchecked', via: null };
                let signed: SignedRecord;
                try {
                    signed = record();
                } catch (error) {
                    // One that can't be read can't be what was signed, as in version 1.
                    if (!(error instanceof CryptoError)) throw error;
                    return { integrity: 'bad-signature', via: null };
                }
                const { trust: writerTrust, personal } = await named(id);
                return await groupVersionTwoIntegrity(
                    { signed, signerId: id, signature: bytes, proof: proofOf(edHalf(bytes)) },
                    writerTrust,
                    personal,
                    halves,
                );
            }
            if (!id || id === me)
                return {
                    integrity: await integrityOf(statements, bytes, id ? trusted.get(id) : null),
                    via: null,
                };
            const writerTrust = await trustOf(id);
            if (!writerTrust) return { integrity: 'unchecked', via: null };
            return await groupIntegrityOf(statements, bytes, writerTrust, trusted.get(id) ?? null);
        } catch {
            return { integrity: 'unchecked', via: null };
        }
    };
    /*
     * Whose signature closes a past key of a file here (pastKeySigner), this account's own among them. In version 2 by
     * the pairs the family has of them, which may be known where their keys for a list of version 1 aren't.
     */
    const listSigner = async (userId: string): Promise<ListSigner> => {
        const id = userId.toLowerCase();
        const mine = id === me ? trusted.get(id) : undefined;
        if (mine) return listSignerOf(mine, true, listsInVersion2(own, proofOf, halves));
        const [inOne, inTwo] = [
            await trustOf(id).catch(() => null),
            await trustOf(id, 2).catch(() => null),
        ];
        const signer = pastKeySigner(reading, id, inOne ?? { trust: 'unchecked' });
        const may = inTwo && pastKeySigner(reading, id, inTwo);
        const keys = may && may !== 'unchecked' && 'keys' in inTwo ? inTwo.keys : null;
        // By the Ed25519 half alone a larger key that didn't come is no matter: it only tells that the list waits for it.
        const pairs = keys && proofOf === edAlone ? withAnyLarger(keys) : keys;
        const inVersion2 = listsInVersion2(pairs, proofOf, halves);
        if (!inVersion2) return signer;
        const known = signer && signer !== 'unchecked' ? signer : { keys: [], linksLoaded: false };
        return { ...known, inVersion2 };
    };
    /* What is known here of somebody who wrote a record that is locked again. */
    const known = async (userId: string) => keysHeld(await named(userId));
    return Object.assign(check, { rekeyed, listSigner, known });
}
export type RecordVerdicts = ReturnType<typeof recordVerdicts>;

/*
 * How a copy in a group area signs a record: verified stays ordinary and
 * saved stays saved; a former member's record and a key conflict's are
 * re-sealed, as is anything else; an unchecked one is not copied at all
 * (resealForm refuses).
 */
export function judgeWith(verdict: RecordVerdicts): RecordJudge {
    return async (record) => {
        let integrity: GroupIntegrity;
        if (record.rekeyed) {
            const checked = await verdict.rekeyed(
                record.rekeyed.record,
                record.rekeyed.nodeKey,
                record.rekeyed.rekeyer,
            );
            // Bytes that do not bind to the writer's record (a broken wrap, the wrong epoch,
            // a key this device does not hold): the copy is re-sealed, never vouched for.
            // One in a form that came after this app is refused below: what it is can't be told.
            // Nor is one kept in version 2 that couldn't be checked: that may be for want of a half.
            integrity = checked.origin.integrity;
            const untold =
                integrity === 'newer-app' ||
                (integrity === 'unchecked' && isKeptInVersion2(record.rekeyed.record));
            if (checked.bound !== true && !untold) return 'resealed';
        } else {
            const { statements, signer, signature, signed } = record;
            integrity = (await verdict(statements, signer, signature, signed)).integrity;
        }
        if (integrity === 'key-conflict' || integrity === 'former-member') return 'resealed';
        return resealForm(integrity === 'untold' ? 'unchecked' : integrity);
    };
}
