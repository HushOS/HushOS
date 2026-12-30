import type { GroupWriter } from '@hushos/crypto';
import type { ActWait } from '@hushos/drive/act-wait';
import type { DriveApi } from '@hushos/drive/api';
import type { NamedRecord } from '@hushos/drive/named-records';
import { createRecordWriters } from '@hushos/drive/record-writers';

/*
 * The keys of people a family folder's records name and the family's own
 * route has none of: a member whose account is gone, of whom the server kept
 * some, and anybody who isn't a member, such as a guest. Asked for by the records on
 * screen or in the act (record-writers.ts in packages/drive), and handed to the worker as a
 * member's are (groupWriters), which holds them to the member list and to
 * this person's pin.
 *
 * Where there are none the worker is told whether nothing is kept of them, or no answer came: a listing then says that
 * it couldn't check, and a later one asks again. `signs`: something is signed by the
 * check, which goes on for a record in version 1 as without any of this
 * (VerdictInput), so people are asked about for one in version 2 alone. `wait`: that is asked for by a person, and
 * waits no longer than this lasts. `unanswered`: whom records in version 2 name of whose keys no answer came, also
 * where nothing is known of them here.
 */
/* Whom these name in version 2, in lower case. */
export const longerNamed = (records: readonly NamedRecord[]) => [
    ...new Set(
        records.flatMap(({ people }) =>
            people.flatMap(({ id, longer }) => (longer ? [id.toLowerCase()] : [])),
        ),
    ),
];

export function createKeptKeys(ask: DriveApi['writers']) {
    const people = createRecordWriters(ask);

    async function add(
        writers: GroupWriter[],
        workspaceId: string,
        records: NamedRecord[],
        { me, signs, wait }: { me: string; signs: boolean; wait?: ActWait },
    ): Promise<{ writers: GroupWriter[]; unanswered: string[] }> {
        const byId = new Map(writers.map((writer) => [writer.userId.toLowerCase(), writer]));
        const wanted = new Map<string, NamedRecord[]>();
        for (const record of records)
            for (const { id: named, longer } of record.people) {
                const id = named.toLowerCase();
                const writer = byId.get(id);
                // Also of somebody nothing is known of here: whom this person has a pin of is nothing to tell the server.
                const asks = writer?.gone ? longer || !signs : longer && !writer?.served;
                if (id === me.toLowerCase() || !asks) continue;
                const theirs = wanted.get(id);
                if (theirs) theirs.push(record);
                else wanted.set(id, [record]);
            }
        const known = await people.know(workspaceId, wanted, wait);
        return {
            writers: writers.map((writer) => {
                const keys = known.get(writer.userId.toLowerCase());
                if (!keys) return writer;
                return typeof keys === 'string'
                    ? { ...writer, kept: keys }
                    : { ...writer, ...keys };
            }),
            unanswered: longerNamed(records).filter((id) => known.get(id) === 'no answer'),
        };
    }
    return { add, clear: people.clear };
}
