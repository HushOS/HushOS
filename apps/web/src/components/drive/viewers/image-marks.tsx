import { RotateCwIcon } from 'lucide-react';
import { Fragment, memo, type CSSProperties, type ReactNode } from 'react';
import { markWords } from '@/components/drive/viewers/image-mark-options';
import { textWidth } from '@/lib/images/edit-screen';
import {
    markName,
    markOutlines,
    type MarkGrab,
    type MarkShape,
    type Spot,
} from '@/lib/images/edit-marks';
import type { EditOp, Size } from '@/lib/images/edit-ops';

/*
 * The marks on the picture as things to take hold of: the outline and handles of the selected one, a
 * fainter outline of the one under the pointer, and a button over each mark, out of the pointer's way,
 * for the keyboard and for screen readers. Where each is, is the geometry's (lib/images/edit-marks.ts).
 */

const line = (points: readonly Spot[], closed: boolean) =>
    `M${points.map(({ x, y }) => `${x} ${y}`).join('L')}${closed ? 'Z' : ''}`;

/* An outline seen on any picture: the app's blue on a white edge. `unit`: the picture's pixels in one of the screen's. */
export function MarkOutline({
    shape,
    unit,
    handles,
    outlined = true,
    faint = false,
}: {
    shape: MarkShape;
    unit: number;
    handles: boolean;
    /* Not for an arrow or a box: a line along its stroke would hide its colour, and its handles say it is taken. */
    outlined?: boolean;
    faint?: boolean;
}) {
    const path = line(shape.outline, shape.outline.length > 2);
    return (
        <g pointerEvents="none" data-mark-outline={faint ? 'hover' : 'selected'}>
            {!faint && outlined && (
                <path
                    d={path}
                    fill="none"
                    stroke="white"
                    strokeWidth={3 * unit}
                    strokeOpacity={0.9}
                />
            )}
            {outlined && (
                <path
                    d={path}
                    fill="none"
                    className="stroke-primary"
                    strokeWidth={1.5 * unit}
                    strokeOpacity={faint ? 0.7 : 1}
                />
            )}
            {handles &&
                shape.handles.map(({ handle, x, y }) =>
                    handle === 'rotate' ? (
                        <g key={handle} data-mark-handle={handle}>
                            <circle
                                cx={x}
                                cy={y}
                                r={9 * unit}
                                fill="white"
                                className="stroke-primary"
                                strokeWidth={1.5 * unit}
                            />
                            <RotateCwIcon
                                x={x - 5.5 * unit}
                                y={y - 5.5 * unit}
                                width={11 * unit}
                                height={11 * unit}
                                stroke="black"
                                strokeWidth={2.5}
                            />
                        </g>
                    ) : (
                        <g key={handle} data-mark-handle={handle}>
                            {/* An arrow's are rings: its head is hardly larger than one, and shows through. */}
                            <circle
                                cx={x}
                                cy={y}
                                r={5 * unit}
                                fill={shape.outline.length > 2 ? 'white' : 'none'}
                                stroke="white"
                                strokeWidth={3.5 * unit}
                            />
                            <circle
                                cx={x}
                                cy={y}
                                r={5 * unit}
                                fill="none"
                                className="stroke-primary"
                                strokeWidth={1.5 * unit}
                            />
                        </g>
                    ),
                )}
        </g>
    );
}

