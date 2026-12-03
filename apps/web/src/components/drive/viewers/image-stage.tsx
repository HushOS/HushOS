import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type MouseEvent as ReactMouseEvent,
    type PointerEvent as ReactPointerEvent,
    type ReactNode,
    type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import {
    grabCursor,
    MarkButtons,
    MarkOutline,
    MarkTurner,
} from '@/components/drive/viewers/image-marks';
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu';
import { ImageTextField } from '@/components/drive/viewers/image-text-field';
import { replaced } from '@/lib/images/edit-history';
import {
    dragMark,
    drawnMark,
    markAngle,
    markPress,
    markShape,
    markUnder,
    sameOps,
    type Mark,
    type MarkGrab,
    type MarkMap,
    type MarkReach,
    type Spot,
} from '@/lib/images/edit-marks';
import {
    EDIT_MAX_OPERATIONS,
    EDIT_MAX_POINTS,
    type EditOp,
    type Rect,
    type Size,
} from '@/lib/images/edit-ops';
import { screenPainter, textWidth } from '@/lib/images/edit-screen';

/*
 * The picture in the image editor, fitted to the space, with an SVG over it in the finished picture's
 * full-resolution pixels: the crop box, the outline of the mark that is selected, and every gesture, so
 * its coordinates are the saved image's own (a mark drawn before a crop or a turn is carried there and
 * back by lib/images/edit-marks.ts).
 *
 * What a press means, in this order: a text being typed is finished, and that is all the press does;
 * then what it takes hold of (`markPress`: the selected mark's handles and itself, and with no tool any
 * other mark), which a drag moves; then, with a tool, a new mark drawn over whatever is there. A press
 * let go of without moving is a click: it picks the topmost mark under it, or lets go of the selection;
 * on a text with the Text tool, or twice on a text, it opens it.
 */

export type StageTool = 'none' | 'crop' | 'redact' | 'arrow' | 'box' | 'highlight' | 'text';

/*
 * How far a mouse, and a finger, may miss a stroke or a handle by, and how far outside a mark the handle
 * that turns it is, in screen pixels.
 */
const NEAR = {
    mouse: { slop: 6, reach: 10, arm: 26 },
    touch: { slop: 14, reach: 22, arm: 46 },
};
const nearOf = (by: 'mouse' | 'touch', unit: number): MarkReach => ({
    slop: NEAR[by].slop * unit,
    reach: NEAR[by].reach * unit,
    arm: NEAR[by].arm * unit,
});
/* For an outline alone: no handles asked for. */
const OUTLINE = { slop: 0, reach: 0, arm: 0 };
/* A press that moves this little, in screen pixels, is a click. */
const CLICK = 4;
/* Two clicks within this many milliseconds are a double click. */
const DOUBLE = 450;

type Press =
    | { kind: 'grab'; grab: MarkGrab; from: Spot }
    | { kind: 'draw'; tool: 'redact' | 'arrow' | 'box' | 'highlight' | 'text'; from: Spot }
    | { kind: 'crop'; handle: string; start: Rect; from: Spot }
    /* Nothing under it: a click there lets go of the selection. */
    | { kind: 'empty'; from: Spot };

const inside = ({ x, y }: Spot, { width, height }: Size) =>
    x >= 0 && y >= 0 && x <= width && y <= height;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/* The button that stands for a mark (image-marks.tsx). */
const button = (stage: HTMLElement | null, index: number | null | undefined) =>
    stage?.querySelector<HTMLElement>(`[data-mark="${index}"]`) ?? null;

