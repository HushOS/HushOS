import { cn } from 'cn';
import { useState } from 'react';

/*
 * The scanning post's hands-on piece: pick what is on the table, and read whether Scan document or
 * Take photo suits it, both as named in the apps' + menu. The reasons are the apps' real
 * differences: a scan is one PDF of straightened pages, a photo is a picture, and Redact works on
 * pictures only. Every answer is in the page before anyone picks; one shows at a time.
 */

const things = [
    {
        name: 'A letter',
        use: 'Scan document',
        why: 'Every page goes into one PDF, straightened, so it reads and prints like the original.',
    },
    {
        name: 'A pile of receipts',
        use: 'Scan document',
        why: 'Scan them one after another in the same go, and they stay together in one PDF.',
    },
    {
        name: 'A passport to send',
        use: 'Take photo',
        why: 'You’ll want to cover part of it first. Redact does that, and it works on pictures, not PDFs.',
    },
    {
        name: 'A child’s drawing',
        use: 'Take photo',
        why: 'It’s a picture, not a page. As a photo you can crop it and turn it, and it sits with the others.',
    },
] as const;

export function ScanOrPhoto() {
    const [picked, setPicked] = useState(0);
    return (
        <section
            aria-labelledby="scan-or-photo-title"
            className="mt-6 grid gap-5 rounded-xl bg-muted/70 p-5 sm:p-6"
        >
            <p id="scan-or-photo-title" className="text-lg font-bold">
                What’s on the table?
            </p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {things.map(({ name }, index) => (
                    <button
                        key={name}
                        type="button"
                        aria-pressed={picked === index}
                        onClick={() => setPicked(index)}
                        className={cn(
                            // Two lines tall on a phone from the start: picked, the name is bold and may wrap.
                            'min-h-[3.75rem] cursor-pointer sm:min-h-12 rounded-md px-3 py-2 text-[15px] leading-snug outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring',
                            picked === index
                                ? 'bg-primary font-bold text-primary-foreground'
                                : 'bg-background text-foreground hover:bg-accent',
                        )}
                    >
                        {name}
                    </button>
                ))}
            </div>
            <div aria-live="polite" className="min-h-[8.75rem] sm:min-h-[5.5rem]">
                {things.map(({ name, use, why }, index) => (
                    <div key={name} hidden={picked !== index}>
                        <p className="m-0 text-xl font-bold">
                            <span className="sr-only">{name}: </span>
                            {use}
                        </p>
                        <p className="mt-1 text-[17px] leading-relaxed text-pretty">{why}</p>
                    </div>
                ))}
            </div>
        </section>
    );
}