/* The cursor over what a press would take: the way a handle moves on screen, however the picture is turned. */
export function grabCursor(grab: MarkGrab, shape: MarkShape | null): CSSProperties['cursor'] {
    if (grab.handle === 'rotate') return 'grab';
    if (!shape || shape.outline.length < 4 || grab.handle === 'move') return 'move';
    const [origin, right, , below] = shape.outline as [Spot, Spot, Spot, Spot];
    const [wide, tall] = [
        Math.hypot(right.x - origin.x, right.y - origin.y) || 1,
        Math.hypot(below.x - origin.x, below.y - origin.y) || 1,
    ];
    const across = grab.handle.endsWith('east') ? 1 : grab.handle.endsWith('west') ? -1 : 0;
    const down = grab.handle.startsWith('south') ? 1 : grab.handle.startsWith('north') ? -1 : 0;
    const dx = ((right.x - origin.x) / wide) * across + ((below.x - origin.x) / tall) * down;
    const dy = ((right.y - origin.y) / wide) * across + ((below.y - origin.y) / tall) * down;
    // The nearest of the four ways a cursor has, however the mark is turned.
    const eighths = Math.round(Math.atan2(dy, dx) / (Math.PI / 4));
    return ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'][((eighths % 4) + 4) % 4];
}

/* One button a mark, in the order they lie: Tab goes from one to the next and selects it. */
export const MarkButtons = memo(function MarkButtons({
    source,
    ops,
    size,
    selected,
    disabled,
    turning,
    onSelect,
    onEditText,
}: {
    source: Size;
    ops: readonly EditOp[];
    size: Size;
    selected: number | null;
    disabled: boolean;
    /* What turns the selected mark by the keyboard, next after it. */
    turning: ReactNode;
    onSelect: (index: number) => void;
    onEditText: (index: number) => void;
}) {
    return (
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a fieldset would draw itself over the picture
        <div role="group" aria-label="Marks" className="pointer-events-none absolute inset-0">
            {markOutlines(source, ops, textWidth).map(({ index, op, outline }) => {
                const xs = outline.map(({ x }) => x);
                const ys = outline.map(({ y }) => y);
                const [left, top] = [Math.min(...xs), Math.min(...ys)];
                return (
                    <Fragment key={index}>
                        <button
                            type="button"
                            tabIndex={0}
                            data-mark={index}
                            aria-label={markName(op) ?? undefined}
                            aria-pressed={selected === index}
                            disabled={disabled}
                            onFocus={() => onSelect(index)}
                            onClick={() => {
                                onSelect(index);
                                if (op.op === 'text') onEditText(index);
                            }}
                            className="absolute border-0 bg-transparent p-0 outline-none"
                            style={{
                                left: `${(left / size.width) * 100}%`,
                                top: `${(top / size.height) * 100}%`,
                                width: `${((Math.max(...xs) - left) / size.width) * 100}%`,
                                height: `${((Math.max(...ys) - top) / size.height) * 100}%`,
                            }}
                        />
                        {selected === index && turning}
                    </Fragment>
                );
            })}
        </div>
    );
});

/*
 * The turning handle as a slider, for the keyboard and for screen readers; the pointer has the handle
 * under it. The arrow keys turn by a degree, with Shift by fifteen.
 */
export function MarkTurner({
    angle,
    at,
    size,
    onTurn,
}: {
    /* In tenths of a degree, as the picture shows it. */
    angle: number;
    at: Spot;
    size: Size;
    onTurn: (by: number, repeat: boolean) => void;
}) {
    return (
        <div
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a range has ends, and a turn none
            role="slider"
            tabIndex={0}
            data-mark-turner
            aria-label={markWords.rotate}
            aria-valuemin={0}
            aria-valuemax={360}
            aria-valuenow={Math.round(angle / 10)}
            aria-valuetext={`${angle / 10}°`}
            onKeyDown={(event) => {
                const way = {
                    ArrowRight: 1,
                    ArrowUp: 1,
                    ArrowLeft: -1,
                    ArrowDown: -1,
                }[event.key];
                if (!way) return;
                event.preventDefault();
                event.stopPropagation();
                onTurn(way * (event.shiftKey ? 150 : 10), event.repeat);
            }}
            className="absolute size-6 -translate-x-1/2 -translate-y-1/2 rounded-full outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
            style={{ left: `${(at.x / size.width) * 100}%`, top: `${(at.y / size.height) * 100}%` }}
        />
    );
}
