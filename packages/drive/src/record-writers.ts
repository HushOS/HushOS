import type { GroupWriter } from '@hushos/crypto';
import { readableLinks } from '@hushos/crypto/identity-links';
import { SIZES } from '@hushos/crypto/sizes';
import { LONGEST_WAIT_MS, overWithin, type ActWait } from './act-wait';
import type { DriveApi, RecordWriters } from './api';
import type { NamedRecord } from './named-records';
import { MAX_WRITER_RECORDS } from './protocol';

/*
 * The public keys of people whom records name, asked of the server by those records and for each person by one of
 * theirs: what it is asked never says whom this device knows. It is believed in nothing about them. What the keys are
 * held to is the caller's: a family's member list (the web app's kept-keys.ts), or this person's own pins (client.ts).
 *
 * The server answers by what the records name as it looks. An answer that leaves out somebody one of them named here
 * says that it has nothing of them, for the records it was asked with: any other of theirs is asked about too, 64 at a
 * time, since one may have been changed meanwhile. A request that fails, or whose answer can't be read, is no answer,
 * and a later look asks again.
 */
const KEPT_FOR_MS = 10 * 60_000;
/* So that rows drawn again meanwhile don't each ask. */
const UNLOADED_FOR_MS = 10_000;
export type WriterKeys = Required<Pick<GroupWriter, 'served' | 'links'>>;
/* `nothing`: the server has none of them. `no answer`: some may come yet. */
export type KnownKeys = WriterKeys | 'nothing' | 'no answer';
type Records = Map<string, NamedRecord>;
/* What is known of one person in one drive. */
type Held = {
    /* `keys` null: there are none to check with. `asked`: which question it answers, the later the higher. */
    answer: { at: number; keys: WriterKeys | null; asked: number } | null;
    failedAt: number | null;
    /* The records of theirs that were asked with, without a word of them. */
    leftOut: Map<string, number>;
    asking: Asking | null;
};
type Asking = { at: number; done: Promise<void> };
const within = (at: number | null | undefined, lasts: number) =>
    at !== null && at !== undefined && Date.now() - at < lasts;
/*
 * Which of these records there is still something to ask with. For something a person does (`wait`), that is also what
 * was asked about before it without a word of them.
 */
function toAsk(held: Held, records: Records, wait?: ActWait): Records {
    const stands = (at: number | null | undefined, lasts: number) =>
        within(at, lasts) && !(wait && at! < wait.at);
    if (within(held.answer?.at, KEPT_FOR_MS) || stands(held.failedAt, UNLOADED_FOR_MS))
        return new Map();
    // An act of thousands of files may take longer than that, and would ask again by each of them.
    const said = (at: number | undefined) =>
        stands(at, KEPT_FOR_MS) || (wait !== undefined && at !== undefined && at >= wait.at);
    return new Map([...records].filter(([id]) => !said(held.leftOut.get(id))));
}

