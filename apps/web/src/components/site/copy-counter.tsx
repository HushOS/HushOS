import { cn } from 'cn';
import { useId, useState } from 'react';
import { SiteSwitch } from '@/components/site/site';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';

/*
 * The passport post's hands-on piece: send a picture as an attachment or as a link, and count the
 * copies you can no longer delete. True to the product: a link that is turned off is refused from
 * then on, and a picture someone already downloaded stays with them. Local state only.
 */

type Way = 'attachment' | 'link';
type Place = { name: string; yours: boolean; gone?: boolean };

const nextStep: Record<Way, string[]> = {
    attachment: ['Send it', 'They pass it on', 'Delete yours'],
    link: ['Send it', 'They pass it on', 'Turn off the link'],
};

const lines: Record<Way, string[]> = {
    attachment: [
        'One picture, on your phone.',
        'One press, and there are three.',
        'They forwarded it. It took them a second.',
        'You’ve deleted everything you can reach. The rest is up to other people.',
    ],
    link: [
        'One picture, locked in your drive.',
        'They have a link. The picture hasn’t moved.',
        'A colleague has the link too. They still need the password.',
        'The link opens nothing now, for either of them.',
    ],
};

function placesFor(way: Way, step: number, downloaded: boolean): Place[] {
    if (way === 'link')
        return [
            { name: 'Your drive', yours: true },
            ...(downloaded && step > 0 ? [{ name: 'Their computer', yours: false }] : []),
        ];
    const gone = step > 2;
    return [
        { name: 'Your phone', yours: true, gone },
        ...(step > 0
            ? [
                  { name: 'Your Sent folder', yours: true, gone },
                  { name: 'Their inbox', yours: false },
              ]
            : []),
        ...(step > 1
            ? [
                  { name: 'Their Sent folder', yours: false },
                  { name: 'A colleague’s inbox', yours: false },
              ]
            : []),
    ];
}

export function CopyCounter() {
    const [way, setWay] = useState<Way>('attachment');
    const [step, setStep] = useState(0);
    const [downloaded, setDownloaded] = useState(false);
    const downloadId = useId();
    const places = placesFor(way, step, downloaded);
    const beyond = places.filter((place) => !place.yours).length;
    const done = step === 3;
    function restart(next: Way = way) {
        setWay(next);
        setStep(0);
        setDownloaded(false);
    }
    return (
        <section
            aria-labelledby="copy-counter-title"
            className="mt-6 grid gap-5 rounded-xl bg-muted/70 p-5 sm:p-6"
        >
            <div className="flex flex-wrap items-center justify-between gap-4">
                <p id="copy-counter-title" className="text-lg font-bold">
                    Send your passport
                </p>
                <SiteSwitch
                    label="Send it as"
                    options={[
                        { value: 'attachment', label: 'An attachment' },
                        { value: 'link', label: 'A link' },
                    ]}
                    value={way}
                    onChange={(value) => value !== way && restart(value)}
                    className="w-full sm:w-auto"
                />
            </div>
            <div className="grid gap-5 sm:grid-cols-[1fr_auto] sm:gap-8">
                <ul className="m-0 flex min-h-[11.5rem] list-none flex-col gap-1 p-0 text-[15px]">
                    {places.map(({ name, yours, gone }) => (
                        <li key={name} className="m-0 flex items-center gap-3 p-0 py-1">
                            {/* Yours is hollow, everyone else's is solid: told apart by shape. */}
                            <span
                                aria-hidden="true"
                                className={cn(
                                    'size-3 shrink-0 rounded-full',
                                    yours
                                        ? 'shadow-[inset_0_0_0_2px_var(--primary)]'
                                        : 'bg-primary',
                                    gone && 'opacity-40',
                                )}
                            />
                            <span className={cn(gone && 'text-muted-foreground line-through')}>
                                {name}
                                {gone && <span className="sr-only"> (deleted)</span>}
                            </span>
                        </li>
                    ))}
                </ul>
                <p className="m-0 flex items-baseline gap-3 sm:flex-col sm:items-end sm:gap-1">
                    <span className="text-[56px] leading-none font-extrabold tracking-tight tabular-nums">
                        {beyond}
                    </span>
                    <span className="text-sm text-muted-foreground">
                        {beyond === 1 ? 'copy' : 'copies'} you can’t delete
                    </span>
                </p>
            </div>
            <p aria-live="polite" className="m-0 min-h-[3.25rem] text-[17px] leading-relaxed">
                <span className="sr-only">{`Copies you can’t delete: ${beyond}. `}</span>
                {lines[way][step]}
                {way === 'link' && downloaded && step > 0 && (
                    <> {done ? 'The picture they saved is still theirs.' : 'They saved a copy.'}</>
                )}
            </p>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
                {done ? (
                    <Button type="button" variant="outline" onClick={() => restart()}>
                        Start again
                    </Button>
                ) : (
                    <Button type="button" onClick={() => setStep(step + 1)}>
                        {nextStep[way][step]}
                    </Button>
                )}
                {way === 'link' && step > 0 && (
                    <label
                        htmlFor={downloadId}
                        className="flex min-h-11 cursor-pointer items-center gap-2.5 text-[15px]"
                    >
                        <Checkbox
                            id={downloadId}
                            checked={downloaded}
                            // Once the link is off nobody can download from it any more.
                            disabled={done}
                            onCheckedChange={(value) => setDownloaded(value === true)}
                        />
                        They download it
                    </label>
                )}
            </div>
        </section>
    );
}
