import type { DriveNode } from '@hushos/drive/client';
import { CopyIcon, MapIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { cn } from 'cn';
import { Fact } from '@/components/drive/fact';
import { Button, buttonVariants } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { driveError } from '@/lib/drive/drive';
import {
    coordinatesText,
    mapAddress,
    readPhotoInfo,
    type PhotoInfo,
} from '@/lib/images/photo-info';
import { cue } from '@/lib/platform/sounds';
import { openReader } from '@/lib/viewers/previews';

/*
 * What a photo says of itself (docs/editing-design.md, "As built: photo details in Info"): when, where
 * and with what it was taken, only what it has. Its chunk and the parts of the file it reads come with
 * the section's first opening; the reading stops when the section closes or the item changes, and
 * nothing read is kept past that.
 */

/* As every date in the app (drive.ts), but in the photo's own local time, never this device's, and always with its year. */
const dayFormat = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
});
const timeFormat = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
});

/* "30 Nov 2026, 16:20 (UTC+01:00)": the offset only where the photo has one. */
export function takenText(taken: string, offset: string | null) {
    const at = new Date(`${taken}Z`);
    const zone = offset ? ` (UTC${offset})` : '';
    return `${dayFormat.format(at)}, ${timeFormat.format(at)}${zone}`;
}

export function PhotoDetails({ node }: { node: DriveNode }) {
    const [read, setRead] = useState<{ info: PhotoInfo } | { failed: string } | null>(null);
    const [attempt, setAttempt] = useState(0);
    // The row as the section opened: a list refreshed behind it never reads the same version again.
    const [file] = useState(node);
    useEffect(() => {
        let active = true;
        const reader = openReader(file, true);
        readPhotoInfo(reader)
            .then((info) => active && setRead({ info }))
            .catch((error: unknown) => active && setRead({ failed: driveError(error) }))
            .finally(() => void reader.close());
        return () => {
            active = false;
            void reader.close();
        };
    }, [file, attempt]);

    if (!read)
        return <output className="text-[13px] text-muted-foreground">Reading photo details</output>;
    if ('failed' in read)
        return (
            <div role="alert" className="flex flex-col items-start gap-2">
                <p className="text-[13px] text-muted-foreground">{read.failed}</p>
                <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                        setRead(null);
                        setAttempt((count) => count + 1);
                    }}
                >
                    Try again
                </Button>
            </div>
        );
    return <Rows info={read.info} />;
}

function Rows({ info }: { info: PhotoInfo }) {
    const { place } = info;
    const rows = Object.entries({
        Taken: info.taken && takenText(info.taken, info.takenOffset),
        Camera: info.camera,
        Lens: info.lens,
        Exposure: info.exposure,
        Dimensions: info.width && info.height ? `${info.width} × ${info.height}` : null,
        Software: info.software,
        Author: info.author,
        Copyright: info.copyright,
        Caption: info.caption,
    }).filter(([, value]) => value);
    // Every image has a size: a photo that says only that says nothing of itself.
    const bare = !place && rows.every(([label]) => label === 'Dimensions');
    return (
        <>
            {(rows.length > 0 || place) && (
                <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-4 gap-y-2.5 text-sm">
                    {rows.map(([label, value]) => (
                        <Fact key={label} label={label}>
                            {value}
                        </Fact>
                    ))}
                    {place && (
                        <Fact label="Location">
                            {place === 'unread' ? (
                                'This photo may hold a location HushOS can’t read'
                            ) : (
                                <Place place={place} />
                            )}
                        </Fact>
                    )}
                </dl>
            )}
            {bare && (
                <p className="text-[13px] text-muted-foreground">
                    {rows.length ? 'No other photo details.' : 'No photo details.'}
                </p>
            )}
        </>
    );
}

/*
 * The coordinates, with Copy and Open in Maps. Nothing is asked of a map until that link is pressed: it
 * is a plain one, so its address can be seen first, and the map learns the point and nothing of HushOS.
 */
function Place({ place }: { place: Exclude<PhotoInfo['place'], 'unread' | null> }) {
    const text = coordinatesText(place);
    const address = mapAddress(place);
    async function copy() {
        try {
            await navigator.clipboard.writeText(text);
            cue('success', { volume: 0.4 });
            toast.add({ type: 'success', title: 'Location copied', description: text });
        } catch {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Copy failed',
                description:
                    'Your browser blocked clipboard access. Select the value and copy it instead.',
            });
        }
    }
    const button = cn(
        buttonVariants({ variant: 'ghost', size: 'icon-sm' }),
        'pointer-coarse:size-11',
    );
    return (
        <span className="flex flex-wrap items-center gap-x-2 gap-y-2">
            <span className="select-text">{text}</span>
            <span className="-my-1.5 -ml-2 flex">
                <Tooltip>
                    <TooltipTrigger
                        render={<button type="button" aria-label="Copy location" />}
                        onClick={() => void copy()}
                        className={button}
                    >
                        <CopyIcon />
                    </TooltipTrigger>
                    <TooltipContent side="top">Copy</TooltipContent>
                </Tooltip>
                {address && (
                    <Tooltip>
                        <TooltipTrigger
                            render={
                                <a
                                    href={address}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    referrerPolicy="no-referrer"
                                    aria-label="Open in Maps"
                                />
                            }
                            className={button}
                        >
                            <MapIcon />
                        </TooltipTrigger>
                        <TooltipContent side="top">Open in Maps (openstreetmap.org)</TooltipContent>
                    </Tooltip>
                )}
            </span>
        </span>
    );
}