export function ImageStage({
    source,
    bitmap,
    ops,
    changing,
    size,
    tool,
    look,
    selected,
    typing,
    cropBox,
    cropRatio,
    disabled,
    menu,
    unitRef,
    settleRef,
    onSelect,
    onChange,
    onTurn,
    onDraw,
    onFull,
    onType,
    onEditText,
    onText,
    onFinishText,
    onComposing,
    onCropBox,
}: {
    /* The image's upright full-resolution size, and its smaller copy for the screen. */
    source: Size;
    bitmap: ImageBitmap;
    /* What is shown: the list, with the text as typed so far or a colour being tried. */
    ops: readonly EditOp[];
    changing: number | null;
    /* The finished picture's size. */
    size: Size;
    tool: StageTool;
    /* What the chosen tool draws with. */
    look: { colour: number; stroke: number };
    selected: number | null;
    /* The text being typed and its way to the finished picture. */
    typing: { op: Extract<EditOp, { op: 'text' }>; all: MarkMap; label: string } | null;
    cropBox: Rect | null;
    cropRatio: number | null;
    disabled: boolean;
    /* What a right-click on the selected mark offers; null with none. */
    menu: ReactNode;
    /* The finished picture's pixels in one of the screen's, for the arrow keys' step. */
    unitRef: RefObject<number>;
    /* Ends a drag in progress as it is, for a save asked for in the middle of one. */
    settleRef: RefObject<() => void>;
    onSelect: (index: number | null) => void;
    onChange: (index: number, mark: Mark) => void;
    onTurn: (by: number, repeat: boolean) => void;
    onDraw: (mark: Mark) => void;
    /* Drawing more than an edit holds. */
    onFull: () => void;
    onType: (at: Spot) => void;
    onEditText: (index: number) => void;
    onText: (text: string) => void;
    onFinishText: () => void;
    onComposing: (composing: boolean) => void;
    onCropBox: (box: Rect) => void;
}) {
    const box = useRef<HTMLDivElement>(null);
    const svg = useRef<SVGSVGElement>(null);
    const canvas = useRef<HTMLCanvasElement>(null);
    const [space, setSpace] = useState<{ width: number; height: number } | null>(null);
    /* What is held, and the list it was taken from: let go over another, it changes nothing. */
    const press = useRef<
        (Press & { pointer: number; moved: boolean; ops: readonly EditOp[] }) | null
    >(null);
    const line = useRef<[number, number][]>([]);
    /* The mark being dragged or drawn, as the pointer has it now: in the list only once it is let go. */
    const [live, setLive] = useState<{ index: number; mark: Mark } | null>(null);
    const liveNow = useRef<typeof live>(null);
    const frame = useRef(0);
    const [hover, setHover] = useState<MarkGrab | null>(null);
    const clicked = useRef<{ index: number; at: Spot; when: number } | null>(null);
    /* Whether the last press was a finger's: handles reach further for one. */
    const [touch, setTouch] = useState(false);

    useLayoutEffect(() => {
        const element = box.current;
        if (!element) return;
        const observer = new ResizeObserver(() =>
            setSpace({ width: element.clientWidth, height: element.clientHeight }),
        );
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    const fit = space
        ? Math.min((space.width - 32) / size.width, (space.height - 32) / size.height)
        : 0;
    const shown = { width: Math.max(1, size.width * fit), height: Math.max(1, size.height * fit) };
    // One screen pixel in the image's pixels: handles and hairlines keep their size on screen.
    const unit = fit > 0 ? 1 / fit : 1;
    useEffect(() => {
        unitRef.current = unit;
    }, [unit, unitRef]);

    const listed = useMemo(() => {
        if (!live) return ops;
        return live.index < ops.length ? replaced(ops, live.index, live.mark) : [...ops, live.mark];
    }, [ops, live]);
    const moving = live?.index ?? changing;
    const painter = useMemo(() => screenPainter(bitmap, source), [bitmap, source]);
    const visible = fit > 0;
    // Drawn before the browser paints, so the outline and the mark under it are never a frame apart.
    useLayoutEffect(() => {
        if (visible && canvas.current) painter.draw(canvas.current, listed, moving);
    }, [visible, painter, listed, moving]);

    const point = (event: { clientX: number; clientY: number }): Spot => {
        const matrix = svg.current?.getScreenCTM();
        if (!matrix) return { x: 0, y: 0 };
        const at = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
        return { x: at.x, y: at.y };
    };
    const near = nearOf(touch ? 'touch' : 'mouse', unit);
    const drawing = tool !== 'none';
    const pressAt = (at: Spot, finger: boolean) =>
        markPress(
            source,
            ops,
            selected,
            drawing,
            at,
            nearOf(finger ? 'touch' : 'mouse', unit),
            textWidth,
        );
    const under = (at: Spot) => markUnder(source, ops, at, near.slop, textWidth);

    const show = (next: typeof live) => {
        liveNow.current = next;
        if (frame.current) return;
        frame.current = requestAnimationFrame(() => {
            frame.current = 0;
            flushSync(() => setLive(liveNow.current));
        });
    };
    const clear = () => {
        cancelAnimationFrame(frame.current);
        frame.current = 0;
        liveNow.current = null;
        press.current = null;
        line.current = [];
        setLive(null);
    };
    useEffect(() => () => cancelAnimationFrame(frame.current), []);

    const down = (event: ReactPointerEvent<SVGSVGElement>, crop?: string) => {
        if (disabled || event.button !== 0 || press.current) return;
        // Keeps the focus where it is: the press says itself where it goes.
        event.preventDefault();
        const finger = event.pointerType === 'touch';
        setTouch(finger);
        if (typing) return onFinishText();
        const from = point(event);
        const hold = (next: Press) => {
            press.current = { ...next, pointer: event.pointerId, moved: false, ops };
            svg.current?.setPointerCapture(event.pointerId);
        };
        if (tool === 'crop') {
            if (cropBox && crop) hold({ kind: 'crop', handle: crop, start: cropBox, from });
            return;
        }
        const grab = pressAt(from, finger);
        // A press on the picture takes the keyboard there, from whatever button had it.
        (button(box.current, grab?.index) ?? box.current)?.focus({ preventScroll: true });
        if (grab) {
            if (grab.index !== selected) onSelect(grab.index);
            return hold({ kind: 'grab', grab, from });
        }
        // A new mark starts on the picture; the handles of one at its edge are outside it. Where that edge falls inside
        // a pixel of the screen, a press on the pixel is the picture's, and a part of one outside it: it is at the edge.
        const edge = { x: clamp(from.x, 0, size.width), y: clamp(from.y, 0, size.height) };
        const outside = Math.max(Math.abs(from.x - edge.x), Math.abs(from.y - edge.y));
        if (tool === 'none' || outside > unit) return hold({ kind: 'empty', from });
        if (tool === 'highlight') line.current = [[Math.round(edge.x), Math.round(edge.y)]];
        hold({ kind: 'draw', tool, from: edge });
    };

    const move = (event: ReactPointerEvent<SVGSVGElement>) => {
        const held = press.current;
        const at = point(event);
        if (!held) {
            if (event.pointerType === 'touch' || disabled || typing || tool === 'crop')
                return setHover(null);
            const next = pressAt(at, false);
            if (next?.index !== hover?.index || next?.handle !== hover?.handle) setHover(next);
            return;
        }
        if (held.pointer !== event.pointerId) return;
        if (held.kind === 'crop')
            return onCropBox(dragCrop(held.start, held.handle, held.from, at, size, cropRatio));
        if (held.kind === 'empty') return;
        if (!held.moved && Math.hypot(at.x - held.from.x, at.y - held.from.y) < CLICK * unit)
            return;
        held.moved = true;
        if (held.kind === 'grab') {
            const { index, handle } = held.grab;
            const mark = dragMark(
                source,
                ops,
                index,
                handle,
                held.from,
                at,
                textWidth,
                unit,
                event.shiftKey,
            );
            if (mark) show({ index, mark });
            return;
        }
        if (held.tool === 'text') return;
        if (ops.length >= EDIT_MAX_OPERATIONS) {
            clear();
            return onFull();
        }
        if (held.tool === 'highlight') {
            const last = line.current.at(-1)!;
            const next: [number, number] = [Math.round(at.x), Math.round(at.y)];
            // Points closer than a screen pixel add nothing a person can see.
            if (
                Math.hypot(next[0] - last[0], next[1] - last[1]) < unit ||
                line.current.length >= EDIT_MAX_POINTS
            )
                return;
            line.current.push(next);
            return show({
                index: ops.length,
                mark: { op: 'highlight', points: [...line.current], ...look, angle: 0 },
            });
        }
        const mark = drawnMark(held.tool, held.from, at, size, look, unit);
        show(mark && { index: ops.length, mark });
    };

    /* Ends the press: a drag leaves what it made, a click picks. */
    const end = () => {
        const held = press.current;
        const made = liveNow.current;
        clear();
        if (!held || held.kind === 'crop' || !sameOps(held.ops, ops)) return;
        if (held.moved && made) {
            if (held.kind === 'grab') onChange(made.index, made.mark);
            else onDraw(made.mark);
            return;
        }
        // A drag too short for a mark, or with the Text tool: nothing.
        if (held.moved) return;
        const index = under(held.from);
        // A click on a small mark is often on one of its handles: it counts where there is ink under it.
        const handle = held.kind === 'grab' ? held.grab.handle : 'move';
        if (handle === 'rotate' || (handle !== 'move' && index === null)) return;
        const text = index !== null && ops[index]?.op === 'text';
        const before = clicked.current;
        clicked.current = index === null ? null : { index, at: held.from, when: performance.now() };
        const twice =
            before !== null &&
            before.index === index &&
            performance.now() - before.when < DOUBLE &&
            Math.hypot(before.at.x - held.from.x, before.at.y - held.from.y) < 3 * CLICK * unit;
        if (text && (twice || tool === 'text')) return onEditText(index);
        // Over another mark too (a label on a box), but not over the selected one, which a press holds.
        if (tool === 'text' && (held.kind === 'draw' || index === null) && inside(held.from, size))
            return onType(held.from);
        if (index !== null) return onSelect(index);
        if (held.kind === 'grab') return;
        if (selected !== null) return onSelect(null);
        // The highlighter's dot.
        if (held.kind === 'draw' && held.tool === 'highlight')
            onDraw({
                op: 'highlight',
                points: [[Math.round(held.from.x), Math.round(held.from.y)]],
                ...look,
                angle: 0,
            });
    };
    useEffect(() => {
        settleRef.current = () => {
            if (press.current?.moved) end();
            else clear();
        };
    });

    // The focus goes with the selection while it is on the picture, so the arrow keys and Delete act on it.
    const count = ops.length;
    const isTyping = typing !== null;
    useLayoutEffect(() => {
        const stage = box.current;
        const focused = document.activeElement;
        if (!stage || isTyping) return;
        if (focused && focused !== document.body && !stage.contains(focused)) return;
        const target = button(stage, selected) ?? stage;
        if (target !== focused) target.focus({ preventScroll: true });
    }, [selected, count, isTyping]);

    const shape =
        selected !== null && tool !== 'crop'
            ? markShape(source, listed, selected, textWidth, near)
            : null;
    const pointed =
        hover && hover.index !== selected && !live && hover.index < ops.length
            ? markShape(source, ops, hover.index, textWidth, OUTLINE)
            : null;
    const typedShape =
        typing && changing !== null && changing < ops.length
            ? markShape(source, ops, changing, textWidth, OUTLINE)
            : null;
    const cursor =
        hover && !isTyping && tool !== 'crop'
            ? grabCursor(hover, shape)
            : tool === 'text'
              ? 'text'
              : tool !== 'none' && tool !== 'crop'
                ? 'crosshair'
                : undefined;
    const angle = selected === null ? null : markAngle(source, listed, selected);
    const turner = shape?.handles.find(({ handle }) => handle === 'rotate');

    /* A right-click, or a long press, on a mark: it is picked, and its menu opens. Elsewhere there is none. */
    const context = (
        event: ReactMouseEvent<HTMLDivElement> & { preventBaseUIHandler: () => void },
    ) => {
        const at = point(event);
        const index = under(at) ?? pressAt(at, touch)?.index;
        clear();
        if (index === undefined) {
            event.preventDefault();
            event.preventBaseUIHandler();
            return;
        }
        button(box.current, index)?.focus({ preventScroll: true });
        // Its menu is this mark's, and must be there when it opens.
        flushSync(() => onSelect(index));
    };
    const pick = useCallback((index: number) => onSelect(index), [onSelect]);

    return (
        <div
            ref={box}
            tabIndex={-1}
            className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-muted outline-none"
        >
            {visible && (
                <ContextMenu
                    // While a text is typed, its field has a menu of its own.
                    disabled={disabled || isTyping || tool === 'crop'}
                    onOpenChange={(open) => open && clear()}
                >
                    <ContextMenuTrigger
                        onContextMenu={context}
                        onTouchStart={(event) => {
                            // A long press is a mark's; the press itself has picked what is under it.
                            if (press.current?.kind !== 'grab') event.preventBaseUIHandler();
                        }}
                        render={
                            <div
                                className="relative"
                                style={{ width: shown.width, height: shown.height }}
                            />
                        }
                    >
                        <canvas
                            ref={canvas}
                            aria-hidden="true"
                            className="absolute inset-0 size-full"
                            // The checkerboard shows transparency.
                            style={{
                                backgroundImage:
                                    'repeating-conic-gradient(var(--color-muted) 0% 25%, var(--color-background) 0% 50%)',
                                backgroundSize: '16px 16px',
                            }}
                        />
                        <svg
                            ref={svg}
                            role="img"
                            aria-label="Image being edited"
                            data-image-stage
                            viewBox={`0 0 ${size.width} ${size.height}`}
                            preserveAspectRatio="none"
                            className="absolute inset-0 size-full touch-none overflow-visible select-none"
                            style={{ cursor }}
                            onPointerDown={(event) =>
                                down(event, tool === 'crop' ? 'move' : undefined)
                            }
                            onPointerMove={move}
                            onPointerUp={(event) => {
                                if (press.current?.pointer === event.pointerId) end();
                            }}
                            onPointerCancel={(event) => {
                                if (press.current?.pointer === event.pointerId) clear();
                            }}
                            onPointerLeave={() => setHover(null)}
                        >
                            {pointed && (
                                <MarkOutline shape={pointed} unit={unit} handles={false} faint />
                            )}
                            {typedShape && (
                                <MarkOutline shape={typedShape} unit={unit} handles={false} />
                            )}
                            {shape && !isTyping && (
                                <MarkOutline
                                    shape={shape}
                                    unit={unit}
                                    handles={!disabled}
                                    outlined={!/^(arrow|box)$/.test(listed[selected!]!.op)}
                                />
                            )}
                            {tool === 'crop' && cropBox && (
                                <CropBox box={cropBox} size={size} unit={unit} onDown={down} />
                            )}
                        </svg>
                        <MarkButtons
                            source={source}
                            ops={ops}
                            size={size}
                            selected={selected}
                            disabled={isTyping || tool === 'crop'}
                            turning={
                                turner && angle !== null && !isTyping && !live ? (
                                    <MarkTurner
                                        angle={angle}
                                        at={turner}
                                        size={size}
                                        onTurn={onTurn}
                                    />
                                ) : null
                            }
                            onSelect={pick}
                            onEditText={onEditText}
                        />
                        {typing && (
                            <ImageTextField
                                op={typing.op}
                                all={typing.all}
                                fit={fit}
                                label={typing.label}
                                onText={onText}
                                onFinish={onFinishText}
                                onComposing={onComposing}
                            />
                        )}
                    </ContextMenuTrigger>
                    {menu}
                </ContextMenu>
            )}
        </div>
    );
}

/* The crop box over the picture, what is outside it darkened, with a handle at each corner and edge. */
function CropBox({
    box,
    size,
    unit,
    onDown,
}: {
    box: Rect;
    size: Size;
    unit: number;
    onDown: (event: ReactPointerEvent<SVGSVGElement>, handle: string) => void;
}) {
    const handles = [
        ['nw', box.left, box.top],
        ['n', box.left + box.width / 2, box.top],
        ['ne', box.left + box.width, box.top],
        ['e', box.left + box.width, box.top + box.height / 2],
        ['se', box.left + box.width, box.top + box.height],
        ['s', box.left + box.width / 2, box.top + box.height],
        ['sw', box.left, box.top + box.height],
        ['w', box.left, box.top + box.height / 2],
    ] as const;
    return (
        <>
            <path
                fill="rgb(0 0 0 / 0.5)"
                fillRule="evenodd"
                d={`M0 0H${size.width}V${size.height}H0Z M${box.left} ${box.top}h${box.width}v${box.height}h${-box.width}Z`}
                pointerEvents="none"
            />
            <rect
                x={box.left}
                y={box.top}
                width={box.width}
                height={box.height}
                fill="transparent"
                stroke="white"
                strokeWidth={2 * unit}
                className="cursor-move"
                data-crop-box
            />
            {handles.map(([name, x, y]) => (
                <rect
                    key={name}
                    data-crop-handle={name}
                    x={x - 8 * unit}
                    y={y - 8 * unit}
                    width={16 * unit}
                    height={16 * unit}
                    fill="white"
                    stroke="black"
                    strokeWidth={unit}
                    style={{ cursor: `${name}-resize` }}
                    onPointerDown={(event) => {
                        event.stopPropagation();
                        onDown(event as unknown as ReactPointerEvent<SVGSVGElement>, name);
                    }}
                />
            ))}
        </>
    );
}

/* The crop box after a drag of its body or one of its handles, inside the image and at its ratio. */
function dragCrop(
    s: Rect,
    handle: string,
    from: Spot,
    at: Spot,
    size: Size,
    ratio: number | null,
): Rect {
    const dx = at.x - from.x;
    const dy = at.y - from.y;
    if (handle === 'move') {
        return {
            ...s,
            left: Math.round(clamp(s.left + dx, 0, size.width - s.width)),
            top: Math.round(clamp(s.top + dy, 0, size.height - s.height)),
        };
    }
    let left = s.left;
    let top = s.top;
    let right = s.left + s.width;
    let bottom = s.top + s.height;
    if (handle.includes('w')) left = clamp(s.left + dx, 0, right - 1);
    if (handle.includes('e')) right = clamp(right + dx, left + 1, size.width);
    if (handle.includes('n')) top = clamp(s.top + dy, 0, bottom - 1);
    if (handle.includes('s')) bottom = clamp(bottom + dy, top + 1, size.height);
    if (ratio !== null) {
        // The side dragged leads; the other follows, held inside the image.
        let width = right - left;
        let height = bottom - top;
        if (handle === 'n' || handle === 's') width = height * ratio;
        else height = width / ratio;
        const maxWidth = handle.includes('w') ? right : size.width - left;
        const maxHeight = handle.includes('n') ? bottom : size.height - top;
        if (width > maxWidth) {
            width = maxWidth;
            height = width / ratio;
        }
        if (height > maxHeight) {
            height = maxHeight;
            width = height * ratio;
        }
        if (handle.includes('w')) left = right - width;
        else right = left + width;
        if (handle.includes('n')) top = bottom - height;
        else bottom = top + height;
    }
    const rect = {
        left: Math.round(left),
        top: Math.round(top),
        width: Math.max(1, Math.round(right - left)),
        height: Math.max(1, Math.round(bottom - top)),
    };
    rect.width = Math.min(rect.width, size.width - rect.left);
    rect.height = Math.min(rect.height, size.height - rect.top);
    return rect;
}