export function createRecordWriters(ask: DriveApi['writers']) {
    /* By workspace and person. */
    let people = new Map<string, Held>();
    let questions = 0;
    const at = (workspaceId: string, id: string) => `${workspaceId}:${id}`;

    async function question(
        workspaceId: string,
        due: Map<string, { held: Held; records: Records }>,
        /* Whether this still is what is asked about somebody: not after a lock, nor once the act that asked gave up. */
        stands: (held: Held) => boolean,
        asked: number,
        wait?: ActWait,
    ) {
        for (const { held, records } of due.values()) {
            [held.answer, held.failedAt] = [null, null];
            for (const id of records.keys()) held.leftOut.delete(id);
        }
        for (;;) {
            const left = [...due.values()]
                .filter(({ held }) => stands(held))
                .map(({ held, records }) => ({ held, records, rest: toAsk(held, records, wait) }))
                .filter(({ rest }) => rest.size);
            if (!left.length) return;
            // Everybody by one record of theirs first, which is mostly all it takes.
            const first = left.filter(({ records, rest }) => rest.size === records.size);
            const next = new Map(
                first.length
                    ? first.map(({ rest }) => [...rest][0]!)
                    : left.flatMap(({ rest }) => [...rest]),
            );
            const batch = new Map([...next].slice(0, MAX_WRITER_RECORDS));
            const ids = (kind: NamedRecord['kind']) =>
                [...batch.values()].flatMap((record) => (record.kind === kind ? [record.id] : []));
            let brought: Map<string, WriterKeys | null>;
            try {
                const records = { nodeIds: ids('node'), versionIds: ids('version') };
                const answer = await ask(
                    workspaceId,
                    records,
                    ...(wait?.signal ? [wait.signal] : []),
                );
                brought = new Map(
                    answer.people.map((each) => [each.id.toLowerCase(), keysOf(each)]),
                );
            } catch {
                // Called off: whoever else waits for them asks for itself.
                if (wait?.signal?.aborted) return;
                // Failed, refused, or not to be read. It is the last: the rest are asked about at the next look too.
                for (const { held } of left) if (stands(held)) held.failedAt = Date.now();
                return;
            }
            const now = Date.now();
            for (const [id, { held, records }] of due) {
                const keys = brought.get(id);
                // Also of one given up on, but never in the place of what was asked after it.
                if (keys !== undefined) {
                    if (!held.answer || held.answer.asked <= asked)
                        held.answer = { at: now, keys, asked };
                } else if (stands(held))
                    for (const id of batch.keys()) if (records.has(id)) held.leftOut.set(id, now);
            }
        }
    }

    /*
     * What there is of each person of `wanted` (ids in lower case) by these records of theirs, asked for where it
     * isn't here. With `wait` no longer than that lasts: whoever nothing came of by then is `no answer`.
     */
    async function know(
        workspaceId: string,
        wanted: ReadonlyMap<string, readonly NamedRecord[]>,
        wait?: ActWait,
    ): Promise<Map<string, KnownKeys>> {
        const mine = people;
        const theirs = [...wanted].map(([id, records]) => {
            const held = people.get(at(workspaceId, id)) ?? {
                answer: null,
                failedAt: null,
                leftOut: new Map(),
                asking: null,
            };
            people.set(at(workspaceId, id), held);
            const byId = new Map(records.map((record) => [`${record.kind}:${record.id}`, record]));
            return [id, { held, records: byId }] as const;
        });
        for (;;) {
            const due = new Map(
                theirs.flatMap(([id, { held, records }]) => {
                    const rest = toAsk(held, records, wait);
                    return rest.size ? [[id, { held, records: rest }] as const] : [];
                }),
            );
            if (!due.size || people !== mine || (wait && wait.left <= 0)) break;
            // One that hangs isn't waited for by what a person does later: that one asks by itself.
            const asked = [...due.values()].flatMap(({ held: { asking } }) =>
                asking && !(wait && !within(asking.at, LONGEST_WAIT_MS)) ? asking.done : [],
            );
            if (!asked.length) {
                const number = ++questions;
                const asking: Asking = { at: Date.now(), done: Promise.resolve() };
                for (const { held } of due.values()) held.asking = asking;
                const stands = (held: Held) => people === mine && held.asking === asking;
                asking.done = question(workspaceId, due, stands, number, wait).finally(() => {
                    for (const { held } of due.values())
                        if (held.asking === asking) held.asking = null;
                });
                asked.push(asking.done);
            }
            const answers = Promise.all(asked);
            if (!wait) await answers;
            // The next thing a person does asks for itself: what this one gave up on may never come. One that was
            // called off ends by itself, and may have waited for what somebody else asked.
            else if (!(await overWithin(answers, wait)) && !wait.signal?.aborted)
                for (const { held } of due.values()) held.asking = null;
        }
        return new Map(
            theirs.map(([id, { held, records }]): [string, KnownKeys] => {
                const { answer, leftOut } = held;
                const nothing = answer || [...records.keys()].every((each) => leftOut.has(each));
                const now = answer?.keys ?? (nothing ? 'nothing' : 'no answer');
                // An item somebody looked at is judged by what came for it, also once it is no longer held here.
                const kept = now === 'no answer' ? (wait?.look?.people.get(id) ?? now) : now;
                wait?.look?.people.set(id, kept);
                if (kept === 'no answer') wait?.check?.without.add(id);
                return [id, kept];
            }),
        );
    }
    /* The keys that are here of one person, with nothing asked. */
    const held = (workspaceId: string, id: string) =>
        people.get(at(workspaceId, id))?.answer?.keys ?? null;
    return { know, held, clear: () => void (people = new Map()) };
}

/* A key as text, of the length its kind has. */
const isKey = (value: unknown, { publicKey }: { publicKey: number }) =>
    typeof value === 'string' &&
    value.length === Math.ceil((publicKey * 4) / 3) &&
    /^[\w-]+$/.test(value);
/* Null for somebody whose keys never signed for both halves. Throws where it isn't what the server answers. */
function keysOf({ links, ...person }: RecordWriters['people'][number]): WriterKeys | null {
    const { keyVersion, encryptionPublicKey, signingPublicKey } = person;
    const { mlDsaPublicKey, kemPublicKey, keysSignature, identityVersion } = person;
    const [mlDsa, mlKem] =
        identityVersion === 3
            ? [SIZES.mlDsa[87], SIZES.mlKem[1024]]
            : [SIZES.mlDsa[65], SIZES.mlKem[768]];
    const none = mlDsaPublicKey === null && kemPublicKey === null;
    if (
        !Number.isSafeInteger(keyVersion) ||
        !readableLinks(links) ||
        // An X25519 key is as long as an Ed25519 one.
        ![encryptionPublicKey, signingPublicKey].every((key) => isKey(key, SIZES.ed25519)) ||
        !(none || (isKey(mlDsaPublicKey, mlDsa) && isKey(kemPublicKey, mlKem))) ||
        !(keysSignature === null || (typeof keysSignature === 'string' && keysSignature !== ''))
    )
        throw new Error('This is no answer about somebody’s keys.');
    if (mlDsaPublicKey === null || kemPublicKey === null) return null;
    return {
        served: {
            keyVersion,
            encryptionPublicKey,
            signingPublicKey,
            mlDsaPublicKey,
            kemPublicKey,
            ...(keysSignature ? { keysSignature } : {}),
        },
        links,
    };
}
