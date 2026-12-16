import type { DriveNode } from '@hushos/drive/client';
import { useEffect, useMemo, useState } from 'react';
import { handedOver, isPendingRow, pendingTarget } from '@/lib/drive/pending-rows';

/*
 * Which rows of a folder's list enter (styles.css [data-reveal]: they fade in from transparent):
 * all of them as the folder shows and as the view changes, and each arrival, but never a row
 * scrolling draws that was there all along: for a second after an opening, and for each arrival
 * until a second passes without another. The server's row for one drawn pending (a folder made,
 * a file uploaded here) is no arrival: it takes that row's place as it is (`handedOver`).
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
    view: string;
    all: boolean;
    arrived: ReadonlySet<string>;
    /* Rows that took a pending row's place during this entrance: they don't enter with the rest. */
    calm: ReadonlySet<string>;
};

const NONE: ReadonlySet<string> = new Set();

/*
 * `rows`: the folder's own rows, null until it is listed; `pending`: the pending rows drawn among
 * them (usePendingRows); `view`: list or grid, whose change draws every row anew.
 */
export function useEntrance(
    rows: readonly DriveNode[] | null,
    pending: readonly DriveNode[],
    view: string,
) {
    // Worked out again only when a list is: a render for the pointer alone walks no rows.
    const key = useMemo(() => rows && keyOf(rows), [rows]);
    const pendingKey = useMemo(() => pendingKeyOf(pending), [pending]);
    const [entrance, setEntrance] = useState<Entrance>({
        rows: null,
        pending,
        key: null,
        pendingKey,
        view,
        all: false,
        arrived: NONE,
        calm: NONE,
    });
    if (
        rows &&
        (entrance.key !== key || entrance.pendingKey !== pendingKey || entrance.view !== view)
    ) {
        const known = entrance.rows && new Set(entrance.rows.map((row) => row.id));
        const anew = known === null || entrance.view !== view;
        const fresh = known ? rows.filter((row) => !known.has(row.id)) : [];
        const drawn = new Set(pending.map((row) => row.id));
        const took = handedOver(
            entrance.pending.filter((row) => !drawn.has(row.id)),
            fresh,
        );
        const arrivals = fresh.filter((row) => !took.has(row.id)).map((row) => row.id);
        const all = anew || entrance.all;
        setEntrance({
            rows,
            pending,
            key,
            pendingKey,
            view,
            all,
            arrived: arrivals.length
                ? new Set([...entrance.arrived, ...arrivals])
                : entrance.arrived,
            // Read only while every row enters, and kept only then. With the view every row is
            // drawn anew, so every one enters.
            calm:
                all && !anew
                    ? took.size
                        ? new Set([...entrance.calm, ...took])
                        : entrance.calm
                    : NONE,
        });
    }
    useEffect(() => {
        if (!entrance.all && entrance.arrived.size === 0) return;
        const timer = window.setTimeout(
            () =>
                // `calm` is read only while `all` holds: let go together, no row starts to enter.
                setEntrance((current) => ({ ...current, all: false, arrived: NONE, calm: NONE })),
            1_000,
        );
        return () => window.clearTimeout(timer);
    }, [entrance.all, entrance.arrived]);
    return (id: string) => entrance.arrived.has(id) || (entrance.all && !entrance.calm.has(id));
}

/*
 * For a list whose every row enters as it is first drawn (Home): the rows that took a pending
 * row's place as they came (`handedOver`), which are drawn without entering. Decided in the change
 * that brought each, and kept while it is listed, so it never starts to enter on screen.
 */
export function useHandedOver(rows: readonly DriveNode[], pending: readonly DriveNode[]) {
    // By what they hold, not by identity: a list built anew with the same rows changes nothing.
    const key = useMemo(() => keyOf(rows), [rows]);
    const pendingKey = useMemo(() => pendingKeyOf(pending), [pending]);
    const [state, setState] = useState({ rows, pending, key, pendingKey, calm: NONE });
    if (state.key !== key || state.pendingKey !== pendingKey) {
        const known = new Set(state.rows.map((row) => row.id));
        const drawn = new Set(pending.map((row) => row.id));
        // Recent can show an upload's file before the top folder's listing does, while its
        // pending row is still drawn: one whose node is known stands for it all the same.
        const took = handedOver(
            state.pending.filter((row) => !drawn.has(row.id)),
            rows.filter((row) => !known.has(row.id) && !isPendingRow(row.id)),
            pending,
        );
        const listed = new Set(rows.map((row) => row.id));
        const kept = [...state.calm].filter((id) => listed.has(id));
        setState({
            rows,
            pending,
            key,
            pendingKey,
            calm:
                took.size || kept.length !== state.calm.size
                    ? new Set([...kept, ...took])
                    : state.calm,
        });
    }
    return state.calm;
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
