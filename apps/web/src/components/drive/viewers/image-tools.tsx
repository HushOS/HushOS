import {
    ArrowLeftIcon,
    CropIcon,
    FlipHorizontal2Icon,
    FlipVertical2Icon,
    HighlighterIcon,
    MoveUpRightIcon,
    Redo2Icon,
    RotateCcwIcon,
    RotateCwIcon,
    ScalingIcon,
    SquareIcon,
    SquareSquareIcon,
    TypeIcon,
    Undo2Icon,
    type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from 'cn';
import type { StageTool } from '@/components/drive/viewers/image-stage';
import { Button } from '@/components/ui/button';
import { useMediaQuery } from '@/hooks/use-mobile';
import type { EditOp } from '@/lib/images/edit-ops';

/*
 * The image editor's one row of tools. Where there is room, every tool, then what the chosen one or the
 * selected mark looks like, then Undo and Redo. Where there isn't, the less used tools are in the editor's
 * menu beside Save (ImageEditorMore), and a mark's own buttons take the tools' place, with a way back to them: the row never wraps or
 * stacks, so the picture keeps its height and nothing on it moves.
 */

export const toolWords = {
    crop: 'Crop',
    rotateLeft: 'Rotate left',
    rotateRight: 'Rotate right',
    flipHorizontal: 'Flip horizontally',
    flipVertical: 'Flip vertically',
    resize: 'Resize',
    redact: 'Redact',
    arrow: 'Arrow',
    box: 'Box',
    highlighter: 'Highlighter',
    text: 'Text',
    undo: 'Undo',
    redo: 'Redo',
    back: 'All tools',
};

/* Room for every tool and a mark's buttons in one row, at the size this pointer gets them. */
const WIDE = '(min-width: 64rem), (min-width: 50rem) and (pointer: fine)';

const DRAWING: readonly { tool: StageTool; label: string; icon: LucideIcon }[] = [
    { tool: 'redact', label: toolWords.redact, icon: SquareSquareIcon },
    { tool: 'arrow', label: toolWords.arrow, icon: MoveUpRightIcon },
    { tool: 'box', label: toolWords.box, icon: SquareIcon },
    { tool: 'highlight', label: toolWords.highlighter, icon: HighlighterIcon },
    { tool: 'text', label: toolWords.text, icon: TypeIcon },
];

function ToolButton({
    label,
    icon: Icon,
    pressed,
    disabled,
    shortcut,
    onClick,
}: {
    label: string;
    icon: LucideIcon;
    pressed?: boolean;
    disabled?: boolean;
    shortcut?: string;
    onClick: () => void;
}) {
    return (
        <Button
            variant="ghost"
            size="icon"
            aria-label={label}
            title={shortcut ? `${label} (${shortcut})` : label}
            aria-pressed={pressed}
            disabled={disabled}
            onClick={onClick}
            className={cn(pressed && 'bg-foreground/10 text-foreground')}
        >
            <Icon />
        </Button>
    );
}

export const useRoomForTools = () => useMediaQuery(WIDE);

/* What a button of the row or an item of the editor's menu does at once. */
export type ToolAct = EditOp | 'resize' | 'redo';
export type MenuTool = { label: string; icon: LucideIcon; does: ToolAct };

const SHAPES: readonly MenuTool[] = [
    { label: toolWords.rotateLeft, icon: RotateCcwIcon, does: { op: 'rotate', turns: 3 } },
    { label: toolWords.rotateRight, icon: RotateCwIcon, does: { op: 'rotate', turns: 1 } },
    {
        label: toolWords.flipHorizontal,
        icon: FlipHorizontal2Icon,
        does: { op: 'flip', direction: 'horizontal' },
    },
    {
        label: toolWords.flipVertical,
        icon: FlipVertical2Icon,
        does: { op: 'flip', direction: 'vertical' },
    },
    { label: toolWords.resize, icon: ScalingIcon, does: 'resize' },
];
/* What the editor's menu has where the row has no room for it. */
export const MENU_TOOLS: readonly MenuTool[] = [
    ...SHAPES,
    { label: toolWords.redo, icon: Redo2Icon, does: 'redo' },
];

export function ImageTools({
    tool,
    options,
    disabled,
    undo,
    redo,
    shortcuts,
    onTool,
    roomy,
    onDo,
    onBack,
}: {
    tool: StageTool;
    /* The selected mark's buttons, or the chosen tool's; null with neither. */
    options: ReactNode;
    disabled: boolean;
    /* Null when there is nothing to take back or bring again. */
    undo: (() => void) | null;
    redo: (() => void) | null;
    shortcuts: { undo: string; redo: string };
    onTool: (tool: StageTool) => void;
    /* Whether every tool has room in the row (`useRoomForTools`). */
    roomy: boolean;
    onDo: (what: ToolAct) => void;
    /* From a mark's buttons to the tools: nothing selected, no tool chosen. */
    onBack: () => void;
}) {
    const crop = (
        <ToolButton
            label={toolWords.crop}
            icon={CropIcon}
            disabled={disabled}
            onClick={() => onTool('crop')}
        />
    );
    const drawing = DRAWING.filter(
        // Text is drawn by the worker's OffscreenCanvas: offered only where there is one.
        (each) => each.tool !== 'text' || typeof OffscreenCanvas === 'function',
    ).map((each) => (
        <ToolButton
            key={each.tool}
            label={each.label}
            icon={each.icon}
            pressed={tool === each.tool}
            disabled={disabled}
            onClick={() => onTool(tool === each.tool ? 'none' : each.tool)}
        />
    ));
    const undoButton = (
        <ToolButton
            label={toolWords.undo}
            icon={Undo2Icon}
            disabled={disabled || !undo}
            shortcut={shortcuts.undo}
            onClick={() => undo?.()}
        />
    );
    const redoButton = (
        <ToolButton
            label={toolWords.redo}
            icon={Redo2Icon}
            disabled={disabled || !redo}
            shortcut={shortcuts.redo}
            onClick={() => redo?.()}
        />
    );
    if (roomy)
        return (
            <>
                {crop}
                {SHAPES.map(({ label, icon, does }) => (
                    <ToolButton
                        key={label}
                        label={label}
                        icon={icon}
                        disabled={disabled}
                        onClick={() => onDo(does)}
                    />
                ))}
                <span className="mx-1 h-6 w-px shrink-0 bg-rule" aria-hidden="true" />
                {drawing}
                {options && (
                    <>
                        <span className="mx-1 h-6 w-px shrink-0 bg-rule" aria-hidden="true" />
                        {options}
                    </>
                )}
                <span className="flex-1" />
                {undoButton}
                {redoButton}
            </>
        );
    if (options)
        return (
            <>
                <ToolButton label={toolWords.back} icon={ArrowLeftIcon} onClick={onBack} />
                <span className="mx-1 h-6 w-px shrink-0 bg-rule" aria-hidden="true" />
                {options}
                <span className="flex-1" />
                {undoButton}
                {redoButton}
            </>
        );
    return (
        <>
            {crop}
            {drawing}
            <span className="flex-1" />
            {undoButton}
        </>
    );
}
