import type { DriveNode } from '@hushos/drive/client';
import { useEffect, useId, useMemo, useState } from 'react';
import { DialogField, Segmented } from '@/components/account/settings';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { nodeSize } from '@/lib/drive/drive';
import {
    CONVERT_MAX_IMAGES,
    FORMATS,
    LONGEST_MAX,
    LONGEST_MIN,
    LONGEST_SIDES,
    parseLongest,
    pixelStage,
    selectionStage,
    type ConvertFormat,
} from '@/lib/images/limits';

/*
 * Convert (docs/file-tools-design.md, feature (e)): the format, the size (the original, a longest
 * side of 1024, 2048 or 4096 pixels, or one typed; never enlarged), and Remove location and camera
 * details, off by default (converting is not editing; nothing changes unasked). The images' headers
 * are read first in the image worker, a viewer's look, for the large-file card past 24 megapixels
 * and the refusal past 100. Converting runs in the transfers panel; the dialog closes at once. The
 * engine loads only then.
 */

export type ConvertChoice = {
    images: DriveNode[];
    format: ConvertFormat;
    longest: number | null;
    strip: boolean;
};

type Size = 'original' | 'custom' | `${(typeof LONGEST_SIDES)[number]}`;
const SIZES: readonly { value: Size; label: string }[] = [
    { value: 'original', label: 'Original' },
    ...LONGEST_SIDES.map((side) => ({ value: `${side}` as Size, label: `${side} px` })),
    { value: 'custom', label: 'Custom' },
];

export function ConvertImagesDialog({
    images,
    onOpenChange,
    onConvert,
}: {
    /* Null while closed. */
    images: DriveNode[] | null;
    onOpenChange: (open: boolean) => void;
    onConvert: (choice: ConvertChoice) => void;
}) {
    return (
        <Dialog open={images !== null} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[520px]">
                {images && (
                    <ConvertForm
                        // A new selection starts afresh.
                        key={images.map((node) => node.id).join()}
                        images={images}
                        onClose={() => onOpenChange(false)}
                        onConvert={onConvert}
                    />
                )}
            </DialogContent>
        </Dialog>
    );
}

type Look = { sizes: ({ width: number; height: number } | null)[] } | 'failed';

function ConvertForm({
    images,
    onClose,
    onConvert,
}: {
    images: DriveNode[];
    onClose: () => void;
    onConvert: (choice: ConvertChoice) => void;
}) {
    const [format, setFormat] = useState<ConvertFormat>('jpeg');
    const [size, setSize] = useState<Size>('original');
    const [custom, setCustom] = useState('');
    const [strip, setStrip] = useState(false);
    const [look, setLook] = useState<Look | null>(null);
    const stripId = useId();
    const bytes = useMemo(() => images.map((node) => nodeSize(node) ?? 0), [images]);
    const selection = selectionStage(bytes);

    useEffect(() => {
        if (selection === 'ceiling') return;
        let cancel: (() => void) | null = null;
        let live = true;
        void import('@/lib/images/convert')
            .then(({ lookAtImages }) => {
                if (!live) return null;
                const look = lookAtImages(images);
                cancel = look.cancel;
                return look.result;
            })
            .then(
                (sizes) => live && sizes && setLook({ sizes }),
                // A look that fails leaves it to the run, which checks every image again.
                () => live && setLook('failed'),
            );
        // The dialog closed: the look's worker goes.
        return () => {
            live = false;
            cancel?.();
        };
    }, [images, selection]);

    const stage =
        selection === 'ceiling'
            ? 'ceiling'
            : look && look !== 'failed'
              ? pixelStage(look.sizes)
              : 'fine';
    const reading = selection !== 'ceiling' && look === null;
    const longest =
        size === 'original' ? null : size === 'custom' ? parseLongest(custom) : Number(size);
    const customProblem =
        size === 'custom' && longest === null
            ? `Enter a whole number of pixels from ${LONGEST_MIN} to ${LONGEST_MAX.toLocaleString()}.`
            : '';
    const count = images.length;
    const only = count === 1 ? images[0]! : null;

    return (
        <form
            className="contents"
            noValidate
            onSubmit={(event) => {
                event.preventDefault();
                if (reading || stage === 'ceiling' || customProblem) return;
                onConvert({ images, format, longest, strip });
                onClose();
            }}
        >
            <DialogHeader>
                <DialogTitle>
                    {only ? `Convert “${only.name}”` : `Convert ${count} images`}
                </DialogTitle>
            </DialogHeader>
            <div className="flex min-w-0 flex-col gap-5" aria-busy={reading}>
                {stage === 'ceiling' ? (
                    <p className="text-sm text-destructive" role="alert">
                        {selection === 'ceiling'
                            ? `Convert at most ${CONVERT_MAX_IMAGES} images at a time, each up to 64 MB.`
                            : only
                              ? 'This image is larger than 100 megapixels, too large to convert here.'
                              : 'One of these images is larger than 100 megapixels, too large to convert here.'}
                    </p>
                ) : (
                    <>
                        <div className="flex flex-col gap-2">
                            <h3 className="text-sm font-semibold">Format</h3>
                            <Segmented
                                label="Format"
                                options={FORMATS}
                                value={format}
                                onChange={setFormat}
                            />
                        </div>
                        <div className="flex flex-col gap-2">
                            <h3 className="text-sm font-semibold">Longest side</h3>
                            <Segmented
                                label="Longest side"
                                options={SIZES}
                                value={size}
                                onChange={setSize}
                            />
                        </div>
                        {size === 'custom' && (
                            <DialogField
                                label="Pixels"
                                value={custom}
                                onChange={(event) => setCustom(event.target.value)}
                                error={custom ? customProblem || undefined : undefined}
                                inputMode="numeric"
                                autoComplete="off"
                                spellCheck={false}
                                maxLength={6}
                            />
                        )}
                        <div className="flex items-center gap-2.5">
                            <Checkbox
                                id={stripId}
                                checked={strip}
                                onCheckedChange={(value) => setStrip(value === true)}
                            />
                            <label htmlFor={stripId} className="text-sm select-none">
                                Remove location and camera details
                            </label>
                        </div>
                        {reading && (
                            <p className="text-sm text-muted-foreground">Reading the images</p>
                        )}
                        {stage === 'offer' && (
                            <p className="text-sm">
                                {only ? 'This image is' : 'Some of these images are'} larger than 24
                                megapixels. Converting uses a lot of memory and may be slow on this
                                device.
                            </p>
                        )}
                    </>
                )}
            </div>
            <DialogFooter>
                <Button type="button" variant="outline" onClick={onClose}>
                    {stage === 'ceiling' ? 'Close' : 'Cancel'}
                </Button>
                {stage !== 'ceiling' && (
                    <Button type="submit" disabled={reading || Boolean(customProblem)}>
                        {stage === 'offer' ? 'Continue' : 'Convert'}
                    </Button>
                )}
            </DialogFooter>
        </form>
    );
}
