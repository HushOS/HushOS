import { EllipsisIcon, MapPinOffIcon } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MENU_TOOLS, type ToolAct } from './image-tools';

/*
 * The image editor's overflow, beside Save: Remove location and camera details, its check the one
 * place that shows it is on, and above it what Save makes of a HEIC or a motion photo (`note`), which the
 * message after the save says again by name. Where the row of tools is narrow, the turns, flips, Resize and Redo come first
 * (`tools`): the editor has one menu, and while a mark is selected that is the mark's own.
 */

export const REMOVE_DETAILS = 'Remove location and camera details';

export function ImageEditorMore({
    tools,
    redo,
    onDo,
    removeDetails,
    onRemoveDetails,
    disabled,
    note,
}: {
    tools: boolean;
    /* Whether there is anything to bring back. */
    redo: boolean;
    onDo: (what: ToolAct) => void;
    removeDetails: boolean;
    onRemoveDetails: (remove: boolean) => void;
    /* A save is asked about or on its way: the menu closes, and its check stays as that save has it. */
    disabled: boolean;
    note: string | null;
}) {
    const [open, setOpen] = useState(false);
    if (open && disabled) setOpen(false);
    return (
        <DropdownMenu open={open && !disabled} onOpenChange={setOpen}>
            <DropdownMenuTrigger
                render={
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label="More"
                        title="More"
                        disabled={disabled}
                    />
                }
            >
                <EllipsisIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto max-w-[calc(100vw-2rem)]">
                {tools &&
                    MENU_TOOLS.map(({ label, icon: Icon, does }) => (
                        <DropdownMenuItem
                            key={label}
                            disabled={disabled || (does === 'redo' && !redo)}
                            onClick={() => onDo(does)}
                        >
                            <Icon />
                            {label}
                        </DropdownMenuItem>
                    ))}
                {tools && <DropdownMenuSeparator />}
                <DropdownMenuGroup>
                    {note && <DropdownMenuLabel>{note}</DropdownMenuLabel>}
                    <DropdownMenuCheckboxItem
                        checked={removeDetails}
                        onCheckedChange={onRemoveDetails}
                        closeOnClick={false}
                        disabled={disabled}
                    >
                        <MapPinOffIcon aria-hidden="true" />
                        {REMOVE_DETAILS}
                    </DropdownMenuCheckboxItem>
                </DropdownMenuGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
