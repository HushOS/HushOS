import { EllipsisIcon, MapPinOffIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuLabel,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

/*
 * The image editor's overflow, beside Save: Remove location and camera details, its check the one
 * place that shows it is on, and, for a HEIC, what Save makes (`note`), which the message after the
 * save says again by name.
 */

export const REMOVE_DETAILS = 'Remove location and camera details';

export function ImageEditorMore({
    removeDetails,
    onRemoveDetails,
    disabled,
    note,
}: {
    removeDetails: boolean;
    onRemoveDetails: (remove: boolean) => void;
    disabled: boolean;
    note: string | null;
}) {
    return (
        <DropdownMenu>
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
                <DropdownMenuGroup>
                    {note && <DropdownMenuLabel>{note}</DropdownMenuLabel>}
                    <DropdownMenuCheckboxItem
                        checked={removeDetails}
                        onCheckedChange={onRemoveDetails}
                        closeOnClick={false}
                    >
                        <MapPinOffIcon aria-hidden="true" />
                        {REMOVE_DETAILS}
                    </DropdownMenuCheckboxItem>
                </DropdownMenuGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
