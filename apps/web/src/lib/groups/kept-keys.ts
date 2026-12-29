import { readableLinks } from '@hushos/crypto/identity-links';
import { SIZES } from '@hushos/crypto/sizes';
import type { GroupWriter } from '@hushos/crypto';
import type { DriveApi, RecordWriters } from '@hushos/drive/api';
import type { NamedRecord } from '@hushos/drive/named-records';
import { MAX_WRITER_RECORDS } from '@hushos/drive/protocol';

/*
 * The keys of people a family folder's records name and the family's own
 * route has none of: a member whose account is gone, of whom the server kept
 * some, and anybody who isn't a member, such as a guest. Asked for by the records on
 * screen or in the act, for each person by one of theirs, and handed to the worker as a
 * member's are (groupWriters), which holds them to the member list and to
 * this person's pin.
 *
 * The server answers by what the records name as it looks. An answer that
 * leaves out somebody one of them named here says that nothing is kept of them,
 * for the records it was asked with: any other of theirs is asked about too, 64
 * at a time, since one may have been changed meanwhile. A request that fails, or
 * whose answer can't be read, is no answer: a listing then says that it couldn't
 * check, and a later one asks again. `signs`: something is signed by the
 * check, which goes on for a record in version 1 as without any of this
 * (VerdictInput), so people are asked about for one in version 2 alone.
 */
const KEPT_FOR_MS = 10 * 60_000;
/* So that rows drawn again meanwhile don't each ask. */
const UNLOADED_FOR_MS = 10_000;
type Keys = Required<Pick<GroupWriter, 'served' | 'links'>>;
type Records = Map<string, NamedRecord>;
/* What is known of one person in one folder. */
type Held = {
    /* `keys` null: there are none to check with. */
    answer: { at: number; keys: Keys | null } | null;
    failedAt: number | null;
    /* The records of theirs that were asked with, without a word of them. */
    leftOut: Map<string, number>;
    asking: Promise<void> | null;
};
const within = (at: number | null | undefined, lasts: number) =>
    at !== null && at !== undefined && Date.now() - at < lasts;
/* Which of these records there is still something to ask with. */
function toAsk(held: Held, records: Records): Records {
    if (within(held.answer?.at, KEPT_FOR_MS) || within(held.failedAt, UNLOADED_FOR_MS))
        return new Map();
    return new Map([...records].filter(([id]) => !within(held.leftOut.get(id), KEPT_FOR_MS)));
}

export function createKeptKeys(ask: DriveApi['writers']) {
    /* By workspace and person. */
    let people = new Map<string, Held>();

    async function question(
        workspaceId: string,
        due: Map<string, { held: Held; records: Records }>,
    ) {
        for (const { held, records } of due.values()) {
            [held.answer, held.failedAt] = [null, null];
            for (const id of records.keys()) held.leftOut.delete(id);
        }
        for (;;) {
            const left = [...due.values()]
                .map(({ held, records }) => ({ held, records, rest: toAsk(held, records) }))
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
            let brought: Map<string, Keys | null>;
            try {
                const records = { nodeIds: ids('node'), versionIds: ids('version') };
                const answer = await ask(workspaceId, records);
                brought = new Map(
                    answer.people.map((each) => [each.id.toLowerCase(), keysOf(each)]),
                );
            } catch {
                // Failed, refused, or not to be read. It is the last: the rest are asked about at the next look too.
                for (const { held } of left) held.failedAt = Date.now();
                return;
            }
            const at = Date.now();
            for (const [id, { held, records }] of due) {
                const keys = brought.get(id);
                if (keys !== undefined) held.answer = { at, keys };
                else for (const id of batch.keys()) if (records.has(id)) held.leftOut.set(id, at);
            }
        }
    }

    async function add(
        writers: GroupWriter[],
        workspaceId: string,
        records: NamedRecord[],
        { me, signs }: { me: string; signs: boolean },
    ): Promise<GroupWriter[]> {
        const byId = new Map(writers.map((writer) => [writer.userId.toLowerCase(), writer]));
        const wanted = new Map<string, { held: Held; records: Records }>();
        for (const record of records)
            for (const { id: named, longer } of record.people) {
                const id = named.toLowerCase();
                const writer = byId.get(id);
                // Also of somebody nothing is known of here: whom this person has a pin of is nothing to tell the server.
                const asks = writer?.gone ? longer || !signs : longer && !writer?.served;
                if (id === me.toLowerCase() || !asks) continue;
                const at = `${workspaceId}:${id}`;
                const held = people.get(at) ?? {
                    answer: null,
                    failedAt: null,
                    leftOut: new Map(),
                    asking: null,
                };
                people.set(at, held);
                const theirs = wanted.get(id) ?? { held, records: new Map() };
                theirs.records.set(`${record.kind}:${record.id}`, record);
                wanted.set(id, theirs);
            }
        for (;;) {
            const due = new Map(
                [...wanted].flatMap(([id, { held, records }]) => {
                    const rest = toAsk(held, records);
                    return rest.size ? [[id, { held, records: rest }] as const] : [];
                }),
            );
            if (!due.size) break;
            const asked = [...due.values()].flatMap(({ held }) => held.asking ?? []);
            if (!asked.length) {
                const asking = question(workspaceId, due).finally(() => {
                    for (const { held } of due.values()) held.asking = null;
                });
                for (const { held } of due.values()) held.asking = asking;
                asked.push(asking);
            }
            await Promise.all(asked);
        }
        return writers.map((writer) => {
            const theirs = wanted.get(writer.userId.toLowerCase());
            if (!theirs) return writer;
            const { answer, leftOut } = theirs.held;
            if (answer?.keys) return { ...writer, ...answer.keys };
            const nothing = answer || [...theirs.records.keys()].every((id) => leftOut.has(id));
            return { ...writer, kept: nothing ? 'nothing' : 'no answer' };
        });
    }
    return { add, clear: () => void (people = new Map()) };
}

/* A key as text, of the length its kind has. */
const isKey = (value: unknown, { publicKey }: { publicKey: number }) =>
    typeof value === 'string' &&
    value.length === Math.ceil((publicKey * 4) / 3) &&
    /^[\w-]+$/.test(value);
/* Null for somebody whose keys never signed for both halves. Throws where it isn't what the server answers. */
function keysOf({ links, ...person }: RecordWriters['people'][number]): Keys | null {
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
