import type { DriveSignedNode, ServedWriter } from '@hushos/crypto';
import { halfId, hasHalf, isHalfOver, isPlace } from '@hushos/crypto/half-id';
import {
    holdBatch,
    moreWait,
    overWithin,
    type ActWait,
    type Half,
    type HalfBatch,
    type LookEvidence,
} from './act-wait';
import type { DriveApi, SignatureHalves } from './api';
import { namedInNodes, recordsOf, signaturesOf, type NamedRecord } from './named-records';
import { MAX_HALVES_ASKED } from './protocol';
import { createRecordWriters } from './record-writers';

/*
 * What a record signed in version 2 is checked with that its row doesn't bring: the lattice halves of its signatures
 * and, outside a family folder, the public keys of the people it names. Asked for by the records something is about to
 * sign again, so for records in version 1 nothing is ever asked.
 *
 * What is asked follows from the records of the act alone: never from whom this person knows, nor from what a check
 * said, which goes by that (docs/identity-v3-design.md 4), nor from what was asked before it. So the worker
 * remembering which halves held (held-halves.ts in packages/crypto) spares no request. A request belongs to the act
 * that made it: what comes after it was given up on, or after a lock, is nobody's.
 */
type Halves = Map<string, Half>;
/* Requests out at once for one act. */
const AT_ONCE = 4;
/* A request that fails goes once more after this. */
const ONCE_MORE_AFTER_MS = 1000;

/*
 * `short`: something of it isn't here, whether it was left out, failed or never came: a half, or an answer about
 * somebody. That the server has no keys of them is an answer. Whatever a person does ends with that, whoever wrote the
 * record, before a check says anything of it.
 */
export type Evidence = { halves?: SignatureHalves; writers?: ServedWriter[]; short?: true };

type Signed = ReturnType<typeof recordsOf>[number];
const idsOf = (record: Signed, of: (signature: string) => boolean = () => true) =>
    signaturesOf(record).flatMap((signature) =>
        signature && of(signature) ? (halfId(signature) ?? []) : [],
    );
/* What each lattice half of these records is asked for by, once. */
export const halfIdsIn = (nodes: readonly DriveSignedNode[]) => [
    ...new Set(nodes.flatMap(recordsOf).flatMap((record) => idsOf(record))),
];
/*
 * Those a check of them needs. Beside a key change's word a record's own is for older apps, and one that isn't a
 * signature of version 2 at all is wrong, or a later app's, by its form: no half is ever kept of either.
 */
const neededOf = (record: Signed) =>
    idsOf(record.rekey ? { ...record, signature: null } : record, hasHalf);
const needed = (nodes: readonly DriveSignedNode[]) => nodes.flatMap(recordsOf).flatMap(neededOf);

/*
 * Whether whoever wrote a record, or changed its keys, still waits for an answer: not where one left out something of
 * theirs, whatever else is missing. Where nothing of the writer's is, theirs hangs on the other's: only a change of
 * keys that is good tells whether it kept what was written. An earlier version hangs on its list as well.
 */
export function unanswered(
    node: DriveSignedNode,
    look: LookEvidence,
    { record, who }: { record: 'metadata' | 'version'; who: 'writer' | 'rekeyer' },
) {
    const [version] = node.versions ?? [];
    const { signature, rekey, signer } =
        record === 'metadata'
            ? {
                  signature: node.metadataSignature,
                  rekey: node.metadataRekey,
                  signer: node.metadataSigner,
              }
            : { ...version, signature: version?.signature ?? null };
    const why = (half: string | null | undefined, person: string | null | undefined) => {
        const id = half && hasHalf(half) ? halfId(half) : null;
        return [
            ...(id && !look.halves.has(id)
                ? [look.leftOut.has(id) ? 'left out' : 'no answer']
                : []),
            ...(person && look.people.get(person.toLowerCase()) === 'no answer'
                ? ['no answer']
                : []),
        ];
    };
    const theirs = rekey ? why(rekey.signature, signer) : [];
    const own = rekey ? why(rekey.origin.signature, rekey.origin.signerId) : why(signature, signer);
    const pastKey = record === 'version' ? version?.pastKey : null;
    const list = pastKey ? why(pastKey.signature, pastKey.signerId) : [];
    const whys = [...(who === 'rekeyer' || !own.length ? theirs : own), ...list];
    return !whys.includes('left out') && whys.includes('no answer');
}

/* Whether nothing that was asked about this item is missing. It hangs on what came alone, never on what a check says. */
export const hasAllOf = (node: DriveSignedNode, look: LookEvidence) =>
    needed([node]).every((id) => look.halves.has(id)) &&
    ![...look.people.values()].includes('no answer');

