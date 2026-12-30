import type { DriveNode } from '@hushos/drive/client';
import { PENDING } from '@hushos/drive/trust';
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { lookedAt } from '@/lib/drive/drive';
import { isLookedAt, withLook, type LookedAt, type VersionRow } from '@/lib/trust/looked-at';

/* What this page found of an item, or of `version` of it, if somebody looked at it (lib/trust/looked-at.ts). */
export function useLook(node: LookedAt | null, version?: VersionRow) {
    const now = () => (node ? lookedAt.look(node, version) : undefined);
    return useSyncExternalStore(lookedAt.subscribe, now, () => undefined);
}

/*
 * Looks at an item for as long as it is shown here, or at `version` of it. `rest`: only once it has been here that
 * long, where the keyboard may be passing it. Null: nothing to look at, or not this account's to ask about.
 * Gives the item as it checks as then, and whether showing it still waits for that.
 */
export function useLookAt<T extends DriveNode | null>(
    node: T,
    { version, rest = 0 }: { version?: VersionRow; rest?: number } = {},
): { judged: T; waiting: boolean } {
    const asks = node !== null && isLookedAt(node, version);
    const look = useLook(asks ? node : null, version);
    // Once for what is signed, whatever else of the row a listing brings anew.
    const of = asks ? lookedAt.keyOf(node, version) : null;
    const latest = useRef({ node, version });
    useEffect(() => {
        latest.current = { node, version };
    });
    useEffect(() => {
        const { node: item, version: row } = latest.current;
        if (of === null || !item) return;
        let done = () => {};
        const begin = () => (done = lookedAt.show(item, row));
        const timer = rest ? window.setTimeout(begin, rest) : begin();
        return () => {
            if (typeof timer === 'number') window.clearTimeout(timer);
            done();
        };
    }, [of, rest]);
    const found = look?.found;
    const judged = useMemo(() => {
        if (!node || version) return node;
        const integrity = withLook(node.integrity, found);
        return integrity === node.integrity ? node : { ...node, integrity };
    }, [node, version, found]);
    const open = version
        ? version.waits === true
        : node?.integrity === PENDING || Boolean(node?.integrity && node.integrity.waits);
    return {
        judged,
        waiting: asks && open && (!look || look.is === 'over' || look.is === 'asked'),
    };
}
