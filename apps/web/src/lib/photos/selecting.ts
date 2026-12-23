import type { DriveNode } from '@hushos/drive/client';
import { useMemo, useState } from 'react';
import {
    beginAt,
    NOTHING_PICKED,
    rangeTo,
    setAll,
    toggle,
    type RangeSelection,
} from '@/lib/drive/range-selection';
import type { Photos } from '@/lib/photos/timeline';

/* Each photo's row looked up once: a drag asks for those of all that is selected at every photo it passes. */
function settledOnce(photos: Photos): Photos['settled'] {
    const held: (DriveNode | null)[] = [];
    return (photo) => (held[photo] ??= photos.settled(photo));
}
/* What of the picked can be acted on, newest first: still in the timeline, its own row open and settled. */
function chosenOf(
    photos: Photos,
    picked: ReadonlySet<string>,
    settled: Photos['settled'],
): DriveNode[] {
    const chosen: DriveNode[] = [];
    if (!picked.size) return chosen;
    for (let photo = 0; photo < photos.count; photo++) {
        const id = photos.idAt(photo);
        const node = picked.has(id) ? settled(photo) : null;
        // By its id too: the tables change in place, and the order for it comes a moment later.
        if (node?.id === id) chosen.push(node);
    }
    return chosen;
}

const idsBetween = (photos: Photos, from: number, to: number) =>
    Array.from({ length: to - from }, (_, at) => photos.idAt(from + at));

/*
 * What is selected on the Photos page (docs/photos-design.md 4.4). A photo counts, wears its check and is
 * acted on only as `nodes` has it: one that is gone, or not the server's word yet, is none of the three.
 * `scope`: whose photos these are; another's begin with nothing selected.
 */
export function usePhotoSelection(photos: Photos, scope: string, catalogues: number) {
    const [{ of, now }, set] = useState<{ of: string; now: RangeSelection }>({
        of: scope,
        now: NOTHING_PICKED,
    });
    /* While a drag is on the way: the count is said at its end. */
    const [dragging, setDragging] = useState(false);
    const current = of === scope ? now : NOTHING_PICKED;
    const { picked } = current;
    // The version stands in for the catalogues' contents.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const settled = useMemo(() => settledOnce(photos), [photos, catalogues]);
    const nodes = useMemo(() => chosenOf(photos, picked, settled), [photos, picked, settled]);
    const chosen = useMemo(() => new Set(nodes.map((node) => node.id)), [nodes]);
    const change = (next: (now: RangeSelection) => RangeSelection) =>
        set((held) => ({
            of: scope,
            now: next(held.of === scope ? held.now : NOTHING_PICKED),
        }));
    return {
        nodes,
        chosen,
        selecting: nodes.length > 0,
        dragging,
        setDragging,
        /* Whether a range has a photo to run from. */
        anchored: current.anchor !== null && photos.indexOf(current.anchor) >= 0,
        toggle: (photo: number) =>
            photos.settled(photo) && change((held) => toggle(held, photos.idAt(photo))),
        begin: (photo: number) => change((held) => beginAt(held, photos.idAt(photo))),
        rangeTo: (photo: number) => change((held) => rangeTo(held, photos.idAt(photo), photos)),
        /* Those from `from` up to `to`, all or none: a month's, or the page's. */
        setAll: (on: boolean, from = 0, to = photos.count) =>
            change((held) => setAll(held, idsBetween(photos, from, to), on)),
        clear: () => change(() => NOTHING_PICKED),
    };
}
export type PhotoSelection = ReturnType<typeof usePhotoSelection>;
