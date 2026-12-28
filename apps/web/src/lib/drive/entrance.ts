import type { DriveNode } from '@hushos/drive/client';
import { useEffect, useMemo, useState } from 'react';
import { handedOver, isPendingRow, pendingTarget } from '@/lib/drive/pending-rows';

/*
 * Which rows of a list enter (styles.css [data-reveal]: they fade in from transparent): each that
 * arrives in a list already on screen, until a second passes without another. A list that opens is
 * there at once, whole: neither its first rows enter, nor those that come while it is still
 * opening, nor any drawn anew by another view or by scrolling. The server's row for one drawn
 * pending (a folder made, a file uploaded here) is no arrival either: it takes that row's place as
 * it is (`handedOver`).
 *
 * Decided as the rows change and kept: a row drawn without entering never starts to enter while
 * it is on screen, whatever else changes meanwhile (a transfer cleared, time passing).
 */
type Entrance = {
    rows: readonly DriveNode[] | null;
    pending: readonly DriveNode[];
    /* What `rows` and `pending` hold (keysOf): lists built anew with the same rows change nothing. */
    key: string | null;
    pendingKey: string;
    list: string;
    opening: boolean;
    arrived: ReadonlySet<string>;
};

const NONE: ReadonlySet<string> = new Set();

/*
 * `rows`: the list's own rows, null until it is listed; `pending`: the pending rows drawn among
 * them (usePendingRows); `opening`: more of what it holds is still on its way; `list`: which list
 * it is, where one page shows several (Recent by a tag, or longer), a change of which opens it anew.
 */
export function useEntrance(
    rows: readonly DriveNode[] | null,
    pending: readonly DriveNode[],
    opening: boolean,
    list = '',
) {
    // Worked out again only when a list is: a render for the pointer alone walks no rows.
    const key = useMemo(() => rows && keyOf(rows), [rows]);
    const pendingKey = useMemo(() => pendingKeyOf(pending), [pending]);
    const [entrance, setEntrance] = useState<Entrance>({
        rows,
        pending,
        key,
        pendingKey,
        list,
        opening,
        arrived: NONE,
    });
    if (
        rows &&
        (entrance.key !== key ||
            entrance.pendingKey !== pendingKey ||
            entrance.list !== list ||
            entrance.opening !== opening)
    ) {
        // What the list showed before says whether these arrive: rows that come with the very
        // change that ends its opening are still part of it.
        const known =
            entrance.rows && !entrance.opening && entrance.list === list
                ? new Set(entrance.rows.map((row) => row.id))
                : null;
        const fresh = known ? rows.filter((row) => !known.has(row.id)) : [];
        const drawn = new Set(pending.map((row) => row.id));
        // Recent can show an upload's file before the top folder's listing does, while its
        // pending row is still drawn: one whose node is known stands for it all the same.
        const took = handedOver(
            entrance.pending.filter((row) => !drawn.has(row.id)),
            fresh.filter((row) => !isPendingRow(row.id)),
            pending,
        );
        const arrivals = fresh.filter((row) => !took.has(row.id)).map((row) => row.id);
        setEntrance({
            rows,
            pending,
            key,
            pendingKey,
            list,
            opening,
            // Another list starts with nothing on its way in.
            arrived:
                entrance.list !== list
                    ? NONE
                    : arrivals.length
                      ? new Set([...entrance.arrived, ...arrivals])
                      : entrance.arrived,
        });
    }
    useEffect(() => {
        if (entrance.arrived.size === 0) return;
        const timer = window.setTimeout(
            () => setEntrance((current) => ({ ...current, arrived: NONE })),
            1_000,
        );
        return () => window.clearTimeout(timer);
    }, [entrance.arrived]);
    return (id: string) => entrance.arrived.has(id);
}

/* The rows a list holds. */
function keyOf(rows: readonly DriveNode[]) {
    return rows.map((row) => row.id).join('\n');
}
/*
 * The pending rows drawn, each with what it is matched by: its name (an upload renamed by Keep
 * both keeps its id) and the node it is for, where that is known.
 */
function pendingKeyOf(rows: readonly DriveNode[]) {
    return rows.map((row) => `${row.id}>${pendingTarget(row) ?? ''}>${row.name}`).join('\n');
}
