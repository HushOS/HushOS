import { ArrowLeftRightIcon, ChevronDownIcon, ProportionsIcon, XIcon } from 'lucide-react';
import { useEffect } from 'react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { segmentOn, segmentTrack } from '@/components/ui/segment';
import { useMediaQuery } from '@/hooks/use-mobile';
import { CROP_PICKS, type Crop, type CropPick } from '@/lib/images/edit-crop';

/*
 * The image editor's row while a crop is chosen: the ratios, Custom's two numbers while it is picked, Cancel
 * and Apply. Where there isn't room for them side by side the ratios are one button's menu, as on the phones.
 */

export const cropWords = {
    ratio: 'Ratio',
    width: 'Width',
    height: 'Height',
    swap: 'Swap width and height',
    cancel: 'Cancel',
    apply: 'Apply',
};

/* Room for every ratio, the two numbers, Cancel and Apply. */
const WIDE = '(min-width: 48rem)';

export function CropBar({
    crop,
    onPick,
    onType,
    onSwap,
    onCancel,
    onApply,
}: {
    crop: Crop;
    onPick: (pick: CropPick) => void;
    onType: (across: string, down: string) => void;
    onSwap: () => void;
    onCancel: () => void;
    onApply: () => void;
}) {
    const wide = useMediaQuery(WIDE);
    const field = (label: string, value: string, wrong: boolean, set: (text: string) => void) => (
        <Input
            aria-label={label}
            title={label}
            inputMode="decimal"
            autoComplete="off"
            maxLength={10}
            value={value}
            aria-invalid={wrong || undefined}
            onChange={(event) => set(event.target.value)}
            onFocus={(event) => event.target.select()}
            // Typed into as it is refused, so the focus ring is red too.
            className="h-9 w-16 min-w-9 shrink px-1 text-center tabular-nums pointer-coarse:h-11 aria-invalid:text-destructive aria-invalid:focus-visible:outline-destructive"
        />
    );
    return (
        <>
            {wide ? (
                <fieldset
                    className={cn(
                        'm-0 inline-flex shrink-0 rounded-md border-0 p-0.5',
                        segmentTrack,
                    )}
                >
                    <legend className="sr-only">{cropWords.ratio}</legend>
                    {CROP_PICKS.map(({ pick, label }) => (
                        <button
                            key={pick}
                            type="button"
                            aria-pressed={crop.pick === pick}
                            onClick={() => onPick(pick)}
                            className={cn(
                                'h-8 cursor-pointer rounded-sm px-3 text-[13px] font-semibold outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring',
                                crop.pick === pick
                                    ? segmentOn
                                    : 'text-muted-foreground hover:text-foreground',
                            )}
                        >
                            {label}
                        </button>
                    ))}
                </fieldset>
            ) : (
                <DropdownMenu>
                    <DropdownMenuTrigger
                        render={
                            <Button
                                variant="ghost"
                                aria-label={cropWords.ratio}
                                title={cropWords.ratio}
                                className="shrink-0 gap-1 px-2"
                            />
                        }
                    >
                        {/* The two numbers say it themselves, and need the room. */}
                        {crop.pick === 'custom' && <ProportionsIcon className="sm:hidden" />}
                        <span className={cn(crop.pick === 'custom' && 'max-sm:hidden')}>
                            {CROP_PICKS.find(({ pick }) => pick === crop.pick)?.label}
                        </span>
                        <ChevronDownIcon />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="min-w-36">
                        <DropdownMenuRadioGroup
                            value={crop.pick}
                            onValueChange={(pick) => onPick(pick as CropPick)}
                        >
                            {CROP_PICKS.map(({ pick, label }) => (
                                <DropdownMenuRadioItem key={pick} value={pick} closeOnClick>
                                    {label}
                                </DropdownMenuRadioItem>
                            ))}
                        </DropdownMenuRadioGroup>
                    </DropdownMenuContent>
                </DropdownMenu>
            )}
            {crop.pick === 'custom' && (
                <div className="flex min-w-0 shrink items-center gap-1">
                    {field(cropWords.width, crop.across, crop.acrossWrong, (text) =>
                        onType(text, crop.down),
                    )}
                    <span aria-hidden="true" className="text-[13px] text-muted-foreground">
                        :
                    </span>
                    {field(cropWords.height, crop.down, crop.downWrong, (text) =>
                        onType(crop.across, text),
                    )}
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label={cropWords.swap}
                        title={cropWords.swap}
                        onClick={onSwap}
                    >
                        <ArrowLeftRightIcon />
                    </Button>
                </div>
            )}
            <span className="min-w-0 flex-1" />
            {wide ? (
                <Button variant="outline" onClick={onCancel}>
                    {cropWords.cancel}
                </Button>
            ) : (
                <Button
                    variant="ghost"
                    size="icon"
                    aria-label={cropWords.cancel}
                    title={cropWords.cancel}
                    onClick={onCancel}
                >
                    <XIcon />
                </Button>
            )}
            <Button variant="outline" className="max-sm:px-3" onClick={onApply}>
                {cropWords.apply}
            </Button>
        </>
    );
}

/*
 * Tells when Shift goes down and up while a crop is chosen, wherever the keyboard is: read at the window
 * and before anyone else, as the viewer's dialog keeps keys from the page. The window losing the keyboard,
 * or a dialog taking it, counts as letting go.
 */
export function useShift(on: boolean, onShift: (down: boolean) => void) {
    useEffect(() => {
        if (!on) return;
        // Another Shift still down says so on this one's keyup.
        const key = (event: KeyboardEvent) => onShift(event.shiftKey);
        const gone = () => onShift(false);
        window.addEventListener('keydown', key, true);
        window.addEventListener('keyup', key, true);
        window.addEventListener('blur', gone);
        return () => {
            window.removeEventListener('keydown', key, true);
            window.removeEventListener('keyup', key, true);
            window.removeEventListener('blur', gone);
            gone();
        };
    }, [on, onShift]);
}
