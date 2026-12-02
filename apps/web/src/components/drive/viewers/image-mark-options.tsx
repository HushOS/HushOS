import {
    ArrowDownIcon,
    ArrowDownToLineIcon,
    ArrowUpIcon,
    ArrowUpToLineIcon,
    CopyIcon,
    EllipsisIcon,
    PencilIcon,
    Trash2Icon,
    type LucideIcon,
} from 'lucide-react';
import { useState, type ComponentType, type ReactNode } from 'react';
import { cn } from 'cn';
import { CustomColour } from '@/components/drive/tags/tag-colour';
import { Button } from '@/components/ui/button';
import {
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuShortcut,
} from '@/components/ui/context-menu';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuShortcut,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { MarkOrder } from '@/lib/images/edit-marks';
import { colourHex, EDIT_PRESETS, hexColour } from '@/lib/images/edit-ops';

/*
 * What a mark looks like and what can be done with it, in the image editor's tool row: one button for its
 * colour, one for its thickness (a text's size), and the rest behind the three dots, the same as on its
 * right-click. With a tool chosen and nothing selected they are the next mark's.
 */

export const markWords = {
    colour: 'Colour',
    thickness: 'Thickness',
    size: 'Size',
    more: 'More',
    editText: 'Edit text',
    duplicate: 'Duplicate',
    front: 'Bring to front',
    forward: 'Bring forward',
    backward: 'Send backward',
    back: 'Send to back',
    remove: 'Delete',
    rotate: 'Rotate',
};

/* A swatch's edge is the one form controls have, seen on both themes whatever the colour inside. */
const swatch = 'rounded-full border border-input';

export function ColourButton({
    colour,
    disabled,
    onStart,
    onColour,
}: {
    colour: number;
    disabled: boolean;
    /* The colours opened, or one is picked: what comes next is another change. */
    onStart: () => void;
    /* `last`: the one settled on; until it comes, every colour on the way belongs to the same change. */
    onColour: (colour: number, last: boolean) => void;
}) {
    return (
        <Popover onOpenChange={(open) => open && onStart()}>
            <PopoverTrigger
                disabled={disabled}
                render={
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label={markWords.colour}
                        title={markWords.colour}
                    />
                }
            >
                <span
                    aria-hidden="true"
                    data-mark-colour={colourHex(colour)}
                    className={cn(swatch, 'size-5')}
                    style={{ backgroundColor: colourHex(colour) }}
                />
            </PopoverTrigger>
            <PopoverContent align="start" className="flex w-64 max-w-none flex-col gap-3 p-4">
                <fieldset className="m-0 flex items-center justify-between border-0 p-0">
                    <legend className="sr-only">{markWords.colour}</legend>
                    {EDIT_PRESETS.map((preset) => (
                        <button
                            key={preset.name}
                            type="button"
                            aria-label={preset.name}
                            aria-pressed={colour === preset.colour}
                            title={preset.name}
                            onClick={() => {
                                onStart();
                                onColour(preset.colour, true);
                            }}
                            className={cn(
                                swatch,
                                'size-8 cursor-pointer outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring pointer-coarse:size-10',
                                colour === preset.colour &&
                                    'ring-2 ring-foreground ring-offset-2 ring-offset-popover',
                            )}
                            style={{ backgroundColor: colourHex(preset.colour) }}
                        />
                    ))}
                </fieldset>
                <CustomColour
                    value={colourHex(colour)}
                    disabled={disabled}
                    onTry={(hex) => onColour(hexColour(hex), false)}
                    onChoose={(hex, keyed) => onColour(hexColour(hex), !keyed)}
                />
            </PopoverContent>
        </Popover>
    );
}

const SIZE_KEYS: Record<string, number> = {
    ArrowRight: 1,
    ArrowUp: 1,
    ArrowLeft: -1,
    ArrowDown: -1,
};

/* Sizes as a hand takes them: the same way along the slider is the same times larger anywhere on it. */
const STEPS = 100;
const sizeAt = (step: number, least: number, most: number) =>
    Math.round(least * (most / least) ** (step / STEPS));
const stepOf = (size: number, least: number, most: number) =>
    most > least
        ? Math.max(
              0,
              Math.min(
                  STEPS,
                  Math.round((STEPS * Math.log(size / least)) / Math.log(most / least)),
              ),
          )
        : 0;

