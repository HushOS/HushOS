import { cn } from 'cn';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PhotoSquare } from '@/components/photos/albums';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { useIsMobile } from '@/hooks/use-mobile';
import { layoutOf, photoName, placeOf, shownBetween } from '@/lib/photos/layout';
import { pictures } from '@/lib/photos/photos';
import type { Photos } from '@/lib/photos/timeline';

/* The photo on an album's front, chosen among its photos: one press picks it. */
export function CoverDialog({
    photos,
    cover,
    open,
    onOpenChange,
    onPick,
}: {
    /* The album's. */
    photos: Photos;
    /* The one on it now, by its place among them. */
    cover: number | null;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onPick: (photo: string) => void;
}) {
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="max-sm:top-auto max-sm:bottom-0 max-sm:max-w-full max-sm:translate-y-0 max-sm:rounded-b-none max-sm:p-5 sm:max-w-[620px]">
                <DialogHeader>
                    <DialogTitle>Change cover</DialogTitle>
                    <DialogDescription className="sr-only">Choose a photo.</DialogDescription>
                </DialogHeader>
                <Choices photos={photos} cover={cover} onPick={onPick} />
            </DialogContent>
        </Dialog>
    );
}

const GAP = 5;
/* Only the rows in sight are drawn, and a few either side: an album may hold thousands. */
function Choices({
    photos,
    cover,
    onPick,
}: {
    photos: Photos;
    cover: number | null;
    onPick: (photo: string) => void;
}) {
    const box = useRef<HTMLDivElement>(null);
    const phone = useIsMobile();
    const [{ width, height }, setSize] = useState({ width: 0, height: 0 });
    const [top, setTop] = useState(0);
    useLayoutEffect(() => {
        const element = box.current!;
        const measure = () => {
            const [width, height] = [element.clientWidth, element.clientHeight];
            setSize((now) =>
                now.width === width && now.height === height ? now : { width, height },
            );
        };
        const watch = new ResizeObserver(measure);
        watch.observe(element);
        measure();
        return () => watch.disconnect();
    }, []);
    const layout = useMemo(() => {
        const columns = phone ? 4 : 5;
        const tile = Math.max(1, (width - 2 * GAP - GAP * (columns - 1)) / columns);
        return layoutOf(photos.months, { columns, tile, gap: GAP, heading: 0, rem: 16 });
    }, [photos, width, phone]);
    const [from, to] = useMemo(() => {
        const step = layout.tile + GAP;
        const [shown] = shownBetween(layout, top - 2 * step, top + height + 2 * step);
        return width && shown ? [shown.from, shown.to] : [0, 0];
    }, [layout, top, height, width]);
    const drawn = Array.from({ length: to - from }, (_, at) => from + at);
    useEffect(() => {
        const those = Array.from({ length: to - from }, (_, at) => from + at);
        return pictures.want(those.flatMap((photo) => photos.row(photo) ?? []));
    }, [photos, from, to]);
    return (
        <div
            ref={box}
            onScroll={(event) => setTop(event.currentTarget.scrollTop)}
            className="-m-[5px] max-h-[min(31rem,65dvh)] overflow-y-auto overscroll-contain"
        >
            <div className="relative" style={{ height: layout.height + 2 * GAP }}>
                {drawn.map((photo) => {
                    const { id, versionId, kind, clock } = photos.at(photo);
                    const place = placeOf(layout, photo);
                    return (
                        <button
                            key={id}
                            type="button"
                            aria-label={photoName(kind === 'video', clock)}
                            aria-pressed={photo === cover}
                            onClick={() => onPick(id)}
                            style={{
                                top: place.top + GAP,
                                left: place.left + GAP,
                                width: layout.tile,
                            }}
                            className={cn(
                                'absolute cursor-pointer rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring',
                                photo === cover && 'ring-[3px] ring-primary',
                            )}
                        >
                            <PhotoSquare versionId={versionId} className="rounded-sm" />
                        </button>
                    );
                })}
            </div>
        </div>
    );
}
