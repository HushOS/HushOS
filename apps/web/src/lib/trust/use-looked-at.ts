import type { DriveNode } from '@hushos/drive/client';
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { lookedAt } from '@/lib/drive/drive';
import {
    isLookedAt,
    shownAs,
    versionChecks,
    waitsStill,
    type Judged,
    type Look,
    type LookedAt,
    type VersionRow,
} from '@/lib/trust/looked-at';

/* What this page found of an item, or of `version` of it, if somebody looked at it (lib/trust/looked-at.ts). */
export function useLook(node: LookedAt | null, version?: VersionRow) {
    const now = () => (node ? lookedAt.look(node, version) : undefined);
    return useSyncExternalStore(lookedAt.subscribe, now, () => undefined);
}

/*
 * Looks at an item for as long as it is shown here, or at `version` of it. `rest`: only once it has been here that
 * long, where the keyboard may be passing it. Null: nothing to look at, or not this account's to ask about.
 * Gives the item as it checks as then, and whether showing it still waits for that. Each opening waits for itself: one
 * that was closed leaves nothing here that the next would go by.
 */
export function useLookAt<T extends DriveNode | null>(
    node: T,
    { version, rest = 0 }: { version?: VersionRow; rest?: number } = {},
): { judged: T extends null ? T : Judged<T>; waiting: boolean } {
    const asks = node !== null && isLookedAt(node, version);
    const look = useLook(asks ? node : null, version);
    // Once for what is signed, whatever else of the row a listing brings anew.
    const of = asks ? lookedAt.keyOf(node, version) : null;
    // What this is looking at, from when it began until it stops. Before that it waits, for no longer than until it is drawn.
    const [begun, setBegun] = useState<string | null>(null);
    const latest = useRef({ node, version });
    useLayoutEffect(() => {
        latest.current = { node, version };
    });
    useLayoutEffect(() => {
        const { node: item, version: row } = latest.current;
        if (of === null || !item) return;
        let done = () => {};
        const begin = () => {
            done = lookedAt.show(item, row);
            setBegun(of);
        };
        const timer = rest ? window.setTimeout(begin, rest) : undefined;
        if (!rest) begin();
        return () => {
            window.clearTimeout(timer);
            done();
            setBegun(null);
        };
    }, [of, rest]);
    return useMemo(() => {
        const { checks, own, waiting } = nowOf(node, version, look);
        return {
            judged: (!node || version || checks === own
                ? node
                : { ...node, integrity: checks }) as T extends null ? T : Judged<T>,
            waiting: asks && (begun === of ? waiting : waitsStill(own)),
        };
    }, [node, version, look, asks, begun, of]);
}
function nowOf(node: DriveNode | null, version?: VersionRow, look?: Look) {
    const own = version ? versionChecks(version) : (node?.integrity ?? null);
    const row = { integrity: own, currentVersion: version ?? node?.currentVersion };
    return { own, ...shownAs(row, look, Date.now()) };
}
