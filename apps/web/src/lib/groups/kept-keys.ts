import type { GroupWriter } from '@hushos/crypto';
import type { DriveApi, RecordWriters } from '@hushos/drive/api';
import type { NamedRecord } from '@hushos/drive/named-records';
import { MAX_WRITER_RECORDS } from '@hushos/drive/protocol';

/*
 * The keys of people a family folder's records name and the family's own
 * route has none of: a member whose account is gone, of whom the server kept
 * some, and anybody who isn't a member, such as a guest. Asked for by the records on
 * screen or in the act, for each person once, and handed to the worker as a
 * member's are (groupWriters), which holds them to the member list and to
 * this person's pin.
 *
 * A request that fails, or an answer that leaves out somebody asked about, is
 * no answer about them. A listing then says that it couldn't check, and a
 * later one asks again. `signs`: something is signed by the check, which goes
 * on for a record in version 1 as without any of this (VerdictInput), so
 * people are asked about for one in version 2 alone.
 */
const KEPT_FOR_MS = 10 * 60_000;
/* So that rows drawn again meanwhile don't each ask. */
const UNLOADED_FOR_MS = 10_000;
type Keys = Required<Pick<GroupWriter, 'served' | 'links'>>;
type Answer = { keys: Keys | null; answered: boolean };

export function createKeptKeys(ask: DriveApi['writers']) {
    /* By workspace and person. `at` is null while the request is on its way. */
    const held = new Map<string, { at: number | null; answer: Promise<Answer> }>();

    async function answersFor(workspaceId: string, wanted: Map<string, NamedRecord>) {
        const answers = new Map<string, Answer>();
        let records = [...new Set(wanted.values())];
        while (records.length) {
            const batch = records.slice(0, MAX_WRITER_RECORDS);
            const ids = (kind: NamedRecord['kind']) =>
                batch.flatMap((record) => (record.kind === kind ? [record.id] : []));
            const reply = await ask(workspaceId, {
                nodeIds: ids('node'),
                versionIds: ids('version'),
            }).catch(() => null);
            for (const person of reply?.people ?? [])
                answers.set(person.id.toLowerCase(), { keys: keysOf(person), answered: true });
            // One refused is the last: the rest are asked about at the next look too.
            for (const [id, record] of wanted)
                if (!answers.has(id) && (!reply || batch.includes(record)))
                    answers.set(id, { keys: null, answered: reply !== null });
            // Whoever an earlier answer had is asked about no more.
            records = [
                ...new Set([...wanted].flatMap(([id, at]) => (answers.has(id) ? [] : [at]))),
            ];
        }
        return answers;
    }

    async function add(
        writers: GroupWriter[],
        workspaceId: string,
        records: NamedRecord[],
        { me, signs }: { me: string; signs: boolean },
    ): Promise<GroupWriter[]> {
        const byId = new Map(writers.map((writer) => [writer.userId.toLowerCase(), writer]));
        const wanted = new Map<string, NamedRecord>();
        for (const record of records)
            for (const { id: named, longer } of record.people) {
                const id = named.toLowerCase();
                const writer = byId.get(id);
                // Also of somebody nothing is known of here: whom this person has a pin of is nothing to tell the server.
                const asks = writer?.gone ? longer || !signs : longer && !writer?.served;
                if (id !== me.toLowerCase() && asks && !wanted.has(id)) wanted.set(id, record);
            }
        const at = (id: string) => `${workspaceId}:${id}`;
        const due = new Map<string, NamedRecord>();
        for (const [id, record] of wanted) {
            const kept = held.get(at(id));
            if (!kept) due.set(id, record);
            else if (kept.at !== null) {
                const { keys, answered } = await kept.answer;
                // A pass over the whole folder signs by it at every page: whoever is left out is left out for all of it.
                const lasts = keys || (signs && answered) ? KEPT_FOR_MS : UNLOADED_FOR_MS;
                if (Date.now() - kept.at >= lasts) due.set(id, record);
            }
        }
        if (due.size) {
            const request = answersFor(workspaceId, due);
            for (const id of due.keys()) {
                const kept = {
                    at: null as number | null,
                    answer: request.then((answers) => {
                        kept.at = Date.now();
                        return answers.get(id)!;
                    }),
                };
                held.set(at(id), kept);
            }
        }
        const found = new Map<string, Answer>();
        for (const id of wanted.keys()) found.set(id, await held.get(at(id))!.answer);
        return writers.map((writer) => {
            const answer = found.get(writer.userId.toLowerCase());
            if (!answer) return writer;
            if (answer.keys) return { ...writer, ...answer.keys };
            // Theirs may still come, so nothing is found out by their being gone.
            return writer.gone && !signs ? { ...writer, gone: false } : writer;
        });
    }
    return { add, clear: () => held.clear() };
}

function keysOf({ links, ...person }: RecordWriters['people'][number]): Keys | null {
    const { mlDsaPublicKey, kemPublicKey, keysSignature } = person;
    if (!mlDsaPublicKey || !kemPublicKey) return null;
    return {
        served: {
            keyVersion: person.keyVersion,
            encryptionPublicKey: person.encryptionPublicKey,
            signingPublicKey: person.signingPublicKey,
            mlDsaPublicKey,
            kemPublicKey,
            ...(keysSignature ? { keysSignature } : {}),
        },
        links,
    };
}