export function createEvidence(api: Pick<DriveApi, 'signatureHalves' | 'writers'>) {
    const people = createRecordWriters((...asked) => api.writers(...asked));
    let session = 0;

    /* Rejects when it failed or can't be read. */
    async function request(
        workspaceId: string,
        ids: string[],
        signal?: AbortSignal,
    ): Promise<Halves> {
        const { batches, records } = await api.signatureHalves(
            workspaceId,
            ids,
            ...(signal ? [signal] : []),
        );
        const wanted = new Set(ids);
        const readable = batches.map(isHalfOver);
        return new Map(
            records.flatMap(({ id, batch, index, path }) => {
                const over = batches[batch];
                return over && readable[batch] && wanted.has(id) && isPlace(over.count, index, path)
                    ? [[id, { ...over, index, path }] as const]
                    : [];
            }),
        );
    }

    /*
     * One that is in a batch of the act's is asked for with all of that batch, unless it is in hand. A batch that came
     * without it is an answer: this act asks no more for it.
     */
    async function halvesOf(workspaceId: string, ids: string[], wait: ActWait): Promise<Halves> {
        const startedIn = session;
        const again = new Set<HalfBatch>();
        const found: Halves = new Map();
        const due = new Set<string>();
        for (const id of ids) {
            const batch = wait.batches.get(id);
            const half = batch?.halves?.get(id);
            if (half) found.set(id, half);
            if (batch?.halves) holdBatch(wait, batch);
            else if (batch) again.add(batch);
            else due.add(id);
        }
        for (const batch of again) for (const id of batch.ids) due.add(id);
        if (!due.size || wait.left <= 0) return found;
        const queue = [...due];
        const came: Halves = new Map();
        // `failed`: no more is asked. `over`: nobody waits for what comes.
        let [next, failed, over] = [0, false, false];
        const send = async () => {
            while (!over && !failed && session === startedIn && next < queue.length) {
                const some = queue.slice(next, (next += MAX_HALVES_ASKED));
                const ask = () => request(workspaceId, some, wait.signal);
                try {
                    const halves = await ask().catch(async () => {
                        await new Promise((done) => setTimeout(done, ONCE_MORE_AFTER_MS));
                        return over || failed || session !== startedIn ? null : ask();
                    });
                    if (halves && !over && session === startedIn)
                        for (const [id, half] of halves) {
                            came.set(id, half);
                            // Whoever shows it goes by what is here, whatever else is still asked for.
                            wait.look?.halves.set(id, half);
                        }
                } catch {
                    // Not one a lock called off: the act may be about other drives too, which that says nothing of.
                    if (session === startedIn) failed = true;
                }
            }
        };
        const answered = await overWithin(Promise.all(Array.from({ length: AT_ONCE }, send)), wait);
        over = true;
        // Offline or refused, twice: the rest would fare no better, and what is asked later in this act.
        if (failed) wait.left = 0;
        for (const id of ids) {
            const half = came.get(id);
            if (half) found.set(id, half);
            else if (answered && !failed) wait.look?.leftOut.add(id);
            else wait.look?.leftOut.delete(id);
        }
        if (answered && !failed)
            for (const batch of again)
                holdBatch(
                    wait,
                    batch,
                    new Map([...came].filter(([id]) => wait.batches.get(id) === batch)),
                );
        return found;
    }
    /* Notes what is about to be asked for as one batch of this act's, to be asked for as one again. */
    function together(nodes: readonly DriveSignedNode[], wait: ActWait) {
        const ids = halfIdsIn(nodes).filter((id) => !wait.batches.has(id));
        const batch: HalfBatch = { ids, halves: null };
        for (const id of ids) wait.batches.set(id, batch);
    }

    /*
     * What there is to check `nodes` with, once it is here or the wait is over. `me`: this account, whose
     * own keys the worker has; null in a family folder, whose member list brings everybody's. It has a wait of its own
     * (`moreWait`), and what is asked for the same records after it uses up the rest. Never rejects for want of an answer, only once the session it was asked in is over.
     */
    async function gather(
        workspaceId: string,
        nodes: readonly DriveSignedNode[],
        me: string | null,
        wait: ActWait,
    ): Promise<Evidence> {
        const ids = halfIdsIn(nodes);
        if (!ids.length) return {};
        const whose = me === null ? null : namedBy(namedInNodes(nodes), me);
        const { came, known } = await ask(workspaceId, ids, whose, wait);
        // Of an item somebody looks at, what came before stays until another comes.
        const halves = wait.look?.halves ?? came;
        const lacking = needed(nodes).filter((id) => !halves.has(id));
        for (const id of lacking) wait.check?.without.add(id);
        const short = lacking.length > 0 || [...(known?.values() ?? [])].includes('no answer');
        return {
            ...(halves.size ? { halves: served(halves) } : {}),
            ...writers(workspaceId, whose),
            ...(short ? { short } : {}),
        };
    }

    /* Halves and people at once, on the one wait: each counts it from where it was. */
    async function ask(workspaceId: string, ids: string[], whose: Named | null, wait: ActWait) {
        const startedIn = session;
        moreWait(wait);
        const [forHalves, forPeople] = [{ ...wait }, { ...wait }];
        const [came, known] = await Promise.all([
            halvesOf(workspaceId, ids, forHalves),
            whose?.size ? people.know(workspaceId, whose, forPeople) : undefined,
        ]);
        wait.left = Math.min(wait.left, forHalves.left, forPeople.left);
        if (session !== startedIn) throw new Error('Your account was locked.');
        return { came, known };
    }

    /*
     * What a key change goes by: the keys of whomever its records name (`named`), and the halves of the lists it may
     * seal a past key with. Every record goes along as it was signed, whatever its half says, so none of theirs is
     * asked for.
     */
    async function forKeyChange(
        workspaceId: string,
        named: readonly NamedRecord[],
        lists: readonly string[],
        me: string,
        wait: ActWait,
    ): Promise<Evidence> {
        const ids = [...new Set(lists.flatMap((signature) => halfId(signature) ?? []))];
        const whose = namedBy(named, me);
        if (!ids.length && !whose.size) return {};
        const { came } = await ask(workspaceId, ids, whose, wait);
        return {
            ...(came.size ? { halves: served(came) } : {}),
            ...writers(workspaceId, whose),
        };
    }

    /*
     * The halves of these signatures alone, for what a family folder's manager judges of what a key change replaced:
     * a page of that brings the people by itself.
     */
    async function halvesFor(
        workspaceId: string,
        signatures: readonly (string | null | undefined)[],
        wait: ActWait,
    ): Promise<Pick<Evidence, 'halves'>> {
        const ids = [...new Set(signatures.flatMap((signature) => halfId(signature) ?? []))];
        if (!ids.length) return {};
        const startedIn = session;
        moreWait(wait);
        const halves = await halvesOf(workspaceId, ids, wait);
        if (session !== startedIn) throw new Error('Your account was locked.');
        return halves.size ? { halves: served(halves) } : {};
    }

    /* The keys that are here of whom these records name, with nothing asked. */
    const known = (
        workspaceId: string,
        nodes: readonly DriveSignedNode[],
        me: string,
        look?: LookEvidence,
    ) => writers(workspaceId, namedBy(namedInNodes(nodes), me), look);
    function writers(
        workspaceId: string,
        whose: Named | null,
        look?: LookEvidence,
    ): Pick<Evidence, 'writers'> {
        const here = [...(whose?.keys() ?? [])].flatMap((id) => {
            const kept = look?.people.get(id);
            const keys = people.held(workspaceId, id) ?? (typeof kept === 'object' ? kept : null);
            const mlDsaPublicKey = keys?.served?.mlDsaPublicKey ?? null;
            return keys ? [{ id, mlDsaPublicKey, links: keys.links ?? [] }] : [];
        });
        return here.length ? { writers: here } : {};
    }

    return {
        gather,
        forKeyChange,
        together,
        halvesFor,
        known,
        clear() {
            session++;
            people.clear();
        },
    };
}

type Named = Map<string, NamedRecord[]>;
/* Everybody but this account whom a record in version 2 names, with those records. */
function namedBy(records: readonly NamedRecord[], me: string): Named {
    const by: Named = new Map();
    for (const record of records)
        for (const { id: named, longer } of record.people) {
            const id = named.toLowerCase();
            if (longer && id !== me.toLowerCase()) by.set(id, [...(by.get(id) ?? []), record]);
        }
    return by;
}
/* As the server hands them out, each batch once. */
function served(halves: Halves): SignatureHalves {
    const batches = new Map<string, { at: number; count: number; signature: string }>();
    const records = [...halves].map(([id, { count, signature, index, path }]) => {
        const key = `${count}:${signature}`;
        const batch = batches.get(key) ?? { at: batches.size, count, signature };
        batches.set(key, batch);
        return { id, batch: batch.at, index, path };
    });
    return {
        batches: [...batches.values()].map(({ count, signature }) => ({ count, signature })),
        records,
    };
}