export function SizeButton({
    text,
    size,
    sizes: [least, , most],
    disabled,
    onSize,
    onStart,
}: {
    /* A text's size, rather than a stroke's thickness. */
    text: boolean;
    size: number;
    sizes: readonly [number, number, number];
    disabled: boolean;
    onSize: (size: number) => void;
    /* A new drag of the slider, or the slider opened: another change than the last one. */
    onStart: () => void;
}) {
    const label = text ? markWords.size : markWords.thickness;
    const step = stepOf(size, least, most);
    return (
        <Popover onOpenChange={(open) => open && onStart()}>
            <PopoverTrigger
                disabled={disabled}
                render={<Button variant="ghost" size="icon" aria-label={label} title={label} />}
            >
                {text ? <TextSizeIcon /> : <ThicknessIcon />}
            </PopoverTrigger>
            <PopoverContent align="start" className="w-56 max-w-none px-4 py-3">
                <input
                    type="range"
                    aria-label={label}
                    aria-valuetext={`${size}`}
                    min={0}
                    max={STEPS}
                    value={step}
                    disabled={disabled}
                    onPointerDown={onStart}
                    onChange={(event) => onSize(sizeAt(Number(event.target.value), least, most))}
                    onKeyDown={(event) => {
                        const by = SIZE_KEYS[event.key];
                        if (!by) return;
                        event.preventDefault();
                        // A step that rounds to the size it is would go nowhere: a key is one pixel at least.
                        const next = sizeAt(step + by, least, most);
                        const to = by > 0 ? Math.max(next, size + 1) : Math.min(next, size - 1);
                        onSize(Math.min(most, Math.max(least, to)));
                    }}
                    className="block h-8 w-full cursor-pointer accent-primary outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                />
            </PopoverContent>
        </Popover>
    );
}

const ThicknessIcon = () => (
    <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
    >
        <path d="M4 6h16" strokeWidth="1.5" />
        <path d="M4 11.5h16" strokeWidth="3" />
        <path d="M4 18.5h16" strokeWidth="5" />
    </svg>
);
const TextSizeIcon = () => (
    <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
    >
        <path d="M2 18 7.5 5 13 18M4 14h7" />
        <path d="M15 18l3-7 3 7M16 16h4" />
    </svg>
);

type MarkActions = {
    /* Whether the mark can go each way. */
    can: Record<MarkOrder, boolean>;
    /* Of a text alone. */
    onEditText?: () => void;
    onDuplicate: () => void;
    onOrder: (to: MarkOrder) => void;
    onDelete: () => void;
};

type Item = ComponentType<{
    disabled?: boolean;
    variant?: 'default' | 'destructive';
    onClick?: () => void;
    children?: ReactNode;
}>;

function items(
    actions: MarkActions,
    format: (
        hotkey: 'Mod+D' | 'Mod+]' | 'Mod+[' | 'Mod+Shift+]' | 'Mod+Shift+[' | 'Delete',
    ) => string,
    kit: {
        Item: Item;
        Separator: ComponentType;
        Shortcut: ComponentType<{ children?: ReactNode }>;
    },
) {
    const { Item, Separator, Shortcut } = kit;
    const go = (to: MarkOrder) => (actions.can[to] ? () => actions.onOrder(to) : null);
    const row = (Icon: LucideIcon, label: string, act: (() => void) | null, keys?: string) => (
        <Item disabled={!act} onClick={act ?? undefined}>
            <Icon />
            {label}
            {keys && <Shortcut>{keys}</Shortcut>}
        </Item>
    );
    return (
        <>
            {actions.onEditText && row(PencilIcon, markWords.editText, actions.onEditText)}
            {row(CopyIcon, markWords.duplicate, actions.onDuplicate, format('Mod+D'))}
            <Separator />
            {row(ArrowUpToLineIcon, markWords.front, go('front'), format('Mod+Shift+]'))}
            {row(ArrowUpIcon, markWords.forward, go('forward'), format('Mod+]'))}
            {row(ArrowDownIcon, markWords.backward, go('backward'), format('Mod+['))}
            {row(ArrowDownToLineIcon, markWords.back, go('back'), format('Mod+Shift+['))}
            <Separator />
            <Item variant="destructive" onClick={actions.onDelete}>
                <Trash2Icon />
                {markWords.remove}
            </Item>
        </>
    );
}
type Format = Parameters<typeof items>[1];

export function MarkMenu({
    format,
    disabled,
    ...actions
}: MarkActions & { format: Format; disabled: boolean }) {
    const [open, setOpen] = useState(false);
    return (
        <DropdownMenu open={open} onOpenChange={setOpen}>
            <DropdownMenuTrigger
                disabled={disabled}
                render={
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label={markWords.more}
                        title={markWords.more}
                    />
                }
            >
                <EllipsisIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-56">
                {items(actions, format, {
                    Item: DropdownMenuItem,
                    Separator: DropdownMenuSeparator,
                    Shortcut: DropdownMenuShortcut,
                })}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

/* The same on a right-click, or a long press, of the mark itself. */
export const MarkContextMenu = ({ format, ...actions }: MarkActions & { format: Format }) => (
    <ContextMenuContent className="min-w-56">
        {items(actions, format, {
            Item: ContextMenuItem,
            Separator: ContextMenuSeparator,
            Shortcut: ContextMenuShortcut,
        })}
    </ContextMenuContent>
);
